import type { Handler, PagesContext } from "../types";
import { StoreUnavailableError, storeFor } from "../lib/kv";
import { ensureAdmin } from "../lib/auth_guard";
import { methods } from "../lib/methods";
import { clientIp, rateGate } from "../lib/bridge";
import { bodyTooLargeResponse, readJsonBody } from "../lib/body";
import { mutationGuard } from "../lib/origin-guard";
import {
  DEFAULT_DASHBOARD_SETTINGS,
  dashboardSettingsStore,
  readDashboardSettings,
  shapeDashboardSettings,
  writeDashboardSettings,
} from "../lib/dashboard-settings";

/**
 * /api/dashboard-settings (Round 176): one dashboard-wide display setting.
 *
 *   GET  -> { settings: { showPrivateModels } }   (default false; missing or
 *           corrupt uses the fail-closed default)
 *   PUT  -> { ok: true, settings }                (admin account + an active
 *           operator seat for the named property; viewer/admin-without-operator
 *           refuse typed)
 *
 * The setting is a dashboard display policy, not the pod authority. The pod
 * door still requires an operator seat for storage/tmp calls and confines
 * storage reads to models/.
 */

const json = (payload: unknown, status = 200): Response =>
  new Response(JSON.stringify(payload), {
    status,
    headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
  });

const PROPERTY_RE = /^[a-z0-9-]{1,40}$/;

function propertyOf(request: Request): string | null {
  let raw = "local";
  try {
    raw = new URL(request.url).searchParams.get("p") ?? "local";
  } catch {
    return null;
  }
  return PROPERTY_RE.test(raw) ? raw : null;
}

export const onRequestGet: Handler = async (context: PagesContext) => {
  const budget = rateGate(context, "dashboard-settings", clientIp(context.request));
  if (budget) return budget;
  if (!propertyOf(context.request)) {
    return json(
      { error: "E_BAD_PROPERTY", detail: "The property id is not valid." },
      400,
    );
  }
  try {
    const store = storeFor(context);
    const settings = await readDashboardSettings(store);
    return json({ settings });
  } catch (err) {
    if (err instanceof StoreUnavailableError) {
      return json({
        settings: DEFAULT_DASHBOARD_SETTINGS,
        error: "E_STORE_UNCONFIGURED",
        detail: err.message,
      });
    }
    throw err;
  }
};

export const onRequestPut: Handler = async (context: PagesContext) => {
  const refused = mutationGuard(context.request);
  if (refused) return refused;
  const budget = rateGate(context, "dashboard-settings", clientIp(context.request));
  if (budget) return budget;
  const property = propertyOf(context.request);
  if (!property) {
    return json(
      { error: "E_BAD_PROPERTY", detail: "The property id is not valid." },
      400,
    );
  }

  let gate: Awaited<ReturnType<typeof ensureAdmin>>;
  try {
    gate = await ensureAdmin(context);
  } catch (err) {
    if (err instanceof StoreUnavailableError) {
      return json({ error: "E_STORE_UNCONFIGURED", detail: err.message }, 503);
    }
    throw err;
  }
  if (!gate.ok) return gate.response;

  try {
    const seat = await gate.api.seatFor(gate.sessionId, property, { touch: false });
    if (!seat || seat.kind !== "operator") {
      return json(
        {
          error: "E_OPERATOR_SEAT_REQUIRED",
          detail: `Changing dashboard settings needs an active operator seat for pod ${property}. Bind an operator seat in Settings, then try again.`,
        },
        403,
      );
    }
  } catch (err) {
    if (err instanceof StoreUnavailableError) {
      return json({ error: "E_STORE_UNCONFIGURED", detail: err.message }, 503);
    }
    throw err;
  }

  const parsed = await readJsonBody(context.request);
  if (!parsed.ok) {
    return parsed.tooLarge
      ? bodyTooLargeResponse()
      : json(
          {
            error: "E_DASHBOARD_SETTINGS_SHAPE: the save request must be valid JSON",
          },
          400,
        );
  }
  const shaped = shapeDashboardSettings(parsed.value);
  if (!shaped.ok) return json({ error: shaped.error }, 400);

  try {
    const store = dashboardSettingsStore(context);
    await writeDashboardSettings(store, shaped.settings);
    return json({ ok: true, settings: shaped.settings });
  } catch (err) {
    if (err instanceof StoreUnavailableError) {
      return json({ error: "E_STORE_UNCONFIGURED", detail: err.message }, 503);
    }
    throw err;
  }
};

export const onRequest: Handler = methods({ GET: onRequestGet, PUT: onRequestPut }, "GET, PUT");
