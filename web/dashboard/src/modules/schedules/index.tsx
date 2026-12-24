import { useEffect, useState, type FormEvent } from "react";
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
import { Help } from "../../frame/Tooltip";
import { actionResult } from "../../lib/action-result";
import { CheckboxLabel, FieldLabel } from "../../frame/FieldLabel";

/**
 * Module: schedules. Read and manage the pod's timer jobs.
 *
 * The pod's cron_list returns the jobs held by the CURRENT process. It does
 * not return an interval or a next-run time, so this page never invents one.
 * An operator seat can create a log-only timer, run one now, or cancel one.
 * The CLI remains available for real jobs and durable host schedules; the
 * page states the one-shot caveat plainly.
 */

const INTRO =
  "See and manage the jobs this pod runs on a timer. The list comes from the pod's current process. The create form makes a log-only timer, not a task.";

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

export type ActionOutcome = { text: string; bad: boolean };

/** Validate the create form before any wire call. */
export function scheduleArgs(
  id: string,
  intervalText: string,
  enabled: boolean,
): { ok: true; args: { id: string; interval: number; enabled: boolean } } | { ok: false; error: string } {
  const clean = id.trim();
  if (!clean) return { ok: false, error: "Enter a job ID." };
  if (clean.length > 100) return { ok: false, error: "Use 100 characters or fewer for the job ID." };
  const interval = Number(intervalText.trim());
  if (!Number.isInteger(interval) || interval < 1000 || interval > 86_400_000) {
    return { ok: false, error: "Use a whole number of milliseconds from 1000 to 86400000." };
  }
  return { ok: true, args: { id: clean, interval, enabled } };
}

/** Validate a run or cancel action before any wire call. */
export function jobArgs(
  id: string,
): { ok: true; args: { id: string } } | { ok: false; error: string } {
  const clean = id.trim();
  if (!clean) return { ok: false, error: "Enter a job ID." };
  return { ok: true, args: { id: clean } };
}

/** Turn a cron answer into a plain result or a typed refusal. */
export function actionOutcome(raw: unknown, successText = "The pod accepted the action."): ActionOutcome {
  return actionResult(raw, {
    successText,
    notFoundText: "The pod did not find that job.",
  });
}

function CliNote() {
  return (
    <div className="mt-4 rounded-lg border border-line bg-surface p-4 text-sm">
      <Help text="The Schedules page reads and changes only timers held by the running pod process. For durable or real command jobs, use the pod host CLI or a real crontab entry.">
        <p className="font-medium">Where schedules live</p>
      </Help>
      <p className="mt-1 text-ink-soft">
        This list is the current pod process. A job created here is a log-only
        timer. A CLI add is one-shot and does not persist after that command
        exits. For a real task or a durable schedule, use the pod host CLI or a
        real crontab entry.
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

export function ScheduleForm({
  canSchedule,
  onChanged,
}: {
  canSchedule: boolean;
  onChanged: () => void;
}) {
  const [id, setId] = useState("");
  const [intervalText, setIntervalText] = useState("60000");
  const [enabled, setEnabled] = useState(true);
  const [busy, setBusy] = useState(false);
  const [out, setOut] = useState<ActionOutcome | null>(null);

  if (!canSchedule) return null;

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const built = scheduleArgs(id, intervalText, enabled);
    if (!built.ok) {
      setOut({ text: built.error, bad: true });
      return;
    }
    setBusy(true);
    try {
      const raw = await exec("cron_schedule", built.args);
      const outcome = actionOutcome(raw, "Log-only timer saved.");
      setOut(outcome);
      if (!outcome.bad) onChanged();
    } catch (err) {
      setOut({
        text: err instanceof ApiError ? err.message : err instanceof Error ? err.message : String(err),
        bad: true,
      });
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="mt-4 rounded-lg border border-line bg-surface p-4 text-sm" data-testid="schedule-create">
      <Help text="cron_schedule creates a timer that only writes a log line. It cannot run a command or task. A pod refusal is shown below the form.">
        <h2 className="font-semibold">Create a log-only timer</h2>
      </Help>
      <p className="mt-1 text-xs text-ink-soft">
        The door&apos;s <code>cron_schedule</code> only writes a log line. It does not
        run a command or task. Use the pod host CLI for real jobs.
      </p>
      <form className="mt-3 grid gap-3 sm:grid-cols-3" onSubmit={submit}>
        <FieldLabel
          className="text-xs font-medium text-ink-soft"
          label={<><span>Job ID</span></>}
          help="A unique name for the timer, up to 100 characters. It identifies the job in the list and in cron_run and cron_cancel calls."
        >
          <input
            value={id}
            onChange={(event) => setId(event.target.value)}
            placeholder="nightly-check"
            className="mt-1 w-full rounded border border-line bg-paper px-2 py-1.5 text-sm"
          />
        </FieldLabel>
        <FieldLabel
          className="text-xs font-medium text-ink-soft"
          label={<><span>Interval (ms)</span></>}
          help="Whole milliseconds between runs, from 1000 to 86400000. For example, 60000 is one minute."
        >
          <input
            value={intervalText}
            onChange={(event) => setIntervalText(event.target.value)}
            inputMode="numeric"
            placeholder="60000"
            className="mt-1 w-full rounded border border-line bg-paper px-2 py-1.5 text-sm"
          />
        </FieldLabel>
        <CheckboxLabel
          className="flex items-end gap-2 pb-1 text-xs font-medium text-ink-soft"
          label={<><span>Start enabled</span></>}
          help="When checked, the timer starts enabled. Uncheck to create it paused."
        >
          <input
            type="checkbox"
            checked={enabled}
            onChange={(event) => setEnabled(event.target.checked)}
          />
        </CheckboxLabel>
        <Help text="Creates the timer with cron_schedule in this pod process. The answer or refusal appears below.">
          <button
            type="submit"
            disabled={busy}
            className="rounded bg-accent px-3 py-1.5 text-sm font-medium text-paper hover:bg-accent-deep disabled:opacity-50 sm:col-span-3 sm:w-fit"
          >
            {busy ? "Creating…" : "Create log-only timer"}
          </button>
        </Help>
      </form>
      {out ? (
        <p
          role={out.bad ? "alert" : "status"}
          aria-live="polite"
          className={`mt-2 break-words rounded border px-2 py-1.5 text-xs ${out.bad ? "border-err/40 text-err" : "border-line"}`}
        >
          {out.text}
        </p>
      ) : null}
    </section>
  );
}

export function JobRow({
  job,
  canRun,
  canCancel,
  onChanged,
}: {
  job: CronJob;
  canRun: boolean;
  canCancel: boolean;
  onChanged: () => void;
}) {
  const interval = formatInterval(job.interval);
  const lease = leaseSummary(job.lease);
  const authority = authoritySummary(job.authority);
  const [busy, setBusy] = useState<"run" | "cancel" | null>(null);
  const [confirming, setConfirming] = useState(false);
  const [out, setOut] = useState<ActionOutcome | null>(null);

  async function runNow() {
    setBusy("run");
    try {
      const raw = await exec("cron_run", { id: job.id });
      const outcome = actionOutcome(raw, "The job ran now.");
      setOut(outcome);
      if (!outcome.bad) onChanged();
    } catch (err) {
      setOut({
        text: err instanceof ApiError ? err.message : err instanceof Error ? err.message : String(err),
        bad: true,
      });
    } finally {
      setBusy(null);
    }
  }

  async function cancel() {
    if (!confirming) {
      setConfirming(true);
      return;
    }
    setBusy("cancel");
    try {
      const raw = await exec("cron_cancel", { id: job.id });
      const outcome = actionOutcome(raw, "The job was cancelled.");
      setOut(outcome);
      if (!outcome.bad) onChanged();
    } catch (err) {
      setOut({
        text: err instanceof ApiError ? err.message : err instanceof Error ? err.message : String(err),
        bad: true,
      });
    } finally {
      setBusy(null);
      setConfirming(false);
    }
  }

  return (
    <li
      className="rounded-lg border border-line bg-surface px-3 py-3 text-sm"
      data-testid="schedule-row"
    >
      <div className="flex flex-wrap items-baseline gap-x-2 gap-y-1">
        <Help text="The job ID used to run or cancel this timer.">
          <span className="break-all font-mono text-xs font-medium">{job.id}</span>
        </Help>
        <Help text={job.enabled ? "The timer is enabled and can fire on its interval." : "The timer is paused and will not fire until enabled again."}>
          <span
            className={
              job.enabled
                ? "rounded-full border border-moss/40 bg-moss/10 px-2 py-0.5 text-[10px] text-moss"
                : "rounded-full border border-line px-2 py-0.5 text-[10px] text-ink-soft"
            }
          >
            {job.enabled ? "Enabled" : "Paused"}
          </span>
        </Help>
        {interval ? (
          <Help text="The interval the pod reported for this timer.">
            <span className="text-xs text-ink-soft">{interval}</span>
          </Help>
        ) : null}
        {job.brain ? (
          <Help text="The brain this timer is bound to. A brain-bound timer only fires when its brain is active.">
            <span className="text-[10px] text-ink-soft">Brain: {job.brain}</span>
          </Help>
        ) : null}
      </div>
      <Help text="Run counts and the last outcome as the pod reports them. A missing outcome means the pod did not record one for the last run.">
        <p className="mt-1 text-xs text-ink-soft">
          Runs: {job.runs} · Last run: {formatWhen(job.lastRun)} · Outcome:{" "}
          {job.lastOutcome ?? "not reported"}
          {job.failures > 0 ? ` · Failures: ${job.failures}` : ""}
          {job.skips > 0 ? ` · Skipped: ${job.skips}` : ""}
        </p>
      </Help>
      {job.nextRun ? (
        <Help text="The next time the pod expects this job to run, when it reports one.">
          <p className="mt-1 text-xs text-ink-soft">Next run: {formatWhen(job.nextRun)}</p>
        </Help>
      ) : null}
      {lease ? (
        <Help text="A held lease stops two processes from running the same job at once. An expired lease lets the next run take over.">
          <p className="mt-1 text-xs text-ink-soft">{lease}</p>
        </Help>
      ) : null}
      {authority ? (
        <Help text="Who created this timer, which capabilities it carries, and when that authority expires.">
          <p className="mt-1 text-xs text-ink-soft">{authority}</p>
        </Help>
      ) : null}
      {canRun || canCancel ? (
        <div className="mt-2 flex flex-wrap gap-2">
          {canRun ? (
            <Help text="Runs this timer immediately with cron_run and shows the pod's answer or refusal below.">
              <button
                type="button"
                onClick={() => void runNow()}
                disabled={busy !== null}
                className="rounded border border-line px-2 py-1 text-xs hover:bg-ink/5 disabled:opacity-50"
              >
                {busy === "run" ? "Running…" : "Run now"}
              </button>
            </Help>
          ) : null}
          {canCancel ? (
            confirming ? (
              <>
                <Help text="Confirming cancels this timer in the pod process now. The job cannot be resumed from this page after it is cancelled.">
                  <button
                    type="button"
                    onClick={() => void cancel()}
                    disabled={busy !== null}
                    className="rounded border border-err/40 px-2 py-1 text-xs text-err hover:bg-err/5 disabled:opacity-50"
                  >
                    {busy === "cancel" ? "Cancelling…" : "Confirm cancel"}
                  </button>
                </Help>
                <Help text="Closes the cancel prompt and leaves the timer as it is.">
                  <button
                    type="button"
                    onClick={() => setConfirming(false)}
                    disabled={busy !== null}
                    className="rounded border border-line px-2 py-1 text-xs hover:bg-ink/5 disabled:opacity-50"
                  >
                    Keep job
                  </button>
                </Help>
              </>
            ) : (
              <Help text="Asks for confirmation, then cancels this timer with cron_cancel. The pod keeps no history for a cancelled timer.">
                <button
                  type="button"
                  onClick={() => void cancel()}
                  disabled={busy !== null}
                  className="rounded border border-line px-2 py-1 text-xs hover:bg-ink/5 disabled:opacity-50"
                >
                  Cancel job
                </button>
              </Help>
            )
          ) : null}
        </div>
      ) : null}
      {out ? (
        <p
          role={out.bad ? "alert" : "status"}
          aria-live="polite"
          className={`mt-2 break-words rounded border px-2 py-1.5 text-xs ${out.bad ? "border-err/40 text-err" : "border-line"}`}
        >
          {out.text}
        </p>
      ) : null}
      <details className="mt-2 text-[10px] text-ink-soft">
        <summary className="cursor-pointer">Details</summary>
        <pre className="mt-1 overflow-x-auto whitespace-pre-wrap break-words rounded bg-paper p-2 font-mono text-[10px]">
          {JSON.stringify(job.raw, null, 2)}
        </pre>
      </details>
    </li>
  );
}

function SchedulesBody({
  canSchedule,
  canRun,
  canCancel,
}: {
  canSchedule: boolean;
  canRun: boolean;
  canCancel: boolean;
}) {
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
          <Help text={INTRO}>
            <h1 className="text-lg font-semibold">Schedules</h1>
          </Help>
          <p className="mt-1 text-sm text-ink-soft">{INTRO}</p>
        </div>
        <Help text="Reads the pod's current timer list again with cron_list.">
          <button
            type="button"
            data-testid="schedules-refresh"
            onClick={refresh}
            disabled={state.s === "loading"}
            className="rounded border border-line px-2 py-1 text-xs hover:bg-ink/5 disabled:opacity-50"
          >
            {state.s === "loading" ? "Refreshing…" : "Refresh"}
          </button>
        </Help>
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

      <ScheduleForm canSchedule={canSchedule} onChanged={refresh} />

      {state.s === "ok" && jobs.length === 0 ? (
        <div className="mt-4">
          <EmptyState
            title="No schedules in this process"
            detail={
              <p className="mt-1 text-ink-soft">
                The pod has no timer jobs in this process.{" "}
                {canSchedule ? "Create a log-only timer above, or use " : "Use "}
                <code>vant cron add 10m &quot;&lt;command&gt;&quot;</code> on
                the pod host for a real job. A CLI add is one-shot; for a
                durable schedule use a long-lived process or a real crontab entry.
              </p>
            }
          />
        </div>
      ) : null}

      {state.s === "ok" && jobs.length > 0 ? (
        <>
          <Help text="How many jobs the pod returned for this process, and how many of them are enabled.">
            <p className="mt-4 text-xs text-ink-soft">
              {jobs.length} schedule{jobs.length === 1 ? "" : "s"} · {enabled} enabled
            </p>
          </Help>
          <ul className="mt-2 space-y-2">
            {jobs.map((job) => (
              <JobRow
                key={job.id}
                job={job}
                canRun={canRun}
                canCancel={canCancel}
                onChanged={refresh}
              />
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
        <Help text={INTRO}>
          <h1 className="text-lg font-semibold">Schedules</h1>
        </Help>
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
        <Help text={INTRO}>
          <h1 className="text-lg font-semibold">Schedules</h1>
        </Help>
        <p className="mt-1 text-sm text-ink-soft">{INTRO}</p>
        <div className="mt-4 rounded-lg border border-line bg-surface p-4 text-sm">
          <Help text="Reading the pod's timer list is an admin action. Bind an operator seat in Settings to view schedules.">
            <p className="font-medium">Reading schedules needs admin access</p>
          </Help>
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
        <Help text={INTRO}>
          <h1 className="text-lg font-semibold">Schedules</h1>
        </Help>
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
        <Help text={INTRO}>
          <h1 className="text-lg font-semibold">Schedules</h1>
        </Help>
        <p className="mt-1 text-sm text-ink-soft">{INTRO}</p>
        <div className="mt-4">
          <PanelSkeleton rows={3} />
        </div>
      </div>
    );
  }

  const caps = toolsByPrefix(toolsQ.data, "cron_").filter((cap) => cap.allowed !== false);
  if (!caps.some((cap) => cap.name === "cron_list")) {
    return (
      <div>
        <Help text={INTRO}>
          <h1 className="text-lg font-semibold">Schedules</h1>
        </Help>
        <p className="mt-1 text-sm text-ink-soft">{INTRO}</p>
        <div className="mt-4">
          <NotConnected why="This account cannot read schedules on this pod. Use vant cron list on the pod host instead." />
        </div>
        <CliNote />
      </div>
    );
  }

  return (
    <SchedulesBody
      canSchedule={caps.some((cap) => cap.name === "cron_schedule")}
      canRun={caps.some((cap) => cap.name === "cron_run")}
      canCancel={caps.some((cap) => cap.name === "cron_cancel")}
    />
  );
}
