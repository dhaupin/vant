import { renderToString } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Budgets pins: the page is read-first, the operator gate hides all controls
 * from a guest seat, the real escrow_status shape is parsed without invented
 * rows, and the existing advanced action panels stay available to an operator.
 */

const mock = vi.hoisted(() => ({
  tools: [] as Array<string | { name: string; allowed?: boolean }>,
  doorOpen: true,
  operatorSeat: true,
  pending: false,
}));

vi.mock("../src/frame/conn", () => ({
  useDoorOpen: () => mock.doorOpen,
  useOperatorSeat: () => mock.operatorSeat,
  useToolsQuery: () => ({
    isSuccess: !mock.pending,
    isPending: mock.pending,
    isError: false,
    data: mock.pending
      ? undefined
      : { tools: mock.tools.map((tool) => (typeof tool === "string" ? { name: tool } : tool)) },
    refetch: vi.fn(),
  }),
  toolsByPrefix: (
    data: { tools?: Array<{ name: string; allowed?: boolean }> } | undefined,
    prefix: string,
  ) => (data?.tools ?? []).filter((tool) => tool.name.startsWith(prefix)),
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
  EscrowActions,
  ESCROW_ACTIONS,
  buildEscrowAction,
  runEscrowAction,
} = await import("../src/modules/settlements/escrow-actions");

const {
  default: Budgets,
  BudgetOverview,
  budgetLabel,
  dailySummary,
  formatAmount,
  holdAmount,
  holdOwner,
  holdStatus,
  parseEscrowStatus,
  escrowRefusal,
} = await import("../src/modules/budgets");

beforeEach(() => {
  mock.tools = ["escrow_status", "escrow_hold", "escrow_release"];
  mock.doorOpen = true;
  mock.operatorSeat = true;
  mock.pending = false;
  vi.mocked(api.exec).mockReset();
});

const plain = (html: string) => html.replace(/<!-- -->/g, "");

describe("budgets parsing helpers", () => {
  it("reads the real escrow status shape and keeps its rows", () => {
    const parsed = parseEscrowStatus({
      budgets: {
        "agent-1": { spent: 12, limit: 100, available: 88 },
        "ws:team-a::org": { spent: 3, limit: 50, available: 47, workspace: "team-a" },
      },
      holds: {
        "hold-1": {
          condition: { agent: "agent-1", amount: 25 },
          timeout: 1_800_000_000_000,
          agent: "agent-1",
        },
      },
      approvals: {
        "approval-1": { operation: "release", approved: false, createdAt: 1_700_000_000_000 },
      },
      quotas: {
        "agent-1:default": { count: 2, limit: 10, windowStart: 1_700_000_000_000 },
      },
      workspacePools: [{ workspace: "team-a", spent: 3, limit: 50, available: 47 }],
      daily: { refused: false, spent: 12, cap: 100, enforced: true },
      count: 2,
    });

    expect(parsed).not.toBeNull();
    expect(Object.keys(parsed!.budgets)).toHaveLength(2);
    expect(Object.keys(parsed!.holds)).toHaveLength(1);
    expect(parsed!.workspacePools[0].workspace).toBe("team-a");
    expect(parsed!.daily?.cap).toBe(100);
    expect(parsed!.count).toBe(2);
  });

  it("refuses malformed answers instead of inventing rows", () => {
    expect(parseEscrowStatus(null)).toBeNull();
    expect(parseEscrowStatus([])).toBeNull();
    expect(parseEscrowStatus({ budgets: "not a map" })).toBeNull();
    expect(parseEscrowStatus({ workspacePools: "not a list" })).toBeNull();
    expect(parseEscrowStatus({ daily: "not a window" })).toBeNull();
    expect(parseEscrowStatus({})).toEqual({
      budgets: {},
      holds: {},
      approvals: {},
      quotas: {},
      workspacePools: [],
      daily: null,
    });
  });

  it("keeps a returned escrow refusal typed instead of showing empty budgets", () => {
    const refused = { ok: false, code: "E_ESCROW_READ_FAILED", error: "store unreadable" };
    expect(parseEscrowStatus(refused)).toBeNull();
    expect(escrowRefusal(refused)).toBe("refused — E_ESCROW_READ_FAILED: store unreadable");
    expect(escrowRefusal({ budgets: {} })).toBeNull();
  });

  it("labels workspace keys and formats amounts, holds, and the daily window", () => {
    expect(budgetLabel("agent-1")).toBe("agent-1");
    expect(budgetLabel("ws:team-a::org")).toBe("team-a workspace pool");
    expect(budgetLabel("ws:team-a:agent-1")).toBe("agent-1 in team-a");
    expect(formatAmount(1200)).toBe("1,200");
    expect(formatAmount("bad")).toBe("0");

    const hold = {
      condition: { agent: "agent-1", amount: 25 },
      timeout: 1_000,
    };
    expect(holdOwner(hold)).toBe("agent-1");
    expect(holdAmount(hold)).toBe("25");
    expect(holdStatus(hold, 999)).toBe("Active");
    expect(holdStatus(hold, 1_000)).toBe("Expired");
    expect(holdAmount({ condition: {} })).toBe("condition hold");

    expect(dailySummary({ refused: true, message: "clock is not trusted" })).toEqual({
      value: "Not measured",
      detail: "clock is not trusted",
    });
    expect(dailySummary({ refused: false, spent: 12, cap: 100, enforced: true })).toEqual({
      value: "12 / 100",
      detail: "Spent today / daily cap",
    });
  });
});

describe("Budgets page", () => {
  it("shows a plain admin notice and no controls for a guest seat", () => {
    mock.operatorSeat = false;
    const html = plain(renderToString(<Budgets />));
    expect(html).toContain("Managing budgets needs admin access");
    expect(html).not.toContain("More budget actions");
    expect(html).not.toContain("budget-refresh");
    expect(html).not.toContain("escrow_hold");
  });

  it("shows guided escrow actions for an operator and keeps extra tools advanced", () => {
    const html = plain(renderToString(<Budgets />));
    expect(html).toContain("Budgets");
    expect(html).toContain("Escrow actions");
    expect(html).toContain("Place a hold");
    expect(html).not.toContain("More budget actions");
    expect(html).not.toContain("Managing budgets needs admin access");

    mock.tools = ["escrow_status", "budget_extra"];
    const extra = plain(renderToString(<Budgets />));
    expect(extra).toContain("More budget actions");
    expect(extra).toContain("budget_extra");
  });

  it("hides escrow actions the door marks refused", () => {
    mock.tools = [
      { name: "escrow_status", allowed: false },
      { name: "escrow_hold", allowed: false },
      { name: "escrow_release", allowed: true },
    ];
    const html = plain(renderToString(<Budgets />));
    expect(html).toContain("Escrow actions");
    expect(html).toContain("Release a hold");
    expect(html).not.toContain("Place a hold");
  });

  it("hides the panel when every escrow tool is refused", () => {
    mock.tools = [
      { name: "escrow_status", allowed: false },
      { name: "escrow_hold", allowed: false },
    ];
    const html = plain(renderToString(<Budgets />));
    expect(html).not.toContain('data-testid="escrow-actions"');
  });

  it("renders the read-first overview from real rows", () => {
    const html = plain(
      renderToString(
        <BudgetOverview
          data={{
            budgets: { "agent-1": { spent: 12, limit: 100, available: 88 } },
            holds: {
              "hold-1": { condition: { agent: "agent-1", amount: 25 }, timeout: 1_800_000_000_000 },
            },
            approvals: { "approval-1": { operation: "release", approved: false } },
            quotas: { "agent-1:default": { count: 2, limit: 10 } },
            workspacePools: [{ workspace: "team-a", spent: 3, limit: 50, available: 47 }],
            daily: { refused: false, spent: 12, cap: 100, enforced: true },
          }}
        />,
      ),
    );
    expect(html).toContain("Daily spend");
    expect(html).toContain("12 / 100");
    expect(html).toContain("Workspace pools");
    expect(html).toContain("team-a");
    expect(html).toContain("Approvals");
    expect(html).toContain("Quotas");
    expect(html).toContain("agent-1");
  });
});

describe("escrow action helpers", () => {
  it("builds exact args for all eleven escrow tools", () => {
    expect(ESCROW_ACTIONS.map((item) => item.tool)).toEqual([
      "escrow_status",
      "escrow_canSpend",
      "escrow_getWorkspacePool",
      "escrow_listWorkspacePools",
      "escrow_workspaceCanSpend",
      "escrow_create",
      "escrow_hold",
      "escrow_release",
      "escrow_setWorkspaceBudget",
      "escrow_setWorkspaceMemberLimit",
      "escrow_workspaceRecordSpend",
    ]);
    expect(buildEscrowAction("status", {})).toEqual({ ok: true, action: "status", tool: "escrow_status", args: {} });
    expect(buildEscrowAction("status", { org: " agent-1 " })).toEqual({
      ok: true,
      action: "status",
      tool: "escrow_status",
      args: { org: "agent-1" },
    });
    expect(buildEscrowAction("canSpend", { org: "agent-1", amount: "5" })).toEqual({
      ok: true,
      action: "canSpend",
      tool: "escrow_canSpend",
      args: { org: "agent-1", amount: 5 },
    });
    expect(buildEscrowAction("create", { org: " agent-1 ", budget: "250" })).toEqual({
      ok: true,
      action: "create",
      tool: "escrow_create",
      args: { org: "agent-1", budget: 250 },
    });
    expect(
      buildEscrowAction("hold", { holdId: " h1 ", conditionText: '{"agent":"agent-1","amount":10}' }),
    ).toEqual({
      ok: true,
      action: "hold",
      tool: "escrow_hold",
      args: { holdId: "h1", condition: { agent: "agent-1", amount: 10 } },
    });
    expect(buildEscrowAction("release", { holdId: "h1" })).toEqual({
      ok: true,
      action: "release",
      tool: "escrow_release",
      args: { holdId: "h1" },
    });
    expect(
      buildEscrowAction("setWorkspaceBudget", { workspaceId: "team-a", amount: "100", adminId: "agent-1" }),
    ).toEqual({
      ok: true,
      action: "setWorkspaceBudget",
      tool: "escrow_setWorkspaceBudget",
      args: { workspaceId: "team-a", amount: 100, adminId: "agent-1" },
    });
    expect(buildEscrowAction("getWorkspacePool", { workspaceId: "team-a" })).toEqual({
      ok: true,
      action: "getWorkspacePool",
      tool: "escrow_getWorkspacePool",
      args: { workspaceId: "team-a" },
    });
    expect(buildEscrowAction("listWorkspacePools", {})).toEqual({
      ok: true,
      action: "listWorkspacePools",
      tool: "escrow_listWorkspacePools",
      args: {},
    });
    expect(
      buildEscrowAction("setWorkspaceMemberLimit", {
        workspaceId: "team-a",
        agentId: "agent-1",
        limit: "50",
      }),
    ).toEqual({
      ok: true,
      action: "setWorkspaceMemberLimit",
      tool: "escrow_setWorkspaceMemberLimit",
      args: { workspaceId: "team-a", agentId: "agent-1", limit: 50 },
    });
    expect(
      buildEscrowAction("workspaceCanSpend", { workspaceId: "team-a", agentId: "agent-1", amount: "5" }),
    ).toEqual({
      ok: true,
      action: "workspaceCanSpend",
      tool: "escrow_workspaceCanSpend",
      args: { workspaceId: "team-a", agentId: "agent-1", amount: 5 },
    });
    expect(
      buildEscrowAction("workspaceRecordSpend", { workspaceId: "team-a", agentId: "agent-1", amount: "10" }),
    ).toEqual({
      ok: true,
      action: "workspaceRecordSpend",
      tool: "escrow_workspaceRecordSpend",
      args: { workspaceId: "team-a", agentId: "agent-1", amount: 10 },
    });
  });

  it("refuses missing fields and malformed values before the wire", () => {
    expect(buildEscrowAction("create", {})).toEqual({ ok: false, error: "Enter an org or agent ID." });
    expect(buildEscrowAction("create", { org: "agent-1", budget: "-1" })).toEqual({
      ok: false,
      error: "Budget cannot be negative.",
    });
    expect(buildEscrowAction("create", { org: "agent-1", budget: "abc" })).toEqual({
      ok: false,
      error: "Budget must be a number.",
    });
    expect(buildEscrowAction("hold", { holdId: "h1", conditionText: "[]" })).toEqual({
      ok: false,
      error: "Condition must be a JSON object.",
    });
    expect(buildEscrowAction("hold", { holdId: "h1", conditionText: "{bad" })).toEqual({
      ok: false,
      error: "Condition is not valid JSON.",
    });
    expect(buildEscrowAction("setWorkspaceBudget", { workspaceId: "team-a" })).toEqual({
      ok: false,
      error: "Enter Amount.",
    });
    expect(buildEscrowAction("setWorkspaceMemberLimit", { workspaceId: "team-a", agentId: "a1" })).toEqual({
      ok: false,
      error: "Enter Limit.",
    });
    expect(buildEscrowAction("workspaceRecordSpend", { workspaceId: "w", agentId: "a", amount: "0" })).toEqual({
      ok: false,
      error: "Amount must be greater than zero.",
    });
  });

  it("runs actions through exec and keeps typed refusals and false results", async () => {
    vi.mocked(api.exec).mockResolvedValueOnce({ held: true, holdId: "h1" });
    const ok = await runEscrowAction("hold", { holdId: "h1" });
    expect(api.exec).toHaveBeenCalledWith("escrow_hold", { holdId: "h1" });
    expect(ok.bad).toBe(false);
    expect(ok.text).toContain('"held": true');

    vi.mocked(api.exec).mockResolvedValueOnce({ allowed: false, reason: "budget_exceeded", available: 0 });
    const verdict = await runEscrowAction("canSpend", { org: "agent-1", amount: "5" });
    expect(verdict.bad).toBe(false);
    expect(verdict.text).toContain('"allowed": false');

    vi.mocked(api.exec).mockResolvedValueOnce({ held: false, reason: "max_holds_exceeded" });
    const refused = await runEscrowAction("hold", { holdId: "h1" });
    expect(refused.bad).toBe(true);
    expect(refused.text).toContain("refused — max_holds_exceeded");

    vi.mocked(api.exec).mockResolvedValueOnce({ released: false, reason: "not_found" });
    const missing = await runEscrowAction("release", { holdId: "h1" });
    expect(missing.bad).toBe(true);
    expect(missing.text).toContain("refused — not_found");

    vi.mocked(api.exec).mockResolvedValueOnce({
      recorded: false,
      persisted: false,
      code: "E_ESCROW_SAVE_FAILED",
      error: "the spend was not persisted",
    });
    const notSaved = await runEscrowAction("workspaceRecordSpend", {
      workspaceId: "team-a",
      agentId: "agent-1",
      amount: "10",
    });
    expect(notSaved.bad).toBe(true);
    expect(notSaved.text).toContain("refused — E_ESCROW_SAVE_FAILED: the spend was not persisted");

    vi.mocked(api.exec).mockRejectedValueOnce(
      new api.ApiError("The pod refused this request: denied", "refused", 403, { code: "E_OPERATOR_TOOL_DENIED" }),
    );
    const thrown = await runEscrowAction("status", {});
    expect(thrown.bad).toBe(true);
    expect(thrown.text).toContain("refused — E_OPERATOR_TOOL_DENIED");
  });
});

describe("EscrowActions rendering", () => {
  it("uses review/confirm copy for writes and run copy for reads", () => {
    const caps = ESCROW_ACTIONS.map((item) => ({ name: item.tool }));
    const read = plain(renderToString(<EscrowActions caps={caps} defaultAction="status" />));
    expect(read).toContain("Escrow actions");
    expect(read).toContain("Run escrow action");
    expect(read).not.toContain("Review action");

    const write = plain(renderToString(<EscrowActions caps={caps} defaultAction="hold" />));
    expect(write).toContain("Review action");
    expect(write).toContain("This changes escrow budgets or holds. Review it, then confirm.");
  });

  it("hides refused tools and returns nothing when all are refused", () => {
    const partial = plain(
      renderToString(
        <EscrowActions
          caps={[
            { name: "escrow_hold", allowed: false },
            { name: "escrow_release", allowed: true },
          ]}
          defaultAction="hold"
        />,
      ),
    );
    expect(partial).toContain("Release a hold");
    expect(partial).not.toContain("Place a hold");

    const none = plain(
      renderToString(<EscrowActions caps={[{ name: "escrow_status", allowed: false }]} />),
    );
    expect(none).toBe("");
  });
});
