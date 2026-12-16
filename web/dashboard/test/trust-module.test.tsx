import { renderToString } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Trust module pins: the page is operator-seat gated, and its parsers keep
 * the pod's real trust and lineage shapes without inventing rows.
 */

const mock = vi.hoisted(() => ({
  tools: [] as string[],
  doorOpen: true,
  operatorSeat: true,
}));

vi.mock("../src/frame/conn", () => ({
  useDoorOpen: () => mock.doorOpen,
  useOperatorSeat: () => mock.operatorSeat,
  useToolsQuery: () => ({
    isSuccess: true,
    isPending: false,
    isError: false,
    data: { tools: mock.tools.map((name) => ({ name })) },
    refetch: vi.fn(),
  }),
  toolsByPrefix: (data: { tools?: Array<{ name: string; description?: string }> } | undefined, prefix: string) =>
    (data?.tools ?? []).filter((tool) => tool.name.startsWith(prefix)),
  NotConnected: ({ why }: { why: string }) => (
    <div>
      <p>Not connected</p>
      <p>{why}</p>
    </div>
  ),
}));

const {
  default: Trust,
  parseLeaderboard,
  parseTrustScore,
  parseTrustCheck,
  parseLineageStats,
  parseLineageTrace,
  formatScore,
} = await import("../src/modules/trust");

const plain = (html: string) => html.replace(/<!-- -->/g, "");

beforeEach(() => {
  mock.tools = [
    "trust_leaderboard",
    "trust_getScore",
    "trust_can",
    "lineage_stats",
    "lineage_trace",
  ];
  mock.doorOpen = true;
  mock.operatorSeat = true;
});

describe("trust parsers", () => {
  it("reads the real leaderboard rows and drops malformed rows", () => {
    expect(
      parseLeaderboard({
        leaderboard: [
          { id: "agent-a", score: 0.9, karma: 4 },
          { id: "agent-b", score: 0.5 },
          { id: "", score: 0.7 },
          { id: "agent-c", score: "high" },
        ],
      }),
    ).toEqual([
      { id: "agent-a", score: 0.9, karma: 4 },
      { id: "agent-b", score: 0.5, karma: 0 },
    ]);
    expect(parseLeaderboard({ leaderboard: [] })).toEqual([]);
    expect(parseLeaderboard(null)).toEqual([]);
  });

  it("reads one score and one permission answer", () => {
    expect(parseTrustScore({ entityId: "agent-a", score: 0.75, karma: 2 })).toEqual({
      entityId: "agent-a",
      score: 0.75,
      karma: 2,
    });
    expect(parseTrustScore({ entityId: "agent-a", score: "0.75" })).toBeNull();
    expect(parseTrustCheck({ entityId: "agent-a", action: "write_brain", allowed: true })).toEqual({
      entityId: "agent-a",
      action: "write_brain",
      allowed: true,
    });
    expect(parseTrustCheck({ entityId: "agent-a", action: "write_brain" })).toBeNull();
  });

  it("reads lineage counts and a trace with ancestors", () => {
    expect(
      parseLineageStats({
        total: 3,
        traces: 1,
        types: { note: 2, task: 1 },
        sources: { brain: 3 },
        workspaces: { alpha: 1 },
      }),
    ).toEqual({
      total: 3,
      traces: 1,
      types: [
        ["note", 2],
        ["task", 1],
      ],
      sources: [["brain", 3]],
      workspaces: [["alpha", 1]],
    });
    expect(parseLineageStats({ total: 0, traces: 0 })).toEqual({
      total: 0,
      traces: 0,
      types: [],
      sources: [],
      workspaces: [],
    });
    expect(parseLineageStats({ total: "3" })).toBeNull();

    const trace = parseLineageTrace({
      entry: { id: "doc-2", source: "brain", type: "note", parent: "doc-1", created: 10 },
      ancestors: [{ id: "doc-1", source: "brain", type: "note", parent: null, created: 5 }],
    });
    expect(trace?.entry.id).toBe("doc-2");
    expect(trace?.ancestors.map((entry) => entry.id)).toEqual(["doc-1"]);
    expect(parseLineageTrace(null)).toBeNull();
    expect(parseLineageTrace({ entry: { id: "" } })).toBeNull();
    expect(formatScore(0.5)).toBe("0.50");
  });
});

describe("Trust page gate", () => {
  it("shows the admin-access notice and no controls for a guest seat", () => {
    mock.operatorSeat = false;
    const html = plain(renderToString(<Trust />));
    expect(html).toContain("Trust");
    expect(html).toContain("Trust needs admin access");
    expect(html).not.toContain("<form");
    expect(html).not.toContain("Check score");
    expect(html).not.toContain("Check permission");
    expect(html).not.toContain("Refresh");
  });

  it("shows the read-only trust and lineage sections to an operator", () => {
    const html = plain(renderToString(<Trust />));
    expect(html).toContain("Trust leaderboard");
    expect(html).toContain("Check a trust score");
    expect(html).toContain("Check a permission");
    expect(html).toContain("Lineage summary");
    expect(html).toContain("Trace lineage");
    expect(html).not.toContain("Trust needs admin access");
  });
});
