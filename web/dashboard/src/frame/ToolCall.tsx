import { useId, useState } from "react";
import { exec, ApiError } from "../api";
import { classifyRows, type ClassifiedRow, type ClassifiedRows } from "../lib/status-result";
import { useApp } from "../state";
import { propertyHref } from "./AppLink";
import { Help } from "./Tooltip";

/**
 * The ONE tool-call panel (owner directive: no fakery, one shared
 * mechanism). Renders a real door-registered tool, calls exactly what
 * is typed, and shows the REAL pod result or the typed refusal - never
 * sample output.
 */
export interface ReturnedRefusalView {
  code: string | null;
  detail: string | null;
  retryAfterSeconds: number | null;
}

/** Wait suffix used by both single-row and batch refusal lines. */
function waitSuffix(retryAfterSeconds: number | null): string {
  return retryAfterSeconds !== null && retryAfterSeconds >= 1
    ? ` (retry after ${Math.ceil(retryAfterSeconds)}s)` : "";
}

/** (round 122) text for a returned refusal panel entry; names the door's wait when it sent one. */
export function returnedRefusalText(refused: ReturnedRefusalView, result: unknown): string {
  const wait = waitSuffix(refused.retryAfterSeconds);
  return `refused — ${refused.code ?? "no code"}${wait}: ${refused.detail ?? "the tool refused this call"}\n\n${JSON.stringify(result, null, 2)}`;
}

/** (round 124) one refused batch row: its own status class, wait and detail. */
export function refusedRowText(row: ClassifiedRow): string {
  const wait = waitSuffix(row.retryAfterSeconds);
  return `row ${row.index} refused — [${row.code ?? "no code"} ${row.status}]${wait}: ${row.detail ?? "the tool refused this row"}`;
}

/** (round 124) a batch answer keeps each refused row's class and retry hint. */
export function batchRefusalText(classified: ClassifiedRows, result: unknown): string {
  const refused = classified.rows.filter((row) => row.refusal).map(refusedRowText);
  const rowWord = classified.total === 1 ? "row" : "rows";
  return `batch refused — ${classified.refused} of ${classified.total} ${rowWord} refused\n${refused.join("\n")}\n\n${JSON.stringify(result, null, 2)}`;
}

/**
 * (round 124) Panel view for any tool result. An array answer is classified
 * row by row through classifyRows; when it has refused rows the panel marks it
 * bad and names each refused row's status class and wait instead of showing
 * one plain success. A batch with no refused rows stays plain JSON.
 */
export function resultView(result: unknown): { text: string; bad: boolean } {
  const classified = classifyRows(result);
  if (classified.batch) {
    if (classified.refused > 0) {
      return { text: batchRefusalText(classified, result), bad: true };
    }
    return { text: JSON.stringify(result, null, 2), bad: false };
  }
  const row = classified.rows[0];
  if (row.refusal) {
    return { text: returnedRefusalText(row, result), bad: true };
  }
  return { text: JSON.stringify(result, null, 2), bad: false };
}

/** Plain action titles for common pod tools; the raw action name stays visible beside it. */
const TOOL_LABELS: Record<string, string> = {
  escrow_create: "Create a budget",
  escrow_canSpend: "Check if an organization can spend",
  escrow_hold: "Place a hold",
  escrow_release: "Release a hold",
  escrow_status: "View budgets and holds",
  escrow_setWorkspaceBudget: "Set a workspace budget",
  escrow_getWorkspacePool: "View a workspace budget",
  escrow_listWorkspacePools: "List workspace budgets",
  escrow_setWorkspaceMemberLimit: "Set a workspace member limit",
  escrow_workspaceCanSpend: "Check a workspace member's spending",
  escrow_workspaceRecordSpend: "Record a workspace spend",
  market_list: "Place a listing",
  market_bid: "Bid on a listing",
  market_trade: "Complete a trade",
  market_stats: "View market statistics",
  market_getTrade: "View a trade",
  market_getBids: "View bids",
  market_skill_list: "List a paid skill",
  market_skill_buy: "Buy a skill",
  market_skill_deliver: "Deliver a skill",
  market_skill_settle: "Confirm or refuse a skill trade",
  market_skill_status: "Check a skill listing",
  market_skill_sweep: "Release expired skill holds",
  market_skill_gate: "View or set skill trading",
  market_cancelTrade: "Cancel a trade",
  vant_audit_log: "Add an audit entry",
  vant_geometry_recall: "Recall a saved memory",
  vant_geometry_knows: "Check whether a key is stored",
  vant_memory_locate: "Look up a saved address",
};

export function toolLabel(name: string, description?: string): string | null {
  // Own-property lookup only: a pod-supplied tool name such as "constructor"
  // must not resolve Object.prototype and return a function as its label.
  if (Object.prototype.hasOwnProperty.call(TOOL_LABELS, name)) return TOOL_LABELS[name];
  const first = (description ?? "").split(/[.(;\u2014-]/)[0].trim();
  if (!first || first.length > 48) return null;
  return first.charAt(0).toUpperCase() + first.slice(1);
}

export type ToolRisk = "read" | "write" | "admin" | "exec";

export function isRiskyRisk(risk: ToolRisk): boolean {
  return risk !== "read";
}

/** Text copied by the explorer's "Copy request" button. */
export function requestCopyText(name: string, args: string): string {
  try {
    return JSON.stringify({ tool: name, args: JSON.parse(args || "{}") }, null, 2);
  } catch {
    return `${name} ${args}`;
  }
}

export function ToolCall({
  name,
  description,
  allowed,
  id,
  risk,
  highlighted = false,
  favorite,
  onToggleFavorite,
  onRun,
  showToolsLink = true,
}: {
  name: string;
  description?: string;
  allowed?: boolean;
  id?: string;
  risk?: ToolRisk;
  highlighted?: boolean;
  favorite?: boolean;
  onToggleFavorite?: () => void;
  onRun?: (ok: boolean) => void;
  showToolsLink?: boolean;
}) {
  const [args, setArgs] = useState("{}");
  const property = useApp((s) => s.property);
  const label = toolLabel(name, description);
  const [out, setOut] = useState<{ text: string; bad: boolean } | null>(null);
  const [busy, setBusy] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const [copyNote, setCopyNote] = useState("");
  const argsId = useId();
  const risky = risk ? isRiskyRisk(risk) : false;

  const copy = async (text: string) => {
    try {
      if (typeof navigator === "undefined" || !navigator.clipboard?.writeText) {
        setCopyNote("Clipboard is not available.");
        return;
      }
      await navigator.clipboard.writeText(text);
      setCopyNote("Copied.");
    } catch {
      setCopyNote("Copy failed.");
    }
  };

  const run = async () => {
    setBusy(true);
    try {
      const result = await exec(name, JSON.parse(args || "{}") as Record<string, unknown>);
      // (round 115) A returned refusal keeps HTTP 200 (decision, round 114).
      // Read the result shape so the panel shows the refusal, not a success;
      // (round 124) an array answer is classified row by row.
      const view = resultView(result);
      setOut(view);
      onRun?.(!view.bad);
    } catch (err) {
      const waitNote = err instanceof ApiError && typeof err.retryAfterSeconds === "number" && err.retryAfterSeconds >= 1
        ? `\nretry after ${Math.ceil(err.retryAfterSeconds)}s` : "";
      setOut({
        text: err instanceof SyntaxError
          ? "That is not valid JSON. This panel sends exactly what you type."
          : err instanceof ApiError
            ? err.message + waitNote
            : String(err),
        bad: true,
      });
      onRun?.(false);
    } finally {
      setBusy(false);
      setConfirming(false);
    }
  };

  const onRunClick = () => {
    if (risky && !confirming) {
      setConfirming(true);
      return;
    }
    void run();
  };

  return (
    <details
      id={id}
      data-highlighted={highlighted ? "true" : undefined}
      className={`mt-3 rounded-lg border bg-surface p-3 text-sm ${
        highlighted ? "border-accent ring-1 ring-accent" : "border-line"
      }`}
    >
      <summary className="flex cursor-pointer flex-wrap items-baseline gap-2 text-xs font-medium">
        <Help text={`This panel calls the pod tool ${name}. It sends the arguments you enter and shows the real answer or typed refusal. ${description ? description : "Open it to review arguments and run the action."}`}>
          <span>{label ?? name}</span>
        </Help>
        {label ? <span className="font-mono text-[10px] font-normal text-ink-soft">· {name}</span> : null}
        {risk ? (
          <Help text={isRiskyRisk(risk) ? `The door classifies this tool as ${risk}. Non-read actions need review and confirmation before they run.` : "The door classifies this tool as read. It does not change pod state."}>
            <span
              data-testid={`tool-risk-${name}`}
              className="rounded-full border border-line bg-paper px-2 py-0.5 text-[10px] font-normal text-ink-soft"
            >
              {risk}
            </span>
          </Help>
        ) : null}
        {typeof allowed === "boolean" ? (
          <Help text={allowed ? "The active seat can call this tool. The pod still checks the call when you run it." : "The active seat cannot call this tool. Sign in with an admin account and bind an operator seat, or use a seat whose role covers it."}>
            <span
              data-testid={`tool-seat-${name}`}
              className={
                allowed
                  ? "rounded-full border border-moss/40 bg-moss/10 px-2 py-0.5 text-[10px] font-normal text-moss"
                  : "rounded-full border border-err/40 bg-err/10 px-2 py-0.5 text-[10px] font-normal text-err"
              }
            >
              {allowed ? "Allowed" : "Refused"}
            </span>
          </Help>
        ) : null}
        {onToggleFavorite ? (
          <button
            type="button"
            aria-pressed={favorite === true}
            aria-label={favorite ? `Remove ${name} from favorites` : `Add ${name} to favorites`}
            data-testid={`tool-favorite-${name}`}
            onClick={(e) => {
              e.preventDefault();
              e.stopPropagation();
              onToggleFavorite();
            }}
            className="rounded border border-line px-1.5 py-0.5 text-[10px] font-normal text-ink-soft hover:bg-ink/5"
          >
            {favorite ? "★" : "☆"}
          </button>
        ) : null}
        {showToolsLink ? (
          <a
            href={propertyHref(`/tools#${encodeURIComponent(name)}`, property)}
            data-testid={`tool-link-${name}`}
            onClick={(e) => e.stopPropagation()}
            className="text-[10px] font-normal text-accent hover:underline"
          >
            Open in Tools
          </a>
        ) : null}
      </summary>
      {description ? <p className="mt-1 text-xs text-ink-soft">{description}</p> : null}
      <Help text={`Enter a JSON object for the arguments ${name} expects. An empty object sends no arguments. The pod validates the shape and refuses a wrong one with a typed code.`}>
        <label htmlFor={argsId} className="mt-2 block text-xs font-medium text-ink-soft">
          Arguments (JSON)
        </label>
      </Help>
      <textarea
        id={argsId}
        rows={3}
        value={args}
        onChange={(e) => {
          setArgs(e.target.value);
          setConfirming(false);
        }}
        spellCheck={false}
        className="mt-1 w-full rounded border border-line bg-paper p-2 font-mono text-xs"
      />
      <div className="mt-2 flex flex-wrap items-center gap-2">
        <Help text={args.trim() && !args.trim().startsWith("{") ? "Copies the tool name and the raw argument text as a request you can inspect or paste elsewhere." : `Copies the tool name ${name} and the current arguments as one JSON request. Nothing is sent.`}>
          <button
            type="button"
            onClick={() => void copy(requestCopyText(name, args))}
            data-testid={`tool-copy-request-${name}`}
            className="rounded border border-line px-2 py-1 text-xs hover:bg-ink/5"
          >
            Copy request
          </button>
        </Help>
        {out ? (
          <Help text="Copies the result text shown below. Nothing is sent to the pod.">
            <button
              type="button"
              onClick={() => void copy(out.text)}
              data-testid={`tool-copy-result-${name}`}
              className="rounded border border-line px-2 py-1 text-xs hover:bg-ink/5"
            >
              Copy result
            </button>
          </Help>
        ) : null}
        {copyNote ? (
          <span role="status" className="text-xs text-ink-soft">
            {copyNote}
          </span>
        ) : null}
      </div>
      {risky && confirming ? (
        <Help text={`This ${risk} action changes or asks for data beyond a plain read. The first click only reviews the arguments. Confirm run sends exactly those arguments to the pod, and the door still checks the seat and tool tier.`}>
          <p
            role="alert"
            data-testid={`tool-confirm-note-${name}`}
            className="mt-2 rounded border border-err/40 bg-err/5 px-2 py-1.5 text-xs text-err"
          >
            This is a {risk} action. Review the arguments, then confirm to run it.
          </p>
        </Help>
      ) : null}
      <div className="mt-2 flex flex-wrap items-center gap-2">
        <Help text={risky ? (confirming ? `Runs the ${risk} action with the arguments shown above. Review them first and cancel if anything is wrong.` : `Opens a review step for this ${risk} action. Nothing runs until you confirm.`) : `Runs this read action now with the arguments shown above.`}>
          <button
            type="button"
            onClick={onRunClick}
            disabled={busy}
            data-testid={`tool-run-${name}`}
            className="rounded bg-accent px-2.5 py-1 text-xs text-paper hover:bg-accent-deep disabled:opacity-50"
          >
            {busy ? "Running…" : risky ? (confirming ? "Confirm run" : "Review action") : "Run action"}
          </button>
        </Help>
        {risky && confirming ? (
          <button
            type="button"
            onClick={() => setConfirming(false)}
            className="rounded border border-line px-2 py-1 text-xs hover:bg-ink/5"
          >
            Cancel
          </button>
        ) : null}
      </div>
      {out ? (
        <div aria-live="polite">
          <Help text={`The pod's real answer for ${name}. A refusal keeps its typed code, reason, and any retry hint instead of looking like a success.`}>
            <p className="mt-3 text-xs font-medium text-ink-soft">Result</p>
          </Help>
          <pre
            className={`mt-1 overflow-auto rounded border p-3 font-mono text-xs ${out.bad ? "border-err/40" : "border-line"}`}
          >
            {out.text}
          </pre>
        </div>
      ) : null}
    </details>
  );
}
