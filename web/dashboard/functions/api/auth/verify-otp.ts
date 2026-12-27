import type { Handler, PagesContext } from "../../types";
import { StoreUnavailableError, storeErrorResponse, storeFor } from "../../lib/kv";
import {
  SESSION_COOKIE,
  SESSION_TTL_SECONDS,
  makeAccounts,
} from "../../lib/accounts";
import { makeLedger, verdictKind } from "../../lib/ledger";
import { clientIp, json, rateGate } from "../../lib/bridge";
import { bodyTooLargeResponse, readJsonBody } from "../../lib/body";
import { mutationGuard } from "../../lib/origin-guard";
import { PROVIDER_ENV_KEYS } from "../../lib/provider";

/**
 * POST /api/auth/verify-otp  {email, code}
 * (prd-web.md 3.5): single-use verification against the HASHED code,
 * attempt-budgeted; success mints a session (`bsess_*`), serverside
 * bound, HttpOnly-cookie delivered. The FIRST account on a deployment
 * bootstraps as admin; every later one is viewer. Wave 19.16: the
 * BOLETE_ADMIN_ACCOUNT env pin overrides the race - the named email
 * verifies/veterans straight to admin (accounts.ts owns that law);
 * EMAIL_SUPPORT personalizes the disabled-account refusal.
 */

/** The BOLETE_ADMIN_ACCOUNT env value (optional; shape-checked). */
function adminEnv(context: PagesContext): string | null {
  const raw = context.env[PROVIDER_ENV_KEYS.adminAccount];
  const v = typeof raw === "string" ? raw.trim().toLowerCase() : "";
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v) ? v : null;
}

/** The EMAIL_SUPPORT env value (optional; lower-cased when set well). */
function support(context: PagesContext): string | null {
  const raw = context.env[PROVIDER_ENV_KEYS.supportEmail];
  const v = typeof raw === "string" ? raw.trim().toLowerCase() : "";
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v) ? v : null;
}

async function handleVerifyOtp(context: PagesContext): Promise<Response> {
  const refused = mutationGuard(context.request);
  if (refused) return refused;
  const budget = rateGate(context, "auth", clientIp(context.request));
  if (budget) return budget;

  let email = "";
  let code = "";
  const parsed = await readJsonBody(context.request);
  if (!parsed.ok) {
    return parsed.tooLarge
      ? bodyTooLargeResponse()
      : json({ error: "E_BAD_BODY", detail: "Send a JSON body with an email address and sign-in code." }, 400);
  }
  if (!parsed.value || typeof parsed.value !== "object" || Array.isArray(parsed.value)) {
    return json({ error: "E_BAD_BODY", detail: "Send a JSON body with an email address and sign-in code." }, 400);
  }
  const body = parsed.value as { email?: unknown; code?: unknown };
  if (typeof body.email === "string") email = body.email;
  if (typeof body.code === "string") code = body.code;

  let store;
  try {
    store = storeFor(context);
  } catch (err) {
    if (err instanceof StoreUnavailableError) {
      return json({ error: "E_STORE_UNCONFIGURED", detail: err.message }, 503);
    }
    throw err;
  }
  const accounts = makeAccounts(store, emailSalt(context), adminEnv(context) ?? undefined);
  const ledger = makeLedger(store);
  const verdict = await accounts.verifyOtp(email, code);

  switch (verdict.verdict) {
    case "ok": {
      const { account } = verdict;
      await ledger.append(verdictKind(verdict));
      await ledger.append("auth.session.created", { role: account.role });
      return new Response(
        JSON.stringify({ ok: true, role: account.role }),
        {
          status: 200,
          headers: {
            "Content-Type": "application/json",
            "Cache-Control": "no-store",
            "Set-Cookie": setCookieFor(verdict.sessionId),
          },
        },
      );
    }
    case "invalid":
      await ledger.append("auth.otp.failed", { reason: "invalid_email" });
      return json({ error: "E_EMAIL_INVALID", detail: "That does not look like an email address. Check it and try again." }, 400);
    case "mismatch":
      await ledger.append(verdictKind(verdict));
      return json({ error: "E_OTP_MISMATCH", detail: "That code is not correct. Check it and try again. Too many wrong tries will lock the code." }, 401);
    case "disabled": {
      await ledger.append("auth.otp.failed", { reason: "account_disabled" });
      const mailbox = support(context);
      return json(
        {
          error: "E_ACCOUNT_DISABLED",
          detail:
            "this account is disabled; an admin re-enables it" +
            (mailbox ? ` - reach the operator at ${mailbox} if that was a mistake` : ""),
        },
        403,
      );
    }
    case "burned":
      await ledger.append(verdictKind(verdict));
      return json({ error: "E_OTP_BURNED", detail: "Too many wrong tries for this code. Request a new sign-in code." }, 401);
    case "expired":
      await ledger.append("auth.otp.failed", { reason: "expired" });
      return json({ error: "E_OTP_EXPIRED", detail: "No active code exists for this address. Request a new sign-in code." }, 401);
  }
}

export const onRequestPost: Handler = async (context: PagesContext) => {
  try {
    return await handleVerifyOtp(context);
  } catch (err) {
    const failure = storeErrorResponse(err);
    if (failure) return failure;
    throw err;
  }
};

/** Every other method answers a typed 405 instead of falling through to
 *  the SPA asset (a 200 HTML answer reads as success). */
export const onRequest: Handler = (context) =>
  context.request.method === "POST"
    ? onRequestPost(context)
    : Promise.resolve(json({ error: "E_METHOD_NOT_ALLOWED", allow: "POST" }, 405));

export function setCookieFor(sessionId: string): string {
  return `${SESSION_COOKIE}=${encodeURIComponent(sessionId)}; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=${SESSION_TTL_SECONDS}`;
}

function emailSalt(context: PagesContext): string {
  const salt = context.env["VANT_EMAIL_SALT"];
  return typeof salt === "string" ? salt : "";
}
