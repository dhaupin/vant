import { z } from "zod";
import {
  getState,
  actions as stateActions,
} from "./state";
import { sealEnvelope, openEnvelope, sealSignature } from "./lib/seal";
import { withBuildStamp } from "./lib/build";
import {
  TRAVEL_WIRE_EVENT,
  localShape,
  mintTraveler,
  type Traveler,
} from "./lib/travel";
import {
  classifyActionError,
  classifyActionResult,
  recordBrowserAction,
} from "./lib/action-trail";
import { RequestGuardError, requestGuard, stableKey } from "./lib/request-guard";

/**
 * The ONE typed client every module uses (prd-web.md 3.3 resp. 4). It
 * speaks ONLY the /api/* proxy contract (3.1) - modules never add Worker
 * routes. The pod door remains the authority; this client renders what
 * comes back and maps typed refusals.
 *
 * (pass 237 rung) The BRIDGE FAMILIES (web/kit/contracts/relay-contract.js
 * r/2: relay.sync | relay.lost | relay.call) land here as the browser
 * consumer: the dashboard pastes INTENT into POST /api/r/relay (the
 * dashboard-relay intake; HMAC-signed SERVER-SIDE — the browser holds
 * no gate secret). The intake translates families onto the pod door's
 * existing verbs and answers the r/2 ack: reply.ok=false carries the
 * typed E_RELAY_* / E_RIDE_* codes; reply.ok=true carries the door answer.
 */

// The exec envelope is intentionally loose here: the DOOR owns shapes.
// We validate only the transport contract (the thing the worker owns).
export const ExecOut = z.object({
  jsonrpc: z.string().optional(),
  id: z.union([z.string(), z.number(), z.null()]).optional(),
  result: z.unknown().optional(),
  error: z
    .object({
      code: z.union([z.number(), z.string()]).optional(),
      message: z.string().optional(),
      data: z.unknown().optional(),
      reasonCode: z.string().optional(),
      retryAfterSeconds: z.union([z.number(), z.string()]).optional(),
    })
    .optional(),
});

export const ToolsOut = z.object({
  tools: z
    .array(
      z.object({
        name: z.string(),
        description: z.string().optional(),
        allowed: z.boolean().optional(),
        guestClass: z.enum(["read", "write", "admin"]).optional(),
      }).passthrough(),
    )
    .optional(),
}).passthrough();

export const HealthOut = z
  .object({
    ok: z.boolean().optional(),
    status: z.union([z.string(), z.number()]).optional(),
  })
  .passthrough();

export interface ApiErrorExtra {
  code?: string;
  requestId?: string;
  retryAfterSeconds?: number;
}

export class ApiError extends Error {
  /** The door's typed refusal code (E_* or a table code like PERMISSION_DENIED). */
  readonly code?: string;
  /** The door's correlation id for this refusal, when the door sent one. */
  readonly requestId?: string;
  /** The door's wait hint in seconds (body retryAfterSeconds, else the Retry-After header). */
  readonly retryAfterSeconds?: number;
  constructor(
    message: string,
    readonly kind:
      | "network" // unreachable (breaker / offline / no functions)
      | "refused" // typed door refusal surfaced by HTTP status or E_*
      | "shape", // envelope did not validate
    readonly status?: number,
    extra: ApiErrorExtra = {},
  ) {
    super(message);
    this.name = "ApiError";
    this.code = extra.code;
    this.requestId = extra.requestId;
    this.retryAfterSeconds = extra.retryAfterSeconds;
  }
}

async function guarded<T>(key: string, fn: () => Promise<T>): Promise<T> {
  try {
    return await requestGuard.run(key, fn);
  } catch (error) {
    if (error instanceof RequestGuardError) {
      throw new ApiError(error.message, "refused", 429, {
        code: error.code,
        retryAfterSeconds: error.retryAfterSeconds,
      });
    }
    throw error;
  }
}

const POD_FETCH_TIMEOUT_MS = 15_000;

/** Browsers fail closed on a hanging fetch; keep the same promise for tests. */
export function timeoutSignal(ms = POD_FETCH_TIMEOUT_MS): AbortSignal | undefined {
  return typeof AbortSignal !== "undefined" && typeof AbortSignal.timeout === "function"
    ? AbortSignal.timeout(ms)
    : undefined;
}

function timedOut(err: unknown): boolean {
  return err instanceof Error && (err.name === "TimeoutError" || err.name === "AbortError");
}

function token(): string | undefined {
  return getState().tokens[getState().property];
}

/** Include the active route and credentials so an in-flight call never
 *  answers a later call made under another seat or lane. */
function guardIdentity(): string {
  const s = getState();
  const lane = s.podEndpoint
    ? `door:${s.podEndpoint}`
    : s.relayUsage && s.channelKeys[s.property]
      ? `sealed:${s.channelKeys[s.property]}`
      : "edge";
  return `${s.property}:${lane}:${token() ?? ""}`;
}

/** The bridge picks the pod per request from ?p= (functions/lib/bridge.ts
 *  bridgeOptions) and answers "local" without it, so every property-scoped
 *  bridge call names the ACTIVE property - the same pod its token() is
 *  for. The default property keeps the bare URL (the bridge's own
 *  default). */
function forProperty(path: string): string {
  const property = getState().property;
  if (!property || property === "local") return path;
  return `${path}${path.includes("?") ? "&" : "?"}p=${encodeURIComponent(property)}`;
}

function headers(json: boolean): HeadersInit {
  const h: Record<string, string> = {};
  if (json) h["Content-Type"] = "application/json";
  const t = token();
  if (t) h["Authorization"] = `Bearer ${t}`;
  return h;
}

/**
 * (P6b rung, prd-relay.md §5 + 6.1) THE LIVE CHAIN ROUTING for every door
 * call. When the user turned usage ON and an e2e channel key is bound
 * (the pairwise redeem's one-time delivery), the call rides SEALED: the
 * browser seals `{ nonce, bearer, body }` with the binding key (Encrypt
 * canon), hands the ciphertext to the dashboard edge's relay.ride family,
 * and the pod's shared ride core answers re-sealed. The edge sees
 * ciphertext only (§5's honest boundary); the inner bearer inside the
 * seal is the door authority. On ANY sealed-lane failure (transport or
 * typed E_RIDE_*) the route ADVANCES to the direct own-edge pod bridge —
 * recorded, never silent — so the dashboard still works. A typed door
 * refusal delivered INSIDE the sealed answer is NOT a lane failure: the
 * pod answered through the lane, so the refusal surfaces as-is and the
 * call is never retried a second time over the direct bridge. The lane
 * that actually answered is named in state.lastRoute (the /chain badge). */
export async function exec(tool: string, args: Record<string, unknown> = {}): Promise<unknown> {
  const key = `exec:${guardIdentity()}:${tool}:${stableKey(args)}`;
  try {
    return await guarded(key, async () => {
      try {
        const raw = await routeExec(tool, args);
        const outcome = classifyActionResult(raw);
        recordBrowserAction(tool, outcome.ok, outcome.code);
        return raw;
      } catch (error) {
        const outcome = classifyActionError(error);
        recordBrowserAction(tool, false, outcome.code);
        throw error;
      }
    });
  } catch (error) {
    if (error instanceof ApiError && error.code === "E_CLIENT_THROTTLED") {
      const outcome = classifyActionError(error);
      recordBrowserAction(tool, false, outcome.code);
    }
    throw error;
  }
}

async function routeExec(tool: string, args: Record<string, unknown> = {}): Promise<unknown> {
  const s = getState();
  // (wave 19.25) THE USER'S OWN DOOR FIRST: when a pod endpoint is set
  // and verified, door calls go BROWSER-DIRECT to that origin's
  // /mcp/exec (the pod door's own CORS posture + its own gates). The
  // edge bridge stays the default when no endpoint is entered — the
  // lane that actually answered is always named in /chain's record.
  if (s.podEndpoint) {
    stateActions.markRoute("direct-door " + s.podEndpoint);
    return execDoorDirect(tool, args);
  }
  if (s.relayUsage && s.channelKeys[s.property]) {
    try {
      const out = await sealedExec(tool, args);
      stateActions.markRoute("sealed-ride-e2e");
      return out;
    } catch (e) {
      if (e instanceof ApiError && (e as SealedDoorRefusal)[SEALED_DOOR_ANSWER]) throw e;
      const why = e instanceof ApiError ? e.message : "the sealed lane answered nothing";
      stateActions.markRoute("failover → direct pod bridge (sealed ride refused: " + why + ")");
    }
  } else {
    stateActions.markRoute(s.relayUsage ? "own-edge-bridge (no e2e key bound yet)" : "direct");
  }
  return execDirect(tool, args);
}

/**
 * (wave 19.25) POST <podEndpoint>/mcp/exec BROWSER-DIRECT (the entered
 * endpoint lane). Same JSON-RPC envelope as the bridge proxies; auth
 * rides the door's own rule (default companion posture accepts an
 * unauthenticated POST; a keyed door honors Bearer — its CORS posture
 * names what it allows, and a typed refusal is never a fake answer).
 */
async function execDoorDirect(tool: string, args: Record<string, unknown> = {}): Promise<unknown> {
  const base = getState().podEndpoint.replace(/\/+$/, "");
  const head: Record<string, string> = { "Content-Type": "application/json" };
  const t = token();
  if (t) head.Authorization = `Bearer ${t}`;
  let res: Response;
  try {
    res = await fetch(base + "/mcp/exec", {
      method: "POST",
      headers: head,
      body: JSON.stringify({ tool, args }),
      signal: timeoutSignal(),
    });
  } catch (err) {
    if (timedOut(err)) {
      throw new ApiError("The pod did not answer at this address in time. Check that it is running and the address in Settings, then try again.", "network");
    }
    throw new ApiError("The pod did not answer at this address. It may be offline, the address may be wrong, or the pod may not allow this site to connect. Check the address in Settings, then try again.", "network");
  }
  if (!res.ok) throw await doorRefusal(res);
  const parsed = ExecOut.safeParse(await res.json().catch(() => null));
  if (!parsed.success) throw new ApiError("The pod sent a reply this page could not read. Check that the pod address is correct, then try again.", "shape");
  if (parsed.data.error) throw doorRpcError(parsed.data.error);
  return parsed.data.result;
}

/** POST /api/mcp/exec through the Worker proxy (auth forwarded, never logged). */
async function execDirect(tool: string, args: Record<string, unknown> = {}): Promise<unknown> {
  let res: Response;
  try {
    res = await fetch(withBuildStamp(forProperty("/api/mcp/exec")), {
      method: "POST",
      headers: headers(true),
      body: JSON.stringify(tool === undefined ? undefined : { tool, args }),
      signal: timeoutSignal(),
    });
  } catch (err) {
    if (timedOut(err)) {
      throw new ApiError("The pod did not answer in time. Check that it is running, then try again.", "network");
    }
    throw new ApiError("The dashboard could not reach the pod. Check that the pod is running, then try again.", "network");
  }
  if (!res.ok) throw await doorRefusal(res);
  const parsed = ExecOut.safeParse(await res.json().catch(() => null));
  if (!parsed.success) throw new ApiError("The pod sent a reply this page could not read. Check that the pod is running, then try again.", "shape");
  if (parsed.data.error) throw doorRpcError(parsed.data.error);
  return parsed.data.result;
}

/** GET /api/mcp/tools through the Worker proxy. */
export async function tools() {
  return readJson(forProperty("/api/mcp/tools"), ToolsOut);
}

// (pass 261) THE TRAVELER door surface (typed): the dashboard talks to the
// SAME door verbs the CLI/headless lanes use — carry (the certified letter
// through its bill of stations), replay (the continuity walk), roster
// (the honesty carrier list). No frontend-local logic: the door's own
// gates (guest class, QoS, escrow) apply to every call, per the one-way
// boundary (prd-web.md 3.2). Shapes mirror the door returns loosely
// (passthrough) — the door's typed refusal codes survive intact.
export const CarryStageIn = z
  .object({
    by: z.string().optional(),
    op: z.string().optional(),
    part: z.union([z.string(), z.record(z.string(), z.unknown())]).optional(),
    carrier: z.string().optional(),
    privileged: z.boolean().optional(),
    approvalId: z.string().optional(),
    team: z.string().optional(),
  })
  .passthrough();

export const CarryArgs = z
  .object({
    id: z.string().optional(),
    stations: z.array(CarryStageIn),
    template: z.array(CarryStageIn).optional(),
  })
  .passthrough();

export async function travelerCarry(args: z.infer<typeof CarryArgs>): Promise<unknown> {
  CarryArgs.parse(args);
  return exec("traveler_carry", args);
}

export async function travelerReplay(
  arrivals: Array<Record<string, unknown>> = [],
): Promise<unknown> {
  return exec("traveler_replay", { arrivals });
}

export async function carriersList(): Promise<unknown> {
  return exec("carriers_list", {});
}

// (prd-carrier-share.md §2 P5a) THE CARRIER FAMILY at the typed client: the
// SAME verbs the agents use, no frontend-local logic (the one-way
// boundary). Shapes mirror the door returns loosely — passthrough casts
// live in the module, typed refusals survive intact through exec.
export async function carrierLaneList(): Promise<unknown> {
  return exec("carrier_lane_list", {});
}

export async function carrierEncode(
  id: string,
  lane: string,
  opts?: { pointer?: boolean; code?: string; base64?: string },
): Promise<unknown> {
  return exec("carrier_encode", opts ? { id, lane, opts } : { id, lane });
}

export async function carrierDecode(
  lane: string,
  artifact: string,
  opts?: { pointerOnly?: boolean },
): Promise<unknown> {
  return exec("carrier_decode", opts ? { lane, artifact, opts } : { lane, artifact });
}

export async function travelersList(limit = 200): Promise<unknown> {
  return exec("traveler_list", { limit });
}

export async function travelerStamp(id: string): Promise<unknown> {
  return exec("traveler_stamp", { id });
}

export async function travelerStatusOf(id: string): Promise<unknown> {
  return exec("traveler_status", { id });
}

export async function travelerAuditOf(id: string): Promise<unknown> {
  return exec("traveler_audit", { id });
}

/** GET /api/health through the Worker proxy. */
export async function health() {
  return readJson(forProperty("/api/health"), HealthOut);
}

/** GET /api/breakers - the edge's per-property breaker view (3.6). */
export const BreakersOut = z
  .object({
    breakers: z.record(z.string(), z.object({ fails: z.number(), state: z.string() })).optional(),
    note: z.string().optional(),
  })
  .passthrough();

export async function breakers() {
  return readJson("/api/breakers", BreakersOut);
}

/** GET /api/audit?limit=N - this app's own audit inbox (admin-only).
 *  Uses the shared client so it carries the build stamp, a timeout, and the
 *  burst guard like every other dashboard call. */
export const AppAuditOut = z
  .object({
    events: z
      .array(
        z
          .object({ at: z.number(), kind: z.string() })
          .passthrough(),
      ),
  })
  .passthrough();

export type AppAuditEvent = { at: number; kind: string; detail: unknown };

export async function appAudit(limit = 50): Promise<{ events: AppAuditEvent[] }> {
  const safeLimit = Number.isFinite(limit) ? Math.min(Math.max(Math.floor(limit), 1), 200) : 50;
  return guarded(`get:/api/audit:${guardIdentity()}:${safeLimit}`, async () => {
    let res: Response;
    try {
      res = await fetch(withBuildStamp(`/api/audit?limit=${safeLimit}`), {
        headers: headers(false),
        signal: timeoutSignal(10_000),
      });
    } catch (err) {
      if (timedOut(err)) {
        throw new ApiError("The dashboard did not answer in time. Try again.", "network");
      }
      throw new ApiError("The dashboard could not reach its audit service. Check that this site is deployed, then try again.", "network");
    }
    const body = (await res.json().catch(() => null)) as Record<string, unknown> | null;
    if (!res.ok) {
      const rawCode = typeof body?.error === "string" ? body.error : "";
      const code = DOOR_CODE_SHAPE.test(rawCode) ? rawCode : undefined;
      const detail = typeof body?.detail === "string" && body.detail.trim() ? body.detail.trim() : undefined;
      const message = detail ?? (code ? `The dashboard refused this request: ${code} (HTTP ${res.status}).` : `The dashboard refused this request (HTTP ${res.status}).`);
      throw new ApiError(message, "refused", res.status, code ? { code } : {});
    }
    const parsed = AppAuditOut.safeParse(body);
    if (!parsed.success) throw new ApiError("The dashboard sent an audit reply this page could not read. Try again.", "shape");
    return { events: parsed.data.events as AppAuditEvent[] };
  });
}

/** GET /api/properties - ids + labels of attached installs; origins
 *  stay server-side (the bridge resolves them for forwarding only). */
export const PropertiesOut = z
  .object({
    properties: z
      .array(z.object({ id: z.string(), name: z.string() }))
      .optional(),
  })
  .passthrough();

export async function properties() {
  return readJson("/api/properties", PropertiesOut);
}

/** GET /api/users - the dashboard ACCOUNT roster (admin-only; prd-web
 *  3.5). The email hash is the identity shown; it never expands back. */
export const UsersOut = z
  .object({
    users: z
      .array(
        z.object({
          emailHash: z.string(),
          role: z.enum(["admin", "viewer"]),
          status: z.enum(["active", "disabled"]),
          created: z.number(),
        }),
      )
      .optional(),
  })
  .passthrough();

export async function users() {
  return readJson("/api/users", UsersOut);
}

/** Keep the dashboard account route's plain detail and typed code (E_SELF_DISABLE,
 *  E_ADMIN_PROTECTED, E_NO_ACCOUNT) instead of flattening it to a bare code. */
async function accountStatusRefusal(res: Response): Promise<ApiError> {
  const body = (await res.json().catch(() => null)) as
    | { error?: unknown; detail?: unknown; message?: unknown; code?: unknown }
    | null;
  const rawCode = typeof body?.code === "string"
    ? body.code
    : typeof body?.error === "string"
      ? body.error
      : "";
  const code = rawCode && DOOR_CODE_SHAPE.test(rawCode) ? rawCode : undefined;
  const detail = [body?.detail, body?.message]
    .filter((value): value is string => typeof value === "string" && value.trim().length > 0)
    .map((value) => value.trim())
    .join(" ");
  const message = detail
    ? `${detail}${code ? ` (${code})` : ""}`
    : code
      ? `The dashboard refused this request: ${code} (HTTP ${res.status}).`
      : `The dashboard refused this request (HTTP ${res.status}).`;
  return new ApiError(message, "refused", res.status, code ? { code } : {});
}

/** POST /api/users/set-status - activate|disable an account (admin-only;
 *  self-disable is refused with E_SELF_DISABLE by the door). */
export async function setUserStatus(emailHash: string, status: "active" | "disabled") {
  let res: Response;
  try {
    res = await fetch(withBuildStamp("/api/users/set-status"), {
      method: "POST",
      headers: headers(true),
      body: JSON.stringify({ emailHash, status }),
      signal: timeoutSignal(),
    });
  } catch (err) {
    if (timedOut(err)) {
      throw new ApiError("The pod did not answer in time. Check that it is running, then try again.", "network");
    }
    throw new ApiError("The dashboard could not reach the pod. Check that the pod is running, then try again.", "network");
  }
  if (!res.ok) throw await accountStatusRefusal(res);
  const parsed = ExecOut.safeParse(await res.json().catch(() => null));
  if (!parsed.success) throw new ApiError("The pod sent a reply this page could not read. Check that the pod is running, then try again.", "shape");
  if (parsed.data.error) throw doorRpcError(parsed.data.error);
  return parsed.data.result;
}

/**
 * (prd-carrier-share.md 3.2 P5b) THE CAPS ROUTE CLIENT — the ONE
 * cross-origin fetch the chain module may make, and ONLY to a relay's
 * PUBLIC capabilities page (caps are secrets-free + wildcard-CORS by
 * contract, prd-relay.md 4.0's solo admission note). Honest outcomes only:
 * 404 means "this deploy is not a relay" — a RECORD, not a crash — and
 * non-r/2 / non-envelope-required caps refuse loudly (the plain-hop warn,
 * prd-relay 1.1.2). No other UI-side probe is ever allowed beyond this
 * contract-defined surface.
 */
export const RelayCapsOut = z
  .object({
    relay: z.string(),
    flavor: z.string(),
    gated: z.boolean().optional(),
    gateReady: z.boolean().optional(),
    e2e: z.string().optional(),
    surface: z.union([z.array(z.string()), z.string()]).optional(),
    events: z.string().optional(),
    posture: z.string().optional(),
  })
  .passthrough();

export type RelayCaps = z.infer<typeof RelayCapsOut>;

export const E2E_LAW = "envelope-required";

export async function relayCaps(origin: string): Promise<RelayCaps> {
  let res: Response;
  try {
    res = await fetch(withBuildStamp(origin.replace(/\/+$/, "") + "/api/r/capabilities"), {
      signal: timeoutSignal(10_000),
    });
  } catch (err) {
    if (timedOut(err)) {
      throw new ApiError("The relay did not answer in time. Check the address and that the server is running, then try again.", "network");
    }
    throw new ApiError("This address did not answer. Check the address and that the server is running, then try again.", "network");
  }
  if (res.status === 404) {
    // an unmounted relay route answers the raw 404 shape on ALL flavors —
    // that is "not a relay", stated honestly (a record, not a crash)
    throw new ApiError("This address is not a relay. Check that the address points to a relay deployment.", "refused", 404);
  }
  if (!res.ok) {
    throw new ApiError("The relay answered with an error (HTTP " + res.status + "). Try again later.", "refused", res.status);
  }
  const parsed = RelayCapsOut.safeParse(await res.json().catch(() => null));
  if (!parsed.success) throw new ApiError("The relay sent a capabilities reply this page could not read. Try again later.", "shape");
  if (parsed.data.relay !== "r/2") {
    throw new ApiError(`The relay uses an unsupported version (${parsed.data.relay}). This dashboard needs a relay that speaks r/2.`, "refused", res.status);
  }
  if (parsed.data.e2e !== undefined && parsed.data.e2e !== E2E_LAW) {
    throw new ApiError(
      `The relay allows unencrypted traffic (found ${parsed.data.e2e}). This dashboard only uses encrypted relays (${E2E_LAW}).`,
      "refused",
      res.status,
    );
  }
  return parsed.data;
}

async function readJson<S extends z.ZodTypeAny>(path: string, schema: S): Promise<z.infer<S>> {
  return guarded(`get:${path}:${guardIdentity()}`, async () => {
    let res: Response;
    try {
      res = await fetch(withBuildStamp(path), { headers: headers(false), signal: timeoutSignal() });
    } catch (err) {
      if (timedOut(err)) {
        throw new ApiError("The pod did not answer in time. Check that it is running, then try again.", "network");
      }
      throw new ApiError("The dashboard could not reach the pod. Check that the pod is running, then try again.", "network");
    }
    if (!res.ok) throw await doorRefusal(res);
    const parsed = schema.safeParse(await res.json().catch(() => null));
    if (!parsed.success) throw new ApiError("The pod sent a reply this page could not read. Check that the pod is running, then try again.", "shape");
    return parsed.data;
  });
}

// (round 122) A door refusal code is an uppercase identifier. The door's JSON
// body names it in `code` (E_* or a status-table code like PERMISSION_DENIED,
// RATE_LIMIT_EXCEEDED, SUDO_DENIED, VALIDATION_FAILED, NOT_FOUND, CONFLICT).
const DOOR_CODE_SHAPE = /^[A-Z][A-Z0-9_]{1,63}$/;

function _waitSeconds(value: unknown): number | undefined {
  const n = typeof value === "number" ? value
    : (typeof value === "string" && /^\s*\d+(?:\.\d+)?\s*$/.test(value) ? Number(value) : NaN);
  return Number.isFinite(n) && n >= 1 ? Math.ceil(n) : undefined;
}

function shortRefusal(status: number, detail: string, jsonCode: string | null = null, plainDetail = ""): string {
  // Keep the gate's typed code (E_* or a table code) and, when the door sent
  // one, its plain explanation. Users should not lose the reason they need to
  // fix the problem just because the response also carries a code.
  const detailCode = /\b(E_[A-Z_]+)\b/.exec(detail);
  const code = jsonCode ?? detailCode?.[1] ?? null;
  const hint = plainDetail.trim().replace(/[.!?…]+$/, "").trim();
  if (status === 429) {
    if (!code) return "The pod is getting too many requests right now (HTTP 429). Wait a moment, then try again.";
    return `The pod is getting too many requests right now (${code}, HTTP 429).${hint ? ` ${hint}.` : ""} Wait a moment, then try again.`;
  }
  if (status === 401 || status === 403) {
    // keep the gate's typed code: the users module words E_FORBIDDEN /
    // E_NO_SESSION for the person by finding it in this message
    const reason = hint ? `: ${hint}` : "";
    const codePart = code ? ` (${code}, HTTP ${status})` : ` (HTTP ${status})`;
    if (status === 401) {
      return `The pod refused this sign-in${reason}${codePart}. Sign in again or paste a fresh access token.`;
    }
    return `The pod refused this request${reason}${codePart}. This account does not have permission for this action.`;
  }
  // the bridge's unattached-property 503 names its missing key; flattening
  // it into "breaker open" sent first-run operators after a breaker that
  // never tripped (Refusal.tsx keys its "not attached yet" mode on this)
  const unattached = /\bVANT_PROPERTY_[A-Z0-9_-]+_ORIGIN is not configured\b/.exec(detail);
  if (status === 503 && unattached) return `The pod address is not set: ${unattached[0]}. Add it in the hosting project settings, then reload the page.`;
  if (status === 503) {
    const extra = hint && !/breaker open/i.test(hint) ? ` ${hint}` : "";
    return `The dashboard paused calls to this pod after several failures (breaker open)${code ? ` (${code})` : ""}.${extra} Check the last error, then try again shortly.`;
  }
  if (hint) {
    return `The pod refused this request: ${hint}${code ? ` (${code}, HTTP ${status})` : ` (HTTP ${status})`}.`;
  }
  return code
    ? `The pod refused this request: ${code} (HTTP ${status}).`
    : `The pod refused this request (HTTP ${status}).`;
}

function plainDoorDetail(obj: Record<string, unknown> | null): string {
  if (!obj) return "";
  // A JSON-RPC refusal carries its sentence in `error.message` (an object);
  // the flat legacy bodies carry it in `detail` / `message` / `error`.
  const nested =
    obj.error && typeof obj.error === "object" && !Array.isArray(obj.error)
      ? (obj.error as Record<string, unknown>)
      : null;
  for (const value of [obj.detail, obj.message, obj.error, nested?.message, nested?.detail]) {
    if (typeof value !== "string") continue;
    const text = value.replace(/\s+/g, " ").trim();
    if (!text || DOOR_CODE_SHAPE.test(text)) continue;
    if (/^[\[{]/.test(text)) continue;
    if (/<\s*(?:!doctype|html|body)/i.test(text)) continue;
    return text.length > 240 ? text.slice(0, 237).trimEnd() + "…" : text;
  }
  return "";
}

/**
 * Read a non-ok door response (round 122): the JSON body names the typed code,
 * the message, the request id and the wait; the Retry-After header is the
 * fallback for the wait when the body carries none (an HTML 503 or a proxy
 * that dropped the field). Returns the fields for ApiError plus the message.
 */
function parseDoorRefusal(
  status: number,
  bodyText: string,
  retryAfterHeader: string | null,
): { message: string; code?: string; requestId?: string; retryAfterSeconds?: number } {
  let obj: Record<string, unknown> | null = null;
  try {
    const parsed = JSON.parse(bodyText);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      obj = parsed as Record<string, unknown>;
    }
  } catch {
    /* not JSON: the legacy wording below still applies */
  }
  // The typed code can ride at the top level (legacy body), or inside a
  // JSON-RPC error as reasonCode / string code / data.code.
  const nested =
    obj && obj.error && typeof obj.error === "object" && !Array.isArray(obj.error)
      ? (obj.error as Record<string, unknown>)
      : null;
  const nestedData =
    nested && nested.data && typeof nested.data === "object" && !Array.isArray(nested.data)
      ? (nested.data as Record<string, unknown>)
      : null;
  const code =
    [obj?.code, nested?.reasonCode, nested?.code, nestedData?.code, nestedData?.reasonCode].find(
      (value): value is string => typeof value === "string" && DOOR_CODE_SHAPE.test(value),
    ) ?? null;
  const nestedMessage = typeof nested?.message === "string" && nested.message.length > 0 ? nested.message : "";
  const detailText = obj
    ? [obj.error, obj.message, obj.detail, nestedMessage].filter((v): v is string => typeof v === "string" && v.length > 0).join(" ") || bodyText
    : bodyText;
  const plainDetail = plainDoorDetail(obj);
  const requestId = [obj?.requestId, obj?.correlationId, nested?.requestId, nestedData?.requestId].find(
    (value): value is string => typeof value === "string" && value.length > 0,
  );
  const retryAfterSeconds = (obj ? _waitSeconds(obj.retryAfterSeconds) : undefined)
    ?? (nested ? _waitSeconds(nested.retryAfterSeconds) : undefined)
    ?? (nestedData ? _waitSeconds(nestedData.retryAfterSeconds) : undefined)
    ?? _waitSeconds(retryAfterHeader);
  const out: { message: string; code?: string; requestId?: string; retryAfterSeconds?: number } = {
    message: shortRefusal(status, detailText, code, plainDetail),
  };
  if (code) out.code = code;
  if (requestId) out.requestId = requestId;
  if (retryAfterSeconds !== undefined) out.retryAfterSeconds = retryAfterSeconds;
  return out;
}

async function doorRefusal(res: Response): Promise<ApiError> {
  const bodyText = await res.text().catch(() => "");
  const header = typeof res.headers?.get === "function" ? res.headers.get("retry-after") : null;
  const parsed = parseDoorRefusal(res.status, bodyText, header);
  return new ApiError(parsed.message, "refused", res.status, parsed);
}

/** The JSON-RPC error object inside a 200 envelope (typed code in reasonCode or data). */
function doorRpcError(errObj: {
  code?: unknown;
  message?: unknown;
  data?: unknown;
  reasonCode?: unknown;
  retryAfterSeconds?: unknown;
}): ApiError {
  const dataObj = errObj.data && typeof errObj.data === "object" && !Array.isArray(errObj.data)
    ? errObj.data as Record<string, unknown> : null;
  const code =
    [errObj.reasonCode, errObj.code, dataObj?.code, dataObj?.reasonCode].find(
      (value): value is string => typeof value === "string" && DOOR_CODE_SHAPE.test(value),
    ) ?? undefined;
  const requestId = dataObj && typeof dataObj.requestId === "string" && dataObj.requestId
    ? dataObj.requestId : undefined;
  const retryAfterSeconds = _waitSeconds(errObj.retryAfterSeconds)
    ?? (dataObj ? _waitSeconds(dataObj.retryAfterSeconds) : undefined);
  const extra: ApiErrorExtra = {};
  if (code) extra.code = code;
  if (requestId) extra.requestId = requestId;
  if (retryAfterSeconds !== undefined) extra.retryAfterSeconds = retryAfterSeconds;
  const message = typeof errObj.message === "string" && errObj.message ? errObj.message : "The pod refused this request.";
  return new ApiError(`The pod refused this request: ${message}`, "refused", undefined, extra);
}

// ==================== the bridge families (pass 237 rung) ====================

/**
 * The r/2 ack (web/kit/contracts/relay-contract.js): every bridge POST answers
 * { received, event, handlers, dispatched, reply } — application refusals
 * ride TYPED codes inside the 200 ack (E_RELAY_* / E_RIDE_*), transport
 * refusals ride HTTP statuses (401/409/404/413). Typed, never silent.
 */
export const BridgeAck = z
  .object({
    received: z.boolean(),
    event: z.string(),
    handlers: z.number(),
    dispatched: z.number(),
    reply: z
      .object({
        ok: z.boolean(),
        code: z.string().optional(),      // the typed refusal family
        error: z.string().optional(),
        family: z.string().optional(),   // ok replies name the family
        answer: z.unknown().optional(),  // the door's answer (families)
        raw: z.string().optional(),      // hop's verbatim upstream body
        rode: z.boolean().optional(),    // ride's ok flag (relay.ride)
        ct: z.string().optional(),       // ride's re-sealed answer envelope
        ms: z.number().optional(),
      })
      .passthrough()
      .optional(),
  })
  .passthrough();

export type BridgeReply = NonNullable<z.infer<typeof BridgeAck>["reply"]>;

async function bridgeSend(event: string, payload: Record<string, unknown>): Promise<BridgeReply> {
  let res: Response;
  try {
    res = await fetch(withBuildStamp(forProperty("/api/r/relay")), {
      method: "POST",
      headers: headers(true),
      body: JSON.stringify({
        event,
        from: "bolete-browser",
        ts: Date.now(),
        nonce: crypto.randomUUID(),
        payload,
        v: { major: 2 },
      }),
      signal: timeoutSignal(),
    });
  } catch (err) {
    if (timedOut(err)) {
      throw new ApiError("The relay service did not answer in time. Try again shortly.", "network");
    }
    throw new ApiError("The dashboard could not reach its relay service. Try again shortly.", "network");
  }
  if (!res.ok) {
    // transport-level refusal: the honest HTTP the webhook transport owns
    throw await doorRefusal(res);
  }
  const parsed = BridgeAck.safeParse(await res.json().catch(() => null));
  if (!parsed.success) throw new ApiError("The relay sent a reply this page could not read. Try again shortly.", "shape");
  const reply = parsed.data.reply ?? { ok: false, error: "The relay reply was empty. Try again." };
  return reply;
}

/** relay.sync → brain_write on the door (single {name,content} or batched
 *  {entries:[{name,content,format?}]}, 64 cap enforced by the intake).
 *  format rides the door's enum: md | json | yaml | txt. */
export function bridgeSync(entry: { name: string; content: string; format?: string }): Promise<BridgeReply>;
export function bridgeSync(entries: Array<{ name: string; content: string; format?: string }>): Promise<BridgeReply>;
export function bridgeSync(a: unknown): Promise<BridgeReply> {
  const payload = Array.isArray(a) ? { entries: a } : a;
  return bridgeSend("relay.sync", payload as Record<string, unknown>);
}

/** relay.lost → "where one stands": context_heartbeat(status) +
 *  brain_current off the door; the ack reply.answer carries both. */
export function bridgeLost(): Promise<BridgeReply> {
  return bridgeSend("relay.lost", {});
}

/** relay.call → any door tool through the intake (the shape gate does
 *  the rest; typed refusals surface as reply.code). */
export function bridgeCall(tool: string, args: Record<string, unknown> = {}): Promise<BridgeReply> {
  return bridgeSend("relay.call", { tool, args });
}

/**
 * (P6b) THE SEALED RIDE: craft the e2e envelope right here — inner body
 * { nonce, ctx, bearer, body:{tool,args} } (the EXACT shape the pod's
 * ride core opens, pass 269's corridor law + pass 272's rung-2 binding),
 * seal with the binding key, ride the edge's relay.ride family, open the
 * re-sealed answer. Typed E_RIDE_* refusals surface as ApiError.
 */
const _RIDE_LEDGER_CAP = 256;
const spentRides = new Set<string>(); // keyed route:nonce — the rung-2 tripwire

/** Marks a door refusal that arrived INSIDE a sealed answer: the lane
 *  worked and the pod answered, so routeExec surfaces it instead of
 *  failing over and running the call a second time. */
const SEALED_DOOR_ANSWER = Symbol("sealed-door-answer");
type SealedDoorRefusal = ApiError & { [SEALED_DOOR_ANSWER]?: true };

function rideRouteKey(): { key: string; origin: string; path: string } {
  try {
    const origin = window.location.origin || "bolete-client";
    return { key: origin + "/api/r/relay", origin, path: "/api/r/relay" };
  } catch {
    // non-window context (tests, workers): the lane name is still the truth
    return { key: "bolete-client/api/r/relay", origin: "bolete-client", path: "/api/r/relay" };
  }
}

async function sealedExec(tool: string, args: Record<string, unknown>): Promise<unknown> {
  const s = getState();
  const key = s.channelKeys[s.property];
  if (!key) throw new ApiError("No encryption key is linked to this browser yet. Bind one on the Pairing page, then try again.", "refused");
  // (pass 272, prd-relay.md §5 rung 2) CONTEXT-NONCE BINDING, client half:
  // the seal binds { origin, path, nonce } of the lane it travels, and the
  // client keeps a spent-nonce ledger per route — re-sending a spent nonce
  // refuses HERE before any wire (a retry/replay bug can never resurface).
  const route = rideRouteKey();
  const nonce = crypto.randomUUID();
  if (spentRides.has(route.key + ":" + nonce)) {
    throw new ApiError(
      "E_RIDE_REPLAY: this request was already sent and cannot be sent again. Refresh the page and try again.",
      "refused",
    );
  }
  spentRides.add(route.key + ":" + nonce);
  if (spentRides.size > _RIDE_LEDGER_CAP) spentRides.clear(); // fresh nonces make collisions impossible; this is the tripwire only
  const inner = JSON.stringify({
    nonce,
    ctx: { origin: route.origin, path: route.path, nonce },
    bearer: token() ?? null,
    body: { tool, args },
  });
  const ct = await sealEnvelope(inner, key);
  const reply = await bridgeSend("relay.ride", { ct });
  if (!reply.ok) {
    throw new ApiError(
      reply.code
        ? `${reply.code}: ${reply.error ?? "The pod refused this secure request."}`
        : (reply.error ?? "The pod refused this secure request."),
      "refused",
      undefined,
      reply.code ? { code: reply.code } : {},
    );
  }
  return openSealedAnswer(reply.ct ?? "", key, nonce);
}

/** (pass 272 + r/2 §2.2) the SHARED answer-open core of both sealed lanes:
 *  open the pod's re-sealed answer envelope, verify the answer's
 *  context-nonce binding (the pass-268 W1 attack shape refuses), parse the
 *  inner door answer, surface typed door refusals, return the door result
 *  verbatim. Used by the edge sealed ride AND the direct pod-webhook
 *  cruise — one honesty half, never drifted between lanes. */
async function openSealedAnswer(replyCt: string, key: string, nonce: string): Promise<unknown> {
  if (typeof replyCt !== "string" || !replyCt) {
    throw new ApiError("The secure reply was missing its sealed answer. Try again.", "shape");
  }
  let opened: string;
  try {
    opened = await openEnvelope(replyCt, key);
  } catch (e) {
    throw new ApiError(
      e instanceof Error
        ? e.message
        : "The secure reply could not be opened with this browser's encryption key. Check the key, then try again.",
      "shape",
    );
  }
  let record: unknown;
  try {
    record = JSON.parse(opened);
  } catch {
    throw new ApiError("The secure reply could not be read. Try again.", "shape");
  }
  // (pass 272) THE ANSWER'S CONTEXT-NONCE BINDING: the pod seals the
  // answer TO the request nonce — a record naming a different nonce is a
  // swapped/spliced answer (the pass-268 W1 attack shape) and refuses.
  const rec = record as { nonce?: string; answer?: string };
  if (rec?.nonce !== nonce) {
    throw new ApiError("E_RIDE_CTX: the secure reply did not match this request, so the dashboard refused it. Try again from the start.", "shape");
  }
  let doorAnswer: string;
  try {
    doorAnswer = String(rec.answer ?? "");
    if (!doorAnswer) throw new Error("empty");
  } catch {
    throw new ApiError("The secure reply did not include an answer from the pod. Try again.", "shape");
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(doorAnswer);
  } catch {
    throw new ApiError("The pod's secure answer could not be read. Try again.", "shape");
  }
  const asObj = parsed as { error?: { code?: unknown; message?: unknown; data?: unknown } };
  if (asObj && typeof asObj === "object" && asObj.error) {
    const err = doorRpcError(asObj.error);
    (err as SealedDoorRefusal)[SEALED_DOOR_ANSWER] = true;
    throw err;
  }
  const result = (parsed as { result?: unknown }).result;
  return result === undefined ? parsed : result;
}

/** True only for a loopback or private-LAN host (the plain-http reach law).
 *  Exact host shapes, never a prefix match: `localhost.evil.example`,
 *  `127.0.0.1.attacker.example`, and `10.example.com` are public names. */
function isLocalPodHost(hostname: string): boolean {
  const host = hostname.toLowerCase();
  if (host === "localhost" || host === "[::1]" || host === "0.0.0.0") return true;
  const parts = host.split(".");
  if (parts.length !== 4) return false;
  const octets = parts.map((part) => (/^\d{1,3}$/.test(part) ? Number(part) : NaN));
  if (octets.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return false;
  const [a, b] = octets;
  return a === 127 || a === 10 || (a === 192 && b === 168) || (a === 172 && b >= 16 && b <= 31);
}

/**
 * (r/2 §2.2, THE SEALED LANE) THE UPSTREAM CRUISE: the paired rider posts
 * a SEALED crew envelope straight at the pod's webhook transport
 * (<base>/relay) — the seal rides INSIDE the payload
 * { ct, seal: { sig, ts } }, sig = HMAC-SHA256(channelKey, ct) hex, and
 * NO signature header rides (the seal IS the credential: the paired
 * rider holds the binding-moment channel key, never a gate key; the
 * pod's sealMode route verifies it and skips the header law). Only
 * https or the pod's LAN http reach it as the user configures; the
 * transport refusals (401 seal/stale, 409 replay, 413) surface honestly.
 * The door call rides the SAME ride core the edge sealed ride uses — the
 * answer opens re-sealed with the channel key, nonce-bound.
 */
export async function cruisePodWebhook(
  tool: string,
  args: Record<string, unknown> = {},
  webhookBase: string,
): Promise<unknown> {
  const s = getState();
  const key = s.channelKeys[s.property];
  if (!key) throw new ApiError("No encryption key is linked to this browser yet. Bind one on the Pairing page, then try again.", "refused");
  const base = String(webhookBase || "").trim().replace(/\/+$/, "");
  let uri: URL;
  try {
    uri = new URL(/^https?:\/\//.test(base) ? base + "/relay" : "");
  } catch {
    throw new ApiError("Enter a full pod webhook address that starts with http:// or https://.", "shape");
  }
  if (uri.protocol === "http:" && !isLocalPodHost(uri.hostname)) {
    throw new ApiError("Plain http:// only works for a pod on your local network. Use https:// for any other address.", "refused");
  }
  const nonce = crypto.randomUUID();
  const inner = JSON.stringify({
    nonce,
    ctx: { origin: uri.origin, path: uri.pathname || "/relay", nonce },
    bearer: token() ?? null,
    body: { tool, args },
  });
  const ct = await sealEnvelope(inner, key);
  const sig = await sealSignature(ct, key);
  const envelope = {
    event: "relay.ride",
    from: "bolete-client",
    ts: Date.now(),
    nonce,
    payload: { ct, seal: { sig, ts: Date.now() } },
    v: { major: 2 },
  };
  stateActions.markRoute("sealed-cruise-pod-webhook (direct — the seal is the credential)");
  let res: Response;
  try {
    res = await fetch(uri, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(envelope),
      signal: timeoutSignal(),
    });
  } catch (err) {
    if (timedOut(err)) {
      throw new ApiError("The pod's webhook did not answer in time. Check the address and that the pod is running, then try again.", "network");
    }
    throw new ApiError("The dashboard could not reach the pod's webhook. Check the address and that the pod is running.", "network");
  }
  if (res.status === 401) {
    throw await doorRefusal(res);
  }
  if (res.status === 409) {
    throw new ApiError("The pod refused this request because the same message was already sent. Check the result before trying again.", "refused", 409);
  }
  if (!res.ok) {
    throw await doorRefusal(res);
  }
  const ack = await res.json().catch(() => null) as { reply?: { ok?: boolean; code?: string; error?: string; ct?: string; ms?: number } } | null;
  const reply = ack && typeof ack === "object" ? ack.reply : null;
  if (!reply || typeof reply !== "object") {
    throw new ApiError("The pod's reply was missing its answer. Try again.", "shape");
  }
  if (!reply.ok) {
    throw new ApiError(
      reply.code
        ? `${reply.code}: ${reply.error ?? "The pod refused this secure request."}`
        : (reply.error ?? "The pod refused this secure request."),
      "refused",
      undefined,
      reply.code ? { code: reply.code } : {},
    );
  }
  stateActions.markRoute("sealed-cruise-pod-webhook — rode the pod's own webhook transport (seal = credential)");
  return openSealedAnswer(reply.ct ?? "", key, nonce);
}

/** The typed bridge refusal, shaped for UI surfaces (the code first). */
export function bridgeRefusal(reply: BridgeReply): string | null {
  if (reply.ok) return null;
  return reply.code
    ? `${reply.code}: ${reply.error ?? "The pod refused this request."}`
    : (reply.error ?? "The pod refused this request.");
}

/**
 * (the traveler carrier, tr/1 — the pass-254 frontend lane) travelerSend:
 * the browser EMITS a traveler through the bridge lane. The packet is a
 * STRUCTURAL tr/1 traveler minted client-side (src/lib/travel.ts — id =
 * sha-256 over the canonical {from, slots, steps} body, identity by
 * content, the kit stays crypto-free); the shape law runs HERE from the
 * vendored kit so a bent packet refuses before any wire, and the edge's
 * translate → the door's brain_write lands the record. Typed
 * E_TRAVELER_* refusals surface as ApiError verbatim.
 */
export async function travelerSend(traveler: Traveler): Promise<unknown> {
  const law = localShape(traveler);
  if (law) {
    throw new ApiError(`${law.code}: ${law.error}`, "refused");
  }
  const reply = await bridgeSend(TRAVEL_WIRE_EVENT, traveler as unknown as Record<string, unknown>);
  if (!reply.ok) {
    throw new ApiError(
      reply.code
        ? `${reply.code}: ${reply.error ?? "The pod refused to send this packet."}`
        : (reply.error ?? "The pod refused to send this packet."),
      "refused",
      undefined,
      reply.code ? { code: reply.code } : {},
    );
  }
  return reply; // the ack rides verbatim: family, answer (the door record), ms
}

/**
 * (issue #463, the emit half) travelerCall: wrap ONE REAL bridge action in a
 * traveler and make the carrier id part of the answer.
 *
 * Before this helper the only emitter was the traveler module's own mint
 * form: a demonstration of the carrier, not a product action. This puts the
 * carrier on a door call the dashboard already makes: mint a packet whose
 * slots name the action and its args (identity by content, the sender's hash
 * layer), land the carry on relay.travel, then run the action through the
 * SAME typed client every module uses. The caller gets both answers: the
 * traveler (id + ledger) and the door's result.
 *
 * Order is the contract. A carry that refuses typed STOPS the call, so no
 * action is taken without its carrier on record, and no carrier is invented
 * after the fact. A door refusal is returned as the action's answer, so the
 * carrier stays truthful evidence of an action that was attempted.
 *
 * ONE EXCEPTION, NAMED: a deploy with no edge relay mounts no `/api/r/relay`
 * (404), and a host that serves no functions answers 501. That is "this
 * deploy has no carrier", not "the carrier refused". Blocking the action on
 * an optional lane made the primary Work action dead on a pod-only install.
 * In that case the action still runs, `traveler` is null, and `carrier` says
 * `unavailable` so the UI can say so. A real refusal (typed E_TRAVELER_*,
 * 401, 5xx) still stops the action.
 *
 * The one-way boundary holds: the slots name a door TOOL and the args the
 * dashboard would send anyway. No lib/ module is named or required here.
 * Slots are state, not a vault: never put a secret in `args` — the carrier
 * records what the action names.
 */
export async function travelerCall<T = unknown>(
  tool: string,
  args: Record<string, unknown> = {},
  opts: { from?: string; title?: string; note?: string } = {},
): Promise<{ traveler: Traveler | null; answer: T; carrier: "landed" | "unavailable" }> {
  const name = String(tool ?? "").trim();
  if (!name) throw new ApiError("travelerCall needs a door tool name", "shape");
  let traveler: Traveler | null = null;
  let carrier: "landed" | "unavailable" = "unavailable";
  try {
    traveler = await mintTraveler({
      from: String(opts.from ?? "").trim() || "bolete-browser",
      slots: {
        action: "bridge-call",
        tool: name,
        args,
        title: opts.title ?? name,
        ...(opts.note ? { note: opts.note } : {}),
      },
    });
    await travelerSend(traveler); // the carry lands before the action runs
    carrier = "landed";
  } catch (e) {
    // No relay route (404) or no functions layer (501): the deploy has no
    // carrier. Run the action and say so. Anything else stops the call.
    if (!(e instanceof ApiError && (e.status === 404 || e.status === 501))) throw e;
    traveler = null;
  }
  let answer: T;
  try {
    answer = (await exec(name, args)) as T;
  } catch (e) {
    // The carrier already landed. Keep its id ON the refusal, so a module can
    // show the record of an action the door refused instead of losing it.
    if (e instanceof ApiError && traveler) (e as ApiError & { traveler?: Traveler }).traveler = traveler;
    throw e;
  }
  return { traveler, answer, carrier };
}

/** The visible line a module adds to its answer: the carrier's id, not a log. */
export function travelerLine(t: Traveler): string {
  return `Packet ${t.id} (${t.steps.length} ${t.steps.length === 1 ? "step" : "steps"})`;
}

// ==================== compliance evidence adapter (vant-adapters/1) ====================

/** GET /api/compliance - installed declarative packs and adapter capabilities. */
export const ComplianceCatalogOut = z
  .object({
    contract: z.string(),
    adapter: z.object({ id: z.string(), version: z.string() }).passthrough(),
    packs: z.array(
      z
        .object({
          id: z.string(),
          version: z.string(),
          title: z.string(),
          standard: z.object({ id: z.string() }).passthrough(),
          controls: z.array(
            z
              .object({
                id: z.string(),
                title: z.string(),
                queries: z.array(z.object({ id: z.string(), tool: z.string() }).passthrough()),
              })
              .passthrough(),
          ),
        })
        .passthrough(),
    ),
  })
  .passthrough();
export type ComplianceCatalog = z.infer<typeof ComplianceCatalogOut>;

/** GET /api/compliance/export - one self-attested evidence export. */
export const ComplianceExportOut = z
  .object({
    controls: z.array(z.unknown()),
    attestation: z.string(),
    digest: z.string(),
  })
  .passthrough();
export type ComplianceEvidenceExport = z.infer<typeof ComplianceExportOut>;

export async function complianceCatalog(): Promise<ComplianceCatalog> {
  return readJson("/api/compliance", ComplianceCatalogOut);
}

/** Read-only evidence export for one declared pack. The server holds the token. */
export async function complianceExport(packId: string): Promise<ComplianceEvidenceExport> {
  const id = encodeURIComponent(packId);
  return readJson(forProperty(`/api/compliance/export?pack=${id}`), ComplianceExportOut);
}
