import { useEffect, useState } from "react";
import { ApiError, exec } from "../../api";
import { Refusal } from "../../frame/Refusal";
import {
  NotConnected,
  useDoorOpen,
  useOperatorSeat,
  useToolsQuery,
  toolsByPrefix,
} from "../../frame/conn";
import { EmptyState, PanelSkeleton } from "../../frame/ui";

/**
 * Module: schedules. A read-only view of the pod's timer jobs.
 *
 * The pod's cron_list returns the jobs held by the CURRENT process. It does
 * not return an interval or a next-run time, so this page never invents one.
 * Creating, running, removing, and renewing jobs stays on the pod host CLI;
 * the page names those commands and the one-shot caveat plainly.
 */

const INTRO =
  "See the jobs this pod runs on a timer. The list comes from the pod's current process, so jobs held by another process do not appear here.";

export interface CronJob {
  id: string;
  enabled: boolean;
  runs: number;
  failures: number;
  lastRun: number;
  lastOutcome: string | null;
  brain: string | null;
  skips: number;
  lease: Record<string, unknown> | null;
  authority: Record<string, unknown> | null;
  interval?: number;
  nextRun?: number;
  raw: Record<string, unknown>;
}

type LoadState =
  | { s: "loading" }
  | { s: "ok"; jobs: CronJob[] }
  | { s: "down"; problem: ApiError | { message: string; status?: number } };

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function text(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function count(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0
    ? Math.floor(value)
    : 0;
}

function unwrap(raw: unknown): unknown {
  let value = raw;
  for (let i = 0; i < 2; i += 1) {
    if (!isRecord(value) || !("result" in value)) break;
    value = value.result;
  }
  return value;
}

/** Read the pod's { jobs } answer, or null when the shape is not a list. */
export function normalizeJobs(raw: unknown): CronJob[] | null {
  const value = unwrap(raw);
  const rows = Array.isArray(value)
    ? value
    : isRecord(value) && Array.isArray(value.jobs)
      ? value.jobs
      : null;
  if (!rows) return null;

  const jobs: CronJob[] = [];
  for (const row of rows) {
    if (!isRecord(row)) continue;
    const id = text(row.id);
    if (!id) continue;
    jobs.push({
      id,
      enabled: row.enabled !== false,
      runs: count(row.runs),
      failures: count(row.failures),
      lastRun: count(row.lastRun),
      lastOutcome: text(row.lastOutcome),
      brain: text(row.brain),
      skips: count(row.skips),
      lease: isRecord(row.lease) ? row.lease : null,
      authority: isRecord(row.authority) ? row.authority : null,
      ...(typeof row.interval === "number" && Number.isFinite(row.interval)
        ? { interval: row.interval }
        : {}),
      ...(typeof row.nextRun === "number" && Number.isFinite(row.nextRun)
        ? { nextRun: row.nextRun }
        : {}),
      raw: row,
    });
  }
  return jobs;
}

/** Human interval for pods that return one; null when it is not usable. */
export function formatInterval(ms: unknown): string | null {
  const value = typeof ms === "number" ? ms : typeof ms === "string" ? Number(ms) : NaN;
  if (!Number.isFinite(value) || value < 1000) return null;
  const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;
  if (value % 3_600_000 === 0) return `every ${plural(value / 3_600_000, "hour")}`;
  if (value % 60_000 === 0) return `every ${plural(value / 60_000, "minute")}`;
  if (value % 1000 === 0) return `every ${plural(value / 1000, "second")}`;
  return `every ${value} ms`;
}

/** A stable, readable time; 0 means the job has never run. */
export function formatWhen(ms: unknown): string {
  const value = typeof ms === "number" ? ms : NaN;
  if (!Number.isFinite(value) || value <= 0) return "never";
  try {
    return new Date(value).toISOString().replace("T", " ").replace(/\.\d{3}Z$/, " UTC");
  } catch {
    return "unknown";
  }
}

/** Plain words for the authority block the pod returns. */
export function authoritySummary(authority: Record<string, unknown> | null): string | null {
  if (!authority) return null;
  if (authority.legacy === true) {
    return "Legacy job: the process posture decides what it may do.";
  }
  const creator = text(authority.creator) ?? "unknown";
  const caps = Array.isArray(authority.capabilities)
    ? authority.capabilities.filter((cap): cap is string => typeof cap === "string" && !!cap.trim())
    : null;
  const capText =
    caps === null ? "root" : caps.length > 0 ? caps.join(", ") : "no capabilities";
  const expiresAt = typeof authority.expiresAt === "number" ? authority.expiresAt : null;
  const expiry =
    expiresAt === null
      ? "no expiry"
      : authority.expired === true
        ? `expired ${formatWhen(expiresAt)}`
        : `until ${formatWhen(expiresAt)}`;
  return `Created by ${creator} with ${capText}; ${expiry}.`;
}

/** Plain words for a held lease, or null when nobody holds it. */
export function leaseSummary(lease: Record<string, unknown> | null): string | null {
  if (!lease || lease.held !== true) return null;
  const holder = isRecord(lease.holder) ? lease.holder : null;
  const pid =
    holder && (typeof holder.pid === "number" || typeof holder.pid === "string")
      ? String(holder.pid)
      : null;
  const until =
    typeof lease.expiresAt === "number" && lease.expiresAt > 0
      ? ` until ${formatWhen(lease.expiresAt)}`
      : "";
  if (lease.expired === true) {
    return `Lease expired${pid ? ` (pid ${pid})` : ""}; the next run may take over.`;
  }
  return `Held${pid ? ` by pid ${pid}` : ""}${until}.`;
}

function CliNote() {
  return (
    <div className="mt-4 rounded-lg border border-line bg-surface p-4 text-sm">
      <p className="font-medium">Where schedules live</p>
      <p className="mt-1 text-ink-soft">
        This list is the current pod process. A job added with the CLI is
        one-shot and does not persist after that command exits. For a durable
        schedule, use a long-lived process or a real crontab entry.
      </p>
      <p className="mt-2 text-xs text-ink-soft">
        On the pod host: <code>vant cron list</code>,{" "}
        <code>vant cron add 10m &quot;&lt;command&gt;&quot;</code>,{" "}
        <code>vant cron run &lt;id&gt;</code>,{" "}
        <code>vant cron remove &lt;id&gt;</code>, and{" "}
        <code>vant cron grant &lt;id&gt; --for 30d --by &lt;you&gt;</code>.
      </p>
    </div>
  );
}

function JobRow({ job }: { job: CronJob }) {
  const interval = formatInterval(job.interval);
  const lease = leaseSummary(job.lease);
  const authority = authoritySummary(job.authority);
  return (
    <li
      className="rounded-lg border border-line bg-surface px-3 py-3 text-sm"
      data-testid="schedule-row"
    >
      <div className="flex flex-wrap items-baseline gap-x-2 gap-y-1">
        <span className="break-all font-mono text-xs font-medium">{job.id}</span>
        <span
          className={
            job.enabled
              ? "rounded-full border border-moss/40 bg-moss/10 px-2 py-0.5 text-[10px] text-moss"
              : "rounded-full border border-line px-2 py-0.5 text-[10px] text-ink-soft"
          }
        >
          {job.enabled ? "Enabled" : "Paused"}
        </span>
        {interval ? <span className="text-xs text-ink-soft">{interval}</span> : null}
        {job.brain ? (
          <span className="text-[10px] text-ink-soft">Brain: {job.brain}</span>
        ) : null}
      </div>
      <p className="mt-1 text-xs text-ink-soft">
        Runs: {job.runs} · Last run: {formatWhen(job.lastRun)} · Outcome:{" "}
        {job.lastOutcome ?? "not reported"}
        {job.failures > 0 ? ` · Failures: ${job.failures}` : ""}
        {job.skips > 0 ? ` · Skipped: ${job.skips}` : ""}
      </p>
      {job.nextRun ? (
        <p className="mt-1 text-xs text-ink-soft">Next run: {formatWhen(job.nextRun)}</p>
      ) : null}
      {lease ? <p className="mt-1 text-xs text-ink-soft">{lease}</p> : null}
      {authority ? <p className="mt-1 text-xs text-ink-soft">{authority}</p> : null}
      <details className="mt-2 text-[10px] text-ink-soft">
        <summary className="cursor-pointer">Details</summary>
        <pre className="mt-1 overflow-x-auto whitespace-pre-wrap break-words rounded bg-paper p-2 font-mono text-[10px]">
          {JSON.stringify(job.raw, null, 2)}
        </pre>
      </details>
    </li>
  );
}

function SchedulesBody() {
  const [attempt, setAttempt] = useState(0);
  const [state, setState] = useState<LoadState>({ s: "loading" });

  useEffect(() => {
    let alive = true;
    setState({ s: "loading" });
    exec("cron_list", {})
      .then((raw) => {
        if (!alive) return;
        const jobs = normalizeJobs(raw);
        if (jobs === null) {
          setState({
            s: "down",
            problem: { message: "The pod sent a schedule list this page could not read." },
          });
        } else {
          setState({ s: "ok", jobs });
        }
      })
      .catch((err: unknown) => {
        if (!alive) return;
        setState({
          s: "down",
          problem:
            err instanceof ApiError
              ? err
              : { message: err instanceof Error ? err.message : String(err) },
        });
      });
    return () => {
      alive = false;
    };
  }, [attempt]);

  const refresh = () => setAttempt((n) => n + 1);
  const jobs = state.s === "ok" ? state.jobs : [];
  const enabled = jobs.filter((job) => job.enabled).length;

  return (
    <div>
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h1 className="text-lg font-semibold">Schedules</h1>
          <p className="mt-1 text-sm text-ink-soft">{INTRO}</p>
        </div>
        <button
          type="button"
          data-testid="schedules-refresh"
          onClick={refresh}
          disabled={state.s === "loading"}
          className="rounded border border-line px-2 py-1 text-xs hover:bg-ink/5 disabled:opacity-50"
        >
          {state.s === "loading" ? "Refreshing…" : "Refresh"}
        </button>
      </div>

      {state.s === "loading" ? (
        <div className="mt-4">
          <PanelSkeleton rows={3} />
        </div>
      ) : null}

      {state.s === "down" ? (
        state.problem instanceof ApiError && state.problem.kind === "network" ? (
          <div className="mt-4">
            <NotConnected why="The pod is not reachable, so schedules cannot be shown." />
          </div>
        ) : (
          <div className="mt-4">
            <Refusal error={state.problem} onRetry={refresh} />
          </div>
        )
      ) : null}

      {state.s === "ok" && jobs.length === 0 ? (
        <div className="mt-4">
          <EmptyState
            title="No schedules in this process"
            detail={
              <p className="mt-1 text-ink-soft">
                The pod has no timer jobs in this process. Create one on the pod
                host with <code>vant cron add 10m &quot;&lt;command&gt;&quot;</code>.
                A CLI add is one-shot; for a durable schedule use a long-lived
                process or a real crontab entry.
              </p>
            }
          />
        </div>
      ) : null}

      {state.s === "ok" && jobs.length > 0 ? (
        <>
          <p className="mt-4 text-xs text-ink-soft">
            {jobs.length} schedule{jobs.length === 1 ? "" : "s"} · {enabled} enabled
          </p>
          <ul className="mt-2 space-y-2">
            {jobs.map((job) => (
              <JobRow key={job.id} job={job} />
            ))}
          </ul>
        </>
      ) : null}

      <CliNote />
    </div>
  );
}

export default function Schedules() {
  const open = useDoorOpen();
  const operatorSeat = useOperatorSeat();
  const toolsQ = useToolsQuery();

  if (!open) {
    return (
      <div>
        <h1 className="text-lg font-semibold">Schedules</h1>
        <p className="mt-1 text-sm text-ink-soft">{INTRO}</p>
        <div className="mt-4">
          <NotConnected why="No account is signed in yet. Sign in to see schedules." />
        </div>
      </div>
    );
  }

  if (!operatorSeat) {
    return (
      <div>
        <h1 className="text-lg font-semibold">Schedules</h1>
        <p className="mt-1 text-sm text-ink-soft">{INTRO}</p>
        <div className="mt-4 rounded-lg border border-line bg-surface p-4 text-sm">
          <p className="font-medium">Reading schedules needs admin access</p>
          <p className="mt-1 text-ink-soft">
            Your current seat cannot read the pod&apos;s schedules. Sign in with
            an admin account and bind an operator seat in Settings to view them.
          </p>
        </div>
      </div>
    );
  }

  if (toolsQ.isError) {
    const error = toolsQ.error as ApiError;
    return (
      <div>
        <h1 className="text-lg font-semibold">Schedules</h1>
        <p className="mt-1 text-sm text-ink-soft">{INTRO}</p>
        <div className="mt-4">
          {error.kind === "network" ? (
            <NotConnected why="The pod is not reachable, so schedules cannot be shown." />
          ) : (
            <Refusal error={error} onRetry={() => toolsQ.refetch()} />
          )}
        </div>
      </div>
    );
  }

  if (toolsQ.isPending) {
    return (
      <div>
        <h1 className="text-lg font-semibold">Schedules</h1>
        <p className="mt-1 text-sm text-ink-soft">{INTRO}</p>
        <div className="mt-4">
          <PanelSkeleton rows={3} />
        </div>
      </div>
    );
  }

  const caps = toolsByPrefix(toolsQ.data, "cron_");
  if (!caps.some((cap) => cap.name === "cron_list")) {
    return (
      <div>
        <h1 className="text-lg font-semibold">Schedules</h1>
        <p className="mt-1 text-sm text-ink-soft">{INTRO}</p>
        <div className="mt-4">
          <NotConnected why="This account cannot read schedules on this pod. Use vant cron list on the pod host instead." />
        </div>
        <CliNote />
      </div>
    );
  }

  return <SchedulesBody />;
}
