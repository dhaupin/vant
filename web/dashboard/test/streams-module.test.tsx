import { renderToString } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Streams module pins: the operator-seat gate, the real stream_stats map,
 * stream name/list/info/peek shapes, and the plain task/time helpers.
 */

const mock = vi.hoisted(() => ({
  doorOpen: true,
  operatorSeat: true,
  tools: ["stream_stats", "stream_list", "stream_info", "stream_peek"] as Array<
    string | { name: string; allowed?: boolean }
  >,
}));

vi.mock("../src/frame/conn", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/frame/conn")>();
  return {
    ...actual,
    useDoorOpen: () => mock.doorOpen,
    useOperatorSeat: () => mock.operatorSeat,
    useToolsQuery: () => ({
      isSuccess: true,
      isPending: false,
      isError: false,
      error: null,
      data: { tools: mock.tools.map((tool) => (typeof tool === "string" ? { name: tool } : tool)) },
      refetch: () => Promise.resolve(),
    }),
  };
});

vi.mock("../src/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/api")>();
  return { ...actual, exec: vi.fn() };
});

const api = await import("../src/api");

const {
  default: Streams,
  StreamActionPanel,
  STREAM_ACTIONS,
  buildStreamAction,
  formatWhen,
  parseJsonObject,
  runStreamAction,
  streamResultView,
  readPeek,
  readStreamInfo,
  readStreamNames,
  readStreamStats,
  readWorkItems,
  taskSummary,
} = await import("../src/modules/streams");

const ALL_STREAM_TOOLS = [
  "stream_stats",
  "stream_list",
  "stream_info",
  "stream_peek",
  "stream_create",
  "stream_enqueue",
  "stream_poll",
  "stream_lease",
  "stream_complete",
  "stream_fail",
  "stream_release",
  "stream_delete",
  "stream_watch",
];

const plain = (html: string) => html.replace(/<!-- -->/g, "");

beforeEach(() => {
  mock.doorOpen = true;
  mock.operatorSeat = true;
  mock.tools = ["stream_stats", "stream_list", "stream_info", "stream_peek"];
});

describe("streams page gate", () => {
  it("shows a plain admin notice for a guest seat", () => {
    mock.operatorSeat = false;
    const html = plain(renderToString(<Streams />));
    expect(html).toContain("Streams");
    expect(html).toContain("Reading work queues needs admin access");
    expect(html).not.toContain("Queues");
    expect(html).not.toContain("Refresh");
    expect(html).not.toContain("Inspect stream");
  });

  it("renders the read-only queue view for an operator seat", () => {
    const html = plain(renderToString(<Streams />));
    expect(html).toContain("Streams");
    expect(html).toContain("Queues");
    expect(html).toContain("Refresh");
    expect(html).toContain("Inspect a queue");
    expect(html).not.toContain("Reading work queues needs admin access");
  });

  it("shows Not connected when no pod seat is open", () => {
    mock.doorOpen = false;
    const html = plain(renderToString(<Streams />));
    expect(html).toContain("Not connected");
    expect(html).not.toContain("Queues");
  });

  it("hides read panels whose tools are marked allowed:false", () => {
    mock.tools = [
      { name: "stream_stats", allowed: false },
      { name: "stream_list", allowed: false },
      { name: "stream_create", allowed: false },
    ];
    const html = plain(renderToString(<Streams />));
    expect(html).toContain("cannot read work queues");
    expect(html).not.toContain("Queues");
    expect(html).not.toContain("Queue actions");
  });
});

describe("stream shape helpers", () => {
  it("reads the real stats map and skips malformed rows", () => {
    const stats = readStreamStats({
      streams: {
        alpha: { total: 4, pending: 2, working: 1, completed: 1, failed: 0 },
        broken: "not a row",
      },
      leases: 2,
      watchers: 1,
    });
    expect(stats).toEqual({
      streams: {
        alpha: { total: 4, pending: 2, working: 1, completed: 1, failed: 0 },
      },
      leases: 2,
      watchers: 1,
    });
    expect(readStreamStats({ result: { streams: {} } })).toEqual({
      streams: {},
      leases: null,
      watchers: null,
    });
    expect(readStreamStats({ streams: [] })).toBeNull();
    expect(readStreamStats(null)).toBeNull();
  });

  it("reads stream names from a list or a streams object", () => {
    expect(readStreamNames(["alpha", "alpha", " beta "])).toEqual(["alpha", "beta"]);
    expect(readStreamNames({ streams: ["gamma"] })).toEqual(["gamma"]);
    expect(readStreamNames({ nope: true })).toEqual([]);
  });

  it("reads info counts and keeps the requested name as a fallback", () => {
    expect(
      readStreamInfo(
        { stream: "alpha", total: 3, pending: 1, working: 1, completed: 1, failed: 0 },
        "fallback",
      ),
    ).toEqual({ stream: "alpha", total: 3, pending: 1, working: 1, completed: 1, failed: 0 });
    expect(readStreamInfo({ total: 0 }, "fallback")).toEqual({
      stream: "fallback",
      total: 0,
      pending: 0,
      working: 0,
      completed: 0,
      failed: 0,
    });
    expect(readStreamInfo(null)).toBeNull();
  });

  it("reads work rows and the next pending item", () => {
    const rows = readWorkItems([
      {
        id: "w1",
        stream: "alpha",
        status: "pending",
        task: { title: "Check the queue" },
        created: 1700000000000,
      },
    ]);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      id: "w1",
      stream: "alpha",
      status: "pending",
      task: { title: "Check the queue" },
    });
    expect(readWorkItems({ items: rows })).toHaveLength(1);
    expect(readWorkItems("not a list")).toEqual([]);
    expect(readPeek({ id: "w1", status: "pending" })?.id).toBe("w1");
    expect(readPeek(null)).toBeNull();
  });

  it("writes plain task and time lines", () => {
    expect(taskSummary({ title: "Check the queue" })).toBe("Check the queue");
    expect(taskSummary("plain task")).toBe("plain task");
    expect(taskSummary(null)).toBe("No task text");
    expect(formatWhen(0)).toBe("unknown");
    expect(formatWhen(1700000000000)).toContain("UTC");
  });
});

describe("stream action helpers", () => {
  it("parses required JSON objects and refuses blank, invalid, or non-object values", () => {
    expect(parseJsonObject("", "Task")).toEqual({
      ok: false,
      error: "Enter Task as a JSON object.",
    });
    expect(parseJsonObject("{bad", "Task").ok).toBe(false);
    expect(parseJsonObject("[1]", "Task")).toEqual({
      ok: false,
      error: "Task must be a JSON object.",
    });
    expect(parseJsonObject("null", "Task").ok).toBe(false);
    expect(parseJsonObject('{"title":"x"}', "Task")).toEqual({
      ok: true,
      value: { title: "x" },
    });
  });

  it("builds the exact args for every queue action", () => {
    expect(buildStreamAction("create", { stream: " alpha " })).toEqual({
      ok: true,
      tool: "stream_create",
      args: { stream: "alpha" },
    });
    expect(
      buildStreamAction("enqueue", { stream: "alpha", taskText: '{"title":"x"}' }),
    ).toEqual({
      ok: true,
      tool: "stream_enqueue",
      args: { stream: "alpha", task: { title: "x" } },
    });
    expect(buildStreamAction("poll", { stream: "alpha" })).toEqual({
      ok: true,
      tool: "stream_poll",
      args: { stream: "alpha" },
    });
    expect(
      buildStreamAction("lease", { workId: "w1", agentId: "a1", ttlText: "60000" }),
    ).toEqual({
      ok: true,
      tool: "stream_lease",
      args: { workId: "w1", agentId: "a1", ttl: 60000 },
    });
    expect(buildStreamAction("lease", { workId: "w1", agentId: "a1" })).toEqual({
      ok: true,
      tool: "stream_lease",
      args: { workId: "w1", agentId: "a1" },
    });
    expect(
      buildStreamAction("complete", { workId: "w1", resultText: '{"ok":true}' }),
    ).toEqual({
      ok: true,
      tool: "stream_complete",
      args: { id: "w1", result: { ok: true } },
    });
    expect(buildStreamAction("fail", { workId: "w1", error: "boom" })).toEqual({
      ok: true,
      tool: "stream_fail",
      args: { id: "w1", error: "boom" },
    });
    expect(buildStreamAction("release", { workId: "w1" })).toEqual({
      ok: true,
      tool: "stream_release",
      args: { workId: "w1" },
    });
    expect(buildStreamAction("delete", { stream: "alpha" })).toEqual({
      ok: true,
      tool: "stream_delete",
      args: { stream: "alpha" },
    });
    expect(buildStreamAction("watch", {})).toEqual({
      ok: true,
      tool: "stream_watch",
      args: {},
    });
    expect(buildStreamAction("watch", { event: "work:assigned" })).toEqual({
      ok: true,
      tool: "stream_watch",
      args: { event: "work:assigned" },
    });
  });

  it("refuses missing fields and bad JSON before the wire", () => {
    expect(buildStreamAction("create", {})).toEqual({
      ok: false,
      error: "Enter a queue name.",
    });
    expect(buildStreamAction("enqueue", { stream: "alpha", taskText: "{bad" }).ok).toBe(false);
    expect(
      buildStreamAction("lease", { workId: "w1", agentId: "a1", ttlText: "10" }).ok,
    ).toBe(false);
    expect(buildStreamAction("lease", { workId: "w1" }).ok).toBe(false);
    expect(buildStreamAction("complete", { workId: "w1", resultText: "[]" }).ok).toBe(false);
    expect(buildStreamAction("fail", { workId: "w1" })).toEqual({
      ok: false,
      error: "Enter the failure message.",
    });
    expect(buildStreamAction("release", {})).toEqual({
      ok: false,
      error: "Enter a work item ID.",
    });
    expect(buildStreamAction("delete", {})).toEqual({
      ok: false,
      error: "Enter a queue name.",
    });
  });

  it("keeps a successful fail as success and turns empty poll/lease answers into plain text", () => {
    const failed = streamResultView("fail", {
      id: "w1",
      status: "failed",
      error: "probe-failure",
      persisted: true,
    });
    expect(failed.bad).toBe(false);
    expect(failed.text).toContain("probe-failure");
    expect(streamResultView("poll", null)).toEqual({ text: "No work is waiting.", bad: false });
    expect(streamResultView("lease", undefined)).toEqual({
      text: "Lease accepted. The pod returned no details.",
      bad: false,
    });
    expect(streamResultView("create", { code: "E_DENIED", error: "no" })).toMatchObject({ bad: true });
  });

  it("runs stream_fail through exec and keeps a successful failure as success", async () => {
    vi.mocked(api.exec).mockReset();
    vi.mocked(api.exec).mockResolvedValueOnce({
      id: "w1",
      status: "failed",
      error: "probe-failure",
      persisted: true,
    });
    const out = await runStreamAction("fail", { workId: "w1", error: "probe-failure" });
    expect(api.exec).toHaveBeenCalledWith("stream_fail", { id: "w1", error: "probe-failure" });
    expect(out.bad).toBe(false);
    expect(out.text).toContain("probe-failure");
  });

  it("runs lease and poll through exec and turns empty answers into plain text", async () => {
    vi.mocked(api.exec).mockReset();
    vi.mocked(api.exec).mockResolvedValueOnce(undefined);
    const lease = await runStreamAction("lease", { workId: "w1", agentId: "a1" });
    expect(api.exec).toHaveBeenCalledWith("stream_lease", { workId: "w1", agentId: "a1" });
    expect(lease).toEqual({ text: "Lease accepted. The pod returned no details.", bad: false });

    vi.mocked(api.exec).mockResolvedValueOnce(null);
    const poll = await runStreamAction("poll", { stream: "alpha" });
    expect(api.exec).toHaveBeenCalledWith("stream_poll", { stream: "alpha" });
    expect(poll).toEqual({ text: "No work is waiting.", bad: false });
  });

  it("keeps a typed refusal bad and refuses bad args before the wire", async () => {
    vi.mocked(api.exec).mockReset();
    vi.mocked(api.exec).mockResolvedValueOnce({ code: "E_DENIED", error: "no access" });
    const refused = await runStreamAction("create", { stream: "alpha" });
    expect(refused.bad).toBe(true);
    expect(refused.text).toContain("refused — E_DENIED: no access");

    const missing = await runStreamAction("create", {});
    expect(missing.bad).toBe(true);
    expect(api.exec).toHaveBeenCalledTimes(1);
  });

  it("lists all nine queue actions", () => {
    expect(STREAM_ACTIONS.map((item) => item.tool)).toEqual([
      "stream_create",
      "stream_enqueue",
      "stream_poll",
      "stream_lease",
      "stream_complete",
      "stream_fail",
      "stream_release",
      "stream_delete",
      "stream_watch",
    ]);
  });
});

describe("stream action controls", () => {
  it("renders the guided panel for an operator seat when write tools exist", () => {
    mock.tools = [...ALL_STREAM_TOOLS];
    const html = plain(renderToString(<Streams />));
    expect(html).toContain("Queue actions");
    expect(html).toContain("Create queue");
    expect(html).toContain("Stream name");
    expect(html).toContain("Run action");
    expect(html).toContain("Inspect a queue");
  });

  it("states that stream_watch is one-shot", () => {
    const html = plain(
      renderToString(
        <StreamActionPanel
          caps={ALL_STREAM_TOOLS.map((name) => ({ name }))}
          initialAction="watch"
        />,
      ),
    );
    expect(html).toContain("One-shot only");
    expect(html).toContain("event_tail");
  });

  it("asks for confirmation before deleting a queue", () => {
    const html = plain(
      renderToString(
        <StreamActionPanel
          caps={ALL_STREAM_TOOLS.map((name) => ({ name }))}
          initialAction="delete"
        />,
      ),
    );
    expect(html).toContain("This deletes the queue");
    expect(html).toContain("Review delete");
  });
});
