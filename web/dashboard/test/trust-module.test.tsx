import { renderToString } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Trust module pins: the page is operator-seat gated, and its parsers keep
 * the pod's real trust and lineage shapes without inventing rows.
 */

const mock = vi.hoisted(() => ({
  tools: [] as Array<string | { name: string; allowed?: boolean }>,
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
    data: { tools: mock.tools.map((tool) => (typeof tool === "string" ? { name: tool } : tool)) },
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

vi.mock("../src/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/api")>();
  return { ...actual, exec: vi.fn() };
});

const api = await import("../src/api");
const {
  default: Trust,
  parseLeaderboard,
  parseTrustScore,
  parseTrustCheck,
  parseLineageStats,
  parseLineageTrace,
  formatScore,
  trustReadFailure,
  buildTrustArgs,
  runTrustAction,
  TRUST_ACTIONS,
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
  vi.mocked(api.exec).mockReset();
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

  it("surfaces typed trust and lineage refusals instead of empty data", () => {
    expect(trustReadFailure({ code: "E_GUEST_ADMIN", error: "guest refused" })).toBe(
      "E_GUEST_ADMIN: guest refused",
    );
    expect(trustReadFailure({ error: "not available" })).toBe("not available");
    expect(trustReadFailure({ leaderboard: [] })).toBeNull();
    expect(trustReadFailure({ entry: { id: "x" }, ancestors: [] })).toBeNull();
    expect(trustReadFailure(null)).toBeNull();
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

describe("trust C1 controls", () => {
  it("builds exact trust and lineage args", () => {
    expect(
      buildTrustArgs("record", {
        entityId: " agent-1 ",
        type: " task_completed ",
        positive: false,
        value: "0.75",
        note: " good work ",
      }),
    ).toEqual({
      ok: true,
      action: "record",
      tool: "trust_record",
      args: { entityId: "agent-1", type: "task_completed", positive: false, value: 0.75, note: "good work" },
    });
    expect(buildTrustArgs("setRequired", { permission: " write_brain ", minTrust: "0.5" })).toEqual({
      ok: true,
      action: "setRequired",
      tool: "trust_setRequired",
      args: { permission: "write_brain", minTrust: 0.5 },
    });
    expect(
      buildTrustArgs("lineage", { event: " note_saved ", data: '{"id":"n1"}', parent: " doc-1 " }),
    ).toEqual({
      ok: true,
      action: "lineage",
      tool: "lineage_record",
      args: { event: "note_saved", data: { id: "n1" }, parent: "doc-1" },
    });
    expect(buildTrustArgs("record", { entityId: "agent-1" })).toEqual({
      ok: false,
      error: "Enter an interaction type.",
    });
    expect(buildTrustArgs("setRequired", { permission: "write_brain", minTrust: "2" })).toEqual({
      ok: false,
      error: "Minimum trust must be a number from 0 to 1.",
    });
    expect(buildTrustArgs("lineage", { event: "x", data: "[]" })).toEqual({
      ok: false,
      error: "Data must be a JSON object.",
    });
  });

  it("runs through exec and keeps typed refusals", async () => {
    vi.mocked(api.exec).mockResolvedValueOnce({ recorded: true });
    const ok = await runTrustAction("record", { entityId: "agent-1", type: "task_completed" });
    expect(api.exec).toHaveBeenCalledWith("trust_record", {
      entityId: "agent-1",
      type: "task_completed",
      positive: true,
    });
    expect(ok.bad).toBe(false);
    expect(ok.text).toContain('"recorded": true');

    vi.mocked(api.exec).mockResolvedValueOnce({ code: "E_TRUST", error: "denied" });
    const refused = await runTrustAction("setRequired", { permission: "write_brain", minTrust: "0.5" });
    expect(refused.bad).toBe(true);
    expect(refused.text).toContain("refused — E_TRUST: denied");

    vi.mocked(api.exec).mockRejectedValueOnce(
      new api.ApiError("The pod refused this request: denied", "refused", 403, { code: "E_TRUST" }),
    );
    const thrown = await runTrustAction("setRequired", { permission: "write_brain", minTrust: "0.5" });
    expect(thrown.bad).toBe(true);
    expect(thrown.text).toContain("refused — E_TRUST: The pod refused this request: denied");
  });

  it("renders the operator panel and keeps confirmation copy", () => {
    mock.tools = [
      "trust_leaderboard",
      "trust_getScore",
      "trust_can",
      "trust_record",
      "trust_setRequired",
      "lineage_stats",
      "lineage_record",
    ];
    const html = plain(renderToString(<Trust />));
    expect(html).toContain('data-testid="trust-actions"');
    expect(html).toContain("Trust and lineage actions");
    expect(html).toContain("Record a trust interaction");
    expect(html).toContain("Set required trust");
    expect(html).toContain("Record a lineage event");
    expect(html).toContain("Review action");
    expect(html).toContain("This writes a trust or lineage record.");
    expect(TRUST_ACTIONS.map((item) => item.tool)).toEqual([
      "trust_record",
      "trust_setRequired",
      "lineage_record",
    ]);
    expect(TRUST_ACTIONS.every((item) => item.confirm)).toBe(true);
  });

  it("hides read forms the door marks refused", () => {
    mock.tools = [
      { name: "trust_leaderboard", allowed: false },
      { name: "trust_getScore", allowed: false },
      { name: "trust_can", allowed: false },
      { name: "lineage_stats", allowed: false },
      { name: "lineage_trace", allowed: false },
      { name: "trust_record", allowed: true },
    ];
    const html = plain(renderToString(<Trust />));
    expect(html).toContain('data-testid="trust-actions"');
    expect(html).not.toContain("Check score</button>");
    expect(html).not.toContain("Check permission</button>");
    expect(html).not.toContain("Trace lineage</button>");
    expect(html).toContain("This pod does not offer a trust leaderboard.");
    expect(html).toContain("This pod does not offer lineage tracing.");
  });
});
