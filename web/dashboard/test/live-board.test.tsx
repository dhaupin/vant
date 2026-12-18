import { renderToString } from "react-dom/server";
import { afterEach, describe, expect, it } from "vitest";
import { MODULES } from "../src/frame/registry";
import type { BoardEvent } from "../src/frame/events";
import {
  countNewEvents,
  eventDetails,
  familyLabel,
  familyRoute,
  filterEvents,
  liveBoardFilterFromSearch,
  readAgentSummary,
  readAuditSummary,
  readBudgetSummary,
  readConsensusSummary,
  readEraSummary,
  stripTourFromSearch,
  summarizeEvent,
  summaryCardReadable,
  validLiveBoardFilter,
  wantsTourFromSearch,
  withLiveBoardFilter,
} from "../src/modules/live-board";
import LiveBoard from "../src/modules/live-board";
import { actions } from "../src/state";

/**
 * Live board pins: every event family the pod streams to the dashboard
 * has a label, filters keep the newest matching events, one event makes a
 * plain readable line, and the operator-only "Pod today" summary reads
 * the real tool shapes without inventing data.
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
  "trust",
  "lineage",
  "governance",
  "stream",
  "rls",
  "habitat",
  "citations",
  "resolution",
  "consciousness",
  "dream",
  "nature",
  "genesis",
];

afterEach(() => {
  actions.clearAccount();
});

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
    expect(familyLabel("trust")).toBe("Trust");
    expect(familyLabel("lineage")).toBe("Trust");
    expect(familyLabel("stream")).toBe("Streams");
    expect(familyLabel("rls")).toBe("Habitats");
    expect(familyLabel("citations")).toBe("Sources");
    expect(familyLabel("consciousness")).toBe("Nature");
    expect(familyLabel("genesis")).toBe("Origins");
    expect(familyLabel("custom")).toBe("custom");

    expect(familyRoute("era")).toBe("/era");
    expect(familyRoute("task")).toBe("/work");
    expect(familyRoute("escrow")).toBe("/budgets");
    expect(familyRoute("node-registry")).toBe("/nodes");
    expect(familyRoute("trust")).toBe("/trust");
    expect(familyRoute("stream")).toBe("/streams");
    expect(familyRoute("habitat")).toBe("/habitats");
    expect(familyRoute("resolution")).toBe("/sources");
    expect(familyRoute("nature")).toBe("/nature");
    expect(familyRoute("genesis")).toBe("/origins");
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

describe("live board Pod today summary", () => {
  it("reads the real era, agent, vote, budget, and audit shapes", () => {
    expect(
      readEraSummary({ open: true, era: { id: "era-1", intent: "Ship the hub" } }),
    ).toEqual({ ok: true, value: "Ship the hub", detail: "Era era-1" });
    expect(readEraSummary({ open: false })).toEqual({
      ok: true,
      value: "No open era",
      detail: "Start one on Eras.",
    });

    expect(
      readAgentSummary({
        agents: [
          { id: "a", state: "idle" },
          { id: "b", state: "running" },
        ],
      }),
    ).toEqual({ ok: true, value: "1 active", detail: "2 total" });
    expect(readAgentSummary({ agents: [] })).toEqual({
      ok: true,
      value: "No agents",
      detail: "Spawn one from the pod CLI.",
    });

    expect(
      readConsensusSummary({
        topics: [
          { topic: "one", status: "open" },
          { topic: "two", status: "passed" },
        ],
      }),
    ).toEqual({ ok: true, value: "1 open", detail: "2 total" });

    expect(
      readBudgetSummary({
        budgets: { team: { spent: 1, limit: 10 } },
        holds: { hold1: {} },
        workspacePools: [{ workspace: "w1" }],
        daily: { spent: 10, cap: 100 },
      }),
    ).toEqual({ ok: true, value: "1 budget", detail: "1 hold · 1 pool · Daily 10/100" });
    expect(readBudgetSummary({ budgets: {}, holds: {}, workspacePools: [] })).toEqual({
      ok: true,
      value: "No budgets yet",
      detail: "Create one on Budgets.",
    });
    expect(
      readBudgetSummary({ budgets: { team: {} }, holds: {}, workspacePools: [], daily: { spent: 5, cap: 0 } }),
    ).toEqual({ ok: true, value: "1 budget", detail: "0 holds · 0 pools" });

    expect(
      readAuditSummary({
        count: 2,
        entries: [{ action: "one" }, { action: "two" }],
      }),
    ).toEqual({ ok: true, value: "2 entries", detail: "Latest: two" });
    expect(readAuditSummary({ count: 0, entries: [] })).toEqual({
      ok: true,
      value: "No audit entries",
      detail: "The ledger is empty.",
    });
  });

  it("surfaces a returned refusal instead of an empty summary", () => {
    expect(readEraSummary({ error: "Admin only", code: "E_GUEST_CAP" })).toEqual({
      ok: false,
      error: "E_GUEST_CAP: Admin only",
    });
    expect(readAuditSummary({ error: "No ledger" })).toEqual({
      ok: false,
      error: "No ledger",
    });
  });

  it("shows a connect action when no seat is active", () => {
    actions.clearAccount();
    const html = renderToString(<LiveBoard />);
    expect(html).toContain("Not connected");
    expect(html).toContain('href="/onboarding"');
    expect(html).toContain("Connect your pod");
  });

  it("shows Pod today to every connected seat with operator gating for guests", () => {
    actions.setAccount({ role: "viewer" }, ["local"], []);
    const viewer = renderToString(<LiveBoard />);
    expect(viewer).toContain("Pod today");
    expect(viewer).toContain("Current era");
    expect(viewer).toContain("Checking this seat");
    expect(viewer).toContain("Checking seat…");
    expect(viewer).not.toContain("Refreshing");

    actions.setAccount({ role: "admin" }, ["local"], ["local"]);
    const html = renderToString(<LiveBoard />);
    expect(html).toContain("Pod today");
    expect(html).toContain("Current era");
    expect(html).toContain("Open votes");
    expect(html).toContain("Recent audit");
    expect(html).toContain("Refreshing");
  });
});

describe("live board review helpers", () => {
  it("validates and stores the event filter in the URL while keeping other params", () => {
    expect(validLiveBoardFilter("agent")).toBe("agent");
    expect(validLiveBoardFilter("bogus")).toBe("all");
    expect(liveBoardFilterFromSearch("?event=task&p=prod")).toBe("task");
    expect(liveBoardFilterFromSearch("?event=<script>")).toBe("all");
    expect(withLiveBoardFilter("?p=prod", "agent")).toBe("?p=prod&event=agent");
    expect(withLiveBoardFilter("?p=prod&event=agent", "all")).toBe("?p=prod");
    expect(withLiveBoardFilter("", "all")).toBe("");
    expect(liveBoardFilterFromSearch("?event=unknown")).toBe("all");
  });

  it("detects and strips the one-shot tour parameter without losing other params", () => {
    expect(wantsTourFromSearch("?tour=1&p=prod")).toBe(true);
    expect(wantsTourFromSearch("?tour=0")).toBe(false);
    expect(stripTourFromSearch("?tour=1&p=prod")).toBe("?p=prod");
    expect(stripTourFromSearch("?tour=1")).toBe("");
  });

  it("counts only events that arrived after a paused snapshot", () => {
    const a: BoardEvent = { family: "agent", raw: {}, at: 1 };
    const b: BoardEvent = { family: "task", raw: {}, at: 2 };
    const c: BoardEvent = { family: "audit", raw: {}, at: 3 };
    expect(countNewEvents([a], [a])).toBe(0);
    expect(countNewEvents([a], [a, b, c])).toBe(2);
    expect(countNewEvents([], [a, b])).toBe(2);
    expect(countNewEvents([a, b], [])).toBe(0);
  });

  it("opens a Pod today card only when the seat may call the read tool", () => {
    const tools = [
      { name: "agent_list", guestClass: "read" as const },
      { name: "era_current", guestClass: "write" as const },
      { name: "vant_audit_list", guestClass: "read" as const, allowed: false },
    ];
    expect(summaryCardReadable("era_current", true, tools)).toBe(true);
    expect(summaryCardReadable("agent_list", false, tools)).toBe(true);
    expect(summaryCardReadable("era_current", false, tools)).toBe(false);
    expect(summaryCardReadable("vant_audit_list", false, tools)).toBe(false);
    expect(summaryCardReadable("agent_list", false, null)).toBeNull();
  });
});
