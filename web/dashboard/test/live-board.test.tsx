import { renderToString } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { MODULES } from "../src/frame/registry";
import type { BoardEvent } from "../src/frame/events";
import {
  EventDetailDrawer,
  LIVE_BOARD_PIN_LIMIT,
  LIVE_BOARD_VIEWS_MAX,
  availableEventStatuses,
  countNewEvents,
  deleteSavedLiveBoardView,
  eventDetails,
  eventKey,
  eventMatchesSearch,
  eventStatus,
  familyLabel,
  familyRoute,
  filterBoardEvents,
  filterEvents,
  findEventByKey,
  findSavedLiveBoardView,
  isEventPinned,
  liveBoardCopyUrl,
  liveBoardFilterFromSearch,
  liveBoardQueryFromSearch,
  liveBoardSeatKey,
  liveBoardTabTitle,
  liveBoardViewId,
  liveBoardViewsKey,
  mergePinnedEvents,
  normalizeLiveBoardQuery,
  normalizeLiveBoardSearch,
  readAgentSummary,
  readAuditSummary,
  readBudgetSummary,
  readConsensusSummary,
  readEraSummary,
  readSavedLiveBoardViews,
  saveLiveBoardView,
  sanitizeSavedLiveBoardViews,
  statusLabel,
  stripTourFromSearch,
  summarizeEvent,
  summaryCardReadable,
  togglePinnedEvent,
  validLiveBoardFilter,
  validLiveBoardStatus,
  wantsTourFromSearch,
  withLiveBoardFilter,
  withLiveBoardQuery,
  writeSavedLiveBoardViews,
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
    expect(familyRoute("universe")).toBe("/origins");
    expect(familyRoute("leisure")).toBe("/nature");
    expect(familyRoute("tempo")).toBe("/nature");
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

describe("live board search, status, and sharing helpers", () => {
  it("reads and writes family, status, and search state in the URL", () => {
    expect(validLiveBoardStatus("FAILED")).toBe("failed");
    expect(validLiveBoardStatus("in_progress")).toBe("in_progress");
    expect(validLiveBoardStatus("all")).toBe("all");
    expect(validLiveBoardStatus("bad status!")).toBe("all");
    expect(normalizeLiveBoardSearch("  hello   world  ")).toBe("hello world");
    expect(normalizeLiveBoardSearch(undefined)).toBe("");
    // The search contract says no control characters: C0, DEL, and C1 runs
    // collapse to plain spaces (a tab or newline included).
    expect(normalizeLiveBoardSearch("a\u0000b\u001bc\u007fd\u0085e\tf\ng")).toBe("a b c d e f g");
    expect(liveBoardQueryFromSearch("?q=a%00b%1Bc")).toEqual({
      family: "all",
      status: "all",
      q: "a b c",
    });
    expect(normalizeLiveBoardQuery({ family: "nope", status: "BAD STATUS", q: "  x   y " })).toEqual({
      family: "all",
      status: "all",
      q: "x y",
    });

    expect(
      liveBoardQueryFromSearch("?event=task&status=failed&q=agent%20one&p=prod"),
    ).toEqual({ family: "task", status: "failed", q: "agent one" });
    expect(liveBoardQueryFromSearch("?event=bogus&status=<bad>&q=")).toEqual({
      family: "all",
      status: "all",
      q: "",
    });

    expect(
      withLiveBoardQuery("?p=prod", { family: "task", status: "failed", q: "boom" }),
    ).toBe("?p=prod&event=task&status=failed&q=boom");
    expect(
      withLiveBoardQuery("?p=prod&event=task&status=failed&q=boom", {
        family: "all",
        status: "all",
        q: "",
      }),
    ).toBe("?p=prod");
    expect(withLiveBoardQuery("", { q: "  " })).toBe("");
    expect(withLiveBoardFilter("?p=prod", "agent")).toBe("?p=prod&event=agent");
  });

  it("builds the copy link and unread tab title without inventing values", () => {
    expect(
      liveBoardCopyUrl({
        origin: "https://dash.example/",
        pathname: "/",
        search: "?p=prod&event=agent",
        hash: "#events",
      }),
    ).toBe("https://dash.example/?p=prod&event=agent#events");
    expect(liveBoardCopyUrl({ pathname: "/", search: "?q=one" })).toBe("/?q=one");
    expect(liveBoardCopyUrl({ origin: "https://dash.example", pathname: "/", search: "?" })).toBe(
      "https://dash.example/",
    );
    expect(liveBoardTabTitle(0)).toBe("Bolete - the Vant dashboard");
    expect(liveBoardTabTitle(3)).toBe("(3) Bolete - the Vant dashboard");
    expect(liveBoardTabTitle(2, "(9) Bolete - the Vant dashboard")).toBe(
      "(2) Bolete - the Vant dashboard",
    );
    expect(liveBoardTabTitle(-2)).toBe("Bolete - the Vant dashboard");
  });

  it("filters by status and search text while reading the event's own status", () => {
    const ring: BoardEvent[] = [
      {
        family: "agent",
        raw: { tapType: "agent:failed", name: "Alpha", status: "failed" },
        at: 1,
      },
      {
        family: "task",
        raw: { tapType: "task:assigned", taskId: "t1", state: "running" },
        at: 2,
      },
      {
        family: "agent",
        raw: { tapType: "agent:stopped", name: "Beta", status: "ok" },
        at: 3,
      },
      {
        family: "audit",
        raw: { tapType: "audit:refused", ok: false, error: "no access" },
        at: 4,
      },
    ];

    expect(eventStatus(ring[0])).toBe("failed");
    expect(eventStatus(ring[1])).toBe("running");
    expect(eventStatus(ring[3])).toBe("error");
    expect(eventStatus({ family: "other", raw: { ok: true }, at: 5 })).toBe("ok");
    expect(eventStatus({ family: "other", raw: null, at: 6 })).toBe("");
    expect(availableEventStatuses(ring)).toEqual(["error", "failed", "ok", "running"]);
    expect(statusLabel("all")).toBe("All statuses");
    expect(statusLabel("in_progress")).toBe("In progress");
    expect(statusLabel("failed")).toBe("Failed");

    expect(filterBoardEvents(ring, { status: "failed" }).map((e) => e.at)).toEqual([1]);
    expect(filterBoardEvents(ring, { family: "agent", q: "beta" }).map((e) => e.at)).toEqual([3]);
    expect(filterBoardEvents(ring, { q: "task: t1" }).map((e) => e.at)).toEqual([2]);
    expect(filterBoardEvents(ring, { q: "no access" }).map((e) => e.at)).toEqual([4]);
    expect(filterBoardEvents(ring, { status: "running", q: "nothing" })).toEqual([]);
    expect(eventMatchesSearch(ring[0], "  AGENT  ")).toBe(true);
    expect(eventMatchesSearch(ring[0], "missing")).toBe(false);
    expect(eventMatchesSearch(ring[0], "")).toBe(true);
  });
});

describe("live board pins and event drawer", () => {
  it("pins events by stable key, keeps them first, and drops duplicates", () => {
    const a: BoardEvent = { family: "agent", raw: { name: "Alpha", status: "failed" }, at: 1 };
    const b: BoardEvent = { family: "task", raw: { taskId: "t1" }, at: 2 };
    const c: BoardEvent = { family: "audit", raw: { tool: "work_assign" }, at: 3 };
    expect(eventKey(a)).toBe(eventKey({ ...a }));
    expect(eventKey(a)).not.toBe(eventKey(b));
    expect(eventKey(a)).toMatch(/^evt-[a-z0-9]+-agent-[a-z0-9]+$/);

    const pinned = togglePinnedEvent([], a);
    expect(pinned).toEqual([a]);
    expect(isEventPinned(pinned, a)).toBe(true);
    expect(isEventPinned(pinned, b)).toBe(false);
    expect(togglePinnedEvent(pinned, a)).toEqual([]);

    const both = togglePinnedEvent(pinned, b);
    expect(both).toEqual([b, a]);
    expect(mergePinnedEvents([c, a, b], both).map((e) => e.at)).toEqual([2, 1, 3]);
    expect(mergePinnedEvents([c], both, 2).map((e) => e.at)).toEqual([2, 1]);
    expect(findEventByKey([c], eventKey(c))).toEqual(c);
    expect(findEventByKey([c], "missing")).toBeNull();
    expect(findEventByKey([c], null)).toBeNull();

    let many: BoardEvent[] = [];
    for (let i = 0; i < LIVE_BOARD_PIN_LIMIT + 5; i += 1) {
      many = togglePinnedEvent(many, { family: "agent", raw: { name: `n${i}` }, at: i });
    }
    expect(many).toHaveLength(LIVE_BOARD_PIN_LIMIT);
  });

  it("renders a focused event drawer with pin, status, route, and full detail", () => {
    const event: BoardEvent = {
      family: "agent",
      raw: { tapType: "agent:failed", name: "Alpha", status: "failed" },
      at: 1700000000000,
    };
    const html = renderToString(
      <EventDetailDrawer
        event={event}
        familyLabel="Agents"
        summary="agent failed - name: Alpha"
        details={eventDetails(event.raw)}
        status="failed"
        route="/agents"
        pinned={true}
        onTogglePin={() => undefined}
        onClose={() => undefined}
      />,
    );
    expect(html).toContain('data-testid="live-board-drawer"');
    expect(html).toContain('role="dialog"');
    expect(html).toContain('aria-modal="true"');
    expect(html).toContain("Event details");
    expect(html).toContain("Agents");
    expect(html).toContain("agent failed - name: Alpha");
    expect(html).toContain("Status: failed");
    expect(html).toContain("Unpin event");
    expect(html).toContain("Open Agents page");
    expect(html).toContain("Alpha");
    expect(html).toContain('data-testid="live-board-drawer-close"');

    const unpinned = renderToString(
      <EventDetailDrawer
        event={event}
        familyLabel="Agents"
        summary="agent failed"
        details="{}"
        pinned={false}
        onTogglePin={() => undefined}
        onClose={() => undefined}
      />,
    );
    expect(unpinned).toContain("Pin event");
    expect(unpinned).not.toContain("Open Agents page");
  });

  it("shows search, status, copy link, drawer controls, and saved views when connected", () => {
    actions.setToken("local", "vguest_live_board_token");
    const html = renderToString(<LiveBoard />);
    expect(html).toContain('data-testid="live-board-search"');
    expect(html).toContain('data-testid="live-board-status"');
    expect(html).toContain('data-testid="live-board-copy-link"');
    expect(html).toContain("Copy link");
    expect(html).toContain('data-testid="live-board-views"');
    expect(html).toContain('data-testid="live-board-save-view"');
    expect(html).toContain("Saved views");
    expect(html).not.toContain('data-testid="live-board-drawer"');
  });
});

describe("saved live board views per seat", () => {
  const original = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  let rows = new Map<string, string>();

  beforeEach(() => {
    rows = new Map();
    Object.defineProperty(globalThis, "localStorage", {
      configurable: true,
      value: {
        getItem(key: string) {
          return rows.get(key) ?? null;
        },
        setItem(key: string, value: string) {
          rows.set(key, value);
        },
        removeItem(key: string) {
          rows.delete(key);
        },
      },
    });
  });

  afterEach(() => {
    actions.clearAccount();
    if (original) Object.defineProperty(globalThis, "localStorage", original);
    else Object.defineProperty(globalThis, "localStorage", { configurable: true, value: undefined });
  });

  it("keeps operator, viewer, admin, and guest stores apart per property", () => {
    expect(liveBoardSeatKey("prod", true, "admin")).toBe("prod:operator");
    expect(liveBoardSeatKey("prod", false, "admin")).toBe("prod:admin");
    expect(liveBoardSeatKey("prod", false, "viewer")).toBe("prod:viewer");
    expect(liveBoardSeatKey("prod", false, null)).toBe("prod:guest");
    expect(liveBoardSeatKey("bad/id", false, null)).toBe("badid:guest");
    expect(liveBoardViewsKey("prod:guest")).toBe("bolete-live-board-views:prod:guest");

    const guest = saveLiveBoardView([], "Failures", {
      family: "agent",
      status: "failed",
      q: "alpha",
    });
    writeSavedLiveBoardViews("prod:guest", guest);
    expect(readSavedLiveBoardViews("prod:guest")).toEqual(guest);
    expect(readSavedLiveBoardViews("prod:operator")).toEqual([]);
  });

  it("saves, updates by name, caps the list, and deletes a saved view", () => {
    const first = saveLiveBoardView([], "My Agents", {
      family: "agent",
      status: "failed",
      q: "  beta  ",
    });
    expect(first).toHaveLength(1);
    expect(first[0].id).toBe(liveBoardViewId("My Agents"));
    expect(first[0]).toMatchObject({ name: "My Agents", family: "agent", status: "failed", q: "beta" });

    const updated = saveLiveBoardView(first, "my agents", {
      family: "task",
      status: "all",
      q: "",
    });
    expect(updated).toHaveLength(1);
    expect(updated[0]).toMatchObject({ name: "my agents", family: "task", status: "all", q: "" });
    expect(saveLiveBoardView(first, "   ", {})).toEqual(first);

    let views = first;
    for (let i = 1; i < LIVE_BOARD_VIEWS_MAX + 3; i += 1) {
      views = saveLiveBoardView(views, `View ${i}`, { family: "all", status: "all", q: "" });
    }
    expect(views).toHaveLength(LIVE_BOARD_VIEWS_MAX);
    expect(findSavedLiveBoardView(views, liveBoardViewId("View 2"))?.name).toBe("View 2");
    expect(deleteSavedLiveBoardView(views, liveBoardViewId("View 2"))).toHaveLength(
      LIVE_BOARD_VIEWS_MAX - 1,
    );
  });

  it("drops hostile stored rows and stays safe when storage is blocked", () => {
    expect(
      sanitizeSavedLiveBoardViews([
        { name: "Bad", family: "bogus", status: "bad status!", q: "  x   y  " },
        { name: "Bad", family: "agent", status: "failed", q: "dup" },
        { name: "", family: "agent" },
        null,
      ]),
    ).toEqual([
      {
        id: liveBoardViewId("Bad"),
        name: "Bad",
        family: "all",
        status: "all",
        q: "x y",
      },
    ]);

    rows.set(liveBoardViewsKey("prod:guest"), "{not-json");
    expect(readSavedLiveBoardViews("prod:guest")).toEqual([]);

    Object.defineProperty(globalThis, "localStorage", {
      configurable: true,
      value: {
        getItem() {
          throw new Error("blocked");
        },
        setItem() {
          throw new Error("blocked");
        },
        removeItem() {
          throw new Error("blocked");
        },
      },
    });
    expect(readSavedLiveBoardViews("prod:guest")).toEqual([]);
    expect(() =>
      writeSavedLiveBoardViews("prod:guest", saveLiveBoardView([], "Saved", { q: "x" })),
    ).not.toThrow();
  });
});
