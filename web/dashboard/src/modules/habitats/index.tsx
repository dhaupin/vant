import { useEffect, useState, type ReactNode } from "react";
import { ApiError, exec } from "../../api";
import { Refusal } from "../../frame/Refusal";
import { NotConnected, useDoorOpen, useOperatorSeat, useToolsQuery } from "../../frame/conn";
import { EmptyState, PanelSkeleton } from "../../frame/ui";
import { Help } from "../../frame/Tooltip";
import { actionFailure } from "../../lib/action-result";
import { plainGeometryAddress } from "../../lib/plain-display";
import { HABITAT_ACTIONS, HabitatActionPanel, canMutateHabitat } from "./actions";
import { FieldLabel } from "../../frame/FieldLabel";

/**
 * Module: habitats. Read view of the pod's habitat workspaces, row-level
 * access boundaries, and a live access check, plus operator-only controls
 * for workspace provisioning, roles, policies, and token lifecycle.
 */

const TOOLS = {
  status: "vant_habitat_status",
  list: "vant_habitat_listWorkspaces",
  boundaries: "vant_habitat_getBoundaries",
  can: "vant_habitat_can",
} as const;

const INTRO =
  "Workspaces keep data and roles apart. This page shows workspaces and access boundaries, and gives an operator seat the habitat actions the pod allows for this seat. Workspace, role, policy, and token changes use the pod host CLI.";
const HABITAT_TOOL_NAMES = new Set<string>([
  ...Object.values(TOOLS),
  ...HABITAT_ACTIONS.map((item) => item.tool),
]);

export interface HabitatWorkspace {
  id: string;
  name?: string;
  owner?: string;
  created?: number;
  policy?: Record<string, unknown>;
  geometry?: unknown;
  [key: string]: unknown;
}

export interface HabitatStatus {
  workspaces: HabitatWorkspace[];
  currentWorkspace?: string | null;
  boundaries?: number;
  inputs?: number;
  contexts?: number;
  [key: string]: unknown;
}

export interface HabitatBoundary {
  resource: string;
  readableBy: string[];
  writableBy: string[];
  container?: string;
  raw: unknown;
}

type Load<T> =
  | { s: "loading" }
  | { s: "absent" }
  | { s: "ok"; data: T }
  | { s: "down"; error: ApiError | { message: string } };

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function unwrap(raw: unknown): unknown {
  let value = raw;
  for (let i = 0; i < 2; i += 1) {
    if (!isRecord(value) || !("result" in value)) break;
    value = value.result;
  }
  return value;
}

function text(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function number(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

export function normalizeWorkspaces(raw: unknown): HabitatWorkspace[] {
  const value = unwrap(raw);
  const rows = Array.isArray(value)
    ? value
    : isRecord(value) && Array.isArray(value.workspaces)
      ? value.workspaces
      : [];
  const out: HabitatWorkspace[] = [];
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
    });
  }
  return out;
}

export function normalizeStatus(raw: unknown): HabitatStatus {
  const value = unwrap(raw);
  if (!isRecord(value)) return { workspaces: [] };
  return {
    ...value,
    workspaces: normalizeWorkspaces(value.workspaces),
    ...(text(value.currentWorkspace) ? { currentWorkspace: text(value.currentWorkspace) } : {}),
    ...(number(value.boundaries) !== undefined ? { boundaries: number(value.boundaries) } : {}),
    ...(number(value.inputs) !== undefined ? { inputs: number(value.inputs) } : {}),
    ...(number(value.contexts) !== undefined ? { contexts: number(value.contexts) } : {}),
  };
}

export function ruleList(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((item): item is string => typeof item === "string" && item.trim().length > 0);
}

export function normalizeBoundaries(raw: unknown): HabitatBoundary[] {
  const value = unwrap(raw);
  const map = isRecord(value) && isRecord(value.boundaries)
    ? value.boundaries
    : isRecord(value)
      ? value
      : {};
  return Object.entries(map)
    .filter(([, policy]) => isRecord(policy))
    .map(([resource, policy]) => {
      const row = policy as Record<string, unknown>;
      return {
        resource,
        readableBy: ruleList(row.readableBy),
        writableBy: ruleList(row.writableBy),
        ...(text(row.container) ? { container: text(row.container)! } : {}),
        raw: policy,
      };
    })
    .sort((a, b) => a.resource.localeCompare(b.resource));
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

export function canArgs(
  resource: string,
  mode: "read" | "write",
  userId: string,
  workspace: string,
  roles: string,
): Record<string, unknown> {
  const userCtx: Record<string, unknown> = {};
  if (userId.trim()) userCtx.userId = userId.trim();
  if (workspace.trim()) userCtx.workspace = workspace.trim();
  const roleList = roles.split(",").map((role) => role.trim()).filter(Boolean);
  if (roleList.length > 0) userCtx.roles = roleList;
  return {
    resource: resource.trim(),
    mode,
    ...(Object.keys(userCtx).length > 0 ? { userCtx } : {}),
  };
}

export type AccessOutcome =
  | { ok: false; error: string }
  | { ok: true; allowed?: boolean; raw: unknown };

/** Classify a vant_habitat_can answer: typed refusal, verdict, or raw shape. */
export function accessOutcome(raw: unknown): AccessOutcome {
  const value = unwrap(raw);
  const failure = actionFailure(value);
  if (failure) {
    return { ok: false, error: `refused — ${failure.code ? `${failure.code}: ` : ""}${failure.message}` };
  }
  return {
    ok: true,
    ...(isRecord(value) && typeof value.allowed === "boolean" ? { allowed: value.allowed } : {}),
    raw: value,
  };
}

function asError(error: unknown): ApiError | { message: string } {
  return error instanceof ApiError ? error : { message: error instanceof Error ? error.message : "The pod did not answer." };
}

function SummaryTile({ label, value }: { label: ReactNode; value: string | number }) {
  return (
    <div className="rounded-lg border border-line bg-surface p-3">
      <p className="text-[10px] font-semibold uppercase tracking-wider text-ink-soft">{label}</p>
      <p className="mt-1 break-words text-lg font-semibold tabular-nums">{value}</p>
    </div>
  );
}

function WorkspaceCard({ workspace }: { workspace: HabitatWorkspace }) {
  const policy = isRecord(workspace.policy) ? workspace.policy : null;
  const address = workspace.geometry ? plainGeometryAddress(workspace.geometry) : null;
  return (
    <li className="rounded-lg border border-line bg-surface p-3 text-sm">
      <div className="flex flex-wrap items-baseline gap-x-2 gap-y-1">
        <span className="font-medium">{workspace.name ?? workspace.id}</span>
        <span className="font-mono text-[10px] text-ink-soft">{workspace.id}</span>
        {workspace.owner ? <span className="text-[10px] text-ink-soft">Owner: {workspace.owner}</span> : null}
        {workspace.created ? (
          <span className="ml-auto text-[10px] text-ink-soft">Created {formatTime(workspace.created)}</span>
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
          {JSON.stringify(workspace, null, 2)}
        </pre>
      </details>
    </li>
  );
}

function BoundaryRow({ boundary }: { boundary: HabitatBoundary }) {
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
          {JSON.stringify(boundary.raw, null, 2)}
        </pre>
      </details>
    </li>
  );
}

function AccessCheck({ enabled }: { enabled: boolean }) {
  const [resource, setResource] = useState("");
  const [mode, setMode] = useState<"read" | "write">("read");
  const [userId, setUserId] = useState("");
  const [workspace, setWorkspace] = useState("");
  const [roles, setRoles] = useState("");
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<{ allowed?: boolean; raw: unknown } | null>(null);
  const [error, setError] = useState<string | null>(null);

  const check = async () => {
    if (!resource.trim() || !enabled) return;
    setBusy(true);
    setError(null);
    setResult(null);
    try {
      const raw = await exec(TOOLS.can, canArgs(resource, mode, userId, workspace, roles));
      const outcome = accessOutcome(raw);
      if (!outcome.ok) {
        setError(outcome.error);
        return;
      }
      setResult({
        ...(outcome.allowed !== undefined ? { allowed: outcome.allowed } : {}),
        raw: outcome.raw,
      });
    } catch (err) {
      setError(asError(err).message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className="mt-6" data-testid="habitat-access-check">
      <h2 className="text-base font-semibold">
        <Help text="Ask the pod whether a user or agent can read or write one resource. This check does not change any access rule. The verdict comes from the pod's own policy and roles.">
          Check access
        </Help>
      </h2>
      <p className="mt-0.5 text-xs text-ink-soft">
        Ask the pod whether a user or agent can read or write one resource. This
        check does not change any access rule.
      </p>
      {!enabled ? (
        <p className="mt-2 text-sm text-ink-soft">This pod does not offer an access check.</p>
      ) : (
        <>
          <div className="mt-3 grid gap-2 sm:grid-cols-2">
            <FieldLabel
              className="text-xs text-ink-soft"
              label={<>Resource</>}
              help="The resource name to check, for example _brain:identity. Use the same name shown under Access boundaries."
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
              help="Choose read to ask for read access or write to ask for write access. The pod answers with an allow or deny verdict."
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
              className="text-xs text-ink-soft"
              label={<>User or agent ID (optional)</>}
              help="Optional. Enter the user or agent identity to test. Leave it empty to check with no user context."
            >
              <input
                value={userId}
                onChange={(e) => setUserId(e.target.value)}
                placeholder="e.g. agent-1"
                className="mt-1 w-full rounded border border-line bg-paper px-2 py-1.5 text-sm text-ink"
              />
            </FieldLabel>
            <FieldLabel
              className="text-xs text-ink-soft"
              label={<>Workspace (optional)</>}
              help="Optional. Enter the workspace ID to test. Leave it empty when the resource is not workspace-scoped."
            >
              <input
                value={workspace}
                onChange={(e) => setWorkspace(e.target.value)}
                placeholder="e.g. default"
                className="mt-1 w-full rounded border border-line bg-paper px-2 py-1.5 text-sm text-ink"
              />
            </FieldLabel>
            <FieldLabel
              className="text-xs text-ink-soft sm:col-span-2"
              label={<>Roles (optional, comma separated)</>}
              help="Optional. Enter one or more role names separated by commas, for example admin, viewer. The pod checks the roles you provide here."
            >
              <input
                value={roles}
                onChange={(e) => setRoles(e.target.value)}
                placeholder="e.g. admin, viewer"
                className="mt-1 w-full rounded border border-line bg-paper px-2 py-1.5 text-sm text-ink"
              />
            </FieldLabel>
          </div>
          <Help text="Send the access question to the pod. It changes no rule and saves nothing. A refusal keeps the pod's code and message.">
            <button
              type="button"
              onClick={() => void check()}
              disabled={busy || !resource.trim()}
              className="mt-3 rounded border border-line px-2 py-1 text-xs hover:bg-ink/5 disabled:opacity-50"
            >
              {busy ? "Checking…" : "Check access"}
            </button>
          </Help>
          {error ? (
            <p role="alert" className="mt-2 break-words text-sm text-err">
              {error}
            </p>
          ) : null}
          {result ? (
            <div className="mt-3 rounded-md border border-line bg-surface p-3 text-sm" data-testid="habitat-access-result">
              <p className="font-medium">
                {result.allowed === true
                  ? "Allowed"
                  : result.allowed === false
                    ? "Not allowed"
                    : "The pod answered without an allow or deny verdict."}
              </p>
              <details className="mt-2 text-[10px] text-ink-soft">
                <summary className="cursor-pointer">Details</summary>
                <pre className="mt-1 overflow-x-auto whitespace-pre-wrap break-words rounded bg-paper p-2 font-mono text-[10px]">
                  {JSON.stringify(result.raw, null, 2)}
                </pre>
              </details>
            </div>
          ) : null}
        </>
      )}
    </section>
  );
}

function HabitatsBody({ caps }: { caps: Array<{ name: string; allowed?: boolean }> }) {
  const has = (name: string) => caps.some((cap) => cap.name === name && cap.allowed !== false);
  const canMutate = canMutateHabitat(caps);
  const [attempt, setAttempt] = useState(0);
  const [status, setStatus] = useState<Load<HabitatStatus>>(
    has(TOOLS.status) ? { s: "loading" } : { s: "absent" },
  );
  const [workspaces, setWorkspaces] = useState<Load<HabitatWorkspace[]>>(
    has(TOOLS.list) ? { s: "loading" } : { s: "absent" },
  );
  const [boundaries, setBoundaries] = useState<Load<HabitatBoundary[]>>(
    has(TOOLS.boundaries) ? { s: "loading" } : { s: "absent" },
  );

  useEffect(() => {
    let alive = true;
    if (!has(TOOLS.status)) {
      setStatus({ s: "absent" });
    } else {
      setStatus({ s: "loading" });
      exec(TOOLS.status, {})
        .then((raw) => alive && setStatus({ s: "ok", data: normalizeStatus(raw) }))
        .catch((err: unknown) => alive && setStatus({ s: "down", error: asError(err) }));
    }
    if (!has(TOOLS.list)) {
      setWorkspaces({ s: "absent" });
    } else {
      setWorkspaces({ s: "loading" });
      exec(TOOLS.list, {})
        .then((raw) => alive && setWorkspaces({ s: "ok", data: normalizeWorkspaces(raw) }))
        .catch((err: unknown) => alive && setWorkspaces({ s: "down", error: asError(err) }));
    }
    if (!has(TOOLS.boundaries)) {
      setBoundaries({ s: "absent" });
    } else {
      setBoundaries({ s: "loading" });
      exec(TOOLS.boundaries, {})
        .then((raw) => alive && setBoundaries({ s: "ok", data: normalizeBoundaries(raw) }))
        .catch((err: unknown) => alive && setBoundaries({ s: "down", error: asError(err) }));
    }
    return () => {
      alive = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [attempt]);

  const loading = status.s === "loading" || workspaces.s === "loading" || boundaries.s === "loading";
  const workspaceCount = workspaces.s === "ok" ? workspaces.data.length : status.s === "ok" ? status.data.workspaces.length : 0;
  const boundaryCount = boundaries.s === "ok" ? boundaries.data.length : status.s === "ok" ? (status.data.boundaries ?? 0) : 0;
  const current = status.s === "ok" ? status.data.currentWorkspace : undefined;

  return (
    <div>
      <div className="mt-4 flex flex-wrap items-start justify-between gap-3">
        <div className="grid flex-1 grid-cols-2 gap-2 sm:grid-cols-4">
          <SummaryTile
            label={<Help text="Number of isolated workspaces the pod reports.">Workspaces</Help>}
            value={workspaceCount}
          />
          <SummaryTile
            label={<Help text="Number of resource access rules reported by the pod.">Boundaries</Help>}
            value={boundaryCount}
          />
          <SummaryTile
            label={<Help text="The workspace this pod session is currently using, or none when none is active.">Current workspace</Help>}
            value={current ?? "none"}
          />
          <SummaryTile
            label={<Help text="Number of context scopes the pod reports for this workspace setup.">Contexts</Help>}
            value={status.s === "ok" ? (status.data.contexts ?? 0) : "—"}
          />
        </div>
        <Help text="Read the workspace status, workspace list, and access boundaries again from the pod. It changes nothing.">
          <button
            type="button"
            onClick={() => setAttempt((n) => n + 1)}
            disabled={loading}
            className="rounded border border-line px-2 py-1 text-xs hover:bg-ink/5 disabled:opacity-50"
          >
            {loading ? "Refreshing…" : "Refresh"}
          </button>
        </Help>
      </div>

      <section className="mt-6" data-testid="habitat-workspaces">
        <h2 className="text-base font-semibold">
          <Help text="Workspaces are isolated containers for data, roles, and access rules. Each card shows the workspace owner, read and write rules, and any stored geometry address.">
            Workspaces
          </Help>
        </h2>
        <p className="mt-0.5 text-xs text-ink-soft">
          Isolated containers for data, roles, and access rules.
        </p>
        {workspaces.s === "loading" ? <div className="mt-3"><PanelSkeleton rows={2} /></div> : null}
        {workspaces.s === "absent" ? (
          <p className="mt-2 text-sm text-ink-soft">This pod does not offer a workspace list.</p>
        ) : null}
        {workspaces.s === "down" ? (
          <div className="mt-2"><Refusal error={workspaces.error} onRetry={() => setAttempt((n) => n + 1)} /></div>
        ) : null}
        {workspaces.s === "ok" && workspaces.data.length === 0 ? (
          <div className="mt-2">
            <EmptyState
              title="No workspaces yet"
              detail={<p className="mt-1 text-ink-soft">Create one on the pod host with <span className="font-mono">vant habitat init &lt;id&gt;</span>.</p>}
            />
          </div>
        ) : null}
        {workspaces.s === "ok" && workspaces.data.length > 0 ? (
          <ul className="mt-3 space-y-2">
            {workspaces.data.map((workspace) => <WorkspaceCard key={workspace.id} workspace={workspace} />)}
          </ul>
        ) : null}
      </section>

      <section className="mt-6" data-testid="habitat-boundaries">
        <h2 className="text-base font-semibold">
          <Help text="Access boundaries are the rules that decide which roles or users can read or write each resource. An empty list means the pod uses its default policy.">
            Access boundaries
          </Help>
        </h2>
        <p className="mt-0.5 text-xs text-ink-soft">
          Rules that decide who can read or write each resource.
        </p>
        {boundaries.s === "loading" ? <div className="mt-3"><PanelSkeleton rows={2} /></div> : null}
        {boundaries.s === "absent" ? (
          <p className="mt-2 text-sm text-ink-soft">This pod does not offer a boundary list.</p>
        ) : null}
        {boundaries.s === "down" ? (
          <div className="mt-2"><Refusal error={boundaries.error} onRetry={() => setAttempt((n) => n + 1)} /></div>
        ) : null}
        {boundaries.s === "ok" && boundaries.data.length === 0 ? (
          <p className="mt-2 text-sm text-ink-soft">No boundary policies are set. The pod uses its default policy.</p>
        ) : null}
        {boundaries.s === "ok" && boundaries.data.length > 0 ? (
          <ul className="mt-3 space-y-2">
            {boundaries.data.map((boundary) => <BoundaryRow key={boundary.resource} boundary={boundary} />)}
          </ul>
        ) : null}
      </section>

      <AccessCheck enabled={has(TOOLS.can)} />

      <HabitatActionPanel caps={caps} onChanged={() => setAttempt((n) => n + 1)} />

      <section className="mt-6 rounded-lg border border-line bg-surface p-4 text-sm">
        <h2 className="font-semibold">
          <Help text={canMutate
            ? "These commands on the pod host do the same workspace, role, and policy work as the panel above. Use them when the dashboard seat cannot run the action or when you prefer the host shell."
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

export default function Habitats() {
  const open = useDoorOpen();
  const operatorSeat = useOperatorSeat();
  const toolsQ = useToolsQuery();

  if (!open) {
    return (
      <div>
        <h1 className="text-lg font-semibold"><Help text="Habitats separate workspaces, roles, access boundaries, and habitat tokens. The pod owns every record; this page reads them and sends the habitat actions this seat allows through the pod door.">Habitats</Help></h1>
        <p className="mt-1 text-sm text-ink-soft">{INTRO}</p>
        <NotConnected why="No account is signed in yet. Sign in to see habitats." />
      </div>
    );
  }
  if (!operatorSeat) {
    return (
      <div>
        <h1 className="text-lg font-semibold"><Help text="Habitats separate workspaces, roles, access boundaries, and habitat tokens. The pod owns every record; this page reads them and sends the habitat actions this seat allows through the pod door.">Habitats</Help></h1>
        <p className="mt-1 text-sm text-ink-soft">{INTRO}</p>
        <div className="mt-4 rounded-lg border border-line bg-surface p-4 text-sm">
          <p className="font-medium">Viewing habitats needs admin access</p>
          <p className="mt-1 text-ink-soft">
            Your current seat cannot view workspaces or access rules. Sign in
            with an admin account and bind an operator seat in Settings to view
            them.
          </p>
        </div>
      </div>
    );
  }
  if (toolsQ.isError) {
    const e = toolsQ.error as ApiError;
    if (e.kind === "network") {
      return (
        <div>
          <h1 className="text-lg font-semibold"><Help text="Habitats separate workspaces, roles, access boundaries, and habitat tokens. The pod owns every record; this page reads them and sends the habitat actions this seat allows through the pod door.">Habitats</Help></h1>
          <p className="mt-1 text-sm text-ink-soft">{INTRO}</p>
          <NotConnected why="The pod is not reachable, so habitats cannot be shown." />
        </div>
      );
    }
    return <Refusal error={e} onRetry={() => toolsQ.refetch()} />;
  }
  if (toolsQ.isPending) {
    return (
      <div>
        <h1 className="text-lg font-semibold"><Help text="Habitats separate workspaces, roles, access boundaries, and habitat tokens. The pod owns every record; this page reads them and sends the habitat actions this seat allows through the pod door.">Habitats</Help></h1>
        <p className="mt-1 text-sm text-ink-soft">{INTRO}</p>
        <PanelSkeleton rows={4} />
      </div>
    );
  }

  const caps = (toolsQ.data?.tools ?? []).filter(
    (tool): tool is { name: string; description?: string; allowed?: boolean } =>
      typeof tool.name === "string" && HABITAT_TOOL_NAMES.has(tool.name),
  );
  if (!caps.some((cap) => cap.allowed !== false)) {
    return (
      <div>
        <h1 className="text-lg font-semibold"><Help text="Habitats separate workspaces, roles, access boundaries, and habitat tokens. The pod owns every record; this page reads them and sends the habitat actions this seat allows through the pod door.">Habitats</Help></h1>
        <p className="mt-1 text-sm text-ink-soft">{INTRO}</p>
        <NotConnected why="This account cannot use habitat actions on this pod. Use the pod host CLI instead." />
      </div>
    );
  }

  return (
    <div>
      <h1 className="text-lg font-semibold"><Help text="Habitats separate workspaces, roles, access boundaries, and habitat tokens. The pod owns every record; this page reads them and sends the habitat actions this seat allows through the pod door.">Habitats</Help></h1>
      <p className="mt-1 text-sm text-ink-soft">{INTRO}</p>
      <HabitatsBody caps={caps} />
    </div>
  );
}
