import { useEffect, useState } from "react";
import { ApiError, exec, health, properties } from "../../api";
import { Refusal } from "../../frame/Refusal";
import { ToolCall } from "../../frame/ToolCall";
import { Help } from "../../frame/Tooltip";
import { NotConnected, useDoorOpen, useOperatorSeat, useToolsQuery } from "../../frame/conn";
import { EmptyState, PanelSkeleton } from "../../frame/ui";
import { useApp } from "../../state";

/**
 * Module: nodes (catalog #17 at /nodes). Real node-registry, crew-bus mesh,
 * agora-sync, and attached-instance cards built from the door's actual tools
 * plus the edge's properties/health routes. Nothing is inferred: absent
 * tools, refused calls, and empty registries each get an explicit state.
 */

type ToolEntry = { name: string; description?: string; guestClass?: string; allowed?: boolean };

export interface NodeRecord {
  id: string;
  name: string;
  status: string | null;
  host: string | null;
  port: number | string | null;
}

export interface NodeStats {
  total: number;
  alive: number;
  joining: number;
  dead: number;
}

export interface MeshSelf {
  name: string | null;
  agentId: string | null;
  configured: boolean;
  listening: boolean;
}

export interface MeshPeer {
  key: string;
  name: string;
  id: string | null;
  url: string | null;
  status: string | null;
  pinned: boolean | null;
}

export interface SyncBus {
  bus: string;
  name: string | null;
  agentId: string | null;
  configured: boolean;
  listening: boolean;
  peers: number | null;
}

export interface SyncStatusModel {
  installedBuses: number | null;
  buses: SyncBus[];
  pending: number | null;
  msgPending: number | null;
}

export interface DoorFailure {
  message: string;
  code?: string;
}

export type LoadState<T> =
  | { s: "loading" }
  | { s: "ok"; data: T }
  | { s: "absent"; tool: string }
  | { s: "down"; err: unknown };

export interface PropertyEntry {
  id: string;
  name: string;
}

const DEDICATED_MESH_TOOLS = new Set(["nodes_list", "agora_nodes", "agora_sync_status"]);
const MESH_TOOL_RE = /^(nodes?_|mesh_|agora_nodes|node-registry|registry_|agora_sync_status)/;

function strOrNull(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function portOrNull(value: unknown): number | string | null {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim()) return value.trim();
  return null;
}

function numOrNull(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

/** True only for a returned refusal object ({ error, code }), never a throw. */
export function failureOf(raw: unknown): DoorFailure | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  const message = strOrNull(r.error);
  const code = strOrNull(r.code) ?? undefined;
  if (!message && !code) return null;
  return {
    message: message ?? "the pod returned an error code without a message",
    ...(code ? { code } : {}),
  };
}

export function normalizeNodes(raw: unknown): NodeRecord[] {
  const list = Array.isArray(raw)
    ? raw
    : raw && typeof raw === "object" && Array.isArray((raw as { nodes?: unknown }).nodes)
      ? (raw as { nodes: unknown[] }).nodes
      : [];
  const out: NodeRecord[] = [];
  for (const item of list) {
    if (!item || typeof item !== "object") continue;
    const r = item as Record<string, unknown>;
    const name = strOrNull(r.name);
    const id = strOrNull(r.id) ?? name;
    if (!id || !name) continue;
    out.push({
      id,
      name,
      status: strOrNull(r.status)?.toLowerCase() ?? null,
      host: strOrNull(r.host),
      port: portOrNull(r.port),
    });
  }
  return out;
}

export function nodeStats(nodes: NodeRecord[]): NodeStats {
  const stats: NodeStats = { total: nodes.length, alive: 0, joining: 0, dead: 0 };
  for (const node of nodes) {
    const status = (node.status ?? "").toLowerCase();
    if (status === "alive") stats.alive += 1;
    else if (status === "joining") stats.joining += 1;
    else if (status === "dead") stats.dead += 1;
  }
  return stats;
}

export function nodeAddress(node: Pick<NodeRecord, "host" | "port">): string | null {
  if (node.host && node.port !== null) return `${node.host}:${node.port}`;
  if (node.host) return node.host;
  if (node.port !== null) return `port ${node.port}`;
  return null;
}

export function normalizeProperties(raw: unknown): PropertyEntry[] {
  const list = Array.isArray(raw)
    ? raw
    : raw && typeof raw === "object" && Array.isArray((raw as { properties?: unknown }).properties)
      ? (raw as { properties: unknown[] }).properties
      : [];
  const out: PropertyEntry[] = [];
  const seen = new Set<string>();
  for (const item of list) {
    if (!item || typeof item !== "object") continue;
    const r = item as Record<string, unknown>;
    const id = strOrNull(r.id);
    if (!id || !/^[a-z0-9-]{1,40}$/.test(id) || seen.has(id)) continue;
    seen.add(id);
    out.push({ id, name: strOrNull(r.name) ?? id });
  }
  return out;
}

export function normalizeSelf(raw: unknown): MeshSelf {
  const obj = raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
  const self =
    obj.self && typeof obj.self === "object" && !Array.isArray(obj.self)
      ? (obj.self as Record<string, unknown>)
      : obj;
  return {
    name: strOrNull(self.name),
    agentId: strOrNull(self.agentId),
    configured: self.configured === true,
    listening: self.listening === true,
  };
}

export function normalizePeers(raw: unknown): MeshPeer[] {
  const list = Array.isArray(raw)
    ? raw
    : raw && typeof raw === "object" && Array.isArray((raw as { peers?: unknown }).peers)
      ? (raw as { peers: unknown[] }).peers
      : [];
  const out: MeshPeer[] = [];
  const seen = new Set<string>();
  for (const item of list) {
    let peer: MeshPeer | null = null;
    if (typeof item === "string") {
      const name = strOrNull(item);
      if (name) {
        peer = { key: `${name}|`, name, id: null, url: null, status: null, pinned: null };
      }
    } else if (item && typeof item === "object" && !Array.isArray(item)) {
      const r = item as Record<string, unknown>;
      const url = strOrNull(r.url) ?? strOrNull(r.address);
      const id = strOrNull(r.id);
      const name = strOrNull(r.name) ?? id ?? url;
      if (name) {
        peer = {
          key: `${name}|${url ?? ""}`,
          name,
          id,
          url,
          status: strOrNull(r.status),
          pinned: typeof r.pinned === "boolean" ? r.pinned : null,
        };
      }
    }
    if (!peer || seen.has(peer.key)) continue;
    seen.add(peer.key);
    out.push(peer);
  }
  return out;
}

export function normalizeSyncStatus(raw: unknown): SyncStatusModel {
  const obj = raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
  const busesRaw = Array.isArray(obj.buses) ? obj.buses : [];
  const buses: SyncBus[] = [];
  for (const item of busesRaw) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const r = item as Record<string, unknown>;
    buses.push({
      bus: strOrNull(r.bus) ?? "unnamed bus",
      name: strOrNull(r.name),
      agentId: strOrNull(r.agentId),
      configured: r.configured === true,
      listening: r.listening === true,
      peers: numOrNull(r.peers),
    });
  }
  return {
    installedBuses: numOrNull(obj.installedBuses),
    buses,
    pending: numOrNull(obj.pending),
    msgPending: numOrNull(obj.msgPending),
  };
}

export function filterBySearch<T>(items: T[], query: string, text: (item: T) => string): T[] {
  const needle = query.trim().toLowerCase();
  if (!needle) return items;
  return items.filter((item) => text(item).toLowerCase().includes(needle));
}

export function remainingMeshTools<T extends { name: string; description?: string }>(tools: T[]): T[] {
  return tools.filter(
    (tool) =>
      typeof tool.name === "string" && MESH_TOOL_RE.test(tool.name) && !DEDICATED_MESH_TOOLS.has(tool.name),
  );
}

export function healthSummary(raw: unknown): { tone: "ok" | "warn" | "unknown"; label: string } {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { tone: "unknown", label: "No status returned" };
  }
  const r = raw as Record<string, unknown>;
  if (r.ok === true) return { tone: "ok", label: "Healthy" };
  if (r.ok === false) return { tone: "warn", label: "Not healthy" };
  const status =
    typeof r.status === "string" ? r.status.trim() : typeof r.status === "number" ? String(r.status) : "";
  if (status) {
    if (/^(ok|up|healthy|ready|pass|passing)$/i.test(status)) {
      return { tone: "ok", label: "Healthy" };
    }
    if (/^(error|down|fail|failed|degraded|unhealthy|unreachable)$/i.test(status)) {
      return { tone: "warn", label: "Not healthy" };
    }
    return { tone: "unknown", label: `Status: ${status}` };
  }
  return { tone: "unknown", label: "No status returned" };
}

function statusBadgeClass(status: string | null): string {
  const s = (status ?? "").toLowerCase();
  if (s === "alive") return "border-moss/40 bg-moss/10 text-moss";
  if (s === "joining") return "border-accent/40 bg-accent/10 text-accent-deep";
  if (s === "dead") return "border-err/40 bg-err/10 text-err";
  return "border-line text-ink-soft";
}

function yesNoBadge(value: boolean): string {
  return value ? `border-moss/40 bg-moss/10 text-moss` : `border-line text-ink-soft`;
}

function ErrorState({ error, onRetry }: { error: unknown; onRetry?: () => void }) {
  if (error instanceof ApiError) {
    return <Refusal error={error} onRetry={onRetry} />;
  }
  const asRecord = error && typeof error === "object" ? (error as Record<string, unknown>) : null;
  const message =
    asRecord && typeof asRecord.message === "string"
      ? asRecord.message
      : error instanceof Error
        ? error.message
        : String(error ?? "unknown error");
  const code = asRecord && typeof asRecord.code === "string" ? asRecord.code : null;
  return (
    <div role="alert" className="rounded-lg border border-err/40 bg-err/5 p-4 text-sm">
      <p className="font-medium text-err">
        {code ? `Refused by the pod (${code})` : "Could not read this section"}
      </p>
      <p className="mt-1 text-ink-soft">{message}</p>
      {onRetry ? (
        <Help text="Read this section again from the pod.">
          <button
            type="button"
            onClick={onRetry}
            className="mt-3 rounded border border-line px-2 py-1 hover:bg-ink/5"
          >
            Try again
          </button>
        </Help>
      ) : null}
    </div>
  );
}

function SectionLoading({ rows = 2 }: { rows?: number }) {
  return (
    <div role="status" aria-label="Loading this section" className="rounded-lg border border-line bg-surface p-4">
      <PanelSkeleton rows={rows} />
    </div>
  );
}

function StatTile({
  label,
  value,
  help,
  tone = "default",
  className = "",
}: {
  label: string;
  value: number | string;
  help: string;
  tone?: "default" | "ok" | "warn";
  className?: string;
}) {
  const valueClass =
    tone === "ok" ? "text-moss" : tone === "warn" ? "text-err" : "text-ink";
  return (
    <div className={`rounded-lg border border-line bg-surface px-3 py-2 ${className}`}>
      <Help text={help}>
        <p className="text-[11px] uppercase tracking-wider text-ink-soft">{label}</p>
      </Help>
      <p className={`mt-0.5 text-lg font-semibold ${valueClass}`}>{value}</p>
    </div>
  );
}

function SearchInput({
  value,
  onChange,
  label,
  placeholder,
  help,
}: {
  value: string;
  onChange: (value: string) => void;
  label: string;
  placeholder: string;
  help: string;
}) {
  return (
    <div className="flex items-center gap-2">
      <Help text={help}>
        <input
          type="search"
          value={value}
          onChange={(e) => onChange(e.target.value)}
          aria-label={label}
          placeholder={placeholder}
          className="min-w-0 flex-1 rounded border border-line bg-paper px-2.5 py-1.5 text-sm placeholder:text-ink-soft/70 focus:border-accent focus:outline-none"
        />
      </Help>
      {value.trim() ? (
        <Help text="Clear the search text and show the full list again.">
          <button
            type="button"
            onClick={() => onChange("")}
            className="shrink-0 rounded border border-line px-2 py-1 text-xs hover:bg-ink/5"
          >
            Clear
          </button>
        </Help>
      ) : null}
    </div>
  );
}

export function InstanceSection({
  activeProperty,
  propsState,
  healthState,
  onRetry,
}: {
  activeProperty: string;
  propsState: LoadState<PropertyEntry[]>;
  healthState: LoadState<unknown>;
  onRetry?: () => void;
}) {
  const attached = propsState.s === "ok" ? propsState.data : [];
  const activeEntry = attached.find((p) => p.id === activeProperty);
  const activeName = activeEntry?.name ?? activeProperty;

  return (
    <section data-testid="instance-card" className="mt-6">
      <Help text="This dashboard, the other dashboards attached to the site, and the active pod's health. Server addresses stay private; only names and IDs appear here.">
        <h2 className="text-sm font-semibold">Dashboards</h2>
      </Help>
      <p className="mt-1 text-xs text-ink-soft">
        This dashboard, the others attached to it, and the active pod's health.
        Server addresses stay private; only names and IDs appear here.
      </p>
      <div className="mt-3 grid gap-3 md:grid-cols-3">
        <div className="rounded-lg border border-line bg-surface p-3 text-sm">
          <div className="flex items-center justify-between gap-2">
            <Help text="The property this browser is viewing now. It matches the ?p= value in the page link.">
              <p className="text-xs font-semibold uppercase tracking-wider text-ink-soft">
                Active instance
              </p>
            </Help>
            <span className="rounded-full border border-moss/40 bg-moss/10 px-2 py-0.5 text-xs text-moss">
              active
            </span>
          </div>
          <p className="mt-2 font-medium">{activeName}</p>
          <p className="font-mono text-[11px] text-ink-soft">{activeProperty}</p>
          {propsState.s === "ok" && !activeEntry ? (
            <p className="mt-2 text-xs text-ink-soft">
              This dashboard is not in the attached list.
            </p>
          ) : null}
        </div>

        <div className="rounded-lg border border-line bg-surface p-3 text-sm">
          <div className="flex items-center justify-between gap-2">
            <Help text="Every property this site has attached. Switch between them with the property switcher in the top bar.">
              <p className="text-xs font-semibold uppercase tracking-wider text-ink-soft">
                Attached instances
              </p>
            </Help>
            {propsState.s === "ok" ? (
              <span className="rounded-full border border-line px-2 py-0.5 text-xs text-ink-soft">
                {attached.length}
              </span>
            ) : null}
          </div>
          <div className="mt-2">
            {propsState.s === "loading" ? (
              <PanelSkeleton rows={2} />
            ) : propsState.s === "absent" ? (
              <EmptyState
                title="Dashboard list is not available"
                detail={
                  <p className="mt-1 text-ink-soft">
                    This site does not offer the dashboard list action, so attached dashboards
                    cannot be shown.
                  </p>
                }
              />
            ) : propsState.s === "down" ? (
              <ErrorState error={propsState.err} onRetry={onRetry} />
            ) : attached.length === 0 ? (
              <p className="text-xs text-ink-soft">
                No other dashboards are attached yet.
              </p>
            ) : (
              <ul className="space-y-1.5">
                {attached.map((prop) => (
                  <li
                    key={prop.id}
                    className="flex items-center justify-between gap-2 rounded border border-line px-2 py-1 text-xs"
                  >
                    <span className="min-w-0">
                      <span className="block truncate font-medium">{prop.name}</span>
                      <span className="block truncate font-mono text-[10px] text-ink-soft">
                        {prop.id}
                      </span>
                    </span>
                    {prop.id === activeProperty ? (
                      <span className="shrink-0 rounded-full border border-moss/40 bg-moss/10 px-1.5 py-0.5 text-[10px] text-moss">
                        active
                      </span>
                    ) : null}
                  </li>
                ))}
              </ul>
            )}
          </div>
        </div>

        <div className="rounded-lg border border-line bg-surface p-3 text-sm">
          <Help text="The active pod's health answer from this site's health check. An error means the check could not be read, not that the pod is healthy.">
            <p className="text-xs font-semibold uppercase tracking-wider text-ink-soft">Pod health</p>
          </Help>
          <div className="mt-2">
            {healthState.s === "loading" ? (
              <PanelSkeleton rows={2} />
            ) : healthState.s === "absent" ? (
              <EmptyState
                title="Pod health is not available"
                detail={
                  <p className="mt-1 text-ink-soft">
                    This site does not offer the health check action, so pod health cannot be shown.
                  </p>
                }
              />
            ) : healthState.s === "down" ? (
              <ErrorState error={healthState.err} onRetry={onRetry} />
            ) : (
              <HealthView payload={healthState.data} />
            )}
          </div>
        </div>
      </div>
    </section>
  );
}

function HealthView({ payload }: { payload: unknown }) {
  const summary = healthSummary(payload);
  const badgeClass =
    summary.tone === "ok"
      ? "border-moss/40 bg-moss/10 text-moss"
      : summary.tone === "warn"
        ? "border-err/40 bg-err/10 text-err"
        : "border-line text-ink-soft";
  return (
    <div data-testid="health-summary">
      <span className={`inline-block rounded-full border px-2 py-0.5 text-xs ${badgeClass}`}>
        {summary.label}
      </span>
      <p className="mt-2 text-xs text-ink-soft">
        Read from this site's health check.
      </p>
      <details className="mt-2 rounded border border-line bg-paper p-2 text-xs">
        <Help text="The complete health payload the site returned, shown as received.">
          <summary className="cursor-pointer text-ink-soft">Full health answer</summary>
        </Help>
        <pre className="mt-2 whitespace-pre-wrap break-words font-mono text-[11px] [overflow-wrap:anywhere]">
          {JSON.stringify(payload, null, 2)}
        </pre>
      </details>
    </div>
  );
}

export function NodeRegistrySection({
  state,
  onRetry,
}: {
  state: LoadState<NodeRecord[]>;
  onRetry?: () => void;
}) {
  const [query, setQuery] = useState("");
  const nodes = state.s === "ok" ? state.data : [];
  const stats = nodeStats(nodes);
  const shown = filterBySearch(nodes, query, (n) =>
    [n.name, n.id, n.status ?? "", n.host ?? "", n.port !== null ? String(n.port) : ""].join(" "),
  );
  const searching = query.trim().length > 0;

  return (
    <section data-testid="node-registry" className="mt-8">
      <div className="flex flex-wrap items-end justify-between gap-2">
        <div>
          <Help text="The pods and peers this registry knows about. Search and counts only narrow the returned list.">
            <h2 className="text-sm font-semibold">Node registry</h2>
          </Help>
          <p className="mt-1 text-xs text-ink-soft">
            The pods this registry knows about.
          </p>
        </div>
        {state.s === "ok" ? (
          <span className="rounded-full border border-line px-2 py-0.5 text-xs text-ink-soft">
            {`${stats.total} node${stats.total === 1 ? "" : "s"}`}
          </span>
        ) : null}
      </div>
      <div className="mt-3">
        {state.s === "loading" ? (
          <SectionLoading rows={2} />
        ) : state.s === "absent" ? (
          <EmptyState
            title="Node list is not available"
            detail={
              <p className="mt-1 text-ink-soft">
                This pod does not offer the node list action ({state.tool}), so there is no
                node data to show.
              </p>
            }
          />
        ) : state.s === "down" ? (
          <ErrorState error={state.err} onRetry={onRetry} />
        ) : (
          <>
            <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
              <StatTile label="Total" value={stats.total} help="Total nodes in the registry list the pod returned." />
              <StatTile label="Alive" value={stats.alive} help="Nodes the pod reports as alive." tone={stats.alive > 0 ? "ok" : "default"} />
              <StatTile label="Joining" value={stats.joining} help="Nodes the pod reports as joining the mesh." />
              <StatTile label="Dead" value={stats.dead} help="Nodes the pod reports as dead. A non-zero count is a warning sign." tone={stats.dead > 0 ? "warn" : "default"} />
            </div>
            {nodes.length === 0 ? (
              <div className="mt-3">
                <EmptyState
                  title="No registered nodes"
                  detail={
                    <p className="mt-1 text-ink-soft">
                      This pod has no nodes to show yet. Register one on the pod
                      to see it here.
                    </p>
                  }
                />
              </div>
            ) : (
              <>
                <div className="mt-3">
                  <SearchInput
                    value={query}
                    onChange={setQuery}
                    label="Search nodes"
                    placeholder="Search nodes by name or ID"
                    help="Narrow the visible node list by name, id, address, status, or port. This only filters the list the pod returned."
                  />
                </div>
                {shown.length === 0 ? (
                  <div className="mt-3">
                    <EmptyState
                      title={searching ? "No nodes match the search" : "No nodes reported"}
                      detail={
                        <Help text="Clear the search text and show every node again.">
                          <button
                            type="button"
                            onClick={() => setQuery("")}
                            className="mt-2 rounded border border-line px-2 py-1 text-xs hover:bg-ink/5"
                          >
                            Clear search
                          </button>
                        </Help>
                      }
                    />
                  </div>
                ) : (
                  <ul className="mt-3 grid gap-2 md:grid-cols-2">
                    {shown.map((node) => (
                      <li
                        key={node.id}
                        className="rounded-lg border border-line bg-surface p-3 text-sm"
                      >
                        <div className="flex items-start justify-between gap-2">
                          <div className="min-w-0">
                            <p className="truncate font-medium" title={node.name}>{node.name}</p>
                            <p className="truncate font-mono text-[11px] text-ink-soft" title={node.id}>{node.id}</p>
                          </div>
                          <span
                            className={`shrink-0 rounded-full border px-2 py-0.5 text-xs ${statusBadgeClass(node.status)}`}
                          >
                            {node.status ?? "unreported"}
                          </span>
                        </div>
                        <p className="mt-2 font-mono text-xs text-ink-soft">
                          {nodeAddress(node) ?? "address not reported"}
                        </p>
                      </li>
                    ))}
                  </ul>
                )}
              </>
            )}
          </>
        )}
      </div>
    </section>
  );
}

export function MeshSection({
  state,
  onRetry,
  locked = false,
}: {
  state: LoadState<{ self: MeshSelf; peers: MeshPeer[] }>;
  onRetry?: () => void;
  locked?: boolean;
}) {
  const [query, setQuery] = useState("");
  const self = state.s === "ok" ? state.data.self : null;
  const peers = state.s === "ok" ? state.data.peers : [];
  const shown = filterBySearch(peers, query, (p) =>
    [p.name, p.id ?? "", p.url ?? "", p.status ?? ""].join(" "),
  );
  const namesOnly = peers.length > 0 && peers.some((p) => p.id === null && p.url === null && p.status === null);

  return (
    <section data-testid="crew-bus-mesh" className="mt-8">
      <Help text="This pod's crew bus name and agent id, plus the peers it knows. Reading peers may need an operator seat.">
        <h2 className="text-sm font-semibold">Crew bus</h2>
      </Help>
      <p className="mt-1 text-xs text-ink-soft">
        This pod's crew bus name and agent ID, plus the peers it knows.
      </p>
      <div className="mt-3">
        {locked ? (
          <EmptyState
            title="Crew bus needs an operator seat"
            detail={
              <p className="mt-1 text-ink-soft">
                Reading crew bus peers is a write-class action. Sign in with an
                admin account and bind an operator seat in Settings to view it.
              </p>
            }
          />
        ) : state.s === "loading" ? (
          <SectionLoading rows={2} />
        ) : state.s === "absent" ? (
          <EmptyState
            title="Crew bus is not available"
            detail={
              <p className="mt-1 text-ink-soft">
                This pod does not offer the crew bus action ({state.tool}), so there is no
                crew bus data to show.
              </p>
            }
          />
        ) : state.s === "down" ? (
          <ErrorState error={state.err} onRetry={onRetry} />
        ) : self ? (
          <>
            <div className="rounded-lg border border-line bg-surface p-3 text-sm">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <p className="text-xs font-semibold uppercase tracking-wider text-ink-soft">
                  This pod
                </p>
                <div className="flex flex-wrap gap-1.5 text-xs">
                  <span
                    className={`rounded-full border px-2 py-0.5 ${yesNoBadge(self.configured)}`}
                  >
                    {self.configured ? "configured" : "not configured"}
                  </span>
                  <span
                    className={`rounded-full border px-2 py-0.5 ${yesNoBadge(self.listening)}`}
                  >
                    {self.listening ? "listening" : "not listening"}
                  </span>
                </div>
              </div>
              <dl className="mt-2 grid gap-2 sm:grid-cols-2">
                <div>
                  <dt className="text-[11px] uppercase tracking-wider text-ink-soft">
                    <Help text="The crew bus name this pod reports for itself.">
                      <span>Name</span>
                    </Help>
                  </dt>
                  <dd className="mt-0.5 font-mono text-xs">{self.name ?? "not reported"}</dd>
                </div>
                <div>
                  <dt className="text-[11px] uppercase tracking-wider text-ink-soft">
                    <Help text="The agent id this pod uses on the crew bus.">
                      <span>Agent ID</span>
                    </Help>
                  </dt>
                  <dd className="mt-0.5 font-mono text-xs">{self.agentId ?? "not reported"}</dd>
                </div>
              </dl>
            </div>

            {!self.configured ? (
              <div
                data-testid="mesh-unconfigured"
                className="mt-3 rounded-lg border border-line bg-surface p-3 text-sm"
              >
                <p className="font-medium">Crew bus is not configured</p>
                <p className="mt-1 text-xs text-ink-soft">
                  Set up a crew bus on this pod to share updates with peers.
                </p>
              </div>
            ) : null}

            <div className="mt-4">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <Help text="Other crew-bus nodes this pod knows about. Pinned peers and live status come from the pod's own answer.">
                  <h3 className="text-xs font-semibold uppercase tracking-wider text-ink-soft">
                    Peers
                  </h3>
                </Help>
                <span className="rounded-full border border-line px-2 py-0.5 text-xs text-ink-soft">
                  {`${peers.length} peer${peers.length === 1 ? "" : "s"}`}
                </span>
              </div>
              {peers.length === 0 ? (
                <div className="mt-2">
                  <EmptyState
                    title="No peers registered"
                    detail={
                      <p className="mt-1 text-ink-soft">
                        {self.configured
                          ? "This pod has no peers yet."
                          : "The crew bus is not configured, so no peers are listed."}
                      </p>
                    }
                  />
                </div>
              ) : (
                <>
                  {namesOnly ? (
                    <p className="mt-2 text-xs text-ink-soft">
                      Only peer names are available. The pod did not report addresses or live
                      status.
                    </p>
                  ) : null}
                  <div className="mt-2">
                    <SearchInput
                      value={query}
                      onChange={setQuery}
                      label="Search peers"
                      placeholder="Search peers by name or ID"
                      help="Narrow the visible peer list by name, id, address, or status. This only filters the list the pod returned."
                    />
                  </div>
                  {shown.length === 0 ? (
                    <div className="mt-2">
                      <EmptyState
                        title="No peers match the search"
                        detail={
                          <Help text="Clear the search text and show every peer again.">
                            <button
                              type="button"
                              onClick={() => setQuery("")}
                              className="mt-2 rounded border border-line px-2 py-1 text-xs hover:bg-ink/5"
                            >
                              Clear search
                            </button>
                          </Help>
                        }
                      />
                    </div>
                  ) : (
                    <ul className="mt-2 grid gap-2 md:grid-cols-2">
                      {shown.map((peer) => (
                        <li
                          key={peer.key}
                          className="rounded-lg border border-line bg-surface p-3 text-sm"
                        >
                          <div className="flex items-start justify-between gap-2">
                            <p className="min-w-0 truncate font-medium" title={peer.name}>{peer.name}</p>
                            <div className="flex shrink-0 flex-wrap justify-end gap-1">
                              {peer.pinned === true ? (
                                <span className="rounded-full border border-line px-2 py-0.5 text-[11px] text-ink-soft">
                                  pinned
                                </span>
                              ) : null}
                              {peer.status ? (
                                <span
                                  className={`rounded-full border px-2 py-0.5 text-[11px] ${statusBadgeClass(peer.status)}`}
                                >
                                  {peer.status}
                                </span>
                              ) : null}
                            </div>
                          </div>
                          {peer.id || peer.url ? (
                            <dl className="mt-2 space-y-1 text-xs text-ink-soft">
                              {peer.id ? (
                                <div className="flex gap-2">
                                  <dt>ID</dt>
                                  <dd className="min-w-0 truncate font-mono" title={peer.id}>{peer.id}</dd>
                                </div>
                              ) : null}
                              {peer.url ? (
                                <div className="flex gap-2">
                                  <dt>Address</dt>
                                  <dd className="min-w-0 truncate font-mono" title={peer.url}>{peer.url}</dd>
                                </div>
                              ) : null}
                            </dl>
                          ) : null}
                        </li>
                      ))}
                    </ul>
                  )}
                </>
              )}
            </div>
          </>
        ) : null}
      </div>
    </section>
  );
}

export function SyncSection({
  state,
  onRetry,
}: {
  state: LoadState<SyncStatusModel>;
  onRetry?: () => void;
}) {
  return (
    <section data-testid="sync-status" className="mt-8">
      <Help text="What this pod's crew buses are syncing and how much work is waiting. Missing fields show not reported.">
        <h2 className="text-sm font-semibold">Agora sync</h2>
      </Help>
      <p className="mt-1 text-xs text-ink-soft">
        What this pod's crew buses are syncing, and how much work is waiting.
      </p>
      <div className="mt-3">
        {state.s === "loading" ? (
          <SectionLoading rows={2} />
        ) : state.s === "absent" ? (
          <EmptyState
            title="Sync status is not available"
            detail={
              <p className="mt-1 text-ink-soft">
                This pod does not offer the sync status action ({state.tool}), so there is no
                sync status to show.
              </p>
            }
          />
        ) : state.s === "down" ? (
          <ErrorState error={state.err} onRetry={onRetry} />
        ) : (
          <>
            <div className="grid grid-cols-2 gap-2 sm:grid-cols-3">
              <StatTile
                label="Installed buses"
                help="Number of agora-sync buses installed on this pod."
                value={state.data.installedBuses ?? "not reported"}
              />
              <StatTile label="Pending pulls" help="Sync pulls still waiting to finish." value={state.data.pending ?? "not reported"} />
              <StatTile
                className="col-span-2 sm:col-span-1"
                label="Pending message pushes"
                help="Crew-bus messages still waiting to be pushed."
                value={state.data.msgPending ?? "not reported"}
              />
            </div>
            {state.data.buses.length === 0 ? (
              <div className="mt-3">
                <EmptyState
                  title="No sync buses installed"
                  detail={
                    <p className="mt-1 text-ink-soft">
                      Turn on sync for a crew bus on this pod to see it here.
                    </p>
                  }
                />
              </div>
            ) : (
              <ul className="mt-3 grid gap-2 md:grid-cols-2">
                {state.data.buses.map((bus, index) => (
                  <li
                    key={`${bus.bus}:${index}`}
                    className="rounded-lg border border-line bg-surface p-3 text-sm"
                  >
                    <div className="flex flex-wrap items-start justify-between gap-2">
                      <div className="min-w-0">
                        <p className="truncate font-medium" title={bus.name ?? "unnamed bus"}>{bus.name ?? "unnamed bus"}</p>
                        <p className="truncate font-mono text-[11px] text-ink-soft" title={bus.bus}>{bus.bus}</p>
                      </div>
                      <div className="flex flex-wrap gap-1.5 text-xs">
                        <span
                          className={`rounded-full border px-2 py-0.5 ${yesNoBadge(bus.configured)}`}
                        >
                          {bus.configured ? "configured" : "not configured"}
                        </span>
                        <span
                          className={`rounded-full border px-2 py-0.5 ${yesNoBadge(bus.listening)}`}
                        >
                          {bus.listening ? "listening" : "not listening"}
                        </span>
                      </div>
                    </div>
                    <dl className="mt-2 grid grid-cols-2 gap-2 text-xs text-ink-soft">
                      <div>
                        <dt>
                          <Help text="Agent id this crew bus reports.">
                            <span>Agent ID</span>
                          </Help>
                        </dt>
                        <dd className="mt-0.5 truncate font-mono" title={bus.agentId ?? "not reported"}>{bus.agentId ?? "not reported"}</dd>
                      </div>
                      <div>
                        <dt>
                          <Help text="Number of peers this crew bus knows.">
                            <span>Peers</span>
                          </Help>
                        </dt>
                        <dd className="mt-0.5 font-mono">{bus.peers ?? "not reported"}</dd>
                      </div>
                    </dl>
                  </li>
                ))}
              </ul>
            )}
          </>
        )}
      </div>
    </section>
  );
}

function NodesBody({
  tools,
  attempt,
  onRefresh,
}: {
  tools: ToolEntry[];
  attempt: number;
  onRefresh: () => void;
}) {
  const activeProperty = useApp((s) => s.property);
  const operatorSeat = useOperatorSeat();
  const [propsState, setPropsState] = useState<LoadState<PropertyEntry[]>>({ s: "loading" });
  const [healthState, setHealthState] = useState<LoadState<unknown>>({ s: "loading" });
  const [nodesState, setNodesState] = useState<LoadState<NodeRecord[]>>({ s: "loading" });
  const [meshState, setMeshState] = useState<LoadState<{ self: MeshSelf; peers: MeshPeer[] }>>({
    s: "loading",
  });
  const [syncState, setSyncState] = useState<LoadState<SyncStatusModel>>({ s: "loading" });

  const usable = (tool: ToolEntry): boolean =>
    tool.allowed !== false && (operatorSeat || tool.guestClass === "read");
  const usableTools = tools.filter(usable);
  const registered = new Set(usableTools.map((t) => t.name));
  const hasNodes = registered.has("nodes_list");
  const hasMesh = registered.has("agora_nodes");
  const hasSync = registered.has("agora_sync_status");
  const meshLocked = tools.some(
    (tool) => typeof tool.name === "string" && MESH_TOOL_RE.test(tool.name) && tool.allowed !== false && !usable(tool),
  );

  useEffect(() => {
    let alive = true;
    setPropsState({ s: "loading" });
    properties()
      .then((res) => {
        if (alive) setPropsState({ s: "ok", data: normalizeProperties(res) });
      })
      .catch((err: unknown) => {
        if (alive) setPropsState({ s: "down", err });
      });
    return () => {
      alive = false;
    };
  }, [attempt]);

  useEffect(() => {
    let alive = true;
    setHealthState({ s: "loading" });
    health()
      .then((res) => {
        if (alive) setHealthState({ s: "ok", data: res });
      })
      .catch((err: unknown) => {
        if (alive) setHealthState({ s: "down", err });
      });
    return () => {
      alive = false;
    };
  }, [attempt]);

  useEffect(() => {
    let alive = true;
    if (!hasNodes) {
      setNodesState({ s: "absent", tool: "nodes_list" });
      return () => {
        alive = false;
      };
    }
    setNodesState({ s: "loading" });
    exec("nodes_list", {})
      .then((raw) => {
        if (!alive) return;
        const fail = failureOf(raw);
        if (fail) {
          setNodesState({ s: "down", err: fail });
          return;
        }
        const shaped = Array.isArray(raw) || (raw && typeof raw === "object" && Array.isArray((raw as { nodes?: unknown }).nodes));
        if (!shaped) {
          setNodesState({
            s: "down",
            err: { message: "The pod sent node data in an unexpected shape." },
          });
          return;
        }
        setNodesState({ s: "ok", data: normalizeNodes(raw) });
      })
      .catch((err: unknown) => {
        if (alive) setNodesState({ s: "down", err });
      });
    return () => {
      alive = false;
    };
  }, [attempt, hasNodes]);

  useEffect(() => {
    let alive = true;
    if (!hasMesh) {
      setMeshState({ s: "absent", tool: "agora_nodes" });
      return () => {
        alive = false;
      };
    }
    setMeshState({ s: "loading" });
    exec("agora_nodes", {})
      .then((raw) => {
        if (!alive) return;
        const fail = failureOf(raw);
        if (fail) {
          setMeshState({ s: "down", err: fail });
          return;
        }
        const obj = raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, unknown>) : null;
        if (!obj || !obj.self || typeof obj.self !== "object" || !Array.isArray(obj.peers)) {
          setMeshState({
            s: "down",
            err: { message: "The pod sent crew bus data in an unexpected shape." },
          });
          return;
        }
        setMeshState({
          s: "ok",
          data: { self: normalizeSelf(raw), peers: normalizePeers(raw) },
        });
      })
      .catch((err: unknown) => {
        if (alive) setMeshState({ s: "down", err });
      });
    return () => {
      alive = false;
    };
  }, [attempt, hasMesh]);

  useEffect(() => {
    let alive = true;
    if (!hasSync) {
      setSyncState({ s: "absent", tool: "agora_sync_status" });
      return () => {
        alive = false;
      };
    }
    setSyncState({ s: "loading" });
    exec("agora_sync_status", {})
      .then((raw) => {
        if (!alive) return;
        const fail = failureOf(raw);
        if (fail) {
          setSyncState({ s: "down", err: fail });
          return;
        }
        const obj = raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, unknown>) : null;
        if (!obj || !Array.isArray(obj.buses)) {
          setSyncState({
            s: "down",
            err: { message: "The pod sent sync data in an unexpected shape." },
          });
          return;
        }
        setSyncState({ s: "ok", data: normalizeSyncStatus(raw) });
      })
      .catch((err: unknown) => {
        if (alive) setSyncState({ s: "down", err });
      });
    return () => {
      alive = false;
    };
  }, [attempt, hasSync]);

  const remaining = remainingMeshTools(usableTools);

  return (
    <>
      <InstanceSection
        activeProperty={activeProperty}
        propsState={propsState}
        healthState={healthState}
        onRetry={onRefresh}
      />
      <NodeRegistrySection state={nodesState} onRetry={onRefresh} />
      <MeshSection state={meshState} onRetry={onRefresh} locked={!operatorSeat && !hasMesh && meshLocked} />
      <SyncSection state={syncState} onRetry={onRefresh} />
      {!operatorSeat && meshLocked ? (
        <section
          data-testid="mesh-operator-gate"
          className="mt-8 rounded-lg border border-line bg-surface p-4 text-sm"
        >
          <p className="font-medium">Mesh actions need an operator seat</p>
          <p className="mt-1 text-ink-soft">
            Reading peers and running mesh actions are write-class actions. Sign in
            with an admin account and bind an operator seat in Settings to use them.
          </p>
        </section>
      ) : null}
      {remaining.length > 0 ? (
        <section data-testid="other-mesh-tools" className="mt-8">
          <Help text="Other node and mesh actions this pod offers. Open one to see what it needs, then run it.">
            <h2 className="text-sm font-semibold">More mesh actions</h2>
          </Help>
          <p className="mt-1 text-xs text-ink-soft">
            Other node and mesh actions this pod offers. Open one to see what
            it needs, then run it.
          </p>
          <div className="mt-2">
            {remaining.map((cap) => (
              <ToolCall key={cap.name} name={cap.name} description={cap.description} />
            ))}
          </div>
        </section>
      ) : null}
    </>
  );
}

export default function Nodes() {
  const open = useDoorOpen();
  const toolsQ = useToolsQuery();
  const [attempt, setAttempt] = useState(0);

  if (!open) {
    return (
      <NotConnected why="You are not connected yet. Sign in or add a guest token in Settings to see nodes and mesh." />
    );
  }

  const refresh = () => {
    void toolsQ.refetch();
    setAttempt((a) => a + 1);
  };

  return (
    <div>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <Help text="See the pods this deployment knows, the peers they share, and the dashboards attached to this site. Each section shows the pod's answer and says when data is missing.">
          <h1 className="text-lg font-semibold">Nodes &amp; mesh</h1>
        </Help>
        <Help text="Read the attached dashboards, node registry, crew bus, sync status, and pod health again.">
          <button
            type="button"
            onClick={refresh}
            disabled={toolsQ.isPending || toolsQ.isFetching}
            className="rounded border border-line px-2 py-1 text-xs hover:bg-ink/5 disabled:opacity-50"
          >
              {toolsQ.isFetching ? "Refreshing…" : "Refresh"}
          </button>
        </Help>
      </div>
      <p className="mt-1 text-sm text-ink-soft">
        See the pods this deployment knows, the peers they share, and the
        dashboards attached to this site. Each section shows the pod's answer
        and says plainly when data is missing.
      </p>

      {toolsQ.isPending ? (
        <div className="mt-6">
          <PanelSkeleton rows={4} />
        </div>
      ) : toolsQ.isError ? (
        <div className="mt-6">
          {(() => {
            const e = toolsQ.error as ApiError;
            if (e.kind === "network") {
              return <NotConnected why="This site cannot reach the pod, so nodes and mesh data cannot load." />;
            }
            return <Refusal error={e} onRetry={() => void toolsQ.refetch()} />;
          })()}
        </div>
      ) : (
        <NodesBody tools={toolsQ.data?.tools ?? []} attempt={attempt} onRefresh={refresh} />
      )}
    </div>
  );
}
