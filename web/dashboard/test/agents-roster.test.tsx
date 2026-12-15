import { renderToString } from "react-dom/server";
import { describe, expect, it } from "vitest";
import Agents, {
  RosterView,
  extractRoster,
  filterRoster,
  rosterStats,
  stateTone,
  type RosterAgent,
} from "../src/modules/agents";

/**
 * Agents roster pins: tolerant extraction of the door's real record,
 * truthful stats/filtering, honest state tones, and the polished view
 * rendering real rows or an honest empty state (never fabricated rows).
 */

describe("extractRoster", () => {
  it("tolerates id/agentId, supports mcp, and omits empty fields", () => {
    const items = extractRoster({
      agents: [
        { id: "a1", name: "Ada", role: "builder", state: "running", mcp: true },
        { agentId: "a2", name: "  ", role: "", state: "idle", mcp: false },
        { id: "", name: "dropped" },
        null,
        "not-a-record",
      ],
    });
    expect(items).toEqual([
      { agentId: "a1", name: "Ada", role: "builder", state: "running", mcp: true },
      { agentId: "a2", state: "idle", mcp: false },
    ]);
  });

  it("accepts a bare array and refuses non-list shapes honestly", () => {
    expect(extractRoster([{ id: "x" }])).toEqual([{ agentId: "x", mcp: false }]);
    expect(extractRoster(null)).toEqual([]);
    expect(extractRoster({})).toEqual([]);
    expect(extractRoster({ agents: "nope" })).toEqual([]);
  });
});

describe("rosterStats and stateTone", () => {
  const items: RosterAgent[] = [
    { agentId: "a1", name: "Ada", state: "running", mcp: true },
    { agentId: "a2", name: "Bo", state: "idle", mcp: false },
    { agentId: "a3", name: "Cy", state: "paused", mcp: true },
    { agentId: "a4", name: "Di", mcp: false },
  ];

  it("computes total, active, idle, other, mcp, and actual state breakdown", () => {
    expect(rosterStats(items)).toEqual({
      total: 4,
      active: 1,
      idle: 1,
      other: 2,
      mcp: 2,
      states: [
        { state: "idle", count: 1 },
        { state: "paused", count: 1 },
        { state: "running", count: 1 },
        { state: "unknown", count: 1 },
      ],
    });
  });

  it("is truthful for an empty roster", () => {
    expect(rosterStats([])).toEqual({
      total: 0,
      active: 0,
      idle: 0,
      other: 0,
      mcp: 0,
      states: [],
    });
  });

  it("maps known states to neutral/positive/error without mislabeling unknown states", () => {
    expect(stateTone("active")).toBe("positive");
    expect(stateTone("RUNNING")).toBe("positive");
    expect(stateTone("busy")).toBe("positive");
    expect(stateTone("failed")).toBe("error");
    expect(stateTone("terminated")).toBe("error");
    expect(stateTone("idle")).toBe("neutral");
    expect(stateTone("paused")).toBe("neutral");
    expect(stateTone("custom-state")).toBe("neutral");
    expect(stateTone(undefined)).toBe("neutral");
  });
});

describe("filterRoster", () => {
  const items: RosterAgent[] = [
    { agentId: "a1", name: "Ada", role: "builder", state: "running", mcp: true },
    { agentId: "a2", name: "Bo", role: "reviewer", state: "idle", mcp: false },
    { agentId: "a3", state: "paused", mcp: false },
  ];

  it("searches name, id, role, and state case-insensitively", () => {
    expect(filterRoster(items, "ADA", "all").map((a) => a.agentId)).toEqual(["a1"]);
    expect(filterRoster(items, "a3", "all").map((a) => a.agentId)).toEqual(["a3"]);
    expect(filterRoster(items, "reviewer", "all").map((a) => a.agentId)).toEqual(["a2"]);
    expect(filterRoster(items, "paused", "all").map((a) => a.agentId)).toEqual(["a3"]);
  });

  it("combines search with the derived state filter", () => {
    expect(filterRoster(items, "", "idle").map((a) => a.agentId)).toEqual(["a2"]);
    expect(filterRoster(items, "ada", "idle")).toEqual([]);
    expect(filterRoster(items, "", "all")).toHaveLength(3);
  });
});

describe("RosterView rendering", () => {
  const items: RosterAgent[] = [
    { agentId: "a1", name: "Ada", role: "builder", state: "running", mcp: true },
    { agentId: "a2", name: "Bo", role: "reviewer", state: "failed", mcp: false },
    { agentId: "a3", state: "mystery", mcp: false },
  ];

  it("renders real rows, ids, role/state badges, MCP marker, stats and count", () => {
    const html = renderToString(
      <RosterView items={items} query="" stateFilter="all" />,
    );
    expect(html).toContain("Ada");
    expect(html).toContain("a1");
    expect(html).toContain("builder");
    expect(html).toContain("running");
    expect(html).toContain("MCP");
    expect(html).toContain("Bo");
    expect(html).toContain("failed");
    expect(html).toContain("mystery");
    expect(html).toContain("Showing 3 of 3 agents");
    expect(html).toContain("Search agents");
    expect(html).toContain("Filter by state");
    expect(html).toContain("Clear filters");
    expect(html).toContain("By state");
  });

  it("shows visible count and empty-filter message when filters exclude all rows", () => {
    const html = renderToString(
      <RosterView items={items} query="nobody-matches" stateFilter="all" />,
    );
    expect(html).toContain("Showing 0 of 3 agents");
    expect(html).toContain("No agents match these filters");
    expect(html).not.toContain("Ada");
  });

  it("renders an honest empty roster with zero stats and no fake rows", () => {
    const html = renderToString(<RosterView items={[]} query="" stateFilter="all" />);
    expect(html).toContain("No agents yet");
    expect(html).toContain("Total");
    expect(html).toContain(">0<");
    expect(html).not.toContain("Showing ");
    expect(html).not.toContain("Search agents");
  });
});

describe("Agents module", () => {
  it("renders the heading, refresh control, honest copy, and loading skeleton", () => {
    const html = renderToString(<Agents />);
    expect(html).toContain("Agents");
    expect(html).toContain("Refresh");
    expect(html).toContain("See which agents are on this pod, what they do, and whether they are working.");
    expect(html).toContain("state filters only narrow the list you see.");
    expect(html).toContain("data-skeleton");
  });
});
