import type { ComponentType } from "react";
import { Activity, Briefcase, Map, SlidersHorizontal, Waypoints } from "lucide-react";
import { MODULES, type ModuleManifest } from "./registry";

/**
 * The nav HIERARCHY (prd-web.md 3.3-5c): the Cloudflare-sidebar model. The
 * root sidebar lists CATEGORIES, one row each; opening one swaps the
 * sidebar to that category's modules. Depth is bounded at two levels
 * (root -> category -> module) by design, so the nav can carry a lot
 * without clutter. Everything is computed from the registry - there is no
 * second nav list to maintain.
 */
export const NAV_CATEGORIES = [
  { id: "observe", label: "Observe", icon: Activity },
  { id: "work", label: "Work", icon: Briefcase },
  { id: "ops", label: "Ops", icon: SlidersHorizontal },
  { id: "missions", label: "Missions", icon: Map },
  { id: "relay", label: "Relay", icon: Waypoints },
] as const;

export type NavCategoryId = (typeof NAV_CATEGORIES)[number]["id"];

export const NAV_CATEGORY_IDS: readonly NavCategoryId[] = NAV_CATEGORIES.map((c) => c.id);

export function isNavCategory(v: unknown): v is NavCategoryId {
  return typeof v === "string" && (NAV_CATEGORY_IDS as readonly string[]).includes(v);
}

/** A module's category: the explicit `navCategory` wins, else the flat
 *  `section` it already carries (the build-time migration the PRD names). */
export function categoryOf(m: Pick<ModuleManifest, "navCategory" | "section">): NavCategoryId {
  return m.navCategory ?? m.section;
}

/** Menu order per category: the primary rows show first (before the More
 *  split), then the remaining rows sort by title. The registry keeps route
 *  order; this map only sets menu presentation. */
const MENU_ORDER: Record<NavCategoryId, readonly string[]> = {
  observe: ["live-board", "agents", "brains", "forum", "market", "nodes", "struct-audit", "agora"],
  work: ["work", "workbench", "chat", "organizations", "consensus", "governance", "resolution", "settlements"],
  ops: ["status", "settings", "onboarding", "security", "audit", "tools", "guests", "users"],
  missions: [],
  relay: [],
};

/** The registry filtered by category - the ONLY source of a category's rows. */
export function modulesIn(category: NavCategoryId): ModuleManifest[] {
  const order = MENU_ORDER[category];
  const rankOf = (id: string) => {
    const index = order.indexOf(id);
    return index === -1 ? Number.MAX_SAFE_INTEGER : index;
  };
  return MODULES.filter((m) => categoryOf(m) === category).sort((a, b) => {
    const ra = rankOf(a.id);
    const rb = rankOf(b.id);
    if (ra !== rb) return ra - rb;
    return a.title.localeCompare(b.title);
  });
}

/** Root rows: categories that actually have modules (an empty category is
 *  never a dead end), each with its icon and item count. */
export function navRoot(): { id: NavCategoryId; label: string; icon: ComponentType<{ size?: number | string; strokeWidth?: number | string }>; count: number }[] {
  return NAV_CATEGORIES
    .map((c) => ({ ...c, count: modulesIn(c.id).length }))
    .filter((c) => c.count > 0);
}

/** Intra-category grouping (5c): a category that outgrows ~8 visible rows
 *  gains a render-order subheader rather than another depth level. The
 *  split is deterministic (menu order), so nothing shifts between
 *  renders. */
export const INTRA_CATEGORY_SPLIT = 8;

export function moduleGroups(category: NavCategoryId): { label: string | null; items: ModuleManifest[] }[] {
  const items = modulesIn(category);
  if (items.length <= INTRA_CATEGORY_SPLIT) return [{ label: null, items }];
  return [
    { label: null, items: items.slice(0, INTRA_CATEGORY_SPLIT) },
    { label: "More", items: items.slice(INTRA_CATEGORY_SPLIT) },
  ];
}
