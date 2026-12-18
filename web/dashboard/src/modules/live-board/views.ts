import {
  normalizeLiveBoardQuery,
  validLiveBoardFilter,
  validLiveBoardStatus,
  type LiveBoardQuery,
} from "./query";

export const LIVE_BOARD_VIEWS_PREFIX = "bolete-live-board-views:";
export const LIVE_BOARD_VIEWS_MAX = 12;
export const LIVE_BOARD_VIEW_NAME_MAX = 40;

export interface SavedLiveBoardView extends LiveBoardQuery {
  id: string;
  name: string;
}

function hashText(value: string): string {
  let hash = 2166136261;
  for (let i = 0; i < value.length; i += 1) {
    hash ^= value.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0).toString(36);
}

function cleanViewName(value: unknown): string {
  if (typeof value !== "string") return "";
  return value.replace(/\s+/g, " ").trim().slice(0, LIVE_BOARD_VIEW_NAME_MAX);
}

export function liveBoardViewId(name: string): string {
  const clean = cleanViewName(name);
  const slug =
    clean
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 24) || "view";
  return `view-${slug}-${hashText(clean.toLowerCase())}`;
}

/** One saved-view store per property and seat, so guests and operators stay separate. */
export function liveBoardSeatKey(
  property: string,
  operatorSeat: boolean,
  role?: string | null,
): string {
  const prop = (property || "local").replace(/[^a-z0-9-]/gi, "").slice(0, 40) || "local";
  const seat = operatorSeat
    ? "operator"
    : role === "admin"
      ? "admin"
      : role === "viewer"
        ? "viewer"
        : "guest";
  return `${prop}:${seat}`;
}

export function liveBoardViewsKey(seatKey: string): string {
  return `${LIVE_BOARD_VIEWS_PREFIX}${seatKey}`;
}

function sanitizeSavedView(raw: unknown): SavedLiveBoardView | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const row = raw as Record<string, unknown>;
  const name = cleanViewName(row.name);
  if (!name) return null;
  const query = normalizeLiveBoardQuery({
    family: validLiveBoardFilter(typeof row.family === "string" ? row.family : "all"),
    status: validLiveBoardStatus(typeof row.status === "string" ? row.status : "all"),
    q: typeof row.q === "string" ? row.q : "",
  });
  return {
    id: liveBoardViewId(name),
    name,
    ...query,
  };
}

export function sanitizeSavedLiveBoardViews(raw: unknown): SavedLiveBoardView[] {
  if (!Array.isArray(raw)) return [];
  const out: SavedLiveBoardView[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    const view = sanitizeSavedView(item);
    if (!view || seen.has(view.id)) continue;
    seen.add(view.id);
    out.push(view);
    if (out.length >= LIVE_BOARD_VIEWS_MAX) break;
  }
  return out;
}

export function readSavedLiveBoardViews(seatKey: string): SavedLiveBoardView[] {
  try {
    const raw = globalThis.localStorage?.getItem(liveBoardViewsKey(seatKey));
    if (!raw) return [];
    return sanitizeSavedLiveBoardViews(JSON.parse(raw));
  } catch {
    return [];
  }
}

export function writeSavedLiveBoardViews(seatKey: string, views: SavedLiveBoardView[]): void {
  try {
    globalThis.localStorage?.setItem(
      liveBoardViewsKey(seatKey),
      JSON.stringify(sanitizeSavedLiveBoardViews(views)),
    );
  } catch {
    // Private mode or full storage: views still work for this page view.
  }
}

/**
 * Add a view or replace one with the same name. The list is capped; a full
 * list refuses a new name until a saved view is deleted.
 */
export function saveLiveBoardView(
  views: SavedLiveBoardView[],
  name: string,
  query: Partial<LiveBoardQuery>,
): SavedLiveBoardView[] {
  const clean = cleanViewName(name);
  if (!clean) return sanitizeSavedLiveBoardViews(views);
  const current = sanitizeSavedLiveBoardViews(views);
  const id = liveBoardViewId(clean);
  const normalized = normalizeLiveBoardQuery(query);
  const next: SavedLiveBoardView = { id, name: clean, ...normalized };
  const index = current.findIndex((view) => view.id === id);
  if (index >= 0) {
    const copy = [...current];
    copy[index] = next;
    return copy;
  }
  if (current.length >= LIVE_BOARD_VIEWS_MAX) return current;
  return [...current, next];
}

export function deleteSavedLiveBoardView(
  views: SavedLiveBoardView[],
  id: string,
): SavedLiveBoardView[] {
  return sanitizeSavedLiveBoardViews(views).filter((view) => view.id !== id);
}

export function findSavedLiveBoardView(
  views: SavedLiveBoardView[],
  id: string,
): SavedLiveBoardView | undefined {
  return views.find((view) => view.id === id);
}
