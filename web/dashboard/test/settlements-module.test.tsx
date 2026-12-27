import { renderToString } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Settlements page pins: settlement and escrow answers normalize without
 * inventing rows or anchors, malformed map fields become an honest error,
 * empty states stay plain, refusals render through the shared primitive,
 * and only an operator seat sees reads or controls.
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
    data: {
      tools: mock.tools.map((tool) => (typeof tool === "string" ? { name: tool } : tool)),
    },
    refetch: vi.fn(),
  }),
  toolsByPrefix: (
    data: { tools?: Array<{ name: string; description?: string; allowed?: boolean }> } | undefined,
    prefix: string,
  ) => (data?.tools ?? []).filter((tool) => tool.name.startsWith(prefix)),
  NotConnected: ({ why }: { why: string }) => (
    <div>
      <p>Not connected</p>
      <p>{why}</p>
    </div>
  ),
}));

const {
  default: SettlementsModule,
  SettlementSummary,
  SettlementHistory,
  EscrowLedgerView,
  SettlementsResults,
  settlementAnchors,
  parseSettlementStatus,
  parseSettlementsList,
  parseEscrowLedger,
  budgetLabel,
  formatAmount,
  formatRole,
  formatTime,
  holdAmount,
  holdOwner,
  holdStatus,
  dailySummary,
  settleAnswer,
} = await import("../src/modules/settlements");

const plain = (html: string) => html.replace(/<!-- -->/g, "");

const TOOLS = ["escrow_status", "settlements_list"];

beforeEach(() => {
  mock.tools = [...TOOLS];
  mock.doorOpen = true;
  mock.operatorSeat = true;
});

describe("settlement helpers", () => {
  it("collects only anchors the record carries", () => {
    expect(settlementAnchors({})).toEqual([]);
    expect(settlementAnchors({ citation: " abc1234 " })).toEqual(["abc1234"]);
    expect(
      settlementAnchors({
        citation: "abc1234",
        citations: ["def5678", { commit: "abc1234" }, null],
        anchors: [{ url: "https://example.org/receipt/1" }, { ref: "ref-2" }],
      }),
    ).toEqual(["abc1234", "def5678", "https://example.org/receipt/1", "ref-2"]);
  });

  it("normalizes wrapped and bare settlement answers and drops bad rows", () => {
    const wrapped = parseSettlementsList({
      result: {
        settlements: [
          {
            id: "stl-1",
            kind: "mesh_settlement",
            role: "owner-claim",
            listingId: "skill:audit",
            price: 250,
            buyer: "agent-2",
            seller: "agent-1",
            node: "node-a",
            topic: "skill.trade",
            memo: "paid in full",
            status: "recorded",
            settledAt: 1700000000000,
            citation: "abc1234",
          },
          { id: "stl-1", role: "duplicate" },
          { settlementId: "stl-2", role: "partner-paid", price: "40", settledAt: "late" },
          { role: "no-id" },
          null,
        ],
        status: { count: 2, ownerClaims: 1, partnerPaid: 1, pending: 0 },
      },
    });
    expect(wrapped).not.toBeNull();
    expect(wrapped?.settlements.map((row) => row.id)).toEqual(["stl-1", "stl-2"]);
    expect(wrapped?.settlements[0]).toMatchObject({
      role: "owner-claim",
      price: 250,
      listingId: "skill:audit",
      buyer: "agent-2",
      seller: "agent-1",
      node: "node-a",
      status: "recorded",
      settledAt: 1700000000000,
      anchors: ["abc1234"],
    });
    expect(wrapped?.settlements[1]).toMatchObject({
      id: "stl-2",
      role: "partner-paid",
      price: "40",
      settledAt: null,
      anchors: [],
    });
    expect(wrapped?.status).toMatchObject({
      count: 2,
      ownerClaims: 1,
      partnerPaid: 1,
      pending: 0,
    });

    const bare = parseSettlementsList([{ id: "bare-1" }]);
    expect(bare?.settlements[0]?.id).toBe("bare-1");
    expect(bare?.status).toBeNull();
    expect(parseSettlementsList({ nope: true })).toBeNull();
    expect(parseSettlementsList(null)).toBeNull();
    expect(parseSettlementStatus({ total: 3 })).toMatchObject({ count: 3, ownerClaims: null });
    expect(parseSettlementStatus("x")).toBeNull();
  });

  it("reads the escrow ledger and refuses malformed maps", () => {
    const ledger = parseEscrowLedger({
      ok: true,
      budgets: { "agent-1": { spent: 10, limit: 100, available: 90 } },
      holds: { "hold-1": { agent: "agent-1", condition: { amount: 5 } } },
      approvals: {},
      quotas: {},
      workspacePools: [{ workspace: "ops", spent: 1, limit: 10, available: 9 }, "bad"],
      daily: { day: "2026-12-16", spent: 3, cap: 50, enforced: true },
      count: 1,
    });
    expect(ledger).not.toBeNull();
    expect(Object.keys(ledger?.budgets ?? {})).toEqual(["agent-1"]);
    expect(ledger?.workspacePools).toEqual([
      { workspace: "ops", spent: 1, limit: 10, available: 9 },
    ]);
    expect(ledger?.daily).toMatchObject({ cap: 50 });

    expect(parseEscrowLedger({ budgets: "not-a-map" })).toBeNull();
    expect(parseEscrowLedger({ holds: [] })).toBeNull();
    expect(parseEscrowLedger({ workspacePools: {} })).toBeNull();
    expect(parseEscrowLedger(null)).toBeNull();
  });

  it("formats ledger values and roles without inventing data", () => {
    expect(formatAmount(1200)).toBe("1,200");
    expect(formatAmount("4")).toBe("4");
    expect(formatAmount(undefined)).toBe("not reported");
    expect(formatRole("owner-claim")).toBe("Owner claim");
    expect(formatRole("partner-paid")).toBe("Partner paid");
    expect(formatRole(null)).toBe("not reported");
    expect(formatTime(1700000000000)).not.toBe("not reported");
    expect(formatTime(1700000000000)).toContain("2023");
    expect(formatTime(0)).toBe("not reported");
    expect(formatTime("yesterday")).toBe("not reported");
    expect(budgetLabel("agent-1")).toBe("agent-1");
    expect(budgetLabel("ws:ops:agent-1")).toBe("agent-1 in ops");
    expect(budgetLabel("ws:ops::org")).toBe("ops workspace pool");

    expect(holdOwner({ agent: "agent-1" })).toBe("agent-1");
    expect(holdOwner({ condition: { owner: "ops" } })).toBe("ops");
    expect(holdOwner({})).toBe("unknown owner");
    expect(holdAmount({ condition: { amount: 12 } })).toBe("12");
    expect(holdAmount({})).toBe("condition hold");
    expect(holdStatus({})).toBe("Active");
    expect(holdStatus({ timeout: 10 }, 20)).toBe("Expired");

    expect(dailySummary(null).value).toBe("Not reported");
    expect(dailySummary({ refused: true, reason: "clock untrusted" }).value).toBe("Not measured");
    expect(dailySummary({ spent: 3, cap: 50, enforced: true })).toMatchObject({
      value: "3 / 50",
    });
    expect(dailySummary({ spent: 3 }).value).toBe("3");
  });

  it("settles door answers and keeps refusals visible", () => {
    const ok = settleAnswer(
      { status: "fulfilled", value: { settlements: [], status: { count: 0 } } },
      parseSettlementsList,
    );
    expect(ok.s).toBe("ok");
    const refused = settleAnswer(
      { status: "fulfilled", value: { error: "E_OPERATOR_TOOL_DENIED: not allowed" } },
      parseSettlementsList,
    );
    expect(refused).toEqual({ s: "down", message: "E_OPERATOR_TOOL_DENIED: not allowed" });
    const rejected = settleAnswer(
      { status: "rejected", reason: new Error("door unreachable") },
      parseSettlementsList,
    );
    expect(rejected).toEqual({ s: "down", message: "door unreachable" });
    const garbage = settleAnswer({ status: "fulfilled", value: 7 }, parseSettlementsList);
    expect(garbage.s).toBe("down");
  });
});

describe("settlements rendering", () => {
  it("renders summary counts and plain not-reported states", () => {
    const withCounts = plain(
      renderToString(
        <SettlementSummary
          status={{
            count: 2,
            ownerClaims: 1,
            partnerPaid: 1,
            pending: 0,
            raw: {},
          }}
        />,
      ),
    );
    expect(withCounts).toContain("Total records");
    expect(withCounts).toContain("Owner claims");
    expect(withCounts).toContain("Partner paid");
    expect(withCounts).toContain("Pending");
    expect(withCounts).toContain(">2<");
    expect(withCounts).toContain(">0<");

    const noStatus = plain(renderToString(<SettlementSummary status={null} />));
    expect(noStatus).toContain("Not reported");
  });

  it("renders settlement records with anchors and drops to a plain empty state", () => {
    const html = plain(
      renderToString(
        <SettlementHistory
          records={[
            {
              id: "stl-1",
              role: "owner-claim",
              status: "recorded",
              kind: "mesh_settlement",
              listingId: "skill:audit",
              buyer: "agent-2",
              seller: "agent-1",
              node: "node-a",
              topic: "skill.trade",
              memo: "paid in full",
              price: 250,
              settledAt: 1700000000000,
              anchors: ["abc1234"],
              raw: { id: "stl-1" },
            },
          ]}
        />,
      ),
    );
    expect(html).toContain("stl-1");
    expect(html).toContain("Owner claim");
    expect(html).toContain("recorded");
    expect(html).toContain("skill:audit");
    expect(html).toContain("agent-2");
    expect(html).toContain("agent-1");
    expect(html).toContain("Anchors");
    expect(html).toContain("abc1234");
    expect(html).toContain("Raw record");

    const empty = plain(renderToString(<SettlementHistory records={[]} />));
    expect(empty).toContain("No settlement records yet");
    expect(empty).not.toContain("stl-1");
  });

  it("renders escrow budgets, holds, pools, and empty ledger sections", () => {
    const ledger = parseEscrowLedger({
      budgets: { "agent-1": { spent: 10, limit: 100, available: 90 } },
      holds: {
        "hold-1": {
          agent: "agent-1",
          condition: { amount: 5 },
          timeout: Date.now() + 60_000,
        },
      },
      approvals: {
        "appr-1": { operation: "write", approved: true, createdAt: 1700000000000 },
      },
      quotas: {},
      workspacePools: [{ workspace: "ops", spent: 1, limit: 10, available: 9 }],
      daily: { day: "2026-12-16", spent: 3, cap: 50, enforced: true },
    });
    expect(ledger).not.toBeNull();
    const html = plain(renderToString(<EscrowLedgerView data={ledger!} />));
    expect(html).toContain("Escrow budgets");
    expect(html).toContain("agent-1");
    expect(html).toContain("100");
    expect(html).toContain("Holds");
    expect(html).toContain("hold-1");
    expect(html).toContain("Workspace pools");
    expect(html).toContain("ops");
    expect(html).toContain("Approvals");
    expect(html).toContain("write");
    expect(html).toContain("3 / 50");

    const empty = parseEscrowLedger({ budgets: {}, holds: {}, approvals: {}, quotas: {}, workspacePools: [] });
    const emptyHtml = plain(renderToString(<EscrowLedgerView data={empty!} />));
    expect(emptyHtml).toContain("No escrow budgets yet.");
    expect(emptyHtml).toContain("No holds are open.");
    expect(emptyHtml).toContain("No workspace pools are set.");
    expect(emptyHtml).toContain("Not reported");
  });

  it("renders ok, refusal, empty, and absent-tool states through the pure results view", () => {
    const settlements = parseSettlementsList({
      settlements: [{ id: "stl-1", role: "owner-claim", price: 250 }],
      status: { count: 1, ownerClaims: 1, partnerPaid: 0, pending: 2 },
    });
    const escrow = parseEscrowLedger({ budgets: {}, holds: {}, approvals: {}, quotas: {}, workspacePools: [] });

    const ok = plain(
      renderToString(
        <SettlementsResults
          escrow={{ s: "ok", data: escrow!, raw: { ok: true } }}
          settlements={{ s: "ok", data: settlements!, raw: { settlements: [] } }}
          hasEscrow
          hasSettlements
        />,
      ),
    );
    expect(ok).toContain("Settlement summary");
    expect(ok).toContain("Settlement history");
    expect(ok).toContain("Escrow ledger");
    expect(ok).toContain("stl-1");
    expect(ok).toContain("Pending");
    expect(ok).toContain("No escrow budgets yet.");
    expect(ok).toContain("Raw answer");
    expect(ok).not.toContain("This pod does not offer");

    const empty = plain(
      renderToString(
        <SettlementsResults
          escrow={{ s: "ok", data: parseEscrowLedger({ budgets: {}, holds: {} })!, raw: {} }}
          settlements={{ s: "ok", data: parseSettlementsList({ settlements: [] })!, raw: {} }}
          hasEscrow
          hasSettlements
        />,
      ),
    );
    expect(empty).toContain("No settlement records yet");
    expect(empty).toContain("Not reported");

    const refused = plain(
      renderToString(
        <SettlementsResults
          escrow={{ s: "down", message: "E_OPERATOR_TOOL_DENIED: not allowed", status: 403 }}
          settlements={{ s: "loading" }}
          hasEscrow
          hasSettlements={false}
        />,
      ),
    );
    expect(refused).toContain("This operator seat cannot run that tool");
    expect(refused).toContain("operator seat allowlist");
    expect(refused).not.toContain("refusal-permission-explainer");
    expect(refused).toContain("E_OPERATOR_TOOL_DENIED: not allowed");
    expect(refused).toContain("This pod does not offer settlement records.");
    expect(refused).not.toContain("Raw answer");
  });
});

describe("settlements page gate", () => {
  it("shows a plain admin notice to a guest seat with no reads or controls", () => {
    mock.operatorSeat = false;
    const html = plain(renderToString(<SettlementsModule />));
    expect(html).toContain("Settlements need admin access");
    expect(html).toContain("bind an operator seat");
    expect(html).not.toContain("Refreshing");
    expect(html).not.toContain("Settlement summary");
    expect(html).not.toContain("Where this data comes from");
    expect(html).not.toContain("Escrow actions");
  });

  it("shows Not connected when no account is signed in", () => {
    mock.doorOpen = false;
    const html = plain(renderToString(<SettlementsModule />));
    expect(html).toContain("Not connected");
    expect(html).not.toContain("Settlement summary");
  });

  it("renders the page with read sections and tool-absent copy when tools are missing", () => {
    const live = plain(renderToString(<SettlementsModule />));
    expect(live).toContain("<h1");
    expect(live).toContain("Settlements");
    expect(live).toContain("Settlement summary");
    expect(live).toContain("Escrow ledger");
    expect(live).toContain("Refreshing");
    expect(live).toContain("Where this data comes from");
    expect(live).toContain("settlements_list");
    expect(live).toContain("escrow_status");
    expect(live).toContain("Escrow actions");
    expect(live).toContain("Read escrow status");
    expect(live).not.toContain("Settlements need admin access");

    mock.tools = ["escrow_status"];
    const partial = plain(renderToString(<SettlementsModule />));
    expect(partial).toContain("This pod does not offer settlement records.");
    expect(partial).not.toContain("This pod does not offer escrow status.");
  });

  it("hides refused escrow reads and keeps allowed escrow actions", () => {
    mock.tools = [
      { name: "escrow_status", allowed: false },
      { name: "escrow_hold", allowed: true },
      { name: "settlements_list", allowed: true },
    ];
    const html = plain(renderToString(<SettlementsModule />));
    expect(html).toContain("This pod does not offer escrow status.");
    expect(html).toContain("Escrow actions");
    expect(html).toContain("Place a hold");
    expect(html).not.toContain("Read escrow status");
  });

  it("hides a refused settlements read and does not call it", () => {
    mock.tools = [
      { name: "escrow_status", allowed: true },
      { name: "settlements_list", allowed: false },
    ];
    const html = plain(renderToString(<SettlementsModule />));
    expect(html).toContain("This pod does not offer settlement records.");
    expect(html).toContain("Escrow ledger");
    expect(html).not.toContain("Settlements need admin access");
  });
});
