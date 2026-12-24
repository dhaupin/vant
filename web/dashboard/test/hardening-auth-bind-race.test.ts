import { afterEach, describe, expect, it, vi } from "vitest";
import { onRequestPost as bindSession } from "../functions/api/session";
import { keys, makeAccounts } from "../functions/lib/accounts";
import { KV_BINDING, type KVStore } from "../functions/lib/kv";
import type { PagesContext } from "../functions/types";

/**
 * Hardening pin: a seat bind must never answer bound:true for a seat that
 * was not stored. If the dashboard session ends during the pod's token
 * verify round trip, accounts.bindToken returns false; the route used to
 * ignore that boolean and still answer { ok: true, bound: true }.
 */

const GUEST = "vguest_aaaaaaaaaaaaaaaaaaaaaaaa_" + "c".repeat(24);
const OPERATOR_TOKEN = "vopcap_aaaaaaaaaaaaaaaaaa_" + "b".repeat(64);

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

async function adminSession(store: Store): Promise<string> {
  const accounts = makeAccounts(store, "salt");
  const sent = await accounts.requestOtp("admin@x.dev");
  if (sent.verdict !== "send") throw new Error("expected send");
  const made = await accounts.verifyOtp("admin@x.dev", sent.code);
  if (made.verdict !== "ok") throw new Error("expected ok");
  return made.sessionId;
}

function ctx(store: KVStore, sid: string, body: unknown): PagesContext {
  return {
    request: new Request("https://dash.example/api/session?p=local", {
      method: "POST",
      headers: { "content-type": "application/json", Cookie: `bdash_session=${sid}` },
      body: JSON.stringify(body),
    }),
    env: {
      [KV_BINDING]: store,
      VANT_EMAIL_SALT: "salt",
      VANT_PROPERTY_LOCAL_ORIGIN: "https://pod.example",
    },
    params: {},
  } as unknown as PagesContext;
}

/** The pod accepts the token; during that round trip the session row ends. */
function stubVerifyEndsSession(store: Store, sid: string): void {
  vi.stubGlobal("fetch", async () => {
    store.rows.delete(keys.session(sid));
    return new Response(JSON.stringify({ jsonrpc: "2.0", id: null, result: { guests: [] } }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  });
}

afterEach(() => vi.unstubAllGlobals());

describe("seat bind after the session ends mid-verify", () => {
  it("operator bind answers 401 E_NO_SESSION instead of bound:true", async () => {
    const store = memoryStore();
    const sid = await adminSession(store);
    stubVerifyEndsSession(store, sid);
    const res = await bindSession(ctx(store, sid, { token: OPERATOR_TOKEN, seat: "operator" }));
    expect(res.status).toBe(401);
    expect(((await res.json()) as { error?: string }).error).toBe("E_NO_SESSION");
    expect(store.rows.has(keys.session(sid))).toBe(false);
  });

  it("guest bind answers 401 E_NO_SESSION instead of bound:true", async () => {
    const store = memoryStore();
    const sid = await adminSession(store);
    stubVerifyEndsSession(store, sid);
    const res = await bindSession(ctx(store, sid, { token: GUEST }));
    expect(res.status).toBe(401);
    expect(((await res.json()) as { error?: string }).error).toBe("E_NO_SESSION");
    expect(store.rows.has(keys.session(sid))).toBe(false);
  });
});
