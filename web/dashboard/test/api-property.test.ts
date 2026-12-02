import { afterEach, describe, expect, it, vi } from "vitest";
import { bridgeCall, exec, health, tools } from "../src/api";
import { actions, getState } from "../src/state";

/**
 * Every bridge call must name the ACTIVE property (?p=, prd-web.md 3.4):
 * the bridge resolves the pod per request from ?p= and answers "local"
 * without it. The SSE stream already rode ?p= (frame/events.ts); exec,
 * tools, health and the relay families did not, so a tab on property
 * "work" (deep link or reload with ?p=work) sent its work token to the
 * LOCAL pod on every door call. The default property keeps its bare URLs
 * (the bridge's own default), so single-install deploys see no change.
 */

function stubFetch() {
  const urls: string[] = [];
  vi.stubGlobal("fetch", vi.fn(async (url: string) => {
    urls.push(String(url));
    const body = String(url).startsWith("/api/r/relay")
      ? { received: true, event: "relay.call", handlers: 0, dispatched: 1, reply: { ok: true } }
      : { jsonrpc: "2.0", result: { ok: true }, tools: [] };
    return new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
  }));
  return urls;
}

afterEach(() => {
  vi.unstubAllGlobals();
  actions.switchProperty("local");
  actions.setToken("work", null);
});

describe("bridge calls carry the active property", () => {
  it("property work: exec, tools, health and the relay families all name ?p=work", async () => {
    actions.switchProperty("work");
    actions.setToken("work", "vguest_" + "w".repeat(30));
    expect(getState().property).toBe("work");
    const urls = stubFetch();
    await exec("guest_list", {});
    await tools();
    await health();
    await bridgeCall("guest_list", {});
    expect(urls).toEqual([
      "/api/mcp/exec?p=work",
      "/api/mcp/tools?p=work",
      "/api/health?p=work",
      "/api/r/relay?p=work",
    ]);
  });

  it("the default property keeps the bare bridge URLs", async () => {
    const urls = stubFetch();
    await exec("guest_list", {});
    await tools();
    expect(urls).toEqual(["/api/mcp/exec", "/api/mcp/tools"]);
  });
});
