import { MODULES } from "./registry";

/**
 * One owner for the browser tab title: the current route supplies the base
 * title, and the live board may add an unread count while paused. Keeping
 * both in this small store means a route change and an unread badge compose
 * instead of overwriting each other.
 */

export const BASE_DOCUMENT_TITLE = "Bolete - the Vant dashboard";

const PUBLIC_TITLES: Record<string, string> = {
  "/terms": "Terms - Bolete",
  "/privacy": "Privacy - Bolete",
};

export function normalizeTitlePath(pathname: string | null | undefined): string {
  const raw = String(pathname ?? "").trim();
  if (!raw || raw === "/") return "/";
  const clean = raw.replace(/\/+$/, "");
  return clean.startsWith("/") ? clean : `/${clean}`;
}

/** Plain tab title for a route, taken from the module registry. */
export function routeTitleForPath(pathname: string | null | undefined): string {
  const clean = normalizeTitlePath(pathname);
  if (clean === "/") return BASE_DOCUMENT_TITLE;
  const mod = MODULES.find((entry) => entry.route === clean);
  if (mod) return `${mod.title} - Bolete`;
  return PUBLIC_TITLES[clean] ?? BASE_DOCUMENT_TITLE;
}

/** Compose a base title with an optional unread count prefix. */
export function composeDocumentTitle(base: string, unreadCount = 0): string {
  const cleanBase = (base || BASE_DOCUMENT_TITLE).replace(/^\(\d+\)\s+/, "") || BASE_DOCUMENT_TITLE;
  const count = Number.isFinite(unreadCount) ? Math.max(0, Math.floor(unreadCount)) : 0;
  return count > 0 ? `(${count}) ${cleanBase}` : cleanBase;
}

let currentRouteBase = BASE_DOCUMENT_TITLE;
let currentUnread = 0;

export function currentDocumentTitle(): string {
  return composeDocumentTitle(currentRouteBase, currentUnread);
}

function applyDocumentTitle(): void {
  if (typeof document !== "undefined") document.title = currentDocumentTitle();
}

export function setDocumentRoute(pathname: string | null | undefined): void {
  currentRouteBase = routeTitleForPath(pathname);
  applyDocumentTitle();
}

export function setDocumentUnread(unreadCount: number): void {
  currentUnread = Number.isFinite(unreadCount) ? Math.max(0, Math.floor(unreadCount)) : 0;
  applyDocumentTitle();
}

export function resetDocumentTitle(): void {
  currentRouteBase = BASE_DOCUMENT_TITLE;
  currentUnread = 0;
  applyDocumentTitle();
}
