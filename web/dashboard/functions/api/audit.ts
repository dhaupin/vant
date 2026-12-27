import type { Handler, PagesContext } from "../types";
import { storeErrorResponse, storeFor } from "../lib/kv";
import { LEDGER_PREFIX, makeLedger } from "../lib/ledger";
import { ensureAdmin } from "../lib/auth_guard";
import { rateGate, clientIp } from "../lib/bridge";
import { methods } from "../lib/methods";

/**
 * GET /api/audit (module #11, /audit, Tier S - prd-web.md 4): reads the
 * frontend's OWN audit ledger - auth outcomes, refusals, session
 * lifecycles - through the ONE admin gate (lib/auth_guard.ts): typed
 * 401 E_NO_SESSION / 401 E_ACCOUNT_DISABLED / 403 E_FORBIDDEN /
 * 503 E_STORE_UNCONFIGURED, never a swallow. No PII travels back -
 * ledger rows already hold only kinds + safe detail.
 */

export const onRequestGet: Handler = async (context: PagesContext) => {
  const budget = rateGate(context, "audit", clientIp(context.request));
  if (budget) return budget;

  try {
    const gate = await ensureAdmin(context);
    if (!gate.ok) return gate.response;

    const limitParam = new URL(context.request.url).searchParams.get("limit");
    const limit = Math.min(Math.max(Number(limitParam) || 50, 1), 200);
    const events = await makeLedger(storeFor(context)).recent(limit);
    return new Response(JSON.stringify({ events, prefix: LEDGER_PREFIX, count: events.length }), {
      status: 200,
      headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
    });
  } catch (err) {
    const failure = storeErrorResponse(err);
    if (failure) return failure;
    throw err;
  }
};

export const onRequest: Handler = methods({ GET: onRequestGet }, "GET");
