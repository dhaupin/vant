import { afterEach, describe, expect, it, vi } from "vitest";
import { onRequestPost as relayPost } from "../functions/api/r/relay";
import { onRequestPost as requestOtp } from "../functions/api/auth/request-otp";
import { onRequestPost as verifyOtp } from "../functions/api/auth/verify-otp";
import { onRequestGet as authSessionGet, onRequestDelete as authSessionDelete } from "../functions/api/auth/session";
import { onRequestGet as usersGet } from "../functions/api/users";
import { onRequestPost as setStatusPost } from "../functions/api/users/set-status";
import { onRequestGet as auditGet } from "../functions/api/audit";
import { makeAccounts } from "../functions/lib/accounts";
import { KV_BINDING, storeFor, type KVStore } from "../functions/lib/kv";
import { signOutSession } from "../src/frame/sign-out";
import { actions, getState } from "../src/state";
import type { PagesContext } from "../functions/types";

/**
 * Wave v5 web hardening pins:
 *  1. The relay browser lane parses Authorization strictly as Bearer and
 *     requires a resolved seat before forwarding. A bare vguest_/vopcap_
 *     prefix or malformed header refuses before any pod fetch.
 *  2. Configured KV failures map to a typed 503 JSON with Cache-Control:
 *     no-store on request-otp, verify-otp, auth/session, users, set-status
 *     and audit instead of an unhandled rejection or raw 500.
 *  3. Account sign-out expires every vg_session_* cookie named in the request,
 *     and tab-only client sign-out clears every property token/seat.
 */

function memoryStore(): KVStore {
  const rows = new Map<string, string>();
  return {
    async get(key) {
      return rows.get(key) ?? null;
    },
    async put(key, value) {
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

function failingBinding() {
  const fail = () => Promise.reject(new Error("kv unavailable"));
  return { get: fail, put: fail, delete: fail, list: fail };
}

function pages(url: string, init: RequestInit, env: Record<string, unknown>): PagesContext {
  return {
    request: new Request(url, init),
    env,
    params: {},
  } as unknown as PagesContext;
}

function relayCall() {
  return {
    event: "relay.call",
    from: "crew",
    ts: Date.now(),
    nonce: "n1",
    payload: { tool: "brain_write", args: { name: "a.md", content: "x" } },
    v: { major: 2 },
  };
}

const SIGN_OUT_COOKIE = "vg_session_staging=vguest_staging_live";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  actions.clearAccount();
});

describe("relay browser lane strict Bearer auth", () => {
  it("refuses a bare vguest_ Authorization header before any pod fetch", async () => {
    const fetchSpy = vi.fn();
    vi.stubGlobal("fetch", fetchSpy);
    const res = await relayPost(pages("https://dash.example/api/r/relay?p=local", {
      method: "POST",
      headers: { "content-type": "application/json", Authorization: "vguest_bare_prefix" },
      body: JSON.stringify(relayCall()),
    }, {
      VANT_RELAY_ENABLED: "1",
      VANT_PROPERTY_LOCAL_ORIGIN: "https://pod.example.com",
      VANT_EDGE_RATE_PER_MIN: "10000",
    }));
    expect(res.status).toBe(401);
    expect(((await res.json()) as { error?: string }).error).toBe("E_RELAY_AUTH_INVALID");
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("refuses a malformed Authorization scheme before any pod fetch", async () => {
    const fetchSpy = vi.fn();
    vi.stubGlobal("fetch", fetchSpy);
    const res = await relayPost(pages("https://dash.example/api/r/relay?p=local", {
      method: "POST",
      headers: { "content-type": "application/json", Authorization: "Basic dXNlcjpwYXNz" },
      body: JSON.stringify(relayCall()),
    }, {
      VANT_RELAY_ENABLED: "1",
      VANT_PROPERTY_LOCAL_ORIGIN: "https://pod.example.com",
      VANT_EDGE_RATE_PER_MIN: "10000",
    }));
    expect(res.status).toBe(401);
    expect(((await res.json()) as { error?: string }).error).toBe("E_RELAY_AUTH_INVALID");
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("control: a valid Bearer seat token still forwards with Authorization", async () => {
    const seen: Array<string | null> = [];
    vi.stubGlobal("fetch", async (_url: string, init: RequestInit) => {
      seen.push(new Headers(init.headers).get("Authorization"));
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    });
    const res = await relayPost(pages("https://dash.example/api/r/relay?p=local", {
      method: "POST",
      headers: { "content-type": "application/json", Authorization: "Bearer vguest_valid_seat" },
      body: JSON.stringify(relayCall()),
    }, {
      VANT_RELAY_ENABLED: "1",
      VANT_PROPERTY_LOCAL_ORIGIN: "https://pod.example.com",
      VANT_EDGE_RATE_PER_MIN: "10000",
    }));
    expect(res.status).toBe(200);
    expect(seen.length).toBeGreaterThan(0);
    expect(seen.every((h) => h === "Bearer vguest_valid_seat")).toBe(true);
  });
});

describe("KV failure mapping returns typed 503 JSON with no-store", () => {
  const baseEnv = (binding: unknown) => ({
    [KV_BINDING]: binding,
    VANT_EMAIL_SALT: "salt",
    VANT_EDGE_RATE_PER_MIN: "10000",
  });

  async function expectStoreFailure(res: Response) {
    expect(res.status).toBe(503);
    expect(res.headers.get("content-type")).toContain("application/json");
    expect(res.headers.get("cache-control")).toBe("no-store");
    const body = (await res.json()) as { error?: string };
    expect(body.error).toBe("E_STORE_FAILURE");
  }

  it("request-otp maps a failing KV get to 503", async () => {
    const res = await requestOtp(pages("https://dash.example/api/auth/request-otp", {
      method: "POST",
      headers: { "content-type": "application/json", "CF-Connecting-IP": "198.51.100.201" },
      body: JSON.stringify({ email: "user@example.com" }),
    }, baseEnv(failingBinding())));
    await expectStoreFailure(res);
  });

  it("verify-otp maps a failing KV get to 503", async () => {
    const res = await verifyOtp(pages("https://dash.example/api/auth/verify-otp", {
      method: "POST",
      headers: { "content-type": "application/json", "CF-Connecting-IP": "198.51.100.202" },
      body: JSON.stringify({ email: "user@example.com", code: "123456" }),
    }, baseEnv(failingBinding())));
    await expectStoreFailure(res);
  });

  it("auth/session GET and DELETE map a failing KV read to 503", async () => {
    for (const [method, ip] of [["GET", "198.51.100.203"], ["DELETE", "198.51.100.204"]] as const) {
      const res = await (method === "GET" ? authSessionGet : authSessionDelete)(pages(
        "https://dash.example/api/auth/session?p=local",
        { method, headers: { Cookie: "bdash_session=bsess_fake", "CF-Connecting-IP": ip } },
        baseEnv(failingBinding()),
      ));
      await expectStoreFailure(res);
    }
  });

  it("users and set-status map failing admin-gate KV reads to 503", async () => {
    const usersRes = await usersGet(pages("https://dash.example/api/users", {
      method: "GET",
      headers: { Cookie: "bdash_session=bsess_fake", "CF-Connecting-IP": "198.51.100.205" },
    }, baseEnv(failingBinding())));
    await expectStoreFailure(usersRes);

    const statusRes = await setStatusPost(pages("https://dash.example/api/users/set-status", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        Cookie: "bdash_session=bsess_fake",
        "CF-Connecting-IP": "198.51.100.206",
      },
      body: JSON.stringify({ emailHash: "a".repeat(32), status: "disabled" }),
    }, baseEnv(failingBinding())));
    await expectStoreFailure(statusRes);
  });

  it("audit maps a failing KV read to 503", async () => {
    const res = await auditGet(pages("https://dash.example/api/audit", {
      method: "GET",
      headers: { Cookie: "bdash_session=bsess_fake", "CF-Connecting-IP": "198.51.100.207" },
    }, baseEnv(failingBinding())));
    await expectStoreFailure(res);
  });

  it("users maps a list failure after a live admin gate to 503", async () => {
    const rows = new Map<string, string>();
    const binding = {
      async get(key: string) {
        return rows.get(key) ?? null;
      },
      async put(key: string, value: string) {
        rows.set(key, value);
      },
      async delete(key: string) {
        rows.delete(key);
      },
      async list() {
        throw new Error("kv list down");
      },
    };
    const env = baseEnv(binding);
    const store = storeFor(pages("https://dash.example/api/users", { method: "GET" }, env));
    const accounts = makeAccounts(store, "salt");
    const sent = await accounts.requestOtp("admin@x.dev");
    if (sent.verdict !== "send") throw new Error("expected send");
    const made = await accounts.verifyOtp("admin@x.dev", sent.code);
    if (made.verdict !== "ok") throw new Error("expected ok");

    const res = await usersGet(pages("https://dash.example/api/users", {
      method: "GET",
      headers: { Cookie: `bdash_session=${made.sessionId}`, "CF-Connecting-IP": "198.51.100.208" },
    }, env));
    await expectStoreFailure(res);
  });
});

describe("multi-property sign-out clears every property", () => {
  function setCookies(res: Response): string[] {
    const h = res.headers as Headers & { getSetCookie?: () => string[] };
    return typeof h.getSetCookie === "function" ? h.getSetCookie() : [h.get("set-cookie") ?? ""];
  }

  it("DELETE /api/auth/session expires bdash_session and every vg_session_* cookie named", async () => {
    const store = memoryStore();
    const accounts = makeAccounts(store, "salt");
    const sent = await accounts.requestOtp("admin@x.dev");
    if (sent.verdict !== "send") throw new Error("expected send");
    const made = await accounts.verifyOtp("admin@x.dev", sent.code);
    if (made.verdict !== "ok") throw new Error("expected ok");
    await accounts.bindToken(made.sessionId, "local", "vguest_local_token");
    await accounts.bindToken(made.sessionId, "staging", "vguest_staging_token");

    const res = await authSessionDelete(pages("https://dash.example/api/auth/session", {
      method: "DELETE",
      headers: {
        Cookie: `bdash_session=${made.sessionId}; vg_session_local=vguest_local_token; ${SIGN_OUT_COOKIE}`,
        "CF-Connecting-IP": "198.51.100.209",
      },
    }, {
      [KV_BINDING]: store,
      VANT_EMAIL_SALT: "salt",
      VANT_EDGE_RATE_PER_MIN: "10000",
    }));

    expect(res.status).toBe(200);
    const cookies = setCookies(res);
    for (const name of ["bdash_session", "vg_session_local", "vg_session_staging"]) {
      expect(cookies.some((c) => c.startsWith(`${name}=;`) && c.includes("Max-Age=0")), name).toBe(true);
    }
    expect(await accounts.sessionFor(made.sessionId)).toBeNull();
  });

  it("client sign-out clears all local tokens and seats and expires all known property cookies", async () => {
    actions.setAccount({ role: "admin" }, ["local", "staging"], ["local"]);
    actions.setToken("local", "vguest_local_token");
    actions.setToken("staging", "vguest_staging_token");
    const calls: Array<{ url: string; method?: string }> = [];

    await signOutSession({
      signedIn: false,
      property: "local",
      fetcher: async (url, init) => {
        calls.push({ url, method: init?.method });
        return new Response("{}", { status: 200 });
      },
    });

    expect(calls).toEqual([
      { url: "/api/session?p=local", method: "DELETE" },
      { url: "/api/session?p=staging", method: "DELETE" },
    ]);
    const state = getState();
    expect(state.account).toBeNull();
    expect(state.tokens).toEqual({});
    expect(state.boundFor).toEqual([]);
    expect(state.operatorFor).toEqual([]);
  });

  it("account sign-out clears every local token beside the account session", async () => {
    actions.setAccount({ role: "admin" }, ["local", "staging"], ["local"]);
    actions.setToken("local", "vguest_local_token");
    actions.setToken("staging", "vguest_staging_token");

    await signOutSession({
      signedIn: true,
      property: "local",
      fetcher: async () => new Response("{}", { status: 200 }),
    });

    const state = getState();
    expect(state.account).toBeNull();
    expect(state.tokens).toEqual({});
    expect(state.boundFor).toEqual([]);
    expect(state.operatorFor).toEqual([]);
  });
});
