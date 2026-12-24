import { useState } from "react";
import { exec } from "../../api";
import { useOperatorSeat } from "../../frame/conn";
import { actionErrorText, actionResult, type ActionResult } from "../../lib/action-result";
import { Help } from "../../frame/Tooltip";
import { FieldLabel } from "../../frame/FieldLabel";

/**
 * Shared operator-only escrow controls for /budgets and /settlements.
 *
 * Args follow the real lib/mcp.js escrow_* schemas:
 *   escrow_create                    { org, budget? }
 *   escrow_canSpend                  { org, amount? }
 *   escrow_hold                      { holdId, condition? }
 *   escrow_release                   { holdId }
 *   escrow_status                    { org? }
 *   escrow_setWorkspaceBudget        { workspaceId, amount, adminId? }
 *   escrow_getWorkspacePool          { workspaceId }
 *   escrow_listWorkspacePools        {}
 *   escrow_setWorkspaceMemberLimit   { workspaceId, agentId, limit, adminId? }
 *   escrow_workspaceCanSpend         { workspaceId, agentId, amount? }
 *   escrow_workspaceRecordSpend      { workspaceId, agentId, amount }
 */

export type EscrowAction =
  | "create"
  | "canSpend"
  | "hold"
  | "release"
  | "status"
  | "setWorkspaceBudget"
  | "getWorkspacePool"
  | "listWorkspacePools"
  | "setWorkspaceMemberLimit"
  | "workspaceCanSpend"
  | "workspaceRecordSpend";

export interface EscrowActionFields {
  org?: string;
  budget?: string;
  amount?: string;
  holdId?: string;
  conditionText?: string;
  workspaceId?: string;
  agentId?: string;
  limit?: string;
  adminId?: string;
}

export const ESCROW_ACTIONS: ReadonlyArray<{
  action: EscrowAction;
  tool: string;
  label: string;
  confirm: boolean;
}> = [
  { action: "status", tool: "escrow_status", label: "Read escrow status", confirm: false },
  { action: "canSpend", tool: "escrow_canSpend", label: "Check if a budget can spend", confirm: false },
  { action: "getWorkspacePool", tool: "escrow_getWorkspacePool", label: "Read a workspace pool", confirm: false },
  { action: "listWorkspacePools", tool: "escrow_listWorkspacePools", label: "List workspace pools", confirm: false },
  {
    action: "workspaceCanSpend",
    tool: "escrow_workspaceCanSpend",
    label: "Check a workspace member spend",
    confirm: false,
  },
  { action: "create", tool: "escrow_create", label: "Create a budget", confirm: true },
  { action: "hold", tool: "escrow_hold", label: "Place a hold", confirm: true },
  { action: "release", tool: "escrow_release", label: "Release a hold", confirm: true },
  {
    action: "setWorkspaceBudget",
    tool: "escrow_setWorkspaceBudget",
    label: "Set a workspace pool budget",
    confirm: true,
  },
  {
    action: "setWorkspaceMemberLimit",
    tool: "escrow_setWorkspaceMemberLimit",
    label: "Cap a workspace member limit",
    confirm: true,
  },
  {
    action: "workspaceRecordSpend",
    tool: "escrow_workspaceRecordSpend",
    label: "Record a workspace spend",
    confirm: true,
  },
];

export type EscrowActionBuild =
  | { ok: true; action: EscrowAction; tool: string; args: Record<string, unknown> }
  | { ok: false; error: string };

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function clean(value?: string): string {
  return (value ?? "").trim();
}

function numberField(
  raw: string | undefined,
  label: string,
  required: boolean,
  positive = false,
): { ok: true; value?: number } | { ok: false; error: string } {
  const value = clean(raw);
  if (!value) return required ? { ok: false, error: `Enter ${label}.` } : { ok: true };
  const number = Number(value);
  if (!Number.isFinite(number)) return { ok: false, error: `${label} must be a number.` };
  if (positive ? number <= 0 : number < 0) {
    return {
      ok: false,
      error: positive ? `${label} must be greater than zero.` : `${label} cannot be negative.`,
    };
  }
  return { ok: true, value: number };
}

function conditionField(raw?: string): { ok: true; value?: Record<string, unknown> } | { ok: false; error: string } {
  const value = clean(raw);
  if (!value) return { ok: true };
  try {
    const parsed: unknown = JSON.parse(value);
    if (!isRecord(parsed)) return { ok: false, error: "Condition must be a JSON object." };
    return { ok: true, value: parsed };
  } catch {
    return { ok: false, error: "Condition is not valid JSON." };
  }
}

/** Build exact arguments for one of the eleven escrow tools. */
export function buildEscrowAction(action: EscrowAction, fields: EscrowActionFields): EscrowActionBuild {
  const tool = ESCROW_ACTIONS.find((item) => item.action === action)?.tool ?? "";
  if (action === "status") {
    const org = clean(fields.org);
    return { ok: true, action, tool, args: org ? { org } : {} };
  }
  if (action === "canSpend") {
    const org = clean(fields.org);
    if (!org) return { ok: false, error: "Enter an org or agent ID." };
    const amount = numberField(fields.amount, "Amount", false);
    if (!amount.ok) return amount;
    return {
      ok: true,
      action,
      tool,
      args: { org, ...(amount.value !== undefined ? { amount: amount.value } : {}) },
    };
  }
  if (action === "create") {
    const org = clean(fields.org);
    if (!org) return { ok: false, error: "Enter an org or agent ID." };
    const budget = numberField(fields.budget, "Budget", false);
    if (!budget.ok) return budget;
    return {
      ok: true,
      action,
      tool,
      args: { org, ...(budget.value !== undefined ? { budget: budget.value } : {}) },
    };
  }
  if (action === "hold") {
    const holdId = clean(fields.holdId);
    if (!holdId) return { ok: false, error: "Enter a hold ID." };
    const condition = conditionField(fields.conditionText);
    if (!condition.ok) return condition;
    return {
      ok: true,
      action,
      tool,
      args: { holdId, ...(condition.value !== undefined ? { condition: condition.value } : {}) },
    };
  }
  if (action === "release") {
    const holdId = clean(fields.holdId);
    if (!holdId) return { ok: false, error: "Enter a hold ID." };
    return { ok: true, action, tool, args: { holdId } };
  }
  if (action === "getWorkspacePool") {
    const workspaceId = clean(fields.workspaceId);
    if (!workspaceId) return { ok: false, error: "Enter a workspace ID." };
    return { ok: true, action, tool, args: { workspaceId } };
  }
  if (action === "listWorkspacePools") {
    return { ok: true, action, tool, args: {} };
  }
  if (action === "setWorkspaceBudget") {
    const workspaceId = clean(fields.workspaceId);
    if (!workspaceId) return { ok: false, error: "Enter a workspace ID." };
    const amount = numberField(fields.amount, "Amount", true);
    if (!amount.ok) return amount;
    const adminId = clean(fields.adminId);
    return {
      ok: true,
      action,
      tool,
      args: {
        workspaceId,
        amount: amount.value,
        ...(adminId ? { adminId } : {}),
      },
    };
  }
  if (action === "setWorkspaceMemberLimit") {
    const workspaceId = clean(fields.workspaceId);
    if (!workspaceId) return { ok: false, error: "Enter a workspace ID." };
    const agentId = clean(fields.agentId);
    if (!agentId) return { ok: false, error: "Enter an agent ID." };
    const limit = numberField(fields.limit, "Limit", true);
    if (!limit.ok) return limit;
    const adminId = clean(fields.adminId);
    return {
      ok: true,
      action,
      tool,
      args: {
        workspaceId,
        agentId,
        limit: limit.value,
        ...(adminId ? { adminId } : {}),
      },
    };
  }
  if (action === "workspaceCanSpend") {
    const workspaceId = clean(fields.workspaceId);
    if (!workspaceId) return { ok: false, error: "Enter a workspace ID." };
    const agentId = clean(fields.agentId);
    if (!agentId) return { ok: false, error: "Enter an agent ID." };
    const amount = numberField(fields.amount, "Amount", false);
    if (!amount.ok) return amount;
    return {
      ok: true,
      action,
      tool,
      args: {
        workspaceId,
        agentId,
        ...(amount.value !== undefined ? { amount: amount.value } : {}),
      },
    };
  }
  if (action === "workspaceRecordSpend") {
    const workspaceId = clean(fields.workspaceId);
    if (!workspaceId) return { ok: false, error: "Enter a workspace ID." };
    const agentId = clean(fields.agentId);
    if (!agentId) return { ok: false, error: "Enter an agent ID." };
    const amount = numberField(fields.amount, "Amount", true, true);
    if (!amount.ok) return amount;
    return {
      ok: true,
      action,
      tool,
      args: { workspaceId, agentId, amount: amount.value },
    };
  }
  return { ok: false, error: "Choose an escrow action." };
}

const EMPTY_TEXT: Record<EscrowAction, string> = {
  create: "Budget created. The pod returned no budget details.",
  canSpend: "The pod returned no spend verdict.",
  hold: "Hold placed. The pod returned no hold details.",
  release: "Hold released. The pod returned no details.",
  status: "The pod returned no escrow status.",
  setWorkspaceBudget: "Workspace pool budget set. The pod returned no pool details.",
  getWorkspacePool: "The pod returned no workspace pool details.",
  listWorkspacePools: "The pod returned no workspace pools.",
  setWorkspaceMemberLimit: "Workspace member limit set. The pod returned no member details.",
  workspaceCanSpend: "The pod returned no spend verdict.",
  workspaceRecordSpend: "Workspace spend recorded. The pod returned no details.",
};

const FALSE_FIELDS: Partial<Record<EscrowAction, string[]>> = {
  hold: ["held"],
  release: ["released"],
  workspaceRecordSpend: ["recorded"],
};

/** Call one escrow tool through the shared action-result rule. */
export async function runEscrowAction(action: EscrowAction, fields: EscrowActionFields): Promise<ActionResult> {
  const built = buildEscrowAction(action, fields);
  if (!built.ok) return { text: built.error, bad: true };
  try {
    const raw = await exec(built.tool, built.args);
    return actionResult(raw, {
      emptyText: EMPTY_TEXT[action],
      ...(FALSE_FIELDS[action] ? { falseFields: FALSE_FIELDS[action] } : {}),
    });
  } catch (err) {
    return { text: actionErrorText(err), bad: true };
  }
}

const FIELD_DEFS: Record<
  EscrowAction,
  Array<{ key: keyof EscrowActionFields; label: string; placeholder: string }>
> = {
  status: [{ key: "org", label: "Org or agent ID (optional)", placeholder: "agent-1" }],
  canSpend: [
    { key: "org", label: "Org or agent ID", placeholder: "agent-1" },
    { key: "amount", label: "Amount (optional)", placeholder: "1" },
  ],
  create: [
    { key: "org", label: "Org or agent ID", placeholder: "agent-1" },
    { key: "budget", label: "Budget (optional)", placeholder: "1000" },
  ],
  hold: [
    { key: "holdId", label: "Hold ID", placeholder: "hold-1" },
    { key: "conditionText", label: "Condition JSON (optional)", placeholder: '{"agent":"agent-1","amount":10}' },
  ],
  release: [{ key: "holdId", label: "Hold ID", placeholder: "hold-1" }],
  setWorkspaceBudget: [
    { key: "workspaceId", label: "Workspace ID", placeholder: "team-a" },
    { key: "amount", label: "Amount", placeholder: "100" },
    { key: "adminId", label: "Admin ID (optional)", placeholder: "agent-1" },
  ],
  getWorkspacePool: [{ key: "workspaceId", label: "Workspace ID", placeholder: "team-a" }],
  listWorkspacePools: [],
  setWorkspaceMemberLimit: [
    { key: "workspaceId", label: "Workspace ID", placeholder: "team-a" },
    { key: "agentId", label: "Agent ID", placeholder: "agent-1" },
    { key: "limit", label: "Limit", placeholder: "50" },
    { key: "adminId", label: "Admin ID (optional)", placeholder: "agent-1" },
  ],
  workspaceCanSpend: [
    { key: "workspaceId", label: "Workspace ID", placeholder: "team-a" },
    { key: "agentId", label: "Agent ID", placeholder: "agent-1" },
    { key: "amount", label: "Amount (optional)", placeholder: "1" },
  ],
  workspaceRecordSpend: [
    { key: "workspaceId", label: "Workspace ID", placeholder: "team-a" },
    { key: "agentId", label: "Agent ID", placeholder: "agent-1" },
    { key: "amount", label: "Amount", placeholder: "10" },
  ],
};

const FIELD_LABEL = "mt-3 block text-xs font-medium text-ink-soft";

/** Plain help copy for each escrow action field. */
function fieldHelp(key: keyof EscrowActionFields, label: string): string {
  switch (key) {
    case "org":
      return "The org or agent identity whose budget you are reading or changing. Leave it blank only for a general status read.";
    case "budget":
      return "Optional budget limit for the new org budget. Leave it blank to use the pod default.";
    case "amount":
      return "Optional amount to check or change, in the pod's budget units. It must be zero or greater for checks and greater than zero for changes.";
    case "holdId":
      return "The hold ID this action targets. Enter the ID from the Holds table or the pod where the hold was created.";
    case "conditionText":
      return "Optional JSON object describing the hold condition, such as the agent and amount. Leave it blank when you only need a basic hold.";
    case "workspaceId":
      return "The workspace ID for this pool or member action. It must match an existing workspace on the pod.";
    case "agentId":
      return "The agent ID whose limit or spend you are reading or changing in this workspace.";
    case "limit":
      return "The spending limit to set for this agent in the workspace. Enter a number greater than zero.";
    case "adminId":
      return "Optional admin identity recorded with this change. Leave it blank to let the pod use the caller.";
    default:
      return label;
  }
}
const FIELD_INPUT =
  "mt-1 w-full rounded border border-line bg-paper px-2 py-1.5 text-sm text-ink outline-none focus:border-accent";

export function EscrowActions({
  caps,
  onChanged,
  defaultAction = "status",
}: {
  caps: Array<{ name: string; allowed?: boolean }>;
  onChanged?: () => void;
  defaultAction?: EscrowAction;
}) {
  const operatorSeat = useOperatorSeat();
  const available = ESCROW_ACTIONS.filter((item) =>
    caps.some((cap) => cap.name === item.tool && cap.allowed !== false),
  );
  const initial = available.find((item) => item.action === defaultAction)?.action ?? available[0]?.action ?? "status";
  const [action, setAction] = useState<EscrowAction>(initial);
  const [fields, setFields] = useState<EscrowActionFields>({});
  const [busy, setBusy] = useState(false);
  const [confirm, setConfirm] = useState(false);
  const [out, setOut] = useState<ActionResult | null>(null);

  if (!operatorSeat || available.length === 0) return null;
  const active = available.find((item) => item.action === action) ?? available[0];

  const setField = (key: keyof EscrowActionFields, value: string) => {
    setFields((previous) => ({ ...previous, [key]: value }));
    setConfirm(false);
    setOut(null);
  };

  const run = async () => {
    const built = buildEscrowAction(active.action, fields);
    if (!built.ok) {
      setOut({ text: built.error, bad: true });
      return;
    }
    if (active.confirm && !confirm) {
      setConfirm(true);
      setOut(null);
      return;
    }
    setBusy(true);
    setOut(null);
    try {
      const result = await runEscrowAction(active.action, fields);
      setOut(result);
      if (!result.bad && active.confirm) onChanged?.();
    } finally {
      setBusy(false);
      setConfirm(false);
    }
  };

  return (
    <section
      className="mt-6 rounded-lg border border-line bg-surface p-4"
      data-testid="escrow-actions"
    >
      <h2 className="text-sm font-semibold">
        <Help text="Read or change escrow budgets, holds, and workspace pools. The pod checks each call and returns its answer. Changing actions ask for review and confirm first.">
          Escrow actions
        </Help>
      </h2>
      <p className="mt-1 text-xs text-ink-soft">
        Read or change escrow budgets, holds, and workspace pools. The pod checks
        each call and returns its answer.
      </p>
      <FieldLabel
        className={FIELD_LABEL}
        label={<>Action</>}
        help="Choose which escrow action to run. Read actions run at once; actions that change budgets or holds ask you to review and confirm first. Only tools the pod lists for this seat appear here."
      >
        <select
          value={active.action}
          onChange={(event) => {
            setAction(event.target.value as EscrowAction);
            setFields({});
            setConfirm(false);
            setOut(null);
          }}
          className={FIELD_INPUT}
        >
          {available.map((item) => (
            <option key={item.action} value={item.action}>
              {item.label}
            </option>
          ))}
        </select>
      </FieldLabel>
      {FIELD_DEFS[active.action].map((field) => (
        <FieldLabel
          key={field.key}
          className={FIELD_LABEL}
          label={<>{field.label}</>}
          help={fieldHelp(field.key, field.label)}
        >
          <input
            value={fields[field.key] ?? ""}
            onChange={(event) => setField(field.key, event.target.value)}
            placeholder={field.placeholder}
            className={FIELD_INPUT}
          />
        </FieldLabel>
      ))}
      {active.confirm ? (
        <p className="mt-3 rounded border border-err/40 bg-err/10 p-2 text-xs text-err">
          This changes escrow budgets or holds. Review it, then confirm. A second click sends the action; the pod still checks it.
        </p>
      ) : null}
      <Help text="Read actions run at once. Actions that change escrow state ask you to review first, then confirm the same button before the pod is called.">
        <button
          type="button"
          onClick={() => void run()}
          disabled={busy}
          className="mt-3 rounded-md bg-accent px-3 py-1.5 text-xs font-medium text-paper hover:bg-accent-deep disabled:opacity-50"
        >
          {busy
            ? "Running…"
            : active.confirm && !confirm
              ? "Review action"
              : active.confirm
                ? "Confirm action"
                : "Run escrow action"}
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
