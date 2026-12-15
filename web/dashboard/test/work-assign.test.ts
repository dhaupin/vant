import { describe, expect, it } from "vitest";
import { workAnswerView } from "../src/modules/work/assign-form";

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
});
