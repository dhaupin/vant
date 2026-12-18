import { useEffect, useMemo, useState } from "react";
import { exec, tools, ApiError } from "../../api";
import { Refusal } from "../../frame/Refusal";
import { Spinner, EmptyState } from "../../frame/ui";
import { AppLink } from "../../frame/AppLink";
import { Help } from "../../frame/Tooltip";
import { MODULES } from "../../frame/registry";
import { useEvents, type BoardEvent } from "../../frame/events";
import { useApp } from "../../state";
import { useDoorOpen, useOperatorSeat } from "../../frame/conn";
import { LiveBoardTour, liveBoardTourSteps, readTourDone, writeTourDone } from "./tour";

/**
 * Module: live-board (catalog #1). Renders off the frame's ONE SSE
 * fanout - it never opens its own EventSource (prd-web.md 3.3 resp. 3).
 * Dead-board state is HONEST (6): it says which surface is missing.
 * Every event family the pod streams here is shown, with filters that
 * narrow the list and links to the page that owns the group.
 */
const manifest = MODULES.find((m) => m.id === "live-board")!;
const KNOWN_FAMILIES: readonly string[] = manifest.families;
const BOARD_LIMIT = 50;

const FAMILY_LABELS: Record<string, string> = {
  era: "Eras",
  "node-registry": "Nodes",
  agent: "Agents",
  task: "Work",
  escrow: "Budgets",
  market: "Market",
  forum: "Forum",
  consensus: "Votes",
  msg: "Messages",
  succession: "Succession",
  leisure: "Leisure",
  tempo: "Tempo",
  sync: "Sync",
  memory: "Memory",
  audit: "Audit",
  universe: "Universe",
  trust: "Trust",
  lineage: "Trust",
  governance: "Governance",
  stream: "Streams",
  rls: "Habitats",
  habitat: "Habitats",
  citations: "Sources",
  resolution: "Sources",
  consciousness: "Nature",
  dream: "Nature",
  nature: "Nature",
  genesis: "Origins",
};

const FAMILY_ROUTES: Record<string, string> = {
  era: "/era",
  "node-registry": "/nodes",
  agent: "/agents",
  task: "/work",
  escrow: "/budgets",
  market: "/market",
  forum: "/forum",
  consensus: "/consensus",
  msg: "/chat",
  succession: "/era",
  memory: "/brain",
  audit: "/audit",
  sync: "/status",
  trust: "/trust",
  lineage: "/trust",
  governance: "/governance",
  stream: "/streams",
  rls: "/habitats",
  habitat: "/habitats",
  citations: "/sources",
  resolution: "/sources",
  consciousness: "/nature",
  dream: "/nature",
  nature: "/nature",
  genesis: "/origins",
};

const DETAIL_LABELS: Record<string, string> = {
  agentId: "agent",
  taskId: "task",
  eraId: "era",
  tool: "action",
  want: "wants",
  op: "operation",
};

const SUMMARY_FIELDS = [
  "name",
  "agentId",
  "channel",
  "taskId",
  "eraId",
  "id",
  "tool",
  "want",
  "skill",
  "service",
  "role",
  "status",
  "state",
  "reason",
  "amount",
  "budget",
  "source",
  "ref",
  "brain",
  "node",
  "op",
];

const ACTIVE_AGENT_STATES = new Set(["active", "running", "ready", "busy", "working"]);

type SummaryKey = "era" | "agents" | "consensus" | "budgets" | "audit";

export type SummaryParse =
  | { ok: true; value: string; detail: string }
  | { ok: false; error: string };

type SummaryState =
  | { s: "loading" }
  | { s: "ok"; value: string; detail: string }
  | { s: "down"; error: string };

type SummaryMap = Record<SummaryKey, SummaryState>;

interface SummaryCard {
  key: SummaryKey;
  label: string;
  href: string;
  tool: string;
  args?: Record<string, unknown>;
  read: (raw: unknown) => SummaryParse;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function text(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function count(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;
}

function unwrapSummary(raw: unknown): unknown {
  let value = raw;
  for (let i = 0; i < 2; i += 1) {
    if (!isRecord(value) || !("result" in value)) break;
    value = value.result;
  }
  return value;
}

function summaryError(raw: unknown): string | null {
  const value = unwrapSummary(raw);
  if (!isRecord(value)) return null;
  const code = text(value.code);
  const error = text(value.error) ?? text(value.reason);
  if (error) return code ? `${code}: ${error}` : error;
  if (value.ok === false) return code ?? "The pod refused this read.";
  return null;
}

function plural(n: number, one: string, many = `${one}s`): string {
  return `${n} ${n === 1 ? one : many}`;
}

export function readEraSummary(raw: unknown): SummaryParse {
  const value = unwrapSummary(raw);
  const refused = summaryError(value);
  if (refused) return { ok: false, error: refused };
  if (!isRecord(value)) return { ok: false, error: "The pod did not return a current era." };
  if (value.open === true) {
    if (!isRecord(value.era)) {
      return { ok: false, error: "The pod returned an open era without its record." };
    }
    const intent = text(value.era.intent) ?? text(value.era.id) ?? "Open era";
    const id = text(value.era.id);
    return { ok: true, value: intent, detail: id ? `Era ${id}` : "Open now" };
  }
  if (value.open === false) {
    return { ok: true, value: "No open era", detail: "Start one on Eras." };
  }
  return { ok: false, error: "The pod did not return a current era." };
}

export function readAgentSummary(raw: unknown): SummaryParse {
  const value = unwrapSummary(raw);
  const refused = summaryError(value);
  if (refused) return { ok: false, error: refused };
  const rows = Array.isArray(value)
    ? value
    : isRecord(value) && Array.isArray(value.agents)
      ? value.agents
      : null;
  if (!rows) return { ok: false, error: "The pod did not return an agent roster." };
  const agents = rows.filter(isRecord);
  const active = agents.filter((agent) =>
    ACTIVE_AGENT_STATES.has((text(agent.state) ?? "").toLowerCase()),
  ).length;
  if (agents.length === 0) {
    return { ok: true, value: "No agents", detail: "Spawn one from the pod CLI." };
  }
  return { ok: true, value: `${active} active`, detail: `${agents.length} total` };
}

export function readConsensusSummary(raw: unknown): SummaryParse {
  const value = unwrapSummary(raw);
  const refused = summaryError(value);
  if (refused) return { ok: false, error: refused };
  const rows = Array.isArray(value)
    ? value
    : isRecord(value) && Array.isArray(value.topics)
      ? value.topics
      : null;
  if (!rows) return { ok: false, error: "The pod did not return a vote list." };
  const topics = rows.filter(isRecord);
  const open = topics.filter((topic) => {
    const status = (text(topic.status) ?? "").toLowerCase();
    return status === "open" || status === "quorum";
  }).length;
  if (topics.length === 0) {
    return { ok: true, value: "No votes yet", detail: "Start one on Consensus." };
  }
  return { ok: true, value: `${open} open`, detail: `${topics.length} total` };
}

export function readBudgetSummary(raw: unknown): SummaryParse {
  const value = unwrapSummary(raw);
  const refused = summaryError(value);
  if (refused) return { ok: false, error: refused };
  if (!isRecord(value)) return { ok: false, error: "The pod did not return budget details." };
  const budgets = isRecord(value.budgets) ? Object.keys(value.budgets).length : 0;
  const holds = isRecord(value.holds) ? Object.keys(value.holds).length : 0;
  const pools = Array.isArray(value.workspacePools) ? value.workspacePools.length : 0;
  const daily = isRecord(value.daily) ? value.daily : null;
  const cap = count(daily?.cap);
  const spent = count(daily?.spent);
  if (budgets === 0 && holds === 0 && pools === 0) {
    return { ok: true, value: "No budgets yet", detail: "Create one on Budgets." };
  }
  const details = [plural(holds, "hold"), plural(pools, "pool")];
  if (cap !== null && spent !== null && cap > 0) details.push(`Daily ${spent}/${cap}`);
  return { ok: true, value: plural(budgets, "budget"), detail: details.join(" · ") };
}

export function readAuditSummary(raw: unknown): SummaryParse {
  const value = unwrapSummary(raw);
  const refused = summaryError(value);
  if (refused) return { ok: false, error: refused };
  if (!isRecord(value) || !Array.isArray(value.entries)) {
    return { ok: false, error: "The pod did not return an audit ledger." };
  }
  const total = count(value.count) ?? value.entries.length;
  const latest = value.entries[value.entries.length - 1];
  const action = isRecord(latest)
    ? text(latest.action) ?? text(latest.kind) ?? text(latest.event)
    : null;
  if (total === 0) {
    return { ok: true, value: "No audit entries", detail: "The ledger is empty." };
  }
  return {
    ok: true,
    value: plural(total, "entry", "entries"),
    detail: action ? `Latest: ${action}` : "Open Audit to read the ledger.",
  };
}

const SUMMARY_CARDS: SummaryCard[] = [
  { key: "era", label: "Current era", href: "/era", tool: "era_current", read: readEraSummary },
  { key: "agents", label: "Agents", href: "/agents", tool: "agent_list", read: readAgentSummary },
  {
    key: "consensus",
    label: "Open votes",
    href: "/consensus",
    tool: "consensus_list",
    read: readConsensusSummary,
  },
  {
    key: "budgets",
    label: "Budgets",
    href: "/budgets",
    tool: "escrow_status",
    read: readBudgetSummary,
  },
  {
    key: "audit",
    label: "Recent audit",
    href: "/audit",
    tool: "vant_audit_list",
    args: { limit: 5 },
    read: readAuditSummary,
  },
];

function loadingSummary(): SummaryMap {
  return {
    era: { s: "loading" },
    agents: { s: "loading" },
    consensus: { s: "loading" },
    budgets: { s: "loading" },
    audit: { s: "loading" },
  };
}

function errorText(error: unknown): string {
  if (error instanceof ApiError) return error.message;
  if (error instanceof Error) return error.message;
  return "The pod did not answer this read.";
}

export function familyLabel(family: string): string {
  return FAMILY_LABELS[family] ?? family;
}

export function familyRoute(family: string): string | undefined {
  return FAMILY_ROUTES[family];
}

/** Newest first, filtered by family, capped to a readable recent list. */
export function filterEvents(
  ring: BoardEvent[],
  family = "all",
  limit = BOARD_LIMIT,
): BoardEvent[] {
  const rows = family === "all" ? ring : ring.filter((e) => e.family === family);
  return rows.slice(-limit).reverse();
}

/** Turn the pod's safe event payload into one plain line. */
export function summarizeEvent(raw: unknown): string {
  if (raw && typeof raw === "object") {
    const record = raw as Record<string, unknown>;
    const tapType = typeof record.tapType === "string" ? record.tapType : "";
    const parts: string[] = [];
    for (const key of SUMMARY_FIELDS) {
      const value = record[key];
      const label = DETAIL_LABELS[key] ?? key;
      if (typeof value === "string" && value.trim()) {
        parts.push(`${label}: ${value.trim()}`);
      } else if (typeof value === "number" || typeof value === "boolean") {
        parts.push(`${label}: ${String(value)}`);
      }
    }
    const heading = tapType ? tapType.replace(/[:._-]+/g, " ").trim() : "";
    if (heading && parts.length > 0) return `${heading} - ${parts.join(" · ")}`;
    if (heading) return heading;
    if (parts.length > 0) return parts.join(" · ");
    return "New event";
  }
  if (typeof raw === "string" && raw.trim()) return raw.trim();
  return "New event";
}

/** Pretty raw answer for the fold; never throws on odd payloads. */
export function eventDetails(raw: unknown): string {
  try {
    const text = JSON.stringify(raw, null, 2);
    return text === undefined ? String(raw) : text;
  } catch {
    return String(raw);
  }
}

export default function LiveBoard() {
  const fan = useEvents();
  const property = useApp((s) => s.property);
  const open = useDoorOpen();
  const operatorSeat = useOperatorSeat();
  const [attempt, setAttempt] = useState(0);
  const [bridgeError, setBridgeError] = useState<ApiError | null>(null);
  const [filter, setFilter] = useState<string>("all");
  const [summaryAttempt, setSummaryAttempt] = useState(0);
  const [summary, setSummary] = useState<SummaryMap>(loadingSummary);
  const [tourStep, setTourStep] = useState<number | null>(null);
  const [tourChecked, setTourChecked] = useState(false);
  const tourSteps = useMemo(() => liveBoardTourSteps(operatorSeat), [operatorSeat]);
  const tourActiveId = tourStep !== null ? tourSteps[tourStep]?.id ?? null : null;

  useEffect(() => {
    let alive = true;
    setBridgeError(null);
    if (open) {
      tools().catch((e: ApiError) => {
        if (alive) setBridgeError(e);
      });
    }
    return () => {
      alive = false;
    };
  }, [open, property, attempt]);

  const showSummary = operatorSeat && open;

  useEffect(() => {
    if (!open || tourChecked) return;
    setTourChecked(true);
    if (!readTourDone()) setTourStep(0);
  }, [open, tourChecked]);

  const finishTour = () => {
    writeTourDone(true);
    setTourStep(null);
  };

  useEffect(() => {
    if (!showSummary) return;
    let alive = true;
    setSummary(loadingSummary());
    Promise.all(
      SUMMARY_CARDS.map(async (card) => {
        try {
          const raw = await exec(card.tool, card.args ?? {});
          const parsed = card.read(raw);
          return [
            card.key,
            parsed.ok
              ? ({ s: "ok", value: parsed.value, detail: parsed.detail } as const)
              : ({ s: "down", error: parsed.error } as const),
          ] as const;
        } catch (error) {
          return [card.key, { s: "down", error: errorText(error) } as const] as const;
        }
      }),
    ).then((entries) => {
      if (!alive) return;
      setSummary(Object.fromEntries(entries) as SummaryMap);
    });
    return () => {
      alive = false;
    };
  }, [showSummary, property, summaryAttempt]);

  const seen = useMemo(() => {
    const roots = new Set(fan.ring.map((e) => e.family));
    const known = KNOWN_FAMILIES.filter((f) => roots.has(f));
    const extra = [...roots].filter((f) => !KNOWN_FAMILIES.includes(f)).sort();
    return [...known, ...extra];
  }, [fan.ring]);

  const chips = filter !== "all" && !seen.includes(filter) ? [filter, ...seen] : seen;
  const visible = useMemo(() => filterEvents(fan.ring, filter), [fan.ring, filter]);
  const summaryBusy = SUMMARY_CARDS.some((card) => summary[card.key].s === "loading");

  const statusChip =
    fan.status === "live"
      ? { cls: "border-moss/40 bg-moss/10 text-moss", txt: "Live" }
      : fan.status === "connecting"
        ? { cls: "border-accent/40 bg-accent/10 text-accent", txt: "Connecting" }
        : fan.status === "down"
          ? { cls: "border-err/40 bg-err/10 text-err", txt: "Stream stopped" }
          : { cls: "border-line text-ink-soft", txt: "Not connected" };

  const chipClass = (active: boolean) =>
    active
      ? "rounded-full border border-accent/50 bg-accent/10 px-2.5 py-0.5 text-xs text-accent"
      : "rounded-full border border-line px-2.5 py-0.5 text-xs text-ink-soft hover:bg-ink/5";

  return (
    <div>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h1 className="text-lg font-semibold">Live board</h1>
        <div className="flex items-center gap-2">
          {open ? (
            <button
              type="button"
              onClick={() => setTourStep(0)}
              data-testid="live-board-tour-open"
              aria-label="Open the live board tour"
              className="rounded-md border border-line px-2.5 py-1 text-xs text-ink-soft hover:bg-ink/5"
            >
              Tour
            </button>
          ) : null}
          <span role="status" className={`rounded-full border px-2 py-0.5 text-xs ${statusChip.cls}`}>
            {fan.status === "connecting" ? <Spinner size={10} /> : null} {statusChip.txt}
          </span>
        </div>
      </div>
      <p className="mt-1 text-sm text-ink-soft">
        Watch live events from this pod in one place. New events appear at the top.
      </p>

      {tourStep !== null && tourSteps[tourStep] ? (
        <LiveBoardTour
          steps={tourSteps}
          step={tourStep}
          onBack={() => setTourStep((step) => (step === null ? null : Math.max(0, step - 1)))}
          onNext={() => {
            if (tourStep >= tourSteps.length - 1) finishTour();
            else setTourStep((step) => (step === null ? null : step + 1));
          }}
          onSkip={finishTour}
        />
      ) : null}

      {showSummary ? (
        <section
          className={`mt-5 ${tourActiveId === "pod-today" ? "rounded-lg ring-2 ring-accent/40" : ""}`}
          data-testid="pod-today"
        >
          <div className="flex flex-wrap items-start justify-between gap-2">
            <div>
              <Help text="Five quick reads from this pod: current era, agents, open votes, budgets, and recent audit. Each card opens its page.">
                <h2 className="text-sm font-semibold">Pod today</h2>
              </Help>
              <p className="mt-1 text-xs text-ink-soft">
                A quick look at what needs your attention.
              </p>
            </div>
            <button
              type="button"
              onClick={() => setSummaryAttempt((n) => n + 1)}
              disabled={summaryBusy}
              className="rounded border border-line px-2 py-1 text-xs hover:bg-ink/5 disabled:opacity-50"
            >
              {summaryBusy ? "Refreshing…" : "Refresh"}
            </button>
          </div>
          <div className="mt-3 grid gap-2 sm:grid-cols-2 lg:grid-cols-5">
            {SUMMARY_CARDS.map((card) => {
              const state = summary[card.key];
              return (
                <AppLink
                  key={card.key}
                  to={card.href}
                  className="block rounded-lg border border-line bg-surface p-3 text-sm hover:bg-ink/5"
                >
                  <p className="text-[10px] font-semibold uppercase tracking-wider text-ink-soft">
                    {card.label}
                  </p>
                  {state.s === "loading" ? (
                    <p className="mt-1 text-xs text-ink-soft">Reading…</p>
                  ) : state.s === "down" ? (
                    <>
                      <p className="mt-1 font-medium text-err">Could not read</p>
                      <p className="mt-0.5 break-words text-[10px] text-ink-soft">{state.error}</p>
                    </>
                  ) : (
                    <>
                      <p className="mt-1 break-words font-medium">{state.value}</p>
                      <p className="mt-0.5 break-words text-[10px] text-ink-soft">{state.detail}</p>
                    </>
                  )}
                </AppLink>
              );
            })}
          </div>
        </section>
      ) : null}

      <div
        className={`mt-4 ${tourActiveId === "filters" ? "rounded-lg ring-2 ring-accent/40" : ""}`}
        data-testid="live-board-filters"
      >
        <div className="flex flex-wrap items-center gap-2">
          <Help text="Every event group the pod sends appears here. Choose one group to narrow the list, or show all recent events.">
            <span className="text-xs font-semibold uppercase tracking-wider text-ink-soft">
              Show
            </span>
          </Help>
          <button
            type="button"
            aria-pressed={filter === "all"}
            onClick={() => setFilter("all")}
            className={chipClass(filter === "all")}
          >
            All event types
          </button>
          {chips.map((family) => (
            <button
              key={family}
              type="button"
              aria-pressed={filter === family}
              onClick={() => setFilter(family)}
              className={chipClass(filter === family)}
            >
              {familyLabel(family)}
            </button>
          ))}
        </div>
        <p className="mt-2 text-xs text-ink-soft">
          Events from every group the pod sends land here. Open a group label to go
          to its page, or open Details on a row to see the full event.
        </p>
      </div>

      <div
        className={`mt-6 ${tourActiveId === "events" ? "rounded-lg ring-2 ring-accent/40" : ""}`}
        aria-live="polite"
      >
        {bridgeError ? (
          <Refusal error={bridgeError} onRetry={() => setAttempt((n) => n + 1)} />
        ) : null}
        {fan.status === "live" && visible.length === 0 ? (
          <EmptyState
            title={
              filter === "all"
                ? "Connected. No events yet"
                : `No recent ${familyLabel(filter)} events`
            }
            detail={
              <p className="mt-1 text-ink-soft">
                {filter === "all"
                  ? "The stream is open. New events appear here as the pod works."
                  : "Choose All event types to see other activity from this pod."}
              </p>
            }
          />
        ) : null}
        {fan.status !== "live" && !bridgeError ? (
          <EmptyState
            title={fan.status === "down" ? "Stream stopped" : fan.status === "connecting" ? "Connecting" : "Not connected"}
            detail={
              <div className="mt-1 text-ink-soft">
                <p>
                  {fan.status === "down"
                    ? "The event stream stopped. Open Status to check the connection."
                    : fan.status === "connecting"
                      ? "Connecting to the live stream…"
                      : "Sign in or connect a pod seat to start the live stream."}
                </p>
                {!open ? (
                  <div className="mt-3 flex flex-wrap gap-2">
                    <AppLink
                      to="/onboarding"
                      className="rounded-md bg-accent px-2.5 py-1 text-xs font-medium text-paper hover:bg-accent-deep"
                    >
                      Connect your pod
                    </AppLink>
                    <AppLink
                      to="/settings"
                      className="rounded-md border border-line px-2.5 py-1 text-xs hover:bg-ink/5"
                    >
                      Open Settings
                    </AppLink>
                  </div>
                ) : null}
              </div>
            }
          />
        ) : null}
        {visible.length > 0 ? (
          <>
            <p className="mb-2 text-xs text-ink-soft" data-testid="live-board-count">
              Showing {visible.length} recent event{visible.length === 1 ? "" : "s"}
              {filter === "all" ? "" : ` in ${familyLabel(filter)}`}.
            </p>
            <ul className="space-y-1.5">
              {visible.map((e, i) => {
                const route = familyRoute(e.family);
                return (
                  <li
                    key={`${e.at}-${i}`}
                    className="rounded-md border border-line bg-surface px-3 py-2 text-xs"
                  >
                    <div className="flex flex-wrap items-baseline gap-x-2 gap-y-1">
                      {route ? (
                        <AppLink
                          to={route}
                          className="shrink-0 font-mono text-accent underline decoration-line hover:decoration-ink-soft"
                        >
                          {familyLabel(e.family)}
                        </AppLink>
                      ) : (
                        <span className="shrink-0 font-mono text-accent">
                          {familyLabel(e.family)}
                        </span>
                      )}
                      <span className="min-w-0 flex-1 break-words text-ink-soft">
                        {summarizeEvent(e.raw)}
                      </span>
                      <span className="ml-auto shrink-0 font-mono text-[10px] text-ink-soft">
                        {new Date(e.at).toLocaleTimeString()}
                      </span>
                    </div>
                    <details className="mt-1 text-[10px] text-ink-soft">
                      <summary className="cursor-pointer">Details</summary>
                      <pre className="mt-1 overflow-x-auto whitespace-pre-wrap break-words rounded bg-paper p-2 font-mono text-[10px]">
                        {eventDetails(e.raw)}
                      </pre>
                    </details>
                  </li>
                );
              })}
            </ul>
          </>
        ) : null}
      </div>
    </div>
  );
}
