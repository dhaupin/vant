import type { Handler, PagesContext } from "../../types";
import {
  EmailDeliveryError,
  EmailSenderUnavailableError,
  sendOtpEmail,
} from "../../lib/email";
import { StoreUnavailableError, storeErrorResponse, storeFor } from "../../lib/kv";
import { OTP_TTL_SECONDS, REQUEST_COOLDOWN_SECONDS, makeAccounts } from "../../lib/accounts";
import { makeLedger, verdictKind } from "../../lib/ledger";
import { clientIp, json, rateGate } from "../../lib/bridge";
import { bodyTooLargeResponse, readJsonBody } from "../../lib/body";
import { mutationGuard } from "../../lib/origin-guard";

/**
 * POST /api/auth/request-otp  {email}
 * (prd-web.md 3.5): mint a 6-digit single-use code, stored HASHED with
 * a 10-minute TTL, throttled per email (cooldown), and sent by the
 * deployment's configured sender. Every outcome is a TYPED state the
 * UI renders - a refusal is never swallowed, a success never faked.
 */

async function handleRequestOtp(context: PagesContext): Promise<Response> {
  const refused = mutationGuard(context.request);
  if (refused) return refused;
  const budget = rateGate(context, "auth", clientIp(context.request));
  if (budget) return budget;

  let email = "";
  const parsed = await readJsonBody(context.request);
  if (!parsed.ok) {
    return parsed.tooLarge
      ? bodyTooLargeResponse()
      : json({ error: "E_BAD_BODY", detail: "Send a JSON body with an email address." }, 400);
  }
  if (!parsed.value || typeof parsed.value !== "object" || Array.isArray(parsed.value)) {
    return json({ error: "E_BAD_BODY", detail: "Send a JSON body with an email address." }, 400);
  }
  const body = parsed.value as { email?: unknown };
  if (typeof body.email === "string") email = body.email;

  let store;
  try {
    store = storeFor(context);
  } catch (err) {
    if (err instanceof StoreUnavailableError) {
      return json({ error: "E_STORE_UNCONFIGURED", detail: err.message }, 503);
    }
    throw err;
  }
  const accounts = makeAccounts(store, emailSalt(context));
  // the app's own ledger records auth outcomes WITHOUT PII (no email
  // bodies, addresses, or session ids - kind + outcome only)
  const ledger = makeLedger(store);
  const verdict = await accounts.requestOtp(email);
  if (verdict.verdict === "invalid") {
    await ledger.append("auth.otp.failed", { reason: "invalid_email" });
    return json({ error: "E_EMAIL_INVALID", detail: "That does not look like an email address. Check it and try again." }, 400);
  }
  if (verdict.verdict === "cooldown") {
    await ledger.append(verdictKind(verdict));
    // A 429 names its own wait: the remaining cooldown seconds, in the
    // Retry-After header and in the body (same shape as the edge rateGate).
    const wait =
      Number.isFinite(verdict.retryAfterSeconds) && verdict.retryAfterSeconds > 0
        ? Math.max(1, Math.ceil(verdict.retryAfterSeconds))
        : REQUEST_COOLDOWN_SECONDS;
    return json(
      {
        error: "E_OTP_COOLDOWN",
        detail: "A sign-in code was sent to this address recently. Wait a moment before asking for another.",
        retryAfterSeconds: wait,
      },
      429,
      { "Retry-After": String(wait) },
    );
  }

  try {
    await sendOtpEmail(context, { to: email.trim(), code: verdict.code, ttlMinutes: Math.round(OTP_TTL_SECONDS / 60) });
  } catch (err) {
    // delivery failed: the code never reached anyone, so holding the
    // cooldown would lock the address out for a sender outage it did not
    // cause. Release both rows so the retry is immediate.
    await accounts.releaseOtp(email);
    await ledger.append("bridge.refused", { reason: err instanceof EmailSenderUnavailableError ? "sender_unconfigured" : "delivery" });
    if (err instanceof EmailSenderUnavailableError) {
      return json({ error: "E_EMAIL_UNCONFIGURED", detail: err.message }, 503);
    }
    if (err instanceof EmailDeliveryError) {
      return json({ error: "E_EMAIL_DELIVERY", detail: err.message }, 502);
    }
    return json({ error: "E_EMAIL_DELIVERY", detail: "The email sender failed before the code was sent. Try again in a moment." }, 502);
  }
  await ledger.append(verdictKind(verdict));
  return json({ ok: true });
}

export const onRequestPost: Handler = async (context: PagesContext) => {
  try {
    return await handleRequestOtp(context);
  } catch (err) {
    const failure = storeErrorResponse(err);
    if (failure) return failure;
    throw err;
  }
};

/** Every other method answers a typed 405 instead of falling through to
 *  the SPA asset (observed live: GET answered 200 text/html). */
export const onRequest: Handler = (context) =>
  context.request.method === "POST"
    ? onRequestPost(context)
    : Promise.resolve(json({ error: "E_METHOD_NOT_ALLOWED", allow: "POST" }, 405));

function emailSalt(context: PagesContext): string {
  const salt = context.env["VANT_EMAIL_SALT"];
  return typeof salt === "string" ? salt : "";
}
