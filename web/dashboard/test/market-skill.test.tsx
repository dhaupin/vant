import { renderToString } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  SKILL_ACTIONS,
  SkillMarketPanel,
  buildSkillAction,
  isSkillWrite,
  plainSkillResult,
  runSkillAction,
} from "../src/modules/market/skill-actions";
import Market from "../src/modules/market";

/**
 * C2 skill market guided controls: exact args, consent on listing, operator
 * gating, allowed:false hiding, review/confirm writes, typed refusals, and
 * exclusion from the raw More actions panel.
 */

const mock = vi.hoisted(() => ({
  doorOpen: true,
  operatorSeat: true,
  tools: [] as Array<{ name: string; allowed?: boolean; description?: string; guestClass?: string }>,
}));

vi.mock("../src/frame/conn", () => ({
  NotConnected: ({ why }: { why: string }) => (
    <div>
      <p>Not connected</p>
      <p>{why}</p>
    </div>
  ),
  useDoorOpen: () => mock.doorOpen,
  useOperatorSeat: () => mock.operatorSeat,
  useToolsQuery: () => ({
    isSuccess: true,
    isPending: false,
    isError: false,
    data: { tools: mock.tools },
    refetch: vi.fn(),
  }),
  toolsByPrefix: (
    data: { tools?: Array<{ name: string; allowed?: boolean; description?: string; guestClass?: string }> } | undefined,
    prefix: string,
  ) => (data?.tools ?? []).filter((tool) => tool.name.startsWith(prefix)),
}));

vi.mock("../src/frame/events", () => ({
  useEvents: () => ({ ring: [], status: "live" }),
}));

vi.mock("../src/frame/ToolCall", () => ({
  toolLabel: (name: string) => name,
}));

vi.mock("../src/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/api")>();
  return { ...actual, exec: vi.fn() };
});

const api = await import("../src/api");
const ALL_SKILL_TOOLS = SKILL_ACTIONS.map((row) => ({
  name: row.tool,
  guestClass: row.action === "status" || row.action === "gate" ? "read" : "write",
}));

beforeEach(() => {
  mock.doorOpen = true;
  mock.operatorSeat = true;
  mock.tools = [];
  vi.mocked(api.exec).mockReset();
});

describe("skill market actions and arg builders", () => {
  it("covers all seven skill market tools with readable labels", () => {
    expect(SKILL_ACTIONS.map((row) => row.tool)).toEqual([
      "market_skill_status",
      "market_skill_list",
      "market_skill_buy",
      "market_skill_deliver",
      "market_skill_settle",
      "market_skill_sweep",
      "market_skill_gate",
    ]);
    expect(SKILL_ACTIONS.map((row) => row.label)).toEqual([
      "Read skill status",
      "List a skill",
      "Buy a skill",
      "Deliver a skill payload",
      "Settle a skill trade",
      "Sweep stale skill trades",
      "Read or change the skills gate",
    ]);
    expect(isSkillWrite("status", {})).toBe(false);
    expect(isSkillWrite("gate", { gateMode: "read" })).toBe(false);
    expect(isSkillWrite("gate", {})).toBe(false);
    expect(isSkillWrite("gate", { gateMode: "on" })).toBe(true);
    expect(isSkillWrite("gate", { gateMode: "off" })).toBe(true);
    expect(isSkillWrite("list", {})).toBe(true);
    expect(isSkillWrite("sweep", {})).toBe(true);
  });

  it("builds exact list args with consent and optional seller identity", () => {
    expect(
      buildSkillAction("list", {
        title: "  Haiku writer  ",
        description: " writes one ",
        payloadKind: "code",
        price: "5",
        capabilityTag: " review ",
        sellerId: " seller-1 ",
      }),
    ).toEqual({
      ok: true,
      action: "list",
      tool: "market_skill_list",
      args: {
        title: "Haiku writer",
        payloadKind: "code",
        price: 5,
        description: "writes one",
        capabilityTag: "review",
        context: { consentGiven: true, agentId: "seller-1" },
      },
    });
    expect(buildSkillAction("list", { title: "x" })).toEqual({
      ok: true,
      action: "list",
      tool: "market_skill_list",
      args: { title: "x", payloadKind: "text", context: { consentGiven: true } },
    });
  });

  it("builds exact status, buy, deliver, settle, sweep, and gate args", () => {
    expect(buildSkillAction("status", { listingId: " listing_1 " })).toEqual({
      ok: true,
      action: "status",
      tool: "market_skill_status",
      args: { listingId: "listing_1" },
    });
    expect(buildSkillAction("buy", { listingId: "listing_1", buyerId: "ada", workspace: "team-a" })).toEqual({
      ok: true,
      action: "buy",
      tool: "market_skill_buy",
      args: { listingId: "listing_1", buyerId: "ada", workspace: "team-a" },
    });
    expect(buildSkillAction("buy", { listingId: "listing_1", buyerId: "ada" })).toEqual({
      ok: true,
      action: "buy",
      tool: "market_skill_buy",
      args: { listingId: "listing_1", buyerId: "ada" },
    });
    expect(
      buildSkillAction("deliver", {
        tradeId: "trade_1",
        payload: "  hello\n",
        agentId: "seller-1",
      }),
    ).toEqual({
      ok: true,
      action: "deliver",
      tool: "market_skill_deliver",
      args: { tradeId: "trade_1", payload: "  hello\n", agentId: "seller-1" },
    });
    expect(buildSkillAction("settle", { tradeId: "trade_1", decision: "refute", agentId: "ada" })).toEqual({
      ok: true,
      action: "settle",
      tool: "market_skill_settle",
      args: { tradeId: "trade_1", decision: "refute", agentId: "ada" },
    });
    expect(buildSkillAction("sweep", {})).toEqual({
      ok: true,
      action: "sweep",
      tool: "market_skill_sweep",
      args: {},
    });
    expect(buildSkillAction("gate", { gateMode: "read" })).toEqual({
      ok: true,
      action: "gate",
      tool: "market_skill_gate",
      args: {},
    });
    expect(buildSkillAction("gate", { gateMode: "on" })).toEqual({
      ok: true,
      action: "gate",
      tool: "market_skill_gate",
      args: { value: true },
    });
    expect(buildSkillAction("gate", { gateMode: "off" })).toEqual({
      ok: true,
      action: "gate",
      tool: "market_skill_gate",
      args: { value: false },
    });
  });

  it("refuses blank or invalid fields before the wire", () => {
    expect(buildSkillAction("status", {})).toEqual({ ok: false, error: "Enter a listing ID." });
    expect(buildSkillAction("list", {})).toEqual({ ok: false, error: "Enter a skill title." });
    expect(buildSkillAction("list", { title: "x", payloadKind: "launch" })).toEqual({
      ok: false,
      error: "Choose a payload kind: text or code.",
    });
    expect(buildSkillAction("list", { title: "x", price: "abc" })).toEqual({
      ok: false,
      error: "Price must be a number.",
    });
    expect(buildSkillAction("list", { title: "x", price: "-1" })).toEqual({
      ok: false,
      error: "Price cannot be negative.",
    });
    expect(buildSkillAction("buy", {})).toEqual({ ok: false, error: "Enter a listing ID." });
    expect(buildSkillAction("buy", { listingId: "l" })).toEqual({ ok: false, error: "Enter a buyer ID." });
    expect(buildSkillAction("deliver", {})).toEqual({ ok: false, error: "Enter a trade ID." });
    expect(buildSkillAction("deliver", { tradeId: "t", payload: "   " })).toEqual({
      ok: false,
      error: "Enter the payload to deliver.",
    });
    expect(buildSkillAction("deliver", { tradeId: "t", payload: "x".repeat(65537) })).toEqual({
      ok: false,
      error: "Payload must be 65536 characters or fewer.",
    });
    expect(buildSkillAction("settle", {})).toEqual({ ok: false, error: "Enter a trade ID." });
    expect(buildSkillAction("settle", { tradeId: "t", decision: "maybe", agentId: "ada" })).toEqual({
      ok: false,
      error: "Choose a settle decision: confirm or refute.",
    });
    expect(buildSkillAction("settle", { tradeId: "t", decision: "confirm" })).toEqual({
      ok: false,
      error: "Enter the buyer agent ID.",
    });
    expect(buildSkillAction("gate", { gateMode: "maybe" })).toEqual({
      ok: false,
      error: "Choose gate mode: read, on, or off.",
    });
  });
});

describe("skill market run helper", () => {
  it("calls exec and keeps typed refusals and false success flags", async () => {
    vi.mocked(api.exec).mockResolvedValueOnce({ listed: true, listingId: "listing_1" });
    const listed = await runSkillAction("list", { title: "x", sellerId: "seller-1" });
    expect(api.exec).toHaveBeenCalledWith("market_skill_list", {
      title: "x",
      payloadKind: "text",
      context: { consentGiven: true, agentId: "seller-1" },
    });
    expect(listed.bad).toBe(false);
    expect(listed.text).toContain('"listingId": "listing_1"');

    vi.mocked(api.exec).mockResolvedValueOnce({
      code: "E_SKILLS_DISABLED",
      error: "skills prototype disabled",
    });
    const refused = await runSkillAction("status", { listingId: "listing_1" });
    expect(refused.bad).toBe(true);
    expect(refused.text).toContain("refused — E_SKILLS_DISABLED: skills prototype disabled");
    expect(plainSkillResult(refused)).toBe(
      "The skills gate is off. Ask an operator to turn it on, then try again.",
    );
    expect(
      plainSkillResult({ text: "refused — E_SKILL_BUDGET: denied\n\n{}", bad: true }),
    ).toBe("The pod refused this action: denied");

    vi.mocked(api.exec).mockResolvedValueOnce({ bought: false, reason: "budget refused" });
    const falseFlag = await runSkillAction("buy", { listingId: "l", buyerId: "ada" });
    expect(falseFlag.bad).toBe(true);
    expect(falseFlag.text).toContain("refused — budget refused");

    vi.mocked(api.exec).mockRejectedValueOnce(
      new api.ApiError("denied", "refused", 403, { code: "E_SKILL_BUDGET" }),
    );
    const thrown = await runSkillAction("sweep", {});
    expect(thrown.bad).toBe(true);
    expect(thrown.text).toContain("refused — E_SKILL_BUDGET: denied");

    vi.mocked(api.exec).mockResolvedValueOnce({ key: "market.skillsEnabled", enabled: false });
    const gate = await runSkillAction("gate", { gateMode: "read" });
    expect(api.exec).toHaveBeenLastCalledWith("market_skill_gate", {});
    expect(gate.bad).toBe(false);
    expect(gate.text).toContain('"enabled": false');
  });
});

describe("skill market panel SSR", () => {
  it("hides the panel when no skill tools are allowed", () => {
    expect(renderToString(<SkillMarketPanel caps={[]} />)).toBe("");
    expect(
      renderToString(<SkillMarketPanel caps={[{ name: "market_skill_list", allowed: false }]} />),
    ).toBe("");
  });

  it("renders the operator console with all allowed skill actions", () => {
    const html = renderToString(<SkillMarketPanel caps={ALL_SKILL_TOOLS} />);
    expect(html).toContain('data-testid="market-skill-panel"');
    expect(html).toContain("Skill market");
    expect(html).toContain("Read skill status");
    expect(html).toContain("List a skill");
    expect(html).toContain("Buy a skill");
    expect(html).toContain("Deliver a skill payload");
    expect(html).toContain("Settle a skill trade");
    expect(html).toContain("Sweep stale skill trades");
    expect(html).toContain("Read or change the skills gate");
    expect(html).toContain("Read skill status");
    expect(html).not.toContain("Skill market actions need an operator seat");
  });

  it("shows review copy and warnings for writes", () => {
    const list = renderToString(<SkillMarketPanel caps={[{ name: "market_skill_list" }]} />);
    expect(list).toContain("Review listing");
    expect(list).not.toContain("Confirm listing");
    expect(list).toContain("This creates a paid skill listing. The price is in credits. Review it, then confirm.");
    expect(list).toContain("context.consentGiven: true");

    const settle = renderToString(<SkillMarketPanel caps={[{ name: "market_skill_settle" }]} />);
    expect(settle).toContain("Review settlement");
    expect(settle).toContain("Confirm debits escrow and records positive seller trust; refute releases the hold with no debit");

    const sweep = renderToString(<SkillMarketPanel caps={[{ name: "market_skill_sweep" }]} />);
    expect(sweep).toContain("Review sweep");
    expect(sweep).toContain("releases stale pending-delivery escrow holds with no debit and no trust penalty");
  });

  it("names the skills gate, its default off state, and its plain refusal", () => {
    const html = renderToString(<SkillMarketPanel caps={[{ name: "market_skill_gate" }]} />);
    expect(html).toContain("Read gate");
    expect(html).toContain("The skills gate is off by default");
    expect(html).not.toContain("E_SKILLS_DISABLED");
    expect(html).toContain("turn the skills gate on");
    expect(html).not.toContain("Confirm gate");
  });

  it("hides writes and shows the operator gate for a non-operator while keeping reads", () => {
    mock.operatorSeat = false;
    const html = renderToString(<SkillMarketPanel caps={ALL_SKILL_TOOLS} />);
    expect(html).toContain("Skill market actions need an operator seat");
    expect(html).toContain("Read skill status");
    expect(html).toContain("Read the skills gate");
    expect(html).not.toContain("Read or change the skills gate");
    expect(html).not.toContain("List a skill");
    expect(html).not.toContain("Buy a skill");
    expect(html).not.toContain("Settle a skill trade");
    expect(html).not.toContain("turn the skills gate on");

    const gateOnly = renderToString(
      <SkillMarketPanel caps={[{ name: "market_skill_gate", guestClass: "read" }]} />,
    );
    expect(gateOnly).toContain("read current gate");
    expect(gateOnly).toContain("Read the skills gate");
    expect(gateOnly).toContain("Read gate");
    expect(gateOnly).not.toContain("Skill market actions need an operator seat");
    expect(gateOnly).not.toContain("turn the skills gate on");
    expect(gateOnly).not.toContain("turn the skills gate off");
  });

  it("hides read-labeled market_skill_list when the guest door marks it write", () => {
    mock.operatorSeat = false;
    const html = renderToString(
      <SkillMarketPanel
        caps={[
          { name: "market_skill_status", guestClass: "read" },
          { name: "market_skill_gate", guestClass: "read" },
          { name: "market_skill_list", guestClass: "write" },
        ]}
      />,
    );
    expect(html).toContain("Read skill status");
    expect(html).toContain("Read the skills gate");
    expect(html).not.toContain("List a skill");
    expect(html).not.toContain("market_skill_list");
    expect(html).toContain("Skill market actions need an operator seat");
  });

  it("gates write-class skill caps even when their labels read like reads", () => {
    mock.operatorSeat = false;
    const html = renderToString(
      <SkillMarketPanel
        caps={[
          { name: "market_skill_status", guestClass: "write" },
          { name: "market_skill_list", guestClass: "write" },
        ]}
      />,
    );
    expect(html).not.toContain("Read skill status");
    expect(html).not.toContain("List a skill");
    expect(html).toContain("Skill market actions need an operator seat");

    const missing = renderToString(<SkillMarketPanel caps={[{ name: "market_skill_status" }]} />);
    expect(missing).not.toContain("Read skill status");
    expect(missing).toContain("Skill market actions need an operator seat");
  });

  it("hides tools the door marks allowed:false", () => {
    const html = renderToString(
      <SkillMarketPanel
        caps={[
          { name: "market_skill_status", allowed: false },
          { name: "market_skill_list", allowed: true },
        ]}
      />,
    );
    expect(html).toContain("List a skill");
    expect(html).not.toContain("Read skill status");
  });
});

describe("Market integration", () => {
  it("renders the skill panel and removes skill tools from raw More actions", () => {
    mock.tools = [
      ...ALL_SKILL_TOOLS,
      { name: "market_search" },
      { name: "market_extra" },
    ];
    const html = renderToString(<Market />);
    expect(html).toContain('data-testid="market-skill-panel"');
    expect(html).toContain('data-testid="market-more-actions"');
    expect(html).toContain("market_extra");
    expect(html).not.toContain("market_skill_list");
    expect(html).not.toContain("market_skill_gate");
  });
});
