import { useState } from "react";
import { useOperatorSeat } from "../../frame/conn";
import { AppLink } from "../../frame/AppLink";
import { PermissionExplainer } from "../../frame/PermissionExplainer";
import { ToolPage } from "../../frame/ToolPage";
import { listFrom, ToolReadCard, useToolRead } from "../../frame/ToolRead";
import { unwrapResult } from "../../lib/action-result";
import { plainIslandLabel } from "../../lib/plain-display";
import { Help } from "../../frame/Tooltip";
import type { AccessTool, PodReadState } from "../../lib/tool-read";
import { toolAccess } from "../workbench/model";

/**
 * Module: context (/context, prd-web.md §13/§14).
 * Read-only guided view of context layers/cache and the island roster.
 * Context builds, refreshes, heartbeat controls, and island writes stay on /tools.
 */

export function layersFrom(raw: unknown): string[] | null {
  return listFrom(raw, "layers");
}

export function islandsFrom(raw: unknown): string[] | null {
  const value = unwrapResult(raw);
  const rows = Array.isArray(value)
    ? value
    : value && typeof value === "object" && !Array.isArray(value) && "islands" in value
      ? (value as Record<string, unknown>).islands
      : null;
  if (!Array.isArray(rows)) return null;
  return rows
    .map(plainIslandLabel)
    .filter((label): label is string => typeof label === "string" && label.length > 0);
}

/** Context inspect answer is an object; keep a few named fields only when reported. */
export function contextSummary(raw: unknown): string | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const row = raw as Record<string, unknown>;
  const current =
    row.current && typeof row.current === "object" && !Array.isArray(row.current)
      ? (row.current as Record<string, unknown>)
      : null;
  const parts: string[] = [];
  const cached =
    current && typeof current.cacheValid === "boolean"
      ? current.cacheValid
      : typeof row.cached === "boolean"
        ? row.cached
        : null;
  if (cached !== null) parts.push(`cached: ${cached ? "yes" : "no"}`);
  if (typeof row.tokens === "number" && Number.isFinite(row.tokens)) parts.push(`tokens: ${row.tokens}`);
  const brain =
    current && typeof current.brain === "string" && current.brain.trim()
      ? current.brain.trim()
      : typeof row.brain === "string" && row.brain.trim()
        ? row.brain.trim()
        : "";
  if (brain) parts.push(`brain: ${brain}`);
  if (current && Array.isArray(current.layers)) {
    const layers = current.layers
      .filter((layer): layer is string => typeof layer === "string" && layer.trim().length > 0)
      .map((layer) => layer.trim());
    if (layers.length > 0) parts.push(`layers: ${layers.join(", ")}`);
  }
  if ("current" in row && row.current === null) parts.push("no current context");
  if (Array.isArray(row.cacheStates)) parts.push(`cache states: ${row.cacheStates.length}`);
  if (parts.length === 0) {
    return "The pod answered context_inspect, but it reported no named fields this page shows.";
  }
  return parts.join(" · ");
}

export function ContextCards({
  inspectState,
  layersState,
  islandsState,
  onRetry,
}: {
  inspectState: PodReadState<string>;
  layersState: PodReadState<string[]>;
  islandsState: PodReadState<string[]>;
  onRetry: () => void;
}) {
  return (
    <>
    <p className="mt-3 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-ink-soft">
      <Help text="context_inspect: whether a prompt context is cached, its token count, the brain it uses, and its layers.">Context state</Help>
      <Help text="context_layers: the context layer names the pod reports for this brain.">Context layers</Help>
      <Help text="vant_get_islands: the islands registered on this pod, which load as brain modules.">Islands</Help>
    </p>
    <div className="mt-2 grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
      <ToolReadCard
        tool="context_inspect"
        title="Context state"
        state={inspectState}
        onRetry={onRetry}
        testId="context-inspect"
      >
        {(summary) => <p className="text-xs">{summary}</p>}
      </ToolReadCard>
      <ToolReadCard
        tool="context_layers"
        title="Context layers"
        state={layersState}
        emptyText="No context layers reported."
        onRetry={onRetry}
        testId="context-layers"
      >
        {(layers) => (
          <ul className="list-inside list-disc text-xs">
            {layers.map((layer, index) => (
              <li key={`${layer}-${index}`}>{layer}</li>
            ))}
          </ul>
        )}
      </ToolReadCard>
      <ToolReadCard
        tool="vant_get_islands"
        title="Islands"
        state={islandsState}
        emptyText="No islands reported."
        onRetry={onRetry}
        testId="context-islands"
      >
        {(islands) => (
          <ul className="list-inside list-disc text-xs">
            {islands.map((island, index) => (
              <li key={`${island}-${index}`} className="break-words">
                {island}
              </li>
            ))}
          </ul>
        )}
      </ToolReadCard>
    </div>
    </>
  );
}

export function ContextBody({ tools }: { tools: AccessTool[] }) {
  const operatorSeat = useOperatorSeat();
  const [attempt, setAttempt] = useState(0);
  const inspectState = useToolRead(
    "context_inspect",
    toolAccess(tools, "context_inspect", operatorSeat),
    contextSummary,
    attempt,
  );
  const layersState = useToolRead(
    "context_layers",
    toolAccess(tools, "context_layers", operatorSeat),
    layersFrom,
    attempt,
  );
  const islandsState = useToolRead(
    "vant_get_islands",
    toolAccess(tools, "vant_get_islands", operatorSeat),
    islandsFrom,
    attempt,
  );
  const refresh = () => setAttempt((value) => value + 1);

  return (
    <div>
      <p className="mt-2 text-xs text-ink-soft">
        <Help text="Reads context_inspect, context_layers, and the island roster again from the pod.">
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
          data-testid="context-guest-note"
        >
          <p className="font-medium">
            <Help text="A guest token that is not an operator seat can still read context_inspect. Layers and islands need an admin account with an active operator seat.">Guest seat</Help>
          </p>
          <p className="mt-1 text-xs text-ink-soft">
            Non-operator guests see only context_inspect. Context layers and the island roster
            need an operator seat.
          </p>
          <PermissionExplainer needed="An admin account with an operator seat for context layers and islands" />
        </div>
      ) : null}
      <ContextCards
        inspectState={inspectState}
        layersState={layersState}
        islandsState={islandsState}
        onRetry={refresh}
      />
      <p className="mt-4 text-xs text-ink-soft">
        Writes stay in Tools: <AppLink to="/tools#context_refresh">refresh context</AppLink> ·{" "}
        <AppLink to="/tools#context_heartbeat">heartbeat</AppLink> ·{" "}
        <AppLink to="/tools#vant_create_island">create island</AppLink> ·{" "}
        <AppLink to="/workbench">Workbench</AppLink>
      </p>
    </div>
  );
}

export default function Context() {
  return (
    <ToolPage
      title="Context"
      blurb="Read-only view of prompt context state, available context layers, and the island roster. Context builds, refreshes, heartbeat controls, and island changes stay on the Tools explorer."
      noun="read context"
      testId="context"
    >
      {(tools) => <ContextBody tools={tools} />}
    </ToolPage>
  );
}
