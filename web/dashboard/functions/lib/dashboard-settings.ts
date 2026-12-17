import type { PagesContext } from "../types";
import { storeFor } from "./kv";

/**
 * Dashboard-wide display settings (Round 176, admin/operator setting).
 *
 * ONE KV key carries the dashboard's non-secret display policy. Reads are
 * safe for the dashboard shell; writes are gated at the route by the admin
 * account + active operator seat. Missing or corrupt rows read as the
 * fail-closed default: private models are hidden.
 */

export const DASHBOARD_SETTINGS_KEY = "dashboard:settings";

export interface DashboardSettings {
  showPrivateModels: boolean;
}

export const DEFAULT_DASHBOARD_SETTINGS: DashboardSettings = Object.freeze({
  showPrivateModels: false,
});

export interface StoreLike {
  get(key: string): Promise<string | null>;
  put(key: string, value: string): Promise<void>;
}

export function parseDashboardSettings(raw: unknown): DashboardSettings {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { ...DEFAULT_DASHBOARD_SETTINGS };
  }
  const rec = raw as Record<string, unknown>;
  return { showPrivateModels: rec.showPrivateModels === true };
}

export async function readDashboardSettings(store: StoreLike): Promise<DashboardSettings> {
  const raw = await store.get(DASHBOARD_SETTINGS_KEY);
  if (!raw) return { ...DEFAULT_DASHBOARD_SETTINGS };
  try {
    return parseDashboardSettings(JSON.parse(raw));
  } catch {
    return { ...DEFAULT_DASHBOARD_SETTINGS };
  }
}

export function shapeDashboardSettings(
  body: unknown,
): { ok: true; settings: DashboardSettings } | { ok: false; error: string } {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return {
      ok: false,
      error: "E_DASHBOARD_SETTINGS_SHAPE: send a JSON object with showPrivateModels true or false",
    };
  }
  const rec = body as Record<string, unknown>;
  if (typeof rec.showPrivateModels !== "boolean") {
    return {
      ok: false,
      error: "E_DASHBOARD_SETTINGS_SHAPE: showPrivateModels must be true or false",
    };
  }
  return { ok: true, settings: { showPrivateModels: rec.showPrivateModels } };
}

export async function writeDashboardSettings(
  store: StoreLike,
  settings: DashboardSettings,
): Promise<void> {
  await store.put(
    DASHBOARD_SETTINGS_KEY,
    JSON.stringify({ v: 1, showPrivateModels: settings.showPrivateModels }),
  );
}

export function dashboardSettingsStore(context: PagesContext): StoreLike {
  return storeFor(context);
}
