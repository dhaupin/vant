import { createHmac } from "node:crypto";
import { getEventListeners } from "node:events";
import { afterEach, describe, expect, it, vi } from "vitest";
import { onRequestPost } from "../functions/api/r/relay";
import { onRequestGet as eventsGet } from "../functions/api/r/events";
import {
  RATE_LIMITS,
  checkRequestBudget,
  reset as resetEdgeControl,
  setRateClock,
  stats as edgeStats,
} from "../functions/lib/edge-control.cjs";
import type { PagesContext } from "../functions/types";

/**
 * Solo relay hardening (parallel audit pass):
 * - client aborts reach the upstream fetch, free limiter slots promptly, and
 *   leave no abort listener behind on normal completion;
 * - a bounded per-IP pre-auth budget runs before body reads and HMAC work,
 *   trusts only CF-Connecting-IP, is shared across both doors, and keeps its
 *   bucket map capped and pruned;
 * - a present but malformed seal refuses 401 instead of being coerced and
 *   forwarded as an invalid upstream credential.
 */

const GATE = "r".repeat(32);
const CT = "11".repeat(16) + ":" + "22".repeat(12) + ":" + "33".repeat(16) + ":aabbcc";

function envOn(extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    VANT_RELAY_ENABLED: "1",
    VANT_RELAY_GATE_KEY: GATE,
    VANT_EDGE_RATE_PER_MIN: "1000",
    ...extra,
  };
}

function rawHop(payload: Record<string, unknown>): string {
  return JSON.stringify({
    event: "relay.hop",
    from: "edge-hardening-suite",
    ts: Date.now(),
    nonce: "n-hardening",
    payload,
    v: { major: 2 },
  });
}

function relayCtx(
  raw: string,
  options: {
    env?: Record<string, unknown>;
    signal?: AbortSignal;
    ip?: string;
    signed?: boolean;
    headers?: Record<string, string>;
  } = {},
): PagesContext {
  const headers: Record<string, string> = { "content-type": "application/json", ...(options.headers ?? {}) };
  if (options.signed !== false) {
    headers["X-Signature-256"] = createHmac("sha256", GATE).update(raw).digest("hex");
  }
  if (options.ip) headers["CF-Connecting-IP"] = options.ip;
  return {
    request: new Request("https://relay.example/api/r/relay", {
      method: "POST",
      headers,
      body: raw,
      signal: options.signal,
    }),
    env: options.env ?? envOn(),
    params: {},
  };
}

function eventsCtx(
  origin: string,
  path: string,
  options: { env?: Record<string, unknown>; signal?: AbortSignal; ip?: string; signed?: boolean } = {},
): PagesContext {
  const query = new URLSearchParams({ origin, path, ts: String(Date.now()) }).toString();
  const headers: Record<string, string> = {};
  if (options.signed !== false) {
    headers["X-Signature-256"] = createHmac("sha256", GATE).update("?" + query).digest("hex");
  }
  if (options.ip) headers["CF-Connecting-IP"] = options.ip;
  return {
    request: new Request("https://relay.example/api/r/events?" + query, { method: "GET", headers, signal: options.signal }),
    env: options.env ?? envOn(),
    params: {},
  };
}

function ackOf(res: Response): Promise<{ dispatched?: number; reply?: { ok?: boolean; code?: string; error?: string; raw?: string } }> {
  return res.json() as Promise<{ dispatched?: number; reply?: { ok?: boolean; code?: string; error?: string; raw?: string } }>;
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  resetEdgeControl();
});

describe("solo relay: client disconnect aborts the upstream fetch", () => {
  it("hop abort reaches fetch.signal, answers UPST, and releases the forward slot", async () => {
    const clientAbort = new AbortController();
    let upstreamSignal: AbortSignal | undefined;
    let fetchStartedResolve!: () => void;
    const fetchStarted = new Promise<void>((resolve) => { fetchStartedResolve = resolve; });
    vi.stubGlobal("fetch", (_url: string, init: RequestInit): Promise<Response> => {
      upstreamSignal = init.signal as AbortSignal;
      fetchStartedResolve();
      return new Promise<Response>((_resolve, reject) => {
        upstreamSignal?.addEventListener("abort", () => {
          reject(upstreamSignal?.reason ?? new Error("aborted"));
        }, { once: true });
      });
    });
    const pending = onRequestPost(relayCtx(rawHop({ origin: "https://up.example.com", path: "/relay", ct: CT }), {
      signal: clientAbort.signal,
    }));
    await fetchStarted;
    expect(upstreamSignal).toBeDefined();
    clientAbort.abort(new Error("client gone"));
    const res = await pending;
    expect(upstreamSignal?.aborted).toBe(true);
    const ack = await ackOf(res);
    expect(ack.reply?.ok).toBe(false);
    expect(ack.reply?.code).toBe("E_RELAY_UPST");
    expect(ack.reply?.error).toBe("The hop target could not be reached.");
    expect(edgeStats().inFlight).toBe(0);
  });

  it("stream abort reaches fetch.signal, answers 502, and releases the stream slot", async () => {
    const clientAbort = new AbortController();
    let upstreamSignal: AbortSignal | undefined;
    let fetchStartedResolve!: () => void;
    const fetchStarted = new Promise<void>((resolve) => { fetchStartedResolve = resolve; });
    vi.stubGlobal("fetch", (_url: string, init: RequestInit): Promise<Response> => {
      upstreamSignal = init.signal as AbortSignal;
      fetchStartedResolve();
      return new Promise<Response>((_resolve, reject) => {
        upstreamSignal?.addEventListener("abort", () => {
          reject(upstreamSignal?.reason ?? new Error("aborted"));
        }, { once: true });
      });
    });
    const pending = eventsGet(eventsCtx("https://stream.example", "/feed", { signal: clientAbort.signal }));
    await fetchStarted;
    expect(upstreamSignal).toBeDefined();
    clientAbort.abort(new Error("client gone"));
    const res = await pending;
    expect(upstreamSignal?.aborted).toBe(true);
    expect(res.status).toBe(502);
    const body = (await res.json()) as { ok?: boolean; error?: string };
    expect(body.ok).toBe(false);
    expect(body.error).toBe("The stream target could not be reached.");
    expect(edgeStats().streamsInFlight).toBe(0);
  });

  it("client abort while reading a slow hop answer stops the read, frees the slot, and removes the listener", async () => {
    const clientAbort = new AbortController();
    let upstreamSignal: AbortSignal | undefined;
    let readyResolve!: () => void;
    const ready = new Promise<void>((resolve) => { readyResolve = resolve; });
    vi.stubGlobal("fetch", async (_url: string, init: RequestInit): Promise<Response> => {
      const sig = init.signal as AbortSignal;
      upstreamSignal = sig;
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          sig.addEventListener("abort", () => {
            controller.error(sig.reason ?? new Error("aborted"));
          }, { once: true });
          readyResolve();
        },
      });
      return new Response(stream, { status: 200 });
    });
    const ctx = relayCtx(rawHop({ origin: "https://up.example.com", path: "/relay", ct: CT }), {
      signal: clientAbort.signal,
    });
    const pending = onRequestPost(ctx);
    await ready;
    expect(upstreamSignal?.aborted).toBe(false);
    clientAbort.abort(new Error("client gone"));
    const res = await pending;
    expect(upstreamSignal?.aborted).toBe(true);
    const ack = await ackOf(res);
    expect(ack.dispatched).toBe(0);
    expect(ack.reply?.ok).toBe(false);
    expect(ack.reply?.code).toBe("E_RELAY_UPST");
    expect(ack.reply?.error).toBe("The hop target could not be reached.");
    expect(edgeStats().inFlight).toBe(0);
    expect(getEventListeners(ctx.request.signal, "abort")).toHaveLength(0);
  });

  it("normal hop and stream completion detach the client-abort listener", async () => {
    vi.stubGlobal("fetch", async () => new Response("pong", { status: 200, headers: { "content-type": "text/event-stream" } }));
    const hop = relayCtx(rawHop({ origin: "https://up.example.com", path: "/relay", ct: CT }), {
      env: envOn(),
      ip: "203.0.113.41",
    });
    const hopRes = await onRequestPost(hop);
    expect((await ackOf(hopRes)).dispatched).toBe(1);
    expect(getEventListeners(hop.request.signal, "abort")).toHaveLength(0);

    const stream = eventsCtx("https://stream.example", "/feed", { env: envOn(), ip: "203.0.113.41" });
    const streamRes = await eventsGet(stream);
    expect(streamRes.status).toBe(200);
    expect(getEventListeners(stream.request.signal, "abort")).toHaveLength(0);
    await streamRes.body?.cancel();
  });

  it("cancelling a handed-off stream cancels the upstream reader and frees its slot", async () => {
    let upstreamCancelled = false;
    const upstream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode("data: one\n\n"));
      },
      cancel() {
        upstreamCancelled = true;
      },
    });
    vi.stubGlobal("fetch", async () => new Response(upstream, { status: 200, headers: { "content-type": "text/event-stream" } }));
    const res = await eventsGet(eventsCtx("https://stream.example", "/feed", { env: envOn(), ip: "203.0.113.42" }));
    expect(res.status).toBe(200);
    expect(edgeStats().streamsInFlight).toBe(1);
    await res.body?.cancel();
    expect(upstreamCancelled).toBe(true);
    expect(edgeStats().streamsInFlight).toBe(0);
  });
});

describe("solo relay: refused upstream answers release their bodies", () => {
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

  it("cancels the upstream body on a hop redirect before answering UPST", async () => {
    const marker = responseWithCancelSpy(302);
    vi.stubGlobal("fetch", async () => marker.response);
    const res = await onRequestPost(relayCtx(rawHop({ origin: "https://up.example.com", path: "/relay", ct: CT })));
    const ack = await ackOf(res);
    expect(ack.reply?.code).toBe("E_RELAY_UPST");
    expect(ack.reply?.error).toMatch(/redirect/i);
    expect(marker.cancelled()).toBe(true);
    expect(edgeStats().inFlight).toBe(0);
  });

  it("cancels the upstream body on a stream redirect or non-2xx answer", async () => {
    for (const status of [302, 500]) {
      const marker = responseWithCancelSpy(status);
      vi.stubGlobal("fetch", async () => marker.response);
      const res = await eventsGet(eventsCtx("https://stream.example", "/feed", {
        env: envOn(),
        ip: "203.0.113.70",
      }));
      expect(res.status, String(status)).toBe(502);
      expect(marker.cancelled(), String(status)).toBe(true);
      expect(edgeStats().streamsInFlight, String(status)).toBe(0);
    }
  });
});

describe("solo relay: per-client pre-auth request budget", () => {
  it("refuses the hop over budget before body read or signature work, and resets per window and IP", async () => {
    let now = 60_000 * 100;
    setRateClock(() => now);
    const env = envOn({ VANT_EDGE_RATE_PER_MIN: "2" });
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response("pong", { status: 200 }));

    for (let i = 0; i < 2; i++) {
      const res = await onRequestPost(relayCtx(rawHop({ origin: "https://up.example.com", path: "/relay", ct: CT }), {
        env,
        ip: "203.0.113.9",
      }));
      expect((await ackOf(res)).dispatched).toBe(1);
    }

    let pulls = 0;
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulls += 1;
        if (pulls === 1) controller.enqueue(new Uint8Array(8).fill(97));
        else controller.close();
      },
      cancel() {
        // cancelled by the reader if it ever starts
      },
    });
    const request = new Request("https://relay.example/api/r/relay", {
      method: "POST",
      headers: { "content-type": "application/json", "CF-Connecting-IP": "203.0.113.9" },
      body,
      duplex: "half",
    } as RequestInit);
    const refused = await onRequestPost({ request, env, params: {} } as PagesContext);
    expect(refused.status).toBe(429);
    expect(refused.headers.get("retry-after")).toBe("60");
    expect(refused.headers.get("cache-control")).toBe("no-store");
    expect(refused.headers.get("x-content-type-options")).toBe("nosniff");
    const refusedBody = (await refused.json()) as { ok?: boolean; code?: string; retryAfterSeconds?: number };
    expect(refusedBody.ok).toBe(false);
    expect(refusedBody.code).toBe("E_EDGE_THROTTLED");
    expect(refusedBody.retryAfterSeconds).toBe(60);
    // A Request may prefetch one chunk to fill its queue, but the handler must
    // not consume the body: it is still readable after the 429.
    expect(pulls).toBeLessThanOrEqual(1);
    expect(await request.text()).toBe("a".repeat(8));
    expect(fetchSpy).toHaveBeenCalledTimes(2);

    const other = await onRequestPost(relayCtx(rawHop({ origin: "https://up.example.com", path: "/relay", ct: CT }), {
      env,
      ip: "203.0.113.10",
    }));
    expect((await ackOf(other)).dispatched).toBe(1);

    now += 60_000;
    const later = await onRequestPost(relayCtx(rawHop({ origin: "https://up.example.com", path: "/relay", ct: CT }), {
      env,
      ip: "203.0.113.9",
    }));
    expect((await ackOf(later)).dispatched).toBe(1);
    expect(edgeStats().rateRefused).toBe(1);
  });

  it("refuses the stream over budget before signature work and never calls fetch", async () => {
    setRateClock(() => 60_000 * 250);
    const env = envOn({ VANT_EDGE_RATE_PER_MIN: "1" });
    let fetchCalls = 0;
    vi.stubGlobal("fetch", async () => {
      fetchCalls += 1;
      return new Response("data: hi\n\n", { status: 200, headers: { "content-type": "text/event-stream" } });
    });
    const first = await eventsGet(eventsCtx("https://stream.example", "/feed", { env, ip: "198.51.100.7" }));
    expect(first.status).toBe(200);
    expect(await first.text()).toBe("data: hi\n\n");
    expect(edgeStats().streamsInFlight).toBe(0);

    const second = await eventsGet(eventsCtx("https://stream.example", "/feed", {
      env,
      ip: "198.51.100.7",
      signed: false,
    }));
    expect(second.status).toBe(429);
    expect(second.headers.get("retry-after")).toBeTruthy();
    const body = (await second.json()) as { code?: string; retryAfterSeconds?: number };
    expect(body.code).toBe("E_EDGE_THROTTLED");
    expect(typeof body.retryAfterSeconds).toBe("number");
    expect(fetchCalls).toBe(1);
  });

  it("ignores caller-supplied X-Forwarded-For and shares one local bucket without the platform header", async () => {
    const env = envOn({ VANT_EDGE_RATE_PER_MIN: "1" });
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response("pong", { status: 200 }));
    const hopWith = (xff: string, ip?: string) => onRequestPost(relayCtx(
      rawHop({ origin: "https://up.example.com", path: "/relay", ct: CT }),
      { env, ip, headers: { "X-Forwarded-For": xff } },
    ));

    const first = await hopWith("1.1.1.1", "203.0.113.20");
    expect((await ackOf(first)).dispatched).toBe(1);
    const spoofed = await hopWith("2.2.2.2", "203.0.113.20");
    expect(spoofed.status).toBe(429);
    expect((await spoofed.json() as { code?: string }).code).toBe("E_EDGE_THROTTLED");

    const localFirst = await hopWith("3.3.3.3");
    expect((await ackOf(localFirst)).dispatched).toBe(1);
    const localSecond = await hopWith("4.4.4.4");
    expect(localSecond.status).toBe(429);
    expect(fetchSpy).toHaveBeenCalledTimes(2);
  });

  it("shares one budget across the hop and stream doors", async () => {
    setRateClock(() => 60_000 * 300);
    const env = envOn({ VANT_EDGE_RATE_PER_MIN: "1" });
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response("pong", { status: 200 }));
    const hop = await onRequestPost(relayCtx(rawHop({ origin: "https://up.example.com", path: "/relay", ct: CT }), {
      env,
      ip: "203.0.113.30",
    }));
    expect((await ackOf(hop)).dispatched).toBe(1);
    const stream = await eventsGet(eventsCtx("https://stream.example", "/feed", {
      env,
      ip: "203.0.113.30",
      signed: false,
    }));
    expect(stream.status).toBe(429);
    expect((await stream.json() as { code?: string }).code).toBe("E_EDGE_THROTTLED");
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });
});

describe("solo relay: fixed-window budget internals", () => {
  const NOW = 60_000 * 400;

  it("falls back to the default budget for any non-positive or non-integer override", () => {
    for (const raw of [undefined, "", "0", "-5", "1.5", "abc", "Infinity", "99999999999999999999"]) {
      resetEdgeControl();
      const env: Record<string, unknown> = raw === undefined ? {} : { VANT_EDGE_RATE_PER_MIN: raw };
      for (let i = 0; i < RATE_LIMITS.perMinuteDefault; i++) {
        expect(checkRequestBudget(env, "203.0.113.50", NOW), `${String(raw)} #${i}`).toBeNull();
      }
      const refused = checkRequestBudget(env, "203.0.113.50", NOW);
      expect(refused?.code, String(raw)).toBe("E_EDGE_THROTTLED");
      expect(refused?.retryAfterSeconds, String(raw)).toBe(60);
    }
  });

  it("counts Retry-After to the window end and resets on the next window", () => {
    const env = { VANT_EDGE_RATE_PER_MIN: "1" };
    const windowStart = 60_000 * 500;
    expect(checkRequestBudget(env, "203.0.113.51", windowStart)).toBeNull();
    const refused = checkRequestBudget(env, "203.0.113.51", windowStart + 58_500);
    expect(refused).toEqual({ ok: false, code: "E_EDGE_THROTTLED", retryAfterSeconds: 2 });
    expect(checkRequestBudget(env, "203.0.113.51", windowStart + 60_000)).toBeNull();
  });

  it("keeps the bucket map bounded and prunes expired windows before evicting a live bucket", () => {
    const env = { VANT_EDGE_RATE_PER_MIN: "5" };
    for (let i = 0; i < RATE_LIMITS.bucketCap; i++) {
      expect(checkRequestBudget(env, `ip-${i}`, NOW)).toBeNull();
    }
    expect(edgeStats().rateBuckets).toBe(RATE_LIMITS.bucketCap);
    // A new address in the same window evicts the oldest live bucket and keeps the cap.
    checkRequestBudget(env, "ip-new", NOW);
    expect(edgeStats().rateBuckets).toBe(RATE_LIMITS.bucketCap);
    // A new window prunes every expired bucket before adding the new address.
    checkRequestBudget(env, "ip-next-window", NOW + 60_000);
    expect(edgeStats().rateBuckets).toBe(1);
  });

  it("moves a rolled-over bucket to the newest eviction slot so live eviction cannot reset its count", () => {
    const env = { VANT_EDGE_RATE_PER_MIN: "1" };
    const nextWindow = NOW + 60_000;
    expect(checkRequestBudget(env, "ip-roll", NOW)).toBeNull();
    for (let i = 0; i < RATE_LIMITS.bucketCap - 1; i++) {
      expect(checkRequestBudget(env, `ip-live-${i}`, nextWindow)).toBeNull();
    }
    expect(edgeStats().rateBuckets).toBe(RATE_LIMITS.bucketCap);
    // Rolling ip-roll into the new window deletes and re-sets it, so the oldest
    // live bucket is ip-live-0, not ip-roll.
    expect(checkRequestBudget(env, "ip-roll", nextWindow)).toBeNull();
    expect(checkRequestBudget(env, "ip-roll", nextWindow)?.code).toBe("E_EDGE_THROTTLED");
    expect(checkRequestBudget(env, "ip-new-live", nextWindow)).toBeNull();
    expect(checkRequestBudget(env, "ip-roll", nextWindow)?.code).toBe("E_EDGE_THROTTLED");
  });
});

describe("solo relay: present malformed seals refuse 401 and are never coerced", () => {
  it("refuses a header-signed hop whose seal is present but malformed before any fetch", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response("pong", { status: 200 }));
    for (const seal of [{ sig: "x", ts: "bad" }, null, { sig: 123, ts: Date.now() }, "not-an-object"]) {
      const raw = rawHop({ origin: "https://up.example.com", path: "/relay", ct: CT, seal });
      const res = await onRequestPost(relayCtx(raw, { env: envOn() }));
      expect(res.status, JSON.stringify(seal)).toBe(401);
      const body = (await res.json()) as { error?: string };
      expect(body.error ?? "", JSON.stringify(seal)).toMatch(/seal/i);
    }
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("refuses a complete seal with a bad signature or a stale ts 401 before any fetch", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response("pong", { status: 200 }));
    const badSig = rawHop({
      origin: "https://up.example.com",
      path: "/relay",
      ct: CT,
      seal: { sig: "00".repeat(32), ts: Date.now() },
    });
    const badRes = await onRequestPost(relayCtx(badSig, { env: envOn() }));
    expect(badRes.status).toBe(401);
    expect(((await badRes.json()) as { error?: string }).error).toBe("Invalid seal signature");
    const goodSig = createHmac("sha256", GATE).update(CT).digest("hex");
    const stale = rawHop({
      origin: "https://up.example.com",
      path: "/relay",
      ct: CT,
      seal: { sig: goodSig, ts: Date.now() - 11 * 60 * 1000 },
    });
    const staleRes = await onRequestPost(relayCtx(stale, { env: envOn() }));
    expect(staleRes.status).toBe(401);
    expect(((await staleRes.json()) as { error?: string }).error).toMatch(/stale seal/i);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("forwards only the validated complete seal on a header-signed hop", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response("pong", { status: 200 }));
    const ts = Date.now();
    const sig = createHmac("sha256", GATE).update(CT).digest("hex");
    const raw = rawHop({ origin: "https://up.example.com", path: "/relay", ct: CT, seal: { sig, ts } });
    const res = await onRequestPost(relayCtx(raw, { env: envOn() }));
    const ack = await ackOf(res);
    expect(ack.reply?.ok).toBe(true);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    const init = fetchSpy.mock.calls[0][1] as RequestInit;
    const sent = JSON.parse(String(init.body)) as { ct?: string; seal?: { sig?: string; ts?: number } };
    expect(sent.ct).toBe(CT);
    expect(sent.seal).toEqual({ sig, ts });
  });

  it("control: an unsigned hop with a valid complete seal still forwards", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response("pong", { status: 200 }));
    const ts = Date.now();
    const sig = createHmac("sha256", GATE).update(CT).digest("hex");
    const raw = rawHop({ origin: "https://up.example.com", path: "/relay", ct: CT, seal: { sig, ts } });
    const res = await onRequestPost(relayCtx(raw, { env: envOn(), signed: false }));
    const ack = await ackOf(res);
    expect(ack.dispatched).toBe(1);
    expect(ack.reply?.ok).toBe(true);
    const init = fetchSpy.mock.calls[0][1] as RequestInit;
    const sent = JSON.parse(String(init.body)) as { seal?: { sig?: string; ts?: number } };
    expect(sent.seal).toEqual({ sig, ts });
  });
});
