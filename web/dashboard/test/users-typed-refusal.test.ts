import { afterEach, describe, expect, it, vi } from "vitest";
import { ApiError, users } from "../src/api";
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
