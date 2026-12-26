import { afterEach, describe, expect, it, vi } from "vitest";
import { onRequestPost } from "../functions/api/r/relay";
import type { PagesContext } from "../functions/types";

/**
 * A multi-call bridge family (relay.sync with entries, relay.lost) must not
 * ack ok:true when an EARLIER door call was refused. Regression:
 * forwardDoorCalls kept going after a refusal and judged only the LAST
 * response, so a refused first brain_write rode a delivered ack whenever
 * the final entry landed (the pod's own _dispatchBridge stops at the first
 * refusal and answers it typed).
 */

function ctx(body: unknown): PagesContext {
  return {
    request: new Request("https://dash.example/api/r/relay", {
      method: "POST",
      headers: { "content-type": "application/json", Authorization: "Bearer vguest_tok" },
      body: JSON.stringify(body),
    }),
    env: { VANT_RELAY_ENABLED: "1", VANT_PROPERTY_LOCAL_ORIGIN: "https://pod.example.com" },
    params: {},
  } as unknown as PagesContext;
}

const sync = (entries: unknown[]) => ({
  event: "relay.sync",
  from: "bolete-browser",
  ts: Date.now(),
  nonce: "n1",
  payload: { entries },
  v: { major: 2 },
});

afterEach(() => vi.unstubAllGlobals());

describe("relay intake: an earlier refused door call is never masked", () => {
  it("first brain_write refused, second ok -> reply ok:false, the rest not sent", async () => {
    const bodies: string[] = [];
    vi.stubGlobal("fetch", async (_url: string, init: RequestInit) => {
      bodies.push(String(await new Response(init.body).text()));
      return bodies.length === 1
        ? new Response(JSON.stringify({ error: { message: "append-only: a.md exists" } }), { status: 403 })
        : new Response(JSON.stringify({ result: { ok: true } }), { status: 200 });
    });
    const res = await onRequestPost(ctx(sync([
      { name: "a.md", content: "x" },
      { name: "b.md", content: "y" },
    ])));
    const ack = (await res.json()) as { reply: { ok: boolean; code?: string } };
    expect(ack.reply.ok).toBe(false);
    expect(ack.reply.code).toBe("E_RELAY_UPST");
    expect(bodies.length).toBe(1);
  });

  it("every call ok -> reply ok:true carrying the last answer", async () => {
    vi.stubGlobal("fetch", async () =>
      new Response(JSON.stringify({ result: { ok: true } }), { status: 200 }));
    const res = await onRequestPost(ctx(sync([
      { name: "a.md", content: "x" },
      { name: "b.md", content: "y" },
    ])));
    const ack = (await res.json()) as { reply: { ok: boolean; answer?: unknown } };
    expect(ack.reply.ok).toBe(true);
    expect(ack.reply.answer).toEqual({ result: { ok: true } });
  });
});

describe("relay intake: a broken or oversized pod answer is a typed ack", () => {
  it("a pod 200 whose body stream errors answers ok:false UPST instead of rejecting", async () => {
    vi.stubGlobal("fetch", async () => new Response(new ReadableStream<Uint8Array>({
      start(controller) { controller.error(new Error("socket reset at internal pod")); },
    }), { status: 200, headers: { "content-type": "application/json" } }));
    const res = await onRequestPost(ctx(sync([{ name: "a.md", content: "x" }])));
    expect(res.status).toBe(200);
    const ack = (await res.json()) as { reply?: { ok?: boolean; code?: string; error?: string } };
    expect(ack.reply?.ok).toBe(false);
    expect(ack.reply?.code).toBe("E_RELAY_UPST");
    expect(ack.reply?.error ?? "").not.toContain("socket reset");
  });

  it("a pod answer over 1 MiB is refused typed and the stream is cancelled", async () => {
    let pulls = 0;
    let cancelled = false;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulls += 1;
        if (pulls <= 8) controller.enqueue(new Uint8Array(600_000).fill(97));
        else controller.close();
      },
      cancel() { cancelled = true; },
    });
    vi.stubGlobal("fetch", async () => new Response(stream, { status: 200 }));
    const res = await onRequestPost(ctx(sync([{ name: "a.md", content: "x" }])));
    const ack = (await res.json()) as { reply?: { ok?: boolean; code?: string; error?: string } };
    expect(ack.reply?.ok).toBe(false);
    expect(ack.reply?.code).toBe("E_RELAY_UPST");
    expect(ack.reply?.error ?? "").toMatch(/size cap/i);
    // eight chunks + close would be needed to drain the answer
    expect(pulls).toBeLessThan(6);
    expect(cancelled).toBe(true);
  });
});

describe("relay intake: malformed relay.sync entries are a typed ack", () => {
  it("a null or shape-bent entry refuses NEEDS_ENVELOPE before any door call", async () => {
    const payloads = [
      { entries: [null] },
      { entries: [{ name: "a.md", content: "x" }, null] },
      { name: "a.md", content: "x", entries: [null] },
      { entries: [{ name: "a.md" }] },
    ];
    for (const payload of payloads) {
      const fetchSpy = vi.fn();
      vi.stubGlobal("fetch", fetchSpy);
      const res = await onRequestPost(ctx({
        event: "relay.sync",
        from: "bolete-browser",
        ts: Date.now(),
        nonce: "n1",
        payload,
        v: { major: 2 },
      }));
      expect(res.status).toBe(200);
      const ack = (await res.json()) as { reply?: { ok?: boolean; code?: string } };
      expect(ack.reply?.ok, JSON.stringify(payload)).toBe(false);
      expect(ack.reply?.code, JSON.stringify(payload)).toBe("E_RELAY_NEEDS_ENVELOPE");
      expect(fetchSpy, JSON.stringify(payload)).not.toHaveBeenCalled();
    }
  });
});
