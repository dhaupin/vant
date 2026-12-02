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
