import { renderToString } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  MEMORY_ACTIONS,
  MemoryPanel,
  buildMemoryAction,
  isMemoryWrite,
  runMemoryAction,
} from "../src/modules/brains/memory-actions";

const mock = vi.hoisted(() => ({
  operatorSeat: true,
}));

vi.mock("../src/frame/conn", () => ({
  useOperatorSeat: () => mock.operatorSeat,
}));

vi.mock("../src/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/api")>();
  return { ...actual, exec: vi.fn() };
});

const api = await import("../src/api");
// Every memory tool is write-class at the guest door, including read-named tools.
const ALL_MEMORY_TOOLS = MEMORY_ACTIONS.map((row) => ({ name: row.tool, guestClass: "write" }));

beforeEach(() => {
  mock.operatorSeat = true;
  vi.mocked(api.exec).mockReset();
});

describe("memory action definitions and builders", () => {
  it("covers all eight memory tools and marks writes (including geometric address)", () => {
    expect(MEMORY_ACTIONS.map((row) => row.tool)).toEqual([
      "vant_memory_recall",
      "vant_memory_query",
      "vant_memory_address",
      "vant_memory_locate",
      "vant_memory_stats",
      "vant_memory_learn",
      "vant_memory_state",
      "vant_memory_clear",
    ]);
    expect(MEMORY_ACTIONS.map((row) => row.label)).toEqual([
      "Recall state by key",
      "Query a learned document",
      "Store at a geometric address",
      "Locate by geometric address",
      "Read memory statistics",
      "Learn a document",
      "Store memory state",
      "Clear all memory",
    ]);
    expect(isMemoryWrite("recall")).toBe(false);
    expect(isMemoryWrite("query")).toBe(false);
    expect(isMemoryWrite("locate")).toBe(false);
    expect(isMemoryWrite("stats")).toBe(false);
    expect(isMemoryWrite("address")).toBe(true);
    expect(isMemoryWrite("learn")).toBe(true);
    expect(isMemoryWrite("state")).toBe(true);
    expect(isMemoryWrite("clear")).toBe(true);
  });

  it("builds exact read and write args and omits blank workspace/ttl", () => {
    expect(buildMemoryAction("recall", { key: " session-id " })).toEqual({
      ok: true,
      action: "recall",
      tool: "vant_memory_recall",
      args: { key: "session-id" },
    });
    expect(buildMemoryAction("recall", { key: "session-id", workspace: " team-a " })).toEqual({
      ok: true,
      action: "recall",
      tool: "vant_memory_recall",
      args: { key: "session-id", workspace: "team-a" },
    });
    expect(buildMemoryAction("query", { key: "learnings/notes" })).toEqual({
      ok: true,
      action: "query",
      tool: "vant_memory_query",
      args: { key: "learnings/notes" },
    });
    expect(buildMemoryAction("address", { data: '{"answer":42}' })).toEqual({
      ok: true,
      action: "address",
      tool: "vant_memory_address",
      args: { data: '{"answer":42}' },
    });
    expect(buildMemoryAction("locate", { barcode: " 9-00000-00000-0 " })).toEqual({
      ok: true,
      action: "locate",
      tool: "vant_memory_locate",
      args: { barcode: "9-00000-00000-0" },
    });
    expect(buildMemoryAction("stats", {})).toEqual({
      ok: true,
      action: "stats",
      tool: "vant_memory_stats",
      args: {},
    });
    expect(
      buildMemoryAction("learn", { key: " lessons/js ", content: "  # JS\\n", ttl: " 60000 " }),
    ).toEqual({
      ok: true,
      action: "learn",
      tool: "vant_memory_learn",
      args: { key: "lessons/js", content: "  # JS\\n", ttl: 60000 },
    });
    expect(buildMemoryAction("learn", { key: "lessons/js", content: "text" })).toEqual({
      ok: true,
      action: "learn",
      tool: "vant_memory_learn",
      args: { key: "lessons/js", content: "text" },
    });
    expect(
      buildMemoryAction("state", {
        key: " session-id ",
        value: " abc123 ",
        ttl: "3600000",
        workspace: " team-a ",
      }),
    ).toEqual({
      ok: true,
      action: "state",
      tool: "vant_memory_state",
      args: { key: "session-id", value: " abc123 ", ttl: 3600000, workspace: "team-a" },
    });
    expect(buildMemoryAction("state", { key: "session-id", value: "abc" })).toEqual({
      ok: true,
      action: "state",
      tool: "vant_memory_state",
      args: { key: "session-id", value: "abc" },
    });
    expect(buildMemoryAction("clear", {})).toEqual({
      ok: true,
      action: "clear",
      tool: "vant_memory_clear",
      args: {},
    });
  });

  it("refuses blank, unsafe, and invalid inputs before the wire", () => {
    expect(buildMemoryAction("recall", {})).toEqual({ ok: false, error: "Enter a state key." });
    expect(buildMemoryAction("recall", { key: "../escape" })).toMatchObject({ ok: false });
    expect(buildMemoryAction("recall", { key: "bad\\key" })).toMatchObject({ ok: false });
    expect(buildMemoryAction("recall", { key: "ok", workspace: "bad/work" })).toMatchObject({
      ok: false,
    });
    expect(buildMemoryAction("query", {})).toEqual({ ok: false, error: "Enter a document key." });
    expect(buildMemoryAction("address", { data: "   " })).toEqual({
      ok: false,
      error: "Enter the data to address.",
    });
    expect(buildMemoryAction("locate", {})).toEqual({ ok: false, error: "Enter a barcode." });
    expect(buildMemoryAction("learn", {})).toEqual({ ok: false, error: "Enter a document key." });
    expect(buildMemoryAction("learn", { key: "a//b", content: "x" })).toMatchObject({ ok: false });
    expect(buildMemoryAction("learn", { key: "a/b", content: "   " })).toEqual({
      ok: false,
      error: "Enter the document content.",
    });
    expect(buildMemoryAction("learn", { key: "a/b", content: "x", ttl: "abc" })).toEqual({
      ok: false,
      error: "TTL must be a number.",
    });
    expect(buildMemoryAction("learn", { key: "a/b", content: "x", ttl: "0" })).toEqual({
      ok: false,
      error: "TTL must be greater than zero.",
    });
    expect(buildMemoryAction("learn", { key: "a/b", content: "x", ttl: "-1" })).toEqual({
      ok: false,
      error: "TTL must be greater than zero.",
    });
    expect(buildMemoryAction("state", {})).toEqual({ ok: false, error: "Enter a state key." });
    expect(buildMemoryAction("state", { key: "k" })).toEqual({
      ok: false,
      error: "Enter a state value.",
    });
    expect(buildMemoryAction("state", { key: "k", value: "v", ttl: "0" })).toEqual({
      ok: false,
      error: "TTL must be greater than zero.",
    });
    expect(buildMemoryAction("state", { key: "k", value: "v", workspace: "bad/work" })).toMatchObject({
      ok: false,
    });
  });
});

describe("memory run helper", () => {
  it("calls exec and keeps typed refusals and false success flags", async () => {
    vi.mocked(api.exec).mockResolvedValueOnce({ key: "k", workspace: null, value: "v" });
    const recalled = await runMemoryAction("recall", { key: "k" });
    expect(api.exec).toHaveBeenCalledWith("vant_memory_recall", { key: "k" });
    expect(recalled.bad).toBe(false);
    expect(recalled.text).toContain('"value": "v"');

    vi.mocked(api.exec).mockResolvedValueOnce({ learned: false, reason: "disk full" });
    const learnRefused = await runMemoryAction("learn", { key: "lessons/js", content: "x" });
    expect(learnRefused.bad).toBe(true);
    expect(learnRefused.text).toContain("refused — disk full");

    vi.mocked(api.exec).mockResolvedValueOnce({ stored: false, reason: "durable standing" });
    const stateRefused = await runMemoryAction("state", { key: "k", value: "v" });
    expect(stateRefused.bad).toBe(true);
    expect(stateRefused.text).toContain("refused — durable standing");

    vi.mocked(api.exec).mockResolvedValueOnce({ cleared: false });
    const clearRefused = await runMemoryAction("clear", {});
    expect(clearRefused.bad).toBe(true);

    vi.mocked(api.exec).mockResolvedValueOnce({
      code: "MEMORY_INPUT_INVALID",
      error: "bad ttl",
    });
    const codeRefused = await runMemoryAction("learn", { key: "lessons/js", content: "x" });
    expect(codeRefused.bad).toBe(true);
    expect(codeRefused.text).toContain("refused — MEMORY_INPUT_INVALID: bad ttl");

    vi.mocked(api.exec).mockRejectedValueOnce(
      new api.ApiError("denied", "refused", 403, { code: "E_GUEST_CAP" }),
    );
    const thrown = await runMemoryAction("stats", {});
    expect(thrown.bad).toBe(true);
    expect(thrown.text).toContain("refused — E_GUEST_CAP: denied");
  });
});

describe("memory panel SSR", () => {
  it("hides the panel when no memory tools are allowed", () => {
    expect(renderToString(<MemoryPanel caps={[]} />)).toBe("");
    expect(
      renderToString(<MemoryPanel caps={[{ name: "vant_memory_learn", allowed: false }]} />),
    ).toBe("");
  });

  it("renders the operator panel with all allowed actions", () => {
    const html = renderToString(<MemoryPanel caps={ALL_MEMORY_TOOLS} />);
    expect(html).toContain('data-testid="memory-panel"');
    expect(html).toContain("Memory");
    expect(html).toContain("Recall state by key");
    expect(html).toContain("Query a learned document");
    expect(html).toContain("Store at a geometric address");
    expect(html).toContain("Locate by geometric address");
    expect(html).toContain("Read memory statistics");
    expect(html).toContain("Learn a document");
    expect(html).toContain("Store memory state");
    expect(html).toContain("Clear all memory");
    expect(html).toContain("Recall state");
    expect(html).not.toContain("Memory tools need an operator seat");
  });

  it("shows review copy and warnings for writes", () => {
    const learn = renderToString(<MemoryPanel caps={[{ name: "vant_memory_learn" }]} />);
    expect(learn).toContain("Review memory");
    expect(learn).not.toContain("Confirm memory");
    expect(learn).toContain(
      "This stores a learned markdown document under this key in the active brain. Review it, then confirm.",
    );

    const state = renderToString(<MemoryPanel caps={[{ name: "vant_memory_state" }]} />);
    expect(state).toContain("Review memory");
    expect(state).toContain(
      "This stores a state value for this key with an optional TTL and workspace scope. Review it, then confirm.",
    );
    expect(state).toContain("TTL in milliseconds (optional)");

    const address = renderToString(<MemoryPanel caps={[{ name: "vant_memory_address" }]} />);
    expect(address).toContain("Review address");
    expect(address).toContain(
      "This stores the data at a new NSC9 geometric address and returns its barcode. Review it, then confirm.",
    );

    const clear = renderToString(<MemoryPanel caps={[{ name: "vant_memory_clear" }]} />);
    expect(clear).toContain("Review clear");
    expect(clear).toContain("cannot be undone from the dashboard");
    expect(clear).toContain("Learned markdown");
  });

  it("shows only the operator gate to a non-operator guest because every memory tool is write-class", () => {
    mock.operatorSeat = false;
    const html = renderToString(<MemoryPanel caps={ALL_MEMORY_TOOLS} />);
    expect(html).toContain('data-testid="memory-operator-gate"');
    expect(html).toContain("Memory tools need an operator seat");
    expect(html).toContain("Sign in with an admin account");
    expect(html).not.toContain("Recall state by key");
    expect(html).not.toContain("Query a learned document");
    expect(html).not.toContain("Locate by geometric address");
    expect(html).not.toContain("Read memory statistics");
    expect(html).not.toContain("Store at a geometric address");
    expect(html).not.toContain("Learn a document");
    expect(html).not.toContain("Store memory state");
    expect(html).not.toContain("Clear all memory");
    expect(html).not.toContain("Review memory");
    expect(html).not.toContain("Review clear");
    expect(html).not.toContain("<select");

    const readsOnly = renderToString(
      <MemoryPanel caps={[{ name: "vant_memory_stats", guestClass: "write" }]} />,
    );
    expect(readsOnly).toContain('data-testid="memory-operator-gate"');
    expect(readsOnly).not.toContain("Read memory statistics");
    expect(readsOnly).not.toContain("<select");

    const writeOnly = renderToString(<MemoryPanel caps={[{ name: "vant_memory_learn" }]} />);
    expect(writeOnly).toContain("Memory tools need an operator seat");
    expect(writeOnly).toContain("Sign in with an admin account");
    expect(writeOnly).not.toContain("Learn a document");
  });

  it("hides tools the door marks allowed:false", () => {
    const html = renderToString(
      <MemoryPanel
        caps={[
          { name: "vant_memory_recall", allowed: false },
          { name: "vant_memory_stats", allowed: true },
        ]}
      />,
    );
    expect(html).toContain("Read memory statistics");
    expect(html).not.toContain("Recall state by key");
  });
});
