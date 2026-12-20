import { useState } from "react";
import { useOperatorSeat } from "../../frame/conn";
import { AppLink } from "../../frame/AppLink";
import { PermissionExplainer } from "../../frame/PermissionExplainer";
import { Help } from "../../frame/Tooltip";
import { ToolPage } from "../../frame/ToolPage";
import { listFrom, ToolReadCard, useToolRead } from "../../frame/ToolRead";
import { unwrapResult } from "../../lib/action-result";
import type { AccessTool, PodReadState } from "../../lib/tool-read";
import {
  parseSyncStatus,
  toolAccess,
  type SyncStatusModel,
} from "../workbench/model";

/**
 * Module: connections (/connections, prd-web.md §13/§14).
 * Read-only guided view of pod connection reads: remote providers, connectors,
 * and sync provider count. Writes stay on /tools and are named honestly.
 */

export function rowsFrom(raw: unknown, key: "providers" | "connectors"): string[] | null {
  const rows = listFrom(raw, key);
  if (rows !== null) return rows;
  // The real vant_remote_listProviders answer is a provider-id -> details
  // map, not an array. Show names only: never echo provider config fields.
  const value = unwrapResult(raw);
  const map =
    value && typeof value === "object" && !Array.isArray(value) && key in value
      ? (value as Record<string, unknown>)[key]
      : null;
  if (!map || typeof map !== "object" || Array.isArray(map)) return null;
  const names: string[] = [];
  for (const [id, item] of Object.entries(map as Record<string, unknown>)) {
    let label = id;
    if (typeof item === "string" && item.trim()) {
      label = item.trim();
    } else if (item && typeof item === "object" && !Array.isArray(item)) {
      const row = item as Record<string, unknown>;
      const name = typeof row.name === "string" ? row.name.trim() : "";
      const type = typeof row.type === "string" ? row.type.trim() : "";
      if (name) label = name;
      else if (type) label = type;
    }
    if (label && !names.includes(label)) names.push(label);
  }
  return names;
}

function parseProviders(raw: unknown): string[] | null {
  return rowsFrom(raw, "providers");
}

function parseConnectors(raw: unknown): string[] | null {
  return rowsFrom(raw, "connectors");
}

export function ConnectionsCards({
  providersState,
  connectorsState,
  syncState,
  onRetry,
}: {
  providersState: PodReadState<string[]>;
  connectorsState: PodReadState<string[]>;
  syncState: PodReadState<SyncStatusModel>;
  onRetry: () => void;
}) {
  return (
    <div className="mt-4 grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
      <ToolReadCard
        tool="vant_remote_listProviders"
        title="Remote providers"
        state={providersState}
        emptyText="No remote providers reported."
        onRetry={onRetry}
        testId="connections-providers"
      >
        {(rows) => (
          <ul className="list-inside list-disc break-all text-xs">
            {rows.map((row, index) => (
              <li key={`${row}-${index}`} className="font-mono">
                {row}
              </li>
            ))}
          </ul>
        )}
      </ToolReadCard>
      <ToolReadCard
        tool="vant_connector_list"
        title="Connectors"
        state={connectorsState}
        emptyText="No connectors reported."
        onRetry={onRetry}
        testId="connections-connectors"
      >
        {(rows) => (
          <ul className="list-inside list-disc break-all text-xs">
            {rows.map((row, index) => (
              <li key={`${row}-${index}`} className="font-mono">
                {row}
              </li>
            ))}
          </ul>
        )}
      </ToolReadCard>
      <ToolReadCard
        tool="vant_sync_status"
        title="Sync status"
        state={syncState}
        onRetry={onRetry}
        testId="connections-sync"
      >
        {(sync) =>
          sync.providerCount === 0 ? (
            <p className="text-xs text-ink-soft">
              {sync.enabled === false
                ? "Sync is disabled on this pod."
                : "No sync providers configured on this pod."}
            </p>
          ) : (
            <p className="text-xs">
              {sync.enabled === null ? "" : `Sync ${sync.enabled ? "enabled" : "disabled"}. `}
              Provider count: {sync.providerCount}.
            </p>
          )
        }
      </ToolReadCard>
    </div>
  );
}

export function ConnectionsBody({ tools }: { tools: AccessTool[] }) {
  const operatorSeat = useOperatorSeat();
  const [attempt, setAttempt] = useState(0);
  const providersState = useToolRead(
    "vant_remote_listProviders",
    toolAccess(tools, "vant_remote_listProviders", operatorSeat),
    parseProviders,
    attempt,
  );
  const connectorsState = useToolRead(
    "vant_connector_list",
    toolAccess(tools, "vant_connector_list", operatorSeat),
    parseConnectors,
    attempt,
  );
  const syncState = useToolRead(
    "vant_sync_status",
    toolAccess(tools, "vant_sync_status", operatorSeat),
    parseSyncStatus,
    attempt,
  );
  const refresh = () => setAttempt((value) => value + 1);

  return (
    <div>
      <p className="mt-2 text-xs text-ink-soft">
        <Help text="Reads providers, connectors, and sync status from the pod again.">
          <button
            type="button"
            onClick={refresh}
            className="rounded border border-line px-2 py-1 text-xs hover:bg-ink/5"
          >
            Refresh
          </button>
        </Help>
      </p>
      {!operatorSeat ? (
        <div
          className="mt-3 rounded-lg border border-line bg-surface p-4 text-sm"
          data-testid="connections-guest-note"
        >
          <p className="font-medium">
            <Help text="A guest seat can read what the pod allows to guests. Remote provider details and all connection writes need an operator seat on an admin account.">
              Guest seat
            </Help>
          </p>
          <p className="mt-1 text-xs text-ink-soft">
            Non-operator guests see only read-class connector and sync answers. Remote provider
            reads and every write need an operator seat.
          </p>
          <PermissionExplainer needed="An admin account with an operator seat for connection writes" />
        </div>
      ) : null}
      <ConnectionsCards
        providersState={providersState}
        connectorsState={connectorsState}
        syncState={syncState}
        onRetry={refresh}
      />
      <p className="mt-4 text-xs text-ink-soft">
        <Help text="Each link opens the Tools page at that action, where you review the arguments and confirm before the pod runs it.">
          Writes stay in Tools:
        </Help>{" "} <AppLink to="/tools#vant_remote_addProvider">add provider</AppLink> ·{" "}
        <AppLink to="/tools#vant_connector_connect">connect connector</AppLink> ·{" "}
        <AppLink to="/tools#vant_sync_pushAll">sync push</AppLink> ·{" "}
        <AppLink to="/tools#vant_sync_pullAny">sync pull</AppLink> ·{" "}
        <AppLink to="/workbench">Workbench</AppLink>
      </p>
    </div>
  );
}

export default function Connections() {
  return (
    <ToolPage
      title="Connections"
      blurb="Read-only view of this pod's remote providers, connectors, and sync status. Connection and sync writes stay on the Tools explorer with review and confirm."
      noun="read connections"
      testId="connections"
    >
      {(tools) => <ConnectionsBody tools={tools} />}
    </ToolPage>
  );
}
