import { renderToString } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { ApiError } from "../src/api";

const mockTools = vi.hoisted(() => ({
  operatorSeat: true,
  tools: [
    { name: "vant_audit_list", description: "Read the audit ledger", guestClass: "read" },
    { name: "vant_audit_log", description: "Append an entry to the audit ledger", guestClass: "write" },
    { name: "audit_extra", description: "Extra audit surface", guestClass: "write" },
  ] as Array<{ name: string; description?: string; guestClass?: string }>,
}));

vi.mock("../src/frame/conn", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/frame/conn")>();
  return {
    ...actual,
    useDoorOpen: () => true,
    useOperatorSeat: () => mockTools.operatorSeat,
    useToolsQuery: () => ({
      isSuccess: true,
      isPending: false,
      isError: false,
      error: null,
      data: { tools: mockTools.tools },
      refetch: () => Promise.resolve(),
    }),
  };
});

const {
  default: Audit,
  PodAuditLedgerPanel,
  POD_AUDIT_TOOL_RE,
  AUDIT_SAVED_FILTERS_MAX,
  auditActions,
  auditDataSummary,
  auditDetailText,
  auditEntriesCsv,
  auditEntriesJson,
  auditEntryTime,
  auditExportFilename,
  auditLedgerArgs,
  auditSavedFiltersKey,
  auditUrlStateFromSearch,
  csvAuditCell,
  downloadAuditExport,
  filterAuditEntries,
  loadSavedAuditFilters,
  parseSavedAuditFilters,
  removeSavedAuditFilter,
  saveSavedAuditFilters,
  upsertSavedAuditFilter,
  withAuditUrlState,
  formatAuditTime,
  filterInboxEvents,
  INBOX_LIMIT_OPTIONS,
  inboxFailureMessage,
  inboxKinds,
  newestFirst,
  normalizeAuditEntries,
  otherAuditTools,
  podAuditTools,
  readAuditLedger,
} = await import("../src/modules/audit");
type PodAuditEntry = import("../src/modules/audit").PodAuditEntry;

const plain = (html: string) => html.replace(/<!-- -->/g, "");

describe("pod audit ledger helpers", () => {
  it("auditLedgerArgs defaults to 50 and keeps valid positive limits", () => {
    expect(auditLedgerArgs()).toEqual({ limit: 50 });
    expect(auditLedgerArgs(25)).toEqual({ limit: 25 });
    expect(auditLedgerArgs("100")).toEqual({ limit: 100 });
    expect(auditLedgerArgs(12.9)).toEqual({ limit: 12 });
    expect(auditLedgerArgs(0)).toEqual({ limit: 50 });
    expect(auditLedgerArgs(-5)).toEqual({ limit: 50 });
    expect(auditLedgerArgs("not-a-limit")).toEqual({ limit: 50 });
  });

  it("reads the real {count, entries} ledger shape without inventing fields", () => {
    const parsed = readAuditLedger({
      count: 2,
      entries: [
        {
          timestamp: "2026-12-15T10:00:00.000Z",
          action: "teams:create",
          data: { org: "acme" },
          seq: 1,
          prev: null,
          hash: "abcdef0123456789",
        },
        {
          timestamp: "2026-12-15T10:01:00.000Z",
          action: "guest:issue",
          data: { role: "guest" },
          seq: 2,
          prev: "abcdef0123456789",
          hash: "1234567890abcdef",
        },
      ],
    });
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) throw new Error("expected a parsed ledger");
    expect(parsed.total).toBe(2);
    expect(parsed.entries).toHaveLength(2);
    expect(parsed.entries[0]).toMatchObject({
      action: "teams:create",
      data: { org: "acme" },
      seq: 1,
      hash: "abcdef0123456789",
      timestamp: "2026-12-15T10:00:00.000Z",
    });
    expect(parsed.entries[0].at).toBe(Date.parse("2026-12-15T10:00:00.000Z"));
    expect(parsed.entries[1].action).toBe("guest:issue");
  });

  it("tolerates legacy field aliases and defaults total from returned entries", () => {
    const parsed = readAuditLedger({
      entries: [
        {
          ts: 1765792800000,
          kind: "deploy",
          payload: ["a", "b"],
        },
      ],
    });
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) throw new Error("expected a parsed legacy ledger");
    expect(parsed.total).toBe(1);
    expect(parsed.entries[0]).toMatchObject({
      at: 1765792800000,
      action: "deploy",
      data: ["a", "b"],
      seq: null,
      hash: null,
    });
    expect(parsed.entries[0].timestamp).toBe(new Date(1765792800000).toISOString());
  });

  it("returns a typed refusal for {error, code} and bad shapes instead of an empty ledger", () => {
    expect(readAuditLedger({ error: "guest authority denied", code: "E_GUEST_ADMIN" })).toEqual({
      ok: false,
      error: "guest authority denied",
      code: "E_GUEST_ADMIN",
    });
    expect(readAuditLedger({ ok: false, message: "denied", code: "E_DENIED" })).toEqual({
      ok: false,
      error: "denied",
      code: "E_DENIED",
    });
    const missing = readAuditLedger({ unexpected: true });
    expect(missing.ok).toBe(false);
    if (!missing.ok) expect(missing.error).toContain("no audit ledger shape");
  });

  it("normalizes, sorts newest-first, filters by search/action and lists actions", () => {
    const entries = normalizeAuditEntries([
      { timestamp: "2026-12-15T09:00:00.000Z", action: "alpha", data: { team: "core" }, seq: 1 },
      { timestamp: "2026-12-15T11:00:00.000Z", action: "deploy", data: { env: "prod" }, seq: 3 },
      { timestamp: "2026-12-15T10:00:00.000Z", action: "alpha", data: { team: "mesh" }, seq: 2 },
    ]);
    expect(auditEntryTime({ ts: "2026-12-15T10:00:00.000Z" })).toBe(
      Date.parse("2026-12-15T10:00:00.000Z"),
    );
    expect(newestFirst(entries).map((e) => e.seq)).toEqual([3, 2, 1]);
    expect(auditActions(entries)).toEqual(["alpha", "deploy"]);
    expect(filterAuditEntries(entries, "", "alpha").map((e) => e.seq)).toEqual([1, 2]);
    expect(filterAuditEntries(entries, "PROD").map((e) => e.action)).toEqual(["deploy"]);
    expect(filterAuditEntries(entries, "MESH", "alpha").map((e) => e.seq)).toEqual([2]);
    expect(filterAuditEntries(entries)).toHaveLength(3);
    expect(formatAuditTime({ at: null, timestamp: null })).toBe("timestamp unknown");
  });

  it("derives compact data summaries without inventing fields", () => {
    expect(auditDataSummary(null)).toBe("no data");
    expect(auditDataSummary("hello")).toBe("hello");
    expect(auditDataSummary([1, 2])).toBe("[1,2]");
    expect(auditDataSummary({ env: "prod", count: 2 })).toContain("env:");
    expect(auditDataSummary({ env: "prod", count: 2 })).toContain("prod");
    expect(auditDataSummary({ env: "prod", count: 2 })).not.toContain('"prod"');
    expect(auditDataSummary({ a: 1, b: 2, c: 3, d: 4, e: 5 })).toContain("+1 more");
  });

  it("keeps the audit tool regex and excludes only vant_audit_list from the other-tools list", () => {
    const caps = [
      { name: "vant_audit_list" },
      { name: "vant_audit_log" },
      { name: "audit_custom" },
      { name: "ledger_tail" },
      { name: "teams_listOrgs" },
      { name: "agent_list" },
    ];
    expect(POD_AUDIT_TOOL_RE.test("vant_audit_list")).toBe(true);
    expect(POD_AUDIT_TOOL_RE.test("vant_audit_log")).toBe(true);
    expect(POD_AUDIT_TOOL_RE.test("audit_custom")).toBe(true);
    expect(POD_AUDIT_TOOL_RE.test("ledger_tail")).toBe(true);
    expect(POD_AUDIT_TOOL_RE.test("teams_listOrgs")).toBe(false);
    expect(podAuditTools(caps).map((c) => c.name)).toEqual([
      "vant_audit_list",
      "vant_audit_log",
      "audit_custom",
      "ledger_tail",
    ]);
    expect(otherAuditTools(caps).map((c) => c.name)).toEqual([
      "vant_audit_log",
      "audit_custom",
      "ledger_tail",
    ]);
  });

  it("excludes refused audit tools from the other-actions list", () => {
    const caps = [
      { name: "vant_audit_list" },
      { name: "vant_audit_log", allowed: false },
      { name: "audit_other", allowed: true },
      { name: "ledger_hidden", allowed: false },
    ];
    expect(otherAuditTools(caps).map((c) => c.name)).toEqual(["audit_other"]);
  });

  it("turns app audit details into plain words, not JSON snippets", () => {
    expect(auditDetailText({ property: "local", reason: "pod_refused" })).toBe(
      "Property: local · Reason: pod refused",
    );
    expect(auditDetailText({ reason: "user_release" })).toBe("Reason: user release");
    expect(auditDetailText({})).toBe("No extra details.");
    expect(auditDetailText({ property: "local" })).not.toContain("{");
  });

  it("keeps the inbox's admin-only typed refusal wording", () => {
    expect(inboxFailureMessage({ error: "E_FORBIDDEN" }, 403)).toContain("admin-only");
    expect(inboxFailureMessage({ error: "E_FORBIDDEN" }, 403)).toContain("BOLETE_ADMIN_ACCOUNT");
    expect(inboxFailureMessage({ error: "E_NO_SESSION" }, 401)).toContain("signed out");
    expect(inboxFailureMessage({ detail: "boom" }, 500)).toBe("boom");
    expect(inboxFailureMessage({}, 502)).toBe("refused: HTTP 502");
  });

  it("filters the app audit inbox by search and event kind with safe limits", () => {
    expect([...INBOX_LIMIT_OPTIONS]).toEqual([50, 100, 200]);
    const events = [
      {
        at: Date.parse("2026-12-15T10:00:00.000Z"),
        kind: "sign_in",
        detail: { property: "local", reason: "code_ok" },
      },
      {
        at: Date.parse("2026-12-15T11:00:00.000Z"),
        kind: "pod_refused",
        detail: { property: "prod", reason: "bridge_timeout" },
      },
      { at: Number.NaN, kind: "session", detail: null },
    ];
    expect(inboxKinds(events)).toEqual(["pod_refused", "session", "sign_in"]);
    expect(filterInboxEvents(events, "bridge", "all").map((e) => e.kind)).toEqual([
      "pod_refused",
    ]);
    expect(filterInboxEvents(events, "LOCAL").map((e) => e.kind)).toEqual(["sign_in"]);
    expect(filterInboxEvents(events, "", "sign_in").map((e) => e.kind)).toEqual(["sign_in"]);
    expect(filterInboxEvents(events, "2026-12-15T11", "all").map((e) => e.kind)).toEqual([
      "pod_refused",
    ]);
    expect(filterInboxEvents(events, "", "missing")).toEqual([]);
    expect(filterInboxEvents(events)).toHaveLength(3);
  });
});

const ROWS: PodAuditEntry[] = [
  {
    at: Date.parse("2026-12-15T10:00:00.000Z"),
    timestamp: "2026-12-15T10:00:00.000Z",
    action: "old:action",
    data: { note: "older" },
    seq: 1,
    hash: "aaa",
  },
  {
    at: Date.parse("2026-12-15T11:00:00.000Z"),
    timestamp: "2026-12-15T11:00:00.000Z",
    action: "deploy",
    data: { env: "prod", count: 2 },
    seq: 2,
    hash: "bbb",
  },
];

describe("pod audit ledger URL state, saved filters, and export", () => {
  it("reads and writes audit URL state without dropping other query params", () => {
    expect(auditUrlStateFromSearch("")).toEqual({ search: "", action: "all", limit: 50 });
    expect(
      auditUrlStateFromSearch("?p=local&audit_q=error&audit_action=deploy&audit_limit=100"),
    ).toEqual({ search: "error", action: "deploy", limit: 100 });
    expect(auditUrlStateFromSearch("?audit_limit=999&audit_action=%20")).toEqual({
      search: "",
      action: "all",
      limit: 50,
    });
    expect(
      withAuditUrlState("?p=local&tour=1", { search: "guest", action: "deploy", limit: 25 }),
    ).toBe("?p=local&tour=1&audit_q=guest&audit_action=deploy&audit_limit=25");
    expect(
      withAuditUrlState("?p=local&audit_q=old&audit_action=deploy&audit_limit=25", {
        search: "",
        action: "all",
        limit: 50,
      }),
    ).toBe("?p=local");
  });

  it("validates saved filters and upserts by name without growing past the limit", () => {
    expect(parseSavedAuditFilters("not json")).toEqual([]);
    expect(
      parseSavedAuditFilters([
        { id: "a", name: "  Errors  ", search: 1, action: "", limit: 999 },
        { id: "a", name: "Errors", search: "dup", action: "all", limit: 25 },
        null,
        { id: "b", name: "", search: "x", action: "all", limit: 50 },
      ]),
    ).toEqual([{ id: "a", name: "Errors", search: "", action: "all", limit: 50 }]);

    expect(upsertSavedAuditFilter([], "  ", { search: "", action: "all", limit: 50 })).toEqual({
      ok: false,
      error: "Enter a name for this filter.",
    });
    const added = upsertSavedAuditFilter([], "  Recent   errors ", {
      search: "error",
      action: "deploy",
      limit: 100,
    });
    expect(added.ok).toBe(true);
    if (!added.ok) throw new Error("expected a saved filter");
    expect(added.saved).toMatchObject({
      id: "recent-errors",
      name: "Recent errors",
      search: "error",
      action: "deploy",
      limit: 100,
    });
    const updated = upsertSavedAuditFilter(added.filters, "RECENT ERRORS", {
      search: "",
      action: "all",
      limit: 25,
    });
    expect(updated.ok).toBe(true);
    if (!updated.ok) throw new Error("expected an updated filter");
    expect(updated.filters).toHaveLength(1);
    expect(updated.saved).toMatchObject({ id: "recent-errors", search: "", limit: 25 });
    expect(removeSavedAuditFilter(updated.filters, "recent-errors")).toEqual([]);

    const full = Array.from({ length: AUDIT_SAVED_FILTERS_MAX }, (_, i) => ({
      id: `f-${i}`,
      name: `Filter ${i}`,
      search: "",
      action: "all",
      limit: 50,
    }));
    const over = upsertSavedAuditFilter(full, "One more", {
      search: "",
      action: "all",
      limit: 50,
    });
    expect(over.ok).toBe(false);
    if (!over.ok) expect(over.error).toContain("up to 12");
  });

  it("keeps saved filters under a per-seat key in browser storage", () => {
    const store = new Map<string, string>();
    const fake = {
      getItem: (key: string) => store.get(key) ?? null,
      setItem: (key: string, value: string) => void store.set(key, value),
      removeItem: (key: string) => void store.delete(key),
      clear: () => store.clear(),
      key: (index: number) => [...store.keys()][index] ?? null,
      get length() {
        return store.size;
      },
    } as Storage;
    vi.stubGlobal("localStorage", fake);
    try {
      const operatorKey = auditSavedFiltersKey("local", true, "admin");
      const adminKey = auditSavedFiltersKey("local", false, "admin");
      const viewerKey = auditSavedFiltersKey("local", false, "viewer");
      const guestKey = auditSavedFiltersKey("local", false);
      expect(operatorKey).toBe("bolete-audit-filters:local:operator");
      expect(adminKey).toBe("bolete-audit-filters:local:admin");
      expect(viewerKey).toBe("bolete-audit-filters:local:viewer");
      expect(guestKey).toBe("bolete-audit-filters:local:guest");
      const saved = saveSavedAuditFilters(operatorKey, [
        { id: "errors", name: "Errors", search: "error", action: "all", limit: 25 },
      ]);
      const adminSaved = saveSavedAuditFilters(adminKey, [
        { id: "deploy", name: "Admin Deploy", search: "", action: "deploy", limit: 50 },
      ]);
      expect(loadSavedAuditFilters(operatorKey)).toEqual(saved);
      expect(loadSavedAuditFilters(adminKey)).toEqual(adminSaved);
      expect(loadSavedAuditFilters(viewerKey)).toEqual([]);
      expect(loadSavedAuditFilters(guestKey)).toEqual([]);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("exports shown rows as safe CSV and exact JSON without inventing data", () => {
    expect(csvAuditCell("=cmd()")).toBe("'=cmd()");
    expect(csvAuditCell("+1")).toBe("'+1");
    expect(csvAuditCell("a,b\"c\n")).toBe('"a,b""c\n"');
    const csv = auditEntriesCsv([
      { ...ROWS[0], action: "=cmd()", data: { note: "a,b" } },
      ROWS[1],
    ]);
    const lines = csv.split("\r\n");
    expect(lines[0]).toBe("timestamp,action,seq,hash,data");
    expect(lines[1]).toBe(
      '2026-12-15T10:00:00.000Z,\'=cmd(),1,aaa,"{""note"":""a,b""}"',
    );
    expect(lines[2]).toBe(
      '2026-12-15T11:00:00.000Z,deploy,2,bbb,"{""env"":""prod"",""count"":2}"',
    );

    const exportedAt = Date.parse("2026-12-15T12:00:00.000Z");
    const json = JSON.parse(auditEntriesJson(ROWS, exportedAt)) as {
      exportedAt: string;
      count: number;
      entries: PodAuditEntry[];
    };
    expect(json).toEqual({ exportedAt: "2026-12-15T12:00:00.000Z", count: 2, entries: ROWS });
    expect(
      auditExportFilename("my pod/../x", "csv", new Date("2026-12-15T11:00:00.000Z")),
    ).toBe("vant-audit-my-pod-x-2026-12-15T11-00-00-000Z.csv");
    expect(downloadAuditExport({ property: "local", format: "json", entries: ROWS })).toBe(false);
  });
});

describe("PodAuditLedgerPanel — honest states", () => {
  it("shows the heading and honest loading copy, without counts", () => {
    const html = renderToString(<PodAuditLedgerPanel state={{ s: "loading" }} />);
    expect(html).toContain("Pod audit ledger");
    expect(html).toContain("Reading pod history...");
    expect(html).not.toContain("Total in ledger:");
  });

  it("renders NotConnected for a network failure and Refusal for a typed refusal", () => {
    const network = renderToString(
      <PodAuditLedgerPanel
        state={{ s: "down", err: new ApiError("the pod bridge is unreachable", "network") }}
      />,
    );
    expect(network).toContain("Not connected");
    expect(network).toContain("event history cannot be read");

    const refused = renderToString(
      <PodAuditLedgerPanel
        state={{
          s: "down",
          err: new ApiError("door: guest authority denied", "refused", undefined, {
            code: "E_GUEST_ADMIN",
          }),
        }}
      />,
    );
    expect(refused).toContain('role="alert"');
    expect(refused).toContain("door: guest authority denied");
  });

  it("renders an honest empty ledger and states total/returned/shown counts", () => {
    const html = renderToString(
      <PodAuditLedgerPanel state={{ s: "ok", total: 0, entries: [] }} />,
    );
    const text = plain(html);
    expect(text).toContain("Total in ledger: 0 · Returned: 0 · Shown: 0");
    expect(text).toContain("The pod audit ledger is empty");
    expect(text).toContain("Nothing is invented to fill it.");
    expect(html).not.toContain(">Details</summary>");
  });

  it("renders newest-first entries with counts, event filter and expandable details", () => {
    const html = renderToString(
      <PodAuditLedgerPanel state={{ s: "ok", total: 12, entries: ROWS }} />,
    );
    const text = plain(html);
    expect(text).toContain("Total in ledger: 12 · Returned: 2 · Shown: 2");
    expect(text.indexOf("deploy")).toBeLessThan(text.indexOf("old:action"));
    expect(text).toContain("2026-12-15 11:00:00 UTC");
    expect(text).toContain("seq 2");
    expect(text).toContain("Details");
    expect(html).toContain("<details");
    expect(html).toContain("&quot;env&quot;: &quot;prod&quot;");
    expect(html).toContain('<option value="deploy"');
    expect(html).toContain('<option value="old:action"');
  });

  it("filters entries and shows a no-match state without changing the returned count", () => {
    const filtered = renderToString(
      <PodAuditLedgerPanel state={{ s: "ok", total: 12, entries: ROWS }} action="deploy" />,
    );
    const filteredText = plain(filtered);
    expect(filteredText).toContain("Total in ledger: 12 · Returned: 2 · Shown: 1");
    expect(filteredText).toContain("seq 2");
    expect(filteredText).not.toContain("seq 1");

    const noMatch = renderToString(
      <PodAuditLedgerPanel state={{ s: "ok", total: 12, entries: ROWS }} search="zzz-no-such-row" />,
    );
    const noMatchText = plain(noMatch);
    expect(noMatchText).toContain("Total in ledger: 12 · Returned: 2 · Shown: 0");
    expect(noMatchText).toContain("No entries match this filter.");
    expect(noMatchText).toContain("The pod returned 2 entries. Try another search or event type.");
  });

  it("renders saved filters, save input, export buttons, and a note when handlers are supplied", () => {
    const html = renderToString(
      <PodAuditLedgerPanel
        state={{ s: "ok", total: 12, entries: ROWS }}
        savedFilters={[
          { id: "errors", name: "Errors", search: "", action: "deploy", limit: 50 },
        ]}
        filterNote="Saved filter note"
        onSaveFilter={() => {}}
        onApplyFilter={() => {}}
        onDeleteFilter={() => {}}
        onExport={() => {}}
      />,
    );
    const text = plain(html);
    expect(text).toContain("Saved filters");
    expect(text).toContain("Errors");
    expect(text).toContain("Saved filters stay in this browser for this seat.");
    expect(text).toContain("Saved filter note");
    expect(html).toContain('aria-label="Delete saved filter Errors"');
    expect(html).toContain('aria-label="Saved filter name"');
    expect(html).toContain('data-testid="audit-saved-save"');
    expect(html).toContain('data-testid="pod-audit-export-csv"');
    expect(html).toContain('data-testid="pod-audit-export-json"');
    expect(text).toContain("Export shown rows (no data added):");
  });

  it("keeps saved filters and export out of the panel when no handlers are supplied", () => {
    const html = renderToString(
      <PodAuditLedgerPanel state={{ s: "ok", total: 12, entries: ROWS }} />,
    );
    expect(html).not.toContain('data-testid="pod-audit-saved-filters"');
    expect(html).not.toContain('data-testid="pod-audit-export"');
  });
});

describe("Audit module render + tool wiring", () => {
  it("renders inbox, breakers, the pod ledger card and other audit tools without a duplicate list panel", () => {
    const html = renderToString(<Audit />);
    expect(html).toContain("Audit events from this app");
    expect(html).toContain("Edge breakers");
    expect(html).toContain("Pod audit ledger");
    expect(html).toContain("Reading pod history...");
    expect(html).toContain("More audit actions");
    expect(html).toContain("Add an audit entry");
    expect(html).toContain("vant_audit_log");
    expect(html).not.toContain(">vant_audit_log</summary>");
    expect(html).not.toContain(">vant_audit_list</summary>");
  });

  it("states honestly when the pod offers no audit reader", () => {
    const saved = mockTools.tools.splice(0);
    try {
      const html = renderToString(<Audit />);
      expect(html).toContain("No pod audit reader available");
      expect(html).not.toContain("Pod audit ledger");
      expect(html).not.toContain("More audit actions");
    } finally {
      mockTools.tools.push(...saved);
    }
  });
});
