import { useEffect, useState } from "react";
import { exec, ApiError, travelerCall, travelerLine } from "../../api";
import type { Traveler } from "../../lib/travel";

/**
 * The work_assign form (P2, prd-web.md 4 module #7): bound to the door's
 * REAL schema (probed live 2026-10-15: task required; agentId = reuse an
 * existing agent; name/role = spawn a fresh one when no id is given;
 * budget = optional escrow hold released on refusal). Refusals surface
 * TYPED (E_SPAWN_REFUSED etc.) — the P2 acceptance names this exact case.
 */

interface Out {
  text: string;
  bad: boolean;
  detail?: string;
  carrierLine?: string;
}

/**
 * Turn work_assign's real answer into one plain sentence for the operator,
 * keeping the full JSON answer behind a details fold.
 */
export function workAnswerView(answer: unknown): { text: string; bad: boolean; detail: string } {
  const r = answer && typeof answer === "object" ? (answer as Record<string, unknown>) : {};
  const detail = JSON.stringify(answer, null, 2) ?? String(answer ?? "");
  if (r.ok === false) {
    const code = typeof r.code === "string" && r.code ? ` (${r.code})` : "";
    const err = typeof r.error === "string" && r.error ? r.error : "no reason was given.";
    return { bad: true, text: `The pod did not allow this request${code}: ${err}`, detail };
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
  const [task, setTask] = useState("");
  const [agentId, setAgentId] = useState("");
  const [spawnName, setSpawnName] = useState("");
  const [budget, setBudget] = useState("");
  const [out, setOut] = useState<Out | null>(null);
  const [busy, setBusy] = useState(false);
  const [confirming, setConfirming] = useState(false);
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
    setBusy(true);
    setOut(null);
    const args: Record<string, unknown> = {};
    if (task.trim()) args.task = task.trim();
    if (agentId.trim()) args.agentId = agentId.trim();
    if (!agentId.trim() && spawnName.trim()) args.name = spawnName.trim();
    if (budget.trim() && !budgetBad) args.budget = Number(budget.trim());
    try {
      // (issue #463) The REAL action rides a traveler: the carrier lands on
      // relay.travel BEFORE the assignment runs, and its content address is
      // part of the answer the operator sees. A refused carry throws above
      // and never reaches the door, so no work is issued without its record.
      const { traveler, answer, carrier } = await travelerCall("work_assign", args, { title: "issue work" });
      const r = answer;
      const view = workAnswerView(r);
      // No carrier on this deploy (no relay route): say so, never pretend the
      // action has a record it does not have.
      const carrierLine = traveler
        ? travelerLine(traveler)
        : (carrier === "unavailable" ? "This dashboard has no relay route, so no packet record was saved. The work action still ran." : "");
      setOut({
        bad: view.bad,
        text: view.text,
        detail: view.detail,
        carrierLine,
      });
    } catch (err) {
      // A refusal AFTER the carry landed still names the carrier: the record
      // exists, and the operator must be able to read it.
      const carried = err instanceof ApiError ? (err as ApiError & { traveler?: Traveler }).traveler : undefined;
      setOut({
        bad: true,
        text: err instanceof ApiError ? err.message : "The request did not reach the pod.",
        carrierLine: carried ? travelerLine(carried) : undefined,
      });
    } finally {
      setBusy(false);
      setConfirming(false);
    }
  };

  const budgetText = budget.trim();
  const budgetBad = budgetText !== "" && !Number.isFinite(Number(budgetText));
  const canSend = task.trim().length > 0 && !budgetBad && !busy;

  return (
    <div className="rounded-lg border border-line bg-surface p-4">
      <h2 className="text-sm font-semibold">Assign work</h2>
      <p className="mt-1 text-xs text-ink-soft">
        Send one task to an agent. Reuse an existing agent, or leave that field
        empty to start a new one. A budget is optional and is held while the
        work runs. If the pod says no, its code and message appear below.
      </p>
      <label className="mt-3 block">
        <span className="text-xs font-medium">Task</span>
        <textarea
          rows={3}
          value={task}
          onChange={(e) => setTask(e.target.value)}
          placeholder="Describe what the agent should do…"
          className="mt-1 w-full rounded-md border border-line bg-paper p-2 text-sm outline-none focus:border-accent"
        />
      </label>
      <div className="mt-2 grid gap-2 sm:grid-cols-2">
        <label className="block">
          <span className="text-xs text-ink-soft">Existing agent (optional)</span>
          <input
            list="work-roster"
            value={agentId}
            onChange={(e) => setAgentId(e.target.value)}
            placeholder="Pick an agent or type its ID"
            spellCheck={false}
            className="mt-1 w-full rounded-md border border-line bg-paper px-2 py-1.5 font-mono text-xs outline-none focus:border-accent"
          />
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
        </label>
        <label className="block">
          <span className="text-xs text-ink-soft">New agent name (optional)</span>
          <input
            value={spawnName}
            onChange={(e) => setSpawnName(e.target.value)}
            placeholder="Name the new agent"
            spellCheck={false}
            className="mt-1 w-full rounded-md border border-line bg-paper px-2 py-1.5 text-xs outline-none focus:border-accent"
          />
          <span className="mt-1 block text-[11px] text-ink-soft">
            Used only when no existing agent is picked above.
          </span>
        </label>
        <label className="block">
          <span className="text-xs text-ink-soft">Budget (optional)</span>
          <input
            value={budget}
            onChange={(e) => setBudget(e.target.value)}
            placeholder="e.g. 100"
            spellCheck={false}
            inputMode="numeric"
            className="mt-1 w-full rounded-md border border-line bg-paper px-2 py-1.5 text-xs outline-none focus:border-accent"
          />
          <span className="mt-1 block text-[11px] text-ink-soft">
            Optional amount held by the pod while the work runs.
          </span>
        </label>
      </div>
      {budgetBad ? (
        <p role="alert" className="mt-1 text-xs text-err">
          Enter a number for the budget, like 100, or leave it empty.
        </p>
      ) : null}
      {rosterNote ? <p className="mt-2 text-xs text-ink-soft">{rosterNote}</p> : null}
      {!confirming ? (
        <button
          type="button"
          onClick={() => setConfirming(true)}
          disabled={!canSend}
          className="mt-3 w-full rounded-md bg-accent px-3 py-2 text-sm font-medium text-paper hover:bg-accent-deep disabled:opacity-50 sm:w-auto"
        >
          Review work order
        </button>
      ) : (
        <div className="mt-3 rounded-md border border-line bg-paper p-3" data-testid="work-assign-review">
          <p className="text-sm font-medium">Review before assigning</p>
          <p className="mt-1 break-words text-xs text-ink-soft">Task: {task.trim()}</p>
          <p className="mt-1 break-words text-xs text-ink-soft">
            Agent:{" "}
            {agentId.trim()
              ? agentId.trim()
              : spawnName.trim()
                ? `new agent "${spawnName.trim()}"`
                : "new agent"}
            {budgetText ? ` · Budget: ${budgetText} units` : ""}
          </p>
          <div className="mt-2 flex flex-wrap gap-2">
            <button
              type="button"
              onClick={() => setConfirming(false)}
              disabled={busy}
              className="rounded border border-line px-3 py-1.5 text-xs hover:bg-ink/5 disabled:opacity-50"
            >
              Back
            </button>
            <button
              type="button"
              onClick={assign}
              disabled={!canSend}
              className="rounded-md bg-accent px-3 py-1.5 text-xs font-medium text-paper hover:bg-accent-deep disabled:opacity-50"
            >
              {busy ? "Sending…" : "Confirm and assign work"}
            </button>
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
              <summary className="cursor-pointer text-xs text-ink-soft">Show the pod&apos;s full answer</summary>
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
