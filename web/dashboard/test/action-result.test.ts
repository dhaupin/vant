import { describe, expect, it } from "vitest";
import { actionErrorText, actionFailure, actionResult, unwrapResult } from "../src/lib/action-result";

describe("action-result", () => {
  it("unwraps up to two result envelopes", () => {
    expect(unwrapResult({ result: { result: { id: "a1" } } })).toEqual({ id: "a1" });
    expect(unwrapResult({ result: undefined })).toBeUndefined();
  });

  it("turns empty answers into the caller's plain success text", () => {
    expect(actionResult(undefined)).toEqual({
      text: "The pod accepted the action and returned no details.",
      bad: false,
    });
    expect(actionResult(null, { emptyText: "No work is waiting." })).toEqual({
      text: "No work is waiting.",
      bad: false,
    });
    expect(actionResult({}, { emptyText: "Lease accepted." })).toEqual({
      text: "Lease accepted.",
      bad: false,
    });
    expect(actionResult([], { emptyText: "No thread links." })).toEqual({
      text: "No thread links.",
      bad: false,
    });
    expect(actionResult({ result: [] })).toEqual({
      text: JSON.stringify({ result: [] }, null, 2),
      bad: false,
    });
    expect(actionResult(true, { successText: "Saved." })).toEqual({ text: "Saved.", bad: false });
    expect(actionResult(false, { notFoundText: "Not found." })).toEqual({
      text: "Not found.",
      bad: true,
    });
  });

  it("keeps typed refusals bad and lets a known error success through", () => {
    const refused = actionResult({ code: "E_DENIED", error: "no access" });
    expect(refused.bad).toBe(true);
    expect(refused.text).toContain("refused — E_DENIED: no access");

    const cast = actionResult({ cast: false, reason: "identity_mismatch", code: "E_IDENTITY_MISMATCH" });
    expect(cast.bad).toBe(true);
    expect(cast.text).toContain("E_IDENTITY_MISMATCH: identity_mismatch");

    const failed = actionResult(
      { id: "w1", status: "failed", error: "probe-failure", persisted: true },
      { errorIsSuccess: (value) => value.status === "failed" && typeof value.id === "string" },
    );
    expect(failed.bad).toBe(false);
    expect(failed.text).toContain("probe-failure");
    const castSuccess = actionResult({ cast: true, result: { totalVotes: 1 } });
    expect(castSuccess.bad).toBe(false);
    expect(castSuccess.text).toContain('"cast": true');
    expect(castSuccess.text).toContain('"result"');
    expect(
      actionFailure({ id: "w1", status: "failed", error: "probe-failure" }, {
        errorIsSuccess: (value) => value.status === "failed" && typeof value.id === "string",
      }),
    ).toBeNull();
  });

  it("formats thrown errors with their typed code", () => {
    expect(actionErrorText({ code: "E_SUDO", message: "denied" })).toBe("refused — E_SUDO: denied");
    expect(actionErrorText({ message: "offline" })).toBe("offline");
    expect(actionErrorText("boom")).toBe("The pod did not answer.");
  });

  it("treats named false fields as refusals", () => {
    const value = actionResult({ added: false, reason: "lock unavailable" }, { falseFields: ["added"] });
    expect(value.bad).toBe(true);
    expect(value.text).toContain("refused — lock unavailable");
  });

  it("shows a normal object as pretty JSON", () => {
    expect(actionResult({ id: "a1" })).toEqual({
      text: JSON.stringify({ id: "a1" }, null, 2),
      bad: false,
    });
  });
});
