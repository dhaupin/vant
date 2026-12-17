import { renderToString } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ApiError } from "../src/api";

const mock = vi.hoisted(() => ({ operatorSeat: true }));

vi.mock("../src/frame/conn", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/frame/conn")>();
  return {
    ...actual,
    useDoorOpen: () => true,
    useOperatorSeat: () => mock.operatorSeat,
    useToolsQuery: () => ({
      isSuccess: true,
      isPending: false,
      isError: false,
      error: null,
      data: {
        tools: [
          { name: "vant_audit_list", description: "Read the audit ledger", guestClass: "read" },
        ],
      },
      refetch: () => Promise.resolve(),
    }),
  };
});

const {
  ACTION_TRAIL_KEY,
  ACTION_TRAIL_LIMIT,
  appendActionTrail,
  classifyActionError,
  classifyActionResult,
  loadActionTrail,
  parseActionTrail,
  recordBrowserAction,
  saveActionTrail,
} = await import("../src/lib/action-trail");
const { ActionTrailPanel } = await import("../src/modules/audit/action-trail-panel");
const { default: Audit } = await import("../src/modules/audit");

const plain = (html: string) => html.replace(/<!-- -->/g, "");

function memoryStorage() {
  const data = new Map<string, string>();
  return {
    data,
    getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, value: string) => {
      data.set(key, value);
    },
  };
}

beforeEach(() => {
  mock.operatorSeat = true;
});

describe("dashboard action trail helpers", () => {
  it("records only tool, time, outcome, and code, newest first and capped", () => {
    const storage = memoryStorage();
    recordBrowserAction("vant_audit_list", true, null, 100, storage);
    recordBrowserAction("work_assign", false, "E_AGENT_ABSENT", 200, storage);
    expect(loadActionTrail(storage)).toEqual([
      { tool: "work_assign", at: 200, ok: false, code: "E_AGENT_ABSENT" },
      { tool: "vant_audit_list", at: 100, ok: true, code: null },
    ]);
    const stored = storage.data.get(ACTION_TRAIL_KEY) ?? "";
    expect(stored).toContain("work_assign");
    expect(stored).not.toContain("args");

    let entries = loadActionTrail(storage);
    for (let i = 0; i < ACTION_TRAIL_LIMIT + 5; i += 1) {
      entries = appendActionTrail(entries, { tool: `tool_${i}`, at: i, ok: true, code: null });
    }
    expect(entries).toHaveLength(ACTION_TRAIL_LIMIT);
    expect(entries[0].tool).toBe(`tool_${ACTION_TRAIL_LIMIT + 4}`);

    saveActionTrail([], storage);
    expect(loadActionTrail(storage)).toEqual([]);
  });

  it("drops malformed stored rows and survives missing storage", () => {
    expect(parseActionTrail("not json")).toEqual([]);
    expect(parseActionTrail("{}")).toEqual([]);
    expect(
      parseActionTrail(
        JSON.stringify([
          { tool: "ok_tool", at: 1, ok: true, code: null },
          { tool: "", at: 2, ok: true },
          { tool: "no_time", ok: false },
          { tool: "no_ok", at: 3 },
        ]),
      ),
    ).toEqual([{ tool: "ok_tool", at: 1, ok: true, code: null }]);
    expect(loadActionTrail(null)).toEqual([]);
    expect(recordBrowserAction("x", true, null, 1, null)).toEqual([]);
  });

  it("classifies returned refusals, thrown pod errors, and transport failures", () => {
    expect(classifyActionResult({ ok: true, workId: "work_1" })).toEqual({ ok: true, code: null });
    expect(classifyActionResult({ ok: false, code: "E_DENIED", error: "no" })).toEqual({
      ok: false,
      code: "E_DENIED",
    });
    expect(classifyActionResult({ error: "no" })).toEqual({ ok: false, code: null });
    expect(classifyActionError(new ApiError("no", "refused", 403, { code: "E_FORBIDDEN" }))).toEqual({
      ok: false,
      code: "E_FORBIDDEN",
    });
    expect(classifyActionError(new ApiError("offline", "network"))).toEqual({
      ok: false,
      code: "NETWORK",
    });
    expect(classifyActionError(new ApiError("bad shape", "shape"))).toEqual({
      ok: false,
      code: "SHAPE",
    });
    expect(classifyActionError(new ApiError("http", "refused", 503))).toEqual({
      ok: false,
      code: "HTTP_503",
    });
    expect(classifyActionError(new Error("boom"))).toEqual({ ok: false, code: "ERROR" });
  });
});

describe("dashboard action trail panel and Audit gate", () => {
  it("renders entries with outcome code and an honest empty state", () => {
    const populated = plain(
      renderToString(
        <ActionTrailPanel
          entries={[
            { tool: "work_assign", at: Date.parse("2026-12-16T10:00:00.000Z"), ok: false, code: "E_AGENT_ABSENT" },
            { tool: "vant_audit_list", at: Date.parse("2026-12-16T09:59:00.000Z"), ok: true, code: null },
          ]}
        />,
      ),
    );
    expect(populated).toContain('data-testid="dashboard-action-trail"');
    expect(populated).toContain("work_assign");
    expect(populated).toContain("E_AGENT_ABSENT");
    expect(populated).toContain("refused");
    expect(populated).toContain("ok");
    expect(populated).toContain("2026-12-16 10:00:00 UTC");
    expect(populated).toContain("Arguments and results are not kept.");

    const empty = plain(renderToString(<ActionTrailPanel entries={[]} />));
    expect(empty).toContain("No dashboard tool calls recorded in this browser yet.");
  });

  it("shows the trail to an operator and a permission gate to a guest", () => {
    const operator = plain(renderToString(<Audit />));
    expect(operator).toContain('data-testid="dashboard-action-trail"');
    expect(operator).toContain("Dashboard action trail");

    mock.operatorSeat = false;
    const guest = plain(renderToString(<Audit />));
    expect(guest).toContain('data-testid="dashboard-action-trail-gate"');
    expect(guest).toContain("Dashboard action trail needs an operator seat");
    expect(guest).not.toContain('data-testid="dashboard-action-trail"');
  });
});
