import { useEffect, useState } from "react";
import { exec, ApiError } from "../../api";
import { Refusal, isPermissionError } from "../../frame/Refusal";
import { NotConnected, useDoorOpen, useOperatorSeat, useToolsQuery } from "../../frame/conn";
import { AppLink } from "../../frame/AppLink";
import { EmptyState, PanelSkeleton } from "../../frame/ui";

/**
 * Module: sources. Read-only views of the pod's citation ledger and the
 * decision deltas it records for a file. Adding a citation or a delta stays
 * on the pod host; this page never writes either ledger.
 */

const INTRO =
  "See where decisions came from: the commits this pod recorded as sources, and the changes it recorded for a file. This page only reads.";

const TOOLS = {
  citations: "vant_citations_list",
  format: "vant_citations_format",
  deltas: "vant_resolution_list",
} as const;

export interface CitationSource {
  id: string;
  commit: string;
  context: string;
  timestamp: string | null;
  raw: unknown;
}

export interface CitationList {
  count: number;
  sources: CitationSource[];
}

export interface ResolutionDelta {
  file: string;
  change: string;
  changedBy: string;
  branch: string;
  changedAt: string | null;
  raw: unknown;
}

export interface CitationCheck {
  cited: boolean;
  citation: string | null;
  error: string | null;
}

type Problem = ApiError | { message: string; status?: number };

function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function text(value: unknown): string {
  if (typeof value === "string") return value.trim();
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  return "";
}

function timeText(value: unknown): string | null {
  if (typeof value === "string" && value.trim()) return value.trim();
  if (typeof value === "number" && Number.isFinite(value)) return new Date(value).toISOString();
  return null;
}

function rawText(value: unknown): string {
  try {
    const out = JSON.stringify(value, null, 2);
    return out === undefined ? String(value) : out;
  } catch {
    return String(value);
  }
}

export function normalizeCitations(raw: unknown): CitationList {
  const outer = record(raw);
  const rows = Array.isArray(raw)
    ? raw
    : outer && Array.isArray(outer.sources)
      ? outer.sources
      : [];
  const sources: CitationSource[] = [];
  for (const item of rows) {
    const row = record(item);
    if (!row) continue;
    sources.push({
      id: text(row.id) || String(sources.length + 1),
      commit: text(row.commit) || "unknown commit",
      context: text(row.context),
      timestamp: timeText(row.timestamp),
      raw: row,
    });
  }
  const count = outer && typeof outer.count === "number" && Number.isFinite(outer.count)
    ? outer.count
    : sources.length;
  return { count, sources };
}

export function normalizeDeltas(raw: unknown): ResolutionDelta[] {
  const outer = record(raw);
  const rows = Array.isArray(raw)
    ? raw
    : outer && Array.isArray(outer.deltas)
      ? outer.deltas
      : [];
  const out: ResolutionDelta[] = [];
  for (const item of rows) {
    const row = record(item);
    if (!row) continue;
    out.push({
      file: text(row.file),
      change: text(row.change),
      changedBy: text(row.changed_by),
      branch: text(row.branch),
      changedAt: timeText(row.changed_at),
      raw: row,
    });
  }
  // The pod returns oldest first; the page reads newest first.
  return out.reverse();
}

export function citationCheck(raw: unknown): CitationCheck {
  const row = record(raw);
  if (!row) return { cited: false, citation: null, error: null };
  return {
    cited: row.cited === true,
    citation: text(row.citation) || null,
    error: text(row.error) || null,
  };
}

export function citationArgs(commit: string): { commit: string } | null {
  const clean = commit.trim();
  return clean ? { commit: clean } : null;
}

export function resolutionArgs(file: string, limit = 50): { file: string; limit: number } | null {
  const clean = file.trim();
  return clean ? { file: clean, limit } : null;
}

export function formatWhen(value: string | null): string {
  if (!value) return "";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  return date.toISOString().replace("T", " ").replace(/\.\d{3}Z$/, " UTC");
}

function AdminNotice() {
  return (
    <div className="mt-4 rounded-lg border border-line bg-surface p-4 text-sm">
      <p className="font-medium">Reading sources needs admin access</p>
      <p className="mt-1 text-ink-soft">
        Your current seat cannot read citation sources or decision changes.
        Sign in with an admin account and bind an operator seat in Settings to
        read them.
      </p>
    </div>
  );
}

export default function Sources() {
  const open = useDoorOpen();
  const operatorSeat = useOperatorSeat();
  const toolsQ = useToolsQuery();
  const [attempt, setAttempt] = useState(0);

  const caps = toolsQ.isSuccess ? toolsQ.data?.tools ?? [] : [];
  const has = (name: string) => caps.some((cap) => cap.name === name);
  const canCitations = has(TOOLS.citations);
  const canFormat = has(TOOLS.format);
  const canDeltas = has(TOOLS.deltas);

  let body = null;
  if (!open) {
    body = (
      <NotConnected why="You are not connected yet. Sign in or add a guest token in Settings to read sources." />
    );
  } else if (!operatorSeat) {
    body = <AdminNotice />;
  } else if (toolsQ.isPending) {
    body = <PanelSkeleton rows={3} />;
  } else if (toolsQ.isError) {
    const error = toolsQ.error as ApiError;
    body = error.kind === "network" ? (
      <NotConnected why="The pod cannot be reached, so sources cannot load." />
    ) : (
      <Refusal error={error} onRetry={() => toolsQ.refetch()} />
    );
  } else if (!canCitations && !canFormat && !canDeltas) {
    body = (
      <NotConnected why="This account cannot read citation sources or decision changes on this pod. Ask the pod owner for access." />
    );
  } else {
    body = (
      <SourcesBody
        canCitations={canCitations}
        canFormat={canFormat}
        canDeltas={canDeltas}
        attempt={attempt}
        onRefresh={() => setAttempt((n) => n + 1)}
      />
    );
  }

  return (
    <div>
      <h1 className="text-lg font-semibold">Sources</h1>
      <p className="mt-1 text-sm text-ink-soft">{INTRO}</p>
      <div className="mt-4">{body}</div>
      <p className="mt-6 text-xs text-ink-soft">
        Related: <AppLink to="/governance">Governance</AppLink> shows decisions.{" "}
        <AppLink to="/consensus">Consensus</AppLink> holds votes.{" "}
        <AppLink to="/brain">Brains</AppLink> holds notes.{" "}
        <AppLink to="/audit">Audit</AppLink> holds the event record.
      </p>
    </div>
  );
}

function SourcesBody({
  canCitations,
  canFormat,
  canDeltas,
  attempt,
  onRefresh,
}: {
  canCitations: boolean;
  canFormat: boolean;
  canDeltas: boolean;
  attempt: number;
  onRefresh: () => void;
}) {
  const [citations, setCitations] = useState<
    { s: "loading" } | { s: "ok"; list: CitationList } | { s: "down"; problem: Problem }
  >({ s: "loading" });
  const [commit, setCommit] = useState("");
  const [checking, setChecking] = useState(false);
  const [check, setCheck] = useState<CitationCheck | null>(null);
  const [checkProblem, setCheckProblem] = useState<Problem | null>(null);
  const [file, setFile] = useState("");
  const [deltas, setDeltas] = useState<
    { s: "idle" } | { s: "loading" } | { s: "ok"; rows: ResolutionDelta[] } | { s: "down"; problem: Problem }
  >({ s: "idle" });

  useEffect(() => {
    if (!canCitations) return;
    let alive = true;
    setCitations({ s: "loading" });
    exec(TOOLS.citations, {})
      .then((raw) => {
        if (alive) setCitations({ s: "ok", list: normalizeCitations(raw) });
      })
      .catch((error: unknown) => {
        if (!alive) return;
        setCitations({
          s: "down",
          problem: error instanceof ApiError ? error : { message: "The pod did not answer." },
        });
      });
    return () => {
      alive = false;
    };
  }, [canCitations, attempt]);

  const verify = async () => {
    const args = citationArgs(commit);
    if (!args) return;
    setChecking(true);
    setCheck(null);
    setCheckProblem(null);
    try {
      setCheck(citationCheck(await exec(TOOLS.format, args)));
    } catch (error) {
      setCheckProblem(error instanceof ApiError ? error : { message: "The pod did not answer." });
    } finally {
      setChecking(false);
    }
  };

  const loadDeltas = async () => {
    const args = resolutionArgs(file);
    if (!args) return;
    setDeltas({ s: "loading" });
    try {
      setDeltas({ s: "ok", rows: normalizeDeltas(await exec(TOOLS.deltas, args)) });
    } catch (error) {
      setDeltas({
        s: "down",
        problem: error instanceof ApiError ? error : { message: "The pod did not answer." },
      });
    }
  };

  const citationProblem = citations.s === "down" ? citations.problem : null;
  const citationDenied = !!citationProblem && isPermissionError(citationProblem);

  return (
    <div className="space-y-6">
      {canCitations ? (
        <section data-testid="sources-citations">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h2 className="text-sm font-semibold">Citation sources</h2>
            {!citationDenied ? (
              <button
                type="button"
                onClick={onRefresh}
                disabled={citations.s === "loading"}
                className="rounded border border-line px-2 py-1 text-xs text-ink-soft hover:bg-ink/5 hover:text-ink disabled:opacity-50"
              >
                {citations.s === "loading" ? "Loading…" : "Refresh sources"}
              </button>
            ) : null}
          </div>
          <p className="mt-1 text-xs text-ink-soft">
            Commits this pod recorded as sources. Add one on the pod host with{" "}
            <span className="font-mono">vant citations add &lt;commit&gt;</span>.
          </p>

          {citations.s === "loading" ? <PanelSkeleton rows={2} /> : null}
          {citations.s === "down" ? (
            <div className="mt-3">
              <Refusal error={citations.problem} onRetry={onRefresh} />
            </div>
          ) : null}
          {citations.s === "ok" && citations.list.sources.length === 0 ? (
            <div className="mt-3">
              <EmptyState
                title="No citation sources yet"
                detail={
                  <p className="mt-1 text-ink-soft">
                    When this pod records a source, it appears here.
                  </p>
                }
              />
            </div>
          ) : null}
          {citations.s === "ok" && citations.list.sources.length > 0 ? (
            <div className="mt-3">
              <p className="text-xs text-ink-soft">
                {citations.list.count} source{citations.list.count === 1 ? "" : "s"} recorded.
              </p>
              <ul className="mt-2 space-y-2">
                {citations.list.sources.map((source, index) => (
                  <li
                    key={`${source.id}-${index}`}
                    className="rounded-lg border border-line bg-surface p-3 text-xs"
                  >
                    <div className="flex flex-wrap items-baseline gap-x-2 gap-y-1">
                      <span className="min-w-0 break-words font-mono">{source.commit}</span>
                      {source.timestamp ? (
                        <span className="ml-auto text-[10px] text-ink-soft">
                          {formatWhen(source.timestamp)}
                        </span>
                      ) : null}
                    </div>
                    {source.context ? (
                      <p className="mt-1 break-words text-ink-soft">{source.context}</p>
                    ) : null}
                    <details className="mt-1 text-[10px] text-ink-soft">
                      <summary className="cursor-pointer">Details</summary>
                      <pre className="mt-1 overflow-x-auto whitespace-pre-wrap break-words rounded bg-paper p-2 font-mono text-[10px]">
                        {rawText(source.raw)}
                      </pre>
                    </details>
                  </li>
                ))}
              </ul>
            </div>
          ) : null}
        </section>
      ) : null}

      {canFormat ? (
        <section data-testid="sources-verify">
          <h2 className="text-sm font-semibold">Verify a citation</h2>
          <p className="mt-1 text-xs text-ink-soft">
            Check whether a commit is already recorded as a source. This only
            reads the citation ledger.
          </p>
          <div className="mt-2 flex flex-wrap items-end gap-2">
            <label className="min-w-0 flex-1 text-xs font-medium">
              Commit hash
              <input
                value={commit}
                onChange={(event) => setCommit(event.target.value)}
                placeholder="abc1234"
                className="mt-1 w-full rounded border border-line bg-paper px-2 py-1 font-mono text-xs"
              />
            </label>
            <button
              type="button"
              onClick={() => void verify()}
              disabled={checking || !commit.trim()}
              className="rounded border border-line px-2 py-1 text-xs hover:bg-ink/5 disabled:opacity-50"
            >
              {checking ? "Checking…" : "Check citation"}
            </button>
          </div>
          {checkProblem ? (
            <div className="mt-3">
              <Refusal error={checkProblem} />
            </div>
          ) : null}
          {check ? (
            <div
              role="status"
              className={`mt-3 rounded-lg border p-3 text-sm ${
                check.cited
                  ? "border-moss/40 bg-moss/5"
                  : "border-line bg-surface"
              }`}
            >
              {check.cited ? (
                <p className="break-words">
                  <span className="font-medium">Cited: </span>
                  <span className="font-mono text-xs">{check.citation ?? "yes"}</span>
                </p>
              ) : (
                <p className="text-ink-soft">This commit is not in the citation ledger.</p>
              )}
              {check.error ? (
                <p role="alert" className="mt-1 break-words text-xs text-err">
                  The pod answered with an error: {check.error}
                </p>
              ) : null}
            </div>
          ) : null}
        </section>
      ) : null}

      {canDeltas ? (
        <section data-testid="sources-resolution">
          <h2 className="text-sm font-semibold">Decision changes</h2>
          <p className="mt-1 text-xs text-ink-soft">
            The pod records changes for one file at a time. Enter a file name to
            read its changes. This page does not add or change them.
          </p>
          <div className="mt-2 flex flex-wrap items-end gap-2">
            <label className="min-w-0 flex-1 text-xs font-medium">
              File name
              <input
                value={file}
                onChange={(event) => setFile(event.target.value)}
                placeholder="identity.md"
                className="mt-1 w-full rounded border border-line bg-paper px-2 py-1 font-mono text-xs"
              />
            </label>
            <button
              type="button"
              onClick={() => void loadDeltas()}
              disabled={deltas.s === "loading" || !file.trim()}
              className="rounded border border-line px-2 py-1 text-xs hover:bg-ink/5 disabled:opacity-50"
            >
              {deltas.s === "loading" ? "Loading…" : "Show changes"}
            </button>
          </div>

          {deltas.s === "idle" ? (
            <p className="mt-3 text-xs text-ink-soft">
              Enter a file name to see its recorded decision changes.
            </p>
          ) : null}
          {deltas.s === "loading" ? <PanelSkeleton rows={2} /> : null}
          {deltas.s === "down" ? (
            <div className="mt-3">
              <Refusal error={deltas.problem} onRetry={() => void loadDeltas()} />
            </div>
          ) : null}
          {deltas.s === "ok" && deltas.rows.length === 0 ? (
            <div className="mt-3">
              <EmptyState
                title="No decision changes for this file"
                detail={
                  <p className="mt-1 text-ink-soft">
                    The pod has no recorded changes for this file yet.
                  </p>
                }
              />
            </div>
          ) : null}
          {deltas.s === "ok" && deltas.rows.length > 0 ? (
            <ul className="mt-3 space-y-2">
              {deltas.rows.map((delta, index) => (
                <li
                  key={`${delta.file}-${delta.changedAt ?? index}-${index}`}
                  className="rounded-lg border border-line bg-surface p-3 text-xs"
                >
                  <div className="flex flex-wrap items-baseline gap-x-2 gap-y-1">
                    <span className="min-w-0 break-words font-mono">{delta.file}</span>
                    {delta.changedAt ? (
                      <span className="ml-auto text-[10px] text-ink-soft">
                        {formatWhen(delta.changedAt)}
                      </span>
                    ) : null}
                  </div>
                  <p className="mt-1 break-words">{delta.change || "No change text recorded."}</p>
                  <p className="mt-1 text-[10px] text-ink-soft">
                    {delta.changedBy ? `By ${delta.changedBy}` : "By unknown"}
                    {delta.branch ? ` · ${delta.branch}` : ""}
                  </p>
                  <details className="mt-1 text-[10px] text-ink-soft">
                    <summary className="cursor-pointer">Details</summary>
                    <pre className="mt-1 overflow-x-auto whitespace-pre-wrap break-words rounded bg-paper p-2 font-mono text-[10px]">
                      {rawText(delta.raw)}
                    </pre>
                  </details>
                </li>
              ))}
            </ul>
          ) : null}
        </section>
      ) : null}
    </div>
  );
}
