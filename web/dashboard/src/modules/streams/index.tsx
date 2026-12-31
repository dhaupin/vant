import { useEffect, useRef, useState } from "react";
import { ApiError, exec } from "../../api";
import { Refusal } from "../../frame/Refusal";
import { NotConnected, useDoorOpen, useOperatorSeat, useToolsQuery, toolsByPrefix } from "../../frame/conn";
import { AppLink } from "../../frame/AppLink";
import { EmptyState, PanelSkeleton } from "../../frame/ui";
import { actionResult, type ActionResult, type ActionResultOptions } from "../../lib/action-result";
import { Help } from "../../frame/Tooltip";
import { FieldLabel } from "../../frame/FieldLabel";

/**
 * Module: streams (read views + operator queue actions).
 *
 * The pod's real stream surface:
 *   stream_stats {}            -> { streams: { name: counts }, leases, watchers }
 *   stream_list {}             -> [stream names]
 *   stream_list { stream }     -> [work items]
 *   stream_info { stream }     -> { stream, total, pending, working, completed, failed }
 *   stream_peek { stream }     -> the next pending work item, or null
 *
 * The read views stay. An operator seat also gets guided actions for creating,
 * filling, polling, leasing, completing, failing, releasing, and deleting a
 * queue. stream_watch is one-shot: it reports watchers or explains that an MCP
 * call cannot hold a callback. The operator seat is required because the pod
 * tools are admin-only.
 */

const TOOLS = {
  stats: "stream_stats",
  list: "stream_list",
  info: "stream_info",
  peek: "stream_peek",
} as const;

const INTRO =
  "See the work queues agents use on this pod. A queue holds tasks that wait for an agent to pick them up. An operator seat can also create and change queues from this page.";

export interface StreamCounts {
  total: number;
  pending: number;
  working: number;
  completed: number;
  failed: number;
}

export interface StreamStats {
  streams: Record<string, StreamCounts>;
  leases: number | null;
  watchers: number | null;
}

export interface StreamInfo extends StreamCounts {
  stream: string;
}

export interface WorkItem {
  id: string;
  stream: string | null;
  status: string | null;
  task: unknown;
  created: number | null;
  started: number | null;
  completed: number | null;
  result: unknown;
  error: string | null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function unwrap(raw: unknown): unknown {
  if (isRecord(raw) && "result" in raw && raw.result !== undefined) return raw.result;
  return raw;
}

function count(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0
    ? Math.floor(value)
    : 0;
}

function countOrNull(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= 0
    ? Math.floor(value)
    : null;
}

function textOrNull(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function readCounts(value: unknown): StreamCounts {
  const row = isRecord(value) ? value : {};
  return {
    total: count(row.total),
    pending: count(row.pending),
    working: count(row.working),
    completed: count(row.completed),
    failed: count(row.failed),
  };
}

/** Read the real stats map; malformed rows are skipped, never invented. */
export function readStreamStats(raw: unknown): StreamStats | null {
  const value = unwrap(raw);
  if (!isRecord(value) || !isRecord(value.streams)) return null;
  const streams: Record<string, StreamCounts> = {};
  for (const [name, row] of Object.entries(value.streams)) {
    const clean = name.trim();
    if (!clean || !isRecord(row)) continue;
    streams[clean] = readCounts(row);
  }
  return {
    streams,
    leases: countOrNull(value.leases),
    watchers: countOrNull(value.watchers),
  };
}

/** `stream_list` without a stream answers names; accept a plain array too. */
export function readStreamNames(raw: unknown): string[] {
  const value = unwrap(raw);
  const rows = Array.isArray(value)
    ? value
    : isRecord(value) && Array.isArray(value.streams)
      ? value.streams
      : [];
  const out: string[] = [];
  for (const row of rows) {
    const name = textOrNull(row);
    if (name && !out.includes(name)) out.push(name);
  }
  return out;
}

/** `stream_info` always answers counts; an unknown stream answers zeros. */
export function readStreamInfo(raw: unknown, fallbackName = ""): StreamInfo | null {
  const value = unwrap(raw);
  if (!isRecord(value)) return null;
  const stream = textOrNull(value.stream) ?? fallbackName.trim();
  if (!stream) return null;
  return { stream, ...readCounts(value) };
}

/** Read work rows from `stream_list` or a single `stream_peek` answer. */
export function readWorkItems(raw: unknown): WorkItem[] {
  const value = unwrap(raw);
  const rows = Array.isArray(value)
    ? value
    : isRecord(value) && Array.isArray(value.items)
      ? value.items
      : [];
  return rows.filter(isRecord).map((row, index) => ({
    id: textOrNull(row.id) ?? `item-${index + 1}`,
    stream: textOrNull(row.stream),
    status: textOrNull(row.status),
    task: row.task ?? null,
    created: typeof row.created === "number" ? row.created : null,
    started: typeof row.started === "number" ? row.started : null,
    completed: typeof row.completed === "number" ? row.completed : null,
    result: row.result ?? null,
    error: textOrNull(row.error),
  }));
}

export function readPeek(raw: unknown): WorkItem | null {
  const value = unwrap(raw);
  if (!isRecord(value)) return null;
  return readWorkItems([value])[0] ?? null;
}

/** A plain task line; the raw task stays available in the details fold. */
export function taskSummary(task: unknown): string {
  if (typeof task === "string") return task.trim() || "No task text";
  if (isRecord(task)) {
    for (const key of ["title", "name", "op", "tool", "description", "prompt", "task"]) {
      const value = textOrNull(task[key]);
      if (value) return value;
    }
    try {
      const raw = JSON.stringify(task);
      if (raw && raw !== "{}") return raw.slice(0, 180);
    } catch {
      /* fall through */
    }
  }
  return "No task text";
}

export function formatWhen(value: number | null): string {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) return "unknown";
  try {
    return new Date(value).toISOString().replace("T", " ").replace(/\.\d{3}Z$/, " UTC");
  } catch {
    return "unknown";
  }
}

export type StreamAction =
  | "create"
  | "enqueue"
  | "poll"
  | "lease"
  | "complete"
  | "fail"
  | "release"
  | "delete"
  | "watch";

export const STREAM_ACTIONS: ReadonlyArray<{
  action: StreamAction;
  tool: string;
  label: string;
}> = [
  { action: "create", tool: "stream_create", label: "Create queue" },
  { action: "enqueue", tool: "stream_enqueue", label: "Enqueue work" },
  { action: "poll", tool: "stream_poll", label: "Poll queue" },
  { action: "lease", tool: "stream_lease", label: "Lease work" },
  { action: "complete", tool: "stream_complete", label: "Complete work" },
  { action: "fail", tool: "stream_fail", label: "Fail work" },
  { action: "release", tool: "stream_release", label: "Release lease" },
  { action: "delete", tool: "stream_delete", label: "Delete queue" },
  { action: "watch", tool: "stream_watch", label: "Watch info" },
];

export interface StreamActionFields {
  stream?: string;
  taskText?: string;
  workId?: string;
  agentId?: string;
  ttlText?: string;
  resultText?: string;
  error?: string;
  event?: string;
}

export type JsonObjectResult =
  | { ok: true; value: Record<string, unknown> }
  | { ok: false; error: string };

export type StreamActionBuild =
  | { ok: true; tool: string; args: Record<string, unknown> }
  | { ok: false; error: string };

/** Parse a required JSON object for a task or result field. */
export function parseJsonObject(text: string, label = "JSON"): JsonObjectResult {
  const raw = text.trim();
  if (!raw) return { ok: false, error: `Enter ${label} as a JSON object.` };
  try {
    const value: unknown = JSON.parse(raw);
    if (!isRecord(value)) return { ok: false, error: `${label} must be a JSON object.` };
    return { ok: true, value };
  } catch {
    return { ok: false, error: `${label} is not valid JSON.` };
  }
}

function actionOk(tool: string, args: Record<string, unknown>): StreamActionBuild {
  return { ok: true, tool, args };
}

function actionFail(error: string): StreamActionBuild {
  return { ok: false, error };
}

/** Build the exact door args for one guided queue action. */
export function buildStreamAction(
  action: StreamAction,
  fields: StreamActionFields,
): StreamActionBuild {
  const stream = (fields.stream ?? "").trim();
  const workId = (fields.workId ?? "").trim();
  const agentId = (fields.agentId ?? "").trim();

  switch (action) {
    case "create":
      return stream ? actionOk("stream_create", { stream }) : actionFail("Enter a queue name.");
    case "enqueue": {
      if (!stream) return actionFail("Enter a queue name.");
      const task = parseJsonObject(fields.taskText ?? "", "Task");
      if (!task.ok) return task;
      return actionOk("stream_enqueue", { stream, task: task.value });
    }
    case "poll":
      return stream ? actionOk("stream_poll", { stream }) : actionFail("Enter a queue name.");
    case "lease": {
      if (!workId) return actionFail("Enter a work item ID.");
      if (!agentId) return actionFail("Enter an agent ID.");
      const ttlText = (fields.ttlText ?? "").trim();
      let ttl: number | undefined;
      if (ttlText) {
        const value = Number(ttlText);
        if (!Number.isInteger(value) || value < 1000 || value > 86_400_000) {
          return actionFail("Lease time must be a whole number from 1000 to 86400000 ms.");
        }
        ttl = value;
      }
      return actionOk("stream_lease", {
        workId,
        agentId,
        ...(ttl !== undefined ? { ttl } : {}),
      });
    }
    case "complete": {
      if (!workId) return actionFail("Enter a work item ID.");
      const result = parseJsonObject(fields.resultText ?? "", "Result");
      if (!result.ok) return result;
      return actionOk("stream_complete", { id: workId, result: result.value });
    }
    case "fail": {
      if (!workId) return actionFail("Enter a work item ID.");
      const error = (fields.error ?? "").trim();
      return error
        ? actionOk("stream_fail", { id: workId, error })
        : actionFail("Enter the failure message.");
    }
    case "release":
      return workId ? actionOk("stream_release", { workId }) : actionFail("Enter a work item ID.");
    case "delete":
      return stream ? actionOk("stream_delete", { stream }) : actionFail("Enter a queue name.");
    case "watch": {
      const event = (fields.event ?? "").trim();
      return actionOk("stream_watch", event ? { event } : {});
    }
    default:
      return actionFail("Unknown queue action.");
  }
}

/** Turn one queue action answer into a plain success or a typed refusal. */
export function streamResultView(action: StreamAction, raw: unknown): ActionResult {
  const options: ActionResultOptions = {
    emptyText:
      action === "poll"
        ? "No work is waiting."
        : action === "lease"
          ? "Lease accepted. The pod returned no details."
          : "The pod accepted the action and returned no details.",
    ...(action === "fail"
      ? {
          errorIsSuccess: (value: Record<string, unknown>) =>
            value.status === "failed" && (typeof value.id === "string" || value.persisted === true),
        }
      : {}),
  };
  return actionResult(raw, options);
}

function pretty(value: unknown): string {
  try {
    const text = JSON.stringify(value, null, 2);
    return text === undefined ? String(value) : text;
  } catch {
    return String(value);
  }
}

/** Build, call, and classify one queue action. */
export async function runStreamAction(
  action: StreamAction,
  fields: StreamActionFields,
): Promise<ActionResult & { error?: ApiError }> {
  const built = buildStreamAction(action, fields);
  if (!built.ok) return { text: built.error, bad: true };
  try {
    const raw = await exec(built.tool, built.args);
    return streamResultView(action, raw);
  } catch (err) {
    return {
      text: err instanceof ApiError ? err.message : "The pod did not answer.",
      bad: true,
      ...(err instanceof ApiError ? { error: err } : {}),
    };
  }
}

function statusClass(status: string | null): string {
  if (status === "completed") return "border-moss/40 bg-moss/10 text-moss";
  if (status === "failed") return "border-err/40 bg-err/10 text-err";
  if (status === "working") return "border-accent/40 bg-accent/10 text-accent";
  return "border-line text-ink-soft";
}

function CountTile({ label, value }: { label: React.ReactNode; value: number }) {
  return (
    <div className="rounded-md border border-line bg-paper px-3 py-2">
      <p className="text-[10px] font-semibold uppercase tracking-wider text-ink-soft">{label}</p>
      <p className="mt-0.5 text-lg font-semibold tabular-nums">{value}</p>
    </div>
  );
}

function StreamCard({
  name,
  counts,
  selected,
  onSelect,
}: {
  name: string;
  counts: StreamCounts;
  selected: boolean;
  onSelect: (name: string) => void;
}) {
  return (
    <div
      className={`rounded-lg border bg-surface p-3 ${selected ? "border-accent/50" : "border-line"}`}
      data-testid="stream-card"
    >
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <h3 className="min-w-0 break-words font-mono text-sm font-semibold">
          <Help text="A stream is a named work queue on this pod. Counts come from stream_stats.">{name}</Help>
        </h3>
        <Help text="Opens this queue in the lookup below to show its counts, work items, and next waiting item.">
          <button
            type="button"
            onClick={() => onSelect(name)}
            className="rounded border border-line px-2 py-0.5 text-xs hover:bg-ink/5"
          >
            Inspect
          </button>
        </Help>
      </div>
      <div className="mt-2 grid grid-cols-2 gap-2 sm:grid-cols-5">
        <CountTile label={<Help text="All work items recorded in this queue.">Total</Help>} value={counts.total} />
        <CountTile label={<Help text="Work items waiting for an agent to pick them up.">Waiting</Help>} value={counts.pending} />
        <CountTile label={<Help text="Work items currently leased or being worked on.">Working</Help>} value={counts.working} />
        <CountTile label={<Help text="Work items the pod marked completed.">Done</Help>} value={counts.completed} />
        <CountTile label={<Help text="Work items the pod marked failed.">Failed</Help>} value={counts.failed} />
      </div>
    </div>
  );
}

type StatsState =
  | { s: "loading" }
  | { s: "ok"; stats: StreamStats }
  | { s: "down"; error: ApiError | { message: string } };

function StatsPanel({
  selected,
  onSelect,
  refreshKey = 0,
}: {
  selected: string;
  onSelect: (name: string) => void;
  refreshKey?: number;
}) {
  const [state, setState] = useState<StatsState>({ s: "loading" });
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    let alive = true;
    setState({ s: "loading" });
    exec(TOOLS.stats, {})
      .then((raw) => {
        if (!alive) return;
        const stats = readStreamStats(raw);
        if (stats) setState({ s: "ok", stats });
        else setState({ s: "down", error: { message: "The pod sent a queue summary this page could not read." } });
      })
      .catch((err: unknown) => {
        if (!alive) return;
        setState({
          s: "down",
          error: err instanceof ApiError ? err : { message: "The pod did not answer." },
        });
      });
    return () => {
      alive = false;
    };
  }, [attempt, refreshKey]);

  const entries = state.s === "ok" ? Object.entries(state.stats.streams).sort(([a], [b]) => a.localeCompare(b)) : [];

  return (
    <section className="mt-6" data-testid="streams-stats">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h2 className="text-sm font-semibold">
            <Help text="stream_stats summary from the pod at this read. Each queue shows waiting, working, done, and failed counts.">Queues</Help>
          </h2>
          <p className="mt-1 text-xs text-ink-soft">
            Each queue shows how much work is waiting, running, done, or failed.
          </p>
        </div>
        <Help text="Reads stream_stats again from the pod.">
          <button
            type="button"
            onClick={() => setAttempt((n) => n + 1)}
            disabled={state.s === "loading"}
            className="rounded border border-line px-2 py-1 text-xs hover:bg-ink/5 disabled:opacity-50"
          >
            {state.s === "loading" ? "Refreshing…" : "Refresh"}
          </button>
        </Help>
      </div>

      {state.s === "loading" ? (
        <div className="mt-3">
          <PanelSkeleton rows={2} />
        </div>
      ) : null}
      {state.s === "down" ? (
        <div className="mt-3">
          <Refusal error={state.error} onRetry={() => setAttempt((n) => n + 1)} />
        </div>
      ) : null}
      {state.s === "ok" ? (
        <>
          <p className="mt-3 text-xs text-ink-soft">
            <Help text="Queues on this pod, active work leases, and connected watchers as reported by stream_stats.">
              {entries.length} queue{entries.length === 1 ? "" : "s"} ·{" "}
              {state.stats.leases ?? 0} active lease{state.stats.leases === 1 ? "" : "s"} ·{" "}
              {state.stats.watchers ?? 0} watcher{state.stats.watchers === 1 ? "" : "s"}
            </Help>
          </p>
          {entries.length === 0 ? (
            <div className="mt-3">
              <EmptyState
                title="No queues yet"
                detail={
                  <p className="mt-1 text-ink-soft">
                    Queues appear when an agent enqueues work. Use the queue
                    actions below when this pod offers them, or{" "}
                    <AppLink to="/work">Work</AppLink> to assign a task.
                  </p>
                }
              />
            </div>
          ) : (
            <div className="mt-3 grid gap-3 lg:grid-cols-2">
              {entries.map(([name, counts]) => (
                <StreamCard
                  key={name}
                  name={name}
                  counts={counts}
                  selected={selected === name}
                  onSelect={onSelect}
                />
              ))}
            </div>
          )}
        </>
      ) : null}
    </section>
  );
}

type InspectState =
  | { s: "idle" }
  | { s: "loading" }
  | {
      s: "ok";
      info: StreamInfo | null;
      items: WorkItem[];
      peek: WorkItem | null;
    }
  | { s: "down"; error: ApiError | { message: string } };

function StreamLookup({
  selected,
  canInfo,
  canList,
  canPeek,
  refreshKey = 0,
}: {
  selected: string;
  canInfo: boolean;
  canList: boolean;
  canPeek: boolean;
  refreshKey?: number;
}) {
  const [name, setName] = useState(selected);
  const [state, setState] = useState<InspectState>({ s: "idle" });
  const request = useRef(0);

  const inspect = async (target: string) => {
    const clean = target.trim();
    if (!clean) return;
    const id = ++request.current;
    setState({ s: "loading" });
    try {
      const [infoRaw, listRaw, peekRaw] = await Promise.all([
        canInfo ? exec(TOOLS.info, { stream: clean }) : Promise.resolve(null),
        canList ? exec(TOOLS.list, { stream: clean }) : Promise.resolve(null),
        canPeek ? exec(TOOLS.peek, { stream: clean }) : Promise.resolve(null),
      ]);
      if (request.current !== id) return;
      setState({
        s: "ok",
        info: readStreamInfo(infoRaw, clean),
        items: readWorkItems(listRaw),
        peek: readPeek(peekRaw),
      });
    } catch (err) {
      if (request.current !== id) return;
      setState({
        s: "down",
        error: err instanceof ApiError ? err : { message: "The pod did not answer." },
      });
    }
  };

  useEffect(() => {
    if (!selected) return;
    setName(selected);
    void inspect(selected);
    // inspect is intentionally read from this render; selected and refreshKey
    // are the triggers.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selected, refreshKey]);

  return (
    <section className="mt-8" data-testid="streams-lookup">
      <h2 className="text-sm font-semibold">
        <Help text="Reads stream_info, stream_list, and stream_peek for one queue name. The pod decides which of these reads your seat can use.">Inspect a queue</Help>
      </h2>
      <p className="mt-1 text-xs text-ink-soft">
        Enter a queue name to see its counts, its work items, and the next item
        waiting for an agent.
      </p>
      <form
        className="mt-3 flex flex-wrap items-end gap-2"
        onSubmit={(event) => {
          event.preventDefault();
          void inspect(name);
        }}
      >
        <FieldLabel
          className="min-w-0 flex-1 text-xs font-medium"
          label={<>Stream name</>}
          help="Exact queue name to inspect, for example forumpub. An unknown name answers zero counts."
        >
          <input
            value={name}
            onChange={(event) => setName(event.target.value)}
            placeholder="forumpub"
            className="mt-1 w-full rounded border border-line bg-paper px-2 py-1.5 font-mono text-xs"
          />
        </FieldLabel>
        <Help text="Reads this queue from the pod and shows its counts and work items.">
          <button
            type="submit"
            disabled={!name.trim() || state.s === "loading"}
            className="rounded border border-line px-2 py-1.5 text-xs hover:bg-ink/5 disabled:opacity-50"
          >
            {state.s === "loading" ? "Reading…" : "Inspect stream"}
          </button>
        </Help>
      </form>

      {state.s === "idle" ? (
        <p className="mt-3 text-sm text-ink-soft">
          Choose a queue above or enter a stream name to see its work.
        </p>
      ) : null}
      {state.s === "loading" ? (
        <div className="mt-3">
          <PanelSkeleton rows={3} />
        </div>
      ) : null}
      {state.s === "down" ? (
        <div className="mt-3">
          <Refusal error={state.error} onRetry={() => void inspect(name)} />
        </div>
      ) : null}
      {state.s === "ok" ? (
        <div className="mt-3 space-y-4">
          {state.info ? (
            <div className="rounded-lg border border-line bg-surface p-3">
              <div className="flex flex-wrap items-baseline justify-between gap-2">
                <h3 className="font-mono text-sm font-semibold">{state.info.stream}</h3>
                <span className="text-xs text-ink-soft">
                  {state.info.total === 0 ? "No work recorded" : `${state.info.total} item${state.info.total === 1 ? "" : "s"}`}
                </span>
              </div>
              <div className="mt-2 grid grid-cols-2 gap-2 sm:grid-cols-5">
                <CountTile label={<Help text="All work items recorded in this queue.">Total</Help>} value={state.info.total} />
                <CountTile label={<Help text="Work items waiting for an agent to pick them up.">Waiting</Help>} value={state.info.pending} />
                <CountTile label={<Help text="Work items currently leased or being worked on.">Working</Help>} value={state.info.working} />
                <CountTile label={<Help text="Work items the pod marked completed.">Done</Help>} value={state.info.completed} />
                <CountTile label={<Help text="Work items the pod marked failed.">Failed</Help>} value={state.info.failed} />
              </div>
            </div>
          ) : null}

          {canPeek ? (
            <div className="rounded-lg border border-line bg-surface p-3" data-testid="streams-peek">
              <h3 className="text-sm font-semibold">
                <Help text="The first pending item stream_peek returns for this queue, or a plain no item message. The full record stays under Details.">Next waiting item</Help>
              </h3>
              {state.peek ? (
                <div className="mt-2 text-xs">
                  <p className="break-words text-ink-soft">{taskSummary(state.peek.task)}</p>
                  <p className="mt-1 font-mono text-[10px] text-ink-soft">
                    {state.peek.id} · {state.peek.status ?? "unknown"} · created {formatWhen(state.peek.created)}
                  </p>
                  <details className="mt-2 text-[10px] text-ink-soft">
                    <summary className="cursor-pointer">
                      <Help text="The complete stream_peek record from the pod, shown as returned.">Details</Help>
                    </summary>
                    <pre className="mt-1 overflow-x-auto whitespace-pre-wrap break-words rounded bg-paper p-2 font-mono text-[10px]">
                      {pretty(state.peek)}
                    </pre>
                  </details>
                </div>
              ) : (
                <p className="mt-1 text-xs text-ink-soft">
                  No item is waiting for an agent in this queue.
                </p>
              )}
            </div>
          ) : null}

          {canList ? (
            <div>
              <h3 className="text-sm font-semibold">
                <Help text="Work items stream_list returned for this queue, with status, task summary, time, and any error.">Work items</Help>
              </h3>
              {state.items.length === 0 ? (
                <div className="mt-2">
                  <EmptyState
                    title="No work in this queue"
                    detail={
                      <p className="mt-1 text-ink-soft">
                        The pod reports no work for this name. The queue may be
                        empty, or it may not exist yet.
                      </p>
                    }
                  />
                </div>
              ) : (
                <ul className="mt-2 space-y-2">
                  {state.items.map((item) => (
                    <li key={item.id} className="rounded-md border border-line bg-surface px-3 py-2 text-xs">
                      <div className="flex flex-wrap items-baseline gap-2">
                        <span className="font-mono text-[10px] text-ink-soft">{item.id}</span>
                        <span className={`rounded-full border px-2 py-0.5 text-[10px] ${statusClass(item.status)}`}>
                          {item.status ?? "unknown"}
                        </span>
                        <span className="min-w-0 flex-1 break-words text-ink-soft">
                          {taskSummary(item.task)}
                        </span>
                        <span className="ml-auto font-mono text-[10px] text-ink-soft">
                          {formatWhen(item.created)}
                        </span>
                      </div>
                      {item.error ? (
                        <p className="mt-1 break-words text-err">{item.error}</p>
                      ) : null}
                      <details className="mt-1 text-[10px] text-ink-soft">
                        <summary className="cursor-pointer">
                          <Help text="The complete work item record from the pod, shown as returned.">Details</Help>
                        </summary>
                        <pre className="mt-1 overflow-x-auto whitespace-pre-wrap break-words rounded bg-paper p-2 font-mono text-[10px]">
                          {pretty(item)}
                        </pre>
                      </details>
                    </li>
                  ))}
                </ul>
              )}
            </div>
          ) : null}
        </div>
      ) : null}
    </section>
  );
}

export function StreamActionPanel({
  caps,
  initialAction,
  onChanged,
}: {
  caps: Array<{ name: string; allowed?: boolean }>;
  initialAction?: StreamAction;
  onChanged?: () => void;
}) {
  const available = STREAM_ACTIONS.filter((item) =>
    caps.some((cap) => cap.name === item.tool && cap.allowed !== false),
  );
  const [action, setAction] = useState<StreamAction>(
    initialAction && available.some((item) => item.action === initialAction)
      ? initialAction
      : available[0]?.action ?? "create",
  );
  const [fields, setFields] = useState<StreamActionFields>({});
  const [busy, setBusy] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [out, setOut] = useState<{ text: string; bad: boolean; error?: ApiError } | null>(null);

  if (available.length === 0) return null;

  const active = available.find((item) => item.action === action) ?? available[0];
  const activeAction = active.action;
  const setField = (key: keyof StreamActionFields, value: string) => {
    setFields((prev) => ({ ...prev, [key]: value }));
    setConfirmDelete(false);
  };

  const needsStream =
    activeAction === "create" ||
    activeAction === "enqueue" ||
    activeAction === "poll" ||
    activeAction === "delete";
  const needsWork =
    activeAction === "lease" ||
    activeAction === "complete" ||
    activeAction === "fail" ||
    activeAction === "release";

  const run = async () => {
    const built = buildStreamAction(activeAction, fields);
    if (!built.ok) {
      setOut({ text: built.error, bad: true });
      return;
    }
    if (activeAction === "delete" && !confirmDelete) {
      setConfirmDelete(true);
      return;
    }
    setBusy(true);
    setOut(null);
    try {
      const view = await runStreamAction(activeAction, fields);
      setOut(view);
      if (!view.bad) onChanged?.();
    } finally {
      setBusy(false);
      setConfirmDelete(false);
    }
  };

  return (
    <section
      className="mt-8 rounded-lg border border-line bg-surface p-4"
      data-testid="stream-actions"
    >
      <h2 className="text-sm font-semibold">
        <Help text="Operator actions that change queues through the stream_ tools. Each call is checked by the pod and returns its answer or a typed refusal.">Queue actions</Help>
      </h2>
      <p className="mt-1 text-xs text-ink-soft">
        These actions change queues. The pod checks each one and shows its answer.
      </p>

      <div className="mt-3 grid gap-3 sm:grid-cols-2">
        <FieldLabel
          className="text-xs font-medium"
          label={<>Action</>}
          help="Choose the queue action to build. Only stream_ tools this pod offers to your seat appear here."
        >
          <select
            value={activeAction}
            onChange={(event) => {
              setAction(event.target.value as StreamAction);
              setConfirmDelete(false);
              setOut(null);
            }}
            className="mt-1 w-full rounded border border-line bg-paper px-2 py-1.5 text-sm"
          >
            {available.map((item) => (
              <option key={item.action} value={item.action}>
                {item.label}
              </option>
            ))}
          </select>
        </FieldLabel>

        {needsStream ? (
          <FieldLabel
            className="text-xs font-medium"
            label={<>Stream name</>}
            help="Required. Exact name of the queue. Create makes it; delete removes it with its work."
          >
            <input
              value={fields.stream ?? ""}
              onChange={(event) => setField("stream", event.target.value)}
              placeholder="forumpub"
              className="mt-1 w-full rounded border border-line bg-paper px-2 py-1.5 font-mono text-xs"
            />
          </FieldLabel>
        ) : null}

        {needsWork ? (
          <FieldLabel
            className="text-xs font-medium"
            label={<>Work item ID</>}
            help="Required. ID of the work item to lease, complete, fail, or release."
          >
            <input
              value={fields.workId ?? ""}
              onChange={(event) => setField("workId", event.target.value)}
              placeholder="work item id"
              className="mt-1 w-full rounded border border-line bg-paper px-2 py-1.5 font-mono text-xs"
            />
          </FieldLabel>
        ) : null}

        {activeAction === "lease" ? (
          <FieldLabel
            className="text-xs font-medium"
            label={<>Agent ID</>}
            help="Required for lease. The agent that will hold the lease on this work item."
          >
            <input
              value={fields.agentId ?? ""}
              onChange={(event) => setField("agentId", event.target.value)}
              placeholder="agent id"
              className="mt-1 w-full rounded border border-line bg-paper px-2 py-1.5 font-mono text-xs"
            />
          </FieldLabel>
        ) : null}

        {activeAction === "lease" ? (
          <FieldLabel
            className="text-xs font-medium"
            label={<>Lease time (ms, optional)</>}
            help="Optional lease lifetime in milliseconds, from 1000 to 86400000. Leave blank to use the pod default."
          >
            <input
              value={fields.ttlText ?? ""}
              onChange={(event) => setField("ttlText", event.target.value)}
              placeholder="60000"
              inputMode="numeric"
              className="mt-1 w-full rounded border border-line bg-paper px-2 py-1.5 font-mono text-xs"
            />
          </FieldLabel>
        ) : null}

        {activeAction === "enqueue" ? (
          <FieldLabel
            className="text-xs font-medium sm:col-span-2"
            label={<>Task (JSON object)</>}
            help={'Required for enqueue. The work payload as a JSON object, for example {"title":"Check the queue"}.'}
          >
            <textarea
              value={fields.taskText ?? ""}
              onChange={(event) => setField("taskText", event.target.value)}
              rows={3}
              placeholder='{"title":"Check the queue"}'
              className="mt-1 w-full rounded border border-line bg-paper px-2 py-1.5 font-mono text-xs"
            />
          </FieldLabel>
        ) : null}

        {activeAction === "complete" ? (
          <FieldLabel
            className="text-xs font-medium sm:col-span-2"
            label={<>Result (JSON object)</>}
            help={'Required for complete. The result payload as a JSON object, for example {"ok":true}.'}
          >
            <textarea
              value={fields.resultText ?? ""}
              onChange={(event) => setField("resultText", event.target.value)}
              rows={3}
              placeholder='{"ok":true}'
              className="mt-1 w-full rounded border border-line bg-paper px-2 py-1.5 font-mono text-xs"
            />
          </FieldLabel>
        ) : null}

        {activeAction === "fail" ? (
          <FieldLabel
            className="text-xs font-medium sm:col-span-2"
            label={<>Failure message</>}
            help="Required for fail. Plain text the pod stores as the reason the work failed."
          >
            <input
              value={fields.error ?? ""}
              onChange={(event) => setField("error", event.target.value)}
              placeholder="Why the work failed"
              className="mt-1 w-full rounded border border-line bg-paper px-2 py-1.5 text-sm"
            />
          </FieldLabel>
        ) : null}

        {activeAction === "watch" ? (
          <FieldLabel
            className="text-xs font-medium"
            label={<>Event name (optional)</>}
            help="Optional event name for stream_watch, for example work:assigned. The pod still answers one-shot only."
          >
            <input
              value={fields.event ?? ""}
              onChange={(event) => setField("event", event.target.value)}
              placeholder="work:assigned"
              className="mt-1 w-full rounded border border-line bg-paper px-2 py-1.5 font-mono text-xs"
            />
          </FieldLabel>
        ) : null}
      </div>

      {activeAction === "watch" ? (
        <p className="mt-3 rounded border border-line bg-paper p-2 text-xs text-ink-soft">
          <Help text="stream_watch is one-shot over MCP. It reports watchers or says a callback cannot be held. Use event_tail or the live board for events this pod emits.">One-shot only: this call reports watchers or explains that a callback cannot be held. Use event_tail or the live board for events this pod emits.</Help>
        </p>
      ) : null}

      {activeAction === "delete" ? (
        <p className="mt-3 rounded border border-err/40 bg-err/10 p-2 text-xs text-err">
          <Help text="Delete removes the named queue and its work on the pod. The first click asks for confirmation; the second click sends stream_delete. This cannot be undone.">This deletes the queue. You will confirm before it runs.</Help>
        </p>
      ) : null}

      <Help
        text={
          activeAction === "delete" && !confirmDelete
            ? "Validates the queue name and opens the confirmation step without contacting the pod."
            : activeAction === "delete"
              ? "Sends stream_delete for this queue. This removes the queue and its work and cannot be undone."
              : "Builds the selected stream_ action and sends it to the pod. The answer or refusal appears below."
        }
      >
        <button
          type="button"
          onClick={() => void run()}
          disabled={busy}
          className="mt-3 rounded bg-accent px-3 py-1.5 text-xs font-medium text-paper hover:bg-accent-deep disabled:opacity-50"
        >
          {busy
            ? "Running…"
            : activeAction === "delete" && !confirmDelete
              ? "Review delete"
              : activeAction === "delete"
                ? "Delete queue"
                : "Run action"}
        </button>
      </Help>

      {out ? (
        out.error ? (
          <div className="mt-3">
            <Refusal error={out.error} />
          </div>
        ) : (
          <pre
            className={`mt-3 overflow-auto rounded border p-3 font-mono text-xs ${
              out.bad ? "border-err/40" : "border-line"
            }`}
          >
            {out.text}
          </pre>
        )
      ) : null}
    </section>
  );
}

export default function Streams() {
  const open = useDoorOpen();
  const operatorSeat = useOperatorSeat();
  const toolsQ = useToolsQuery();
  const [selected, setSelected] = useState("");
  const [refreshKey, setRefreshKey] = useState(0);

  if (!open) {
    return (
      <div>
        <h1 className="text-lg font-semibold">
          <Help text="Streams shows the pod's work queues. Reading needs admin access with an operator seat; the pod still gates every read.">Streams</Help>
        </h1>
        <p className="mt-1 text-sm text-ink-soft">{INTRO}</p>
        <div className="mt-4">
          <NotConnected why="No account is signed in yet. Sign in to read work queues." />
        </div>
      </div>
    );
  }
  if (!operatorSeat) {
    return (
      <div>
        <h1 className="text-lg font-semibold">
          <Help text="Streams shows the pod's work queues. Reading needs admin access with an operator seat; the pod still gates every read.">Streams</Help>
        </h1>
        <p className="mt-1 text-sm text-ink-soft">{INTRO}</p>
        <div className="mt-4 rounded-lg border border-line bg-surface p-4 text-sm">
          <p className="font-medium">Reading work queues needs admin access</p>
          <p className="mt-1 text-ink-soft">
            Your current seat cannot read the pod&apos;s work queues. Sign in with
            an admin account and bind an operator seat in Settings to view them.
          </p>
        </div>
      </div>
    );
  }

  const caps = toolsQ.isSuccess
    ? toolsByPrefix(toolsQ.data, "stream_").filter((cap) => cap.allowed !== false)
    : [];
  const has = (name: string) => caps.some((cap) => cap.name === name);
  const hasStats = has(TOOLS.stats);
  const hasList = has(TOOLS.list);
  const hasInfo = has(TOOLS.info);
  const hasPeek = has(TOOLS.peek);
  const hasAnyWrite = STREAM_ACTIONS.some((item) => has(item.tool));

  return (
    <div>
      <h1 className="text-lg font-semibold">
        <Help text="Streams shows the pod's work queues. Operators can inspect queues and use stream_ actions; guests see only what their seat allows.">Streams</Help>
      </h1>
      <p className="mt-1 text-sm text-ink-soft">{INTRO}</p>

      {toolsQ.isPending ? (
        <p className="mt-4 text-sm text-ink-soft">Loading stream actions…</p>
      ) : null}
      {toolsQ.isError ? (
        (() => {
          const error = toolsQ.error as ApiError;
          return error.kind === "network" ? (
            <div className="mt-4">
              <NotConnected why="The pod cannot be reached, so work queues cannot load." />
            </div>
          ) : (
            <div className="mt-4">
              <Refusal error={error} onRetry={() => toolsQ.refetch()} />
            </div>
          );
        })()
      ) : null}
      {toolsQ.isSuccess && !hasStats && !hasList && !hasInfo && !hasPeek ? (
        <div className="mt-4">
          <NotConnected why="This account cannot read work queues on this pod. Use vant stream on the pod host instead." />
        </div>
      ) : null}

      {hasStats ? (
        <StatsPanel selected={selected} onSelect={setSelected} refreshKey={refreshKey} />
      ) : null}
      {hasList || hasInfo || hasPeek ? (
        <StreamLookup
          selected={selected}
          canInfo={hasInfo}
          canList={hasList}
          canPeek={hasPeek}
          refreshKey={refreshKey}
        />
      ) : null}
      {hasAnyWrite ? (
        <StreamActionPanel caps={caps} onChanged={() => setRefreshKey((n) => n + 1)} />
      ) : null}
    </div>
  );
}
