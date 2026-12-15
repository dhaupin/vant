import { describe, expect, it } from "vitest";
import { classifyRows, refusalOf } from "../src/lib/status-result";

describe("classifyRows (round 123)", () => {
  it("gives every refused array row its own status class and retry hint", () => {
    const out = classifyRows([
      { error: "Rate limit exceeded", code: "RATE_LIMIT_EXCEEDED", retryAfterSeconds: 5 },
      { error: "Listing not found", code: "NOT_FOUND" },
    ]);
    expect(out.batch).toBe(true);
    expect(out.total).toBe(2);
    expect(out.refused).toBe(2);
    expect(out.rows).toEqual([
      {
        index: 0,
        refusal: true,
        code: "RATE_LIMIT_EXCEEDED",
        status: 429,
        detail: "Rate limit exceeded",
        retryAfterSeconds: 5,
      },
      {
        index: 1,
        refusal: true,
        code: "NOT_FOUND",
        status: 404,
        detail: "Listing not found",
        retryAfterSeconds: null,
      },
    ]);
  });

  it("keeps mixed rows conservative and counts only refused rows", () => {
    const out = classifyRows([
      { ok: true, id: "l1" },
      { ok: false, code: "ESCROW_LIMIT", retryAfterSeconds: 12 },
      { query: "x", results: [], error: "embed down" },
      null,
      { error: "MCP_INPUT_INVALID", tool: "x", problems: ["missing"] },
      [{ ok: false, code: "NOT_FOUND" }],
    ]);
    expect(out.batch).toBe(true);
    expect(out.total).toBe(6);
    expect(out.refused).toBe(2);
    expect(out.rows.map((r) => r.index)).toEqual([0, 1, 2, 3, 4, 5]);
    expect(out.rows[0].refusal).toBe(false);
    expect(out.rows[0].status).toBe(200);
    expect(out.rows[1]).toMatchObject({
      refusal: true,
      code: "ESCROW_LIMIT",
      status: 429,
      retryAfterSeconds: 12,
    });
    expect(out.rows[2].refusal).toBe(false);
    expect(out.rows[3].refusal).toBe(false);
    expect(out.rows[4]).toMatchObject({
      refusal: true,
      code: "MCP_INPUT_INVALID",
      status: 400,
      retryAfterSeconds: null,
    });
    expect(out.rows[5].refusal).toBe(false);
  });

  it("wraps a non-array input as one row and gives refusalOf a status", () => {
    const out = classifyRows({ error: "Vote identity mismatch", code: "E_IDENTITY_MISMATCH" });
    expect(out.batch).toBe(false);
    expect(out.total).toBe(1);
    expect(out.refused).toBe(1);
    expect(out.rows[0]).toEqual({
      index: 0,
      ...refusalOf({ error: "Vote identity mismatch", code: "E_IDENTITY_MISMATCH" }),
    });
    expect(refusalOf({ ok: true, id: "x" }).status).toBe(200);
    expect(refusalOf({ error: "x" }).status).toBe(500);
  });
});
