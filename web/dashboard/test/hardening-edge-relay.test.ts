import { createHmac } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { onRequestPost } from "../functions/api/r/relay";
import { forward, podTokenFor } from "../functions/lib/bridge";
import type { PagesContext } from "../functions/types";

/**
 * Hardening pins for the edge relay (round 353 pass):
 *
 *   A. A hop target answering a redirect made the edge fetch FOLLOW it
 *      (WHATWG default), so a public origin could redirect the edge to
 *      http://, loopback, or the metadata address past every origin/path
 *      check. The hop now sends redirect:"manual" and refuses 3xx typed.
 *   B. forwardDoorCalls rebuilt the door request without CF-Connecting-IP,
 *      so forward()'s rate gate keyed every relay/browser-lane caller on
 *      "local": one caller's traffic throttled all the others. The caller's
 *      proxy address now rides the synthetic request.
 *   C. The 1 MiB body cap compared raw.length (UTF-16 code units), so a
 *      multi-byte body up to 4 MiB passed the declared cap. Now bytes.
 *   D. Edge-side refusals (missing origin, breaker, throttle, unreachable)
 *      were reported as "The pod did not accept the bridge call." even
 *      though the pod was never called. They now name the real cause.
 *   E. podTokenFor matched only the exact "Bearer " spelling, so a valid
 *      credential sent as "bearer <tok>" (RFC 7235 schemes are
 *      case-insensitive) was dropped and the pod was called with no
 *      credential at all. The scheme now matches case-insensitively.
 */

const GATE = "h".repeat(32);
const CT = "11".repeat(16) + ":" + "22".repeat(12) + ":" + "33".repeat(16) + ":aabbcc";
const POD = "https://pod.example.com";

function relayCall() {
  return {
    event: "relay.call",
    from: "crew",
    ts: Date.now(),
    nonce: "n1",
    payload: { tool: "brain_current", args: {} },
    v: { major: 2 },
  };
}

function browserCtx(headers: Record<string, string>, env: Record<string, unknown> = {}): PagesContext {
  return {
    request: new Request("https://dash.example/api/r/relay", {
      method: "POST",
      headers: { "content-type": "application/json", Authorization: "Bearer vguest_tok", ...headers },
      body: JSON.stringify(relayCall()),
    }),
    env: { VANT_RELAY_ENABLED: "1", VANT_PROPERTY_LOCAL_ORIGIN: POD, ...env },
    params: {},
  } as unknown as PagesContext;
}

function signedHop(frame: { origin: string; path: string }): PagesContext {
  const raw = JSON.stringify({
    event: "relay.hop",
    from: "crew",
    ts: Date.now(),
    nonce: "n",
    payload: { ...frame, ct: CT },
    v: { major: 2 },
  });
  return {
    request: new Request("https://dash.example/api/r/relay", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "X-Signature-256": createHmac("sha256", GATE).update(raw).digest("hex"),
      },
      body: raw,
    }),
    env: { VANT_RELAY_ENABLED: "1", VANT_RELAY_GATE_KEY: GATE },
    params: {},
  } as unknown as PagesContext;
}

afterEach(() => vi.restoreAllMocks());

describe("A: the hop never follows a redirect past its origin guard", () => {
  it("sends redirect:'manual' and refuses a 3xx answer typed UPST without reading it as the answer", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response("moved", { status: 302, headers: { location: "http://169.254.169.254/latest/meta-data/" } }),
    );
    const res = await onRequestPost(signedHop({ origin: "https://up.example.com", path: "/relay" }));
    expect(res.status).toBe(200);
    const init = fetchSpy.mock.calls[0][1] as RequestInit | undefined;
    expect(init?.redirect).toBe("manual");
    const ack = (await res.json()) as {
      dispatched?: number;
      reply?: { ok?: boolean; code?: string; error?: string; raw?: string };
    };
    expect(ack.dispatched).toBe(0);
    expect(ack.reply?.ok).toBe(false);
    expect(ack.reply?.code).toBe("E_RELAY_UPST");
    expect(ack.reply?.error ?? "").toMatch(/redirect/i);
    expect(ack.reply?.raw).toBeUndefined();
  });

  it("control: a 200 answer still rides reply.raw with redirect:'manual' set", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response("{\"pong\":true}", { status: 200 }));
    const res = await onRequestPost(signedHop({ origin: "https://up.example.com", path: "/relay" }));
    const ack = (await res.json()) as { dispatched?: number; reply?: { ok?: boolean; raw?: string } };
    expect((fetchSpy.mock.calls[0][1] as RequestInit | undefined)?.redirect).toBe("manual");
    expect(ack.dispatched).toBe(1);
    expect(ack.reply?.ok).toBe(true);
    expect(ack.reply?.raw).toBe("{\"pong\":true}");
  });
});

describe("B: relay door calls keep the caller's own rate-limit bucket", () => {
  it("two callers with different proxy addresses do not share one bucket", async () => {
    vi.stubGlobal("fetch", async () =>
      new Response(JSON.stringify({ result: { ok: true } }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }));
    const env = { VANT_EDGE_RATE_PER_MIN: "1" };
    const first = await onRequestPost(browserCtx({ "CF-Connecting-IP": "198.51.100.211" }, env));
    const second = await onRequestPost(browserCtx({ "CF-Connecting-IP": "198.51.100.212" }, env));
    const a = (await first.json()) as { dispatched?: number; reply?: { ok?: boolean } };
    const b = (await second.json()) as { dispatched?: number; reply?: { ok?: boolean; error?: string } };
    expect(a.dispatched).toBe(1);
    expect(a.reply?.ok).toBe(true);
    expect(b.dispatched, "second caller must not be throttled by the first caller's budget: " + JSON.stringify(b.reply)).toBe(1);
    expect(b.reply?.ok).toBe(true);
  });

  it("the proxy header is not forwarded to the pod (only spent at the edge)", async () => {
    const seen: Array<string | null> = [];
    vi.stubGlobal("fetch", async (_url: string, init: RequestInit) => {
      seen.push(new Headers(init.headers).get("CF-Connecting-IP"));
      return new Response(JSON.stringify({ result: { ok: true } }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    });
    await onRequestPost(browserCtx({ "CF-Connecting-IP": "198.51.100.213" }));
    expect(seen.length).toBe(1);
    expect(seen[0]).toBeNull();
  });
});

describe("C: the relay body cap is 1 MiB of UTF-8 bytes", () => {
  it("a 1.06 MB multi-byte JSON body (530k chars) is refused 413, not parsed", async () => {
    const big = JSON.stringify({ event: "relay.unknown", payload: { pad: "é".repeat(530_000) } });
    expect(big.length).toBeLessThan(1024 * 1024);
    expect(new TextEncoder().encode(big).byteLength).toBeGreaterThan(1024 * 1024);
    const res = await onRequestPost({
      request: new Request("https://dash.example/api/r/relay", {
        method: "POST",
        headers: { "content-type": "application/json", Authorization: "Bearer vguest_tok" },
        body: big,
      }),
      env: { VANT_RELAY_ENABLED: "1", VANT_PROPERTY_LOCAL_ORIGIN: POD },
      params: {},
    } as unknown as PagesContext);
    expect(res.status).toBe(413);
  });

  it("control: a small multi-byte body is still accepted (not refused by the cap)", async () => {
    vi.stubGlobal("fetch", async () =>
      new Response(JSON.stringify({ result: { ok: true } }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }));
    const res = await onRequestPost({
      request: new Request("https://dash.example/api/r/relay", {
        method: "POST",
        headers: { "content-type": "application/json", Authorization: "Bearer vguest_tok" },
        body: JSON.stringify({
          event: "relay.unknown",
          from: "crew",
          ts: Date.now(),
          nonce: "n",
          payload: { note: "café ✓" },
          v: { major: 2 },
        }),
      }),
      env: { VANT_RELAY_ENABLED: "1", VANT_PROPERTY_LOCAL_ORIGIN: POD },
      params: {},
    } as unknown as PagesContext);
    expect(res.status).toBe(200);
    const ack = (await res.json()) as { reply?: { code?: string } };
    expect(ack.reply?.code).toBe("E_RELAY_UNKNOWN_EVENT");
  });
});

describe("D: edge-side refusals name the real cause, not the pod", () => {
  it("a missing pod origin is reported as an origin gap, not 'the pod did not accept'", async () => {
    const res = await onRequestPost({
      request: new Request("https://dash.example/api/r/relay", {
        method: "POST",
        headers: { "content-type": "application/json", Authorization: "Bearer vguest_tok" },
        body: JSON.stringify(relayCall()),
      }),
      env: { VANT_RELAY_ENABLED: "1" },
      params: {},
    } as unknown as PagesContext);
    const ack = (await res.json()) as { dispatched?: number; reply?: { ok?: boolean; code?: string; error?: string } };
    expect(ack.dispatched).toBe(0);
    expect(ack.reply?.code).toBe("E_RELAY_UPST");
    expect(ack.reply?.error ?? "").toMatch(/origin/i);
    expect(ack.reply?.error ?? "").not.toMatch(/did not accept/i);
  });

  it("an edge bridge 502 E_BRIDGE_UNREACHABLE names its code instead of blaming the pod", async () => {
    vi.stubGlobal("fetch", async () =>
      new Response(JSON.stringify({ error: "E_BRIDGE_UNREACHABLE", property: "local" }), {
        status: 502,
        headers: { "content-type": "application/json" },
      }));
    const res = await onRequestPost(browserCtx({}));
    const ack = (await res.json()) as { reply?: { ok?: boolean; code?: string; error?: string } };
    expect(ack.reply?.ok).toBe(false);
    expect(ack.reply?.code).toBe("E_RELAY_UPST");
    expect(ack.reply?.error ?? "").toContain("E_BRIDGE_UNREACHABLE");
  });

  it("an edge throttle 429 E_EDGE_THROTTLED names the throttle", async () => {
    vi.stubGlobal("fetch", async () =>
      new Response(JSON.stringify({ error: "E_EDGE_THROTTLED", detail: "slow down", retryAfterSeconds: 12 }), {
        status: 429,
        headers: { "content-type": "application/json" },
      }));
    const res = await onRequestPost(browserCtx({}));
    const ack = (await res.json()) as { reply?: { ok?: boolean; code?: string; error?: string } };
    expect(ack.reply?.code).toBe("E_RELAY_UPST");
    expect(ack.reply?.error ?? "").toContain("E_EDGE_THROTTLED");
    expect(ack.reply?.error ?? "").not.toMatch(/pod did not accept/i);
  });
});

describe("E: the Authorization scheme is case-insensitive (RFC 7235)", () => {
  it("podTokenFor resolves a lowercase bearer credential instead of dropping it", async () => {
    const req = new Request("https://dash.example/api/mcp/exec", {
      headers: { Authorization: "bearer vguest_lower" },
    });
    const ctx = { request: req, env: {}, params: {} } as unknown as PagesContext;
    await expect(podTokenFor(ctx, req, "local")).resolves.toBe("vguest_lower");
  });

  it("forward() sends the canonical Bearer header upstream for a lowercase scheme", async () => {
    const seen: Array<string | null> = [];
    vi.stubGlobal("fetch", async (_url: string, init: RequestInit) => {
      seen.push(new Headers(init.headers).get("Authorization"));
      return new Response("{}", { status: 200, headers: { "content-type": "application/json" } });
    });
    const req = new Request("https://dash.example/api/mcp/exec", {
      method: "POST",
      headers: { "content-type": "application/json", Authorization: "bearer vguest_lower" },
      body: JSON.stringify({ tool: "brain_current", args: {} }),
    });
    const ctx = {
      request: req,
      env: { VANT_PROPERTY_LOCAL_ORIGIN: "https://pod.example.com" },
      params: {},
    } as unknown as PagesContext;
    const res = await forward(ctx, req);
    expect(res.status).toBe(200);
    expect(seen).toEqual(["Bearer vguest_lower"]);
  });

  it("control: a non-Bearer scheme is still not treated as a pod token", async () => {
    const req = new Request("https://dash.example/api/mcp/exec", {
      headers: { Authorization: "Basic dXNlcjpwYXNz" },
    });
    const ctx = { request: req, env: {}, params: {} } as unknown as PagesContext;
    await expect(podTokenFor(ctx, req, "local")).resolves.toBeNull();
  });
});
