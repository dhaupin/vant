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
 *
 * `/status` is here for the same reason the legal pages are: the page's whole
 * job is "is this site up, and is the pod answering", which is the question a
 * person asks exactly when they do NOT have a session - or when they cannot
 * get one. Gated, it answered the sign-in lander (measured on `npm run dev`
 * and on a static deploy), so the one page that explains an outage was only
 * readable during normal operation. Its cards are public by construction:
 * `/api/health`, `/api/mcp/tools` and `/api/breakers` answer without a seat
 * (measured 200 signed out), and the admin-only safety cards already say
 * "needs an operator seat" when there is none.
 */
export const PUBLIC_PAGES: readonly string[] = ["/terms", "/privacy", "/status"];

/** True for an exact public page path (a child path is a private route). */
export function isPublicPage(pathname: string): boolean {
  const p = String(pathname || "").replace(/\/+$/, "") || "/";
  return PUBLIC_PAGES.includes(p);
}
