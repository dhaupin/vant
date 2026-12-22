import type { Handler, PagesContext } from "../types";
import { methods } from "../lib/methods";

/**
 * (prd-web.md 10, cache-busting framework layer 3) The bridge's own deploy
 * stamp. The shell compares it against the stamp baked into ITS build at boot:
 * a disagreement means a CDN is pinning an old frame against a new functions
 * bundle, and the app renders the honest stale-deploy state.
 *
 * Cloudflare Pages supplies CF_PAGES_COMMIT_SHA to the functions runtime, the
 * same value the shell's build baked in; VANT_BUILD_STAMP overrides it for a
 * bridge that does not run on Pages. Null = unverifiable (the shell never
 * raises a false alarm on it).
 *
 * Never cached: a cached answer would hide exactly the drift it reports.
 */
export const onRequestGet: Handler = async (context: PagesContext) => {
  const raw = context.env.VANT_BUILD_STAMP || context.env.CF_PAGES_COMMIT_SHA || "";
  const stamp = typeof raw === "string" && raw ? raw.slice(0, 16) : null;
  return new Response(JSON.stringify({ stamp }), {
    headers: {
      "content-type": "application/json",
      "cache-control": "no-store",
    },
  });
};

export const onRequest: Handler = methods({ GET: onRequestGet }, "GET");
