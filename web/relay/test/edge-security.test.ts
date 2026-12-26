import { createHmac } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { onRequestPost } from "../functions/api/r/relay";
import { onRequestGet as eventsGet } from "../functions/api/r/events";
import { STREAM_LIMITS, reset as resetEdgeControl } from "../functions/lib/edge-control.cjs";
import type { PagesContext } from "../functions/types";

/**
 * Solo relay SSRF edges (T1081-VANT-V0SY1, parity with the dashboard edge).
 *
 * The solo hop forwarded every target the signed relay lane named and let
 * fetch follow redirects: a public origin could answer 3xx to http://,
 * loopback or the metadata address past every origin check. It also had no
 * dotted-name guard, so localhost, *.localhost and single-label hosts passed
 * before the fetch. The SSE stream-through had the same two gaps.
 *
 * The hop body was also read whole before the byte cap: a chunked body with
 * no Content-Length was buffered in full and then refused. It now refuses
 * and cancels the stream once the cap is crossed.
 */

const GATE = "s".repeat(32);
const CT = "11".repeat(16) + ":" + "22".repeat(12) + ":" + "33".repeat(16) + ":aabbcc";
const ENV_ON = { VANT_RELAY_ENABLED: "1", VANT_RELAY_GATE_KEY: GATE };

function relayCtx(raw: string, env: Record<string, unknown> = ENV_ON): PagesContext {
  return {
    request: new Request("https://relay.example/api/r/relay", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "X-Signature-256": createHmac("sha256", GATE).update(raw).digest("hex"),
      },
      body: raw,
    }),
    env,
    params: {},
  };
}

function hopCtx(origin: string, path = "/relay"): PagesContext {
  const raw = JSON.stringify({
    event: "relay.hop",
    from: "edge-security-suite",
    ts: Date.now(),
    nonce: "n1",
    payload: { origin, path, ct: CT },
    v: { major: 2 },
  });
  return relayCtx(raw);
}

function eventsCtx(origin: string, path: string, ts: string): PagesContext {
  const query = new URLSearchParams({ origin, path, ts }).toString();
  const sig = createHmac("sha256", GATE).update("?" + query).digest("hex");
  return {
    request: new Request("https://relay.example/api/r/events?" + query, {
      method: "GET",
      headers: { "X-Signature-256": sig },
    }),
    env: ENV_ON,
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

describe("solo relay hop: public origin guard", () => {
  for (const origin of [
    "https://localhost",
    "https://LOCALHOST.",
    "https://foo.localhost",
    "https://foo.localhost.",
    "https://intranet",
  ]) {
    it(`refuses ${origin} as E_RELAY_BAD_ORIGIN before any fetch`, async () => {
      const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response("pong", { status: 200 }));
      const res = await onRequestPost(hopCtx(origin));
      expect(res.status).toBe(200);
      const ack = await ackOf(res);
      expect(ack.dispatched).toBe(0);
      expect(ack.reply?.ok).toBe(false);
      expect(ack.reply?.code).toBe("E_RELAY_BAD_ORIGIN");
      expect(fetchSpy).not.toHaveBeenCalled();
    });
  }

  it("control: a public dotted https origin still forwards", async () => {
    vi.stubGlobal("fetch", async () => new Response("pong", { status: 200 }));
    const res = await onRequestPost(hopCtx("https://up.example.com"));
    const ack = await ackOf(res);
    expect(ack.dispatched).toBe(1);
    expect(ack.reply?.ok).toBe(true);
    expect(ack.reply?.raw).toBe("pong");
  });

  it("control: public IPv4 and IPv6 literals still forward", async () => {
    vi.stubGlobal("fetch", async () => new Response("pong", { status: 200 }));
    for (const origin of ["https://8.8.8.8", "https://[2606:4700::1111]"]) {
      const res = await onRequestPost(hopCtx(origin));
      const ack = await ackOf(res);
      expect(ack.dispatched, origin).toBe(1);
      expect(ack.reply?.ok, origin).toBe(true);
    }
  });
});

describe("solo relay hop: redirects never followed", () => {
  it("sends redirect:'manual' and refuses a 3xx typed UPST", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response("moved", { status: 302, headers: { location: "http://169.254.169.254/latest/meta-data/" } }),
    );
    const res = await onRequestPost(hopCtx("https://up.example.com"));
    const init = fetchSpy.mock.calls[0][1] as RequestInit | undefined;
    expect(init?.redirect).toBe("manual");
    const ack = await ackOf(res);
    expect(ack.dispatched).toBe(0);
    expect(ack.reply?.ok).toBe(false);
    expect(ack.reply?.code).toBe("E_RELAY_UPST");
    expect(ack.reply?.error ?? "").toMatch(/redirect/i);
    expect(ack.reply?.raw).toBeUndefined();
  });

  it("control: a 200 answer still rides reply.raw with redirect:'manual'", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response("{\"pong\":true}", { status: 200 }));
    const res = await onRequestPost(hopCtx("https://up.example.com"));
    const init = fetchSpy.mock.calls[0][1] as RequestInit | undefined;
    expect(init?.redirect).toBe("manual");
    const ack = await ackOf(res);
    expect(ack.dispatched).toBe(1);
    expect(ack.reply?.ok).toBe(true);
    expect(ack.reply?.raw).toBe("{\"pong\":true}");
  });

  it("a fetch error answers a fixed sentence, not DNS detail", async () => {
    vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("getaddrinfo ENOTFOUND internal.example"));
    const res = await onRequestPost(hopCtx("https://up.example.com"));
    const ack = await ackOf(res);
    expect(ack.reply?.ok).toBe(false);
    expect(ack.reply?.code).toBe("E_RELAY_UPST");
    expect(ack.reply?.error).toBe("The hop target could not be reached.");
    expect(ack.reply?.error ?? "").not.toContain("ENOTFOUND");
  });
});

describe("solo relay hop: the 1 MiB cap cancels a streamed body", () => {
  it("a chunked body with no Content-Length stops at the cap and cancels the stream", async () => {
    let pulls = 0;
    let cancelled = false;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulls += 1;
        if (pulls <= 3) controller.enqueue(new Uint8Array(600_000).fill(97));
        else controller.close();
      },
      cancel() {
        cancelled = true;
      },
    });
    const request = new Request("https://relay.example/api/r/relay", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: stream,
      duplex: "half",
    } as RequestInit);
    expect(request.headers.get("content-length")).toBeNull();
    const res = await onRequestPost({ request, env: ENV_ON, params: {} } as PagesContext);
    expect(res.status).toBe(413);
    expect(pulls).toBeLessThanOrEqual(2);
    expect(cancelled).toBe(true);
  });
});

describe("solo relay hop: the 512 KiB answer cap cancels a streamed answer", () => {
  it("cancels the upstream stream once the answer crosses the cap", async () => {
    let pulls = 0;
    let cancelled = false;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulls += 1;
        if (pulls <= 3) controller.enqueue(new Uint8Array(300_000).fill(97));
        else controller.close();
      },
      cancel() {
        cancelled = true;
      },
    });
    vi.stubGlobal("fetch", async () => new Response(stream, { status: 200 }));
    const res = await onRequestPost(hopCtx("https://up.example.com"));
    const ack = await ackOf(res);
    expect(ack.dispatched).toBe(0);
    expect(ack.reply?.ok).toBe(false);
    expect(ack.reply?.code).toBe("E_RELAY_UPST");
    expect(ack.reply?.raw).toBeUndefined();
    // three chunks + a closing pull would be needed to drain the answer
    expect(pulls).toBeLessThan(4);
    expect(cancelled).toBe(true);
  });

  it("control: a small answer still rides reply.raw", async () => {
    vi.stubGlobal("fetch", async () => new Response("pong", { status: 200 }));
    const res = await onRequestPost(hopCtx("https://up.example.com"));
    const ack = await ackOf(res);
    expect(ack.dispatched).toBe(1);
    expect(ack.reply?.ok).toBe(true);
    expect(ack.reply?.raw).toBe("pong");
  });
});

describe("solo relay SSE stream-through: origin guard and redirects", () => {
  it("refuses localhost and single-label stream targets 403 before any fetch", async () => {
    for (const origin of ["https://localhost", "https://stream.localhost", "https://intranet"]) {
      const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(
        new Response("data: hi\n\n", { status: 200, headers: { "content-type": "text/event-stream" } }),
      );
      const res = await eventsGet(eventsCtx(origin, "/feed", String(Date.now())));
      expect(res.status, origin).toBe(403);
      expect(fetchSpy, origin).not.toHaveBeenCalled();
      fetchSpy.mockRestore();
    }
  });

  it("sends redirect:'manual' and refuses a 3xx stream target", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response("moved", { status: 302, headers: { location: "http://169.254.169.254/" } }),
    );
    const res = await eventsGet(eventsCtx("https://stream.example", "/feed", String(Date.now())));
    const init = fetchSpy.mock.calls[0][1] as RequestInit | undefined;
    expect(init?.redirect).toBe("manual");
    expect(res.status).toBe(502);
    const body = (await res.json()) as { ok?: boolean; error?: string };
    expect(body.ok).toBe(false);
    expect(body.error ?? "").toMatch(/redirect/i);
  });

  it("control: a 200 stream still pipes verbatim with redirect:'manual'", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response("data: hi\n\n", { status: 200, headers: { "content-type": "text/event-stream" } }),
    );
    const res = await eventsGet(eventsCtx("https://stream.example", "/feed", String(Date.now())));
    const init = fetchSpy.mock.calls[0][1] as RequestInit | undefined;
    expect(init?.redirect).toBe("manual");
    expect(res.status).toBe(200);
    expect(await res.text()).toBe("data: hi\n\n");
  });

  it("control: a public IPv6 stream literal still pipes", async () => {
    vi.stubGlobal("fetch", async () =>
      new Response("data: hi\n\n", { status: 200, headers: { "content-type": "text/event-stream" } }),
    );
    const res = await eventsGet(eventsCtx("https://[2606:4700::1111]", "/feed", String(Date.now())));
    expect(res.status).toBe(200);
    expect(await res.text()).toBe("data: hi\n\n");
  });

  it("refuses a non-integer ts query with 401 even when signed", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response("data: hi\n\n", { status: 200, headers: { "content-type": "text/event-stream" } }),
    );
    const res = await eventsGet(eventsCtx("https://stream.example", "/feed", String(Date.now()) + "x"));
    expect(res.status).toBe(401);
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});

describe("solo relay SSE stream-through: per-isolate live-stream bound", () => {
  it("holds the bound, refuses the next stream 503 before fetch, and frees a slot on cancel", async () => {
    let fetchCalls = 0;
    vi.stubGlobal("fetch", async () => {
      fetchCalls += 1;
      const stream = new ReadableStream<Uint8Array>({});
      return new Response(stream, { status: 200, headers: { "content-type": "text/event-stream" } });
    });
    const held: Response[] = [];
    let after: Response | null = null;
    try {
      for (let i = 0; i < STREAM_LIMITS.maxStreams; i++) {
        const res = await eventsGet(eventsCtx("https://stream.example", "/feed", String(Date.now())));
        expect(res.status, `stream ${i}`).toBe(200);
        held.push(res);
      }
      expect(fetchCalls).toBe(STREAM_LIMITS.maxStreams);

      const refused = await eventsGet(eventsCtx("https://stream.example", "/feed", String(Date.now())));
      expect(refused.status).toBe(503);
      expect(refused.headers.get("retry-after")).toBe(String(STREAM_LIMITS.retryAfterSec));
      const body = (await refused.json()) as { ok?: boolean; code?: string; inFlight?: number; retryAfter?: number };
      expect(body.ok).toBe(false);
      expect(body.code).toBe("E_RELAY_QUEUE_FULL");
      expect(body.inFlight).toBe(STREAM_LIMITS.maxStreams);
      expect(body.retryAfter).toBe(STREAM_LIMITS.retryAfterSec);
      expect(fetchCalls).toBe(STREAM_LIMITS.maxStreams);

      await held[0].body?.cancel();
      after = await eventsGet(eventsCtx("https://stream.example", "/feed", String(Date.now())));
      expect(after.status).toBe(200);
      expect(fetchCalls).toBe(STREAM_LIMITS.maxStreams + 1);
    } finally {
      for (const res of held) await res.body?.cancel().catch(() => undefined);
      if (after) await after.body?.cancel().catch(() => undefined);
    }
  });
});
