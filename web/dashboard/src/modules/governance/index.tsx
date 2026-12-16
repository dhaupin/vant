import { useEffect, useState } from "react";
import { exec, ApiError } from "../../api";
import { Refusal } from "../../frame/Refusal";
import { NotConnected, useDoorOpen, useToolsQuery, toolsByPrefix } from "../../frame/conn";
import { AppLink } from "../../frame/AppLink";

/**
 * Module: governance. The pod's real governance_* read tools: totals and the
 * latest decisions it recorded. Nothing is invented while disconnected, and
 * this page only reads.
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

function formatTime(timestamp: number | null): string {
  if (!timestamp) return "";
  const d = new Date(timestamp);
  return Number.isNaN(d.getTime()) ? "" : d.toLocaleString();
}

export default function Governance() {
  const open = useDoorOpen();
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

  const caps = toolsByPrefix(toolsQ.data, "governance_");
  const canStats = caps.some((c) => c.name === "governance_stats");
  const canHistory = caps.some((c) => c.name === "governance_history");
  if (!canStats && !canHistory) {
    return (
      <NotConnected why="This account cannot read governance decisions on this pod. Ask the pod owner for access." />
    );
  }

  return (
    <div>
      <h1 className="text-lg font-semibold">Governance</h1>
      <p className="mt-1 text-sm text-ink-soft">
        See how this pod applies its governance rules: decision totals and the
        latest decisions it recorded. Every decision is logged. This page only
        reads.
      </p>
      <GovernanceData canStats={canStats} canHistory={canHistory} />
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
          if (alive) setStats(normalizeStats(r));
        }),
      );
    }
    if (canHistory) {
      jobs.push(
        exec("governance_history", { limit: 20 }).then((r) => {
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

  const permissionDenied =
    !!err &&
    ((err instanceof ApiError && err.status === 403) ||
      /\b(E_GUEST_CAP|E_GUEST_ADMIN|E_FORBIDDEN|PERMISSION_DENIED)\b/.test(err.message));

  return (
    <div className="mt-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="text-sm font-semibold">Recent decisions</h2>
        {!permissionDenied ? (
          <button
            type="button"
            onClick={() => setAttempt((a) => a + 1)}
            disabled={loading}
            className="rounded border border-line px-2 py-1 text-xs text-ink-soft hover:bg-ink/5 hover:text-ink disabled:opacity-50"
          >
            {loading ? "Loading…" : "Refresh decisions"}
          </button>
        ) : null}
      </div>

      {err ? (
        <div className="mt-2">
          <Refusal error={err} onRetry={() => setAttempt((a) => a + 1)} />
        </div>
      ) : null}

      {canStats && stats ? (
        <div className="mt-3 grid grid-cols-2 gap-2 sm:grid-cols-4">
          <Stat label="Decisions" value={stats.total} />
          <Stat label="Allowed" value={stats.allowed} />
          <Stat label="Denied" value={stats.denied} />
          <Stat label="Allowed share" value={allowShareText(stats)} />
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
                  <summary className="cursor-pointer text-[11px] text-ink-soft">Checks ({d.checks.length})</summary>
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

function Stat({ label, value }: { label: string; value: unknown }) {
  return (
    <div className="rounded-lg border border-line bg-surface p-3">
      <p className="text-[10px] font-semibold uppercase tracking-wider text-ink-soft">{label}</p>
      <p className="mt-1 text-sm font-medium">{String(value)}</p>
    </div>
  );
}
