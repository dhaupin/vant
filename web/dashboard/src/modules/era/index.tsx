import { useCallback, useEffect, useState } from "react";
import { ApiError, exec } from "../../api";
import { Refusal } from "../../frame/Refusal";
import { NotConnected, useDoorOpen, useOperatorSeat, useToolsQuery } from "../../frame/conn";
import { EmptyState, PanelSkeleton } from "../../frame/ui";
import { Help } from "../../frame/Tooltip";
import { CheckboxLabel, FieldLabel } from "../../frame/FieldLabel";

/**
 * Module: era (eras and succession).
 *
 * Reads the pod's real era and succession actions and shows what comes back:
 *   era_current          -> the open era with its intent, buckets and integrity
 *   era_list             -> archived rollups with their next-wake sentence
 *   era_trace            -> the execution-span tail for this wake
 *   vant_succession_info -> trust level, current version and previous brain
 *   era_start {intent}   -> open a new era when none is open
 *   era_close {next?}    -> close and archive the open era
 *
 * Empty states, missing actions, and refusals are shown plainly. No sample
 * era is ever drawn.
 */

type Failure = ApiError | { message: string; status?: number };

const ERA_TOOL_NAMES = [
  "era_current",
  "era_list",
  "era_trace",
  "era_start",
  "era_close",
  "vant_succession_info",
] as const;

/* ------------------------------------------------------------- helpers */

export function unwrapEnvelope(result: unknown): unknown {
  if (result && typeof result === "object" && "result" in result) {
    return (result as { result?: unknown }).result;
  }
  return result;
}

/** A call can return { error, code } instead of throwing; surface it. */
export function toolRefusalText(result: unknown): string | null {
  const obj = unwrapEnvelope(result);
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) return null;
  const row = obj as { error?: unknown; code?: unknown; reason?: unknown };
  const code = typeof row.code === "string" && row.code ? row.code : "";
  if (typeof row.error === "string" && row.error) {
    return code ? `${code}: ${row.error}` : row.error;
  }
  if (code && typeof row.reason === "string" && row.reason) {
    return `${code}: ${row.reason}`;
  }
  // A code without an error message is still a typed refusal, except the
  // known "no era is open" absence handled separately by normalizeCurrent.
  if (code && code !== "E_ERA_NONE") return code;
  return null;
}

function asFailure(err: unknown): Failure {
  if (err instanceof ApiError) return err;
  if (err instanceof Error) return { message: err.message };
  return { message: "The pod did not answer." };
}

function isNetworkFailure(failure: Failure): boolean {
  return failure instanceof ApiError && failure.kind === "network";
}

function strOrNull(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function numOrNull(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function nonEmptyNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;
}

/** Format a millisecond timestamp as a fixed UTC string. */
export function formatTime(ms: number | null | undefined): string | null {
  if (typeof ms !== "number" || !Number.isFinite(ms)) return null;
  try {
    const iso = new Date(ms).toISOString();
    return `${iso.slice(0, 10)} ${iso.slice(11, 19)} UTC`;
  } catch {
    return null;
  }
}

export function eraStartArgs(intent: string): { intent: string } {
  return { intent: intent.trim() };
}

export function eraCloseArgs(next: string): { next?: string } {
  const clean = next.trim();
  if (!clean) return {};
  return { next: clean.slice(0, 400) };
}

const BUCKET_FIELDS: Array<{ key: string; label: string }> = [
  { key: "threads", label: "Work threads" },
  { key: "spend", label: "Spending" },
  { key: "social", label: "Social" },
  { key: "stones", label: "Milestones" },
  { key: "memory", label: "Memory" },
];

export interface EraBucket {
  key: string;
  label: string;
  count: number;
  overflow: boolean;
}

export interface EraRecord {
  id: string;
  intent: string;
  startedAt: number | null;
  closedAt: number | null;
  next: string | null;
  integrity: boolean | null;
  buckets: EraBucket[];
}

export type CurrentView =
  | { kind: "unknown" }
  | { kind: "none" }
  | { kind: "open"; era: EraRecord; integrity: boolean | null }
  | { kind: "refused"; message: string; code?: string };

function normalizeBuckets(raw: Record<string, unknown>): EraBucket[] {
  const overflowRaw =
    raw.overflow && typeof raw.overflow === "object" && !Array.isArray(raw.overflow)
      ? (raw.overflow as Record<string, unknown>)
      : {};
  const out: EraBucket[] = [];
  for (const { key, label } of BUCKET_FIELDS) {
    const value = raw[key];
    let count = 0;
    let overflow = overflowRaw[key] === true;
    if (Array.isArray(value)) {
      count = value.length;
    } else if (value && typeof value === "object") {
      const bucket = value as Record<string, unknown>;
      if (nonEmptyNumber(bucket.count) !== null) {
        count = bucket.count as number;
      } else if (bucket.byType && typeof bucket.byType === "object") {
        for (const n of Object.values(bucket.byType as Record<string, unknown>)) {
          const numeric = nonEmptyNumber(n);
          if (numeric !== null) count += numeric;
        }
      }
      if (bucket.overflow === true) overflow = true;
    }
    out.push({ key, label, count, overflow });
  }
  return out;
}

function normalizeEra(raw: unknown): EraRecord | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  const id = strOrNull(r.id);
  if (!id) return null;
  return {
    id,
    intent: strOrNull(r.intent) ?? "",
    startedAt: numOrNull(r.startedAt),
    closedAt: numOrNull(r.closedAt),
    next: strOrNull(r.next),
    integrity: typeof r.integrity === "boolean" ? r.integrity : null,
    buckets: normalizeBuckets(r),
  };
}

/** Normalize the era_current answer. Absence is not a refusal. */
export function normalizeCurrent(raw: unknown): CurrentView {
  const obj = unwrapEnvelope(raw);
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) {
    return { kind: "refused", message: "The pod did not return a current era." };
  }
  const r = obj as Record<string, unknown>;
  if (r.open === true) {
    const era = normalizeEra(r.era);
    if (!era) {
      return { kind: "refused", message: "The pod returned an open era without its record." };
    }
    const integrity = typeof r.integrity === "boolean" ? r.integrity : era.integrity;
    return { kind: "open", era, integrity };
  }
  if (r.open === false) {
    const code = strOrNull(r.code);
    if (code && code !== "E_ERA_NONE") {
      const message = strOrNull(r.error) ?? strOrNull(r.reason) ?? code;
      return { kind: "refused", message, code };
    }
    if (strOrNull(r.error)) {
      return { kind: "refused", message: String(r.error), ...(code ? { code } : {}) };
    }
    return { kind: "none" };
  }
  const refusal = toolRefusalText(obj);
  if (refusal) return { kind: "refused", message: refusal };
  return { kind: "refused", message: "The pod did not return a current era." };
}

/** Normalize the era_list answer into newest-first archived eras. */
export function normalizeArchivedEras(raw: unknown): EraRecord[] {
  const obj = unwrapEnvelope(raw);
  const list = Array.isArray(obj)
    ? obj
    : obj && typeof obj === "object" && Array.isArray((obj as { eras?: unknown }).eras)
      ? (obj as { eras: unknown[] }).eras
      : [];
  const eras: EraRecord[] = [];
  for (const item of list) {
    const era = normalizeEra(item);
    if (era) eras.push(era);
  }
  return eras.sort((a, b) => {
    const at = a.closedAt ?? a.startedAt ?? 0;
    const bt = b.closedAt ?? b.startedAt ?? 0;
    return bt - at;
  });
}

export interface TraceFailure {
  id: string | null;
  verb: string;
  subsystem: string;
  code: string | null;
}

export interface TraceSlowest {
  id: string | null;
  verb: string;
  subsystem: string;
  durationMs: number | null;
}

export interface TraceSpan {
  id: string;
  verb: string;
  subsystem: string;
  durationMs: number | null;
  ok: boolean | null;
  errorCode: string | null;
}

export interface EraTrace {
  eraId: string | null;
  count: number;
  failures: TraceFailure[];
  slowest: TraceSlowest | null;
  spans: TraceSpan[];
}

/** Normalize the era_trace answer; unknown span shapes stay empty rows. */
export function normalizeTrace(raw: unknown): EraTrace {
  const obj = unwrapEnvelope(raw);
  const r = obj && typeof obj === "object" && !Array.isArray(obj) ? (obj as Record<string, unknown>) : {};
  const spansRaw = Array.isArray(r.spans) ? r.spans : [];
  const spans: TraceSpan[] = [];
  for (const item of spansRaw) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const s = item as Record<string, unknown>;
    const id = strOrNull(s.span_id) ?? strOrNull(s.id);
    if (!id) continue;
    spans.push({
      id,
      verb: strOrNull(s.verb) ?? "unknown",
      subsystem: strOrNull(s.subsystem) ?? "unknown",
      durationMs: numOrNull(s.duration_ms),
      ok: typeof s.ok === "boolean" ? s.ok : null,
      errorCode: strOrNull(s.error_code),
    });
  }
  const failuresRaw = Array.isArray(r.failed) ? r.failed : [];
  const failures: TraceFailure[] = [];
  for (const item of failuresRaw) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const f = item as Record<string, unknown>;
    failures.push({
      id: strOrNull(f.span_id) ?? strOrNull(f.id),
      verb: strOrNull(f.verb) ?? "unknown",
      subsystem: strOrNull(f.subsystem) ?? "unknown",
      code: strOrNull(f.error_code),
    });
  }
  let slowest: TraceSlowest | null = null;
  if (r.slowest && typeof r.slowest === "object" && !Array.isArray(r.slowest)) {
    const s = r.slowest as Record<string, unknown>;
    slowest = {
      id: strOrNull(s.span_id) ?? strOrNull(s.id),
      verb: strOrNull(s.verb) ?? "unknown",
      subsystem: strOrNull(s.subsystem) ?? "unknown",
      durationMs: numOrNull(s.duration_ms),
    };
  }
  const count = numOrNull(r.count) ?? spans.length;
  return {
    eraId: strOrNull(r.eraId),
    count,
    failures,
    slowest,
    spans,
  };
}

/** The most recent spans, newest first, bounded for a compact list. */
export function recentSpans(spans: TraceSpan[], limit = 8): TraceSpan[] {
  return spans.slice(-Math.max(0, limit)).reverse();
}

export interface SuccessionInfo {
  trustLevel: string | null;
  currentVersion: string | null;
  previousBrain: string | null;
}

/** Normalize the vant_succession_info answer. */
export function normalizeSuccession(raw: unknown): SuccessionInfo {
  const obj = unwrapEnvelope(raw);
  const r = obj && typeof obj === "object" && !Array.isArray(obj) ? (obj as Record<string, unknown>) : {};
  const version =
    typeof r.currentVersion === "string"
      ? strOrNull(r.currentVersion)
      : typeof r.currentVersion === "number" && Number.isFinite(r.currentVersion)
        ? String(r.currentVersion)
        : null;
  return {
    trustLevel: strOrNull(r.trustLevel),
    currentVersion: version,
    previousBrain: strOrNull(r.previousBrain),
  };
}

export function successionIsEmpty(info: SuccessionInfo): boolean {
  return !info.trustLevel && !info.currentVersion && !info.previousBrain;
}

export function bucketTotal(era: EraRecord): number {
  return era.buckets.reduce((sum, bucket) => sum + bucket.count, 0);
}

/* ------------------------------------------------------------- presentational */

export function EraIntegrityBadge({ integrity }: { integrity: boolean | null }) {
  const cls =
    integrity === true
      ? "border-moss/40 bg-moss/10 text-moss"
      : integrity === false
        ? "border-err/40 bg-err/10 text-err"
        : "border-line text-ink-soft";
  const text =
    integrity === true
      ? "Checksum matches"
      : integrity === false
        ? "Checksum differs"
        : "Not checked yet";
  return (
    <span
      data-testid="era-integrity"
      className={`shrink-0 rounded-full border px-2 py-0.5 text-xs ${cls}`}
    >
      <Help text="Shows whether the pod's stored checksum for this era matches its record. Differ means the record changed after it was written.">{text}</Help>
    </span>
  );
}

function MissingNote({ tool }: { tool: string }) {
  return (
    <p className="mt-2 text-xs text-ink-soft">
      This account cannot use <span className="font-mono">{tool}</span> on this pod.
    </p>
  );
}

export function EraCurrentSection({
  current,
  canRead,
}: {
  current: CurrentView;
  canRead: boolean;
}) {
  return (
    <section
      data-testid="era-current"
      className="mt-6 rounded-lg border border-line bg-surface p-4"
    >
      <h2 className="text-sm font-semibold">
        <Help text="The era that is open now: its one-line intent, start time, and counts of work, spending, social, milestone, and memory items.">Current era</Help>
      </h2>
      {!canRead ? (
        <MissingNote tool="era_current" />
      ) : current.kind === "refused" ? (
        <p
          role="alert"
          className="mt-2 rounded-md border border-err/40 bg-err/5 px-3 py-2 text-xs text-err"
        >
          Could not read the current era. {current.message}
        </p>
      ) : current.kind === "none" ? (
        <div className="mt-3">
          <EmptyState
            title="No open era"
            detail={
              <p className="mt-1 text-ink-soft">
                Start one below with one sentence about why this wake exists.
              </p>
            }
          />
        </div>
      ) : current.kind === "open" ? (
        <div className="mt-3 rounded-md border border-line bg-paper p-3">
          <div className="flex flex-wrap items-center gap-2">
            <p className="text-sm font-medium">{current.era.intent || "No intent recorded"}</p>
            <EraIntegrityBadge integrity={current.integrity} />
            <span className="ml-auto font-mono text-[10px] text-ink-soft">
              {current.era.id}
            </span>
          </div>
          <p className="mt-1 text-xs text-ink-soft">
            Started: {formatTime(current.era.startedAt) ?? "time not reported"}
          </p>
          <div className="mt-3 grid grid-cols-2 gap-2 sm:grid-cols-5">
            {current.era.buckets.map((bucket) => (
              <div
                key={bucket.key}
                data-testid={`era-bucket-${bucket.key}`}
                className="rounded border border-line bg-surface px-2 py-1.5"
              >
                <p className="text-[10px] uppercase tracking-wide text-ink-soft">
                  {bucket.label}
                </p>
                <p className="mt-0.5 text-sm font-semibold tabular-nums">
                  {bucket.count}
                  {bucket.overflow ? (
                    <span className="ml-1 text-[10px] font-normal text-ink-soft">capped</span>
                  ) : null}
                </p>
              </div>
            ))}
          </div>
          <p className="mt-2 text-xs text-ink-soft">
            {bucketTotal(current.era) === 0
              ? "No items recorded in this era yet."
              : `${bucketTotal(current.era)} ${bucketTotal(current.era) === 1 ? "item" : "items"} recorded in this era.`}
          </p>
        </div>
      ) : (
        <p className="mt-2 text-xs text-ink-soft">
          The current era has not loaded yet. Use Refresh to try again.
        </p>
      )}
    </section>
  );
}

export function EraHistorySection({
  eras,
  canRead,
  failure,
}: {
  eras: EraRecord[];
  canRead: boolean;
  failure: string | null;
}) {
  return (
    <section
      data-testid="era-history"
      className="mt-6 rounded-lg border border-line bg-surface p-4"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="text-sm font-semibold">
          <Help text="Closed eras, newest first. Each row keeps its intent, integrity badge, start and close times, and the note left for the next wake.">Past eras</Help>
        </h2>
        {canRead && !failure ? (
          <span className="text-[10px] text-ink-soft">
            {eras.length} archived {eras.length === 1 ? "era" : "eras"}
          </span>
        ) : null}
      </div>
      {!canRead ? (
        <MissingNote tool="era_list" />
      ) : failure ? (
        <p
          role="alert"
          className="mt-2 rounded-md border border-err/40 bg-err/5 px-3 py-2 text-xs text-err"
        >
          Could not read past eras. {failure}
        </p>
      ) : eras.length === 0 ? (
        <p className="mt-2 text-xs text-ink-soft">
          No past eras yet. Closed eras will appear here.
        </p>
      ) : (
        <ul className="mt-3 space-y-2">
          {eras.map((era) => (
            <li
              key={era.id}
              data-testid="era-history-row"
              className="rounded-md border border-line bg-paper px-3 py-2"
            >
              <div className="flex flex-wrap items-center gap-2">
                <span className="text-sm font-medium">{era.intent || "No intent recorded"}</span>
                <EraIntegrityBadge integrity={era.integrity} />
                <span className="ml-auto font-mono text-[10px] text-ink-soft">{era.id}</span>
              </div>
              <p className="mt-1 text-xs text-ink-soft">
                Started: {formatTime(era.startedAt) ?? "not reported"} · Closed:{" "}
                {formatTime(era.closedAt) ?? "not reported"}
              </p>
              <p className="mt-1.5 text-xs">
                {era.next ? (
                  <>
                    <span className="text-ink-soft">Note for the next wake: </span>
                    <span>{era.next}</span>
                  </>
                ) : (
                  <span className="text-ink-soft">No note was left for the next wake.</span>
                )}
              </p>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

export function EraTraceSection({
  trace,
  canRead,
  failure,
}: {
  trace: EraTrace | null;
  canRead: boolean;
  failure: string | null;
}) {
  return (
    <section
      data-testid="era-trace"
      className="mt-6 rounded-lg border border-line bg-surface p-4"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="text-sm font-semibold">
          <Help text="Execution spans recorded for this wake, with the failed steps and the slowest call. Recent steps list the newest spans first.">Activity trace</Help>
        </h2>
        {canRead && !failure && trace ? (
          <span className="text-[10px] text-ink-soft">This wake</span>
        ) : null}
      </div>
      {!canRead ? (
        <MissingNote tool="era_trace" />
      ) : failure ? (
        <p
          role="alert"
          className="mt-2 rounded-md border border-err/40 bg-err/5 px-3 py-2 text-xs text-err"
        >
          Could not read the activity trace. {failure}
        </p>
      ) : !trace || trace.count === 0 ? (
        <p className="mt-2 text-xs text-ink-soft">
          No activity has been recorded for this wake yet. Steps appear here as work runs.
        </p>
      ) : (
        <>
          <div className="mt-3 grid grid-cols-2 gap-2 sm:grid-cols-3">
            <div className="rounded border border-line bg-paper px-2 py-1.5">
              <p className="text-[10px] uppercase tracking-wide text-ink-soft">
                <Help text="Total execution spans the pod recorded for this wake.">Steps</Help>
              </p>
              <p className="mt-0.5 text-sm font-semibold tabular-nums">{trace.count}</p>
            </div>
            <div className="rounded border border-line bg-paper px-2 py-1.5">
              <p className="text-[10px] uppercase tracking-wide text-ink-soft">
                <Help text="Spans the pod marked as failed or that carry an error code.">Failed steps</Help>
              </p>
              <p className="mt-0.5 text-sm font-semibold tabular-nums">{trace.failures.length}</p>
            </div>
            <div className="rounded border border-line bg-paper px-2 py-1.5">
              <p className="text-[10px] uppercase tracking-wide text-ink-soft">
                <Help text="The span with the largest duration the pod reported for this wake.">Slowest step</Help>
              </p>
              <p className="mt-0.5 text-sm font-semibold">
                {trace.slowest
                  ? `${trace.slowest.verb}${
                      trace.slowest.durationMs !== null ? ` · ${trace.slowest.durationMs} ms` : ""
                    }`
                  : "none reported"}
              </p>
            </div>
          </div>
          {trace.eraId ? (
            <p className="mt-2 text-xs text-ink-soft">
              Era ID: <span className="font-mono text-[10px]">{trace.eraId}</span>
            </p>
          ) : null}
          {trace.failures.length > 0 ? (
            <div className="mt-3">
              <p className="text-[10px] font-semibold uppercase tracking-wide text-ink-soft">
                Failed steps
              </p>
              <ul className="mt-1 space-y-1">
                {trace.failures.map((f, i) => (
                  <li
                    key={`${f.id ?? "failed"}-${i}`}
                    className="rounded border border-err/40 bg-err/5 px-2 py-1 text-xs text-err"
                  >
                    {f.verb} ({f.subsystem})
                    {f.code ? ` — ${f.code}` : ""}
                  </li>
                ))}
              </ul>
            </div>
          ) : null}
          {trace.spans.length > 0 ? (
            <div className="mt-3">
              <p className="text-[10px] font-semibold uppercase tracking-wide text-ink-soft">
                Recent steps
              </p>
              <ul className="mt-1 space-y-1">
                {recentSpans(trace.spans).map((span) => {
                  const failed = span.ok === false || span.errorCode !== null;
                  return (
                    <li
                      key={span.id}
                      data-testid="era-span-row"
                      className="flex flex-wrap items-center gap-2 rounded border border-line bg-paper px-2 py-1 text-xs"
                    >
                      <span className="font-medium">{span.verb}</span>
                      <span className="text-ink-soft">{span.subsystem}</span>
                      <span className="text-ink-soft">
                        {span.durationMs !== null ? `${span.durationMs} ms` : "not finished"}
                      </span>
                      {failed ? (
                        <span className="rounded-full border border-err/40 bg-err/5 px-1.5 py-0.5 text-[10px] text-err">
                          failed{span.errorCode ? `: ${span.errorCode}` : ""}
                        </span>
                      ) : null}
                      <span className="ml-auto font-mono text-[10px] text-ink-soft">
                        {span.id}
                      </span>
                    </li>
                  );
                })}
              </ul>
            </div>
          ) : null}
        </>
      )}
    </section>
  );
}

export function EraSuccessionSection({
  info,
  canRead,
  failure,
}: {
  info: SuccessionInfo | null;
  canRead: boolean;
  failure: string | null;
}) {
  return (
    <section
      data-testid="era-succession"
      className="mt-6 rounded-lg border border-line bg-surface p-4"
    >
      <h2 className="text-sm font-semibold">
        <Help text="Succession passes trust level, brain version, and the previous brain name from one wake to the next.">Succession</Help>
      </h2>
      <p className="mt-1 text-xs text-ink-soft">
        How trust and brain history pass from one wake to the next.
      </p>
      {!canRead ? (
        <MissingNote tool="vant_succession_info" />
      ) : failure ? (
        <p
          role="alert"
          className="mt-2 rounded-md border border-err/40 bg-err/5 px-3 py-2 text-xs text-err"
        >
          Could not read succession details. {failure}
        </p>
      ) : !info || successionIsEmpty(info) ? (
        <p className="mt-2 text-xs text-ink-soft">
          No succession details are available yet.
        </p>
      ) : (
        <dl className="mt-3 grid gap-2 sm:grid-cols-3">
          <div className="rounded border border-line bg-paper px-3 py-2">
            <dt className="text-[10px] uppercase tracking-wide text-ink-soft">Trust level</dt>
            <dd className="mt-0.5 text-sm font-medium">{info.trustLevel ?? "not reported"}</dd>
          </div>
          <div className="rounded border border-line bg-paper px-3 py-2">
            <dt className="text-[10px] uppercase tracking-wide text-ink-soft">Brain version</dt>
            <dd className="mt-0.5 font-mono text-sm">{info.currentVersion ?? "not reported"}</dd>
          </div>
          <div className="rounded border border-line bg-paper px-3 py-2">
            <dt className="text-[10px] uppercase tracking-wide text-ink-soft">Previous brain</dt>
            <dd className="mt-0.5 text-sm font-medium">
              {info.previousBrain ?? "none recorded"}
            </dd>
          </div>
        </dl>
      )}
    </section>
  );
}

export function EraActions({
  caps,
  current,
  onChanged,
}: {
  caps: string[];
  current: CurrentView;
  onChanged: () => void;
}) {
  const canStart = caps.includes("era_start");
  const canClose = caps.includes("era_close");
  const [intent, setIntent] = useState("");
  const [nextText, setNextText] = useState("");
  const [confirmClose, setConfirmClose] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [banner, setBanner] = useState<{ kind: "ok" | "err"; text: string } | null>(null);

      const run = async (
    op: string,
    tool: string,
    args: Record<string, unknown>,
    successText: string,
    onOk: () => void,
  ) => {
    if (busy) return;
    setBusy(op);
    setBanner(null);
    const what = op === "start" ? "start the era" : "close the era";
    try {
      const raw = await exec(tool, args);
      const refusal = toolRefusalText(raw);
      if (refusal) {
        setBanner({ kind: "err", text: `Could not ${what}. ${refusal}` });
        return;
      }
      setBanner({ kind: "ok", text: successText });
      onOk();
      onChanged();
    } catch (err) {
      const msg =
        err instanceof ApiError
          ? err.message
          : err instanceof Error
            ? err.message
            : "The pod did not answer.";
      setBanner({ kind: "err", text: `Could not ${what}. ${msg}` });
    } finally {
      setBusy(null);
    }
  };

  const submitStart = () => {
    const args = eraStartArgs(intent);
    if (!args.intent) return;
    void run("start", "era_start", args, "New era started.", () => setIntent(""));
  };

  const submitClose = () => {
    if (!confirmClose) return;
    void run("close", "era_close", eraCloseArgs(nextText), "Era closed and saved to Past eras.", () => {
      setNextText("");
      setConfirmClose(false);
    });
  };

  return (
    <section
      id="era-actions"
      data-testid="era-actions"
      className="mt-6 rounded-lg border border-line bg-surface p-4"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="text-sm font-semibold">
          <Help text="Starts a new era when none is open, or closes and archives the open era with an optional note for the next wake.">Start or close an era</Help>
        </h2>
        <span className="text-[10px] text-ink-soft">
          Changes go to the pod. If the pod says no, its message appears here.
        </span>
      </div>

      {banner ? (
        <p
          role="status"
          className={
            banner.kind === "ok"
              ? "mt-3 break-words rounded-md border border-moss/40 bg-moss/10 px-3 py-2 text-xs text-moss"
              : "mt-3 break-words rounded-md border border-err/40 bg-err/5 px-3 py-2 text-xs text-err"
          }
        >
          {banner.text}
        </p>
      ) : null}

      {current.kind === "none" ? (
        canStart ? (
          <form
            className="mt-3"
            onSubmit={(e) => {
              e.preventDefault();
              submitStart();
            }}
          >
            <h3 className="text-sm font-medium">Start a new era</h3>
            <FieldLabel
              className="mt-2 block text-[10px] font-semibold uppercase tracking-wider text-ink-soft"
              label={<>Reason for this wake</>}
              help="One sentence that becomes the title of the open era. Required; up to 280 characters."
            >
              <input
                value={intent}
                onChange={(e) => setIntent(e.target.value)}
                placeholder="Why this wake exists"
                maxLength={280}
                className="mt-1 w-full rounded border border-line bg-paper px-2 py-1 text-sm outline-none focus:border-accent"
              />
            </FieldLabel>
            <p className="mt-1 text-xs text-ink-soft">
              Use one sentence. It becomes the title shown for the open era.
            </p>
            <Help text="Opens the new era on the pod with the reason you entered. Only one era can be open at a time.">
              <button
                type="submit"
                disabled={busy !== null || !intent.trim()}
                className="mt-3 rounded bg-accent px-3 py-1.5 text-sm text-paper hover:bg-accent-deep disabled:opacity-50"
              >
                {busy === "start" ? "Starting…" : "Start era"}
              </button>
            </Help>
            {!intent.trim() && busy === null ? (
              <p className="mt-1 text-xs text-ink-soft">Enter a reason to start the era.</p>
            ) : null}
          </form>
        ) : (
          <MissingNote tool="era_start" />
        )
      ) : current.kind === "open" ? (
        canClose ? (
          <form
            className="mt-3"
            onSubmit={(e) => {
              e.preventDefault();
              submitClose();
            }}
          >
            <h3 className="text-sm font-medium">Close the open era</h3>
            <p className="mt-1 text-xs text-ink-soft">
              This saves the era and its summary to Past eras. You can add one sentence
              to tell the next wake where to start.
            </p>
            <FieldLabel
              className="mt-2 block text-[10px] font-semibold uppercase tracking-wider text-ink-soft"
              label={<>Note for the next wake (optional)</>}
              help="Optional sentence saved with the closed era to tell the next wake where to start. Up to 400 characters."
            >
              <input
                value={nextText}
                onChange={(e) => setNextText(e.target.value)}
                placeholder="Where should the next wake start?"
                maxLength={400}
                className="mt-1 w-full rounded border border-line bg-paper px-2 py-1 text-sm outline-none focus:border-accent"
              />
            </FieldLabel>
            <CheckboxLabel
              className="mt-3 flex items-start gap-2 text-xs"
              label={<>I understand this closes the open era and saves it to Past eras.</>}
              help="Closing archives the current era and opens the floor for a new one. Tick this to enable the Close era button."
            >
              <input
                type="checkbox"
                checked={confirmClose}
                onChange={(e) => setConfirmClose(e.target.checked)}
                className="mt-0.5"
              />
            </CheckboxLabel>
            <Help text="Closes the open era and saves it to Past eras with your optional note. This change goes to the pod.">
              <button
                type="submit"
                disabled={busy !== null || !confirmClose}
                className="mt-3 rounded bg-accent px-3 py-1.5 text-sm text-paper hover:bg-accent-deep disabled:opacity-50"
              >
                {busy === "close" ? "Closing…" : "Close era"}
              </button>
            </Help>
            {!confirmClose && busy === null ? (
              <p className="mt-1 text-xs text-ink-soft">Tick the box to enable Close era.</p>
            ) : null}
            {canStart ? (
              <p className="mt-2 text-xs text-ink-soft">
                Only one era can be open at a time. Close this one before you start another.
              </p>
            ) : null}
          </form>
        ) : (
          <MissingNote tool="era_close" />
        )
      ) : (
        <p className="mt-2 text-xs text-ink-soft">
          Actions will appear after the current era loads. Use Refresh to try again.
        </p>
      )}

      {current.kind !== "none" && current.kind !== "open" && !canStart && !canClose ? (
        <p className="mt-2 text-xs text-ink-soft">
          You cannot start or close eras on this pod.
        </p>
      ) : null}
    </section>
  );
}

/* ------------------------------------------------------------- module */

function SummaryCard({ label, value, help }: { label: string; value: string; help: string }) {
  return (
    <div className="rounded-lg border border-line bg-surface p-3">
      <p className="text-[10px] font-semibold uppercase tracking-wider text-ink-soft">
        <Help text={help}>{label}</Help>
      </p>
      <p className="mt-1 text-xl font-semibold tabular-nums">{value}</p>
    </div>
  );
}

function EraBody({ caps }: { caps: string[] }) {
  const canCurrent = caps.includes("era_current");
  const canList = caps.includes("era_list");
  const canTrace = caps.includes("era_trace");
  const canSuccession = caps.includes("vant_succession_info");

  const [attempt, setAttempt] = useState(0);
  const [loading, setLoading] = useState(true);
  const [loaded, setLoaded] = useState(false);
  const [failure, setFailure] = useState<Failure | null>(null);
  const [current, setCurrent] = useState<CurrentView>({ kind: "unknown" });
  const [archives, setArchives] = useState<EraRecord[]>([]);
  const [archivesFailure, setArchivesFailure] = useState<string | null>(null);
  const [trace, setTrace] = useState<EraTrace | null>(null);
  const [traceFailure, setTraceFailure] = useState<string | null>(null);
  const [succession, setSuccession] = useState<SuccessionInfo | null>(null);
  const [successionFailure, setSuccessionFailure] = useState<string | null>(null);

  const reload = useCallback(() => setAttempt((n) => n + 1), []);

  useEffect(() => {
    let alive = true;
    setLoading(true);
    setFailure(null);
    setArchivesFailure(null);
    setTraceFailure(null);
    setSuccessionFailure(null);
    Promise.all([
      canCurrent ? exec("era_current", {}) : Promise.resolve(null),
      canList ? exec("era_list", {}) : Promise.resolve(null),
      canTrace ? exec("era_trace", {}) : Promise.resolve(null),
      canSuccession ? exec("vant_succession_info", {}) : Promise.resolve(null),
    ])
      .then(([currentRaw, listRaw, traceRaw, successionRaw]) => {
        if (!alive) return;
        setCurrent(canCurrent ? normalizeCurrent(currentRaw) : { kind: "unknown" });

        if (!canList) {
          setArchives([]);
        } else {
          const refusal = toolRefusalText(listRaw);
          if (refusal) {
            setArchives([]);
            setArchivesFailure(refusal);
          } else {
            setArchives(normalizeArchivedEras(listRaw));
          }
        }

        if (!canTrace) {
          setTrace(null);
        } else {
          const refusal = toolRefusalText(traceRaw);
          if (refusal) {
            setTrace(null);
            setTraceFailure(refusal);
          } else {
            setTrace(normalizeTrace(traceRaw));
          }
        }

        if (!canSuccession) {
          setSuccession(null);
        } else {
          const refusal = toolRefusalText(successionRaw);
          if (refusal) {
            setSuccession(null);
            setSuccessionFailure(refusal);
          } else {
            setSuccession(normalizeSuccession(successionRaw));
          }
        }
        setLoading(false);
        setLoaded(true);
      })
      .catch((err: unknown) => {
        if (!alive) return;
        setFailure(asFailure(err));
        setLoading(false);
      });
    return () => {
      alive = false;
    };
  }, [attempt, canCurrent, canList, canTrace, canSuccession]);

  const firstLoad = loading && !loaded;
  const currentLabel = firstLoad
    ? "—"
    : current.kind === "open"
      ? "Open"
      : current.kind === "none"
        ? "None"
        : "—";
  const archivesCount = canList && !archivesFailure && !firstLoad ? String(archives.length) : "—";
  const traceCount = canTrace && !traceFailure && !firstLoad && trace ? String(trace.count) : "—";
  const trust = canSuccession && !successionFailure && !firstLoad && succession?.trustLevel
    ? succession.trustLevel
    : "—";

  return (
    <div>
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h1 className="text-lg font-semibold"><Help text="Follows each wake through eras: the intent, recorded activity, archived history, and succession details.">Eras</Help></h1>
          <p className="mt-1 text-sm text-ink-soft">
            Follow each wake: what it set out to do, what it carried, and the note
            left for the next wake.
          </p>
        </div>
        <Help text="Reads the current era, past eras, activity trace, and succession details again from the pod.">
          <button
            type="button"
            onClick={reload}
            disabled={loading}
            className="rounded border border-line px-2 py-1 text-xs hover:bg-ink/5 disabled:opacity-50"
          >
            {loading ? "Refreshing…" : "Refresh"}
          </button>
        </Help>
      </div>

      {firstLoad ? (
        <div className="mt-4">
          <PanelSkeleton rows={4} />
        </div>
      ) : failure ? (
        isNetworkFailure(failure) ? (
          <NotConnected why="The pod is not reachable, so eras cannot be shown." />
        ) : (
          <Refusal error={failure} onRetry={reload} />
        )
      ) : (
        <>
          <div className="mt-4 grid gap-3 sm:grid-cols-4">
            <SummaryCard label="Current era" value={currentLabel} help="Open, None, or a dash when the pod has not answered yet." />
            <SummaryCard label="Past eras" value={archivesCount} help="Number of closed eras the pod returned for this brain." />
            <SummaryCard label="Recorded steps" value={traceCount} help="Number of execution spans reported for this wake." />
            <SummaryCard label="Trust level" value={trust} help="Current trust level recorded by succession for this brain." />
          </div>

          <EraCurrentSection current={current} canRead={canCurrent} />
          <EraActions caps={caps} current={current} onChanged={reload} />
          <EraHistorySection eras={archives} canRead={canList} failure={archivesFailure} />
          <EraTraceSection trace={trace} canRead={canTrace} failure={traceFailure} />
          <EraSuccessionSection
            info={succession}
            canRead={canSuccession}
            failure={successionFailure}
          />
        </>
      )}
    </div>
  );
}

export default function Era() {
  const open = useDoorOpen();
  const operatorSeat = useOperatorSeat();
  const toolsQ = useToolsQuery();

  if (!open) {
    return (
      <div>
        <h1 className="text-lg font-semibold"><Help text="Follows each wake through eras: the intent, recorded activity, archived history, and succession details.">Eras</Help></h1>
        <p className="mt-1 text-sm text-ink-soft">
          Follow each wake: what it set out to do, what it carried, and the note
          left for the next wake.
        </p>
        <NotConnected why="No account is signed in yet. Sign in to see eras and succession." />
      </div>
    );
  }
  if (!operatorSeat) {
    return (
      <div>
        <h1 className="text-lg font-semibold"><Help text="Follows each wake through eras: the intent, recorded activity, archived history, and succession details.">Eras</Help></h1>
        <p className="mt-1 text-sm text-ink-soft">
          Follow each wake: what it set out to do, what it carried, and the note
          left for the next wake.
        </p>
        <div className="mt-4 rounded-lg border border-line bg-surface p-4 text-sm">
          <p className="font-medium">Managing eras needs admin access</p>
          <p className="mt-1 text-ink-soft">
            Your current seat cannot view or change eras. Sign in with an admin
            account and bind an operator seat in Settings to view them.
          </p>
        </div>
      </div>
    );
  }
  if (toolsQ.isError) {
    const e = toolsQ.error as ApiError;
    if (e.kind === "network") {
      return (
        <div>
          <h1 className="text-lg font-semibold"><Help text="Follows each wake through eras: the intent, recorded activity, archived history, and succession details.">Eras</Help></h1>
          <p className="mt-1 text-sm text-ink-soft">
            Follow each wake: what it set out to do, what it carried, and the note
            left for the next wake.
          </p>
          <NotConnected why="The pod is not reachable, so eras cannot be shown." />
        </div>
      );
    }
    return <Refusal error={e} onRetry={() => toolsQ.refetch()} />;
  }
  if (toolsQ.isPending) {
    return (
      <div>
        <h1 className="text-lg font-semibold"><Help text="Follows each wake through eras: the intent, recorded activity, archived history, and succession details.">Eras</Help></h1>
        <p className="mt-1 text-sm text-ink-soft">
          Follow each wake: what it set out to do, what it carried, and the note
          left for the next wake.
        </p>
        <PanelSkeleton rows={4} />
      </div>
    );
  }

  const allTools = toolsQ.data?.tools ?? [];
  const caps = allTools
    .filter(
      (t) =>
        typeof t.name === "string" &&
        t.allowed !== false &&
        (ERA_TOOL_NAMES as readonly string[]).includes(t.name),
    )
    .map((t) => t.name);
  if (caps.length === 0) {
    return (
      <div>
        <h1 className="text-lg font-semibold"><Help text="Follows each wake through eras: the intent, recorded activity, archived history, and succession details.">Eras</Help></h1>
        <p className="mt-1 text-sm text-ink-soft">
          Follow each wake: what it set out to do, what it carried, and the note
          left for the next wake.
        </p>
        <NotConnected why="This account cannot use the era pages on this pod yet." />
      </div>
    );
  }

  return <EraBody caps={caps} />;
}
