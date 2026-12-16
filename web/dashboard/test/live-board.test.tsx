import { describe, expect, it } from "vitest";
import { MODULES } from "../src/frame/registry";
import type { BoardEvent } from "../src/frame/events";
import {
  eventDetails,
  familyLabel,
  familyRoute,
  filterEvents,
  summarizeEvent,
} from "../src/modules/live-board";

/**
 * Live board pins: every event family the pod streams to the dashboard
 * has a label, filters keep the newest matching events, and one event
 * makes a plain readable line without hiding the raw answer.
 */

const TAP_FAMILIES = [
  "era",
  "node-registry",
  "agent",
  "task",
  "escrow",
  "market",
  "forum",
  "consensus",
  "msg",
  "succession",
  "leisure",
  "tempo",
  "sync",
  "memory",
  "audit",
  "universe",
];

describe("live board event families", () => {
  it("subscribes to every family the pod tap allows", () => {
    const manifest = MODULES.find((m) => m.id === "live-board")!;
    expect([...manifest.families]).toEqual(TAP_FAMILIES);
  });

  it("labels and links the groups with dashboard pages", () => {
    expect(familyLabel("era")).toBe("Eras");
    expect(familyLabel("node-registry")).toBe("Nodes");
    expect(familyLabel("consensus")).toBe("Votes");
    expect(familyLabel("msg")).toBe("Messages");
    expect(familyLabel("audit")).toBe("Audit");
    expect(familyLabel("custom")).toBe("custom");

    expect(familyRoute("era")).toBe("/era");
    expect(familyRoute("task")).toBe("/work");
    expect(familyRoute("escrow")).toBe("/budgets");
    expect(familyRoute("node-registry")).toBe("/nodes");
    expect(familyRoute("universe")).toBeUndefined();
  });

  it("filters by family and keeps newest first up to the limit", () => {
    const ring: BoardEvent[] = [
      { family: "agent", raw: { tapType: "agent:spawned", name: "one" }, at: 1 },
      { family: "task", raw: { tapType: "task:assigned", taskId: "t1" }, at: 2 },
      { family: "agent", raw: { tapType: "agent:stopped", name: "two" }, at: 3 },
      { family: "audit", raw: { tapType: "audit:logged", tool: "work_assign" }, at: 4 },
    ];

    expect(filterEvents(ring, "agent").map((e) => e.at)).toEqual([3, 1]);
    expect(filterEvents(ring, "all", 2).map((e) => e.at)).toEqual([4, 3]);
    expect(filterEvents(ring, "none")).toEqual([]);
  });

  it("summarizes pod events in plain words and keeps details readable", () => {
    expect(
      summarizeEvent({
        tapType: "task:assigned",
        taskId: "task-7",
        agentId: "agent-2",
        status: "queued",
      }),
    ).toBe("task assigned - agent: agent-2 · task: task-7 · status: queued");
    expect(summarizeEvent({ tapType: "audit:logged" })).toBe("audit logged");
    expect(summarizeEvent("plain note")).toBe("plain note");
    expect(summarizeEvent(null)).toBe("New event");

    expect(eventDetails({ tapType: "era:opened", eraId: "era-1" })).toContain(
      '"eraId": "era-1"',
    );
  });
});
