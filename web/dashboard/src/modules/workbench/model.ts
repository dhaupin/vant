import type { PodAuditEntry } from "../audit";
import type { RosterAgent } from "../agents";
import type { BoardEvent } from "../../frame/events";

/**
 * Pure workbench model helpers (prd-web.md C5).
 *
 * Task trees come from real `work:assigned` / `work:refused` audit rows, the
 * per-task agent seat joins the real `agent_list` roster, and live events are
 * filtered from the frame's one SSE fanout. Branch/sync reads stay at the
 * workspace level the pod reports; nothing is mapped to a task unless the pod
 * actually reported that link.
 */

export type ToolAccess = "usable" | "locked" | "refused" | "absent";

export interface AccessTool {
  name?: string;
  allowed?: boolean;
  guestClass?: string;
}

/** Same gate every dashboard module uses: operator seat or door read-class. */
export function toolAccess(tools: AccessTool[], name: string, operatorSeat: boolean): ToolAccess {
  const cap = tools.find((tool) => tool.name === name);
  if (!cap) return "absent";
  if (cap.allowed === false) return "refused";
  if (operatorSeat) return "usable";
  return cap.guestClass === "read" ? "usable" : "locked";
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function textOrNull(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function numberOrNull(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function boolOrNull(value: unknown): boolean | null {
  return typeof value === "boolean" ? value : null;
}

function unwrap(raw: unknown): unknown {
  let value = raw;
  for (let i = 0; i < 2; i += 1) {
    if (!isRecord(value) || !("result" in value)) break;
    value = value.result;
  }
  return value;
}

function entryIndex(entries: PodAuditEntry[]): Map<PodAuditEntry, number> {
  const map = new Map<PodAuditEntry, number>();
  entries.forEach((entry, index) => map.set(entry, index));
  return map;
}

function newestEntryFirst(entries: PodAuditEntry[], indexOf: Map<PodAuditEntry, number>): PodAuditEntry[] {
  return entries.slice().sort((a, b) => {
    if (a.at !== null && b.at !== null && a.at !== b.at) return b.at - a.at;
    if (a.at !== null && b.at === null) return -1;
    if (a.at === null && b.at !== null) return 1;
    if (a.seq !== null && b.seq !== null && a.seq !== b.seq) return b.seq - a.seq;
    return (indexOf.get(b) ?? 0) - (indexOf.get(a) ?? 0);
  });
}

export interface WorkTask {
  workId: string;
  task: string | null;
  agentId: string | null;
  agentName: string | null;
  status: "assigned" | "refused";
  code: string | null;
  budget: number | null;
  hold: boolean | null;
  delegated: boolean | null;
  eraFolded: boolean | null;
  timestamp: string | null;
  at: number | null;
  seq: number | null;
  hash: string | null;
  entries: PodAuditEntry[];
  refusals: PodAuditEntry[];
}

function workData(entry: PodAuditEntry): Record<string, unknown> {
  return isRecord(entry.data) ? entry.data : {};
}

function isWorkOutcome(entry: PodAuditEntry): boolean {
  return entry.action === "work:assigned" || entry.action === "work:refused";
}

/**
 * Build tasks from the pod's audit ledger. Only entries with an explicit
 * workId are grouped; an entry carrying work:assigned/work:refused without a
 * workId is ignored rather than assigned a made-up identity.
 */
export function normalizeWorkTasks(entries: PodAuditEntry[]): WorkTask[] {
  const indexOf = entryIndex(entries);
  const workIds = new Set<string>();
  for (const entry of entries) {
    if (!isWorkOutcome(entry)) continue;
    const workId = textOrNull(workData(entry).workId);
    if (workId) workIds.add(workId);
  }

  const byWork = new Map<string, PodAuditEntry[]>();
  for (const entry of entries) {
    const workId = textOrNull(workData(entry).workId);
    if (!workId || !workIds.has(workId)) continue;
    const list = byWork.get(workId);
    if (list) list.push(entry);
    else byWork.set(workId, [entry]);
  }

  const tasks: { task: WorkTask; latest: PodAuditEntry }[] = [];
  for (const [workId, related] of byWork) {
    const outcomes = related.filter(isWorkOutcome);
    if (outcomes.length === 0) continue;
    const newest = newestEntryFirst(related, indexOf);
    const latest = newestEntryFirst(outcomes, indexOf)[0];
    const data = workData(latest);
    tasks.push({
      latest,
      task: {
        workId,
        task: textOrNull(data.task),
        agentId: textOrNull(data.agentId),
        agentName: textOrNull(data.agentName),
        status: latest.action === "work:assigned" ? "assigned" : "refused",
        code: textOrNull(data.code),
        budget: numberOrNull(data.budget),
        hold: boolOrNull(data.hold),
        delegated: boolOrNull(data.delegated),
        eraFolded: boolOrNull(data.eraFolded),
        timestamp: latest.timestamp,
        at: latest.at,
        seq: latest.seq,
        hash: latest.hash,
        entries: newest,
        refusals: newest.filter((entry) => entry.action === "work:refused"),
      },
    });
  }

  return tasks
    .sort((a, b) => {
      const aAt = a.latest.at;
      const bAt = b.latest.at;
      if (aAt !== null && bAt !== null && aAt !== bAt) return bAt - aAt;
      if (aAt !== null && bAt === null) return -1;
      if (aAt === null && bAt !== null) return 1;
      if (a.latest.seq !== null && b.latest.seq !== null && a.latest.seq !== b.latest.seq) {
        return b.latest.seq - a.latest.seq;
      }
      return (indexOf.get(b.latest) ?? 0) - (indexOf.get(a.latest) ?? 0);
    })
    .map((row) => row.task);
}

export interface AgentSeat {
  agentId: string | null;
  label: string;
  role: string | null;
  state: string | null;
  inRoster: boolean;
}

/** Join a task's reported agent to the real roster; never invent a state. */
export function taskAgentSeat(task: WorkTask, roster: RosterAgent[]): AgentSeat {
  const hit = task.agentId ? roster.find((agent) => agent.agentId === task.agentId) : undefined;
  if (hit) {
    return {
      agentId: hit.agentId,
      label: hit.name ?? hit.agentId,
      role: hit.role ?? null,
      state: hit.state ?? null,
      inRoster: true,
    };
  }
  return {
    agentId: task.agentId,
    label: task.agentName ?? task.agentId ?? "Unassigned",
    role: null,
    state: null,
    inRoster: false,
  };
}

export interface AgentSeatSummary {
  agentId: string;
  name: string;
  role: string | null;
  state: string | null;
  taskCount: number;
}

export function agentSeatSummaries(tasks: WorkTask[], roster: RosterAgent[]): AgentSeatSummary[] {
  const counts = new Map<string, number>();
  for (const task of tasks) {
    if (!task.agentId) continue;
    counts.set(task.agentId, (counts.get(task.agentId) ?? 0) + 1);
  }
  return roster.map((agent) => ({
    agentId: agent.agentId,
    name: agent.name ?? agent.agentId,
    role: agent.role ?? null,
    state: agent.state ?? null,
    taskCount: counts.get(agent.agentId) ?? 0,
  }));
}

export function parseBranchList(raw: unknown): string[] | null {
  const value = unwrap(raw);
  const rows = Array.isArray(value)
    ? value
    : isRecord(value) && Array.isArray(value.branches)
      ? value.branches
      : null;
  if (!rows) return null;
  return rows
    .map((row) => (typeof row === "string" ? row.trim() : ""))
    .filter(Boolean);
}

export function parseDirty(raw: unknown): boolean | null {
  const value = unwrap(raw);
  if (!isRecord(value) || typeof value.dirty !== "boolean") return null;
  return value.dirty;
}

export function parseChangedBrains(raw: unknown): string[] | null {
  const value = unwrap(raw);
  const rows = Array.isArray(value)
    ? value
    : isRecord(value) && Array.isArray(value.brains)
      ? value.brains
      : null;
  if (!rows) return null;
  return rows
    .map((row) => (typeof row === "string" ? row.trim() : ""))
    .filter(Boolean);
}

export interface SyncProviderRow {
  name: string;
  connected: boolean | null;
  branches: number | null;
  current: string | null;
  error: string | null;
  code: string | null;
}

export interface SyncStatusModel {
  enabled: boolean | null;
  providerCount: number | null;
  providers: SyncProviderRow[];
  detailed: boolean;
}

/**
 * Read the real `vant_sync_status` answer. The pod's current wrapper returns
 * `{ enabled, providers: <count> }`; a detailed provider map is also accepted
 * when a pod returns it. Missing fields stay null and no provider state is
 * invented.
 */
export function parseSyncStatus(raw: unknown): SyncStatusModel | null {
  const value = unwrap(raw);
  if (!isRecord(value)) return null;
  const enabled = boolOrNull(value.enabled);
  if (isRecord(value.providers)) {
    const providers = Object.entries(value.providers)
      .map(([name, row]) => {
        const provider = isRecord(row) ? row : {};
        return {
          name,
          connected: boolOrNull(provider.connected),
          branches: numberOrNull(provider.branches),
          current: textOrNull(provider.current),
          error: textOrNull(provider.error),
          code: textOrNull(provider.code),
        };
      })
      .sort((a, b) => a.name.localeCompare(b.name));
    return { enabled, providerCount: providers.length, providers, detailed: true };
  }
  if (
    typeof value.providers === "number" &&
    Number.isFinite(value.providers) &&
    value.providers >= 0
  ) {
    return {
      enabled,
      providerCount: Math.floor(value.providers),
      providers: [],
      detailed: false,
    };
  }
  return null;
}

export const WORKBENCH_EVENT_FAMILIES = ["task", "agent", "msg", "audit", "stream"] as const;
const WORKBENCH_FAMILY_SET = new Set<string>(WORKBENCH_EVENT_FAMILIES);

/** Recent live events from the one SSE fanout, newest first. */
export function workbenchEvents(ring: BoardEvent[], limit = 50): BoardEvent[] {
  return ring
    .filter((event) => WORKBENCH_FAMILY_SET.has(event.family))
    .slice()
    .reverse()
    .slice(0, limit);
}

export function eventRawRecord(raw: unknown): Record<string, unknown> | null {
  return isRecord(raw) ? raw : null;
}

/** One-line event summary from the tapped fields only. */
export function eventSummary(raw: unknown): string {
  const row = eventRawRecord(raw);
  if (!row) return typeof raw === "string" ? raw : "event";
  const type = textOrNull(row.tapType) ?? "event";
  const fields = [
    "agentId",
    "taskId",
    "id",
    "channel",
    "tool",
    "status",
    "state",
    "role",
    "name",
    "reason",
    "op",
    "stream",
  ];
  const parts: string[] = [];
  for (const key of fields) {
    const value = row[key];
    if (typeof value === "string" && value.trim()) parts.push(`${key}=${value.trim()}`);
    else if (typeof value === "number" && Number.isFinite(value)) parts.push(`${key}=${value}`);
  }
  const text = parts.length > 0 ? `${type} · ${parts.join(" · ")}` : type;
  return text.length > 180 ? `${text.slice(0, 179)}…` : text;
}

/** Match live events to a task only by fields the pod reports. */
export function eventMatchesTask(event: BoardEvent, task: WorkTask): boolean {
  const row = eventRawRecord(event.raw);
  if (!row) return false;
  const ids = [row.workId, row.taskId, row.id].filter((v): v is string => typeof v === "string" && v.trim().length > 0);
  if (ids.includes(task.workId)) return true;
  const agentId = textOrNull(row.agentId);
  return !!agentId && !!task.agentId && agentId === task.agentId;
}

export function eventTime(at: number): string {
  if (!Number.isFinite(at)) return "time not reported";
  const d = new Date(at);
  return Number.isNaN(d.getTime()) ? String(at) : d.toISOString();
}

/** Read a tool payload's refusal shape before parsing its success shape. */
export function readToolFailure(raw: unknown): { message: string; code?: string } | null {
  if (!isRecord(raw)) return null;
  const code = textOrNull(raw.code) ?? undefined;
  const error = textOrNull(raw.error) ?? textOrNull(raw.reason);
  if (raw.ok !== false && !error && !code) return null;
  return {
    message: error ?? "the pod refused this call",
    ...(code ? { code } : {}),
  };
}
