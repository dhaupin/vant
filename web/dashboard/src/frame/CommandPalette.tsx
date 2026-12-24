import { useEffect, useMemo, useRef, useState } from "react";
import { MODULES } from "./registry";
import { useFocusTrap } from "./focus";
import { useToolsQuery } from "./conn";
import { propertyHref } from "./AppLink";
import { useApp } from "../state";
import type { Tier } from "../state";
import { Help } from "./Tooltip";

/**
 * Command palette (prd-web.md §13): search pages, tool names, and common
 * actions from one box. Every result shows its route and the permission
 * needed before opening. Search is pure; the overlay only opens on request.
 */
export type PaletteKind = "page" | "tool" | "action";

export interface PaletteEntry {
  id: string;
  kind: PaletteKind;
  title: string;
  detail: string;
  route: string;
  permission: string;
}

export interface PaletteTool {
  name: string;
  description?: string;
  allowed?: boolean;
  guestClass?: string;
}

const TIER_NAMES: Record<Tier, string> = {
  O: "owner",
  H: "human",
  A: "admin",
  S: "service",
};

export function seatLabelForTiers(tiers: readonly Tier[]): string {
  if (tiers.length === 0) return "All seats";
  if (tiers.length === 4) return "All seats";
  return `Seats: ${tiers.map((tier) => TIER_NAMES[tier] ?? tier).join(", ")}`;
}

export function toolPermissionLabel(tool: PaletteTool): string {
  if (tool.allowed === false) return "Refused for this seat on /tools";
  if (tool.guestClass === "read") return "Read-class guest action on /tools";
  if (tool.guestClass === "write") return "Operator seat required to run on /tools";
  if (tool.guestClass === "admin") return "Admin operator seat required on /tools";
  return "Seat permission is checked by the pod on /tools";
}

export const COMMON_ACTIONS: readonly PaletteEntry[] = [
  {
    id: "action:workbench",
    kind: "action",
    title: "Open Workbench",
    detail: "Task trees, live session stream, branch and sync cards",
    route: "/workbench",
    permission: "All seats (writes need an operator seat)",
  },
  {
    id: "action:tools",
    kind: "action",
    title: "Open Tools explorer",
    detail: "Browse and run every pod action",
    route: "/tools",
    permission: "Operator seat required",
  },
  {
    id: "action:settings",
    kind: "action",
    title: "Open Settings",
    detail: "Bind a token or an operator seat for this pod",
    route: "/settings",
    permission: "All seats",
  },
  {
    id: "action:audit",
    kind: "action",
    title: "Open Audit",
    detail: "Pod event history and browser tool calls",
    route: "/audit",
    permission: "Operator seat for full history",
  },
  {
    id: "action:onboarding",
    kind: "action",
    title: "Open Connect page",
    detail: "Set up this dashboard: connection, guest seat, and board",
    route: "/onboarding",
    permission: "All seats",
  },
  {
    id: "action:status",
    kind: "action",
    title: "Check pod status",
    detail: "Check this site, its connection, and the pod",
    route: "/status",
    permission: "All seats",
  },
  {
    id: "action:tour",
    kind: "action",
    title: "Replay live board tour",
    detail: "Open the live board and walk through the first data view",
    route: "/?tour=1",
    permission: "All seats",
  },
];

export function buildPaletteEntries(tools: PaletteTool[] = []): PaletteEntry[] {
  const pages: PaletteEntry[] = MODULES.map((mod) => ({
    id: `page:${mod.id}`,
    kind: "page",
    title: mod.title,
    detail: mod.blurb,
    route: mod.route,
    permission: seatLabelForTiers(mod.tiers),
  }));
  const toolEntries: PaletteEntry[] = tools
    .filter((tool) => tool && typeof tool.name === "string" && tool.name.trim())
    .map((tool) => ({
      id: `tool:${tool.name}`,
      kind: "tool",
      title: tool.name,
      detail: tool.description?.trim() || "Pod action",
      route: `/tools#${encodeURIComponent(tool.name)}`,
      permission: toolPermissionLabel(tool),
    }));
  return [...pages, ...COMMON_ACTIONS, ...toolEntries];
}

export function filterPaletteEntries(entries: PaletteEntry[], query: string): PaletteEntry[] {
  const tokens = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  if (tokens.length === 0) return entries;
  return entries.filter((entry) => {
    const haystack = `${entry.title}\n${entry.detail}\n${entry.route}\n${entry.permission}\n${entry.kind}`.toLowerCase();
    return tokens.every((token) => haystack.includes(token));
  });
}

const KIND_LABEL: Record<PaletteKind, string> = {
  page: "Page",
  tool: "Tool",
  action: "Action",
};

export function paletteOptionId(index: number): string {
  return `command-palette-option-${index}`;
}

export function PaletteResults({
  results,
  activeIndex = 0,
  property = "local",
  onPick,
}: {
  results: PaletteEntry[];
  activeIndex?: number;
  property?: string;
  onPick?: (entry: PaletteEntry) => void;
}) {
  if (results.length === 0) {
    return (
      <p className="px-3 py-4 text-sm text-ink-soft" data-testid="command-palette-empty">
        <Help text="No page, common action, or pod tool matches the current search. Try a shorter word or part of a tool name.">
          No pages, actions, or tools match. Try a shorter search.
        </Help>
      </p>
    );
  }
  const active = results[activeIndex];
  return (
    <>
      <p className="sr-only" role="status" aria-live="polite" data-testid="command-palette-active">
        {active ? `Active result: ${active.title}. Needs: ${active.permission}` : ""}
      </p>
      <ul
        id="command-palette-results"
        role="listbox"
        aria-label="Search results"
        className="max-h-96 overflow-y-auto overscroll-contain"
        data-testid="command-palette-results"
      >
        {results.map((entry, index) => (
          <li key={entry.id} role="presentation">
            <a
              id={paletteOptionId(index)}
              href={propertyHref(entry.route, property)}
              role="option"
              aria-selected={index === activeIndex}
              data-testid={`command-palette-item-${entry.kind}`}
              onClick={() => onPick?.(entry)}
              className={`block rounded px-3 py-2 text-sm ${
                index === activeIndex ? "bg-accent/10" : "hover:bg-ink/5"
              }`}
            >
              <div className="flex flex-wrap items-baseline justify-between gap-2">
                <span className="font-medium">
                  <span className="mr-2 rounded border border-line px-1.5 py-0.5 text-[10px] font-normal uppercase tracking-wide text-ink-soft">
                    {KIND_LABEL[entry.kind]}
                  </span>
                  {entry.title}
                </span>
                <span className="font-mono text-[11px] text-ink-soft">{entry.route}</span>
              </div>
              <p className="mt-0.5 text-xs text-ink-soft">{entry.detail}</p>
              <p className="mt-0.5 text-[11px] text-ink-soft">Needs: {entry.permission}</p>
            </a>
          </li>
        ))}
      </ul>
    </>
  );
}

export function CommandPalette({
  entriesOverride,
}: {
  entriesOverride?: PaletteEntry[];
} = {}) {
  const toolsQ = useToolsQuery();
  const property = useApp((s) => s.property);
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [activeIndex, setActiveIndex] = useState(0);
  const dialogRef = useRef<HTMLDivElement | null>(null);
  useFocusTrap(open, dialogRef);
  const tools: PaletteTool[] = (toolsQ.data?.tools ?? [])
    .filter((tool) => tool && typeof tool.name === "string")
    .map((tool) => ({
      name: tool.name,
      ...(typeof tool.description === "string" ? { description: tool.description } : {}),
      ...(typeof tool.allowed === "boolean" ? { allowed: tool.allowed } : {}),
      ...(typeof tool.guestClass === "string" ? { guestClass: tool.guestClass } : {}),
    }));
  const entries = useMemo(
    () => entriesOverride ?? buildPaletteEntries(tools),
    [entriesOverride, tools],
  );
  const results = useMemo(() => filterPaletteEntries(entries, query), [entries, query]);

  useEffect(() => {
    if (typeof window === "undefined") return;
    const onKey = (event: KeyboardEvent) => {
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "k") {
        event.preventDefault();
        setOpen((value) => !value);
        setQuery("");
        setActiveIndex(0);
      } else if (event.key === "Escape") {
        setOpen(false);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  useEffect(() => {
    setActiveIndex(0);
  }, [query, open]);

  useEffect(() => {
    if (!open || typeof document === "undefined") return;
    const active = document.getElementById(paletteOptionId(activeIndex));
    if (active && typeof active.scrollIntoView === "function") {
      active.scrollIntoView({ block: "nearest" });
    }
  }, [open, activeIndex, results]);

  const close = () => {
    setOpen(false);
    setQuery("");
  };

  return (
    <>
      <button
        type="button"
        onClick={() => setOpen(true)}
        data-testid="command-palette-open"
        aria-label="Search pages and tools"
        className="flex h-7 shrink-0 items-center gap-1 rounded-md border border-line bg-surface px-2 text-xs text-ink-soft hover:bg-ink/5"
      >
        <span className="hidden sm:inline">Search</span>
        <kbd className="rounded border border-line bg-paper px-1 font-mono text-[10px]">Ctrl K</kbd>
      </button>
      {open ? (
        <div
          className="fixed inset-0 z-50 flex items-start justify-center bg-ink/40 px-3 pt-20"
          role="dialog"
          aria-modal="true"
          aria-label="Search pages and tools"
          data-testid="command-palette-dialog"
          onClick={close}
        >
          <div
            ref={dialogRef}
            className="w-full max-w-xl rounded-lg border border-line bg-surface shadow-lg"
            onClick={(event) => event.stopPropagation()}
          >
            <input
              role="combobox"
              aria-label="Search pages, actions, and tools"
              aria-expanded="true"
              aria-autocomplete="list"
              aria-controls="command-palette-results"
              aria-activedescendant={
                results[activeIndex] ? paletteOptionId(activeIndex) : undefined
              }
              placeholder="Search pages, actions, or tools…"
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === "ArrowDown") {
                  event.preventDefault();
                  setActiveIndex((index) => (results.length ? (index + 1) % results.length : 0));
                } else if (event.key === "ArrowUp") {
                  event.preventDefault();
                  setActiveIndex((index) =>
                    results.length ? (index - 1 + results.length) % results.length : 0,
                  );
                } else if (event.key === "Enter") {
                  const pick = results[activeIndex];
                  if (pick) {
                    event.preventDefault();
                    window.location.assign(propertyHref(pick.route, property));
                  }
                }
              }}
              className="w-full rounded-t-lg border-b border-line bg-surface px-3 py-2.5 text-sm outline-none"
            />
            <PaletteResults
              results={results}
              activeIndex={activeIndex}
              property={property}
              onPick={close}
            />
            <p className="border-t border-line px-3 py-1.5 text-[10px] text-ink-soft">
              <Help text="Search covers every dashboard page, common actions, and the pod's door tools. Each result shows its route and the seat it needs before you open it.">
                Arrow keys move · Enter opens · Esc closes
              </Help>
            </p>
          </div>
        </div>
      ) : null}
    </>
  );
}
