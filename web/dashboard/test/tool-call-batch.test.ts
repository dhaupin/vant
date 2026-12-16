import { describe, expect, it } from "vitest";
import { requestCopyText, resultView } from "../src/frame/ToolCall";

/**
 * (round 124) The tool-call panel uses classifyRows for array answers.
 *
 * Before the fix an array result was plain success: refusalOf(array) is
 * not-refusal, so the panel rendered the JSON with bad=false and never named
 * the refused rows' status classes or waits.
 *
 * PINS:
 *   B1  array of refused rows -> bad true, one line per refused row with
 *       [CODE STATUS] and its own retry hint (wait only where carried)
 *   B2  mixed array -> bad true, only refused rows get lines; success and
 *       degraded rows are not labelled refused
 *   B3  array with no refused rows -> bad false, byte-identical JSON
 *   B4  single object refusal still uses the returnedRefusalText shape
 *   B5  single success stays plain JSON
 */

describe("ToolCall batch/array result view (round 124)", () => {
  it("B1: an array of refused rows shows each row's status class and retry hint", () => {
    const result = [
      { error: "Rate limit exceeded", code: "RATE_LIMIT_EXCEEDED", retryAfterSeconds: 5 },
      { error: "Listing not found", code: "NOT_FOUND" },
    ];
    const view = resultView(result);
    expect(view.bad).toBe(true);
    expect(view.text).toContain("batch refused — 2 of 2 rows refused");
    expect(view.text).toContain("row 0 refused — [RATE_LIMIT_EXCEEDED 429] (retry after 5s): Rate limit exceeded");
    expect(view.text).toContain("row 1 refused — [NOT_FOUND 404]: Listing not found");
    expect(view.text).not.toMatch(/NOT_FOUND 404\].*retry after/);
    expect(view.text).toContain(JSON.stringify(result, null, 2));
  });

  it("B2: a mixed array reports only its refused rows and does not label success", () => {
    const result = [
      { ok: true, id: "listing_1" },
      { ok: false, code: "ESCROW_LIMIT", error: "Escrow quota exceeded", retryAfterSeconds: 12 },
      { query: "x", results: [], error: "embed down" },
      null,
    ];
    const view = resultView(result);
    expect(view.bad).toBe(true);
    expect(view.text).toContain("batch refused — 1 of 4 rows refused");
    expect(view.text).toContain("row 1 refused — [ESCROW_LIMIT 429] (retry after 12s): Escrow quota exceeded");
    expect(view.text).not.toContain("row 0 refused");
    expect(view.text).not.toContain("row 2 refused");
    expect(view.text).not.toContain("row 3 refused");
  });

  it("B3: an array with no refused rows stays plain success JSON", () => {
    const result = [{ ok: true, id: "a" }, { ok: true, id: "b" }];
    const view = resultView(result);
    expect(view.bad).toBe(false);
    expect(view.text).toBe(JSON.stringify(result, null, 2));
    expect(view.text).not.toContain("refused");
  });

  it("B4: a single returned refusal keeps the existing line and wait", () => {
    const result = { ok: false, code: "E_ESCROW_PENDING", error: "escrow_pending", retryAfterSeconds: 30 };
    const view = resultView(result);
    expect(view.bad).toBe(true);
    expect(view.text).toContain("refused — E_ESCROW_PENDING (retry after 30s): escrow_pending");
  });

  it("B5: a single success stays plain JSON", () => {
    const result = { ok: true, id: "listing_1" };
    const view = resultView(result);
    expect(view.bad).toBe(false);
    expect(view.text).toBe(JSON.stringify(result, null, 2));
  });

  it("builds copy request text with the tool name and parsed args", () => {
    expect(requestCopyText("market_list", '{"title":"x"}')).toBe(
      JSON.stringify({ tool: "market_list", args: { title: "x" } }, null, 2),
    );
    expect(requestCopyText("market_list", "not json")).toBe("market_list not json");
  });
});
