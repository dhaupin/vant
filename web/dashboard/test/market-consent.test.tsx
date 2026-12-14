import { renderToString } from "react-dom/server";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { describe, expect, it, vi } from "vitest";

/**
 * "Governance: listing not allowed" IS A MISSING CONSENT FLAG (found on the
 * test pod, 2026-12-14).
 *
 * lib/market.js list() asks governance with `requiresConsent: true` and
 * reads `context.consentGiven`, which defaults to false — so every listing
 * from a page that omits the flag is refused, and the refusal names
 * governance, not the missing field. Measured: the same call with
 * `context: { consentGiven: true }` created listing_2b55f994.
 *
 * M1 pins the flag in the args the panel sends. M2 pins the page copy that
 * says so in plain words. Both fail on the tree before this change.
 */

// the panel only renders when the door's tool list lands: the query is
// async in a real tab, so the pin hands the module a resolved one
vi.mock("../src/frame/conn", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/frame/conn")>();
  return {
    ...actual,
    useToolsQuery: () => ({
      isSuccess: true,
      data: {
        tools: [
          { name: "market_search", description: "browse" },
          { name: "market_list", description: "list" },
        ],
      },
    }),
  };
});

const { default: Market, listingArgs } = await import("../src/modules/market");
const { actions } = await import("../src/state");

describe("market listing consent", () => {
  it("M1: the args the panel sends carry context.consentGiven", () => {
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
    expect(html).toContain("Governance: listing not allowed");
    expect(html).toContain("consent is given");
  });
});
