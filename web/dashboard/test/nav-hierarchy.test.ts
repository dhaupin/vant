import { describe, expect, it } from "vitest";
import { MODULES } from "../src/frame/registry";
import {
  INTRA_CATEGORY_SPLIT,
  NAV_CATEGORIES,
  NAV_CATEGORY_IDS,
  categoryOf,
  isNavCategory,
  moduleGroups,
  modulesIn,
  navRoot,
} from "../src/frame/nav";

/** The nav hierarchy (prd-web.md 3.3-5c): the root lists categories, a
 *  category lists its modules, depth is bounded at two levels, and every
 *  row is computed from the ONE registry. */

describe("nav hierarchy (3.3-5c)", () => {
  it("every module lands in a known category", () => {
    for (const m of MODULES) {
      expect(NAV_CATEGORY_IDS).toContain(categoryOf(m));
    }
  });

  it("a module with no navCategory falls back to its flat section", () => {
    expect(categoryOf({ section: "observe" })).toBe("observe");
    expect(categoryOf({ section: "work" })).toBe("work");
    expect(categoryOf({ section: "ops" })).toBe("ops");
  });

  it("an explicit navCategory wins over the flat section", () => {
    expect(categoryOf({ section: "ops", navCategory: "relay" })).toBe("relay");
  });

  it("the root rows are exactly the non-empty categories, each with its count", () => {
    const root = navRoot();
    expect(root.length).toBeGreaterThan(0);
    for (const row of root) {
      expect(row.count).toBe(modulesIn(row.id).length);
      expect(row.count).toBeGreaterThan(0); // no dead-end category rows
    }
    // every module is reachable through exactly one root row
    const reachable = root.reduce((n, r) => n + r.count, 0);
    expect(reachable).toBe(MODULES.length);
  });

  it("categories partition the registry - no module appears twice", () => {
    const seen = new Set<string>();
    for (const id of NAV_CATEGORY_IDS) {
      for (const m of modulesIn(id)) {
        expect(seen.has(m.id)).toBe(false);
        seen.add(m.id);
      }
    }
    expect(seen.size).toBe(MODULES.length);
  });

  it("module routes are unique (a route resolves to one module)", () => {
    const routes = MODULES.map((m) => m.route);
    expect(new Set(routes).size).toBe(routes.length);
  });

  it("a category over the split gains a render-order subheader, never a third depth", () => {
    for (const id of NAV_CATEGORY_IDS) {
      const groups = moduleGroups(id);
      const flat = groups.flatMap((g) => g.items);
      expect(flat.map((m) => m.id)).toEqual(modulesIn(id).map((m) => m.id));
      if (modulesIn(id).length > INTRA_CATEGORY_SPLIT) {
        expect(groups.length).toBe(2);
        expect(groups[0].items.length).toBe(INTRA_CATEGORY_SPLIT);
        expect(groups[1].label).toBe("More");
      } else {
        expect(groups.length).toBe(1);
        expect(groups[0].label).toBeNull();
      }
    }
  });

  it("every category id is declared once and isNavCategory refuses junk", () => {
    expect(new Set(NAV_CATEGORY_IDS).size).toBe(NAV_CATEGORY_IDS.length);
    for (const id of NAV_CATEGORY_IDS) expect(isNavCategory(id)).toBe(true);
    for (const junk of [null, undefined, "", "root", "__proto__", "constructor", 7, {}]) {
      expect(isNavCategory(junk)).toBe(false);
    }
  });

  it("the five categories the PRD names are all declared", () => {
    expect(NAV_CATEGORIES.map((c) => c.id)).toEqual(["observe", "work", "ops", "missions", "relay"]);
  });
});
