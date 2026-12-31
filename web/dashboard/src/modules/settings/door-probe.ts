/**
 * Which kind of failure was that? (measured 2026-12-14 on a live pod)
 *
 * A cross-origin GET that the door refuses (no `Access-Control-Allow-Origin`)
 * and a host that is simply DOWN both surface to JS as one bare
 * `TypeError: Failed to fetch`. The card used to call both "Unreachable from
 * THIS browser", so a door that answered perfectly - and refused this site -
 * read as a dead pod. The two need different fixes, so they get different
 * words.
 *
 * The tell is an OPAQUE probe: `mode: "no-cors"` sends the request and the
 * promise resolves whenever the host ANSWERS at all, because the browser
 * never lets the page read the reply. A resolve therefore proves the host is
 * up and the refusal is the door's CORS posture; a reject means no answer was
 * received.
 *
 * Not covered, and said so in the copy: mixed content (a https page asking
 * http:// on a non-loopback host) is blocked by the browser before any
 * request leaves, so it probes as "down" - its copy keeps that clause.
 */

export type DoorFailure = "denied" | "down";

/** The pod answered and refused this site (a browser permission rule, not an outage). */
export const DOOR_DENIED_COPY =
  "The pod answered, but it does not allow this site to call it: the reply carried no permission for this page's origin. Set the pod's VANT_MCP_CORS_ORIGINS to this page's exact origin, or reach the pod through this site's shared connection.";

/** No answer at all. */
export const DOOR_DOWN_COPY =
  "The pod is not reachable from this browser: no answer came at all. The pod may be down, the address may be wrong, or the browser may have blocked the request. A secure https page can reach http://localhost, but it cannot reach plain http on another machine or local network address.";

type Probe = (input: string, init: RequestInit) => Promise<unknown>;

/**
 * Read a pod's /health reply WITHOUT letting a non-JSON or non-object body
 * (for example an HTML page on a non-pod host) reject into the door-failure
 * classifier. null means "answered, but not a Vant health page"; the caller
 * says "does not look like a Vant pod" instead of "the pod refused this site".
 */
export async function readHealthBody(res: Response): Promise<{ status?: unknown } | null> {
  if (!res.ok) return null;
  const body = (await res.json().catch(() => null)) as unknown;
  if (!body || typeof body !== "object" || Array.isArray(body)) return null;
  return body as { status?: unknown };
}

/** Classify a failed cross-origin door read. Defaults to the page's fetch. */
export async function classifyDoorFailure(
  origin: string,
  probe: Probe = (input, init) => fetch(input, init),
): Promise<DoorFailure> {
  try {
    await probe(origin.replace(/\/+$/, "") + "/health", {
      mode: "no-cors",
      cache: "no-store",
      signal: AbortSignal.timeout(6000),
    });
    return "denied";
  } catch {
    return "down";
  }
}
