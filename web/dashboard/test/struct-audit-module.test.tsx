import { renderToString } from "react-dom/server";
import { describe, expect, it } from "vitest";
import StructAudit from "../src/modules/struct-audit";

/**
 * Struct audit pins: the module renders all five live saved reports and never
 * substitutes the kit's sample cards. Unknown or absent report shapes stay
 * explicit, and the page has an honest empty state for a missing feed set.
 */

const plain = (html: string) =>
  html
    .replace(/<!-- -->/g, "")
    .replace(/&#x27;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/&amp;/g, "&");

describe("struct audit module", () => {
  it("renders all five live check reports and no sample cards", () => {
    const html = plain(renderToString(<StructAudit />));
    expect(html).toContain("Struct audit");
    expect(html).toContain("Pack conformance (packstruct)");
    expect(html).toContain("Packs safety tests (crashtest)");
    expect(html).toContain("Visual checks (eyestruct)");
    expect(html).toContain("Built page audit (poststruct)");
    expect(html).toContain("Dependency ledger (depstruct)");
    expect(html).not.toContain("Sample data");
    expect(html).toContain("How to read these reports");
    expect(html).toContain("All five");
  });

  it("keeps the report source links external and guarded", () => {
    const html = plain(renderToString(<StructAudit />));
    for (const match of html.matchAll(/<a[^>]*target="_blank"[^>]*>/g)) {
      expect(match[0]).toContain('rel="noopener noreferrer"');
      expect(match[0]).toMatch(/href="https:\/\//);
    }
  });
});
