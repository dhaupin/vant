import { actions } from "../state";
import { timeoutSignal } from "../api";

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
  await clearPropertySeat(fetcher, input.property);
  if (input.signedIn) {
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
  actions.setToken(input.property, null);
}
