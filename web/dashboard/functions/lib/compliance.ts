import type { PagesContext } from "../types";
import { sanitizeInput } from "@creadev.org/security";
import { qosFetch } from "@creadev.org/qos";
import {
  ADAPTER,
  CONTRACT_VERSION,
  CODES,
  EGRESS,
  EXPORT_SCHEMA,
  READ_ONLY_TOOLS,
  canonicalJson,
  flattenQueries,
  validatePack,
  type CompliancePack,
  type EvidenceQuery,
} from "./adapter-contract.cjs";
import bundled from "./compliance-packs.json";
import {
  breakerGate,
  breakerNote,
  clientIp,
  json,
  originKeyFor,
  podOriginFor,
  podTokenFor,
  rateGate,
} from "./bridge";
import { storeFor } from "./kv";
import { makeLedger, type LedgerKind } from "./ledger";

/**
 * Read-only compliance adapter proof (ADR 0011, contract vant-adapters/1).
 *
 * The dashboard stays a viewer. This module runs server-side in the
 * bridge Worker, reads the bundled declarative packs, and calls ONLY the
 * pod's `/mcp/exec` endpoint with tools on the contract's read-only
 * allowlist. Credentials and pod origins stay server-side. Every export
 * is self-attested evidence with a sha256 digest, never a certificate.
 */

export interface ComplianceCatalogPack {
  id: string;
  version: string;
  title: string;
  description: string;
  standard: { id: string; name: string; scope: string };
  retentionDays: number;
  controls: Array<{
    id: string;
    title: string;
    objective: string;
    queries: Array<{ id: string; tool: string }>;
  }>;
}

export interface ComplianceCatalogPayload {
  contract: string;
  adapter: typeof ADAPTER;
  packs: ComplianceCatalogPack[];
  notice: string;
}

interface LoadedPack {
  id: string;
  version: string;
  manifest: CompliancePack;
}

interface BundledPackRaw {
  id?: unknown;
  version?: unknown;
  manifest?: unknown;
}

const NOTICE =
  "Declarative packs list read-only pod evidence queries. They do not enforce policy or certify compliance.";

const SAFE_CODE = /^[A-Z][A-Z0-9_]{1,63}$/;
const PROPERTY_PATTERN = /^[a-z0-9-]{1,40}$/;
const PACK_PATTERN = /^[a-z0-9][a-z0-9-]{0,63}$/;

class PackShapeError extends Error {
  readonly code = CODES.PACK_SHAPE;
  constructor(message: string) {
    super(message);
    this.name = "PackShapeError";
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function safeId(raw: string, maxLength: number, pattern: RegExp): string | null {
  const checked = sanitizeInput(raw, { maxLength, pattern });
  return checked.valid && typeof checked.sanitized === "string" ? checked.sanitized : null;
}

function ledgerNote(
  context: PagesContext,
  kind: LedgerKind,
  detail: Record<string, string | number>,
): void {
  try {
    void makeLedger(storeFor(context)).append(kind, detail);
  } catch {
    // No KV binding bound: the typed response is the record.
  }
}

let cachedPacks: LoadedPack[] | null = null;

/** Validate every bundled pack against the contract before it can run. */
export function loadedPacks(): LoadedPack[] {
  if (cachedPacks) return cachedPacks;
  const bundle = isRecord(bundled) ? (bundled as Record<string, unknown>) : {};
  const rawPacks = Array.isArray(bundle.packs) ? (bundle.packs as BundledPackRaw[]) : [];
  const out: LoadedPack[] = [];
  for (const raw of rawPacks) {
    if (!isRecord(raw)) throw new PackShapeError("a bundled compliance pack entry is not an object");
    const id = typeof raw.id === "string" ? raw.id : "";
    const version = typeof raw.version === "string" ? raw.version : "";
    const checked = validatePack(raw.manifest);
    if (!checked.ok) throw new PackShapeError(checked.error);
    if (!id || checked.pack.id !== id) {
      throw new PackShapeError("a bundled compliance pack id does not match its manifest");
    }
    out.push({ id, version, manifest: checked.pack });
  }
  cachedPacks = out;
  return out;
}

/** Public catalog: installed pack metadata and adapter capabilities. No secrets. */
export function complianceCatalog(): ComplianceCatalogPayload {
  return {
    contract: CONTRACT_VERSION,
    adapter: ADAPTER,
    packs: loadedPacks().map(({ version, manifest }) => ({
      id: manifest.id,
      version,
      title: manifest.title,
      description: manifest.description,
      standard: manifest.standard,
      retentionDays: manifest.retentionDays,
      controls: manifest.controls.map((control) => ({
        id: control.id,
        title: control.title,
        objective: control.objective,
        queries: control.queries.map((query) => ({ id: query.id, tool: query.tool })),
      })),
    })),
    notice: NOTICE,
  };
}

function packShapeRefusal(error: unknown): Response {
  const detail =
    error instanceof Error && error.message
      ? error.message.slice(0, 200)
      : "A bundled compliance pack is not valid.";
  return json({ error: CODES.PACK_SHAPE, detail }, 500);
}

export function catalogResponse(): Response {
  try {
    return json(complianceCatalog());
  } catch (error) {
    return packShapeRefusal(error);
  }
}

function safeUpstreamCode(body: unknown): string | null {
  if (!isRecord(body)) return null;
  const err = body.error;
  if (typeof err === "string" && SAFE_CODE.test(err)) return err;
  if (isRecord(err)) {
    if (typeof err.code === "string" && SAFE_CODE.test(err.code)) return err.code;
    if (isRecord(err.data) && typeof err.data.code === "string" && SAFE_CODE.test(err.data.code)) {
      return err.data.code;
    }
  }
  return null;
}

type ToolCall =
  | { ok: true; result: unknown }
  | {
      ok: false;
      status: number;
      code: string;
      detail: string;
      kind: "refused" | "upstream";
    };

async function callReadTool(
  origin: string,
  token: string,
  query: EvidenceQuery,
): Promise<ToolCall> {
  const endpoint = ADAPTER.endpoints[0] ?? "/mcp/exec";
  let res: Response;
  try {
    res = await qosFetch(origin + endpoint, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({ tool: query.tool, args: query.args }),
      timeout: EGRESS.timeoutMs,
      retries: EGRESS.retries,
    });
  } catch {
    return {
      ok: false,
      status: 502,
      code: CODES.UNREACHABLE,
      detail: "The pod did not answer the evidence query.",
      kind: "upstream",
    };
  }

  let text: string;
  try {
    text = await res.text();
  } catch {
    return {
      ok: false,
      status: 502,
      code: CODES.UNREACHABLE,
      detail: "The pod answer could not be read.",
      kind: "upstream",
    };
  }

  if (new TextEncoder().encode(text).length > EGRESS.maxResponseBytes) {
    return {
      ok: false,
      status: 502,
      code: CODES.RESPONSE_TOO_LARGE,
      detail: "The pod answer exceeded the evidence export size limit.",
      kind: "upstream",
    };
  }

  if (!res.ok) {
    let code: string | null = null;
    try {
      code = safeUpstreamCode(JSON.parse(text));
    } catch {
      code = null;
    }
    if (res.status === 401 || res.status === 403) {
      return {
        ok: false,
        status: 403,
        code: CODES.UPSTREAM_REFUSED,
        detail: code
          ? `The pod refused the evidence query (${code}).`
          : "The pod refused the evidence query for this seat.",
        kind: "refused",
      };
    }
    return {
      ok: false,
      status: 502,
      code: CODES.UPSTREAM_ERROR,
      detail: `The pod answered the evidence query with HTTP ${res.status}.`,
      kind: res.status >= 500 ? "upstream" : "refused",
    };
  }

  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    return {
      ok: false,
      status: 502,
      code: CODES.UPSTREAM_SHAPE,
      detail: "The pod sent an evidence answer this adapter could not read.",
      kind: "upstream",
    };
  }

  if (!isRecord(body)) {
    return {
      ok: false,
      status: 502,
      code: CODES.UPSTREAM_SHAPE,
      detail: "The pod sent an evidence answer this adapter could not read.",
      kind: "upstream",
    };
  }

  if (body.error !== undefined) {
    const code = safeUpstreamCode(body);
    return {
      ok: false,
      status: 403,
      code: CODES.UPSTREAM_REFUSED,
      detail: code
        ? `The pod refused the evidence query (${code}).`
        : "The pod refused the evidence query for this seat.",
      kind: "refused",
    };
  }

  if (!("result" in body)) {
    return {
      ok: false,
      status: 502,
      code: CODES.UPSTREAM_SHAPE,
      detail: "The pod sent an evidence answer this adapter could not read.",
      kind: "upstream",
    };
  }

  return { ok: true, result: body.result };
}

async function sha256Hex(input: string): Promise<string> {
  const bytes = new TextEncoder().encode(input);
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(digest))
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
}

/**
 * GET /api/compliance/export?pack=<id>&p=<property>
 *
 * Runs only the read-only allowlisted queries a pack declares. Fails
 * closed with a typed code on a bad id, missing origin or token, open
 * breaker, refused tool, oversized or unreadable answer, or pod refusal.
 */
export async function exportEvidence(context: PagesContext): Promise<Response> {
  const request = context.request;
  const budget = rateGate(context, "compliance-export", clientIp(request));
  if (budget) return budget;

  let propertyLabel = "invalid";
  const refuse = (
    status: number,
    code: string,
    detail: string,
    extra: Record<string, unknown> = {},
  ): Response => {
    ledgerNote(context, "adapter.refused", { property: propertyLabel, status, code });
    return json({ error: code, detail, ...extra }, status);
  };

  const url = new URL(request.url);
  const rawProperty = url.searchParams.get("p") ?? "local";
  const property = safeId(rawProperty, 40, PROPERTY_PATTERN);
  if (!property) {
    return refuse(400, CODES.PROPERTY_INVALID, "The property id is not valid.");
  }
  propertyLabel = property;

  const rawPackId = url.searchParams.get("pack") ?? "";
  const packId = safeId(rawPackId, 64, PACK_PATTERN);
  if (!packId) {
    return refuse(400, CODES.PACK_ID_INVALID, "Choose a declared compliance pack.");
  }

  let pack: LoadedPack | undefined;
  try {
    pack = loadedPacks().find((entry) => entry.id === packId);
  } catch (error) {
    ledgerNote(context, "adapter.refused", {
      property,
      status: 500,
      code: CODES.PACK_SHAPE,
    });
    return packShapeRefusal(error);
  }
  if (!pack) {
    return refuse(404, CODES.PACK_UNKNOWN, `No compliance pack named ${packId} is installed.`);
  }

  const origin = podOriginFor(context, property);
  if (!origin) {
    return refuse(
      503,
      CODES.PROPERTY_UNCONFIGURED,
      `${originKeyFor(property)} is not configured for this property.`,
    );
  }

  const token = await podTokenFor(context, request, property);
  if (!token) {
    return refuse(401, CODES.NO_TOKEN, "This seat has no pod token for the requested property.");
  }

  const gate = breakerGate(property);
  if (!gate.allow) {
    return refuse(503, CODES.BREAKER, gate.reason ?? "The edge breaker is open for this property.");
  }

  const queries = flattenQueries(pack.manifest);
  if (queries.length > EGRESS.maxQueriesPerExport) {
    return refuse(500, CODES.PACK_SHAPE, "The pack has more queries than the adapter allows.");
  }

  const collected: Array<{ controlId: string; query: EvidenceQuery; result: unknown }> = [];
  for (const { controlId, query } of queries) {
    if (!READ_ONLY_TOOLS.includes(query.tool)) {
      return refuse(500, CODES.TOOL_REFUSED, "A pack named a tool outside the read-only allowlist.", {
        query: query.id,
      });
    }
    const call = await callReadTool(origin, token, query);
    if (!call.ok) {
      breakerNote(property, call.kind === "refused");
      return refuse(call.status, call.code, call.detail, { query: query.id, tool: query.tool });
    }
    collected.push({ controlId, query, result: call.result });
  }
  breakerNote(property, true);

  const controls = pack.manifest.controls.map((control) => ({
    id: control.id,
    title: control.title,
    objective: control.objective,
    queries: collected
      .filter((item) => item.controlId === control.id)
      .map(({ query, result }) => ({
        id: query.id,
        tool: query.tool,
        args: query.args,
        ok: true,
        evidence: result,
      })),
  }));

  const unsigned = {
    contract: CONTRACT_VERSION,
    schema: EXPORT_SCHEMA,
    pack: {
      id: pack.id,
      version: pack.version,
      title: pack.manifest.title,
      standard: pack.manifest.standard,
      retentionDays: pack.manifest.retentionDays,
      notice: pack.manifest.notice,
    },
    property,
    generatedAt: new Date().toISOString(),
    controls,
    attestation:
      "Self-attested evidence read from the pod through allow-listed read-only tools. This export is not a compliance certificate.",
  };
  const digest = await sha256Hex(canonicalJson(unsigned));
  ledgerNote(context, "adapter.export", {
    pack: pack.id,
    property,
    controls: controls.length,
    queries: queries.length,
  });
  return json({ ...unsigned, digest: `sha256:${digest}` }, 200, { "Cache-Control": "no-store" });
}
