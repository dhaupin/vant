import { useEffect, useState, type ReactNode } from "react";
import { ApiError, exec } from "../../api";
import { AppLink } from "../../frame/AppLink";
import { Refusal } from "../../frame/Refusal";
import {
  NotConnected,
  useDoorOpen,
  useOperatorSeat,
  useToolsQuery,
  toolsByPrefix,
} from "../../frame/conn";
import { EmptyState, PanelSkeleton } from "../../frame/ui";
import { Help } from "../../frame/Tooltip";
import { EscrowActions } from "./escrow-actions";

/**
 * Module: settlements (catalog #27, route /settlements; prd-web.md 4.3).
 *
 * Read-only view of the pod's settlement records and escrow ledger:
 *   settlements_list -> local settlement claims + aggregate counts
 *   escrow_status    -> budgets, holds, approvals, quotas, workspace pools, daily window
 *
 * The read side renders only what the pod answers, with no invented rows or
 * counts. Operator-only escrow forms call the real escrow_* tools.
 */

const TOOLS = {
  escrow: "escrow_status",
  settlements: "settlements_list",
} as const;

const INTRO =
  "See settlement records and the escrow ledger: budgets, holds, approvals, quotas, and workspace pools. An operator seat can use the guided escrow actions below.";

export type LoadState<T> =
  | { s: "loading" }
  | { s: "ok"; data: T; raw: unknown }
  | { s: "down"; message: string; status?: number };

export interface SettlementStatus {
  count: number | null;
  ownerClaims: number | null;
  partnerPaid: number | null;
  pending: number | null;
  raw: Record<string, unknown>;
}

export interface SettlementRecord {
  id: string;
  role: string | null;
  status: string | null;
  kind: string | null;
  listingId: string | null;
  buyer: string | null;
  seller: string | null;
  node: string | null;
  topic: string | null;
  memo: string | null;
  price: number | string | null;
  settledAt: number | null;
  anchors: string[];
  raw: Record<string, unknown>;
}

export interface SettlementList {
  settlements: SettlementRecord[];
  status: SettlementStatus | null;
  raw: unknown;
}

export interface EscrowLedger {
  budgets: Record<string, Record<string, unknown>>;
  holds: Record<string, Record<string, unknown>>;
  approvals: Record<string, Record<string, unknown>>;
  quotas: Record<string, Record<string, unknown>>;
  workspacePools: Array<Record<string, unknown>>;
  daily: Record<string, unknown> | null;
  raw: unknown;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function unwrap(raw: unknown): unknown {
  let value = raw;
  for (let i = 0; i < 2; i += 1) {
    if (!isRecord(value) || !("result" in value)) break;
    value = value.result;
  }
  return value;
}

function text(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function numberOrNull(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function recordMap(value: unknown): Record<string, Record<string, unknown>> | null {
  if (!isRecord(value)) return null;
  const out: Record<string, Record<string, unknown>> = {};
  for (const [key, row] of Object.entries(value)) {
    if (isRecord(row)) out[key] = row;
  }
  return out;
}

function pretty(raw: unknown): string {
  try {
    const out = JSON.stringify(raw, null, 2);
    return out === undefined ? String(raw) : out;
  } catch {
    return String(raw);
  }
}

function answerError(raw: unknown): string | null {
  if (!isRecord(raw)) return null;
  return text(raw.error);
}

function errorMessage(error: unknown): string {
  if (error instanceof ApiError) return error.message;
  if (error instanceof Error) return error.message;
  return String(error);
}

const ANCHOR_KEYS = ["citation", "citations", "anchor", "anchors", "commit", "txHash", "ref"] as const;

/** Collect citation anchors the row actually carries; never invent one. */
export function settlementAnchors(row: Record<string, unknown>): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  const add = (value: string | null) => {
    if (!value || seen.has(value)) return;
    seen.add(value);
    out.push(value);
  };
  for (const key of ANCHOR_KEYS) {
    const value = row[key];
    if (typeof value === "string") {
      add(text(value));
    } else if (Array.isArray(value)) {
      for (const item of value) {
        if (typeof item === "string") add(text(item));
        else if (isRecord(item)) {
          add(
            text(item.url) ??
              text(item.ref) ??
              text(item.id) ??
              text(item.hash) ??
              text(item.commit),
          );
        }
      }
    } else if (isRecord(value)) {
      add(text(value.url) ?? text(value.ref) ?? text(value.id) ?? text(value.hash));
    }
  }
  return out;
}

export function parseSettlementStatus(raw: unknown): SettlementStatus | null {
  if (!isRecord(raw)) return null;
  return {
    count: numberOrNull(raw.count) ?? numberOrNull(raw.total),
    ownerClaims: numberOrNull(raw.ownerClaims),
    partnerPaid: numberOrNull(raw.partnerPaid),
    pending: numberOrNull(raw.pending),
    raw,
  };
}

/**
 * Normalize the pod's settlement answer. Accepts a bare array or
 * `{ settlements, status? }` (wrapped or unwrapped). Malformed rows are
 * dropped instead of invented.
 */
export function parseSettlementsList(raw: unknown): SettlementList | null {
  const value = unwrap(raw);
  const rows: unknown[] | null = Array.isArray(value)
    ? value
    : isRecord(value) && Array.isArray(value.settlements)
      ? value.settlements
      : null;
  if (!rows) return null;

  const settlements: SettlementRecord[] = [];
  const seen = new Set<string>();
  for (const row of rows) {
    if (!isRecord(row)) continue;
    const id = text(row.id) ?? text(row.settlementId);
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const rawPrice = row.price;
    const price =
      typeof rawPrice === "number" && Number.isFinite(rawPrice)
        ? rawPrice
        : text(rawPrice);
    settlements.push({
      id,
      role: text(row.role),
      status: text(row.status),
      kind: text(row.kind),
      listingId: text(row.listingId),
      buyer: text(row.buyer),
      seller: text(row.seller),
      node: text(row.node),
      topic: text(row.topic),
      memo: text(row.memo),
      price,
      settledAt: numberOrNull(row.settledAt),
      anchors: settlementAnchors(row),
      raw: row,
    });
  }

  const status = isRecord(value) && isRecord(value.status)
    ? parseSettlementStatus(value.status)
    : null;
  return { settlements, status, raw };
}

/** Read the real escrow_status answer; refuse malformed map fields. */
export function parseEscrowLedger(raw: unknown): EscrowLedger | null {
  const value = unwrap(raw);
  if (!isRecord(value)) return null;
  const budgets = recordMap(value.budgets);
  const holds = recordMap(value.holds);
  const approvals = recordMap(value.approvals);
  const quotas = recordMap(value.quotas);
  if (value.budgets !== undefined && !budgets) return null;
  if (value.holds !== undefined && !holds) return null;
  if (value.approvals !== undefined && !approvals) return null;
  if (value.quotas !== undefined && !quotas) return null;
  if (value.workspacePools !== undefined && !Array.isArray(value.workspacePools)) return null;
  if (value.daily !== undefined && value.daily !== null && !isRecord(value.daily)) return null;
  return {
    budgets: budgets ?? {},
    holds: holds ?? {},
    approvals: approvals ?? {},
    quotas: quotas ?? {},
    workspacePools: Array.isArray(value.workspacePools)
      ? value.workspacePools.filter(isRecord)
      : [],
    daily: isRecord(value.daily) ? value.daily : null,
    raw: value,
  };
}

export function formatAmount(value: unknown): string {
  if (typeof value === "number" && Number.isFinite(value)) {
    return value.toLocaleString("en-US");
  }
  const str = text(value);
  return str ?? "not reported";
}

export function formatTime(value: unknown): string {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
    return "not reported";
  }
  try {
    return new Date(value).toLocaleString();
  } catch {
    return "not reported";
  }
}

export function formatRole(role: string | null): string {
  if (role === "owner-claim") return "Owner claim";
  if (role === "partner-paid") return "Partner paid";
  return role ?? "not reported";
}

export function budgetLabel(key: string): string {
  if (!key.startsWith("ws:")) return key;
  const rest = key.slice(3);
  const orgAt = rest.indexOf("::org");
  if (orgAt !== -1) return `${rest.slice(0, orgAt)} workspace pool`;
  const sep = rest.indexOf(":");
  if (sep === -1) return key;
  return `${rest.slice(sep + 1)} in ${rest.slice(0, sep)}`;
}

export function holdOwner(hold: Record<string, unknown>): string {
  const condition = isRecord(hold.condition) ? hold.condition : {};
  const owner = condition.agent ?? condition.owner ?? hold.agent;
  return text(owner) ?? "unknown owner";
}

export function holdAmount(hold: Record<string, unknown>): string {
  const condition = isRecord(hold.condition) ? hold.condition : {};
  if (condition.amount === undefined) return "condition hold";
  return formatAmount(condition.amount);
}

export function holdStatus(hold: Record<string, unknown>, now = Date.now()): string {
  if (typeof hold.timeout !== "number" || !Number.isFinite(hold.timeout)) return "Active";
  return now >= hold.timeout ? "Expired" : "Active";
}

export function dailySummary(daily: Record<string, unknown> | null): { value: string; detail: string } {
  if (!daily) return { value: "Not reported", detail: "The pod did not return a daily window." };
  if (daily.refused === true) {
    return {
      value: "Not measured",
      detail: text(daily.message) ?? text(daily.reason) ?? "The pod cannot measure the daily window right now.",
    };
  }
  const spent = formatAmount(daily.spent);
  const cap = numberOrNull(daily.cap);
  if (daily.enforced === true && cap !== null) {
    return { value: `${spent} / ${formatAmount(cap)}`, detail: "Spent today / daily cap" };
  }
  return { value: spent, detail: "Spent today. No daily cap is set." };
}

/** Settle one door call into a readable state; refusals stay visible. */
export function settleAnswer<T>(
  result: PromiseSettledResult<unknown>,
  parse: (raw: unknown) => T | null,
): LoadState<T> {
  if (result.status === "rejected") {
    const reason = result.reason;
    const status = reason instanceof ApiError ? reason.status : undefined;
    return { s: "down", message: errorMessage(reason), ...(status ? { status } : {}) };
  }
  const returnedError = answerError(result.value);
  if (returnedError) return { s: "down", message: returnedError };
  const data = parse(result.value);
  if (!data) {
    return { s: "down", message: "The pod sent an answer this page could not read." };
  }
  return { s: "ok", data, raw: result.value };
}

function SummaryCard({ label, value, detail, help }: { label: string; value: string; detail: string; help?: string }) {
  const title = help ? <Help text={help}>{label}</Help> : label;
  return (
    <div className="rounded-lg border border-line bg-paper p-3">
      <p className="text-[10px] font-semibold uppercase tracking-wider text-ink-soft">{title}</p>
      <p className="mt-1 text-lg font-semibold tabular-nums">{value}</p>
      <p className="mt-1 text-xs text-ink-soft">{detail}</p>
    </div>
  );
}

function countValue(value: number | null): string {
  return value === null ? "Not reported" : String(value);
}

export function SettlementSummary({ status }: { status: SettlementStatus | null }) {
  return (
    <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4" data-testid="settlement-summary">
      <SummaryCard
        label="Total records"
        value={countValue(status?.count ?? null)}
        detail="Settlement records this pod holds."
        help="Count of local settlement records the pod reports, or not reported when the pod omits it."
      />
      <SummaryCard
        label="Owner claims"
        value={countValue(status?.ownerClaims ?? null)}
        detail="Records where this node is the listing owner."
        help="Count of settlement records where this node is the listing owner. Not reported means the pod did not send a count."
      />
      <SummaryCard
        label="Partner paid"
        value={countValue(status?.partnerPaid ?? null)}
        detail="Records where this node was the settling buyer."
        help="Count of settlement records where this node was the settling buyer. Not reported means the pod did not send a count."
      />
      <SummaryCard
        label="Pending"
        value={countValue(status?.pending ?? null)}
        detail="Invoices still waiting for a reply."
        help="Count of settlement invoices still waiting for a reply. Not reported means the pod did not send a count."
      />
    </div>
  );
}

function DetailRow({ label, value }: { label: string; value: string }) {
  return (
    <p className="break-words">
      <span className="text-ink-soft">{label}: </span>
      {value}
    </p>
  );
}

export function SettlementHistory({ records }: { records: SettlementRecord[] }) {
  if (records.length === 0) {
    return (
      <EmptyState
        title="No settlement records yet"
        detail={
          <p className="mt-1 text-ink-soft">
            Records appear here after a trade settles on this pod. This history
            stays read-only; escrow actions are below.
          </p>
        }
      />
    );
  }
  return (
    <ul className="mt-2 space-y-3" data-testid="settlement-records">
      {records.map((record) => (
        <li key={record.id} className="min-w-0 rounded-lg border border-line bg-paper p-3 text-sm">
          <div className="flex flex-wrap items-baseline justify-between gap-2">
            <p className="break-all font-mono text-xs font-medium">{record.id}</p>
            <p className="text-xs text-ink-soft">
              {formatRole(record.role)}
              {record.status ? ` · ${record.status}` : ""}
            </p>
          </div>
          <div className="mt-2 space-y-1 text-xs">
            <div className="grid gap-1 sm:grid-cols-2">
              <DetailRow
                label="Price"
                value={record.price === null ? "not reported" : formatAmount(record.price)}
              />
              <DetailRow label="Settled" value={formatTime(record.settledAt)} />
              <DetailRow label="Listing" value={record.listingId ?? "not reported"} />
              <DetailRow label="Node" value={record.node ?? "not reported"} />
              <DetailRow label="Buyer" value={record.buyer ?? "not reported"} />
              <DetailRow label="Seller" value={record.seller ?? "not reported"} />
            </div>
            {record.kind ? <DetailRow label="Kind" value={record.kind} /> : null}
            {record.topic ? <DetailRow label="Topic" value={record.topic} /> : null}
            {record.memo ? <DetailRow label="Memo" value={record.memo} /> : null}
            {record.anchors.length > 0 ? (
              <div>
                <p className="text-ink-soft">Anchors:</p>
                <ul className="mt-1 list-disc space-y-0.5 pl-4 font-mono text-[10px]">
                  {record.anchors.map((anchor) => (
                    <li key={anchor} className="break-all">
                      {anchor}
                    </li>
                  ))}
                </ul>
              </div>
            ) : null}
          </div>
          <details className="mt-2 text-[10px] text-ink-soft">
            <summary className="cursor-pointer">Raw record</summary>
            <pre className="mt-1 overflow-x-auto whitespace-pre-wrap break-words rounded bg-surface p-2 font-mono text-[10px]">
              {pretty(record.raw)}
            </pre>
          </details>
        </li>
      ))}
    </ul>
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
    <td className={`border-b border-line/60 px-2 py-1.5 align-top ${mono ? "break-all font-mono text-[10px]" : ""}`}>
      {children}
    </td>
  );
}

export function EscrowLedgerView({ data }: { data: EscrowLedger }) {
  const budgetRows = Object.entries(data.budgets);
  const holdRows = Object.entries(data.holds);
  const poolRows = data.workspacePools;
  const approvalRows = Object.entries(data.approvals);
  const quotaRows = Object.entries(data.quotas);
  const daily = dailySummary(data.daily);

  return (
    <div data-testid="escrow-ledger">
      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
                <SummaryCard
          label="Budgets"
          value={String(budgetRows.length)}
          detail="Escrow budget rows the pod reports."
          help="Number of escrow budget rows the pod returned. Open the Escrow budgets table for spent, limit, and available amounts."
        />
        <SummaryCard
          label="Holds"
          value={String(holdRows.length)}
          detail="Reservations that have not been released."
          help="Number of escrow holds the pod returned. Holds reserve budget until they are released or expire."
        />
        <SummaryCard
          label="Workspace pools"
          value={String(poolRows.length)}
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

      <section className="mt-5" data-testid="escrow-budgets">
        <h3 className="text-sm font-semibold">
          <Help text="Each row is an escrow budget with the spent amount, its limit, and the remaining available amount as the pod reports them.">
            Escrow budgets
          </Help>
        </h3>
        {budgetRows.length === 0 ? (
          <p className="mt-1 text-xs text-ink-soft">No escrow budgets yet.</p>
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

      <section className="mt-5" data-testid="escrow-holds">
        <h3 className="text-sm font-semibold">
          <Help text="Each hold reserves budget for an owner until it is released or its timeout passes. Expires shows the timeout time or not reported when the hold has none.">
            Holds
          </Help>
        </h3>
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

      <section className="mt-5" data-testid="escrow-workspace-pools">
        <h3 className="text-sm font-semibold">
          <Help text="Each row is a shared budget pool for one workspace, with spent, limit, and available amounts as the pod reports them.">
            Workspace pools
          </Help>
        </h3>
        {poolRows.length === 0 ? (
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
              {poolRows.map((pool, index) => (
                <tr key={`${text(pool.workspace) ?? "workspace"}-${index}`}>
                  <Td mono>{text(pool.workspace) ?? "unknown workspace"}</Td>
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
        <section className="mt-5" data-testid="escrow-approvals">
          <h3 className="text-sm font-semibold">
            <Help text="Approvals are escrow requests waiting for a decision or already approved. Waiting means the pod has not approved the request yet.">
              Approvals
            </Help>
          </h3>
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
                  <Td>{text(approval.operation) ?? "not reported"}</Td>
                  <Td>{approval.approved === true ? "Approved" : "Waiting"}</Td>
                  <Td>{formatTime(approval.createdAt)}</Td>
                </tr>
              ))}
            </tbody>
          </Table>
        </section>
      ) : null}

      {quotaRows.length > 0 ? (
        <section className="mt-5" data-testid="escrow-quotas">
          <h3 className="text-sm font-semibold">
            <Help text="Quotas show how much of a limit has been used in the current window, with the window start time when the pod reports it.">
              Quotas
            </Help>
          </h3>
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
    </div>
  );
}

function Panel({
  title,
  description,
  help,
  available,
  absentText,
  state,
  onRetry,
  children,
}: {
  title: string;
  description: string;
  help?: string;
  available: boolean;
  absentText: string;
  state: LoadState<unknown>;
  onRetry?: () => void;
  children: (state: Extract<LoadState<unknown>, { s: "ok" }>) => ReactNode;
}) {
  return (
    <section className="min-w-0 rounded-lg border border-line bg-surface p-4">
      <h2 className="text-sm font-semibold">{help ? <Help text={help}>{title}</Help> : title}</h2>
      <p className="mt-1 text-xs text-ink-soft">{description}</p>
      <div className="mt-3">
        {!available ? (
          <p className="text-sm text-ink-soft">{absentText}</p>
        ) : state.s === "loading" ? (
          <PanelSkeleton rows={2} />
        ) : state.s === "down" ? (
          <Refusal
            error={{ message: state.message, ...(state.status ? { status: state.status } : {}) }}
            {...(onRetry ? { onRetry } : {})}
          />
        ) : (
          children(state)
        )}
      </div>
      {available && state.s === "ok" ? (
        <details className="mt-3 text-[10px] text-ink-soft">
          <summary className="cursor-pointer">Raw answer</summary>
          <pre className="mt-1 overflow-x-auto whitespace-pre-wrap break-words rounded bg-paper p-2 font-mono text-[10px]">
            {pretty(state.raw)}
          </pre>
        </details>
      ) : null}
    </section>
  );
}

/** Pure rendering of the two read states; exported for direct page tests. */
export function SettlementsResults({
  escrow,
  settlements,
  hasEscrow,
  hasSettlements,
  onRetry,
}: {
  escrow: LoadState<EscrowLedger>;
  settlements: LoadState<SettlementList>;
  hasEscrow: boolean;
  hasSettlements: boolean;
  onRetry?: () => void;
}) {
  return (
    <div className="mt-4 grid gap-4">
      <Panel
        title="Settlement summary"
        description="Counts the pod reports for its local settlement claims."
        help="Headline counts from the pod's settlement status. Each card explains its count; not reported means the pod omitted that value."
        available={hasSettlements}
        absentText="This pod does not offer settlement records."
        state={settlements}
        {...(onRetry ? { onRetry } : {})}
      >
        {(state) => {
          const data = state.data as SettlementList;
          return <SettlementSummary status={data.status} />;
        }}
      </Panel>

      <Panel
        title="Settlement history"
        description="Local settlement claims, newest first. Anchors appear only when the record carries one."
        help="Each card is one local settlement claim the pod holds, with its role, status, price, parties, and any citation anchor the record carries."
        available={hasSettlements}
        absentText="This pod does not offer settlement records."
        state={settlements}
        {...(onRetry ? { onRetry } : {})}
      >
        {(state) => {
          const data = state.data as SettlementList;
          return <SettlementHistory records={data.settlements} />;
        }}
      </Panel>

      <Panel
        title="Escrow ledger"
        description="Budgets, holds, approvals, quotas, workspace pools, and the daily spend window from the pod."
        help="The escrow_status answer from the pod: budgets, holds, approvals, quotas, workspace pools, and today's spend window."
        available={hasEscrow}
        absentText="This pod does not offer escrow status."
        state={escrow}
        {...(onRetry ? { onRetry } : {})}
      >
        {(state) => <EscrowLedgerView data={state.data as EscrowLedger} />}
      </Panel>
    </div>
  );
}

function SettlementsBody({
  hasEscrow,
  hasSettlements,
  escrowCaps,
}: {
  hasEscrow: boolean;
  hasSettlements: boolean;
  escrowCaps: Array<{ name: string; description?: string; allowed?: boolean }>;
}) {
  const [attempt, setAttempt] = useState(0);
  const [escrow, setEscrow] = useState<LoadState<EscrowLedger>>({ s: "loading" });
  const [settlements, setSettlements] = useState<LoadState<SettlementList>>({ s: "loading" });

  useEffect(() => {
    if (!hasEscrow && !hasSettlements) return;
    let alive = true;
    setEscrow({ s: "loading" });
    setSettlements({ s: "loading" });
    Promise.allSettled([
      hasEscrow ? exec(TOOLS.escrow, {}) : Promise.resolve(null),
      hasSettlements ? exec(TOOLS.settlements, {}) : Promise.resolve(null),
    ]).then(([escrowResult, settlementsResult]) => {
      if (!alive) return;
      if (hasEscrow) setEscrow(settleAnswer(escrowResult, parseEscrowLedger));
      if (hasSettlements) setSettlements(settleAnswer(settlementsResult, parseSettlementsList));
    });
    return () => {
      alive = false;
    };
  }, [attempt, hasEscrow, hasSettlements]);

  const loading =
    (hasEscrow && escrow.s === "loading") ||
    (hasSettlements && settlements.s === "loading");

  return (
    <>
      <div className="mt-4 flex flex-wrap items-start justify-between gap-3">
        <p className="text-xs text-ink-soft">
          Related: <AppLink to="/budgets">Budgets</AppLink> ·{" "}
          <AppLink to="/market">Market</AppLink> · <AppLink to="/nodes">Nodes</AppLink>
        </p>
        {hasEscrow || hasSettlements ? (
          <Help text="Read settlement records and the escrow ledger again from the pod. It changes nothing.">
            <button
              type="button"
              onClick={() => setAttempt((n) => n + 1)}
              disabled={loading}
              className="rounded border border-line px-2 py-1 text-xs hover:bg-ink/5 disabled:opacity-50"
            >
              {loading ? "Refreshing…" : "Refresh"}
            </button>
          </Help>
        ) : null}
      </div>

      <SettlementsResults
        escrow={escrow}
        settlements={settlements}
        hasEscrow={hasEscrow}
        hasSettlements={hasSettlements}
        onRetry={() => setAttempt((n) => n + 1)}
      />

      <EscrowActions caps={escrowCaps} onChanged={() => setAttempt((n) => n + 1)} />

      <p className="mt-4 text-xs text-ink-soft">
        Settlement history stays read-only. The pod host keeps settlement actions
        and any escrow action that is not offered above.
      </p>
    </>
  );
}

export default function SettlementsModule() {
  const open = useDoorOpen();
  const operatorSeat = useOperatorSeat();
  const toolsQ = useToolsQuery();

  if (!open) {
    return (
      <div>
        <h1 className="text-lg font-semibold"><Help text="Settlements shows the pod's local settlement claims and escrow ledger. The read panels never invent rows; an operator seat can use the shared escrow actions below to change budgets, holds, or workspace pools.">Settlements</Help></h1>
        <p className="mt-1 text-sm text-ink-soft">{INTRO}</p>
        <div className="mt-4">
          <NotConnected why="No account is signed in yet. Sign in to see settlements." />
        </div>
      </div>
    );
  }

  if (!operatorSeat) {
    return (
      <div>
        <h1 className="text-lg font-semibold"><Help text="Settlements shows the pod's local settlement claims and escrow ledger. The read panels never invent rows; an operator seat can use the shared escrow actions below to change budgets, holds, or workspace pools.">Settlements</Help></h1>
        <p className="mt-1 text-sm text-ink-soft">{INTRO}</p>
        <div className="mt-4 rounded-lg border border-line bg-surface p-4 text-sm">
          <p className="font-medium">Settlements need admin access</p>
          <p className="mt-1 text-ink-soft">
            Your current seat cannot view settlement records or the escrow
            ledger. Sign in with an admin account and bind an operator seat in
            Settings to view them.
          </p>
        </div>
      </div>
    );
  }

  if (toolsQ.isError) {
    const error = toolsQ.error as ApiError;
    return (
      <div>
        <h1 className="text-lg font-semibold"><Help text="Settlements shows the pod's local settlement claims and escrow ledger. The read panels never invent rows; an operator seat can use the shared escrow actions below to change budgets, holds, or workspace pools.">Settlements</Help></h1>
        <p className="mt-1 text-sm text-ink-soft">{INTRO}</p>
        <div className="mt-4">
          {error.kind === "network" ? (
            <NotConnected why="The pod is not reachable, so settlements cannot be shown." />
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
        <h1 className="text-lg font-semibold"><Help text="Settlements shows the pod's local settlement claims and escrow ledger. The read panels never invent rows; an operator seat can use the shared escrow actions below to change budgets, holds, or workspace pools.">Settlements</Help></h1>
        <p className="mt-1 text-sm text-ink-soft">{INTRO}</p>
        <div className="mt-4">
          <PanelSkeleton rows={3} />
        </div>
      </div>
    );
  }

  const escrowCaps = toolsByPrefix(toolsQ.data, "escrow_").filter((cap) => cap.allowed !== false);
  const hasEscrow = escrowCaps.some((cap) => cap.name === TOOLS.escrow);
  const hasSettlements = toolsByPrefix(toolsQ.data, "settlements_")
    .filter((cap) => cap.allowed !== false)
    .some((cap) => cap.name === TOOLS.settlements);

  return (
    <div>
      <h1 className="text-lg font-semibold"><Help text="Settlements shows the pod's local settlement claims and escrow ledger. The read panels never invent rows; an operator seat can use the shared escrow actions below to change budgets, holds, or workspace pools.">Settlements</Help></h1>
      <p className="mt-1 text-sm text-ink-soft">{INTRO}</p>
      <div className="mt-4 text-[10px] text-ink-soft">
        <details>
          <summary className="cursor-pointer">Where this data comes from</summary>
          <p className="mt-1 break-words font-mono">
            {TOOLS.settlements}, {TOOLS.escrow}
          </p>
          <p className="mt-1">
            The pod holds the settlement records and escrow ledger. The read
            sections show what it reports; the escrow forms below are separate
            operator actions.
          </p>
        </details>
      </div>
      <SettlementsBody
        hasEscrow={hasEscrow}
        hasSettlements={hasSettlements}
        escrowCaps={escrowCaps}
      />
    </div>
  );
}
