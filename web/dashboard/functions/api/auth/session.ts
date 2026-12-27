import type { Handler, PagesContext } from "../../types";
import { StoreFailureError, StoreUnavailableError, storeErrorResponse, storeFor } from "../../lib/kv";
import { SESSION_COOKIE, makeAccounts } from "../../lib/accounts";
import { makeLedger } from "../../lib/ledger";
import { clientIp, dashSessionId, json, rateGate } from "../../lib/bridge";
import { mutationGuard } from "../../lib/origin-guard";

/**
 * GET    /api/auth/session  -> the dashboard account state, honestly:
 *          200 {role, bound, operator} when a live bsess_ cookie reads,
 *          401 {error: "E_NO_SESSION"} otherwise. `bound` reports whether
 *          a live seat token is bound SERVER-SIDE for the ?p= property
 *          (prd-web.md 3.5 session binding); `operator` reports a live
 *          admin operator seat. The client never sees the token, hash, or email.
 * DELETE /api/auth/session  -> destroys the server-side session and
 *          clears the cookie. Empty-cookie logout still answers ok.
 */

const PROPERTY_RE = /^[a-z0-9-]{1,40}$/;

async function handleAuthSessionGet(context: PagesContext): Promise<Response> {
  // The identity probe reads KV on every call with a bsess_-shaped cookie:
  // spend its own edge budget before any store read. The separate scope
  // keeps session polling from eating the sign-in (auth) budget.
  const budget = rateGate(context, "auth-session", clientIp(context.request));
  if (budget) return budget;
  // Same property-id rule as /api/session and /api/dashboard-settings: an
  // id the app never uses must not become a seat-lookup key.
  const asked = new URL(context.request.url).searchParams.get("p") ?? "local";
  if (!PROPERTY_RE.test(asked)) {
    return json({ error: "E_BAD_PROPERTY", detail: "The property id is not valid." }, 400);
  }
  let store;
  try {
    store = storeFor(context);
  } catch (err) {
    if (err instanceof StoreUnavailableError) {
      return json(
        { error: "E_STORE_UNCONFIGURED", detail: err.message },
        503,
      );
    }
    throw err;
  }
  const sessionId = readSessionId(context.request);
  if (!sessionId) return json({ error: "E_NO_SESSION" }, 401);
  const accounts = makeAccounts(store, emailSalt(context));
  const session = await accounts.sessionFor(sessionId);
  if (!session) return json({ error: "E_NO_SESSION" }, 401);
  // disabled accounts die at every gate, including the identity probe
  if (!(await accounts.accountActive(sessionId))) {
    return json({ error: "E_ACCOUNT_DISABLED" }, 401);
  }
  const property =
    new URL(context.request.url).searchParams.get("p") ?? "local";
  const who = await accounts.accountFor(sessionId);
  if (!who) return json({ error: "E_NO_SESSION" }, 401);
  const idleSetting = context.env["VANT_OPERATOR_SEAT_IDLE_SECONDS"];
  const idleSeconds =
    typeof idleSetting === "string" && /^\d+$/.test(idleSetting.trim()) && Number(idleSetting) > 0
      ? Number(idleSetting)
      : undefined;
  const seat = await accounts.seatFor(sessionId, property, { idleSeconds, touch: false });
  return json({
    role: who.role,
    bound: !!seat,
    operator: !!seat && seat.kind === "operator" && who.role === "admin",
  });
}

export const onRequestGet: Handler = async (context: PagesContext) => {
  try {
    return await handleAuthSessionGet(context);
  } catch (err) {
    const failure = storeErrorResponse(err);
    if (failure) return failure;
    throw err;
  }
};

/** Every property session cookie named in the request (plus the asked
 *  property when present) must expire on account sign-out. Leaving other
 *  vg_session_* cookies alive lets a raw-cookie fallback authenticate a
 *  signed-out browser on another property. */
function sessionCookiesToExpire(request: Request): string[] {
  const names = new Set<string>([SESSION_COOKIE]);
  for (const part of (request.headers.get("Cookie") ?? "").split(/;\s*/)) {
    const eq = part.indexOf("=");
    if (eq < 0) continue;
    const name = part.slice(0, eq).trim();
    if (/^vg_session_[a-z0-9-]{1,40}$/.test(name)) names.add(name);
  }
  const asked = new URL(request.url).searchParams.get("p");
  if (asked && /^[a-z0-9-]{1,40}$/.test(asked)) names.add(`vg_session_${asked}`);
  return [...names];
}

function expiredSessionHeaders(request: Request): Headers {
  const headers = new Headers({
    "Content-Type": "application/json",
    "Cache-Control": "no-store",
  });
  for (const name of sessionCookiesToExpire(request)) {
    headers.append(
      "Set-Cookie",
      `${name}=; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=0`,
    );
  }
  return headers;
}

export const onRequestDelete: Handler = async (context: PagesContext) => {
  const refused = mutationGuard(context.request);
  if (refused) return refused;
  // Logout shares the identity probe's edge budget: a random bsess_ cookie
  // must not drive unbounded store writes or ledger rows.
  const budget = rateGate(context, "auth-session", clientIp(context.request));
  if (budget) return budget;
  const sessionId = readSessionId(context.request);
  let storeFailure: Response | null = null;
  if (sessionId && sessionId.startsWith("bsess_")) {
    try {
      const store = storeFor(context);
      const accounts = makeAccounts(store, emailSalt(context));
      // Only a live session is destroyed and recorded: an invented cookie
      // writes no ledger row.
      const session = await accounts.sessionFor(sessionId);
      if (session) {
        await accounts.destroySession(sessionId);
        // the ledger note records the LOGOUT event (no session id - PII-free)
        await makeLedger(store).append("auth.session.destroyed", {});
      }
    } catch (err) {
      if (err instanceof StoreFailureError) {
        storeFailure = storeErrorResponse(err);
      } else if (!(err instanceof StoreUnavailableError)) {
        throw err;
      }
      // store missing: the cookie is being cleared regardless
    }
  }
  const body = storeFailure ? await storeFailure.text() : JSON.stringify({ ok: true });
  return new Response(body, {
    status: storeFailure ? storeFailure.status : 200,
    headers: expiredSessionHeaders(context.request),
  });
};

/** Every other method answers a typed 405 instead of falling through to
 *  the SPA asset or Pages' empty 405 (observed live on POST). */
export const onRequest: Handler = (context) => {
  const method = context.request.method;
  if (method === "GET") return onRequestGet(context);
  if (method === "DELETE") return onRequestDelete(context);
  return Promise.resolve(
    json({ error: "E_METHOD_NOT_ALLOWED", allow: "GET, DELETE" }, 405),
  );
};

/** (wave 19.18) the ONE guarded session read via bridge.dashSessionId:
 *  a malformed-escape `bdash_session` pair used to throw URIError HERE
 *  (raw-string decode of untrusted request data) and 500 the probe AND
 *  the DELETE logout; now it counts as no session, typed 401 / ok like
 *  any other signed-out state. Exported so tests can keep pinning it. */
function readSessionId(request: Request): string | null {
  return dashSessionId(request);
}

function emailSalt(context: PagesContext): string {
  const salt = context.env["VANT_EMAIL_SALT"];
  return typeof salt === "string" ? salt : "";
}

export { readSessionId };
