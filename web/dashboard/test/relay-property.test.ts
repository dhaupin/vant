import { afterEach, describe, expect, it, vi } from "vitest";
import { onRequestPost } from "../functions/api/r/relay";
import type { PagesContext } from "../functions/types";

/**
 * The relay intake's translated door calls must reach the pod of the
 * property the CALLER named (?p=, prd-web.md 3.4) - the same pod the
 * caller's Bearer belongs to. Regression: forwardDoorCalls rebuilt the
 * door URL with `search = ""`, so the bridge saw no ?p= and resolved
 * "local" for every family: a browser on property "work" had its work
 * token (and its brain_write) delivered to the LOCAL pod.
 */

function ctx(url: string, body: unknown): PagesContext {
  return {
    request: new Request(url, {
      method: "POST",
      headers: { "content-type": "application/json", Authorization: "Bearer vguest_work_token" },
      body: JSON.stringify(body),
    }),
    env: {
      VANT_RELAY_ENABLED: "1",
      VANT_PROPERTY_LOCAL_ORIGIN: "https://home-pod.example.com",
      VANT_PROPERTY_WORK_ORIGIN: "https://work-pod.example.com",
    },
    params: {},
  } as unknown as PagesContext;
}

const call = {
  event: "relay.call",
  from: "bolete-browser",
  ts: Date.now(),
  nonce: "n1",
  payload: { tool: "guest_list", args: {} },
  v: { major: 2 },
};

afterEach(() => vi.unstubAllGlobals());

describe("relay intake: the door call rides the caller's property", () => {
  it("?p=work forwards to the work pod (never local)", async () => {
    const seen: string[] = [];
    vi.stubGlobal("fetch", async (url: string) => {
      seen.push(String(url));
      return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { "content-type": "application/json" } });
    });
    const res = await onRequestPost(ctx("https://dash.example/api/r/relay?p=work&h=abc", { ...call, ts: Date.now() }));
    expect(res.status).toBe(200);
    expect(seen).toEqual(["https://work-pod.example.com/mcp/exec?p=work"]);
  });

  it("no ?p= keeps the local default", async () => {
    const seen: string[] = [];
    vi.stubGlobal("fetch", async (url: string) => {
      seen.push(String(url));
      return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { "content-type": "application/json" } });
    });
    await onRequestPost(ctx("https://dash.example/api/r/relay", { ...call, ts: Date.now() }));
    expect(seen).toEqual(["https://home-pod.example.com/mcp/exec"]);
  });
});
