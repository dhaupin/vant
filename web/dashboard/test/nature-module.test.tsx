import { renderToString } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { BoardEvent } from "../src/frame/events";

/**
 * Nature page pins: it reads live nature families, never invents state or
 * controls, and names the real host commands for changes.
 */

const mock = vi.hoisted(() => ({
  doorOpen: true,
  operatorSeat: true,
  tools: [] as Array<{ name: string; allowed?: boolean; guestClass?: string }>,
  status: "live" as "idle" | "connecting" | "live" | "down",
  ring: [] as BoardEvent[],
  toolsPending: false,
  toolsError: null as null | { kind: string; message: string },
}));

vi.mock("../src/frame/conn", () => ({
  useDoorOpen: () => mock.doorOpen,
  useOperatorSeat: () => mock.operatorSeat,
  useToolsQuery: () => ({
    isPending: mock.toolsPending,
    isError: !!mock.toolsError,
    isSuccess: !mock.toolsPending && !mock.toolsError,
    error: mock.toolsError,
    data: { tools: mock.tools },
    refetch: vi.fn(),
  }),
  NotConnected: ({ why }: { why: string }) => (
    <div>
      <p>Not connected</p>
      <p>{why}</p>
    </div>
  ),
}));

vi.mock("../src/frame/events", () => ({
  useEvents: () => ({ status: mock.status, ring: mock.ring }),
}));

const {
  default: Nature,
  NATURE_FAMILIES,
  filterNatureEvents,
  natureFamilyLabel,
  summarizeNatureEvent,
  natureEventDetails,
  parseNatureStatus,
  parseLeisureStatus,
  parseTempoStatus,
  parseTempoReceipts,
  parseConsciousnessStatus,
} = await import("../src/modules/nature");

const plain = (html: string) => html.replace(/<!-- -->/g, "");

beforeEach(() => {
  mock.doorOpen = true;
  mock.operatorSeat = true;
  mock.status = "live";
  mock.ring = [];
  mock.toolsPending = false;
  mock.toolsError = null;
  mock.tools = [
    { name: "nature_status", guestClass: "read" },
    { name: "leisure_status", guestClass: "read" },
    { name: "tempo_status", guestClass: "read" },
    { name: "tempo_receipts", guestClass: "read" },
    { name: "consciousness_status", guestClass: "read" },
    { name: "nature_flick", guestClass: "admin" },
    { name: "leisure_autoPursue", guestClass: "admin" },
  ];
});

describe("nature helpers", () => {
  it("keeps only nature families, newest first, capped", () => {
    const ring: BoardEvent[] = [
      { family: "leisure", raw: { tapType: "leisure:wanted", want: "one" }, at: 1 },
      { family: "agent", raw: { tapType: "agent:spawned" }, at: 2 },
      { family: "tempo", raw: { tapType: "tempo:slice" }, at: 3 },
      { family: "consciousness", raw: { tapType: "consciousness:state" }, at: 4 },
      { family: "dream", raw: { tapType: "dream:review" }, at: 5 },
      { family: "nature", raw: { tapType: "nature:spark" }, at: 6 },
    ];

    expect(NATURE_FAMILIES).toEqual(["leisure", "tempo", "consciousness", "dream", "nature"]);
    expect(filterNatureEvents(ring).map((event) => event.at)).toEqual([6, 5, 4, 3, 1]);
    expect(filterNatureEvents(ring, 2).map((event) => event.at)).toEqual([6, 5]);
  });

  it("labels the five nature families", () => {
    expect(natureFamilyLabel("leisure")).toBe("Leisure");
    expect(natureFamilyLabel("tempo")).toBe("Tempo");
    expect(natureFamilyLabel("consciousness")).toBe("Consciousness");
    expect(natureFamilyLabel("dream")).toBe("Dreams");
    expect(natureFamilyLabel("nature")).toBe("Nature");
    expect(natureFamilyLabel("other")).toBe("other");
  });

  it("summarizes real-ish events and keeps details readable", () => {
    expect(
      summarizeNatureEvent({
        tapType: "leisure:wanted",
        want: "read for pleasure",
        note: "a free afternoon",
      }),
    ).toBe("leisure wanted - want: read for pleasure · note: a free afternoon");
    expect(
      summarizeNatureEvent({
        tapType: "tempo:slice",
        slicesFired: 2,
        slicesTotal: 5,
      }),
    ).toBe("tempo slice - slices fired: 2 · slices: 5");
    expect(summarizeNatureEvent("plain note")).toBe("plain note");
    expect(summarizeNatureEvent(null)).toBe("New nature event");
    expect(natureEventDetails({ tapType: "nature:spark", momentum: 3 })).toContain(
      '"momentum": 3',
    );
  });
});

describe("nature page", () => {
  it("shows Not connected when no seat is open", () => {
    mock.doorOpen = false;
    const html = plain(renderToString(<Nature />));
    expect(html).toContain("Nature");
    expect(html).toContain("Not connected");
    expect(html).toContain("Sign in to see nature activity");
  });

  it("renders the console reads and gated action cards when tools are allowed", () => {
    const html = plain(renderToString(<Nature />));
    expect(html).toContain("Connected. No nature activity yet");
    expect(html).toContain("Flywheel");
    expect(html).toContain("Leisure wants");
    expect(html).toContain("Tempo windows");
    expect(html).toContain("Consciousness");
    expect(html).toContain("Nature actions");
    expect(html).toContain("Review flick");
    expect(html).toContain("This changes momentum and may charge");
    expect(html).toContain("Review request");
    expect(html).toContain("vant config set leisure.autoPursue true");
    expect(html).toContain("never turns the gate");
    expect(html).not.toContain("Door gap: no nature MCP verbs");
    expect(html).toContain("vant nature status");
    expect(html).toContain("vant leisure status");
    expect(html).toContain("vant tempo status");
    expect(html).toContain("vant consciousness status");
  });

  it("does not leave a loading skeleton under a tools read error", () => {
    mock.toolsError = { kind: "network", message: "The pod did not answer." };
    const html = plain(renderToString(<Nature />));
    expect(html).toContain("Not connected");
    expect(html).toContain("cannot reach the pod");
    expect(html).not.toContain("data-skeleton");
  });

  it("hides write buttons and names the operator gate without an operator seat", () => {
    mock.operatorSeat = false;
    const html = plain(renderToString(<Nature />));
    expect(html).toContain("Nature controls need an operator seat");
    expect(html).toContain("Flywheel");
    expect(html).not.toContain("Review flick");
    expect(html).not.toContain("Review request");
  });

  it("parses real nature/module answers without inventing fields", () => {
    expect(
      parseNatureStatus({
        momentum: 42,
        threshold: 100,
        decay: 0.5,
        tickInterval: 60000,
        charged: false,
        ready: false,
        running: true,
        lastSpark: 1000,
        sessions: 2,
        totalChaos: 5,
        cosmic: true,
        live: true,
      }),
    ).toMatchObject({ momentum: 42, threshold: 100, running: true, live: true });
    expect(parseNatureStatus({ error: "nope" })).toBeNull();
    expect(
      parseLeisureStatus({
        brain: "mid",
        open: 1,
        pursuedTotal: 3,
        suggestion: { want: "read" },
        wants: [{ id: "w1", want: "read", note: "later", pursuedCount: 2, lastPursued: 500 }],
        recentHistory: [{ ts: 600, want: "read", note: "good" }],
      }),
    ).toMatchObject({ open: 1, pursuedTotal: 3, suggestion: "read", brain: "mid" });
    expect(
      parseTempoStatus({ now: 10, budgets: [{ id: "b1", label: "work", slicesTotal: 4, slicesFired: 1 }] }),
    ).toMatchObject({ now: 10, budgets: [{ id: "b1", label: "work" }] });
    expect(parseTempoReceipts({ receipts: [{ ts: 1, budget: "b1", line: "slice" }] })).toEqual([
      { ts: 1, budget: "b1", kind: null, line: "slice" },
    ]);
    expect(parseTempoReceipts([{ ts: 2, want: "explore", ok: true, learned: "new" }])).toEqual([
      { ts: 2, budget: null, kind: null, line: "pace: [explore] learned: new" },
    ]);
    expect(parseTempoReceipts([{ ts: 3, want: "explore", ok: false, error: "boom" }])).toEqual([
      { ts: 3, budget: null, kind: null, line: "pace: [explore] misfired: boom" },
    ]);
    expect(
      parseConsciousnessStatus({
        identity: { name: "vant", type: "pod" },
        awareness: { state: "calm", focus: "work" },
        values: ["honesty"],
        activeIntentions: 2,
      }),
    ).toMatchObject({ name: "vant", type: "pod", state: "calm", focus: "work", activeIntentions: 2 });
  });

  it("shows stream-down state and recent events with details", () => {
    mock.status = "down";
    const down = plain(renderToString(<Nature />));
    expect(down).toContain("Stream stopped");
    expect(down).toContain("Open Status to check the connection");

    mock.status = "live";
    mock.ring = [
      {
        family: "leisure",
        raw: { tapType: "leisure:wanted", want: "read for pleasure" },
        at: 1,
      },
    ];
    const html = plain(renderToString(<Nature />));
    expect(html).toContain("Leisure");
    expect(html).toContain("leisure wanted");
    expect(html).toContain("want: read for pleasure");
    expect(html).toContain("Details");
  });
});
