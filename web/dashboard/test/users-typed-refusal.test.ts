import { afterEach, describe, expect, it, vi } from "vitest";
import { ApiError, exec, setUserStatus, users } from "../src/api";
import { formatCreated } from "../src/modules/users";

/**
 * The users module (src/modules/users) renders the admin gate's typed
 * refusals in plain words by keying on the code in the ApiError message:
 * E_FORBIDDEN -> "this surface is admin-only ...", E_NO_SESSION -> "you are
 * signed out ...". Regression: readJson never read the refusal body and
 * shortRefusal answered every 401/403 with the same code-less line, so
 * neither branch could ever fire - a signed-in viewer and a signed-out
 * visitor both got the same generic refusal.
 */

async function refusalOf(p: Promise<unknown>): Promise<ApiError> {
  try {
    await p;
  } catch (e) {
    return e as ApiError;
  }
  throw new Error("expected a refusal");
}

afterEach(() => vi.unstubAllGlobals());

describe("users(): the admin gate's typed refusal reaches the module", () => {
  it("403 E_FORBIDDEN keeps its code and permission wording", async () => {
    vi.stubGlobal("fetch", vi.fn(async () =>
      new Response(JSON.stringify({ error: "E_FORBIDDEN", detail: "this surface is admin-only", support: null }), { status: 403 }),
    ));
    const err = await refusalOf(users());
    expect(err.status).toBe(403);
    expect(err.message).toContain("E_FORBIDDEN");
    expect(err.message).toContain("does not have permission");
  });

  it("401 E_NO_SESSION keeps its code", async () => {
    vi.stubGlobal("fetch", vi.fn(async () =>
      new Response(JSON.stringify({ error: "E_NO_SESSION", detail: "no live dashboard session" }), { status: 401 }),
    ));
    const err = await refusalOf(users());
    expect(err.message).toContain("E_NO_SESSION");
    expect(err.message).toContain("Sign in again");
  });

  it("formats valid created dates and never throws on bad rows", () => {
    expect(formatCreated(Date.parse("2026-12-16T12:00:00.000Z"))).toBe("2026-12-16");
    expect(formatCreated(Number.NaN)).toBe("date not reported");
    expect(formatCreated(undefined)).toBe("date not reported");
    expect(formatCreated(8.64e15 + 1)).toBe("date not reported");
  });

  it("a code-less 401 keeps the plain sign-in line", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response("unauthorized", { status: 401 })));
    const err = await refusalOf(users());
    expect(err.message).toBe("The pod refused this sign-in (HTTP 401). Sign in again or paste a fresh access token.");
  });
});

describe("setUserStatus(): account refusals keep the dashboard's detail", () => {
  it("shows the self-disable explanation and typed code", async () => {
    vi.stubGlobal("fetch", vi.fn(async () =>
      new Response(
        JSON.stringify({
          error: "E_SELF_DISABLE",
          detail: "You cannot disable your own account. Ask another admin to do it.",
        }),
        { status: 400 },
      ),
    ));
    const err = await refusalOf(setUserStatus("a".repeat(32), "disabled"));
    expect(err.status).toBe(400);
    expect(err.code).toBe("E_SELF_DISABLE");
    expect(err.message).toContain("You cannot disable your own account");
    expect(err.message).toContain("(E_SELF_DISABLE)");
    expect(err.message).not.toContain("The pod refused");
  });

  it("shows the protected-admin and unknown-account explanations", async () => {
    vi.stubGlobal("fetch", vi.fn(async () =>
      new Response(
        JSON.stringify({
          error: "E_ADMIN_PROTECTED",
          detail: "This account is the main admin set by BOLETE_ADMIN_ACCOUNT, so it cannot be disabled.",
        }),
        { status: 409 },
      ),
    ));
    const protectedErr = await refusalOf(setUserStatus("b".repeat(32), "disabled"));
    expect(protectedErr.message).toContain("main admin set by BOLETE_ADMIN_ACCOUNT");
    expect(protectedErr.code).toBe("E_ADMIN_PROTECTED");

    vi.stubGlobal("fetch", vi.fn(async () =>
      new Response(
        JSON.stringify({ error: "E_NO_ACCOUNT", detail: "No account matches that user. Refresh the list and try again." }),
        { status: 404 },
      ),
    ));
    const missingErr = await refusalOf(setUserStatus("c".repeat(32), "active"));
    expect(missingErr.message).toContain("No account matches that user");
    expect(missingErr.code).toBe("E_NO_ACCOUNT");
  });

  it("accepts the dashboard's {ok:true} success reply", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ ok: true }), { status: 200 })));
    await expect(setUserStatus("d".repeat(32), "active")).resolves.toBeUndefined();
  });
});

describe("door refusals keep the plain detail next to the typed code", () => {
  it("400 body with code and detail names both", async () => {
    vi.stubGlobal("fetch", vi.fn(async () =>
      new Response(
        JSON.stringify({ code: "E_NOT_READY", detail: "The pod is still starting. Wait a moment." }),
        { status: 400 },
      ),
    ));
    const err = await refusalOf(exec("brain_list", {}));
    expect(err.status).toBe(400);
    expect(err.code).toBe("E_NOT_READY");
    expect(err.message).toContain("The pod is still starting");
    expect(err.message).toContain("E_NOT_READY");
  });

  it("403 body with table code and detail keeps both", async () => {
    vi.stubGlobal("fetch", vi.fn(async () =>
      new Response(
        JSON.stringify({ code: "PERMISSION_DENIED", detail: "You need the admin role to change another account." }),
        { status: 403 },
      ),
    ));
    const err = await refusalOf(users());
    expect(err.message).toContain("You need the admin role");
    expect(err.message).toContain("PERMISSION_DENIED");
    expect(err.message).toContain("does not have permission");
  });

  it("429 body keeps the friendly wait wording and the typed code", async () => {
    vi.stubGlobal("fetch", vi.fn(async () =>
      new Response(
        JSON.stringify({ code: "RATE_LIMIT_EXCEEDED", detail: "Slow down for a moment." }),
        { status: 429 },
      ),
    ));
    const err = await refusalOf(exec("brain_list", {}));
    expect(err.message).toContain("too many requests");
    expect(err.message).toContain("RATE_LIMIT_EXCEEDED");
    expect(err.message).toContain("Slow down for a moment");
    expect(err.message).toContain("Wait a moment");
    expect(err.message).not.toContain("..");
  });
});
