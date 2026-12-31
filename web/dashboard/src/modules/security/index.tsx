import { useEffect, useState, type ReactNode } from "react";
import { ApiError, exec } from "../../api";
import { Refusal, isPermissionError } from "../../frame/Refusal";
import { NotConnected, useDoorOpen, useOperatorSeat, useToolsQuery } from "../../frame/conn";
import { EmptyState, PanelSkeleton } from "../../frame/ui";
import { Help } from "../../frame/Tooltip";
import { actionErrorText, actionResult, type ActionResult } from "../../lib/action-result";
import { newestFirst, readAuditLedger, type PodAuditEntry } from "../audit";
import { FieldLabel } from "../../frame/FieldLabel";

/**
 * Module: security (catalog #29 at /security).
 * One page for the pod's security posture, using five existing reads:
 *   security_pipeline_report  wiring checks across pod modules
 *   guest_list                guest roster (roles, trust, capabilities)
 *   vant_audit_list           recent security-related audit entries
 *   nodes_list                registered nodes
 *   agora_nodes               mesh peers
 *   vant_sandbox_status       sandbox counters and uptime
 *   vant_framework_status     framework, brain, and action count
 *   vant_sudo_*               sudo layer, tasks, scopes, and seat-allowed actions
 *   vant_habitat_status       workspaces and row-level boundaries
 * Every card handles missing tools, refusals, empty lists, and loading on its
 * own. Pure helpers stay exported so tests pin the parsing and filtering.
 */

const TOOLS = {
  pipeline: "security_pipeline_report",
  guests: "guest_list",
  audit: "vant_audit_list",
  nodes: "nodes_list",
  peers: "agora_nodes",
} as const;

const INTRO =
  "A quick view of your pod's safety: checks, guests, recent security events, nodes, and peers. Each card shows the pod's answer, and a card that cannot load says why.";

/* ------------------------------------------------------------- shared types */

export interface CardProblem {
  message: string;
  code?: string;
  status?: number;
  retryAfterSeconds?: number;
  network?: boolean;
}

export type LoadState<T> =
  | { s: "loading" }
  | { s: "absent"; tool: string }
  | { s: "ok"; data: T }
  | { s: "down"; problem: CardProblem };

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function strOrNull(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function stringList(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const out: string[] = [];
  for (const item of value) {
    const text = strOrNull(item);
    if (text && !out.includes(text)) out.push(text);
  }
  return out;
}

/** Unwrap up to two { result } envelopes without touching plain answers. */
export function unwrapResult(raw: unknown): unknown {
  let value = raw;
  for (let i = 0; i < 2; i += 1) {
    if (!isRecord(value) || !("result" in value)) break;
    const inner = value.result;
    if (inner === undefined) break;
    value = inner;
  }
  return value;
}

/** Read a returned refusal object ({ error, code }) and keep its words. */
export function refusalOf(raw: unknown): CardProblem | null {
  const value = unwrapResult(raw);
  if (!isRecord(value)) return null;
  const message =
    strOrNull(value.error) ??
    strOrNull(value.reason) ??
    (value.ok === false ? strOrNull(value.message) : null);
  const code = strOrNull(value.code) ?? undefined;
  if (message) return code ? { message, code } : { message };
  if (value.ok === false) {
    return code
      ? { message: "The pod said no to this request.", code }
      : { message: "The pod said no to this request." };
  }
  return null;
}

/** Turn a thrown error or returned error into a card problem. */
export function cardProblem(error: unknown): CardProblem {
  if (error instanceof ApiError) {
    return {
      message: error.message,
      ...(typeof error.status === "number" ? { status: error.status } : {}),
      ...(typeof error.retryAfterSeconds === "number"
        ? { retryAfterSeconds: error.retryAfterSeconds }
        : {}),
      ...(error.kind === "network" ? { network: true } : {}),
    };
  }
  if (error instanceof Error) return { message: error.message };
  if (isRecord(error)) {
    const message = strOrNull(error.error) ?? strOrNull(error.message) ?? "The pod did not answer.";
    const code = strOrNull(error.code) ?? undefined;
    return code ? { message, code } : { message };
  }
  return { message: "The pod did not answer." };
}

function problemFromRead(read: { error: string; code?: string }): CardProblem {
  return read.code
    ? { message: read.error, code: read.code }
    : { message: read.error };
}

/* ------------------------------------------------------------- access posture */

const POSTURE_TOOLS = {
  sandbox: "vant_sandbox_status",
  framework: "vant_framework_status",
  sudoTasks: "vant_sudo_listTasks",
  sudoScopes: "vant_sudo_getScopes",
  sudoLayer: "vant_sudo_getLayerStatus",
  habitat: "vant_habitat_status",
} as const;

export const POSTURE_TOOL_NAMES = Object.values(POSTURE_TOOLS);

export interface SandboxStatus {
  active: number | null;
  reads: number | null;
  writes: number | null;
  uptimeMs: number | null;
  raw: unknown;
}

export interface FrameworkStatus {
  agent: string | null;
  version: string | null;
  enabled: boolean | null;
  brain: string | null;
  mcpTools: number | null;
  configMode: string | null;
  raw: unknown;
}

export interface SudoTask {
  id: string;
  scopes: string[];
  level: number | null;
  history: number | null;
}

export interface SudoTasks {
  tasks: SudoTask[];
  raw: unknown;
}

export interface SudoScopes {
  scopes: string[];
  raw: unknown;
}

export interface SudoLayer {
  name: string | null;
  type: string | null;
  enabled: boolean | null;
  raw: unknown;
}

export interface HabitatPosture {
  workspaceCount: number;
  workspaceNames: string[];
  currentWorkspace: string | null;
  boundaryCount: number | null;
  contextCount: number | null;
  inputCount: number | null;
  raw: unknown;
}

function numberOrNull(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function boolOrNull(value: unknown): boolean | null {
  return typeof value === "boolean" ? value : null;
}

/** Humanize a millisecond uptime without inventing a value. */
export function formatUptime(ms: number | null): string {
  if (ms === null) return "not reported";
  if (ms < 1000) return `${Math.max(0, Math.round(ms))} ms`;
  const seconds = Math.floor(ms / 1000);
  if (seconds < 60) return `${seconds} second${seconds === 1 ? "" : "s"}`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes} minute${minutes === 1 ? "" : "s"}`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours} hour${hours === 1 ? "" : "s"}`;
  const days = Math.floor(hours / 24);
  return `${days} day${days === 1 ? "" : "s"}`;
}

export function readSandboxStatus(raw: unknown): SandboxStatus | null {
  const value = unwrapResult(raw);
  if (!isRecord(value)) return null;
  if (!["active", "reads", "writes", "uptime"].some((key) => key in value)) return null;
  return {
    active: numberOrNull(value.active),
    reads: numberOrNull(value.reads),
    writes: numberOrNull(value.writes),
    uptimeMs: numberOrNull(value.uptime),
    raw: value,
  };
}

export function readFrameworkStatus(raw: unknown): FrameworkStatus | null {
  const value = unwrapResult(raw);
  const status = isRecord(value) && isRecord(value.status) ? value.status : value;
  if (!isRecord(status)) return null;
  if (!["agent", "version", "enabled", "brain", "mcp", "config"].some((key) => key in status)) {
    return null;
  }
  const mcp = isRecord(status.mcp) ? status.mcp : null;
  return {
    agent: strOrNull(status.agent),
    version: strOrNull(status.version),
    enabled: boolOrNull(status.enabled),
    brain: strOrNull(status.brain),
    mcpTools: mcp ? numberOrNull(mcp.tools) : null,
    configMode: strOrNull(status.config),
    raw: status,
  };
}

export function readSudoTasks(raw: unknown): SudoTasks | null {
  const value = unwrapResult(raw);
  const rows = Array.isArray(value)
    ? value
    : isRecord(value) && Array.isArray(value.tasks)
      ? value.tasks
      : null;
  if (!rows) return null;
  const tasks: SudoTask[] = [];
  for (const item of rows) {
    if (!isRecord(item)) continue;
    const id = strOrNull(item.id);
    if (!id) continue;
    tasks.push({
      id,
      scopes: stringList(item.scopes),
      level: numberOrNull(item.level),
      history: numberOrNull(item.history),
    });
  }
  return { tasks, raw: value };
}

export function readSudoScopes(raw: unknown): SudoScopes | null {
  const value = unwrapResult(raw);
  const scopes = Array.isArray(value)
    ? stringList(value)
    : isRecord(value) && Array.isArray(value.scopes)
      ? stringList(value.scopes)
      : null;
  return scopes ? { scopes, raw: value } : null;
}

export function readSudoLayer(raw: unknown): SudoLayer | null {
  const value = unwrapResult(raw);
  if (!isRecord(value)) return null;
  if (!["name", "type", "enabled"].some((key) => key in value)) return null;
  return {
    name: strOrNull(value.name),
    type: strOrNull(value.type),
    enabled: boolOrNull(value.enabled),
    raw: value,
  };
}

export function readHabitatPosture(raw: unknown): HabitatPosture | null {
  const value = unwrapResult(raw);
  if (!isRecord(value)) return null;
  const workspaces = Array.isArray(value.workspaces) ? value.workspaces : [];
  const workspaceNames: string[] = [];
  for (const item of workspaces) {
    const name = typeof item === "string"
      ? strOrNull(item)
      : isRecord(item)
        ? strOrNull(item.name) ?? strOrNull(item.id)
        : null;
    if (name && !workspaceNames.includes(name)) workspaceNames.push(name);
  }
  if (!["workspaces", "currentWorkspace", "boundaries", "contexts", "inputs"].some((key) => key in value)) {
    return null;
  }
  return {
    workspaceCount: workspaces.length,
    workspaceNames,
    currentWorkspace: strOrNull(value.currentWorkspace),
    boundaryCount: numberOrNull(value.boundaries),
    contextCount: numberOrNull(value.contexts),
    inputCount: numberOrNull(value.inputs),
    raw: value,
  };
}

function rawJson(value: unknown): string {
  try {
    const text = JSON.stringify(value, null, 2);
    return text === undefined ? String(value) : text;
  } catch {
    return String(value);
  }
}

function RawDetails({ value }: { value: unknown }) {
  return (
    <details className="mt-2 text-[10px] text-ink-soft">
      <summary className="cursor-pointer">Raw answer</summary>
      <pre className="mt-1 overflow-x-auto whitespace-pre-wrap break-words rounded bg-paper p-2 font-mono text-[10px]">
        {rawJson(value)}
      </pre>
    </details>
  );
}

function usePosture<T>(
  tool: string,
  parse: (raw: unknown) => T | null,
  enabled: boolean,
  refreshKey: number,
  attempt: number,
): LoadState<T> {
  const [state, setState] = useState<LoadState<T>>(
    enabled ? { s: "loading" } : { s: "absent", tool },
  );

  useEffect(() => {
    if (!enabled) {
      setState({ s: "absent", tool });
      return;
    }
    let alive = true;
    setState({ s: "loading" });
    exec(tool, {})
      .then((raw) => {
        if (!alive) return;
        const refused = refusalOf(raw);
        if (refused) {
          setState({ s: "down", problem: refused });
          return;
        }
        const data = parse(raw);
        if (!data) {
          setState({
            s: "down",
            problem: { message: "The pod sent a status this page could not read." },
          });
          return;
        }
        setState({ s: "ok", data });
      })
      .catch((err: unknown) => {
        if (alive) setState({ s: "down", problem: cardProblem(err) });
      });
    return () => {
      alive = false;
    };
  }, [tool, parse, enabled, refreshKey, attempt]);

  return state;
}

function PostureBody<T>({
  state,
  onRetry,
  children,
}: {
  state: LoadState<T>;
  onRetry: () => void;
  children: (data: T) => ReactNode;
}) {
  if (state.s === "loading") return <PanelSkeleton rows={2} />;
  if (state.s === "absent") return <MissingTool tool={state.tool} />;
  if (state.s === "down") {
    return (
      <ProblemView
        problem={state.problem}
        whyNetwork="The pod is not reachable, so this status cannot be shown."
        onRetry={onRetry}
      />
    );
  }
  return <>{children(state.data)}</>;
}

/* ------------------------------------------------------------ pipeline scan */

export interface PipelineModule {
  name: string;
  role: "entry" | "helper";
  wired: string[];
  readable: boolean;
}

export interface PipelineGroup {
  scanned: number;
  gated: number;
  unwired: string[];
}

export interface PipelineReport {
  scanned: number;
  modules: PipelineModule[];
  entryPoints: PipelineGroup;
  helpers: PipelineGroup;
  unwired: string[];
  exempt: string[];
  generatedAt: string | null;
}

export type PipelineRead =
  | { ok: true; report: PipelineReport }
  | { ok: false; error: string; code?: string };

function summarizePipelineGroup(modules: PipelineModule[]): PipelineGroup {
  const unwired = modules.filter((m) => m.wired.length === 0).map((m) => m.name);
  return { scanned: modules.length, gated: modules.length - unwired.length, unwired };
}

function readPipelineGroup(value: unknown, fallback: PipelineGroup): PipelineGroup {
  if (!isRecord(value)) return fallback;
  const count = (n: unknown, base: number) =>
    typeof n === "number" && Number.isFinite(n) ? Math.max(0, Math.floor(n)) : base;
  return {
    scanned: count(value.scanned, fallback.scanned),
    gated: count(value.gated, fallback.gated),
    unwired: Array.isArray(value.unwired) ? stringList(value.unwired) : fallback.unwired,
  };
}

export function readPipelineReport(raw: unknown): PipelineRead {
  const value = unwrapResult(raw);
  const refused = refusalOf(value);
  if (refused) return { ok: false, error: refused.message, ...(refused.code ? { code: refused.code } : {}) };
  if (!isRecord(value)) return { ok: false, error: "The pod returned no pipeline report." };

  const hasModules = Array.isArray(value.modules);
  const hasScanned = typeof value.scanned === "number" && Number.isFinite(value.scanned);
  if (!hasModules && !hasScanned) {
    return { ok: false, error: "The pod returned no pipeline report." };
  }

  const modules: PipelineModule[] = [];
  if (hasModules) {
    for (const item of value.modules as unknown[]) {
      if (!isRecord(item)) continue;
      const name = strOrNull(item.name);
      if (!name) continue;
      modules.push({
        name,
        role: item.role === "entry" ? "entry" : "helper",
        wired: stringList(item.wired),
        readable: item.readable !== false,
      });
    }
  }
  const entryPoints = readPipelineGroup(
    value.entryPoints,
    summarizePipelineGroup(modules.filter((m) => m.role === "entry")),
  );
  const helpers = readPipelineGroup(
    value.helpers,
    summarizePipelineGroup(modules.filter((m) => m.role === "helper")),
  );
  const unwired =
    "unwired" in value
      ? stringList(value.unwired)
      : modules.filter((m) => m.wired.length === 0).map((m) => m.name);
  const exempt = "exempt" in value ? stringList(value.exempt) : [];
  const scanned = hasScanned
    ? Math.max(0, Math.floor(value.scanned as number))
    : modules.length + exempt.length;

  return {
    ok: true,
    report: {
      scanned,
      modules,
      entryPoints,
      helpers,
      unwired,
      exempt,
      generatedAt: strOrNull(value.generatedAt),
    },
  };
}

/* ---------------------------------------------------------------- guest list */

export interface GuestRecord {
  id: string;
  name: string;
  role: string | null;
  trustLevel: string | null;
  scopeOwner: string | null;
  tools: string[] | null;
  revoked: boolean;
  expiresAt: number | null;
  lastSeenAt: number | null;
}

export type GuestStatus = "active" | "revoked" | "expired";

export function parseTime(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string") {
    const clean = value.trim();
    if (!clean) return null;
    if (/^\d+(?:\.\d+)?$/.test(clean)) {
      const n = Number(clean);
      return Number.isFinite(n) ? n : null;
    }
    const parsed = Date.parse(clean);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

export function normalizeGuests(raw: unknown): GuestRecord[] {
  const value = unwrapResult(raw);
  const rows: unknown[] = Array.isArray(value)
    ? value
    : isRecord(value) && Array.isArray(value.guests)
      ? value.guests
      : [];
  const out: GuestRecord[] = [];
  const seen = new Set<string>();
  for (const item of rows) {
    if (!isRecord(item)) continue;
    const id = strOrNull(item.id) ?? strOrNull(item.name);
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const revokedAt = item.revokedAt;
    const revoked =
      revokedAt !== null &&
      revokedAt !== undefined &&
      revokedAt !== false &&
      revokedAt !== "" &&
      revokedAt !== 0;
    out.push({
      id,
      name: strOrNull(item.name) ?? id,
      role: strOrNull(item.role),
      trustLevel: strOrNull(item.trustLevel),
      scopeOwner: strOrNull(item.scopeOwner),
      tools: Array.isArray(item.tools) ? stringList(item.tools) : null,
      revoked,
      expiresAt: parseTime(item.expiresAt),
      lastSeenAt: parseTime(item.lastSeenAt),
    });
  }
  return out;
}

export function guestStatus(
  guest: Pick<GuestRecord, "revoked" | "expiresAt">,
  now: number = Date.now(),
): GuestStatus {
  if (guest.revoked) return "revoked";
  if (guest.expiresAt !== null && guest.expiresAt <= now) return "expired";
  return "active";
}

export interface GuestSummary {
  total: number;
  active: number;
  revoked: number;
  expired: number;
  byRole: Array<{ role: string; count: number }>;
}

export function summarizeGuests(
  guests: GuestRecord[],
  now: number = Date.now(),
): GuestSummary {
  const counts = new Map<string, number>();
  const summary: GuestSummary = { total: guests.length, active: 0, revoked: 0, expired: 0, byRole: [] };
  for (const guest of guests) {
    const status = guestStatus(guest, now);
    summary[status] += 1;
    const role = guest.role ?? "unknown";
    counts.set(role, (counts.get(role) ?? 0) + 1);
  }
  summary.byRole = [...counts.entries()]
    .map(([role, count]) => ({ role, count }))
    .sort((a, b) => a.role.localeCompare(b.role));
  return summary;
}

export type GuestRead =
  | { ok: true; guests: GuestRecord[] }
  | { ok: false; error: string; code?: string };

export function readGuestRoster(raw: unknown): GuestRead {
  const value = unwrapResult(raw);
  const refused = refusalOf(value);
  if (refused) return { ok: false, error: refused.message, ...(refused.code ? { code: refused.code } : {}) };
  const hasList = Array.isArray(value) || (isRecord(value) && Array.isArray(value.guests));
  if (!hasList) return { ok: false, error: "The pod returned no guest list." };
  return { ok: true, guests: normalizeGuests(value) };
}

/* ----------------------------------------------------------- security events */

export const SECURITY_EVENT_RE =
  /(security|guest|auth|refus|denied|forbidden|revok|sudo|pipeline|login|sign[-_. ]?in|session|permission|block|token)/i;

function auditDataText(data: unknown): string {
  if (data === null || data === undefined) return "";
  if (typeof data === "string") return data;
  try {
    return JSON.stringify(data);
  } catch {
    return "";
  }
}

export function isSecurityEvent(entry: PodAuditEntry): boolean {
  return SECURITY_EVENT_RE.test(entry.action) || SECURITY_EVENT_RE.test(auditDataText(entry.data));
}

export interface SecurityEventResult {
  total: number;
  matched: number;
  entries: PodAuditEntry[];
}

export type SecurityAuditRead =
  | { ok: true; result: SecurityEventResult }
  | { ok: false; error: string; code?: string };

/** Read the pod ledger, keep security-related events newest first, and bound the list. */
export function securityAuditEntries(raw: unknown, limit: number = 20): SecurityAuditRead {
  const parsed = readAuditLedger(unwrapResult(raw));
  if (!parsed.ok) {
    return { ok: false, error: parsed.error, ...(parsed.code ? { code: parsed.code } : {}) };
  }
  const matched = newestFirst(parsed.entries).filter(isSecurityEvent);
  const safeLimit = Number.isFinite(limit) && limit > 0 ? Math.floor(limit) : 20;
  return {
    ok: true,
    result: {
      total: parsed.total,
      matched: matched.length,
      entries: matched.slice(0, safeLimit),
    },
  };
}

export function formatTime(value: number | null): string {
  if (value === null || !Number.isFinite(value)) return "time unknown";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "time unknown";
  return date.toISOString();
}

/* -------------------------------------------------------------- nodes/peers */

export interface SecurityNode {
  id: string;
  name: string;
  status: string | null;
  host: string | null;
  port: number | string | null;
}

export interface NodeCounts {
  total: number;
  alive: number;
  joining: number;
  dead: number;
}

function portOrNull(value: unknown): number | string | null {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim()) return value.trim();
  return null;
}

export function normalizeSecurityNodes(raw: unknown): SecurityNode[] {
  const value = unwrapResult(raw);
  const rows: unknown[] = Array.isArray(value)
    ? value
    : isRecord(value) && Array.isArray(value.nodes)
      ? value.nodes
      : [];
  const out: SecurityNode[] = [];
  const seen = new Set<string>();
  for (const item of rows) {
    if (!isRecord(item)) continue;
    const name = strOrNull(item.name);
    const id = strOrNull(item.id) ?? name;
    if (!id || !name || seen.has(id)) continue;
    seen.add(id);
    out.push({
      id,
      name,
      status: strOrNull(item.status)?.toLowerCase() ?? null,
      host: strOrNull(item.host),
      port: portOrNull(item.port),
    });
  }
  return out;
}

export function summarizeNodes(nodes: SecurityNode[]): NodeCounts {
  const counts: NodeCounts = { total: nodes.length, alive: 0, joining: 0, dead: 0 };
  for (const node of nodes) {
    if (node.status === "alive") counts.alive += 1;
    else if (node.status === "joining") counts.joining += 1;
    else if (node.status === "dead") counts.dead += 1;
  }
  return counts;
}

export function formatNodeAddress(node: Pick<SecurityNode, "host" | "port">): string | null {
  if (node.host && node.port !== null) return `${node.host}:${node.port}`;
  if (node.host) return node.host;
  if (node.port !== null) return `port ${node.port}`;
  return null;
}

export type NodeRead =
  | { ok: true; nodes: SecurityNode[] }
  | { ok: false; error: string; code?: string };

export function readNodeRoster(raw: unknown): NodeRead {
  const value = unwrapResult(raw);
  const refused = refusalOf(value);
  if (refused) return { ok: false, error: refused.message, ...(refused.code ? { code: refused.code } : {}) };
  const hasList = Array.isArray(value) || (isRecord(value) && Array.isArray(value.nodes));
  if (!hasList) return { ok: false, error: "The pod returned no node list." };
  return { ok: true, nodes: normalizeSecurityNodes(value) };
}

export interface SecurityPeer {
  key: string;
  name: string;
  id: string | null;
  url: string | null;
  status: string | null;
  pinned: boolean | null;
}

export interface PeerSelf {
  name: string | null;
  agentId: string | null;
  configured: boolean;
  listening: boolean;
}

export function normalizePeerSelf(raw: unknown): PeerSelf | null {
  const value = unwrapResult(raw);
  if (!isRecord(value)) return null;
  const self = isRecord(value.self)
    ? value.self
    : "configured" in value || "listening" in value
      ? value
      : null;
  if (!isRecord(self)) return null;
  return {
    name: strOrNull(self.name),
    agentId: strOrNull(self.agentId),
    configured: self.configured === true,
    listening: self.listening === true,
  };
}

export function normalizeSecurityPeers(raw: unknown): SecurityPeer[] {
  const value = unwrapResult(raw);
  const rows: unknown[] = Array.isArray(value)
    ? value
    : isRecord(value) && Array.isArray(value.peers)
      ? value.peers
      : [];
  const out: SecurityPeer[] = [];
  const seen = new Set<string>();
  for (const item of rows) {
    let peer: SecurityPeer | null = null;
    if (typeof item === "string") {
      const name = strOrNull(item);
      if (name) {
        peer = { key: name, name, id: null, url: null, status: null, pinned: null };
      }
    } else if (isRecord(item)) {
      const name = strOrNull(item.name) ?? strOrNull(item.id) ?? strOrNull(item.url);
      if (name) {
        const id = strOrNull(item.id);
        const url = strOrNull(item.url) ?? strOrNull(item.address);
        peer = {
          key: `${name}|${id ?? ""}|${url ?? ""}`,
          name,
          id,
          url,
          status: strOrNull(item.status)?.toLowerCase() ?? null,
          pinned: typeof item.pinned === "boolean" ? item.pinned : null,
        };
      }
    }
    if (peer && !seen.has(peer.key)) {
      seen.add(peer.key);
      out.push(peer);
    }
  }
  return out;
}

export interface PeerRoster {
  self: PeerSelf | null;
  peers: SecurityPeer[];
}

export type PeerRead =
  | { ok: true; roster: PeerRoster }
  | { ok: false; error: string; code?: string };

export function readPeerRoster(raw: unknown): PeerRead {
  const value = unwrapResult(raw);
  const refused = refusalOf(value);
  if (refused) return { ok: false, error: refused.message, ...(refused.code ? { code: refused.code } : {}) };
  const hasList = Array.isArray(value) || (isRecord(value) && Array.isArray(value.peers));
  if (!hasList) return { ok: false, error: "The pod returned no mesh peer list." };
  return {
    ok: true,
    roster: { self: normalizePeerSelf(value), peers: normalizeSecurityPeers(value) },
  };
}

/* ----------------------------------------------------------- presentational */

function CardShell({
  testId,
  title,
  description,
  source,
  help,
  children,
}: {
  testId: string;
  title: string;
  description: string;
  source: string;
  help?: string;
  children: ReactNode;
}) {
  return (
    <section
      className="min-w-0 rounded-lg border border-line bg-surface p-4"
      data-testid={testId}
    >
      <Help text={help ?? `${description} Source: ${source}.`}>
        <h2 className="text-sm font-semibold">{title}</h2>
      </Help>
      <p className="mt-1 text-xs text-ink-soft">{description}</p>
      <div className="mt-3">{children}</div>
      <details className="mt-3 text-[10px] text-ink-soft">
        <summary className="cursor-pointer">Where this data comes from</summary>
        <p className="mt-1 font-mono">{source}</p>
      </details>
    </section>
  );
}

function MissingTool({ tool }: { tool: string }) {
  return (
    <EmptyState
      title="This section is not available"
      detail={
        <p className="mt-1 text-ink-soft">
          You cannot use <span className="font-mono">{tool}</span> on this pod, so no
          data was read.
        </p>
      }
    />
  );
}

function ProblemView({
  problem,
  whyNetwork,
  onRetry,
}: {
  problem: CardProblem;
  whyNetwork: string;
  onRetry?: () => void;
}) {
  if (problem.network) {
    return <NotConnected why={whyNetwork} />;
  }
  const permissionDenied = isPermissionError({
    message: `${problem.message}${problem.code ? ` ${problem.code}` : ""}`,
    status: problem.status,
  });
  return (
    <div
      role="alert"
      data-testid="security-problem"
      className="rounded-md border border-err/40 bg-err/5 px-3 py-2 text-sm"
    >
      <p className="font-medium text-err">This section could not load</p>
      <p className="mt-1 text-ink-soft">{problem.message}</p>
      {problem.code ? (
        <p className="mt-1 font-mono text-[10px] text-ink-soft">{problem.code}</p>
      ) : null}
      {onRetry && !permissionDenied ? (
        <button
          type="button"
          onClick={onRetry}
          className="mt-2 rounded border border-line px-2 py-1 text-xs hover:bg-ink/5"
        >
          Try again
        </button>
      ) : null}
    </div>
  );
}

function CountTile({ label, value, help }: { label: string; value: number | string; help?: string }) {
  return (
    <div className="rounded-md border border-line bg-paper px-3 py-2">
      <p className="text-[10px] font-semibold uppercase tracking-wider text-ink-soft">
        {help ? <Help text={help}><span>{label}</span></Help> : label}
      </p>
      <p className="mt-0.5 text-lg font-semibold tabular-nums">{value}</p>
    </div>
  );
}

export function PipelineCard({
  state,
  onRetry,
  adminOnly = false,
}: {
  state: LoadState<PipelineReport>;
  onRetry?: () => void;
  adminOnly?: boolean;
}) {
  return (
    <CardShell
      testId="security-pipeline"
      title="Pipeline checks"
      description="See safety checks on outward-facing actions and shared helpers inside the pod."
      source={TOOLS.pipeline}
    >
      {adminOnly ? (
        <p className="text-sm text-ink-soft">
          Admin access is needed to read pipeline checks. Sign in with an admin
          account and bind an operator seat in Settings to view them.
        </p>
      ) : null}
      {!adminOnly && state.s === "loading" ? <PanelSkeleton rows={2} /> : null}
      {!adminOnly && state.s === "absent" ? <MissingTool tool={state.tool} /> : null}
      {!adminOnly && state.s === "down" ? (
        <ProblemView
          problem={state.problem}
          whyNetwork="The pod is not reachable, so the check results cannot be shown."
          onRetry={onRetry}
        />
      ) : null}
      {!adminOnly && state.s === "ok" ? (
        <div data-testid="security-pipeline-counts">
          <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
            <CountTile
              label="Entry points checked"
              help="Outward-facing actions with a safety-check import or gate call, out of all entry points scanned."
              value={`${state.data.entryPoints.gated}/${state.data.entryPoints.scanned}`}
            />
            <CountTile
              label="Helpers checked"
              help="Shared modules behind the pod's doors with a safety-check import or gate call, out of all helpers scanned."
              value={`${state.data.helpers.gated}/${state.data.helpers.scanned}`}
            />
            <CountTile
              label="Without checks"
              help="Modules the scan found without a safety-check import or gate call."
              value={state.data.unwired.length}
            />
            <CountTile
              label="Exempt by choice"
              help="Modules the operator exempted on purpose through the security.pipelineAllow config key."
              value={state.data.exempt.length}
            />
          </div>
          {state.data.scanned === 0 && state.data.modules.length === 0 ? (
            <p className="mt-2 text-xs text-ink-soft">The pod found no modules to check.</p>
          ) : null}
          {state.data.entryPoints.unwired.length > 0 ? (
            <details className="mt-2 text-xs text-ink-soft" data-testid="security-pipeline-entry-unwired">
              <summary className="cursor-pointer font-medium text-ink">
                Show {state.data.entryPoints.unwired.length} entry point
                {state.data.entryPoints.unwired.length === 1 ? "" : "s"} without safety checks
              </summary>
              <p className="mt-1.5 break-words">{state.data.entryPoints.unwired.join(", ")}.</p>
            </details>
          ) : null}
          {state.data.helpers.unwired.length > 0 ? (
            <details className="mt-2 text-xs text-ink-soft" data-testid="security-pipeline-helper-unwired">
              <summary className="cursor-pointer font-medium text-ink">
                Show {state.data.helpers.unwired.length} helper
                {state.data.helpers.unwired.length === 1 ? "" : "s"} without safety checks
              </summary>
              <p className="mt-1.5 break-words">{state.data.helpers.unwired.join(", ")}.</p>
            </details>
          ) : null}
          {state.data.unwired.length > 0 ? (
            <p className="mt-1.5 text-xs text-ink-soft">
              The scan looks for direct imports of sandbox, vaf, qos, or escrow, and
              calls to the shared gate helper. Entry points are actions other
              tools can call; helpers are shared modules that run inside the pod.
            </p>
          ) : state.data.scanned > 0 ? (
            <p className="mt-2 text-xs text-ink-soft">Every checked module has checks.</p>
          ) : null}
          {state.data.exempt.length > 0 ? (
            <p className="mt-1 text-xs text-ink-soft">
              Exempt by choice: {state.data.exempt.join(", ")}.
            </p>
          ) : null}
        </div>
      ) : null}
    </CardShell>
  );
}

export function GuestsCard({
  state,
  now,
  onRetry,
  adminOnly = false,
}: {
  state: LoadState<GuestRecord[]>;
  now?: number;
  onRetry?: () => void;
  adminOnly?: boolean;
}) {
  const summary = state.s === "ok" ? summarizeGuests(state.data, now) : null;
  return (
    <CardShell
      testId="security-guests"
      title="Guests"
      description="Guest tokens with their role, trust level, and permissions."
      source={TOOLS.guests}
    >
      {adminOnly ? (
        <p className="text-sm text-ink-soft">
          Admin access is needed to read the guest list. Sign in with an admin
          account and bind an operator seat in Settings to view it.
        </p>
      ) : null}
      {!adminOnly && state.s === "loading" ? <PanelSkeleton rows={2} /> : null}
      {!adminOnly && state.s === "absent" ? <MissingTool tool={state.tool} /> : null}
      {!adminOnly && state.s === "down" ? (
        <ProblemView
          problem={state.problem}
          whyNetwork="The pod is not reachable, so the guest list cannot be shown."
          onRetry={onRetry}
        />
      ) : null}
      {!adminOnly && state.s === "ok" && summary ? (
        <div data-testid="security-guest-summary">
          <Help text="Counts cover every guest the pod returned: active, revoked, expired, plus a count by guest role.">
            <p className="text-xs text-ink-soft">
              Total: {summary.total} · Active: {summary.active} · Revoked: {summary.revoked} ·
              Expired: {summary.expired}
            </p>
          </Help>
          {summary.byRole.length > 0 ? (
            <Help text="Guest counts grouped by role: observer, human, or agent. Unknown means the pod did not report a role.">
              <p className="mt-1 text-xs text-ink-soft">
                Roles: {summary.byRole.map((r) => `${r.role} ${r.count}`).join(" · ")}
              </p>
            </Help>
          ) : null}
          {state.data.length === 0 ? (
            <div className="mt-3">
              <EmptyState
                title="No guests yet"
                detail={
                  <p className="mt-1 text-ink-soft">
                    No guest tokens have been issued for this pod. Create one on the
                    Guests page when you need to share access.
                  </p>
                }
              />
            </div>
          ) : (
            <ul className="mt-2 space-y-2">
              {state.data.map((guest) => {
                const status = guestStatus(guest, now);
                return (
                  <li
                    key={guest.id}
                    className="rounded-md border border-line bg-paper px-3 py-2 text-xs"
                    data-testid="security-guest-row"
                  >
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="font-medium">{guest.name}</span>
                      <span className="font-mono text-[10px] text-ink-soft">{guest.id}</span>
                      <span className="rounded-full border border-line px-2 py-0.5 text-[10px] text-ink-soft">
                        Role: {guest.role ?? "unknown"}
                      </span>
                      <span className="rounded-full border border-line px-2 py-0.5 text-[10px] text-ink-soft">
                        Trust: {guest.trustLevel ?? "unknown"}
                      </span>
                      <span
                        className={
                          status === "active"
                            ? "rounded-full border border-moss/40 bg-moss/10 px-2 py-0.5 text-[10px] text-moss"
                            : "rounded-full border border-err/40 bg-err/10 px-2 py-0.5 text-[10px] text-err"
                        }
                      >
                        {status === "active" ? "Active" : status === "revoked" ? "Revoked" : "Expired"}
                      </span>
                    </div>
                    {guest.scopeOwner ? (
                      <p className="mt-1 text-ink-soft">Scope: {guest.scopeOwner}</p>
                    ) : null}
                    <div className="mt-1.5 flex flex-wrap gap-1">
                      {guest.tools === null ? (
                        <span className="text-[11px] text-ink-soft">
                          No permission list returned.
                        </span>
                      ) : guest.tools.length === 0 ? (
                        <span className="text-[11px] text-ink-soft">No extra permissions.</span>
                      ) : (
                        guest.tools.map((cap) => (
                          <span
                            key={cap}
                            className="rounded-full border border-line px-2 py-0.5 font-mono text-[10px] text-ink-soft"
                          >
                            {cap}
                          </span>
                        ))
                      )}
                    </div>
                  </li>
                );
              })}
            </ul>
          )}
        </div>
      ) : null}
    </CardShell>
  );
}

export function EventsCard({
  state,
  onRetry,
}: {
  state: LoadState<SecurityEventResult>;
  onRetry?: () => void;
}) {
  return (
    <CardShell
      testId="security-events"
      title="Recent security events"
      description="Newest security events from the pod's audit log."
      source={TOOLS.audit}
    >
      {state.s === "loading" ? <PanelSkeleton rows={2} /> : null}
      {state.s === "absent" ? <MissingTool tool={state.tool} /> : null}
      {state.s === "down" ? (
        <ProblemView
          problem={state.problem}
          whyNetwork="The pod is not reachable, so recent security events cannot be shown."
          onRetry={onRetry}
        />
      ) : null}
      {state.s === "ok" ? (
        <div data-testid="security-events-counts">
          <Help text="Total is the pod ledger count. Security events is how many entries match the security keywords. Shown is the newest 15 of those events.">
            <p className="text-xs text-ink-soft">
              Audit log total: {state.data.total} · Security events: {state.data.matched} ·
              Shown: {state.data.entries.length}
            </p>
          </Help>
          {state.data.entries.length === 0 ? (
            <div className="mt-3">
              <EmptyState
                title={
                  state.data.total === 0
                    ? "The audit log is empty"
                    : "No recent security events"
                }
                detail={
                  <p className="mt-1 text-ink-soft">
                    {state.data.total === 0
                      ? "The pod has no audit entries yet."
                      : "Recent entries do not mention security, guests, sign-in, or denied actions."}
                  </p>
                }
              />
            </div>
          ) : (
            <ul className="mt-2 space-y-2">
              {state.data.entries.map((entry, i) => (
                <li
                  key={`${entry.timestamp ?? "no-time"}-${entry.action}-${entry.seq ?? i}`}
                  className="rounded-md border border-line bg-paper px-3 py-2 text-xs"
                  data-testid="security-event-row"
                >
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="font-mono text-[10px] text-ink-soft">
                      {formatTime(entry.at)}
                    </span>
                    <span className="rounded border border-line px-1.5 py-0.5 font-medium">
                      {entry.action}
                    </span>
                    {entry.seq !== null ? (
                      <span className="font-mono text-[10px] text-ink-soft">event {entry.seq}</span>
                    ) : null}
                  </div>
                  <details className="mt-1.5">
                    <summary className="cursor-pointer text-ink-soft">Show details</summary>
                    <pre className="mt-1 overflow-auto rounded border border-line bg-surface p-2 font-mono text-[10px]">
                      {JSON.stringify(entry.data, null, 2) ?? "null"}
                    </pre>
                  </details>
                </li>
              ))}
            </ul>
          )}
        </div>
      ) : null}
    </CardShell>
  );
}

export function NodesCard({
  state,
  onRetry,
}: {
  state: LoadState<SecurityNode[]>;
  onRetry?: () => void;
}) {
  const counts = state.s === "ok" ? summarizeNodes(state.data) : null;
  return (
    <CardShell
      testId="security-nodes"
      title="Registered nodes"
      description="Nodes the pod knows about and their current state."
      source={TOOLS.nodes}
    >
      {state.s === "loading" ? <PanelSkeleton rows={2} /> : null}
      {state.s === "absent" ? <MissingTool tool={state.tool} /> : null}
      {state.s === "down" ? (
        <ProblemView
          problem={state.problem}
          whyNetwork="The pod is not reachable, so registered nodes cannot be shown."
          onRetry={onRetry}
        />
      ) : null}
      {state.s === "ok" && counts ? (
        <div data-testid="security-nodes-summary">
          <Help text="Nodes registered with this pod, counted by reported state: alive, joining, or dead. Unknown states stay unlabeled in the total.">
            <p className="text-xs text-ink-soft">
              {counts.total} {counts.total === 1 ? "node" : "nodes"}: {counts.alive} alive,{" "}
              {counts.joining} joining, {counts.dead} dead
            </p>
          </Help>
          {state.data.length === 0 ? (
            <div className="mt-3">
              <EmptyState
                title="No nodes registered"
                detail={
                  <p className="mt-1 text-ink-soft">
                    No nodes have joined this pod yet. Nodes appear here after they register.
                  </p>
                }
              />
            </div>
          ) : (
            <ul className="mt-2 space-y-1.5">
              {state.data.map((node) => {
                const address = formatNodeAddress(node);
                return (
                  <li
                    key={node.id}
                    className="flex flex-wrap items-center gap-2 rounded-md border border-line bg-paper px-3 py-1.5 text-xs"
                    data-testid="security-node-row"
                  >
                    <span className="font-medium">{node.name}</span>
                    <span className="font-mono text-[10px] text-ink-soft">{node.id}</span>
                    {node.status ? (
                      <span className="rounded-full border border-line px-2 py-0.5 text-[10px] text-ink-soft">
                        {node.status}
                      </span>
                    ) : null}
                    {address ? (
                      <span className="ml-auto font-mono text-[10px] text-ink-soft">
                        {address}
                      </span>
                    ) : null}
                  </li>
                );
              })}
            </ul>
          )}
        </div>
      ) : null}
    </CardShell>
  );
}

export function PeersCard({
  state,
  onRetry,
  adminOnly = false,
}: {
  state: LoadState<PeerRoster>;
  onRetry?: () => void;
  adminOnly?: boolean;
}) {
  const self = state.s === "ok" ? state.data.self : null;
  const peers = state.s === "ok" ? state.data.peers : [];
  const selfState =
    self === null
      ? null
      : self.listening
        ? "listening"
        : self.configured
          ? "configured, not listening"
          : "not configured";
  return (
    <CardShell
      testId="security-peers"
      title="Mesh peers"
      description="This node's name and the peers it can see in the mesh."
      source={TOOLS.peers}
    >
      {adminOnly ? (
        <p className="text-sm text-ink-soft">
          Admin access is needed to read mesh peers. The mesh peer tool is
          write-class at the guest door; sign in with an admin account and bind
          an operator seat in Settings to view them.
        </p>
      ) : null}
      {!adminOnly && state.s === "loading" ? <PanelSkeleton rows={2} /> : null}
      {!adminOnly && state.s === "absent" ? <MissingTool tool={state.tool} /> : null}
      {!adminOnly && state.s === "down" ? (
        <ProblemView
          problem={state.problem}
          whyNetwork="The pod is not reachable, so mesh peers cannot be shown."
          onRetry={onRetry}
        />
      ) : null}
      {!adminOnly && state.s === "ok" ? (
        <div data-testid="security-peers-summary">
          {self ? (
            <Help text="Shows this node's name and mesh listener state. Not configured means no mesh identity is set. Configured, not listening means the identity exists but the listener is off.">
              <p className="text-xs text-ink-soft">
                This node: {self.name ?? "unnamed"}
                {self.agentId ? ` (${self.agentId})` : ""} · {selfState}
              </p>
            </Help>
          ) : null}
          {peers.length === 0 ? (
            <div className="mt-3">
              <EmptyState
                title="No mesh peers"
                detail={
                  <p className="mt-1 text-ink-soft">
                    No peers are connected to this node yet.
                  </p>
                }
              />
            </div>
          ) : (
            <ul className="mt-2 space-y-1.5">
              {peers.map((peer) => (
                <li
                  key={peer.key}
                  className="flex flex-wrap items-center gap-2 rounded-md border border-line bg-paper px-3 py-1.5 text-xs"
                  data-testid="security-peer-row"
                >
                  <span className="font-medium">{peer.name}</span>
                  {peer.id ? (
                    <span className="font-mono text-[10px] text-ink-soft">{peer.id}</span>
                  ) : null}
                  {peer.status ? (
                    <span className="rounded-full border border-line px-2 py-0.5 text-[10px] text-ink-soft">
                      {peer.status}
                    </span>
                  ) : null}
                  {peer.pinned !== null ? (
                    <span className="rounded-full border border-line px-2 py-0.5 text-[10px] text-ink-soft">
                      {peer.pinned ? "Pinned" : "Not pinned"}
                    </span>
                  ) : null}
                  {peer.url ? (
                    <span className="ml-auto font-mono text-[10px] text-ink-soft">
                      {peer.url}
                    </span>
                  ) : null}
                </li>
              ))}
            </ul>
          )}
        </div>
      ) : null}
    </CardShell>
  );
}

function PostureFact({ label, value, help }: { label: string; value: ReactNode; help?: string }) {
  return (
    <div>
      <dt className="text-[10px] font-semibold uppercase tracking-wider text-ink-soft">
        {help ? <Help text={help}><span>{label}</span></Help> : label}
      </dt>
      <dd className="mt-0.5 break-words text-xs">{value}</dd>
    </div>
  );
}

export function AccessPosture({
  caps,
  operatorSeat,
  refreshKey = 0,
}: {
  caps: string[];
  operatorSeat: boolean;
  refreshKey?: number;
}) {
  const [attempt, setAttempt] = useState(0);
  const has = (tool: string) => operatorSeat && caps.includes(tool);
  const sudoChanges = SUDO_ACTIONS.some((item) => item.confirm && caps.includes(item.tool));
  const sandbox = usePosture(POSTURE_TOOLS.sandbox, readSandboxStatus, has(POSTURE_TOOLS.sandbox), refreshKey, attempt);
  const framework = usePosture(POSTURE_TOOLS.framework, readFrameworkStatus, has(POSTURE_TOOLS.framework), refreshKey, attempt);
  const sudoTasks = usePosture(POSTURE_TOOLS.sudoTasks, readSudoTasks, has(POSTURE_TOOLS.sudoTasks), refreshKey, attempt);
  const sudoScopes = usePosture(POSTURE_TOOLS.sudoScopes, readSudoScopes, has(POSTURE_TOOLS.sudoScopes), refreshKey, attempt);
  const sudoLayer = usePosture(POSTURE_TOOLS.sudoLayer, readSudoLayer, has(POSTURE_TOOLS.sudoLayer), refreshKey, attempt);
  const habitat = usePosture(POSTURE_TOOLS.habitat, readHabitatPosture, has(POSTURE_TOOLS.habitat), refreshKey, attempt);
  const loading = [sandbox, framework, sudoTasks, sudoScopes, sudoLayer, habitat].some(
    (state) => state.s === "loading",
  );
  const retry = () => setAttempt((n) => n + 1);

  if (!operatorSeat) {
    return (
      <section className="mt-6" data-testid="security-posture">
        <Help text="Sandbox, sudo, framework, and habitat status are admin reads. Bind an operator seat in Settings to view them.">
          <h2 className="text-sm font-semibold">Access posture</h2>
        </Help>
        <p className="mt-1 text-xs text-ink-soft">
          Admin access is needed to read sandbox, sudo, and habitat status. Sign in
          with an admin account and bind an operator seat in Settings.
        </p>
      </section>
    );
  }

  const sudoRaw = {
    layer: sudoLayer.s === "ok" ? sudoLayer.data.raw : null,
    tasks: sudoTasks.s === "ok" ? sudoTasks.data.raw : null,
    scopes: sudoScopes.s === "ok" ? sudoScopes.data.raw : null,
  };

  return (
    <section className="mt-6" data-testid="security-posture">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <Help text="Reads the pod's sandbox counters, framework status, sudo layer, and habitat boundaries from the pod. These reads need an operator seat.">
            <h2 className="text-sm font-semibold">Access posture</h2>
          </Help>
          <p className="mt-1 text-xs text-ink-soft">
            Sandbox, framework, sudo, and habitat status. These reads need an
            operator seat.
          </p>
        </div>
        <Help text="Reads all access posture cards from the pod again.">
          <button
            type="button"
            data-testid="security-posture-refresh"
            onClick={retry}
            disabled={loading}
            className="rounded border border-line px-2 py-1 text-xs hover:bg-ink/5 disabled:opacity-50"
          >
            {loading ? "Refreshing…" : "Refresh"}
          </button>
        </Help>
      </div>

      <div className="mt-4 grid gap-4 lg:grid-cols-2">
        <CardShell
          testId="security-sandbox"
          title="Sandbox"
          description="The execution sandbox's counters and uptime as the pod reports them."
          source={POSTURE_TOOLS.sandbox}
        >
          <PostureBody state={sandbox} onRetry={retry}>
            {(data) => (
              <>
                <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
                  <CountTile label="Active operations" help="Operations the sandbox is enforcing right now." value={data.active ?? "not reported"} />
                  <CountTile label="Reads" help="Read operations checked by the sandbox." value={data.reads ?? "not reported"} />
                  <CountTile label="Writes" help="Write operations checked by the sandbox." value={data.writes ?? "not reported"} />
                  <CountTile label="Uptime" help="How long the sandbox status has been running." value={formatUptime(data.uptimeMs)} />
                </div>
                <RawDetails value={data.raw} />
              </>
            )}
          </PostureBody>
        </CardShell>

        <CardShell
          testId="security-framework"
          title="Framework"
          description="The running framework, its brain, and its action count."
          source={POSTURE_TOOLS.framework}
        >
          <PostureBody state={framework} onRetry={retry}>
            {(data) => (
              <>
                <dl className="grid gap-2 text-xs sm:grid-cols-2">
                  <PostureFact label="Agent" help="The framework agent name reported by the pod." value={data.agent ?? "not reported"} />
                  <PostureFact label="Version" help="The framework version the pod is running." value={data.version ?? "not reported"} />
                  <PostureFact label="Brain" help="The active brain this framework is attached to." value={data.brain ?? "not reported"} />
                  <PostureFact
                    label="Enabled"
                    help="Whether the framework reports itself as enabled."
                    value={data.enabled === null ? "not reported" : data.enabled ? "Yes" : "No"}
                  />
                  <PostureFact
                    label="Actions"
                    help="How many MCP tools the framework sees as actions."
                    value={data.mcpTools === null ? "not reported" : String(data.mcpTools)}
                  />
                  <PostureFact label="Config" help="The configuration mode the pod reports." value={data.configMode ?? "not reported"} />
                </dl>
                <RawDetails value={data.raw} />
              </>
            )}
          </PostureBody>
        </CardShell>

        <CardShell
          testId="security-sudo"
          title="Sudo access"
          description={sudoChanges
            ? "Tasks, scopes, and the sudo layer. This card only reads; use Sudo actions below to change them."
            : "Tasks, scopes, and the sudo layer. This card only reads. Sudo changes are not available to an operator seat; use the pod host CLI."}
          source={`${POSTURE_TOOLS.sudoLayer} · ${POSTURE_TOOLS.sudoTasks} · ${POSTURE_TOOLS.sudoScopes}`}
        >
          <PostureBody state={sudoLayer} onRetry={retry}>
            {(layer) => (
              <p className="text-xs text-ink-soft">
                Layer: {layer.name ?? "Sudo"} ·{" "}
                {layer.enabled === null ? "state not reported" : layer.enabled ? "enabled" : "disabled"}
              </p>
            )}
          </PostureBody>
          <PostureBody state={sudoTasks} onRetry={retry}>
            {(data) =>
              data.tasks.length === 0 ? (
                <p className="mt-2 text-xs text-ink-soft">No sudo tasks are active.</p>
              ) : (
                <ul className="mt-2 space-y-1.5">
                  {data.tasks.map((task) => (
                    <li
                      key={task.id}
                      className="rounded-md border border-line bg-paper px-3 py-1.5 text-xs"
                    >
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="break-all font-medium">{task.id}</span>
                        <span className="text-ink-soft">Level {task.level ?? "not reported"}</span>
                        {task.history !== null ? (
                          <span className="text-ink-soft">{task.history} history entries</span>
                        ) : null}
                      </div>
                      <p className="mt-1 break-words text-ink-soft">
                        Scopes: {task.scopes.length > 0 ? task.scopes.join(", ") : "none reported"}
                      </p>
                    </li>
                  ))}
                </ul>
              )
            }
          </PostureBody>
          <PostureBody state={sudoScopes} onRetry={retry}>
            {(data) => (
              <p className="mt-2 break-words text-xs text-ink-soft">
                Available scopes: {data.scopes.length > 0 ? data.scopes.join(", ") : "none reported"}
              </p>
            )}
          </PostureBody>
          {sudoLayer.s === "ok" || sudoTasks.s === "ok" || sudoScopes.s === "ok" ? (
            <RawDetails value={sudoRaw} />
          ) : null}
        </CardShell>

        <CardShell
          testId="security-habitat"
          title="Habitat and access rules"
          description="Workspaces and row-level boundaries for this pod."
          source={POSTURE_TOOLS.habitat}
        >
          <PostureBody state={habitat} onRetry={retry}>
            {(data) => (
              <>
                <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
                  <CountTile label="Workspaces" help="Workspaces the pod reports for habitat isolation." value={data.workspaceCount} />
                  <CountTile label="Boundaries" help="Row-level boundaries the pod reports." value={data.boundaryCount ?? "not reported"} />
                  <CountTile label="Contexts" help="Habitat contexts the pod reports." value={data.contextCount ?? "not reported"} />
                  <CountTile label="Inputs" help="Habitat inputs the pod reports." value={data.inputCount ?? "not reported"} />
                </div>
                <p className="mt-2 break-words text-xs text-ink-soft">
                  Current workspace: {data.currentWorkspace ?? "not reported"}
                </p>
                {data.workspaceNames.length > 0 ? (
                  <p className="mt-1 break-words text-xs text-ink-soft">
                    Workspaces: {data.workspaceNames.join(", ")}
                  </p>
                ) : null}
                <RawDetails value={data.raw} />
              </>
            )}
          </PostureBody>
        </CardShell>
      </div>

      <p className="mt-3 text-xs text-ink-soft">
        Request validation, rate limits, and rules have no read action on this pod
        yet. Use the pod CLI to inspect them.
      </p>
    </section>
  );
}

export type SudoAction = "createTask" | "grant" | "revoke" | "escalate" | "can" | "getTask" | "suggest";

export interface SudoActionFields {
  taskId?: string;
  scope?: string;
  scopes?: string;
  reason?: string;
}

export type SudoActionBuild =
  | { ok: true; action: SudoAction; tool: string; args: Record<string, unknown> }
  | { ok: false; error: string };

export const SUDO_ACTIONS: ReadonlyArray<{
  action: SudoAction;
  tool: string;
  label: string;
  confirm: boolean;
}> = [
  { action: "can", tool: "vant_sudo_can", label: "Check if a task can use a scope", confirm: false },
  { action: "getTask", tool: "vant_sudo_getTask", label: "Read a sudo task", confirm: false },
  { action: "suggest", tool: "vant_sudo_suggest", label: "Suggest scopes", confirm: false },
  { action: "createTask", tool: "vant_sudo_createTask", label: "Create a sudo task", confirm: true },
  { action: "grant", tool: "vant_sudo_grant", label: "Grant a scope", confirm: true },
  { action: "revoke", tool: "vant_sudo_revoke", label: "Revoke a scope", confirm: true },
  { action: "escalate", tool: "vant_sudo_escalate", label: "Request escalation", confirm: true },
];

/** Build exact args for one sudo action. The canonical surface is vant_sudo_*. */
export function buildSudoArgs(action: SudoAction, fields: SudoActionFields): SudoActionBuild {
  const clean = (value?: string) => (value ?? "").trim();
  const taskId = clean(fields.taskId);
  const scope = clean(fields.scope);
  if (action === "createTask") {
    const scopes = clean(fields.scopes).split(",").map((item) => item.trim()).filter(Boolean);
    return {
      ok: true,
      action,
      tool: "vant_sudo_createTask",
      args: { ...(taskId ? { taskId } : {}), ...(scopes.length > 0 ? { scopes } : {}) },
    };
  }
  if (action === "grant" || action === "revoke" || action === "can") {
    if (!scope) return { ok: false, error: "Enter a permission scope." };
    const tool = action === "grant" ? "vant_sudo_grant" : action === "revoke" ? "vant_sudo_revoke" : "vant_sudo_can";
    return { ok: true, action, tool, args: { ...(taskId ? { taskId } : {}), scope } };
  }
  if (action === "escalate") {
    if (!scope) return { ok: false, error: "Enter a permission scope." };
    const reason = clean(fields.reason);
    return {
      ok: true,
      action,
      tool: "vant_sudo_escalate",
      args: { ...(taskId ? { taskId } : {}), scope, ...(reason ? { reason } : {}) },
    };
  }
  const tool = action === "getTask" ? "vant_sudo_getTask" : "vant_sudo_suggest";
  return { ok: true, action, tool, args: taskId ? { taskId } : {} };
}

/** Call the door and apply the shared action-result rule. */
export async function runSudoAction(action: SudoAction, fields: SudoActionFields): Promise<ActionResult> {
  const built = buildSudoArgs(action, fields);
  if (!built.ok) return { text: built.error, bad: true };
  try {
    const raw = await exec(built.tool, built.args);
    return actionResult(raw, {
      emptyText:
        action === "can"
          ? "The pod checked the scope and returned no verdict."
          : "The pod accepted the sudo action and returned no details.",
    });
  } catch (err) {
    return { text: actionErrorText(err), bad: true };
  }
}

const sudoFieldLabel = "mt-3 block text-xs font-medium text-ink-soft";
const sudoFieldInput = "mt-1 w-full rounded border border-line bg-paper px-2 py-1.5 text-sm text-ink";

export function SudoActions({ caps }: { caps: string[] }) {
  const available = SUDO_ACTIONS.filter((item) => caps.includes(item.tool));
  const hasChange = available.some((item) => item.confirm);
  const [action, setAction] = useState<SudoAction>(available[0]?.action ?? "can");
  const [fields, setFields] = useState<SudoActionFields>({});
  const [busy, setBusy] = useState(false);
  const [confirm, setConfirm] = useState(false);
  const [out, setOut] = useState<ActionResult | null>(null);
  if (available.length === 0) return null;
  const active = available.find((item) => item.action === action) ?? available[0];

  const setField = (key: keyof SudoActionFields, value: string) => {
    setFields((previous) => ({ ...previous, [key]: value }));
    setConfirm(false);
  };

  const run = async () => {
    const built = buildSudoArgs(active.action, fields);
    if (!built.ok) {
      setOut({ text: built.error, bad: true });
      return;
    }
    if (active.confirm && !confirm) {
      setConfirm(true);
      return;
    }
    setBusy(true);
    setOut(null);
    try {
      setOut(await runSudoAction(active.action, fields));
    } finally {
      setBusy(false);
      setConfirm(false);
    }
  };

  const needsScope = active.action === "grant" || active.action === "revoke" || active.action === "escalate" || active.action === "can";
  return (
    <section className="mt-6 rounded-lg border border-line bg-surface p-4" data-testid="security-sudo-actions">
      <Help text={hasChange
        ? "Check sudo tasks and scopes, or change them with the canonical vant_sudo_* tools. Changing actions ask for review first."
        : "Check sudo tasks and scopes with the canonical vant_sudo_* tools. Sudo changes are not available to an operator seat."}>
        <h2 className="text-sm font-semibold">Sudo actions</h2>
      </Help>
      <p className="mt-1 text-xs text-ink-soft">
        {hasChange ? (
          <>Use the canonical <span className="font-mono">vant_sudo_*</span> tools to check tasks, grant or revoke scopes, and request escalation. Legacy <span className="font-mono">sudo_*</span> aliases stay CLI-only. The pod checks each call and returns its answer.</>
        ) : (
          <>Use the canonical <span className="font-mono">vant_sudo_*</span> tools to check tasks and scopes. Creating a task, granting or revoking a scope, and requesting escalation are not available to an operator seat; use the pod host CLI for those changes. Legacy <span className="font-mono">sudo_*</span> aliases stay CLI-only. The pod checks each call and returns its answer.</>
        )}
      </p>
      <FieldLabel
        className={sudoFieldLabel}
        label={<><span>Action</span></>}
        help={hasChange
          ? "Choose the sudo read or change to run. Change actions ask for review before they reach the pod."
          : "Choose the sudo read action to run. The pod checks the call and returns its answer."}
      >
        <select
          value={active.action}
          onChange={(event) => {
            setAction(event.target.value as SudoAction);
            setConfirm(false);
            setOut(null);
          }}
          className={sudoFieldInput}
        >
          {available.map((item) => (
            <option key={item.action} value={item.action}>{item.label}</option>
          ))}
        </select>
      </FieldLabel>
      <FieldLabel
        className={sudoFieldLabel}
        label={<><span>Task id (optional)</span></>}
        help="The sudo task to act on. Leave empty to use the default task when the pod allows it."
      >
        <input value={fields.taskId ?? ""} onChange={(e) => setField("taskId", e.target.value)} placeholder="default" className={sudoFieldInput} />
      </FieldLabel>
      {active.action === "createTask" ? (
        <FieldLabel
          className={sudoFieldLabel}
          label={<><span>Scopes (optional, comma separated)</span></>}
          help="Comma-separated scopes for the new task, such as read, write. Leave empty to create a task with no extra scopes."
        >
          <input value={fields.scopes ?? ""} onChange={(e) => setField("scopes", e.target.value)} placeholder="read, write" className={sudoFieldInput} />
        </FieldLabel>
      ) : null}
      {needsScope ? (
        <FieldLabel
          className={sudoFieldLabel}
          label={<><span>Scope</span></>}
          help={hasChange
            ? "One permission scope to check, grant, revoke, or escalate, such as read, write, exec, network, spawn, or admin."
            : "One permission scope to check, such as read, write, exec, network, spawn, or admin."}
        >
          <input value={fields.scope ?? ""} onChange={(e) => setField("scope", e.target.value)} placeholder="read, write, exec, network, spawn, admin" className={sudoFieldInput} />
        </FieldLabel>
      ) : null}
      {active.action === "escalate" ? (
        <FieldLabel
          className={sudoFieldLabel}
          label={<><span>Reason (optional)</span></>}
          help="Optional plain reason for the escalation request. It is sent to the pod with the request."
        >
          <input value={fields.reason ?? ""} onChange={(e) => setField("reason", e.target.value)} placeholder="Why is this needed?" className={sudoFieldInput} />
        </FieldLabel>
      ) : null}
      {active.confirm ? (
        <p className="mt-3 rounded border border-err/40 bg-err/10 p-2 text-xs text-err">
          <Help text="This action changes sudo permissions or requests escalation. Review the fields, then confirm to send it to the pod.">
            <span>This changes sudo permissions. Review it, then confirm.</span>
          </Help>
        </p>
      ) : null}
      <Help text={active.confirm ? "First click reviews the action. The second click sends it to the pod. A refusal is shown below." : "Sends the selected read action to the pod and shows the pod's answer or refusal below."}>
        <button
          type="button"
          onClick={() => void run()}
          disabled={busy}
          className="mt-3 rounded border border-line px-3 py-1.5 text-xs hover:bg-ink/5 disabled:opacity-50"
        >
          {busy ? "Running…" : active.confirm && !confirm ? "Review action" : active.confirm ? "Confirm action" : "Run action"}
        </button>
      </Help>
      {out ? (
        <pre
          role={out.bad ? "alert" : "status"}
          aria-live="polite"
          className={`mt-2 overflow-auto whitespace-pre-wrap break-words rounded border px-3 py-2 font-mono text-xs ${out.bad ? "border-err/40" : "border-line"}`}
        >
          {out.text}
        </pre>
      ) : null}
    </section>
  );
}

/* ------------------------------------------------------------------ module */

export function SecurityBody({
  caps,
  guestReadCaps,
  refreshKey = 0,
  operatorSeat = true,
}: {
  caps: string[];
  guestReadCaps?: string[];
  refreshKey?: number;
  operatorSeat?: boolean;
}) {
  const canRead = (name: string) =>
    operatorSeat ? caps.includes(name) : (guestReadCaps ?? []).includes(name);
  const hasPipeline = operatorSeat && caps.includes(TOOLS.pipeline);
  const hasGuests = operatorSeat && caps.includes(TOOLS.guests);
  const hasAudit = canRead(TOOLS.audit);
  const hasNodes = canRead(TOOLS.nodes);
  const hasPeers = canRead(TOOLS.peers);
  const peersAdminOnly = !operatorSeat && caps.includes(TOOLS.peers) && !hasPeers;

  const [attempt, setAttempt] = useState(0);
  const [pipeline, setPipeline] = useState<LoadState<PipelineReport>>(
    hasPipeline ? { s: "loading" } : { s: "absent", tool: TOOLS.pipeline },
  );
  const [guests, setGuests] = useState<LoadState<GuestRecord[]>>(
    hasGuests ? { s: "loading" } : { s: "absent", tool: TOOLS.guests },
  );
  const [events, setEvents] = useState<LoadState<SecurityEventResult>>(
    hasAudit ? { s: "loading" } : { s: "absent", tool: TOOLS.audit },
  );
  const [nodes, setNodes] = useState<LoadState<SecurityNode[]>>(
    hasNodes ? { s: "loading" } : { s: "absent", tool: TOOLS.nodes },
  );
  const [peers, setPeers] = useState<LoadState<PeerRoster>>(
    hasPeers ? { s: "loading" } : { s: "absent", tool: TOOLS.peers },
  );

  useEffect(() => {
    if (!hasPipeline) {
      setPipeline({ s: "absent", tool: TOOLS.pipeline });
      return;
    }
    let alive = true;
    setPipeline({ s: "loading" });
    exec(TOOLS.pipeline, {})
      .then((raw) => {
        if (!alive) return;
        const read = readPipelineReport(raw);
        if (!read.ok) setPipeline({ s: "down", problem: problemFromRead(read) });
        else setPipeline({ s: "ok", data: read.report });
      })
      .catch((err: unknown) => {
        if (alive) setPipeline({ s: "down", problem: cardProblem(err) });
      });
    return () => {
      alive = false;
    };
  }, [hasPipeline, attempt, refreshKey]);

  useEffect(() => {
    if (!hasGuests) {
      setGuests({ s: "absent", tool: TOOLS.guests });
      return;
    }
    let alive = true;
    setGuests({ s: "loading" });
    exec(TOOLS.guests, {})
      .then((raw) => {
        if (!alive) return;
        const read = readGuestRoster(raw);
        if (!read.ok) setGuests({ s: "down", problem: problemFromRead(read) });
        else setGuests({ s: "ok", data: read.guests });
      })
      .catch((err: unknown) => {
        if (alive) setGuests({ s: "down", problem: cardProblem(err) });
      });
    return () => {
      alive = false;
    };
  }, [hasGuests, attempt, refreshKey]);

  useEffect(() => {
    if (!hasAudit) {
      setEvents({ s: "absent", tool: TOOLS.audit });
      return;
    }
    let alive = true;
    setEvents({ s: "loading" });
    exec(TOOLS.audit, { limit: 100 })
      .then((raw) => {
        if (!alive) return;
        const read = securityAuditEntries(raw, 15);
        if (!read.ok) setEvents({ s: "down", problem: problemFromRead(read) });
        else setEvents({ s: "ok", data: read.result });
      })
      .catch((err: unknown) => {
        if (alive) setEvents({ s: "down", problem: cardProblem(err) });
      });
    return () => {
      alive = false;
    };
  }, [hasAudit, attempt, refreshKey]);

  useEffect(() => {
    if (!hasNodes) {
      setNodes({ s: "absent", tool: TOOLS.nodes });
      return;
    }
    let alive = true;
    setNodes({ s: "loading" });
    exec(TOOLS.nodes, {})
      .then((raw) => {
        if (!alive) return;
        const read = readNodeRoster(raw);
        if (!read.ok) setNodes({ s: "down", problem: problemFromRead(read) });
        else setNodes({ s: "ok", data: read.nodes });
      })
      .catch((err: unknown) => {
        if (alive) setNodes({ s: "down", problem: cardProblem(err) });
      });
    return () => {
      alive = false;
    };
  }, [hasNodes, attempt, refreshKey]);

  useEffect(() => {
    if (!hasPeers) {
      setPeers({ s: "absent", tool: TOOLS.peers });
      return;
    }
    let alive = true;
    setPeers({ s: "loading" });
    exec(TOOLS.peers, {})
      .then((raw) => {
        if (!alive) return;
        const read = readPeerRoster(raw);
        if (!read.ok) setPeers({ s: "down", problem: problemFromRead(read) });
        else setPeers({ s: "ok", data: read.roster });
      })
      .catch((err: unknown) => {
        if (alive) setPeers({ s: "down", problem: cardProblem(err) });
      });
    return () => {
      alive = false;
    };
  }, [hasPeers, attempt, refreshKey]);

  const retry = () => setAttempt((n) => n + 1);
  const hasPosture = operatorSeat && POSTURE_TOOL_NAMES.some((tool) => caps.includes(tool));
  const hasSudoActions = operatorSeat && SUDO_ACTIONS.some((item) => caps.includes(item.tool));
  const anyAvailable = hasPipeline || hasGuests || hasAudit || hasNodes || hasPeers || hasPosture || hasSudoActions;

  return (
    <div>
      {!anyAvailable ? (
        <p className="mt-3 rounded-md border border-line bg-surface px-3 py-2 text-xs text-ink-soft">
          This account cannot use any security sections on this pod. Each card below says
          what is missing.
        </p>
      ) : null}
      <div className="mt-4 grid gap-4 lg:grid-cols-2">
        <PipelineCard state={pipeline} onRetry={retry} adminOnly={!operatorSeat} />
        <GuestsCard state={guests} onRetry={retry} adminOnly={!operatorSeat} />
        <EventsCard state={events} onRetry={retry} />
        <div className="space-y-4">
          <NodesCard state={nodes} onRetry={retry} />
          <PeersCard state={peers} onRetry={retry} adminOnly={peersAdminOnly} />
        </div>
      </div>
      <AccessPosture caps={caps} operatorSeat={operatorSeat} refreshKey={refreshKey} />
      {operatorSeat ? <SudoActions caps={caps} /> : null}
    </div>
  );
}

export default function Security() {
  const open = useDoorOpen();
  const operatorSeat = useOperatorSeat();
  const toolsQ = useToolsQuery();
  const [refreshKey, setRefreshKey] = useState(0);

  if (!open) {
    return (
      <div>
        <Help text={INTRO}>
          <h1 className="text-lg font-semibold">Security</h1>
        </Help>
        <p className="mt-1 mb-4 text-sm text-ink-soft">{INTRO}</p>
        <NotConnected why="No account is signed in yet. Sign in to see security details." />
      </div>
    );
  }
  if (toolsQ.isError) {
    const e = toolsQ.error as ApiError;
    if (e.kind === "network") {
      return (
        <div>
          <Help text={INTRO}>
            <h1 className="text-lg font-semibold">Security</h1>
          </Help>
          <p className="mt-1 mb-4 text-sm text-ink-soft">{INTRO}</p>
          <NotConnected why="The pod is not reachable, so security details cannot be shown." />
        </div>
      );
    }
    return <Refusal error={e} onRetry={() => toolsQ.refetch()} />;
  }
  if (toolsQ.isPending) {
    return (
      <div>
        <Help text={INTRO}>
          <h1 className="text-lg font-semibold">Security</h1>
        </Help>
        <p className="mt-1 mb-4 text-sm text-ink-soft">{INTRO}</p>
        <PanelSkeleton rows={4} />
      </div>
    );
  }

  const usableTools = (toolsQ.data?.tools ?? []).filter((t) => t.allowed !== false);
  const caps = usableTools
    .map((t) => t.name)
    .filter((name): name is string => typeof name === "string");
  const guestReadCaps = usableTools
    .filter((t) => t.guestClass === "read")
    .map((t) => t.name)
    .filter((name): name is string => typeof name === "string");

  return (
    <div>
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <Help text={INTRO}>
            <h1 className="text-lg font-semibold">Security</h1>
          </Help>
          <p className="mt-1 text-sm text-ink-soft">{INTRO}</p>
        </div>
        <Help text="Reads every security card and access posture read from the pod again.">
          <button
            type="button"
            data-testid="security-refresh"
            onClick={() => setRefreshKey((key) => key + 1)}
            className="rounded border border-line px-2 py-1 text-xs hover:bg-ink/5"
          >
            Refresh
          </button>
        </Help>
      </div>
      <SecurityBody caps={caps} guestReadCaps={guestReadCaps} refreshKey={refreshKey} operatorSeat={operatorSeat} />
    </div>
  );
}
