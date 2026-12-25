import { useEffect, useState, type FormEvent } from "react";
import { ApiError, exec } from "../../api";
import { Refusal } from "../../frame/Refusal";
import { NotConnected, useDoorOpen, useOperatorSeat, useToolsQuery } from "../../frame/conn";
import { EmptyState, PanelSkeleton } from "../../frame/ui";
import { Help } from "../../frame/Tooltip";
import { actionFailure } from "../../lib/action-result";
import { SourceActions } from "../sources";
import { FieldLabel } from "../../frame/FieldLabel";

/**
 * Module: resolution. Read-only view of the pod's thought-resolution ledger
 * and the commits it records as citation sources:
 *   resolution_status    -> resolutions + layer status (lib/resolution.js)
 *   vant_citations_list  -> citation sources (lib/citations.js)
 *   vant_citations_format -> explicit verify of one commit hash
 * Operator-only SourceActions forms handle citation add and resolution track.
 */

const TOOLS = {
  ledger: "resolution_status",
  citations: "vant_citations_list",
  format: "vant_citations_format",
} as const;

const INTRO =
  "See the decisions this pod recorded and the commits it cites as sources. An operator seat can add citations and track decision changes below.";

export interface ResolutionRow {
  file: string;
  entry: string;
  status: string;
  reason: string | null;
  createdAt: string | null;
  expiresAt: string | null;
  raw: Record<string, unknown>;
}

export interface ResolutionLayer {
  name: string | null;
  type: string | null;
  enabled: boolean | null;
  config: unknown;
  state: unknown;
}

export interface ResolutionLedger {
  resolutions: ResolutionRow[];
  layer: ResolutionLayer | null;
}

export interface CitationSource {
  id: string;
  commit: string;
  context: string;
  timestamp: string | null;
  raw: Record<string, unknown>;
}

export interface CitationList {
  count: number;
  sources: CitationSource[];
}

export interface CitationResult {
  cited: boolean;
  citation: string | null;
  error: string | null;
}

type Problem = ApiError | { message: string; status?: number };

type Load<T> =
  | { s: "loading" }
  | { s: "ok"; data: T; raw: unknown }
  | { s: "down"; problem: Problem };

type CitationsState = { s: "absent" } | Load<CitationList>;

type VerifyState =
  | { s: "idle" }
  | { s: "busy" }
  | { s: "done"; result: CitationResult; commit: string };

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function unwrap(raw: unknown): unknown {
  let value = raw;
  for (let i = 0; i < 2; i += 1) {
    if (!isRecord(value) || !("result" in value)) break;
    const inner = value.result;
    if (inner === undefined) break;
    value = inner;
  }
  return value;
}

function text(value: unknown): string | null {
  if (typeof value === "string") return value.trim() ? value.trim() : null;
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  return null;
}

function timeText(value: unknown): string | null {
  if (typeof value === "string" && value.trim()) return value.trim();
  if (typeof value === "number" && Number.isFinite(value) && value > 0) {
    const d = new Date(value);
    // A finite number can still be outside the Date range (|n| > 8.64e15);
    // toISOString throws RangeError there, so one bent row must not fail the list.
    return Number.isNaN(d.getTime()) ? null : d.toISOString();
  }
  return null;
}

export function answerError(raw: unknown): string | null {
  const value = unwrap(raw);
  const failure = actionFailure(value);
  if (failure) return `refused — ${failure.code ? `${failure.code}: ` : ""}${failure.message}`;
  if (!isRecord(value)) return null;
  return text(value.error) || null;
}

function errorMessage(error: unknown): string {
  if (error instanceof ApiError) return error.message;
  if (error instanceof Error) return error.message;
  return String(error);
}

function asProblem(error: unknown): Problem {
  return error instanceof ApiError
    ? error
    : { message: error instanceof Error ? error.message : "The pod did not answer." };
}

function isNetworkProblem(problem: Problem): boolean {
  return problem instanceof ApiError && problem.kind === "network";
}

function pretty(raw: unknown): string {
  try {
    const out = JSON.stringify(raw, null, 2);
    return out === undefined ? String(raw) : out;
  } catch {
    return String(raw);
  }
}

/** Readable UTC timestamp for a recorded time; never invents a date. */
export function formatWhen(value: unknown): string {
  if (typeof value === "number" && Number.isFinite(value) && value > 0) {
    const d = new Date(value);
    if (Number.isNaN(d.getTime())) return "not reported";
    return d.toISOString().slice(0, 19).replace("T", " ") + " UTC";
  }
  if (typeof value === "string" && value.trim()) {
    const clean = value.trim();
    const parsed = new Date(clean);
    if (!Number.isNaN(parsed.getTime())) {
      return parsed.toISOString().slice(0, 19).replace("T", " ") + " UTC";
    }
    return clean;
  }
  return "not reported";
}

/** Read the pod's resolution_status answer, or null when unreadable. */
export function normalizeResolution(raw: unknown): ResolutionLedger | null {
  const value = unwrap(raw);
  if (!isRecord(value) || !Array.isArray(value.resolutions)) return null;

  const resolutions: ResolutionRow[] = [];
  for (const item of value.resolutions) {
    if (!isRecord(item)) continue;
    const file = text(item.file) ?? "";
    const entry = text(item.entry) ?? "";
    if (!file && !entry) continue;
    resolutions.push({
      file,
      entry,
      status: text(item.status) ?? "unknown",
      reason: text(item.reason),
      createdAt: timeText(item.createdAt ?? item.created_at ?? item.created ?? item.resolvedAt ?? item.resolved_at),
      expiresAt: timeText(item.expiresAt ?? item.expires_at ?? item.expires),
      raw: item,
    });
  }

  let layer: ResolutionLayer | null = null;
  if (isRecord(value.layer)) {
    const row = value.layer;
    layer = {
      name: text(row.name),
      type: text(row.type),
      enabled: typeof row.enabled === "boolean" ? row.enabled : null,
      config: row.config,
      state: row.state,
    };
  }

  return { resolutions, layer };
}

/** Read the pod's citation list answer, or null when unreadable. */
export function normalizeCitations(raw: unknown): CitationList | null {
  const value = unwrap(raw);
  const rows = Array.isArray(value)
    ? value
    : isRecord(value) && Array.isArray(value.sources)
      ? value.sources
      : null;
  if (!rows) return null;

  const sources: CitationSource[] = [];
  for (const item of rows) {
    if (!isRecord(item)) continue;
    const commit = text(item.commit);
    if (!commit) continue;
    sources.push({
      id: text(item.id) ?? String(sources.length + 1),
      commit,
      context: text(item.context) ?? "",
      timestamp: timeText(item.timestamp ?? item.addedAt ?? item.added_at),
      raw: item,
    });
  }

  const outer = isRecord(value) ? value : null;
  const count =
    outer && typeof outer.count === "number" && Number.isFinite(outer.count)
      ? outer.count
      : sources.length;
  return { count, sources };
}

/** Build the verify request, or null when the commit field is blank. */
export function citationArgs(commit: string): { commit: string } | null {
  const trimmed = typeof commit === "string" ? commit.trim() : "";
  return trimmed ? { commit: trimmed } : null;
}

/** Read the pod's citation verify answer without inventing a cited verdict. */
export function citationResult(raw: unknown): CitationResult {
  const value = unwrap(raw);
  if (!isRecord(value)) return { cited: false, citation: null, error: null };
  const cited = value.cited === true;
  return {
    cited,
    citation: cited ? text(value.citation) : null,
    error: text(value.error),
  };
}

/** The explicit citation check action: one door call, typed failure kept. */
export async function verifyCitation(
  commit: string,
  call: (name: string, args: Record<string, unknown>) => Promise<unknown> = exec,
): Promise<CitationResult> {
  const args = citationArgs(commit);
  if (!args) return { cited: false, citation: null, error: "Enter a commit hash to check." };
  try {
    const raw = await call(TOOLS.format, args);
    return citationResult(raw);
  } catch (error) {
    return { cited: false, citation: null, error: errorMessage(error) };
  }
}

export interface ResolutionViewProps {
  ledger: Load<ResolutionLedger>;
  citations: CitationsState;
  canVerify: boolean;
  commit: string;
  verifyState: VerifyState;
  refreshing: boolean;
  onCommitChange: (value: string) => void;
  onVerify: () => void;
  onRefresh: () => void;
}

function RawFold({ raw }: { raw: unknown }) {
  return (
    <details className="mt-3 text-[10px] text-ink-soft">
      <summary className="cursor-pointer">Raw answer</summary>
      <pre className="mt-1 overflow-x-auto whitespace-pre-wrap break-words rounded bg-paper p-2 font-mono text-[10px]">
        {pretty(raw)}
      </pre>
    </details>
  );
}

function ProblemLine({ problem, onRetry }: { problem: Problem; onRetry?: () => void }) {
  if (isNetworkProblem(problem)) {
    return (
      <NotConnected why="The pod is not reachable, so resolution records cannot be shown." />
    );
  }
  return <Refusal error={problem} onRetry={onRetry} />;
}

export function ResolutionView({
  ledger,
  citations,
  canVerify,
  commit,
  verifyState,
  refreshing,
  onCommitChange,
  onVerify,
  onRefresh,
}: ResolutionViewProps) {
  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    onVerify();
  }

  return (
    <div>
      <div className="mt-4 flex flex-wrap items-start justify-between gap-3">
        <p className="min-w-0 flex-1 text-xs text-ink-soft">
          Resolutions come from the pod&apos;s resolution ledger. Citations are
          the commits the pod records as sources. The ledgers are read here;
          operator writes are below.
        </p>
        <Help text="Read the resolution ledger and citation sources again from the pod. It changes nothing.">
          <button
            type="button"
            data-testid="resolution-refresh"
            onClick={onRefresh}
            disabled={refreshing}
            className="rounded border border-line px-2 py-1 text-xs hover:bg-ink/5 disabled:opacity-50"
          >
            {refreshing ? "Refreshing…" : "Refresh"}
          </button>
        </Help>
      </div>

      {ledger.s === "loading" ? (
        <div className="mt-4" data-testid="resolution-loading">
          <PanelSkeleton rows={3} />
        </div>
      ) : null}

      {ledger.s === "down" ? (
        <div className="mt-4">
          <ProblemLine problem={ledger.problem} onRetry={onRefresh} />
        </div>
      ) : null}

      {ledger.s === "ok" ? (
        <>
          <section className="mt-6 min-w-0" data-testid="resolution-layer">
            <h2 className="text-base font-semibold">
              <Help text="The resolution layer the pod reports, with its name, type, and whether it is enabled. These values come from the pod's resolution_status answer.">
                Layer status
              </Help>
            </h2>
            <p className="mt-0.5 text-xs text-ink-soft">
              The resolution layer as the pod reports it.
            </p>
            {ledger.data.layer ? (
              <div className="mt-3 grid min-w-0 gap-2 sm:grid-cols-3">
                <div className="min-w-0 rounded-lg border border-line bg-surface p-3">
                  <p className="text-[10px] font-semibold uppercase tracking-wider text-ink-soft">
                    <Help text="The layer name reported by the pod, or not reported when the pod omits it.">Name</Help>
                  </p>
                  <p className="mt-1 break-words text-sm font-medium">
                    {ledger.data.layer.name ?? "not reported"}
                  </p>
                </div>
                <div className="min-w-0 rounded-lg border border-line bg-surface p-3">
                  <p className="text-[10px] font-semibold uppercase tracking-wider text-ink-soft">
                    <Help text="The layer type reported by the pod, or not reported when the pod omits it.">Type</Help>
                  </p>
                  <p className="mt-1 break-words text-sm font-medium">
                    {ledger.data.layer.type ?? "not reported"}
                  </p>
                </div>
                <div className="min-w-0 rounded-lg border border-line bg-surface p-3">
                  <p className="text-[10px] font-semibold uppercase tracking-wider text-ink-soft">
                    <Help text="Whether the pod says this resolution layer is enabled. Not reported means the pod did not send a value.">Enabled</Help>
                  </p>
                  <p className="mt-1 break-words text-sm font-medium">
                    {ledger.data.layer.enabled === null
                      ? "not reported"
                      : ledger.data.layer.enabled
                        ? "Yes"
                        : "No"}
                  </p>
                </div>
              </div>
            ) : (
              <p className="mt-2 text-sm text-ink-soft">
                The pod did not report a layer status.
              </p>
            )}
          </section>

          <section className="mt-6 min-w-0" data-testid="resolution-resolutions">
            <h2 className="text-base font-semibold">
              <Help text="Each row is a resolution record from the pod's ledger: its entry, status, file, reason, and any expiry the pod reports. An empty list means the ledger has no records yet.">
                Resolutions ({ledger.data.resolutions.length})
              </Help>
            </h2>
            <p className="mt-0.5 text-xs text-ink-soft">
              Recorded decisions with their status, file, and expiry when the pod
              reports one.
            </p>
            {ledger.data.resolutions.length === 0 ? (
              <div className="mt-3">
                <EmptyState
                  title="No resolutions recorded"
                  detail={<p className="mt-1 text-ink-soft">The pod&apos;s resolution ledger has no resolutions yet.</p>}
                />
              </div>
            ) : (
              <ul className="mt-3 space-y-2" aria-label="Resolution records">
                {ledger.data.resolutions.map((row, index) => (
                  <li
                    key={`${row.file}:${row.entry}:${index}`}
                    className="min-w-0 rounded-lg border border-line bg-surface p-3 text-sm"
                  >
                    <div className="flex flex-wrap items-start justify-between gap-2">
                      <p className="min-w-0 break-words font-medium">
                        {row.entry || "unnamed entry"}
                      </p>
                      <span className="rounded-full border border-line bg-paper px-2 py-0.5 text-[11px] text-ink-soft">
                        {row.status}
                      </span>
                    </div>
                    <dl className="mt-2 grid min-w-0 gap-1 text-xs sm:grid-cols-2">
                      <div className="min-w-0">
                        <dt className="text-ink-soft">File</dt>
                        <dd className="break-all font-mono text-[11px]">
                          {row.file || "not reported"}
                        </dd>
                      </div>
                      {row.reason ? (
                        <div className="min-w-0">
                          <dt className="text-ink-soft">Reason</dt>
                          <dd className="break-words">{row.reason}</dd>
                        </div>
                      ) : null}
                      <div className="min-w-0">
                        <dt className="text-ink-soft">Created</dt>
                        <dd className="break-words">{formatWhen(row.createdAt)}</dd>
                      </div>
                      <div className="min-w-0">
                        <dt className="text-ink-soft">Expires</dt>
                        <dd className="break-words">{formatWhen(row.expiresAt)}</dd>
                      </div>
                    </dl>
                    <details className="mt-2 text-[10px] text-ink-soft">
                      <summary className="cursor-pointer">Raw row</summary>
                      <pre className="mt-1 overflow-x-auto whitespace-pre-wrap break-words rounded bg-paper p-2 font-mono text-[10px]">
                        {pretty(row.raw)}
                      </pre>
                    </details>
                  </li>
                ))}
              </ul>
            )}
            <RawFold raw={ledger.raw} />
          </section>
        </>
      ) : null}

      <section className="mt-6 min-w-0" data-testid="resolution-citations">
        <h2 className="text-base font-semibold">
          <Help text="Commits the pod records as sources for its answers. This list is read-only; the pod returns the count and each recorded source.">
            Citation sources
          </Help>
        </h2>
        <p className="mt-0.5 text-xs text-ink-soft">
          Commits this pod records as sources for its answers.
        </p>

        {citations.s === "absent" ? (
          <div className="mt-3">
            <EmptyState
              title="Citation sources are not available"
              detail={<p className="mt-1 text-ink-soft">This pod does not offer citation sources.</p>}
            />
          </div>
        ) : null}

        {citations.s === "loading" ? (
          <div className="mt-3">
            <PanelSkeleton rows={2} />
          </div>
        ) : null}

        {citations.s === "down" ? (
          <div className="mt-3">
            <ProblemLine problem={citations.problem} onRetry={onRefresh} />
          </div>
        ) : null}

        {citations.s === "ok" ? (
          <>
            <p className="mt-2 text-xs text-ink-soft">
              {citations.data.count} source{citations.data.count === 1 ? "" : "s"} recorded.
            </p>
            {citations.data.sources.length === 0 ? (
              <div className="mt-3">
                <EmptyState
                  title="No citation sources recorded"
                  detail={<p className="mt-1 text-ink-soft">The pod&apos;s citation ledger is empty.</p>}
                />
              </div>
            ) : (
              <ul className="mt-3 space-y-2" aria-label="Citation sources">
                {citations.data.sources.map((source) => (
                  <li
                    key={`${source.id}:${source.commit}`}
                    className="min-w-0 rounded-lg border border-line bg-surface p-3 text-sm"
                  >
                    <p className="break-all font-mono text-xs">{source.commit}</p>
                    {source.context ? (
                      <p className="mt-1 break-words text-xs text-ink-soft">{source.context}</p>
                    ) : null}
                    <p className="mt-1 text-[11px] text-ink-soft">
                      {formatWhen(source.timestamp)}
                    </p>
                  </li>
                ))}
              </ul>
            )}
            <RawFold raw={citations.raw} />
          </>
        ) : null}

        {canVerify ? (
          <form onSubmit={submit} className="mt-4 rounded-lg border border-line bg-surface p-3">
            <FieldLabel
              className="block text-sm"
              label={<>Check a citation</>}
              help="Enter one commit hash to ask the pod whether it is recorded as a citation source. This check adds nothing and changes no ledger."
            >
              <input
                value={commit}
                onChange={(event) => onCommitChange(event.target.value)}
                placeholder="Commit hash, e.g. abc1234"
                className="mt-1 w-full rounded border border-line px-2 py-1 text-sm"
              />
            </FieldLabel>
            <div className="mt-2 flex flex-wrap items-center gap-2">
              <Help text="Ask the pod to verify this commit hash against its citation ledger. The pod returns whether it is cited and the citation text, or a refusal.">
                <button
                  type="submit"
                  data-testid="resolution-verify"
                  disabled={verifyState.s === "busy"}
                  className="rounded border border-line px-3 py-1 text-sm hover:bg-ink/5 disabled:opacity-50"
                >
                  {verifyState.s === "busy" ? "Checking…" : "Check citation"}
                </button>
              </Help>
              <span className="text-xs text-ink-soft">
                This asks the pod whether the commit is recorded; it adds nothing.
              </span>
            </div>
            {verifyState.s === "done" ? (
              verifyState.result.error ? (
                <p role="alert" className="mt-2 break-words rounded border border-err/40 bg-err/5 p-2 text-xs text-err">
                  {verifyState.result.error}
                </p>
              ) : verifyState.result.cited ? (
                <div role="status" className="mt-2 rounded border border-moss/40 bg-moss/10 p-2 text-xs text-moss">
                  <p>Citation found for {verifyState.commit}.</p>
                  <p className="mt-1 break-words font-mono">
                    {verifyState.result.citation ?? "The pod returned no citation text."}
                  </p>
                </div>
              ) : (
                <p role="status" className="mt-2 rounded border border-line bg-paper p-2 text-xs text-ink-soft">
                  No citation found for {verifyState.commit}.
                </p>
              )
            ) : null}
          </form>
        ) : (
          <p className="mt-3 text-xs text-ink-soft">
            This pod does not offer citation verification.
          </p>
        )}
      </section>

      <section className="mt-6 min-w-0 rounded-lg border border-line bg-surface p-4 text-sm">
        <h2 className="font-semibold">
          <Help text="Citation and resolution writes are available in the operator forms above. The pod host command line remains an alternative when a control is not offered here.">
            Pod host CLI remains available
          </Help>
        </h2>
        <p className="mt-1 text-ink-soft">
          Citation and resolution writes are available above to an operator
          seat. The pod host command line remains an alternative.
        </p>
      </section>
    </div>
  );
}

function ResolutionBody({
  hasCitations,
  canVerify,
  caps,
}: {
  hasCitations: boolean;
  canVerify: boolean;
  caps: Array<{ name: string; allowed?: boolean }>;
}) {
  const [attempt, setAttempt] = useState(0);
  const [ledger, setLedger] = useState<Load<ResolutionLedger>>({ s: "loading" });
  const [citations, setCitations] = useState<CitationsState>(
    hasCitations ? { s: "loading" } : { s: "absent" },
  );
  const [commit, setCommit] = useState("");
  const [verifyState, setVerifyState] = useState<VerifyState>({ s: "idle" });

  useEffect(() => {
    let alive = true;
    setLedger({ s: "loading" });
          exec(TOOLS.ledger, {})
      .then((raw) => {
        if (!alive) return;
        const returnedError = answerError(raw);
        if (returnedError) {
          setLedger({ s: "down", problem: { message: returnedError } });
          return;
        }
        const data = normalizeResolution(raw);
        if (!data) {
          setLedger({
            s: "down",
            problem: {
              message: "The pod sent a resolution ledger this page could not read.",
            },
          });
          return;
        }
        setLedger({ s: "ok", data, raw });
      })
      .catch((error: unknown) => {
        if (alive) setLedger({ s: "down", problem: asProblem(error) });
      });

    if (hasCitations) {
      setCitations({ s: "loading" });
      exec(TOOLS.citations, {})
        .then((raw) => {
          if (!alive) return;
          const returnedError = answerError(raw);
          if (returnedError) {
            setCitations({ s: "down", problem: { message: returnedError } });
            return;
          }
          const data = normalizeCitations(raw);
          if (!data) {
            setCitations({
              s: "down",
              problem: {
                message: "The pod sent a citation list this page could not read.",
              },
            });
            return;
          }
          setCitations({ s: "ok", data, raw });
        })
        .catch((error: unknown) => {
          if (alive) setCitations({ s: "down", problem: asProblem(error) });
        });
    } else {
      setCitations({ s: "absent" });
    }

    return () => {
      alive = false;
    };
  }, [attempt, hasCitations]);

  async function checkCitation() {
    const trimmed = commit.trim();
    setVerifyState({ s: "busy" });
    const result = await verifyCitation(commit);
    setVerifyState({ s: "done", result, commit: trimmed });
  }

  const refresh = () => setAttempt((n) => n + 1);

  return (
    <>
      <ResolutionView
        ledger={ledger}
        citations={citations}
        canVerify={canVerify}
        commit={commit}
        verifyState={verifyState}
        refreshing={ledger.s === "loading" || citations.s === "loading"}
        onCommitChange={setCommit}
        onVerify={() => void checkCitation()}
        onRefresh={refresh}
      />
      <SourceActions caps={caps} onChanged={refresh} />
    </>
  );
}

export default function ResolutionModule() {
  const open = useDoorOpen();
  const operatorSeat = useOperatorSeat();
  const toolsQ = useToolsQuery();

  const head = (
    <>
      <h1 className="text-lg font-semibold"><Help text="Resolution shows the pod's decision ledger and the commits it cites as sources. An operator seat can add citations and track decision changes with the shared SourceActions form below.">Resolution</Help></h1>
      <p className="mt-1 text-sm text-ink-soft">{INTRO}</p>
    </>
  );

  if (!open) {
    return (
      <div>
        {head}
        <div className="mt-4">
          <NotConnected why="No account is signed in yet. Sign in to see resolution records." />
        </div>
      </div>
    );
  }

  if (!operatorSeat) {
    return (
      <div>
        {head}
        <div className="mt-4 rounded-lg border border-line bg-surface p-4 text-sm">
          <p className="font-medium">Viewing resolution records needs admin access</p>
          <p className="mt-1 text-ink-soft">
            Your current seat cannot read resolutions or citations. Sign in with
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
        {head}
        <div className="mt-4">
          {error.kind === "network" ? (
            <NotConnected why="The pod is not reachable, so resolution records cannot be shown." />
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
        {head}
        <div className="mt-4">
          <PanelSkeleton rows={3} />
        </div>
      </div>
    );
  }

  const caps = (toolsQ.data?.tools ?? []).filter(
    (tool) => tool.allowed !== false && typeof tool.name === "string",
  );
  const names = caps.map((tool) => tool.name);

  if (!names.includes(TOOLS.ledger)) {
    return (
      <div>
        {head}
        <div className="mt-4">
          <NotConnected why="This pod does not offer the resolution ledger. Resolution records stay on the pod host." />
        </div>
      </div>
    );
  }

  return (
    <div>
      {head}
      <ResolutionBody
        hasCitations={names.includes(TOOLS.citations)}
        canVerify={names.includes(TOOLS.format)}
        caps={caps}
      />
    </div>
  );
}
