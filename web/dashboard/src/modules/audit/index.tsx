import { useEffect, useState } from "react";
import { ApiError, breakers, exec, timeoutSignal } from "../../api";
import { NotConnected, useDoorOpen, useOperatorSeat, useToolsQuery, type ToolCap } from "../../frame/conn";
import { Refusal } from "../../frame/Refusal";
import { AppLink } from "../../frame/AppLink";
import { ToolCall } from "../../frame/ToolCall";
import { Help } from "../../frame/Tooltip";
import { EmptyState } from "../../frame/ui";
import { useApp } from "../../state";
import { PermissionExplainer } from "../../frame/PermissionExplainer";
import { DashboardActionTrail } from "./action-trail-panel";
import { plainDetail, plainValueText } from "../../lib/plain-display";

/**
 * Module: audit (/audit). Four sections:
 *   inbox/    events this dashboard recorded about itself via GET /api/audit.
 *             Admin-only; other roles see the 403 refusal.
 *   breakers/ per-property connection breakers from the edge.
 *   pod/      the active pod brain's audit ledger through vant_audit_list,
 *             with counts, search, filters and clear refusals.
 *   actions/  other registered audit tools in shared call panels.
 * Empty means empty. Nothing is filled in.
 */

interface AuditEvent {
  at: number;
  kind: string;
  detail: Record<string, string | number>;
}

type InboxState =
  | { s: "idle" }
  | { s: "loading" }
  | { s: "ok"; events: AuditEvent[] }
  | { s: "down"; msg: string };

export const POD_AUDIT_TOOL_RE = /^(audit_|ledger_|vant_audit_)/;

export function podAuditTools(caps: ToolCap[]): ToolCap[] {
  return caps.filter((t) => typeof t.name === "string" && POD_AUDIT_TOOL_RE.test(t.name));
}

/** Every allowed audit tool except the ledger reader, which has its own card. */
export function otherAuditTools(caps: ToolCap[]): ToolCap[] {
  return podAuditTools(caps).filter(
    (t) => t.name !== "vant_audit_list" && t.allowed !== false,
  );
}

export function auditLedgerArgs(limit: number | string = 50): { limit: number } {
  const n = typeof limit === "string" ? Number(limit) : limit;
  if (!Number.isFinite(n) || n <= 0) return { limit: 50 };
  return { limit: Math.floor(n) };
}

export interface PodAuditEntry {
  at: number | null;
  timestamp: string | null;
  action: string;
  data: unknown;
  seq: number | null;
  hash: string | null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function firstPresent(row: Record<string, unknown>, keys: string[]): unknown {
  for (const key of keys) {
    if (Object.prototype.hasOwnProperty.call(row, key) && row[key] !== undefined) {
      return row[key];
    }
  }
  return undefined;
}

function parseAuditTime(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!trimmed) return null;
    if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
      const n = Number(trimmed);
      return Number.isFinite(n) ? n : null;
    }
    const parsed = Date.parse(trimmed);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

/** Read the entry's timestamp in ms from the ledger's actual field (or legacy aliases). */
export function auditEntryTime(row: Record<string, unknown>): number | null {
  return parseAuditTime(firstPresent(row, ["timestamp", "ts", "time", "at"]));
}

export function normalizeAuditEntries(input: unknown): PodAuditEntry[] {
  const rows: unknown[] = Array.isArray(input)
    ? input
    : isRecord(input) && Array.isArray(input.entries)
      ? input.entries
      : [];
  return rows.filter(isRecord).map((row) => {
    const rawTime = firstPresent(row, ["timestamp", "ts", "time", "at"]);
    const at = auditEntryTime(row);
    const timestamp =
      at !== null
        ? new Date(at).toISOString()
        : typeof rawTime === "string"
          ? rawTime
          : typeof rawTime === "number"
            ? String(rawTime)
            : null;
    const rawAction = firstPresent(row, ["action", "event", "kind", "type"]);
    const action =
      typeof rawAction === "string" && rawAction.trim()
        ? rawAction.trim()
        : typeof rawAction === "number"
          ? String(rawAction)
          : "unnamed event";
    const rawData = firstPresent(row, ["data", "payload", "details"]);
    const rawSeq = row.seq;
    const rawHash = row.hash;
    return {
      at,
      timestamp,
      action,
      data: rawData === undefined ? null : rawData,
      seq: typeof rawSeq === "number" && Number.isFinite(rawSeq) ? rawSeq : null,
      hash: typeof rawHash === "string" ? rawHash : null,
    };
  });
}

export type PodAuditRead =
  | { ok: true; total: number; entries: PodAuditEntry[] }
  | { ok: false; error: string; code?: string };

function errorMessage(value: unknown): string | null {
  if (typeof value === "string" && value.trim()) return value;
  if (isRecord(value) && typeof value.message === "string" && value.message.trim()) {
    return value.message;
  }
  return null;
}

/**
 * Parse the vant_audit_list result. An { error, code } refusal is NEVER read
 * as an empty ledger: it returns ok:false so the card renders the refusal.
 */
export function readAuditLedger(result: unknown): PodAuditRead {
  if (isRecord(result)) {
    const hasError =
      Object.prototype.hasOwnProperty.call(result, "error") &&
      result.error !== undefined &&
      result.error !== null &&
      result.error !== false &&
      result.error !== "";
    if (hasError || result.ok === false) {
      const error = errorMessage(result.error) ?? errorMessage(result.message) ?? "the tool returned an error";
      const code = typeof result.code === "string" && result.code ? result.code : undefined;
      return code ? { ok: false, error, code } : { ok: false, error };
    }
  }
  if (Array.isArray(result) || (isRecord(result) && Array.isArray(result.entries))) {
    const entries = normalizeAuditEntries(result);
    const rawCount = isRecord(result) ? result.count : undefined;
    const n = typeof rawCount === "number" ? rawCount : typeof rawCount === "string" ? Number(rawCount) : NaN;
    const total = Number.isFinite(n) && n >= 0 ? n : entries.length;
    return { ok: true, total, entries };
  }
  return { ok: false, error: "the pod returned no audit ledger shape (expected { count, entries })" };
}

export function newestFirst(entries: PodAuditEntry[]): PodAuditEntry[] {
  return entries
    .map((entry, index) => ({ entry, index }))
    .sort((a, b) => {
      if (a.entry.at !== null && b.entry.at !== null && a.entry.at !== b.entry.at) {
        return b.entry.at - a.entry.at;
      }
      if (a.entry.at !== null && b.entry.at === null) return -1;
      if (a.entry.at === null && b.entry.at !== null) return 1;
      if (a.entry.seq !== null && b.entry.seq !== null && a.entry.seq !== b.entry.seq) {
        return b.entry.seq - a.entry.seq;
      }
      return b.index - a.index;
    })
    .map(({ entry }) => entry);
}

function dataText(data: unknown): string {
  if (typeof data === "string") return data;
  try {
    return JSON.stringify(data ?? null) ?? "";
  } catch {
    return String(data);
  }
}

export function filterAuditEntries(
  entries: PodAuditEntry[],
  search = "",
  action = "all",
): PodAuditEntry[] {
  const needle = search.trim().toLowerCase();
  const actionFilter = action && action !== "all" ? action : null;
  return entries.filter((entry) => {
    if (actionFilter && entry.action !== actionFilter) return false;
    if (!needle) return true;
    const haystack = `${entry.action}\n${dataText(entry.data)}\n${entry.timestamp ?? ""}`.toLowerCase();
    return haystack.includes(needle);
  });
}

export function auditActions(entries: PodAuditEntry[]): string[] {
  return Array.from(new Set(entries.map((entry) => entry.action))).sort((a, b) => a.localeCompare(b));
}

function truncate(text: string, max = 160): string {
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

/** One-line summary derived from the entry's data (never invented fields). */
export function auditDataSummary(data: unknown): string {
  if (data === null || data === undefined) return "no data";
  if (typeof data === "string") return truncate(data);
  if (typeof data === "number" || typeof data === "boolean") return String(data);
  if (Array.isArray(data)) {
    if (data.length === 0) return "[]";
    const simple = data.every((v) => v === null || ["string", "number", "boolean"].includes(typeof v));
    return simple ? truncate(JSON.stringify(data)) : `[${data.length} items]`;
  }
  if (isRecord(data)) {
    const pairs = Object.entries(data);
    if (pairs.length === 0) return "{}";
    const parts = pairs.slice(0, 4).map(([key, value]) => {
      let shown: string;
      if (value === null) shown = "null";
      else if (typeof value === "string") shown = truncate(plainValueText(value), 48);
      else if (typeof value === "number" || typeof value === "boolean") shown = String(value);
      else if (Array.isArray(value)) shown = `[${value.length}]`;
      else shown = "{…}";
      return `${key}: ${shown}`;
    });
    const more = pairs.length > 4 ? ` +${pairs.length - 4} more` : "";
    return truncate(parts.join(" · ") + more);
  }
  return truncate(String(data));
}

export function formatAuditTime(entry: Pick<PodAuditEntry, "at" | "timestamp">): string {
  if (entry.at !== null) {
    try {
      return new Date(entry.at).toISOString().replace("T", " ").replace(/\.\d{3}Z$/, " UTC");
    } catch {
      /* fall through to the raw timestamp */
    }
  }
  return entry.timestamp ?? "timestamp unknown";
}

function prettyJson(data: unknown): string {
  try {
    return JSON.stringify(data ?? null, null, 2) ?? "null";
  } catch {
    return String(data);
  }
}

/** Readable app-audit detail line, kept pure for pins. */
export function auditDetailText(detail: unknown): string {
  return plainDetail(detail, "No extra details.", true);
}

/** The typed-error inbox's refusal wording, kept as a pure helper for pins. */
export function inboxFailureMessage(data: { error?: string; detail?: string }, status: number): string {
  if (data.error === "E_FORBIDDEN") {
    return "The audit inbox is admin-only. Your account is signed in and active, but it does not have the admin role. Ask the operator to add your email with BOLETE_ADMIN_ACCOUNT, or try again after you are promoted.";
  }
  if (data.error === "E_NO_SESSION") {
    return "You are signed out, or your session expired. Sign in with the email code on the front page. This page is admin-only.";
  }
  return data.detail ?? data.error ?? `refused: HTTP ${status}`;
}

export default function Audit() {
  const account = useApp((s) => s.account);
  const open = useDoorOpen();
  const operatorSeat = useOperatorSeat();
  const toolsQ = useToolsQuery();

  // (detection repair, pass 225) The door really registers
  // `vant_audit_list` / `vant_audit_log` — the old `audit_`/`ledger_`
  // prefixes matched NEITHER, so the pod audit surface read "none
  // registered" against a door that had it.
  const all = toolsQ.data?.tools ?? [];
  const podCaps = podAuditTools(all);
  const other = otherAuditTools(all);
  const hasLedgerTool = podCaps.some(
    (cap) => cap.name === "vant_audit_list" && cap.allowed !== false && (operatorSeat || cap.guestClass === "read"),
  );

  return (
    <div>
      <h1 className="text-lg font-semibold">Audit</h1>
      <p className="mt-1 text-sm text-ink-soft">
        See what this app recorded, the pod's event history, and connection
        breakers. Each section shows the pod's own answer. An empty list stays
        empty.
      </p>

      <Inbox account={account} />

      <BreakerCard />

      {operatorSeat ? (
        <DashboardActionTrail />
      ) : (
        <div
          className="mt-6 rounded-lg border border-line bg-surface p-4 text-sm"
          data-testid="dashboard-action-trail-gate"
        >
          <p className="font-medium">Dashboard action trail needs an operator seat</p>
          <p className="mt-1 text-xs text-ink-soft">
            This browser records the tool calls made here for operator review.
          </p>
          <PermissionExplainer needed="An admin account with an operator seat" />
        </div>
      )}

      <h2 className="mt-8 text-sm font-semibold">Pod event history</h2>
      {!open ? (
        <div className="mt-3" data-testid="pod-audit-tools-no-seat">
          <NotConnected why="You are not connected yet. Sign in or add a guest token in Settings to read the pod's event history." />
        </div>
      ) : toolsQ.isError ? (
        (toolsQ.error as ApiError).kind === "network" ? (
          <div className="mt-3" data-testid="pod-audit-tools-error">
            <NotConnected why="This site cannot reach the pod, so its history actions cannot be listed." />
          </div>
        ) : (
          <div className="mt-3" data-testid="pod-audit-tools-error">
            <Refusal error={toolsQ.error as ApiError} onRetry={() => toolsQ.refetch()} />
          </div>
        )
      ) : toolsQ.isPending ? (
        <p className="mt-3 text-sm text-ink-soft" data-testid="pod-audit-tools-loading">
          Checking what history this pod offers…
        </p>
      ) : !hasLedgerTool ? (
        <div className="mt-3" data-testid="pod-audit-no-tools">
          <EmptyState
            title="No pod audit reader available"
            detail={
              <p className="mt-1 text-ink-soft">
                This account cannot read the pod's event history yet. Ask the pod
                operator to grant access.
              </p>
            }
          />
        </div>
      ) : (
        <PodAuditLedger />
      )}

      {operatorSeat && toolsQ.isSuccess && other.length > 0 ? (
        <>
          <h2 className="mt-6 text-sm font-semibold">More audit actions</h2>
          <p className="mt-1 text-xs text-ink-soft">
            Other audit actions this pod offers. Open one to see what it needs.
          </p>
          {other.map((cap) => (
            <ToolCall key={cap.name} name={cap.name} description={cap.description} />
          ))}
        </>
      ) : null}

      <p className="mt-6 text-xs text-ink-soft">
        Related: <AppLink to="/workbench">Workbench</AppLink> builds task trees and run logs from the
        work:assigned and work:refused rows in this ledger.
      </p>
    </div>
  );
}

export type PodAuditState =
  | { s: "loading" }
  | { s: "ok"; total: number; entries: PodAuditEntry[] }
  | { s: "down"; err: ApiError };

const LIMIT_OPTIONS = [25, 50, 100] as const;

export function PodAuditLedgerPanel({
  state,
  limit = 50,
  search = "",
  action = "all",
  onLimit,
  onSearch,
  onAction,
  onRefresh,
}: {
  state: PodAuditState;
  limit?: number;
  search?: string;
  action?: string;
  onLimit?: (limit: number) => void;
  onSearch?: (value: string) => void;
  onAction?: (value: string) => void;
  onRefresh?: () => void;
}) {
  const entries = state.s === "ok" ? state.entries : [];
  const actions = auditActions(entries);
  const effectiveAction = action === "all" || actions.includes(action) ? action : "all";
  const shown = newestFirst(filterAuditEntries(entries, search, effectiveAction));

  return (
    <section
      className="mt-3 rounded-lg border border-line bg-surface p-4"
      data-testid="pod-audit-ledger"
    >
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div>
          <Help text="Shows the active pod's event history. The pod returns the newest entries up to the number you choose, and the total comes from the same answer. An empty list stays empty; no sample rows are shown.">
            <h3 className="text-xs font-semibold uppercase tracking-wider text-ink-soft">
              Pod audit ledger
            </h3>
          </Help>
          <p className="mt-1 text-xs text-ink-soft">
            The active pod's own event history, newest first. The counts match
            the pod's answer.
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <label className="flex items-center gap-1 text-xs text-ink-soft">
            Show
            <select
              aria-label="Pod audit entry limit"
              value={limit}
              onChange={(e) => onLimit?.(Number(e.target.value))}
              className="rounded border border-line bg-paper px-1.5 py-1 text-xs"
            >
              {LIMIT_OPTIONS.map((n) => (
                <option key={n} value={n}>
                  {n}
                </option>
              ))}
            </select>
          </label>
          <button
            type="button"
            onClick={() => onRefresh?.()}
            disabled={state.s === "loading"}
            className="rounded border border-line px-2 py-1 text-xs hover:bg-ink/5 disabled:opacity-50"
          >
            Refresh
          </button>
        </div>
      </div>

      {state.s === "loading" ? (
        <p className="mt-3 text-sm text-ink-soft" data-testid="pod-audit-loading" aria-live="polite">
          Reading pod history...
        </p>
      ) : null}

      {state.s === "down" ? (
        <div className="mt-3" data-testid="pod-audit-error">
          {state.err.kind === "network" ? (
            <NotConnected why="The pod is unreachable, so its event history cannot be read." />
          ) : (
            <Refusal error={state.err} onRetry={onRefresh} />
          )}
        </div>
      ) : null}

      {state.s === "ok" ? (
        <>
          <p className="mt-2 text-xs text-ink-soft" data-testid="pod-audit-counts">
            Total in ledger: {state.total} · Returned: {entries.length} · Shown: {shown.length}
          </p>

          {entries.length === 0 ? (
            <div className="mt-3" data-testid="pod-audit-empty">
              <EmptyState
                title="The pod audit ledger is empty"
                detail={
                  <p className="mt-1 text-ink-soft">
                    The pod reports {state.total} entries and has nothing to show
                    yet. Nothing is invented to fill it.
                  </p>
                }
              />
            </div>
          ) : (
            <>
              <div className="mt-3 flex flex-wrap gap-2">
                <input
                  aria-label="Search pod audit entries"
                  placeholder="Search events or details..."
                  value={search}
                  onChange={(e) => onSearch?.(e.target.value)}
                  className="min-w-[12rem] flex-1 rounded border border-line bg-paper px-2 py-1 text-xs"
                />
                <select
                  aria-label="Filter by event"
                  value={effectiveAction}
                  onChange={(e) => onAction?.(e.target.value)}
                  className="rounded border border-line bg-paper px-1.5 py-1 text-xs"
                >
                  <option value="all">All events</option>
                  {actions.map((name) => (
                    <option key={name} value={name}>
                      {name}
                    </option>
                  ))}
                </select>
              </div>

              {shown.length === 0 ? (
                <div className="mt-3" data-testid="pod-audit-no-match">
                  <p className="text-sm text-ink-soft">
                    No entries match this filter. The pod returned {entries.length}{" "}
                    entries. Try another search or event type.
                  </p>
                  {onSearch || onAction ? (
                    <button
                      type="button"
                      onClick={() => {
                        onSearch?.("");
                        onAction?.("all");
                      }}
                      className="mt-2 rounded border border-line px-2 py-1 text-xs hover:bg-ink/5"
                    >
                      Clear search and filter
                    </button>
                  ) : null}
                </div>
              ) : (
                <ul
                  className="mt-3 max-h-[32rem] space-y-2 overflow-y-auto overscroll-contain pr-1"
                  data-testid="pod-audit-entries"
                >
                  {shown.map((entry, i) => (
                    <li
                      key={`${entry.timestamp ?? "no-timestamp"}-${entry.action}-${entry.seq ?? i}-${entry.hash ?? ""}`}
                      className="rounded-md border border-line px-3 py-2 text-xs"
                    >
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="font-mono text-[10px] text-ink-soft">
                          {formatAuditTime(entry)}
                        </span>
                        <span className="max-w-full break-words rounded border border-line px-1.5 py-0.5 font-medium">
                          {entry.action}
                        </span>
                        {entry.seq !== null ? (
                          <span className="font-mono text-[10px] text-ink-soft">
                            seq {entry.seq}
                          </span>
                        ) : null}
                        {entry.hash ? (
                          <span
                            className="font-mono text-[10px] text-ink-soft"
                            title={entry.hash}
                          >
                            hash {entry.hash.slice(0, 8)}
                          </span>
                        ) : null}
                      </div>
                      <p className="mt-1 break-words font-mono text-[11px] text-ink-soft [overflow-wrap:anywhere]">
                        {auditDataSummary(entry.data)}
                      </p>
                      <details className="mt-1">
                        <summary className="cursor-pointer text-[10px] text-ink-soft">
                          Details
                        </summary>
                        <pre className="mt-1 whitespace-pre-wrap break-words rounded border border-line bg-paper p-2 font-mono text-[10px] [overflow-wrap:anywhere]">
                          {prettyJson(entry.data)}
                        </pre>
                      </details>
                    </li>
                  ))}
                </ul>
              )}
            </>
          )}
        </>
      ) : null}
    </section>
  );
}

export function PodAuditLedger() {
  const [limit, setLimit] = useState<number>(50);
  const [attempt, setAttempt] = useState(0);
  const [state, setState] = useState<PodAuditState>({ s: "loading" });
  const [search, setSearch] = useState("");
  const [action, setAction] = useState("all");

  useEffect(() => {
    let alive = true;
    setState({ s: "loading" });
    exec("vant_audit_list", auditLedgerArgs(limit))
      .then((result) => {
        if (!alive) return;
        const parsed = readAuditLedger(result);
        if (!parsed.ok) {
          setState({
            s: "down",
            err: new ApiError(
              parsed.code ? `${parsed.code}: ${parsed.error}` : parsed.error,
              "refused",
              undefined,
              parsed.code ? { code: parsed.code } : {},
            ),
          });
          return;
        }
        setState({ s: "ok", total: parsed.total, entries: parsed.entries });
      })
      .catch((err: unknown) => {
        if (!alive) return;
        setState({
          s: "down",
          err:
            err instanceof ApiError
              ? err
              : new ApiError(err instanceof Error ? err.message : String(err), "network"),
        });
      });
    return () => {
      alive = false;
    };
  }, [limit, attempt]);

  return (
    <PodAuditLedgerPanel
      state={state}
      limit={limit}
      search={search}
      action={action}
      onLimit={(next) => {
        setSearch("");
        setAction("all");
        setLimit(next);
      }}
      onSearch={setSearch}
      onAction={setAction}
      onRefresh={() => setAttempt((n) => n + 1)}
    />
  );
}

function Inbox({ account }: { account: { role: "admin" | "viewer" } | null }) {
  const [state, setState] = useState<InboxState>({ s: "idle" });
  const [attempt, setAttempt] = useState(0);
  const isAdmin = account?.role === "admin";

  const load = () => {
    if (!account) {
      setState({ s: "down", msg: "Sign in to read this app's audit events. Anonymous visitors cannot read this inbox." });
      return;
    }
    if (!isAdmin) {
      setState({ s: "down", msg: inboxFailureMessage({ error: "E_FORBIDDEN" }, 403) });
      return;
    }
    setState({ s: "loading" });
    fetch("/api/audit?limit=50", { signal: timeoutSignal() })
      .then(async (res) => {
        const data = (await res.json().catch(() => ({}))) as { events?: AuditEvent[]; error?: string; detail?: string };
        if (res.ok && Array.isArray(data.events)) {
          setState({ s: "ok", events: data.events });
        } else {
          setState({ s: "down", msg: inboxFailureMessage(data, res.status) });
        }
      })
      .catch(() => setState({ s: "down", msg: "The dashboard service is offline or not deployed, so this inbox cannot be read." }));
  };

  useEffect(() => {
    load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [attempt, account?.role]);

  return (
    <div className="mt-6 rounded-lg border border-line bg-surface p-4" data-testid="audit-inbox">
      <Help text="Events this app recorded about itself: sign-in attempts, sessions, and connection errors. They stay for two weeks and hold no personal data, only role and kind. Admin only: other roles see an error, not an empty list.">
        <p className="mb-2 text-xs font-semibold uppercase tracking-wider text-ink-soft">Audit events from this app</p>
      </Help>
      {state.s === "loading" ? (
        <p role="status" aria-live="polite" className="text-sm text-ink-soft">
          Loading events for this app…
        </p>
      ) : null}
      {state.s === "down" ? (
        <p role="alert" className="text-sm text-ink-soft">
          {state.msg}
        </p>
      ) : null}
      {state.s === "ok" ? (
        state.events.length === 0 ? (
          <p className="text-sm text-ink-soft">
            No events yet. When this app records sign-ins or connection errors,
            they appear here.
          </p>
        ) : (
          <ul className="max-h-80 space-y-1.5 overflow-y-auto overscroll-contain pr-1">
            {state.events.map((e, i) => (
              <li key={`${e.at}-${i}`} className="rounded-md border border-line px-3 py-2 text-xs">
                <div className="flex flex-col gap-1 sm:flex-row sm:items-baseline sm:gap-3">
                  <div className="flex shrink-0 flex-wrap items-baseline gap-2">
                    <span className="font-mono text-[10px] text-ink-soft">
                      {new Date(e.at).toISOString().slice(11, 19)}
                    </span>
                    <span className="min-w-0 break-words font-medium">{e.kind}</span>
                  </div>
                  <span className="min-w-0 break-words text-[10px] text-ink-soft [overflow-wrap:anywhere] sm:ml-auto sm:text-right">
                    {auditDetailText(e.detail)}
                  </span>
                </div>
              </li>
            ))}
          </ul>
        )
      ) : null}
      {isAdmin ? (
        <button
          type="button"
          onClick={() => setAttempt((a) => a + 1)}
          disabled={state.s === "loading"}
          className="mt-3 rounded border border-line px-2 py-1 text-xs hover:bg-ink/5 disabled:opacity-50"
        >
          Refresh
        </button>
      ) : null}
    </div>
  );
}

interface BreakerRow {
  fails: number;
  state: string;
}

function BreakerCard() {
  const [state, setState] = useState<
    { s: "loading" } | { s: "ok"; data: { breakers?: Record<string, BreakerRow>; note?: string } | null } | { s: "down"; msg: string }
  >({ s: "loading" });

  useEffect(() => {
    breakers()
      .then((data) => setState({ s: "ok", data }))
      .catch((err: unknown) =>
        setState({ s: "down", msg: err instanceof ApiError ? err.message : String(err) }),
      );
  }, []);

  return (
    <div className="mt-4 rounded-lg border border-line bg-surface p-4" data-testid="edge-breakers">
      <Help text="Connection breakers help each dashboard recover from a failing pod. After five failures in a row, the breaker opens for 15 seconds. A test request can let it recover. This app tracks the breaker; the pod answers requests.">
        <p className="mb-2 text-xs font-semibold uppercase tracking-wider text-ink-soft">Edge breakers</p>
      </Help>
      <p className="mb-2 text-xs text-ink-soft">
        A breaker pauses new calls for 15 seconds after five failures in a row.
        Each entry shows the site, its state, and the failure count.
      </p>
      {state.s === "loading" ? (
        <p role="status" aria-live="polite" className="text-sm text-ink-soft">
          Checking connection breakers…
        </p>
      ) : null}
      {state.s === "down" ? (
        <p role="alert" className="text-sm text-ink-soft">
          {state.msg}
        </p>
      ) : null}
      {state.s === "ok" ? (
        state.data?.breakers && Object.keys(state.data.breakers).length > 0 ? (
          <div className="flex flex-wrap gap-2">
            {Object.entries(state.data.breakers).map(([property, b]) => (
              <span
                key={property}
                className={`rounded-md border px-2 py-1 text-xs font-mono ${
                  b.state === "open"
                    ? "border-err/50 bg-err/5 text-err"
                    : b.state === "degraded"
                      ? "border-accent/50 bg-accent/5 text-accent"
                      : "border-line text-ink-soft"
                }`}
              >
                {property}: {b.state} ({b.fails} failure{b.fails === 1 ? "" : "s"})
              </span>
            ))}
          </div>
        ) : (
          <p className="text-sm text-ink-soft">
            No breaker activity reported. Requests are getting through normally.{state.data?.note ? ` ${state.data.note}` : ""}
          </p>
        )
      ) : null}
    </div>
  );
}
