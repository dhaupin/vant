import { describe, expect, it } from "vitest";
import * as audit from "../functions/api/audit";
import * as breakers from "../functions/api/breakers";
import * as properties from "../functions/api/properties";
import * as dashboardSettings from "../functions/api/dashboard-settings";
import * as lander from "../functions/api/lander";
import * as complianceIndex from "../functions/api/compliance/index";
import * as complianceExport from "../functions/api/compliance/export";
import * as capabilities from "../functions/api/r/capabilities";
import * as relay from "../functions/api/r/relay";
import * as mcpExec from "../functions/api/mcp/exec";
import * as mcpEvents from "../functions/api/mcp/events";
import * as mcpTools from "../functions/api/mcp/tools";
import * as health from "../functions/api/health";
import * as build from "../functions/api/build";
import * as apiCatchAll from "../functions/api/[[path]]";
import type { PagesContext } from "../functions/types";

/**
 * Hardening pass: every API route exports ONE onRequest dispatcher, so a
 * mistyped or wrong method answers a typed 405 JSON body (with an Allow
 * header) instead of falling through to the SPA asset as 200 HTML (live:
 * GET /api/mcp/exec returned index.html) or an empty 405. Unknown /api/*
 * paths answer 404 JSON from the catch-all instead of the same HTML.
 */

type Dispatcher = { onRequest?: (context: PagesContext) => Promise<Response> };

function ctx(method: string, path: string): PagesContext {
  return {
    request: new Request(`https://dash.example${path}`, { method }),
    env: {},
    params: {},
  } as unknown as PagesContext;
}

const routes: Array<{ name: string; path: string; mod: Dispatcher; wrong: string; allow: string }> = [
  { name: "audit", path: "/api/audit", mod: audit, wrong: "POST", allow: "GET" },
  { name: "breakers", path: "/api/breakers", mod: breakers, wrong: "POST", allow: "GET" },
  { name: "properties", path: "/api/properties", mod: properties, wrong: "POST", allow: "GET" },
  {
    name: "dashboard-settings",
    path: "/api/dashboard-settings",
    mod: dashboardSettings,
    wrong: "POST",
    allow: "GET, PUT",
  },
  { name: "lander", path: "/api/lander", mod: lander, wrong: "POST", allow: "GET, PUT, DELETE" },
  { name: "compliance index", path: "/api/compliance", mod: complianceIndex, wrong: "POST", allow: "GET" },
  {
    name: "compliance export",
    path: "/api/compliance/export",
    mod: complianceExport,
    wrong: "POST",
    allow: "GET",
  },
  { name: "capabilities", path: "/api/r/capabilities", mod: capabilities, wrong: "POST", allow: "GET" },
  { name: "relay", path: "/api/r/relay", mod: relay, wrong: "GET", allow: "POST" },
  { name: "mcp exec", path: "/api/mcp/exec", mod: mcpExec, wrong: "GET", allow: "POST" },
  { name: "mcp events", path: "/api/mcp/events", mod: mcpEvents, wrong: "POST", allow: "GET" },
  { name: "mcp tools", path: "/api/mcp/tools", mod: mcpTools, wrong: "POST", allow: "GET" },
  { name: "health", path: "/api/health", mod: health, wrong: "POST", allow: "GET" },
  { name: "build", path: "/api/build", mod: build, wrong: "POST", allow: "GET" },
];

describe("API method dispatchers", () => {
  for (const route of routes) {
    it(`${route.name}: a wrong method answers 405 JSON with Allow`, async () => {
      expect(typeof route.mod.onRequest).toBe("function");
      const res = await route.mod.onRequest!(ctx(route.wrong, route.path));
      expect(res.status).toBe(405);
      expect(res.headers.get("content-type")).toContain("application/json");
      expect(res.headers.get("allow")).toBe(route.allow);
      expect(await res.json()).toEqual({ error: "E_METHOD_NOT_ALLOWED", allow: route.allow });
    });
  }

  it("allowed GET verbs still reach the real handler (control)", async () => {
    const catalog = await complianceIndex.onRequest!(ctx("GET", "/api/compliance"));
    expect(catalog.status).toBe(200);
    expect((await catalog.json()) as { contract?: string }).toHaveProperty("contract", "vant-adapters/1");

    const breaker = await breakers.onRequest!(ctx("GET", "/api/breakers"));
    expect(breaker.status).toBe(200);
    expect((await breaker.json()) as Record<string, unknown>).toHaveProperty("breakers");

    const stamp = await build.onRequest!(ctx("GET", "/api/build"));
    expect(stamp.status).toBe(200);
    expect((await stamp.json()) as Record<string, unknown>).toHaveProperty("stamp");
  });

  it("unknown /api/* paths answer 404 JSON, never the SPA HTML", async () => {
    for (const method of ["GET", "POST", "PUT", "DELETE"]) {
      const res = await apiCatchAll.onRequest(ctx(method, "/api/does-not-exist"));
      expect(res.status).toBe(404);
      expect(res.headers.get("content-type")).toContain("application/json");
      expect(res.headers.get("cache-control")).toBe("no-store");
      expect(await res.json()).toMatchObject({ error: "E_NOT_FOUND" });
    }
  });
});
