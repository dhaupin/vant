import { describe, expect, it } from "vitest";
import { deepLink } from "../src/modules/pairing";
import {
  corpusNamesOnly,
  filterNoteResults,
  isAddressReadTool,
  isNoteSearchTool,
  isNoteRow,
  parseResults,
  pickCorpusTool,
  searchError,
} from "../src/modules/brains";
import { mapProjection } from "../src/modules/brains/projection";
import { propertyHref } from "../src/frame/AppLink";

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


describe("brains notes, search, and address tool selection", () => {
  it("prefers brain_corpus over brain_list so Notes shows notes, not brain names", () => {
    const picked = pickCorpusTool([
      { name: "brain_list" },
      { name: "brain_corpus" },
    ]);
    expect(picked?.name).toBe("brain_corpus");
  });

  it("flags a brain_list-only Notes view as brain names, not note files", () => {
    expect(corpusNamesOnly([{ name: "brain_list" }])).toBe(true);
    expect(corpusNamesOnly([{ name: "brain_list" }, { name: "brain_corpus" }])).toBe(false);
    expect(corpusNamesOnly([])).toBe(false);
  });

  it("parses brain_corpus rows and keeps the source visible", () => {
    const parsed = parseResults({
      corpus: [
        { id: "notes/a.md", title: "notes/a.md", content: "hello", source: "private", format: "md" },
        { id: "notes/b.md", title: "notes/b.md", content: "world", source: "public", format: "md" },
      ],
      count: 2,
    });
    expect(parsed.opaque).toBe(false);
    expect(parsed.rows).toHaveLength(2);
    expect(parsed.rows[0]).toMatchObject({ key: "notes/a.md", text: "notes/a.md", sub: "private", content: "hello" });
  });

  it("keeps JSON state files out of the Notes rows", () => {
    const parsed = parseResults({
      corpus: [
        { id: "note.md", title: "note.md", content: "hi", source: "private", format: "md" },
        { id: ".audit", title: ".audit", content: "{}", source: "private", format: "json" },
        { id: "stream/forumpub", title: "stream/forumpub", content: "[]", source: "private", format: "md" },
      ],
    });
    expect(parsed.rows.filter(isNoteRow).map((r) => r.text)).toEqual(["note.md"]);
  });

  it("hides JSON state files and stream notes from search and keeps map points aligned", () => {
    const parsed = parseResults({
      results: [
        { id: "welcome", title: "welcome", content: "hi", source: "private", format: "md" },
        { id: ".audit", title: ".audit", content: "{}", source: "private", format: "json" },
        { id: "stream/forumpub", title: "stream/forumpub", content: "[]", source: "private", format: "md" },
        { id: "preview-goals", title: "preview-goals", content: "goals", source: "private", format: "md" },
      ],
    });
    const projection = {
      dims: 2,
      seed: 9,
      points: [
        { x: 0, y: 0 },
        { x: 0.5, y: 0.5 },
        { x: 0.1, y: 0.1 },
        { x: 0.2, y: 0.2 },
        { x: -0.3, y: -0.3 },
      ],
      anchorPointIndex: 0,
      hitPointOffset: 1,
      provider: "hash",
      embeddedDim: 384,
    };
    const filtered = filterNoteResults(parsed.rows, projection);
    expect(filtered.rows.map((row) => row.text)).toEqual(["welcome", "preview-goals"]);
    expect((filtered.projection as { points: unknown[] }).points).toEqual([
      { x: 0, y: 0 },
      { x: 0.5, y: 0.5 },
      { x: -0.3, y: -0.3 },
    ]);
    expect(mapProjection(filtered.projection, filtered.rows.map((row) => row.key))?.pts).toHaveLength(2);
  });

  it("surfaces a returned search error instead of calling it no matches", () => {
    expect(searchError({ query: "carrier", results: [], error: "embedding failed" })).toBe("embedding failed");
    expect(searchError({ query: "carrier", results: [] })).toBe("");
    expect(searchError(null)).toBe("");
  });

  it("keeps market_search out of the notes search tools", () => {
    expect(isNoteSearchTool("vant_search_semantic")).toBe(true);
    expect(isNoteSearchTool("market_search")).toBe(false);
    expect(isNoteSearchTool("compute_search")).toBe(false);
  });

  it("shows only read-only address tools (never remember/init/store)", () => {
    expect(isAddressReadTool("vant_geometry_recall")).toBe(true);
    expect(isAddressReadTool("vant_geometry_knows")).toBe(true);
    expect(isAddressReadTool("vant_memory_locate")).toBe(true);
    expect(isAddressReadTool("vant_geometry_init")).toBe(false);
    expect(isAddressReadTool("vant_geometry_remember")).toBe(false);
    expect(isAddressReadTool("vant_memory_address")).toBe(false);
  });
});

describe("AppLink keeps the active property", () => {
  it("keeps plain local paths clean and adds encoded ?p= for custom installs", () => {
    expect(propertyHref("/agents", "local")).toBe("/agents");
    expect(propertyHref("/agents", "prod-1")).toBe("/agents?p=prod-1");
    expect(propertyHref("audit", "a b")).toBe("/audit?p=a%20b");
  });
});
