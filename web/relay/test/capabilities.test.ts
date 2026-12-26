import { describe, expect, it } from "vitest";
import { onRequestGet, onRequest as capsOnRequest } from "../functions/api/r/capabilities";
import { onRequest as relayOnRequest } from "../functions/api/r/relay";
import { onRequest as eventsOnRequest } from "../functions/api/r/events";
import type { PagesContext } from "../functions/types";
import { readPosture, whatItIs } from "../src/posture";

/**
 * GET /api/r/capabilities is the one PUBLIC proof a client reads before
 * trusting a hop. Two refusal properties ride it and nothing pinned them:
 * an unmounted relay answers 404 (which the page classifies as OFF, not as an
 * empty posture), and the gate secret it verifies with NEVER rides the page.
 * The page's own probe is injected, so these pins exercise the real edge
 * handler and the real classifier together - no server, no network.
 */

const KEY = "ab".repeat(32); // 64 hex chars: a ready gate

const context = (env: Record<string, unknown>): PagesContext => ({
    request: new Request("https://relay.example/api/r/capabilities"),
    env,
    params: {},
});

/** The edge's answer, handed to the page's probe exactly as fetch would. */
const asReply = <T extends { json: () => Promise<unknown>; ok: boolean; status: number }>(res: T) => async () => res;

describe("an unmounted relay is a 404 the page reads as OFF", () => {
    it("no VANT_RELAY_ENABLED means route-missing, and the page says NOT a relay", async () => {
        const res = await onRequestGet(context({}));
        expect(res.status).toBe(404);
        expect(await res.json()).toEqual({ error: "Not Found" });
        expect(await readPosture(asReply(res))).toEqual({ state: "off" });
    });

    it("the 404 body carries no capability shape", async () => {
        const raw = await (await onRequestGet(context({}))).text();
        expect(raw).not.toContain("surface");
    });
});

describe("a mounted relay states its posture and never its secret", () => {
    it("serves the r/2 capability shape for the solo flavor", async () => {
        const res = await onRequestGet(context({ VANT_RELAY_ENABLED: "1", VANT_RELAY_GATE_KEY: KEY }));
        expect(res.status).toBe(200);
        const caps = await res.json();
        expect(caps.relay).toBe("r/2");
        expect(caps.flavor).toBe("solo-relay");
        expect(caps.gated).toBe(true);
        expect(caps.gateReady).toBe(true);
        expect(caps.e2e).toBe("envelope-required");
        expect(caps.surface).toContain("POST /api/r/relay");
        expect(caps.surface).toContain("GET /api/r/events");
        expect(caps.posture).toContain("solo-relay");
    });

    it("NEVER echoes the gate secret (the page is public and cross-origin readable)", async () => {
        const res = await onRequestGet(context({ VANT_RELAY_ENABLED: "1", VANT_RELAY_GATE_KEY: KEY }));
        expect(res.headers.get("access-control-allow-origin")).toBe("*");
        const raw = await res.text();
        expect(raw).not.toContain(KEY);
        expect(raw).not.toMatch(/gateKey/i);
    });

    it("a too-short key is not gate-ready, and the page says why", async () => {
        const res = await onRequestGet(context({ VANT_RELAY_ENABLED: "1", VANT_RELAY_GATE_KEY: "short" }));
        const caps = await res.clone().json();
        expect(caps.gateReady).toBe(false);
        const probe = await readPosture(asReply(res));
        expect(probe.state).toBe("on");
        const rows = whatItIs(probe.state === "on" ? probe.caps : {});
        expect(rows.find((r) => r.label === "gate ready")?.value).toContain("no secret set");
    });

    it("an edge that answers 500 is DOWN on the page, not an empty posture", async () => {
        const broken = {
            ok: false,
            status: 500,
            json: async () => ({ error: "boom" }),
        };
        expect(await readPosture(asReply(broken))).toEqual({ state: "down" });
    });
});

describe("wrong methods and the keyless posture fail closed with typed JSON", () => {
    const req = (method: string, url: string, body?: string) =>
        new Request(url, { method, body, headers: body ? { "content-type": "application/json" } : undefined });
    const ctx = (request: Request, env: Record<string, unknown>): PagesContext => ({ request, env, params: {} });

    it("GET on the POST-only hop route answers 405 E_METHOD_NOT_ALLOWED, never SPA HTML", async () => {
        const res = await relayOnRequest(ctx(req("GET", "https://relay.example/api/r/relay"), {}));
        expect(res.status).toBe(405);
        expect(res.headers.get("allow")).toBe("POST");
        expect(res.headers.get("content-type")).toContain("application/json");
        expect(res.headers.get("x-content-type-options")).toBe("nosniff");
        expect(res.headers.get("referrer-policy")).toBe("no-referrer");
        expect(res.headers.get("cache-control")).toBe("no-store");
        expect(await res.json()).toEqual({ error: "E_METHOD_NOT_ALLOWED", allow: "POST" });
    });

    it("POST on the GET-only caps and stream routes answers 405 with Allow: GET", async () => {
        for (const run of [capsOnRequest, eventsOnRequest]) {
            const res = await run(ctx(req("POST", "https://relay.example/api/r/capabilities"), {}));
            expect(res.status).toBe(405);
            expect(res.headers.get("allow")).toBe("GET");
            expect(res.headers.get("x-content-type-options")).toBe("nosniff");
            expect(res.headers.get("referrer-policy")).toBe("no-referrer");
            expect(res.headers.get("cache-control")).toBe("no-store");
            expect(await res.json()).toEqual({ error: "E_METHOD_NOT_ALLOWED", allow: "GET" });
        }
    });

    it("enabled without a gate key answers 503 E_RELAY_GATE_REQUIRED on hops and streams", async () => {
        const env = { VANT_RELAY_ENABLED: "1" };
        const hop = await relayOnRequest(ctx(req("POST", "https://relay.example/api/r/relay", "{}"), env));
        expect(hop.status).toBe(503);
        const hopBody = await hop.json();
        expect(hopBody.ok).toBe(false);
        expect(hopBody.code).toBe("E_RELAY_GATE_REQUIRED");
        const stream = await eventsOnRequest(ctx(req("GET", "https://relay.example/api/r/events?origin=https://up.example&path=/s&ts=1"), env));
        expect(stream.status).toBe(503);
        const streamBody = await stream.json();
        expect(streamBody.ok).toBe(false);
        expect(streamBody.code).toBe("E_RELAY_GATE_REQUIRED");
    });
});
