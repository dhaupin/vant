import { MODULES } from "../../frame/registry";
import { BASE_DOCUMENT_TITLE, composeDocumentTitle } from "../../frame/page-title";

/** URL parameters that keep the live board view across reloads and links. */
export const LIVE_BOARD_FILTER_PARAM = "event";
export const LIVE_BOARD_STATUS_PARAM = "status";
export const LIVE_BOARD_SEARCH_PARAM = "q";
export const LIVE_BOARD_SEARCH_MAX = 120;

export const LIVE_BOARD_KNOWN_FAMILIES: readonly string[] =
  MODULES.find((m) => m.id === "live-board")?.families ?? [];

export interface LiveBoardQuery {
  family: string;
  status: string;
  q: string;
}

/** Only a known event family is a valid filter; anything else means all. */
export function validLiveBoardFilter(value: string | null | undefined): string {
  const v = (value ?? "").trim();
  return LIVE_BOARD_KNOWN_FAMILIES.includes(v) ? v : "all";
}

/** A status filter is a lower-case word from the event's status or state. */
export function validLiveBoardStatus(value: string | null | undefined): string {
  const v = (value ?? "").trim().toLowerCase();
  if (!v || v === "all") return "all";
  return /^[a-z0-9][a-z0-9_-]{0,31}$/.test(v) ? v : "all";
}

/** Plain search text: no control characters, one line, bounded length. */
export function normalizeLiveBoardSearch(value: string | null | undefined): string {
  if (typeof value !== "string") return "";
  // C0, DEL, and C1 controls collapse to spaces (a tab or newline included),
  // so the search box and the copied link never carry terminal/control bytes.
  const clean = value
    // eslint-disable-next-line no-control-regex -- matching C0/DEL/C1 controls is the point of this sanitiser
    .replace(/[\u0000-\u001f\u007f-\u009f]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, LIVE_BOARD_SEARCH_MAX);
  return clean;
}

export function normalizeLiveBoardQuery(query: Partial<LiveBoardQuery>): LiveBoardQuery {
  return {
    family: validLiveBoardFilter(query.family),
    status: validLiveBoardStatus(query.status),
    q: normalizeLiveBoardSearch(query.q),
  };
}

export function liveBoardFilterFromSearch(search: string): string {
  try {
    return validLiveBoardFilter(
      new URLSearchParams(search.startsWith("?") ? search.slice(1) : search).get(LIVE_BOARD_FILTER_PARAM),
    );
  } catch {
    return "all";
  }
}

export function liveBoardQueryFromSearch(search: string): LiveBoardQuery {
  try {
    const params = new URLSearchParams(search.startsWith("?") ? search.slice(1) : search);
    return normalizeLiveBoardQuery({
      family: params.get(LIVE_BOARD_FILTER_PARAM) ?? "all",
      status: params.get(LIVE_BOARD_STATUS_PARAM) ?? "all",
      q: params.get(LIVE_BOARD_SEARCH_PARAM) ?? "",
    });
  } catch {
    return { family: "all", status: "all", q: "" };
  }
}

/** Write the live board query into the search string and keep other params. */
export function withLiveBoardQuery(
  search: string,
  patch: Partial<LiveBoardQuery>,
): string {
  let params: URLSearchParams;
  try {
    params = new URLSearchParams(search.startsWith("?") ? search.slice(1) : search);
  } catch {
    params = new URLSearchParams();
  }
  const next = normalizeLiveBoardQuery({
    ...liveBoardQueryFromSearch(params.toString()),
    ...patch,
  });
  if (next.family === "all") params.delete(LIVE_BOARD_FILTER_PARAM);
  else params.set(LIVE_BOARD_FILTER_PARAM, next.family);
  if (next.status === "all") params.delete(LIVE_BOARD_STATUS_PARAM);
  else params.set(LIVE_BOARD_STATUS_PARAM, next.status);
  if (next.q) params.set(LIVE_BOARD_SEARCH_PARAM, next.q);
  else params.delete(LIVE_BOARD_SEARCH_PARAM);
  const q = params.toString();
  return q ? `?${q}` : "";
}

export function withLiveBoardFilter(search: string, filter: string): string {
  return withLiveBoardQuery(search, { family: filter });
}

export function wantsTourFromSearch(search: string): boolean {
  try {
    return new URLSearchParams(search.startsWith("?") ? search.slice(1) : search).get("tour") === "1";
  } catch {
    return false;
  }
}

export function stripTourFromSearch(search: string): string {
  try {
    const params = new URLSearchParams(search.startsWith("?") ? search.slice(1) : search);
    params.delete("tour");
    const q = params.toString();
    return q ? `?${q}` : "";
  } catch {
    return "";
  }
}

export interface LiveBoardCopyParts {
  origin?: string;
  pathname?: string;
  search?: string;
  hash?: string;
}

/** Build an absolute page link for the current view; odd parts stay harmless. */
export function liveBoardCopyUrl(parts: LiveBoardCopyParts): string {
  const origin = (parts.origin ?? "").replace(/\/+$/, "");
  const pathname = parts.pathname?.startsWith("/") ? parts.pathname : `/${parts.pathname ?? ""}`;
  const rawSearch = (parts.search ?? "").trim();
  const search =
    rawSearch && rawSearch !== "?"
      ? rawSearch.startsWith("?")
        ? rawSearch
        : `?${rawSearch}`
      : "";
  const rawHash = (parts.hash ?? "").trim();
  const hash = rawHash && rawHash !== "#" ? (rawHash.startsWith("#") ? rawHash : `#${rawHash}`) : "";
  return `${origin}${pathname === "/" && !origin ? "/" : pathname}${search}${hash}`;
}

export const LIVE_BOARD_BASE_TITLE = BASE_DOCUMENT_TITLE;

/** The tab title carries the unread count only while events wait behind pause. */
export function liveBoardTabTitle(
  unreadCount: number,
  base: string = LIVE_BOARD_BASE_TITLE,
): string {
  return composeDocumentTitle(base, unreadCount);
}
