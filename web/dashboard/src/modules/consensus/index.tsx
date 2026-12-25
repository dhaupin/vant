import { useEffect, useState } from "react";
import { ApiError, exec } from "../../api";
import { NotConnected, useDoorOpen, useOperatorSeat, useToolsQuery, toolsByPrefix } from "../../frame/conn";
import { Refusal } from "../../frame/Refusal";
import { EmptyState, PanelSkeleton, Progress } from "../../frame/ui";
import { Help } from "../../frame/Tooltip";
import { CheckboxLabel, FieldLabel } from "../../frame/FieldLabel";

/**
 * Module: consensus (plural decisions / voting).
 *
 * The door owns the ledger, scope gate, deadline, quorum, identity binding and
 * signature rules. This page only calls the real consensus_* tools and renders
 * what comes back:
 *   consensus_list   -> topic summaries (scoped topics only with a viewerId)
 *   consensus_get    -> one full ledger (null when missing or invisible)
 *   consensus_tally  -> live tally, status and winner/leading/tied facts
 *   consensus_create -> a new open topic (ballot and deadline fixed at birth)
 *   consensus_vote   -> one ballot per agent (the door enforces the rest)
 *
 * No sample records: empty is empty, a returned {error, code} is a refusal,
 * and nothing is called a success until the door answers without an error.
 */

type ErrorView = ApiError | { message: string; code?: string };

export interface TopicSummary {
  topic: string;
  status?: string;
  votes?: number;
  deadline?: number;
  syncedFrom?: string | null;
  localOrigin?: boolean;
  scoped?: boolean;
  ledger?: ConsensusLedger | null;
}

export interface ConsensusLedger {
  topic?: string;
  ballot?: string[];
  votes?: Record<string, unknown>;
  outcomes?: Record<string, number>;
  status?: string;
  created?: number;
  deadline?: number;
  minQuorum?: number;
  threshold?: number;
  scope?: { owner?: string | null; visibility?: string } | null;
  useTrustWeight?: boolean;
  resolution?: Record<string, unknown>;
  syncedFrom?: string | null;
  localOrigin?: boolean;
  hash?: string;
  checksum?: string;
  [key: string]: unknown;
}

export interface TallyResult {
  topic?: string;
  totalVotes?: number;
  totalWeight?: number;
  counts?: Record<string, number>;
  headCounts?: Record<string, number>;
  percentages?: Record<string, number>;
  weightedPercentages?: Record<string, number> | null;
  leading?: string | null;
  leadingPct?: number;
  tied?: string[];
  voidOutcomes?: string[];
  status?: string;
  winner?: string;
  forced?: boolean;
  quorumNeeded?: number;
  useTrustWeight?: boolean;
  unverifiedBallots?: number;
  note?: string;
  hash?: string;
  checksum?: string;
  resolution?: Record<string, unknown>;
  [key: string]: unknown;
}

export interface TallyRow {
  outcome: string;
  count: number;
  heads: number;
  pct: number | null;
  weightedPct: number | null;
  isVoid: boolean;
}

export interface VoterRow {
  agentId: string;
  outcome: string;
  verified: boolean | null;
  ts: number | null;
  signature: string | null;
}

export interface CreateTopicInput {
  topic: string;
  ballot: string | string[];
  minQuorum?: string | number;
  deadlineHours?: string | number;
  scopeOwner?: string;
  scopeVisibility?: string;
  useTrustWeight?: boolean;
}

const TOPIC_RE = /^[A-Za-z0-9_-]{1,100}$/;

/* --------------------------------------------------------------- helpers */

/** Comma-separated ballot -> trimmed, distinct, non-empty choices. */
export function parseBallot(input: string): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of String(input ?? "").split(",")) {
    const choice = raw.trim();
    if (!choice || seen.has(choice)) continue;
    seen.add(choice);
    out.push(choice);
  }
  return out;
}

/** A non-mutating validation hint for the ballot field (empty when fine). */
export function ballotError(input: string): string {
  if (!input.trim()) return "";
  return parseBallot(input).length < 2
    ? "Add at least 2 distinct choices, separated by commas."
    : "";
}

/** True when the door returned a refusal (including create's {valid:false}). */
export function refusalOf(result: unknown): { message: string; code?: string } | null {
  if (!result || typeof result !== "object" || Array.isArray(result)) return null;
  const r = result as Record<string, unknown>;
  const error = typeof r.error === "string" && r.error.trim() ? r.error.trim() : null;
  if (error) {
    return {
      message: error,
      code: typeof r.code === "string" && r.code ? r.code : undefined,
    };
  }
  if (r.valid === false) {
    return {
      message: "The pod refused this request.",
      code: typeof r.code === "string" && r.code ? r.code : undefined,
    };
  }
  return null;
}

/**
 * Build consensus_create args from form state. `now` is explicit so the
 * deadline conversion is deterministic in tests.
 */
export function consensusCreateArgs(
  input: CreateTopicInput,
  now: number,
): Record<string, unknown> {
  const rawChoices = Array.isArray(input.ballot)
    ? input.ballot.map((c) => String(c).trim())
    : parseBallot(String(input.ballot ?? ""));
  const ballot: string[] = [];
  for (const choice of rawChoices) {
    if (choice && !ballot.includes(choice)) ballot.push(choice);
  }

  const args: Record<string, unknown> = {
    topic: input.topic.trim(),
    ballot,
  };

  const quorum = Number(input.minQuorum);
  if (Number.isFinite(quorum) && quorum >= 1) args.minQuorum = Math.floor(quorum);

  const hours = Number(input.deadlineHours);
  if (Number.isFinite(hours) && hours > 0) {
    args.deadline = now + Math.round(hours * 3_600_000);
  }

  const owner = (input.scopeOwner ?? "").trim();
  if (owner) {
    args.scope = {
      owner,
      visibility: input.scopeVisibility === "public" ? "public" : "scope",
    };
  }

  if (input.useTrustWeight !== undefined) {
    args.useTrustWeight = !!input.useTrustWeight;
  }
  return args;
}

/** Build consensus_vote args from form state. */
export function voteArgs(
  topic: string,
  outcome: string,
  agentId: string,
): Record<string, string> {
  return {
    topic: topic.trim(),
    outcome: outcome.trim(),
    agentId: agentId.trim(),
  };
}

/** Filter topic summaries by status and case-insensitive topic search. */
export function filterTopics<T extends { topic: string; status?: string }>(
  topics: T[],
  statusFilter: string,
  query: string,
  statusOf: (topic: T) => string = (topic) => topic.status ?? "unknown",
): T[] {
  const q = query.trim().toLowerCase();
  const wanted = statusFilter.trim().toLowerCase();
  return topics.filter((topic) => {
    if (wanted && wanted !== "all" && statusOf(topic).toLowerCase() !== wanted) return false;
    if (q && !topic.topic.toLowerCase().includes(q)) return false;
    return true;
  });
}

/** Conservative projection of consensus_list's array (or {topics}). */
export function extractTopicSummaries(result: unknown): TopicSummary[] {
  const rawList = Array.isArray(result)
    ? result
    : result &&
        typeof result === "object" &&
        Array.isArray((result as { topics?: unknown }).topics)
      ? (result as { topics: unknown[] }).topics
      : [];
  const out: TopicSummary[] = [];
  for (const item of rawList) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const r = item as Record<string, unknown>;
    const topic = typeof r.topic === "string" ? r.topic.trim() : "";
    if (!topic) continue;
    out.push({
      topic,
      status: typeof r.status === "string" ? r.status : undefined,
      votes:
        typeof r.votes === "number" && Number.isFinite(r.votes) ? r.votes : undefined,
      deadline:
        typeof r.deadline === "number" && Number.isFinite(r.deadline)
          ? r.deadline
          : undefined,
      syncedFrom: typeof r.syncedFrom === "string" ? r.syncedFrom : null,
      localOrigin: typeof r.localOrigin === "boolean" ? r.localOrigin : undefined,
      scoped: typeof r.scoped === "boolean" ? r.scoped : undefined,
      ledger: null,
    });
  }
  return out;
}

export function statusLabel(status?: string | null): string {
  switch (status) {
    case "open":
      return "Open";
    case "quorum":
      return "Waiting for quorum";
    case "passed":
      return "Passed";
    case "rejected":
      return "Rejected";
    case "expired":
      return "Expired";
    case "unknown":
    case undefined:
    case null:
      return "Unknown";
    default:
      return status;
  }
}

export function statusBadgeClass(status?: string | null): string {
  switch (status) {
    case "passed":
      return "border-moss/40 bg-moss/10 text-moss";
    case "rejected":
    case "expired":
      return "border-err/40 bg-err/10 text-err";
    case "quorum":
      return "border-accent/40 bg-accent/10 text-accent";
    default:
      return "border-line bg-paper text-ink-soft";
  }
}

/** Deterministic UTC timestamp for a ledger deadline or vote time. */
export function formatConsensusTime(ms?: number | null): string {
  if (typeof ms !== "number" || !Number.isFinite(ms)) return "—";
  return `${new Date(ms).toISOString().replace("T", " ").slice(0, 16)} UTC`;
}

function formatSpan(ms: number): string {
  const seconds = Math.round(ms / 1000);
  if (seconds < 60) return "<1m";
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.round(minutes / 60);
  if (hours < 48) return `${hours}h`;
  return `${Math.round(hours / 24)}d`;
}

/** Human relative deadline; tests pass `now` for a fixed answer. */
export function formatDeadlineRelative(
  deadline?: number | null,
  now: number = Date.now(),
): string {
  if (typeof deadline !== "number" || !Number.isFinite(deadline)) return "no deadline";
  const diff = deadline - now;
  return diff > 0 ? `in ${formatSpan(diff)}` : `ended ${formatSpan(-diff)} ago`;
}

/** Tally fraction (0..1) -> percentage text; missing is an honest dash. */
export function formatPct(fraction: number | null | undefined): string {
  if (typeof fraction !== "number" || !Number.isFinite(fraction)) return "—";
  const pct = Math.max(0, Math.min(1, fraction)) * 100;
  return `${pct.toFixed(1).replace(/\.0$/, "")}%`;
}

function numOrNull(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

/** One tally row per ballot choice / counted outcome, in ballot order. */
export function tallyRows(
  ledger: ConsensusLedger | null,
  tally: TallyResult | null,
): TallyRow[] {
  if (!tally) return [];
  const counts = tally.counts ?? {};
  const heads = tally.headCounts ?? {};
  const pcts = tally.percentages ?? {};
  const wpcts = tally.weightedPercentages ?? null;
  const voids = new Set(Array.isArray(tally.voidOutcomes) ? tally.voidOutcomes : []);

  const outcomes: string[] = [];
  const add = (value: unknown) => {
    if (typeof value === "string" && value && !outcomes.includes(value)) outcomes.push(value);
  };
  if (Array.isArray(ledger?.ballot)) for (const choice of ledger.ballot) add(choice);
  for (const outcome of Object.keys(counts)) add(outcome);
  if (ledger?.outcomes) for (const outcome of Object.keys(ledger.outcomes)) add(outcome);

  return outcomes.map((outcome) => {
    const count = numOrNull(counts[outcome]) ?? 0;
    const head = numOrNull(heads[outcome]) ?? count;
    return {
      outcome,
      count,
      heads: head,
      pct: numOrNull(pcts[outcome]),
      weightedPct: wpcts ? numOrNull(wpcts[outcome]) : null,
      isVoid: voids.has(outcome),
    };
  });
}

/** Ledger votes map -> stable voter rows (object or legacy string votes). */
export function ledgerVoters(ledger: ConsensusLedger | null): VoterRow[] {
  if (!ledger?.votes || typeof ledger.votes !== "object") return [];
  const out: VoterRow[] = [];
  for (const [agentId, raw] of Object.entries(ledger.votes)) {
    if (typeof raw === "string") {
      if (raw) out.push({ agentId, outcome: raw, verified: null, ts: null, signature: null });
      continue;
    }
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue;
    const r = raw as Record<string, unknown>;
    const outcome = typeof r.outcome === "string" ? r.outcome : "";
    if (!outcome) continue;
    out.push({
      agentId,
      outcome,
      verified: typeof r.verified === "boolean" ? r.verified : null,
      ts: numOrNull(r.ts),
      signature: typeof r.signature === "string" && r.signature ? r.signature : null,
    });
  }
  return out;
}

function errorView(err: unknown): ErrorView {
  if (err instanceof ApiError) return err;
  if (err instanceof Error) return { message: err.message };
  return { message: "The pod did not answer." };
}

function toRefusalError(error: ErrorView): ApiError | { message: string } {
  if (error instanceof ApiError) return error;
  return { message: error.code ? `${error.code}: ${error.message}` : error.message };
}

/** True when an open topic has passed its deadline and needs a tally to settle. */
export function expiredOpenTopic(
  status: string | undefined,
  deadline: number | undefined,
  now: number = Date.now(),
): boolean {
  return (
    (status === "open" || status === "quorum") &&
    typeof deadline === "number" &&
    Number.isFinite(deadline) &&
    deadline <= now
  );
}

/** Status shown on cards and detail: an expired open topic reads Expired when tally is blocked. */
export function displayedTopicStatus(
  status: string | undefined,
  deadline: number | undefined,
  canTally: boolean,
  now: number = Date.now(),
): string {
  const base = status ?? "unknown";
  return !canTally && expiredOpenTopic(base, deadline, now) ? "expired" : base;
}

async function fetchLedger(topic: string, viewer: string): Promise<ConsensusLedger | null> {
  try {
    const args: Record<string, unknown> = { topic };
    if (viewer) args.viewerId = viewer;
    const raw = await exec("consensus_get", args);
    if (raw === null || raw === undefined) return null;
    if (refusalOf(raw)) return null;
    if (typeof raw !== "object" || Array.isArray(raw)) return null;
    return raw as ConsensusLedger;
  } catch {
    return null;
  }
}

function topicStatus(summary: TopicSummary): string {
  return summary.ledger?.status ?? summary.status ?? "unknown";
}

/** Load the full ledger and settle a passed deadline so the card matches the detail view. */
export async function enrichTopic(
  summary: TopicSummary,
  viewer: string,
  canReadDetail = true,
  canTally = true,
): Promise<TopicSummary> {
  if (!canReadDetail) return summary;
  const ledger = await fetchLedger(summary.topic, viewer);
  if (!ledger) return summary;
  const status = ledger.status ?? summary.status;
  const deadline = ledger.deadline ?? summary.deadline;
  if (!expiredOpenTopic(status, deadline)) return { ...summary, ledger };
  if (!canTally) return { ...summary, ledger };
  try {
    const raw = await exec("consensus_tally", { topic: summary.topic });
    if (!refusalOf(raw) && raw && typeof raw === "object" && !Array.isArray(raw)) {
      const settled = (raw as TallyResult).status;
      if (typeof settled === "string" && settled) {
        return { ...summary, ledger: { ...ledger, status: settled } };
      }
    }
  } catch {
    // Keep the ledger status if the tally check cannot run.
  }
  return { ...summary, ledger };
}

/* ------------------------------------------------------------ components */

type ListState =
  | { s: "loading" }
  | { s: "ok"; topics: TopicSummary[] }
  | { s: "down"; error: ErrorView };

type DetailState =
  | { s: "idle" }
  | { s: "loading" }
  | { s: "error"; error: ErrorView }
  | {
      s: "done";
      ledger: ConsensusLedger | null;
      tally: TallyResult | null;
      ledgerError: ErrorView | null;
      tallyError: ErrorView | null;
    };

function ConnectionBlock({
  error,
  onRetry,
  why,
}: {
  error: ErrorView;
  onRetry?: () => void;
  why: string;
}) {
  if (error instanceof ApiError && error.kind === "network") {
    return (
      <div>
        <NotConnected why={why} />
        {onRetry ? (
          <button
            type="button"
            onClick={onRetry}
            className="mt-2 rounded border border-line px-2 py-1 text-xs hover:bg-ink/5"
          >
            Try again
          </button>
        ) : null}
      </div>
    );
  }
  return <Refusal error={toRefusalError(error)} onRetry={onRetry} />;
}

function ErrorBanner({ error, label }: { error: ErrorView; label?: string }) {
  const code = error.code;
  return (
    <div
      role="alert"
      className="rounded-md border border-err/40 bg-err/5 px-3 py-2 text-xs text-err"
    >
      {label ? <span className="font-semibold">{label}: </span> : null}
      {code ? <span className="font-mono">{code}</span> : null}
      {code ? " — " : null}
      {error.message}
    </div>
  );
}

function StatusBadge({ status }: { status: string }) {
  return (
    <span
      className={`rounded-full border px-2 py-0.5 text-[10px] uppercase tracking-wide ${statusBadgeClass(status)}`}
    >
      {statusLabel(status)}
    </span>
  );
}

function Fact({
  label,
  value,
  title,
  testId,
}: {
  label: React.ReactNode;
  value: string | number;
  title?: string;
  testId?: string;
}) {
  return (
    <div
      data-testid={testId}
      title={title}
      className="rounded-md border border-line bg-paper/50 px-2.5 py-2"
    >
      <p className="text-[10px] font-semibold uppercase tracking-wider text-ink-soft">
        {label}
      </p>
      <p className="mt-0.5 break-words text-sm font-medium">{value}</p>
    </div>
  );
}

function TopicCard({
  summary,
  selected,
  onSelect,
  canTally,
}: {
  summary: TopicSummary;
  selected: boolean;
  onSelect: () => void;
  canTally: boolean;
}) {
  const ledger = summary.ledger ?? null;
  const deadline = ledger?.deadline ?? summary.deadline;
  const status = displayedTopicStatus(topicStatus(summary), deadline, canTally);
  const ballot = Array.isArray(ledger?.ballot)
    ? ledger.ballot.filter((c): c is string => typeof c === "string")
    : [];
  const votes =
    typeof summary.votes === "number"
      ? summary.votes
      : ledger?.votes
        ? Object.keys(ledger.votes).length
        : null;
  const quorum = typeof ledger?.minQuorum === "number" ? ledger.minQuorum : null;
  const scoped = !!summary.scoped || !!ledger?.scope;
  const scopeLabel = ledger?.scope?.owner
    ? `${ledger.scope.owner}${ledger.scope.visibility ? ` (${ledger.scope.visibility})` : ""}`
    : null;

  return (
    <li>
      <button
        type="button"
        onClick={onSelect}
        aria-pressed={selected}
        className={`w-full rounded-lg border p-3 text-left transition-colors ${
          selected
            ? "border-accent bg-accent/5"
            : "border-line bg-paper/40 hover:bg-ink/5"
        }`}
      >
        <span className="flex flex-wrap items-center gap-2">
          <span className="break-all font-mono text-sm font-medium">{summary.topic}</span>
          <StatusBadge status={status} />
          {scoped ? (
            <span
              title={scopeLabel ?? "Members only"}
              className="max-w-full truncate rounded-full border border-accent/40 px-2 py-0.5 text-[10px] text-accent"
            >
              {scopeLabel ?? "members only"}
            </span>
          ) : null}
          {summary.syncedFrom ? (
            <span className="text-[10px] text-ink-soft">
              synced from {summary.syncedFrom}
            </span>
          ) : null}
        </span>

        <span className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-ink-soft">
          <span>
            {votes === null ? "votes not shown" : `${votes} ${votes === 1 ? "vote" : "votes"}`}
            {quorum !== null ? ` · needs ${quorum}` : ""}
          </span>
          <span title={formatConsensusTime(deadline)}>
            {formatDeadlineRelative(deadline)}
          </span>
          {typeof ledger?.threshold === "number" ? (
            <span>pass mark {formatPct(ledger.threshold)}</span>
          ) : null}
        </span>

        {ballot.length > 0 ? (
          <span className="mt-2 flex flex-wrap gap-1">
            {ballot.map((choice) => (
              <span
                key={choice}
                className="rounded border border-line px-1.5 py-0.5 text-[10px] text-ink-soft"
              >
                {choice}
              </span>
            ))}
          </span>
        ) : (
          <span className="mt-2 block text-[11px] text-ink-soft">
            No choices listed.
          </span>
        )}
      </button>
    </li>
  );
}

function VoteForm({
  topic,
  choices,
  defaultAgentId,
  onVoted,
}: {
  topic: string;
  choices: string[];
  defaultAgentId: string;
  onVoted: (topic: string, agentId: string, outcome: string) => void;
}) {
  const [outcome, setOutcome] = useState(choices[0] ?? "");
  const [agentId, setAgentId] = useState(defaultAgentId);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<ErrorView | null>(null);
  const choicesKey = choices.join("\u0000");

  useEffect(() => {
    const list = choicesKey ? choicesKey.split("\u0000") : [];
    setOutcome((previous) => (list.includes(previous) ? previous : (list[0] ?? "")));
    setError(null);
  }, [topic, choicesKey]);

  const submit = async () => {
    if (busy) return;
    const cleanAgent = agentId.trim();
    if (!cleanAgent) {
      setError({ message: "Enter an agent ID to cast a vote." });
      return;
    }
    if (!outcome) {
      setError({ message: "Choose an option before voting." });
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const raw = await exec("consensus_vote", voteArgs(topic, outcome, cleanAgent));
      const refusal = refusalOf(raw);
      if (refusal) {
        setError(refusal);
        return;
      }
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
        setError({ message: "The pod did not confirm this vote." });
        return;
      }
      onVoted(topic, cleanAgent, outcome);
    } catch (err) {
      setError(errorView(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <form
      data-testid="consensus-vote-form"
      onSubmit={(e) => {
        e.preventDefault();
        void submit();
      }}
      className="mt-4 rounded-md border border-line bg-paper/50 p-3"
    >
      <h3 className="text-xs font-semibold uppercase tracking-wider text-ink-soft">
        <Help text="Casts one vote with consensus_vote. Each agent gets one vote; the pod checks access, the deadline, and whether the agent id matches the sign-in.">Vote on this topic</Help>
      </h3>
      <p className="mt-1 text-xs text-ink-soft">
        Each agent gets one vote. The pod checks access, the deadline, and who
        is voting.
      </p>
      <div className="mt-2 flex flex-wrap items-end gap-2">
        <FieldLabel
          className="text-xs text-ink-soft"
          label={<>Choice</>}
          help="Pick one of the ballot choices defined for this topic."
        >
          <select
            aria-label="Vote choice"
            value={outcome}
            onChange={(e) => setOutcome(e.target.value)}
            className="mt-1 block rounded border border-line bg-paper px-2 py-1 text-sm"
          >
            {choices.map((choice) => (
              <option key={choice} value={choice}>
                {choice}
              </option>
            ))}
          </select>
        </FieldLabel>
        <FieldLabel
          className="text-xs text-ink-soft"
          label={<>Agent ID</>}
          help="Required. Agent id casting this vote. If you are signed in as an agent, the pod refuses any other id."
        >
          <input
            aria-label="Voting agent ID"
            value={agentId}
            onChange={(e) => setAgentId(e.target.value)}
            placeholder="agent_..."
            spellCheck={false}
            className="mt-1 block rounded border border-line bg-paper px-2 py-1 font-mono text-sm outline-none focus:border-accent"
          />
        </FieldLabel>
        <Help text="Sends consensus_vote for the chosen option and agent. Success reloads the topic; a refusal appears below.">
          <button
            type="submit"
            disabled={busy || !outcome}
            className="rounded bg-accent px-3 py-1 text-sm text-paper hover:bg-accent-deep disabled:opacity-50"
          >
            {busy ? "Saving…" : "Cast vote"}
          </button>
        </Help>
      </div>
      <p className="mt-1 text-[11px] text-ink-soft">
        If you are signed in as an agent, the pod checks that this agent ID matches
        your sign-in. A different ID is refused.
      </p>
      {error ? (
        <div className="mt-2">
          <ErrorBanner error={error} />
        </div>
      ) : null}
    </form>
  );
}

function DetailPanel({
  selectedTopic,
  detail,
  summary,
  defaultAgentId,
  canVote,
  voteLocked,
  canTally,
  tallyLocked,
  onRetry,
  onVoted,
}: {
  selectedTopic: string | null;
  detail: DetailState;
  summary: TopicSummary | undefined;
  defaultAgentId: string;
  canVote: boolean;
  voteLocked: boolean;
  canTally: boolean;
  tallyLocked: boolean;
  onRetry: () => void;
  onVoted: (topic: string, agentId: string, outcome: string) => void;
}) {
  if (!selectedTopic) {
    return (
      <div data-testid="consensus-detail">
        <EmptyState
          title="No topic selected"
          detail={
            <p className="mt-1 text-ink-soft">
              Pick a topic to see its votes, count, and history.
            </p>
          }
        />
      </div>
    );
  }

  if (detail.s === "loading") {
    return (
      <section
        data-testid="consensus-detail"
        className="rounded-lg border border-line bg-surface p-4"
      >
        <div className="flex flex-wrap items-center gap-2">
          <h2 className="break-all font-mono text-sm font-medium">{selectedTopic}</h2>
          <span className="text-[11px] text-ink-soft">loading votes and count…</span>
        </div>
        <div className="mt-3">
          <PanelSkeleton rows={4} />
        </div>
      </section>
    );
  }

  if (detail.s === "error") {
    return (
      <section
        data-testid="consensus-detail"
        className="rounded-lg border border-line bg-surface p-4"
      >
        <ConnectionBlock
          error={detail.error}
          onRetry={onRetry}
          why="The dashboard cannot reach the pod, so this topic cannot load."
        />
      </section>
    );
  }

  if (detail.s === "done" && detail.ledgerError) {
    return (
      <section
        data-testid="consensus-detail"
        className="rounded-lg border border-line bg-surface p-4"
      >
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h2 className="break-all font-mono text-sm font-medium">{selectedTopic}</h2>
          <button
            type="button"
            onClick={onRetry}
            className="rounded border border-line px-2 py-1 text-xs hover:bg-ink/5"
          >
            Try again
          </button>
        </div>
        <div className="mt-3">
          <ErrorBanner error={detail.ledgerError} label="The pod could not load this topic" />
        </div>
      </section>
    );
  }

  if (detail.s === "done" && !detail.ledger) {
    const hasTallyError = !!detail.tallyError;
    return (
      <section
        data-testid="consensus-detail"
        className="rounded-lg border border-line bg-surface p-4"
      >
        <EmptyState
          title="Topic not available"
          detail={
            <>
              <p className="mt-1 text-ink-soft">
                This topic is not available in the current view. It may be gone, or
                it may be limited to members. Members-only topics stay hidden from
                other agents.
              </p>
              {hasTallyError ? (
                <div className="mt-2">
                  <ErrorBanner error={detail.tallyError!} label="The pod could not load the count" />
                </div>
              ) : null}
            </>
          }
        />
        <button
          type="button"
          onClick={onRetry}
          className="mt-3 rounded border border-line px-2 py-1 text-xs hover:bg-ink/5"
        >
          Try again
        </button>
      </section>
    );
  }

  if (detail.s !== "done" || !detail.ledger) {
    return (
      <div data-testid="consensus-detail">
        <EmptyState
          title="No topic selected"
          detail={<p className="mt-1 text-ink-soft">Choose a topic to see its votes and count.</p>}
        />
      </div>
    );
  }

  const ledger = detail.ledger;
  const tally = detail.tally;
  const tallyError = detail.tallyError;
  const topic = typeof ledger.topic === "string" && ledger.topic ? ledger.topic : selectedTopic;
  const deadline =
    typeof ledger.deadline === "number" ? ledger.deadline : summary?.deadline;
  const status = displayedTopicStatus(
    tally?.status ?? ledger.status ?? summary?.status,
    deadline,
    canTally,
  );
  const ballot = Array.isArray(ledger.ballot)
    ? ledger.ballot.filter((c): c is string => typeof c === "string")
    : [];
  const voterRows = ledgerVoters(ledger);
  const rows = tallyRows(ledger, tally);
  const totalVotes =
    typeof tally?.totalVotes === "number" && Number.isFinite(tally.totalVotes)
      ? tally.totalVotes
      : voterRows.length;
  const minQuorum =
    typeof ledger.minQuorum === "number" && Number.isFinite(ledger.minQuorum)
      ? ledger.minQuorum
      : null;
  const trustWeight =
    typeof tally?.useTrustWeight === "boolean"
      ? tally.useTrustWeight
      : ledger.useTrustWeight !== false;
  const scope =
    ledger.scope && typeof ledger.scope === "object" ? ledger.scope : null;
  const resolution =
    ledger.resolution && typeof ledger.resolution === "object"
      ? ledger.resolution
      : tally?.resolution && typeof tally.resolution === "object"
        ? tally.resolution
        : null;
  const tallyHash =
    (typeof tally?.hash === "string" && tally.hash) ||
    (typeof tally?.checksum === "string" && tally.checksum) ||
    (typeof ledger.hash === "string" && ledger.hash) ||
    null;

  let outcomeLine = "No result yet";
  if (tally) {
    const forcedOutcome =
      (resolution && typeof resolution.outcome === "string" && resolution.outcome) ||
      (typeof tally.winner === "string" && tally.winner) ||
      (typeof tally.leading === "string" && tally.leading) ||
      "";
    if (tally.forced || resolution) {
      outcomeLine = forcedOutcome
        ? `Decided by rule: ${forcedOutcome}`
        : "A rule decided this topic";
    } else if (typeof tally.winner === "string" && tally.winner) {
      outcomeLine = `Winner: ${tally.winner}`;
    } else if (Array.isArray(tally.tied) && tally.tied.length > 0) {
      outcomeLine = `Tied: ${tally.tied.join(", ")}`;
    } else if (typeof tally.leading === "string" && tally.leading) {
      outcomeLine =
        status === "passed"
          ? `Winner: ${tally.leading}`
          : `Ahead: ${tally.leading} — no majority yet`;
    }
  }

  const votingOpen = status === "open" || status === "quorum";

  return (
    <section
      data-testid="consensus-detail"
      className="rounded-lg border border-line bg-surface p-4"
    >
      <div className="flex flex-wrap items-center gap-2">
        <h2 className="break-all font-mono text-sm font-medium">{topic}</h2>
        <StatusBadge status={status} />
        {scope ? (
          <span className="max-w-full truncate rounded-full border border-accent/40 px-2 py-0.5 text-[10px] text-accent">
            {scope.owner ?? "members only"} ({scope.visibility === "public" ? "public" : "members only"})
          </span>
        ) : null}
        {ledger.syncedFrom ? (
          <span className="text-[10px] text-ink-soft">synced from {ledger.syncedFrom}</span>
        ) : null}
        {ledger.localOrigin ? (
          <span className="text-[10px] text-ink-soft">local origin</span>
        ) : null}
      </div>

      <div className="mt-3 grid grid-cols-2 gap-2 sm:grid-cols-4">
        <Fact
          label={<Help text="Time left before the topic closes. Expired topics no longer accept votes.">Closes</Help>}
          value={formatDeadlineRelative(deadline)}
          title={formatConsensusTime(deadline)}
        />
        <Fact
          label={<Help text="Votes cast so far against the minimum quorum the topic needs.">Quorum</Help>}
          value={minQuorum !== null ? `${totalVotes} / ${minQuorum}` : `${totalVotes} cast`}
        />
        <Fact
          label={<Help text="The share of counted votes an option needs to pass.">Pass mark</Help>}
          value={typeof ledger.threshold === "number" ? formatPct(ledger.threshold) : "—"}
        />
        <Fact label={<Help text="On means a vote from an agent with higher trust counts more. Off means every agent vote counts once.">Trust-weighted votes</Help>} value={trustWeight ? "on" : "off"} />
      </div>

      {minQuorum !== null ? (
        <div className="mt-2">
          <Progress label="Quorum progress" value={Math.min(100, Math.round((totalVotes / Math.max(1, minQuorum)) * 100))} />
          <p className="mt-1 text-[11px] text-ink-soft">
            {totalVotes} of {minQuorum} vote{minQuorum === 1 ? "" : "s"} counted toward quorum.
          </p>
        </div>
      ) : null}

      {scope ? (
        <p className="mt-2 text-xs text-ink-soft">
          Scope: <span className="font-mono">{scope.owner ?? "—"}</span> · visibility{" "}
          {scope.visibility ?? "scope"}
        </p>
      ) : null}

      {tallyError ? (
        <div className="mt-3">
          <ErrorBanner error={tallyError} label="The pod could not load the count" />
          <button
            type="button"
            onClick={onRetry}
            className="mt-2 rounded border border-line px-2 py-1 text-xs hover:bg-ink/5"
          >
            Try again
          </button>
        </div>
      ) : null}

      <div className="mt-4">
        <h3 className="text-xs font-semibold uppercase tracking-wider text-ink-soft">
          <Help text="The current count from consensus_tally, with per-option totals, any unverified ballots, and the outcome or rule decision.">Vote count</Help>
        </h3>
        <p className="mt-1 text-sm font-medium">{outcomeLine}</p>
        {tally ? (
          <div className="mt-1 space-y-1 text-xs text-ink-soft">
            <p>
              Status: {statusLabel(status)} · {totalVotes} {totalVotes === 1 ? "vote" : "votes"}
              {typeof tally.quorumNeeded === "number" && tally.quorumNeeded > 0
                ? ` · ${tally.quorumNeeded} more needed for quorum`
                : ""}
            </p>
            {typeof tally.unverifiedBallots === "number" && tally.unverifiedBallots > 0 ? (
              <p className="text-err">
                {tally.unverifiedBallots} unverified vote
                {tally.unverifiedBallots === 1 ? "" : "s"} in this count.
              </p>
            ) : null}
            {typeof tally.note === "string" && tally.note ? <p>{tally.note}</p> : null}
            {resolution && typeof resolution.reason === "string" && resolution.reason ? (
              <p>
                Reason: {resolution.reason}
                {typeof resolution.agentId === "string" && resolution.agentId
                  ? ` (by ${resolution.agentId})`
                  : ""}
              </p>
            ) : null}
          </div>
        ) : !tallyError ? (
          <p className="mt-1 text-xs text-ink-soft">
            {tallyLocked
              ? "The vote count needs an operator seat."
              : "The pod has no vote count for this topic yet."}
          </p>
        ) : null}

        {rows.length > 0 ? (
          <ul className="mt-3 space-y-2">
            {rows.map((row) => (
              <li key={row.outcome} className={row.isVoid ? "opacity-60" : ""}>
                <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                  <span className="font-medium">
                    {row.outcome}
                    {row.isVoid ? " (void)" : ""}
                  </span>
                  <span className="text-ink-soft">
                    {row.heads} {row.heads === 1 ? "vote" : "votes"}
                    {row.pct !== null ? ` · ${formatPct(row.pct)} of votes` : ""}
                    {row.weightedPct !== null
                      ? ` · weighted ${formatPct(row.weightedPct)}`
                      : ""}
                  </span>
                </div>
                <div className="mt-1">
                  <Progress label={`${row.outcome} vote share`} value={Math.round((row.pct ?? 0) * 100)} />
                </div>
              </li>
            ))}
          </ul>
        ) : (
          <p className="mt-2 text-xs text-ink-soft">
            {totalVotes === 0 ? "No votes yet." : "No count details available."}
          </p>
        )}
      </div>

      <div className="mt-4">
        <h3 className="text-xs font-semibold uppercase tracking-wider text-ink-soft">
          <Help text="Each vote the pod recorded for this topic, with the agent id, choice, verification state, time, and signature when present.">Who voted ({voterRows.length})</Help>
        </h3>
        {voterRows.length === 0 ? (
          <p className="mt-1 text-xs text-ink-soft">
            No votes yet.
          </p>
        ) : (
          <ul className="mt-2 space-y-1">
            {voterRows.map((v) => (
              <li
                key={v.agentId}
                className="flex flex-wrap items-center gap-x-3 gap-y-1 rounded-md border border-line px-2.5 py-1.5 text-xs"
              >
                <span className="break-all font-mono font-medium">{v.agentId}</span>
                <span className="rounded border border-line px-1.5 py-0.5">{v.outcome}</span>
                {v.verified === true ? (
                  <span className="text-[10px] uppercase tracking-wide text-moss">verified</span>
                ) : v.verified === false ? (
                  <span className="text-[10px] uppercase tracking-wide text-err">unverified</span>
                ) : null}
                {v.ts !== null ? (
                  <span className="text-[10px] text-ink-soft" title={formatConsensusTime(v.ts)}>
                    {formatConsensusTime(v.ts)}
                  </span>
                ) : null}
                {v.signature ? (
                  <span
                    className="ml-auto max-w-full truncate font-mono text-[10px] text-ink-soft"
                    title={v.signature}
                  >
                    sig {v.signature.length > 24 ? `${v.signature.slice(0, 24)}…` : v.signature}
                  </span>
                ) : (
                  <span className="ml-auto text-[10px] text-ink-soft">no signature</span>
                )}
              </li>
            ))}
          </ul>
        )}
      </div>

      {tallyHash ? (
        <p className="mt-3 break-all font-mono text-[10px] text-ink-soft">
          result hash {tallyHash}
        </p>
      ) : null}

      {votingOpen ? (
        canVote ? (
          ballot.length > 0 ? (
            <VoteForm
              key={`${topic}:${defaultAgentId}`}
              topic={topic}
              choices={ballot}
              defaultAgentId={defaultAgentId}
              onVoted={onVoted}
            />
          ) : (
            <p className="mt-4 rounded-md border border-line bg-paper/50 px-3 py-2 text-xs text-ink-soft">
              This topic has no ballot choices, so voting is off.
            </p>
          )
        ) : voteLocked ? (
          <p className="mt-4 rounded-md border border-line bg-paper/50 px-3 py-2 text-xs text-ink-soft">
            Voting needs an operator seat. You can still read the topic and its count.
          </p>
        ) : (
          <p className="mt-4 rounded-md border border-line bg-paper/50 px-3 py-2 text-xs text-ink-soft">
            Voting is not available on this pod.
          </p>
        )
      ) : (
        <p className="mt-4 rounded-md border border-line bg-paper/50 px-3 py-2 text-xs text-ink-soft">
          Voting is closed. This topic is {statusLabel(status).toLowerCase()}.
        </p>
      )}

      <details className="mt-4 rounded-md border border-line bg-paper p-3">
        <summary className="cursor-pointer text-xs font-medium">
          <Help text="The raw consensus_get topic history and consensus_tally count answers from the pod.">Full records from the pod</Help>
        </summary>
        <div className="mt-2 grid gap-2 lg:grid-cols-2">
          <div>
            <p className="text-[10px] uppercase tracking-wider text-ink-soft">topic history</p>
            <pre className="mt-1 max-h-64 overflow-auto rounded border border-line bg-surface p-2 font-mono text-[10px]">
              {JSON.stringify(ledger, null, 2)}
            </pre>
          </div>
          <div>
            <p className="text-[10px] uppercase tracking-wider text-ink-soft">vote count</p>
            <pre className="mt-1 max-h-64 overflow-auto rounded border border-line bg-surface p-2 font-mono text-[10px]">
              {JSON.stringify(tally ?? tallyError ?? null, null, 2)}
            </pre>
          </div>
        </div>
      </details>
    </section>
  );
}

function CreateTopicForm({ onCreated }: { onCreated: (topic: string) => void }) {
  const [topic, setTopic] = useState("");
  const [ballot, setBallot] = useState("");
  const [minQuorum, setMinQuorum] = useState("2");
  const [hours, setHours] = useState("");
  const [scopeOwner, setScopeOwner] = useState("");
  const [visibility, setVisibility] = useState<"scope" | "public">("scope");
  const hasScopeOwner = scopeOwner.trim().length > 0;
  const [trust, setTrust] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<ErrorView | null>(null);

  const choices = parseBallot(ballot);
  const cleanTopic = topic.trim();
  const topicError =
    cleanTopic && !TOPIC_RE.test(cleanTopic)
      ? "Use 1–100 letters, numbers, _ or -."
      : "";
  const ballotMsg = ballotError(ballot);
  const canSubmit = !busy && !!cleanTopic && !topicError && choices.length >= 2;

  const submit = async () => {
    if (!canSubmit) return;
    setBusy(true);
    setError(null);
    const args = consensusCreateArgs(
      {
        topic: cleanTopic,
        ballot: choices,
        minQuorum,
        deadlineHours: hours,
        scopeOwner,
        scopeVisibility: visibility,
        useTrustWeight: trust,
      },
      Date.now(),
    );
    try {
      const raw = await exec("consensus_create", args);
      const refusal = refusalOf(raw);
      if (refusal) {
        setError(refusal);
        return;
      }
      const created =
        raw && typeof raw === "object" && !Array.isArray(raw)
          ? (raw as Record<string, unknown>)
          : {};
      const createdTopic =
        typeof created.topic === "string" && created.topic ? created.topic : cleanTopic;
      setTopic("");
      setBallot("");
      setScopeOwner("");
      setHours("");
      setError(null);
      onCreated(createdTopic);
    } catch (err) {
      setError(errorView(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <section
      data-testid="consensus-create-form"
      className="mt-6 rounded-lg border border-line bg-surface p-4"
    >
      <h2 className="text-sm font-semibold">
        <Help text="Calls consensus_create. The topic opens immediately; choices and deadline cannot be changed later. Each verified agent gets one vote.">Create topic</Help>
      </h2>
      <p className="mt-1 text-xs text-ink-soft">
        A new topic opens right away. You cannot change the choices or deadline
        later. Each verified agent gets one vote.
      </p>
      <form
        onSubmit={(e) => {
          e.preventDefault();
          void submit();
        }}
        className="mt-3 space-y-3"
      >
        <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
          <FieldLabel
            className="block text-xs font-medium text-ink-soft"
            label={<>Topic</>}
            help="Required. Topic name using 1 to 100 letters, numbers, underscores, or dashes. It must be unique on the pod."
          >
            <input
              name="topic"
              value={topic}
              onChange={(e) => setTopic(e.target.value)}
              placeholder="release-plan-v1"
              spellCheck={false}
              className="mt-1 w-full rounded border border-line bg-paper px-2 py-1 font-mono text-sm font-normal outline-none focus:border-accent"
            />
          </FieldLabel>
          <FieldLabel
            className="block text-xs font-medium text-ink-soft sm:col-span-2 lg:col-span-2"
            label={<>Choices (separate with commas)</>}
            help="Required. At least two choices, separated by commas. Each choice becomes an option on the ballot."
          >
            <input
              name="ballot"
              value={ballot}
              onChange={(e) => setBallot(e.target.value)}
              placeholder="yes, no"
              spellCheck={false}
              className="mt-1 w-full rounded border border-line bg-paper px-2 py-1 text-sm font-normal outline-none focus:border-accent"
            />
          </FieldLabel>
          <FieldLabel
            className="block text-xs font-medium text-ink-soft"
            label={<>Quorum (minimum votes)</>}
            help="Minimum number of counted votes needed for the topic to reach quorum. Defaults to 2; allowed range is 1 to 100."
          >
            <input
              name="minQuorum"
              type="number"
              min={1}
              max={100}
              value={minQuorum}
              onChange={(e) => setMinQuorum(e.target.value)}
              className="mt-1 w-full rounded border border-line bg-paper px-2 py-1 text-sm font-normal outline-none focus:border-accent"
            />
          </FieldLabel>
          <FieldLabel
            className="block text-xs font-medium text-ink-soft"
            label={<>Closes in hours (optional)</>}
            help="Optional deadline in hours from now. Leave blank to use the pod default of 1 hour."
          >
            <input
              name="deadlineHours"
              type="number"
              min={0.01}
              step="any"
              value={hours}
              onChange={(e) => setHours(e.target.value)}
              placeholder="default: 1"
              className="mt-1 w-full rounded border border-line bg-paper px-2 py-1 text-sm font-normal outline-none focus:border-accent"
            />
          </FieldLabel>
          <FieldLabel
            className="block text-xs font-medium text-ink-soft sm:col-span-2"
            label={<>Scope owner (optional)</>}
            help="Optional scope as a prefix and id, for example team:core. Leave blank to make the topic public. Visibility only applies when a scope owner is set."
          >
            <input
              name="scopeOwner"
              value={scopeOwner}
              onChange={(e) => setScopeOwner(e.target.value)}
              placeholder="team:core"
              spellCheck={false}
              className="mt-1 w-full rounded border border-line bg-paper px-2 py-1 font-mono text-sm font-normal outline-none focus:border-accent"
            />
          </FieldLabel>
          <FieldLabel
            className="block text-xs font-medium text-ink-soft"
            label={<>Visibility</>}
            help="Members only hides the topic from non-members of the scoped owner. Public shows it to everyone. Without a scope owner the topic is public."
          >
            <select
              name="scopeVisibility"
              value={hasScopeOwner ? visibility : "public"}
              onChange={(e) => setVisibility(e.target.value as "scope" | "public")}
              disabled={!hasScopeOwner}
              className="mt-1 w-full rounded border border-line bg-paper px-2 py-1 text-sm font-normal outline-none focus:border-accent disabled:opacity-50"
            >
              {hasScopeOwner ? (
                <>
                  <option value="scope">Members only</option>
                  <option value="public">Public</option>
                </>
              ) : (
                <option value="public">Public (no scope owner)</option>
              )}
            </select>
          </FieldLabel>
        </div>

        <CheckboxLabel
          className="flex items-center gap-2 text-xs text-ink-soft"
          label={<>Trust-weighted votes</>}
          help="On: a vote from an agent with higher trust counts more. Off: every agent vote counts equally."
        >
          <input
            type="checkbox"
            checked={trust}
            onChange={(e) => setTrust(e.target.checked)}
            className="accent-accent"
          />
        </CheckboxLabel>
        <p className="text-[11px] text-ink-soft">
          On: a vote from an agent with higher trust counts more. Off: every
          agent's vote counts equally.
        </p>

        <div className="space-y-1 text-[11px] text-ink-soft">
          <p>
            Topic names use 1–100 letters, numbers, _ or -. Quorum defaults to 2
            and time defaults to 1 hour. Scope takes a prefix and an ID: use org,
            dept, team, or agent (for example, team:core). Leave scope blank to
            make the topic public; the visibility choice applies only when you
            set a scope owner.
          </p>
          {topicError ? <p className="text-xs text-err">{topicError}</p> : null}
          {ballotMsg ? <p className="text-xs text-err">{ballotMsg}</p> : null}
        </div>

        {error ? <ErrorBanner error={error} /> : null}

        <Help text="Sends consensus_create to the pod. On success the new topic is selected and its history loads below.">
          <button
            type="submit"
            disabled={!canSubmit}
            className="rounded bg-accent px-3 py-1 text-sm text-paper hover:bg-accent-deep disabled:opacity-50"
          >
            {busy ? "Creating…" : "Create topic"}
          </button>
        </Help>
      </form>
    </section>
  );
}

/* ------------------------------------------------------------------ page */

export default function Consensus() {
  const open = useDoorOpen();
  const operatorSeat = useOperatorSeat();
  const toolsQ = useToolsQuery();
  const offered = toolsQ.isSuccess
    ? toolsByPrefix(toolsQ.data, "consensus_").filter((c) => c.allowed !== false)
    : [];
  const caps = offered.filter((c) => operatorSeat || c.guestClass === "read");
  const usable = (name: string): boolean => caps.some((c) => c.name === name);
  const canReadList = usable("consensus_list");
  const canReadDetail = usable("consensus_get");
  const canTally = usable("consensus_tally");
  const canCreate = usable("consensus_create");
  const canVote = usable("consensus_vote");
  const locked = offered.filter((c) => !(operatorSeat || c.guestClass === "read"));
  const voteLocked = !canVote && locked.some((c) => c.name === "consensus_vote");
  const tallyLocked = !canTally && locked.some((c) => c.name === "consensus_tally");
  const [viewerInput, setViewerInput] = useState("");
  const [viewer, setViewer] = useState("");
  const [reloadKey, setReloadKey] = useState(0);
  const [list, setList] = useState<ListState>({ s: "loading" });
  const [selectedTopic, setSelectedTopic] = useState<string | null>(null);
  const [detail, setDetail] = useState<DetailState>({ s: "idle" });
  const [statusFilter, setStatusFilter] = useState("all");
  const [search, setSearch] = useState("");
  const [actionNotice, setActionNotice] = useState("");

  useEffect(() => {
    if (!toolsQ.isSuccess) return;
    let cancelled = false;
    if (!canReadList) {
      setList({ s: "down", error: { message: "This account cannot read consensus topics on this pod." } });
      return;
    }
    setList({ s: "loading" });

    const load = async () => {
      try {
        const raw = await exec("consensus_list", viewer ? { viewerId: viewer } : {});
        const refusal = refusalOf(raw);
        if (refusal) {
          if (!cancelled) setList({ s: "down", error: refusal });
          return;
        }
        const shapeOk =
          Array.isArray(raw) ||
          (!!raw &&
            typeof raw === "object" &&
            Array.isArray((raw as { topics?: unknown }).topics));
        if (!shapeOk) {
          if (!cancelled) {
            setList({
              s: "down",
              error: { message: "The pod sent a topic list this page could not read." },
            });
          }
          return;
        }
        const summaries = extractTopicSummaries(raw);
        const enriched = await Promise.all(
          summaries.map((summary) => enrichTopic(summary, viewer, canReadDetail, canTally)),
        );
        if (!cancelled) setList({ s: "ok", topics: enriched });
      } catch (err) {
        if (!cancelled) setList({ s: "down", error: errorView(err) });
      }
    };

    void load();
    return () => {
      cancelled = true;
    };
  }, [viewer, reloadKey, toolsQ.isSuccess, canReadList, canReadDetail, canTally]);

  useEffect(() => {
    if (!selectedTopic) {
      setDetail({ s: "idle" });
      return;
    }
    if (!toolsQ.isSuccess) return;
    let cancelled = false;
    setDetail({ s: "loading" });

    const load = async () => {
      try {
        const args: Record<string, unknown> = { topic: selectedTopic };
        if (viewer) args.viewerId = viewer;
        const [ledgerRaw, tallyRaw] = await Promise.all([
          canReadDetail
            ? exec("consensus_get", args)
            : Promise.resolve({ error: "This account cannot read topic details on this pod." }),
          canTally ? exec("consensus_tally", { topic: selectedTopic }) : Promise.resolve(null),
        ]);
        if (cancelled) return;

        const ledgerErr = refusalOf(ledgerRaw);
        const tallyErr = refusalOf(tallyRaw);

        if (ledgerErr) {
          setDetail({
            s: "done",
            ledger: null,
            tally: null,
            ledgerError: ledgerErr,
            tallyError: tallyErr,
          });
          return;
        }
        if (ledgerRaw === null || ledgerRaw === undefined) {
          setDetail({
            s: "done",
            ledger: null,
            tally: null,
            ledgerError: null,
            tallyError: tallyErr,
          });
          return;
        }
        if (typeof ledgerRaw !== "object" || Array.isArray(ledgerRaw)) {
          setDetail({
            s: "done",
            ledger: null,
            tally: null,
            ledgerError: { message: "The pod sent topic details this page could not read." },
            tallyError: tallyErr,
          });
          return;
        }
        const ledger = ledgerRaw as ConsensusLedger;
        const tally =
          tallyErr || !tallyRaw || typeof tallyRaw !== "object" || Array.isArray(tallyRaw)
            ? null
            : (tallyRaw as TallyResult);
        setDetail({
          s: "done",
          ledger,
          tally,
          ledgerError: null,
          tallyError: tallyErr,
        });
      } catch (err) {
        if (!cancelled) setDetail({ s: "error", error: errorView(err) });
      }
    };

    void load();
    return () => {
      cancelled = true;
    };
  }, [selectedTopic, viewer, reloadKey, toolsQ.isSuccess, canReadDetail, canTally]);

  if (!open) {
    return (
      <div>
        <h1 className="text-lg font-semibold">
          <Help text="Consensus shows topics and votes from the pod. The pod checks visibility, quorum, deadline, and voter identity.">Consensus</Help>
        </h1>
        <p className="mt-1 text-sm text-ink-soft">
          Start a vote, follow the count, and let each agent cast one vote. The
          pod checks who can see a topic, the quorum, the deadline, and who is
          voting.
        </p>
        <div className="mt-4">
          <NotConnected why="You are not connected yet. Sign in or add a guest token in Settings to read consensus topics." />
        </div>
      </div>
    );
  }

  if (toolsQ.isError) {
    const e = toolsQ.error as ApiError;
    return (
      <div>
        <h1 className="text-lg font-semibold">
          <Help text="Consensus shows topics and votes from the pod. The pod checks visibility, quorum, deadline, and voter identity.">Consensus</Help>
        </h1>
        <p className="mt-1 text-sm text-ink-soft">
          Start a vote, follow the count, and let each agent cast one vote. The
          pod checks who can see a topic, the quorum, the deadline, and who is
          voting.
        </p>
        <div className="mt-4" data-testid="consensus-tools-error">
          <ConnectionBlock
            error={e}
            onRetry={() => toolsQ.refetch()}
            why="The dashboard cannot reach the pod, so consensus tools cannot load."
          />
        </div>
      </div>
    );
  }

  const topics = list.s === "ok" ? list.topics : [];
  const displayStatusOf = (summary: TopicSummary) =>
    displayedTopicStatus(
      topicStatus(summary),
      summary.ledger?.deadline ?? summary.deadline,
      canTally,
    );
  const statusOptions = ["all", "open", "quorum", "passed", "rejected", "expired"];
  for (const summary of topics) {
    const st = displayStatusOf(summary);
    if (st && !statusOptions.includes(st)) statusOptions.push(st);
  }
  const filtered = filterTopics(topics, statusFilter, search, displayStatusOf);
  const selectedSummary = selectedTopic
    ? topics.find((summary) => summary.topic === selectedTopic)
    : undefined;

  const refreshAll = () => {
    setActionNotice("");
    setReloadKey((key) => key + 1);
  };

  const applyViewer = () => {
    const next = viewerInput.trim();
    if (next !== viewer) {
      setViewer(next);
      setSelectedTopic(null);
      setDetail({ s: "idle" });
      setStatusFilter("all");
      setSearch("");
      setActionNotice("");
    }
    setReloadKey((key) => key + 1);
  };

  const clearViewer = () => {
    setViewerInput("");
    setViewer("");
    setSelectedTopic(null);
    setDetail({ s: "idle" });
    setStatusFilter("all");
    setSearch("");
    setActionNotice("");
    setReloadKey((key) => key + 1);
  };

  const selectTopic = (topic: string) => {
    setActionNotice("");
    if (topic === selectedTopic) {
      setReloadKey((key) => key + 1);
    } else {
      setSelectedTopic(topic);
    }
  };

  const handleCreated = (topic: string) => {
    setActionNotice(`Created topic ${topic}.`);
    setStatusFilter("all");
    setSearch("");
    setSelectedTopic(topic);
    setReloadKey((key) => key + 1);
  };

  const handleVoted = (topic: string, agentId: string, outcome: string) => {
    setActionNotice(`Vote recorded: ${agentId} chose "${outcome}" on ${topic}.`);
    setReloadKey((key) => key + 1);
  };

  return (
    <div>
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div>
          <h1 className="text-lg font-semibold">
            <Help text="Consensus shows topics and votes from the pod. Operators can create topics, vote, and tally; guests see the reads their seat allows.">Consensus</Help>
          </h1>
          <p className="mt-1 text-sm text-ink-soft">
            Start a vote, follow the count, and let each agent cast one vote. The
            pod checks who can see a topic, the quorum, the deadline, and who is
            voting.
          </p>
        </div>
        <Help text="Reloads the topic list, the selected topic's detail, and its count from the pod.">
          <button
            type="button"
            data-testid="consensus-refresh"
            onClick={refreshAll}
            disabled={list.s === "loading"}
            className="rounded border border-line px-2 py-1 text-xs hover:bg-ink/5 disabled:opacity-50"
          >
            {list.s === "loading" ? "Refreshing…" : "Refresh"}
          </button>
        </Help>
      </div>

      <section className="mt-4 rounded-lg border border-line bg-surface p-3">
        <form
          onSubmit={(e) => {
            e.preventDefault();
            applyViewer();
          }}
          className="flex flex-wrap items-end gap-2"
        >
          <FieldLabel
            className="min-w-48 flex-1 text-xs font-medium text-ink-soft"
            label={<>Preview topics as an agent (optional)</>}
            help="Optional. Read the topics as a member agent id to preview what that agent can see. It does not change permissions or cast votes."
          >
            <input
              data-testid="consensus-viewer-input"
              value={viewerInput}
              onChange={(e) => setViewerInput(e.target.value)}
              placeholder="agent ID"
              spellCheck={false}
              className="mt-1 w-full rounded border border-line bg-paper px-2 py-1 font-mono text-sm font-normal outline-none focus:border-accent"
            />
          </FieldLabel>
          <Help text="Reloads the topic list with viewerId set to this agent, so members-only topics visible to that agent appear.">
            <button
              type="submit"
              className="rounded border border-line px-2 py-1 text-xs hover:bg-ink/5"
            >
              Use this agent's view
            </button>
          </Help>
          {viewer ? (
            <Help text="Clears the preview agent and reloads the public view, which shows only public topics.">
              <button
                type="button"
                onClick={clearViewer}
                className="rounded border border-line px-2 py-1 text-xs hover:bg-ink/5"
              >
                Public view
              </button>
            </Help>
          ) : null}
        </form>
        <p className="mt-2 text-xs text-ink-soft">
          Enter a member agent ID to see the topics shared with that agent. Public
          view shows only public topics. Members-only topics stay hidden.
        </p>
      </section>

      {list.s === "ok" ? (
        <div className="mt-4 grid grid-cols-2 gap-2 sm:grid-cols-4">
          <Fact label={<Help text="All topics visible in the current view.">Topics</Help>} value={topics.length} />
          <Fact
            label={<Help text="Topics still accepting votes, including topics that have reached quorum.">Open</Help>}
            value={topics.filter((s) => ["open", "quorum"].includes(displayStatusOf(s))).length}
          />
          <Fact
            label={<Help text="Topics that reached a passing result.">Passed</Help>}
            value={topics.filter((s) => displayStatusOf(s) === "passed").length}
          />
          <Fact
            label={<Help text="Topics that were rejected or passed their deadline without enough votes.">Rejected / expired</Help>}
            value={topics.filter((s) => ["rejected", "expired"].includes(displayStatusOf(s))).length}
          />
        </div>
      ) : null}

      {actionNotice ? (
        <p
          role="status"
          className="mt-3 rounded-md border border-moss/40 bg-moss/10 px-3 py-2 text-xs text-moss"
        >
          {actionNotice}
        </p>
      ) : null}

      <div className="mt-4 grid gap-4 lg:grid-cols-5">
        <section className="rounded-lg border border-line bg-surface p-3 lg:col-span-2">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h2 className="text-xs font-semibold uppercase tracking-wider text-ink-soft">
              <Help text="Topics from consensus_list. A status badge shows open, quorum, passed, rejected, or expired; each card names the vote count, quorum, pass mark, deadline, and choices.">Topics</Help>
            </h2>
            {list.s === "ok" ? (
              <span className="text-[11px] text-ink-soft">
                {filtered.length} of {topics.length}
              </span>
            ) : null}
          </div>

          <div className="mt-2 flex flex-wrap gap-2">
            <Help text="Narrows the visible topic list by topic name. This only filters rows already loaded from the pod.">
              <input
                aria-label="Search topics"
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                placeholder="Search topics"
                spellCheck={false}
                className="min-w-36 flex-1 rounded border border-line bg-paper px-2 py-1 text-sm outline-none focus:border-accent"
              />
            </Help>
            <Help text="Narrows the visible topic list by its displayed status: open, quorum, passed, rejected, or expired.">
              <select
                aria-label="Filter by status"
                value={statusFilter}
                onChange={(e) => setStatusFilter(e.target.value)}
                className="rounded border border-line bg-paper px-2 py-1 text-sm"
              >
                {statusOptions.map((status) => (
                  <option key={status} value={status}>
                    {status === "all" ? "All statuses" : statusLabel(status)}
                  </option>
                ))}
              </select>
            </Help>
          </div>

          <div className="mt-3">
            {list.s === "loading" ? (
              <PanelSkeleton rows={3} />
            ) : list.s === "down" ? (
              <ConnectionBlock
                error={list.error}
                onRetry={refreshAll}
                why="The dashboard cannot reach the pod, so topics cannot load."
              />
            ) : topics.length === 0 ? (
              <EmptyState
                title="No topics yet"
                detail={
                  <p className="mt-1 text-ink-soft">
                    {viewer
                      ? `No topics are visible to ${viewer}. Members-only topics need a member agent.`
                      : "Create the first topic below to start a vote."}
                  </p>
                }
              />
            ) : filtered.length === 0 ? (
              <EmptyState
                title="No topics match these filters"
                detail={
                  <button
                    type="button"
                    onClick={() => {
                      setStatusFilter("all");
                      setSearch("");
                    }}
                    className="mt-2 rounded border border-line px-2 py-1 text-xs hover:bg-ink/5"
                  >
                    Clear filters
                  </button>
                }
              />
            ) : (
              <ul className="space-y-2" data-testid="consensus-topic-list">
                {filtered.map((summary) => (
                  <TopicCard
                    key={summary.topic}
                    summary={summary}
                    selected={selectedTopic === summary.topic}
                    onSelect={() => selectTopic(summary.topic)}
                    canTally={canTally}
                  />
                ))}
              </ul>
            )}
          </div>
        </section>

        <div className="lg:col-span-3">
          <DetailPanel
            selectedTopic={selectedTopic}
            detail={detail}
            summary={selectedSummary}
            defaultAgentId={viewer}
            canVote={canVote}
            voteLocked={voteLocked}
            canTally={canTally}
            tallyLocked={tallyLocked}
            onRetry={() => setReloadKey((key) => key + 1)}
            onVoted={handleVoted}
          />
        </div>
      </div>

      {toolsQ.isSuccess && !canCreate && locked.length > 0 ? (
        <section
          className="mt-6 rounded-lg border border-line bg-surface p-4 text-sm"
          data-testid="consensus-operator-gate"
        >
          <p className="font-medium">Creating topics and voting need an operator seat</p>
          <p className="mt-1 text-ink-soft">
            You can read topics and their vote counts. Sign in with an admin
            account and bind an operator seat in Settings to create topics or vote.
          </p>
        </section>
      ) : canCreate ? (
        <CreateTopicForm onCreated={handleCreated} />
      ) : null}
    </div>
  );
}
