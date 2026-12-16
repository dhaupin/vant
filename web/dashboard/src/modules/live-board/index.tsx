import { useEffect, useMemo, useState } from "react";
import { tools, ApiError } from "../../api";
import { Refusal } from "../../frame/Refusal";
import { Spinner, EmptyState } from "../../frame/ui";
import { AppLink } from "../../frame/AppLink";
import { Help } from "../../frame/Tooltip";
import { MODULES } from "../../frame/registry";
import { useEvents, type BoardEvent } from "../../frame/events";
import { useApp } from "../../state";
import { useDoorOpen } from "../../frame/conn";

/**
 * Module: live-board (catalog #1). Renders off the frame's ONE SSE
 * fanout - it never opens its own EventSource (prd-web.md 3.3 resp. 3).
 * Dead-board state is HONEST (6): it says which surface is missing.
 * Every event family the pod streams here is shown, with filters that
 * narrow the list and links to the page that owns the group.
 */
const manifest = MODULES.find((m) => m.id === "live-board")!;
const KNOWN_FAMILIES: readonly string[] = manifest.families;
const BOARD_LIMIT = 50;

const FAMILY_LABELS: Record<string, string> = {
  era: "Eras",
  "node-registry": "Nodes",
  agent: "Agents",
  task: "Work",
  escrow: "Budgets",
  market: "Market",
  forum: "Forum",
  consensus: "Votes",
  msg: "Messages",
  succession: "Succession",
  leisure: "Leisure",
  tempo: "Tempo",
  sync: "Sync",
  memory: "Memory",
  audit: "Audit",
  universe: "Universe",
};

const FAMILY_ROUTES: Record<string, string> = {
  era: "/era",
  "node-registry": "/nodes",
  agent: "/agents",
  task: "/work",
  escrow: "/budgets",
  market: "/market",
  forum: "/forum",
  consensus: "/consensus",
  msg: "/chat",
  succession: "/era",
  memory: "/brain",
  audit: "/audit",
  sync: "/status",
};

const DETAIL_LABELS: Record<string, string> = {
  agentId: "agent",
  taskId: "task",
  eraId: "era",
  tool: "action",
  want: "wants",
  op: "operation",
};

const SUMMARY_FIELDS = [
  "name",
  "agentId",
  "channel",
  "taskId",
  "eraId",
  "id",
  "tool",
  "want",
  "skill",
  "service",
  "role",
  "status",
  "state",
  "reason",
  "amount",
  "budget",
  "source",
  "ref",
  "brain",
  "node",
  "op",
];

export function familyLabel(family: string): string {
  return FAMILY_LABELS[family] ?? family;
}

export function familyRoute(family: string): string | undefined {
  return FAMILY_ROUTES[family];
}

/** Newest first, filtered by family, capped to a readable recent list. */
export function filterEvents(
  ring: BoardEvent[],
  family = "all",
  limit = BOARD_LIMIT,
): BoardEvent[] {
  const rows = family === "all" ? ring : ring.filter((e) => e.family === family);
  return rows.slice(-limit).reverse();
}

/** Turn the pod's safe event payload into one plain line. */
export function summarizeEvent(raw: unknown): string {
  if (raw && typeof raw === "object") {
    const record = raw as Record<string, unknown>;
    const tapType = typeof record.tapType === "string" ? record.tapType : "";
    const parts: string[] = [];
    for (const key of SUMMARY_FIELDS) {
      const value = record[key];
      const label = DETAIL_LABELS[key] ?? key;
      if (typeof value === "string" && value.trim()) {
        parts.push(`${label}: ${value.trim()}`);
      } else if (typeof value === "number" || typeof value === "boolean") {
        parts.push(`${label}: ${String(value)}`);
      }
    }
    const heading = tapType ? tapType.replace(/[:._-]+/g, " ").trim() : "";
    if (heading && parts.length > 0) return `${heading} - ${parts.join(" · ")}`;
    if (heading) return heading;
    if (parts.length > 0) return parts.join(" · ");
    return "New event";
  }
  if (typeof raw === "string" && raw.trim()) return raw.trim();
  return "New event";
}

/** Pretty raw answer for the fold; never throws on odd payloads. */
export function eventDetails(raw: unknown): string {
  try {
    const text = JSON.stringify(raw, null, 2);
    return text === undefined ? String(raw) : text;
  } catch {
    return String(raw);
  }
}

export default function LiveBoard() {
  const fan = useEvents();
  const property = useApp((s) => s.property);
  const open = useDoorOpen();
  const [attempt, setAttempt] = useState(0);
  const [bridgeError, setBridgeError] = useState<ApiError | null>(null);
  const [filter, setFilter] = useState<string>("all");

  useEffect(() => {
    let alive = true;
    setBridgeError(null);
    if (open) {
      tools().catch((e: ApiError) => {
        if (alive) setBridgeError(e);
      });
    }
    return () => {
      alive = false;
    };
  }, [open, property, attempt]);

  const seen = useMemo(() => {
    const roots = new Set(fan.ring.map((e) => e.family));
    const known = KNOWN_FAMILIES.filter((f) => roots.has(f));
    const extra = [...roots].filter((f) => !KNOWN_FAMILIES.includes(f)).sort();
    return [...known, ...extra];
  }, [fan.ring]);

  const chips = filter !== "all" && !seen.includes(filter) ? [filter, ...seen] : seen;
  const visible = useMemo(() => filterEvents(fan.ring, filter), [fan.ring, filter]);

  const statusChip =
    fan.status === "live"
      ? { cls: "border-moss/40 bg-moss/10 text-moss", txt: "Live" }
      : fan.status === "connecting"
        ? { cls: "border-accent/40 bg-accent/10 text-accent", txt: "Connecting" }
        : fan.status === "down"
          ? { cls: "border-err/40 bg-err/10 text-err", txt: "Stream stopped" }
          : { cls: "border-line text-ink-soft", txt: "Not connected" };

  const chipClass = (active: boolean) =>
    active
      ? "rounded-full border border-accent/50 bg-accent/10 px-2.5 py-0.5 text-xs text-accent"
      : "rounded-full border border-line px-2.5 py-0.5 text-xs text-ink-soft hover:bg-ink/5";

  return (
    <div>
      <div className="flex items-center justify-between">
        <h1 className="text-lg font-semibold">Live board</h1>
        <span role="status" className={`rounded-full border px-2 py-0.5 text-xs ${statusChip.cls}`}>
          {fan.status === "connecting" ? <Spinner size={10} /> : null} {statusChip.txt}
        </span>
      </div>
      <p className="mt-1 text-sm text-ink-soft">
        Watch live events from this pod in one place. New events appear at the top.
      </p>

      <div className="mt-4" data-testid="live-board-filters">
        <div className="flex flex-wrap items-center gap-2">
          <Help text="Every event group the pod sends appears here. Choose one group to narrow the list, or show all recent events.">
            <span className="text-xs font-semibold uppercase tracking-wider text-ink-soft">
              Show
            </span>
          </Help>
          <button
            type="button"
            aria-pressed={filter === "all"}
            onClick={() => setFilter("all")}
            className={chipClass(filter === "all")}
          >
            All event types
          </button>
          {chips.map((family) => (
            <button
              key={family}
              type="button"
              aria-pressed={filter === family}
              onClick={() => setFilter(family)}
              className={chipClass(filter === family)}
            >
              {familyLabel(family)}
            </button>
          ))}
        </div>
        <p className="mt-2 text-xs text-ink-soft">
          Events from every group the pod sends land here. Open a group label to go
          to its page, or open Details on a row to see the full event.
        </p>
      </div>

      <div className="mt-6" aria-live="polite">
        {bridgeError ? (
          <Refusal error={bridgeError} onRetry={() => setAttempt((n) => n + 1)} />
        ) : null}
        {fan.status === "live" && visible.length === 0 ? (
          <EmptyState
            title={
              filter === "all"
                ? "Connected. No events yet"
                : `No recent ${familyLabel(filter)} events`
            }
            detail={
              <p className="mt-1 text-ink-soft">
                {filter === "all"
                  ? "The stream is open. New events appear here as the pod works."
                  : "Choose All event types to see other activity from this pod."}
              </p>
            }
          />
        ) : null}
        {fan.status !== "live" && !bridgeError ? (
          <EmptyState
            title={fan.status === "down" ? "Stream stopped" : fan.status === "connecting" ? "Connecting" : "Not connected"}
            detail={
              <p className="mt-1 text-ink-soft">
                {fan.status === "down"
                  ? "The event stream stopped. Open Status to check the connection."
                  : fan.status === "connecting"
                    ? "Connecting to the live stream…"
                    : "Sign in or connect a pod seat in Settings to start the live stream."}
              </p>
            }
          />
        ) : null}
        {visible.length > 0 ? (
          <>
            <p className="mb-2 text-xs text-ink-soft" data-testid="live-board-count">
              Showing {visible.length} recent event{visible.length === 1 ? "" : "s"}
              {filter === "all" ? "" : ` in ${familyLabel(filter)}`}.
            </p>
            <ul className="space-y-1.5">
              {visible.map((e, i) => {
                const route = familyRoute(e.family);
                return (
                  <li
                    key={`${e.at}-${i}`}
                    className="rounded-md border border-line bg-surface px-3 py-2 text-xs"
                  >
                    <div className="flex flex-wrap items-baseline gap-x-2 gap-y-1">
                      {route ? (
                        <AppLink
                          to={route}
                          className="shrink-0 font-mono text-accent underline decoration-line hover:decoration-ink-soft"
                        >
                          {familyLabel(e.family)}
                        </AppLink>
                      ) : (
                        <span className="shrink-0 font-mono text-accent">
                          {familyLabel(e.family)}
                        </span>
                      )}
                      <span className="min-w-0 flex-1 break-words text-ink-soft">
                        {summarizeEvent(e.raw)}
                      </span>
                      <span className="ml-auto shrink-0 font-mono text-[10px] text-ink-soft">
                        {new Date(e.at).toLocaleTimeString()}
                      </span>
                    </div>
                    <details className="mt-1 text-[10px] text-ink-soft">
                      <summary className="cursor-pointer">Details</summary>
                      <pre className="mt-1 overflow-x-auto whitespace-pre-wrap break-words rounded bg-paper p-2 font-mono text-[10px]">
                        {eventDetails(e.raw)}
                      </pre>
                    </details>
                  </li>
                );
              })}
            </ul>
          </>
        ) : null}
      </div>
    </div>
  );
}
