import { actions } from "../state";
import { timeoutSignal } from "../api";

export type SignOutFetch = (url: string, init?: RequestInit) => Promise<Response>;

/**
 * End the active account session or forget a tab-only token. Both the top-bar
 * account menu and Settings call this so the two sign-out paths cannot drift.
 */
export async function signOutSession(input: {
  signedIn: boolean;
  property: string;
  fetcher?: SignOutFetch;
}): Promise<void> {
  if (input.signedIn) {
    const fetcher: SignOutFetch = input.fetcher ?? ((url, init) => fetch(url, init));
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
