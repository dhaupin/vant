import { createHmac } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { onRequest, onRequestPost } from "../functions/api/r/relay";
import { makeAccounts } from "../functions/lib/accounts";
import { KV_BINDING, type KVStore } from "../functions/lib/kv";
import type { PagesContext } from "../functions/types";

/**
 * The relay's translated door calls must carry the CALLER's credential to
 * the pod bridge. The browser lane admits a request on nothing but a
 * `vguest_` prefix (no signature), so if the forward drops the
 * Authorization header the pod receives an anonymous call - and a pod
 * running its default mcpRequireKey=false executes it.
 */

function ctx(headers: Record<string, string>, body: unknown): PagesContext {
  return {
    request: new Request("https://dash.example/api/r/relay", {
      method: "POST",
      headers: { "content-type": "application/json", ...headers },
      body: JSON.stringify(body),
    }),
    env: {
      VANT_RELAY_ENABLED: "1",
      VANT_RELAY_POD_ORIGIN: "https://pod.example.com",
      VANT_PROPERTY_LOCAL_ORIGIN: "https://pod.example.com",
    },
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

const OPERATOR_TOKEN = "vopcap_aaaaaaaaaaaaaaaaaa_" + "b".repeat(64);

async function boundSession(
  store: KVStore,
  property: string,
  token: string,
  seat: "guest" | "operator" = "guest",
): Promise<string> {
  const accounts = makeAccounts(store, "salt");
  const sent = await accounts.requestOtp("admin@x.dev");
  if (sent.verdict !== "send") throw new Error("expected send");
  const made = await accounts.verifyOtp("admin@x.dev", sent.code);
  if (made.verdict !== "ok") throw new Error("expected ok");
  await accounts.bindToken(made.sessionId, property, token, seat);
  return made.sessionId;
}

afterEach(() => vi.unstubAllGlobals());

describe("relay door-call credential forwarding", () => {
  it("forwards the caller's Bearer token to the pod door", async () => {
    const seen: Array<string | null> = [];
    vi.stubGlobal("fetch", async (_url: string, init: RequestInit) => {
      seen.push(new Headers(init.headers).get("Authorization"));
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    });

    const res = await onRequestPost(
      ctx({ Authorization: "Bearer vguest_abc_def" }, relayCall()),
    );
    expect(res.status).toBe(200);
    expect(seen.length).toBeGreaterThan(0);
    // every translated call carries the identity, not just the first
    expect(seen.every((h) => h === "Bearer vguest_abc_def")).toBe(true);
  });

  it("never leaks the dashboard session cookie to the pod", async () => {
    let sawCookie = false;
    vi.stubGlobal("fetch", async (_url: string, init: RequestInit) => {
      if (new Headers(init.headers).get("Cookie")) sawCookie = true;
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    });

    await onRequestPost(
      ctx(
        { Authorization: "Bearer vguest_abc_def", Cookie: "bdash_session=bsess_live" },
        relayCall(),
      ),
    );
    // the pod must not receive a replayable dashboard admin session
    expect(sawCookie).toBe(false);
  });

  it("forwards the resolved pod token for a server-bound session, never the session cookie", async () => {
    const store = memoryStore();
    const sid = await boundSession(store, "local", "vguest_abc_def");
    const seenAuth: Array<string | null> = [];
    const seenCookie: Array<string | null> = [];
    vi.stubGlobal("fetch", async (_url: string, init: RequestInit) => {
      const h = new Headers(init.headers);
      seenAuth.push(h.get("Authorization"));
      seenCookie.push(h.get("Cookie"));
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    });

    const res = await onRequestPost({
      request: new Request("https://dash.example/api/r/relay?p=local", {
        method: "POST",
        headers: { "content-type": "application/json", Cookie: `bdash_session=${sid}` },
        body: JSON.stringify(relayCall()),
      }),
      env: {
        VANT_RELAY_ENABLED: "1",
        VANT_PROPERTY_LOCAL_ORIGIN: "https://pod.example.com",
        [KV_BINDING]: store,
        VANT_EMAIL_SALT: "salt",
      },
      params: {},
    } as unknown as PagesContext);

    expect(res.status).toBe(200);
    const ack = (await res.json()) as { dispatched?: number; reply?: { ok?: boolean } };
    expect(ack.dispatched).toBe(1);
    expect(ack.reply?.ok).toBe(true);
    expect(seenAuth.length).toBeGreaterThan(0);
    expect(seenAuth.every((h) => h === "Bearer vguest_abc_def")).toBe(true);
    expect(seenCookie.every((c) => c === null)).toBe(true);
  });

  it("keeps the ?p= property when a server-bound session rides the browser lane", async () => {
    const store = memoryStore();
    const sid = await boundSession(store, "staging", "vguest_stage_token");
    const seenUrl: string[] = [];
    vi.stubGlobal("fetch", async (url: string) => {
      seenUrl.push(String(url));
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    });

    const res = await onRequestPost({
      request: new Request("https://dash.example/api/r/relay?p=staging", {
        method: "POST",
        headers: { "content-type": "application/json", Cookie: `bdash_session=${sid}` },
        body: JSON.stringify(relayCall()),
      }),
      env: {
        VANT_RELAY_ENABLED: "1",
        VANT_PROPERTY_LOCAL_ORIGIN: "https://local.example.com",
        VANT_PROPERTY_STAGING_ORIGIN: "https://staging.example.com",
        [KV_BINDING]: store,
        VANT_EMAIL_SALT: "salt",
      },
      params: {},
    } as unknown as PagesContext);

    expect(res.status).toBe(200);
    expect(seenUrl.length).toBeGreaterThan(0);
    expect(seenUrl.every((u) => u === "https://staging.example.com/mcp/exec")).toBe(true);
  });

  it("forwards a scoped operator-seat token from a server-bound session", async () => {
    const store = memoryStore();
    const sid = await boundSession(store, "local", OPERATOR_TOKEN, "operator");
    const seenAuth: Array<string | null> = [];
    vi.stubGlobal("fetch", async (_url: string, init: RequestInit) => {
      seenAuth.push(new Headers(init.headers).get("Authorization"));
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    });

    const res = await onRequestPost({
      request: new Request("https://dash.example/api/r/relay?p=local", {
        method: "POST",
        headers: { "content-type": "application/json", Cookie: `bdash_session=${sid}` },
        body: JSON.stringify(relayCall()),
      }),
      env: {
        VANT_RELAY_ENABLED: "1",
        VANT_PROPERTY_LOCAL_ORIGIN: "https://pod.example.com",
        [KV_BINDING]: store,
        VANT_EMAIL_SALT: "salt",
      },
      params: {},
    } as unknown as PagesContext);

    expect(res.status).toBe(200);
    expect(seenAuth.length).toBeGreaterThan(0);
    expect(seenAuth.every((h) => h === `Bearer ${OPERATOR_TOKEN}`)).toBe(true);
  });

  it("prefers a bound operator seat over an old tab's carried guest bearer", async () => {
    const store = memoryStore();
    const sid = await boundSession(store, "local", OPERATOR_TOKEN, "operator");
    const seenAuth: Array<string | null> = [];
    vi.stubGlobal("fetch", async (_url: string, init: RequestInit) => {
      seenAuth.push(new Headers(init.headers).get("Authorization"));
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    });

    const res = await onRequestPost({
      request: new Request("https://dash.example/api/r/relay?p=local", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          Cookie: `bdash_session=${sid}`,
          Authorization: "Bearer vguest_old_tab_token",
        },
        body: JSON.stringify(relayCall()),
      }),
      env: {
        VANT_RELAY_ENABLED: "1",
        VANT_PROPERTY_LOCAL_ORIGIN: "https://pod.example.com",
        [KV_BINDING]: store,
        VANT_EMAIL_SALT: "salt",
      },
      params: {},
    } as unknown as PagesContext);

    expect(res.status).toBe(200);
    expect(seenAuth.length).toBeGreaterThan(0);
    expect(seenAuth.every((h) => h === `Bearer ${OPERATOR_TOKEN}`)).toBe(true);
  });

  it("accepts a direct vopcap_ bearer on the browser lane", async () => {
    const seen: Array<string | null> = [];
    vi.stubGlobal("fetch", async (_url: string, init: RequestInit) => {
      seen.push(new Headers(init.headers).get("Authorization"));
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    });
    const res = await onRequestPost(
      ctx({ Authorization: `Bearer ${OPERATOR_TOKEN}` }, relayCall()),
    );
    expect(res.status).toBe(200);
    expect(seen.length).toBeGreaterThan(0);
    expect(seen.every((h) => h === `Bearer ${OPERATOR_TOKEN}`)).toBe(true);
  });

  it("GET answers 405 instead of falling through to the SPA", async () => {
    const base = ctx({}, {});
    const res = await onRequest({
      ...base,
      request: new Request(base.request.url, { method: "GET" }),
    });
    expect(res.status).toBe(405);
    expect(((await res.json()) as { error?: string }).error).toBe("E_METHOD_NOT_ALLOWED");
  });
});

const RELAY_LANE_GATE = "relay-gate-test-0123456789abcdef";

function relayLaneCtx(body: unknown): PagesContext {
  const raw = JSON.stringify(body);
  const sig = createHmac("sha256", RELAY_LANE_GATE).update(raw).digest("hex");
  return {
    request: new Request("https://dash.example/api/r/relay", {
      method: "POST",
      headers: { "content-type": "application/json", "X-Signature-256": sig },
      body: raw,
    }),
    env: {
      VANT_RELAY_ENABLED: "1",
      VANT_RELAY_GATE_KEY: RELAY_LANE_GATE,
      VANT_RELAY_POD_ORIGIN: "https://pod.example.com",
      VANT_PROPERTY_LOCAL_ORIGIN: "https://pod.example.com",
    },
    params: {},
  } as unknown as PagesContext;
}

const POD_401 = JSON.stringify({
  jsonrpc: "2.0",
  error: { code: -32600, message: "no_key_configured" },
  id: null,
});

describe("relay lane: a pod 401 names the real reason", () => {
  it("relay.call with no Authorization and a pod 401 -> E_RELAY_POD_AUTH, not E_RELAY_UPST", async () => {
    let sentAuth: string | null | undefined = "unset";
    vi.stubGlobal("fetch", async (_url: string, init: RequestInit) => {
      sentAuth = new Headers(init.headers).get("Authorization");
      return new Response(POD_401, { status: 401, headers: { "content-type": "application/json" } });
    });
    const res = await onRequestPost(relayLaneCtx(relayCall()));
    expect(res.status).toBe(200);
    const ack = (await res.json()) as {
      dispatched?: number;
      reply?: { ok?: boolean; code?: string; error?: string };
    };
    expect(sentAuth).toBeNull();
    expect(ack.dispatched).toBe(0);
    expect(ack.reply?.ok).toBe(false);
    expect(ack.reply?.code).toBe("E_RELAY_POD_AUTH");
    expect(ack.reply?.error ?? "").toMatch(/401/);
    expect(ack.reply?.error ?? "").toMatch(/pod credential/i);
  });

  it("control: a non-401 pod refusal keeps E_RELAY_UPST", async () => {
    vi.stubGlobal("fetch", async () =>
      new Response(JSON.stringify({ error: "pod unavailable" }), {
        status: 503,
        headers: { "content-type": "application/json" },
      }));
    const res = await onRequestPost(relayLaneCtx(relayCall()));
    const ack = (await res.json()) as { reply?: { ok?: boolean; code?: string } };
    expect(ack.reply?.ok).toBe(false);
    expect(ack.reply?.code).toBe("E_RELAY_UPST");
  });

  it("relay.sync with no Authorization and a pod 401 -> E_RELAY_POD_AUTH", async () => {
    vi.stubGlobal("fetch", async () =>
      new Response(POD_401, { status: 401, headers: { "content-type": "application/json" } }));
    const res = await onRequestPost(relayLaneCtx({
      event: "relay.sync",
      from: "crew",
      ts: Date.now(),
      nonce: "n2",
      payload: { name: "a.md", content: "x" },
      v: { major: 2 },
    }));
    const ack = (await res.json()) as { dispatched?: number; reply?: { ok?: boolean; code?: string } };
    expect(ack.dispatched).toBe(0);
    expect(ack.reply?.code).toBe("E_RELAY_POD_AUTH");
  });

  it("a pod 403 keeps E_RELAY_UPST and names the pod's reason code, not its free text", async () => {
    vi.stubGlobal("fetch", async () =>
      new Response(JSON.stringify({
        jsonrpc: "2.0",
        error: {
          code: -32600,
          message: 'operator seat does not allow "vant_config_set"',
          reasonCode: "E_OPERATOR_TOOL_DENIED",
        },
        id: null,
      }), { status: 403, headers: { "content-type": "application/json" } }));
    const res = await onRequestPost(relayLaneCtx(relayCall()));
    expect(res.status).toBe(200);
    const ack = (await res.json()) as {
      dispatched?: number;
      reply?: { ok?: boolean; code?: string; error?: string };
    };
    expect(ack.dispatched).toBe(0);
    expect(ack.reply?.ok).toBe(false);
    expect(ack.reply?.code).toBe("E_RELAY_UPST");
    expect(ack.reply?.error ?? "").toContain("E_OPERATOR_TOOL_DENIED");
    expect(ack.reply?.error ?? "").not.toContain("operator seat does not allow");
  });
});
