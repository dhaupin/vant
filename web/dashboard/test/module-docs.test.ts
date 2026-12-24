import { describe, expect, it } from "vitest";
import { MODULES } from "../src/frame/registry";
import { moduleDocsUrl } from "../src/frame/module-docs";

/**
 * Page docs links: every registry module maps to a section in
 * docs/dashboard/modules.md, the frame resolves it from the route, and
 * unknown routes get no link.
 */
describe("module docs links", () => {
  it("gives every registry module a unique docs section URL", () => {
    const urls = MODULES.map((mod) => moduleDocsUrl(mod.route));
    expect(urls.filter((url) => !url)).toEqual([]);
    for (const url of urls) {
      expect(url).toMatch(
        /^https:\/\/docs\.creadev\.org\/vant\/dashboard\/modules#[a-z0-9-]+$/,
      );
    }
    expect(new Set(urls).size).toBe(MODULES.length);
    expect(moduleDocsUrl("/work")).toBe(
      "https://docs.creadev.org/vant/dashboard/modules#work-1",
    );
    expect(moduleDocsUrl("/onboarding")).toBe(
      "https://docs.creadev.org/vant/dashboard/modules#connect-onboarding",
    );
  });

  it("resolves root, trailing slash, and unknown routes", () => {
    expect(moduleDocsUrl("/")).toBe(
      "https://docs.creadev.org/vant/dashboard/modules#live-board",
    );
    expect(moduleDocsUrl("/settings/")).toBe(
      "https://docs.creadev.org/vant/dashboard/modules#settings",
    );
    expect(moduleDocsUrl("/nope")).toBeNull();
  });
});
