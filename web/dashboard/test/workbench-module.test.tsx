import { renderToString } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ApiError } from "../src/api";
import type { PodAuditEntry } from "../src/modules/audit";
import type { BoardEvent } from "../src/frame/events";

/**
 * Workbench pins (prd-web.md C5):
 *   - task trees are built from work:assigned / work:refused audit rows only;
 *   - per-task agent seats join the real agent_list roster;
 *   - live events come from the shared fanout; branch/diff/sync cards report
 *     real pod answers and PR/review gaps stay explicit;
 *   - operator seats can read branch/sync tools and assign work with review;
 *   - non-operator guests see read-class audit/agent/sync data, while
 *     non-read-class branch reads and work_assign show the operator gate;
 *   - missing guestClass fails closed and refused tools stay visible.
 */

const mock = vi.hoisted(() => ({
  doorOpen: true,
  operatorSeat: true,
  error: null as unknown,
  tools: [] as Array<{ name: string; guestClass?: string; allowed?: boolean }>,
}));

vi.mock("../src/frame/conn", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/frame/conn")>();
  return {
    ...actual,
    useDoorOpen: () => mock.doorOpen,
    useOperatorSeat: () => mock.operatorSeat,
    useToolsQuery: () =>
      mock.error
        ? {
            isSuccess: false,
            isPending: false,
            isError: true,
            isFetching: false,
            error: mock.error,
            data: undefined,
            refetch: vi.fn(),
          }
        : {
            isSuccess: true,
            isPending: false,
            isError: false,
            isFetching: false,
            data: { tools: mock.tools },
            refetch: vi.fn(),
          },
  };
});

vi.mock("../src/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/api")>();
  return { ...actual, exec: vi.fn() };
});

const {
  default: Workbench,
  WorkbenchBody,
  TaskTree,
  AgentSeatsPanel,
  DeliveryLoop,
  LiveSessionStream,
  describeDiffCard,
} = await import("../src/modules/workbench");
const {
  toolAccess,
  normalizeWorkTasks,
  taskAgentSeat,
  agentSeatSummaries,
  parseBranchList,
  parseDirty,
  parseChangedBrains,
  parseSyncStatus,
  readToolState,
  workbenchEvents,
  workRefusalText,
  eventSummary,
  eventMatchesTask,
} = await import("../src/modules/workbench/model");

const plain = (html: string) =>
  html
    .replace(/<!-- -->/g, "")
    .replace(/&#x27;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/&amp;/g, "&");

const ALL_TOOLS = [
  { name: "vant_audit_list", guestClass: "read", allowed: true },
  { name: "agent_list", guestClass: "read", allowed: true },
  { name: "vant_list_branches", guestClass: "write", allowed: true },
  { name: "vant_branch_is_dirty", guestClass: "write", allowed: true },
  { name: "vant_branch_changed_brains", guestClass: "write", allowed: true },
  { name: "vant_sync_status", guestClass: "read", allowed: true },
  { name: "work_assign", guestClass: "write", allowed: true },
];

const ROSTER = [
  { agentId: "agent_a", name: "nova", role: "builder", state: "idle", mcp: false },
  { agentId: "agent_b", name: "atlas", role: "reviewer", state: "idle", mcp: false },
];

function entry(
  action: string,
  data: unknown,
  at: string,
  seq: number,
  hash = `h${seq}`,
): PodAuditEntry {
  return {
    at: Date.parse(at),
    timestamp: at,
    action,
    data,
    seq,
    hash,
  };
}

const ENTRIES: PodAuditEntry[] = [
  entry(
    "agent:delegate",
    { workId: "work_1", agentId: "agent_a", operation: "work_assign" },
    "2026-12-16T09:59:00.000Z",
    9,
  ),
  entry(
    "work:assigned",
    {
      workId: "work_1",
      agentId: "agent_a",
      agentName: "nova",
      task: "Ship the dashboard workbench",
    },
    "2026-12-16T10:00:00.000Z",
    10,
  ),
  entry(
    "work:refused",
    {
      workId: "work_2",
      agentId: "agent_missing",
      code: "E_AGENT_ABSENT",
      task: "Fix the missing agent",
    },
    "2026-12-16T10:05:00.000Z",
    11,
  ),
  entry(
    "work:refused",
    {
      workId: "work_2",
      agentId: "agent_missing",
      code: "E_AGENT_ABSENT",
      task: "Fix the missing agent",
    },
    "2026-12-16T10:06:00.000Z",
    12,
  ),
  entry("work:assigned", { task: "no work id here" }, "2026-12-16T10:07:00.000Z", 13),
  entry("market:trade", { id: "trade_1" }, "2026-12-16T10:08:00.000Z", 14),
];

const EVENTS: BoardEvent[] = [
  { family: "task", at: Date.parse("2026-12-16T10:01:00.000Z"), raw: { tapType: "task:assigned", workId: "work_1", agentId: "agent_a" } },
  { family: "agent", at: Date.parse("2026-12-16T10:02:00.000Z"), raw: { tapType: "agent:spawned", agentId: "agent_a", name: "nova" } },
  { family: "market", at: Date.parse("2026-12-16T10:03:00.000Z"), raw: { tapType: "market:trade" } },
];

beforeEach(() => {
  mock.doorOpen = true;
  mock.operatorSeat = true;
  mock.error = null;
  mock.tools = ALL_TOOLS.map((tool) => ({ ...tool }));
});

describe("workbench model helpers", () => {
  it("applies the same operator/guest gate and fails closed on missing guestClass", () => {
    const tools = [
      { name: "vant_audit_list", guestClass: "read" },
      { name: "vant_sync_status", guestClass: "read" },
      { name: "work_assign", guestClass: "write" },
      { name: "vant_list_branches", guestClass: "write" },
      { name: "missing_class" },
      { name: "refused_read", guestClass: "read", allowed: false },
    ];
    expect(toolAccess(tools, "vant_audit_list", false)).toBe("usable");
    expect(toolAccess(tools, "vant_sync_status", false)).toBe("usable");
    expect(toolAccess(tools, "work_assign", false)).toBe("locked");
    expect(toolAccess(tools, "work_assign", true)).toBe("usable");
    expect(toolAccess(tools, "vant_list_branches", false)).toBe("locked");
    expect(toolAccess(tools, "vant_list_branches", true)).toBe("usable");
    expect(toolAccess(tools, "missing_class", false)).toBe("locked");
    expect(toolAccess(tools, "missing_class", true)).toBe("usable");
    expect(toolAccess(tools, "refused_read", false)).toBe("refused");
    expect(toolAccess(tools, "not_there", true)).toBe("absent");
  });

  it("builds task trees from real work audit rows and joins agent seats", () => {
    const tasks = normalizeWorkTasks(ENTRIES);
    expect(tasks.map((task) => task.workId)).toEqual(["work_2", "work_1"]);

    const refused = tasks[0];
    expect(refused).toMatchObject({
      status: "refused",
      code: "E_AGENT_ABSENT",
      task: "Fix the missing agent",
      agentId: "agent_missing",
      seq: 12,
    });
    expect(refused.refusals).toHaveLength(2);

    const assigned = tasks[1];
    expect(assigned).toMatchObject({
      status: "assigned",
      task: "Ship the dashboard workbench",
      agentName: "nova",
      seq: 10,
    });
    expect(assigned.entries.map((row) => row.action)).toEqual(["work:assigned", "agent:delegate"]);
    expect(assigned.refusals).toHaveLength(0);

    expect(taskAgentSeat(assigned, ROSTER)).toEqual({
      agentId: "agent_a",
      label: "nova",
      role: "builder",
      state: "idle",
      inRoster: true,
    });
    expect(taskAgentSeat(refused, ROSTER)).toEqual({
      agentId: "agent_missing",
      label: "agent_missing",
      role: null,
      state: null,
      inRoster: false,
    });
    expect(agentSeatSummaries(tasks, ROSTER)).toEqual([
      { agentId: "agent_a", name: "nova", role: "builder", state: "idle", taskCount: 1 },
      { agentId: "agent_b", name: "atlas", role: "reviewer", state: "idle", taskCount: 0 },
    ]);
  });

  it("parses branch, diff, and sync answers without inventing missing fields", () => {
    expect(parseBranchList({ branches: [" main ", "agent/nova", ""] })).toEqual(["main", "agent/nova"]);
    expect(parseBranchList({ branches: "main" })).toBeNull();
    expect(parseBranchList(["main"])).toEqual(["main"]);

    expect(parseDirty({ dirty: true })).toBe(true);
    expect(parseDirty({ dirty: false })).toBe(false);
    expect(parseDirty({})).toBeNull();

    expect(parseChangedBrains({ brains: ["learnings/a", 2, "learnings/b"] })).toEqual([
      "learnings/a",
      "learnings/b",
    ]);
    expect(parseChangedBrains({ brains: null })).toBeNull();

    expect(parseSyncStatus({ enabled: true, providers: 0 })).toEqual({ enabled: true, providerCount: 0 });
    expect(parseSyncStatus({ enabled: false, providers: 2 })).toEqual({ enabled: false, providerCount: 2 });
    expect(parseSyncStatus({ providers: 3 })).toEqual({ enabled: null, providerCount: 3 });
    expect(parseSyncStatus({ providers: { github: { connected: true }, s3: { connected: false } }, lastSync: null, errors: [] })).toEqual({
      enabled: null,
      providerCount: 2,
    });
    expect(parseSyncStatus({ providers: { github: { connected: true } } })).toEqual({
      enabled: null,
      providerCount: 1,
    });
    expect(parseSyncStatus({ providers: {} })).toEqual({ enabled: null, providerCount: 0 });
    expect(parseSyncStatus({ providers: [] })).toBeNull();
    expect(parseSyncStatus({ providers: "github" })).toBeNull();
  });

  it("filters live workbench events and matches tasks only by reported ids", () => {
    const tasks = normalizeWorkTasks(ENTRIES);
    const live = workbenchEvents(EVENTS);
    expect(live.map((event) => event.family)).toEqual(["agent", "task"]);
    expect(eventSummary(live[0].raw)).toContain("agent:spawned");
    expect(eventSummary(live[0].raw)).toContain("agentId=agent_a");
    expect(eventMatchesTask(live[0], tasks[1])).toBe(false);
    expect(eventMatchesTask(live[1], tasks[1])).toBe(true);
    expect(eventMatchesTask(live[0], tasks[0])).toBe(false);
    const byTaskId: BoardEvent = {
      family: "task",
      at: Date.parse("2026-12-16T10:04:00.000Z"),
      raw: { tapType: "task:progress", taskId: "work_2" },
    };
    expect(eventMatchesTask(byTaskId, tasks[0])).toBe(true);
    expect(eventMatchesTask(byTaskId, tasks[1])).toBe(false);
    expect(workbenchEvents([])).toEqual([]);
  });

  it("summarizes diff card state honestly for operator and guest seats", () => {
    const populated = describeDiffCard({ s: "ok", data: true }, { s: "ok", data: ["learnings/a"] });
    expect(populated).toContain("Working tree: dirty.");
    expect(populated).toContain("Changed brain files: learnings/a.");
    const locked = describeDiffCard({ s: "locked" }, { s: "refused" });
    expect(locked).toContain("needs an operator seat");
    expect(locked).toContain("refused for this seat");
    expect(locked).not.toContain("learnings/");
  });
});

describe("workbench async tool-read states", () => {
  const parseRows = (raw: unknown) => (Array.isArray(raw) ? raw : null);

  it("returns ok for a usable read and parses the pod answer", async () => {
    const run = vi.fn(async () => ["main", "agent/nova"]);
    await expect(readToolState("vant_list_branches", "usable", run, parseRows)).resolves.toEqual({
      s: "ok",
      data: ["main", "agent/nova"],
    });
    expect(run).toHaveBeenCalledTimes(1);
  });

  it("turns a returned refusal into a down state with its typed code", async () => {
    const state = await readToolState(
      "vant_sync_status",
      "usable",
      async () => ({ ok: false, code: "E_GUEST_ADMIN", error: "operator seat required" }),
      () => ({}),
    );
    expect(state.s).toBe("down");
    if (state.s !== "down") throw new Error("expected down");
    expect(state.err.kind).toBe("refused");
    expect(state.err.code).toBe("E_GUEST_ADMIN");
    expect(state.err.message).toContain("E_GUEST_ADMIN: operator seat required");
  });

  it("names the tool when the pod sends an unexpected shape", async () => {
    const state = await readToolState(
      "vant_branch_changed_brains",
      "usable",
      async () => ({ brains: "not-an-array" }),
      parseRows,
    );
    expect(state.s).toBe("down");
    if (state.s !== "down") throw new Error("expected down");
    expect(state.err.kind).toBe("shape");
    expect(state.err.message).toBe(
      "The pod sent vant_branch_changed_brains data in an unexpected shape.",
    );
  });

  it("keeps thrown typed and network errors as down states", async () => {
    const refused = await readToolState(
      "vant_branch_is_dirty",
      "usable",
      async () => {
        throw new ApiError("The pod refused this request: E_OPERATOR_TOOL_DENIED", "refused", 403, {
          code: "E_OPERATOR_TOOL_DENIED",
        });
      },
      () => true,
    );
    expect(refused.s).toBe("down");
    if (refused.s !== "down") throw new Error("expected down");
    expect(refused.err.kind).toBe("refused");
    expect(refused.err.code).toBe("E_OPERATOR_TOOL_DENIED");

    const offline = await readToolState(
      "agent_list",
      "usable",
      async () => {
        throw new Error("the pod did not answer");
      },
      parseRows,
    );
    expect(offline.s).toBe("down");
    if (offline.s !== "down") throw new Error("expected down");
    expect(offline.err.kind).toBe("network");
    expect(offline.err.message).toBe("the pod did not answer");
  });

  it("never calls the pod for locked, refused, or absent tools", async () => {
    for (const access of ["locked", "refused", "absent"] as const) {
      const run = vi.fn(async () => []);
      await expect(readToolState("work_assign", access, run, parseRows)).resolves.toEqual({ s: access });
      expect(run).not.toHaveBeenCalled();
    }
  });

  it("shows loading states before effects run on the server", () => {
    const html = plain(renderToString(<Workbench />));
    expect(html).toContain('data-testid="workbench-tasks-loading"');
    expect(html).toContain("Reading work tasks from the pod audit ledger…");
    expect(html).toContain('data-testid="workbench-roster-loading"');
    expect(html).toContain('data-testid="workbench-branch-loading"');
    expect(html).toContain('data-testid="workbench-dirty-loading"');
    expect(html).toContain('data-testid="workbench-brains-loading"');
    expect(html).toContain('data-testid="workbench-sync-loading"');
  });
});

describe("workbench rendering and gates", () => {
  it("renders the operator workbench with review-first assignment and explicit PR gap", () => {
    const html = plain(renderToString(<Workbench />));
    expect(html).toContain("Workbench");
    expect(html).toContain("Task tree");
    expect(html).toContain("Live session stream");
    expect(html).toContain("Delivery loop");
    expect(html).toContain("Pull request");
    expect(html).toContain("Unavailable: this pod does not expose a pull request tool.");
    expect(html).toContain("Operator seat bound. Writes in this workbench ask for review and confirm.");
    expect(html).toContain('data-testid="workbench-seat"');
    expect(html).toContain("Operator seat");
    expect(html).toContain("Review work order");
    expect(html).not.toContain("Confirm and assign work");
    expect(html).not.toContain('data-testid="workbench-operator-gate"');
  });

  it("gives a guest read-class data and gates branch reads and assignment", () => {
    mock.operatorSeat = false;
    const html = plain(renderToString(<Workbench />));
    expect(html).toContain("Guest seat");
    expect(html).toContain('data-testid="workbench-operator-gate"');
    expect(html).toContain("Assigning work needs an operator seat");
    expect(html).not.toContain("Review work order");
    expect(html).not.toContain('data-testid="workbench-tasks-locked"');
    expect(html).toContain('data-testid="workbench-branch-gate"');
    expect(html).toContain("Needs an operator seat. vant_list_branches is not a read-class guest action.");
    expect(html).toContain('data-testid="workbench-dirty-gate"');
    expect(html).toContain("Guest seat. Write actions are gated behind an operator seat.");
  });

  it("keeps work assignment gated for a guest even if the label is misclassified read", () => {
    mock.operatorSeat = false;
    mock.tools = [{ name: "work_assign", guestClass: "read", allowed: true }];
    const html = plain(renderToString(<WorkbenchBody tools={mock.tools} />));
    expect(html).toContain('data-testid="workbench-operator-gate"');
    expect(html).not.toContain("Review work order");
  });

  it("fails closed when guestClass is missing for a non-operator guest", () => {
    mock.operatorSeat = false;
    mock.tools = [
      { name: "vant_audit_list", guestClass: "read" },
      { name: "agent_list" },
      { name: "work_assign", guestClass: "write" },
    ];
    const html = plain(renderToString(<Workbench />));
    expect(html).toContain('data-testid="workbench-roster-locked"');
    expect(html).toContain("agent_list needs an operator seat");
    expect(html).toContain("This tool is not available to guests as a read action.");
    expect(html).not.toContain("write-class");
    expect(html).not.toContain("No agents reported by agent_list.");
  });

  it("shows refusal notices when the pod refuses workbench tools", () => {
    mock.tools = ALL_TOOLS.map((tool) =>
      ["vant_audit_list", "vant_list_branches", "vant_sync_status"].includes(tool.name)
        ? { ...tool, allowed: false }
        : tool,
    );
    const html = plain(renderToString(<Workbench />));
    expect(html).toContain('data-testid="workbench-tasks-refused"');
    expect(html).toContain("vant_audit_list is refused for this seat");
    expect(html).toContain('data-testid="workbench-branch-refused"');
    expect(html).toContain("The pod refuses vant_list_branches for this seat.");
    expect(html).toContain('data-testid="workbench-sync-refused"');
    expect(html).not.toContain("This pod does not offer vant_audit_list.");
  });

  it("shows a tools-query error instead of loading forever", () => {
    mock.error = new ApiError("unreachable", "network");
    const html = plain(renderToString(<Workbench />));
    expect(html).toContain('data-testid="workbench-tools-error"');
    expect(html).toContain("The dashboard cannot reach the pod");
    expect(html).not.toContain("data-skeleton");
  });

  it("renders a populated task tree and honest artifact cards", () => {
    const tasks = normalizeWorkTasks(ENTRIES);
    const html = plain(
      renderToString(
        <TaskTree
          tasks={tasks}
          roster={ROSTER}
          selectedId="work_1"
          onSelect={() => undefined}
          events={EVENTS}
          fanStatus="live"
          diffSummary="Working tree: dirty. Changed brain files: learnings/a."
        />,
      ),
    );
    expect(html).toContain("Ship the dashboard workbench");
    expect(html).toContain("Fix the missing agent");
    expect(html).toContain("work_1");
    expect(html).toContain("nova");
    expect(html).toContain("builder");
    expect(html).toContain("idle");
    expect(html).toContain('data-testid="workbench-run-log"');
    expect(html).toContain("agent:delegate");
    expect(html).toContain("No refusal record for this task in the returned ledger window.");
    expect(html).toContain("Live session events for this task");
    expect(html).toContain("task:assigned");
    expect(html).toContain('data-testid="workbench-diff-card"');
    expect(html).toContain("Working tree: dirty. Changed brain files: learnings/a.");
    expect(html).toContain('data-testid="workbench-pr-card"');
    expect(html).toContain("No pull request reported.");
    expect(html).not.toMatch(/PR #\d+/);

    const refused = plain(
      renderToString(
        <TaskTree
          tasks={tasks}
          roster={ROSTER}
          selectedId="work_2"
          onSelect={() => undefined}
          events={EVENTS}
          fanStatus="live"
          diffSummary="Working tree: clean. Changed brain files: none reported."
        />,
      ),
    );
    expect(refused).toContain("The agent is not in the pod's roster.");
    expect(workRefusalText("E_DELEGATE_REFUSED")).toBe("The pod refused this assignment.");
    expect(workRefusalText("E_UNKNOWN")).toBe("The pod refused this task.");
    expect(refused).toContain("Refusal log");
    expect(refused).toContain("The pod's current roster does not list this agent.");
  });

  it("renders empty task, roster, stream, and error states", () => {
    const emptyTree = plain(
      renderToString(
        <TaskTree
          tasks={[]}
          roster={[]}
          selectedId={null}
          onSelect={() => undefined}
          events={[]}
          fanStatus="idle"
          diffSummary="Working tree: clean."
        />,
      ),
    );
    expect(emptyTree).toContain("No work tasks reported");
    expect(emptyTree).toContain("Nothing is invented");

    const lockedRoster = plain(
      renderToString(
        <AgentSeatsPanel rosterState={{ s: "locked" }} tasks={[]} onRetry={() => undefined} />,
      ),
    );
    expect(lockedRoster).toContain("agent_list needs an operator seat");

    const emptyStream = plain(renderToString(<LiveSessionStream events={[]} status="down" />));
    expect(emptyStream).toContain("The stream is down");
    const populatedStream = plain(renderToString(<LiveSessionStream events={workbenchEvents(EVENTS)} status="live" />));
    expect(populatedStream).toContain("workbench-live-list");
    expect(populatedStream).toContain("agent:spawned");
  });

  it("renders populated delivery loop cards and their empty forms", () => {
    const tasks = normalizeWorkTasks(ENTRIES);
    const html = plain(
      renderToString(
        <DeliveryLoop
          selected={tasks[1]}
          taskCount={tasks.length}
          branchState={{ s: "ok", data: ["main", "agent/nova"] }}
          dirtyState={{ s: "ok", data: true }}
          brainsState={{ s: "ok", data: ["learnings/a"] }}
          syncState={{ s: "ok", data: { enabled: true, providerCount: 2 } }}
          operatorSeat
          onRetry={() => undefined}
        />,
      ),
    );
    expect(html).toContain("Ship the dashboard workbench");
    expect(html).toContain("main");
    expect(html).toContain("agent/nova");
    expect(html).toContain("Working tree: dirty.");
    expect(html).toContain("learnings/a");
    expect(html).toContain("Sync enabled.");
    expect(html).toContain("Provider count: 2.");
    expect(html).toContain("provider names and connection details");
    expect(html).toContain("Unavailable: this pod does not expose a pull request tool.");
    expect(html).toContain("Operator seat bound. Writes in this workbench ask for review and confirm.");

    const empty = plain(
      renderToString(
        <DeliveryLoop
          selected={null}
          taskCount={0}
          branchState={{ s: "ok", data: [] }}
          dirtyState={{ s: "ok", data: false }}
          brainsState={{ s: "ok", data: [] }}
          syncState={{ s: "ok", data: { enabled: true, providerCount: 0 } }}
          operatorSeat={false}
          onRetry={() => undefined}
        />,
      ),
    );
    expect(empty).toContain("No work task reported by the pod's audit ledger yet.");
    expect(empty).toContain("No brain branches reported.");
    expect(empty).toContain("Working tree: clean.");
    expect(empty).toContain("No changed brain files reported.");
    expect(empty).toContain("No sync providers configured on this pod.");
    expect(empty).toContain("Guest seat. Write actions are gated behind an operator seat.");

  });

  it("renders the real sync object answer as a provider count without provider names", () => {
    const html = plain(
      renderToString(
        <DeliveryLoop
          selected={null}
          taskCount={0}
          branchState={{ s: "ok", data: [] }}
          dirtyState={{ s: "ok", data: false }}
          brainsState={{ s: "ok", data: [] }}
          syncState={{ s: "ok", data: { enabled: null, providerCount: 2 } }}
          operatorSeat
          onRetry={() => undefined}
        />,
      ),
    );
    expect(html).toContain("Provider count: 2.");
    expect(html).not.toContain("Sync enabled.");
  });
});
