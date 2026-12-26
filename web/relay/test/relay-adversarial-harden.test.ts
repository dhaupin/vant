import { createHmac } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { onRequest as relayOnRequest, onRequestPost } from "../functions/api/r/relay";
import { onRequest as eventsOnRequest, onRequestGet as eventsGet } from "../functions/api/r/events";
import { onRequest as capabilitiesOnRequest } from "../functions/api/r/capabilities";
import { methods } from "../functions/lib/methods";
import { reset as resetEdgeControl } from "../functions/lib/edge-control.cjs";
import type { PagesContext } from "../functions/types";

/**
 * Relay fresh-eyes pins (T1099-VANT-MS3TS).
 *
 * - The shared method dispatcher looked handlers up through the prototype
 *   chain: an HTTP method named `constructor`, `toString`, `__proto__` or
 *   `hasOwnProperty` returned an inherited function/object and the route
 *   called it instead of answering 405.
 * - The edge host guard refused private/loopback/link-local IPv6 but let the
 *   deprecated site-local block fec0::/10 through, both on the hop and on
 *   the SSE stream.
 */

const GATE = "s".repeat(32);
const CT = "11".repeat(16) + ":" + "22".repeat(12) + ":" + "33".repeat(16) + ":aabbcc";
const ENV_ON = {
  VANT_RELAY_ENABLED: "1",
  VANT_RELAY_GATE_KEY: GATE,
  VANT_EDGE_RATE_PER_MIN: "1000",
};

function methodCtx(method: string): PagesContext {
  return {
    request: new Request("https://relay.example/api/r/relay", { method }),
    env: ENV_ON,
    params: {},
  } as unknown as PagesContext;
}

function hopCtx(origin: string, path = "/relay"): PagesContext {
  const raw = JSON.stringify({
    event: "relay.hop",
    from: "relay-adversarial-suite",
    ts: Date.now(),
    nonce: "n-adversarial",
    payload: { origin, path, ct: CT },
    v: { major: 2 },
  });
  return {
    request: new Request("https://relay.example/api/r/relay", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "X-Signature-256": createHmac("sha256", GATE).update(raw).digest("hex"),
      },
      body: raw,
    }),
    env: ENV_ON,
    params: {},
  } as unknown as PagesContext;
}

function eventsCtx(origin: string, path: string): PagesContext {
  const ts = String(Date.now());
  const query = new URLSearchParams({ origin, path, ts }).toString();
  const sig = createHmac("sha256", GATE).update("?" + query).digest("hex");
  return {
    request: new Request("https://relay.example/api/r/events?" + query, {
      method: "GET",
      headers: { "X-Signature-256": sig },
    }),
    env: ENV_ON,
    params: {},
  } as unknown as PagesContext;
}

function ackOf(res: Response): Promise<{ dispatched?: number; reply?: { ok?: boolean; code?: string; error?: string } }> {
  return res.json() as Promise<{ dispatched?: number; reply?: { ok?: boolean; code?: string; error?: string } }>;
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  resetEdgeControl();
});

describe("relay method dispatcher: prototype-chain method names never dispatch", () => {
  it("answers constructor/toString/__proto__/hasOwnProperty with a typed 405", async () => {
    const allowed = vi.fn(async () => new Response("ok", { status: 200 }));
    const dispatch = methods({ GET: allowed }, "GET");
    for (const method of ["constructor", "toString", "__proto__", "hasOwnProperty"]) {
      const res = await dispatch(methodCtx(method));
      expect(res instanceof Response, method).toBe(true);
      expect(res.status, method).toBe(405);
      expect(await res.json(), method).toEqual({ error: "E_METHOD_NOT_ALLOWED", allow: "GET" });
    }
    expect(allowed).not.toHaveBeenCalled();
  });

  it("refuses a prototype-chain method name on every solo route", async () => {
    const routes: Array<[string, (c: PagesContext) => Response | Promise<Response>, string]> = [
      ["relay", relayOnRequest, "POST"],
      ["events", eventsOnRequest, "GET"],
      ["capabilities", capabilitiesOnRequest, "GET"],
    ];
    for (const [name, handler, allow] of routes) {
      for (const method of ["constructor", "__proto__"]) {
        const res = await handler(methodCtx(method));
        expect(res instanceof Response, `${name} ${method}`).toBe(true);
        expect(res.status, `${name} ${method}`).toBe(405);
        expect(await res.json(), `${name} ${method}`).toEqual({ error: "E_METHOD_NOT_ALLOWED", allow });
      }
    }
  });
});

describe("solo relay: deprecated IPv6 site-local targets are refused", () => {
  for (const origin of ["https://[fec0::1]", "https://[FEC0:0:0:0:0:0:0:1]", "https://[feff::1]"]) {
    it(`hop refuses ${origin} as E_RELAY_BAD_ORIGIN before any fetch`, async () => {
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

  it("stream refuses a site-local IPv6 target with 403 before any fetch", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response("data", { status: 200 }));
    const res = await eventsGet(eventsCtx("https://[fec0::1]", "/events"));
    if (res.status === 200) {
      try {
        await res.body?.cancel();
      } catch {
        // pre-fix: release the handed-off mock stream before asserting
      }
    }
    expect(res.status).toBe(403);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("control: a public IPv6 literal still forwards", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response("pong", { status: 200 }));
    const res = await onRequestPost(hopCtx("https://[2606:4700::1111]"));
    const ack = await ackOf(res);
    expect(ack.dispatched).toBe(1);
    expect(ack.reply?.ok).toBe(true);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });
});
