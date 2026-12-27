import { useEffect, useState } from "react";
import { ApiError, exec } from "../../api";
import { Refusal } from "../../frame/Refusal";
import { NotConnected, useDoorOpen, useOperatorSeat, useToolsQuery } from "../../frame/conn";
import { EmptyState, PanelSkeleton } from "../../frame/ui";
import { Help } from "../../frame/Tooltip";
import { plainGeometryAddress } from "../../lib/plain-display";
import { HABITAT_ACTIONS, HabitatActionPanel, canMutateHabitat } from "../habitats/actions";
import { FieldLabel } from "../../frame/FieldLabel";

/**
 * Module: rls. Row-level-security view (prd-web.md modules 25/32):
 *   vant_habitat_status      -> workspaces, current workspace, counts
 *   vant_habitat_listWorkspaces -> the workspace registry
 *   vant_habitat_getBoundaries  -> the boundary policy rows
 *   vant_habitat_agentContext   -> an agent's registry-verified RLS subject
 *   vant_habitat_can            -> an explicit access ask (allowed/denied)
 * The read view and operator-only habitat actions share the habitat action panel.
 * A returned {error, code} is shown as a refusal verbatim.
 */

const TOOLS = {
  status: "vant_habitat_status",
  list: "vant_habitat_listWorkspaces",
  boundaries: "vant_habitat_getBoundaries",
  agentContext: "vant_habitat_agentContext",
  can: "vant_habitat_can",
} as const;

const RLS_TOOL_NAMES = new Set<string>([
  ...Object.values(TOOLS),
  ...HABITAT_ACTIONS.map((item) => item.tool),
]);

const INTRO =
  "Row-level security decides which workspaces and records a user or agent can read or write. This page shows the pod's real workspace registry and boundary rules, plus the habitat actions the pod allows for this seat. Workspace, role, policy, and token changes use the pod host CLI.";

export interface RlsWorkspace {
  id: string;
  name?: string;
  owner?: string;
  created?: number;
  policy?: Record<string, unknown>;
  geometry?: unknown;
  [key: string]: unknown;
}

export interface RlsStatus {
  workspaces: RlsWorkspace[];
  currentWorkspace?: string | null;
  boundaries?: number;
  inputs?: number;
  contexts?: number;
  [key: string]: unknown;
}

export interface RlsBoundary {
  resource: string;
  readableBy: string[];
  writableBy: string[];
  container?: string;
  raw: Record<string, unknown>;
}

export interface AgentSubject {
  userId?: string;
  agentId?: string;
  name?: string;
  workspace?: string;
  roles: string[];
  team?: string | null;
  brain?: string | null;
  raw: Record<string, unknown>;
}

export type AgentContextResult =
  | { ok: true; subject: AgentSubject }
  | { ok: false; code: string; error: string }
  | null;

export type CanAnswer =
  | {
      kind: "verdict";
      allowed: boolean;
      resource: string | null;
      mode: string | null;
      workspace: string | null;
      verified: boolean | null;
      raw: Record<string, unknown>;
    }
  | { kind: "refused"; error: string }
  | null;

export type CanArgsResult =
  | { ok: true; args: Record<string, unknown> }
  | { ok: false; error: string };

type Load<T> =
  | { s: "loading" }
  | { s: "absent" }
  | { s: "ok"; data: T; raw?: unknown }
  | { s: "down"; error: ApiError | { message: string } };

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function unwrap(raw: unknown): unknown {
  let value = raw;
  for (let i = 0; i < 2; i += 1) {
    if (!isRecord(value) || !("result" in value)) break;
    const inner = value.result;
    if (inner === undefined) break;
    value = inner;
  }
  return value;
}

function text(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function number(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

/** Keep only non-empty string rules; anything else is not a rule. */
export function ruleList(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const out: string[] = [];
  for (const item of value) {
    if (typeof item !== "string") continue;
    const clean = item.trim();
    if (clean && !out.includes(clean)) out.push(clean);
  }
  return out;
}

/** Normalize `{ workspaces }`, `{ result: { workspaces } }`, or a bare array. */
export function normalizeWorkspaces(raw: unknown): RlsWorkspace[] {
  const value = unwrap(raw);
  const rows = Array.isArray(value)
    ? value
    : isRecord(value) && Array.isArray(value.workspaces)
      ? value.workspaces
      : [];
  const out: RlsWorkspace[] = [];
  const seen = new Set<string>();
  for (const row of rows) {
    if (!isRecord(row)) continue;
    const id = text(row.id) ?? text(row.name);
    if (!id || seen.has(id)) continue;
    seen.add(id);
    out.push({
      ...row,
      id,
      ...(text(row.name) ? { name: text(row.name)! } : {}),
      ...(text(row.owner) ? { owner: text(row.owner)! } : {}),
      ...(number(row.created) !== undefined ? { created: number(row.created) } : {}),
      ...(isRecord(row.policy) ? { policy: row.policy } : {}),
    });
  }
  return out;
}

/** Read the real habitat status answer without inventing missing counts. */
export function normalizeStatus(raw: unknown): RlsStatus {
  const value = unwrap(raw);
  if (!isRecord(value)) return { workspaces: [] };
  const out: RlsStatus = {
    workspaces: normalizeWorkspaces(value.workspaces),
  };
  const current = text(value.currentWorkspace);
  if (current) out.currentWorkspace = current;
  if (number(value.boundaries) !== undefined) out.boundaries = number(value.boundaries);
  if (number(value.inputs) !== undefined) out.inputs = number(value.inputs);
  if (number(value.contexts) !== undefined) out.contexts = number(value.contexts);
  return out;
}

/** Normalize boundary policy rows into a sorted list; malformed rows drop out. */
export function normalizeBoundaries(raw: unknown): RlsBoundary[] {
  const value = unwrap(raw);
  const map = isRecord(value) && isRecord(value.boundaries)
    ? value.boundaries
    : isRecord(value)
      ? value
      : {};
  const out: RlsBoundary[] = [];
  for (const [resource, policy] of Object.entries(map)) {
    if (!isRecord(policy)) continue;
    out.push({
      resource,
      readableBy: ruleList(policy.readableBy),
      writableBy: ruleList(policy.writableBy),
      ...(text(policy.container) ? { container: text(policy.container)! } : {}),
      raw: policy,
    });
  }
  return out.sort((a, b) => a.resource.localeCompare(b.resource));
}

/** Read an agent-context answer: the verified subject, a refusal, or null. */
export function readAgentContext(raw: unknown): AgentContextResult {
  const value = unwrap(raw);
  if (!isRecord(value)) return null;
  const error = text(value.error);
  const code = text(value.code);
  if (code === "AGENT_NOT_FOUND" || error) {
    return {
      ok: false,
      code: code ?? "REFUSED",
      error: error ?? "The pod refused the agent context lookup.",
    };
  }
  const known =
    "userId" in value ||
    "agentId" in value ||
    "workspace" in value ||
    "roles" in value ||
    "name" in value;
  if (!known) return null;
  return {
    ok: true,
    subject: {
      userId: text(value.userId) ?? undefined,
      agentId: text(value.agentId) ?? undefined,
      name: text(value.name) ?? undefined,
      workspace: text(value.workspace) ?? undefined,
      roles: ruleList(value.roles),
      team: text(value.team),
      brain: text(value.brain),
      raw: value,
    },
  };
}

/** Read a habitat `can` answer: a verdict, a typed refusal, or null. */
export function readCanAnswer(raw: unknown): CanAnswer {
  const value = unwrap(raw);
  if (!isRecord(value)) return null;
  if (typeof value.allowed === "boolean") {
    return {
      kind: "verdict",
      allowed: value.allowed,
      resource: text(value.resource),
      mode: text(value.mode),
      workspace: text(value.workspace),
      verified: typeof value.verified === "boolean" ? value.verified : null,
      raw: value,
    };
  }
  const error = text(value.error);
  const code = text(value.code);
  if (error || code) {
    return { kind: "refused", error: error ?? code! };
  }
  return null;
}

/** Parse an optional JSON object context for the access check form. */
export function parseContextJson(
  input: string,
): { ok: true; context?: Record<string, unknown> } | { ok: false; error: string } {
  const raw = input.trim();
  if (!raw) return { ok: true };
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { ok: false, error: "Context is not valid JSON. Use a JSON object." };
  }
  if (!isRecord(parsed)) {
    return {
      ok: false,
      error: 'Context must be a JSON object, for example {"roles":["viewer"]}.',
    };
  }
  return { ok: true, context: parsed };
}

/** Build the `vant_habitat_can` arguments from the form before any door call. */
export function buildCanArgs(
  resourceInput: string,
  modeInput: string,
  contextInput: string,
): CanArgsResult {
  const resource = resourceInput.trim();
  if (!resource) return { ok: false, error: "Enter a resource to check." };
  if (modeInput !== "read" && modeInput !== "write") {
    return { ok: false, error: "Mode must be read or write." };
  }
  const parsed = parseContextJson(contextInput);
  if (!parsed.ok) return parsed;
  return {
    ok: true,
    args: {
      resource,
      mode: modeInput,
      ...(parsed.context !== undefined ? { userCtx: parsed.context } : {}),
    },
  };
}

export function formatTime(value: unknown): string {
  if (typeof value === "number" && Number.isFinite(value)) {
    try {
      return new Date(value).toISOString().replace("T", " ").replace(/\.\d{3}Z$/, " UTC");
    } catch {
      return String(value);
    }
  }
  return text(value) ?? "not reported";
}

function pretty(raw: unknown): string {
  try {
    const out = JSON.stringify(raw, null, 2);
    return out === undefined ? String(raw) : out;
  } catch {
    return String(raw);
  }
}

function asError(error: unknown): ApiError | { message: string } {
  return error instanceof ApiError
    ? error
    : { message: error instanceof Error ? error.message : "The pod did not answer." };
}

/** Turn a returned tool refusal ({ error, code }) into a typed error, else null. */
export function rlsProblem(raw: unknown): ApiError | null {
  const value = unwrap(raw);
  if (!isRecord(value)) return null;
  const error = text(value.error);
  const code = text(value.code);
  if (!error && !code) return null;
  return new ApiError(error ?? code!, "refused", undefined, code ? { code } : {});
}

function SummaryTile({ label, value }: { label: React.ReactNode; value: string | number }) {
  return (
    <div className="min-w-0 rounded-lg border border-line bg-surface p-3">
      <p className="text-[10px] font-semibold uppercase tracking-wider text-ink-soft">{label}</p>
      <p className="mt-1 break-words text-lg font-semibold tabular-nums">{value}</p>
    </div>
  );
}

function WorkspaceCard({ workspace }: { workspace: RlsWorkspace }) {
  const policy = isRecord(workspace.policy) ? workspace.policy : null;
  const address = workspace.geometry ? plainGeometryAddress(workspace.geometry) : null;
  return (
    <li className="rounded-lg border border-line bg-surface p-3 text-sm">
      <div className="flex flex-wrap items-baseline gap-x-2 gap-y-1">
        <span className="font-medium">{workspace.name ?? workspace.id}</span>
        <span className="font-mono text-[10px] text-ink-soft">{workspace.id}</span>
        {workspace.owner ? (
          <span className="text-[10px] text-ink-soft">Owner: {workspace.owner}</span>
        ) : null}
        {workspace.created ? (
          <span className="ml-auto text-[10px] text-ink-soft">
            Created {formatTime(workspace.created)}
          </span>
        ) : null}
      </div>
      {policy ? (
        <p className="mt-1 text-xs text-ink-soft">
          Read: {ruleList(policy.readableBy).join(", ") || "no rule"} · Write:{" "}
          {ruleList(policy.writableBy).join(", ") || "no rule"}
          {text(policy.container) ? ` · Container: ${text(policy.container)}` : ""}
        </p>
      ) : null}
      {address ? (
        <p className="mt-1 break-words font-mono text-[10px] text-ink-soft">
          Address: {address}
        </p>
      ) : null}
      <details className="mt-2 text-[10px] text-ink-soft">
        <summary className="cursor-pointer">Details</summary>
        <pre className="mt-1 overflow-x-auto whitespace-pre-wrap break-words rounded bg-paper p-2 font-mono text-[10px]">
          {pretty(workspace)}
        </pre>
      </details>
    </li>
  );
}

function BoundaryRow({ boundary }: { boundary: RlsBoundary }) {
  return (
    <li className="rounded-lg border border-line bg-surface p-3 text-sm">
      <div className="flex flex-wrap items-baseline gap-x-2 gap-y-1">
        <span className="break-all font-mono text-xs text-accent">{boundary.resource}</span>
        {boundary.container ? (
          <span className="rounded-full border border-line px-2 py-0.5 text-[10px] text-ink-soft">
            {boundary.container}
          </span>
        ) : null}
      </div>
      <p className="mt-1 text-xs text-ink-soft">
        Read: {boundary.readableBy.join(", ") || "no rule"} · Write:{" "}
        {boundary.writableBy.join(", ") || "no rule"}
      </p>
      <details className="mt-2 text-[10px] text-ink-soft">
        <summary className="cursor-pointer">Details</summary>
        <pre className="mt-1 overflow-x-auto whitespace-pre-wrap break-words rounded bg-paper p-2 font-mono text-[10px]">
          {pretty(boundary.raw)}
        </pre>
      </details>
    </li>
  );
}

function AgentLookup({ enabled }: { enabled: boolean }) {
  const [agentId, setAgentId] = useState("");
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<AgentContextResult>(null);
  const [error, setError] = useState<string | null>(null);

  const lookup = async () => {
    const id = agentId.trim();
    if (!id || !enabled) return;
    setBusy(true);
    setError(null);
    setResult(null);
    try {
      const raw = await exec(TOOLS.agentContext, { agentId: id });
      const parsed = readAgentContext(raw);
      if (!parsed) {
        setError("The pod sent an agent context this page could not read.");
      } else {
        setResult(parsed);
      }
    } catch (err) {
      setError(asError(err).message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className="mt-6 min-w-0" data-testid="rls-agent-lookup">
      <h2 className="text-base font-semibold">
        <Help text="Look up the workspace, roles, team, and brain the pod resolves for one provisioned agent. The answer comes from the habitat registry; this lookup changes nothing.">
          Agent provisioning lookup
        </Help>
      </h2>
      <p className="mt-0.5 text-xs text-ink-soft">
        Ask the pod which workspace, roles, and team it recognizes for one
        provisioned agent. This lookup does not create or change a subject.
      </p>
      {!enabled ? (
        <p className="mt-2 text-sm text-ink-soft">
          This pod does not offer an agent context lookup.
        </p>
      ) : (
        <>
          <div className="mt-3 flex flex-wrap items-end gap-2">
            <FieldLabel
              className="min-w-0 flex-1 text-xs text-ink-soft"
              label={<>Agent ID</>}
              help="The agent ID shown in the Agents roster or returned when the agent was provisioned."
            >
              <input
                value={agentId}
                onChange={(e) => setAgentId(e.target.value)}
                placeholder="e.g. agent-1"
                className="mt-1 w-full rounded border border-line bg-paper px-2 py-1.5 text-sm text-ink"
              />
            </FieldLabel>
            <button
              type="button"
              onClick={() => void lookup()}
              disabled={busy || !agentId.trim()}
              className="rounded border border-line px-2 py-1.5 text-xs hover:bg-ink/5 disabled:opacity-50"
            >
              {busy ? "Checking…" : "Check agent context"}
            </button>
          </div>
          {error ? (
            <p role="alert" className="mt-2 break-words text-sm text-err">
              {error}
            </p>
          ) : null}
          {result && !result.ok ? (
            <div
              role="alert"
              data-testid="rls-agent-result"
              className="mt-3 rounded-md border border-err/40 bg-err/5 p-3 text-sm"
            >
              <p className="font-medium text-err">
                {result.code === "AGENT_NOT_FOUND"
                  ? "The pod knows no provisioned agent with that ID."
                  : "The pod refused the agent context lookup."}
              </p>
              <p className="mt-1 break-words text-xs text-ink-soft">
                {result.code}: {result.error}
              </p>
              {result.code === "AGENT_NOT_FOUND" ? (
                <p className="mt-1 text-xs text-ink-soft">
                  Spawn or provision the agent first, or check the agent ID.
                </p>
              ) : null}
            </div>
          ) : null}
          {result && result.ok ? (
            <div
              data-testid="rls-agent-result"
              className="mt-3 rounded-md border border-line bg-surface p-3 text-sm"
            >
              <p className="font-medium">
                {result.subject.name ?? result.subject.agentId ?? result.subject.userId ?? "Agent"}
              </p>
              <dl className="mt-2 grid min-w-0 grid-cols-2 gap-x-3 gap-y-1 text-xs sm:grid-cols-3">
                {result.subject.userId ? (
                  <div className="min-w-0">
                    <dt className="text-[10px] uppercase tracking-wider text-ink-soft">User ID</dt>
                    <dd className="break-all font-mono">{result.subject.userId}</dd>
                  </div>
                ) : null}
                {result.subject.agentId && result.subject.agentId !== result.subject.userId ? (
                  <div className="min-w-0">
                    <dt className="text-[10px] uppercase tracking-wider text-ink-soft">Agent ID</dt>
                    <dd className="break-all font-mono">{result.subject.agentId}</dd>
                  </div>
                ) : null}
                <div className="min-w-0">
                  <dt className="text-[10px] uppercase tracking-wider text-ink-soft">Workspace</dt>
                  <dd className="break-all">{result.subject.workspace ?? "not reported"}</dd>
                </div>
                <div className="min-w-0">
                  <dt className="text-[10px] uppercase tracking-wider text-ink-soft">Roles</dt>
                  <dd className="break-all">
                    {result.subject.roles.length > 0 ? result.subject.roles.join(", ") : "no roles"}
                  </dd>
                </div>
                <div className="min-w-0">
                  <dt className="text-[10px] uppercase tracking-wider text-ink-soft">Team</dt>
                  <dd className="break-all">{result.subject.team ?? "none"}</dd>
                </div>
                <div className="min-w-0">
                  <dt className="text-[10px] uppercase tracking-wider text-ink-soft">Brain</dt>
                  <dd className="break-all">{result.subject.brain ?? "none"}</dd>
                </div>
              </dl>
              <details className="mt-2 text-[10px] text-ink-soft">
                <summary className="cursor-pointer">Details</summary>
                <pre className="mt-1 overflow-x-auto whitespace-pre-wrap break-words rounded bg-paper p-2 font-mono text-[10px]">
                  {pretty(result.subject.raw)}
                </pre>
              </details>
            </div>
          ) : null}
        </>
      )}
    </section>
  );
}

function AccessCheck({ enabled }: { enabled: boolean }) {
  const [resource, setResource] = useState("");
  const [mode, setMode] = useState<"read" | "write">("read");
  const [contextInput, setContextInput] = useState("");
  const [busy, setBusy] = useState(false);
  const [answer, setAnswer] = useState<CanAnswer>(null);
  const [error, setError] = useState<string | null>(null);

  const check = async () => {
    if (!enabled) return;
    const built = buildCanArgs(resource, mode, contextInput);
    if (!built.ok) {
      setError(built.error);
      setAnswer(null);
      return;
    }
    setBusy(true);
    setError(null);
    setAnswer(null);
    try {
      const raw = await exec(TOOLS.can, built.args);
      const parsed = readCanAnswer(raw);
      if (!parsed) {
        setError("The pod sent an access answer this page could not read.");
      } else {
        setAnswer(parsed);
      }
    } catch (err) {
      setError(asError(err).message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className="mt-6 min-w-0" data-testid="rls-access-check">
      <h2 className="text-base font-semibold">
        <Help text="Ask the pod whether a declared user or agent context may read or write one resource. The answer is a verdict or a typed refusal; no rule changes.">
          Check access
        </Help>
      </h2>
      <p className="mt-0.5 text-xs text-ink-soft">
        Ask the pod whether a user or agent context can read or write one
        resource. This check does not change any rule, and the pod owns the
        verdict. A declared context is not a verified identity; the answer
        states whether the caller was verified.
      </p>
      {!enabled ? (
        <p className="mt-2 text-sm text-ink-soft">This pod does not offer an access check.</p>
      ) : (
        <>
          <div className="mt-3 grid gap-2 sm:grid-cols-2">
            <FieldLabel
              className="text-xs text-ink-soft"
              label={<>Resource</>}
              help="The resource name to test, for example _brain:identity or _island:notes."
            >
              <input
                value={resource}
                onChange={(e) => setResource(e.target.value)}
                placeholder="e.g. _brain:identity"
                className="mt-1 w-full rounded border border-line bg-paper px-2 py-1.5 text-sm text-ink"
              />
            </FieldLabel>
            <FieldLabel
              className="text-xs text-ink-soft"
              label={<>Mode</>}
              help="Choose read or write. The pod checks the matching readableBy or writableBy rule."
            >
              <select
                value={mode}
                onChange={(e) => setMode(e.target.value === "write" ? "write" : "read")}
                className="mt-1 w-full rounded border border-line bg-paper px-2 py-1.5 text-sm text-ink"
              >
                <option value="read">Read</option>
                <option value="write">Write</option>
              </select>
            </FieldLabel>
            <FieldLabel
              className="text-xs text-ink-soft sm:col-span-2"
              label={<>Context (optional JSON object)</>}
              help="Optional JSON object with roles, workspace, or other context fields. A declared context is not a verified identity; leave it empty to check the current caller."
            >
              <textarea
                value={contextInput}
                onChange={(e) => setContextInput(e.target.value)}
                rows={3}
                placeholder='{"roles":["viewer"],"workspace":"default"}'
                className="mt-1 w-full rounded border border-line bg-paper px-2 py-1.5 font-mono text-xs text-ink"
              />
            </FieldLabel>
          </div>
          <button
            type="button"
            onClick={() => void check()}
            disabled={busy || !resource.trim()}
            className="mt-3 rounded border border-line px-2 py-1 text-xs hover:bg-ink/5 disabled:opacity-50"
          >
            {busy ? "Checking…" : "Check access"}
          </button>
          {error ? (
            <p role="alert" className="mt-2 break-words text-sm text-err">
              {error}
            </p>
          ) : null}
          {answer && answer.kind === "refused" ? (
            <div
              role="alert"
              data-testid="rls-access-result"
              className="mt-3 rounded-md border border-err/40 bg-err/5 p-3 text-sm"
            >
              <p className="font-medium text-err">The pod refused the access check.</p>
              <p className="mt-1 break-words text-xs text-ink-soft">{answer.error}</p>
            </div>
          ) : null}
          {answer && answer.kind === "verdict" ? (
            <div
              data-testid="rls-access-result"
              className="mt-3 rounded-md border border-line bg-surface p-3 text-sm"
            >
              <p className="font-medium">
                {answer.allowed ? "Allowed" : "Not allowed"}
              </p>
              <p className="mt-1 text-xs text-ink-soft">
                {answer.resource ?? resource.trim()} · {answer.mode ?? mode}
                {answer.workspace ? ` · workspace ${answer.workspace}` : ""}
                {answer.verified === null
                  ? ""
                  : ` · verified caller: ${answer.verified ? "yes" : "no"}`}
              </p>
              <details className="mt-2 text-[10px] text-ink-soft">
                <summary className="cursor-pointer">Details</summary>
                <pre className="mt-1 overflow-x-auto whitespace-pre-wrap break-words rounded bg-paper p-2 font-mono text-[10px]">
                  {pretty(answer.raw)}
                </pre>
              </details>
            </div>
          ) : null}
        </>
      )}
    </section>
  );
}

function RlsBody({ caps }: { caps: Array<{ name: string; allowed?: boolean }> }) {
  const has = (name: string) => caps.some((cap) => cap.name === name && cap.allowed !== false);
  const canMutate = canMutateHabitat(caps);
  const hasStatus = has(TOOLS.status);
  const hasList = has(TOOLS.list);
  const hasBoundaries = has(TOOLS.boundaries);
  const [attempt, setAttempt] = useState(0);
  const [status, setStatus] = useState<Load<RlsStatus>>(
    hasStatus ? { s: "loading" } : { s: "absent" },
  );
  const [workspaces, setWorkspaces] = useState<Load<RlsWorkspace[]>>(
    hasList ? { s: "loading" } : { s: "absent" },
  );
  const [boundaries, setBoundaries] = useState<Load<RlsBoundary[]>>(
    hasBoundaries ? { s: "loading" } : { s: "absent" },
  );

  useEffect(() => {
    let alive = true;
    if (!hasStatus) {
      setStatus({ s: "absent" });
    } else {
      setStatus({ s: "loading" });
      exec(TOOLS.status, {})
        .then((raw) => {
          if (!alive) return;
          const problem = rlsProblem(raw);
          if (problem) setStatus({ s: "down", error: problem });
          else setStatus({ s: "ok", data: normalizeStatus(raw), raw });
        })
        .catch((err: unknown) => alive && setStatus({ s: "down", error: asError(err) }));
    }
    if (!hasList) {
      setWorkspaces({ s: "absent" });
    } else {
      setWorkspaces({ s: "loading" });
      exec(TOOLS.list, {})
        .then((raw) => {
          if (!alive) return;
          const problem = rlsProblem(raw);
          if (problem) setWorkspaces({ s: "down", error: problem });
          else setWorkspaces({ s: "ok", data: normalizeWorkspaces(raw), raw });
        })
        .catch((err: unknown) => alive && setWorkspaces({ s: "down", error: asError(err) }));
    }
    if (!hasBoundaries) {
      setBoundaries({ s: "absent" });
    } else {
      setBoundaries({ s: "loading" });
      exec(TOOLS.boundaries, {})
        .then((raw) => {
          if (!alive) return;
          const problem = rlsProblem(raw);
          if (problem) setBoundaries({ s: "down", error: problem });
          else setBoundaries({ s: "ok", data: normalizeBoundaries(raw), raw });
        })
        .catch((err: unknown) => alive && setBoundaries({ s: "down", error: asError(err) }));
    }
    return () => {
      alive = false;
    };
  }, [attempt, hasStatus, hasList, hasBoundaries]);

  const loading =
    status.s === "loading" || workspaces.s === "loading" || boundaries.s === "loading";
  const workspaceCount =
    workspaces.s === "ok"
      ? workspaces.data.length
      : status.s === "ok"
        ? status.data.workspaces.length
        : 0;
  const boundaryCount =
    boundaries.s === "ok"
      ? boundaries.data.length
      : status.s === "ok"
        ? (status.data.boundaries ?? 0)
        : 0;
  const current = status.s === "ok" ? status.data.currentWorkspace : undefined;

  return (
    <div>
      <div className="mt-4 flex flex-wrap items-start justify-between gap-3">
        <div className="grid min-w-0 flex-1 grid-cols-2 gap-2 sm:grid-cols-4">
          <SummaryTile
            label={<Help text="Number of workspaces the pod reports in the workspace registry.">Workspaces</Help>}
            value={workspaceCount}
          />
          <SummaryTile
            label={<Help text="Number of resource boundary policies reported by the pod.">Boundaries</Help>}
            value={boundaryCount}
          />
          <SummaryTile
            label={<Help text="The workspace the pod currently treats as active for this request.">Current workspace</Help>}
            value={current ?? "none"}
          />
          <SummaryTile
            label={<Help text="Number of access contexts the pod reports. A dash means the status read did not answer.">Contexts</Help>}
            value={status.s === "ok" ? (status.data.contexts ?? 0) : "—"}
          />
        </div>
        <button
          type="button"
          onClick={() => setAttempt((n) => n + 1)}
          disabled={loading}
          className="rounded border border-line px-2 py-1 text-xs hover:bg-ink/5 disabled:opacity-50"
        >
          {loading ? "Refreshing…" : "Refresh"}
        </button>
      </div>

      <section className="mt-6 min-w-0" data-testid="rls-workspaces">
        <h2 className="text-base font-semibold">
          <Help text="The pod's real workspace list: each workspace is an isolated container with its own owner, roles, and access rules. Details shows the raw record.">
            Workspace registry
          </Help>
        </h2>
        <p className="mt-0.5 text-xs text-ink-soft">
          Isolated containers for data, roles, and access rules.
        </p>
        {workspaces.s === "loading" ? (
          <div className="mt-3">
            <PanelSkeleton rows={2} />
          </div>
        ) : null}
        {workspaces.s === "absent" ? (
          <p className="mt-2 text-sm text-ink-soft">
            This pod does not offer a workspace list.
          </p>
        ) : null}
        {workspaces.s === "down" ? (
          <div className="mt-2">
            <Refusal error={workspaces.error} onRetry={() => setAttempt((n) => n + 1)} />
          </div>
        ) : null}
        {workspaces.s === "ok" && workspaces.data.length === 0 ? (
          <div className="mt-2">
            <EmptyState
              title="No workspaces yet"
              detail={
                <p className="mt-1 text-ink-soft">
                  Create one on the pod host with{" "}
                  <span className="font-mono">vant habitat init &lt;id&gt;</span>.
                </p>
              }
            />
          </div>
        ) : null}
        {workspaces.s === "ok" && workspaces.data.length > 0 ? (
          <ul className="mt-3 space-y-2">
            {workspaces.data.map((workspace) => (
              <WorkspaceCard key={workspace.id} workspace={workspace} />
            ))}
          </ul>
        ) : null}
        {workspaces.s === "ok" ? (
          <details className="mt-2 text-[10px] text-ink-soft">
            <summary className="cursor-pointer">Raw answer</summary>
            <pre className="mt-1 overflow-x-auto whitespace-pre-wrap break-words rounded bg-paper p-2 font-mono text-[10px]">
              {pretty(workspaces.raw)}
            </pre>
          </details>
        ) : null}
      </section>

      <section className="mt-6 min-w-0" data-testid="rls-boundaries">
        <h2 className="text-base font-semibold">
          <Help text="The boundary policies that decide who can read or write each resource. An empty readableBy or writableBy list means nobody matches for that mode.">
            Access boundaries
          </Help>
        </h2>
        <p className="mt-0.5 text-xs text-ink-soft">
          Rules that decide who can read or write each resource.
        </p>
        {boundaries.s === "loading" ? (
          <div className="mt-3">
            <PanelSkeleton rows={2} />
          </div>
        ) : null}
        {boundaries.s === "absent" ? (
          <p className="mt-2 text-sm text-ink-soft">
            This pod does not offer a boundary list.
          </p>
        ) : null}
        {boundaries.s === "down" ? (
          <div className="mt-2">
            <Refusal error={boundaries.error} onRetry={() => setAttempt((n) => n + 1)} />
          </div>
        ) : null}
        {boundaries.s === "ok" && boundaries.data.length === 0 ? (
          <p className="mt-2 text-sm text-ink-soft">
            No boundary policies are set. The pod uses its default policy.
          </p>
        ) : null}
        {boundaries.s === "ok" && boundaries.data.length > 0 ? (
          <ul className="mt-3 space-y-2">
            {boundaries.data.map((boundary) => (
              <BoundaryRow key={boundary.resource} boundary={boundary} />
            ))}
          </ul>
        ) : null}
        {boundaries.s === "ok" ? (
          <details className="mt-2 text-[10px] text-ink-soft">
            <summary className="cursor-pointer">Raw answer</summary>
            <pre className="mt-1 overflow-x-auto whitespace-pre-wrap break-words rounded bg-paper p-2 font-mono text-[10px]">
              {pretty(boundaries.raw)}
            </pre>
          </details>
        ) : null}
      </section>

      <section
        className="mt-6 min-w-0 rounded-lg border border-line bg-surface p-4 text-sm"
        data-testid="rls-identity-proviso"
      >
        <h2 className="font-semibold">
          <Help text="The pod resolves agents from the habitat registry and humans from grants. A declared context is not a verified identity; a verified habitat token wins when the door sees one.">
            Who row-level security recognizes
          </Help>
        </h2>
        <p className="mt-1 text-ink-soft">
          Agents register via provisionAgent, humans via grant.
        </p>
        <p className="mt-1 text-xs text-ink-soft">
          The pod resolves an agent's subject from the habitat registry. A
          declared context from this page is not a verified identity; a verified
          habitat token wins over a declared context when the door sees one.
        </p>
      </section>

      <AgentLookup enabled={has(TOOLS.agentContext)} />
      <AccessCheck enabled={has(TOOLS.can)} />

      <HabitatActionPanel caps={caps} onChanged={() => setAttempt((n) => n + 1)} />

      <section
        className="mt-6 min-w-0 rounded-lg border border-line bg-surface p-4 text-sm"
        data-testid="rls-fail-closed"
      >
        <h2 className="font-semibold">
          <Help text="These rules explain why a missing or malformed policy denies access instead of allowing it. The pod makes the final decision and this page shows it verbatim.">
            Fail-closed posture
          </Help>
        </h2>
        <ul className="mt-2 list-disc space-y-1 pl-5 text-xs text-ink-soft">
          <li>An empty rule list means nobody matches, not everyone.</li>
          <li>A malformed policy row is denied, not ignored.</li>
          <li>
            A workspace mismatch is denied unless the resource container is
            public.
          </li>
          <li>
            An explicit empty rule list denies; only an absent field inherits
            the default policy.
          </li>
          <li>An unknown mode is denied, and only an explicit rule match allows a read or write.</li>
        </ul>
        <p className="mt-2 text-xs text-ink-soft">
          The pod makes the decision and this page shows its verdict verbatim.
        </p>
      </section>

      <section className="mt-6 rounded-lg border border-line bg-surface p-4 text-sm">
        <h2 className="font-semibold">
          <Help text={canMutate
            ? "The Habitat actions above include the workspace, role, policy, and token changes this seat allows. The pod host CLI stays available as an alternative."
            : "Workspace, role, policy, and token changes are not allowed for an operator seat in this dashboard. Use these commands on the pod host instead."}>
            Pod host CLI remains available
          </Help>
        </h2>
        <p className="mt-1 text-ink-soft">
          {canMutate
            ? "Workspace, role, policy, and token changes are available above to this seat. The pod host CLI remains an alternative:"
            : "Workspace, role, policy, and token changes are not available to an operator seat here. Use the pod host CLI:"}
        </p>
        <ul className="mt-2 space-y-1 font-mono text-[11px] text-ink-soft">
          <li>vant habitat init &lt;id&gt;</li>
          <li>vant habitat grant &lt;workspace&gt; &lt;role&gt; &lt;user&gt;</li>
          <li>vant habitat policy &lt;resource&gt; &lt;json&gt;</li>
        </ul>
      </section>
    </div>
  );
}

export default function RlsModule() {
  const open = useDoorOpen();
  const operatorSeat = useOperatorSeat();
  const toolsQ = useToolsQuery();

  if (!open) {
    return (
      <div>
        <h1 className="text-lg font-semibold">RLS</h1>
        <p className="mt-1 text-sm text-ink-soft">
        <Help text="Row-level security decides which workspaces and records a user or agent can read or write. The pod owns every verdict; this page shows its real answers and lets an operator run the habitat actions this seat allows.">
          {INTRO}
        </Help>
      </p>
        <div className="mt-4">
          <NotConnected why="No account is signed in yet. Sign in to see row-level security." />
        </div>
      </div>
    );
  }

  if (!operatorSeat) {
    return (
      <div>
        <h1 className="text-lg font-semibold">RLS</h1>
        <p className="mt-1 text-sm text-ink-soft">
        <Help text="Row-level security decides which workspaces and records a user or agent can read or write. The pod owns every verdict; this page shows its real answers and lets an operator run the habitat actions this seat allows.">
          {INTRO}
        </Help>
      </p>
        <div className="mt-4 rounded-lg border border-line bg-surface p-4 text-sm">
          <p className="font-medium">Viewing row-level security needs admin access</p>
          <p className="mt-1 text-ink-soft">
            Your current seat cannot view workspaces, access rules, or identity
            contexts. Sign in with an admin account and bind an operator seat
            in Settings to view them.
          </p>
        </div>
      </div>
    );
  }

  if (toolsQ.isError) {
    const error = toolsQ.error as ApiError;
    if (error.kind === "network") {
      return (
        <div>
          <h1 className="text-lg font-semibold">RLS</h1>
          <p className="mt-1 text-sm text-ink-soft">
        <Help text="Row-level security decides which workspaces and records a user or agent can read or write. The pod owns every verdict; this page shows its real answers and lets an operator run the habitat actions this seat allows.">
          {INTRO}
        </Help>
      </p>
          <div className="mt-4">
            <NotConnected why="The pod is not reachable, so row-level security cannot be shown." />
          </div>
        </div>
      );
    }
    return (
      <div>
        <h1 className="text-lg font-semibold">RLS</h1>
        <p className="mt-1 text-sm text-ink-soft">
        <Help text="Row-level security decides which workspaces and records a user or agent can read or write. The pod owns every verdict; this page shows its real answers and lets an operator run the habitat actions this seat allows.">
          {INTRO}
        </Help>
      </p>
        <div className="mt-4">
          <Refusal error={error} onRetry={() => toolsQ.refetch()} />
        </div>
      </div>
    );
  }

  if (toolsQ.isPending) {
    return (
      <div>
        <h1 className="text-lg font-semibold">RLS</h1>
        <p className="mt-1 text-sm text-ink-soft">
        <Help text="Row-level security decides which workspaces and records a user or agent can read or write. The pod owns every verdict; this page shows its real answers and lets an operator run the habitat actions this seat allows.">
          {INTRO}
        </Help>
      </p>
        <div className="mt-4">
          <PanelSkeleton rows={4} />
        </div>
      </div>
    );
  }

  const caps = (toolsQ.data?.tools ?? []).filter(
    (tool): tool is { name: string; description?: string; allowed?: boolean } =>
      typeof tool.name === "string" && RLS_TOOL_NAMES.has(tool.name),
  );
  if (!caps.some((cap) => cap.allowed !== false)) {
    return (
      <div>
        <h1 className="text-lg font-semibold">RLS</h1>
        <p className="mt-1 text-sm text-ink-soft">
        <Help text="Row-level security decides which workspaces and records a user or agent can read or write. The pod owns every verdict; this page shows its real answers and lets an operator run the habitat actions this seat allows.">
          {INTRO}
        </Help>
      </p>
        <div className="mt-4">
          <NotConnected why="This account cannot use row-level security tools on this pod. Use the pod host CLI instead." />
        </div>
      </div>
    );
  }

  return (
    <div>
      <h1 className="text-lg font-semibold">RLS</h1>
      <p className="mt-1 text-sm text-ink-soft">
        <Help text="Row-level security decides which workspaces and records a user or agent can read or write. The pod owns every verdict; this page shows its real answers and lets an operator run the habitat actions this seat allows.">
          {INTRO}
        </Help>
      </p>
      <RlsBody caps={caps} />
    </div>
  );
}
