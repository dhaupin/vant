import { afterEach, describe, expect, it, vi } from "vitest";
import { onRequestGet as getExport } from "../functions/api/compliance/export";
import { CODES } from "../functions/lib/adapter-contract.cjs";
import { breakerNote } from "../functions/lib/bridge";
import type { PagesContext } from "../functions/types";

/**
 * Hardening pins for the compliance export's answer gate.
 *
 * The pod door answers a returned refusal with HTTP 200 and
 * `{ result: { ..., isError: true } }` (lib/mcp.js round 115), and a
 * guest response cap with HTTP 200 and a `{ truncated: true, code:
 * 'E_GUEST_RESPONSE_CAPPED', preview }` marker. Neither is evidence: the
 * adapter must fail closed with E_ADAPTER_UPSTREAM_REFUSED instead of
 * stamping the query `ok: true` and digesting it as proof.
 */

type JsonRecord = Record<string, unknown>;

let ipCounter = 0;

function makeContext(
  property: string,
  originEnv: Record<string, unknown>,
  token = "Bearer test-token-value",
): PagesContext {
  ipCounter += 1;
  return {
    request: new Request(`https://dash.example/api/compliance/export?p=${property}&pack=iso27001-baseline`, {
      headers: {
        Authorization: token,
        "CF-Connecting-IP": `203.0.113.${(ipCounter % 200) + 1}`,
      },
    }),
    env: {
      VANT_EDGE_RATE_PER_MIN: "10000",
      [`VANT_PROPERTY_${property.toUpperCase().replace(/-/g, "_")}_ORIGIN`]: "https://pod.example",
      ...originEnv,
    },
    params: {},
  } as unknown as PagesContext;
}

function stubPodAnswer(result: unknown) {
  const spy = vi.fn(async () =>
    new Response(JSON.stringify({ result }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    }),
  );
  vi.stubGlobal("fetch", spy);
  return spy;
}

async function run(property: string, result: unknown) {
  const fetchSpy = stubPodAnswer(result);
  try {
    const res = await getExport(makeContext(property, {}));
    const body = (await res.json()) as JsonRecord;
    return { res, body, calls: fetchSpy.mock.calls.length };
  } finally {
    // a refused answer must not leave breaker failures behind for the next case
    breakerNote(property, true);
  }
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("compliance export hardening: returned refusals are not evidence", () => {
  it("fails closed on a returned refusal result marked isError", async () => {
    const { res, body, calls } = await run("hard-refusal-flag", {
      ok: false,
      isError: true,
      code: "E_GUEST_READ_BUDGET",
      error: "guest read budget exhausted for this window",
    });
    expect(calls).toBe(1);
    expect(res.status).toBe(403);
    expect(body.error).toBe(CODES.UPSTREAM_REFUSED);
    expect(String(body.detail)).toContain("E_GUEST_READ_BUDGET");
    // the free-text message is never echoed
    expect(JSON.stringify(body)).not.toContain("guest read budget exhausted");
    expect(JSON.stringify(body)).not.toContain("test-token-value");
  });

  it("fails closed on the door's schema refusal (error is the code, no ok field)", async () => {
    const { res, body } = await run("hard-schema-refusal", {
      isError: true,
      error: "MCP_INPUT_INVALID",
      tool: "vant_audit_list",
      problems: ["limit must be a number"],
    });
    expect(res.status).toBe(403);
    expect(body.error).toBe(CODES.UPSTREAM_REFUSED);
    expect(String(body.detail)).toContain("MCP_INPUT_INVALID");
    expect(JSON.stringify(body)).not.toContain("limit must be a number");
  });

  it("fails closed on the guest response cap marker instead of digesting the preview", async () => {
    const { res, body } = await run("hard-cap-marker", {
      truncated: true,
      code: "E_GUEST_RESPONSE_CAPPED",
      bytes: 300000,
      maxBytes: 262144,
      preview: "only the first bytes of the real answer",
    });
    expect(res.status).toBe(403);
    expect(body.error).toBe(CODES.UPSTREAM_REFUSED);
    expect(String(body.detail)).toContain("E_GUEST_RESPONSE_CAPPED");
    expect(JSON.stringify(body)).not.toContain("only the first bytes");
  });

  it("still exports an ordinary answer, including one with ok:true and truncated:false", async () => {
    ipCounter += 1;
    const fetchSpy = stubPodAnswer({ ok: true, truncated: false, answered: true });
    const res = await getExport(makeContext("hard-ordinary", {}));
    expect(fetchSpy).toHaveBeenCalledTimes(4);
    expect(res.status).toBe(200);
    const body = (await res.json()) as JsonRecord;
    expect(body.digest).toMatch(/^sha256:[a-f0-9]{64}$/);
    const controls = body.controls as Array<{ queries: Array<{ ok: boolean }> }>;
    expect(controls.flatMap((c) => c.queries).every((q) => q.ok === true)).toBe(true);
  });

  it("names a pod 401 on an evidence query and tells the operator to bind a seat", async () => {
    ipCounter += 1;
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        new Response(
          JSON.stringify({ jsonrpc: "2.0", error: { code: -32001, message: "Unauthorized" }, id: null }),
          { status: 401, headers: { "Content-Type": "application/json" } },
        ),
      ),
    );
    try {
      const res = await getExport(makeContext("hard-401", {}));
      const body = (await res.json()) as JsonRecord;
      expect(body.error).toBe(CODES.UPSTREAM_REFUSED);
      expect(String(body.detail)).toContain("401");
      expect(String(body.detail)).toContain("Bind a seat again in Settings");
      expect(JSON.stringify(body)).not.toContain("test-token-value");
    } finally {
      breakerNote("hard-401", true);
    }
  });
});
