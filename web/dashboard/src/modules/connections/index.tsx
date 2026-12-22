import { useEffect, useState } from "react";
import {
  ApiError,
  complianceCatalog,
  complianceExport,
  type ComplianceCatalog,
  type ComplianceEvidenceExport,
} from "../../api";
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
 *
 * The compliance evidence card is the read-only adapter proof (ADR 0011):
 * GET /api/compliance lists installed declarative packs and GET
 * /api/compliance/export runs the pack's allow-listed read-only queries
 * server-side with the active pod seat. The page never enforces policy.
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
        emptyText="No sync providers configured on this pod."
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

export type ComplianceCatalogState =
  | { s: "loading" }
  | { s: "ok"; catalog: ComplianceCatalog }
  | { s: "down"; msg: string };

export type ComplianceExportState =
  | { s: "idle" }
  | { s: "loading"; pack: string }
  | { s: "ok"; pack: string; report: ComplianceEvidenceExport }
  | { s: "down"; pack: string; msg: string };

function errorText(error: unknown): string {
  if (error instanceof ApiError) return error.message;
  if (error instanceof Error && error.message) return error.message;
  return "The dashboard did not answer.";
}

function queryCount(catalog: ComplianceCatalog): number {
  return catalog.packs.reduce(
    (total, pack) => total + pack.controls.reduce((sum, control) => sum + control.queries.length, 0),
    0,
  );
}

export function ComplianceCards({
  catalogState,
  exportState,
  operatorSeat,
  onExport,
  onRetry,
}: {
  catalogState: ComplianceCatalogState;
  exportState: ComplianceExportState;
  operatorSeat: boolean;
  onExport: (packId: string) => void;
  onRetry: () => void;
}) {
  return (
    <section
      className="mt-6 min-w-0 rounded-lg border border-line bg-surface p-4 text-sm"
      data-testid="compliance-card"
    >
      <h2 className="font-semibold">
        <Help text="Declarative compliance packs map controls to read-only pod evidence queries. The server runs an export with the active pod seat. A pack never enforces policy, and an export is self-attested, not a certificate.">
          Compliance evidence
        </Help>
      </h2>
      <p className="mt-1 text-ink-soft">
        Read-only evidence packs list checks the pod can answer now. They do not
        change policy or certify compliance.
      </p>

      {catalogState.s === "loading" ? (
        <p className="mt-3 text-xs text-ink-soft" data-testid="compliance-loading">
          Loading installed packs…
        </p>
      ) : null}

      {catalogState.s === "down" ? (
        <div className="mt-3 rounded border border-line p-3" data-testid="compliance-refused">
          <p className="text-xs text-ink-soft">{catalogState.msg}</p>
          <button
            type="button"
            onClick={onRetry}
            className="mt-2 rounded border border-line px-2 py-1 text-xs hover:bg-ink/5"
          >
            Retry
          </button>
        </div>
      ) : null}

      {catalogState.s === "ok" ? (
        <>
          <p className="mt-3 text-xs text-ink-soft">
            {catalogState.catalog.notice} Contract: {" "}
            <span className="font-mono">{catalogState.catalog.contract}</span>. Adapter:{" "}
            <span className="font-mono">
              {catalogState.catalog.adapter.id} {catalogState.catalog.adapter.version}
            </span>
            . Packs: {catalogState.catalog.packs.length}. Declared queries:{" "}
            {queryCount(catalogState.catalog)}.
          </p>

          {catalogState.catalog.packs.length === 0 ? (
            <p className="mt-3 text-xs text-ink-soft">No compliance packs are installed.</p>
          ) : (
            <ul className="mt-3 space-y-3">
              {catalogState.catalog.packs.map((pack) => (
                <li key={pack.id} className="rounded-lg border border-line p-3">
                  <div className="flex flex-wrap items-start justify-between gap-2">
                    <div className="min-w-0">
                      <p className="font-medium">{pack.title}</p>
                      <p className="mt-0.5 text-xs text-ink-soft">
                        <span className="break-all font-mono">{pack.id}</span> {pack.version} ·{" "}
                        {pack.standard.id} · retention {pack.retentionDays} days
                      </p>
                    </div>
                    {operatorSeat ? (
                      <button
                        type="button"
                        data-testid={`compliance-export-${pack.id}`}
                        onClick={() => onExport(pack.id)}
                        disabled={exportState.s === "loading"}
                        className="rounded border border-line px-2 py-1 text-xs hover:bg-ink/5 disabled:opacity-50"
                      >
                        {exportState.s === "loading" && exportState.pack === pack.id
                          ? "Exporting…"
                          : "Export evidence"}
                      </button>
                    ) : (
                      <span className="text-xs text-ink-soft">
                        Export needs an admin account with an operator seat.
                      </span>
                    )}
                  </div>
                  <ul className="mt-2 space-y-1">
                    {pack.controls.map((control) => (
                      <li key={control.id} className="text-xs">
                        <span className="font-mono">{control.id}</span> {control.title} -{" "}
                        {control.queries.map((query) => query.tool).join(", ")}
                      </li>
                    ))}
                  </ul>
                </li>
              ))}
            </ul>
          )}
        </>
      ) : null}

      {exportState.s === "ok" ? (
        <div className="mt-3 rounded border border-line p-3" data-testid="compliance-export-result">
          <p className="font-medium">Evidence export ready: {exportState.pack}</p>
          <p className="mt-1 text-xs text-ink-soft">
            Controls: {exportState.report.controls.length}. Digest:{" "}
            <span className="break-all font-mono">{exportState.report.digest}</span>
          </p>
          <p className="mt-1 text-xs text-ink-soft">{exportState.report.attestation}</p>
        </div>
      ) : null}

      {exportState.s === "down" ? (
        <div className="mt-3 rounded border border-line p-3" data-testid="compliance-export-refused">
          <p className="font-medium">Evidence export refused: {exportState.pack}</p>
          <p className="mt-1 text-xs text-ink-soft">{exportState.msg}</p>
        </div>
      ) : null}
    </section>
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
  const [compliance, setCompliance] = useState<ComplianceCatalogState>({ s: "loading" });
  const [evidence, setEvidence] = useState<ComplianceExportState>({ s: "idle" });
  const [complianceAttempt, setComplianceAttempt] = useState(0);

  useEffect(() => {
    let cancelled = false;
    setCompliance({ s: "loading" });
    complianceCatalog().then(
      (catalog) => {
        if (!cancelled) setCompliance({ s: "ok", catalog });
      },
      (error) => {
        if (!cancelled) setCompliance({ s: "down", msg: errorText(error) });
      },
    );
    return () => {
      cancelled = true;
    };
  }, [complianceAttempt]);

  const refresh = () => setAttempt((value) => value + 1);

  const runExport = async (packId: string) => {
    setEvidence({ s: "loading", pack: packId });
    try {
      const report = await complianceExport(packId);
      setEvidence({ s: "ok", pack: packId, report });
    } catch (error) {
      setEvidence({ s: "down", pack: packId, msg: errorText(error) });
    }
  };

  return (
    <div>
      <p className="mt-2 text-xs text-ink-soft">
        <button
          type="button"
          onClick={refresh}
          className="rounded border border-line px-2 py-1 text-xs hover:bg-ink/5"
        >
          Refresh
        </button>
      </p>
      {!operatorSeat ? (
        <div
          className="mt-3 rounded-lg border border-line bg-surface p-4 text-sm"
          data-testid="connections-guest-note"
        >
          <p className="font-medium">Guest seat</p>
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
      <ComplianceCards
        catalogState={compliance}
        exportState={evidence}
        operatorSeat={operatorSeat}
        onExport={runExport}
        onRetry={() => setComplianceAttempt((value) => value + 1)}
      />
      <p className="mt-4 text-xs text-ink-soft">
        Writes stay in Tools: <AppLink to="/tools#vant_remote_addProvider">add provider</AppLink> ·{" "}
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
