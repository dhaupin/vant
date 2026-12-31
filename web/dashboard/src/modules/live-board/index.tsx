import { useCallback, useEffect, useMemo, useState } from "react";
import { exec, tools, ApiError } from "../../api";
import { Refusal } from "../../frame/Refusal";
import { Spinner, EmptyState } from "../../frame/ui";
import { AppLink } from "../../frame/AppLink";
import { Help } from "../../frame/Tooltip";
import { useEvents, reconnectBoard, type BoardEvent } from "../../frame/events";
import { setDocumentUnread } from "../../frame/page-title";
import { useApp } from "../../state";
import { useDoorOpen, useOperatorSeat } from "../../frame/conn";
import { LiveBoardTour, liveBoardTourSteps, readTourDone, writeTourDone } from "./tour";
import {
  LIVE_BOARD_KNOWN_FAMILIES,
  liveBoardCopyUrl,
  liveBoardQueryFromSearch,
  normalizeLiveBoardQuery,
  normalizeLiveBoardSearch,
  stripTourFromSearch,
  validLiveBoardFilter,
  validLiveBoardStatus,
  wantsTourFromSearch,
  withLiveBoardQuery,
  type LiveBoardQuery,
} from "./query";
import {
  LIVE_BOARD_VIEWS_MAX,
  deleteSavedLiveBoardView,
  findSavedLiveBoardView,
  liveBoardSeatKey,
  liveBoardViewId,
  readSavedLiveBoardViews,
  saveLiveBoardView,
  writeSavedLiveBoardViews,
  type SavedLiveBoardView,
} from "./views";
import { EventDetailDrawer } from "./drawer";
import { FieldLabel } from "../../frame/FieldLabel";

export {
  LIVE_BOARD_BASE_TITLE,
  LIVE_BOARD_FILTER_PARAM,
  LIVE_BOARD_SEARCH_MAX,
  LIVE_BOARD_SEARCH_PARAM,
  LIVE_BOARD_STATUS_PARAM,
  liveBoardCopyUrl,
  liveBoardFilterFromSearch,
  liveBoardQueryFromSearch,
  liveBoardTabTitle,
  normalizeLiveBoardQuery,
  normalizeLiveBoardSearch,
  stripTourFromSearch,
  validLiveBoardFilter,
  validLiveBoardStatus,
  wantsTourFromSearch,
  withLiveBoardFilter,
  withLiveBoardQuery,
  type LiveBoardCopyParts,
  type LiveBoardQuery,
} from "./query";
export { EventDetailDrawer } from "./drawer";
export {
  LIVE_BOARD_VIEWS_MAX,
  LIVE_BOARD_VIEWS_PREFIX,
  deleteSavedLiveBoardView,
  findSavedLiveBoardView,
  liveBoardSeatKey,
  liveBoardViewId,
  liveBoardViewsKey,
  readSavedLiveBoardViews,
  saveLiveBoardView,
  sanitizeSavedLiveBoardViews,
  writeSavedLiveBoardViews,
  type SavedLiveBoardView,
} from "./views";

/**
 * Module: live-board (catalog #1). Renders off the frame's ONE SSE
 * fanout - it never opens its own EventSource (prd-web.md 3.3 resp. 3).
 * Dead-board state is HONEST (6): it says which surface is missing.
 * Every event family the pod streams here is shown, with filters that
 * narrow the list and links to the page that owns the group.
 */
const KNOWN_FAMILIES: readonly string[] = LIVE_BOARD_KNOWN_FAMILIES;
const BOARD_LIMIT = 50;
export const LIVE_BOARD_PIN_LIMIT = 20;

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
  leisure: "/nature",
  tempo: "/nature",
  universe: "/origins",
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

type ToolCap = { name: string; allowed?: boolean; guestClass?: "read" | "write" | "admin" };

/** Events that arrived after a paused snapshot (object identity, newest ring cap). */
export function countNewEvents(snapshot: BoardEvent[], live: BoardEvent[]): number {
  if (live.length === 0) return 0;
  const seen = new Set(snapshot);
  return live.filter((event) => !seen.has(event)).length;
}

/** A Pod today card is readable when the seat can call the tool safely.
 *  null means the tool list is still loading for a non-operator seat. */
export function summaryCardReadable(
  tool: string,
  operatorSeat: boolean,
  tools: ToolCap[] | null | undefined,
): boolean | null {
  if (operatorSeat) return true;
  if (!tools) return null;
  const cap = tools.find((item) => item.name === tool);
  return !!cap && cap.allowed !== false && cap.guestClass === "read";
}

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

const SUMMARY_HELP: Record<string, string> = {
  era: "The pod's current era and stage. Select the card to open Era.",
  agents: "Agents registered on this pod. Select the card to open Agents.",
  consensus: "Consensus topics with votes still open. Select the card to open Consensus.",
  budgets: "Current escrow budgets. Select the card to open Budgets.",
  audit: "The five most recent pod audit entries. Select the card to open Audit.",
};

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
  // The family comes from the pod's SSE tapType; an inherited key such as
  // "constructor" or "__proto__" must stay plain text, never a function/object.
  return Object.prototype.hasOwnProperty.call(FAMILY_LABELS, family)
    ? FAMILY_LABELS[family]
    : family;
}

export function familyRoute(family: string): string | undefined {
  return Object.prototype.hasOwnProperty.call(FAMILY_ROUTES, family)
    ? FAMILY_ROUTES[family]
    : undefined;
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

function eventHash(value: string): string {
  let hash = 2166136261;
  for (let i = 0; i < value.length; i += 1) {
    hash ^= value.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0).toString(36);
}

/** Stable key for one event row: family + time + a short hash of its data. */
export function eventKey(event: BoardEvent): string {
  const family = event.family.replace(/[^a-z0-9-]/gi, "").toLowerCase() || "event";
  const at = Number.isFinite(event.at) ? Math.max(0, Math.trunc(event.at)) : 0;
  return `evt-${at.toString(36)}-${family}-${eventHash(eventDetails(event.raw))}`;
}

function statusWord(value: unknown): string {
  if (typeof value !== "string") return "";
  const clean = value.trim().toLowerCase().replace(/\s+/g, "-");
  return /^[a-z0-9][a-z0-9_-]{0,31}$/.test(clean) ? clean : "";
}

/** Read the event's own status or state, with honest fallbacks for ok/error rows. */
export function eventStatus(event: BoardEvent): string {
  if (event.raw && typeof event.raw === "object" && !Array.isArray(event.raw)) {
    const record = event.raw as Record<string, unknown>;
    for (const field of ["status", "state", "outcome", "phase"]) {
      const word = statusWord(record[field]);
      if (word) return word;
    }
    if (record.ok === false || record.error || record.refused) return "error";
    if (record.ok === true) return "ok";
  }
  return "";
}

/** A small label for a status value; the raw word stays readable. */
export function statusLabel(status: string): string {
  const clean = validLiveBoardStatus(status);
  if (clean === "all") return "All statuses";
  const words = clean.replace(/[-_]+/g, " ");
  return words.charAt(0).toUpperCase() + words.slice(1);
}

/** Status values present in the current stream snapshot, sorted for chips. */
export function availableEventStatuses(ring: BoardEvent[]): string[] {
  const seen = new Set<string>();
  for (const event of ring) {
    const status = eventStatus(event);
    if (status) seen.add(status);
  }
  return [...seen].sort((a, b) => a.localeCompare(b));
}

/** True when the event text or data contains the search phrase. */
export function eventMatchesSearch(event: BoardEvent, query: string): boolean {
  const needle = normalizeLiveBoardSearch(query).toLowerCase();
  if (!needle) return true;
  const haystack = [
    event.family,
    familyLabel(event.family),
    summarizeEvent(event.raw),
    eventStatus(event),
    eventDetails(event.raw),
  ]
    .join("\n")
    .toLowerCase();
  return haystack.includes(needle);
}

/** Newest first with family, status, and search filters applied together. */
export function filterBoardEvents(
  ring: BoardEvent[],
  query: Partial<LiveBoardQuery> = {},
  limit = BOARD_LIMIT,
): BoardEvent[] {
  const clean = normalizeLiveBoardQuery(query);
  const rows = ring.filter(
    (event) =>
      (clean.family === "all" || event.family === clean.family) &&
      (clean.status === "all" || eventStatus(event) === clean.status) &&
      eventMatchesSearch(event, clean.q),
  );
  return rows.slice(-limit).reverse();
}

/** Pinned events stay first in the list and survive filters and ring eviction. */
export function isEventPinned(pinned: BoardEvent[], event: BoardEvent): boolean {
  const key = eventKey(event);
  return pinned.some((item) => eventKey(item) === key);
}

export function togglePinnedEvent(pinned: BoardEvent[], event: BoardEvent): BoardEvent[] {
  const key = eventKey(event);
  if (pinned.some((item) => eventKey(item) === key)) {
    return pinned.filter((item) => eventKey(item) !== key);
  }
  return [event, ...pinned].slice(0, LIVE_BOARD_PIN_LIMIT);
}

/** Put pinned events first, then matches, without duplicates. */
export function mergePinnedEvents(
  matching: BoardEvent[],
  pinned: BoardEvent[],
  limit = BOARD_LIMIT,
): BoardEvent[] {
  const out: BoardEvent[] = [];
  const seen = new Set<string>();
  for (const event of [...pinned, ...matching]) {
    const key = eventKey(event);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(event);
    if (out.length >= limit) break;
  }
  return out;
}

export function findEventByKey(events: BoardEvent[], key: string | null): BoardEvent | null {
  if (!key) return null;
  return events.find((event) => eventKey(event) === key) ?? null;
}

export default function LiveBoard() {
  const fan = useEvents();
  const property = useApp((s) => s.property);
  const accountRole = useApp((s) => s.account?.role ?? null);
  const open = useDoorOpen();
  const operatorSeat = useOperatorSeat();
  const [attempt, setAttempt] = useState(0);
  const [bridgeError, setBridgeError] = useState<ApiError | null>(null);
  const [query, setQuery] = useState<LiveBoardQuery>(() =>
    typeof window !== "undefined"
      ? liveBoardQueryFromSearch(window.location.search)
      : { family: "all", status: "all", q: "" },
  );
  const { family: filter, status, q: search } = query;
  const [pausedRing, setPausedRing] = useState<BoardEvent[] | null>(null);
  const [toolCaps, setToolCaps] = useState<ToolCap[] | null>(null);
  const [summaryAttempt, setSummaryAttempt] = useState(0);
  const [summary, setSummary] = useState<SummaryMap>(loadingSummary);
  const [lastReadAt, setLastReadAt] = useState<Date | null>(null);
  const [tourStep, setTourStep] = useState<number | null>(null);
  const [tourChecked, setTourChecked] = useState(false);
  const [savedViews, setSavedViews] = useState<SavedLiveBoardView[]>([]);
  const [activeViewId, setActiveViewId] = useState("");
  const [viewName, setViewName] = useState("");
  const [viewNote, setViewNote] = useState("");
  const [pinned, setPinned] = useState<BoardEvent[]>([]);
  const [focusedKey, setFocusedKey] = useState<string | null>(null);
  const [focusedSnapshot, setFocusedSnapshot] = useState<BoardEvent | null>(null);
  const [copyNote, setCopyNote] = useState<"" | "copied" | "failed" | "unavailable">("");
  const tourSteps = useMemo(() => liveBoardTourSteps(operatorSeat), [operatorSeat]);
  const tourActiveId = tourStep !== null ? tourSteps[tourStep]?.id ?? null : null;
  const paused = pausedRing !== null;
  const frozenRing = pausedRing ?? fan.ring;
  const newEventCount = pausedRing ? countNewEvents(pausedRing, fan.ring) : 0;
  const seatKey = liveBoardSeatKey(property, operatorSeat, accountRole);

  useEffect(() => {
    setSavedViews(readSavedLiveBoardViews(seatKey));
    setActiveViewId("");
    setViewName("");
    setViewNote("");
  }, [seatKey]);

  useEffect(() => {
    if (typeof window === "undefined") return;
    const onPop = () => setQuery(liveBoardQueryFromSearch(window.location.search));
    window.addEventListener("popstate", onPop);
    return () => window.removeEventListener("popstate", onPop);
  }, []);

  useEffect(() => {
    setDocumentUnread(newEventCount);
  }, [newEventCount]);

  useEffect(() => () => setDocumentUnread(0), []);

  const replaceBoardSearch = useCallback((nextQuery: LiveBoardQuery) => {
    if (typeof window === "undefined") return;
    const next = withLiveBoardQuery(window.location.search, nextQuery);
    window.history.replaceState(null, "", window.location.pathname + next + window.location.hash);
  }, []);

  const applyQuery = useCallback(
    (patch: Partial<LiveBoardQuery>) => {
      const next = normalizeLiveBoardQuery({ ...query, ...patch });
      setQuery(next);
      setCopyNote("");
      replaceBoardSearch(next);
    },
    [query, replaceBoardSearch],
  );

  const chooseFilter = (next: string) => {
    setActiveViewId("");
    setViewNote("");
    applyQuery({ family: validLiveBoardFilter(next) });
  };

  const chooseStatus = (next: string) => {
    setActiveViewId("");
    setViewNote("");
    applyQuery({ status: validLiveBoardStatus(next) });
  };

  const chooseSearch = (next: string) => {
    setActiveViewId("");
    setViewNote("");
    const clean = normalizeLiveBoardSearch(next);
    const nextQuery = { ...query, q: clean };
    setQuery(nextQuery);
    setCopyNote("");
    replaceBoardSearch(nextQuery);
  };

  const clearFilters = () => {
    setActiveViewId("");
    setViewNote("");
    applyQuery({ family: "all", status: "all", q: "" });
  };

  const applySavedView = (view: SavedLiveBoardView | undefined) => {
    if (!view) {
      setActiveViewId("");
      return;
    }
    const next = normalizeLiveBoardQuery({
      family: view.family,
      status: view.status,
      q: view.q,
    });
    setQuery(next);
    setCopyNote("");
    replaceBoardSearch(next);
    setActiveViewId(view.id);
    setViewNote(`Applied ${view.name}.`);
  };

  const saveCurrentView = () => {
    const name = viewName.replace(/\s+/g, " ").trim();
    if (!name) {
      setViewNote("Enter a view name first.");
      return;
    }
    const id = liveBoardViewId(name);
    if (!savedViews.some((view) => view.id === id) && savedViews.length >= LIVE_BOARD_VIEWS_MAX) {
      setViewNote(`Saved view limit reached (${LIVE_BOARD_VIEWS_MAX}). Delete one first.`);
      return;
    }
    const next = saveLiveBoardView(savedViews, name, query);
    writeSavedLiveBoardViews(seatKey, next);
    setSavedViews(next);
    setActiveViewId(id);
    setViewName("");
    setViewNote(`Saved ${name}.`);
  };

  const deleteCurrentView = () => {
    if (!activeViewId) return;
    const next = deleteSavedLiveBoardView(savedViews, activeViewId);
    writeSavedLiveBoardViews(seatKey, next);
    setSavedViews(next);
    setActiveViewId("");
    setViewNote("Deleted saved view.");
  };

  const copyBoardLink = async () => {
    if (typeof navigator === "undefined" || !navigator.clipboard?.writeText) {
      setCopyNote("unavailable");
      return;
    }
    const url =
      typeof window !== "undefined"
        ? liveBoardCopyUrl({
            origin: window.location.origin,
            pathname: window.location.pathname,
            search: withLiveBoardQuery(window.location.search, query),
            hash: window.location.hash,
          })
        : liveBoardCopyUrl({ pathname: "/", search: withLiveBoardQuery("", query) });
    try {
      await navigator.clipboard.writeText(url);
      setCopyNote("copied");
    } catch {
      setCopyNote("failed");
    }
  };

  const openEvent = useCallback((event: BoardEvent) => {
    setFocusedKey(eventKey(event));
    setFocusedSnapshot(event);
  }, []);

  const closeEvent = useCallback(() => {
    setFocusedKey(null);
    setFocusedSnapshot(null);
  }, []);

  const togglePin = useCallback((event: BoardEvent) => {
    setPinned((current) => togglePinnedEvent(current, event));
  }, []);

  // A property switch is a new pod: drop paused, pinned, and focused events.
  useEffect(() => {
    setPausedRing(null);
    setPinned([]);
    setFocusedKey(null);
    setFocusedSnapshot(null);
  }, [property]);

  useEffect(() => {
    let alive = true;
    setBridgeError(null);
    setToolCaps(null);
    if (open) {
      tools()
        .then((data) => {
          if (alive) setToolCaps((data.tools ?? []) as ToolCap[]);
        })
        .catch((e: ApiError) => {
          if (alive) {
            setToolCaps([]);
            setBridgeError(e);
          }
        });
    }
    return () => {
      alive = false;
    };
  }, [open, property, attempt]);

  const showSummary = open;
  const readableCards = useMemo(
    () =>
      operatorSeat
        ? SUMMARY_CARDS
        : SUMMARY_CARDS.filter((card) => summaryCardReadable(card.tool, false, toolCaps) === true),
    [operatorSeat, toolCaps],
  );
  const summaryWaitingForTools = !operatorSeat && toolCaps === null;

  useEffect(() => {
    if (!open || tourChecked) return;
    setTourChecked(true);
    const search = typeof window !== "undefined" ? window.location.search : "";
    if (wantsTourFromSearch(search)) {
      setTourStep(0);
      if (typeof window !== "undefined") {
        const next = stripTourFromSearch(search);
        window.history.replaceState(null, "", window.location.pathname + next + window.location.hash);
      }
      return;
    }
    if (!readTourDone()) setTourStep(0);
  }, [open, tourChecked]);

  const finishTour = () => {
    writeTourDone(true);
    setTourStep(null);
  };

  useEffect(() => {
    if (!showSummary || summaryWaitingForTools) return;
    let alive = true;
    setSummary(loadingSummary());
    setLastReadAt(null);
    Promise.all(
      readableCards.map(async (card) => {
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
      setLastReadAt(new Date());
    });
    return () => {
      alive = false;
    };
  }, [showSummary, summaryWaitingForTools, readableCards, property, summaryAttempt]);

  const seen = useMemo(() => {
    const roots = new Set(fan.ring.map((e) => e.family));
    const known = KNOWN_FAMILIES.filter((f) => roots.has(f));
    const extra = [...roots].filter((f) => !KNOWN_FAMILIES.includes(f)).sort();
    return [...known, ...extra];
  }, [fan.ring]);

  const chips = filter !== "all" && !seen.includes(filter) ? [filter, ...seen] : seen;
  const availableStatuses = useMemo(() => {
    const seenStatuses = availableEventStatuses(frozenRing);
    return status !== "all" && !seenStatuses.includes(status)
      ? [status, ...seenStatuses]
      : seenStatuses;
  }, [frozenRing, status]);
  const pinnedKeys = useMemo(() => new Set(pinned.map((event) => eventKey(event))), [pinned]);
  const matching = useMemo(() => filterBoardEvents(frozenRing, query), [frozenRing, query]);
  const visible = useMemo(() => mergePinnedEvents(matching, pinned), [matching, pinned]);
  const focusedEvent = useMemo(() => {
    if (!focusedKey) return null;
    if (focusedSnapshot && eventKey(focusedSnapshot) === focusedKey) return focusedSnapshot;
    return findEventByKey([...pinned, ...fan.ring, ...(pausedRing ?? [])], focusedKey);
  }, [focusedKey, focusedSnapshot, pinned, fan.ring, pausedRing]);
  const hasFilters = filter !== "all" || status !== "all" || search.trim() !== "";
  const emptyTitle = hasFilters
    ? status !== "all" || search.trim()
      ? "No events match these filters"
      : `No recent ${familyLabel(filter)} events`
    : "Connected. No events yet";
  const emptyDetailText = hasFilters
    ? "Try another search, status, or event type. Clear filters to see all recent events."
    : "The stream is open. New events appear here as the pod works.";
  const summaryBusy =
    summaryWaitingForTools ||
    readableCards.some((card) => (summary[card.key] ?? { s: "loading" }).s === "loading");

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
        <Help text="Watch events the pod itself emits in one place. New events appear at the top; filters and saved views narrow the list.">
          <h1 className="text-lg font-semibold">Live board</h1>
        </Help>
        <div className="flex flex-wrap items-center gap-2">
          {open ? (
            <>
              <Help text="Pause holds the visible list while the pod keeps sending events. Resume returns to live and reveals events that arrived while paused.">
                <button
                  type="button"
                  onClick={() => setPausedRing(paused ? null : fan.ring)}
                  data-testid="live-board-pause-toggle"
                  aria-pressed={paused}
                  aria-label={
                    paused
                      ? `Resume the live event list${newEventCount > 0 ? ` (${newEventCount} new)` : ""}`
                      : "Pause the live event list"
                  }
                  className={`rounded-md border px-2.5 py-1 text-xs ${
                    paused
                      ? "border-accent/50 bg-accent/10 text-accent hover:bg-accent/15"
                      : "border-line text-ink-soft hover:bg-ink/5"
                  }`}
                >
                  {paused ? `Resume${newEventCount > 0 ? ` (${newEventCount} new)` : ""}` : "Pause"}
                </button>
              </Help>
              <Help text="Copy a link to this page with the current property, event group, status, and search text.">
                <button
                  type="button"
                  onClick={() => void copyBoardLink()}
                  data-testid="live-board-copy-link"
                  aria-label={
                    copyNote === "copied" ? "Link copied" : "Copy a link to this live board view"
                  }
                  className="rounded-md border border-line px-2.5 py-1 text-xs text-ink-soft hover:bg-ink/5"
                >
                  {copyNote === "copied"
                    ? "Copied"
                    : copyNote === "failed"
                      ? "Copy failed"
                      : copyNote === "unavailable"
                        ? "Copy unavailable"
                        : "Copy link"}
                </button>
              </Help>
              <Help text="Open the live board tour again. The tour covers stream status, pause and resume, Pod today, filters, event rows, and next-step links.">
                <button
                  type="button"
                  onClick={() => setTourStep(0)}
                  data-testid="live-board-tour-open"
                  aria-label="Open the live board tour"
                  className="rounded-md border border-line px-2.5 py-1 text-xs text-ink-soft hover:bg-ink/5"
                >
                  Tour
                </button>
              </Help>
            </>
          ) : null}
          <Help text="Stream state. Live means events are arriving. Connecting means the stream is opening. Stream stopped means use Reconnect. Not connected means no seat is ready.">
            <span role="status" className={`rounded-full border px-2 py-0.5 text-xs ${statusChip.cls}`}>
              {fan.status === "connecting" ? <Spinner size={10} /> : null} {statusChip.txt}
            </span>
          </Help>
        </div>
      </div>
      <p className="mt-1 text-sm text-ink-soft">
        Watch events the pod itself emits in one place. New events appear at the top.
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
              <Help text="Quick reads from this pod: current era, agents, open votes, budgets, and recent audit. Cards that need an operator seat say so. Each readable card opens its page.">
                <h2 className="text-sm font-semibold">Pod today</h2>
              </Help>
              <p className="mt-1 text-xs text-ink-soft">
                A quick look at what needs your attention.
              </p>
              {lastReadAt ? (
                <p className="mt-0.5 text-[10px] text-ink-soft" data-testid="pod-today-updated">
                  Last read at {lastReadAt.toLocaleTimeString()}
                </p>
              ) : null}
            </div>
            <Help text="Ask the pod again for the quick reads. Cards your seat cannot read stay gated.">
              <button
                type="button"
                onClick={() => setSummaryAttempt((n) => n + 1)}
                disabled={summaryBusy}
                className="rounded border border-line px-2 py-1 text-xs hover:bg-ink/5 disabled:opacity-50"
              >
                {summaryWaitingForTools ? "Checking seat…" : summaryBusy ? "Refreshing…" : "Refresh"}
              </button>
            </Help>
          </div>
          <div className="mt-3 grid gap-2 sm:grid-cols-2 lg:grid-cols-5">
            {SUMMARY_CARDS.map((card) => {
              const readable = summaryCardReadable(card.tool, operatorSeat, toolCaps);
              if (readable !== true) {
                return (
                  <div
                    key={card.key}
                    data-testid={`pod-card-${card.key}`}
                    className="rounded-lg border border-dashed border-line bg-surface/60 p-3 text-sm"
                  >
                    <Help text={SUMMARY_HELP[card.key] ?? card.label}>
                      <p className="text-[10px] font-semibold uppercase tracking-wider text-ink-soft">
                        {card.label}
                      </p>
                    </Help>
                    <p className="mt-1 text-xs text-ink-soft">
                      {readable === null ? "Checking this seat…" : "Operator seat needed"}
                    </p>
                    {readable === false ? (
                      <p className="mt-0.5 break-words text-[10px] text-ink-soft">
                        This read is not open to a guest seat.
                      </p>
                    ) : null}
                  </div>
                );
              }
              const state = summary[card.key] ?? ({ s: "loading" } as const);
              return (
                <AppLink
                  key={card.key}
                  to={card.href}
                  className="block rounded-lg border border-line bg-surface p-3 text-sm hover:bg-ink/5"
                >
                  <Help text={SUMMARY_HELP[card.key] ?? card.label}>
                    <p className="text-[10px] font-semibold uppercase tracking-wider text-ink-soft">
                      {card.label}
                    </p>
                  </Help>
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
            onClick={() => chooseFilter("all")}
            className={chipClass(filter === "all")}
          >
            All event types
          </button>
          {chips.map((family) => (
            <button
              key={family}
              type="button"
              aria-pressed={filter === family}
              onClick={() => chooseFilter(family)}
              className={chipClass(filter === family)}
            >
              {familyLabel(family)}
            </button>
          ))}
        </div>
        <div className="mt-2 flex flex-wrap items-center gap-2">
          <Help text="Filter the visible events by text. The search applies only to the events shown on this board.">
            <input
              type="search"
              aria-label="Search live board events"
              data-testid="live-board-search"
              placeholder="Search events..."
              value={search}
              onChange={(e) => chooseSearch(e.target.value)}
              className="min-w-[12rem] flex-1 rounded border border-line bg-paper px-2 py-1 text-xs"
            />
          </Help>
          <FieldLabel
            className="flex items-center gap-1 text-xs text-ink-soft"
            label={<><span>Status</span></>}
            help="Show events with one status, or all statuses."
          >
            <select
              aria-label="Filter live board events by status"
              data-testid="live-board-status"
              value={status}
              onChange={(e) => chooseStatus(e.target.value)}
              className="rounded border border-line bg-paper px-1.5 py-1 text-xs"
            >
              <option value="all">All statuses</option>
              {availableStatuses.map((value) => (
                <option key={value} value={value}>
                  {statusLabel(value)}
                </option>
              ))}
            </select>
          </FieldLabel>
          {hasFilters ? (
            <Help text="Remove the event group, status, and search filters.">
              <button
                type="button"
                onClick={clearFilters}
                data-testid="live-board-clear-filters"
                className="rounded border border-line px-2 py-1 text-xs text-ink-soft hover:bg-ink/5"
              >
                Clear filters
              </button>
            </Help>
          ) : null}
        </div>
        {open ? (
          <div className="mt-2 flex flex-wrap items-center gap-2" data-testid="live-board-views">
            <Help text="Saved views belong to this property and seat. They store the event group, status, and search text. Choose one to apply it, or save the current view under a name.">
              <span className="text-xs font-semibold uppercase tracking-wider text-ink-soft">
                Saved views
              </span>
            </Help>
            <Help text="Apply a saved view for this property and seat. A saved view stores the event group, status, and search text.">
              <select
                aria-label="Saved live board views"
                data-testid="live-board-view-select"
                value={activeViewId}
                onChange={(e) =>
                  applySavedView(findSavedLiveBoardView(savedViews, e.target.value))
                }
                className="rounded border border-line bg-paper px-1.5 py-1 text-xs"
              >
                <option value="">Choose a saved view</option>
                {savedViews.map((view) => (
                  <option key={view.id} value={view.id}>
                    {view.name}
                  </option>
                ))}
              </select>
            </Help>
            <Help text="Name for a new saved view. Up to 40 characters.">
              <input
                aria-label="Name for saved live board view"
                data-testid="live-board-view-name"
                placeholder="View name"
                maxLength={40}
                value={viewName}
                onChange={(e) => setViewName(e.target.value)}
                className="min-w-[8rem] rounded border border-line bg-paper px-2 py-1 text-xs"
              />
            </Help>
            <Help text="Save the current event group, status, and search text under this name for this property and seat.">
              <button
                type="button"
                onClick={saveCurrentView}
                data-testid="live-board-save-view"
                className="rounded border border-line px-2 py-1 text-xs text-ink-soft hover:bg-ink/5"
              >
                Save view
              </button>
            </Help>
            {activeViewId ? (
              <Help text="Delete the selected saved view from this browser. Events are not affected.">
                <button
                  type="button"
                  onClick={deleteCurrentView}
                  data-testid="live-board-delete-view"
                  className="rounded border border-line px-2 py-1 text-xs text-ink-soft hover:bg-ink/5"
                >
                  Delete saved view
                </button>
              </Help>
            ) : null}
            {viewNote ? (
              <span
                role="status"
                data-testid="live-board-view-note"
                className="text-[10px] text-ink-soft"
              >
                {viewNote}
              </span>
            ) : null}
          </div>
        ) : null}
        <p className="mt-2 text-xs text-ink-soft">
          Events from every group the pod sends land here. Open a group label to go
          to its page, or open Details on a row to see the full event in a side
          drawer. Search, status, and saved views narrow the list. The chosen
          filters stay in the page link.
        </p>
        {paused ? (
          <p
            role="status"
            data-testid="live-board-paused"
            className="mt-2 rounded-md border border-accent/40 bg-accent/5 px-3 py-2 text-xs text-ink-soft"
          >
            Paused. The list stays as it was when you paused.{" "}
            {newEventCount === 0
              ? "No new events yet."
              : `${newEventCount} new event${newEventCount === 1 ? "" : "s"} arrived since you paused.`}
          </p>
        ) : null}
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
            title={emptyTitle}
            detail={
              <div className="mt-1 text-ink-soft">
                <p>{emptyDetailText}</p>
                {hasFilters ? (
                  <button
                    type="button"
                    onClick={clearFilters}
                    data-testid="live-board-empty-clear"
                    className="mt-2 rounded border border-line px-2 py-1 text-xs text-ink hover:bg-ink/5"
                  >
                    Clear filters
                  </button>
                ) : null}
              </div>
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
                    ? "The event stream stopped. Reconnect to try again, or open Status to check the connection."
                    : fan.status === "connecting"
                      ? "Connecting to the live stream…"
                      : "Sign in or connect a pod seat to start the live stream."}
                </p>
                {fan.status === "down" && open ? (
                  <div className="mt-3 flex flex-wrap gap-2">
                    <Help text="Open the pod event stream again after it stops.">
                      <button
                        type="button"
                        onClick={() => reconnectBoard()}
                        data-testid="live-board-reconnect"
                        className="rounded-md bg-accent px-2.5 py-1 text-xs font-medium text-paper hover:bg-accent-deep"
                      >
                        Reconnect
                      </button>
                    </Help>
                    <AppLink
                      to="/status"
                      className="rounded-md border border-line px-2.5 py-1 text-xs hover:bg-ink/5"
                    >
                      Open Status
                    </AppLink>
                  </div>
                ) : null}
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
              {filter === "all" ? "" : ` in ${familyLabel(filter)}`}
              {status === "all" ? "" : ` with status ${statusLabel(status)}`}
              {search.trim() ? ` matching "${search.trim()}"` : ""}.
              {pinned.length > 0 ? " Pinned events stay at the top." : ""}
            </p>
            <ul className="space-y-1.5">
              {visible.map((e, i) => {
                const route = familyRoute(e.family);
                const key = eventKey(e);
                const pinnedRow = pinnedKeys.has(key);
                return (
                  <li
                    key={`${key}-${i}`}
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
                    <div className="mt-1 flex flex-wrap items-center gap-2 text-[10px] text-ink-soft">
                      {pinnedRow ? (
                        <span
                          data-testid="live-board-pinned-badge"
                          className="rounded-full border border-accent/40 bg-accent/10 px-1.5 py-0.5 text-accent"
                        >
                          Pinned
                        </span>
                      ) : null}
                      <Help text="Open this event in a side drawer with its full data, status, and family link.">
                        <button
                          type="button"
                          onClick={() => openEvent(e)}
                          data-testid={`live-board-details-${i}`}
                          className="underline decoration-line hover:text-ink"
                        >
                          Details
                        </button>
                      </Help>
                      <Help text="Pin keeps this event at the top of the list, even when filters change. Pinned events stay in this browser view.">
                        <button
                          type="button"
                          onClick={() => togglePin(e)}
                          aria-pressed={pinnedRow}
                          data-testid={`live-board-pin-${i}`}
                          className="rounded border border-line px-1.5 py-0.5 hover:bg-ink/5"
                        >
                          {pinnedRow ? "Unpin" : "Pin"}
                        </button>
                      </Help>
                    </div>
                  </li>
                );
              })}
            </ul>
          </>
        ) : null}
      </div>
      {focusedEvent ? (
        <EventDetailDrawer
          event={focusedEvent}
          familyLabel={familyLabel(focusedEvent.family)}
          summary={summarizeEvent(focusedEvent.raw)}
          details={eventDetails(focusedEvent.raw)}
          status={eventStatus(focusedEvent) || undefined}
          route={familyRoute(focusedEvent.family)}
          pinned={isEventPinned(pinned, focusedEvent)}
          onTogglePin={() => togglePin(focusedEvent)}
          onClose={closeEvent}
        />
      ) : null}
    </div>
  );
}
