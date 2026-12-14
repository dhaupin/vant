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

/** The door answered and refused this origin (a CORS posture, not an outage). */
export const DOOR_DENIED_COPY =
  "The door answered, but it does not allow THIS site to call it: the reply carried no CORS allow for this origin. Reach the pod through the edge bridge, or let the door name this origin.";

/** No answer at all. */
export const DOOR_DOWN_COPY =
  "Unreachable from THIS browser: no answer at all (down, wrong origin, or mixed-content blocked - a https page may only reach http://localhost, never http://other-LAN hosts).";

type Probe = (input: string, init: RequestInit) => Promise<unknown>;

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
