import { renderToString } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mock = vi.hoisted(() => ({
  operatorSeat: true,
  tools: [
    "vant_citations_list",
    "vant_citations_format",
    "vant_resolution_list",
  ] as string[],
  denied: [] as string[],
}));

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
        tools: mock.tools.map((name) => ({
          name,
          ...(mock.denied.includes(name) ? { allowed: false } : {}),
        })),
      },
    }),
  };
});

vi.mock("../src/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/api")>();
  return { ...actual, exec: vi.fn(async () => ({})) };
});

const api = await import("../src/api");
const {
  default: Sources,
  normalizeCitations,
  normalizeDeltas,
  citationCheck,
  citationArgs,
  resolutionArgs,
  formatWhen,
  buildSourceAction,
  runSourceAction,
  SOURCE_ACTIONS,
} = await import("../src/modules/sources");

const plain = (html: string) => html.replace(/<!-- -->/g, "");

beforeEach(() => {
  mock.operatorSeat = true;
  mock.tools = ["vant_citations_list", "vant_citations_format", "vant_resolution_list"];
  mock.denied = [];
  vi.mocked(api.exec).mockReset();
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

  it("builds exact citation and decision-change args", () => {
    expect(buildSourceAction("citationAdd", { commit: " abc1234 ", context: " why " })).toEqual({
      ok: true,
      action: "citationAdd",
      tool: "vant_citations_add",
      args: { commit: "abc1234", context: "why" },
    });
    expect(buildSourceAction("citationAdd", {})).toEqual({ ok: false, error: "Enter a commit hash." });
    expect(
      buildSourceAction("resolutionTrack", {
        file: " identity.md ",
        change: " new rule ",
        changedBy: " ada ",
        branch: " main ",
      }),
    ).toEqual({
      ok: true,
      action: "resolutionTrack",
      tool: "vant_resolution_track",
      args: { file: "identity.md", change: "new rule", changed_by: "ada", branch: "main" },
    });
    expect(buildSourceAction("resolutionTrack", { file: "identity.md", change: " " })).toEqual({
      ok: false,
      error: "Enter the decision change.",
    });
    expect(SOURCE_ACTIONS.map((item) => item.tool)).toEqual([
      "vant_citations_add",
      "vant_resolution_track",
    ]);
  });

  it("runs a source write and keeps typed refusals", async () => {
    vi.mocked(api.exec).mockResolvedValueOnce({ added: true, source: { commit: "abc1234" } });
    const ok = await runSourceAction("citationAdd", { commit: "abc1234" });
    expect(api.exec).toHaveBeenCalledWith("vant_citations_add", { commit: "abc1234" });
    expect(ok.bad).toBe(false);
    expect(ok.text).toContain('"added": true');

    vi.mocked(api.exec).mockResolvedValueOnce({ code: "E_DENIED", error: "no access" });
    const refused = await runSourceAction("citationAdd", { commit: "abc1234" });
    expect(refused.bad).toBe(true);
    expect(refused.text).toContain("refused — E_DENIED: no access");

    vi.mocked(api.exec).mockResolvedValueOnce({ added: false, reason: "lock unavailable — write refused" });
    const locked = await runSourceAction("citationAdd", { commit: "abc1234" });
    expect(locked.bad).toBe(true);
    expect(locked.text).toContain("refused — lock unavailable — write refused");

    const blank = await runSourceAction("citationAdd", {});
    expect(blank.bad).toBe(true);
    expect(api.exec).toHaveBeenCalledTimes(3);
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

  it("renders the sections and related links for an operator seat", () => {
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

  it("shows the Source actions panel only when write tools are allowed", () => {
    mock.tools = [
      "vant_citations_list",
      "vant_citations_format",
      "vant_resolution_list",
      "vant_citations_add",
      "vant_resolution_track",
    ];
    const html = plain(renderToString(<Sources />));
    expect(html).toContain("Source actions");
    expect(html).toContain("Add citation");
    expect(html).toContain("Review action");
    expect(html).toContain("This writes to the citation or resolution ledger. Review it, then confirm.");

    mock.denied = ["vant_citations_add", "vant_resolution_track"];
    const hidden = plain(renderToString(<Sources />));
    expect(hidden).not.toContain("Source actions");
    expect(hidden).not.toContain("Review action");
  });
});
