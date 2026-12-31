/**
 * What the sign-in panel says when the request fails.
 *
 * Measured on a real static-only Pages deploy (the built `dist` with no
 * `functions/` beside it - the shape the repo's own README describes, since it
 * ships no Wrangler config):
 *
 *   POST /api/auth/request-otp  ->  405 Method Not Allowed
 *   body: (empty)     content-type: (none)
 *
 * The panel parsed that with `.json().catch(() => ({}))`, found no `detail`,
 * and printed "The sign-in service did not accept this request." - a sentence
 * that names nothing, points nowhere, and makes a working site look broken.
 *
 * A refusal is only useful when it says two things: what happened, and what to
 * do instead. The second half always exists here, because the pasted pod token
 * lane needs no Functions at all - it is the lane a static-only deploy can
 * actually use.
 *
 * The known coded refusals keep their own sentences in AuthGate (they carry the
 * site's own `detail`); this module owns the rest: the bodyless answer, the
 * unexpected code, and the standing "this site has no API" notice.
 */

/** A route that answers one of these has no handler deployed behind it. */
const MISSING_API_STATUSES = new Set([404, 405, 501]);

/** The working alternative, appended to every message this module produces. */
export const SIGN_IN_ALTERNATIVE =
  "Use the pod token option below, or ask the operator to deploy this site's dashboard API.";

/** Why a bare status is worth saying out loud. */
export function isMissingApiStatus(status: number): boolean {
  return MISSING_API_STATUSES.has(status);
}

export type SignInFailureInput = {
  /** HTTP status, or 0 when the request never completed. */
  status: number;
  /** The parsed JSON body, or null when it was not JSON (an HTML error page,
   *  a bodyless 405, a proxy 502). */
  body: unknown;
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

/**
 * The sentence for a failed sign-in request that did not match one of the
 * panel's known refusal codes.
 *
 * Never returns the old unattributed line: a bodyless answer names its status,
 * a missing API says so plainly, and every message ends with the lane that
 * works.
 */
export function signInFailureMessage({ status, body }: SignInFailureInput): string {
  const detail = isRecord(body) && typeof body.detail === "string" ? body.detail.trim() : "";
  const code = isRecord(body) && typeof body.error === "string" ? body.error : "";

  if (status === 0) {
    return (
      "Could not reach this site's sign-in service at all: no answer came back. " +
      SIGN_IN_ALTERNATIVE
    );
  }
  if (isMissingApiStatus(status)) {
    return (
      `This site has no sign-in service deployed (the request answered ${status}). ` +
      SIGN_IN_ALTERNATIVE
    );
  }
  if (detail) {
    // The door said something specific: quote it, then name the way out.
    return `${detail} ${SIGN_IN_ALTERNATIVE}`;
  }
  if (code) {
    return `The sign-in service refused this request (${code}, HTTP ${status}). ${SIGN_IN_ALTERNATIVE}`;
  }
  return (
    `The sign-in service answered ${status} with no explanation. ` +
    SIGN_IN_ALTERNATIVE
  );
}

/**
 * The standing notice for a deploy whose API is not there at all.
 *
 * The probe is the session read. Two answers mean "no API behind this path",
 * and the second one is the one a static deploy actually gives (measured):
 *
 *   404 / 405 / 501           no function mounted at the route
 *   any status + text/html    the static host answered with the SPA shell, so
 *                             there is no API - a real deploy answers the
 *                             session read with JSON (401 when signed out)
 *
 * A false negative is harmless (the notice is advisory and the form stays
 * usable), which is why a transient failure never sets it.
 */
export const NO_API_NOTICE =
  "This site is serving the dashboard without its API: email sign-in cannot work here. " +
  SIGN_IN_ALTERNATIVE;

export type AuthApiProbe = {
  /** HTTP status, or 0 when the request never completed. */
  status: number;
  /** The answer's content type, lowercased (`""` when the host sent none). */
  contentType: string;
};

export function shouldShowNoApiNotice(probe: AuthApiProbe | null): boolean {
  if (!probe) return false;
  if (isMissingApiStatus(probe.status)) return true;
  // The SPA fallback is an HTML 200 on a path that should answer JSON.
  return probe.status > 0 && probe.contentType.includes("text/html");
}

/** Turn a session probe into the answer the notice reads (null = unknown). */
export async function probeAuthApiStatus(
  probe: (
    input: string,
    init?: RequestInit,
  ) => Promise<{ status: number; headers?: { get?: (name: string) => string | null } }> = (input, init) =>
    fetch(input, init),
  signal?: AbortSignal,
): Promise<AuthApiProbe | null> {
  try {
    const res = await probe("/api/auth/session", { method: "GET", cache: "no-store", signal });
    if (typeof res.status !== "number") return null;
    const raw = res.headers && typeof res.headers.get === "function" ? res.headers.get("content-type") : null;
    return { status: res.status, contentType: String(raw || "").toLowerCase() };
  } catch {
    return null;
  }
}
