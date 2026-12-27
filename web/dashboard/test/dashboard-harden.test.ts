import { afterEach, describe, expect, it, vi } from "vitest";
import { onRequest as buildRequest } from "../functions/api/build";
import * as usersRoute from "../functions/api/users";
import { onRequestGet as exportEvidenceRoute } from "../functions/api/compliance/export";
import { CODES } from "../functions/lib/adapter-contract.cjs";
import { breakerNote } from "../functions/lib/bridge";
import { EmailDeliveryError, sendOtpEmail } from "../functions/lib/email";
import { KV_BINDING, storeFor } from "../functions/lib/kv";
import type { PagesContext } from "../functions/types";
import { toolLabel } from "../src/frame/ToolCall";
import { familyLabel, familyRoute } from "../src/modules/live-board";
import { natureFamilyLabel } from "../src/modules/nature";
import { workRefusalText } from "../src/modules/workbench/model";

/**
 * Dashboard hardening pins (T1098-VANT-VRKEF).
 *
 * C1 - methods() dispatches on own properties: an HTTP method token such as
 *      "constructor", "toString", "hasOwnProperty" or "valueOf" must answer the
 *      typed 405 instead of resolving Object.prototype and being called as a
 *      handler (pre-fix: returns the context/boolean/string or throws).
 * C2 - POST /api/users' dispatcher keeps the same 405 Allow header as every
 *      other API route.
 * C3 - the KV adapter skips malformed rows in an array/page answer and treats
 *      a null page as an empty list instead of throwing a raw TypeError at
 *      /api/users or /api/audit.
 * C4 - the OTP sender cancels every provider answer body (success and refusal)
 *      and never follows a provider redirect with its bearer credential.
 * C5 - the compliance export refuses pod 3xx answers with redirect: "manual",
 *      names the redirect in its typed 502, and counts it as a breaker failure
 *      (five redirects open the breaker; the sixth call fetches nothing).
 * C6 - toolLabel ignores Object.prototype keys in pod tool names.
 * C7 - live-board familyLabel/familyRoute ignore Object.prototype keys in the
 *      pod's SSE tapType (pre-fix: familyRoute returns a function, crashing the
 *      drawer's AppLink; familyLabel can return an object/function child).
 * C8 - natureFamilyLabel ignores Object.prototype keys in event family names.
 * C9 - workRefusalText ignores Object.prototype keys in pod audit codes.
 *
 * Every finding-shaped pin fails on the pre-fix files and passes here; the
 * control assertions (GET /api/build, valid KV rows, known labels) hold both
 * ways.
 */

afterEach(() => {
  vi.unstubAllGlobals();
});

function context(
  method: string,
  path: string,
  env: Record<string, unknown> = {},
  headers: Record<string, string> = {},
): PagesContext {
  return {
    request: new Request(`https://dash.example${path}`, { method, headers }),
    env,
    params: {},
  } as unknown as PagesContext;
}

describe("C1/C2: API method dispatch", () => {
  for (const method of ["constructor", "toString", "hasOwnProperty", "valueOf"]) {
    it(`answers 405 JSON for the prototype-named method ${method}`, async () => {
      const res = (await buildRequest(context(method, "/api/build"))) as Response;
      expect(res).toBeInstanceOf(Response);
      expect(res.status).toBe(405);
      expect(res.headers.get("content-type")).toContain("application/json");
      expect(res.headers.get("allow")).toBe("GET");
      expect(await res.json()).toEqual({ error: "E_METHOD_NOT_ALLOWED", allow: "GET" });
    });
  }

  it("a real GET still reaches the build handler (control)", async () => {
    const res = await buildRequest(context("GET", "/api/build"));
    expect(res.status).toBe(200);
    expect(await res.json()).toHaveProperty("stamp");
  });

  it("POST /api/users' 405 carries the Allow header like the other routes", async () => {
    const res = await usersRoute.onRequest(context("PATCH", "/api/users"));
    expect(res.status).toBe(405);
    expect(res.headers.get("allow")).toBe("GET, POST");
    expect(res.headers.get("content-type")).toContain("application/json");
    expect(await res.json()).toEqual({ error: "E_METHOD_NOT_ALLOWED", allow: "GET, POST" });
  });
});

describe("C3: BOLETE_KV list adapter tolerates hostile shapes", () => {
  function kvWithList(list: (options: unknown) => unknown) {
    return {
      get: () => Promise.resolve(null),
      put: () => Promise.resolve(),
      delete: () => Promise.resolve(),
      list,
    };
  }

  it("skips null, primitive and non-string-name rows in an array answer", async () => {
    const binding = kvWithList(() =>
      Promise.resolve([
        null,
        "not-an-object",
        { name: 7 },
        { name: "acct:ok" },
        { name: "__proto__" },
      ]),
    );
    const store = storeFor(context("GET", "/api/users", { [KV_BINDING]: binding }));
    await expect(store.list("acct:")).resolves.toEqual([
      { name: "acct:ok" },
      { name: "__proto__" },
    ]);
  });

  it("treats a null page answer as an empty list, not a raw TypeError", async () => {
    const binding = kvWithList(() => Promise.resolve(null));
    const store = storeFor(context("GET", "/api/users", { [KV_BINDING]: binding }));
    await expect(store.list("acct:")).resolves.toEqual([]);
  });

  it("walks a valid page object and skips malformed keys (control)", async () => {
    const binding = kvWithList(() =>
      Promise.resolve({ keys: [null, { name: "acct:page1" }, { name: 12 }], list_complete: true }),
    );
    const store = storeFor(context("GET", "/api/users", { [KV_BINDING]: binding }));
    await expect(store.list("acct:")).resolves.toEqual([{ name: "acct:page1" }]);
  });
});

describe("C4: OTP sender discards provider bodies and refuses redirects", () => {
  function streamResponse(status: number): { res: Response; wasCancelled: () => boolean } {
    let cancelled = false;
    const body = new ReadableStream<Uint8Array>({
      cancel() {
        cancelled = true;
      },
    });
    return { res: new Response(body, { status }), wasCancelled: () => cancelled };
  }

  const message = { to: "u@x.dev", code: "123456", ttlMinutes: 10 };

  it("Resend success cancels the body and sends redirect: manual", async () => {
    const { res, wasCancelled } = streamResponse(200);
    const spy = vi.fn(async () => res);
    vi.stubGlobal("fetch", spy);
    await sendOtpEmail(
      context("POST", "/api/auth/request-otp", { RESEND_API_KEY: "rk", EMAIL_FROM: "a@b.co" }),
      message,
    );
    expect(spy).toHaveBeenCalledTimes(1);
    expect((spy.mock.calls[0][1] as RequestInit | undefined)?.redirect).toBe("manual");
    expect(wasCancelled()).toBe(true);
  });

  it("Resend sends a fixed User-Agent header", async () => {
    const spy = vi.fn(async () => new Response(null, { status: 200 }));
    vi.stubGlobal("fetch", spy);
    await sendOtpEmail(
      context("POST", "/api/auth/request-otp", { RESEND_API_KEY: "rk", EMAIL_FROM: "a@b.co" }),
      message,
    );
    const init = spy.mock.calls[0][1] as RequestInit | undefined;
    expect((init?.headers as Record<string, string>)["User-Agent"]).toBe("vant-dashboard");
  });

  it("email webhook sends a fixed User-Agent header", async () => {
    const spy = vi.fn(async () => new Response(null, { status: 200 }));
    vi.stubGlobal("fetch", spy);
    await sendOtpEmail(
      context("POST", "/api/auth/request-otp", {
        EMAIL_WEBHOOK_URL: "https://mail.example/hook",
        EMAIL_WEBHOOK_TOKEN: "tok",
      }),
      message,
    );
    const init = spy.mock.calls[0][1] as RequestInit | undefined;
    expect((init?.headers as Record<string, string>)["User-Agent"]).toBe("vant-dashboard");
  });

  it("webhook refusal cancels the body and sends redirect: manual", async () => {
    const { res, wasCancelled } = streamResponse(500);
    const spy = vi.fn(async () => res);
    vi.stubGlobal("fetch", spy);
    await expect(
      sendOtpEmail(
        context("POST", "/api/auth/request-otp", {
          EMAIL_WEBHOOK_URL: "https://mail.example/hook",
          EMAIL_WEBHOOK_TOKEN: "tok",
        }),
        message,
      ),
    ).rejects.toBeInstanceOf(EmailDeliveryError);
    expect(spy).toHaveBeenCalledTimes(1);
    expect((spy.mock.calls[0][1] as RequestInit | undefined)?.redirect).toBe("manual");
    expect(wasCancelled()).toBe(true);
  });
});

describe("C5: compliance export refuses pod redirects", () => {
  it("answers typed 502 on 3xx, counts it as a breaker failure, and never follows", async () => {
    const property = `harden-redirect-${Date.now().toString(36)}`;
    const env = {
      VANT_EDGE_RATE_PER_MIN: "10000",
      [`VANT_PROPERTY_${property.toUpperCase().replace(/-/g, "_")}_ORIGIN`]: "https://pod.example",
    };
    const spy = vi.fn(
      async () =>
        new Response(null, {
          status: 302,
          headers: { location: "https://evil.example/steal" },
        }),
    );
    vi.stubGlobal("fetch", spy);
    const call = (index: number) =>
      exportEvidenceRoute(
        context(
          "GET",
          `/api/compliance/export?p=${property}&pack=iso27001-baseline`,
          env,
          {
            Authorization: "Bearer pod-token-value",
            "CF-Connecting-IP": `198.51.100.${210 + index}`,
          },
        ),
      );
    try {
      const first = await call(1);
      const body = (await first.json()) as Record<string, unknown>;
      expect(first.status).toBe(502);
      expect(body.error).toBe(CODES.UPSTREAM_ERROR);
      expect(String(body.detail)).toContain("redirect");
      expect(spy).toHaveBeenCalledTimes(1);
      expect((spy.mock.calls[0][1] as RequestInit | undefined)?.redirect).toBe("manual");
      expect(spy.mock.calls[0][0]).toBe("https://pod.example/mcp/exec");

      for (let i = 2; i <= 5; i += 1) {
        const next = await call(i);
        expect(next.status).toBe(502);
        await next.body?.cancel();
      }
      expect(spy).toHaveBeenCalledTimes(5);

      const blocked = await call(6);
      expect(blocked.status).toBe(503);
      expect(((await blocked.json()) as Record<string, unknown>).error).toBe(CODES.BREAKER);
      expect(spy).toHaveBeenCalledTimes(5);
    } finally {
      breakerNote(property, true);
    }
  });
});

describe("C6-C9: pod-supplied names never resolve Object.prototype lookups", () => {
  it("toolLabel falls back to the description or null for prototype keys", () => {
    for (const name of ["constructor", "toString", "hasOwnProperty", "__proto__"]) {
      expect(toolLabel(name)).toBeNull();
    }
    expect(toolLabel("constructor", "Reads docs")).toBe("Reads docs");
    expect(toolLabel("escrow_create")).toBe("Create a budget");
  });

  it("live-board familyLabel and familyRoute treat prototype keys as plain text/none", () => {
    expect(familyLabel("constructor")).toBe("constructor");
    expect(familyLabel("toString")).toBe("toString");
    expect(familyLabel("__proto__")).toBe("__proto__");
    expect(familyRoute("constructor")).toBeUndefined();
    expect(familyRoute("toString")).toBeUndefined();
    expect(familyRoute("__proto__")).toBeUndefined();
    expect(familyLabel("task")).toBe("Work");
    expect(familyRoute("task")).toBe("/work");
  });

  it("natureFamilyLabel and workRefusalText ignore prototype keys", () => {
    expect(natureFamilyLabel("constructor")).toBe("constructor");
    expect(natureFamilyLabel("toString")).toBe("toString");
    expect(natureFamilyLabel("leisure")).toBe("Leisure");
    expect(workRefusalText("constructor")).toBe("The pod refused this task.");
    expect(workRefusalText("toString")).toBe("The pod refused this task.");
    expect(workRefusalText("E_DELEGATE_REFUSED")).toBe("The pod refused this assignment.");
  });
});
