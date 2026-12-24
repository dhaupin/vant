import { isNavCategory, type NavCategoryId } from "./nav";

/**
 * UI-STATE MEMORY (prd-web.md 10, owner directive 2026-10-16): a SMALL,
 * non-sensitive slice of UI state so a reload, an idle timeout, or a
 * 15-minute window expiry never loses a person's or agent's place. One
 * localStorage store per property id, next to the theme prefs.
 *
 * NON-SENSITIVE BY CONTRACT: positions, never payloads. Never a token,
 * never draft form content, never anything the door gated - only the last
 * nav category, the last module route, and the last instance id per module.
 * Everything here is validated on read; a corrupt or hostile value is
 * dropped, never rendered.
 */
export interface UiState {
  /** the sidebar category that was open (null = the root sidebar) */
  category: NavCategoryId | null;
  /** the last module route the person was on */
  route: string | null;
  /** moduleId -> opaque instance id (open channel, selected era, ...) */
  instance: Record<string, string>;
}

const PREFIX = "bolete-ui:";
const MAX_VALUE = 200;

export function uiStateKey(property: string): string {
  return `${PREFIX}${property}`;
}

const EMPTY: UiState = { category: null, route: null, instance: {} };

function sanitizeRoute(v: unknown): string | null {
  return typeof v === "string" && v.startsWith("/") && v.length <= MAX_VALUE ? v : null;
}

function sanitizeInstance(v: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  if (!v || typeof v !== "object" || Array.isArray(v)) return out;
  for (const [k, val] of Object.entries(v as Record<string, unknown>)) {
    if (typeof k === "string" && k.length <= 64 && typeof val === "string" && val.length <= MAX_VALUE) {
      out[k] = val;
    }
  }
  return out;
}

export function parseUiState(raw: unknown): UiState {
  if (!raw || typeof raw !== "object") return { ...EMPTY, instance: {} };
  const o = raw as Record<string, unknown>;
  return {
    category: isNavCategory(o.category) ? o.category : null,
    route: sanitizeRoute(o.route),
    instance: sanitizeInstance(o.instance),
  };
}

export function loadUiState(property: string): UiState {
  try {
    const raw = globalThis.localStorage?.getItem(uiStateKey(property));
    if (!raw) return { ...EMPTY, instance: {} };
    return parseUiState(JSON.parse(raw));
  } catch {
    return { ...EMPTY, instance: {} };
  }
}

export function saveUiState(property: string, next: UiState): UiState {
  const clean = parseUiState(next);
  try {
    globalThis.localStorage?.setItem(uiStateKey(property), JSON.stringify(clean));
  } catch {
    // storage full or blocked: memory still works for this tab
  }
  return clean;
}

/** Forget the remembered category, route, and instances for one pod only. */
export function clearUiState(property: string): void {
  try {
    globalThis.localStorage?.removeItem(uiStateKey(property));
  } catch {
    // storage blocked: the next read already falls back to empty
  }
}

export function setUiCategory(property: string, category: NavCategoryId | null): UiState {
  const cur = loadUiState(property);
  return saveUiState(property, { ...cur, category });
}

export function setUiRoute(property: string, route: string): UiState {
  const cur = loadUiState(property);
  return saveUiState(property, { ...cur, route });
}

export function setUiInstance(property: string, moduleId: string, instance: string | null): UiState {
  const cur = loadUiState(property);
  const next = { ...cur.instance };
  if (instance === null) delete next[moduleId];
  else next[moduleId] = instance;
  return saveUiState(property, { ...cur, instance: next });
}

/** The boot decision: should the router restore the remembered route?
 *  Only when the person landed on the root (no explicit destination) and
 *  the remembered route is a real module route other than "/". An explicit
 *  navigation (a deep link, or 3.5's returnTo) always wins. */
export function routeToRestore(state: UiState, currentPath: string, knownRoutes: readonly string[], currentSearch = ""): string | null {
  if (currentPath !== "/") return null;
  // /?tour=1 is an explicit destination (replay the live board tour), not a
  // bare root visit: never rewrite it to the remembered route.
  try {
    if (new URLSearchParams(currentSearch).get("tour") === "1") return null;
  } catch {
    // unreadable search: keep the normal restore law below
  }
  // Setup is a task, not a content destination: restoring /onboarding would
  // trap the root route after a full-page "Open the live board" link.
  if (!state.route || state.route === "/" || state.route === "/onboarding") return null;
  return knownRoutes.includes(state.route) ? state.route : null;
}
