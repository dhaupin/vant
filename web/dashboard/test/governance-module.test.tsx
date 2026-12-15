import { renderToString } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

vi.mock("../src/frame/conn", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/frame/conn")>();
  return {
    ...actual,
    useDoorOpen: () => true,
    useToolsQuery: () => ({
      isPending: false,
      isError: false,
      isSuccess: true,
      refetch: vi.fn(),
      data: {
        tools: [
          { name: "governance_stats", description: "Get governance statistics" },
          { name: "governance_history", description: "Get governance history" },
        ],
      },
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

const {
  default: Governance,
  normalizeStats,
  normalizeHistory,
  allowShareText,
} = await import("../src/modules/governance");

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

  it("renders the page shell and ties to related modules", () => {
    const html = renderToString(<Governance />);
    expect(html).toContain("Governance");
    expect(html).toContain("Recent decisions");
    expect(html).toContain('href="/organizations"');
    expect(html).toContain('href="/consensus"');
    expect(html).toContain('href="/audit"');
  });
});
