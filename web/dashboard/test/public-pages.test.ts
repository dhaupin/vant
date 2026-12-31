import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { PUBLIC_PAGES, isPublicPage } from "../src/frame/public-pages";

/**
 * Legal pages are readable signed out (issue #463 follow-up, found by opening
 * the app).
 *
 * THE DEFECT, measured on `npm run dev`: `Frame` wrapped EVERY route in
 * `AuthGate`, so `/terms` and `/privacy` answered the sign-in lander instead
 * of their own text. A legal page behind the gate cannot be read before a
 * person signs in, which is the moment they need it.
 *
 * P1/P2 grade the path law. P3 is a SHAPE GUARD, stated as one: a branch on
 * `isPublicPage` must appear before the `<AuthGate>` mount in Frame.tsx, or
 * the shell renders first and the page is unreachable again. It cannot prove
 * the resulting DOM without a full router harness; the live check is in the
 * round note.
 */
describe("public pages", () => {
  it("P1: /terms and /privacy are public pages", () => {
    expect(PUBLIC_PAGES).toContain("/terms");
    expect(PUBLIC_PAGES).toContain("/privacy");
    expect(isPublicPage("/terms")).toBe(true);
    expect(isPublicPage("/privacy/")).toBe(true);
  });

  it("P2: a module route and a lookalike child stay private", () => {
    expect(isPublicPage("/traveler")).toBe(false);
    expect(isPublicPage("/terms/extra")).toBe(false);
    expect(isPublicPage("")).toBe(false);
  });

  it("P4: /status is public - the page that explains an outage cannot need a session", () => {
    // Measured before this pin: a signed-out visitor asking "is this site up"
    // got the sign-in lander, which is the one answer that cannot help them.
    expect(PUBLIC_PAGES).toContain("/status");
    expect(isPublicPage("/status")).toBe(true);
    expect(isPublicPage("/status/")).toBe(true);
    // a child path of a public page is still a private route
    expect(isPublicPage("/status/deep")).toBe(false);
  });

  it("P3: Frame branches on isPublicPage before it mounts AuthGate", () => {
    const src = readFileSync(fileURLToPath(new URL("../src/frame/Frame.tsx", import.meta.url)), "utf8");
    const branch = src.indexOf("isPublicPage(location.pathname)");
    const gate = src.indexOf("<AuthGate>");
    expect(branch).toBeGreaterThan(-1);
    expect(gate).toBeGreaterThan(branch);
  });
});
