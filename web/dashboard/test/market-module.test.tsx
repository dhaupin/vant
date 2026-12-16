import { renderToString } from "react-dom/server";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { beforeEach, describe, expect, it, vi } from "vitest";
import Market, {
  MARKET_WRITE_ACTIONS,
  buildMarketAction,
  listingArgs,
  marketArgs,
  needsConsent,
  runMarketAction,
  runMarketRead,
  withMarketConsent,
} from "../src/modules/market";

/**
 * Market C2 guided controls: exact args, consent flag, operator gating,
 * allowed:false hiding, review/confirm step, and typed refusals.
 */

const mock = vi.hoisted(() => ({
  tools: [] as Array<string | { name: string; allowed?: boolean; description?: string; guestClass?: string }>,
  doorOpen: true,
  operatorSeat: true,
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
    data: {
      tools: mock.tools.map((tool) => (typeof tool === "string" ? { name: tool } : tool)),
    },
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

function renderPage() {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return renderToString(
    <QueryClientProvider client={qc}>
      <Market />
    </QueryClientProvider>,
  );
}

beforeEach(() => {
  mock.tools = [
    { name: "market_search", guestClass: "read" },
    { name: "market_get", guestClass: "read" },
    { name: "market_list", guestClass: "write" },
    { name: "market_bid", guestClass: "write" },
    { name: "market_trade", guestClass: "write" },
    { name: "market_cancelTrade", guestClass: "write" },
    { name: "market_getTrade", guestClass: "write" },
    { name: "market_getBids", guestClass: "write" },
    { name: "market_stats", guestClass: "write" },
  ];
  mock.doorOpen = true;
  mock.operatorSeat = true;
  vi.mocked(api.exec).mockReset();
});

describe("market guided arg builders", () => {
  it("builds exact args for all four guarded writes with consent kept", () => {
    expect(buildMarketAction("list", { type: "knowledge", title: "  Haiku  ", summary: "one", price: "5" })).toEqual({
      ok: true,
      action: "list",
      tool: "market_list",
      args: { type: "knowledge", title: "Haiku", summary: "one", price: "5", context: { consentGiven: true } },
    });
    expect(buildMarketAction("bid", { title: "Review me", tags: "a, b, a", reward: "favor:x" })).toEqual({
      ok: true,
      action: "bid",
      tool: "market_bid",
      args: { title: "Review me", tags: ["a", "b"], reward: "favor:x", context: { consentGiven: true } },
    });
    expect(buildMarketAction("trade", { listingId: "listing_1", buyerId: "ada" })).toEqual({
      ok: true,
      action: "trade",
      tool: "market_trade",
      args: { listingId: "listing_1", buyerId: "ada", context: { consentGiven: true } },
    });
    expect(buildMarketAction("cancelTrade", { tradeId: "trade_1", agentId: "ada" })).toEqual({
      ok: true,
      action: "cancelTrade",
      tool: "market_cancelTrade",
      args: { tradeId: "trade_1", agentId: "ada" },
    });
    expect(MARKET_WRITE_ACTIONS.map((row) => row.tool)).toEqual([
      "market_list",
      "market_bid",
      "market_trade",
      "market_cancelTrade",
    ]);
  });

  it("refuses blank fields before the wire", () => {
    expect(buildMarketAction("list", { title: "" })).toEqual({ ok: false, error: "Enter a listing title." });
    expect(buildMarketAction("list", { type: "bogus", title: "x" })).toEqual({
      ok: false,
      error: "Choose a listing type: knowledge, insight, memory, or favor.",
    });
    expect(buildMarketAction("bid", {})).toEqual({ ok: false, error: "Enter a bid title." });
    expect(buildMarketAction("trade", { listingId: "l" })).toEqual({ ok: false, error: "Enter a buyer ID." });
    expect(buildMarketAction("cancelTrade", { agentId: "a" })).toEqual({ ok: false, error: "Enter a trade ID." });
  });

  it("keeps the consent flag helper for all three consent tools", () => {
    expect(needsConsent("market_bid")).toBe(true);
    expect(needsConsent("market_cancelTrade")).toBe(false);
    expect(withMarketConsent("market_bid", { title: "x" }).context).toEqual({ consentGiven: true });
    expect(withMarketConsent("market_bid", { context: { consentGiven: false } }).context).toEqual({
      consentGiven: false,
    });
    expect(marketArgs("market_search", '{"query":"minutes"}')).toEqual({ query: "minutes" });
    expect(listingArgs("insight", "x", "", "").context).toEqual({ consentGiven: true });
  });
});

describe("market guided runs", () => {
  it("runs a write through exec and keeps typed refusals", async () => {
    vi.mocked(api.exec).mockResolvedValueOnce({ id: "listing_1" });
    const ok = await runMarketAction("list", { title: "Haiku" });
    expect(api.exec).toHaveBeenCalledWith("market_list", {
      type: "knowledge",
      title: "Haiku",
      context: { consentGiven: true },
    });
    expect(ok.bad).toBe(false);
    expect(ok.text).toContain('"id": "listing_1"');

    vi.mocked(api.exec).mockResolvedValueOnce({ code: "E_MARKET_CONSENT", error: "consent flag missing" });
    const refused = await runMarketAction("bid", { title: "x" });
    expect(refused.bad).toBe(true);
    expect(refused.text).toContain("refused — E_MARKET_CONSENT: consent flag missing");

    vi.mocked(api.exec).mockRejectedValueOnce(
      new api.ApiError("The pod refused this request: denied", "refused", 403, { code: "E_MARKET" }),
    );
    const thrown = await runMarketAction("trade", { listingId: "l", buyerId: "b" });
    expect(thrown.bad).toBe(true);
    expect(thrown.text).toContain("refused — E_MARKET: The pod refused this request: denied");
  });

  it("treats cancelled:false as a refusal and runs reads through exec", async () => {
    vi.mocked(api.exec).mockResolvedValueOnce({ cancelled: false, reason: "not allowed" });
    const cancelled = await runMarketAction("cancelTrade", { tradeId: "t", agentId: "a" });
    expect(cancelled.bad).toBe(true);
    expect(cancelled.text).toContain("refused — not allowed");

    vi.mocked(api.exec).mockResolvedValueOnce({ bids: [] });
    const bids = await runMarketRead("market_getBids", {}, "No bids.");
    expect(bids.bad).toBe(false);
  });
});

describe("market page gating and confirmation copy", () => {
  it("renders guided reads and guarded writes for an operator", () => {
    const html = renderPage();
    expect(html).toContain('data-testid="market-browse"');
    expect(html).toContain('data-testid="market-reads"');
    expect(html).toContain('data-testid="market-list"');
    expect(html).toContain('data-testid="market-bid-panel"');
    expect(html).toContain('data-testid="market-trade-panel"');
    expect(html).toContain('data-testid="market-cancel-panel"');
    expect(html).toContain("Review listing");
    expect(html).toContain("Review bid");
    expect(html).toContain("Review trade");
    expect(html).toContain("This moves funds through escrow and changes the market. Review it, then confirm.");
    expect(html).toContain("context.consentGiven: true");
  });

  it("hides writes for a non-operator and keeps the plain gate copy", () => {
    mock.operatorSeat = false;
    const html = renderPage();
    expect(html).toContain('data-testid="market-browse"');
    expect(html).not.toContain('data-testid="market-list"');
    expect(html).not.toContain('data-testid="market-bid-panel"');
    expect(html).not.toContain('data-testid="market-trade-panel"');
    expect(html).not.toContain('data-testid="market-cancel-panel"');
    expect(html).toContain("Market actions need an operator seat");
  });

  it("hides tools the door marks refused", () => {
    mock.tools = [
      { name: "market_search", allowed: false },
      { name: "market_list", allowed: false },
      { name: "market_stats", allowed: true },
    ];
    const html = renderPage();
    expect(html).not.toContain('data-testid="market-browse"');
    expect(html).not.toContain('data-testid="market-list"');
    expect(html).toContain('data-testid="market-stats"');
  });

  it("hides read-labeled write-class lookups from a guest and gates them", () => {
    mock.operatorSeat = false;
    mock.tools = [
      { name: "market_search", guestClass: "read" },
      { name: "market_get", guestClass: "read" },
      { name: "market_list", guestClass: "write" },
      { name: "market_stats", guestClass: "write" },
      { name: "market_getTrade", guestClass: "write" },
      { name: "market_getBids", guestClass: "write" },
    ];
    const html = renderPage();
    expect(html).toContain('data-testid="market-browse"');
    expect(html).not.toContain('data-testid="market-reads"');
    expect(html).not.toContain('data-testid="market-stats"');
    expect(html).not.toContain("Market lookups");
    expect(html).toContain("Market actions need an operator seat");
    expect(html).toContain("read market totals, trade details");
  });

  it("fails closed when a guest lookup has no guestClass", () => {
    mock.operatorSeat = false;
    mock.tools = [{ name: "market_search" }, { name: "market_stats" }];
    const html = renderPage();
    expect(html).not.toContain('data-testid="market-browse"');
    expect(html).not.toContain('data-testid="market-reads"');
    expect(html).toContain("Market actions need an operator seat");
  });

  it("gates a guest when a read-labeled lookup is write-class", () => {
    mock.operatorSeat = false;
    mock.tools = [{ name: "market_search", guestClass: "write" }];
    const html = renderPage();
    expect(html).not.toContain('data-testid="market-browse"');
    expect(html).toContain('data-testid="market-operator-gate"');
  });

  it("keeps a read-labeled guided write (market_list) gated for a guest", () => {
    mock.operatorSeat = false;
    mock.tools = [
      { name: "market_search", guestClass: "read" },
      { name: "market_list", guestClass: "read" },
    ];
    const html = renderPage();
    expect(html).toContain('data-testid="market-browse"');
    expect(html).not.toContain('data-testid="market-list"');
    expect(html).toContain('data-testid="market-operator-gate"');
  });
});
