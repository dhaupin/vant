import { renderToString } from "react-dom/server";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { describe, expect, it, vi } from "vitest";

/**
 * THE MARKET WRITE VERBS ASK FOR CONSENT (found on the test pod, 2026-12-14).
 *
 * lib/market.js list/bid/trade ask governance with `requiresConsent: true`
 * and read `context.consentGiven`. The door now states the flag when a call
 * leaves it out, and an explicit `false` is refused with a message that
 * names it (`consent flag missing: market_list needs context.consentGiven:
 * true`) instead of "Governance: listing not allowed". The page states the
 * flag too, for all three write verbs, so it never leans on the default.
 *
 * M1/M2 pin the listing panel; M3/M4 pin the bid and trade panels; M5 is the
 * control that an explicit `false` survives (the gate stays testable); M6 is
 * the control that a browse call is left alone.
 */

// the panels only render when the door's tool list lands: the query is
// async in a real tab, so the pin hands the module a resolved one
vi.mock("../src/frame/conn", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/frame/conn")>();
  return {
    ...actual,
    useDoorOpen: () => true,
    useOperatorSeat: () => true,
    useToolsQuery: () => ({
      isSuccess: true,
      data: {
        tools: [
          { name: "market_search", description: "browse" },
          { name: "market_list", description: "list" },
          { name: "market_bid", description: "bid" },
          { name: "market_trade", description: "trade" },
        ],
      },
    }),
  };
});

const { default: Market, listingArgs, marketArgs } = await import("../src/modules/market");
const { actions } = await import("../src/state");

describe("market consent flag", () => {
  it("M1: the listing args carry context.consentGiven", () => {
    const args = listingArgs("knowledge", "  Haiku writer  ", "writes one", "5");
    expect(args.title).toBe("Haiku writer");
    expect(args.context).toEqual({ consentGiven: true });
    expect(args.summary).toBe("writes one");
    expect(args.price).toBe("5");
  });

  it("M2: the page explains the refusal in plain words", () => {
    actions.setToken("local", "vguest_test");
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const html = renderToString(
      <QueryClientProvider client={qc}>
        <Market />
      </QueryClientProvider>,
    );
    expect(html).toContain("Place a listing");
    expect(html).toContain("consent flag missing");
    expect(html).toContain("context.consentGiven");
  });

  it("M3: the market_bid panel carries the flag", () => {
    const args = marketArgs("market_bid", '{"title":"review me","reward":"favor:x"}');
    expect(args.title).toBe("review me");
    expect(args.reward).toBe("favor:x");
    expect(args.context).toEqual({ consentGiven: true });
  });

  it("M4: the market_trade panel carries the flag", () => {
    const args = marketArgs("market_trade", '{"listingId":"listing_abc","buyerId":"ada"}');
    expect(args.listingId).toBe("listing_abc");
    expect(args.buyerId).toBe("ada");
    expect(args.context).toEqual({ consentGiven: true });
  });

  it("M5: an explicit false is kept, so the gate stays visible", () => {
    const args = marketArgs("market_bid", '{"title":"x","context":{"consentGiven":false}}');
    expect(args.context).toEqual({ consentGiven: false });
  });

  it("M6: a browse call is left alone", () => {
    const args = marketArgs("market_search", '{"query":"minutes"}');
    expect(args).toEqual({ query: "minutes" });
  });
});
