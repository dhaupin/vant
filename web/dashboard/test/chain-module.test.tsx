import { renderToString } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import Chain, { HopRow, ProbeCard, capsFailure } from "../src/modules/chain";
import { relayCaps, ApiError } from "../src/api";
import { actions } from "../src/state";

/**
 * The prd-carrier-share.md §5 P5b pins: the chain module renders caps
 * verdicts plus the not-yet-e2e (core-rung) status HONESTLY — a 404 is a
 * record (not a crash), an inactive hop is never a greenwashed badge, and
 * the only cross-origin fetch the module may make is the public caps route.
 */
const CAPS = {
  relay: "r/2",
  flavor: "solo-relay",
  gated: true,
  gateReady: true,
  e2e: "envelope-required",
};

describe("HopRow — honest chain badges", () => {
  it("renders caps verdict verbatim + the landed P6b core-rung status (the e2e lane rides SEALED, stated verbatim)", () => {
    const html = renderToString(
      <HopRow label="relay hop" state={{ s: "on", caps: CAPS }} />,
    );
    expect(html).toContain("r/2");
    expect(html).toContain("solo-relay");
    expect(html).toContain("envelope-required");
    // entity-safe substring (renderToString escapes the apostrophe in
    // “profile's”): pin the load-bearing clause, not the whole sentence
    expect(html).toContain("stays sealed through this site");
    expect(html).toContain("linked at /pairing");
  });

  it("names the ACTIVE hop with a real badge, inactive hops with 'not routed yet'", () => {
    const active = renderToString(
      <HopRow label="pod bridge" state={{ s: "on", caps: CAPS }} active />,
    );
    expect(active).toContain("ACTIVE hop");
    expect(active).not.toContain("not routed yet");

    const inactive = renderToString(
      <HopRow label="your /web/relay hop" state={{ s: "on", caps: CAPS }} />,
    );
    expect(inactive).toContain("not routed yet");
    expect(inactive).not.toContain("ACTIVE hop");
  });

  it("404 = 'not a relay' honest record — never an error page, never fabricated caps", () => {
    const html = renderToString(
      <HopRow label=".deploy" state={{ s: "off" }} />,
    );
    expect(html).toContain("Not a relay");
    expect(html).not.toContain("envelope-required");
    expect(html).not.toContain("gate ready");
  });

  it("a direct pod bridge without gateReady does not claim hops refuse", () => {
    const html = renderToString(
      <HopRow
        label="pod bridge (direct Mode A/B)"
        state={{ s: "on", caps: { relay: "r/2", flavor: "direct pod bridge", e2e: "envelope-required" } }}
        direct
      />,
    );
    expect(html).toContain("gate n/a");
    expect(html).not.toContain("gate ready");
    expect(html).not.toContain("hops refuse");
  });

  it("a saved relay hop without gateReady is not described as a direct pod link", () => {
    const html = renderToString(
      <HopRow
        label="saved relay hop"
        state={{ s: "on", caps: { relay: "r/2", flavor: "solo-relay", e2e: "envelope-required" } }}
      />,
    );
    expect(html).toContain("did not report its signature gate status");
    expect(html).toContain("gate status not reported");
    expect(html).not.toContain("Direct connection to the pod");
    expect(html).not.toContain("gate n/a");
  });

  it("unreachable origin is a stated record too", () => {
    const html = renderToString(
      <HopRow label="deploy" state={{ s: "unreachable" }} />,
    );
    expect(html).toContain("answered nothing");
  });

  it("a refused caps read keeps its reason and never says 'not a relay'", () => {
    const html = renderToString(
      <HopRow
        label="deploy"
        state={{ s: "refused", why: "The relay answered with an error (HTTP 500). Try again later." }}
      />,
    );
    expect(html).toContain('data-testid="hop-refused"');
    expect(html).toContain("HTTP 500");
    expect(html).not.toContain("Not a relay");
  });
});

describe("capsFailure — only a 404 is 'not a relay'", () => {
  it("404 -> off; network -> unreachable", () => {
    expect(capsFailure(new ApiError("This address is not a relay.", "refused", 404))).toEqual({ s: "off" });
    expect(capsFailure(new ApiError("This address did not answer.", "network"))).toEqual({ s: "unreachable" });
    expect(capsFailure(new Error("boom"))).toEqual({ s: "unreachable" });
  });

  it("an HTTP error, unreadable caps, an old relay version, or unencrypted caps is a refusal with its reason", () => {
    const cases = [
      new ApiError("The relay answered with an error (HTTP 500). Try again later.", "refused", 500),
      new ApiError("The relay answered with an error (HTTP 403). Try again later.", "refused", 403),
      new ApiError("The relay sent a capabilities reply this page could not read. Try again later.", "shape"),
      new ApiError("The relay uses an unsupported version (r/1). This dashboard needs a relay that speaks r/2.", "refused", 200),
      new ApiError("The relay allows unencrypted traffic (found plain). This dashboard only uses encrypted relays (envelope-required).", "refused", 200),
    ];
    for (const error of cases) {
      const verdict = capsFailure(error);
      expect(verdict.s).toBe("refused");
      if (verdict.s === "refused") expect(verdict.why).toBe(error.message);
    }
  });
});

describe("relayCaps — the contract-defined public caps fetch, honest refusals", () => {
  const origin = "https://relay.example.com";

  afterEach(() => vi.restoreAllMocks());

  it("policy-reads the caps route and returns the parsed caps", async () => {
    const f = vi.fn().mockResolvedValue(
      new Response(JSON.stringify(CAPS), { status: 200 }),
    );
    vi.stubGlobal("fetch", f);
    const caps = await relayCaps(origin);
    expect(caps.relay).toBe("r/2");
    expect(f.mock.calls[0][0]).toBe(origin + "/api/r/capabilities");
  });

  it("404 refuses as an honest record, not a crash (ApiError, kind refused)", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(new Response('{"error":"Not Found"}', { status: 404 })),
    );
    try {
      await relayCaps(origin);
      throw new Error("should have refused");
    } catch (e) {
      expect(e).toBeInstanceOf(ApiError);
      expect((e as ApiError).kind).toBe("refused");
      expect((e as ApiError).status).toBe(404);
      expect((e as ApiError).message).toContain("not a relay");
    }
  });

  it("non-envelope-required (unencrypted) caps refuse LOUDLY", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        new Response(JSON.stringify({ ...CAPS, e2e: "plain" }), { status: 200 }),
      ),
    );
    try {
      await relayCaps(origin);
      throw new Error("should have refused");
    } catch (e) {
      expect((e as ApiError).message).toContain("only uses encrypted relays");
      expect((e as ApiError).message).toContain("envelope-required");
    }
  });

  it("non-r/2 caps refuse (this chain speaks r/2 only)", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        new Response(JSON.stringify({ ...CAPS, relay: "r/1" }), { status: 200 }),
      ),
    );
    await expect(relayCaps(origin)).rejects.toThrow(/unsupported version \(r\/1\).*speaks r\/2/);
  });
});

describe("ProbeCard — the probe rides the pod, ready-by-render", () => {
  it("renders the probe button and helper text, nothing auto-fires", () => {
    const html = renderToString(<ProbeCard />);
    expect(html).toContain("Test the connection");
    expect(html).toContain("test signal through the pod");
    // SSR renders no verdict until a probe is actually run — no fabricated data
    expect(html).not.toContain("ok:true");
  });

  it("explains that no pod seat is active instead of offering a 401 probe", () => {
    actions.setToken("local", null);
    const html = renderToString(<ProbeCard />);
    expect(html).toContain("No pod seat is active for this dashboard");
    expect(html).toContain("Settings");
    expect(html).toMatch(/disabled/);
  });

  it("offers the probe when a guest token is present", () => {
    actions.setToken("local", "vguest_test");
    try {
      const html = renderToString(<ProbeCard />);
      expect(html).not.toContain("No pod seat is active");
      expect(html).not.toMatch(/disabled=""/);
    } finally {
      actions.setToken("local", null);
    }
  });
});

describe("Chain module — the READ (registry #20)", () => {
  afterEach(() => {
    actions.setRelayUsage(false);
    actions.unbindChannelKey("local");
    actions.setRelayEndpoint("");
    actions.setPodEndpoint("");
    actions.markRoute(null);
  });

  it("imports cleanly and exports a component (module #20, route registered via registry+main routes)", () => {
    expect(typeof Chain).toBe("function");
  });

  it("names this site's relay hop as ACTIVE when the sealed route is in use", () => {
    actions.setRelayUsage(true);
    actions.bindChannelKey("local", "k".repeat(32));
    actions.setRelayEndpoint("https://relay.example.com");
    actions.markRoute("sealed-ride-e2e");
    const html = renderToString(<Chain />);
    const routeHops = html.slice(html.indexOf("Route hops"));
    expect(routeHops).toContain("Saved relay origin (local record)");
    expect(routeHops).toContain("relay (/api/r/relay)");
    expect(routeHops.indexOf("ACTIVE hop")).toBeGreaterThan(routeHops.indexOf("relay (/api/r/relay)"));
    expect(routeHops.indexOf("ACTIVE hop")).toBeLessThan(routeHops.indexOf("Pod link (direct connection)"));
    expect(html.match(/ACTIVE hop/g)).toHaveLength(1);
    expect(html).toContain("through the relay chain");
  });

  it("names the direct pod link as ACTIVE when direct, failed over, or pod address is set", () => {
    const directHtml = renderToString(<Chain />);
    const directHops = directHtml.slice(directHtml.indexOf("Route hops"));
    expect(directHops.indexOf("ACTIVE hop")).toBeGreaterThan(directHops.indexOf("Pod link (direct connection)"));
    expect(directHtml).toContain("direct from this site");

    actions.setRelayUsage(true);
    actions.bindChannelKey("local", "k".repeat(32));
    actions.setRelayEndpoint("https://relay.example.com");
    actions.markRoute("failover → direct pod bridge (sealed ride refused: E_RIDE_REPLAY)");
    const failoverHtml = renderToString(<Chain />);
    const failoverHops = failoverHtml.slice(failoverHtml.indexOf("Route hops"));
    expect(failoverHops.indexOf("ACTIVE hop")).toBeGreaterThan(failoverHops.indexOf("Pod link (direct connection)"));
    expect(failoverHtml).toContain("failing over to the direct pod link");

    actions.setPodEndpoint("http://localhost:3457");
    actions.markRoute("sealed-ride-e2e");
    const podHtml = renderToString(<Chain />);
    const podHops = podHtml.slice(podHtml.indexOf("Route hops"));
    expect(podHops.indexOf("ACTIVE hop")).toBeGreaterThan(podHops.indexOf("Pod link (direct connection)"));
    expect(podHtml).toContain("directly from this browser to the pod address you entered");
  });
});
