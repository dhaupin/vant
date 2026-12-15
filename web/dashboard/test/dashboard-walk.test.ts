import { describe, expect, it } from "vitest";
import { deepLink } from "../src/modules/pairing";
import { parseResults } from "../src/modules/brains";

/**
 * Fixes found during the dashboard walk:
 *   - pairing deep links dropped the active ?p= property, so a scanned QR
 *     on another device opened the default "local" pod;
 *   - brains parseResults ignored plain string lists ({ brains: ["devstage"] })
 *     and fell back to raw JSON.
 */
describe("pairing deepLink keeps the active property", () => {
  it("preserves ?p= alongside the voucher code", () => {
    expect(deepLink("vhpair-abc123", "https://dash.example/guests?p=prod")).toBe(
      "https://dash.example/pairing?code=vhpair-abc123&p=prod",
    );
  });

  it("keeps the bare local deep link when no property is in the URL", () => {
    expect(deepLink("vhpair-abc123", "https://dash.example/guests")).toBe(
      "https://dash.example/pairing?code=vhpair-abc123",
    );
  });
});

describe("brains parseResults accepts plain string lists", () => {
  it("renders { brains: [\"devstage\"] } as a row, not opaque JSON", () => {
    const parsed = parseResults({ brains: ["devstage"] });
    expect(parsed.opaque).toBe(false);
    expect(parsed.rows).toEqual([{ key: "", text: "devstage", score: undefined }]);
  });

  it("keeps object-shaped results working", () => {
    const parsed = parseResults({ results: [{ id: "doc-1", content: "hello", score: 0.9 }] });
    expect(parsed.opaque).toBe(false);
    expect(parsed.rows[0].key).toBe("doc-1");
    expect(parsed.rows[0].text).toBe("hello");
    expect(parsed.rows[0].score).toBe(0.9);
  });
});
