import { renderToString } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ApiError, cruisePodWebhook, exec, travelerSend } from "../src/api";
import { propertyHref } from "../src/frame/AppLink";
import { ToolCall } from "../src/frame/ToolCall";
import { streamUrlFor } from "../src/frame/events";
import { importProfile } from "../src/lib/profile";
import { requestGuard } from "../src/lib/request-guard";
import { openEnvelope, sealEnvelope } from "../src/lib/seal";
import { mintTraveler } from "../src/lib/travel";
import { actions } from "../src/state";

/**
 * Hardening pins for the frontend API client, the frame links, and the
 * profile transport. Each finding is pinned by a test that fails before
 * its fix:
 *   H1  propertyHref put ?p= AFTER a route hash, so a palette/tool deep link
 *       landed on the wrong property (and wrong tool anchor)
 *   H2  ToolCall's "Open in Tools" link dropped ?p= entirely
 *   H3  streamUrlFor treated any `scheme://` door endpoint as a door lane
 *   H4  cruisePodWebhook's plain-http guard prefix-matched the hostname, so
 *       http://localhost.evil.example passed as "local network"
 *   H5  importProfile threw a raw TypeError (or accepted the value) for
 *       tokens/channelKeys null or array, and accepted a javascript: pod
 *       address, instead of a typed E_PROFILE_SHAPE
 *   H6  a JSON-RPC error envelope dropped the pod's reasonCode and
 *       retryAfterSeconds (200 path), and a non-2xx JSON-RPC body dropped
 *       the pod's own message and nested wait
 *   H7  a bridge reply refusal put the reply's ms into ApiError.status and
 *       left ApiError.code unset
 */

async function refusalOf(p: Promise<unknown>): Promise<ApiError> {
  try {
    await p;
  } catch (e) {
    expect(e).toBeInstanceOf(ApiError);
    return e as ApiError;
  }
  throw new Error("expected a refusal");
}

const KEY32 = "k".repeat(32);
const PASS = "the-sovereign-passphrase-1";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  requestGuard.reset();
  actions.clearAccount();
  actions.switchProperty("local");
  actions.setRelayUsage(false);
  actions.setPodEndpoint("");
  actions.setPodWebhook("");
});

describe("H1 — propertyHref keeps the query before the route hash", () => {
  it("a hash route gets ?p= before the fragment and keeps the anchor intact", () => {
    expect(propertyHref("/tools#vant_health", "work")).toBe("/tools?p=work#vant_health");
    expect(propertyHref("/tools#vant_health", "local")).toBe("/tools#vant_health");
    expect(propertyHref("/agents", "prod-1")).toBe("/agents?p=prod-1");
    expect(propertyHref("/?tour=1", "work")).toBe("/?tour=1&p=work");
  });
});

describe("H2 — the tool panel's Tools link keeps the active property", () => {
  it("Open in Tools carries ?p= for a non-default property", () => {
    actions.switchProperty("work");
    const html = renderToString(<ToolCall name="vant_health" description="Check the pod" />);
    expect(html).toContain('data-testid="tool-link-vant_health"');
    expect(html).toContain('href="/tools?p=work#vant_health"');
    actions.switchProperty("local");
    const localHtml = renderToString(<ToolCall name="vant_health" description="Check the pod" />);
    expect(localHtml).toContain('href="/tools#vant_health"');
  });
});

describe("H3 — the stream URL only rides http(s) door endpoints", () => {
  it("a non-http scheme falls back to the edge bridge with the property", () => {
    expect(streamUrlFor("javascript://evil.example", "local")).toBe("/api/mcp/events?p=local");
    expect(streamUrlFor("file:///etc/passwd", "work")).toBe("/api/mcp/events?p=work");
    expect(streamUrlFor("https://pod.example/", "work")).toBe("https://pod.example/mcp/events");
    expect(streamUrlFor("http://localhost:3457", "local")).toBe("http://localhost:3457/mcp/events");
  });
});

describe("H4 — the plain-http pod webhook guard checks the whole host", () => {
  it("refuses a public hostname that merely starts with a local-network prefix", async () => {
    actions.bindChannelKey("local", KEY32);
    const fetchMock = vi.fn(async () =>
      new Response(JSON.stringify({ reply: { ok: false, code: "E_TEST", error: "reached fetch" } }), {
        status: 200,
      }),
    );
    vi.stubGlobal("fetch", fetchMock);
    for (const url of [
      "http://localhost.evil.example",
      "http://127.0.0.1.attacker.example",
      "http://10.example.com",
      "http://192.168.evil.example",
    ]) {
      await expect(cruisePodWebhook("brain_current", {}, url)).rejects.toThrow(/Plain http:\/\/ only works/);
    }
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("control: a real loopback or private-LAN pod still reaches the webhook", async () => {
    actions.bindChannelKey("local", KEY32);
    const fetchMock = vi.fn(async () =>
      new Response(JSON.stringify({ reply: { ok: false, code: "E_STOP", error: "reached the pod lane" } }), {
        status: 200,
      }),
    );
    vi.stubGlobal("fetch", fetchMock);
    for (const url of ["http://127.0.0.1:3467", "http://192.168.1.20:3467", "http://10.0.0.5:3467", "http://172.16.0.9:3467"]) {
      await expect(cruisePodWebhook("brain_current", {}, url)).rejects.toThrow(/E_STOP/);
    }
    const called = fetchMock.mock.calls.map((call) => String(call[0]));
    expect(called).toContain("http://127.0.0.1:3467/relay");
    expect(called).toContain("http://192.168.1.20:3467/relay");
    expect(called).toContain("http://10.0.0.5:3467/relay");
    expect(called).toContain("http://172.16.0.9:3467/relay");
  });
});

describe("H5 — importProfile refuses malformed profile fields with a typed code", () => {
  async function sealedProfile(extra: Record<string, unknown>): Promise<string> {
    const payload = JSON.stringify({
      v: 1,
      kind: "bolete-profile",
      exported: 1,
      chain: [],
      tokens: {},
      channelKeys: {},
      ...extra,
    });
    return "vprof-1:" + (await sealEnvelope(payload, PASS, { minLen: 8, what: "passphrase" }));
  }

  it("tokens or channelKeys that are null or an array refuse with E_PROFILE_SHAPE", async () => {
    for (const bad of [
      { tokens: null },
      { channelKeys: null },
      { tokens: [] },
      { channelKeys: [] },
    ]) {
      await expect(importProfile(await sealedProfile(bad), PASS)).rejects.toThrow(/E_PROFILE_SHAPE/);
    }
  });

  it("a saved pod address that is not http(s) refuses with E_PROFILE_SHAPE", async () => {
    await expect(
      importProfile(await sealedProfile({ podEndpoint: "javascript://evil.example/x" }), PASS),
    ).rejects.toThrow(/E_PROFILE_SHAPE/);
    await expect(
      importProfile(await sealedProfile({ podEndpoint: "ftp://pod.example" }), PASS),
    ).rejects.toThrow(/E_PROFILE_SHAPE/);
    await expect(
      importProfile(await sealedProfile({ podEndpoint: "https://exa mple" }), PASS),
    ).rejects.toThrow(/E_PROFILE_SHAPE/);
    const ok = await importProfile(await sealedProfile({ podEndpoint: "https://pod.example" }), PASS);
    expect(ok.podEndpoint).toBe("https://pod.example");
  });
});

describe("H6 — door refusals keep the pod's reason code, message, and wait", () => {
  it("a 200 JSON-RPC error envelope keeps reasonCode and retryAfterSeconds", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        new Response(
          JSON.stringify({
            jsonrpc: "2.0",
            error: {
              code: -32600,
              message: 'operator seat does not allow "vant_config_set"',
              reasonCode: "E_OPERATOR_TOOL_DENIED",
              retryAfterSeconds: 12,
            },
            id: null,
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
      ),
    );
    const err = await refusalOf(exec("vant_config_set", { key: "x", value: "y" }));
    expect(err.status).toBeUndefined();
    expect(err.code).toBe("E_OPERATOR_TOOL_DENIED");
    expect(err.retryAfterSeconds).toBe(12);
    expect(err.message).toContain('operator seat does not allow "vant_config_set"');
  });

  it("a 403 JSON-RPC error body keeps the pod's own sentence and code", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        new Response(
          JSON.stringify({
            jsonrpc: "2.0",
            error: {
              code: -32600,
              message: "guest management is admin-only — a guest can never manage guests",
              reasonCode: "E_GUEST_ADMIN",
            },
            id: null,
          }),
          { status: 403, headers: { "content-type": "application/json" } },
        ),
      ),
    );
    const err = await refusalOf(exec("guest_list", {}));
    expect(err.status).toBe(403);
    expect(err.code).toBe("E_GUEST_ADMIN");
    expect(err.message).toContain("guest management is admin-only");
    expect(err.message).toContain("E_GUEST_ADMIN");
    expect(err.message).toContain("403");
    expect(err.message).toContain("does not have permission");
  });

  it("a 429 JSON-RPC error body names the code and the nested retry wait", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        new Response(
          JSON.stringify({
            jsonrpc: "2.0",
            error: {
              code: -32600,
              message: "read budget exhausted for this guest — normal dashboards fit; crawlers do not",
              reasonCode: "E_GUEST_THROTTLED",
              retryAfterSeconds: 17,
            },
            id: null,
          }),
          { status: 429, headers: { "content-type": "application/json" } },
        ),
      ),
    );
    const err = await refusalOf(exec("vant_audit_list", {}));
    expect(err.status).toBe(429);
    expect(err.code).toBe("E_GUEST_THROTTLED");
    expect(err.retryAfterSeconds).toBe(17);
    expect(err.message).toContain("E_GUEST_THROTTLED");
    expect(err.message).toContain("429");
  });
});

describe("H7 — a bridge reply refusal never puts its timing into ApiError.status", () => {
  it("travelerSend keeps the typed code and leaves status unset", async () => {
    const pkt = await mintTraveler({ from: "bolete-client", slots: { title: "refusal" } });
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        new Response(
          JSON.stringify({
            received: true,
            event: "relay.travel",
            handlers: 0,
            dispatched: 0,
            reply: { ok: false, code: "E_TRAVELER_ADDRESS", error: "bad address", ms: 403 },
          }),
          { status: 200 },
        ),
      ),
    );
    const err = await refusalOf(travelerSend(pkt));
    expect(err.code).toBe("E_TRAVELER_ADDRESS");
    expect(err.status).toBeUndefined();
    expect(err.kind).toBe("refused");
    expect(err.message).toContain("E_TRAVELER_ADDRESS");
    expect(err.message).toContain("bad address");
  });

  it("cruisePodWebhook keeps the typed code and leaves status unset when the pod refuses", async () => {
    actions.bindChannelKey("local", KEY32);
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        new Response(
          JSON.stringify({ reply: { ok: false, code: "E_RIDE_REPLAY", error: "already sent", ms: 600 } }),
          { status: 200 },
        ),
      ),
    );
    const err = await refusalOf(cruisePodWebhook("brain_current", {}, "https://pod.example"));
    expect(err.code).toBe("E_RIDE_REPLAY");
    expect(err.status).toBeUndefined();
    expect(err.kind).toBe("refused");
    expect(err.message).toContain("E_RIDE_REPLAY");
  });

  it("H8: a typed door refusal inside the sealed answer surfaces and never runs the call twice", async () => {
    actions.bindChannelKey("local", KEY32);
    actions.setRelayUsage(true);
    const calls: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init?: { body?: string }) => {
        calls.push(String(url));
        if (String(url).startsWith("/api/r/relay")) {
          const ct = (JSON.parse(String(init?.body ?? "{}")) as { payload?: { ct?: string } }).payload?.ct ?? "";
          const inner = JSON.parse(await openEnvelope(ct, KEY32)) as { nonce: string };
          const answer = JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            error: {
              code: -32600,
              message: "guest management is admin-only — a guest can never manage guests",
              reasonCode: "E_GUEST_ADMIN",
            },
          });
          const replyCt = await sealEnvelope(JSON.stringify({ nonce: inner.nonce, answer }), KEY32);
          return new Response(
            JSON.stringify({
              received: true,
              event: "relay.ride",
              handlers: 0,
              dispatched: 1,
              reply: { ok: true, rode: true, ct: replyCt, ms: 5 },
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        // The direct bridge would answer OK: if the refusal had failed over,
        // the call would have run a second time and this test would resolve.
        return new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result: { ok: true, ranAnyway: true } }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }),
    );
    const err = await refusalOf(exec("guest_list", {}));
    expect(err.code).toBe("E_GUEST_ADMIN");
    expect(err.message).toContain("guest management is admin-only");
    expect(calls).toEqual(["/api/r/relay"]);
  });
});
