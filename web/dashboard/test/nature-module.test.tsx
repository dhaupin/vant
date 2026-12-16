import { renderToString } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { BoardEvent } from "../src/frame/events";

/**
 * Nature page pins: it reads live nature families, never invents state or
 * controls, and names the real host commands for changes.
 */

const mock = vi.hoisted(() => ({
  doorOpen: true,
  status: "live" as "idle" | "connecting" | "live" | "down",
  ring: [] as BoardEvent[],
}));

vi.mock("../src/frame/conn", () => ({
  useDoorOpen: () => mock.doorOpen,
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
} = await import("../src/modules/nature");

const plain = (html: string) => html.replace(/<!-- -->/g, "");

beforeEach(() => {
  mock.doorOpen = true;
  mock.status = "live";
  mock.ring = [];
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

  it("shows an honest empty state with no fake controls", () => {
    const html = plain(renderToString(<Nature />));
    expect(html).toContain("Connected. No nature activity yet");
    expect(html).toContain("vant nature status");
    expect(html).toContain("vant leisure status");
    expect(html).toContain("vant tempo status");
    expect(html).toContain("vant consciousness status");
    expect(html).not.toContain("<button");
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
