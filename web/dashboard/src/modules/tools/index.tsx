import { useEffect, useMemo, useState } from "react";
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
import { Help } from "../../frame/Tooltip";
import { FieldLabel } from "../../frame/FieldLabel";
import { ToolCall, type ToolRisk } from "../../frame/ToolCall";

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

/** Read a tool name from a /tools#<tool-name> hash. */
export function toolFromHash(hash: string): string {
  const raw = hash.trim().replace(/^#/, "");
  if (!raw) return "";
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

const EXEC_TOOL_RE = /^(vant_shell_|compute_|vant_compute_|vant_network_)|^vant_call$/;
const ADMIN_TOOL_RE =
  /^(guest_|pairing_voucher_generate$|security_pipeline_report$|vant_sudo_|sudo_|teams_|vant_config_set$|trust_record$|trust_setRequired$|lineage_record$|governance_decide$|governance_isAllowed$|nature_flick$|leisure_autoPursue$|traveler_hop$|traveler_carry$)/;
const WRITE_TOOL_RE =
  /(^|_)(set|add|grant|revoke|reset|restore|clear|drop|kill|terminate|enable|disable|sync|rebase|pull|apply|settle|deliver|buy|sell|bid|approve|deny|vote|post|send|write|save|create|update|delete|remove|mkdir|rm|cp|mv|move|spawn|run|exec|eval|invoke|reload|import|export|flush|wipe|prune|forget|store|emit|publish|schedule|cancel|retry|register|unregister|attach|detach|lock|unlock|open|close|start|stop|boot|install|deploy|mint|burn|transfer|deposit|withdraw|commit|push|stash|link|truncate|rename|dropfile|stamp|encode|decode)(_|$)/;

/** Classify a tool for the explorer's risk label. */
export function toolRisk(name: string, guestClass?: string): ToolRisk {
  if (EXEC_TOOL_RE.test(name)) return "exec";
  if (guestClass === "admin") return "admin";
  if (guestClass === "write") return "write";
  if (guestClass === "read") return "read";
  if (ADMIN_TOOL_RE.test(name)) return "admin";
  if (WRITE_TOOL_RE.test(name)) return "write";
  return "read";
}

export const FAVORITES_KEY = "vant-tools-favorites";
export const RECENT_KEY = "vant-tools-recent";

export interface RecentRun {
  name: string;
  at: number;
  ok: boolean;
}

type StorageLike = Pick<Storage, "getItem" | "setItem">;

function defaultStorage(): StorageLike | null {
  try {
    return typeof window !== "undefined" ? window.localStorage : null;
  } catch {
    return null;
  }
}

export function parseStoredNames(raw: string | null): string[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    const seen = new Set<string>();
    const names: string[] = [];
    for (const item of parsed) {
      if (typeof item !== "string" || !item || seen.has(item)) continue;
      seen.add(item);
      names.push(item);
    }
    return names;
  } catch {
    return [];
  }
}

export function parseRecentRuns(raw: string | null): RecentRun[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    const runs: RecentRun[] = [];
    for (const item of parsed) {
      if (!item || typeof item !== "object") continue;
      const row = item as Record<string, unknown>;
      if (typeof row.name !== "string" || !row.name) continue;
      if (typeof row.at !== "number" || !Number.isFinite(row.at)) continue;
      if (typeof row.ok !== "boolean") continue;
      runs.push({ name: row.name, at: row.at, ok: row.ok });
      if (runs.length >= 10) break;
    }
    return runs;
  } catch {
    return [];
  }
}

export function loadFavorites(storage: StorageLike | null = defaultStorage()): string[] {
  if (!storage) return [];
  try {
    return parseStoredNames(storage.getItem(FAVORITES_KEY));
  } catch {
    return [];
  }
}

export function saveFavorites(names: string[], storage: StorageLike | null = defaultStorage()): void {
  if (!storage) return;
  try {
    storage.setItem(FAVORITES_KEY, JSON.stringify(names));
  } catch {
    // Private mode or a full store: favorites stay session-only.
  }
}

export function loadRecentRuns(storage: StorageLike | null = defaultStorage()): RecentRun[] {
  if (!storage) return [];
  try {
    return parseRecentRuns(storage.getItem(RECENT_KEY));
  } catch {
    return [];
  }
}

export function saveRecentRuns(runs: RecentRun[], storage: StorageLike | null = defaultStorage()): void {
  if (!storage) return;
  try {
    storage.setItem(RECENT_KEY, JSON.stringify(runs.slice(0, 10)));
  } catch {
    // Private mode or a full store: recent runs stay session-only.
  }
}

export function recordRecentRun(
  runs: RecentRun[],
  name: string,
  ok: boolean,
  at: number = Date.now(),
): RecentRun[] {
  return [{ name, at, ok }, ...runs.filter((run) => run.name !== name)].slice(0, 10);
}

function FamilySection({
  group,
  open,
  forceOpen,
  onToggle,
  targetTool,
  favorites,
  onToggleFavorite,
  onRun,
}: {
  group: ToolFamily;
  open: boolean;
  forceOpen: boolean;
  onToggle: (family: string) => void;
  targetTool: string | null;
  favorites: string[];
  onToggleFavorite: (name: string) => void;
  onRun: (name: string, ok: boolean) => void;
}) {
  const expanded = forceOpen || open;
  return (
    <section
      id={`family-${group.family}`}
      className="min-w-0 rounded-lg border border-line bg-surface"
      data-testid={`tool-family-${group.family}`}
    >
      <button
        type="button"
        onClick={() => {
          if (!forceOpen) onToggle(group.family);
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
              id={tool.name}
              name={tool.name}
              description={tool.description}
              allowed={tool.allowed}
              risk={toolRisk(tool.name, tool.guestClass)}
              highlighted={tool.name === targetTool}
              favorite={favorites.includes(tool.name)}
              onToggleFavorite={() => onToggleFavorite(tool.name)}
              onRun={(ok) => onRun(tool.name, ok)}
              showToolsLink={false}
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
  initialHash = "",
  onRefresh,
}: {
  tools: ToolCap[];
  initialQuery?: string;
  initialHash?: string;
  onRefresh?: () => void;
}) {
  const initialHashName = toolFromHash(
    initialHash || (typeof window !== "undefined" ? window.location.hash : ""),
  );
  const [query, setQuery] = useState(initialQuery);
  const [hashName, setHashName] = useState(initialHashName);
  const [openFamilies, setOpenFamilies] = useState<Set<string>>(() => {
    if (!initialHashName || !tools.some((tool) => tool.name === initialHashName)) return new Set();
    return new Set([familyOfTool(initialHashName)]);
  });
  const [favorites, setFavorites] = useState<string[]>(() => loadFavorites());
  const [recentRuns, setRecentRuns] = useState<RecentRun[]>(() => loadRecentRuns());
  const allGroups = useMemo(() => groupToolsByFamily(tools), [tools]);
  const filtered = useMemo(() => filterTools(tools, query), [tools, query]);
  const groups = useMemo(() => groupToolsByFamily(filtered), [filtered]);
  const counts = useMemo(() => seatCounts(tools), [tools]);
  const labeled = counts.allowed + counts.refused > 0;
  const searching = query.trim().length > 0;
  const targetTool =
    hashName && tools.some((tool) => tool.name === hashName) ? hashName : null;

  useEffect(() => {
    if (typeof window === "undefined") return;
    const applyHash = () => {
      const name = toolFromHash(initialHash || window.location.hash);
      setHashName(name);
      if (name && tools.some((tool) => tool.name === name)) {
        setOpenFamilies((previous) => {
          const next = new Set(previous);
          next.add(familyOfTool(name));
          return next;
        });
      }
    };
    applyHash();
    window.addEventListener("hashchange", applyHash);
    return () => window.removeEventListener("hashchange", applyHash);
  }, [tools, initialHash]);

  useEffect(() => {
    if (!targetTool || typeof document === "undefined") return;
    const element = document.getElementById(targetTool);
    if (element && typeof element.scrollIntoView === "function") {
      element.scrollIntoView({ block: "center" });
    }
  }, [targetTool, openFamilies]);

  const toggleFamily = (family: string) => {
    setOpenFamilies((previous) => {
      const next = new Set(previous);
      if (next.has(family)) next.delete(family);
      else next.add(family);
      return next;
    });
  };

  const expandAll = () => setOpenFamilies(new Set(groups.map((group) => group.family)));
  const collapseAll = () => setOpenFamilies(new Set());

  const jumpToFamily = (family: string) => {
    setOpenFamilies((previous) => {
      const next = new Set(previous);
      next.add(family);
      return next;
    });
    if (typeof document !== "undefined") {
      document.getElementById(`family-${family}`)?.scrollIntoView({ block: "start" });
    }
  };

  const jumpToTool = (name: string) => {
    setQuery("");
    setHashName(name);
    if (typeof window !== "undefined" && typeof window.history?.replaceState === "function") {
      window.history.replaceState(null, "", `#${encodeURIComponent(name)}`);
    }
    setOpenFamilies((previous) => {
      const next = new Set(previous);
      next.add(familyOfTool(name));
      return next;
    });
  };

  const toggleFavorite = (name: string) => {
    setFavorites((previous) => {
      const next = previous.includes(name)
        ? previous.filter((item) => item !== name)
        : [...previous, name];
      saveFavorites(next);
      return next;
    });
  };

  const recordRun = (name: string, ok: boolean) => {
    setRecentRuns((previous) => {
      const next = recordRecentRun(previous, name, ok);
      saveRecentRuns(next);
      return next;
    });
  };

  const visibleFavorites = favorites.filter((name) => tools.some((tool) => tool.name === name));

  return (
    <div data-testid="tools-explorer">
      <div className="mt-4 rounded-lg border border-line bg-surface p-4">
        <FieldLabel
          htmlFor="tools-filter"
          className="text-xs font-medium text-ink-soft"
          label="Find a tool"
          help="Filter the pod's action list by tool name or description. The list stays the pod's full catalog; the filter only narrows what you see."
        />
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
            <Help text="Counts of the actions the pod returned and the families they belong to. A search shows how many actions match the filter.">
              {searching
                ? `${filtered.length} of ${tools.length} actions match`
                : `${tools.length} actions in ${allGroups.length} families`}
            </Help>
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
          <Help text="Allowed is the operator seat's allowlist verdict. The pod door still checks every call and can refuse it with a typed code.">
            Allowed means the operator seat allowlist permits the tool; the door can
            still refuse a specific call. Refused actions return their code.
          </Help>
        </p>
        <p className="mt-1 text-xs text-ink-soft" data-testid="tools-seat-counts">
          <Help text="A summary of the seat labels the pod returned for these actions. Not reported means the pod omitted the allowlist verdict for those tools.">
            {labeled
              ? `Seat: ${counts.allowed} allowed · ${counts.refused} refused${counts.unlabeled ? ` · ${counts.unlabeled} not reported` : ""}.`
              : "The pod did not report seat labels for these actions."}
          </Help>
        </p>
        <div className="mt-3 flex flex-wrap items-center gap-2" data-testid="tools-controls">
          <button
            type="button"
            onClick={expandAll}
            data-testid="tools-expand-all"
            className="rounded border border-line px-2 py-1 text-xs hover:bg-ink/5"
          >
            Expand all
          </button>
          <button
            type="button"
            onClick={collapseAll}
            data-testid="tools-collapse-all"
            className="rounded border border-line px-2 py-1 text-xs hover:bg-ink/5"
          >
            Collapse all
          </button>
        </div>
        {groups.length > 0 ? (
          <nav
            aria-label="Tool families"
            data-testid="tools-family-jump"
            className="mt-3 flex flex-wrap gap-1.5"
          >
            <Help text="Jump to a family of related tools. The number in brackets is how many actions that family has in the current view.">
              <span className="self-center text-[11px] text-ink-soft">Jump to family</span>
            </Help>
            {groups.map((group) => (
              <button
                key={group.family}
                type="button"
                onClick={() => jumpToFamily(group.family)}
                data-testid={`tools-jump-${group.family}`}
                className="rounded-full border border-line px-2 py-0.5 text-[11px] text-ink-soft hover:bg-ink/5"
              >
                {group.family} ({group.tools.length})
              </button>
            ))}
          </nav>
        ) : null}
        {visibleFavorites.length > 0 ? (
          <div className="mt-3" data-testid="tools-favorites">
            <p className="text-[10px] font-semibold uppercase tracking-wider text-ink-soft">
              <Help text="Tools you marked as favorites. Favorites stay in this browser only and let you jump to a tool quickly.">
                Favorites
              </Help>
            </p>
            <div className="mt-1 flex flex-wrap gap-1.5">
              {visibleFavorites.map((name) => (
                <button
                  key={name}
                  type="button"
                  onClick={() => jumpToTool(name)}
                  className="rounded border border-line px-2 py-0.5 font-mono text-[11px] hover:bg-ink/5"
                >
                  {name}
                </button>
              ))}
            </div>
          </div>
        ) : null}
        {recentRuns.length > 0 ? (
          <div className="mt-3" data-testid="tools-recent">
            <p className="text-[10px] font-semibold uppercase tracking-wider text-ink-soft">
              <Help text="The last tools you ran from this browser, newest first, with whether the pod accepted the call. This list stays in this browser only.">
                Recent runs
              </Help>
            </p>
            <ul className="mt-1 space-y-1">
              {recentRuns.slice(0, 8).map((run) => (
                <li key={run.name} className="flex flex-wrap items-center gap-2 text-xs">
                  <button
                    type="button"
                    onClick={() => jumpToTool(run.name)}
                    className="font-mono text-accent hover:underline"
                  >
                    {run.name}
                  </button>
                  <span className={run.ok ? "text-moss" : "text-err"}>
                    {run.ok ? "ok" : "refused"}
                  </span>
                </li>
              ))}
            </ul>
          </div>
        ) : null}
      </div>

      {tools.length === 0 ? (
        <div className="mt-4">
          <EmptyState
            title="No actions reported"
            detail={
              <p className="mt-1 text-ink-soft">
                <Help text="The pod answered with an empty tool list. Check that the door is configured and that your seat can list tools.">
                  The pod returned an empty tool list.
                </Help>
              </p>
            }
          />
        </div>
      ) : filtered.length === 0 ? (
        <div className="mt-4">
          <EmptyState
            title="No matching actions"
            detail={
              <p className="mt-1 text-ink-soft">
                <Help text="No tool name or description matches the current filter. Clear the filter or try a shorter word.">
                  Try a different name or clear the filter.
                </Help>
              </p>
            }
          />
        </div>
      ) : (
        <div className="mt-4 grid min-w-0 gap-3">
          {groups.map((group) => (
            <FamilySection
              key={group.family}
              group={group}
              open={openFamilies.has(group.family)}
              forceOpen={searching}
              onToggle={toggleFamily}
              targetTool={targetTool}
              favorites={favorites}
              onToggleFavorite={toggleFavorite}
              onRun={recordRun}
            />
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
      ...(typeof tool.guestClass === "string" ? { guestClass: tool.guestClass } : {}),
    }));

  return <ToolsExplorer tools={tools} onRefresh={() => void toolsQ.refetch()} />;
}

export default function ToolsModule() {
  const open = useDoorOpen();
  const operatorSeat = useOperatorSeat();

  return (
    <div>
      <h1 className="text-lg font-semibold">Tools</h1>
      <p className="mt-1 text-sm text-ink-soft">
        <Help text="Use the search box to find an action by name or description. Each tool panel shows its risk label, its arguments, and a review step before any write runs.">
          {INTRO}
        </Help>
      </p>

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
