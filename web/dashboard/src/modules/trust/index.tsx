import { useEffect, useState } from "react";
import { ApiError, exec } from "../../api";
import { Refusal } from "../../frame/Refusal";
import { NotConnected, useDoorOpen, useOperatorSeat, useToolsQuery, toolsByPrefix } from "../../frame/conn";
import { EmptyState, PanelSkeleton } from "../../frame/ui";

/**
 * Module: trust. Read-only trust and lineage views:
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
      <p className="text-[10px] font-semibold uppercase tracking-wider text-ink-soft">{label}</p>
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

  const hasTrustCaps =
    toolsQ.isSuccess &&
    (toolsByPrefix(toolsQ.data, "trust_").length > 0 ||
      toolsByPrefix(toolsQ.data, "lineage_").length > 0);

  useEffect(() => {
    if (!open || !operatorSeat || !hasTrustCaps) return;
    let alive = true;
    setLeaderboard({ s: "loading" });
    setLineage({ s: "loading" });
    Promise.allSettled([
      exec("trust_leaderboard", { limit: 20 }),
      exec("lineage_stats", {}),
    ]).then(([leaderResult, lineageResult]) => {
      if (!alive) return;
      if (leaderResult.status === "fulfilled") {
        setLeaderboard({ s: "ok", data: parseLeaderboard(leaderResult.value) });
      } else {
        setLeaderboard({ s: "down", message: errorText(leaderResult.reason) });
      }
      if (lineageResult.status === "fulfilled") {
        const parsed = parseLineageStats(lineageResult.value);
        if (parsed) setLineage({ s: "ok", data: parsed });
        else setLineage({ s: "down", message: "The pod sent a lineage summary this page could not read." });
      } else {
        setLineage({ s: "down", message: errorText(lineageResult.reason) });
      }
    });
    return () => {
      alive = false;
    };
  }, [attempt, hasTrustCaps, open, operatorSeat]);

  if (!open) {
    return (
      <div>
        <h1 className="text-lg font-semibold">Trust</h1>
        <p className="mt-1 text-sm text-ink-soft">{INTRO}</p>
        <NotConnected why="No account is signed in yet. Sign in to see trust and lineage." />
      </div>
    );
  }

  if (!operatorSeat) {
    return (
      <div>
        <h1 className="text-lg font-semibold">Trust</h1>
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
          <h1 className="text-lg font-semibold">Trust</h1>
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
        <h1 className="text-lg font-semibold">Trust</h1>
        <p className="mt-1 text-sm text-ink-soft">{INTRO}</p>
        <PanelSkeleton rows={4} />
      </div>
    );
  }

  const caps = [
    ...toolsByPrefix(toolsQ.data, "trust_"),
    ...toolsByPrefix(toolsQ.data, "lineage_"),
  ];
  if (caps.length === 0) {
    return (
      <div>
        <h1 className="text-lg font-semibold">Trust</h1>
        <p className="mt-1 text-sm text-ink-soft">{INTRO}</p>
        <NotConnected why="This account cannot use trust or lineage actions on this pod." />
      </div>
    );
  }

  const refreshing = leaderboard.s === "loading" || lineage.s === "loading";

  const checkScore = async () => {
    const id = entityId.trim();
    if (!id) return;
    setScoreBusy(true);
    setScore(null);
    setScoreError(null);
    try {
      const parsed = parseTrustScore(await exec("trust_getScore", { entityId: id }));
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
      const parsed = parseTrustCheck(await exec("trust_can", { entityId: id, action }));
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
      const parsed = parseLineageTrace(await exec("lineage_trace", { id, depth: 5 }));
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
          <h1 className="text-lg font-semibold">Trust</h1>
          <p className="mt-1 text-sm text-ink-soft">{INTRO}</p>
        </div>
        <button
          type="button"
          onClick={() => setAttempt((n) => n + 1)}
          disabled={refreshing}
          className="rounded border border-line px-2 py-1 text-xs hover:bg-ink/5 disabled:opacity-50"
        >
          {refreshing ? "Refreshing…" : "Refresh"}
        </button>
      </div>

      <section className="mt-4 rounded-lg border border-line bg-surface p-4" data-testid="trust-leaderboard">
        <h2 className="text-sm font-semibold">Trust leaderboard</h2>
        <p className="mt-1 text-xs text-ink-soft">
          The entities with the highest trust scores on this pod.
        </p>
        {leaderboard.s === "loading" ? <PanelSkeleton rows={2} /> : null}
        {leaderboard.s === "down" ? (
          <p role="alert" className="mt-2 text-sm text-ink-soft">
            {leaderboard.message}
          </p>
        ) : null}
        {leaderboard.s === "ok" && leaderboard.data.length === 0 ? (
          <div className="mt-3">
            <EmptyState
              title="No trust scores yet"
              detail={<p className="mt-1 text-ink-soft">Scores appear after the pod records trust interactions.</p>}
            />
          </div>
        ) : null}
        {leaderboard.s === "ok" && leaderboard.data.length > 0 ? (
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
          <h2 className="text-sm font-semibold">Check a trust score</h2>
          <p className="mt-1 text-xs text-ink-soft">Enter an entity id to read its score and karma.</p>
          <form
            className="mt-3 flex flex-wrap items-end gap-2"
            onSubmit={(event) => {
              event.preventDefault();
              void checkScore();
            }}
          >
            <label className="min-w-0 flex-1 text-xs text-ink-soft">
              Entity id
              <input
                value={entityId}
                onChange={(event) => setEntityId(event.target.value)}
                placeholder="agent, team, or organization id"
                className="mt-1 w-full rounded border border-line bg-paper px-2 py-1.5 text-sm text-ink"
              />
            </label>
            <button
              type="submit"
              disabled={scoreBusy || !entityId.trim()}
              className="rounded border border-line px-2 py-1.5 text-xs hover:bg-ink/5 disabled:opacity-50"
            >
              {scoreBusy ? "Checking…" : "Check score"}
            </button>
          </form>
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
          <h2 className="text-sm font-semibold">Check a permission</h2>
          <p className="mt-1 text-xs text-ink-soft">
            See whether an entity meets the trust level for an action.
          </p>
          <form
            className="mt-3 space-y-2"
            onSubmit={(event) => {
              event.preventDefault();
              void checkPermission();
            }}
          >
            <label className="block text-xs text-ink-soft">
              Entity id
              <input
                value={checkEntity}
                onChange={(event) => setCheckEntity(event.target.value)}
                placeholder="agent, team, or organization id"
                className="mt-1 w-full rounded border border-line bg-paper px-2 py-1.5 text-sm text-ink"
              />
            </label>
            <label className="block text-xs text-ink-soft">
              Action
              <input
                value={checkAction}
                onChange={(event) => setCheckAction(event.target.value)}
                placeholder="for example write_brain"
                className="mt-1 w-full rounded border border-line bg-paper px-2 py-1.5 text-sm text-ink"
              />
            </label>
            <button
              type="submit"
              disabled={checkBusy || !checkEntity.trim() || !checkAction.trim()}
              className="rounded border border-line px-2 py-1.5 text-xs hover:bg-ink/5 disabled:opacity-50"
            >
              {checkBusy ? "Checking…" : "Check permission"}
            </button>
          </form>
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
        <h2 className="text-sm font-semibold">Lineage summary</h2>
        <p className="mt-1 text-xs text-ink-soft">
          Where records on this pod came from and how many links they have.
        </p>
        {lineage.s === "loading" ? <PanelSkeleton rows={2} /> : null}
        {lineage.s === "down" ? (
          <p role="alert" className="mt-2 text-sm text-ink-soft">{lineage.message}</p>
        ) : null}
        {lineage.s === "ok" ? (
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
        <h2 className="text-sm font-semibold">Trace lineage</h2>
        <p className="mt-1 text-xs text-ink-soft">Enter a record id to see its entry and ancestors.</p>
        <form
          className="mt-3 flex flex-wrap items-end gap-2"
          onSubmit={(event) => {
            event.preventDefault();
            void checkTrace();
          }}
        >
          <label className="min-w-0 flex-1 text-xs text-ink-soft">
            Record id
            <input
              value={traceId}
              onChange={(event) => setTraceId(event.target.value)}
              placeholder="record id"
              className="mt-1 w-full rounded border border-line bg-paper px-2 py-1.5 text-sm text-ink"
            />
          </label>
          <button
            type="submit"
            disabled={traceBusy || !traceId.trim()}
            className="rounded border border-line px-2 py-1.5 text-xs hover:bg-ink/5 disabled:opacity-50"
          >
            {traceBusy ? "Tracing…" : "Trace lineage"}
          </button>
        </form>
        {traceError ? (
          <p role="alert" className="mt-3 break-words text-sm text-ink-soft">{traceError}</p>
        ) : null}
        {trace ? (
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
              <summary className="cursor-pointer">Details</summary>
              <pre className="mt-1 overflow-x-auto whitespace-pre-wrap break-words rounded bg-paper p-2 font-mono text-[10px]">
                {JSON.stringify(trace, null, 2)}
              </pre>
            </details>
          </div>
        ) : null}
      </section>
    </div>
  );
}
