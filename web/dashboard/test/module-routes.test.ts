import { describe, expect, it } from "vitest";
import { MODULES } from "../src/frame/registry";
import mainSource from "../src/main.tsx?raw";

/**
 * Every registry module must own a router route (prd-web.md 3.3: "new
 * module = new folder" + one registry row). main.tsx spells the routes
 * out index by index - `routeFor(MODULES[i])`, to keep each literal path
 * typed - so a registry row added without its line is listed in the nav
 * and answers the frame's 404. Regression: the traveler module
 * (MODULES[20], /traveler) shipped exactly that way. main.tsx mounts the
 * app on import, so this pins its route table structurally.
 */
describe("module routes: one router route per registry row", () => {
  it("main.tsx builds a route for every MODULES index, and none past the end", () => {
    const routed = [...mainSource.matchAll(/routeFor\(MODULES\[(\d+)\]\)/g)].map((m) => Number(m[1]));
    const missing = MODULES.map((m, i) => ({ i, route: m.route })).filter(({ i }) => !routed.includes(i));
    expect(missing).toEqual([]);
    expect(routed.filter((i) => i >= MODULES.length)).toEqual([]);
    expect(new Set(routed).size).toBe(routed.length);
  });
});
