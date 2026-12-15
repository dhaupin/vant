import type { ApiError } from "../api";

/**
 * ONE refusal primitive (prd-web.md 3.3 rule 6). Modules import this,
 * never re-implement. Typed to match the door's honest surfaces: a
 * refusal is a STATE, not a swallow.
 *
 * (mobile report, brain.creadev.org) The generic fallback copy ("The door
 * said no. It keeps saying no for a reason.") told the user nothing — a
 * dead vguest_ token read as breaker jargon with no dead-branch clue. The
 * modes now carry a CONCRETE cause + the actual next action; the raw
 * upstream message still prints below for the operator, never erases.
 */
export function Refusal({
  error,
  detail,
  onRetry,
}: {
  error: ApiError | { message: string; status?: number; retryAfterSeconds?: number };
  detail?: string;
  onRetry?: () => void;
}) {
  const kind = error instanceof Error && "kind" in error ? String(error["kind"]) : "refused";
  const msg = (error.message || "").toLowerCase();
  const waitRaw = (error as { retryAfterSeconds?: unknown }).retryAfterSeconds;
  const wait = typeof waitRaw === "number" && Number.isFinite(waitRaw) && waitRaw >= 1
    ? Math.ceil(waitRaw) : null;
  // concrete cause first (the pod's own words matter more than our labels):
  // a stale/expired/revoked guest token and a hot edge-budget trip each get
  // their own plain-language mode instead of the abstract breaker line.
  // the live bridge surfaces (src/api.ts shortRefusal) say EXACTLY these:
  const breakerOpen = msg.includes("breaker open") || msg.includes("cooling down");
  // A 403 is NOT automatically a dead token: the door's permission refusals
  // (E_GUEST_ADMIN, E_FORBIDDEN, PERMISSION_DENIED, ...) answer 403 while the
  // token itself still works for every allowed surface. Keep the token-dead
  // mode for 401/token/identity rejections, and give permission refusals their
  // own honest mode below.
  const permissionCode =
    /\b(E_GUEST_ADMIN|E_FORBIDDEN|E_SELF_DISABLE|E_ADMIN_PROTECTED|E_ACCOUNT_DISABLED|PERMISSION_DENIED|SUDO_DENIED)\b/.test(error.message);
  const tokenDead =
    !permissionCode &&
    (error.status === 401 ||
      msg.includes("identity not valid") ||
      msg.includes("token") ||
      msg.includes("unauthorized"));
  const permissionDenied = !tokenDead && (error.status === 403 || permissionCode);
  const throttled = error.status === 429 || msg.includes("throttl");
  const configMissing = msg.includes("is not configured");
  const bridgeDown = msg.includes("unreachable") || msg.includes("e_bridge") || kind === "network";

  let title = "Refused";
  let hint = "The pod door refused this request.";
  if (breakerOpen) {
    title = "The pod keeps refusing — give it a moment";
    hint = "Several calls in a row just failed, so the dashboard paused new attempts to the pod for about 15 seconds (a circuit breaker). Underneath, the last real failure is what to look at — usually an unreachable pod or a rejected token. Retry once the pause lifts.";
  } else if (configMissing) {
    title = "This property is not attached yet";
    hint = 'The dashboard has no VANT_PROPERTY_<ID>_ORIGIN entry for this pod. Add the pair in the Pages project\'s environment settings, then reload.';
  } else if (bridgeDown) {
    title = "The pod is not reachable right now";
    hint = "The dashboard could not connect to the pod's door. If you run the pod, check it is up and the tunnel/host address in settings matches. Retrying after a short wait usually clears a cooling-down breaker.";
  } else if (tokenDead) {
    title = "Your access token was rejected";
    hint = "This seat's token is missing, revoked, or was minted for a different pod. Paste a fresh token from the host (vant guest issue) or ask the pod owner for one.";
  } else if (permissionDenied) {
    title = "This identity is not allowed to do that";
    hint = "The pod answered, and this action is refused for your identity or role. The token still works for the surfaces this seat may use; ask the pod owner for a seat with the needed role, or use the pod's own CLI.";
  } else if (throttled) {
    title = "Too many requests just now";
    if (wait !== null) {
      hint = wait >= 60
        ? `Wait ${wait} seconds (about ${Math.round(wait / 60)} minute${Math.round(wait / 60) === 1 ? "" : "s"}), then retry.`
        : `Wait ${wait} second${wait === 1 ? "" : "s"}, then retry.`;
    } else {
      hint = "The per-session edge budget is spent. Wait about a minute, then retry.";
    }
  } else if (error.status && error.status >= 500) {
    title = "The pod error is the message";
    hint = "The pod answered, but with a 5xx for this call. The raw line below is the pod's own; show it to whoever runs the pod.";
  }
  return (
    <div className="rounded-lg border border-err/40 bg-err/5 p-4 text-sm">
      <p className="font-medium text-err">{title}</p>
      <p className="mt-1 text-ink-soft">{hint}</p>
      {detail ? <p className="mt-2 font-mono text-xs text-ink-soft">{detail}</p> : null}
      <p className="mt-2 text-xs text-ink-soft">{error.message}</p>
      {onRetry ? (
        <button onClick={onRetry} className="mt-3 rounded border border-line px-2 py-1 hover:bg-ink/5">
          Retry
        </button>
      ) : null}
    </div>
  );
}
