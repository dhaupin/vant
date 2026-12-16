import { useEffect, useRef, useState } from "react";
import { ApiError, exec } from "../../api";
import { Refusal } from "../../frame/Refusal";
import { NotConnected, useDoorOpen, useOperatorSeat, useToolsQuery, toolsByPrefix } from "../../frame/conn";
import { AppLink } from "../../frame/AppLink";
import { EmptyState, PanelSkeleton } from "../../frame/ui";

/**
 * Module: streams (read-only work queues).
 *
 * The pod's real stream surface:
 *   stream_stats {}            -> { streams: { name: counts }, leases, watchers }
 *   stream_list {}             -> [stream names]
 *   stream_list { stream }     -> [work items]
 *   stream_info { stream }     -> { stream, total, pending, working, completed, failed }
 *   stream_peek { stream }     -> the next pending work item, or null
 *
 * This page only reads. Creating, filling, leasing, completing, or deleting a
 * queue stays on the pod CLI. The operator seat is required because the pod
 * tools are admin-only.
 */

const TOOLS = {
  stats: "stream_stats",
  list: "stream_list",
  info: "stream_info",
  peek: "stream_peek",
} as const;

const INTRO =
  "See the work queues agents use on this pod. A queue holds tasks that wait for an agent to pick them up. This page only reads the queues; it does not change them.";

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

function pretty(value: unknown): string {
  try {
    const text = JSON.stringify(value, null, 2);
    return text === undefined ? String(value) : text;
  } catch {
    return String(value);
  }
}

function statusClass(status: string | null): string {
  if (status === "completed") return "border-moss/40 bg-moss/10 text-moss";
  if (status === "failed") return "border-err/40 bg-err/10 text-err";
  if (status === "working") return "border-accent/40 bg-accent/10 text-accent";
  return "border-line text-ink-soft";
}

function CountTile({ label, value }: { label: string; value: number }) {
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
        <h3 className="min-w-0 break-words font-mono text-sm font-semibold">{name}</h3>
        <button
          type="button"
          onClick={() => onSelect(name)}
          className="rounded border border-line px-2 py-0.5 text-xs hover:bg-ink/5"
        >
          Inspect
        </button>
      </div>
      <div className="mt-2 grid grid-cols-2 gap-2 sm:grid-cols-5">
        <CountTile label="Total" value={counts.total} />
        <CountTile label="Waiting" value={counts.pending} />
        <CountTile label="Working" value={counts.working} />
        <CountTile label="Done" value={counts.completed} />
        <CountTile label="Failed" value={counts.failed} />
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
}: {
  selected: string;
  onSelect: (name: string) => void;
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
  }, [attempt]);

  const entries = state.s === "ok" ? Object.entries(state.stats.streams).sort(([a], [b]) => a.localeCompare(b)) : [];

  return (
    <section className="mt-6" data-testid="streams-stats">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h2 className="text-sm font-semibold">Queues</h2>
          <p className="mt-1 text-xs text-ink-soft">
            Each queue shows how much work is waiting, running, done, or failed.
          </p>
        </div>
        <button
          type="button"
          onClick={() => setAttempt((n) => n + 1)}
          disabled={state.s === "loading"}
          className="rounded border border-line px-2 py-1 text-xs hover:bg-ink/5 disabled:opacity-50"
        >
          {state.s === "loading" ? "Refreshing…" : "Refresh"}
        </button>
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
            {entries.length} queue{entries.length === 1 ? "" : "s"} ·{" "}
            {state.stats.leases ?? 0} active lease{state.stats.leases === 1 ? "" : "s"} ·{" "}
            {state.stats.watchers ?? 0} watcher{state.stats.watchers === 1 ? "" : "s"}
          </p>
          {entries.length === 0 ? (
            <div className="mt-3">
              <EmptyState
                title="No queues yet"
                detail={
                  <p className="mt-1 text-ink-soft">
                    Queues appear when an agent enqueues work. Use{" "}
                    <AppLink to="/work">Work</AppLink> to assign a task, or{" "}
                    <span className="font-mono">vant stream</span> on the pod host to
                    create and fill a queue.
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
}: {
  selected: string;
  canInfo: boolean;
  canList: boolean;
  canPeek: boolean;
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
    // inspect is intentionally read from this render; selected is the trigger.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selected]);

  return (
    <section className="mt-8" data-testid="streams-lookup">
      <h2 className="text-sm font-semibold">Inspect a queue</h2>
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
        <label className="min-w-0 flex-1 text-xs font-medium">
          Stream name
          <input
            value={name}
            onChange={(event) => setName(event.target.value)}
            placeholder="forumpub"
            className="mt-1 w-full rounded border border-line bg-paper px-2 py-1.5 font-mono text-xs"
          />
        </label>
        <button
          type="submit"
          disabled={!name.trim() || state.s === "loading"}
          className="rounded border border-line px-2 py-1.5 text-xs hover:bg-ink/5 disabled:opacity-50"
        >
          {state.s === "loading" ? "Reading…" : "Inspect stream"}
        </button>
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
                <CountTile label="Total" value={state.info.total} />
                <CountTile label="Waiting" value={state.info.pending} />
                <CountTile label="Working" value={state.info.working} />
                <CountTile label="Done" value={state.info.completed} />
                <CountTile label="Failed" value={state.info.failed} />
              </div>
            </div>
          ) : null}

          {canPeek ? (
            <div className="rounded-lg border border-line bg-surface p-3" data-testid="streams-peek">
              <h3 className="text-sm font-semibold">Next waiting item</h3>
              {state.peek ? (
                <div className="mt-2 text-xs">
                  <p className="break-words text-ink-soft">{taskSummary(state.peek.task)}</p>
                  <p className="mt-1 font-mono text-[10px] text-ink-soft">
                    {state.peek.id} · {state.peek.status ?? "unknown"} · created {formatWhen(state.peek.created)}
                  </p>
                  <details className="mt-2 text-[10px] text-ink-soft">
                    <summary className="cursor-pointer">Details</summary>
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
              <h3 className="text-sm font-semibold">Work items</h3>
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
                        <summary className="cursor-pointer">Details</summary>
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

export default function Streams() {
  const open = useDoorOpen();
  const operatorSeat = useOperatorSeat();
  const toolsQ = useToolsQuery();
  const [selected, setSelected] = useState("");

  if (!open) {
    return (
      <div>
        <h1 className="text-lg font-semibold">Streams</h1>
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
        <h1 className="text-lg font-semibold">Streams</h1>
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

  const caps = toolsQ.isSuccess ? toolsByPrefix(toolsQ.data, "stream_") : [];
  const has = (name: string) => caps.some((cap) => cap.name === name);
  const hasStats = has(TOOLS.stats);
  const hasList = has(TOOLS.list);
  const hasInfo = has(TOOLS.info);
  const hasPeek = has(TOOLS.peek);

  return (
    <div>
      <h1 className="text-lg font-semibold">Streams</h1>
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

      {hasStats ? <StatsPanel selected={selected} onSelect={setSelected} /> : null}
      {hasList || hasInfo || hasPeek ? (
        <StreamLookup
          selected={selected}
          canInfo={hasInfo}
          canList={hasList}
          canPeek={hasPeek}
        />
      ) : null}
    </div>
  );
}
