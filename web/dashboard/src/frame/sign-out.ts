import { actions, getState } from "../state";
import { timeoutSignal } from "../api";

const PROPERTY_RE = /^[a-z0-9-]{1,40}$/;

/** Every property with a local seat/token or channel key, plus the active one. */
function knownProperties(active: string): string[] {
  const s = getState();
  const names = new Set<string>([active]);
  for (const p of Object.keys(s.tokens)) names.add(p);
  for (const p of s.boundFor) names.add(p);
  for (const p of s.operatorFor) names.add(p);
  for (const p of Object.keys(s.channelKeys)) names.add(p);
  return [...names].filter((p) => PROPERTY_RE.test(p));
}

export type SignOutFetch = (url: string, init?: RequestInit) => Promise<Response>;

/** Expire the HttpOnly property cookie (`vg_session_<property>`) and release
 *  any server-side seat bound for it. The cookie cannot be cleared by client
 *  script, so both sign-out paths must hit this route. */
async function clearPropertySeat(fetcher: SignOutFetch, property: string): Promise<void> {
  try {
    await fetcher(`/api/session?p=${encodeURIComponent(property)}`, {
      method: "DELETE",
      signal: timeoutSignal(10_000),
    });
  } catch {
    // Server unreachable: local state still clears; the cookie expires at its
    // own TTL and the account session is destroyed separately below.
  }
}

/**
 * End the active account session or forget a tab-only token. Both the top-bar
 * account menu and Settings call this so the two sign-out paths cannot drift.
 */
export async function signOutSession(input: {
  signedIn: boolean;
  property: string;
  fetcher?: SignOutFetch;
}): Promise<void> {
  const fetcher: SignOutFetch = input.fetcher ?? ((url, init) => fetch(url, init));
  const properties = knownProperties(input.property);
  if (input.signedIn) {
    await clearPropertySeat(fetcher, input.property);
    try {
      await fetcher("/api/auth/session", {
        method: "DELETE",
        signal: timeoutSignal(10_000),
      });
    } catch {
      // Store unreachable: local state still clears; the server session
      // expires on its own TTL.
    }
    actions.clearAccount();
    return;
  }
  // Tab-only sign-out must not leave other properties' tokens, seats or
  // raw HttpOnly property cookies alive for the next switch of ?p=.
  for (const property of properties) {
    await clearPropertySeat(fetcher, property);
  }
  actions.clearAccount();
}
