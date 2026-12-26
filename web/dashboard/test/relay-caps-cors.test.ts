import { describe, expect, it } from "vitest";
import { onRequestGet } from "../functions/api/r/capabilities";
import type { PagesContext } from "../functions/types";

/**
 * The dashboard-relay caps page is the PUBLIC posture proof a browser reads
 * before trusting a relay (prd-relay.md 4.0). The dashboard's own Settings
 * and Chain clients fetch another relay's /api/r/capabilities cross-origin
 * and expect the wildcard CORS header the solo face sends. Without it the
 * browser blocks the read and a dashboard-relay cannot be added as a relay.
 *
 * T1088-VANT-C7R2E.
 */

const KEY = "c".repeat(32);

function ctx(env: Record<string, unknown>): PagesContext {
  return {
    request: new Request("https://brain.example/api/r/capabilities"),
    env,
    params: {},
  } as unknown as PagesContext;
}

describe("dashboard-relay caps: cross-origin readable only when mounted", () => {
  it("posture off answers 404 with no CORS widening", async () => {
    const res = await onRequestGet(ctx({}));
    expect(res.status).toBe(404);
    expect(res.headers.get("access-control-allow-origin")).toBeNull();
  });

  it("posture on answers 200 with wildcard CORS, nosniff and no secret", async () => {
    const res = await onRequestGet(ctx({ VANT_RELAY_ENABLED: "1", VANT_RELAY_GATE_KEY: KEY }));
    expect(res.status).toBe(200);
    expect(res.headers.get("access-control-allow-origin")).toBe("*");
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");
    expect(res.headers.get("referrer-policy")).toBe("no-referrer");
    const raw = await res.text();
    expect(raw).toContain('"flavor":"dashboard-relay"');
    expect(raw).toContain('"gateReady":true');
    expect(raw).not.toContain(KEY);
  });

  it("provider mode keeps the same wildcard CORS header", async () => {
    const res = await onRequestGet(
      ctx({
        VANT_RELAY_ENABLED: "1",
        VANT_RELAY_GATE_KEY: KEY,
        VANT_RELAY_PROVIDER_MODE: "1",
      }),
    );
    expect(res.status).toBe(200);
    expect(res.headers.get("access-control-allow-origin")).toBe("*");
    const body = (await res.json()) as { provider?: { posture?: string } };
    expect(body.provider?.posture).toBe("offering");
  });
});
