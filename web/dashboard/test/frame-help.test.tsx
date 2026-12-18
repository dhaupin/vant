import { renderToString } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { SkipLink } from "../src/frame/SkipLink";
import { shouldCloseMobileNav } from "../src/frame/Frame";

/** Frame help and accessibility pins: the skip link points at the content
 *  anchor, and Escape closes the phone drawer without touching the desktop
 *  sidebar. */

describe("frame help", () => {
  it("renders a skip link that targets the main content anchor", () => {
    const html = renderToString(<SkipLink />);
    expect(html).toContain('href="#main"');
    expect(html).toContain("Skip to main content");
    expect(html).toContain('data-testid="skip-link"');
  });

  it("closes the mobile drawer on Escape only on narrow viewports", () => {
    expect(shouldCloseMobileNav("Escape", true)).toBe(true);
    expect(shouldCloseMobileNav("Escape", false)).toBe(false);
    expect(shouldCloseMobileNav("Enter", true)).toBe(false);
  });
});
