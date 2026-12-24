import { MODULES } from "./registry";

const MODULES_DOCS_URL = "https://docs.creadev.org/vant/dashboard/modules";

/** Module ids whose heading anchor in docs/dashboard/modules.md differs from the id. */
const MODULE_DOC_OVERRIDES: Readonly<Partial<Record<string, string>>> = {
  work: "work-1",
  onboarding: "connect-onboarding",
};

/** Docs section URL for the module that owns this route, or null off-module. */
export function moduleDocsUrl(route: string): string | null {
  const path = route.length > 1 ? route.replace(/\/+$/, "") : route;
  const found = MODULES.find((item) =>
    item.route === "/" ? path === "/" : item.route === path,
  );
  if (!found) return null;
  const anchor = MODULE_DOC_OVERRIDES[found.id] ?? found.id;
  return `${MODULES_DOCS_URL}#${anchor}`;
}
