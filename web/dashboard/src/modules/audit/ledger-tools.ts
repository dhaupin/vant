import type { PodAuditEntry } from "./index";

/**
 * Pure helpers for the Pod audit ledger: URL state, saved filters per seat,
 * and safe client-side export. Nothing here invents rows or sends data out.
 */

export const AUDIT_LIMIT_OPTIONS = [25, 50, 100] as const;
export const AUDIT_SAVED_FILTERS_MAX = 12;
export const AUDIT_SEARCH_PARAM = "audit_q";
export const AUDIT_ACTION_PARAM = "audit_action";
export const AUDIT_LIMIT_PARAM = "audit_limit";
const AUDIT_SAVED_FILTERS_PREFIX = "bolete-audit-filters:";

export type AuditExportFormat = "json" | "csv";

export interface AuditFilterState {
  search: string;
  action: string;
  limit: number;
}

export interface AuditSavedFilter extends AuditFilterState {
  id: string;
  name: string;
}

export type SaveAuditFilterResult =
  | { ok: true; filters: AuditSavedFilter[]; saved: AuditSavedFilter }
  | { ok: false; error: string };

const DEFAULT_FILTER: AuditFilterState = { search: "", action: "all", limit: 50 };

function validLimit(value: unknown): number {
  const n = typeof value === "number" ? value : typeof value === "string" ? Number(value) : NaN;
  return (AUDIT_LIMIT_OPTIONS as readonly number[]).includes(n) ? n : DEFAULT_FILTER.limit;
}

function cleanAction(value: unknown): string {
  if (typeof value !== "string") return "all";
  const next = value.trim().slice(0, 120);
  return next || "all";
}

function safeProperty(property: string): string {
  const clean = (property || "local")
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40);
  return clean || "local";
}

/** Read the ledger's search, action, and limit from the page query string. */
export function auditUrlStateFromSearch(search: string): AuditFilterState {
  let params: URLSearchParams;
  try {
    params = new URLSearchParams(search.startsWith("?") ? search.slice(1) : search);
  } catch {
    return { ...DEFAULT_FILTER };
  }
  return {
    search: (params.get(AUDIT_SEARCH_PARAM) ?? "").slice(0, 200),
    action: cleanAction(params.get(AUDIT_ACTION_PARAM)),
    limit: validLimit(params.get(AUDIT_LIMIT_PARAM)),
  };
}

/** Write the ledger state into the query string, preserving other params. */
export function withAuditUrlState(search: string, state: Partial<AuditFilterState>): string {
  let params: URLSearchParams;
  try {
    params = new URLSearchParams(search.startsWith("?") ? search.slice(1) : search);
  } catch {
    params = new URLSearchParams();
  }
  const merged: AuditFilterState = { ...auditUrlStateFromSearch(search), ...state };
  const q = merged.search.slice(0, 200);
  if (q) params.set(AUDIT_SEARCH_PARAM, q);
  else params.delete(AUDIT_SEARCH_PARAM);

  const action = cleanAction(merged.action);
  if (action !== "all") params.set(AUDIT_ACTION_PARAM, action);
  else params.delete(AUDIT_ACTION_PARAM);

  const limit = validLimit(merged.limit);
  if (limit !== DEFAULT_FILTER.limit) params.set(AUDIT_LIMIT_PARAM, String(limit));
  else params.delete(AUDIT_LIMIT_PARAM);

  const query = params.toString();
  return query ? `?${query}` : "";
}

/** Saved filters stay per property and seat in this browser. */
export function auditSavedFiltersKey(
  property: string,
  operatorSeat: boolean,
  role?: string | null,
): string {
  const seat = operatorSeat
    ? "operator"
    : role === "admin" || role === "viewer"
      ? role
      : "guest";
  return `${AUDIT_SAVED_FILTERS_PREFIX}${safeProperty(property)}:${seat}`;
}

export function auditFilterId(name: string, taken: readonly string[] = []): string {
  const base =
    name
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 40) || "filter";
  let id = base;
  let n = 2;
  while (taken.includes(id)) {
    id = `${base}-${n}`;
    n += 1;
  }
  return id;
}

/** Validate stored presets on read; corrupt or hostile values are dropped. */
export function parseSavedAuditFilters(raw: unknown): AuditSavedFilter[] {
  let value = raw;
  if (typeof raw === "string") {
    try {
      value = JSON.parse(raw);
    } catch {
      return [];
    }
  }
  if (!Array.isArray(value)) return [];
  const out: AuditSavedFilter[] = [];
  const names = new Set<string>();
  const ids = new Set<string>();
  for (const item of value) {
    if (out.length >= AUDIT_SAVED_FILTERS_MAX) break;
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const row = item as Record<string, unknown>;
    const name = typeof row.name === "string" ? row.name.trim().replace(/\s+/g, " ").slice(0, 60) : "";
    const nameKey = name.toLowerCase();
    if (!name || names.has(nameKey)) continue;
    let id = typeof row.id === "string" ? row.id.trim().slice(0, 80) : "";
    if (!id || ids.has(id)) id = auditFilterId(name, [...ids]);
    if (ids.has(id)) continue;
    names.add(nameKey);
    ids.add(id);
    out.push({
      id,
      name,
      search: typeof row.search === "string" ? row.search.slice(0, 200) : "",
      action: cleanAction(row.action),
      limit: validLimit(row.limit),
    });
  }
  return out;
}

function auditStorage(): Storage | null {
  try {
    return typeof globalThis.localStorage === "undefined" ? null : globalThis.localStorage;
  } catch {
    return null;
  }
}

export function loadSavedAuditFilters(key: string): AuditSavedFilter[] {
  const storage = auditStorage();
  if (!storage) return [];
  try {
    return parseSavedAuditFilters(storage.getItem(key));
  } catch {
    return [];
  }
}

export function saveSavedAuditFilters(
  key: string,
  filters: readonly AuditSavedFilter[],
): AuditSavedFilter[] {
  const clean = parseSavedAuditFilters(filters);
  const storage = auditStorage();
  if (storage) {
    try {
      storage.setItem(key, JSON.stringify(clean));
    } catch {
      // Storage blocked: presets still work for this page view.
    }
  }
  return clean;
}

export function upsertSavedAuditFilter(
  filters: readonly AuditSavedFilter[],
  name: string,
  state: AuditFilterState,
): SaveAuditFilterResult {
  const cleanName =
    typeof name === "string" ? name.trim().replace(/\s+/g, " ").slice(0, 60) : "";
  if (!cleanName) return { ok: false, error: "Enter a name for this filter." };
  const existingIndex = filters.findIndex(
    (filter) => filter.name.toLowerCase() === cleanName.toLowerCase(),
  );
  if (existingIndex < 0 && filters.length >= AUDIT_SAVED_FILTERS_MAX) {
    return {
      ok: false,
      error: `You can save up to ${AUDIT_SAVED_FILTERS_MAX} filters for this seat. Remove one first.`,
    };
  }
  const base: AuditFilterState = {
    search: typeof state.search === "string" ? state.search.slice(0, 200) : "",
    action: cleanAction(state.action),
    limit: validLimit(state.limit),
  };
  if (existingIndex >= 0) {
    const saved: AuditSavedFilter = { ...filters[existingIndex], ...base, name: cleanName };
    const next = filters.map((filter, index) => (index === existingIndex ? saved : filter));
    return { ok: true, filters: parseSavedAuditFilters(next), saved };
  }
  const saved: AuditSavedFilter = {
    id: auditFilterId(
      cleanName,
      filters.map((filter) => filter.id),
    ),
    name: cleanName,
    ...base,
  };
  return { ok: true, filters: parseSavedAuditFilters([...filters, saved]), saved };
}

export function removeSavedAuditFilter(
  filters: readonly AuditSavedFilter[],
  id: string,
): AuditSavedFilter[] {
  return filters.filter((filter) => filter.id !== id);
}

/** One CSV cell: quote safely and block spreadsheet formula execution. */
export function csvAuditCell(value: unknown): string {
  let raw = "";
  if (value === null || value === undefined) {
    raw = "";
  } else if (typeof value === "string") {
    raw = value;
    if (/^[=+\-@\t\r]/.test(raw)) raw = `'${raw}`;
  } else {
    try {
      raw = JSON.stringify(value) ?? String(value);
    } catch {
      raw = String(value);
    }
  }
  if (/[",\r\n]/.test(raw)) return `"${raw.replace(/"/g, '""')}"`;
  return raw;
}

/** CSV for the shown rows only. Data cells hold their exact JSON value. */
export function auditEntriesCsv(entries: readonly PodAuditEntry[]): string {
  const header = ["timestamp", "action", "seq", "hash", "data"];
  const lines = [header.join(",")];
  for (const entry of entries) {
    const data = JSON.stringify(entry.data ?? null) ?? String(entry.data);
    lines.push(
      [
        csvAuditCell(entry.timestamp ?? ""),
        csvAuditCell(entry.action),
        csvAuditCell(entry.seq),
        csvAuditCell(entry.hash ?? ""),
        csvAuditCell(data),
      ].join(","),
    );
  }
  return `${lines.join("\r\n")}\r\n`;
}

/** JSON for the shown rows only, with export time and exact entry count. */
export function auditEntriesJson(
  entries: readonly PodAuditEntry[],
  exportedAt: number = Date.now(),
): string {
  const date = new Date(exportedAt);
  const iso = Number.isFinite(date.getTime()) ? date.toISOString() : new Date(0).toISOString();
  return `${JSON.stringify({ exportedAt: iso, count: entries.length, entries }, null, 2)}\n`;
}

export function auditExportFilename(
  property: string,
  format: AuditExportFormat,
  now: Date | number = new Date(),
): string {
  const date = now instanceof Date ? now : new Date(now);
  const valid = Number.isFinite(date.getTime()) ? date : new Date(0);
  const stamp = valid.toISOString().replace(/[:.]/g, "-");
  return `vant-audit-${safeProperty(property)}-${stamp}.${format}`;
}

/** Download the shown rows as a local CSV or JSON file. No network call. */
export function downloadAuditExport({
  property,
  format,
  entries,
  now = new Date(),
}: {
  property: string;
  format: AuditExportFormat;
  entries: readonly PodAuditEntry[];
  now?: Date | number;
}): boolean {
  if (
    typeof document === "undefined" ||
    typeof URL === "undefined" ||
    typeof URL.createObjectURL !== "function"
  ) {
    return false;
  }
  const date = now instanceof Date ? now : new Date(now);
  const text =
    format === "csv"
      ? `\uFEFF${auditEntriesCsv(entries)}`
      : auditEntriesJson(entries, date.getTime());
  const blob = new Blob([text], {
    type: format === "csv" ? "text/csv;charset=utf-8" : "application/json;charset=utf-8",
  });
  const url = URL.createObjectURL(blob);
  try {
    const link = document.createElement("a");
    link.href = url;
    link.download = auditExportFilename(property, format, date);
    link.click();
  } finally {
    URL.revokeObjectURL(url);
  }
  return true;
}
