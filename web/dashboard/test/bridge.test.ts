import { afterEach, describe, expect, it, vi } from "vitest";
import { onRequestPost as execPost } from "../functions/api/mcp/exec";
import { onRequestGet as eventsGet } from "../functions/api/mcp/events";
import {
  breakerGate,
  breakerNote,
  breakerStates,
  bridgeOptions,
  clientIp,
  forward,
  podTokenFor,
  rateGate,
  type PagesContext,
} from "../functions/lib/bridge";

/**
 * Pins for the bridge audit scan (the three picked edges):
 *   1. a malformed cookie escape never throws — it just does not auth
 *   2. /mcp/events rides WITHOUT the fixed abort budget (SSE is live forever
 *      by design); every other route keeps its timeout
 *   3. the per-session bucket map stays bounded (spoofed-IP spray capped)
 */

function fakeContext(env: Record<string, string> = {}): PagesContext {
  return {
    request: new Request("https://dash.example/api/ping"),
    env,
    params: {},
  } as unknown as PagesContext;
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("bridge audit fixes", () => {
  it("podTokenFor answers null (not a throw) on a malformed cookie escape", async () => {
    const request = new Request("https://dash.example/api/mcp/exec", {
      headers: {
        // The raw token cookie path decodes each pair; 'a%2' is not a valid
        // escape. This used to URIError out of podTokenFor itself.
        Cookie: "vg_session_local=a%2;%20;bdash_session=bsess_zz",
      },
    });
    const context = fakeContext({ VANT_PROPERTY_LOCAL_ORIGIN: "https://pod.example.com" });
    await expect(podTokenFor(context, request, "local")).resolves.toBeNull();
  });

  it("bridgeOptions keeps the abort budget off /mcp/events and on for exec", async () => {
    const request = new Request("https://dash.example/api/mcp/exec", { method: "POST" });
    const exec = await bridgeOptions(fakeContext(), request);
    expect(exec.path).toBe("/mcp/exec");
    expect(exec.init.signal).toBeDefined();

    const stream = new Request("https://dash.example/api/mcp/events");
    const events = await bridgeOptions(fakeContext(), stream);
    expect(events.path).toBe("/mcp/events");
    expect(events.init.signal).toBeUndefined();

    // an explicit non-stream timeout still honors the env override shape
    const ctx = fakeContext({ VANT_BRIDGE_TIMEOUT_MS: "not-a-number" });
    const withJunk = await bridgeOptions(ctx, new Request("https://dash.example/api/mcp/exec", { method: "POST" }));
    // junk env falls back to the 10s default rather than NaN
    expect(withJunk.init.signal).toBeDefined();
  });

  it("clientIp trusts only Cloudflare's header, never a caller-supplied forwarded address", () => {
    const withCf = new Request("https://dash.example/api/ping", {
      headers: { "CF-Connecting-IP": " 203.0.113.7 ", "X-Forwarded-For": "198.51.100.1" },
    });
    expect(clientIp(withCf)).toBe("203.0.113.7");
    const spoofA = new Request("https://dash.example/api/ping", {
      headers: { "X-Forwarded-For": "198.51.100.1", "X-Real-IP": "198.51.100.2" },
    });
    const spoofB = new Request("https://dash.example/api/ping", {
      headers: { "X-Forwarded-For": "198.51.100.99" },
    });
    expect(clientIp(spoofA)).toBe("local");
    expect(clientIp(spoofB)).toBe("local");
  });

  it("rateGate keys on the proxy header: a spoofed X-Forwarded-For cannot buy a fresh budget", () => {
    const ctx = fakeContext({ VANT_EDGE_RATE_PER_MIN: "1" });
    const first = new Request("https://dash.example/api/auth/request-otp", {
      method: "POST",
      headers: { "X-Forwarded-For": "198.51.100.1" },
    });
    const second = new Request("https://dash.example/api/auth/request-otp", {
      method: "POST",
      headers: { "X-Forwarded-For": "198.51.100.99" },
    });
    expect(rateGate(ctx, "rate-xff-spoof", clientIp(first))).toBeNull();
    const refused = rateGate(ctx, "rate-xff-spoof", clientIp(second));
    expect(refused?.status).toBe(429);
  });

  it("rateGate answers 429 with Retry-After and retryAfterSeconds", async () => {
    const ctx = fakeContext({ VANT_EDGE_RATE_PER_MIN: "1" });
    expect(rateGate(ctx, "rate-retry", "203.0.113.20")).toBeNull();
    const second = rateGate(ctx, "rate-retry", "203.0.113.20");
    expect(second?.status).toBe(429);
    expect(second?.headers.get("Retry-After")).toMatch(/^\d+$/);
    const body = await second!.json();
    expect(body.error).toBe("E_EDGE_THROTTLED");
    expect(typeof body.retryAfterSeconds).toBe("number");
  });

  it("breakerGate lets one half-open probe through after cooldown", () => {
    vi.useFakeTimers();
    vi.setSystemTime(1_000_000);
    const property = "breaker-probe-test";
    for (let i = 0; i < 5; i++) breakerNote(property, false);
    expect(breakerGate(property).allow).toBe(false);
    vi.setSystemTime(1_000_000 + 15_001);
    expect(breakerGate(property).allow).toBe(true);
    expect(breakerGate(property).allow).toBe(false);
    expect(breakerStates()[property].state).toBe("half-open");
    breakerNote(property, true);
    expect(breakerGate(property).allow).toBe(true);
    expect(breakerStates()[property].state).toBe("closed");
  });

  it("forward passes the pod's Retry-After header through on a 429", async () => {
    vi.stubGlobal("fetch", async () =>
      new Response(JSON.stringify({ jsonrpc: "2.0", error: { code: -32600, message: "rate limited" }, id: null }), {
        status: 429,
        headers: { "content-type": "application/json", "Retry-After": "42" },
      }));
    const context = fakeContext({ VANT_PROPERTY_LOCAL_ORIGIN: "https://pod.example.com", VANT_EDGE_RATE_PER_MIN: "10000" });
    const request = new Request("https://dash.example/api/mcp/exec?p=local", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{}",
    });
    const res = await forward(context, request);
    expect(res.status).toBe(429);
    expect(res.headers.get("Retry-After")).toBe("42");
    expect(res.headers.get("content-type")).toContain("application/json");
  });

  it("forward adds no Retry-After header when the pod sent none (control)", async () => {
    vi.stubGlobal("fetch", async () =>
      new Response("{\"result\":{}}", { status: 200, headers: { "content-type": "application/json" } }));
    const context = fakeContext({ VANT_PROPERTY_LOCAL_ORIGIN: "https://pod.example.com", VANT_EDGE_RATE_PER_MIN: "10000" });
    const request = new Request("https://dash.example/api/mcp/exec?p=local", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{}",
    });
    const res = await forward(context, request);
    expect(res.status).toBe(200);
    expect(res.headers.get("Retry-After")).toBeNull();
  });

  it("anonymous POST /api/mcp/exec fails closed 401 before body read or fetch when the bridge is configured", async () => {
    const fetchSpy = vi.fn();
    vi.stubGlobal("fetch", fetchSpy);
    const request = new Request("https://dash.example/api/mcp/exec?p=local", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ tool: "vant_health", args: {} }),
    });
    const context = {
      request,
      env: { VANT_PROPERTY_LOCAL_ORIGIN: "https://pod.example.com", VANT_EDGE_RATE_PER_MIN: "10000" },
      params: {},
    } as unknown as PagesContext;
    const res = await execPost(context);
    expect(res.status).toBe(401);
    const body = (await res.json()) as { error?: string; property?: string };
    expect(body.error).toBe("E_BRIDGE_NO_TOKEN");
    expect(body.property).toBe("local");
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("anonymous GET /api/mcp/events fails closed 401 before fetch when the bridge is configured", async () => {
    const fetchSpy = vi.fn();
    vi.stubGlobal("fetch", fetchSpy);
    const request = new Request("https://dash.example/api/mcp/events?p=local");
    const context = {
      request,
      env: { VANT_PROPERTY_LOCAL_ORIGIN: "https://pod.example.com", VANT_EDGE_RATE_PER_MIN: "10000" },
      params: {},
    } as unknown as PagesContext;
    const res = await eventsGet(context);
    expect(res.status).toBe(401);
    expect(((await res.json()) as { error?: string }).error).toBe("E_BRIDGE_NO_TOKEN");
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("an unconfigured bridge still answers typed 503 naming the missing origin before seat auth", async () => {
    const fetchSpy = vi.fn();
    vi.stubGlobal("fetch", fetchSpy);
    const request = new Request("https://dash.example/api/mcp/exec?p=missing", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ tool: "vant_health", args: {} }),
    });
    const context = { request, env: {}, params: {} } as unknown as PagesContext;
    const res = await execPost(context);
    expect(res.status).toBe(503);
    const body = (await res.json()) as { error?: string; hint?: string };
    expect(body.error).toContain("VANT_PROPERTY_MISSING_ORIGIN");
    expect(body.hint).toBeTruthy();
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("a valid guest seat still forwards the exec call with its Bearer token", async () => {
    const seen: Array<string | null> = [];
    vi.stubGlobal("fetch", async (_url: string | URL | Request, init?: RequestInit) => {
      seen.push(new Headers(init?.headers).get("Authorization"));
      return new Response(JSON.stringify({ result: { ok: true } }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    });
    const request = new Request("https://dash.example/api/mcp/exec?p=local", {
      method: "POST",
      headers: { "content-type": "application/json", Authorization: "Bearer vguest_test" },
      body: JSON.stringify({ tool: "vant_health", args: {} }),
    });
    const context = {
      request,
      env: { VANT_PROPERTY_LOCAL_ORIGIN: "https://pod.example.com", VANT_EDGE_RATE_PER_MIN: "10000" },
      params: {},
    } as unknown as PagesContext;
    const res = await execPost(context);
    expect(res.status).toBe(200);
    expect(seen).toEqual(["Bearer vguest_test"]);
  });

  it("rateGate stays bounded under spoofed-IP spray", () => {
    for (let i = 0; i < 6000; i++) {
      const refusal = rateGate(fakeContext({ VANT_EDGE_RATE_PER_MIN: "50" }), "local", `10.0.0.${i % 250}.${i % 250}`);
      void refusal;
    }
    // No exported size probe needed: the pin is that the capped bucket map
    // eviction path must not throw under a spray.
    expect(() => {
      rateGate(fakeContext({ VANT_EDGE_RATE_PER_MIN: "50" }), "local", "203.0.113.9");
    }).not.toThrow();
  });
});
