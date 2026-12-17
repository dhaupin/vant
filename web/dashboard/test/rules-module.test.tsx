import { renderToString } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Rules page pins: rule shapes normalize without inventing fields, the
 * evaluate form builds small honest args and requires a JSON object context,
 * and only an operator seat sees the read and test controls.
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
    data: { tools: mock.tools.map((tool) => (typeof tool === "string" ? { name: tool } : tool)) },
    refetch: vi.fn(),
  }),
  NotConnected: ({ why }: { why: string }) => (
    <div>
      <p>Not connected</p>
      <p>{why}</p>
    </div>
  ),
}));

const {
  default: Rules,
  normalizeRules,
  readRulesVersion,
  buildEvaluateArgs,
  readEvaluateResult,
  ruleSummary,
  formatWhen,
} = await import("../src/modules/rules");

const TOOLS = ["rules_list", "rules_evaluate"];

beforeEach(() => {
  mock.tools = [...TOOLS];
  mock.doorOpen = true;
  mock.operatorSeat = true;
});

describe("rules shape helpers", () => {
  it("normalizes name lists, object lists, and name-keyed maps", () => {
    expect(normalizeRules(["deny-shell", "deny-exec"])).toEqual([
      { name: "deny-shell", detail: null },
      { name: "deny-exec", detail: null },
    ]);
    expect(
      normalizeRules({
        rules: [
          { name: "allow-read", reason: "known operation", custom: 1 },
          { id: "deny-write" },
          null,
          { name: "" },
        ],
        version: "0.8.6",
      }),
    ).toEqual([
      { name: "allow-read", detail: { name: "allow-read", reason: "known operation", custom: 1 } },
      { name: "deny-write", detail: { id: "deny-write" } },
    ]);
    expect(
      normalizeRules({ rules: { "deny-shell": { reason: "blocked" }, "deny-empty": null } }),
    ).toEqual([
      { name: "deny-shell", detail: { reason: "blocked" } },
      { name: "deny-empty", detail: null },
    ]);
    expect(normalizeRules({ result: { rules: ["wrapped"] } })).toEqual([
      { name: "wrapped", detail: null },
    ]);
    expect(normalizeRules({ error: "nope", code: "E_X" })).toBeNull();
    expect(normalizeRules(42)).toBeNull();
  });

  it("reads the rules version without inventing one", () => {
    expect(readRulesVersion({ rules: [], version: "0.8.6" })).toBe("0.8.6");
    expect(readRulesVersion({ result: { rules: [], version: 2 } })).toBe("2");
    expect(readRulesVersion({ rules: [] })).toBeNull();
  });

  it("builds evaluate args and rejects empty operations and bad JSON", () => {
    expect(buildEvaluateArgs(" read ", "")).toEqual({
      ok: true,
      args: { operation: "read" },
    });
    expect(buildEvaluateArgs("read", ' {"scope":"default"} ')).toEqual({
      ok: true,
      args: { operation: "read", context: { scope: "default" } },
    });
    expect(buildEvaluateArgs("  ", "")).toEqual({
      ok: false,
      error: "Enter an operation to test.",
    });
    const bad = buildEvaluateArgs("read", "{nope");
    expect(bad.ok).toBe(false);
    const array = buildEvaluateArgs("read", "[1,2]");
    expect(array.ok).toBe(false);
  });

  it("reads an evaluate answer and keeps an allow/deny verdict intact", () => {
    expect(
      readEvaluateResult({ result: { allowed: false, rule: "deny-shell", reason: "blocked" } }),
    ).toEqual({
      allowed: false,
      rule: "deny-shell",
      reason: "blocked",
      principal: null,
      raw: { allowed: false, rule: "deny-shell", reason: "blocked" },
    });
    expect(readEvaluateResult({ allowed: true, rule: null, reason: null, principal: "heir" })).toEqual(
      {
        allowed: true,
        rule: null,
        reason: null,
        principal: "heir",
        raw: { allowed: true, rule: null, reason: null, principal: "heir" },
      },
    );
    expect(readEvaluateResult({ rule: "x" })).toBeNull();
    expect(readEvaluateResult({ error: "nope" })).toBeNull();
  });

  it("summarizes only fields the pod sent", () => {
    expect(ruleSummary({ reason: "blocked", updated: 1700000000000 })).toContain("Reason: blocked");
    expect(ruleSummary({ reason: "blocked" })).toBe("Reason: blocked");
    expect(ruleSummary({})).toBeNull();
    expect(ruleSummary(null)).toBeNull();
    expect(formatWhen(0)).toBe("not reported");
    expect(formatWhen(1700000000000)).toContain("2023-11-14");
  });
});

describe("Rules page gate", () => {
  it("shows a plain admin notice to a guest seat", () => {
    mock.operatorSeat = false;
    const html = renderToString(<Rules />);
    expect(html).toContain("Viewing rules needs admin access");
    expect(html).not.toContain("Rules on this pod");
    expect(html).not.toContain("Check operation");
    expect(html).not.toContain("Refresh");
  });

  it("renders the read and test sections for an operator seat", () => {
    const html = renderToString(<Rules />);
    expect(html).toContain("Rules");
    expect(html).toContain("Rules on this pod");
    expect(html).toContain("Test an operation");
    expect(html).toContain("Check operation");
    expect(html).toContain("Changes stay on the pod host");
    expect(html).not.toContain("Viewing rules needs admin access");
  });

  it("hides rules when the rule tools are marked allowed:false", () => {
    mock.tools = [
      { name: "rules_list", allowed: false },
      { name: "rules_evaluate", allowed: false },
    ];
    const html = renderToString(<Rules />);
    expect(html).toContain("cannot use the pod");
    expect(html).not.toContain("Rules on this pod");
    expect(html).not.toContain("Test an operation");
  });
});
