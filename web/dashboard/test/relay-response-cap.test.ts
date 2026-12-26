import { createHmac } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { onRequestPost } from "../functions/api/r/relay";
import type { PagesContext } from "../functions/types";

/**
 * The dashboard hop answer cap is 512 KiB. The handler used to read the
 * whole upstream response with `up.text()` and check the length afterwards,
 * so a public target could make the edge buffer an unbounded answer before
 * the refusal. The reader now caps the stream and cancels it on overflow.
 *
 * T1081-VANT-V0SY1.
 */

const GATE = "r".repeat(32);
const CT = "11".repeat(16) + ":" + "22".repeat(12) + ":" + "33".repeat(16) + ":aabbcc";

function signedHop(): PagesContext {
  const raw = JSON.stringify({
    event: "relay.hop",
    from: "response-cap-suite",
    ts: Date.now(),
    nonce: "n1",
    payload: { origin: "https://up.example.com", path: "/relay", ct: CT },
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

type Ack = { dispatched?: number; reply?: { ok?: boolean; code?: string; raw?: string; error?: string } };

afterEach(() => vi.unstubAllGlobals());

describe("dashboard hop: the 512 KiB answer cap cancels a streamed answer", () => {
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
    const res = await onRequestPost(signedHop());
    const ack = (await res.json()) as Ack;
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
    const res = await onRequestPost(signedHop());
    const ack = (await res.json()) as Ack;
    expect(ack.dispatched).toBe(1);
    expect(ack.reply?.ok).toBe(true);
    expect(ack.reply?.raw).toBe("pong");
  });
});
