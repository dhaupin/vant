import type { Handler, PagesContext } from "../../types";
import { storeErrorResponse, storeFor } from "../../lib/kv";
import { makeLedger } from "../../lib/ledger";
import { ensureAdmin } from "../../lib/auth_guard";
import { clientIp, json, rateGate } from "../../lib/bridge";
import { bodyTooLargeResponse, readJsonBody } from "../../lib/body";
import { mutationGuard } from "../../lib/origin-guard";

/**
 * POST /api/users/set-status  {emailHash, status: active|disabled}
 * (catalog #13; prd-web.md 3.5): admin-only roster mutation - a
 * disabled account dies at EVERY gate (verify, session probe, bridge
 * bound tokens, audit) through accountActive(). Self-disable is
 * REFUSED with typed E_SELF_DISABLE - the honest lockout note. Wave
 * 19.16: the BOLETE_ADMIN_ACCOUNT pin is protected - disabling it
 * would brick the deterministic admin path, so the door refuses first
 * (battery: self-disable above stays for a non-pinned operator).
 *
 * (wave 19.20) a REAL route file: the logic lived only inside
 * POST /api/users while the roster UI (src/api.ts) called
 * /api/users/set-status - every toggle 404'd (Text: "status change
 * failed") forever. The handler MOVED here (index.ts POST delegates
 * to import the same module) so both URLs speak the ONE law.
 */

async function handleSetStatus(context: PagesContext): Promise<Response> {
  const refused = mutationGuard(context.request);
  if (refused) return refused;
  const budget = rateGate(context, "users", clientIp(context.request));
  if (budget) return budget;
  const gate = await ensureAdmin(context);
  if (!gate.ok) return gate.response;

  let emailHash = "";
  let status = "";
  const parsed = await readJsonBody(context.request);
  if (!parsed.ok) {
    return parsed.tooLarge
      ? bodyTooLargeResponse()
      : json({ error: "E_BAD_BODY", detail: "Send a JSON body with emailHash and status." }, 400);
  }
  if (!parsed.value || typeof parsed.value !== "object" || Array.isArray(parsed.value)) {
    return json({ error: "E_BAD_BODY", detail: "Send a JSON body with emailHash and status." }, 400);
  }
  const body = parsed.value as { emailHash?: unknown; status?: unknown };
  if (typeof body.emailHash === "string") emailHash = body.emailHash.trim().toLowerCase();
  if (typeof body.status === "string") status = body.status;
  if (status !== "active" && status !== "disabled") {
    return json({ error: "E_BAD_STATUS", detail: "Status must be active or disabled." }, 400);
  }
  if (status === "disabled" && gate.protectedHash && emailHash === gate.protectedHash) {
    return json(
      {
        error: "E_ADMIN_PROTECTED",
        detail:
          "This account is the main admin set by BOLETE_ADMIN_ACCOUNT, so it cannot be disabled. To retire it, point BOLETE_ADMIN_ACCOUNT at another address first.",
      },
      409,
    );
  }
  if (emailHash === gate.emailHash && status === "disabled") {
    return json(
      { error: "E_SELF_DISABLE", detail: "You cannot disable your own account. Ask another admin to do it." },
      400,
    );
  }
  let clearedOperatorSeats = 0;
  if (status === "disabled") {
    clearedOperatorSeats = await gate.api.clearOperatorSeats(emailHash);
  }
  const ok = await gate.api.setAccountStatus(emailHash, status);
  if (!ok) return json({ error: "E_NO_ACCOUNT", detail: "No account matches that user. Refresh the list and try again." }, 404);

  const ledger = makeLedger(storeFor(context));
  await ledger.append(
    status === "disabled" ? "auth.account.disabled" : "auth.account.activated",
    {}, // BY DESIGN no target hash in the ledger: the roster is the only place it lives
  );
  if (clearedOperatorSeats > 0) {
    await ledger.append("auth.seat.operator.released", {
      reason: "account_disabled",
      count: clearedOperatorSeats,
    });
  }
  return json({ ok: true });
}

export const onRequestPost: Handler = async (context: PagesContext) => {
  try {
    return await handleSetStatus(context);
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
