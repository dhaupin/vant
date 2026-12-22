import { describe, expect, it, vi } from "vitest";
import { ApiError, type travelerCall } from "../src/api";
import {
  INITIAL_ASSIGN_FLOW,
  assignFlowReducer,
  buildAssignArgs,
  canSendDraft,
  reviewSummary,
  submitAssign,
  workAnswerView,
} from "../src/modules/work/assign-form";

describe("work_assign answer summary", () => {
  it("summarizes a successful assignment in plain words", () => {
    const view = workAnswerView({
      ok: true,
      workId: "work_abc",
      agentId: "agent-1",
      agentName: "atlas",
      budget: 25,
      hold: { holdId: "work_abc" },
      eraFolded: true,
    });
    expect(view.bad).toBe(false);
    expect(view.text).toContain("Work sent to atlas (agent-1).");
    expect(view.text).toContain("Work ID: work_abc.");
    expect(view.text).toContain("hold of 25 budget units");
    expect(view.text).toContain("added to the open era");
    expect(view.detail).toContain('"workId": "work_abc"');
  });

  it("names the refusal code and reason for a refused assignment", () => {
    const view = workAnswerView({
      ok: false,
      workId: "work_bad",
      code: "E_AGENT_ABSENT",
      error: "No agent with id ghost in the crew roster",
    });
    expect(view.bad).toBe(true);
    expect(view.text).toContain("E_AGENT_ABSENT");
    expect(view.text).toContain("No agent with id ghost");
  });

  it("falls back plainly for malformed answers", () => {
    const view = workAnswerView({ ok: true });
    expect(view.bad).toBe(false);
    expect(view.text).toContain("Work sent to the agent.");
  });

  it("reads a returned { code, error } refusal without ok:false as a refusal, never a success", () => {
    // The shared result rule (action-result.ts): any returned code or error is
    // a refusal, even when the answer leaves out ok:false.
    const coded = workAnswerView({
      workId: "work_bad",
      code: "E_AGENT_ABSENT",
      error: "No agent with id ghost in the crew roster",
    });
    expect(coded.bad).toBe(true);
    expect(coded.text).toContain("E_AGENT_ABSENT");
    expect(coded.text).not.toContain("Work sent");

    const plain = workAnswerView({ error: "the pod refused this task" });
    expect(plain.bad).toBe(true);
    expect(plain.text).toContain("the pod refused this task");
    expect(plain.text).not.toContain("Work sent");

    const refusedNoText = workAnswerView({ ok: false });
    expect(refusedNoText.bad).toBe(true);
    expect(refusedNoText.text).not.toContain("Work sent");

    // control: a real success answer is still a success
    const ok = workAnswerView({
      ok: true,
      workId: "work_ok",
      agentId: "agent_a",
      reason: "auto-picked",
    });
    expect(ok.bad).toBe(false);
    expect(ok.text).toContain("Work sent to agent_a. Work ID: work_ok.");
  });
});

describe("work assignment review-to-confirm flow", () => {
  it("opens review only for a valid draft, goes back with the draft kept, and confirms once", () => {
    let state = INITIAL_ASSIGN_FLOW;
    expect(assignFlowReducer(state, { type: "review" })).toBe(state);

    state = assignFlowReducer(state, { type: "edit", field: "task", value: "  Ship the workbench  " });
    state = assignFlowReducer(state, { type: "edit", field: "agentId", value: "agent_a" });
    state = assignFlowReducer(state, { type: "edit", field: "budget", value: "25" });
    expect(canSendDraft(state.draft)).toBe(true);
    expect(buildAssignArgs(state.draft)).toEqual({
      task: "Ship the workbench",
      agentId: "agent_a",
      budget: 25,
    });
    expect(reviewSummary(state.draft)).toEqual({
      task: "Ship the workbench",
      agent: "agent_a",
      budget: "25",
    });

    state = assignFlowReducer(state, { type: "review" });
    expect(state.confirming).toBe(true);
    expect(state.busy).toBe(false);

    const backed = assignFlowReducer(state, { type: "back" });
    expect(backed.confirming).toBe(false);
    expect(backed.draft).toEqual(state.draft);

    state = assignFlowReducer(backed, { type: "review" });
    const started = assignFlowReducer(state, { type: "start" });
    expect(started.busy).toBe(true);
    expect(started.out).toBeNull();
    expect(assignFlowReducer(started, { type: "start" }).busy).toBe(true);
    expect(assignFlowReducer(started, { type: "back" }).confirming).toBe(true);

    const finished = assignFlowReducer(started, {
      type: "finish",
      out: { bad: false, text: "Work sent to nova (agent_a). Work ID: work_1." },
    });
    expect(finished).toMatchObject({ busy: false, confirming: false });
    expect(finished.out?.text).toContain("work_1");
  });

  it("rejects a bad budget and closes review when a field is edited", () => {
    let state = assignFlowReducer(INITIAL_ASSIGN_FLOW, { type: "edit", field: "task", value: "Task" });
    state = assignFlowReducer(state, { type: "edit", field: "budget", value: "abc" });
    expect(canSendDraft(state.draft)).toBe(false);
    expect(buildAssignArgs(state.draft)).toEqual({ task: "Task" });
    expect(assignFlowReducer(state, { type: "review" }).confirming).toBe(false);
    expect(assignFlowReducer(state, { type: "start" }).busy).toBe(false);

    const valid = assignFlowReducer(
      assignFlowReducer({ ...INITIAL_ASSIGN_FLOW, draft: { ...state.draft, budget: "10" } }, { type: "review" }),
      { type: "edit", field: "task", value: "Changed task" },
    );
    expect(valid.confirming).toBe(false);
    expect(valid.draft.task).toBe("Changed task");
  });

  it("sends the reviewed args once and keeps success, refusal, and carrier refusal visible", async () => {
    const successCall = vi.fn(async () => ({
      traveler: { id: "tr_1", steps: [{}] },
      answer: { ok: true, workId: "work_1", agentId: "agent_a", agentName: "nova" },
      carrier: "landed" as const,
    }));
    const ok = await submitAssign(
      { task: "Ship it", agentId: "agent_a", spawnName: "ignored", budget: "25" },
      successCall as unknown as typeof travelerCall,
    );
    expect(successCall).toHaveBeenCalledTimes(1);
    expect(successCall).toHaveBeenCalledWith(
      "work_assign",
      { task: "Ship it", agentId: "agent_a", budget: 25 },
      { title: "issue work" },
    );
    expect(ok).toMatchObject({ bad: false, text: "Work sent to nova (agent_a). Work ID: work_1." });
    expect(ok.carrierLine).toBe("Packet tr_1 (1 step)");

    const spawnArgs = await submitAssign(
      { task: "Spawn it", agentId: "", spawnName: "atlas", budget: "" },
      (async () => ({
        traveler: null,
        answer: { ok: true, workId: "work_2", agentName: "atlas" },
        carrier: "unavailable" as const,
      })) as unknown as typeof travelerCall,
    );
    expect(spawnArgs.bad).toBe(false);
    expect(spawnArgs.carrierLine).toContain("no relay route");

    const refused = await submitAssign(
      { task: "Bad", agentId: "ghost", spawnName: "", budget: "" },
      (async () => ({
        traveler: null,
        answer: { ok: false, code: "E_AGENT_ABSENT", error: "No agent with id ghost" },
        carrier: "landed" as const,
      })) as unknown as typeof travelerCall,
    );
    expect(refused.bad).toBe(true);
    expect(refused.text).toContain("E_AGENT_ABSENT");
    expect(refused.text).toContain("No agent with id ghost");

    const carriedRefusal = await submitAssign(
      { task: "Carried", agentId: "agent_a", spawnName: "", budget: "" },
      (async () => {
        const err = new ApiError("The pod refused this request: E_FORBIDDEN", "refused", 403) as ApiError & {
          traveler?: { id: string; steps: unknown[] };
        };
        err.traveler = { id: "tr_2", steps: [{}, {}] };
        throw err;
      }) as unknown as typeof travelerCall,
    );
    expect(carriedRefusal.bad).toBe(true);
    expect(carriedRefusal.carrierLine).toBe("Packet tr_2 (2 steps)");

    const blank = await submitAssign(
      { task: "  ", agentId: "", spawnName: "", budget: "" },
      vi.fn() as unknown as typeof travelerCall,
    );
    expect(blank.bad).toBe(true);
    expect(blank.text).toBe("Add a task to send.");
  });
});
