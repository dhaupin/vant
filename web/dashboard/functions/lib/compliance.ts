import type { PagesContext } from "../types";
import { sanitizeInput } from "@creadev.org/security";
import { qosFetch } from "@creadev.org/qos";
import {
  ADAPTER,
  CONTRACT_VERSION,
  CODES,
  EGRESS,
  EXPORT_SCHEMA,
  canonicalJson,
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
}

interface LoadedPack {
  version: string;
  manifest: CompliancePack;
}

interface BundledPackRaw {
  version?: unknown;
  manifest?: unknown;
}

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
    if (typeof raw.version !== "string" || !raw.version) {
      throw new PackShapeError("a bundled compliance pack entry has no version");
    }
    const checked = validatePack(raw.manifest);
    if (!checked.ok) throw new PackShapeError(checked.error);
    out.push({ version: raw.version, manifest: checked.pack });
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
      controls: manifest.controls.map((control) => ({
        id: control.id,
        title: control.title,
        objective: control.objective,
        queries: control.queries.map((query) => ({ id: query.id, tool: query.tool })),
      })),
    })),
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
  if (typeof err === "string") return SAFE_CODE.test(err) ? err : null;
  if (!isRecord(err)) return null;
  const data = isRecord(err.data) ? err.data : {};
  for (const candidate of [err.reasonCode, err.code, data.reasonCode, data.code]) {
    if (typeof candidate === "string" && SAFE_CODE.test(candidate)) return candidate;
  }
  return null;
}

/** The safe reason code on a returned refusal result ({ code, reasonCode, error }). */
function refusalCode(result: Record<string, unknown>): string | null {
  for (const candidate of [result.reasonCode, result.code]) {
    if (typeof candidate === "string" && SAFE_CODE.test(candidate)) return candidate;
  }
  return safeUpstreamCode(result);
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

const UNREADABLE_ANSWER = "The pod sent an evidence answer this adapter could not read.";

type CappedText =
  | { ok: true; text: string }
  | { ok: false; reason: "too_large" | "unreadable" };

/** Read a pod answer while counting bytes against the export cap. An
 *  oversized declared length refuses before any read; a streamed body is
 *  cancelled the moment it crosses the cap instead of being buffered whole. */
async function readCappedText(res: Response, maxBytes: number): Promise<CappedText> {
  const declaredRaw = res.headers?.get?.("content-length") ?? null;
  if (declaredRaw !== null && /^\d+$/.test(declaredRaw.trim()) && Number(declaredRaw) > maxBytes) {
    try {
      await res.body?.cancel();
    } catch {
      // body already closed
    }
    return { ok: false, reason: "too_large" };
  }
  if (!res.body || typeof res.body.getReader !== "function") {
    try {
      const text = await res.text();
      return new TextEncoder().encode(text).byteLength > maxBytes
        ? { ok: false, reason: "too_large" }
        : { ok: true, text };
    } catch {
      return { ok: false, reason: "unreadable" };
    }
  }
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        try {
          await reader.cancel();
        } catch {
          // stream already closed
        }
        return { ok: false, reason: "too_large" };
      }
      chunks.push(value);
    }
  } catch {
    return { ok: false, reason: "unreadable" };
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return { ok: true, text: new TextDecoder().decode(bytes) };
}

async function callReadTool(
  origin: string,
  token: string,
  query: EvidenceQuery,
): Promise<ToolCall> {
  const fail = (
    status: number,
    code: string,
    detail: string,
    kind: "refused" | "upstream",
  ): ToolCall => ({ ok: false, status, code, detail, kind });
  const refused = (code: string | null): ToolCall =>
    fail(
      403,
      CODES.UPSTREAM_REFUSED,
      code
        ? `The pod refused the evidence query (${code}).`
        : "The pod refused the evidence query for this seat.",
      "refused",
    );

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
      // A pod 3xx is a redirect detour, never followed: it could change
      // origin or path while the bearer token is attached to the request.
      redirect: "manual",
    });
  } catch {
    return fail(502, CODES.UNREACHABLE, "The pod did not answer the evidence query.", "upstream");
  }

  if (res.status >= 300 && res.status < 400) {
    try {
      await res.body?.cancel();
    } catch {
      // redirect answer has no readable body
    }
    return fail(
      502,
      CODES.UPSTREAM_ERROR,
      "The pod answered the evidence query with a redirect. The adapter does not follow redirects.",
      "upstream",
    );
  }

  const reading = await readCappedText(res, EGRESS.maxResponseBytes);
  if (!reading.ok) {
    return reading.reason === "too_large"
      ? fail(
          502,
          CODES.RESPONSE_TOO_LARGE,
          "The pod answer exceeded the evidence export size limit.",
          "upstream",
        )
      : fail(502, CODES.UNREACHABLE, "The pod answer could not be read.", "upstream");
  }
  const text = reading.text;

  if (!res.ok) {
    let code: string | null = null;
    try {
      code = safeUpstreamCode(JSON.parse(text));
    } catch {
      code = null;
    }
    if (res.status === 401) {
      // a bound seat's pod token can expire or be revoked while the dashboard
      // session is alive: name the 401 so the operator knows to bind a seat,
      // not that the evidence query was forbidden
      return fail(
        403,
        CODES.UPSTREAM_REFUSED,
        code
          ? `The pod refused the evidence query with 401 (${code}): the pod credential for this seat is not valid. Bind a seat again in Settings.`
          : "The pod refused the evidence query with 401: the pod credential for this seat is not valid. Bind a seat again in Settings.",
        "refused",
      );
    }
    if (res.status === 403) return refused(code);
    return fail(
      502,
      CODES.UPSTREAM_ERROR,
      `The pod answered the evidence query with HTTP ${res.status}.`,
      res.status >= 500 ? "upstream" : "refused",
    );
  }

  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    return fail(502, CODES.UPSTREAM_SHAPE, UNREADABLE_ANSWER, "upstream");
  }

  if (!isRecord(body)) return fail(502, CODES.UPSTREAM_SHAPE, UNREADABLE_ANSWER, "upstream");
  if (body.error !== undefined) return refused(safeUpstreamCode(body));
  if (!("result" in body)) return fail(502, CODES.UPSTREAM_SHAPE, UNREADABLE_ANSWER, "upstream");

  // The pod door answers a returned refusal with HTTP 200 and
  // `result.isError: true`, and a guest response cap with a
  // `truncated: true, code: E_GUEST_RESPONSE_CAPPED` marker. Neither is
  // evidence: record a refusal, never `ok: true` over a refusal or preview.
  const result = body.result;
  if (
    isRecord(result) &&
    (result.isError === true ||
      result.ok === false ||
      (result.truncated === true && typeof result.code === "string"))
  ) {
    return refused(refusalCode(result));
  }

  return { ok: true, result };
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
 * breaker, oversized or unreadable answer, or pod refusal.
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
    pack = loadedPacks().find((entry) => entry.manifest.id === packId);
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

  const controls: Array<{
    id: string;
    title: string;
    objective: string;
    queries: Array<{
      id: string;
      tool: string;
      args: Record<string, unknown>;
      ok: true;
      evidence: unknown;
    }>;
  }> = [];
  let queryCount = 0;
  for (const control of pack.manifest.controls) {
    const queries: Array<{
      id: string;
      tool: string;
      args: Record<string, unknown>;
      ok: true;
      evidence: unknown;
    }> = [];
    for (const query of control.queries) {
      const call = await callReadTool(origin, token, query);
      if (!call.ok) {
        breakerNote(property, call.kind === "refused");
        return refuse(call.status, call.code, call.detail, { query: query.id, tool: query.tool });
      }
      queryCount += 1;
      queries.push({
        id: query.id,
        tool: query.tool,
        args: query.args,
        ok: true,
        evidence: call.result,
      });
    }
    controls.push({ id: control.id, title: control.title, objective: control.objective, queries });
  }
  breakerNote(property, true);

  const unsigned = {
    contract: CONTRACT_VERSION,
    schema: EXPORT_SCHEMA,
    pack: {
      id: pack.manifest.id,
      version: pack.version,
      title: pack.manifest.title,
      standard: pack.manifest.standard,
    },
    property,
    generatedAt: new Date().toISOString(),
    controls,
    attestation:
      "Self-attested evidence read from the pod through allow-listed read-only tools. This export is not a compliance certificate.",
  };
  const digest = await sha256Hex(canonicalJson(unsigned));
  ledgerNote(context, "adapter.export", {
    pack: pack.manifest.id,
    property,
    controls: controls.length,
    queries: queryCount,
  });
  return json({ ...unsigned, digest: `sha256:${digest}` }, 200, { "Cache-Control": "no-store" });
}
