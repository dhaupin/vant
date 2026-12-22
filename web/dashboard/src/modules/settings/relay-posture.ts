/**
 * Reading this deploy's relay posture (prd-relay.md 4.0) - the ONE fetch the
 * settings card makes, kept out of the component so its verdict can be pinned
 * without a DOM.
 *
 * THE DEFECT this replaces: the card's chain was
 * `then((r) => { ... else if (r.ok) r.json().then(setOn) })`. The inner
 * promise was NOT returned, so the outer `.catch` could never see it. On any
 * host that answers /api/r/capabilities with 200 and a NON-JSON body - `vite
 * dev`, or a static-only Pages deploy with no functions - `r.json()` rejected,
 * nothing caught it, and the card sat on "Reading this deploy's relay
 * posture..." forever (and the console took an unhandled rejection). "I cannot
 * read this" must SETTLE, and it must read as down, never as on.
 *
 * The verdicts are the contract's own:
 *   404            -> OFF ("this deploy is not a relay" - a record, not a crash)
 *   non-2xx        -> DOWN
 *   no answer      -> DOWN
 *   not JSON       -> DOWN
 *   JSON, no relay -> DOWN (a 200 is not proof of a caps page)
 *   JSON + relay   -> ON with the body verbatim (the card prints what it got)
 *
 * There is no optimistic fallback: a posture card that guesses "on" is the
 * fake control the PRD forbids.
 */
export type RelayPostureVerdict<T> =
  | { kind: "on"; caps: T }
  | { kind: "off" }
  | { kind: "down" };

/**
 * Read a relay's /api/r/capabilities reply as an object. A 200 with a
 * non-JSON or non-object body (an HTML fallback page, a bare array) answers
 * null so the caller can say "answered, but the caps reply could not be
 * read" instead of filing it under "no answer from this relay".
 */
export async function readCapsBody(res: Response): Promise<Record<string, unknown> | null> {
  const body = (await res.json().catch(() => null)) as unknown;
  if (!body || typeof body !== "object" || Array.isArray(body)) return null;
  return body as Record<string, unknown>;
}

export async function readRelayPosture<
  T extends object = Record<string, unknown>,
>(
  fetchImpl: typeof fetch = fetch,
  path = "/api/r/capabilities",
): Promise<RelayPostureVerdict<T>> {
  let res: Response;
  try {
    res = await fetchImpl(path);
  } catch {
    return { kind: "down" };
  }
  if (res.status === 404) return { kind: "off" };
  if (!res.ok) return { kind: "down" };
  const body = (await readCapsBody(res)) as T | null;
  if (!body) return { kind: "down" };
  if (typeof (body as { relay?: unknown }).relay !== "string") return { kind: "down" };
  return { kind: "on", caps: body };
}
