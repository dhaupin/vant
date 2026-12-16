import { renderToString } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mock = vi.hoisted(() => ({
  tools: ["governance_stats", "governance_history"] as Array<string | { name: string; allowed?: boolean; guestClass?: string }>,
  operatorSeat: false,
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
      data: { tools: mock.tools.map((tool) => (typeof tool === "string" ? { name: tool } : tool)) },
    }),
  };
});

vi.mock("../src/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/api")>();
  return {
    ...actual,
    exec: vi.fn(async (name: string) =>
      name === "governance_stats"
        ? { total: 4, allowed: 3, denied: 1, allowRate: 0.75, reasons: { "Consent required": 1 } }
        : [],
    ),
  };
});

const api = await import("../src/api");
const {
  default: Governance,
  normalizeStats,
  normalizeHistory,
  allowShareText,
  governanceReadFailure,
  buildGovernanceArgs,
  runGovernanceAction,
  GOVERNANCE_ACTIONS,
} = await import("../src/modules/governance");

beforeEach(() => {
  mock.tools = ["governance_stats", "governance_history"];
  mock.operatorSeat = false;
  vi.mocked(api.exec).mockReset();
});

describe("governance module normalization", () => {
  it("normalizes stats and denied reasons", () => {
    const stats = normalizeStats({
      total: 10,
      allowed: 8,
      denied: 2,
      allowRate: 0.8,
      reasons: { "Consent required": 2, "No net benefit": 0 },
    });
    expect(stats).toEqual({
      total: 10,
      allowed: 8,
      denied: 2,
      allowRate: 0.8,
      reasons: [{ reason: "Consent required", count: 2 }],
    });
    expect(allowShareText(stats)).toBe("80%");
    expect(allowShareText(normalizeStats({}))).toBe("—");
  });

  it("normalizes history newest-first with checks and fallbacks", () => {
    const rows = normalizeHistory([
      { action: "forum_publish", allowed: true, timestamp: 100, checks: { transparency: { passed: true, note: "All actions are logged" } } },
      { action: "market_list", allowed: false, reason: "Consent required", timestamp: 200, checks: {} },
      null,
      { allowed: true },
    ]);
    expect(rows.map((r) => r.action)).toEqual(["Unnamed action", "market_list", "forum_publish"]);
    expect(rows[1]).toMatchObject({ allowed: false, reason: "Consent required" });
    expect(rows[2].checks).toEqual([{ name: "transparency", passed: true, note: "All actions are logged" }]);
    expect(normalizeHistory("junk")).toEqual([]);
  });

  it("turns a typed governance read refusal into a refusal error, not zero counts", () => {
    const failure = governanceReadFailure({ code: "E_GUEST_ADMIN", error: "guest refused" });
    expect(failure).toBeInstanceOf(api.ApiError);
    expect(failure?.message).toBe("E_GUEST_ADMIN: guest refused");
    expect(failure?.kind).toBe("refused");
    expect(failure?.code).toBe("E_GUEST_ADMIN");
    expect(governanceReadFailure({ error: "not available" })?.message).toBe("not available");
    expect(governanceReadFailure({ total: 2, allowed: 1 })).toBeNull();
    expect(governanceReadFailure([])).toBeNull();
  });

  it("renders the page shell and ties to related modules", () => {
    mock.operatorSeat = true;
    const html = renderToString(<Governance />);
    expect(html).toContain("Governance");
    expect(html).toContain("Recent decisions");
    expect(html).toContain('href="/organizations"');
    expect(html).toContain('href="/consensus"');
    expect(html).toContain('href="/audit"');
  });
});

describe("governance C1 controls", () => {
  it("builds exact decide and isAllowed args", () => {
    expect(
      buildGovernanceArgs("decide", {
        topic: " ship-it ",
        benefitScore: "7.5",
        consentGiven: false,
        proposal: "Ship it",
      }),
    ).toEqual({
      ok: true,
      action: "decide",
      tool: "governance_decide",
      args: {
        topic: "ship-it",
        context: { benefitScore: 7.5, consentGiven: false, proposal: "Ship it" },
      },
    });
    expect(buildGovernanceArgs("isAllowed", { action: " forum_publish ", entity: " agent-1 " })).toEqual({
      ok: true,
      action: "isAllowed",
      tool: "governance_isAllowed",
      args: { action: "forum_publish", entity: "agent-1" },
    });
    expect(buildGovernanceArgs("decide", {})).toEqual({ ok: false, error: "Enter a topic." });
    expect(buildGovernanceArgs("isAllowed", {})).toEqual({ ok: false, error: "Enter an action name." });
    expect(buildGovernanceArgs("decide", { topic: "x", benefitScore: "nope" })).toEqual({
      ok: false,
      error: "Benefit score must be a number.",
    });
  });

  it("runs through exec and keeps typed refusals", async () => {
    vi.mocked(api.exec).mockResolvedValueOnce({ decision: "allowed" });
    const ok = await runGovernanceAction("decide", { topic: "ship-it" });
    expect(api.exec).toHaveBeenCalledWith("governance_decide", { topic: "ship-it" });
    expect(ok.bad).toBe(false);
    expect(ok.text).toContain('"decision": "allowed"');

    vi.mocked(api.exec).mockResolvedValueOnce({ code: "E_GOV", error: "denied" });
    const refused = await runGovernanceAction("isAllowed", { action: "forum_publish" });
    expect(refused.bad).toBe(true);
    expect(refused.text).toContain("refused — E_GOV: denied");

    vi.mocked(api.exec).mockRejectedValueOnce(
      new api.ApiError("The pod refused this request: denied", "refused", 403, { code: "E_GOV" }),
    );
    const thrown = await runGovernanceAction("isAllowed", { action: "forum_publish" });
    expect(thrown.bad).toBe(true);
    expect(thrown.text).toContain("refused — E_GOV: The pod refused this request: denied");
  });

  it("renders the operator panel with all tools and hides it for a non-operator", () => {
    mock.tools = ["governance_stats", "governance_decide", "governance_isAllowed"];
    mock.operatorSeat = true;
    const html = renderToString(<Governance />);
    expect(html).toContain('data-testid="governance-actions"');
    expect(html).toContain("Record a decision");
    expect(html).toContain("Check if an action is allowed");
    expect(html).toContain("Review decision");
    expect(GOVERNANCE_ACTIONS.map((item) => item.tool)).toEqual([
      "governance_decide",
      "governance_isAllowed",
    ]);

    mock.operatorSeat = false;
    const hidden = renderToString(<Governance />);
    expect(hidden).not.toContain('data-testid="governance-actions"');
    expect(hidden).toContain("Governance actions need an operator seat.");
  });

  it("hides read-labeled write-class governance data from a guest", () => {
    mock.operatorSeat = false;
    mock.tools = [
      { name: "governance_stats", guestClass: "write" },
      { name: "governance_history", guestClass: "write" },
      { name: "governance_decide", guestClass: "write" },
      { name: "governance_isAllowed", guestClass: "write" },
    ];
    const html = renderToString(<Governance />);
    expect(html).not.toContain("Recent decisions");
    expect(html).not.toContain("Refresh decisions");
    expect(html).not.toContain("Allowed share");
    expect(html).not.toContain('data-testid="governance-actions"');
    expect(html).toContain('data-testid="governance-gate"');
    expect(html).toContain("Governance actions need an operator seat.");

    mock.operatorSeat = true;
    const operator = renderToString(<Governance />);
    expect(operator).toContain("Recent decisions");
    expect(operator).toContain('data-testid="governance-actions"');
  });

  it("hides governance reads the door marks refused", () => {
    mock.tools = [
      { name: "governance_stats", allowed: false },
      { name: "governance_decide", allowed: true },
    ];
    mock.operatorSeat = true;
    const html = renderToString(<Governance />);
    expect(html).toContain('data-testid="governance-actions"');
    expect(html).not.toContain("Allowed share");
  });
});
