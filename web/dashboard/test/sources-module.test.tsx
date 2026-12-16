import { renderToString } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mock = vi.hoisted(() => ({ operatorSeat: true }));

vi.mock("../src/frame/conn", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/frame/conn")>();
  return {
    ...actual,
    useDoorOpen: () => true,
    useOperatorSeat: () => mock.operatorSeat,
    useToolsQuery: () => ({
      isPending: false,
      isError: false,
      isSuccess: true,
      refetch: vi.fn(),
      data: {
        tools: [
          { name: "vant_citations_list", description: "List citation sources" },
          { name: "vant_citations_format", description: "Verify a citation" },
          { name: "vant_resolution_list", description: "List decision changes" },
        ],
      },
    }),
  };
});

vi.mock("../src/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/api")>();
  return { ...actual, exec: vi.fn(async () => ({})) };
});

const {
  default: Sources,
  normalizeCitations,
  normalizeDeltas,
  citationCheck,
  citationArgs,
  resolutionArgs,
  formatWhen,
} = await import("../src/modules/sources");

const plain = (html: string) => html.replace(/<!-- -->/g, "");

beforeEach(() => {
  mock.operatorSeat = true;
});

describe("sources helpers", () => {
  it("normalizes the real citation list shape and keeps raw rows", () => {
    const list = normalizeCitations({
      count: 2,
      sources: [
        { id: 1, commit: "abcdef123456", context: "why it matters", timestamp: "2026-12-15T10:00:00.000Z" },
        { commit: 123, context: null },
        null,
      ],
    });
    expect(list.count).toBe(2);
    expect(list.sources).toHaveLength(2);
    expect(list.sources[0]).toMatchObject({
      id: "1",
      commit: "abcdef123456",
      context: "why it matters",
      timestamp: "2026-12-15T10:00:00.000Z",
    });
    expect(list.sources[1]).toMatchObject({ commit: "123", context: "" });
    expect(normalizeCitations("junk")).toEqual({ count: 0, sources: [] });
  });

  it("normalizes decision deltas newest first", () => {
    const rows = normalizeDeltas({
      deltas: [
        { file: "identity.md", change: "first", changed_by: "agent-a", branch: "main", changed_at: "2026-12-15T10:00:00.000Z" },
        { file: "identity.md", change: "second", changed_by: "agent-b", branch: "work", changed_at: "2026-12-15T11:00:00.000Z" },
        null,
      ],
    });
    expect(rows.map((row) => row.change)).toEqual(["second", "first"]);
    expect(rows[0]).toMatchObject({
      file: "identity.md",
      changedBy: "agent-b",
      branch: "work",
      changedAt: "2026-12-15T11:00:00.000Z",
    });
    expect(normalizeDeltas(null)).toEqual([]);
  });

  it("reads citation checks and trims form arguments", () => {
    expect(citationCheck({ cited: true, citation: "[Source: abc1234] (note)" })).toEqual({
      cited: true,
      citation: "[Source: abc1234] (note)",
      error: null,
    });
    expect(citationCheck({ cited: false, error: "not found" })).toEqual({
      cited: false,
      citation: null,
      error: "not found",
    });
    expect(citationCheck(null)).toEqual({ cited: false, citation: null, error: null });

    expect(citationArgs("  abc1234 ")).toEqual({ commit: "abc1234" });
    expect(citationArgs("   ")).toBeNull();
    expect(resolutionArgs(" identity.md ", 25)).toEqual({ file: "identity.md", limit: 25 });
    expect(resolutionArgs("")).toBeNull();
    expect(formatWhen("2026-12-15T10:00:00.000Z")).toBe("2026-12-15 10:00:00 UTC");
    expect(formatWhen(null)).toBe("");
  });
});

describe("Sources page", () => {
  it("hides the read-only ledgers behind a plain admin notice for a guest seat", () => {
    mock.operatorSeat = false;
    const html = plain(renderToString(<Sources />));
    expect(html).toContain("Sources");
    expect(html).toContain("Reading sources needs admin access");
    expect(html).not.toContain("Citation sources");
    expect(html).not.toContain("Check citation");
    expect(html).not.toContain("Show changes");
  });

  it("renders the read-only sections and related links for an operator seat", () => {
    const html = plain(renderToString(<Sources />));
    expect(html).toContain("Citation sources");
    expect(html).toContain("Verify a citation");
    expect(html).toContain("Decision changes");
    expect(html).toContain("vant citations add");
    expect(html).toContain('href="/governance"');
    expect(html).toContain('href="/consensus"');
    expect(html).toContain('href="/brain"');
    expect(html).toContain('href="/audit"');
  });
});
