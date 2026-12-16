import { useMemo, useState } from "react";
import { ApiError } from "../../api";
import {
  NotConnected,
  useDoorOpen,
  useOperatorSeat,
  useToolsQuery,
  type ToolCap,
} from "../../frame/conn";
import { Refusal } from "../../frame/Refusal";
import { EmptyState, PanelSkeleton } from "../../frame/ui";
import { ToolCall } from "../../frame/ToolCall";

/**
 * Module: tools (/tools, operator-only).
 *
 * Every door-registered tool can be seen from here, grouped by its family.
 * The page uses the shared ToolCall panel for each action, so the arguments
 * and the pod's real result or typed refusal stay visible. The list is the
 * pod's full catalog; the door decides whether the operator seat may run each
 * action. Only an operator seat sees the tool list or the controls.
 */

const INTRO =
  "Browse every action this pod reports, grouped by family. The door decides whether your operator seat may run each one; a refused call shows its code.";

// Merge obvious plural duplicates (for example agent_* and vant_agents_*) into one family.
const FAMILY_ALIASES: Record<string, string> = {
  agents: "agent",
  carriers: "carrier",
  islands: "island",
};

export function familyOfTool(name: string): string {
  const parts = name.split("_").filter(Boolean);
  if (parts.length === 0) return "other";
  const raw = parts[0] === "vant" && parts.length >= 2 ? parts[1] : parts[0];
  return FAMILY_ALIASES[raw] ?? raw;
}

export interface ToolFamily {
  family: string;
  tools: ToolCap[];
}

/** Group tool names by family, sorted by family and then by tool name. */
export function groupToolsByFamily(tools: ToolCap[]): ToolFamily[] {
  const groups = new Map<string, Map<string, ToolCap>>();
  for (const tool of tools) {
    if (!tool || typeof tool.name !== "string" || !tool.name) continue;
    const family = familyOfTool(tool.name);
    const familyTools = groups.get(family) ?? new Map<string, ToolCap>();
    if (!familyTools.has(tool.name)) familyTools.set(tool.name, tool);
    groups.set(family, familyTools);
  }
  return [...groups.entries()]
    .map(([family, familyTools]) => ({
      family,
      tools: [...familyTools.values()].sort((a, b) => a.name.localeCompare(b.name)),
    }))
    .sort((a, b) => a.family.localeCompare(b.family));
}

/** Count the operator seat verdicts the pod reported. */
export function seatCounts(tools: ToolCap[]): { allowed: number; refused: number; unlabeled: number } {
  let allowed = 0;
  let refused = 0;
  let unlabeled = 0;
  for (const tool of tools) {
    if (tool.allowed === true) allowed += 1;
    else if (tool.allowed === false) refused += 1;
    else unlabeled += 1;
  }
  return { allowed, refused, unlabeled };
}

/** Filter tools by name or description (case-insensitive). */
export function filterTools(tools: ToolCap[], query: string): ToolCap[] {
  const valid = tools.filter((tool) => tool && typeof tool.name === "string" && tool.name);
  const needle = query.trim().toLowerCase();
  if (!needle) return valid;
  return valid.filter(
    (tool) =>
      tool.name.toLowerCase().includes(needle) ||
      (tool.description ?? "").toLowerCase().includes(needle),
  );
}

function FamilySection({ group, forceOpen }: { group: ToolFamily; forceOpen: boolean }) {
  const [open, setOpen] = useState(false);
  const expanded = forceOpen || open;
  return (
    <section
      className="min-w-0 rounded-lg border border-line bg-surface"
      data-testid={`tool-family-${group.family}`}
    >
      <button
        type="button"
        onClick={() => {
          if (!forceOpen) setOpen((value) => !value);
        }}
        aria-expanded={expanded}
        className="flex w-full items-center justify-between gap-3 px-4 py-3 text-left"
      >
        <span className="min-w-0 break-words font-mono text-sm font-semibold">{group.family}</span>
        <span className="shrink-0 text-xs text-ink-soft">
          {group.tools.length} {group.tools.length === 1 ? "action" : "actions"}
        </span>
      </button>
      {expanded ? (
        <div
          className="border-t border-line px-3 pb-3"
          data-testid={`tool-family-list-${group.family}`}
        >
          {group.tools.map((tool) => (
            <ToolCall
              key={tool.name}
              name={tool.name}
              description={tool.description}
              allowed={tool.allowed}
            />
          ))}
        </div>
      ) : null}
    </section>
  );
}

export function ToolsExplorer({
  tools,
  initialQuery = "",
  onRefresh,
}: {
  tools: ToolCap[];
  initialQuery?: string;
  onRefresh?: () => void;
}) {
  const [query, setQuery] = useState(initialQuery);
  const allGroups = useMemo(() => groupToolsByFamily(tools), [tools]);
  const filtered = useMemo(() => filterTools(tools, query), [tools, query]);
  const groups = useMemo(() => groupToolsByFamily(filtered), [filtered]);
  const counts = useMemo(() => seatCounts(tools), [tools]);
  const labeled = counts.allowed + counts.refused > 0;
  const searching = query.trim().length > 0;

  return (
    <div data-testid="tools-explorer">
      <div className="mt-4 rounded-lg border border-line bg-surface p-4">
        <label htmlFor="tools-filter" className="text-xs font-medium text-ink-soft">
          Find a tool
        </label>
        <input
          id="tools-filter"
          type="search"
          value={query}
          onChange={(event) => setQuery(event.target.value)}
          placeholder="Name or description, e.g. traveler or market"
          className="mt-1 w-full rounded border border-line bg-paper px-2 py-1.5 text-sm"
        />
        <div className="mt-2 flex flex-wrap items-center justify-between gap-2">
          <p className="text-xs text-ink-soft" data-testid="tools-summary">
            {searching
              ? `${filtered.length} of ${tools.length} actions match`
              : `${tools.length} actions in ${allGroups.length} families`}
          </p>
          {onRefresh ? (
            <button
              type="button"
              onClick={onRefresh}
              className="rounded border border-line px-2 py-1 text-xs hover:bg-ink/5"
            >
              Refresh
            </button>
          ) : null}
        </div>
        <p className="mt-2 text-xs text-ink-soft" data-testid="tools-seat-note">
          Allowed means the operator seat allowlist permits the tool; the door can
          still refuse a specific call. Refused actions return their code.
        </p>
        <p className="mt-1 text-xs text-ink-soft" data-testid="tools-seat-counts">
          {labeled
            ? `Seat: ${counts.allowed} allowed · ${counts.refused} refused${counts.unlabeled ? ` · ${counts.unlabeled} not reported` : ""}.`
            : "The pod did not report seat labels for these actions."}
        </p>
      </div>

      {tools.length === 0 ? (
        <div className="mt-4">
          <EmptyState
            title="No actions reported"
            detail={<p className="mt-1 text-ink-soft">The pod returned an empty tool list.</p>}
          />
        </div>
      ) : filtered.length === 0 ? (
        <div className="mt-4">
          <EmptyState
            title="No matching actions"
            detail={
              <p className="mt-1 text-ink-soft">Try a different name or clear the filter.</p>
            }
          />
        </div>
      ) : (
        <div className="mt-4 grid min-w-0 gap-3">
          {groups.map((group) => (
            <FamilySection key={group.family} group={group} forceOpen={searching} />
          ))}
        </div>
      )}
    </div>
  );
}

function ToolsLoaded() {
  const toolsQ = useToolsQuery();

  if (toolsQ.isError) {
    const error = toolsQ.error as ApiError;
    return (
      <div className="mt-4">
        {error.kind === "network" ? (
          <NotConnected why="The pod is not reachable, so the tool list cannot be shown." />
        ) : (
          <Refusal error={error} onRetry={() => toolsQ.refetch()} />
        )}
      </div>
    );
  }

  if (toolsQ.isPending) {
    return (
      <div className="mt-4">
        <PanelSkeleton rows={4} />
      </div>
    );
  }

  const tools: ToolCap[] = (toolsQ.data?.tools ?? [])
    .filter((tool) => !!tool && typeof tool.name === "string" && tool.name.length > 0)
    .map((tool) => ({
      name: tool.name,
      ...(typeof tool.description === "string" ? { description: tool.description } : {}),
      ...(typeof tool.allowed === "boolean" ? { allowed: tool.allowed } : {}),
    }));

  return <ToolsExplorer tools={tools} onRefresh={() => void toolsQ.refetch()} />;
}

export default function ToolsModule() {
  const open = useDoorOpen();
  const operatorSeat = useOperatorSeat();

  return (
    <div>
      <h1 className="text-lg font-semibold">Tools</h1>
      <p className="mt-1 text-sm text-ink-soft">{INTRO}</p>

      {!open ? (
        <div className="mt-4">
          <NotConnected why="No account is signed in yet. Sign in with an operator seat to open the tool explorer." />
        </div>
      ) : !operatorSeat ? (
        <div
          className="mt-4 rounded-lg border border-line bg-surface p-4 text-sm"
          data-testid="tools-gate"
        >
          <p className="font-medium">The tool explorer needs an operator seat</p>
          <p className="mt-1 text-ink-soft">
            Your current seat cannot list or run pod tools from this page. Sign in with an admin
            account and bind an operator seat in Settings to open the tool explorer.
          </p>
        </div>
      ) : (
        <ToolsLoaded />
      )}
    </div>
  );
}
