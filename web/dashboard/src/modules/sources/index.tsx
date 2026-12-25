import { useEffect, useState } from "react";
import { exec, ApiError } from "../../api";
import { actionErrorText, actionFailure, actionResult, type ActionResult } from "../../lib/action-result";
import { Refusal, isPermissionError } from "../../frame/Refusal";
import { NotConnected, useDoorOpen, useOperatorSeat, useToolsQuery } from "../../frame/conn";
import { AppLink } from "../../frame/AppLink";
import { EmptyState, PanelSkeleton } from "../../frame/ui";
import { Help } from "../../frame/Tooltip";
import { FieldLabel } from "../../frame/FieldLabel";

/**
 * Module: sources. Views of the pod's citation ledger and the decision deltas
 * it records for a file, plus operator-only forms to add a citation or track
 * a decision change.
 */

const INTRO =
  "See where decisions came from: the commits this pod recorded as sources, and the changes it recorded for a file. An operator seat can add a citation or track a decision change below.";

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
  if (typeof value === "number" && Number.isFinite(value)) {
    const d = new Date(value);
    // A finite number can still be outside the Date range (|n| > 8.64e15);
    // toISOString throws RangeError there, so one bent row must not fail the list.
    return Number.isNaN(d.getTime()) ? null : d.toISOString();
  }
  return null;
}

function answerProblem(raw: unknown): ApiError | null {
  const failure = actionFailure(raw);
  if (!failure) return null;
  return new ApiError(failure.message, "refused", undefined, {
    ...(failure.code ? { code: failure.code } : {}),
  });
}

function errorProblem(error: unknown): Problem {
  if (error instanceof ApiError) return error;
  if (error instanceof Error && error.message) return { message: error.message };
  return { message: "The pod did not answer." };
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
  const code = text(row.code);
  const error = text(row.error);
  return {
    cited: row.cited === true,
    citation: text(row.citation) || null,
    error: code ? `refused — ${code}: ${error || "the tool refused this call"}` : error || null,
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

export type SourceAction = "citationAdd" | "resolutionTrack";

export interface SourceActionFields {
  commit?: string;
  context?: string;
  file?: string;
  change?: string;
  changedBy?: string;
  branch?: string;
}

export const SOURCE_ACTIONS: ReadonlyArray<{ action: SourceAction; tool: string; label: string }> = [
  { action: "citationAdd", tool: "vant_citations_add", label: "Add citation" },
  { action: "resolutionTrack", tool: "vant_resolution_track", label: "Track decision change" },
];

export type SourceActionBuild =
  | { ok: true; action: SourceAction; tool: string; args: Record<string, unknown> }
  | { ok: false; error: string };

/** Build exact arguments for one citation or decision-delta write. */
export function buildSourceAction(action: SourceAction, fields: SourceActionFields): SourceActionBuild {
  const clean = (value?: string) => (value ?? "").trim();
  if (action === "citationAdd") {
    const commit = clean(fields.commit);
    if (!commit) return { ok: false, error: "Enter a commit hash." };
    const context = clean(fields.context);
    return {
      ok: true,
      action,
      tool: "vant_citations_add",
      args: { commit, ...(context ? { context } : {}) },
    };
  }
  const file = clean(fields.file);
  const change = clean(fields.change);
  if (!file) return { ok: false, error: "Enter a file name." };
  if (!change) return { ok: false, error: "Enter the decision change." };
  const changedBy = clean(fields.changedBy);
  const branch = clean(fields.branch);
  return {
    ok: true,
    action,
    tool: "vant_resolution_track",
    args: {
      file,
      change,
      ...(changedBy ? { changed_by: changedBy } : {}),
      ...(branch ? { branch } : {}),
    },
  };
}

const SOURCE_EMPTY_TEXT: Record<SourceAction, string> = {
  citationAdd: "Citation added. The pod returned no details.",
  resolutionTrack: "Decision change tracked. The pod returned no details.",
};

/** Call one source write and apply the shared action-result rule. */
export async function runSourceAction(
  action: SourceAction,
  fields: SourceActionFields,
): Promise<ActionResult> {
  const built = buildSourceAction(action, fields);
  if (!built.ok) return { text: built.error, bad: true };
  try {
    const raw = await exec(built.tool, built.args);
    return actionResult(raw, {
      emptyText: SOURCE_EMPTY_TEXT[action],
      falseFields: [action === "citationAdd" ? "added" : "tracked"],
    });
  } catch (err) {
    return { text: actionErrorText(err), bad: true };
  }
}

const sourceFieldLabel = "mt-3 block text-xs font-medium text-ink-soft";
const sourceFieldInput =
  "mt-1 w-full rounded border border-line bg-paper px-2 py-1.5 text-sm text-ink outline-none focus:border-accent";

export function SourceActions({
  caps,
  onChanged,
}: {
  caps: Array<{ name: string; allowed?: boolean }>;
  onChanged?: () => void;
}) {
  const available = SOURCE_ACTIONS.filter((item) =>
    caps.some((cap) => cap.name === item.tool && cap.allowed !== false),
  );
  const [action, setAction] = useState<SourceAction>(available[0]?.action ?? "citationAdd");
  const [fields, setFields] = useState<SourceActionFields>({});
  const [busy, setBusy] = useState(false);
  const [confirm, setConfirm] = useState(false);
  const [out, setOut] = useState<ActionResult | null>(null);
  if (available.length === 0) return null;
  const active = available.find((item) => item.action === action) ?? available[0];

  const setField = (key: keyof SourceActionFields, value: string) => {
    setFields((previous) => ({ ...previous, [key]: value }));
    setConfirm(false);
  };

  const run = async () => {
    const built = buildSourceAction(active.action, fields);
    if (!built.ok) {
      setOut({ text: built.error, bad: true });
      return;
    }
    if (!confirm) {
      setConfirm(true);
      setOut(null);
      return;
    }
    setBusy(true);
    setOut(null);
    try {
      const result = await runSourceAction(active.action, fields);
      setOut(result);
      if (!result.bad) onChanged?.();
    } finally {
      setBusy(false);
      setConfirm(false);
    }
  };

  return (
    <section
      className="mt-6 rounded-lg border border-line bg-surface p-4"
      data-testid="source-actions"
    >
      <h2 className="text-sm font-semibold">
        <Help text="Operator writes for the citation and resolution ledgers. Add citation calls vant_citations_add; Track decision change calls vant_resolution_track. Each write asks for review before it runs.">Source actions</Help>
      </h2>
      <p className="mt-1 text-xs text-ink-soft">
        Add a citation or track a decision change. The pod checks each call and
        returns its answer. The pod host CLI remains available.
      </p>
      <FieldLabel
        className={sourceFieldLabel}
        label={<>Action</>}
        help="Choose which ledger write to prepare. Add citation records a commit as a source; Track decision change records a file change."
      >
        <select
          value={active.action}
          onChange={(event) => {
            setAction(event.target.value as SourceAction);
            setConfirm(false);
            setOut(null);
          }}
          className={sourceFieldInput}
        >
          {available.map((item) => (
            <option key={item.action} value={item.action}>
              {item.label}
            </option>
          ))}
        </select>
      </FieldLabel>
      {active.action === "citationAdd" ? (
        <>
          <FieldLabel
            className={sourceFieldLabel}
            label={<>Commit hash</>}
            help="Required. Commands hash of the commit to record as a citation source."
          >
            <input
              value={fields.commit ?? ""}
              onChange={(event) => setField("commit", event.target.value)}
              placeholder="abc1234"
              className={`${sourceFieldInput} font-mono text-xs`}
            />
          </FieldLabel>
          <FieldLabel
            className={sourceFieldLabel}
            label={<>Context (optional)</>}
            help="Optional short reason this commit matters. It is stored beside the citation."
          >
            <input
              value={fields.context ?? ""}
              onChange={(event) => setField("context", event.target.value)}
              placeholder="Why this commit matters"
              className={sourceFieldInput}
            />
          </FieldLabel>
        </>
      ) : null}
      {active.action === "resolutionTrack" ? (
        <>
          <FieldLabel
            className={sourceFieldLabel}
            label={<>File name</>}
            help="Required. File name the decision change applies to, for example identity.md."
          >
            <input
              value={fields.file ?? ""}
              onChange={(event) => setField("file", event.target.value)}
              placeholder="identity.md"
              className={`${sourceFieldInput} font-mono text-xs`}
            />
          </FieldLabel>
          <FieldLabel
            className={sourceFieldLabel}
            label={<>Decision change</>}
            help="Required. Plain text describing what changed and why. The pod records it as the decision delta."
          >
            <textarea
              value={fields.change ?? ""}
              onChange={(event) => setField("change", event.target.value)}
              rows={3}
              placeholder="What changed and why"
              className={sourceFieldInput}
            />
          </FieldLabel>
          <FieldLabel
            className={sourceFieldLabel}
            label={<>Changed by (optional)</>}
            help="Optional agent or user id credited with this change."
          >
            <input
              value={fields.changedBy ?? ""}
              onChange={(event) => setField("changedBy", event.target.value)}
              placeholder="agent or user id"
              className={sourceFieldInput}
            />
          </FieldLabel>
          <FieldLabel
            className={sourceFieldLabel}
            label={<>Branch (optional)</>}
            help="Optional branch name where this change happened."
          >
            <input
              value={fields.branch ?? ""}
              onChange={(event) => setField("branch", event.target.value)}
              placeholder="main"
              className={`${sourceFieldInput} font-mono text-xs`}
            />
          </FieldLabel>
        </>
      ) : null}
      <p className="mt-3 rounded border border-err/40 bg-err/10 p-2 text-xs text-err">
        <Help text="This action writes to the pod's citation or resolution ledger. The first click opens a confirmation step; the second click sends the write. This cannot be undone.">This writes to the citation or resolution ledger. Review it, then confirm.</Help>
      </p>
      <Help
        text={
          confirm
            ? "Sends the reviewed write to the pod. The pod records it in its ledger or returns a typed refusal."
            : "Validates the fields and opens the confirmation step without contacting the pod."
        }
      >
        <button
          type="button"
          onClick={() => void run()}
          disabled={busy}
          className="mt-3 rounded-md bg-accent px-3 py-1.5 text-xs font-medium text-paper hover:bg-accent-deep disabled:opacity-50"
        >
          {busy ? "Running…" : confirm ? "Confirm action" : "Review action"}
        </button>
      </Help>
      {out ? (
        <pre
          role={out.bad ? "alert" : "status"}
          aria-live="polite"
          className={`mt-3 overflow-auto whitespace-pre-wrap break-words rounded border px-3 py-2 font-mono text-xs ${
            out.bad ? "border-err/40 text-err" : "border-line"
          }`}
        >
          {out.text}
        </pre>
      ) : null}
    </section>
  );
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

  const caps = (toolsQ.isSuccess ? toolsQ.data?.tools ?? [] : []).filter(
    (cap) => cap.allowed !== false,
  );
  const has = (name: string) => caps.some((cap) => cap.name === name);
  const canCitations = has(TOOLS.citations);
  const canFormat = has(TOOLS.format);
  const canDeltas = has(TOOLS.deltas);
  const canActions = caps.some((cap) => SOURCE_ACTIONS.some((item) => item.tool === cap.name));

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
  } else if (!canCitations && !canFormat && !canDeltas && !canActions) {
    body = (
      <NotConnected why="This account cannot read citation sources or decision changes on this pod. Ask the pod owner for access." />
    );
  } else {
    body = (
      <SourcesBody
        canCitations={canCitations}
        canFormat={canFormat}
        canDeltas={canDeltas}
        caps={caps}
        attempt={attempt}
        onRefresh={() => setAttempt((n) => n + 1)}
      />
    );
  }

  return (
    <div>
      <h1 className="text-lg font-semibold">
        <Help text="Sources shows the pod's citation ledger and recorded decision changes. Reading needs an admin account with an operator seat.">Sources</Help>
      </h1>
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
  caps,
  attempt,
  onRefresh,
}: {
  canCitations: boolean;
  canFormat: boolean;
  canDeltas: boolean;
  caps: Array<{ name: string; allowed?: boolean }>;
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
        if (!alive) return;
        const problem = answerProblem(raw);
        if (problem) {
          setCitations({ s: "down", problem });
          return;
        }
        setCitations({ s: "ok", list: normalizeCitations(raw) });
      })
      .catch((error: unknown) => {
        if (alive) setCitations({ s: "down", problem: errorProblem(error) });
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
      setCheckProblem(errorProblem(error));
    } finally {
      setChecking(false);
    }
  };

  const loadDeltas = async () => {
    const args = resolutionArgs(file);
    if (!args) return;
    setDeltas({ s: "loading" });
    try {
      const raw = await exec(TOOLS.deltas, args);
      const problem = answerProblem(raw);
      if (problem) {
        setDeltas({ s: "down", problem });
        return;
      }
      setDeltas({ s: "ok", rows: normalizeDeltas(raw) });
    } catch (error) {
      setDeltas({ s: "down", problem: errorProblem(error) });
    }
  };

  const citationProblem = citations.s === "down" ? citations.problem : null;
  const citationDenied = !!citationProblem && isPermissionError(citationProblem);

  return (
    <div className="space-y-6">
      {canCitations ? (
        <section data-testid="sources-citations">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h2 className="text-sm font-semibold">
              <Help text="Commits the pod recorded as citation sources through vant_citations_list. Newest records appear first.">Citation sources</Help>
            </h2>
            {!citationDenied ? (
              <Help text="Reads the citation list again from the pod.">
                <button
                  type="button"
                  onClick={onRefresh}
                  disabled={citations.s === "loading"}
                  className="rounded border border-line px-2 py-1 text-xs text-ink-soft hover:bg-ink/5 hover:text-ink disabled:opacity-50"
                >
                  {citations.s === "loading" ? "Loading…" : "Refresh sources"}
                </button>
              </Help>
            ) : null}
          </div>
          <p className="mt-1 text-xs text-ink-soft">
            Commits this pod recorded as sources. Add one below as an operator,
            or on the pod host with{" "}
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
                      <summary className="cursor-pointer">
                        <Help text="The full citation source record from the pod, shown as returned.">Details</Help>
                      </summary>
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
          <h2 className="text-sm font-semibold">
            <Help text="Checks whether a commit is already in the citation ledger. This check is read-only; it adds or changes nothing.">Verify a citation</Help>
          </h2>
          <p className="mt-1 text-xs text-ink-soft">
            Check whether a commit is already recorded as a source. This only
            reads the citation ledger.
          </p>
          <div className="mt-2 flex flex-wrap items-end gap-2">
            <FieldLabel
              className="min-w-0 flex-1 text-xs font-medium"
              label={<>Commit hash</>}
              help="Required. Commit hash to look up in the citation ledger."
            >
              <input
                value={commit}
                onChange={(event) => setCommit(event.target.value)}
                placeholder="abc1234"
                className="mt-1 w-full rounded border border-line bg-paper px-2 py-1 font-mono text-xs"
              />
            </FieldLabel>
            <Help text="Asks the pod whether this commit is cited. The answer shows the citation or says it is not in the ledger.">
              <button
                type="button"
                onClick={() => void verify()}
                disabled={checking || !commit.trim()}
                className="rounded border border-line px-2 py-1 text-xs hover:bg-ink/5 disabled:opacity-50"
              >
                {checking ? "Checking…" : "Check citation"}
              </button>
            </Help>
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
          <h2 className="text-sm font-semibold">
            <Help text="Decision deltas the pod recorded for one file through vant_resolution_list. Newest changes appear first.">Decision changes</Help>
          </h2>
          <p className="mt-1 text-xs text-ink-soft">
            The pod records changes for one file at a time. Enter a file name to
            read its changes, or track a new change below as an operator.
          </p>
          <div className="mt-2 flex flex-wrap items-end gap-2">
            <FieldLabel
              className="min-w-0 flex-1 text-xs font-medium"
              label={<>File name</>}
              help="Required. File name whose recorded decision changes you want to read."
            >
              <input
                value={file}
                onChange={(event) => setFile(event.target.value)}
                placeholder="identity.md"
                className="mt-1 w-full rounded border border-line bg-paper px-2 py-1 font-mono text-xs"
              />
            </FieldLabel>
            <Help text="Reads the pod's recorded decision changes for this file.">
              <button
                type="button"
                onClick={() => void loadDeltas()}
                disabled={deltas.s === "loading" || !file.trim()}
                className="rounded border border-line px-2 py-1 text-xs hover:bg-ink/5 disabled:opacity-50"
              >
                {deltas.s === "loading" ? "Loading…" : "Show changes"}
              </button>
            </Help>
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
                    <summary className="cursor-pointer">
                      <Help text="The full decision delta record from the pod, shown as returned.">Details</Help>
                    </summary>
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
      <SourceActions caps={caps} onChanged={onRefresh} />
    </div>
  );
}
