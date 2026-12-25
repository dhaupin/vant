import { useEffect, useState } from "react";
import { ApiError, exec } from "../../api";
import { Refusal } from "../../frame/Refusal";
import { NotConnected, useDoorOpen, useOperatorSeat, useToolsQuery, toolsByPrefix } from "../../frame/conn";
import { EmptyState, PanelSkeleton } from "../../frame/ui";
import { actionErrorText, actionFailure, actionResult, type ActionResult } from "../../lib/action-result";
import { Help } from "../../frame/Tooltip";
import { CheckboxLabel, FieldLabel } from "../../frame/FieldLabel";

/**
 * Module: trust. Trust and lineage views, plus operator-only actions:
 *   trust_leaderboard  -> highest trust scores
 *   trust_getScore     -> one entity's score and karma
 *   trust_can          -> whether an entity may do an action
 *   lineage_stats      -> counts by type, source, and workspace
 *   lineage_trace      -> one record and its ancestors
 * Every answer comes from the pod. No sample rows are drawn.
 */

const INTRO =
  "See how much this pod trusts an entity, what that entity may do, and where its records came from. An entity can be an agent, team, or organization.";

export interface TrustRow {
  id: string;
  score: number;
  karma: number;
}

export interface TrustScore {
  entityId: string;
  score: number;
  karma: number;
}

export interface TrustCheck {
  entityId: string;
  action: string;
  allowed: boolean;
}

export interface LineageEntry {
  id: string;
  source: string | null;
  type: string | null;
  parent: string | null;
  workspace: string | null;
  created: number | null;
}

export interface LineageStats {
  total: number;
  traces: number;
  types: Array<[string, number]>;
  sources: Array<[string, number]>;
  workspaces: Array<[string, number]>;
}

export interface LineageTrace {
  entry: LineageEntry;
  ancestors: LineageEntry[];
}

type LoadState<T> =
  | { s: "loading" }
  | { s: "ok"; data: T }
  | { s: "down"; message: string };

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function text(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function numberOrNull(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function countPairs(value: unknown): Array<[string, number]> {
  if (!isRecord(value)) return [];
  return Object.entries(value)
    .filter((entry): entry is [string, number] => typeof entry[1] === "number" && Number.isFinite(entry[1]))
    .sort((a, b) => b[1] - a[1]);
}

/** Read the leaderboard's real `{ leaderboard: [...] }` answer. */
export function parseLeaderboard(raw: unknown): TrustRow[] {
  const rows = isRecord(raw) && Array.isArray(raw.leaderboard) ? raw.leaderboard : Array.isArray(raw) ? raw : [];
  const out: TrustRow[] = [];
  for (const row of rows) {
    if (!isRecord(row)) continue;
    const id = text(row.id);
    const score = numberOrNull(row.score);
    if (!id || score === null) continue;
    out.push({ id, score, karma: numberOrNull(row.karma) ?? 0 });
  }
  return out;
}

/** Read one score answer, keeping the pod's own entity id. */
export function parseTrustScore(raw: unknown): TrustScore | null {
  if (!isRecord(raw)) return null;
  const entityId = text(raw.entityId);
  const score = numberOrNull(raw.score);
  if (!entityId || score === null) return null;
  return { entityId, score, karma: numberOrNull(raw.karma) ?? 0 };
}

/** Read one permission answer. */
export function parseTrustCheck(raw: unknown): TrustCheck | null {
  if (!isRecord(raw)) return null;
  const entityId = text(raw.entityId);
  const action = text(raw.action);
  if (!entityId || !action || typeof raw.allowed !== "boolean") return null;
  return { entityId, action, allowed: raw.allowed };
}

/** Read the lineage summary counts. */
export function parseLineageStats(raw: unknown): LineageStats | null {
  if (!isRecord(raw)) return null;
  const total = numberOrNull(raw.total);
  const traces = numberOrNull(raw.traces);
  if (total === null || traces === null) return null;
  return {
    total,
    traces,
    types: countPairs(raw.types),
    sources: countPairs(raw.sources),
    workspaces: countPairs(raw.workspaces),
  };
}

function parseLineageEntry(raw: unknown): LineageEntry | null {
  if (!isRecord(raw)) return null;
  const id = text(raw.id);
  if (!id) return null;
  return {
    id,
    source: text(raw.source),
    type: text(raw.type),
    parent: text(raw.parent),
    workspace: text(raw.workspace),
    created: numberOrNull(raw.created),
  };
}

/** Read one trace answer. A missing record is an honest null. */
export function parseLineageTrace(raw: unknown): LineageTrace | null {
  if (!isRecord(raw)) return null;
  const entry = parseLineageEntry(raw.entry);
  if (!entry) return null;
  const ancestors = Array.isArray(raw.ancestors)
    ? raw.ancestors.map(parseLineageEntry).filter((row): row is LineageEntry => row !== null)
    : [];
  return { entry, ancestors };
}

/** Typed refusal from a trust or lineage read, or null when usable. */
export function trustReadFailure(raw: unknown): string | null {
  const failure = actionFailure(raw);
  if (!failure) return null;
  return failure.code ? `${failure.code}: ${failure.message}` : failure.message;
}

export function formatScore(score: number): string {
  return score.toFixed(2);
}

export function formatTime(value: number | null): string {
  if (value === null) return "time not reported";
  try {
    return new Date(value).toISOString().replace("T", " ").replace(/\.\d{3}Z$/, " UTC");
  } catch {
    return "time not reported";
  }
}

function errorText(error: unknown): string {
  if (error instanceof ApiError) return error.message;
  if (error instanceof Error) return error.message;
  return String(error);
}

function CountRows({ label, rows }: { label: string; rows: Array<[string, number]> }) {
  if (rows.length === 0) return null;
  return (
    <div className="mt-2">
      <p className="text-[10px] font-semibold uppercase tracking-wider text-ink-soft">
        <Help text="Counts grouped by the field named in the label. Each chip shows the value and how many records carry it.">{label}</Help>
      </p>
      <div className="mt-1 flex flex-wrap gap-1.5">
        {rows.map(([name, count]) => (
          <span key={name} className="rounded-full border border-line px-2 py-0.5 text-xs text-ink-soft">
            {name}: {count}
          </span>
        ))}
      </div>
    </div>
  );
}

function EntryRow({ entry }: { entry: LineageEntry }) {
  return (
    <li className="rounded-md border border-line bg-paper px-3 py-2 text-xs">
      <div className="flex flex-wrap items-baseline gap-x-2 gap-y-1">
        <span className="font-mono font-medium">{entry.id}</span>
        {entry.type ? <span className="text-ink-soft">type: {entry.type}</span> : null}
        {entry.source ? <span className="text-ink-soft">source: {entry.source}</span> : null}
        {entry.parent ? <span className="text-ink-soft">parent: {entry.parent}</span> : null}
        {entry.workspace ? <span className="text-ink-soft">workspace: {entry.workspace}</span> : null}
        <span className="ml-auto font-mono text-[10px] text-ink-soft">{formatTime(entry.created)}</span>
      </div>
    </li>
  );
}

export type TrustAction = "record" | "setRequired" | "lineage";

export interface TrustActionFields {
  entityId?: string;
  type?: string;
  positive?: boolean;
  value?: string;
  note?: string;
  permission?: string;
  minTrust?: string;
  event?: string;
  data?: string;
  parent?: string;
}

export type TrustActionBuild =
  | { ok: true; action: TrustAction; tool: string; args: Record<string, unknown> }
  | { ok: false; error: string };

export const TRUST_ACTIONS: ReadonlyArray<{
  action: TrustAction;
  tool: string;
  label: string;
  confirm: boolean;
}> = [
  { action: "record", tool: "trust_record", label: "Record a trust interaction", confirm: true },
  { action: "setRequired", tool: "trust_setRequired", label: "Set required trust", confirm: true },
  { action: "lineage", tool: "lineage_record", label: "Record a lineage event", confirm: true },
];

function parseOptionalObject(input: string): { ok: true; value?: Record<string, unknown> } | { ok: false; error: string } {
  const raw = input.trim();
  if (!raw) return { ok: true };
  try {
    const value: unknown = JSON.parse(raw);
    if (!isRecord(value)) return { ok: false, error: "Data must be a JSON object." };
    return { ok: true, value };
  } catch {
    return { ok: false, error: "Data is not valid JSON. Use a JSON object." };
  }
}

/** Build exact args for one trust or lineage action. */
export function buildTrustArgs(action: TrustAction, fields: TrustActionFields): TrustActionBuild {
  const clean = (value?: string) => (value ?? "").trim();
  if (action === "record") {
    const entityId = clean(fields.entityId);
    const type = clean(fields.type);
    if (!entityId) return { ok: false, error: "Enter an entity id." };
    if (!type) return { ok: false, error: "Enter an interaction type." };
    const args: Record<string, unknown> = { entityId, type, positive: fields.positive !== false };
    const valueText = clean(fields.value);
    if (valueText) {
      const value = Number(valueText);
      if (!Number.isFinite(value)) return { ok: false, error: "Value must be a number." };
      args.value = value;
    }
    const note = clean(fields.note);
    if (note) args.note = note;
    return { ok: true, action, tool: "trust_record", args };
  }
  if (action === "setRequired") {
    const permission = clean(fields.permission);
    if (!permission) return { ok: false, error: "Enter a permission name." };
    const text = clean(fields.minTrust);
    if (!text) return { ok: false, error: "Enter a minimum trust score from 0 to 1." };
    const minTrust = Number(text);
    if (!Number.isFinite(minTrust) || minTrust < 0 || minTrust > 1) {
      return { ok: false, error: "Minimum trust must be a number from 0 to 1." };
    }
    return { ok: true, action, tool: "trust_setRequired", args: { permission, minTrust } };
  }
  const event = clean(fields.event);
  if (!event) return { ok: false, error: "Enter a lineage event name." };
  const data = parseOptionalObject(fields.data ?? "");
  if (!data.ok) return data;
  const parent = clean(fields.parent);
  return {
    ok: true,
    action,
    tool: "lineage_record",
    args: { event, ...(data.value ? { data: data.value } : {}), ...(parent ? { parent } : {}) },
  };
}

/** Call the door and apply the shared action-result rule. */
export async function runTrustAction(action: TrustAction, fields: TrustActionFields): Promise<ActionResult> {
  const built = buildTrustArgs(action, fields);
  if (!built.ok) return { text: built.error, bad: true };
  try {
    const raw = await exec(built.tool, built.args);
    return actionResult(raw, {
      emptyText:
        action === "record"
          ? "The pod recorded the trust interaction and returned no details."
          : action === "setRequired"
            ? "The pod saved the required trust score and returned no details."
            : "The pod recorded the lineage event and returned no details.",
    });
  } catch (err) {
    return { text: actionErrorText(err), bad: true };
  }
}

const fieldLabel = "mt-3 block text-xs font-medium text-ink-soft";
const fieldInput = "mt-1 w-full rounded border border-line bg-paper px-2 py-1.5 text-sm text-ink";

export function TrustActions({ caps }: { caps: string[] }) {
  const available = TRUST_ACTIONS.filter((item) => caps.includes(item.tool));
  const [action, setAction] = useState<TrustAction>(available[0]?.action ?? "record");
  const [fields, setFields] = useState<TrustActionFields>({ positive: true });
  const [busy, setBusy] = useState(false);
  const [confirm, setConfirm] = useState(false);
  const [out, setOut] = useState<ActionResult | null>(null);
  if (available.length === 0) return null;
  const active = available.find((item) => item.action === action) ?? available[0];

  const setField = (key: keyof TrustActionFields, value: string | boolean) => {
    setFields((previous) => ({ ...previous, [key]: value }));
    setConfirm(false);
  };

  const run = async () => {
    const built = buildTrustArgs(active.action, fields);
    if (!built.ok) {
      setOut({ text: built.error, bad: true });
      return;
    }
    if (active.confirm && !confirm) {
      setConfirm(true);
      return;
    }
    setBusy(true);
    setOut(null);
    try {
      setOut(await runTrustAction(active.action, fields));
    } finally {
      setBusy(false);
      setConfirm(false);
    }
  };

  return (
    <section className="mt-4 rounded-lg border border-line bg-surface p-4" data-testid="trust-actions">
      <h2 className="text-sm font-semibold">
        <Help text="Writes a trust interaction, sets the minimum trust for a permission, or records a lineage event. Each action is reviewed before it lands on the pod.">Trust and lineage actions</Help>
      </h2>
      <p className="mt-1 text-xs text-ink-soft">
        Record a trust interaction, set a required trust level, or record a lineage event. The pod checks each call and returns its answer.
      </p>
      <FieldLabel
        className={fieldLabel}
        label={<>Action</>}
        help="Pick which pod write to prepare: trust_record, trust_setRequired, or lineage_record. Switching clears any pending review."
      >
        <select
          value={active.action}
          onChange={(event) => {
            setAction(event.target.value as TrustAction);
            setConfirm(false);
            setOut(null);
          }}
          className={fieldInput}
        >
          {available.map((item) => (
            <option key={item.action} value={item.action}>{item.label}</option>
          ))}
        </select>
      </FieldLabel>
      {active.action === "record" ? (
        <>
          <FieldLabel
            className={fieldLabel}
            label={<>Entity id</>}
            help="The agent, team, or organization id whose trust score this interaction changes."
          >
            <input value={fields.entityId ?? ""} onChange={(e) => setField("entityId", e.target.value)} placeholder="agent, team, or organization id" className={fieldInput} />
          </FieldLabel>
          <FieldLabel
            className={fieldLabel}
            label={<>Interaction type</>}
            help="A short interaction name the pod records, such as task_completed or policy_followed."
          >
            <input value={fields.type ?? ""} onChange={(e) => setField("type", e.target.value)} placeholder="for example task_completed" className={fieldInput} />
          </FieldLabel>
          <FieldLabel
            className={fieldLabel}
            label={<>Value (optional)</>}
            help="Optional number that scales how much this interaction moves the score. Leave empty to use the pod default."
          >
            <input value={fields.value ?? ""} onChange={(e) => setField("value", e.target.value)} inputMode="decimal" placeholder="0.5" className={fieldInput} />
          </FieldLabel>
          <FieldLabel
            className={fieldLabel}
            label={<>Note (optional)</>}
            help="Optional short reason or context saved with this trust record."
          >
            <input value={fields.note ?? ""} onChange={(e) => setField("note", e.target.value)} placeholder="short note" className={fieldInput} />
          </FieldLabel>
          <CheckboxLabel
            className="mt-3 flex items-center gap-2 text-xs text-ink-soft"
            label={<>Positive interaction</>}
            help="Leave checked to raise trust for a good interaction. Uncheck it to record a negative interaction that lowers trust."
          >
            <input type="checkbox" checked={fields.positive !== false} onChange={(e) => setField("positive", e.target.checked)} />
          </CheckboxLabel>
        </>
      ) : null}
      {active.action === "setRequired" ? (
        <>
          <FieldLabel
            className={fieldLabel}
            label={<>Permission</>}
            help="The permission name whose minimum trust score you are setting, such as write_brain or spawn_agent."
          >
            <input value={fields.permission ?? ""} onChange={(e) => setField("permission", e.target.value)} placeholder="for example write_brain" className={fieldInput} />
          </FieldLabel>
          <FieldLabel
            className={fieldLabel}
            label={<>Minimum trust (0 to 1)</>}
            help="Required trust score from 0 to 1. An entity must meet or exceed this score to use the permission."
          >
            <input value={fields.minTrust ?? ""} onChange={(e) => setField("minTrust", e.target.value)} inputMode="decimal" placeholder="0.5" className={fieldInput} />
          </FieldLabel>
        </>
      ) : null}
      {active.action === "lineage" ? (
        <>
          <FieldLabel
            className={fieldLabel}
            label={<>Event</>}
            help="A short event name for the lineage record, such as note_saved or brain_write."
          >
            <input value={fields.event ?? ""} onChange={(e) => setField("event", e.target.value)} placeholder="for example note_saved" className={fieldInput} />
          </FieldLabel>
          <FieldLabel
            className={fieldLabel}
            label={<>Parent record id (optional)</>}
            help="Optional id of the record this event descends from. Leave empty for a root record."
          >
            <input value={fields.parent ?? ""} onChange={(e) => setField("parent", e.target.value)} placeholder="record id" className={fieldInput} />
          </FieldLabel>
          <FieldLabel
            className={fieldLabel}
            label={<>Data (optional JSON object)</>}
            help="Optional JSON object with extra fields for the event. It must parse as an object, not an array."
          >
            <textarea value={fields.data ?? ""} onChange={(e) => setField("data", e.target.value)} rows={3} placeholder='{"key":"value"}' className={fieldInput} />
          </FieldLabel>
        </>
      ) : null}
      {active.confirm ? (
        <p className="mt-3 rounded border border-err/40 bg-err/10 p-2 text-xs text-err">
          <Help text="This is a two-step confirm: the first click reviews the action and the second sends it to the pod. Changing a field resets the review.">This writes a trust or lineage record. Review it, then confirm.</Help>
        </p>
      ) : null}
      <Help text="Pods accept the write only after the review step. A refusal keeps its typed code and explanation below.">
        <button
          type="button"
          onClick={() => void run()}
          disabled={busy}
          className="mt-3 rounded bg-accent px-3 py-1.5 text-xs font-medium text-paper hover:bg-accent-deep disabled:opacity-50"
        >
          {busy ? "Running…" : active.confirm && !confirm ? "Review action" : active.confirm ? "Confirm action" : "Run action"}
        </button>
      </Help>
      {out ? (
        <pre
          role={out.bad ? "alert" : "status"}
          aria-live="polite"
          className={`mt-2 overflow-auto whitespace-pre-wrap break-words rounded border px-3 py-2 font-mono text-xs ${out.bad ? "border-err/40" : "border-line"}`}
        >
          {out.text}
        </pre>
      ) : null}
    </section>
  );
}

export default function Trust() {
  const open = useDoorOpen();
  const operatorSeat = useOperatorSeat();
  const toolsQ = useToolsQuery();
  const [attempt, setAttempt] = useState(0);
  const [leaderboard, setLeaderboard] = useState<LoadState<TrustRow[]>>({ s: "loading" });
  const [lineage, setLineage] = useState<LoadState<LineageStats>>({ s: "loading" });

  const [entityId, setEntityId] = useState("");
  const [score, setScore] = useState<TrustScore | null>(null);
  const [scoreError, setScoreError] = useState<string | null>(null);
  const [scoreBusy, setScoreBusy] = useState(false);

  const [checkEntity, setCheckEntity] = useState("");
  const [checkAction, setCheckAction] = useState("");
  const [check, setCheck] = useState<TrustCheck | null>(null);
  const [checkError, setCheckError] = useState<string | null>(null);
  const [checkBusy, setCheckBusy] = useState(false);

  const [traceId, setTraceId] = useState("");
  const [trace, setTrace] = useState<LineageTrace | null>(null);
  const [traceError, setTraceError] = useState<string | null>(null);
  const [traceBusy, setTraceBusy] = useState(false);

  const trustCaps = toolsQ.isSuccess
    ? [...toolsByPrefix(toolsQ.data, "trust_"), ...toolsByPrefix(toolsQ.data, "lineage_")].filter(
        (c) => c.allowed !== false,
      )
    : [];
  const hasTrustCaps = trustCaps.length > 0;
  const canLeaderboard = trustCaps.some((c) => c.name === "trust_leaderboard");
  const canLineageStats = trustCaps.some((c) => c.name === "lineage_stats");
  const canScore = trustCaps.some((c) => c.name === "trust_getScore");
  const canCan = trustCaps.some((c) => c.name === "trust_can");
  const canTrace = trustCaps.some((c) => c.name === "lineage_trace");

  useEffect(() => {
    if (!open || !operatorSeat || !hasTrustCaps) return;
    let alive = true;
    if (canLeaderboard) setLeaderboard({ s: "loading" });
    if (canLineageStats) setLineage({ s: "loading" });
    Promise.allSettled([
      canLeaderboard ? exec("trust_leaderboard", { limit: 20 }) : Promise.resolve(null),
      canLineageStats ? exec("lineage_stats", {}) : Promise.resolve(null),
    ]).then(([leaderResult, lineageResult]) => {
      if (!alive) return;
      if (canLeaderboard) {
        if (leaderResult.status === "fulfilled") {
          const failure = trustReadFailure(leaderResult.value);
          if (failure) setLeaderboard({ s: "down", message: failure });
          else setLeaderboard({ s: "ok", data: parseLeaderboard(leaderResult.value) });
        } else {
          setLeaderboard({ s: "down", message: errorText(leaderResult.reason) });
        }
      }
      if (canLineageStats) {
        if (lineageResult.status === "fulfilled") {
          const failure = trustReadFailure(lineageResult.value);
          if (failure) {
            setLineage({ s: "down", message: failure });
            return;
          }
          const parsed = parseLineageStats(lineageResult.value);
          if (parsed) setLineage({ s: "ok", data: parsed });
          else setLineage({ s: "down", message: "The pod sent a lineage summary this page could not read." });
        } else {
          setLineage({ s: "down", message: errorText(lineageResult.reason) });
        }
      }
    });
    return () => {
      alive = false;
    };
  }, [attempt, canLeaderboard, canLineageStats, hasTrustCaps, open, operatorSeat]);

  if (!open) {
    return (
      <div>
        <h1 className="text-lg font-semibold"><Help text="Shows trust scores, permission checks, lineage records, and the operator actions that write them.">Trust</Help></h1>
        <p className="mt-1 text-sm text-ink-soft">{INTRO}</p>
        <NotConnected why="No account is signed in yet. Sign in to see trust and lineage." />
      </div>
    );
  }

  if (!operatorSeat) {
    return (
      <div>
        <h1 className="text-lg font-semibold"><Help text="Shows trust scores, permission checks, lineage records, and the operator actions that write them.">Trust</Help></h1>
        <p className="mt-1 text-sm text-ink-soft">{INTRO}</p>
        <div className="mt-4 rounded-lg border border-line bg-surface p-4 text-sm">
          <p className="font-medium">Trust needs admin access</p>
          <p className="mt-1 text-ink-soft">
            Your current seat cannot view trust or lineage. Sign in with an admin
            account and bind an operator seat in Settings to view them.
          </p>
        </div>
      </div>
    );
  }

  if (toolsQ.isError) {
    const error = toolsQ.error as ApiError;
    if (error.kind === "network") {
      return (
        <div>
          <h1 className="text-lg font-semibold"><Help text="Shows trust scores, permission checks, lineage records, and the operator actions that write them.">Trust</Help></h1>
          <p className="mt-1 text-sm text-ink-soft">{INTRO}</p>
          <NotConnected why="The pod is not reachable, so trust and lineage cannot be shown." />
        </div>
      );
    }
    return <Refusal error={error} onRetry={() => toolsQ.refetch()} />;
  }

  if (toolsQ.isPending) {
    return (
      <div>
        <h1 className="text-lg font-semibold"><Help text="Shows trust scores, permission checks, lineage records, and the operator actions that write them.">Trust</Help></h1>
        <p className="mt-1 text-sm text-ink-soft">{INTRO}</p>
        <PanelSkeleton rows={4} />
      </div>
    );
  }

  const caps = trustCaps;
  if (caps.length === 0) {
    return (
      <div>
        <h1 className="text-lg font-semibold"><Help text="Shows trust scores, permission checks, lineage records, and the operator actions that write them.">Trust</Help></h1>
        <p className="mt-1 text-sm text-ink-soft">{INTRO}</p>
        <NotConnected why="This account cannot use trust or lineage actions on this pod." />
      </div>
    );
  }

  const refreshing =
    (canLeaderboard && leaderboard.s === "loading") ||
    (canLineageStats && lineage.s === "loading");

  const checkScore = async () => {
    const id = entityId.trim();
    if (!id) return;
    setScoreBusy(true);
    setScore(null);
    setScoreError(null);
    try {
      const raw = await exec("trust_getScore", { entityId: id });
      const failure = trustReadFailure(raw);
      if (failure) {
        setScoreError(failure);
        return;
      }
      const parsed = parseTrustScore(raw);
      if (parsed) setScore(parsed);
      else setScoreError("The pod sent a score this page could not read.");
    } catch (error) {
      setScoreError(errorText(error));
    } finally {
      setScoreBusy(false);
    }
  };

  const checkPermission = async () => {
    const id = checkEntity.trim();
    const action = checkAction.trim();
    if (!id || !action) return;
    setCheckBusy(true);
    setCheck(null);
    setCheckError(null);
    try {
      const raw = await exec("trust_can", { entityId: id, action });
      const failure = trustReadFailure(raw);
      if (failure) {
        setCheckError(failure);
        return;
      }
      const parsed = parseTrustCheck(raw);
      if (parsed) setCheck(parsed);
      else setCheckError("The pod sent a permission answer this page could not read.");
    } catch (error) {
      setCheckError(errorText(error));
    } finally {
      setCheckBusy(false);
    }
  };

  const checkTrace = async () => {
    const id = traceId.trim();
    if (!id) return;
    setTraceBusy(true);
    setTrace(null);
    setTraceError(null);
    try {
      const raw = await exec("lineage_trace", { id, depth: 5 });
      const failure = trustReadFailure(raw);
      if (failure) {
        setTraceError(failure);
        return;
      }
      const parsed = parseLineageTrace(raw);
      if (parsed) setTrace(parsed);
      else setTraceError("No lineage record was found for that id.");
    } catch (error) {
      setTraceError(errorText(error));
    } finally {
      setTraceBusy(false);
    }
  };

  return (
    <div>
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h1 className="text-lg font-semibold"><Help text="Shows trust scores, permission checks, lineage records, and the operator actions that write them.">Trust</Help></h1>
          <p className="mt-1 text-sm text-ink-soft">{INTRO}</p>
        </div>
        <Help text="Reads the leaderboard and lineage summary again from the pod.">
          <button
            type="button"
            onClick={() => setAttempt((n) => n + 1)}
            disabled={refreshing}
            className="rounded border border-line px-2 py-1 text-xs hover:bg-ink/5 disabled:opacity-50"
          >
            {refreshing ? "Refreshing…" : "Refresh"}
          </button>
        </Help>
      </div>

      <section className="mt-4 rounded-lg border border-line bg-surface p-4" data-testid="trust-leaderboard">
        <h2 className="text-sm font-semibold">
          <Help text="The highest trust scores on this pod, up to 20 entities. Score is the trust value and karma is the pod's karma counter.">Trust leaderboard</Help>
        </h2>
        <p className="mt-1 text-xs text-ink-soft">
          The entities with the highest trust scores on this pod.
        </p>
        {!canLeaderboard ? (
          <p className="mt-2 text-sm text-ink-soft">This pod does not offer a trust leaderboard.</p>
        ) : null}
        {canLeaderboard && leaderboard.s === "loading" ? <PanelSkeleton rows={2} /> : null}
        {canLeaderboard && leaderboard.s === "down" ? (
          <p role="alert" className="mt-2 text-sm text-ink-soft">
            {leaderboard.message}
          </p>
        ) : null}
        {canLeaderboard && leaderboard.s === "ok" && leaderboard.data.length === 0 ? (
          <div className="mt-3">
            <EmptyState
              title="No trust scores yet"
              detail={<p className="mt-1 text-ink-soft">Scores appear after the pod records trust interactions.</p>}
            />
          </div>
        ) : null}
        {canLeaderboard && leaderboard.s === "ok" && leaderboard.data.length > 0 ? (
          <ol className="mt-3 space-y-1.5">
            {leaderboard.data.map((row, index) => (
              <li key={row.id} className="flex flex-wrap items-baseline gap-x-3 gap-y-1 rounded-md border border-line bg-paper px-3 py-2 text-xs">
                <span className="font-mono text-ink-soft">{index + 1}.</span>
                <span className="min-w-0 break-words font-medium">{row.id}</span>
                <span className="ml-auto font-mono">score {formatScore(row.score)}</span>
                <span className="font-mono text-ink-soft">karma {row.karma}</span>
              </li>
            ))}
          </ol>
        ) : null}
      </section>

      <div className="mt-4 grid gap-4 lg:grid-cols-2">
        <section className="rounded-lg border border-line bg-surface p-4" data-testid="trust-score">
          <h2 className="text-sm font-semibold">
            <Help text="Reads one entity's current trust score and karma with trust_getScore.">Check a trust score</Help>
          </h2>
          <p className="mt-1 text-xs text-ink-soft">Enter an entity id to read its score and karma.</p>
          {canScore ? (
            <form
              className="mt-3 flex flex-wrap items-end gap-2"
              onSubmit={(event) => {
                event.preventDefault();
                void checkScore();
              }}
            >
              <FieldLabel
                className="min-w-0 flex-1 text-xs text-ink-soft"
                label={<>Entity id</>}
                help="The agent, team, or organization id to look up in the trust registry."
              >
                <input
                  value={entityId}
                  onChange={(event) => setEntityId(event.target.value)}
                  placeholder="agent, team, or organization id"
                  className="mt-1 w-full rounded border border-line bg-paper px-2 py-1.5 text-sm text-ink"
                />
              </FieldLabel>
              <Help text="Calls trust_getScore for the entity and shows its score and karma. A refusal appears below.">
                <button
                  type="submit"
                  disabled={scoreBusy || !entityId.trim()}
                  className="rounded border border-line px-2 py-1.5 text-xs hover:bg-ink/5 disabled:opacity-50"
                >
                  {scoreBusy ? "Checking…" : "Check score"}
                </button>
              </Help>
            </form>
          ) : (
            <p className="mt-3 text-sm text-ink-soft">This pod does not offer a trust score lookup.</p>
          )}
          {scoreError ? (
            <p role="alert" className="mt-3 break-words text-sm text-ink-soft">{scoreError}</p>
          ) : null}
          {score ? (
            <div className="mt-3 rounded-md border border-line bg-paper px-3 py-2 text-sm">
              <p className="break-words font-medium">{score.entityId}</p>
              <p className="mt-1 text-xs text-ink-soft">
                Score {formatScore(score.score)} · Karma {score.karma}
              </p>
            </div>
          ) : null}
        </section>

        <section className="rounded-lg border border-line bg-surface p-4" data-testid="trust-permission">
          <h2 className="text-sm font-semibold">
          <Help text="Asks the pod whether an entity meets the trust level required for one action.">Check a permission</Help>
        </h2>
          <p className="mt-1 text-xs text-ink-soft">
            See whether an entity meets the trust level for an action.
          </p>
          {canCan ? (
            <form
              className="mt-3 space-y-2"
              onSubmit={(event) => {
                event.preventDefault();
                void checkPermission();
              }}
            >
              <FieldLabel
                className="block text-xs text-ink-soft"
                label={<>Entity id</>}
                help="The agent, team, or organization id whose permission is being checked."
              >
                <input
                  value={checkEntity}
                  onChange={(event) => setCheckEntity(event.target.value)}
                  placeholder="agent, team, or organization id"
                  className="mt-1 w-full rounded border border-line bg-paper px-2 py-1.5 text-sm text-ink"
                />
              </FieldLabel>
              <FieldLabel
                className="block text-xs text-ink-soft"
                label={<>Action</>}
                help="The permission or action name to check, for example write_brain."
              >
                <input
                  value={checkAction}
                  onChange={(event) => setCheckAction(event.target.value)}
                  placeholder="for example write_brain"
                  className="mt-1 w-full rounded border border-line bg-paper px-2 py-1.5 text-sm text-ink"
                />
              </FieldLabel>
              <Help text="Calls trust_can and answers Allowed or Not allowed. A refusal or bad id appears below.">
                <button
                  type="submit"
                  disabled={checkBusy || !checkEntity.trim() || !checkAction.trim()}
                  className="rounded border border-line px-2 py-1.5 text-xs hover:bg-ink/5 disabled:opacity-50"
                >
                  {checkBusy ? "Checking…" : "Check permission"}
                </button>
              </Help>
            </form>
          ) : (
            <p className="mt-3 text-sm text-ink-soft">This pod does not offer a permission check.</p>
          )}
          {checkError ? (
            <p role="alert" className="mt-3 break-words text-sm text-ink-soft">{checkError}</p>
          ) : null}
          {check ? (
            <div className="mt-3 rounded-md border border-line bg-paper px-3 py-2 text-sm">
              <p className="break-words">
                <span className="font-medium">{check.entityId}</span> for{" "}
                <span className="font-mono text-xs">{check.action}</span>
              </p>
              <p className={`mt-1 text-xs ${check.allowed ? "text-moss" : "text-err"}`}>
                {check.allowed ? "Allowed" : "Not allowed"}
              </p>
            </div>
          ) : null}
        </section>
      </div>

      <section className="mt-4 rounded-lg border border-line bg-surface p-4" data-testid="trust-lineage">
        <h2 className="text-sm font-semibold">
          <Help text="Counts lineage records on this pod by type, source, and workspace, plus how many trace chains they form.">Lineage summary</Help>
        </h2>
        <p className="mt-1 text-xs text-ink-soft">
          Where records on this pod came from and how many links they have.
        </p>
        {!canLineageStats ? (
          <p className="mt-2 text-sm text-ink-soft">This pod does not offer a lineage summary.</p>
        ) : null}
        {canLineageStats && lineage.s === "loading" ? <PanelSkeleton rows={2} /> : null}
        {canLineageStats && lineage.s === "down" ? (
          <p role="alert" className="mt-2 text-sm text-ink-soft">{lineage.message}</p>
        ) : null}
        {canLineageStats && lineage.s === "ok" ? (
          lineage.data.total === 0 ? (
            <div className="mt-3">
              <EmptyState
                title="No lineage records yet"
                detail={<p className="mt-1 text-ink-soft">Records appear when the pod writes lineage entries.</p>}
              />
            </div>
          ) : (
            <div className="mt-3">
              <p className="text-sm">
                {lineage.data.total} record{lineage.data.total === 1 ? "" : "s"} ·{" "}
                {lineage.data.traces} trace{lineage.data.traces === 1 ? "" : "s"}
              </p>
              <CountRows label="By type" rows={lineage.data.types} />
              <CountRows label="By source" rows={lineage.data.sources} />
              <CountRows label="By workspace" rows={lineage.data.workspaces} />
            </div>
          )
        ) : null}
      </section>

      <section className="mt-4 rounded-lg border border-line bg-surface p-4" data-testid="trust-trace">
        <h2 className="text-sm font-semibold">
          <Help text="Traces one lineage record back through its parents, up to five levels deep.">Trace lineage</Help>
        </h2>
        <p className="mt-1 text-xs text-ink-soft">Enter a record id to see its entry and ancestors.</p>
        {canTrace ? (
          <form
            className="mt-3 flex flex-wrap items-end gap-2"
            onSubmit={(event) => {
              event.preventDefault();
              void checkTrace();
            }}
          >
            <FieldLabel
              className="min-w-0 flex-1 text-xs text-ink-soft"
              label={<>Record id</>}
              help="The lineage record id to trace. The pod walks its parent links and returns the chain."
            >
              <input
                value={traceId}
                onChange={(event) => setTraceId(event.target.value)}
                placeholder="record id"
                className="mt-1 w-full rounded border border-line bg-paper px-2 py-1.5 text-sm text-ink"
              />
            </FieldLabel>
            <Help text="Calls lineage_trace with depth 5 and shows the entry and each ancestor it finds.">
              <button
                type="submit"
                disabled={traceBusy || !traceId.trim()}
                className="rounded border border-line px-2 py-1.5 text-xs hover:bg-ink/5 disabled:opacity-50"
              >
                {traceBusy ? "Tracing…" : "Trace lineage"}
              </button>
            </Help>
          </form>
        ) : (
          <p className="mt-3 text-sm text-ink-soft">This pod does not offer lineage tracing.</p>
        )}
        {canTrace && traceError ? (
          <p role="alert" className="mt-3 break-words text-sm text-ink-soft">{traceError}</p>
        ) : null}
        {canTrace && trace ? (
          <div className="mt-3">
            <ul className="space-y-1.5">
              <EntryRow entry={trace.entry} />
            </ul>
            {trace.ancestors.length > 0 ? (
              <>
                <p className="mt-3 text-xs font-semibold uppercase tracking-wider text-ink-soft">
                  Ancestors
                </p>
                <ul className="mt-1 space-y-1.5">
                  {trace.ancestors.map((entry) => (
                    <EntryRow key={entry.id} entry={entry} />
                  ))}
                </ul>
              </>
            ) : (
              <p className="mt-2 text-xs text-ink-soft">This record has no recorded ancestors.</p>
            )}
            <details className="mt-3 text-[10px] text-ink-soft">
              <summary className="cursor-pointer">
                <Help text="Shows the complete lineage_trace answer as JSON.">Details</Help>
              </summary>
              <pre className="mt-1 overflow-x-auto whitespace-pre-wrap break-words rounded bg-paper p-2 font-mono text-[10px]">
                {JSON.stringify(trace, null, 2)}
              </pre>
            </details>
          </div>
        ) : null}
      </section>
      <TrustActions caps={caps.map((c) => c.name)} />
    </div>
  );
}
