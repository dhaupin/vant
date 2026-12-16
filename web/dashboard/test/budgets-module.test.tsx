import { renderToString } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Budgets pins: the page is read-first, the operator gate hides all controls
 * from a guest seat, the real escrow_status shape is parsed without invented
 * rows, and the existing advanced action panels stay available to an operator.
 */

const mock = vi.hoisted(() => ({
  tools: [] as string[],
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
    data: mock.pending ? undefined : { tools: mock.tools.map((name) => ({ name })) },
    refetch: vi.fn(),
  }),
  toolsByPrefix: (data: { tools?: Array<{ name: string }> } | undefined, prefix: string) =>
    (data?.tools ?? []).filter((tool) => tool.name.startsWith(prefix)),
  NotConnected: ({ why }: { why: string }) => (
    <div>
      <p>Not connected</p>
      <p>{why}</p>
    </div>
  ),
}));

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
} = await import("../src/modules/budgets");

beforeEach(() => {
  mock.tools = ["escrow_status", "escrow_hold", "escrow_release"];
  mock.doorOpen = true;
  mock.operatorSeat = true;
  mock.pending = false;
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

  it("keeps the advanced action panels for an operator seat", () => {
    const html = plain(renderToString(<Budgets />));
    expect(html).toContain("Budgets");
    expect(html).toContain("More budget actions");
    expect(html).toContain("escrow_hold");
    expect(html).not.toContain("Managing budgets needs admin access");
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
