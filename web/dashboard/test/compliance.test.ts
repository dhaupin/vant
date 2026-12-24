import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { onRequestGet as getCatalog } from "../functions/api/compliance";
import { onRequestGet as getExport } from "../functions/api/compliance/export";
import {
  ADAPTER,
  CONTRACT_VERSION,
  CODES,
  EGRESS,
  EXPORT_SCHEMA,
  READ_ONLY_TOOLS,
  canonicalJson,
  validatePack,
} from "../functions/lib/adapter-contract.cjs";
import { loadedPacks } from "../functions/lib/compliance";
import type { PagesContext } from "../functions/types";

/**
 * Pins for the read-only compliance adapter proof (ADR 0011).
 *
 * Covers the versioned contract (vant-adapters/1), the declarative
 * pack validator, the vendored bundle parity, the public catalog, and
 * the fail-closed export handler. The export tests stub global fetch so
 * no pod or network is touched.
 */

const ROOT = path.resolve(__dirname, "../../..");
const PACK_DIR = path.join(ROOT, "compliance-packs", "public", "iso27001-baseline");
const BUNDLE_FILE = path.join(ROOT, "web", "dashboard", "functions", "lib", "compliance-packs.json");
const BUNDLE_PIN = BUNDLE_FILE + ".sha256";

type JsonRecord = Record<string, unknown>;

let ipCounter = 0;

function makeContext(
  url: string,
  env: Record<string, unknown> = {},
  headers: Record<string, string> = {},
): PagesContext {
  ipCounter += 1;
  const merged: Record<string, string> = { ...headers };
  if (!Object.keys(merged).some((key) => key.toLowerCase() === "cf-connecting-ip")) {
    merged["CF-Connecting-IP"] = `203.0.113.${(ipCounter % 200) + 1}`;
  }
  return {
    request: new Request(url, { headers: merged }),
    env: { VANT_EDGE_RATE_PER_MIN: "10000", ...env },
    params: {},
  } as unknown as PagesContext;
}

function envFor(property: string, origin: string): Record<string, unknown> {
  return { [`VANT_PROPERTY_${property.toUpperCase().replace(/-/g, "_")}_ORIGIN`]: origin };
}

function stubFetch(
  handler: (url: string, init: RequestInit, body: JsonRecord) => Response | Promise<Response>,
) {
  const calls: Array<{ url: string; headers: Headers; body: JsonRecord }> = [];
  const spy = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const headers = new Headers(init?.headers as HeadersInit | undefined);
    const body = JSON.parse(String(init?.body ?? "{}")) as JsonRecord;
    calls.push({ url, headers, body });
    return handler(url, init ?? {}, body);
  });
  vi.stubGlobal("fetch", spy);
  return { calls, spy };
}

function okPod(): (url: string, init: RequestInit, body: JsonRecord) => Response {
  return (_url, _init, body) =>
    new Response(JSON.stringify({ result: { tool: body.tool, answered: true } }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
}

async function sourcePack(): Promise<{ packJson: JsonRecord; manifest: JsonRecord }> {
  const packJson = JSON.parse(fs.readFileSync(path.join(PACK_DIR, "pack.json"), "utf8")) as JsonRecord;
  const source = fs.readFileSync(path.join(PACK_DIR, "evidence.mjs"), "utf8");
  const mod = (await import(
    `data:text/javascript;base64,${Buffer.from(source, "utf8").toString("base64")}`
  )) as { default: JsonRecord };
  return { packJson, manifest: mod.default };
}

function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("compliance pack contract", () => {
  it("accepts the shipped declarative pack and maps its controls to read-only tools", async () => {
    const { packJson, manifest } = await sourcePack();
    const checked = validatePack(manifest);
    expect(checked.ok).toBe(true);
    if (!checked.ok) return;
    expect(checked.pack.id).toBe(packJson.name);
    expect(checked.pack.controls).toHaveLength(3);
    const queries = checked.pack.controls.flatMap((control) => control.queries);
    expect(queries).toHaveLength(4);
    for (const query of queries) {
      expect(READ_ONLY_TOOLS).toContain(query.tool);
    }
    expect(queries.map((query) => query.tool)).toEqual([
      "vant_vaf_status",
      "qos_status",
      "vant_audit_list",
      "guest_list",
    ]);
  });

  it("ships the same pack data in the bundle the dashboard functions import", async () => {
    const { packJson, manifest } = await sourcePack();
    const checked = validatePack(manifest);
    if (!checked.ok) throw new Error(checked.error);
    const expected = {
      packs: [{ version: packJson.version, manifest: checked.pack }],
    };
    const bundled = fs.readFileSync(BUNDLE_FILE, "utf8");
    expect(bundled).toBe(JSON.stringify(expected, null, 2) + "\n");
    const sha = crypto.createHash("sha256").update(bundled).digest("hex");
    const pin = fs.readFileSync(BUNDLE_PIN, "utf8").trim().split(/\s+/)[0];
    expect(pin).toBe(sha);
    expect(loadedPacks().map((pack) => pack.manifest.id)).toEqual(["iso27001-baseline"]);
  });

  it("refuses non-declarative or out-of-contract packs with E_PACK_SHAPE", async () => {
    const { manifest } = await sourcePack();
    const cases: Array<[string, (draft: JsonRecord) => void, RegExp]> = [
      ["wrong schema", (draft) => { draft.schema = "vant-compliance-pack/2"; }, /schema/],
      ["unknown top-level field", (draft) => { draft.run = "code"; }, /unexpected field/],
      ["removed retention field", (draft) => { draft.retentionDays = 90; }, /unexpected field/],
      ["control command field", (draft) => {
        (draft.controls as JsonRecord[])[0].handler = "exec";
      }, /unexpected field/],
      ["write tool", (draft) => {
        ((draft.controls as JsonRecord[])[0].queries as JsonRecord[])[0].tool = "vant_connector_connect";
      }, /allowlist/],
      ["function in args", (draft) => {
        ((draft.controls as JsonRecord[])[0].queries as JsonRecord[])[0].args = { limit: () => 1 };
      }, /JSON values/],
      ["duplicate query id", (draft) => {
        const queries = (draft.controls as JsonRecord[])[0].queries as JsonRecord[];
        queries[1].id = queries[0].id;
      }, /duplicate query id/],
      ["too many queries", (draft) => {
        const control = (draft.controls as JsonRecord[])[0];
        const queries = control.queries as JsonRecord[];
        for (let i = 0; i < 9; i += 1) {
          queries.push({ id: `extra-${i}`, tool: "vant_health", args: {} });
        }
      }, /more than/],
    ];
    for (const [label, mutate, pattern] of cases) {
      const draft = clone(manifest);
      mutate(draft);
      const checked = validatePack(draft);
      expect(checked.ok, label).toBe(false);
      if (!checked.ok) {
        expect(checked.code).toBe(CODES.PACK_SHAPE);
        expect(checked.error).toMatch(pattern);
      }
    }
  });

  it("keeps ADAPTER read-only and bounded, with canonical JSON stable across key order", () => {
    expect(ADAPTER.kind).toBe("read-only");
    expect(ADAPTER.scopes).toEqual(["read"]);
    expect(ADAPTER.endpoints).toEqual(["/mcp/exec"]);
    expect(ADAPTER.audit).toBe(true);
    expect(ADAPTER.egress.maxQueriesPerExport).toBe(EGRESS.maxQueriesPerExport);
    expect(ADAPTER.tools).toEqual(READ_ONLY_TOOLS);
    expect(READ_ONLY_TOOLS).not.toContain("vant_connector_connect");
    expect(canonicalJson({ b: 1, a: { y: true, x: [2, 1] } })).toBe(
      '{"a":{"x":[2,1],"y":true},"b":1}',
    );
  });
});

describe("GET /api/compliance", () => {
  it("lists the installed pack and adapter without leaking origins or tokens", async () => {
    const res = await getCatalog(
      makeContext("https://dash.example/api/compliance", {
        VANT_PROPERTY_LOCAL_ORIGIN: "https://secret-origin.example",
      }),
    );
    expect(res.status).toBe(200);
    const raw = await res.text();
    expect(raw).not.toContain("secret-origin.example");
    const body = JSON.parse(raw) as JsonRecord;
    expect(body.contract).toBe(CONTRACT_VERSION);
    expect((body.adapter as JsonRecord).id).toBe("readonly-evidence");
    const packs = body.packs as JsonRecord[];
    expect(packs).toHaveLength(1);
    expect(packs[0].id).toBe("iso27001-baseline");
    expect((packs[0].controls as JsonRecord[]).map((control) => control.id)).toEqual([
      "A.8.16",
      "A.8.15",
      "A.5.15",
    ]);
    expect((packs[0].controls as JsonRecord[])[0].queries).toEqual([
      { id: "vaf-posture", tool: "vant_vaf_status" },
      { id: "qos-posture", tool: "qos_status" },
    ]);
  });
});

describe("GET /api/compliance/export", () => {
  it("runs only the allowlisted read-only queries and returns a digest-stamped export", async () => {
    const { calls } = stubFetch(okPod());
    const res = await getExport(
      makeContext(
        "https://dash.example/api/compliance/export?p=work&pack=iso27001-baseline",
        envFor("work", "https://pod.example"),
        { Authorization: "Bearer test-token-value" },
      ),
    );
    expect(res.status).toBe(200);
    expect(res.headers.get("Cache-Control")).toBe("no-store");
    const body = (await res.json()) as JsonRecord;
    expect(body.contract).toBe(CONTRACT_VERSION);
    expect(body.schema).toBe(EXPORT_SCHEMA);
    expect(body.property).toBe("work");
    expect((body.pack as JsonRecord).id).toBe("iso27001-baseline");
    expect(body.controls).toHaveLength(3);
    expect(body.digest).toMatch(/^sha256:[a-f0-9]{64}$/);
    expect(String(body.attestation)).toMatch(/not a compliance certificate/i);

    const raw = JSON.stringify(body);
    expect(raw).not.toContain("test-token-value");
    expect(raw).not.toContain("pod.example");

    expect(calls).toHaveLength(4);
    for (const call of calls) {
      expect(call.url).toBe("https://pod.example/mcp/exec");
      expect(call.headers.get("Authorization")).toBe("Bearer test-token-value");
      expect(call.headers.get("Content-Type")).toBe("application/json");
      expect(READ_ONLY_TOOLS).toContain(call.body.tool);
      expect(typeof call.body.args).toBe("object");
    }
    expect(calls.map((call) => call.body.tool)).toEqual([
      "vant_vaf_status",
      "qos_status",
      "vant_audit_list",
      "guest_list",
    ]);
    expect(calls[2].body.args).toEqual({ limit: 25 });

    const firstQuery = ((body.controls as JsonRecord[])[0].queries as JsonRecord[])[0];
    expect(firstQuery).toMatchObject({ id: "vaf-posture", tool: "vant_vaf_status", ok: true });
    expect(firstQuery.evidence).toEqual({ tool: "vant_vaf_status", answered: true });

    const { digest, ...unsigned } = body;
    const recomputed =
      "sha256:" + crypto.createHash("sha256").update(canonicalJson(unsigned), "utf8").digest("hex");
    expect(digest).toBe(recomputed);
  });

  it("refuses invalid ids and an unknown pack before any pod call", async () => {
    const { calls } = stubFetch(okPod());

    const badProperty = await getExport(
      makeContext("https://dash.example/api/compliance/export?p=BAD!&pack=iso27001-baseline"),
    );
    expect(badProperty.status).toBe(400);
    expect(((await badProperty.json()) as JsonRecord).error).toBe(CODES.PROPERTY_INVALID);

    const badPack = await getExport(
      makeContext("https://dash.example/api/compliance/export?pack=Bad%20Pack"),
    );
    expect(badPack.status).toBe(400);
    expect(((await badPack.json()) as JsonRecord).error).toBe(CODES.PACK_ID_INVALID);

    const unknown = await getExport(
      makeContext(
        "https://dash.example/api/compliance/export?pack=missing-pack",
        envFor("local", "https://pod.example"),
        { Authorization: "Bearer token" },
      ),
    );
    expect(unknown.status).toBe(404);
    expect(((await unknown.json()) as JsonRecord).error).toBe(CODES.PACK_UNKNOWN);
    expect(calls).toHaveLength(0);
  });

  it("fails closed when the property origin or pod token is missing", async () => {
    const { calls } = stubFetch(okPod());

    const noOrigin = await getExport(
      makeContext("https://dash.example/api/compliance/export?p=local&pack=iso27001-baseline", {}, {
        Authorization: "Bearer token",
      }),
    );
    expect(noOrigin.status).toBe(503);
    const noOriginBody = (await noOrigin.json()) as JsonRecord;
    expect(noOriginBody.error).toBe(CODES.PROPERTY_UNCONFIGURED);
    expect(String(noOriginBody.detail)).toContain("VANT_PROPERTY_LOCAL_ORIGIN");

    const noToken = await getExport(
      makeContext(
        "https://dash.example/api/compliance/export?p=local&pack=iso27001-baseline",
        envFor("local", "https://pod.example"),
      ),
    );
    expect(noToken.status).toBe(401);
    expect(((await noToken.json()) as JsonRecord).error).toBe(CODES.NO_TOKEN);
    expect(calls).toHaveLength(0);
  });

  it("returns typed refusals for pod refusals, bad shapes, large answers and transport errors", async () => {
    const run = async (property: string, handler: Parameters<typeof stubFetch>[0]) => {
      const { calls } = stubFetch(handler);
      const res = await getExport(
        makeContext(
          `https://dash.example/api/compliance/export?p=${property}&pack=iso27001-baseline`,
          envFor(property, "https://pod.example"),
          { Authorization: "Bearer token-value" },
        ),
      );
      const body = (await res.json()) as JsonRecord;
      return { res, body, calls };
    };

    const httpRefusal = await run("case-http", () =>
      new Response(JSON.stringify({ error: "FORBIDDEN" }), { status: 403 }),
    );
    expect(httpRefusal.res.status).toBe(403);
    expect(httpRefusal.body.error).toBe(CODES.UPSTREAM_REFUSED);
    expect(String(httpRefusal.body.detail)).toContain("FORBIDDEN");
    expect(httpRefusal.calls).toHaveLength(1);

    const rpcRefusal = await run("case-rpc", () =>
      new Response(JSON.stringify({ error: { code: "PERMISSION_DENIED", message: "keep this private" } }), {
        status: 200,
      }),
    );
    expect(rpcRefusal.res.status).toBe(403);
    expect(rpcRefusal.body.error).toBe(CODES.UPSTREAM_REFUSED);
    expect(String(rpcRefusal.body.detail)).toContain("PERMISSION_DENIED");
    expect(JSON.stringify(rpcRefusal.body)).not.toContain("keep this private");
    expect(JSON.stringify(rpcRefusal.body)).not.toContain("token-value");

    const podRefusal = (status: number, message: string, reasonCode: string) => () =>
      new Response(
        JSON.stringify({
          jsonrpc: "2.0",
          error: { code: -32600, message, reasonCode },
          id: null,
        }),
        { status },
      );

    const realPodRefusal = await run(
      "case-pod",
      podRefusal(403, "guest management is admin-only — a guest can never manage guests", "E_GUEST_ADMIN"),
    );
    expect(realPodRefusal.res.status).toBe(403);
    expect(realPodRefusal.body.error).toBe(CODES.UPSTREAM_REFUSED);
    expect(String(realPodRefusal.body.detail)).toContain("E_GUEST_ADMIN");
    expect(JSON.stringify(realPodRefusal.body)).not.toContain("guest management is admin-only");

    const operatorRefusal = await run(
      "case-operator",
      podRefusal(200, 'operator seat does not allow "vant_health"', "E_OPERATOR_TOOL_DENIED"),
    );
    expect(operatorRefusal.res.status).toBe(403);
    expect(operatorRefusal.body.error).toBe(CODES.UPSTREAM_REFUSED);
    expect(String(operatorRefusal.body.detail)).toContain("E_OPERATOR_TOOL_DENIED");
    expect(JSON.stringify(operatorRefusal.body)).not.toContain("operator seat does not allow");

    const badShape = await run("case-shape", () => new Response("not json", { status: 200 }));
    expect(badShape.res.status).toBe(502);
    expect(badShape.body.error).toBe(CODES.UPSTREAM_SHAPE);

    const tooLarge = await run(
      "case-large",
      () => new Response("x".repeat(EGRESS.maxResponseBytes + 1), { status: 200 }),
    );
    expect(tooLarge.res.status).toBe(502);
    expect(tooLarge.body.error).toBe(CODES.RESPONSE_TOO_LARGE);

    const unreachable = await run("case-down", () => {
      throw new Error("network down");
    });
    expect(unreachable.res.status).toBe(502);
    expect(unreachable.body.error).toBe(CODES.UNREACHABLE);
  });

  it("opens the edge breaker after repeated upstream failures and rate-limits per client", async () => {
    const property = "case-breaker";
    const { calls } = stubFetch(() => {
      throw new Error("network down");
    });
    for (let i = 0; i < 5; i += 1) {
      const res = await getExport(
        makeContext(
          `https://dash.example/api/compliance/export?p=${property}&pack=iso27001-baseline`,
          envFor(property, "https://pod.example"),
          { Authorization: "Bearer token" },
        ),
      );
      expect(res.status).toBe(502);
    }
    const blocked = await getExport(
      makeContext(
        `https://dash.example/api/compliance/export?p=${property}&pack=iso27001-baseline`,
        envFor(property, "https://pod.example"),
        { Authorization: "Bearer token" },
      ),
    );
    expect(blocked.status).toBe(503);
    expect(((await blocked.json()) as JsonRecord).error).toBe(CODES.BREAKER);
    expect(calls).toHaveLength(5);

    const limited = makeContext(
      "https://dash.example/api/compliance/export?p=rate-case&pack=missing-pack",
      { VANT_EDGE_RATE_PER_MIN: "1" },
      { "CF-Connecting-IP": "198.51.100.201" },
    );
    const first = await getExport(limited);
    expect(first.status).toBe(404);
    const second = await getExport(limited);
    expect(second.status).toBe(429);
    expect(((await second.json()) as JsonRecord).error).toBe("E_EDGE_THROTTLED");
  });
});
