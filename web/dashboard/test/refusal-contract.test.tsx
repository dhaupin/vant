import { renderToString } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ApiError, exec } from "../src/api";
import { Refusal } from "../src/frame/Refusal";
import { returnedRefusalText } from "../src/frame/ToolCall";
import { actions } from "../src/state";

/**
 * (round 122) The dashboard client keeps the door's typed refusal contract.
 *
 * Measured before the fix: ApiError carried only message/kind/status; a 429
 * answered just "refused: throttled (429)" (no code, no wait); a 403 body
 * code without the E_ prefix (PERMISSION_DENIED) was dropped; Refusal's
 * throttled hint always said "about a minute"; ToolCall ignored the returned
 * refusal's retryAfterSeconds.
 *
 * PINS:
 *   C1  429 JSON body {code, requestId, retryAfterSeconds 42} -> ApiError
 *       carries code/requestId/42 and a message naming the code + status
 *   C1b direct pod lane carries the same fields (body retryAfterSeconds)
 *   C2  hard cap 429 (no retryAfterSeconds, no header) -> retryAfterSeconds
 *       undefined
 *   C3  header-only wait (body has no field, Retry-After: 7) -> 7; code-less
 *       body keeps the plain throttled line
 *   C4  403 body code PERMISSION_DENIED (no E_ prefix) + requestId survives;
 *       legacy E_FORBIDDEN body (no code field) keeps the identity wording
 *   C5  Refusal renders the named wait (42s, 90s) and falls back to the
 *       legacy minute copy when no wait is present
 *   C6  ToolCall's returned-refusal text names the wait when present
 *
 * Run: cd web/dashboard && npx vitest run test/refusal-contract.test.tsx
 */

async function refusalOf(p: Promise<unknown>): Promise<ApiError> {
  try {
    await p;
  } catch (e) {
    return e as ApiError;
  }
  throw new Error("expected a refusal");
}

afterEach(() => {
  vi.unstubAllGlobals();
  actions.setPodEndpoint("");
  actions.setRelayUsage(false);
  actions.markRoute(null);
});

describe("C1-C4 the door refusal fields survive into ApiError", () => {
  it("C1: 429 JSON body with code, requestId and retryAfterSeconds 42", async () => {
    vi.stubGlobal("fetch", vi.fn(async () =>
      new Response(
        JSON.stringify({
          code: "RATE_LIMIT_EXCEEDED",
          error: "Rate limit exceeded",
          message: "Rate limit exceeded",
          requestId: "req-429",
          retryAfterSeconds: 42,
        }),
        { status: 429, headers: { "content-type": "application/json", "retry-after": "42" } },
      ),
    ));
    const err = await refusalOf(exec("market_list", {}));
    expect(err).toBeInstanceOf(ApiError);
    expect(err.kind).toBe("refused");
    expect(err.status).toBe(429);
    expect(err.code).toBe("RATE_LIMIT_EXCEEDED");
    expect(err.requestId).toBe("req-429");
    expect(err.retryAfterSeconds).toBe(42);
    expect(err.message).toContain("RATE_LIMIT_EXCEEDED");
    expect(err.message).toContain("429");
  });

  it("C1b: the direct pod lane reads the body retryAfterSeconds too", async () => {
    actions.setPodEndpoint("https://pod.example");
    vi.stubGlobal("fetch", vi.fn(async () =>
      new Response(
        JSON.stringify({ code: "RATE_LIMIT_EXCEEDED", error: "Rate limit exceeded", retryAfterSeconds: 30 }),
        { status: 429, headers: { "content-type": "application/json" } },
      ),
    ));
    const err = await refusalOf(exec("market_list", {}));
    expect(err.status).toBe(429);
    expect(err.code).toBe("RATE_LIMIT_EXCEEDED");
    expect(err.retryAfterSeconds).toBe(30);
  });

  it("C2: a hard cap 429 carries no wait (no body field, no header)", async () => {
    vi.stubGlobal("fetch", vi.fn(async () =>
      new Response(
        JSON.stringify({ code: "E_QUOTA", error: "Quota exceeded", message: "Quota exceeded" }),
        { status: 429, headers: { "content-type": "application/json" } },
      ),
    ));
    const err = await refusalOf(exec("agent_spawn", {}));
    expect(err.status).toBe(429);
    expect(err.code).toBe("E_QUOTA");
    expect(err.retryAfterSeconds).toBeUndefined();
    expect(err.message).toContain("E_QUOTA");
  });

  it("C3: header-only Retry-After is the fallback; a code-less body keeps the plain throttled line", async () => {
    vi.stubGlobal("fetch", vi.fn(async () =>
      new Response(JSON.stringify({ error: "Rate limit exceeded" }), {
        status: 429,
        headers: { "content-type": "application/json", "retry-after": "7" },
      }),
    ));
    const err = await refusalOf(exec("market_list", {}));
    expect(err.status).toBe(429);
    expect(err.code).toBeUndefined();
    expect(err.retryAfterSeconds).toBe(7);
    expect(err.message).toBe("The pod is getting too many requests right now (HTTP 429). Wait a moment, then try again.");
  });

  it("C4: 403 table code PERMISSION_DENIED (no E_ prefix) + requestId survives", async () => {
    vi.stubGlobal("fetch", vi.fn(async () =>
      new Response(
        JSON.stringify({ code: "PERMISSION_DENIED", error: "Permission denied", message: "Permission denied", requestId: "r1" }),
        { status: 403, headers: { "content-type": "application/json" } },
      ),
    ));
    const err = await refusalOf(exec("market_trade", {}));
    expect(err.status).toBe(403);
    expect(err.code).toBe("PERMISSION_DENIED");
    expect(err.requestId).toBe("r1");
    expect(err.message).toContain("PERMISSION_DENIED");
    expect(err.message).toContain("403");
  });

  it("C4b: a legacy body with only error: E_FORBIDDEN keeps the permission wording", async () => {
    vi.stubGlobal("fetch", vi.fn(async () =>
      new Response(JSON.stringify({ error: "E_FORBIDDEN", detail: "this surface is admin-only" }), {
        status: 403,
        headers: { "content-type": "application/json" },
      }),
    ));
    const err = await refusalOf(exec("vant_config_get", {}));
    expect(err.message).toContain("E_FORBIDDEN");
    expect(err.message).toContain("does not have permission");
  });
});

describe("C5-C6 the UI names the real wait", () => {
  it("C5: Refusal shows the concrete wait and falls back when none is present", () => {
    const wait42 = new ApiError("refused: RATE_LIMIT_EXCEEDED (429)", "refused", 429, {
      code: "RATE_LIMIT_EXCEEDED",
      retryAfterSeconds: 42,
    });
    const html42 = renderToString(<Refusal error={wait42} />);
    expect(html42).toContain("Wait 42 seconds");
    expect(html42).toContain("Too many requests just now");

    const wait90 = new ApiError("refused: RATE_LIMIT_EXCEEDED (429)", "refused", 429, {
      code: "RATE_LIMIT_EXCEEDED",
      retryAfterSeconds: 90,
    });
    const html90 = renderToString(<Refusal error={wait90} />);
    expect(html90).toContain("Wait 90 seconds");
    expect(html90).toContain("2 minutes");

    const legacy = new ApiError("refused: throttled (429)", "refused", 429);
    const htmlLegacy = renderToString(<Refusal error={legacy} />);
    expect(htmlLegacy).toContain("Wait about a minute");
  });

  it("C5b: a 403 permission refusal names permissions, not a dead token; a 401 still names the token", () => {
    const denied = new ApiError("refused: E_GUEST_ADMIN (identity not valid for this surface)", "refused", 403, {
      code: "E_GUEST_ADMIN",
    });
    const deniedHtml = renderToString(<Refusal error={denied} />);
    expect(deniedHtml).toContain("This identity is not allowed to do that");
    expect(deniedHtml).not.toContain("Your access token was rejected");

    const forbidden = new ApiError("refused: E_FORBIDDEN (identity not valid for this surface)", "refused", 403);
    const forbiddenHtml = renderToString(<Refusal error={forbidden} />);
    expect(forbiddenHtml).toContain("This identity is not allowed to do that");
    expect(forbiddenHtml).not.toContain("Your access token was rejected");

    const dead = new ApiError("refused: E_UNAUTHORIZED (401)", "refused", 401);
    const deadHtml = renderToString(<Refusal error={dead} />);
    expect(deadHtml).toContain("Your access token was rejected");
  });

  it("C6: ToolCall's returned-refusal text names the wait only when the result carries one", () => {
    const withWait = returnedRefusalText(
      { code: "E_ESCROW_PENDING", detail: "escrow_pending", retryAfterSeconds: 30 },
      { error: "escrow_pending", code: "E_ESCROW_PENDING", retryAfterSeconds: 30 },
    );
    expect(withWait).toContain("E_ESCROW_PENDING");
    expect(withWait).toContain("retry after 30s");
    expect(withWait).toContain("escrow_pending");

    const noWait = returnedRefusalText(
      { code: "VALIDATION_FAILED", detail: "bad input", retryAfterSeconds: null },
      { error: "bad input", code: "VALIDATION_FAILED" },
    );
    expect(noWait).toContain("VALIDATION_FAILED");
    expect(noWait).not.toContain("retry after");
  });
});
