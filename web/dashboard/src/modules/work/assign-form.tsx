import { useEffect, useReducer, useState } from "react";
import { exec, ApiError, travelerCall, travelerLine } from "../../api";
import { actionFailure } from "../../lib/action-result";
import type { Traveler } from "../../lib/travel";
import { Help } from "../../frame/Tooltip";
import { FieldLabel } from "../../frame/FieldLabel";

/**
 * The work_assign form (P2, prd-web.md 4 module #7): bound to the door's
 * REAL schema (probed live 2026-10-15: task required; agentId = reuse an
 * existing agent; name/role = spawn a fresh one when no id is given;
 * budget = optional escrow hold released on refusal). Refusals surface
 * TYPED (E_SPAWN_REFUSED etc.) — the P2 acceptance names this exact case.
 */

export interface Out {
  text: string;
  bad: boolean;
  detail?: string;
  carrierLine?: string;
}

export interface AssignDraft {
  task: string;
  agentId: string;
  spawnName: string;
  budget: string;
}

export const EMPTY_ASSIGN_DRAFT: AssignDraft = {
  task: "",
  agentId: "",
  spawnName: "",
  budget: "",
};

export interface AssignFlowState {
  draft: AssignDraft;
  confirming: boolean;
  busy: boolean;
  out: Out | null;
}

export const INITIAL_ASSIGN_FLOW: AssignFlowState = {
  draft: EMPTY_ASSIGN_DRAFT,
  confirming: false,
  busy: false,
  out: null,
};

export type AssignFlowAction =
  | { type: "edit"; field: keyof AssignDraft; value: string }
  | { type: "review" }
  | { type: "back" }
  | { type: "start" }
  | { type: "finish"; out: Out };

export function budgetBad(draft: Pick<AssignDraft, "budget">): boolean {
  const text = draft.budget.trim();
  return text !== "" && !Number.isFinite(Number(text));
}

export function canSendDraft(draft: AssignDraft): boolean {
  return draft.task.trim().length > 0 && !budgetBad(draft);
}

/** Build the real work_assign args from the reviewed draft. */
export function buildAssignArgs(draft: AssignDraft): Record<string, unknown> {
  const args: Record<string, unknown> = {};
  if (draft.task.trim()) args.task = draft.task.trim();
  if (draft.agentId.trim()) args.agentId = draft.agentId.trim();
  if (!draft.agentId.trim() && draft.spawnName.trim()) args.name = draft.spawnName.trim();
  if (draft.budget.trim() && !budgetBad(draft)) args.budget = Number(draft.budget.trim());
  return args;
}

/** One-line review summary shown before the human confirms the assignment. */
export function reviewSummary(draft: AssignDraft): { task: string; agent: string; budget: string | null } {
  const agent = draft.agentId.trim()
    ? draft.agentId.trim()
    : draft.spawnName.trim()
      ? `new agent "${draft.spawnName.trim()}"`
      : "new agent";
  const budget = draft.budget.trim() ? draft.budget.trim() : null;
  return { task: draft.task.trim(), agent, budget };
}

/** Review → confirm state transitions. A blank task or bad budget never opens review. */
export function assignFlowReducer(state: AssignFlowState, action: AssignFlowAction): AssignFlowState {
  switch (action.type) {
    case "edit":
      return {
        ...state,
        draft: { ...state.draft, [action.field]: action.value },
        confirming: false,
      };
    case "review":
      return canSendDraft(state.draft) && !state.busy ? { ...state, confirming: true } : state;
    case "back":
      return state.busy ? state : { ...state, confirming: false };
    case "start":
      return canSendDraft(state.draft) && state.confirming && !state.busy
        ? { ...state, busy: true, out: null }
        : state;
    case "finish":
      return { ...state, busy: false, confirming: false, out: action.out };
  }
}

/** Send the reviewed assignment through the traveler carrier and format the real answer. */
export async function submitAssign(
  draft: AssignDraft,
  call: typeof travelerCall = travelerCall,
): Promise<Out> {
  if (!canSendDraft(draft)) {
    return { bad: true, text: "Add a task to send." };
  }
  try {
    // (issue #463) The REAL action rides a traveler: the carrier lands on
    // relay.travel BEFORE the assignment runs, and its content address is
    // part of the answer the operator sees. A refused carry throws above
    // and never reaches the door, so no work is issued without its record.
    const { traveler, answer, carrier } = await call("work_assign", buildAssignArgs(draft), {
      title: "issue work",
    });
    const view = workAnswerView(answer);
    const carrierLine = traveler
      ? travelerLine(traveler)
      : carrier === "unavailable"
        ? "This dashboard has no relay route, so no packet record was saved. The work action still ran."
        : "";
    return { bad: view.bad, text: view.text, detail: view.detail, carrierLine };
  } catch (err) {
    // A refusal AFTER the carry landed still names the carrier: the record
    // exists, and the operator must be able to read it.
    const carried = err instanceof ApiError ? (err as ApiError & { traveler?: Traveler }).traveler : undefined;
    return {
      bad: true,
      text: err instanceof ApiError ? err.message : "The request did not reach the pod.",
      carrierLine: carried ? travelerLine(carried) : undefined,
    };
  }
}

/**
 * Turn work_assign's real answer into one plain sentence for the operator,
 * keeping the full JSON answer behind a details fold.
 */
export function workAnswerView(answer: unknown): { text: string; bad: boolean; detail: string } {
  const r = answer && typeof answer === "object" ? (answer as Record<string, unknown>) : {};
  const detail = JSON.stringify(answer, null, 2) ?? String(answer ?? "");
  // The shared result rule: a returned code or error is a refusal even when
  // the answer leaves out ok:false. Never summarize a refusal as "Work sent".
  const refusal = actionFailure(answer);
  if (refusal) {
    const code = refusal.code ? ` (${refusal.code})` : "";
    return { bad: true, text: `The pod did not allow this request${code}: ${refusal.message}`, detail };
  }
  const name = typeof r.agentName === "string" && r.agentName.trim() ? r.agentName.trim() : null;
  const id = typeof r.agentId === "string" && r.agentId.trim() ? r.agentId.trim() : null;
  const who = name ? (id ? `${name} (${id})` : name) : (id ?? "the agent");
  const workId = typeof r.workId === "string" ? r.workId.trim() : "";
  let text = `Work sent to ${who}.`;
  if (workId) text += ` Work ID: ${workId}.`;
  const budget = typeof r.budget === "number" && r.budget > 0 ? r.budget : null;
  if (r.hold && typeof r.hold === "object" && budget !== null) {
    text += ` A hold of ${budget} budget units is in place while the work runs.`;
  } else if (budget !== null) {
    text += ` Budget: ${budget} units.`;
  }
  if (r.eraFolded === true) text += " This work was added to the open era.";
  return { bad: false, text, detail };
}

export function AssignForm() {
  const [flow, dispatch] = useReducer(assignFlowReducer, INITIAL_ASSIGN_FLOW);
  const { draft, out, busy, confirming } = flow;
  const [roster, setRoster] = useState<Array<{ id: string; name?: string }>>([]);
  const [rosterNote, setRosterNote] = useState<string | null>(null);

  // The reuse-by-id picker feeds from the door's REAL roster (agent_list),
  // never an invented list.
  useEffect(() => {
    let alive = true;
    exec("agent_list", {})
      .then((r) => {
        if (!alive) return;
        const agents = (r as { agents?: unknown }).agents;
        setRoster(
          Array.isArray(agents)
            ? agents.filter((a) => a && typeof a === "object" && typeof (a as { id?: unknown }).id === "string") as Array<{ id: string; name?: string }>
            : [],
        );
      })
      .catch(() => setRosterNote("Could not load the agent list. You can type an agent ID instead."));
    return () => { alive = false; };
  }, []);

  const assign = async () => {
    if (!canSend) return;
    dispatch({ type: "start" });
    const result = await submitAssign(draft);
    dispatch({ type: "finish", out: result });
  };

  const task = draft.task;
  const agentId = draft.agentId;
  const spawnName = draft.spawnName;
  const budget = draft.budget;
  const budgetInvalid = budgetBad(draft);
  const canSend = canSendDraft(draft) && !busy;
  const summary = reviewSummary(draft);

  return (
    <div className="rounded-lg border border-line bg-surface p-4">
      <h2 className="text-sm font-semibold">
        <Help text="Send one task to an agent. The form shows a review step before the pod receives the assignment, and the answer names the work ID and any budget hold.">Assign work</Help>
      </h2>
      <p className="mt-1 text-xs text-ink-soft">
        Send one task to an agent. Reuse an existing agent, or leave that field
        empty to start a new one. A budget is optional and is held while the
        work runs. If the pod says no, its code and message appear below.
      </p>
      <FieldLabel
        className="mt-3 block"
        labelClassName="text-xs font-medium"
        label="Task"
        help="Required. Describe what the agent should do. The task text is sent as the work_assign task field."
      >
        <textarea
          rows={3}
          value={task}
          onChange={(e) => dispatch({ type: "edit", field: "task", value: e.target.value })}
          placeholder="Describe what the agent should do…"
          className="mt-1 w-full rounded-md border border-line bg-paper p-2 text-sm outline-none focus:border-accent"
        />
      </FieldLabel>
      <div className="mt-2 grid gap-2 sm:grid-cols-2">
        <FieldLabel
          className="block"
          labelClassName="text-xs text-ink-soft"
          label="Existing agent (optional)"
          help="Reuse an agent already on this pod by ID. The list comes from agent_list. Leave this empty to spawn a new agent instead."
          after={
            <>
              <datalist id="work-roster">
                {roster.map((a) => (
                  <option key={a.id} value={a.id}>
                    {a.name ? `${a.name} (${a.id})` : a.id}
                  </option>
                ))}
              </datalist>
              <span className="mt-1 block text-[11px] text-ink-soft">
                Leave empty to start a new agent.
              </span>
            </>
          }
        >
          <input
            list="work-roster"
            value={agentId}
            onChange={(e) => dispatch({ type: "edit", field: "agentId", value: e.target.value })}
            placeholder="Pick an agent or type its ID"
            spellCheck={false}
            className="mt-1 w-full rounded-md border border-line bg-paper px-2 py-1.5 font-mono text-xs outline-none focus:border-accent"
          />
        </FieldLabel>
        <FieldLabel
          className="block"
          labelClassName="text-xs text-ink-soft"
          label="New agent name (optional)"
          help="Names a new agent when no existing agent ID is set. It is ignored when an existing agent is chosen."
          after={
            <span className="mt-1 block text-[11px] text-ink-soft">
              Used only when no existing agent is picked above.
            </span>
          }
        >
          <input
            value={spawnName}
            onChange={(e) => dispatch({ type: "edit", field: "spawnName", value: e.target.value })}
            placeholder="Name the new agent"
            spellCheck={false}
            className="mt-1 w-full rounded-md border border-line bg-paper px-2 py-1.5 text-xs outline-none focus:border-accent"
          />
        </FieldLabel>
        <FieldLabel
          className="block"
          labelClassName="text-xs text-ink-soft"
          label="Budget (optional)"
          help="Optional numeric budget, for example 100. The pod may hold this amount in escrow while the work runs and release it on refusal."
          after={
            <span className="mt-1 block text-[11px] text-ink-soft">
              Optional amount held by the pod while the work runs.
            </span>
          }
        >
          <input
            value={budget}
            onChange={(e) => dispatch({ type: "edit", field: "budget", value: e.target.value })}
            placeholder="e.g. 100"
            spellCheck={false}
            inputMode="numeric"
            className="mt-1 w-full rounded-md border border-line bg-paper px-2 py-1.5 text-xs outline-none focus:border-accent"
          />
        </FieldLabel>
      </div>
      {budgetInvalid ? (
        <p role="alert" className="mt-1 text-xs text-err">
          Enter a number for the budget, like 100, or leave it empty.
        </p>
      ) : null}
      {rosterNote ? <p className="mt-2 text-xs text-ink-soft">{rosterNote}</p> : null}
      {!confirming ? (
        <Help text="Opens a review card with the task, chosen agent, and budget. Nothing is sent until you confirm.">
          <button
            type="button"
            onClick={() => dispatch({ type: "review" })}
            disabled={!canSend}
            className="mt-3 w-full rounded-md bg-accent px-3 py-2 text-sm font-medium text-paper hover:bg-accent-deep disabled:opacity-50 sm:w-auto"
          >
            Review work order
          </button>
        </Help>
      ) : (
        <div className="mt-3 rounded-md border border-line bg-paper p-3" data-testid="work-assign-review">
          <p className="text-sm font-medium">
            <Help text="Check the task, agent, and budget below. Choose Confirm and assign work to send it, or Back to edit the form.">Review before assigning</Help>
          </p>
          <p className="mt-1 break-words text-xs text-ink-soft">Task: {summary.task}</p>
          <p className="mt-1 break-words text-xs text-ink-soft">
            Agent: {summary.agent}
            {summary.budget ? ` · Budget: ${summary.budget} units` : ""}
          </p>
          <div className="mt-2 flex flex-wrap gap-2">
            <Help text="Returns to the form without sending anything. Your draft stays in place.">
              <button
                type="button"
                onClick={() => dispatch({ type: "back" })}
                disabled={busy}
                className="rounded border border-line px-3 py-1.5 text-xs hover:bg-ink/5 disabled:opacity-50"
              >
                Back
              </button>
            </Help>
            <Help text="Sends the reviewed work_assign request through the traveler carrier. The pod creates the work order or returns a typed refusal.">
              <button
                type="button"
                onClick={assign}
                disabled={!canSend}
                className="rounded-md bg-accent px-3 py-1.5 text-xs font-medium text-paper hover:bg-accent-deep disabled:opacity-50"
              >
                {busy ? "Sending…" : "Confirm and assign work"}
              </button>
            </Help>
          </div>
        </div>
      )}
      {!task.trim() && !busy ? (
        <p className="mt-1 text-xs text-ink-soft">Add a task to send.</p>
      ) : null}
      {out ? (
        <div aria-live="polite" className="mt-3">
          {out.carrierLine ? (
            <p className="mb-2 break-words text-xs text-ink-soft">{out.carrierLine}</p>
          ) : null}
          <p
            role={out.bad ? "alert" : "status"}
            className={`break-words rounded border p-3 text-sm ${
              out.bad ? "border-err/40 text-err" : "border-line"
            }`}
          >
            {out.text}
          </p>
          {out.detail ? (
            <details className="mt-2">
              <summary className="cursor-pointer text-xs text-ink-soft">
                <Help text="Shows the raw JSON answer from the pod, including any refusal code or hold record.">Show the pod&apos;s full answer</Help>
              </summary>
              <pre className="mt-2 overflow-auto rounded border border-line bg-paper p-3 font-mono text-xs whitespace-pre-wrap">
                {out.detail}
              </pre>
            </details>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
