import type { Handler, PagesContext } from "../types";
import {
  OPERATOR_SEAT_IDLE_SECONDS,
  OPERATOR_SEAT_TTL_SECONDS,
  SESSION_COOKIE,
  makeAccounts,
} from "./accounts";
import { storeFor } from "./kv";
import { makeLedger } from "./ledger";
import { BODY_LIMIT_BYTES, bodyTooLargeResponse, readBodyText, readCappedResponse, readJsonBody } from "./body";

/**
 * The bridge (prd-web.md 3.1 + 3.6): the Worker forwards and streams -
 * NO token logic, NO tenant logic, NO rate-limit logic OF THE POD's kind
 * here. What lives here is only what the edge owes: forward auth, shape
 * -gate requests, per-session rate budget, per-property breaker.
 */

const ROUTE_RE = /^[a-z0-9-]{1,40}$/;
const OPERATOR_TOKEN_RE = /^vopcap_[a-f0-9]{6,32}_[a-f0-9]{24,128}$/;
/** A token that can ride an HTTP header: printable non-space ASCII, bounded. */
const HEADER_TOKEN_RE = /^[!-~]+$/;

function headerSafeToken(raw: unknown): string | null {
  if (typeof raw !== "string" || raw.length === 0 || raw.length > 512) return null;
  return HEADER_TOKEN_RE.test(raw) ? raw : null;
}

function positiveSeconds(raw: unknown, fallback: number): number {
  if (typeof raw !== "string" || !/^\d+$/.test(raw.trim())) return fallback;
  const n = Number(raw.trim());
  return Number.isSafeInteger(n) && n > 0 ? n : fallback;
}

function operatorSeatTtlSeconds(env: PagesContext["env"]): number {
  return positiveSeconds(env["VANT_OPERATOR_SEAT_TTL_SECONDS"], OPERATOR_SEAT_TTL_SECONDS);
}

function operatorSeatIdleSeconds(env: PagesContext["env"]): number {
  return positiveSeconds(env["VANT_OPERATOR_SEAT_IDLE_SECONDS"], OPERATOR_SEAT_IDLE_SECONDS);
}

// ---- property resolution (Pages settings env, never code strings) ----

/** The env key a property id resolves through: the inverse of the id law in
 *  api/properties.ts (VANT_PROPERTY_PROD_EU_ORIGIN lists as "prod-eu"), so
 *  a `-` in the id maps back to `_` in the key. */
export function originKeyFor(property: string): string {
  return `VANT_PROPERTY_${property.toUpperCase().replace(/-/g, "_")}_ORIGIN`;
}

export function podOriginFor(context: PagesContext, property: string): string | null {
  if (!ROUTE_RE.test(property)) return null;
  // the registry's own key first; the literal hyphen spelling stays readable
  // for a deploy that already named its var that way
  const origin =
    context.env[originKeyFor(property)] ?? context.env[`VANT_PROPERTY_${property.toUpperCase()}_ORIGIN`];
  if (typeof origin !== "string" || origin.length === 0) return null;
  return origin.replace(/\/+$/, "");
}

// ---- auth: forwarded, never logged (prd-web.md 3.1 / 6) ----

const cookieFor = (property: string) => `vg_session_${property}`;

function parseCookies(request: Request): Record<string, string> {
  const out: Record<string, string> = {};
  for (const part of (request.headers.get("Cookie") ?? "").split(/;\s*/)) {
    if (!part.includes("=")) continue;
    const name = part.slice(0, part.indexOf("="));
    try {
      out[name] = decodeURIComponent(part.slice(part.indexOf("=") + 1));
    } catch {
      continue; // malformed escape: skip the pair, never crash the bridge
    }
  }
  return out;
}

export function sessionCookieHeader(): string {
  return SESSION_COOKIE;
}

/** The dashboard ACCOUNT session id from the cookie (the ONE guarded
 *  reader, wave 19.18): a pair that does not decode is simply not
 *  counted (the same law podTokenFor got at the TC-scan). Until now
 *  auth_guard.ts and auth/session.ts decoded the raw header inline - a
 *  malformed-escape `bdash_session` value (stale cookie from an older
 *  deploy, edited cookie, hostile header) threw URIError INSIDE
 *  ensureAdmin and every gate surface 500'd raw (/api/users, /api/audit,
 *  /api/auth/session) while the login POSTs - which never ride the
 *  cookie - kept working. Untrusted request data is never allowed to
 *  crash a gate into a bare 500: no decodable value = no session, the
 *  typed 401 path names it honestly. */
export function dashSessionId(request: Request): string | null {
  const cookies = parseCookies(request);
  const sessionId = cookies[SESSION_COOKIE];
  return typeof sessionId === "string" && sessionId.length > 0 ? sessionId : null;
}

/** Access token resolution: explicit non-guest Authorization header, then
 *  a live SERVER-SIDE bound operator seat, then a carried guest header,
 *  then a bound guest seat, then the MVP raw-token cookie fallback. An
 *  active admin operator seat wins over an old tab's saved guest token;
 *  guest-only accounts and installs without an account store keep the old
 *  order. The token value never leaves this process except as the upstream
 *  Authorization header.
 *
 *  (audit TC-scan) A cookie value with a malformed escape (`vg_session_local=a%`)
 *  used to throw URIError INSIDE podTokenFor — every bridged route calls this
 *  first, so one junk header 500'd the whole bridge. The header is untrusted
 *  request data: a pair that does not decode is simply not counted. */
export async function podTokenFor(
  context: PagesContext,
  request: Request,
  property: string,
): Promise<string | null> {
  const auth = request.headers.get("Authorization");
  // RFC 7235: the auth scheme is case-insensitive. Matching only the exact
  // "Bearer " spelling dropped a valid "bearer <tok>" header, so the pod
  // received the call with no credential at all.
  const scheme = /^Bearer[ \t]+(.+)$/i.exec((auth ?? "").trim());
  const bearer = scheme ? headerSafeToken(scheme[1].trim()) ?? "" : "";
  const cookies = parseCookies(request);
  const sessionId = cookies[SESSION_COOKIE];
  if (sessionId && sessionId.startsWith("bsess_")) {
    try {
      const accounts = makeAccounts(storeFor(context), emailSalt(context));
      // a dead session (expired, store re-bound) falls through to the legacy
      // paths; a LIVE disabled session refuses all pod tokens.
      const session = await accounts.sessionFor(sessionId);
      if (session && !(await accounts.accountActive(sessionId))) return null;
      if (session) {
        const seat = await accounts.seatFor(sessionId, property, {
          idleSeconds: operatorSeatIdleSeconds(context.env),
        });
        if (seat?.kind === "operator") {
          // Explicit non-guest credentials still win; a carried vguest_ from
          // another tab must never shadow the active operator seat.
          if (bearer && !bearer.startsWith("vguest_")) return bearer;
          return seat.token;
        }
        if (bearer) return bearer;
        if (seat?.token) return seat.token;
      } else if (bearer) {
        return bearer;
      }
    } catch {
      if (bearer) return bearer;
    }
  } else if (bearer) {
    return bearer;
  }
  if (!ROUTE_RE.test(property)) return null;
  // A cookie is untrusted request data: a percent-decoded value with control
  // characters (vg_session_local=a%0d%0a...) must mean "no token", never a
  // Headers.set throw (HTTP 500 with a stack) inside the bridge.
  return headerSafeToken(cookies[cookieFor(property)]);
}

function emailSalt(context: PagesContext): string {
  const salt = context.env["VANT_EMAIL_SALT"];
  return typeof salt === "string" ? salt : "";
}

/** Best-effort seat audit write: no token values, no PII, never breaks the route. */
async function auditSeat(
  context: PagesContext,
  kind: Parameters<ReturnType<typeof makeLedger>["append"]>[0],
  detail: Record<string, string | number>,
): Promise<void> {
  try {
    await makeLedger(storeFor(context)).append(kind, detail);
  } catch {
    // store unavailable: the typed response is the record
  }
}

/** A pod answer that must not be followed: a manual-mode 3xx, or an opaque
 *  redirect (status 0) in a browser-like fetch runtime. */
function isPodRedirect(res: Response): boolean {
  return res.type === "opaqueredirect" || res.status === 0 || (res.status >= 300 && res.status < 400);
}

async function cancelPodBody(res: Response): Promise<void> {
  try {
    await res.body?.cancel();
  } catch {
    // body already closed or unreadable
  }
}

/** Read a pod JSON answer under the bridge's shared 1 MiB cap. `ok: false` is
 *  an unreadable or oversized body: verification treats it as unreachable,
 *  never as proof that a seat token is valid. */
async function readPodJson(res: Response): Promise<{ ok: true; body: unknown } | { ok: false }> {
  const capped = await readCappedResponse(res, BODY_LIMIT_BYTES);
  if (!capped.ok) return { ok: false };
  if (!capped.text) return { ok: true, body: null };
  try {
    return { ok: true, body: JSON.parse(capped.text) as unknown };
  } catch {
    return { ok: true, body: null };
  }
}

/** Verify an operator-seat token against the pod with a safe read call. */
async function verifyOperatorToken(
  origin: string,
  token: string,
): Promise<{ ok: true } | { ok: false; kind: "refused" | "unreachable" }> {
  try {
    const res = await fetch(`${origin}/mcp/exec`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({ tool: "guest_list", args: {} }),
      redirect: "manual",
      signal: AbortSignal.timeout(5_000),
    });
    if (isPodRedirect(res)) {
      await cancelPodBody(res);
      return { ok: false, kind: "unreachable" };
    }
    if (res.status === 401) {
      await cancelPodBody(res);
      return { ok: false, kind: "refused" };
    }
    const read = await readPodJson(res);
    if (!read.ok) return { ok: false, kind: "unreachable" };
    const body = read.body;
    if (!res.ok || !body || typeof body !== "object" || Array.isArray(body)) {
      return { ok: false, kind: "refused" };
    }
    const rec = body as { error?: unknown; result?: unknown };
    if (rec.error !== undefined || !("result" in rec)) {
      return { ok: false, kind: "refused" };
    }
    return { ok: true };
  } catch {
    return { ok: false, kind: "unreachable" };
  }
}

/** The JSON-RPC error shape the pod door sends: `jsonrpc: "2.0"` with an
 *  error object. Only a safe E_* reasonCode is ever read from it. */
function rpcRefusal(body: unknown): { isRpc: boolean; reasonCode: string | null } {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return { isRpc: false, reasonCode: null };
  }
  const rec = body as { jsonrpc?: unknown; error?: unknown };
  if (rec.jsonrpc !== "2.0" || !rec.error || typeof rec.error !== "object" || Array.isArray(rec.error)) {
    return { isRpc: false, reasonCode: null };
  }
  const reason = (rec.error as { reasonCode?: unknown }).reasonCode;
  return {
    isRpc: true,
    reasonCode: typeof reason === "string" && /^E_[A-Z0-9_]{2,63}$/.test(reason) ? reason : null,
  };
}

/** Verify a guest token against the pod with a safe read call. A pod 401
 *  means the token is invalid/expired/revoked. A 200 is proof only when the
 *  body is a JSON object with a `result` key and no `error` (a proxy HTML
 *  page proves nothing). A 403 counts only when it is the JSON-RPC guest
 *  gate refusal (a safe reasonCode such as E_GUEST_ADMIN: the pod resolved
 *  the guest, then refused the tool); a plain 403 (for example BLOCKED_IP)
 *  is not proof. A 429 counts only for the JSON-RPC guest budget refusal
 *  (reasonCode E_GUEST_THROTTLED, checked after the guest resolves); the
 *  door-wide limiter 429 runs before identity and carries no reasonCode. */
async function verifyGuestToken(
  origin: string,
  token: string,
): Promise<{ ok: true } | { ok: false; kind: "refused" | "unreachable" }> {
  try {
    const res = await fetch(`${origin}/mcp/exec`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({ tool: "brain_list", args: {} }),
      redirect: "manual",
      signal: AbortSignal.timeout(5_000),
    });
    if (isPodRedirect(res)) {
      await cancelPodBody(res);
      return { ok: false, kind: "unreachable" };
    }
    if (res.status === 401) {
      await cancelPodBody(res);
      return { ok: false, kind: "refused" };
    }
    let body: unknown = null;
    if (res.status === 200 || res.status === 403 || res.status === 429) {
      const read = await readPodJson(res);
      if (!read.ok) return { ok: false, kind: "unreachable" };
      body = read.body;
    } else {
      await cancelPodBody(res);
    }
    if (res.status === 403) {
      const refusal = rpcRefusal(body);
      return refusal.isRpc && refusal.reasonCode !== null
        ? { ok: true }
        : { ok: false, kind: "unreachable" };
    }
    if (res.status === 429) {
      const refusal = rpcRefusal(body);
      return refusal.reasonCode === "E_GUEST_THROTTLED"
        ? { ok: true }
        : { ok: false, kind: "unreachable" };
    }
    if (res.status === 200 && body && typeof body === "object" && !Array.isArray(body)) {
      const rec = body as { error?: unknown; result?: unknown };
      if (rec.error === undefined && "result" in rec) return { ok: true };
    }
    return { ok: false, kind: "unreachable" };
  } catch {
    return { ok: false, kind: "unreachable" };
  }
}

/** Token intake: ACCOUNT-bound sessions store the pasted token
 *  SERVER-SIDE (prd-web.md 3.5 session binding); the raw-token cookie
 *  path remains the unbound MVP fallback for installs without an
 *  account store.
 *
 *  `seat: "operator"` binds a short-lived scoped operator seat token
 *  (`vopcap_*`, minted by `vant guest seat`) to an ACTIVE ADMIN dashboard
 *  session only. The token is verified against the pod before storage,
 *  ordinary guest tokens (and guest binds) can never carry that seat, and
 *  operator binds never use the raw-cookie fallback. */
export async function establishSession(
  request: Request,
  env: PagesContext["env"],
  property: string,
): Promise<Response> {
  const ctx = { request, env, params: {} } as unknown as PagesContext;
  // Every bind spends an edge budget before any store read or pod verify:
  // an anonymous caller must not drive unbounded JSON parsing or pod checks.
  const budget = rateGate(ctx, "session", clientIp(request));
  if (budget) return budget;
  if (!ROUTE_RE.test(property)) {
    return json({ error: "The property id is not valid." }, 400);
  }
  let token = "";
  let seat: "guest" | "operator" = "guest";
  const parsed = await readJsonBody(request);
  if (!parsed.ok) {
    return parsed.tooLarge
      ? bodyTooLargeResponse()
      : json({ error: "Send a valid JSON body." }, 400);
  }
  if (!parsed.value || typeof parsed.value !== "object" || Array.isArray(parsed.value)) {
    return json({ error: "Send a valid JSON body." }, 400);
  }
  const body = parsed.value as { token?: unknown; seat?: unknown };
  if (typeof body.token === "string") token = body.token.trim();
  if (body.seat !== undefined && body.seat !== "guest" && body.seat !== "operator") {
    return json({ error: "E_BAD_BODY", detail: "Seat must be guest or operator." }, 400);
  }
  if (body.seat === "operator") seat = "operator";

  const cookies = parseCookies(request);
  const sessionId = cookies[SESSION_COOKIE];

  if (seat === "operator") {
    if (token.length === 0 || token.length > 512 || !OPERATOR_TOKEN_RE.test(token)) {
      await auditSeat(ctx, "auth.seat.operator.refused", { property, reason: "invalid_token" });
      return json(
        {
          error: "E_OPERATOR_TOKEN_INVALID",
          detail:
            "An operator seat needs a short-lived vopcap_ token made with `vant guest seat`. A vguest_ guest token or the pod master key will not work.",
        },
        400,
      );
    }
    if (!sessionId || !sessionId.startsWith("bsess_")) {
      await auditSeat(ctx, "auth.seat.operator.refused", { property, reason: "no_session" });
      return json(
        {
          error: "E_NO_SESSION",
          detail: "Sign in with an admin account first, then bind the operator seat.",
        },
        401,
      );
    }
    let accounts;
    try {
      accounts = makeAccounts(storeFor(ctx), emailSalt(ctx));
    } catch {
      return json({ error: "E_STORE_UNCONFIGURED", detail: "The account store is not available. Try again later." }, 503);
    }
    const session = await accounts.sessionFor(sessionId);
    if (!session) {
      await auditSeat(ctx, "auth.seat.operator.refused", { property, reason: "no_session" });
      return json({ error: "E_NO_SESSION", detail: "Your dashboard session has ended. Sign in again." }, 401);
    }
    if (!(await accounts.accountActive(sessionId))) {
      await auditSeat(ctx, "auth.seat.operator.refused", { property, reason: "disabled" });
      return json({ error: "E_ACCOUNT_DISABLED", detail: "This account is disabled. An admin must turn it back on." }, 403);
    }
    const who = await accounts.accountFor(sessionId);
    if (!who || who.role !== "admin") {
      await auditSeat(ctx, "auth.seat.operator.refused", { property, reason: "viewer" });
      return json(
        { error: "E_FORBIDDEN", detail: "Only admin accounts can bind an operator seat." },
        403,
      );
    }
    const origin = podOriginFor(ctx, property);
    if (!origin) {
      await auditSeat(ctx, "auth.seat.operator.refused", { property, reason: "origin_missing" });
      return json(
        {
          error: "E_OPERATOR_VERIFY_FAILED",
          detail: `${originKeyFor(property)} is not configured, so this site cannot check the operator seat token`,
        },
        503,
      );
    }
    const verify = await verifyOperatorToken(origin, token);
    if (!verify.ok) {
      await auditSeat(ctx, "auth.seat.operator.refused", {
        property,
        reason: verify.kind === "refused" ? "pod_refused" : "pod_unreachable",
      });
      if (verify.kind === "refused") {
        return json(
          {
            error: "E_OPERATOR_REFUSED",
            detail: "The pod refused this operator seat token. Make a new one with `vant guest seat` and try again.",
          },
          400,
        );
      }
      return json(
        {
          error: "E_OPERATOR_VERIFY_FAILED",
          detail: "The pod did not answer the operator seat check. Check that the pod is running, then try again.",
        },
        503,
      );
    }
    const bound = await accounts.bindToken(
      sessionId,
      property,
      token,
      "operator",
      operatorSeatTtlSeconds(env),
    );
    if (!bound) {
      // the session ended between the checks above and the write: never
      // answer bound:true for a seat that was not stored
      await auditSeat(ctx, "auth.seat.operator.refused", { property, reason: "no_session" });
      return json(
        {
          error: "E_NO_SESSION",
          detail: "Your dashboard session ended before the seat could be saved. Sign in again, then bind the seat.",
        },
        401,
      );
    }
    await auditSeat(ctx, "auth.seat.operator.bound", { property });
    return json({ ok: true, bound: true, operator: true });
  }

  if (!token.startsWith("vguest_") || token.length > 512 || !HEADER_TOKEN_RE.test(token)) {
    return json({ error: "That is not a guest token." }, 400);
  }

  if (sessionId && sessionId.startsWith("bsess_")) {
    try {
      const accounts = makeAccounts(storeFor(ctx), emailSalt(ctx));
      // a dead session (expired, store re-bound) is no account session:
      // the legacy path below, never "this account is disabled"
      const session = await accounts.sessionFor(sessionId);
      if (session && !(await accounts.accountActive(sessionId))) {
        return json({ error: "E_ACCOUNT_DISABLED", detail: "This account is disabled. An admin must turn it back on." }, 403);
      }
      if (session) {
        const origin = podOriginFor(ctx, property);
        if (!origin) {
          await auditSeat(ctx, "auth.seat.guest.refused", { property, reason: "origin_missing" });
          return json(
            {
              error: "E_GUEST_VERIFY_FAILED",
              detail: `${originKeyFor(property)} is not configured, so this site cannot check the guest token`,
            },
            503,
          );
        }
        const verify = await verifyGuestToken(origin, token);
        if (!verify.ok) {
          await auditSeat(ctx, "auth.seat.guest.refused", {
            property,
            reason: verify.kind === "refused" ? "pod_refused" : "pod_unreachable",
          });
          if (verify.kind === "refused") {
            return json(
              {
                error: "E_GUEST_REFUSED",
                detail: "The pod refused this guest token. Create a new one with `vant guest issue` and try again.",
              },
              400,
            );
          }
          return json(
            {
              error: "E_GUEST_VERIFY_FAILED",
              detail: "The pod did not answer the guest token check. Check that the pod is running, then try again.",
            },
            503,
          );
        }
        const hadOperator = session.seatKinds?.[property] === "operator";
        // guest bind replaces any previous seat kind (an operator key is
        // never kept behind a guest token's seat label)
        const bound = await accounts.bindToken(sessionId, property, token);
        if (!bound) {
          await auditSeat(ctx, "auth.seat.guest.refused", { property, reason: "no_session" });
          return json(
            {
              error: "E_NO_SESSION",
              detail: "Your dashboard session ended before the seat could be saved. Sign in again, then bind the seat.",
            },
            401,
          );
        }
        if (hadOperator) {
          await auditSeat(ctx, "auth.seat.operator.released", {
            property,
            reason: "guest_bind",
          });
        }
        await auditSeat(ctx, "auth.seat.guest.bound", { property });
        return json({ ok: true, bound: true });
      }
    } catch {
      // account store unavailable: legacy path below
    }
  }
  return new Response(JSON.stringify({ ok: true, bound: false }), {
    status: 200,
    headers: {
      "Content-Type": "application/json",
      "Cache-Control": "no-store",
      "Set-Cookie":
        `${cookieFor(property)}=${encodeURIComponent(token)}` +
        `; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=86400`,
    },
  });
}

export async function clearSession(
  request: Request,
  env: PagesContext["env"],
  property: string,
): Promise<Response> {
  const ctx = { request, env, params: {} } as unknown as PagesContext;
  const budget = rateGate(ctx, "session", clientIp(request));
  if (budget) return budget;
  if (!ROUTE_RE.test(property)) {
    return json({ error: "The property id is not valid." }, 400);
  }
  let released: "guest" | "operator" | null = null;
  const sessionId = dashSessionId(request);
  if (sessionId && sessionId.startsWith("bsess_")) {
    try {
      const accounts = makeAccounts(storeFor(ctx), emailSalt(ctx));
      released = await accounts.releaseToken(sessionId, property);
      if (released === "operator") {
        await auditSeat(ctx, "auth.seat.operator.released", {
          property,
          reason: "user_release",
        });
      }
    } catch {
      // store missing: the raw cookie is cleared regardless
    }
  }
  return new Response(JSON.stringify({ ok: true, released }), {
    status: 200,
    headers: {
      "Content-Type": "application/json",
      "Cache-Control": "no-store",
      "Set-Cookie": `${cookieFor(property)}=; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=0`,
    },
  });
}

// ---- per-client IP rate budget (edge mirror of EW4; the door stays boss) ----

const buckets = new Map<string, { window: number; count: number }>();
const RATE_PER_MIN_DEFAULT = 120;
const RATE_BUCKET_CAP = 5_000;

export function rateGate(context: PagesContext, scope: string, ip: string): Response | null {
  // Strict positive integer or the default: "0", "-5" and "Infinity" are not
  // valid budgets (Infinity would disable the gate, a negative would throttle
  // the first call).
  const limit = positiveSeconds(context.env["VANT_EDGE_RATE_PER_MIN"], RATE_PER_MIN_DEFAULT);
  const nowMs = Date.now();
  const now = Math.floor(nowMs / 60000);
  // Never key on an unverified client cookie: rotating it would buy a new budget.
  const key = `${scope}:${ip}`;
  // The bucket map is isolate-scoped. Expire old windows first, then evict
  // only the oldest live bucket so one spray of IPs cannot reset every budget.
  if (!buckets.has(key) && buckets.size >= RATE_BUCKET_CAP) {
    for (const [bucketKey, bucket] of buckets) {
      if (bucket.window !== now) buckets.delete(bucketKey);
    }
    if (buckets.size >= RATE_BUCKET_CAP) {
      const oldest = buckets.keys().next().value;
      if (oldest !== undefined) buckets.delete(oldest);
    }
  }
  const bucket = buckets.get(key);
  if (!bucket || bucket.window !== now) {
    // Delete before set so a fresh window moves the key to the newest
    // eviction slot instead of keeping its original insertion order.
    if (bucket) buckets.delete(key);
    buckets.set(key, { window: now, count: 1 });
    return null;
  }
  bucket.count += 1;
  if (bucket.count > limit) {
    const retryAfterSeconds = Math.max(1, Math.ceil(((now + 1) * 60000 - nowMs) / 1000));
    return json(
      {
        error: "E_EDGE_THROTTLED",
        detail: "This client made too many requests. Wait a moment, then try again.",
        retryAfterSeconds,
      },
      429,
      { "Retry-After": String(retryAfterSeconds) },
    );
  }
  return null;
}

export function clientIp(request: Request): string {
  // Cloudflare sets CF-Connecting-IP on every Pages request. A forwarded
  // header is a claim the caller chooses (T1070), so X-Forwarded-For and
  // X-Real-IP are never read: without the proxy header every caller shares
  // the "local" bucket instead of buying a new one per spoofed address.
  return request.headers.get("CF-Connecting-IP")?.trim() || "local";
}

// ---- per-property circuit breaker (prd-web.md 3.6) ----

interface Breaker {
  fails: number;
  openUntil: number;
  probeUntil: number;
}
const breakers = new Map<string, Breaker>();
const OPEN_AFTER = 5;
const COOLDOWN_MS = 15_000;
const PROBE_WINDOW_MS = 10_000;

function breakerFor(property: string): Breaker {
  let b = breakers.get(property);
  if (!b) {
    b = { fails: 0, openUntil: 0, probeUntil: 0 };
    breakers.set(property, b);
  }
  return b;
}

/** half-open: ONE request passes while the breaker cools down. */
export function breakerGate(property: string): { allow: boolean; reason?: string } {
  const b = breakerFor(property);
  const now = Date.now();
  if (b.openUntil > now) {
    return { allow: false, reason: "The pod paused new tries after several failed calls (breaker open). Try again in about 15 seconds." };
  }
  if (b.fails >= OPEN_AFTER) {
    if (b.probeUntil > now) {
      return { allow: false, reason: "The pod is testing one request after several failed calls. Try again shortly." };
    }
    b.probeUntil = now + PROBE_WINDOW_MS;
    return { allow: true };
  }
  return { allow: true };
}

export function breakerNote(property: string, ok: boolean): void {
  const b = breakerFor(property);
  if (ok) {
    b.fails = 0;
    b.openUntil = 0;
    b.probeUntil = 0;
    return;
  }
  b.fails += 1;
  b.probeUntil = 0;
  if (b.fails >= OPEN_AFTER) b.openUntil = Date.now() + COOLDOWN_MS;
}

export function breakerStates(): Record<string, { fails: number; state: string }> {
  const out: Record<string, { fails: number; state: string }> = {};
  const now = Date.now();
  for (const [property, b] of breakers) {
    out[property] = {
      fails: b.fails,
      state: b.openUntil > now
        ? "open"
        : b.fails >= OPEN_AFTER && b.probeUntil > now
          ? "half-open"
          : b.fails > 0 ? "degraded" : "closed",
    };
  }
  return out;
}

// ---- the forward itself ----

export async function bridgeOptions(context: PagesContext, request: Request): Promise<{
  origin: string | null;
  path: string;
  property: string;
  init: RequestInit;
}> {
  const url = new URL(request.url);
  const property = /^[a-z0-9-]{1,40}$/.test(url.searchParams.get("p") ?? "")
    ? (url.searchParams.get("p") as string)
    : "local";
  const path = url.pathname.replace(/^\/api/, ""); // /api/mcp/exec -> /mcp/exec
  const token = await podTokenFor(context, request, property);
  const headers = new Headers();
  headers.set("Accept", request.headers.get("Accept") ?? "*/*");
  // Defense in depth: a token that cannot ride a header means no credential
  // (the pod answers 401), never a Headers.set throw out of bridgeOptions.
  const safeToken = headerSafeToken(token);
  if (safeToken) headers.set("Authorization", `Bearer ${safeToken}`);
  const isStream = path === "/mcp/events";
  if (isStream) headers.set("Accept", "text/event-stream");
  if (request.method === "POST") {
    // The pod door refuses POSTs without an application/json Content-Type
    // (its own gate: simple cross-site text/plain bodies skip the CORS
    // preflight it defends against). The old bridge forwarded the body but
    // NOT its Content-Type — every exec upstream answered typed 415.
    headers.set("Content-Type", "application/json");
  }
  // teleport the body only for POSTs; never re-stream GET bodies.
  // (audit) The fixed abort budget must NOT ride the SSE hop: it killed every
  // /mcp/events connection 10s in (a live stream IS over-budget by design).
  // The pod owns its own keepalives; a dead upstream ends the response by itself.
  const timeoutSetting = context.env["VANT_BRIDGE_TIMEOUT_MS"];
  const init: RequestInit = {
    method: request.method,
    headers,
    // The guarded origin is the only one the bridge may talk to: a pod 3xx
    // is refused by forward() instead of followed to an unchecked host.
    redirect: "manual",
  };
  if (!isStream) {
    init.signal = AbortSignal.timeout(
      (typeof timeoutSetting === "string" ? Number(timeoutSetting) : 0) || 10_000,
    );
  }
  if (request.method === "POST") {
    init.body = request.body;
  }
  return { origin: podOriginFor(context, property), path, property, init };
}

export async function forward(
  context: PagesContext,
  request: Request,
  options: { requireSeat?: boolean } = {},
): Promise<Response> {
  const { origin, path, property, init } = await bridgeOptions(context, request);
  const hasCredential = init.headers instanceof Headers && init.headers.has("Authorization");
  // Spend the edge budget before any refusal branch writes to the ledger: an
  // anonymous caller must not drive unbounded ledger rows from a misconfigured
  // origin or an open breaker.
  const budget = rateGate(context, property, clientIp(request));
  if (budget) return budget;
  // Pre-auth refusals record a ledger row only when the caller carried a
  // credential. A request with no Authorization header writes nothing, so
  // anonymous traffic cannot fill the ledger even inside the rate budget.
  if (!origin) {
    if (hasCredential) ledgerRecord(context, "bridge.refused", { reason: "origin_missing", property });
    return json(
      {
        error: originKeyFor(property) + " is not configured",
        hint: "Add this pod address in the Pages project settings.",
      },
      503,
    );
  }
  // The public exec and event routes are seat-only. A caller with no resolved
  // pod token must fail closed at the edge instead of relying on the pod's
  // default mcp.requireKey=false, which would turn the bridge into an
  // anonymous proxy to the pod's tool surface. Refuse after the unconfigured
  // bridge refusal and before body read or upstream fetch.
  if (options.requireSeat === true && !hasCredential) {
    return json(
      {
        error: "E_BRIDGE_NO_TOKEN",
        property,
        detail: "A valid dashboard seat or guest token is required for this route.",
      },
      401,
    );
  }
  const gate = breakerGate(property);
  if (!gate.allow) {
    if (hasCredential) ledgerRecord(context, "bridge.refused", { reason: "breaker_open", property });
    return json({ error: "E_BRIDGE_BREAKER", detail: gate.reason }, 503);
  }

  // Every bridged POST (including /api/mcp/exec) rides the shared 1 MiB
  // UTF-8 body cap before the pod sees a byte. A streamed body is cancelled
  // once the cap is crossed; the capped text becomes the forwarded body.
  if (request.method === "POST") {
    const bodyRead = await readBodyText(request);
    if (!bodyRead.ok) return bodyTooLargeResponse();
    init.body = bodyRead.text;
  }

  try {
    const upstream = await fetch(origin + path + upstreamSearch(request.url), init);
    if (upstream.status >= 300 && upstream.status < 400) {
      breakerNote(property, false);
      if (hasCredential) ledgerRecord(context, "bridge.refused", { reason: "redirect", property });
      try {
        await upstream.body?.cancel();
      } catch {
        // redirect answer has no readable body
      }
      return json(
        {
          error: "E_BRIDGE_UNREACHABLE",
          property,
          detail: "The pod answered with a redirect. The bridge does not follow redirects.",
        },
        502,
      );
    }
    breakerNote(property, upstream.ok || (upstream.status >= 400 && upstream.status < 500));
    if (path === "/mcp/events") return streamResponse(upstream);
    const headers = new Headers();
    headers.set("Content-Type", upstream.headers.get("Content-Type") ?? "application/json");
    // A pod 429 (or 503) names its own wait in Retry-After: pass the header
    // through instead of dropping it at the edge, so the browser sees the
    // pod's number and not only the JSON body's retryAfterSeconds.
    const retryAfter = upstream.headers.get("Retry-After");
    if (retryAfter) headers.set("Retry-After", retryAfter);
    return new Response(upstream.body, { status: upstream.status, headers });
  } catch {
    breakerNote(property, false);
    ledgerRecord(context, "bridge.unreachable", { property });
    return json({ error: "E_BRIDGE_UNREACHABLE", property }, 502);
  }
}

/** The query the POD sees. `p` (which property - the bridge's own routing)
 *  and `h` (the deploy stamp, src/lib/build.ts) are edge-only: the pod door
 *  matches its owned routes by exact request target (`/mcp/exec`), so a
 *  forwarded `?h=`/`?p=` answered 404 there. Any other param (the event
 *  tap's `beat`) rides through untouched. */
function upstreamSearch(requestUrl: string): string {
  const params = new URL(requestUrl).searchParams;
  params.delete("p");
  params.delete("h");
  const rest = params.toString();
  return rest ? "?" + rest : "";
}

/** Ledger writes NEVER break the forward (best-effort, PII-free). */
function ledgerRecord(
  context: PagesContext,
  kind: Parameters<ReturnType<typeof makeLedger>["append"]>[0],
  detail: Record<string, string | number>,
): void {
  try {
    void makeLedger(storeFor(context)).append(kind, detail);
  } catch {
    // no account store bound: the ledger is a state, not a dependency
  }
}

function streamResponse(upstream: Response): Response {
  const headers = new Headers();
  headers.set("Content-Type", "text/event-stream");
  headers.set("Cache-Control", "no-cache, no-transform");
  return new Response(upstream.body, { status: upstream.status, headers });
}

// ---- note: import ordering (json used before definition) ----
export function json(payload: unknown, status = 200, extraHeaders: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { "Content-Type": "application/json", "Cache-Control": "no-store", ...extraHeaders },
  });
}

// eslint heuristics: handlers are exported per file, not here
export type { Handler };
