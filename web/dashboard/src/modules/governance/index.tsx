import { useEffect, useState } from "react";
import { exec, ApiError } from "../../api";
import { Refusal, isPermissionError } from "../../frame/Refusal";
import { NotConnected, useDoorOpen, useOperatorSeat, useToolsQuery, toolsByPrefix } from "../../frame/conn";
import { AppLink } from "../../frame/AppLink";
import { actionErrorText, actionFailure, actionResult, type ActionResult } from "../../lib/action-result";
import { Help } from "../../frame/Tooltip";
import { CheckboxLabel, FieldLabel } from "../../frame/FieldLabel";

/**
 * Module: governance. The pod's real governance_* read tools: totals and the
 * latest decisions it recorded. Nothing is invented while disconnected;
 * operator-only controls record a decision or check whether an action is allowed.
 */

export interface GovernanceStats {
  total: number;
  allowed: number;
  denied: number;
  allowRate: number | null;
  reasons: Array<{ reason: string; count: number }>;
}

export interface GovernanceDecision {
  action: string;
  allowed: boolean;
  reason: string;
  timestamp: number | null;
  checks: Array<{ name: string; passed: boolean | null; note: string }>;
}

function finiteNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

export function normalizeStats(raw: unknown): GovernanceStats {
  const r = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
  const total = finiteNumber(r.total) ?? 0;
  const allowed = finiteNumber(r.allowed) ?? 0;
  const denied = finiteNumber(r.denied) ?? Math.max(0, total - allowed);
  const rate = finiteNumber(r.allowRate);
  const reasonsRaw = r.reasons && typeof r.reasons === "object" ? (r.reasons as Record<string, unknown>) : {};
  const reasons = Object.entries(reasonsRaw)
    .map(([reason, count]) => ({ reason, count: finiteNumber(count) ?? 0 }))
    .filter((row) => row.count > 0)
    .sort((a, b) => b.count - a.count);
  return { total, allowed, denied, allowRate: rate, reasons };
}

export function normalizeHistory(raw: unknown): GovernanceDecision[] {
  const arr = Array.isArray(raw) ? raw : [];
  const out: GovernanceDecision[] = [];
  for (const item of arr) {
    if (!item || typeof item !== "object") continue;
    const d = item as Record<string, unknown>;
    const action = typeof d.action === "string" && d.action.trim() ? d.action.trim() : "Unnamed action";
    const checksRaw = d.checks && typeof d.checks === "object" ? (d.checks as Record<string, unknown>) : {};
    const checks = Object.entries(checksRaw)
      .map(([name, value]) => {
        const c = value && typeof value === "object" ? (value as Record<string, unknown>) : {};
        return {
          name,
          passed: typeof c.passed === "boolean" ? c.passed : null,
          note: typeof c.note === "string" ? c.note : "",
        };
      })
      .filter((c) => c.note || c.passed !== null);
    out.push({
      action,
      allowed: d.allowed !== false,
      reason: typeof d.reason === "string" ? d.reason.trim() : "",
      timestamp: finiteNumber(d.timestamp),
      checks,
    });
  }
  return out.reverse();
}

export function allowShareText(stats: GovernanceStats): string {
  if (stats.total <= 0) return "—";
  const rate = stats.allowRate ?? stats.allowed / stats.total;
  if (!Number.isFinite(rate)) return "—";
  return `${Math.round(Math.max(0, Math.min(1, rate)) * 100)}%`;
}

/** Turn a typed governance read refusal into the shared error shape. */
export function governanceReadFailure(raw: unknown): ApiError | null {
  const failure = actionFailure(raw);
  if (!failure) return null;
  const message = failure.code ? `${failure.code}: ${failure.message}` : failure.message;
  return new ApiError(message, "refused", undefined, failure.code ? { code: failure.code } : {});
}

function formatTime(timestamp: number | null): string {
  if (!timestamp) return "";
  const d = new Date(timestamp);
  return Number.isNaN(d.getTime()) ? "" : d.toLocaleString();
}

export default function Governance() {
  const open = useDoorOpen();
  const operatorSeat = useOperatorSeat();
  const toolsQ = useToolsQuery();

  if (!open) {
    return <NotConnected why="You are not connected yet. Sign in or connect a seat to view governance decisions." />;
  }
  if (toolsQ.isError) {
    const e = toolsQ.error as ApiError;
    if (e.kind === "network") return <NotConnected why="The pod cannot be reached right now, so governance decisions cannot load." />;
    return <Refusal error={e} onRetry={() => toolsQ.refetch()} />;
  }
  if (toolsQ.isPending) {
    return <p className="text-sm text-ink-soft">Checking what this pod offers for governance…</p>;
  }

  const caps = toolsByPrefix(toolsQ.data, "governance_").filter((c) => c.allowed !== false);
  const readable = (name: string) => {
    const cap = caps.find((row) => row.name === name);
    return !!cap && (operatorSeat || cap.guestClass === "read");
  };
  const canStats = readable("governance_stats");
  const canHistory = readable("governance_history");
  const hasLocked =
    !operatorSeat &&
    caps.some(
      (c) =>
        c.guestClass !== "read" ||
        c.name === "governance_decide" ||
        c.name === "governance_isAllowed",
    );
  if (caps.length === 0) {
    return (
      <NotConnected why="This account cannot read governance decisions on this pod. Ask the pod owner for access." />
    );
  }

  return (
    <div>
      <h1 className="text-lg font-semibold">
        <Help text="Governance shows the pod's recorded decisions and lets an operator record or check one. Every decision is logged by the pod.">Governance</Help>
      </h1>
      <p className="mt-1 text-sm text-ink-soft">
        See how this pod applies its governance rules: decision totals and the
        latest decisions it recorded. Every decision is logged. Operators can
        also record a decision or check whether an action is allowed.
      </p>
      {(canStats || canHistory) && (
        <GovernanceData canStats={canStats} canHistory={canHistory} />
      )}
      {operatorSeat ? <GovernanceActions caps={caps.map((c) => c.name)} /> : null}
      {hasLocked ? (
        <p className="mt-4 text-xs text-ink-soft" data-testid="governance-gate">
          Governance actions need an operator seat.{" "}
          {canStats || canHistory
            ? "You can still read the governance data this seat allows."
            : "You cannot read governance decisions with this seat."}
        </p>
      ) : null}
      <p className="mt-6 text-xs text-ink-soft">
        Related: <AppLink to="/organizations">Organizations</AppLink> holds roles
        and assignments. <AppLink to="/consensus">Consensus</AppLink> holds
        votes. <AppLink to="/audit">Audit</AppLink> holds the event record.
      </p>
    </div>
  );
}

function GovernanceData({ canStats, canHistory }: { canStats: boolean; canHistory: boolean }) {
  const [stats, setStats] = useState<GovernanceStats | null>(null);
  const [history, setHistory] = useState<GovernanceDecision[]>([]);
  const [loading, setLoading] = useState(true);
  const [err, setErr] = useState<ApiError | { message: string } | null>(null);
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    let alive = true;
    setLoading(true);
    setErr(null);
    const jobs: Array<Promise<void>> = [];
    if (canStats) {
      jobs.push(
        exec("governance_stats", {}).then((r) => {
          const failure = governanceReadFailure(r);
          if (failure) throw failure;
          if (alive) setStats(normalizeStats(r));
        }),
      );
    }
    if (canHistory) {
      jobs.push(
        exec("governance_history", { limit: 20 }).then((r) => {
          const failure = governanceReadFailure(r);
          if (failure) throw failure;
          if (alive) setHistory(normalizeHistory(r));
        }),
      );
    }
    Promise.all(jobs)
      .catch((e) => {
        if (!alive) return;
        setErr(e instanceof ApiError ? e : { message: "The pod did not answer." });
      })
      .finally(() => {
        if (alive) setLoading(false);
      });
    return () => {
      alive = false;
    };
  }, [canStats, canHistory, attempt]);

  const permissionDenied = !!err && isPermissionError(err);

  return (
    <div className="mt-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="text-sm font-semibold">
          <Help text="Latest governance decisions from the pod, newest first. The summary totals and each decision come from governance_stats and governance_history.">Recent decisions</Help>
        </h2>
        {!permissionDenied ? (
          <Help text="Reads governance_stats and governance_history again from the pod.">
            <button
              type="button"
              onClick={() => setAttempt((a) => a + 1)}
              disabled={loading}
              className="rounded border border-line px-2 py-1 text-xs text-ink-soft hover:bg-ink/5 hover:text-ink disabled:opacity-50"
            >
              {loading ? "Loading…" : "Refresh decisions"}
            </button>
          </Help>
        ) : null}
      </div>

      {err ? (
        <div className="mt-2">
          <Refusal error={err} onRetry={() => setAttempt((a) => a + 1)} />
        </div>
      ) : null}

      {canStats && stats ? (
        <div className="mt-3 grid grid-cols-2 gap-2 sm:grid-cols-4">
          <Stat label={<Help text="Total decisions the pod has recorded.">Decisions</Help>} value={stats.total} />
          <Stat label={<Help text="Decisions the pod allowed.">Allowed</Help>} value={stats.allowed} />
          <Stat label={<Help text="Decisions the pod denied.">Denied</Help>} value={stats.denied} />
          <Stat label={<Help text="Allowed decisions divided by all decisions. A dash means no decisions yet.">Allowed share</Help>} value={allowShareText(stats)} />
        </div>
      ) : null}
      {canStats && stats && stats.reasons.length > 0 ? (
        <p className="mt-2 text-xs text-ink-soft">
          Denied reasons: {stats.reasons.map((r) => `${r.reason} (${r.count})`).join(" · ")}
        </p>
      ) : null}

      {loading && !stats && history.length === 0 ? (
        <p className="mt-3 text-sm text-ink-soft">Loading governance decisions…</p>
      ) : null}
      {!loading && !err && canHistory && history.length === 0 ? (
        <p className="mt-3 text-sm text-ink-soft">The pod has no governance decisions yet.</p>
      ) : null}
      {history.length > 0 ? (
        <ul className="mt-3 space-y-2">
          {history.map((d, i) => (
            <li key={`${d.action}-${d.timestamp ?? i}-${i}`} className="rounded-lg border border-line bg-surface p-3">
              <div className="flex flex-wrap items-center justify-between gap-x-2 gap-y-1">
                <span className="min-w-0 break-words font-mono text-xs">{d.action}</span>
                <span
                  className={`rounded-full border px-2 py-0.5 text-[10px] font-medium ${
                    d.allowed
                      ? "border-moss/40 bg-moss/10 text-moss"
                      : "border-err/40 bg-err/10 text-err"
                  }`}
                >
                  {d.allowed ? "Allowed" : "Denied"}
                </span>
              </div>
              {d.timestamp ? <p className="mt-1 text-[11px] text-ink-soft">{formatTime(d.timestamp)}</p> : null}
              {d.reason ? <p className="mt-1 break-words text-xs text-err">Reason: {d.reason}</p> : null}
              {d.checks.length > 0 ? (
                <details className="mt-1">
                  <summary className="cursor-pointer text-[11px] text-ink-soft">
                    <Help text="The individual checks the pod ran for this decision, with pass, fail, or checked and any note.">Checks ({d.checks.length})</Help>
                  </summary>
                  <ul className="mt-1 space-y-0.5 text-[11px] text-ink-soft">
                    {d.checks.map((c) => (
                      <li key={c.name} className="break-words">
                        {c.name}: {c.passed === false ? "failed" : c.passed === true ? "passed" : "checked"}
                        {c.note ? ` — ${c.note}` : ""}
                      </li>
                    ))}
                  </ul>
                </details>
              ) : null}
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  );
}

export type GovernanceAction = "decide" | "isAllowed";

export interface GovernanceActionFields {
  topic?: string;
  benefitScore?: string;
  consentGiven?: boolean;
  proposal?: string;
  action?: string;
  entity?: string;
}

export type GovernanceActionBuild =
  | { ok: true; action: GovernanceAction; tool: string; args: Record<string, unknown> }
  | { ok: false; error: string };

export const GOVERNANCE_ACTIONS: ReadonlyArray<{
  action: GovernanceAction;
  tool: string;
  label: string;
  confirm: boolean;
}> = [
  { action: "decide", tool: "governance_decide", label: "Record a decision", confirm: true },
  { action: "isAllowed", tool: "governance_isAllowed", label: "Check if an action is allowed", confirm: false },
];

/** Build exact args for one governance action. */
export function buildGovernanceArgs(
  action: GovernanceAction,
  fields: GovernanceActionFields,
): GovernanceActionBuild {
  const clean = (value?: string) => (value ?? "").trim();
  if (action === "isAllowed") {
    const name = clean(fields.action);
    if (!name) return { ok: false, error: "Enter an action name." };
    const entity = clean(fields.entity);
    return {
      ok: true,
      action,
      tool: "governance_isAllowed",
      args: { action: name, ...(entity ? { entity } : {}) },
    };
  }
  const topic = clean(fields.topic);
  if (!topic) return { ok: false, error: "Enter a topic." };
  const context: Record<string, unknown> = {};
  const scoreText = clean(fields.benefitScore);
  if (scoreText) {
    const score = Number(scoreText);
    if (!Number.isFinite(score)) return { ok: false, error: "Benefit score must be a number." };
    context.benefitScore = score;
  }
  if (fields.consentGiven !== undefined) context.consentGiven = fields.consentGiven;
  const proposal = clean(fields.proposal);
  if (proposal) context.proposal = proposal;
  return {
    ok: true,
    action,
    tool: "governance_decide",
    args: { topic, ...(Object.keys(context).length > 0 ? { context } : {}) },
  };
}

/** Call the door and apply the shared action-result rule. */
export async function runGovernanceAction(
  action: GovernanceAction,
  fields: GovernanceActionFields,
): Promise<ActionResult> {
  const built = buildGovernanceArgs(action, fields);
  if (!built.ok) return { text: built.error, bad: true };
  try {
    const raw = await exec(built.tool, built.args);
    return actionResult(raw, {
      emptyText:
        action === "decide"
          ? "The pod recorded the decision and returned no details."
          : "The pod checked the action and returned no details.",
    });
  } catch (err) {
    return { text: actionErrorText(err), bad: true };
  }
}

const fieldLabel = "mt-3 block text-xs font-medium text-ink-soft";
const fieldInput = "mt-1 w-full rounded border border-line bg-paper px-2 py-1.5 text-sm text-ink";

export function GovernanceActions({ caps }: { caps: string[] }) {
  const available = GOVERNANCE_ACTIONS.filter((item) => caps.includes(item.tool));
  const [action, setAction] = useState<GovernanceAction>(available[0]?.action ?? "isAllowed");
  const [fields, setFields] = useState<GovernanceActionFields>({ consentGiven: true });
  const [busy, setBusy] = useState(false);
  const [confirm, setConfirm] = useState(false);
  const [out, setOut] = useState<ActionResult | null>(null);
  if (available.length === 0) return null;
  const active = available.find((item) => item.action === action) ?? available[0];

  const setField = (key: keyof GovernanceActionFields, value: string | boolean) => {
    setFields((previous) => ({ ...previous, [key]: value }));
    setConfirm(false);
  };

  const run = async () => {
    const built = buildGovernanceArgs(active.action, fields);
    if (!built.ok) {
      setOut({ text: built.error, bad: true });
      return;
    }
    if (active.confirm && !confirm) {
      setConfirm(true);
      return;
    }
    setBusy(true);
    setOut(null);
    try {
      setOut(await runGovernanceAction(active.action, fields));
    } finally {
      setBusy(false);
      setConfirm(false);
    }
  };

  return (
    <section className="mt-6 rounded-lg border border-line bg-surface p-4" data-testid="governance-actions">
      <h2 className="text-sm font-semibold">
        <Help text="Operator actions on the governance ledger. Record a decision with governance_decide, or check whether an action is allowed with governance_isAllowed.">Governance actions</Help>
      </h2>
      <p className="mt-1 text-xs text-ink-soft">
        Record a governance decision or check whether an action is allowed. The pod checks every call and returns its answer.
      </p>
      <FieldLabel
        className={fieldLabel}
        label={<>Action</>}
        help="Choose which governance action to run. Record a decision writes to the ledger; Check if an action is allowed only reads the rules."
      >
        <select
          value={active.action}
          onChange={(event) => {
            setAction(event.target.value as GovernanceAction);
            setConfirm(false);
            setOut(null);
          }}
          className={fieldInput}
        >
          {available.map((item) => (
            <option key={item.action} value={item.action}>{item.label}</option>
          ))}
        </select>
      </FieldLabel>
      {active.action === "decide" ? (
        <>
          <FieldLabel
            className={fieldLabel}
            label={<>Topic</>}
            help="Required. Name the decision topic the pod will record."
          >
            <input value={fields.topic ?? ""} onChange={(e) => setField("topic", e.target.value)} placeholder="decision topic" className={fieldInput} />
          </FieldLabel>
          <FieldLabel
            className={fieldLabel}
            label={<>Benefit score (optional)</>}
            help="Optional numeric benefit score placed in the decision context. Leave blank to omit it."
          >
            <input value={fields.benefitScore ?? ""} onChange={(e) => setField("benefitScore", e.target.value)} inputMode="decimal" placeholder="10" className={fieldInput} />
          </FieldLabel>
          <FieldLabel
            className={fieldLabel}
            label={<>Proposal (optional)</>}
            help="Optional short text describing what is proposed. It is stored in the decision context."
          >
            <input value={fields.proposal ?? ""} onChange={(e) => setField("proposal", e.target.value)} placeholder="What is proposed?" className={fieldInput} />
          </FieldLabel>
          <CheckboxLabel
            className="mt-3 flex items-center gap-2 text-xs text-ink-soft"
            label={<>Consent given</>}
            help="Records whether consent was given in the decision context. Leave checked when consent is present; uncheck to record false."
          >
            <input type="checkbox" checked={fields.consentGiven !== false} onChange={(e) => setField("consentGiven", e.target.checked)} />
          </CheckboxLabel>
        </>
      ) : null}
      {active.action === "isAllowed" ? (
        <>
          <FieldLabel
            className={fieldLabel}
            label={<>Action</>}
            help="Required. Name the action to check, for example forum_publish."
          >
            <input value={fields.action ?? ""} onChange={(e) => setField("action", e.target.value)} placeholder="for example forum_publish" className={fieldInput} />
          </FieldLabel>
          <FieldLabel
            className={fieldLabel}
            label={<>Entity (optional)</>}
            help="Optional. Limit the check to one agent, team, or organization id. Leave blank to check the action without a specific entity."
          >
            <input value={fields.entity ?? ""} onChange={(e) => setField("entity", e.target.value)} placeholder="agent, team, or organization id" className={fieldInput} />
          </FieldLabel>
        </>
      ) : null}
      {active.confirm ? (
        <p className="mt-3 rounded border border-err/40 bg-err/10 p-2 text-xs text-err">
          <Help text="The first click opens this confirmation step; the second click sends governance_decide and writes the decision to the pod ledger.">This records a governance decision. Review it, then confirm.</Help>
        </p>
      ) : null}
      <Help
        text={
          active.confirm && !confirm
            ? "Validates the fields and opens the confirmation step without contacting the pod."
            : active.confirm
              ? "Sends the decision to the pod. This cannot be undone; the pod records it in its ledger."
              : "Asks the pod whether this action is allowed. This check does not write a decision."
        }
      >
        <button
          type="button"
          onClick={() => void run()}
          disabled={busy}
          className="mt-3 rounded bg-accent px-3 py-1.5 text-xs font-medium text-paper hover:bg-accent-deep disabled:opacity-50"
        >
          {busy ? "Running…" : active.confirm && !confirm ? "Review decision" : active.confirm ? "Confirm decision" : "Run check"}
        </button>
      </Help>
      {out ? (
        <pre
          role={out.bad ? "alert" : "status"}
          aria-live="polite"
          className={`mt-2 overflow-auto whitespace-pre-wrap break-words rounded border px-3 py-2 font-mono text-xs ${out.bad ? "border-err/40" : "border-line"}`}
        >
          {out.text}
        </pre>
      ) : null}
    </section>
  );
}

function Stat({ label, value }: { label: React.ReactNode; value: unknown }) {
  return (
    <div className="rounded-lg border border-line bg-surface p-3">
      <p className="text-[10px] font-semibold uppercase tracking-wider text-ink-soft">{label}</p>
      <p className="mt-1 text-sm font-medium">{String(value)}</p>
    </div>
  );
}
