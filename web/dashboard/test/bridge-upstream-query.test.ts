import { afterEach, describe, expect, it, vi } from "vitest";
import { forward } from "../functions/lib/bridge";
import type { PagesContext } from "../functions/types";

/**
 * The bridge's own query params never reach the pod. `?p=` is the bridge's
 * routing (which property's origin) and `?h=` is the deploy stamp every
 * stamped build appends to its /api calls (src/lib/build.ts, prd-web.md 10)
 * - both are edge-only. The pod door matches its owned routes by EXACT
 * request target (`req.url === '/mcp/exec'`, lib/mcp.js): probed against
 * the real door, POST /mcp/exec?h=abc answers 404 {"error":"not found"}.
 * Regression: forward() appended the browser's whole query upstream, so in
 * any stamped deploy (CF_PAGES_COMMIT_SHA set) every exec/tools/health
 * call 404'd at the pod, and every non-local property did too.
 */

function ctx(url: string, method = "GET"): PagesContext {
  return {
    request: new Request(url, {
      method,
      headers: { "content-type": "application/json", Authorization: "Bearer vguest_x" },
      body: method === "POST" ? JSON.stringify({ tool: "vant_health", args: {} }) : undefined,
    }),
    env: {
      VANT_PROPERTY_LOCAL_ORIGIN: "https://home-pod.example.com",
      VANT_PROPERTY_WORK_ORIGIN: "https://work-pod.example.com",
    },
    params: {},
  } as unknown as PagesContext;
}

function stubFetch() {
  const seen: string[] = [];
  vi.stubGlobal("fetch", async (url: string) => {
    seen.push(String(url));
    return new Response("{}", { status: 200, headers: { "content-type": "application/json" } });
  });
  return seen;
}

afterEach(() => vi.unstubAllGlobals());

describe("bridge forward: the pod sees its own request target", () => {
  it("a stamped exec call reaches the pod's exact /mcp/exec", async () => {
    const seen = stubFetch();
    const c = ctx("https://dash.example/api/mcp/exec?h=0123456789abcdef", "POST");
    const res = await forward(c, c.request);
    expect(res.status).toBe(200);
    expect(seen).toEqual(["https://home-pod.example.com/mcp/exec"]);
  });

  it("?p= picks the pod and then stays at the edge", async () => {
    const seen = stubFetch();
    const c = ctx("https://dash.example/api/mcp/tools?p=work&h=0123456789abcdef");
    await forward(c, c.request);
    expect(seen).toEqual(["https://work-pod.example.com/mcp/tools"]);
  });

  it("the pod's own params still ride (the event tap's ?beat=)", async () => {
    const seen = stubFetch();
    const c = ctx("https://dash.example/api/mcp/events?p=local&beat=2000");
    await forward(c, c.request);
    expect(seen).toEqual(["https://home-pod.example.com/mcp/events?beat=2000"]);
  });
});
