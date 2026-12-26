/**
 * Same-origin guard for state-changing dashboard API requests.
 *
 * Cookie-authenticated browser requests can be triggered by another site
 * unless the edge checks the request's fetch metadata. A sibling host (for
 * example another *.creadev.org site) is cross-origin even though SameSite
 * cookies may treat it as same-site, so `Sec-Fetch-Site: same-site` is
 * refused along with `cross-site` and a mismatched Origin/Referer.
 *
 * Direct server-to-server calls that carry no Origin/Referer/Sec-Fetch-Site
 * and no non-JSON Content-Type still pass, so existing API clients and
 * tests keep working. Browser form posts always carry a form Content-Type
 * and are refused with 415 before any handler runs.
 */

const SAFE_SITE_VALUES = new Set(["same-origin", "none"]);

function refusal(status: number, error: string, detail: string): Response {
  return new Response(JSON.stringify({ error, detail }), {
    status,
    headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
  });
}

function sameOriginUrl(raw: string, target: string): boolean {
  try {
    return new URL(raw).origin === target;
  } catch {
    return false;
  }
}

/** Returns a typed refusal when a state-changing request is cross-origin or
 *  carries a non-JSON body type; null when the request may proceed. */
export function mutationGuard(request: Request): Response | null {
  if (request.method === "GET" || request.method === "HEAD" || request.method === "OPTIONS") {
    return null;
  }

  const site = request.headers.get("Sec-Fetch-Site");
  if (site !== null && !SAFE_SITE_VALUES.has(site.trim().toLowerCase())) {
    return refusal(
      403,
      "E_CROSS_ORIGIN",
      "Cross-origin state changes are refused. Send this request from the dashboard origin.",
    );
  }

  const target = new URL(request.url).origin;
  const origin = request.headers.get("Origin");
  if (origin !== null) {
    if (origin === "null" || !sameOriginUrl(origin, target)) {
      return refusal(
        403,
        "E_CROSS_ORIGIN",
        "The request Origin does not match this dashboard.",
      );
    }
  } else {
    const referer = request.headers.get("Referer");
    if (referer !== null && !sameOriginUrl(referer, target)) {
      return refusal(
        403,
        "E_CROSS_ORIGIN",
        "The request Referer does not match this dashboard.",
      );
    }
  }

  if (request.method === "POST" || request.method === "PUT" || request.method === "PATCH") {
    const contentType = request.headers.get("content-type");
    if (contentType !== null) {
      // Headers can carry repeated Content-Type values (Node merges duplicate
      // keys into one comma-separated string); every media type must be JSON.
      const mediaTypes = contentType.split(",").map((part) => part.trim());
      const allJson = mediaTypes.length > 0 && mediaTypes.every((part) =>
        /^application\/json(?:\s*;|$)/i.test(part),
      );
      if (!allJson) {
        return refusal(
          415,
          "E_JSON_REQUIRED",
          "State-changing requests must use application/json.",
        );
      }
    }
  }

  return null;
}
