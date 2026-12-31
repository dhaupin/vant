import { useEffect, useState } from "react";
import { exec, ApiError } from "../../api";
import { NotConnected, useDoorOpen, useOperatorSeat, useToolsQuery } from "../../frame/conn";
import { Refusal } from "../../frame/Refusal";
import { AppLink } from "../../frame/AppLink";
import { EmptyState, PanelSkeleton } from "../../frame/ui";
import { Help } from "../../frame/Tooltip";
import { actionErrorText, actionFailure, actionResult, unwrapResult, type ActionResult } from "../../lib/action-result";
import { FieldLabel } from "../../frame/FieldLabel";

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

export interface SpawnFields {
  name: string;
  role: string;
  parent: string;
  brain: string;
  team: string;
  roleId: string;
  reportsTo: string;
  capabilities: string;
}

export type ArgsResult =
  | { ok: true; args: Record<string, unknown> }
  | { ok: false; error: string };

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

/** Build the real agent_spawn arguments; capabilities need a named parent. */
export function spawnArgs(fields: SpawnFields): ArgsResult {
  const args: Record<string, unknown> = {};
  const keys = ["name", "role", "parent", "brain", "team", "roleId", "reportsTo"] as const;
  for (const key of keys) {
    const value = fields[key].trim();
    if (value) args[key] = value;
  }
  const capabilities = fields.capabilities
    .split(",")
    .map((value) => value.trim())
    .filter(Boolean);
  if (capabilities.length > 0) {
    if (typeof args.parent !== "string") {
      return {
        ok: false,
        error: "Capabilities need a parent agent. Add a parent ID or leave capabilities empty.",
      };
    }
    args.capabilities = capabilities;
  }
  return { ok: true, args };
}

/** Build agent_kill arguments; a blank id is refused before the wire. */
export function killArgs(id: string): ArgsResult {
  const clean = id.trim();
  if (!clean) return { ok: false, error: "Enter an agent ID to kill." };
  return { ok: true, args: { id: clean } };
}

/** Build agent_proto_load arguments; a blank name is refused before the wire. */
export function protoLoadArgs(name: string): ArgsResult {
  const clean = name.trim();
  if (!clean) return { ok: false, error: "Enter a proto name to load." };
  return { ok: true, args: { name: clean } };
}

/** Read proto names from the pod's { protos } answer, or a bare array. */
export function readProtoNames(raw: unknown): string[] {
  const value = unwrapResult(raw);
  const rows = Array.isArray(value)
    ? value
    : isRecord(value) && Array.isArray(value.protos)
      ? value.protos
      : [];
  const names: string[] = [];
  for (const row of rows) {
    const name = typeof row === "string"
      ? row.trim()
      : isRecord(row) && typeof row.name === "string"
        ? row.name.trim()
        : isRecord(row) && typeof row.id === "string"
          ? row.id.trim()
          : "";
    if (name && !names.includes(name)) names.push(name);
  }
  return names;
}

/** The loaded proto body when the pod returned one. */
export function protoContent(raw: unknown): string | null {
  const value = unwrapResult(raw);
  return isRecord(value) && typeof value.content === "string" ? value.content : null;
}

/** A result is a failure when it is false or carries a typed refusal. */
export function resultFailed(raw: unknown): boolean {
  const value = unwrapResult(raw);
  if (value === false) return true;
  if (value === null || value === undefined) return false;
  return actionFailure(value) !== null;
}

/** Plain result text; a typed refusal keeps its code and message. */
export function resultText(raw: unknown): string {
  return actionResult(raw, { emptyText: "The pod accepted the action and returned no details." }).text;
}

function errorText(error: unknown): string {
  return error instanceof ApiError ? error.message : String(error);
}

/** Call agent_spawn and classify the answer. */
export async function runAgentSpawn(fields: SpawnFields): Promise<ActionResult> {
  const built = spawnArgs(fields);
  if (!built.ok) return { text: built.error, bad: true };
  try {
    const result = await exec("agent_spawn", built.args);
    return actionResult(result, { emptyText: "The pod accepted the spawn and returned no details." });
  } catch (error) {
    return { text: errorText(error), bad: true };
  }
}

/** Call agent_kill and classify the answer. */
export async function runAgentKill(id: string): Promise<ActionResult> {
  const built = killArgs(id);
  if (!built.ok) return { text: built.error, bad: true };
  try {
    const result = await exec("agent_kill", built.args);
    return actionResult(result, { emptyText: "The pod accepted the kill and returned no details." });
  } catch (error) {
    return { text: errorText(error), bad: true };
  }
}

/** Call agent_proto_list and keep both the plain result and the proto names. */
export async function runAgentProtoList(): Promise<{ out: ActionResult; names: string[] | null }> {
  try {
    const result = await exec("agent_proto_list", {});
    const parsed = actionResult(result, { emptyText: "The pod returned no protos." });
    if (parsed.bad) return { out: parsed, names: null };
    const names = readProtoNames(result);
    return {
      out: {
        text: names.length > 0 ? `${names.length} proto${names.length === 1 ? "" : "s"} found.` : "The pod returned no protos.",
        bad: false,
      },
      names,
    };
  } catch (error) {
    return { out: { text: errorText(error), bad: true }, names: null };
  }
}

/** Call agent_proto_load and keep its content when the pod sends it. */
export async function runAgentProtoLoad(name: string): Promise<{ out: ActionResult; content: string | null }> {
  const built = protoLoadArgs(name);
  if (!built.ok) return { out: { text: built.error, bad: true }, content: null };
  try {
    const result = await exec("agent_proto_load", built.args);
    const parsed = actionResult(result, { emptyText: `Loaded ${built.args.name}.` });
    if (parsed.bad) return { out: parsed, content: null };
    const content = protoContent(result);
    return { out: { text: content ? `Loaded ${built.args.name}.` : parsed.text, bad: false }, content };
  } catch (error) {
    return { out: { text: errorText(error), bad: true }, content: null };
  }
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
  canGetDetail?: boolean;
  emptyTitle?: string;
  emptyDetail?: string;
}

/** True when the pod applied a tenant filter to the agent_list answer. */
export function rosterTenantFiltered(result: unknown): boolean {
  if (!result || typeof result !== "object" || Array.isArray(result)) return false;
  const filter = (result as { tenantFilter?: unknown }).tenantFilter;
  if (!filter || typeof filter !== "object" || Array.isArray(filter)) return false;
  return (filter as { applied?: unknown }).applied === true;
}

/** Runtime budget reported by agent_get. */
export interface AgentBudget {
  steps?: number;
  elapsedMs?: number;
  callsLastMinute?: number;
  limits?: Record<string, number>;
  remainingSteps?: number | null;
  remainingMs?: number | null;
}

export interface AgentDetail {
  agentId: string;
  name?: string;
  role?: string;
  state?: string;
  brain?: string | null;
  workspace?: string | null;
  capabilities: string[] | null;
  created: number | null;
  lastSeen: number | null;
  budget: AgentBudget | null;
}

/** Returned agent_list refusal as a typed ApiError, else null. */
export function rosterRefusal(result: unknown): ApiError | null {
  const failure = actionFailure(result);
  if (!failure) return null;
  return new ApiError(failure.message, "refused", undefined, {
    ...(failure.code ? { code: failure.code } : {}),
  });
}

function finiteOrNull(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

/** Read one agent_get answer without inventing fields. */
export function parseAgentDetail(raw: unknown): AgentDetail | null {
  const root = raw && typeof raw === "object" && !Array.isArray(raw)
    ? (raw as { agent?: unknown }).agent ?? raw
    : null;
  if (!root || typeof root !== "object" || Array.isArray(root)) return null;
  const row = root as Record<string, unknown>;
  const agentId = String(row.id ?? row.agentId ?? "").trim();
  if (!agentId) return null;
  const budgetRow = row.budget && typeof row.budget === "object" && !Array.isArray(row.budget)
    ? (row.budget as Record<string, unknown>)
    : null;
  const limitsRow = budgetRow && budgetRow.limits && typeof budgetRow.limits === "object" && !Array.isArray(budgetRow.limits)
    ? (budgetRow.limits as Record<string, unknown>)
    : null;
  const limits: Record<string, number> = {};
  if (limitsRow) {
    for (const [key, value] of Object.entries(limitsRow)) {
      if (typeof value === "number" && Number.isFinite(value)) limits[key] = value;
    }
  }
  const capabilities = Array.isArray(row.capabilities)
    ? row.capabilities.filter((c): c is string => typeof c === "string" && c.trim().length > 0)
    : null;
  return {
    agentId,
    ...(typeof row.name === "string" && row.name.trim() ? { name: row.name.trim() } : {}),
    ...(typeof row.role === "string" && row.role.trim() ? { role: row.role.trim() } : {}),
    ...(typeof row.state === "string" && row.state.trim() ? { state: row.state.trim() } : {}),
    brain: typeof row.brain === "string" && row.brain.trim() ? row.brain.trim() : null,
    workspace: typeof row.workspace === "string" && row.workspace.trim() ? row.workspace.trim() : null,
    capabilities,
    created: finiteOrNull(row.created),
    lastSeen: finiteOrNull(row.lastSeen),
    budget: budgetRow
      ? {
          ...(finiteOrNull(budgetRow.steps) !== null ? { steps: budgetRow.steps as number } : {}),
          ...(finiteOrNull(budgetRow.elapsedMs) !== null ? { elapsedMs: budgetRow.elapsedMs as number } : {}),
          ...(finiteOrNull(budgetRow.callsLastMinute) !== null
            ? { callsLastMinute: budgetRow.callsLastMinute as number }
            : {}),
          ...(Object.keys(limits).length ? { limits } : {}),
          ...(budgetRow.remainingSteps === null || finiteOrNull(budgetRow.remainingSteps) !== null
            ? { remainingSteps: budgetRow.remainingSteps as number | null }
            : {}),
          ...(budgetRow.remainingMs === null || finiteOrNull(budgetRow.remainingMs) !== null
            ? { remainingMs: budgetRow.remainingMs as number | null }
            : {}),
        }
      : null,
  };
}

export function formatAgentTime(ms: number | null | undefined): string {
  if (typeof ms !== "number" || !Number.isFinite(ms) || ms <= 0) return "not reported";
  try {
    return new Date(ms).toISOString();
  } catch {
    return "not reported";
  }
}

function durationMs(ms: number | null | undefined): string {
  if (typeof ms !== "number" || !Number.isFinite(ms)) return "not reported";
  if (ms < 1000) return `${Math.max(0, Math.round(ms))} ms`;
  const sec = Math.floor(ms / 1000);
  if (sec < 60) return `${sec} s`;
  const min = Math.floor(sec / 60);
  return `${min} min ${sec % 60} s`;
}

export function AgentDetailPanel({
  agent,
  onClose,
  canGetDetail = true,
}: {
  agent: RosterAgent;
  onClose?: () => void;
  canGetDetail?: boolean;
}) {
  const [detail, setDetail] = useState<AgentDetail | null>(null);
  const [detailState, setDetailState] = useState<"loading" | "ok" | "error" | "unavailable">(
    canGetDetail ? "loading" : "unavailable",
  );
  const [detailError, setDetailError] = useState("");

  useEffect(() => {
    if (!canGetDetail) {
      setDetail(null);
      setDetailState("unavailable");
      return;
    }
    let alive = true;
    setDetail(null);
    setDetailState("loading");
    setDetailError("");
    exec("agent_get", { id: agent.agentId })
      .then((raw) => {
        if (!alive) return;
        const parsed = parseAgentDetail(raw);
        if (parsed) {
          setDetail(parsed);
          setDetailState("ok");
          return;
        }
        const failure = actionFailure(raw);
        setDetailError(
          failure
            ? `refused — ${failure.code ? `${failure.code}: ` : ""}${failure.message}`
            : "The pod sent an agent record this page could not read.",
        );
        setDetailState("error");
      })
      .catch((err: unknown) => {
        if (!alive) return;
        setDetailError(actionErrorText(err));
        setDetailState("error");
      });
    return () => {
      alive = false;
    };
  }, [agent.agentId, canGetDetail]);

  const show = detail ?? agent;
  const capabilities = detail?.capabilities;
  const budget = detail?.budget;
  return (
    <section
      className="mt-4 rounded-lg border border-line bg-surface p-4 text-sm"
      data-testid="agent-detail"
    >
      <div className="flex flex-wrap items-start justify-between gap-2">
        <Help text="The agent's record as the pod reports it. Missing fields show as not reported instead of a guess.">
          <h3 className="text-sm font-semibold">Agent details</h3>
        </Help>
        {onClose ? (
          <Help text="Close this detail panel and return to the roster.">
            <button
              type="button"
              onClick={onClose}
              className="rounded border border-line px-2 py-1 text-xs hover:bg-ink/5"
            >
              Close
            </button>
          </Help>
        ) : null}
      </div>
      <dl className="mt-3 grid gap-x-4 gap-y-2 text-xs sm:grid-cols-2">
        <div className="min-w-0">
          <dt className="text-[10px] uppercase tracking-wider text-ink-soft">
            <Help text="The agent's display name, if the pod reports one.">
              <span>Name</span>
            </Help>
          </dt>
          <dd className="break-words">{show.name ?? "not reported"}</dd>
        </div>
        <div className="min-w-0">
          <dt className="text-[10px] uppercase tracking-wider text-ink-soft">
            <Help text="The pod's stable id for this agent. Actions that name an agent use this id.">
              <span>Agent ID</span>
            </Help>
          </dt>
          <dd className="break-all font-mono">{agent.agentId}</dd>
        </div>
        <div className="min-w-0">
          <dt className="text-[10px] uppercase tracking-wider text-ink-soft">
            <Help text="The agent's role on this pod, such as builder or reviewer.">
              <span>Role</span>
            </Help>
          </dt>
          <dd className="break-words">{show.role ?? "not reported"}</dd>
        </div>
        <div className="min-w-0">
          <dt className="text-[10px] uppercase tracking-wider text-ink-soft">
            <Help text="The agent's current state as reported by the pod, such as running, idle, or failed.">
              <span>State</span>
            </Help>
          </dt>
          <dd className="break-words">{show.state ?? "not reported"}</dd>
        </div>
        <div className="min-w-0">
          <dt className="text-[10px] uppercase tracking-wider text-ink-soft">
            <Help text="Ready means this agent is set up to use MCP pod actions. Not enabled means it is not.">
              <span>MCP access</span>
            </Help>
          </dt>
          <dd>{agent.mcp ? "Ready" : "Not enabled"}</dd>
        </div>
        {detail?.brain ? (
          <div className="min-w-0">
            <dt className="text-[10px] uppercase tracking-wider text-ink-soft">
              <Help text="The brain this agent reads and writes.">
                <span>Brain</span>
              </Help>
            </dt>
            <dd className="break-words font-mono">{detail.brain}</dd>
          </div>
        ) : null}
        {detail?.workspace ? (
          <div className="min-w-0">
            <dt className="text-[10px] uppercase tracking-wider text-ink-soft">
              <Help text="The workspace this agent is assigned to, if any.">
                <span>Workspace</span>
              </Help>
            </dt>
            <dd className="break-words font-mono">{detail.workspace}</dd>
          </div>
        ) : null}
      </dl>

      {detailState === "loading" ? (
        <p className="mt-3 text-xs text-ink-soft">Loading capabilities, budget, and last seen from the door…</p>
      ) : null}
      {detailState === "error" ? (
        <p role="alert" className="mt-3 break-words rounded border border-err/40 bg-err/5 p-3 text-xs text-err">
          {detailError}
        </p>
      ) : null}
      {detailState === "unavailable" ? (
        <div
          className="mt-3 rounded border border-line bg-paper p-3 text-xs text-ink-soft"
          data-testid="agent-detail-gaps"
        >
          <p className="font-medium text-ink">Capabilities, budgets, and last seen need an operator seat</p>
          <p className="mt-1">Sign in with an admin account and bind an operator seat in Settings to load the full agent record.</p>
        </div>
      ) : null}
      {detailState === "ok" && detail ? (
        <div className="mt-3 space-y-3" data-testid="agent-detail-extra">
          <div className="rounded border border-line bg-paper p-3 text-xs">
            <Help text="Capabilities the agent may use. An explicit list limits delegation. No list means the agent inherits the process posture. An empty list denies capability-gated delegation.">
              <p className="font-medium">Capabilities</p>
            </Help>
            {capabilities === null ? (
              <p className="mt-1 text-ink-soft">
                No explicit list: this agent inherits the process posture (root delegation).
              </p>
            ) : capabilities && capabilities.length > 0 ? (
              <ul className="mt-1.5 flex flex-wrap gap-1.5">
                {capabilities.map((cap) => (
                  <li key={cap} className="rounded-full border border-line px-2 py-0.5 font-mono text-[10px]">
                    {cap}
                  </li>
                ))}
              </ul>
            ) : (
              <p className="mt-1 text-ink-soft">Empty list: every capability-gated delegation is denied.</p>
            )}
          </div>
          <div className="rounded border border-line bg-paper p-3 text-xs">
            <Help text="Steps, elapsed time, calls per minute, and remaining limits for this agent. A ceiling shows as no step or time ceiling when the pod sets none.">
              <p className="font-medium">Runtime budget</p>
            </Help>
            {budget ? (
              <dl className="mt-1.5 grid gap-x-4 gap-y-1 sm:grid-cols-2">
                <div>
                  <dt className="text-ink-soft">Steps</dt>
                  <dd className="font-mono">
                    {budget.steps ?? 0}
                    {typeof budget.limits?.maxSteps === "number" && budget.limits.maxSteps > 0
                      ? ` / ${budget.limits.maxSteps}`
                      : " (no step ceiling)"}
                  </dd>
                </div>
                <div>
                  <dt className="text-ink-soft">Elapsed</dt>
                  <dd className="font-mono">{durationMs(budget.elapsedMs)}</dd>
                </div>
                <div>
                  <dt className="text-ink-soft">Calls last minute</dt>
                  <dd className="font-mono">{budget.callsLastMinute ?? 0}</dd>
                </div>
                <div>
                  <dt className="text-ink-soft">Remaining</dt>
                  <dd className="font-mono">
                    {budget.remainingSteps === null || budget.remainingSteps === undefined
                      ? "no step ceiling"
                      : `${budget.remainingSteps} steps`}
                    {", "}
                    {budget.remainingMs === null || budget.remainingMs === undefined
                      ? "no time ceiling"
                      : durationMs(budget.remainingMs)}
                  </dd>
                </div>
              </dl>
            ) : (
              <p className="mt-1 text-ink-soft">Not reported by the door.</p>
            )}
          </div>
          <div className="rounded border border-line bg-paper p-3 text-xs">
            <Help text="When the pod last reported activity from this agent, and when the agent record was created.">
              <p className="font-medium">Last seen</p>
            </Help>
            <p className="mt-1 font-mono">{formatAgentTime(detail.lastSeen)}</p>
            {detail.created ? (
              <p className="mt-1 text-ink-soft">Created {formatAgentTime(detail.created)}</p>
            ) : null}
          </div>
        </div>
      ) : null}
    </section>
  );
}

/** Presentational roster: stats, filters, rows, and honest empty states. */
export function RosterView({
  items,
  query,
  stateFilter,
  onQueryChange,
  onStateFilterChange,
  onClearFilters,
  canGetDetail = true,
  emptyTitle = "No agents yet",
  emptyDetail,
}: RosterViewProps) {
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const stats = rosterStats(items);
  const visible = filterRoster(items, query, stateFilter);
  const stateOptions = Array.from(
    new Set(items.map((a) => (a.state?.trim() || "unknown"))),
  ).sort((a, b) => a.localeCompare(b));
  const hasFilters = query.trim().length > 0 || (!!stateFilter && stateFilter !== "all");
  const countText = `Showing ${visible.length} of ${items.length} ${items.length === 1 ? "agent" : "agents"}`;
  const selected = visible.find((agent) => agent.agentId === selectedId) ?? null;

  return (
    <div data-testid="roster-view">
      <div data-testid="roster-stats" className="grid grid-cols-2 gap-2 sm:grid-cols-4">
        <StatCard label={<Help text="Number of agents in the roster the pod returned."><span>Total</span></Help>} value={stats.total} />
        <StatCard label={<Help text="Agents in an active state such as running, ready, busy, or working."><span>Active</span></Help>} value={stats.active} />
        <StatCard label={<Help text="Agents in the idle state."><span>Idle</span></Help>} value={stats.idle} />
        <StatCard
          label={
            <Help text="MCP is the standard way agents call pod actions. This counts agents set up to use it.">
              <span>MCP ready</span>
            </Help>
          }
          value={stats.mcp}
        />
      </div>

      {stats.states.length > 0 ? (
        <div className="mt-3 flex flex-wrap items-center gap-1.5 text-[11px] text-ink-soft">
          <Help text="Count of agents in each state the pod reported. Unknown states stay named as the pod sent them.">
            <span className="font-semibold uppercase tracking-wider">By state</span>
          </Help>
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
            <Help text="Narrow the visible roster by name, id, role, or state. This only filters the list the pod returned.">
              <input
                type="search"
                aria-label="Search agents"
                value={query}
                onChange={(e) => onQueryChange?.(e.target.value)}
                placeholder="Search by name, ID, role, or state"
                className="min-w-[12rem] flex-1 rounded-md border border-line bg-paper px-2.5 py-1.5 text-sm outline-none focus:border-accent"
              />
            </Help>
            <Help text="Show only agents in one state, or show all states.">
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
            </Help>
            <Help text="Remove the search text and state filter to show every agent in the roster.">
              <button
                type="button"
                onClick={() => onClearFilters?.()}
                disabled={!hasFilters}
                className="rounded border border-line px-2 py-1.5 text-xs hover:bg-ink/5 disabled:opacity-50"
              >
                Clear filters
              </button>
            </Help>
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
            title={emptyTitle}
            detail={
              <p className="mt-1 text-ink-soft">
                {emptyDetail ??
                  "No agents are registered on this pod yet. When a crew member joins, it will show up here."}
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
                  <Help text="Open this agent's detail panel. Some fields need an operator seat and say so.">
                    <button
                      type="button"
                      onClick={() => setSelectedId(a.agentId)}
                      aria-label={`Details for ${a.name ?? a.agentId}`}
                      className="rounded border border-line px-2 py-0.5 text-[11px] hover:bg-ink/5"
                    >
                      Details
                    </button>
                  </Help>
                </span>
              </li>
            ))}
          </ul>
        )}
      </div>
      {selected ? (
        <AgentDetailPanel
          key={selected.agentId}
          agent={selected}
          onClose={() => setSelectedId(null)}
          canGetDetail={canGetDetail}
        />
      ) : null}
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

type ActionOut = { text: string; bad: boolean } | null;

function ActionOutView({ out }: { out: ActionOut }) {
  if (!out) return null;
  return (
    <pre
      role={out.bad ? "alert" : "status"}
      aria-live="polite"
      className={`mt-2 overflow-auto whitespace-pre-wrap break-words rounded border px-2 py-1.5 font-mono text-[11px] ${out.bad ? "border-err/40 text-err" : "border-line text-ink-soft"}`}
    >
      {out.text}
    </pre>
  );
}

const SPAWN_FIELDS: Array<{ key: keyof SpawnFields; label: string; placeholder: string }> = [
  { key: "name", label: "Name", placeholder: "Ada" },
  { key: "role", label: "Role", placeholder: "builder" },
  { key: "parent", label: "Parent agent ID", placeholder: "parent-agent-id" },
  { key: "brain", label: "Brain", placeholder: "vant" },
  { key: "team", label: "Team", placeholder: "team-id" },
  { key: "roleId", label: "Role ID", placeholder: "role-id" },
  { key: "reportsTo", label: "Reports to", placeholder: "agent-id" },
];

const SPAWN_HELP: Record<string, string> = {
  name: "Display name for the new agent. Optional.",
  role: "Role for the agent, such as builder or reviewer. Optional.",
  parent: "Id of the parent agent. Needed when you set capabilities or want the new agent to inherit from a parent.",
  brain: "Brain the agent should use. Optional; leave empty for the default brain.",
  team: "Team the agent joins. Optional.",
  roleId: "Role id to bind the agent to. Optional.",
  reportsTo: "Agent id this agent reports to. Optional.",
};

function SpawnPanel({ onChanged }: { onChanged: () => void }) {
  const [fields, setFields] = useState<SpawnFields>({
    name: "",
    role: "",
    parent: "",
    brain: "",
    team: "",
    roleId: "",
    reportsTo: "",
    capabilities: "",
  });
  const [busy, setBusy] = useState(false);
  const [out, setOut] = useState<ActionOut>(null);

  const setField = (key: keyof SpawnFields, value: string) => {
    setFields((previous) => ({ ...previous, [key]: value }));
  };

  async function submit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const built = spawnArgs(fields);
    if (!built.ok) {
      setOut({ text: built.error, bad: true });
      return;
    }
    setBusy(true);
    try {
      const out = await runAgentSpawn(fields);
      setOut(out);
      if (!out.bad) onChanged();
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="mt-4 rounded-lg border border-line bg-surface p-4" data-testid="agent-spawn">
      <Help text="Create a new agent on this pod through agent_spawn. The pod checks the request and returns the new agent or a typed refusal.">
        <h3 className="text-sm font-semibold">Spawn an agent</h3>
      </Help>
      <p className="mt-1 text-xs text-ink-soft">
        The pod checks the request and returns the new agent or a typed refusal.
        Capabilities need a parent agent; leave them empty to inherit the parent set.
      </p>
      <form onSubmit={submit} className="mt-3 grid gap-2 sm:grid-cols-2">
        {SPAWN_FIELDS.map((field) => (
          <FieldLabel
            key={field.key}
            className="text-xs text-ink-soft"
            htmlFor={`agent-spawn-${field.key}`}
            label={<><span>{field.label}</span></>}
            help={SPAWN_HELP[field.key] ?? field.label}
          >
            <input
              id={`agent-spawn-${field.key}`}
              value={fields[field.key]}
              onChange={(event) => setField(field.key, event.target.value)}
              placeholder={field.placeholder}
              className="mt-1 w-full rounded border border-line bg-paper px-2 py-1.5 text-sm"
            />
          </FieldLabel>
        ))}
        <FieldLabel
          className="text-xs text-ink-soft sm:col-span-2"
          htmlFor="agent-spawn-capabilities"
          label={<><span>Capabilities (comma-separated, optional)</span></>}
          help="Comma-separated capabilities for the new agent. Optional. Capabilities need a parent agent; leave empty to inherit the parent set."
        >
          <input
            id="agent-spawn-capabilities"
            value={fields.capabilities}
            onChange={(event) => setField("capabilities", event.target.value)}
            placeholder="canRead, canWrite"
            className="mt-1 w-full rounded border border-line bg-paper px-2 py-1.5 text-sm"
          />
        </FieldLabel>
        <Help text="Send the spawn request to the pod. This changes the pod and needs an operator seat.">
          <button
            type="submit"
            disabled={busy}
            className="mt-1 w-full rounded bg-accent px-3 py-2 text-sm font-medium text-paper hover:bg-accent-deep disabled:opacity-50 sm:w-auto"
          >
            {busy ? "Spawning…" : "Spawn agent"}
          </button>
        </Help>
      </form>
      <ActionOutView out={out} />
    </section>
  );
}

function KillPanel({ onChanged }: { onChanged: () => void }) {
  const [id, setId] = useState("");
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const [out, setOut] = useState<ActionOut>(null);

  async function kill() {
    const built = killArgs(id);
    if (!built.ok) {
      setOut({ text: built.error, bad: true });
      return;
    }
    if (!confirming) {
      setConfirming(true);
      setOut(null);
      return;
    }
    setBusy(true);
    try {
      const out = await runAgentKill(id);
      setOut(out);
      if (!out.bad) {
        setId("");
        onChanged();
      }
    } finally {
      setBusy(false);
      setConfirming(false);
    }
  }

  return (
    <section className="mt-4 rounded-lg border border-line bg-surface p-4" data-testid="agent-kill">
      <Help text="Stop an agent on this pod through agent_kill. The first click asks for confirmation; the second sends the request. This ends the agent and cannot be undone.">
        <h3 className="text-sm font-semibold">Kill an agent</h3>
      </Help>
      <p className="mt-1 text-xs text-ink-soft">
        This stops the agent. The first click asks for confirmation; the second sends the request.
      </p>
      <FieldLabel
        className="mt-3 block text-xs text-ink-soft"
        htmlFor="agent-kill-id"
        label={<><span>Agent ID</span></>}
        help="The id of the agent to stop. Required. Changing it cancels a pending confirmation."
      >
        <input
          id="agent-kill-id"
          value={id}
          onChange={(event) => {
            setId(event.target.value);
            setConfirming(false);
          }}
          placeholder="agent-id"
          className="mt-1 w-full rounded border border-line bg-paper px-2 py-1.5 text-sm"
        />
      </FieldLabel>
      <div className="mt-2 flex flex-wrap gap-2">
        <Help text={confirming ? "Send agent_kill for this id now. The agent stops and cannot be restored from this page." : "First click asks for confirmation. The next click stops the agent."}>
          <button
            type="button"
            onClick={() => void kill()}
            disabled={busy}
            className="rounded border border-err/40 px-3 py-1.5 text-xs font-medium text-err hover:bg-err/5 disabled:opacity-50"
          >
            {busy ? "Killing…" : confirming ? "Confirm kill" : "Kill agent"}
          </button>
        </Help>
        {confirming ? (
          <Help text="Keep the agent running and clear the pending confirmation.">
            <button
              type="button"
              onClick={() => setConfirming(false)}
              className="rounded border border-line px-3 py-1.5 text-xs hover:bg-ink/5"
            >
              Cancel
            </button>
          </Help>
        ) : null}
      </div>
      <ActionOutView out={out} />
    </section>
  );
}

function ProtoPanel({ canList, canLoad }: { canList: boolean; canLoad: boolean }) {
  const [names, setNames] = useState<string[] | null>(null);
  const [name, setName] = useState("");
  const [content, setContent] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [out, setOut] = useState<ActionOut>(null);

  async function list() {
    setBusy(true);
    try {
      const run = await runAgentProtoList();
      setNames(run.names);
      setOut(run.out);
    } finally {
      setBusy(false);
    }
  }

  async function load() {
    const built = protoLoadArgs(name);
    if (!built.ok) {
      setOut({ text: built.error, bad: true });
      return;
    }
    setBusy(true);
    try {
      const run = await runAgentProtoLoad(name);
      setContent(run.content);
      setOut(run.out);
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="mt-4 rounded-lg border border-line bg-surface p-4" data-testid="agent-protos">
      <Help text="Agent proto templates offered by this pod. List the names, then load one to read its definition. Proto tools are read-only.">
        <h3 className="text-sm font-semibold">Agent protos</h3>
      </Help>
      <p className="mt-1 text-xs text-ink-soft">
        List the protos this pod offers, then load one to read its definition.
      </p>
      <div className="mt-3 flex flex-wrap items-end gap-2">
        {canList ? (
          <Help text="Ask the pod for its agent proto list.">
            <button
              type="button"
              onClick={() => void list()}
              disabled={busy}
              className="rounded border border-line px-3 py-1.5 text-xs hover:bg-ink/5 disabled:opacity-50"
            >
              {busy ? "Working…" : "List protos"}
            </button>
          </Help>
        ) : null}
        {canLoad ? (
          <>
            <FieldLabel
              className="min-w-0 flex-1 text-xs text-ink-soft"
              htmlFor="agent-proto-name"
              label={<><span>Proto name</span></>}
              help="Name of the agent proto to load. Pick one from the list or type its name."
            >
              <input
                id="agent-proto-name"
                value={name}
                onChange={(event) => setName(event.target.value)}
                placeholder="proto-name"
                className="mt-1 w-full rounded border border-line bg-paper px-2 py-1.5 text-sm"
              />
            </FieldLabel>
            <Help text="Read the selected proto definition from the pod. This does not change any agent.">
              <button
                type="button"
                onClick={() => void load()}
                disabled={busy}
                className="rounded bg-accent px-3 py-1.5 text-xs font-medium text-paper hover:bg-accent-deep disabled:opacity-50"
              >
                {busy ? "Loading…" : "Load proto"}
              </button>
            </Help>
          </>
        ) : null}
      </div>
      {names && names.length > 0 ? (
        <Help text="Proto names the pod returned. Select one to fill the Proto name field, then load it to read its definition.">
          <ul className="mt-2 flex flex-wrap gap-1.5" aria-label="Agent protos">
            {names.map((proto) => (
              <li key={proto}>
                <button
                  type="button"
                  onClick={() => setName(proto)}
                  className="rounded-full border border-line bg-paper px-2 py-0.5 font-mono text-[11px] hover:bg-ink/5"
                >
                  {proto}
                </button>
              </li>
            ))}
          </ul>
        </Help>
      ) : null}
      {content ? (
        <pre className="mt-2 max-h-64 overflow-auto whitespace-pre-wrap break-words rounded border border-line bg-paper p-2 font-mono text-[11px]">
          {content}
        </pre>
      ) : null}
      <ActionOutView out={out} />
    </section>
  );
}

export function AgentActions({
  canSpawn = true,
  canKill = true,
  canProtoList = true,
  canProtoLoad = true,
  onChanged,
}: {
  canSpawn?: boolean;
  canKill?: boolean;
  canProtoList?: boolean;
  canProtoLoad?: boolean;
  onChanged: () => void;
}) {
  if (!canSpawn && !canKill && !canProtoList && !canProtoLoad) return null;
  const hasWrites = canSpawn || canKill;
  return (
    <section className="mt-6" data-testid="agent-actions">
      <Help text="Actions that change agents on this pod. The door checks each action and shows its answer.">
        <h2 className="text-sm font-semibold">Manage agents</h2>
      </Help>
      <p className="mt-1 text-xs text-ink-soft">
        {hasWrites
          ? "These actions change the pod. The door checks each one and shows its answer."
          : "List the protos this pod offers and load one to read its definition. The door checks each call and shows its answer."}
      </p>
      {canSpawn ? <SpawnPanel onChanged={onChanged} /> : null}
      {canKill ? <KillPanel onChanged={onChanged} /> : null}
      {canProtoList || canProtoLoad ? (
        <ProtoPanel canList={canProtoList} canLoad={canProtoLoad} />
      ) : null}
    </section>
  );
}

function AgentActionsPanel({
  operatorSeat,
  onChanged,
}: {
  operatorSeat: boolean;
  onChanged: () => void;
}) {
  const toolsQ = useToolsQuery();
  if (toolsQ.isPending) return <PanelSkeleton rows={2} />;
  if (toolsQ.isError) {
    return (
      <div className="mt-6">
        <Refusal error={toolsQ.error as ApiError} onRetry={() => toolsQ.refetch()} />
      </div>
    );
  }
  const caps = (toolsQ.data?.tools ?? []).filter((tool) => tool.allowed !== false);
  const names = new Set(caps.map((tool) => tool.name));
  const capFor = (name: string) => caps.find((tool) => tool.name === name);
  const isReadable = (name: string) => {
    const cap = capFor(name);
    return !!cap && (operatorSeat || cap.guestClass === "read");
  };
  const canSpawn = operatorSeat && names.has("agent_spawn");
  const canKill = operatorSeat && names.has("agent_kill");
  const canProtoList = isReadable("agent_proto_list");
  const canProtoLoad = isReadable("agent_proto_load");
  const hasLockedSpawnKill =
    !operatorSeat && (names.has("agent_spawn") || names.has("agent_kill"));
  const hasLockedProto =
    !operatorSeat &&
    ["agent_proto_list", "agent_proto_load"].some((name) => {
      const cap = capFor(name);
      return !!cap && cap.guestClass !== "read";
    });
  const hasLocked = hasLockedSpawnKill || hasLockedProto;
  const anyAction = canSpawn || canKill || canProtoList || canProtoLoad;
  if (!anyAction && !hasLocked) {
    return (
      <section
        className="mt-6 rounded-lg border border-line bg-surface p-4 text-sm"
        data-testid="agent-actions-unavailable"
      >
        <p className="font-medium">This pod offers no agent management tools</p>
        <p className="mt-1 text-ink-soft">
          The door did not list spawn, kill, or proto actions for this seat.
        </p>
      </section>
    );
  }
  return (
    <>
      {hasLocked ? (
        <section
          className="mt-6 rounded-lg border border-line bg-surface p-4 text-sm"
          data-testid="agent-actions-gate"
        >
          <p className="font-medium">Managing agents needs an operator seat</p>
          <p className="mt-1 text-ink-soft">
            Your current seat can read the roster
            {canProtoList || canProtoLoad ? " and list or load agent protos" : ""}
            {" "}but cannot spawn or kill agents. Sign in with an admin account
            and bind an operator seat in Settings to manage agents.
          </p>
        </section>
      ) : null}
      {anyAction ? (
        <AgentActions
          canSpawn={canSpawn}
          canKill={canKill}
          canProtoList={canProtoList}
          canProtoLoad={canProtoLoad}
          onChanged={onChanged}
        />
      ) : null}
    </>
  );
}

type Probe =
  | { kind: "loading" }
  | { kind: "ok"; items: RosterAgent[]; filtered: boolean }
  | { kind: "down"; err: ApiError };

export default function Agents() {
  const [probe, setProbe] = useState<Probe>({ kind: "loading" });
  const [attempt, setAttempt] = useState(0);
  const [query, setQuery] = useState("");
  const [stateFilter, setStateFilter] = useState("all");
  const open = useDoorOpen();
  const operatorSeat = useOperatorSeat();

  useEffect(() => {
    if (!open) return;
    let alive = true;
    setProbe({ kind: "loading" });
    exec("agent_list")
      .then((r) => {
        if (!alive) return;
        const refused = rosterRefusal(r);
        if (refused) {
          setProbe({ kind: "down", err: refused });
          return;
        }
        setProbe({
          kind: "ok",
          items: extractRoster(r),
          filtered: rosterTenantFiltered(r),
        });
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
  }, [attempt, open]);

  const refresh = () => setAttempt((a) => a + 1);

  const clearFilters = () => {
    setQuery("");
    setStateFilter("all");
  };

  return (
    <div>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <Help text="See which agents are on this pod, their state, and recent activity. Roster reads and agent actions are gated by your seat.">
          <h1 className="text-lg font-semibold">Agents</h1>
        </Help>
        {open ? (
          <Help text="Ask the pod for the agent roster and agent tools again.">
            <button
              type="button"
              onClick={refresh}
              disabled={probe.kind === "loading"}
              className="rounded border border-line px-2 py-1 text-xs hover:bg-ink/5 disabled:opacity-50"
            >
              Refresh
            </button>
          </Help>
        ) : null}
      </div>
      <p className="mt-1 text-sm text-ink-soft">
        See which agents are on this pod, what they do, and whether they are working.
        Search and state filters only narrow the list you see.
      </p>

      {!open ? (
        <div className="mt-4">
          <NotConnected why="No account is signed in yet. Sign in or connect a seat to see this pod's agent roster." />
        </div>
      ) : (
        <>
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
                canGetDetail={operatorSeat}
                emptyTitle={probe.filtered ? "No agents visible to this seat" : undefined}
                emptyDetail={
                  probe.filtered
                    ? "The pod filtered the agent roster for this guest, so no agents are visible here. Sign in with an admin account and bind an operator seat to see every agent on this pod."
                    : undefined
                }
              />
            )}
          </div>

          <AgentActionsPanel operatorSeat={operatorSeat} onChanged={refresh} />
        </>
      )}

      <p className="mt-6 text-xs text-ink-soft">
        Related: <AppLink to="/workbench">Workbench</AppLink> shows each agent&apos;s seat on a task tree
        with session events the pod itself emits. <AppLink to="/work">Work</AppLink> assigns work orders.
      </p>
    </div>
  );
}
