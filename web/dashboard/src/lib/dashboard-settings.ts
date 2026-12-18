/**
 * Client helpers for the dashboard-wide display settings (Round 176).
 * The dashboard edge owns the stored value; missing or bad answers read as
 * the fail-closed default (private models hidden).
 */

import { timeoutSignal } from "../api";

export interface DashboardSettings {
  showPrivateModels: boolean;
}

export const DEFAULT_DASHBOARD_SETTINGS: DashboardSettings = {
  showPrivateModels: false,
};

export function parseDashboardSettings(raw: unknown): DashboardSettings {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { ...DEFAULT_DASHBOARD_SETTINGS };
  }
  const rec = raw as Record<string, unknown>;
  const settings = rec.settings;
  if (!settings || typeof settings !== "object" || Array.isArray(settings)) {
    return { ...DEFAULT_DASHBOARD_SETTINGS };
  }
  return {
    showPrivateModels: (settings as Record<string, unknown>).showPrivateModels === true,
  };
}

export function dashboardSettingsUrl(property: string): string {
  return property && property !== "local"
    ? `/api/dashboard-settings?p=${encodeURIComponent(property)}`
    : "/api/dashboard-settings";
}

export async function loadDashboardSettings(property: string): Promise<DashboardSettings> {
  try {
    const res = await fetch(dashboardSettingsUrl(property), { signal: timeoutSignal() });
    if (!res.ok) return { ...DEFAULT_DASHBOARD_SETTINGS };
    return parseDashboardSettings(await res.json().catch(() => null));
  } catch {
    return { ...DEFAULT_DASHBOARD_SETTINGS };
  }
}

export async function saveDashboardSettings(
  property: string,
  settings: DashboardSettings,
): Promise<DashboardSettings> {
  const res = await fetch(dashboardSettingsUrl(property), {
    signal: timeoutSignal(),
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ showPrivateModels: settings.showPrivateModels }),
  });
  const data = (await res.json().catch(() => null)) as
    | { settings?: unknown; error?: string; detail?: string }
    | null;
  if (!res.ok) {
    throw new Error(
      data?.detail ?? data?.error ?? "The server did not save this dashboard setting.",
    );
  }
  return parseDashboardSettings(data);
}
