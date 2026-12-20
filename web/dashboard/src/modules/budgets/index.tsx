import { useEffect, useState, type ReactNode } from "react";
import { ApiError, exec } from "../../api";
import { Refusal } from "../../frame/Refusal";
import { NotConnected, useDoorOpen, useOperatorSeat, useToolsQuery, toolsByPrefix } from "../../frame/conn";
import { EmptyState, PanelSkeleton } from "../../frame/ui";
import { ToolCall } from "../../frame/ToolCall";
import { actionFailure } from "../../lib/action-result";
import { Help } from "../../frame/Tooltip";
import { ESCROW_ACTIONS, EscrowActions } from "../settlements/escrow-actions";

/**
 * Module: budgets (catalog #15, Tier S). The pod's escrow status is the
 * read-first view: budgets, holds, approvals, quotas, workspace pools, and
 * the daily spend window. The existing escrow_/budget_ action panels stay
 * below it for advanced work; the page never invents a budget row.
 */

export interface BudgetRow {
  spent: number;
  limit: number;
  available: number;
  workspace?: string;
  [key: string]: unknown;
}

export interface HoldRow {
  condition?: Record<string, unknown>;
  timeout?: number;
  createdWall?: number;
  agent?: string;
  amountKind?: string;
  [key: string]: unknown;
}

export interface ApprovalRow {
  operation?: string;
  reason?: string;
  approved?: boolean;
  createdAt?: number;
  ttl?: number;
  [key: string]: unknown;
}

export interface QuotaRow {
  count?: number;
  limit?: number;
  windowStart?: number;
  [key: string]: unknown;
}

export interface WorkspacePool {
  workspace?: string;
  spent?: number;
  limit?: number;
  available?: number;
  [key: string]: unknown;
}

export interface DailyWindow {
  refused?: boolean;
  day?: string;
  spent?: number;
  cap?: number;
  enforced?: boolean;
  headroom?: number | null;
  resetAt?: number;
  reason?: string;
  message?: string;
  [key: string]: unknown;
}

export interface EscrowStatus {
  budgets: Record<string, BudgetRow>;
  holds: Record<string, HoldRow>;
  approvals: Record<string, ApprovalRow>;
  quotas: Record<string, QuotaRow>;
  workspacePools: WorkspacePool[];
  daily: DailyWindow | null;
  count?: number;
  gatheredAt?: number;
}

type LoadState =
  | { s: "idle" }
  | { s: "loading" }
  | { s: "ok"; data: EscrowStatus }
  | { s: "down"; error: ApiError | Error };

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function recordOf<T>(value: unknown): Record<string, T> | null {
  return isRecord(value) ? (value as Record<string, T>) : null;
}

/** Read the real escrow_status answer; refuse a shape this page cannot trust. */
export function escrowRefusal(raw: unknown): string | null {
  const failure = actionFailure(raw);
  if (!failure) return null;
  return `refused — ${failure.code ? `${failure.code}: ` : ""}${failure.message}`;
}

export function parseEscrowStatus(raw: unknown): EscrowStatus | null {
  if (actionFailure(raw)) return null;
  if (!isRecord(raw)) return null;
  const budgets = recordOf<BudgetRow>(raw.budgets);
  const holds = recordOf<HoldRow>(raw.holds);
  const approvals = recordOf<ApprovalRow>(raw.approvals);
  const quotas = recordOf<QuotaRow>(raw.quotas);
  if (raw.budgets !== undefined && !budgets) return null;
  if (raw.holds !== undefined && !holds) return null;
  if (raw.approvals !== undefined && !approvals) return null;
  if (raw.quotas !== undefined && !quotas) return null;
  if (raw.workspacePools !== undefined && !Array.isArray(raw.workspacePools)) return null;
  if (raw.daily !== undefined && raw.daily !== null && !isRecord(raw.daily)) return null;
  return {
    budgets: budgets ?? {},
    holds: holds ?? {},
    approvals: approvals ?? {},
    quotas: quotas ?? {},
    workspacePools: Array.isArray(raw.workspacePools)
      ? raw.workspacePools.filter(isRecord) as WorkspacePool[]
      : [],
    daily: isRecord(raw.daily) ? (raw.daily as DailyWindow) : null,
    ...(typeof raw.count === "number" ? { count: raw.count } : {}),
    ...(typeof raw.gatheredAt === "number" ? { gatheredAt: raw.gatheredAt } : {}),
  };
}

/** A workspace key is readable; a bare key is the agent or org name. */
export function budgetLabel(key: string): string {
  if (!key.startsWith("ws:")) return key;
  const rest = key.slice(3);
  const orgAt = rest.indexOf("::org");
  if (orgAt !== -1) return `${rest.slice(0, orgAt)} workspace pool`;
  const sep = rest.indexOf(":");
  if (sep === -1) return key;
  return `${rest.slice(sep + 1)} in ${rest.slice(0, sep)}`;
}

export function formatAmount(value: unknown): string {
  const n = typeof value === "number" && Number.isFinite(value) ? value : 0;
  return n.toLocaleString("en-US");
}

export function formatTime(value: unknown): string {
  if (typeof value !== "number" || !Number.isFinite(value)) return "not reported";
  try {
    return new Date(value).toLocaleString();
  } catch {
    return "not reported";
  }
}

export function holdOwner(hold: HoldRow): string {
  const condition = isRecord(hold.condition) ? hold.condition : {};
  const owner = condition.agent ?? condition.owner ?? hold.agent;
  return typeof owner === "string" && owner.trim() ? owner.trim() : "unknown owner";
}

export function holdAmount(hold: HoldRow): string {
  const condition = isRecord(hold.condition) ? hold.condition : {};
  if (condition.amount === undefined) return "condition hold";
  if (typeof condition.amount === "number") return formatAmount(condition.amount);
  if (typeof condition.amount === "string" && condition.amount.trim()) return condition.amount.trim();
  return "not reported";
}

export function holdStatus(hold: HoldRow, now = Date.now()): string {
  if (typeof hold.timeout !== "number" || !Number.isFinite(hold.timeout)) return "Active";
  return now >= hold.timeout ? "Expired" : "Active";
}

export function dailySummary(daily: DailyWindow | null): { value: string; detail: string } {
  if (!daily) return { value: "Not reported", detail: "The pod did not return a daily window." };
  if (daily.refused) {
    return {
      value: "Not measured",
      detail: daily.message || daily.reason || "The pod cannot measure the daily window right now.",
    };
  }
  const spent = formatAmount(daily.spent);
  if (daily.enforced && typeof daily.cap === "number") {
    return { value: `${spent} / ${formatAmount(daily.cap)}`, detail: "Spent today / daily cap" };
  }
  return { value: spent, detail: "Spent today. No daily cap is set." };
}

function SummaryCard({ label, value, detail, help }: { label: string; value: string; detail: string; help?: string }) {
  return (
    <div className="rounded-lg border border-line bg-surface p-3">
      <p className="text-[10px] font-semibold uppercase tracking-wider text-ink-soft">
        {help ? <Help text={help}>{label}</Help> : label}
      </p>
      <p className="mt-1 text-lg font-semibold tabular-nums">{value}</p>
      <p className="mt-1 text-xs text-ink-soft">{detail}</p>
    </div>
  );
}

function Table({ children }: { children: ReactNode }) {
  return (
    <div className="mt-2 overflow-x-auto">
      <table className="min-w-full text-left text-xs">{children}</table>
    </div>
  );
}

function Th({ children }: { children: ReactNode }) {
  return <th className="border-b border-line px-2 py-1.5 font-medium text-ink-soft">{children}</th>;
}

function Td({ children, mono = false }: { children: ReactNode; mono?: boolean }) {
  return (
    <td className={`border-b border-line/60 px-2 py-1.5 align-top ${mono ? "font-mono text-[10px]" : ""}`}>
      {children}
    </td>
  );
}

export function BudgetOverview({ data }: { data: EscrowStatus }) {
  const budgetRows = Object.entries(data.budgets);
  const holdRows = Object.entries(data.holds);
  const approvalRows = Object.entries(data.approvals);
  const quotaRows = Object.entries(data.quotas);
  const daily = dailySummary(data.daily);

  return (
    <div data-testid="budget-overview">
      <div className="mt-4 grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
        <SummaryCard
          label="Budgets"
          value={String(budgetRows.length)}
          detail="Budget rows the pod reports."
          help="Number of budget rows the pod returned in escrow_status. The Budgets table below lists each one."
        />
        <SummaryCard
          label="Active holds"
          value={String(holdRows.length)}
          detail="Reservations that have not been released."
          help="Number of holds the pod returned that have not been released. Holds reserve budget until released or expired."
        />
        <SummaryCard
          label="Workspace pools"
          value={String(data.workspacePools.length)}
          detail="Shared pools for workspaces."
          help="Number of shared workspace budget pools the pod returned."
        />
        <SummaryCard
          label="Daily spend"
          value={daily.value}
          detail={daily.detail}
          help="Today's spend and daily cap as reported by the pod. Not measured means the pod could not read the daily window; not reported means no window was sent."
        />
      </div>

      <section className="mt-6" data-testid="budget-ledger">
        <h2 className="text-sm font-semibold">
          <Help text="Each row is a budget the pod holds, with spent, limit, and available amounts. A workspace key is shown with its workspace and owner name.">
            Budgets
          </Help>
        </h2>
        {budgetRows.length === 0 ? (
          <div className="mt-2">
            <EmptyState
              title="No budgets yet"
              detail={<p className="mt-1 text-ink-soft">The pod has not recorded a budget row.</p>}
            />
          </div>
        ) : (
          <Table>
            <thead>
              <tr>
                <Th>Budget</Th>
                <Th>Spent</Th>
                <Th>Limit</Th>
                <Th>Available</Th>
              </tr>
            </thead>
            <tbody>
              {budgetRows.map(([key, row]) => (
                <tr key={key}>
                  <Td mono>{budgetLabel(key)}</Td>
                  <Td>{formatAmount(row.spent)}</Td>
                  <Td>{formatAmount(row.limit)}</Td>
                  <Td>{formatAmount(row.available)}</Td>
                </tr>
              ))}
            </tbody>
          </Table>
        )}
      </section>

      <section className="mt-6" data-testid="budget-holds">
        <h2 className="text-sm font-semibold">
          <Help text="Each hold reserves budget for an owner until it is released or its timeout passes. Expires shows the timeout time or not reported when the hold has none.">
            Holds
          </Help>
        </h2>
        {holdRows.length === 0 ? (
          <p className="mt-1 text-xs text-ink-soft">No holds are open.</p>
        ) : (
          <Table>
            <thead>
              <tr>
                <Th>Hold</Th>
                <Th>Owner</Th>
                <Th>Amount</Th>
                <Th>Expires</Th>
                <Th>Status</Th>
              </tr>
            </thead>
            <tbody>
              {holdRows.map(([id, hold]) => (
                <tr key={id}>
                  <Td mono>{id}</Td>
                  <Td>{holdOwner(hold)}</Td>
                  <Td>{holdAmount(hold)}</Td>
                  <Td>{formatTime(hold.timeout)}</Td>
                  <Td>{holdStatus(hold)}</Td>
                </tr>
              ))}
            </tbody>
          </Table>
        )}
      </section>

      <section className="mt-6" data-testid="budget-workspace-pools">
        <h2 className="text-sm font-semibold">
          <Help text="Each row is a shared budget pool for one workspace, with spent, limit, and available amounts as the pod reports them.">
            Workspace pools
          </Help>
        </h2>
        {data.workspacePools.length === 0 ? (
          <p className="mt-1 text-xs text-ink-soft">No workspace pools are set.</p>
        ) : (
          <Table>
            <thead>
              <tr>
                <Th>Workspace</Th>
                <Th>Spent</Th>
                <Th>Limit</Th>
                <Th>Available</Th>
              </tr>
            </thead>
            <tbody>
              {data.workspacePools.map((pool, i) => (
                <tr key={`${pool.workspace ?? "workspace"}-${i}`}>
                  <Td mono>{pool.workspace ?? "unknown workspace"}</Td>
                  <Td>{formatAmount(pool.spent)}</Td>
                  <Td>{formatAmount(pool.limit)}</Td>
                  <Td>{formatAmount(pool.available)}</Td>
                </tr>
              ))}
            </tbody>
          </Table>
        )}
      </section>

      {approvalRows.length > 0 ? (
        <section className="mt-6" data-testid="budget-approvals">
          <h2 className="text-sm font-semibold">
            <Help text="Approvals are escrow requests waiting for a decision or already approved. Waiting means the pod has not approved the request yet.">
              Approvals
            </Help>
          </h2>
          <Table>
            <thead>
              <tr>
                <Th>Approval</Th>
                <Th>Operation</Th>
                <Th>State</Th>
                <Th>Created</Th>
              </tr>
            </thead>
            <tbody>
              {approvalRows.map(([id, approval]) => (
                <tr key={id}>
                  <Td mono>{id}</Td>
                  <Td>{approval.operation ?? "not reported"}</Td>
                  <Td>{approval.approved ? "Approved" : "Waiting"}</Td>
                  <Td>{formatTime(approval.createdAt)}</Td>
                </tr>
              ))}
            </tbody>
          </Table>
        </section>
      ) : null}

      {quotaRows.length > 0 ? (
        <section className="mt-6" data-testid="budget-quotas">
          <h2 className="text-sm font-semibold">
            <Help text="Quotas show how much of a limit has been used in the current window, with the window start time when the pod reports it.">
              Quotas
            </Help>
          </h2>
          <Table>
            <thead>
              <tr>
                <Th>Quota</Th>
                <Th>Used</Th>
                <Th>Limit</Th>
                <Th>Window started</Th>
              </tr>
            </thead>
            <tbody>
              {quotaRows.map(([key, quota]) => (
                <tr key={key}>
                  <Td mono>{key}</Td>
                  <Td>{formatAmount(quota.count)}</Td>
                  <Td>{formatAmount(quota.limit)}</Td>
                  <Td>{formatTime(quota.windowStart)}</Td>
                </tr>
              ))}
            </tbody>
          </Table>
        </section>
      ) : null}

      <details className="mt-4 text-xs text-ink-soft">
        <summary className="cursor-pointer">Raw budget answer</summary>
        <pre className="mt-2 overflow-x-auto whitespace-pre-wrap break-words rounded bg-paper p-2 font-mono text-[10px]">
          {JSON.stringify(data, null, 2)}
        </pre>
      </details>
    </div>
  );
}

export default function Budgets() {
  const open = useDoorOpen();
  const operatorSeat = useOperatorSeat();
  const toolsQ = useToolsQuery();
  const [state, setState] = useState<LoadState>({ s: "idle" });
  const [attempt, setAttempt] = useState(0);

  const caps = toolsQ.isSuccess
    ? [...toolsByPrefix(toolsQ.data, "escrow_"), ...toolsByPrefix(toolsQ.data, "budget_")].filter(
        (cap) => cap.allowed !== false,
      )
    : [];
  const hasStatus = caps.some((cap) => cap.name === "escrow_status");

  useEffect(() => {
    if (!open || !operatorSeat || !toolsQ.isSuccess || !hasStatus) {
      setState({ s: "idle" });
      return;
    }
    let alive = true;
    setState({ s: "loading" });
    exec("escrow_status", {})
      .then((raw) => {
        if (!alive) return;
        const refusal = escrowRefusal(raw);
        if (refusal) {
          setState({ s: "down", error: new Error(refusal) });
          return;
        }
        const data = parseEscrowStatus(raw);
        if (data) setState({ s: "ok", data });
        else setState({ s: "down", error: new Error("The pod sent a budget answer this page could not read.") });
      })
      .catch((err: unknown) => {
        if (!alive) return;
        setState({ s: "down", error: err instanceof Error ? err : new Error(String(err)) });
      });
    return () => {
      alive = false;
    };
  }, [open, operatorSeat, toolsQ.isSuccess, hasStatus, attempt]);

  if (!open) {
    return <NotConnected why="You are not connected yet. Sign in to view budgets." />;
  }
  if (!operatorSeat) {
    return (
      <div>
        <h1 className="text-lg font-semibold"><Help text="Budgets shows the pod's budgets, holds, workspace pools, approvals, quotas, and daily spend window. The pod checks every spend; an operator seat can change budgets and holds with the escrow actions below.">Budgets</Help></h1>
        <p className="mt-1 text-sm text-ink-soft">
          Check budgets, holds, workspace pools, and settlement limits for this pod.
        </p>
        <div className="mt-4 rounded-lg border border-line bg-surface p-4 text-sm">
          <p className="font-medium">Managing budgets needs admin access</p>
          <p className="mt-1 text-ink-soft">
            Your current seat cannot view or change budgets. Sign in with an admin
            account and bind an operator seat in Settings to view them.
          </p>
        </div>
      </div>
    );
  }
  if (toolsQ.isError) {
    const e = toolsQ.error as ApiError;
    if (e.kind === "network") return <NotConnected why="The dashboard cannot reach the pod, so budgets cannot load." />;
    return <Refusal error={e} onRetry={() => toolsQ.refetch()} />;
  }
  if (toolsQ.isPending) {
    return <p className="text-sm text-ink-soft">Loading budget actions…</p>;
  }

  // The guided Escrow actions panel owns every escrow_* tool it covers. Keep
  // the raw panel only for any extra tools the pod lists.
  const guidedTools = new Set(ESCROW_ACTIONS.map((item) => item.tool));
  const moreCaps = caps.filter((cap) => !guidedTools.has(cap.name));
  const writeHint = /(create|hold|release|set|record|update|write)/i;
  const changes = moreCaps.filter((cap) => writeHint.test(cap.name)).length;

  return (
    <div>
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h1 className="text-lg font-semibold"><Help text="Budgets shows the pod's budgets, holds, workspace pools, approvals, quotas, and daily spend window. The pod checks every spend; an operator seat can change budgets and holds with the escrow actions below.">Budgets</Help></h1>
          <p className="mt-1 text-sm text-ink-soft">
            Check budgets, holds, workspace pools, and settlement limits for this pod.
            The pod checks every spend and shows its answer.
          </p>
        </div>
        <Help text="Read escrow status again from the pod. It changes no budget or hold.">
          <button
            type="button"
            data-testid="budget-refresh"
            onClick={() => setAttempt((n) => n + 1)}
            disabled={state.s === "loading"}
            className="rounded border border-line px-2 py-1 text-xs hover:bg-ink/5 disabled:opacity-50"
          >
            {state.s === "loading" ? "Refreshing…" : "Refresh"}
          </button>
        </Help>
      </div>

      {state.s === "loading" ? (
        <div className="mt-4">
          <PanelSkeleton rows={4} />
        </div>
      ) : null}
      {state.s === "down" ? (
        <div className="mt-4">
          <Refusal error={state.error} onRetry={() => setAttempt((n) => n + 1)} />
        </div>
      ) : null}
      {state.s === "ok" ? <BudgetOverview data={state.data} /> : null}
      {!hasStatus && toolsQ.isSuccess ? (
        <p className="mt-4 rounded-md border border-line bg-surface px-3 py-2 text-xs text-ink-soft">
          This pod does not offer a budget status read. The action panels below still
          show what it offers.
        </p>
      ) : null}

      <EscrowActions caps={caps} onChanged={() => setAttempt((n) => n + 1)} />

      {moreCaps.length > 0 ? (
        <details className="mt-6 rounded-lg border border-line bg-surface p-4" data-testid="budget-actions">
          <summary className="cursor-pointer text-sm font-semibold">
            <Help text="Extra escrow or budget tools the pod lists that are not in the guided action panel. Each row shows whether the action reads or changes a budget or hold.">
              More budget actions
            </Help>
          </summary>
          <p className="mt-2 text-xs text-ink-soft">
            {changes > 0
              ? `${changes} of these actions change a budget or hold. The pod checks each one and shows its answer.`
              : "These actions only read budget details."}
          </p>
          <p className="mt-1 text-xs text-ink-soft">
            Open an action, enter its values, and run it. If the pod says no, its code
            and message appear here.
          </p>
          {moreCaps.map((cap) => (
            <ToolCall
              key={cap.name}
              name={cap.name}
              description={
                writeHint.test(cap.name)
                  ? `${cap.description ?? ""} (Changes a budget or hold. Check it first.)`.trim()
                  : cap.description
              }
            />
          ))}
        </details>
      ) : null}
    </div>
  );
}
