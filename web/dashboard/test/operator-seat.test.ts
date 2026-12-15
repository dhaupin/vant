import { describe, expect, it } from "vitest";
import { onRequestPost as bindSession } from "../functions/api/session";
import { onRequestGet as readAuthSession } from "../functions/api/auth/session";
import { makeAccounts } from "../functions/lib/accounts";
import { podTokenFor } from "../functions/lib/bridge";
import { KV_BINDING, type KVStore } from "../functions/lib/kv";
import type { PagesContext } from "../functions/types";

/**
 * Admin-guest gap: an admin dashboard account can bind the pod's shared
 * operator key as a SERVER-SIDE seat, so admin pod tools work without
 * weakening the guest rule. Ordinary guests still cannot manage guests.
 */

const GUEST = "vguest_" + "g".repeat(24);
const OPERATOR_KEY = "pod-admin-key-abc123";

function memoryStore(): KVStore {
  const rows = new Map<string, string>();
  return {
    async get(key) {
      return rows.get(key) ?? null;
    },
    async put(key, value, _options) {
      void _options;
      rows.set(key, value);
    },
    async delete(key) {
      rows.delete(key);
    },
    async list(prefix) {
      return [...rows.keys()].filter((k) => k.startsWith(prefix)).map((name) => ({ name }));
    },
  };
}

function ctx(
  store: KVStore,
  cookie: string,
  body?: unknown,
  method?: "GET" | "POST",
): PagesContext {
  const verb = method ?? (body === undefined ? "GET" : "POST");
  return {
    request: new Request("https://dash.example/api/session?p=local", {
      method: verb,
      headers: { "content-type": "application/json", Cookie: cookie },
      body: body === undefined ? undefined : JSON.stringify(body),
    }),
    env: { [KV_BINDING]: store, VANT_EMAIL_SALT: "salt" },
    params: {},
  } as unknown as PagesContext;
}

function authCtx(store: KVStore, cookie: string): PagesContext {
  return {
    request: new Request("https://dash.example/api/auth/session?p=local", {
      method: "GET",
      headers: { Cookie: cookie },
    }),
    env: { [KV_BINDING]: store, VANT_EMAIL_SALT: "salt" },
    params: {},
  } as unknown as PagesContext;
}

async function sessionForEmail(
  store: KVStore,
  email: string,
): Promise<{ sid: string; role: "admin" | "viewer" }> {
  const accounts = makeAccounts(store, "salt");
  const sent = await accounts.requestOtp(email);
  if (sent.verdict !== "send") throw new Error("expected send");
  const made = await accounts.verifyOtp(email, sent.code);
  if (made.verdict !== "ok") throw new Error("expected ok");
  return { sid: made.sessionId, role: made.account.role };
}

async function errorCode(res: Response): Promise<string | undefined> {
  return ((await res.json()) as { error?: string }).error;
}

describe("operator seat binding", () => {
  it("binds an operator key server-side for an active admin session", async () => {
    const store = memoryStore();
    const admin = await sessionForEmail(store, "admin@x.dev");
    expect(admin.role).toBe("admin");
    const cookie = `bdash_session=${admin.sid}`;

    const res = await bindSession(
      ctx(store, cookie, { token: OPERATOR_KEY, seat: "operator" }),
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, bound: true, operator: true });

    const session = await makeAccounts(store, "salt").sessionFor(admin.sid);
    expect(session?.tokens["local"]).toBe(OPERATOR_KEY);
    expect(session?.seatKinds?.["local"]).toBe("operator");

    const c = ctx(store, cookie);
    await expect(podTokenFor(c, c.request, "local")).resolves.toBe(OPERATOR_KEY);

    const probe = await readAuthSession(authCtx(store, cookie));
    expect(probe.status).toBe(200);
    expect(await probe.json()).toEqual({ role: "admin", bound: true, operator: true });
  });

  it("refuses operator-seat binding for a viewer account", async () => {
    const store = memoryStore();
    await sessionForEmail(store, "admin@x.dev");
    const viewer = await sessionForEmail(store, "viewer@x.dev");
    expect(viewer.role).toBe("viewer");
    const cookie = `bdash_session=${viewer.sid}`;

    const res = await bindSession(
      ctx(store, cookie, { token: OPERATOR_KEY, seat: "operator" }),
    );
    expect(res.status).toBe(403);
    expect(await errorCode(res)).toBe("E_FORBIDDEN");
    const session = await makeAccounts(store, "salt").sessionFor(viewer.sid);
    expect(session?.tokens["local"]).toBeUndefined();
    const c = ctx(store, cookie);
    await expect(podTokenFor(c, c.request, "local")).resolves.toBeNull();
  });

  it("refuses operator-seat binding with no live admin session and sets no raw cookie", async () => {
    const store = memoryStore();
    const res = await bindSession(
      ctx(store, "", { token: OPERATOR_KEY, seat: "operator" }),
    );
    expect(res.status).toBe(401);
    expect(await errorCode(res)).toBe("E_NO_SESSION");
    expect(res.headers.get("Set-Cookie")).toBeNull();

    const stale = await bindSession(
      ctx(store, "bdash_session=bsess_gone", { token: OPERATOR_KEY, seat: "operator" }),
    );
    expect(stale.status).toBe(401);
    expect(await errorCode(stale)).toBe("E_NO_SESSION");
  });

  it("refuses operator-seat binding for a disabled admin account", async () => {
    const store = memoryStore();
    const admin = await sessionForEmail(store, "admin@x.dev");
    const accounts = makeAccounts(store, "salt");
    const who = await accounts.accountFor(admin.sid);
    if (!who) throw new Error("expected account");
    await accounts.setAccountStatus(who.emailHash, "disabled");

    const res = await bindSession(
      ctx(store, `bdash_session=${admin.sid}`, { token: OPERATOR_KEY, seat: "operator" }),
    );
    expect(res.status).toBe(403);
    expect(await errorCode(res)).toBe("E_ACCOUNT_DISABLED");
    const session = await accounts.sessionFor(admin.sid);
    expect(session?.tokens["local"]).toBeUndefined();
  });

  it("rejects a vguest_ guest token as an operator key", async () => {
    const store = memoryStore();
    const admin = await sessionForEmail(store, "admin@x.dev");
    const res = await bindSession(
      ctx(store, `bdash_session=${admin.sid}`, { token: GUEST, seat: "operator" }),
    );
    expect(res.status).toBe(400);
    expect(await errorCode(res)).toBe("E_OPERATOR_TOKEN_INVALID");
    const session = await makeAccounts(store, "salt").sessionFor(admin.sid);
    expect(session?.tokens["local"]).toBeUndefined();
    expect(session?.seatKinds).toBeUndefined();
  });

  it("drops a bound operator seat when the admin account is disabled", async () => {
    const store = memoryStore();
    const admin = await sessionForEmail(store, "admin@x.dev");
    const cookie = `bdash_session=${admin.sid}`;
    const bound = await bindSession(
      ctx(store, cookie, { token: OPERATOR_KEY, seat: "operator" }),
    );
    expect(bound.status).toBe(200);
    const accounts = makeAccounts(store, "salt");
    const who = await accounts.accountFor(admin.sid);
    if (!who) throw new Error("expected account");
    await accounts.setAccountStatus(who.emailHash, "disabled");
    const c = ctx(store, cookie);
    await expect(podTokenFor(c, c.request, "local")).resolves.toBeNull();
  });

  it("lets an ordinary guest bind replace an operator seat and clear its label", async () => {
    const store = memoryStore();
    const admin = await sessionForEmail(store, "admin@x.dev");
    const cookie = `bdash_session=${admin.sid}`;
    const operator = await bindSession(
      ctx(store, cookie, { token: OPERATOR_KEY, seat: "operator" }),
    );
    expect(operator.status).toBe(200);

    const guest = await bindSession(ctx(store, cookie, { token: GUEST }));
    expect(guest.status).toBe(200);
    expect(await guest.json()).toEqual({ ok: true, bound: true });

    const session = await makeAccounts(store, "salt").sessionFor(admin.sid);
    expect(session?.tokens["local"]).toBe(GUEST);
    expect(session?.seatKinds).toBeUndefined();

    const probe = await readAuthSession(authCtx(store, cookie));
    expect(await probe.json()).toEqual({ role: "admin", bound: true, operator: false });
    const c = ctx(store, cookie);
    await expect(podTokenFor(c, c.request, "local")).resolves.toBe(GUEST);
  });

  it("leaves ordinary guest binding behavior unchanged", async () => {
    const store = memoryStore();
    const viewer = await sessionForEmail(store, "admin@x.dev");
    const second = await sessionForEmail(store, "viewer@x.dev");
    expect(second.role).toBe("viewer");

    const res = await bindSession(
      ctx(store, `bdash_session=${second.sid}`, { token: GUEST }),
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, bound: true });

    const probe = await readAuthSession(authCtx(store, `bdash_session=${second.sid}`));
    expect(await probe.json()).toEqual({ role: "viewer", bound: true, operator: false });

    // Unbound legacy path still sets the raw token cookie.
    const anon = await bindSession(ctx(store, "", { token: GUEST }));
    expect(anon.status).toBe(200);
    expect(await anon.json()).toEqual({ ok: true, bound: false });
    expect(anon.headers.get("Set-Cookie")).toContain("vg_session_local=");
    void viewer;
  });
});
