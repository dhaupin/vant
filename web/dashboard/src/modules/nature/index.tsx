import { useEffect, useMemo, useState } from "react";
import { ApiError, exec } from "../../api";
import { NotConnected, useDoorOpen, useOperatorSeat, useToolsQuery } from "../../frame/conn";
import { useEvents, type BoardEvent } from "../../frame/events";
import { EmptyState, PanelSkeleton } from "../../frame/ui";
import { actionErrorText, actionFailure, actionResult, type ActionResult } from "../../lib/action-result";
import { Help } from "../../frame/Tooltip";
import { FieldLabel } from "../../frame/FieldLabel";

/**
 * Module: nature (flywheel console).
 *
 * Reads the pod's real nature, leisure, tempo, and consciousness modules
 * through the door. The manual flick and auto-pursuit card send typed
 * requests; they never flip config or pretend an env value changed.
 */

export const NATURE_FAMILIES = [
  "leisure",
  "tempo",
  "consciousness",
  "dream",
  "nature",
] as const;

const FAMILY_LABELS: Record<string, string> = {
  leisure: "Leisure",
  tempo: "Tempo",
  consciousness: "Consciousness",
  dream: "Dreams",
  nature: "Nature",
};

const SUMMARY_FIELDS = [
  "want",
  "label",
  "state",
  "from",
  "to",
  "budget",
  "remaining",
  "slicesFired",
  "slicesTotal",
  "momentum",
  "threshold",
  "lastSpark",
  "sessions",
  "totalChaos",
  "note",
  "reason",
  "duration",
  "sliceMs",
  "line",
  "kind",
  "id",
];

const FIELD_LABELS: Record<string, string> = {
  slicesFired: "slices fired",
  slicesTotal: "slices",
  lastSpark: "last spark",
  totalChaos: "total chaos",
  sliceMs: "slice",
};

export function natureFamilyLabel(family: string): string {
  // Pod-supplied family names must not resolve Object.prototype lookups.
  return Object.prototype.hasOwnProperty.call(FAMILY_LABELS, family)
    ? FAMILY_LABELS[family]
    : family;
}

/** Newest first, only the nature families, capped to a readable list. */
export function filterNatureEvents(ring: BoardEvent[], limit = 20): BoardEvent[] {
  const wanted = new Set<string>(NATURE_FAMILIES);
  return ring.filter((event) => wanted.has(event.family)).slice(-limit).reverse();
}

/** One plain line for a nature event, without hiding the raw answer. */
export function summarizeNatureEvent(raw: unknown): string {
  if (raw && typeof raw === "object") {
    const record = raw as Record<string, unknown>;
    const tapType = typeof record.tapType === "string" ? record.tapType : "";
    const parts: string[] = [];
    for (const key of SUMMARY_FIELDS) {
      const value = record[key];
      const label = FIELD_LABELS[key] ?? key;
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
    return "New nature event";
  }
  if (typeof raw === "string" && raw.trim()) return raw.trim();
  return "New nature event";
}

/** Pretty raw answer for the fold; never throws on odd payloads. */
export function natureEventDetails(raw: unknown): string {
  try {
    const text = JSON.stringify(raw, null, 2);
    return text === undefined ? String(raw) : text;
  } catch {
    return String(raw);
  }
}

/* --------------------------------------------------------------- parsers */

export interface NatureStatus {
  momentum: number | null;
  threshold: number | null;
  decay: number | null;
  tickInterval: number | null;
  charged: boolean;
  ready: boolean;
  running: boolean;
  lastSpark: number | null;
  sessions: number | null;
  totalChaos: number | null;
  cosmic: boolean;
  live: boolean;
}

export interface LeisureWant {
  id: string | null;
  want: string;
  note: string | null;
  pursuedCount: number;
  lastPursued: number | null;
}

export interface LeisureHistory {
  ts: number | null;
  want: string;
  note: string | null;
}

export interface LeisureStatus {
  brain: string | null;
  open: number;
  pursuedTotal: number;
  suggestion: string | null;
  wants: LeisureWant[];
  recentHistory: LeisureHistory[];
}

export interface TempoBudget {
  id: string | null;
  label: string | null;
  state: string | null;
  start: number | null;
  end: number | null;
  sliceMs: number | null;
  slicesTotal: number | null;
  slicesFired: number;
  remaining: number | null;
  receipts: number;
}

export interface TempoStatus {
  now: number | null;
  active: TempoBudget | null;
  budgets: TempoBudget[];
}

export interface TempoReceipt {
  ts: number | null;
  budget: string | null;
  kind: string | null;
  line: string;
}

export interface ConsciousnessStatus {
  name: string | null;
  type: string | null;
  purpose: string | null;
  state: string | null;
  focus: string | null;
  values: string[];
  activeIntentions: number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function numOrNull(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function strOrNull(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

export function parseNatureStatus(raw: unknown): NatureStatus | null {
  if (!isRecord(raw) || raw.momentum === undefined) return null;
  const momentum = numOrNull(raw.momentum);
  if (momentum === null) return null;
  return {
    momentum,
    threshold: numOrNull(raw.threshold),
    decay: numOrNull(raw.decay),
    tickInterval: numOrNull(raw.tickInterval),
    charged: raw.charged === true,
    ready: raw.ready === true,
    running: raw.running === true,
    lastSpark: numOrNull(raw.lastSpark),
    sessions: numOrNull(raw.sessions),
    totalChaos: numOrNull(raw.totalChaos),
    cosmic: raw.cosmic === true,
    live: raw.live === true,
  };
}

export function parseLeisureStatus(raw: unknown): LeisureStatus | null {
  if (!isRecord(raw) || !Array.isArray(raw.wants)) return null;
  const wants: LeisureWant[] = [];
  for (const item of raw.wants) {
    if (!isRecord(item)) continue;
    const want = strOrNull(item.want);
    if (!want) continue;
    wants.push({
      id: strOrNull(item.id),
      want,
      note: strOrNull(item.note),
      pursuedCount: numOrNull(item.pursuedCount) ?? 0,
      lastPursued: numOrNull(item.lastPursued),
    });
  }
  const history: LeisureHistory[] = [];
  if (Array.isArray(raw.recentHistory)) {
    for (const item of raw.recentHistory) {
      if (!isRecord(item)) continue;
      const want = strOrNull(item.want);
      if (!want) continue;
      history.push({ ts: numOrNull(item.ts), want, note: strOrNull(item.note) });
    }
  }
  const suggestion = isRecord(raw.suggestion) ? strOrNull(raw.suggestion.want) : null;
  return {
    brain: strOrNull(raw.brain),
    open: numOrNull(raw.open) ?? wants.length,
    pursuedTotal: numOrNull(raw.pursuedTotal) ?? 0,
    suggestion,
    wants,
    recentHistory: history,
  };
}

function parseTempoBudget(raw: unknown): TempoBudget | null {
  if (!isRecord(raw)) return null;
  const id = strOrNull(raw.id);
  if (!id) return null;
  return {
    id,
    label: strOrNull(raw.label),
    state: strOrNull(raw.state),
    start: numOrNull(raw.start),
    end: numOrNull(raw.end),
    sliceMs: numOrNull(raw.sliceMs),
    slicesTotal: numOrNull(raw.slicesTotal),
    slicesFired: numOrNull(raw.slicesFired) ?? 0,
    remaining: numOrNull(raw.remaining),
    receipts: numOrNull(raw.receipts) ?? 0,
  };
}

export function parseTempoStatus(raw: unknown): TempoStatus | null {
  if (!isRecord(raw) || !Array.isArray(raw.budgets)) return null;
  const budgets: TempoBudget[] = [];
  for (const item of raw.budgets) {
    const parsed = parseTempoBudget(item);
    if (parsed) budgets.push(parsed);
  }
  return {
    now: numOrNull(raw.now),
    active: parseTempoBudget(raw.active),
    budgets,
  };
}

export function parseTempoReceipts(raw: unknown): TempoReceipt[] | null {
  const rows = Array.isArray(raw)
    ? raw
    : isRecord(raw) && Array.isArray(raw.receipts)
      ? raw.receipts
      : null;
  if (!rows) return null;
  const out: TempoReceipt[] = [];
  for (const item of rows) {
    if (!isRecord(item)) continue;
    const kind = strOrNull(item.kind);
    const want = strOrNull(item.want);
    const learned = strOrNull(item.learned);
    const error = strOrNull(item.error);
    let line = strOrNull(item.line) ?? "";
    if (!line && want) {
      line = `pace: [${want}] ${
        item.ok === false
          ? `misfired: ${error || "step failed"}`
          : `learned: ${learned || "(nothing new)"}`
      }`;
    }
    out.push({
      ts: numOrNull(item.ts),
      budget: strOrNull(item.budget),
      kind,
      line: line || kind || "receipt",
    });
  }
  return out;
}

export function parseConsciousnessStatus(raw: unknown): ConsciousnessStatus | null {
  if (!isRecord(raw)) return null;
  const identity = isRecord(raw.identity) ? raw.identity : {};
  const awareness = isRecord(raw.awareness) ? raw.awareness : {};
  const doing = isRecord(raw.doing) ? raw.doing : {};
  return {
    name: strOrNull(identity.name),
    type: strOrNull(identity.type),
    purpose: strOrNull(identity.purpose),
    state: strOrNull(awareness.state) ?? strOrNull(doing.state),
    focus: strOrNull(awareness.focus) ?? strOrNull(doing.focus),
    values: Array.isArray(raw.values)
      ? raw.values.filter((v): v is string => typeof v === "string" && v.trim().length > 0)
      : [],
    activeIntentions: numOrNull(raw.activeIntentions) ?? 0,
  };
}

function failureMessage(raw: unknown): string | null {
  const failure = actionFailure(raw);
  if (!failure) return null;
  return `refused — ${failure.code ? `${failure.code}: ` : ""}${failure.message}`;
}

function formatTime(ms: number | null | undefined): string {
  if (typeof ms !== "number" || !Number.isFinite(ms) || ms <= 0) return "not reported";
  try {
    return new Date(ms).toISOString();
  } catch {
    return "not reported";
  }
}

function formatDuration(ms: number | null | undefined): string {
  if (typeof ms !== "number" || !Number.isFinite(ms)) return "not reported";
  if (ms < 1000) return `${Math.max(0, Math.round(ms))} ms`;
  const sec = Math.floor(ms / 1000);
  if (sec < 60) return `${sec} s`;
  const min = Math.floor(sec / 60);
  return `${min} min ${sec % 60} s`;
}

type ReadState<T> =
  | { s: "loading" }
  | { s: "absent" }
  | { s: "ok"; data: T }
  | { s: "down"; message: string };

type Probe<T> = { ok: true; data: T } | { ok: false; message: string };

async function readTool<T>(
  tool: string,
  args: Record<string, unknown>,
  parse: (raw: unknown) => T | null,
  badShape: string,
): Promise<Probe<T>> {
  try {
    const raw = (await exec(tool, args)) as unknown;
    const refused = failureMessage(raw);
    if (refused) return { ok: false, message: refused };
    const parsed = parse(raw);
    if (parsed === null) return { ok: false, message: badShape };
    return { ok: true, data: parsed };
  } catch (err) {
    return { ok: false, message: actionErrorText(err) };
  }
}

function Intro() {
  return (
    <>
      <h1 className="text-lg font-semibold">
        <Help text="Shows the pod's flywheel, leisure wants, tempo budgets, and consciousness state, with operator actions for flicking or requesting auto-pursuit.">Nature</Help>
      </h1>
      <p className="mt-1 text-sm text-ink-soft">
        See the pod&apos;s flywheel, free-time wants, tempo windows, and
        consciousness state. The manual flick and auto-pursuit card send typed
        requests; they never flip config.
      </p>
    </>
  );
}

function ReadProblem({ message }: { message: string }) {
  return (
    <p role="alert" className="mt-2 break-words rounded border border-err/40 bg-err/5 px-3 py-2 text-xs text-err">
      {message}
    </p>
  );
}

function NatureCard({
  state,
  onRefresh,
}: {
  state: ReadState<NatureStatus>;
  onRefresh: () => void;
}) {
  return (
    <section className="rounded-lg border border-line bg-surface p-4 text-sm" data-testid="nature-flywheel">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div>
          <h2 className="text-sm font-semibold">
            <Help text="The pod's entropy flywheel: momentum builds toward the threshold and a spark fires when it is ready.">Flywheel</Help>
          </h2>
          <p className="mt-1 text-xs text-ink-soft">Momentum, threshold, clock, and last spark.</p>
        </div>
        <Help text="Reads the nature, leisure, tempo, and consciousness status cards again from the pod.">
          <button
            type="button"
            onClick={onRefresh}
            className="rounded border border-line px-2 py-1 text-xs text-ink-soft hover:bg-ink/5 hover:text-ink"
          >
            Refresh
          </button>
        </Help>
      </div>
      {state.s === "loading" ? <PanelSkeleton rows={2} /> : null}
      {state.s === "absent" ? (
        <p className="mt-2 text-xs text-ink-soft">This pod does not offer nature_status.</p>
      ) : null}
      {state.s === "down" ? <ReadProblem message={state.message} /> : null}
      {state.s === "ok" ? (
        <dl className="mt-3 grid gap-x-4 gap-y-2 text-xs sm:grid-cols-2 lg:grid-cols-3">
          <div>
            <dt className="text-[10px] uppercase tracking-wider text-ink-soft">
              <Help text="Current momentum compared with the threshold that triggers a spark. Charged means the flywheel has enough to fire.">Momentum</Help>
            </dt>
            <dd className="mt-0.5 font-mono">
              {state.data.momentum} / {state.data.threshold ?? "?"}
              {state.data.charged ? " (charged)" : ""}
            </dd>
          </div>
          <div>
            <dt className="text-[10px] uppercase tracking-wider text-ink-soft">
              <Help text="Whether the flywheel tick timer is running, and how often it ticks.">Clock</Help>
            </dt>
            <dd className="mt-0.5 font-mono">
              {state.data.running ? "running" : "idle"}
              {state.data.tickInterval !== null ? ` · ${formatDuration(state.data.tickInterval)}` : ""}
            </dd>
          </div>
          <div>
            <dt className="text-[10px] uppercase tracking-wider text-ink-soft">
              <Help text="How much momentum the flywheel loses on each tick when it does not fire.">Decay</Help>
            </dt>
            <dd className="mt-0.5 font-mono">{state.data.decay ?? "not reported"}</dd>
          </div>
          <div>
            <dt className="text-[10px] uppercase tracking-wider text-ink-soft">
              <Help text="Yes when the pod reports the flywheel is ready to fire now.">Ready</Help>
            </dt>
            <dd className="mt-0.5">{state.data.ready ? "Yes" : "No"}</dd>
          </div>
          <div>
            <dt className="text-[10px] uppercase tracking-wider text-ink-soft">
              <Help text="The time the pod last fired a spark from the flywheel.">Last spark</Help>
            </dt>
            <dd className="mt-0.5 font-mono">{formatTime(state.data.lastSpark)}</dd>
          </div>
          <div>
            <dt className="text-[10px] uppercase tracking-wider text-ink-soft">
              <Help text="Number of flywheel sessions followed by the total chaos counted across them.">Sessions / chaos</Help>
            </dt>
            <dd className="mt-0.5 font-mono">
              {state.data.sessions ?? 0} / {state.data.totalChaos ?? 0}
            </dd>
          </div>
          <div>
            <dt className="text-[10px] uppercase tracking-wider text-ink-soft">
              <Help text="Whether the cosmic entropy source is turned on for this pod.">Cosmic entropy</Help>
            </dt>
            <dd className="mt-0.5">{state.data.cosmic ? "On" : "Off"}</dd>
          </div>
          <div>
            <dt className="text-[10px] uppercase tracking-wider text-ink-soft">
              <Help text="Live process means the running pod answered. Persisted brain state means the value came from stored state.">Source</Help>
            </dt>
            <dd className="mt-0.5">{state.data.live ? "Live process" : "Persisted brain state"}</dd>
          </div>
        </dl>
      ) : null}
    </section>
  );
}

function LeisureCard({ state }: { state: ReadState<LeisureStatus> }) {
  return (
    <section className="rounded-lg border border-line bg-surface p-4 text-sm" data-testid="nature-leisure">
      <h2 className="text-sm font-semibold">
        <Help text="The persistent free-time want list. Each item shows how often it was pursued and when it was last pursued.">Leisure wants</Help>
      </h2>
      <p className="mt-1 text-xs text-ink-soft">The persistent want-list and recent pursuits.</p>
      {state.s === "loading" ? <PanelSkeleton rows={2} /> : null}
      {state.s === "absent" ? (
        <p className="mt-2 text-xs text-ink-soft">This pod does not offer leisure_status.</p>
      ) : null}
      {state.s === "down" ? <ReadProblem message={state.message} /> : null}
      {state.s === "ok" ? (
        <>
          <p className="mt-2 text-xs text-ink-soft">
            {state.data.open} open · {state.data.pursuedTotal} pursuits
            {state.data.brain ? ` · brain ${state.data.brain}` : ""}
          </p>
          {state.data.suggestion ? (
            <p className="mt-2 text-xs">
              <Help text="The pod's own suggestion for what to pursue next from the want list.">Suggestion:</Help>{" "}
              <span className="font-medium">{state.data.suggestion}</span>
            </p>
          ) : null}
          {state.data.wants.length > 0 ? (
            <ul className="mt-2 space-y-1.5 text-xs">
              {state.data.wants.map((want, index) => (
                <li key={want.id ?? index} className="rounded border border-line bg-paper px-3 py-1.5">
                  <span className="break-words">{want.want}</span>
                  <span className="ml-2 font-mono text-[10px] text-ink-soft">
                    {want.pursuedCount} pursued
                    {want.lastPursued ? ` · last ${formatTime(want.lastPursued)}` : ""}
                  </span>
                </li>
              ))}
            </ul>
          ) : (
            <p className="mt-2 text-xs text-ink-soft">The want-list is empty.</p>
          )}
        </>
      ) : null}
    </section>
  );
}

function TempoCard({
  state,
  receipts,
}: {
  state: ReadState<TempoStatus>;
  receipts: ReadState<TempoReceipt[]>;
}) {
  return (
    <section className="rounded-lg border border-line bg-surface p-4 text-sm" data-testid="nature-tempo">
      <h2 className="text-sm font-semibold">
        <Help text="Wall-clock budgets that spread attention across slices of time, with the active budget and each budget's slice and receipt counts.">Tempo windows</Help>
      </h2>
      <p className="mt-1 text-xs text-ink-soft">Wall-clock budgets and their slice receipts.</p>
      {state.s === "loading" ? <PanelSkeleton rows={2} /> : null}
      {state.s === "absent" ? (
        <p className="mt-2 text-xs text-ink-soft">This pod does not offer tempo_status.</p>
      ) : null}
      {state.s === "down" ? <ReadProblem message={state.message} /> : null}
      {state.s === "ok" ? (
        <>
          {state.data.active ? (
            <p className="mt-2 text-xs">
              Active: <span className="font-medium">{state.data.active.label ?? state.data.active.id}</span>{" "}
              <span className="font-mono text-ink-soft">
                {state.data.active.slicesFired}/{state.data.active.slicesTotal ?? "?"} slices ·{" "}
                {formatDuration(state.data.active.remaining)} left
              </span>
            </p>
          ) : (
            <p className="mt-2 text-xs text-ink-soft">No active tempo budget.</p>
          )}
          {state.data.budgets.length > 0 ? (
            <ul className="mt-2 space-y-1.5 text-xs">
              {state.data.budgets.map((budget, index) => (
                <li key={budget.id ?? index} className="rounded border border-line bg-paper px-3 py-1.5">
                  <span className="font-mono">{budget.id}</span>
                  <span className="ml-2">{budget.label ?? "unlabeled"}</span>
                  <span className="ml-2 font-mono text-[10px] text-ink-soft">
                    {budget.state ?? "unknown"} · {budget.slicesFired}/{budget.slicesTotal ?? "?"} slices ·{" "}
                    {budget.receipts} receipts
                  </span>
                </li>
              ))}
            </ul>
          ) : (
            <p className="mt-2 text-xs text-ink-soft">No tempo budgets recorded yet.</p>
          )}
        </>
      ) : null}

      <h3 className="mt-4 text-xs font-semibold">
        <Help text="Newest tempo slice results first. Each receipt names the budget and whether the slice learned something or misfired.">Tempo receipts</Help>
      </h3>
      {receipts.s === "loading" ? <p className="mt-1 text-xs text-ink-soft">Loading receipts…</p> : null}
      {receipts.s === "absent" ? (
        <p className="mt-1 text-xs text-ink-soft">This pod does not offer tempo_receipts.</p>
      ) : null}
      {receipts.s === "down" ? <ReadProblem message={receipts.message} /> : null}
      {receipts.s === "ok" ? (
        receipts.data.length > 0 ? (
          <ul className="mt-2 space-y-1 text-xs">
            {receipts.data.slice().reverse().map((receipt, index) => (
              <li key={`${receipt.ts ?? "x"}-${index}`} className="break-words">
                <span className="font-mono text-[10px] text-ink-soft">{formatTime(receipt.ts)}</span>{" "}
                {receipt.line}
                {receipt.budget ? (
                  <span className="ml-1 font-mono text-[10px] text-ink-soft">({receipt.budget})</span>
                ) : null}
              </li>
            ))}
          </ul>
        ) : (
          <p className="mt-1 text-xs text-ink-soft">No tempo receipts yet.</p>
        )
      ) : null}
    </section>
  );
}

function ConsciousnessCard({ state }: { state: ReadState<ConsciousnessStatus> }) {
  return (
    <section className="rounded-lg border border-line bg-surface p-4 text-sm" data-testid="nature-consciousness">
      <h2 className="text-sm font-semibold">
        <Help text="The pod's identity, awareness state, current focus, active intentions, and values.">Consciousness</Help>
      </h2>
      <p className="mt-1 text-xs text-ink-soft">Identity, awareness, focus, and values.</p>
      {state.s === "loading" ? <PanelSkeleton rows={2} /> : null}
      {state.s === "absent" ? (
        <p className="mt-2 text-xs text-ink-soft">This pod does not offer consciousness_status.</p>
      ) : null}
      {state.s === "down" ? <ReadProblem message={state.message} /> : null}
      {state.s === "ok" ? (
        <dl className="mt-3 grid gap-x-4 gap-y-2 text-xs sm:grid-cols-2">
          <div>
            <dt className="text-[10px] uppercase tracking-wider text-ink-soft">
              <Help text="The name and type the pod reports for its own identity.">Identity</Help>
            </dt>
            <dd className="mt-0.5">
              {state.data.name ?? "not reported"}
              {state.data.type ? ` · ${state.data.type}` : ""}
            </dd>
          </div>
          <div>
            <dt className="text-[10px] uppercase tracking-wider text-ink-soft">
              <Help text="The reported awareness state and what the pod is focused on now.">Awareness</Help>
            </dt>
            <dd className="mt-0.5">
              {state.data.state ?? "not reported"}
              {state.data.focus ? ` · focus: ${state.data.focus}` : " · no focus"}
            </dd>
          </div>
          <div>
            <dt className="text-[10px] uppercase tracking-wider text-ink-soft">
              <Help text="How many intentions the pod currently holds as active.">Active intentions</Help>
            </dt>
            <dd className="mt-0.5 font-mono">{state.data.activeIntentions}</dd>
          </div>
          <div>
            <dt className="text-[10px] uppercase tracking-wider text-ink-soft">
              <Help text="The values list the pod reports for its identity, or not reported when it sends none.">Values</Help>
            </dt>
            <dd className="mt-0.5">{state.data.values.length ? state.data.values.join(", ") : "not reported"}</dd>
          </div>
        </dl>
      ) : null}
    </section>
  );
}

function NatureActions({
  canFlick,
  canAuto,
  onChanged,
}: {
  canFlick: boolean;
  canAuto: boolean;
  onChanged: () => void;
}) {
  const [amount, setAmount] = useState("1");
  const [flickConfirm, setFlickConfirm] = useState(false);
  const [autoConfirm, setAutoConfirm] = useState(false);
  const [busy, setBusy] = useState<"flick" | "auto" | null>(null);
  const [flickOut, setFlickOut] = useState<ActionResult | null>(null);
  const [autoOut, setAutoOut] = useState<ActionResult | null>(null);

  if (!canFlick && !canAuto) {
    return (
      <section
        className="rounded-lg border border-line bg-surface p-4 text-sm"
        data-testid="nature-actions-gate"
      >
        <p className="font-medium">Nature controls need an operator seat</p>
        <p className="mt-1 text-ink-soft">
          The status cards stay readable. Sign in with an admin account and bind
          an operator seat in Settings to flick the flywheel or request auto-pursuit.
        </p>
      </section>
    );
  }

  const runFlick = async () => {
    const n = Number(amount);
    if (!Number.isFinite(n) || n < 0.1 || n > 1000) {
      setFlickOut({ text: "Amount must be a number between 0.1 and 1000.", bad: true });
      setFlickConfirm(false);
      return;
    }
    if (!flickConfirm) {
      setFlickConfirm(true);
      setFlickOut(null);
      return;
    }
    setBusy("flick");
    setFlickOut(null);
    try {
      const raw = (await exec("nature_flick", { amount: n })) as unknown;
      const result = actionResult(raw, { emptyText: "The flywheel accepted the flick." });
      setFlickOut(result);
      if (!result.bad) onChanged();
    } catch (err) {
      setFlickOut({ text: actionErrorText(err), bad: true });
    } finally {
      setBusy(null);
      setFlickConfirm(false);
    }
  };

  const runAuto = async () => {
    if (!autoConfirm) {
      setAutoConfirm(true);
      setAutoOut(null);
      return;
    }
    setBusy("auto");
    setAutoOut(null);
    try {
      const raw = (await exec("leisure_autoPursue", {})) as unknown;
      const result = actionResult(raw, { emptyText: "The leisure gate accepted the request." });
      setAutoOut(result);
      if (!result.bad) onChanged();
    } catch (err) {
      setAutoOut({ text: actionErrorText(err), bad: true });
    } finally {
      setBusy(null);
      setAutoConfirm(false);
    }
  };

  return (
    <section
      className="rounded-lg border border-line bg-surface p-4 text-sm"
      data-testid="nature-actions"
    >
      <h2 className="text-sm font-semibold">
        <Help text="Operator-only actions sent to the pod: flick the flywheel or request auto-pursuit. Each asks for review before sending.">Nature actions</Help>
      </h2>
      <p className="mt-1 text-xs text-ink-soft">
        Each action is a typed request to the pod. Nothing flips an environment
        value or config key from this page.
      </p>

      {canFlick ? (
        <div className="mt-4 rounded-md border border-line bg-paper p-3" data-testid="nature-flick">
          <h3 className="text-xs font-semibold">
            <Help text="Sends nature_flick with a chaos amount. Valid amounts are 0.1 to 1000 and change the real flywheel momentum.">Manual flywheel flick</Help>
          </h3>
          <p className="mt-1 text-xs text-ink-soft">
            Add chaos to the real flywheel. This changes momentum and may charge
            the engine.
          </p>
          <FieldLabel
            className="mt-2 block text-xs text-ink-soft"
            label={<>Chaos amount</>}
            help="How much chaos to add to the flywheel, from 0.1 to 1000. The pod validates the value again."
          >
            <input
              type="number"
              min={0.1}
              max={1000}
              step={0.1}
              value={amount}
              onChange={(event) => {
                setAmount(event.target.value);
                setFlickConfirm(false);
              }}
              className="mt-1 w-32 rounded border border-line bg-surface px-2 py-1.5 font-mono text-xs"
            />
          </FieldLabel>
          <Help text="First click reviews the flick. Second click sends it to the pod. Changing the amount resets the review.">
            <button
              type="button"
              onClick={() => void runFlick()}
              disabled={busy !== null}
              className="mt-3 rounded bg-accent px-3 py-1.5 text-xs font-medium text-paper hover:bg-accent-deep disabled:opacity-50"
            >
              {busy === "flick" ? "Flicking…" : flickConfirm ? "Confirm flick" : "Review flick"}
            </button>
          </Help>
          {flickOut ? (
            <pre
              role={flickOut.bad ? "alert" : "status"}
              aria-live="polite"
              className={`mt-2 overflow-auto whitespace-pre-wrap break-words rounded border px-3 py-2 font-mono text-xs ${flickOut.bad ? "border-err/40 text-err" : "border-line"}`}
            >
              {flickOut.text}
            </pre>
          ) : null}
        </div>
      ) : null}

      {canAuto ? (
        <div className="mt-4 rounded-md border border-line bg-paper p-3" data-testid="nature-auto-pursue">
          <h3 className="text-xs font-semibold">
            <Help text="Calls leisure_autoPursue to ask whether the pod's leisure autonomy gate will run. The gate must already be enabled on the pod host.">Request auto-pursuit</Help>
          </h3>
          <p className="mt-1 text-xs text-ink-soft">
            Ask the leisure kernel to run its auto-pursuit gate. The gate is OFF
            by default and needs explicit config on the pod host:
          </p>
          <p className="mt-1 font-mono text-[11px] text-ink-soft">
            vant config set leisure.autoPursue true
          </p>
          <p className="mt-1 text-xs text-ink-soft">
            This request reports the gate&apos;s answer. It never turns the gate
            on by itself.
          </p>
          <Help text="First click reviews the request. Second click sends it to the pod. It reports the gate's answer and never turns the gate on.">
            <button
              type="button"
              onClick={() => void runAuto()}
              disabled={busy !== null}
              className="mt-3 rounded border border-line px-3 py-1.5 text-xs font-medium hover:bg-ink/5 disabled:opacity-50"
            >
              {busy === "auto" ? "Requesting…" : autoConfirm ? "Confirm request" : "Review request"}
            </button>
          </Help>
          {autoOut ? (
            <pre
              role={autoOut.bad ? "alert" : "status"}
              aria-live="polite"
              className={`mt-2 overflow-auto whitespace-pre-wrap break-words rounded border px-3 py-2 font-mono text-xs ${autoOut.bad ? "border-err/40 text-err" : "border-line"}`}
            >
              {autoOut.text}
            </pre>
          ) : null}
        </div>
      ) : null}
    </section>
  );
}

export default function Nature() {
  const open = useDoorOpen();
  const operatorSeat = useOperatorSeat();
  const toolsQ = useToolsQuery();
  const fan = useEvents();
  const events = useMemo(() => filterNatureEvents(fan.ring), [fan.ring]);
  const [attempt, setAttempt] = useState(0);
  const [nature, setNature] = useState<ReadState<NatureStatus>>({ s: "loading" });
  const [leisure, setLeisure] = useState<ReadState<LeisureStatus>>({ s: "loading" });
  const [tempo, setTempo] = useState<ReadState<TempoStatus>>({ s: "loading" });
  const [receipts, setReceipts] = useState<ReadState<TempoReceipt[]>>({ s: "loading" });
  const [consciousness, setConsciousness] = useState<ReadState<ConsciousnessStatus>>({ s: "loading" });

  const names = new Set(
    toolsQ.isSuccess
      ? (toolsQ.data?.tools ?? [])
          .filter((tool) => tool.allowed !== false && (operatorSeat || tool.guestClass === "read"))
          .map((tool) => tool.name)
      : [],
  );
  const canNature = names.has("nature_status");
  const canLeisure = names.has("leisure_status");
  const canTempo = names.has("tempo_status");
  const canReceipts = names.has("tempo_receipts");
  const canConsciousness = names.has("consciousness_status");
  const canFlick = operatorSeat && names.has("nature_flick");
  const canAuto = operatorSeat && names.has("leisure_autoPursue");

  useEffect(() => {
    if (!open || !toolsQ.isSuccess) return;
    let alive = true;
    const load = async <T,>(
      enabled: boolean,
      setter: (state: ReadState<T>) => void,
      tool: string,
      args: Record<string, unknown>,
      parse: (raw: unknown) => T | null,
      badShape: string,
    ) => {
      if (!enabled) {
        if (alive) setter({ s: "absent" });
        return;
      }
      if (alive) setter({ s: "loading" });
      const result = await readTool(tool, args, parse, badShape);
      if (!alive) return;
      setter(result.ok ? { s: "ok", data: result.data } : { s: "down", message: result.message });
    };
    void Promise.all([
      load(canNature, setNature, "nature_status", {}, parseNatureStatus, "The pod sent a flywheel status this page could not read."),
      load(canLeisure, setLeisure, "leisure_status", {}, parseLeisureStatus, "The pod sent a leisure summary this page could not read."),
      load(canTempo, setTempo, "tempo_status", {}, parseTempoStatus, "The pod sent a tempo summary this page could not read."),
      load(canReceipts, setReceipts, "tempo_receipts", { limit: 20 }, parseTempoReceipts, "The pod sent tempo receipts this page could not read."),
      load(canConsciousness, setConsciousness, "consciousness_status", {}, parseConsciousnessStatus, "The pod sent a consciousness summary this page could not read."),
    ]);
    return () => {
      alive = false;
    };
  }, [
    attempt,
    open,
    toolsQ.isSuccess,
    canNature,
    canLeisure,
    canTempo,
    canReceipts,
    canConsciousness,
  ]);

  if (!open) {
    return (
      <div>
        <Intro />
        <div className="mt-4">
          <NotConnected why="No account is signed in yet. Sign in to see nature activity." />
        </div>
      </div>
    );
  }

  const refresh = () => setAttempt((n) => n + 1);

  return (
    <div>
      <Intro />

      {toolsQ.isError ? (
        <div className="mt-4">
          {(() => {
            const error = toolsQ.error as ApiError;
            return error.kind === "network" ? (
              <NotConnected why="The dashboard cannot reach the pod, so nature status cannot load." />
            ) : (
              <ReadProblem message={actionErrorText(error)} />
            );
          })()}
        </div>
      ) : null}

      {toolsQ.isSuccess ? (
        <>
          <div className="mt-4 grid gap-4 lg:grid-cols-2">
            <NatureCard state={nature} onRefresh={refresh} />
            <LeisureCard state={leisure} />
            <TempoCard state={tempo} receipts={receipts} />
            <ConsciousnessCard state={consciousness} />
          </div>

          <div className="mt-4">
            <NatureActions canFlick={canFlick} canAuto={canAuto} onChanged={refresh} />
          </div>
        </>
      ) : null}

      {toolsQ.isPending ? (
        <div className="mt-4">
          <PanelSkeleton rows={3} />
        </div>
      ) : null}

      <section className="mt-6" data-testid="nature-activity">
        <h2 className="text-sm font-semibold">
          <Help text="Events the pod itself emits from leisure, tempo, consciousness, dreams, and nature families, newest first. CLI commands and other processes do not appear here. Each row opens the raw event data.">Recent nature activity</Help>
        </h2>
        <p className="mt-1 text-xs text-ink-soft">
          Events the pod itself emits from leisure, tempo, consciousness, dreams,
          and nature. Newest first. CLI commands and other processes do not
          appear here.
        </p>

        {fan.status === "live" && events.length === 0 ? (
          <div className="mt-3">
            <EmptyState
              title="Connected. No nature activity yet"
              detail={
                <p className="mt-1 text-ink-soft">
                  The stream is open. Nature events appear here when the pod
                  emits them.
                </p>
              }
            />
          </div>
        ) : null}

        {fan.status !== "live" ? (
          <div className="mt-3">
            <EmptyState
              title={
                fan.status === "down"
                  ? "Stream stopped"
                  : fan.status === "connecting"
                    ? "Connecting"
                    : "Not connected"
              }
              detail={
                <p className="mt-1 text-ink-soft">
                  {fan.status === "down"
                    ? "The event stream stopped. Open Status to check the connection."
                    : fan.status === "connecting"
                      ? "Connecting to the pod event stream…"
                      : "Sign in or connect a pod seat in Settings to see nature activity."}
                </p>
              }
            />
          </div>
        ) : null}

        {events.length > 0 ? (
          <ul className="mt-3 space-y-1.5">
            {events.map((event, index) => (
              <li
                key={`${event.at}-${index}`}
                className="rounded-md border border-line bg-surface px-3 py-2 text-xs"
              >
                <div className="flex flex-wrap items-baseline gap-x-2 gap-y-1">
                  <span className="shrink-0 font-mono text-accent">
                    {natureFamilyLabel(event.family)}
                  </span>
                  <span className="min-w-0 flex-1 break-words text-ink-soft">
                    {summarizeNatureEvent(event.raw)}
                  </span>
                  <span className="ml-auto shrink-0 font-mono text-[10px] text-ink-soft">
                    {new Date(event.at).toLocaleTimeString()}
                  </span>
                </div>
                <details className="mt-1 text-[10px] text-ink-soft">
                  <summary className="cursor-pointer">
                    <Help text="Shows the full event payload as JSON.">Details</Help>
                  </summary>
                  <pre className="mt-1 overflow-x-auto whitespace-pre-wrap break-words rounded bg-paper p-2 font-mono text-[10px]">
                    {natureEventDetails(event.raw)}
                  </pre>
                </details>
              </li>
            ))}
          </ul>
        ) : null}
      </section>

      <section className="mt-6" data-testid="nature-controls">
        <h2 className="text-sm font-semibold">
          <Help text="Copy-ready CLI commands for changing these settings on the pod host. This page does not run them.">Pod host commands</Help>
        </h2>
        <p className="mt-1 text-xs text-ink-soft">
          These settings stay on the pod host. This page does not run them.
        </p>

        <div className="mt-3 grid gap-3 sm:grid-cols-2">
          <div className="rounded-lg border border-line bg-surface p-3 text-sm">
            <h3 className="font-medium">Nature</h3>
            <p className="mt-1 text-xs text-ink-soft">
              Flywheel momentum, threshold, decay, and cosmic entropy.
            </p>
            <ul className="mt-2 space-y-1 font-mono text-[11px] text-ink-soft">
              <li>vant nature status</li>
              <li>vant nature config</li>
              <li>vant config set nature.threshold 100</li>
              <li>vant config set nature.decay 0.5</li>
              <li>vant config set nature.tickIntervalMs 60000</li>
              <li>vant config set entropy.cosmic true</li>
            </ul>
          </div>

          <div className="rounded-lg border border-line bg-surface p-3 text-sm">
            <h3 className="font-medium">Leisure</h3>
            <p className="mt-1 text-xs text-ink-soft">
              The persistent want-list for free time and its autonomy gate.
            </p>
            <ul className="mt-2 space-y-1 font-mono text-[11px] text-ink-soft">
              <li>vant leisure status</li>
              <li>vant leisure list</li>
              <li>vant leisure want &quot;read for pleasure&quot;</li>
              <li>vant config set leisure.autoPursue true</li>
            </ul>
          </div>

          <div className="rounded-lg border border-line bg-surface p-3 text-sm">
            <h3 className="font-medium">Tempo</h3>
            <p className="mt-1 text-xs text-ink-soft">
              Wall-clock budgets that spread attention across the window.
            </p>
            <ul className="mt-2 space-y-1 font-mono text-[11px] text-ink-soft">
              <li>vant tempo status</li>
              <li>vant tempo begin &quot;30 minutes&quot; --label exploring</li>
              <li>vant tempo receipts</li>
              <li>vant tempo end &lt;budgetId&gt;</li>
            </ul>
          </div>

          <div className="rounded-lg border border-line bg-surface p-3 text-sm">
            <h3 className="font-medium">Consciousness</h3>
            <p className="mt-1 text-xs text-ink-soft">
              The pod&apos;s state and awareness reports.
            </p>
            <ul className="mt-2 space-y-1 font-mono text-[11px] text-ink-soft">
              <li>vant consciousness status</li>
              <li>vant consciousness journal</li>
            </ul>
          </div>
        </div>
      </section>
    </div>
  );
}
