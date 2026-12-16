import { useEffect, useState } from "react";
import { exec, ApiError } from "../../api";
import { Refusal } from "../../frame/Refusal";
import { EmptyState, PanelSkeleton } from "../../frame/ui";
import { Help } from "../../frame/Tooltip";

/**
 * Module: agents (/agents). Reads the pod's agent roster through the shared
 * client. The pod filters the roster before it reaches this page. Search and
 * state filters only narrow that returned list; no client-side gating is
 * applied.
 */

export interface RosterAgent {
  agentId: string;
  name?: string;
  role?: string;
  state?: string;
  mcp: boolean;
}

export type StateTone = "neutral" | "positive" | "error";

const ACTIVE_STATES = new Set(["active", "running", "ready", "busy", "working"]);
const ERROR_STATES = new Set(["failed", "error", "terminated", "dead", "crashed"]);

export function stateTone(state?: string): StateTone {
  const normalized = (state ?? "").trim().toLowerCase();
  if (ACTIVE_STATES.has(normalized)) return "positive";
  if (ERROR_STATES.has(normalized)) return "error";
  return "neutral";
}

export function extractRoster(result: unknown): RosterAgent[] {
  // Read only the documented agent fields and never guess beyond them.
  // The live pod returns { agents: [{ id, name, role, state, mcp }] };
  // keep id/agentId tolerance.
  if (!result || typeof result !== "object") return [];
  const arr = Array.isArray(result)
    ? result
    : Array.isArray((result as { agents?: unknown[] }).agents)
      ? (result as { agents: unknown[] }).agents
      : [];
  return arr
    .filter((r): r is Record<string, unknown> => !!r && typeof r === "object")
    .map((r) => {
      const id = String(r.id ?? r.agentId ?? "").trim();
      const name = typeof r.name === "string" && r.name.trim() ? r.name.trim() : undefined;
      const role = typeof r.role === "string" && r.role.trim() ? r.role.trim() : undefined;
      const state = typeof r.state === "string" && r.state.trim() ? r.state.trim() : undefined;
      return {
        agentId: id,
        ...(name !== undefined ? { name } : {}),
        ...(role !== undefined ? { role } : {}),
        ...(state !== undefined ? { state } : {}),
        mcp: r.mcp === true,
      };
    })
    .filter((r) => r.agentId);
}

export interface RosterStats {
  total: number;
  active: number;
  idle: number;
  other: number;
  mcp: number;
  states: Array<{ state: string; count: number }>;
}

export function rosterStats(items: RosterAgent[]): RosterStats {
  const states = new Map<string, { state: string; count: number }>();
  let active = 0;
  let idle = 0;
  let mcp = 0;
  for (const agent of items) {
    const rawState = agent.state?.trim() || "unknown";
    const key = rawState.toLowerCase();
    const existing = states.get(key);
    if (existing) existing.count += 1;
    else states.set(key, { state: rawState, count: 1 });
    if (ACTIVE_STATES.has(key)) active += 1;
    else if (key === "idle") idle += 1;
    if (agent.mcp) mcp += 1;
  }
  return {
    total: items.length,
    active,
    idle,
    other: items.length - active - idle,
    mcp,
    states: [...states.values()].sort(
      (a, b) => b.count - a.count || a.state.localeCompare(b.state),
    ),
  };
}

export function filterRoster(
  items: RosterAgent[],
  query: string,
  stateFilter: string,
): RosterAgent[] {
  const q = query.trim().toLowerCase();
  const sf = stateFilter.trim().toLowerCase();
  return items.filter((agent) => {
    const state = agent.state?.trim() || "unknown";
    if (sf && sf !== "all" && state.toLowerCase() !== sf) return false;
    if (!q) return true;
    const haystack = [agent.name ?? "", agent.agentId, agent.role ?? "", agent.state ?? ""]
      .join(" ")
      .toLowerCase();
    return haystack.includes(q);
  });
}

const TONE_CLASS: Record<StateTone, string> = {
  positive: "border-moss/40 bg-moss/10 text-moss",
  error: "border-err/40 bg-err/10 text-err",
  neutral: "border-line text-ink-soft",
};

export interface RosterViewProps {
  items: RosterAgent[];
  query: string;
  stateFilter: string;
  onQueryChange?: (value: string) => void;
  onStateFilterChange?: (value: string) => void;
  onClearFilters?: () => void;
}

/** Presentational roster: stats, filters, rows, and honest empty states. */
export function RosterView({
  items,
  query,
  stateFilter,
  onQueryChange,
  onStateFilterChange,
  onClearFilters,
}: RosterViewProps) {
  const stats = rosterStats(items);
  const visible = filterRoster(items, query, stateFilter);
  const stateOptions = Array.from(
    new Set(items.map((a) => (a.state?.trim() || "unknown"))),
  ).sort((a, b) => a.localeCompare(b));
  const hasFilters = query.trim().length > 0 || (!!stateFilter && stateFilter !== "all");
  const countText = `Showing ${visible.length} of ${items.length} ${items.length === 1 ? "agent" : "agents"}`;

  return (
    <div data-testid="roster-view">
      <div data-testid="roster-stats" className="grid grid-cols-2 gap-2 sm:grid-cols-4">
        <StatCard label="Total" value={stats.total} />
        <StatCard label="Active" value={stats.active} />
        <StatCard label="Idle" value={stats.idle} />
        <StatCard
          label={
            <Help text="MCP is the tool protocol agents use to call pod actions. This counts agents set up to use it.">
              <span>MCP ready</span>
            </Help>
          }
          value={stats.mcp}
        />
      </div>

      {stats.states.length > 0 ? (
        <div className="mt-3 flex flex-wrap items-center gap-1.5 text-[11px] text-ink-soft">
          <span className="font-semibold uppercase tracking-wider">By state</span>
          {stats.states.map((entry) => (
            <span
              key={entry.state.toLowerCase()}
              className="rounded-full border border-line bg-surface px-2 py-0.5"
            >
              {entry.state}: {entry.count}
            </span>
          ))}
        </div>
      ) : null}

      {items.length > 0 ? (
        <>
          <div className="mt-4 flex flex-wrap items-center gap-2">
            <input
              type="search"
              aria-label="Search agents"
              value={query}
              onChange={(e) => onQueryChange?.(e.target.value)}
              placeholder="Search by name, ID, role, or state"
              className="min-w-[12rem] flex-1 rounded-md border border-line bg-paper px-2.5 py-1.5 text-sm outline-none focus:border-accent"
            />
            <select
              aria-label="Filter by state"
              value={stateFilter}
              onChange={(e) => onStateFilterChange?.(e.target.value)}
              className="rounded-md border border-line bg-paper px-2 py-1.5 text-sm outline-none focus:border-accent"
            >
              <option value="all">All states</option>
              {stateOptions.map((st) => (
                <option key={st} value={st}>
                  {st}
                </option>
              ))}
            </select>
            <button
              type="button"
              onClick={() => onClearFilters?.()}
              disabled={!hasFilters}
              className="rounded border border-line px-2 py-1.5 text-xs hover:bg-ink/5 disabled:opacity-50"
            >
              Clear filters
            </button>
          </div>
          <p
            data-testid="roster-count"
            aria-live="polite"
            className="mt-2 text-xs text-ink-soft"
          >
            {countText}
          </p>
        </>
      ) : null}

      <div className="mt-4">
        {items.length === 0 ? (
          <EmptyState
            title="No agents yet"
            detail={
              <p className="mt-1 text-ink-soft">
                No agents are registered on this pod yet. When a crew member joins,
                it will show up here.
              </p>
            }
          />
        ) : visible.length === 0 ? (
          <EmptyState
            title="No agents match these filters"
            detail={
              <p className="mt-1 text-ink-soft">
                Clear the search or state filter to see all {items.length}{" "}
                {items.length === 1 ? "agent" : "agents"}.
              </p>
            }
          />
        ) : (
          <ul className="space-y-2">
            {visible.map((a) => (
              <li
                key={a.agentId}
                className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-line bg-surface px-3 py-2 text-sm"
              >
                <span className="min-w-0">
                  {a.name ? (
                    <span className="block truncate font-medium">{a.name}</span>
                  ) : null}
                  <span
                    className={
                      a.name
                        ? "block truncate font-mono text-[11px] text-ink-soft"
                        : "block truncate font-mono text-sm font-medium"
                    }
                  >
                    {a.agentId}
                  </span>
                </span>
                <span className="flex flex-wrap items-center gap-1.5 text-xs text-ink-soft">
                  {a.role ? (
                    <span className="rounded-full border border-line px-2 py-0.5">
                      {a.role}
                    </span>
                  ) : null}
                  {a.state ? (
                    <span
                      className={`rounded-full border px-2 py-0.5 ${TONE_CLASS[stateTone(a.state)]}`}
                    >
                      {a.state}
                    </span>
                  ) : null}
                  {a.mcp ? (
                    <span
                      title="Can use MCP actions"
                      className="rounded-full border border-accent/40 bg-accent/10 px-2 py-0.5 text-[10px] font-medium uppercase tracking-wide text-accent"
                    >
                      MCP
                    </span>
                  ) : null}
                </span>
              </li>
            ))}
          </ul>
        )}
      </div>
    </div>
  );
}

function StatCard({ label, value }: { label: React.ReactNode; value: number }) {
  return (
    <div className="rounded-lg border border-line bg-surface p-3">
      <p className="text-[10px] font-semibold uppercase tracking-wider text-ink-soft">
        {label}
      </p>
      <p className="mt-1 text-lg font-semibold">{value}</p>
    </div>
  );
}

type Probe =
  | { kind: "loading" }
  | { kind: "ok"; items: RosterAgent[] }
  | { kind: "down"; err: ApiError };

export default function Agents() {
  const [probe, setProbe] = useState<Probe>({ kind: "loading" });
  const [attempt, setAttempt] = useState(0);
  const [query, setQuery] = useState("");
  const [stateFilter, setStateFilter] = useState("all");

  useEffect(() => {
    let alive = true;
    setProbe({ kind: "loading" });
    exec("agent_list")
      .then((r) => {
        if (!alive) return;
        setProbe({ kind: "ok", items: extractRoster(r) });
      })
      .catch((err: unknown) => {
        if (!alive) return;
        setProbe({
          kind: "down",
          err:
            err instanceof ApiError
              ? err
              : new ApiError(
                  err instanceof Error ? err.message : "Could not load the agent roster.",
                  "refused",
                ),
        });
      });
    return () => {
      alive = false;
    };
  }, [attempt]);

  const refresh = () => setAttempt((a) => a + 1);

  const clearFilters = () => {
    setQuery("");
    setStateFilter("all");
  };

  return (
    <div>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h1 className="text-lg font-semibold">Agents</h1>
        <button
          type="button"
          onClick={refresh}
          disabled={probe.kind === "loading"}
          className="rounded border border-line px-2 py-1 text-xs hover:bg-ink/5 disabled:opacity-50"
        >
          Refresh
        </button>
      </div>
      <p className="mt-1 text-sm text-ink-soft">
        See which agents are on this pod, what they do, and whether they are working.
        Search and state filters only narrow the list you see.
      </p>

      <div className="mt-6">
        {probe.kind === "loading" ? (
          <PanelSkeleton rows={3} />
        ) : probe.kind === "down" ? (
          <Refusal error={probe.err} onRetry={refresh} />
        ) : (
          <RosterView
            items={probe.items}
            query={query}
            stateFilter={stateFilter}
            onQueryChange={setQuery}
            onStateFilterChange={setStateFilter}
            onClearFilters={clearFilters}
          />
        )}
      </div>
    </div>
  );
}
