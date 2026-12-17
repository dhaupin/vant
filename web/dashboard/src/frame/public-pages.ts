/**
 * The pages that must render WITHOUT a session.
 *
 * The frame wrapped every route in `AuthGate`, so `/terms` and `/privacy`
 * answered the sign-in lander instead of their own text. A legal page behind
 * the gate cannot be read before signing in, which is the one moment a person
 * needs it. Measured on `npm run dev`: `/terms` rendered the lander.
 *
 * These routes get the public shell (brand + footer, no nav, no SSE, no
 * session probe). Everything else stays gated.
 */
export const PUBLIC_PAGES: readonly string[] = ["/terms", "/privacy"];

/** True for an exact public page path (a child path is a private route). */
export function isPublicPage(pathname: string): boolean {
  const p = String(pathname || "").replace(/\/+$/, "") || "/";
  return PUBLIC_PAGES.includes(p);
}
