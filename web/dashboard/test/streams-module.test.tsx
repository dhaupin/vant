import { renderToString } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Streams module pins: the operator-seat gate, the real stream_stats map,
 * stream name/list/info/peek shapes, and the plain task/time helpers.
 */

const mock = vi.hoisted(() => ({
  doorOpen: true,
  operatorSeat: true,
  tools: ["stream_stats", "stream_list", "stream_info", "stream_peek"],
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
      data: { tools: mock.tools.map((name) => ({ name })) },
      refetch: () => Promise.resolve(),
    }),
  };
});

const {
  default: Streams,
  formatWhen,
  readPeek,
  readStreamInfo,
  readStreamNames,
  readStreamStats,
  readWorkItems,
  taskSummary,
} = await import("../src/modules/streams");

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
