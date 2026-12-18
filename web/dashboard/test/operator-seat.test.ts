import { afterEach, describe, expect, it, vi } from "vitest";
import { onRequestPost as bindSession, onRequestDelete as releaseSession } from "../functions/api/session";
import { onRequestGet as readAuthSession } from "../functions/api/auth/session";
import { emailHashFor, keys, makeAccounts, type SessionRecord } from "../functions/lib/accounts";
import { podTokenFor } from "../functions/lib/bridge";
import { KV_BINDING, type KVStore } from "../functions/lib/kv";
import type { PagesContext } from "../functions/types";

/**
 * Admin-guest gap: an admin dashboard account can bind a short-lived,
 * scoped operator-seat token (vopcap_*) server-side. The token is checked
 * against the pod before storage, ordinary guests stay guest-only, and the
 * seat expires, idles out, releases, and drops on disable/demotion.
 */

const GUEST = "vguest_aaaaaaaaaaaaaaaaaaaaaaaa_" + "c".repeat(24);
const GUEST_B = "vguest_bbbbbbbbbbbbbbbbbbbbbbbb_" + "d".repeat(24);
const OPERATOR_TOKEN = "vopcap_aaaaaaaaaaaaaaaaaa_" + "b".repeat(64);
const OTHER_OPERATOR = "vopcap_cccccccccccccccccc_" + "d".repeat(64);
const MASTER_KEY = "pod-admin-key-abc123";

type Store = KVStore & { rows: Map<string, string> };

function memoryStore(): Store {
  const rows = new Map<string, string>();
  return {
    rows,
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
  method?: "GET" | "POST" | "DELETE",
  envExtra: Record<string, unknown> = {},
): PagesContext {
  const verb = method ?? (body === undefined ? "GET" : "POST");
  return {
    request: new Request("https://dash.example/api/session?p=local", {
      method: verb,
      headers: { "content-type": "application/json", Cookie: cookie },
      body: body === undefined ? undefined : JSON.stringify(body),
    }),
    env: {
      [KV_BINDING]: store,
      VANT_EMAIL_SALT: "salt",
      VANT_PROPERTY_LOCAL_ORIGIN: "https://pod.example",
      ...envExtra,
    },
    params: {},
  } as unknown as PagesContext;
}

function authCtx(store: KVStore, cookie: string, envExtra: Record<string, unknown> = {}): PagesContext {
  return {
    request: new Request("https://dash.example/api/auth/session?p=local", {
      method: "GET",
      headers: { Cookie: cookie },
    }),
    env: {
      [KV_BINDING]: store,
      VANT_EMAIL_SALT: "salt",
      VANT_PROPERTY_LOCAL_ORIGIN: "https://pod.example",
      ...envExtra,
    },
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

function stubPodVerify(ok = true) {
  const calls: Array<{ url: string; auth: string | null; body: unknown }> = [];
  vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
    const headers = new Headers(init.headers);
    let body: unknown = null;
    try {
      body = JSON.parse(String(init.body ?? "null"));
    } catch {
      body = null;
    }
    calls.push({ url: String(url), auth: headers.get("Authorization"), body });
    if (!ok) {
      return new Response(
        JSON.stringify({ jsonrpc: "2.0", error: { code: -32600, message: "Unauthorized" }, id: null }),
        { status: 401, headers: { "content-type": "application/json" } },
      );
    }
    return new Response(
      JSON.stringify({ jsonrpc: "2.0", id: null, result: { guests: [] } }),
      { status: 200, headers: { "content-type": "application/json" } },
    );
  });
  return calls;
}

function stubPodDown() {
  vi.stubGlobal("fetch", async () => {
    throw new Error("pod down");
  });
}

async function auditEvents(store: KVStore): Promise<Array<{ kind: string; detail: Record<string, unknown> }>> {
  const names = (await store.list("aud:")).map((r) => r.name);
  const out: Array<{ kind: string; detail: Record<string, unknown> }> = [];
  for (const name of names) {
    const raw = await store.get(name);
    if (!raw) continue;
    out.push(JSON.parse(raw) as { kind: string; detail: Record<string, unknown> });
  }
  return out;
}

function patchSession(store: Store, sid: string, fn: (rec: SessionRecord) => void): void {
  const key = keys.session(sid);
  const rec = JSON.parse(store.rows.get(key) as string) as SessionRecord;
  fn(rec);
  store.rows.set(key, JSON.stringify(rec));
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("operator seat binding", () => {
  it("verifies and binds a vopcap_ token server-side for an active admin session", async () => {
    const store = memoryStore();
    const admin = await sessionForEmail(store, "admin@x.dev");
    expect(admin.role).toBe("admin");
    const cookie = `bdash_session=${admin.sid}`;
    const podCalls = stubPodVerify(true);

    const res = await bindSession(
      ctx(store, cookie, { token: OPERATOR_TOKEN, seat: "operator" }),
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, bound: true, operator: true });

    expect(podCalls).toHaveLength(1);
    expect(podCalls[0].url).toBe("https://pod.example/mcp/exec");
    expect(podCalls[0].auth).toBe(`Bearer ${OPERATOR_TOKEN}`);
    expect(podCalls[0].body).toEqual({ tool: "guest_list", args: {} });

    const session = await makeAccounts(store, "salt").sessionFor(admin.sid);
    expect(session?.tokens["local"]).toBe(OPERATOR_TOKEN);
    expect(session?.seatKinds?.["local"]).toBe("operator");
    expect(typeof session?.seatExpiresAt?.["local"]).toBe("number");
    expect(typeof session?.seatLastUsedAt?.["local"]).toBe("number");

    const c = ctx(store, cookie);
    await expect(podTokenFor(c, c.request, "local")).resolves.toBe(OPERATOR_TOKEN);

    const probe = await readAuthSession(authCtx(store, cookie));
    expect(probe.status).toBe(200);
    expect(await probe.json()).toEqual({ role: "admin", bound: true, operator: true });

    const events = await auditEvents(store);
    const bound = events.find((e) => e.kind === "auth.seat.operator.bound");
    expect(bound?.detail).toEqual({ property: "local" });
    expect(JSON.stringify(events)).not.toContain(OPERATOR_TOKEN);
  });

  it("refuses the pod master key and vguest_ tokens as operator seats", async () => {
    const store = memoryStore();
    const admin = await sessionForEmail(store, "admin@x.dev");
    const cookie = `bdash_session=${admin.sid}`;
    const podCalls = stubPodVerify(true);

    for (const bad of [MASTER_KEY, GUEST]) {
      const res = await bindSession(ctx(store, cookie, { token: bad, seat: "operator" }));
      expect(res.status).toBe(400);
      expect(await errorCode(res)).toBe("E_OPERATOR_TOKEN_INVALID");
    }
    expect(podCalls).toHaveLength(0);
    const session = await makeAccounts(store, "salt").sessionFor(admin.sid);
    expect(session?.tokens["local"]).toBeUndefined();
    expect(session?.seatKinds).toBeUndefined();
    const refused = (await auditEvents(store)).filter((e) => e.kind === "auth.seat.operator.refused");
    expect(refused).toHaveLength(2);
    expect(refused.every((e) => e.detail.reason === "invalid_token")).toBe(true);
  });

  it("refuses operator-seat binding for a viewer account", async () => {
    const store = memoryStore();
    await sessionForEmail(store, "admin@x.dev");
    const viewer = await sessionForEmail(store, "viewer@x.dev");
    expect(viewer.role).toBe("viewer");
    const cookie = `bdash_session=${viewer.sid}`;
    const podCalls = stubPodVerify(true);

    const res = await bindSession(
      ctx(store, cookie, { token: OPERATOR_TOKEN, seat: "operator" }),
    );
    expect(res.status).toBe(403);
    expect(await errorCode(res)).toBe("E_FORBIDDEN");
    expect(podCalls).toHaveLength(0);
    const session = await makeAccounts(store, "salt").sessionFor(viewer.sid);
    expect(session?.tokens["local"]).toBeUndefined();
    const c = ctx(store, cookie);
    await expect(podTokenFor(c, c.request, "local")).resolves.toBeNull();
  });

  it("refuses operator-seat binding with no live admin session and sets no raw cookie", async () => {
    const store = memoryStore();
    const res = await bindSession(
      ctx(store, "", { token: OPERATOR_TOKEN, seat: "operator" }),
    );
    expect(res.status).toBe(401);
    expect(await errorCode(res)).toBe("E_NO_SESSION");
    expect(res.headers.get("Set-Cookie")).toBeNull();

    const stale = await bindSession(
      ctx(store, "bdash_session=bsess_gone", { token: OPERATOR_TOKEN, seat: "operator" }),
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
      ctx(store, `bdash_session=${admin.sid}`, { token: OPERATOR_TOKEN, seat: "operator" }),
    );
    expect(res.status).toBe(403);
    expect(await errorCode(res)).toBe("E_ACCOUNT_DISABLED");
    const session = await accounts.sessionFor(admin.sid);
    expect(session?.tokens["local"]).toBeUndefined();
  });

  it("verifies the token against the pod and refuses a pod refusal without binding", async () => {
    const store = memoryStore();
    const admin = await sessionForEmail(store, "admin@x.dev");
    const cookie = `bdash_session=${admin.sid}`;
    stubPodVerify(false);

    const res = await bindSession(
      ctx(store, cookie, { token: OPERATOR_TOKEN, seat: "operator" }),
    );
    expect(res.status).toBe(400);
    expect(await errorCode(res)).toBe("E_OPERATOR_REFUSED");
    const session = await makeAccounts(store, "salt").sessionFor(admin.sid);
    expect(session?.tokens["local"]).toBeUndefined();
    const refused = (await auditEvents(store)).find((e) => e.kind === "auth.seat.operator.refused");
    expect(refused?.detail.reason).toBe("pod_refused");
  });

  it("refuses typed when the pod cannot be reached or the origin is missing", async () => {
    const store = memoryStore();
    const admin = await sessionForEmail(store, "admin@x.dev");
    const cookie = `bdash_session=${admin.sid}`;
    stubPodDown();
    const down = await bindSession(ctx(store, cookie, { token: OPERATOR_TOKEN, seat: "operator" }));
    expect(down.status).toBe(503);
    expect(await errorCode(down)).toBe("E_OPERATOR_VERIFY_FAILED");

    const noOriginCtx = ctx(store, cookie, { token: OPERATOR_TOKEN, seat: "operator" });
    delete noOriginCtx.env["VANT_PROPERTY_LOCAL_ORIGIN"];
    const missing = await bindSession(noOriginCtx);
    expect(missing.status).toBe(503);
    expect(await errorCode(missing)).toBe("E_OPERATOR_VERIFY_FAILED");
  });

  it("releases the server-side seat on DELETE and writes an audit event", async () => {
    const store = memoryStore();
    const admin = await sessionForEmail(store, "admin@x.dev");
    const cookie = `bdash_session=${admin.sid}`;
    stubPodVerify(true);
    const bound = await bindSession(ctx(store, cookie, { token: OPERATOR_TOKEN, seat: "operator" }));
    expect(bound.status).toBe(200);

    const del = await releaseSession(ctx(store, cookie, undefined, "DELETE"));
    expect(del.status).toBe(200);
    expect(await del.json()).toEqual({ ok: true, released: "operator" });
    expect(del.headers.get("Set-Cookie")).toContain("vg_session_local=");
    const session = await makeAccounts(store, "salt").sessionFor(admin.sid);
    expect(session?.tokens["local"]).toBeUndefined();
    expect(session?.seatKinds).toBeUndefined();
    const c = ctx(store, cookie);
    await expect(podTokenFor(c, c.request, "local")).resolves.toBeNull();
    const probe = await readAuthSession(authCtx(store, cookie));
    expect(await probe.json()).toEqual({ role: "admin", bound: false, operator: false });
    const released = (await auditEvents(store)).find((e) => e.kind === "auth.seat.operator.released");
    expect(released?.detail).toMatchObject({ property: "local", reason: "user_release" });
  });

  it("honors operator TTL expiry and the idle timeout", async () => {
    const store = memoryStore();
    const admin = await sessionForEmail(store, "admin@x.dev");
    const cookie = `bdash_session=${admin.sid}`;
    stubPodVerify(true);
    await bindSession(ctx(store, cookie, { token: OPERATOR_TOKEN, seat: "operator" }));

    patchSession(store, admin.sid, (rec) => {
      rec.seatExpiresAt = { local: Date.now() - 1 };
    });
    const c = ctx(store, cookie);
    await expect(podTokenFor(c, c.request, "local")).resolves.toBeNull();
    expect((await makeAccounts(store, "salt").sessionFor(admin.sid))?.tokens["local"]).toBeUndefined();

    await bindSession(ctx(store, cookie, { token: OPERATOR_TOKEN, seat: "operator" }));
    patchSession(store, admin.sid, (rec) => {
      rec.seatLastUsedAt = { local: Date.now() - 61_000 };
    });
    const idleCtx = ctx(store, cookie, undefined, "GET", { VANT_OPERATOR_SEAT_IDLE_SECONDS: "60" });
    await expect(podTokenFor(idleCtx, idleCtx.request, "local")).resolves.toBeNull();
    expect((await makeAccounts(store, "salt").sessionFor(admin.sid))?.tokens["local"]).toBeUndefined();
  });

  it("drops a bound operator seat when the admin account is disabled", async () => {
    const store = memoryStore();
    const admin = await sessionForEmail(store, "admin@x.dev");
    const cookie = `bdash_session=${admin.sid}`;
    stubPodVerify(true);
    const bound = await bindSession(ctx(store, cookie, { token: OPERATOR_TOKEN, seat: "operator" }));
    expect(bound.status).toBe(200);
    const accounts = makeAccounts(store, "salt");
    const who = await accounts.accountFor(admin.sid);
    if (!who) throw new Error("expected account");
    await accounts.setAccountStatus(who.emailHash, "disabled");
    const session = await accounts.sessionFor(admin.sid);
    expect(session?.tokens["local"]).toBeUndefined();
    expect(session?.seatKinds).toBeUndefined();
    const c = ctx(store, cookie);
    await expect(podTokenFor(c, c.request, "local")).resolves.toBeNull();
  });

  it("clears and refuses an operator seat when the account role is lowered", async () => {
    const store = memoryStore();
    const admin = await sessionForEmail(store, "admin@x.dev");
    const cookie = `bdash_session=${admin.sid}`;
    stubPodVerify(true);
    await bindSession(ctx(store, cookie, { token: OPERATOR_TOKEN, seat: "operator" }));
    const eh = await emailHashFor("admin@x.dev", "salt");
    await store.put(keys.account(eh), JSON.stringify({ created: Date.now(), role: "viewer", status: "active" }));

    const c = ctx(store, cookie);
    await expect(podTokenFor(c, c.request, "local")).resolves.toBeNull();
    const session = await makeAccounts(store, "salt").sessionFor(admin.sid);
    expect(session?.tokens["local"]).toBeUndefined();
    const probe = await readAuthSession(authCtx(store, cookie));
    expect(await probe.json()).toEqual({ role: "viewer", bound: false, operator: false });
  });

  it("lets an ordinary guest bind replace an operator seat and clear its label", async () => {
    const store = memoryStore();
    const admin = await sessionForEmail(store, "admin@x.dev");
    const cookie = `bdash_session=${admin.sid}`;
    stubPodVerify(true);
    const operator = await bindSession(
      ctx(store, cookie, { token: OPERATOR_TOKEN, seat: "operator" }),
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

  it("prefers an active operator seat over an old tab's carried guest token", async () => {
    const store = memoryStore();
    const admin = await sessionForEmail(store, "admin@x.dev");
    const cookie = `bdash_session=${admin.sid}`;
    stubPodVerify(true);
    await bindSession(ctx(store, cookie, { token: OPERATOR_TOKEN, seat: "operator" }));

    const oldTab = ctx(store, cookie);
    const oldTabReq = new Request("https://dash.example/api/mcp/exec?p=local", {
      headers: { Cookie: cookie, Authorization: `Bearer ${GUEST}` },
    });
    await expect(podTokenFor(oldTab, oldTabReq, "local")).resolves.toBe(OPERATOR_TOKEN);

    const explicit = new Request("https://dash.example/api/mcp/exec?p=local", {
      headers: { Cookie: cookie, Authorization: `Bearer ${OTHER_OPERATOR}` },
    });
    await expect(podTokenFor(oldTab, explicit, "local")).resolves.toBe(OTHER_OPERATOR);

    // A guest seat has no operator override: an explicit guest bearer still wins.
    await bindSession(ctx(store, cookie, { token: GUEST }));
    const guestReq = new Request("https://dash.example/api/mcp/exec?p=local", {
      headers: { Cookie: cookie, Authorization: `Bearer ${GUEST_B}` },
    });
    await expect(podTokenFor(oldTab, guestReq, "local")).resolves.toBe(GUEST_B);
  });

  it("leaves ordinary guest binding behavior unchanged", async () => {
    const store = memoryStore();
    await sessionForEmail(store, "admin@x.dev");
    const second = await sessionForEmail(store, "viewer@x.dev");
    expect(second.role).toBe("viewer");
    const podCalls = stubPodVerify(true);

    const res = await bindSession(
      ctx(store, `bdash_session=${second.sid}`, { token: GUEST }),
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, bound: true });
    expect(podCalls).toHaveLength(1);
    expect(podCalls[0].body).toEqual({ tool: "brain_list", args: {} });

    const probe = await readAuthSession(authCtx(store, `bdash_session=${second.sid}`));
    expect(await probe.json()).toEqual({ role: "viewer", bound: true, operator: false });

    // Unbound legacy path still sets the raw token cookie.
    const anon = await bindSession(ctx(store, "", { token: GUEST }));
    expect(anon.status).toBe(200);
    expect(await anon.json()).toEqual({ ok: true, bound: false });
    expect(anon.headers.get("Set-Cookie")).toContain("vg_session_local=");
  });

  it("refuses a guest token the pod rejects and keeps the old seat", async () => {
    const store = memoryStore();
    const viewer = await sessionForEmail(store, "viewer@x.dev");
    const cookie = `bdash_session=${viewer.sid}`;
    stubPodVerify(false);

    const res = await bindSession(ctx(store, cookie, { token: GUEST }));
    expect(res.status).toBe(400);
    expect(await errorCode(res)).toBe("E_GUEST_REFUSED");
    const session = await makeAccounts(store, "salt").sessionFor(viewer.sid);
    expect(session?.tokens["local"]).toBeUndefined();
    const refused = (await auditEvents(store)).find((e) => e.kind === "auth.seat.guest.refused");
    expect(refused?.detail.reason).toBe("pod_refused");
  });

  it("refuses a guest bind when a proxy answers 200 with a non-JSON page", async () => {
    const store = memoryStore();
    const viewer = await sessionForEmail(store, "viewer@x.dev");
    const cookie = `bdash_session=${viewer.sid}`;
    vi.stubGlobal("fetch", async () =>
      new Response("<html><body>Sign in to this proxy</body></html>", {
        status: 200,
        headers: { "content-type": "text/html" },
      }),
    );

    const res = await bindSession(ctx(store, cookie, { token: GUEST }));
    expect(res.status).toBe(503);
    expect(await errorCode(res)).toBe("E_GUEST_VERIFY_FAILED");
  });

  it("refuses a guest bind when the pod cannot verify the token", async () => {
    const store = memoryStore();
    const viewer = await sessionForEmail(store, "viewer@x.dev");
    const cookie = `bdash_session=${viewer.sid}`;
    stubPodDown();
    const down = await bindSession(ctx(store, cookie, { token: GUEST }));
    expect(down.status).toBe(503);
    expect(await errorCode(down)).toBe("E_GUEST_VERIFY_FAILED");

    const noOrigin = ctx(store, cookie, { token: GUEST });
    delete noOrigin.env["VANT_PROPERTY_LOCAL_ORIGIN"];
    const missing = await bindSession(noOrigin);
    expect(missing.status).toBe(503);
    expect(await errorCode(missing)).toBe("E_GUEST_VERIFY_FAILED");
  });
});
