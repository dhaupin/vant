import { actionFailure } from "./action-result";

/**
 * Per-browser dashboard action trail (prd-web.md §13). Stores only the tool
 * name, time, success flag, and outcome code. No arguments or results, so a
 * secret passed to a tool never lands in browser storage.
 */
export interface ActionTrailEntry {
  tool: string;
  at: number;
  ok: boolean;
  code: string | null;
}

export const ACTION_TRAIL_KEY = "vant-dashboard-action-trail";
export const ACTION_TRAIL_LIMIT = 50;

type StorageLike = Pick<Storage, "getItem" | "setItem">;

function defaultStorage(): StorageLike | null {
  try {
    return typeof window !== "undefined" ? window.localStorage : null;
  } catch {
    return null;
  }
}

export function parseActionTrail(raw: string | null): ActionTrailEntry[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    const entries: ActionTrailEntry[] = [];
    for (const item of parsed) {
      if (!item || typeof item !== "object") continue;
      const row = item as Record<string, unknown>;
      if (typeof row.tool !== "string" || !row.tool.trim()) continue;
      if (typeof row.at !== "number" || !Number.isFinite(row.at)) continue;
      if (typeof row.ok !== "boolean") continue;
      const code = typeof row.code === "string" && row.code.trim() ? row.code.trim() : null;
      entries.push({ tool: row.tool.trim(), at: row.at, ok: row.ok, code });
      if (entries.length >= ACTION_TRAIL_LIMIT) break;
    }
    return entries;
  } catch {
    return [];
  }
}

export function loadActionTrail(storage: StorageLike | null = defaultStorage()): ActionTrailEntry[] {
  if (!storage) return [];
  try {
    return parseActionTrail(storage.getItem(ACTION_TRAIL_KEY));
  } catch {
    return [];
  }
}

export function saveActionTrail(
  entries: ActionTrailEntry[],
  storage: StorageLike | null = defaultStorage(),
): void {
  if (!storage) return;
  try {
    storage.setItem(ACTION_TRAIL_KEY, JSON.stringify(entries.slice(0, ACTION_TRAIL_LIMIT)));
  } catch {
    // Private mode or a full store: the trail stays session-only.
  }
}

export function appendActionTrail(
  entries: ActionTrailEntry[],
  entry: ActionTrailEntry,
): ActionTrailEntry[] {
  return [entry, ...entries].slice(0, ACTION_TRAIL_LIMIT);
}

export function classifyActionResult(result: unknown): { ok: boolean; code: string | null } {
  const failure = actionFailure(result);
  return failure ? { ok: false, code: failure.code ?? null } : { ok: true, code: null };
}

export function classifyActionError(error: unknown): { ok: false; code: string | null } {
  if (error && typeof error === "object") {
    const row = error as { code?: unknown; kind?: unknown; status?: unknown };
    if (typeof row.code === "string" && row.code.trim()) return { ok: false, code: row.code.trim() };
    if (row.kind === "network") return { ok: false, code: "NETWORK" };
    if (row.kind === "shape") return { ok: false, code: "SHAPE" };
    if (typeof row.status === "number" && row.status > 0) return { ok: false, code: `HTTP_${row.status}` };
  }
  return { ok: false, code: "ERROR" };
}

export function recordBrowserAction(
  tool: string,
  ok: boolean,
  code: string | null,
  at: number = Date.now(),
  storage: StorageLike | null = defaultStorage(),
): ActionTrailEntry[] {
  if (!storage) return [];
  const next = appendActionTrail(loadActionTrail(storage), { tool, at, ok, code });
  saveActionTrail(next, storage);
  return next;
}
