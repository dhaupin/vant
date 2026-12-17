import { renderToString } from "react-dom/server";
import type { ReactNode } from "react";
import { describe, expect, it, vi } from "vitest";

/**
 * Onboarding pins (#connect walk):
 *   - the pod address is saved only after /health AND a usable /mcp/tools
 *     answer both pass; a non-OK or malformed tools answer is a failed check,
 *     never a green "connected with 0 actions" state;
 *   - the page renders the three honest steps and the board/route links.
 */

vi.mock("@tanstack/react-router", () => ({
  Link: ({ to, children }: { to: string; children?: ReactNode }) => <a href={to}>{children}</a>,
}));

const { default: Onboarding, readToolsCount } = await import("../src/modules/onboarding");
const { actions } = await import("../src/state");

const plain = (html: string) =>
  html
    .replace(/<!-- -->/g, "")
    .replace(/&#x27;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/&amp;/g, "&");

describe("onboarding /mcp/tools verdict", () => {
  it("counts tools only from an OK answer with an array", () => {
    expect(readToolsCount(true, { tools: [{ name: "a" }, { name: "b" }] })).toBe(2);
    expect(readToolsCount(true, { tools: [] })).toBe(0);
  });

  it("refuses a non-OK, empty, or malformed tools answer", () => {
    expect(readToolsCount(false, { tools: [{ name: "a" }] })).toBeNull();
    expect(readToolsCount(true, null)).toBeNull();
    expect(readToolsCount(true, { tools: "nope" })).toBeNull();
    expect(readToolsCount(true, {})).toBeNull();
    expect(readToolsCount(true, [])).toBeNull();
  });
});

describe("onboarding page", () => {
  it("renders the three connect steps and links without a saved pod", () => {
    actions.setPodEndpoint("");
    actions.setToken("local", null);
    const html = plain(renderToString(<Onboarding />));
    expect(html).toContain("Connect your Vant");
    expect(html).toContain("Start the MCP door and enter its address");
    expect(html).toContain("Add a guest token");
    expect(html).toContain("Open your board");
    expect(html).toContain("No guest token added yet.");
    expect(html).toContain("No pod address set.");
    expect(html).toContain('href="/"');
    expect(html).toContain('href="/chain"');
  });

  it("states when a guest token is kept in this tab only", () => {
    actions.setPodEndpoint("");
    actions.setToken("local", "vguest_test_token");
    const html = plain(renderToString(<Onboarding />));
    expect(html).toContain("A guest token is kept for this tab only.");
    actions.setToken("local", null);
  });
});
