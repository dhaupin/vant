import { createHmac } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { onRequestPost } from "../functions/api/r/relay";
import { rateGate } from "../functions/lib/bridge";
import type { PagesContext } from "../functions/types";

/**
 * Dashboard relay fresh-eyes pins (T1099-VANT-MS3TS).
 *
 * - bridge.rateGate kept a rolled-over bucket's old eviction position (the
 *   solo edge fixed the same rollover ordering), so a live bucket could be
 *   evicted first and reset to a fresh budget.
 * - The hop did not cancel a 3xx upstream body and did not link a client
 *   abort to the outbound fetch.
 * - A present-but-malformed seal (`null`, or a seal beside a non-string ct)
 *   fell back to the header lane instead of refusing 401 like the solo edge.
 * - The bridge in-band refusal check missed `result.error` alone, so a pod
 *   tool "not found" answer rode back as `ok: true`.
 * - The hop target guard let deprecated IPv6 site-local fec0::/10 through.
 */

const GATE = "d".repeat(32);
const CT = "11".repeat(16) + ":" + "22".repeat(12) + ":" + "33".repeat(16) + ":aabbcc";
const POD = "https://pod.example.com";

function event(name: string, payload: unknown) {
  return { event: name, from: "relay-adversarial-suite", ts: Date.now(), nonce: "n-adversarial", payload, v: { major: 2 } };
}

function signedHopAt(
  origin: string,
  path: string,
  extra: Record<string, unknown> = {},
  init: { signal?: AbortSignal } = {},
): { ctx: PagesContext; raw: string } {
  const raw = JSON.stringify(event("relay.hop", { origin, path, ct: CT, ...extra }));
  const ctx = {
    request: new Request("https://dash.example/api/r/relay", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "X-Signature-256": createHmac("sha256", GATE).update(raw).digest("hex"),
      },
      body: raw,
      signal: init.signal,
    }),
    env: { VANT_RELAY_ENABLED: "1", VANT_RELAY_GATE_KEY: GATE, VANT_EDGE_RATE_PER_MIN: "10000" },
    params: {},
  } as unknown as PagesContext;
  return { ctx, raw };
}

function browserCtx(body: unknown, ip: string): PagesContext {
  return {
    request: new Request("https://dash.example/api/r/relay", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        Authorization: "Bearer vguest_tok",
        "CF-Connecting-IP": ip,
      },
      body: JSON.stringify(body),
    }),
    env: {
      VANT_RELAY_ENABLED: "1",
      VANT_PROPERTY_LOCAL_ORIGIN: POD,
      VANT_EDGE_RATE_PER_MIN: "10000",
    },
    params: {},
  } as unknown as PagesContext;
}

function responseWithCancelSpy(status: number): { response: Response; cancelled: () => boolean } {
  let cancelled = false;
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new TextEncoder().encode("body"));
    },
    cancel() {
      cancelled = true;
    },
  });
  return { response: new Response(stream, { status }), cancelled: () => cancelled };
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("bridge.rateGate: rollover ordering protects live buckets from early eviction", () => {
  it("moves a rolled-over bucket to the newest eviction slot", () => {
    const minute = 60000;
    // A far-future window keeps the shared bucket map empty of prior tests.
    const baseWindow = (Math.floor(Date.now() / minute) + 1000) * minute;
    let now = baseWindow - minute;
    const nowSpy = vi.spyOn(Date, "now").mockImplementation(() => now);
    const ctx = {
      request: new Request("https://dash.example/api/x"),
      env: { VANT_EDGE_RATE_PER_MIN: "2" },
      params: {},
    } as unknown as PagesContext;
    const hit = (scope: string, ip: string) => rateGate(ctx, scope, ip);

    // Two live buckets at the old window, both over their limit (count 3 > 2).
    for (let i = 0; i < 3; i += 1) hit("roll-a", "ip-A");
    for (let i = 0; i < 3; i += 1) hit("roll-b", "ip-B");

    now = baseWindow;
    // B rolls first, then A rolls. A fixed map moves A after B; the buggy map
    // keeps A in its original (oldest) slot.
    for (let i = 0; i < 3; i += 1) hit("roll-b", "ip-B");
    for (let i = 0; i < 3; i += 1) hit("roll-a", "ip-A");

    // Fill the map to its 5,000 live-bucket cap, then force one eviction.
    for (let i = 0; i < 4998; i += 1) hit("roll-fill", `ip-${i}`);
    hit("roll-fill", "ip-overflow");

    try {
      // With the fix A is no longer the oldest live bucket and keeps its
      // over-limit count (429). Without it A was evicted and answers null.
      expect(hit("roll-a", "ip-A")?.status).toBe(429);
    } finally {
      nowSpy.mockRestore();
    }
  });
});

describe("relay.hop: malformed present seals refuse 401", () => {
  it("refuses seal: null on a header-signed hop before any fetch", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response("pong", { status: 200 }));
    const { ctx } = signedHopAt("https://up.example.com", "/relay", { seal: null });
    const res = await onRequestPost(ctx);
    expect(res.status).toBe(401);
    expect(((await res.json()) as { error?: string }).error ?? "").toMatch(/seal/i);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("refuses a present seal when ct is not a string, never falling back to the header lane", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response("pong", { status: 200 }));
    const { ctx } = signedHopAt("https://up.example.com", "/relay", {
      ct: 123,
      seal: { sig: "a".repeat(64), ts: Date.now() },
    });
    const res = await onRequestPost(ctx);
    expect(res.status).toBe(401);
    expect(((await res.json()) as { error?: string }).error ?? "").toMatch(/seal/i);
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});

describe("relay.hop: refused upstream answers release their bodies and aborts", () => {
  it("cancels the upstream body on a redirect before answering UPST", async () => {
    const marker = responseWithCancelSpy(302);
    vi.stubGlobal("fetch", async () => marker.response);
    const { ctx } = signedHopAt("https://up.example.com", "/relay");
    const res = await onRequestPost(ctx);
    const ack = (await res.json()) as { dispatched?: number; reply?: { ok?: boolean; code?: string; error?: string } };
    expect(marker.cancelled()).toBe(true);
    expect(ack.dispatched).toBe(0);
    expect(ack.reply?.ok).toBe(false);
    expect(ack.reply?.code).toBe("E_RELAY_UPST");
    expect(ack.reply?.error ?? "").toMatch(/redirect/i);
  });

  it("links a client abort to the outbound hop fetch signal", async () => {
    const clientAbort = new AbortController();
    let upstreamSignal: AbortSignal | undefined;
    let resolveFetch: ((r: Response) => void) | undefined;
    let fetchStartedResolve!: () => void;
    const fetchStarted = new Promise<void>((resolve) => {
      fetchStartedResolve = resolve;
    });
    vi.stubGlobal("fetch", (_url: string, init: RequestInit): Promise<Response> => {
      upstreamSignal = init.signal as AbortSignal | undefined;
      fetchStartedResolve();
      return new Promise<Response>((resolve, reject) => {
        resolveFetch = resolve;
        const sig = upstreamSignal;
        if (sig) {
          const onAbort = () => reject(sig.reason ?? new DOMException("aborted", "AbortError"));
          if (sig.aborted) onAbort();
          else sig.addEventListener("abort", onAbort, { once: true });
        }
      });
    });
    const { ctx } = signedHopAt("https://up.example.com", "/relay", {}, { signal: clientAbort.signal });
    const pending = onRequestPost(ctx);
    await fetchStarted;
    expect(upstreamSignal).toBeDefined();
    const observed = new Promise<string>((resolve) => {
      const sig = upstreamSignal as AbortSignal;
      if (sig.aborted) {
        resolve("aborted");
        return;
      }
      sig.addEventListener("abort", () => resolve("aborted"), { once: true });
      setTimeout(() => resolve("timeout"), 150);
    });
    clientAbort.abort(new Error("client gone"));
    try {
      expect(await observed).toBe("aborted");
      const res = await pending;
      const ack = (await res.json()) as { reply?: { ok?: boolean; code?: string; error?: string } };
      expect(ack.reply?.ok).toBe(false);
      expect(ack.reply?.code).toBe("E_RELAY_UPST");
      expect(ack.reply?.error).toBe("The hop target could not be reached.");
    } finally {
      // Pre-fix the fetch ignored the client abort and is still pending on the
      // timeout signal: settle it so the test process is not kept open.
      resolveFetch?.(new Response("late", { status: 200 }));
      await pending.catch(() => undefined);
    }
  });
});

describe("relay bridge: result.error alone is a refusal", () => {
  it("relay.sync stops on result.error and reports E_RELAY_UPST with its safe code", async () => {
    const bodies: string[] = [];
    vi.stubGlobal("fetch", async (_url: string, init: RequestInit) => {
      bodies.push(String(init.body));
      return new Response(JSON.stringify({
        result: bodies.length === 1 ? { error: "E_OPERATOR_TOOL_DENIED" } : { ok: true },
      }), { status: 200 });
    });
    const res = await onRequestPost(browserCtx(event("relay.sync", {
      entries: [{ name: "a.md", content: "1" }, { name: "b.md", content: "2" }],
    }), "198.51.100.101"));
    expect(res.status).toBe(200);
    const ack = (await res.json()) as {
      dispatched?: number;
      reply?: { ok?: boolean; code?: string; error?: string; family?: string };
    };
    expect(ack.dispatched).toBe(0);
    expect(ack.reply?.ok).toBe(false);
    expect(ack.reply?.code).toBe("E_RELAY_UPST");
    expect(ack.reply?.error).toContain("E_OPERATOR_TOOL_DENIED");
    expect(ack.reply?.family).toBeUndefined();
    expect(bodies.length).toBe(1);
  });

  it("relay.call with a pod 'not found' result.error is not reported as success", async () => {
    vi.stubGlobal("fetch", async () => new Response(JSON.stringify({
      result: { error: "not found", tool: "brain_read" },
    }), { status: 200 }));
    const res = await onRequestPost(browserCtx(event("relay.call", { tool: "brain_read", args: {} }), "198.51.100.102"));
    const ack = (await res.json()) as {
      dispatched?: number;
      reply?: { ok?: boolean; code?: string; error?: string };
    };
    expect(ack.dispatched).toBe(0);
    expect(ack.reply?.ok).toBe(false);
    expect(ack.reply?.code).toBe("E_RELAY_UPST");
    expect(ack.reply?.error).toBe("The pod did not accept the bridge call.");
    expect(ack.reply?.error ?? "").not.toContain("not found");
  });

  it("control: a result with a null error field still succeeds", async () => {
    vi.stubGlobal("fetch", async () => new Response(JSON.stringify({
      result: { ok: true, error: null },
    }), { status: 200 }));
    const res = await onRequestPost(browserCtx(event("relay.call", { tool: "brain_read", args: {} }), "198.51.100.103"));
    const ack = (await res.json()) as { reply?: { ok?: boolean } };
    expect(ack.reply?.ok).toBe(true);
  });
});

describe("relay.hop: deprecated IPv6 site-local targets are refused", () => {
  it("refuses https://[fec0::1] as E_RELAY_BAD_ORIGIN before any fetch", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response("pong", { status: 200 }));
    const { ctx } = signedHopAt("https://[fec0::1]", "/relay");
    const res = await onRequestPost(ctx);
    const ack = (await res.json()) as { dispatched?: number; reply?: { ok?: boolean; code?: string } };
    expect(ack.dispatched).toBe(0);
    expect(ack.reply?.ok).toBe(false);
    expect(ack.reply?.code).toBe("E_RELAY_BAD_ORIGIN");
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});
