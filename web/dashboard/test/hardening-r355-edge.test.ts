import { createHmac } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { onRequestDelete as sessionDelete, onRequestPost as sessionPost } from "../functions/api/session";
import { onRequestPost as requestOtp } from "../functions/api/auth/request-otp";
import { onRequestPost as verifyOtp } from "../functions/api/auth/verify-otp";
import { onRequestGet as readAuthSession } from "../functions/api/auth/session";
import { onRequestGet as landerGet } from "../functions/api/lander";
import { onRequestGet as settingsGet } from "../functions/api/dashboard-settings";
import { onRequestGet as complianceExport } from "../functions/api/compliance/export";
import { onRequestPost as relayPost } from "../functions/api/r/relay";
import { breakerNote, forward, podTokenFor, rateGate } from "../functions/lib/bridge";
import { EmailDeliveryError, sendOtpEmail } from "../functions/lib/email";
import { emailHashFor, keys, makeAccounts } from "../functions/lib/accounts";
import { KV_BINDING, type KVStore } from "../functions/lib/kv";
import { CODES as ADAPTER_CODES, EGRESS } from "../functions/lib/adapter-contract.cjs";
import { CODES as RELAY_CODES, TRANSPORT_STATUS } from "../functions/lib/relay-contract.cjs";
import type { PagesContext } from "../functions/types";

/**
 * Round 355 edge hardening pins.
 *
 * 1  malformed raw-cookie token never throws inside the bridge (no 500 stack)
 * 2  POST/DELETE /api/session spend their own edge budget before store work
 * 3  guest token verify: only real pod proofs bind (plain 403 BLOCKED_IP and
 *    the generic door 429 no longer answer bound:true)
 * 4  Resend refusal text is not echoed to anonymous callers
 * 5  browser-lane relay.hop is refused; relay POSTs are rate-gated; hop fetch
 *    errors answer a fixed sentence
 * 6  one 1 MiB UTF-8 body cap on JSON routes and the relay (declared + streamed)
 * 7  OTP cooldown 429 carries Retry-After + retryAfterSeconds
 * 8  account/session/lander/settings JSON answers carry Cache-Control: no-store
 * 9  VANT_EDGE_RATE_PER_MIN accepts only a strict positive integer
 * 10 compliance evidence reader caps the pod answer while streaming
 * 11 disable -> re-enable never revives an old session
 */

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

function reqCtx(
  url: string,
  init: RequestInit = {},
  env: Record<string, unknown> = {},
): PagesContext {
  return {
    request: new Request(url, init),
    env,
    params: {},
  } as unknown as PagesContext;
}

async function adminSession(store: Store, email = "admin@x.dev", salt = "salt"): Promise<string> {
  const accounts = makeAccounts(store, salt);
  const sent = await accounts.requestOtp(email);
  if (sent.verdict !== "send") throw new Error("expected send");
  const made = await accounts.verifyOtp(email, sent.code);
  if (made.verdict !== "ok") throw new Error("expected ok");
  return made.sessionId;
}

const GUEST = "vguest_aaaaaaaaaaaaaaaaaaaaaaaa_" + "c".repeat(24);

function jsonResponse(body: unknown, status: number, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });
}

function oversizedStreamRequest(url: string, headers: Record<string, string>, chunkBytes = 600_000, chunks = 2): Request {
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (let i = 0; i < chunks; i += 1) controller.enqueue(new Uint8Array(chunkBytes).fill(97));
      controller.close();
    },
  });
  return new Request(url, {
    method: "POST",
    headers,
    body: stream,
    duplex: "half",
  } as RequestInit);
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("1: malformed raw-cookie token is no token, never a 500", () => {
  it("podTokenFor refuses percent-decoded control characters and keeps a clean token", async () => {
    for (const bad of ["a%0d%0aX-Injected:1", "a%00b"]) {
      const request = new Request("https://dash.example/api/mcp/exec", {
        headers: { Cookie: `vg_session_local=${bad}` },
      });
      const ctx = reqCtx("https://dash.example/api/mcp/exec", {}, {});
      await expect(podTokenFor(ctx, request, "local")).resolves.toBeNull();
    }
    const clean = new Request("https://dash.example/api/mcp/exec", {
      headers: { Cookie: "vg_session_local=vguest_clean" },
    });
    await expect(podTokenFor(reqCtx("https://dash.example/api/mcp/exec"), clean, "local")).resolves.toBe(
      "vguest_clean",
    );
  });

  it("forward() with a CRLF cookie calls the pod without a credential instead of throwing", async () => {
    const seen: Array<string | null> = [];
    vi.stubGlobal("fetch", async (_url: string, init: RequestInit) => {
      seen.push(new Headers(init.headers).get("Authorization"));
      return jsonResponse({ jsonrpc: "2.0", error: { code: -32001, message: "no key" }, id: null }, 401);
    });
    const ctx = reqCtx(
      "https://dash.example/api/mcp/exec?p=local",
      {
        method: "POST",
        headers: { "content-type": "application/json", Cookie: "vg_session_local=a%0d%0aX-Injected:1" },
        body: "{}",
      },
      { VANT_PROPERTY_LOCAL_ORIGIN: "https://pod.example", VANT_EDGE_RATE_PER_MIN: "1000" },
    );
    const res = await forward(ctx, ctx.request);
    expect(res.status).toBe(401);
    expect(seen).toEqual([null]);
  });

  it("establishSession refuses a guest token carrying control characters", async () => {
    const res = await sessionPost(
      reqCtx(
        "https://dash.example/api/session?p=local",
        {
          method: "POST",
          headers: { "content-type": "application/json", "CF-Connecting-IP": "198.51.100.20" },
          body: JSON.stringify({ token: "vguest_\u0000bad" }),
        },
        { VANT_EDGE_RATE_PER_MIN: "1000" },
      ),
    );
    expect(res.status).toBe(400);
    expect(((await res.json()) as { error?: string }).error).toBe("That is not a guest token.");
  });
});

describe("2: POST/DELETE /api/session spend an edge budget", () => {
  it("third POST from one address answers 429, another address keeps its budget", async () => {
    const post = (ip: string) =>
      sessionPost(
        reqCtx(
          "https://dash.example/api/session?p=local",
          {
            method: "POST",
            headers: { "content-type": "application/json", "CF-Connecting-IP": ip },
            body: "{}",
          },
          { VANT_EDGE_RATE_PER_MIN: "2" },
        ),
      );
    expect((await post("198.51.100.101")).status).toBe(400);
    expect((await post("198.51.100.101")).status).toBe(400);
    const third = await post("198.51.100.101");
    expect(third.status).toBe(429);
    expect(third.headers.get("Retry-After")).toMatch(/^\d+$/);
    const body = (await third.json()) as { error?: string; retryAfterSeconds?: number };
    expect(body.error).toBe("E_EDGE_THROTTLED");
    expect(typeof body.retryAfterSeconds).toBe("number");
    expect((await post("198.51.100.102")).status).toBe(400);
  });

  it("DELETE /api/session is gated too", async () => {
    const del = () =>
      sessionDelete(
        reqCtx(
          "https://dash.example/api/session?p=local",
          { method: "DELETE", headers: { "CF-Connecting-IP": "198.51.100.103" } },
          { VANT_EDGE_RATE_PER_MIN: "1" },
        ),
      );
    expect((await del()).status).toBe(200);
    const second = await del();
    expect(second.status).toBe(429);
    expect(((await second.json()) as { error?: string }).error).toBe("E_EDGE_THROTTLED");
  });
});

describe("3: guest token verify accepts only pod proofs", () => {
  function bindCtx(store: Store, sid: string, ip: string): PagesContext {
    return reqCtx(
      "https://dash.example/api/session?p=local",
      {
        method: "POST",
        headers: { "content-type": "application/json", Cookie: `bdash_session=${sid}`, "CF-Connecting-IP": ip },
        body: JSON.stringify({ token: GUEST }),
      },
      {
        [KV_BINDING]: store,
        VANT_EMAIL_SALT: "salt",
        VANT_PROPERTY_LOCAL_ORIGIN: "https://pod.example",
        VANT_EDGE_RATE_PER_MIN: "1000",
      },
    );
  }

  async function attempt(status: number, body: string, ip: string) {
    const store = memoryStore();
    const sid = await adminSession(store);
    vi.stubGlobal("fetch", async () => new Response(body, { status, headers: { "content-type": "application/json" } }));
    const res = await sessionPost(bindCtx(store, sid, ip));
    const parsed = (await res.json()) as { ok?: boolean; bound?: boolean; error?: string };
    const session = await makeAccounts(store, "salt").sessionFor(sid);
    const boundEvent = [...store.rows.values()].some((v) => v.includes("auth.seat.guest.bound"));
    return { res, parsed, bound: session?.tokens.local, boundEvent };
  }

  it("plain 403 BLOCKED_IP is not proof: 503 and no seat, no bound ledger event", async () => {
    const out = await attempt(
      403,
      JSON.stringify({ error: "Too many failed authentication attempts from this address.", code: "BLOCKED_IP", retryAfterSeconds: 30 }),
      "198.51.100.111",
    );
    expect(out.res.status).toBe(503);
    expect(out.parsed.error).toBe("E_GUEST_VERIFY_FAILED");
    expect(out.bound).toBeUndefined();
    expect(out.boundEvent).toBe(false);
  });

  it("JSON-RPC 403 with a safe reasonCode (E_GUEST_ADMIN) still binds (control)", async () => {
    const out = await attempt(
      403,
      JSON.stringify({ jsonrpc: "2.0", error: { code: -32600, message: "guest management is admin-only", reasonCode: "E_GUEST_ADMIN" }, id: null }),
      "198.51.100.112",
    );
    expect(out.res.status).toBe(200);
    expect(out.parsed).toEqual({ ok: true, bound: true });
    expect(out.bound).toBe(GUEST);
  });

  it("JSON-RPC 429 E_GUEST_THROTTLED (guest budget) still binds (control)", async () => {
    const out = await attempt(
      429,
      JSON.stringify({
        jsonrpc: "2.0",
        error: { code: -32600, message: "write budget exhausted", reasonCode: "E_GUEST_THROTTLED", retryAfterSeconds: 12 },
        id: null,
      }),
      "198.51.100.113",
    );
    expect(out.res.status).toBe(200);
    expect(out.parsed).toEqual({ ok: true, bound: true });
  });

  it("the door-wide 429 limiter (no reasonCode) is not proof", async () => {
    const out = await attempt(
      429,
      JSON.stringify({
        jsonrpc: "2.0",
        error: { code: -32000, message: "Rate limit exceeded", data: { code: "RATE_LIMIT_EXCEEDED", retryAfterSeconds: 5 } },
        id: null,
      }),
      "198.51.100.114",
    );
    expect(out.res.status).toBe(503);
    expect(out.bound).toBeUndefined();
  });

  it("a 200 JSON object without result is not proof", async () => {
    const out = await attempt(200, JSON.stringify({ ok: true }), "198.51.100.115");
    expect(out.res.status).toBe(503);
    expect(out.bound).toBeUndefined();
  });
});

describe("4: Resend refusal body is not echoed", () => {
  it("sendOtpEmail throws a fixed status-only message", async () => {
    vi.stubGlobal("fetch", async () => new Response("upstream-provider-secret-detail", { status: 400 }));
    const ctx = reqCtx("https://dash.example/api/auth/request-otp", {}, { RESEND_API_KEY: "rk", EMAIL_FROM: "a@b.co" });
    let caught: unknown = null;
    try {
      await sendOtpEmail(ctx, { to: "u@x.dev", code: "123456", ttlMinutes: 10 });
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(EmailDeliveryError);
    expect((caught as Error).message).toBe("The email sender refused the request (HTTP 400).");
    expect((caught as Error).message).not.toContain("upstream-provider-secret-detail");
  });

  it("POST /api/auth/request-otp 502 detail carries no provider body", async () => {
    vi.stubGlobal("fetch", async () => new Response("upstream-provider-secret-detail", { status: 400 }));
    const store = memoryStore();
    const res = await requestOtp(
      reqCtx(
        "https://dash.example/api/auth/request-otp",
        {
          method: "POST",
          headers: { "content-type": "application/json", "CF-Connecting-IP": "198.51.100.120" },
          body: JSON.stringify({ email: "u@x.dev" }),
        },
        { [KV_BINDING]: store, RESEND_API_KEY: "rk", EMAIL_FROM: "a@b.co", VANT_EDGE_RATE_PER_MIN: "1000" },
      ),
    );
    expect(res.status).toBe(502);
    const body = (await res.json()) as { error?: string; detail?: string };
    expect(body.error).toBe("E_EMAIL_DELIVERY");
    expect(body.detail).toBe("The email sender refused the request (HTTP 400).");
    expect(JSON.stringify(body)).not.toContain("upstream-provider-secret-detail");
  });
});

describe("5: relay browser-lane hop, rate gate, fixed hop error", () => {
  const GATE = "h".repeat(32);
  const CT = "11".repeat(16) + ":" + "22".repeat(12) + ":" + "33".repeat(16) + ":aabbcc";
  const POD = "https://pod.example.com";

  function hopFrame(): string {
    return JSON.stringify({
      event: "relay.hop",
      from: "crew",
      ts: Date.now(),
      nonce: "n",
      payload: { origin: "https://up.example.com", path: "/x", ct: CT },
      v: { major: 2 },
    });
  }

  function browserHop(ip: string): PagesContext {
    return reqCtx(
      "https://dash.example/api/r/relay",
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          Authorization: "Bearer vguest_anything",
          "CF-Connecting-IP": ip,
        },
        body: hopFrame(),
      },
      { VANT_RELAY_ENABLED: "1", VANT_PROPERTY_LOCAL_ORIGIN: POD },
    );
  }

  function signedHop(ip: string): PagesContext {
    const raw = hopFrame();
    return reqCtx(
      "https://dash.example/api/r/relay",
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "X-Signature-256": createHmac("sha256", GATE).update(raw).digest("hex"),
          "CF-Connecting-IP": ip,
        },
        body: raw,
      },
      { VANT_RELAY_ENABLED: "1", VANT_RELAY_GATE_KEY: GATE },
    );
  }

  it("fake vguest_ bearer + relay.hop is refused and never fetches", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    const res = await relayPost(browserHop("198.51.100.130"));
    expect(res.status).toBe(200);
    const ack = (await res.json()) as { dispatched?: number; reply?: { ok?: boolean; code?: string; error?: string } };
    expect(ack.dispatched).toBe(0);
    expect(ack.reply?.ok).toBe(false);
    expect(ack.reply?.code).toBe(RELAY_CODES.UNKNOWN_EVENT);
    expect(ack.reply?.error ?? "").toMatch(/signed relay lane/i);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("control: signed relay-lane hop still forwards", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response("{\"pong\":true}", { status: 200 }));
    const res = await relayPost(signedHop("198.51.100.131"));
    const ack = (await res.json()) as { dispatched?: number; reply?: { ok?: boolean; raw?: string } };
    expect(ack.dispatched).toBe(1);
    expect(ack.reply?.ok).toBe(true);
    expect(ack.reply?.raw).toBe("{\"pong\":true}");
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });

  it("hop fetch failure answers a fixed sentence, not the error message", async () => {
    vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("getaddrinfo ENOTFOUND internal.example"));
    const res = await relayPost(signedHop("198.51.100.132"));
    const ack = (await res.json()) as { reply?: { ok?: boolean; error?: string } };
    expect(ack.reply?.ok).toBe(false);
    expect(ack.reply?.error).toBe("The hop target could not be reached.");
    expect(ack.reply?.error ?? "").not.toContain("ENOTFOUND");
  });

  it("POST /api/r/relay is rate-gated per client address", async () => {
    const call = () =>
      relayPost(
        reqCtx(
          "https://dash.example/api/r/relay",
          {
            method: "POST",
            headers: {
              "content-type": "application/json",
              Authorization: "Bearer vguest_rate",
              "CF-Connecting-IP": "198.51.100.133",
            },
            body: "{",
          },
          { VANT_RELAY_ENABLED: "1" },
        ),
      );
    for (let i = 0; i < 120; i += 1) {
      expect((await call()).status).toBe(400);
    }
    const throttled = await call();
    expect(throttled.status).toBe(429);
    expect(throttled.headers.get("Retry-After")).toMatch(/^\d+$/);
    expect(((await throttled.json()) as { error?: string }).error).toBe("E_EDGE_THROTTLED");
  });
});

describe("6: one 1 MiB UTF-8 body cap on JSON routes and the relay", () => {
  const TOO_BIG = "{" + "a".repeat(1024 * 1024);

  it("request-otp refuses a declared oversized body with 413 before the store", async () => {
    const res = await requestOtp(
      reqCtx(
        "https://dash.example/api/auth/request-otp",
        {
          method: "POST",
          headers: { "content-type": "application/json", "content-length": String(TOO_BIG.length), "CF-Connecting-IP": "198.51.100.140" },
          body: TOO_BIG,
        },
        { VANT_EDGE_RATE_PER_MIN: "1000" },
      ),
    );
    expect(res.status).toBe(413);
    expect(((await res.json()) as { error?: string }).error).toBe("E_BODY_TOO_LARGE");
  });

  it("request-otp refuses an oversized streamed body with no Content-Length", async () => {
    const request = oversizedStreamRequest("https://dash.example/api/auth/request-otp", {
      "content-type": "application/json",
      "CF-Connecting-IP": "198.51.100.141",
    });
    expect(request.headers.get("content-length")).toBeNull();
    const res = await requestOtp({
      request,
      env: { VANT_EDGE_RATE_PER_MIN: "1000" },
      params: {},
    } as unknown as PagesContext);
    expect(res.status).toBe(413);
  });

  it("verify-otp and /api/session refuse an oversized declared body with 413", async () => {
    const verify = await verifyOtp(
      reqCtx(
        "https://dash.example/api/auth/verify-otp",
        {
          method: "POST",
          headers: { "content-type": "application/json", "content-length": String(TOO_BIG.length), "CF-Connecting-IP": "198.51.100.142" },
          body: TOO_BIG,
        },
        { VANT_EDGE_RATE_PER_MIN: "1000" },
      ),
    );
    expect(verify.status).toBe(413);
    expect(((await verify.json()) as { error?: string }).error).toBe("E_BODY_TOO_LARGE");
    const session = await sessionPost(
      reqCtx(
        "https://dash.example/api/session?p=local",
        {
          method: "POST",
          headers: { "content-type": "application/json", "content-length": String(TOO_BIG.length), "CF-Connecting-IP": "198.51.100.143" },
          body: TOO_BIG,
        },
        { VANT_EDGE_RATE_PER_MIN: "1000" },
      ),
    );
    expect(session.status).toBe(413);
    expect(((await session.json()) as { error?: string }).error).toBe("E_BODY_TOO_LARGE");
  });

  it("relay refuses an oversized streamed body with no Content-Length (413)", async () => {
    const request = oversizedStreamRequest("https://dash.example/api/r/relay", {
      "content-type": "application/json",
      Authorization: "Bearer vguest_big",
      "CF-Connecting-IP": "198.51.100.144",
    });
    const res = await relayPost({
      request,
      env: { VANT_RELAY_ENABLED: "1", VANT_EDGE_RATE_PER_MIN: "1000" },
      params: {},
    } as unknown as PagesContext);
    expect(res.status).toBe(TRANSPORT_STATUS.TOO_LARGE);
    expect(((await res.json()) as { error?: string }).error).toContain("1 MiB");
  });

  it("controls: small bodies still reach the route's own typed refusal", async () => {
    const store = memoryStore();
    vi.stubGlobal("fetch", async () => new Response("{}", { status: 200 }));
    const badEmail = await requestOtp(
      reqCtx(
        "https://dash.example/api/auth/request-otp",
        {
          method: "POST",
          headers: { "content-type": "application/json", "CF-Connecting-IP": "198.51.100.145" },
          body: JSON.stringify({ email: "nope" }),
        },
        { [KV_BINDING]: store, VANT_EDGE_RATE_PER_MIN: "1000" },
      ),
    );
    expect(badEmail.status).toBe(400);
    expect(((await badEmail.json()) as { error?: string }).error).toBe("E_EMAIL_INVALID");
    const badJson = await requestOtp(
      reqCtx(
        "https://dash.example/api/auth/request-otp",
        {
          method: "POST",
          headers: { "content-type": "application/json", "CF-Connecting-IP": "198.51.100.146" },
          body: "{ not json",
        },
        { VANT_EDGE_RATE_PER_MIN: "1000" },
      ),
    );
    expect(badJson.status).toBe(400);
    expect(((await badJson.json()) as { error?: string }).error).toBe("E_BAD_BODY");
  });
});

describe("7: OTP cooldown 429 names its wait", () => {
  it("POST /api/auth/request-otp cooldown carries Retry-After and retryAfterSeconds", async () => {
    const store = memoryStore();
    vi.stubGlobal("fetch", async () => new Response("{}", { status: 200 }));
    const env = {
      [KV_BINDING]: store,
      EMAIL_WEBHOOK_URL: "https://mail.example/hook",
      VANT_EDGE_RATE_PER_MIN: "1000",
    };
    const send = () =>
      requestOtp(
        reqCtx(
          "https://dash.example/api/auth/request-otp",
          {
            method: "POST",
            headers: { "content-type": "application/json", "CF-Connecting-IP": "198.51.100.150" },
            body: JSON.stringify({ email: "cool@x.dev" }),
          },
          env,
        ),
      );
    const first = await send();
    expect(first.status).toBe(200);
    const second = await send();
    expect(second.status).toBe(429);
    const header = second.headers.get("Retry-After");
    expect(header).toMatch(/^\d+$/);
    const body = (await second.json()) as { error?: string; retryAfterSeconds?: number };
    expect(body.error).toBe("E_OTP_COOLDOWN");
    const wait = Number(header);
    expect(wait).toBeGreaterThanOrEqual(1);
    expect(wait).toBeLessThanOrEqual(60);
    expect(body.retryAfterSeconds).toBe(wait);
  });

  it("accounts.requestOtp returns the remaining cooldown seconds", async () => {
    const store = memoryStore();
    const accounts = makeAccounts(store, "");
    const first = await accounts.requestOtp("cool2@x.dev");
    expect(first.verdict).toBe("send");
    const second = await accounts.requestOtp("cool2@x.dev");
    expect(second.verdict).toBe("cooldown");
    if (second.verdict === "cooldown") {
      expect(second.retryAfterSeconds).toBeGreaterThanOrEqual(1);
      expect(second.retryAfterSeconds).toBeLessThanOrEqual(60);
    }
  });
});

describe("8: JSON account/lander/settings answers carry Cache-Control: no-store", () => {
  it("session probe, bind, lander, dashboard-settings and verify-otp set no-store", async () => {
    const store = memoryStore();
    const probe = await readAuthSession(
      reqCtx(
        "https://dash.example/api/auth/session?p=local",
        { headers: { "CF-Connecting-IP": "198.51.100.190" } },
        { [KV_BINDING]: store, VANT_EDGE_RATE_PER_MIN: "1000" },
      ),
    );
    expect(probe.status).toBe(401);
    expect(probe.headers.get("cache-control")).toBe("no-store");

    const bind = await sessionPost(
      reqCtx(
        "https://dash.example/api/session?p=local",
        {
          method: "POST",
          headers: { "content-type": "application/json", "CF-Connecting-IP": "198.51.100.191" },
          body: "{}",
        },
        { VANT_EDGE_RATE_PER_MIN: "1000" },
      ),
    );
    expect(bind.status).toBe(400);
    expect(bind.headers.get("cache-control")).toBe("no-store");

    const lander = await landerGet(
      reqCtx("https://dash.example/api/lander", { headers: { "CF-Connecting-IP": "198.51.100.192" } }, { VANT_EDGE_RATE_PER_MIN: "1000" }),
    );
    expect(lander.headers.get("cache-control")).toBe("no-store");

    const settings = await settingsGet(
      reqCtx(
        "https://dash.example/api/dashboard-settings?p=local",
        { headers: { "CF-Connecting-IP": "198.51.100.193" } },
        { VANT_EDGE_RATE_PER_MIN: "1000" },
      ),
    );
    expect(settings.headers.get("cache-control")).toBe("no-store");

    const accounts = makeAccounts(store, "salt");
    const sent = await accounts.requestOtp("nocache@x.dev");
    if (sent.verdict !== "send") throw new Error("expected send");
    const verified = await verifyOtp(
      reqCtx(
        "https://dash.example/api/auth/verify-otp",
        {
          method: "POST",
          headers: { "content-type": "application/json", "CF-Connecting-IP": "198.51.100.194" },
          body: JSON.stringify({ email: "nocache@x.dev", code: sent.code }),
        },
        { [KV_BINDING]: store, VANT_EMAIL_SALT: "salt", VANT_EDGE_RATE_PER_MIN: "1000" },
      ),
    );
    expect(verified.status).toBe(200);
    expect(verified.headers.get("cache-control")).toBe("no-store");
  });
});

describe("9: rateGate accepts only a strict positive integer budget", () => {
  it("\"Infinity\" and a negative value fall back to the default 120/min", () => {
    const envCtx = (limit: string) => reqCtx("https://dash.example/api/x", {}, { VANT_EDGE_RATE_PER_MIN: limit });
    for (const [scope, ip, limit] of [
      ["r355-inf", "198.51.100.201", "Infinity"],
      ["r355-neg", "198.51.100.202", "-5"],
    ] as const) {
      let firstThrottle = -1;
      for (let i = 1; i <= 125; i += 1) {
        const gate = rateGate(envCtx(limit), scope, ip);
        if (gate && firstThrottle === -1) {
          expect(gate.status).toBe(429);
          firstThrottle = i;
        }
      }
      expect(firstThrottle).toBe(121);
    }
  });
});

describe("10: compliance evidence reader caps the pod answer while streaming", () => {
  function exportCtx(property: string, ip: string): PagesContext {
    return reqCtx(
      `https://dash.example/api/compliance/export?p=${property}&pack=iso27001-baseline`,
      { headers: { Authorization: "Bearer test-token", "CF-Connecting-IP": ip } },
      {
        VANT_EDGE_RATE_PER_MIN: "10000",
        [`VANT_PROPERTY_${property.toUpperCase().replace(/-/g, "_")}_ORIGIN`]: "https://pod.example",
      },
    );
  }

  it("refuses an oversized declared Content-Length without reading the body", async () => {
    const property = "r355-cap-declared";
    vi.stubGlobal("fetch", async () => {
      const res = jsonResponse({ result: { ok: true } }, 200);
      res.headers.set("content-length", String(EGRESS.maxResponseBytes + 1));
      return res;
    });
    try {
      const res = await complianceExport(exportCtx(property, "198.51.100.210"));
      const body = (await res.json()) as { error?: string };
      expect(res.status).toBe(502);
      expect(body.error).toBe(ADAPTER_CODES.RESPONSE_TOO_LARGE);
    } finally {
      breakerNote(property, true);
    }
  });

  it("cancels and refuses a streamed body that crosses the cap with no Content-Length", async () => {
    const property = "r355-cap-stream";
    let cancelled = false;
    vi.stubGlobal("fetch", async () => {
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          for (let i = 0; i < 10; i += 1) controller.enqueue(new Uint8Array(10_000).fill(97));
          controller.close();
        },
        cancel() {
          cancelled = true;
        },
      });
      return new Response(stream, { status: 200, headers: { "content-type": "application/json" } });
    });
    try {
      const res = await complianceExport(exportCtx(property, "198.51.100.211"));
      const body = (await res.json()) as { error?: string };
      expect(res.status).toBe(502);
      expect(body.error).toBe(ADAPTER_CODES.RESPONSE_TOO_LARGE);
      expect(cancelled).toBe(true);
    } finally {
      breakerNote(property, true);
    }
  });
});

describe("11: disable then re-enable never revives an old session", () => {
  it("old cookie is dead after re-enable while disabled answers E_ACCOUNT_DISABLED; new sign-in works", async () => {
    const store = memoryStore();
    const accounts = makeAccounts(store, "salt");
    const sid = await adminSession(store, "revive@x.dev");
    const probe = (cookieSid: string, ip: string) =>
      readAuthSession(
        reqCtx(
          "https://dash.example/api/auth/session?p=local",
          { headers: { Cookie: `bdash_session=${cookieSid}`, "CF-Connecting-IP": ip } },
          { [KV_BINDING]: store, VANT_EMAIL_SALT: "salt", VANT_EDGE_RATE_PER_MIN: "1000" },
        ),
      );

    expect((await probe(sid, "198.51.100.220")).status).toBe(200);

    const eh = await emailHashFor("revive@x.dev", "salt");
    await accounts.setAccountStatus(eh, "disabled");
    const whileDisabled = await probe(sid, "198.51.100.220");
    expect(whileDisabled.status).toBe(401);
    expect(((await whileDisabled.json()) as { error?: string }).error).toBe("E_ACCOUNT_DISABLED");

    await accounts.setAccountStatus(eh, "active");
    expect(await accounts.sessionFor(sid)).toBeNull();
    const afterEnable = await probe(sid, "198.51.100.220");
    expect(afterEnable.status).toBe(401);
    expect(((await afterEnable.json()) as { error?: string }).error).toBe("E_NO_SESSION");

    // A fresh sign-in after re-enable mints a new, working session.
    await store.delete(keys.throttle(eh));
    const sent = await accounts.requestOtp("revive@x.dev");
    if (sent.verdict !== "send") throw new Error("expected send");
    const fresh = await accounts.verifyOtp("revive@x.dev", sent.code);
    if (fresh.verdict !== "ok") throw new Error("expected ok");
    expect(fresh.sessionId).not.toBe(sid);
    const freshProbe = await probe(fresh.sessionId, "198.51.100.221");
    expect(freshProbe.status).toBe(200);
    expect(await freshProbe.json()).toEqual({ role: "admin", bound: false, operator: false });
  });
});
