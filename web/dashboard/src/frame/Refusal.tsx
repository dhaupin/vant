import type { ApiError } from "../api";
import { PermissionExplainer } from "./PermissionExplainer";
import { Help } from "./Tooltip";

const PERMISSION_CODE_RE =
  /\b(E_GUEST_ADMIN|E_GUEST_CAP|E_FORBIDDEN|E_SELF_DISABLE|E_ADMIN_PROTECTED|E_ACCOUNT_DISABLED|PERMISSION_DENIED|SUDO_DENIED|E_OPERATOR_TOOL_DENIED|E_OPERATOR_INVALID)\b/;

/** The pod answered with a permission refusal, not a dead token or outage. */
export function isPermissionError(error: { message?: string; status?: number }): boolean {
  return error.status === 403 || PERMISSION_CODE_RE.test(error.message ?? "");
}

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
  const permissionCode = PERMISSION_CODE_RE.test(error.message);
  const operatorSeatDenied = /\b(E_OPERATOR_TOOL_DENIED|E_OPERATOR_INVALID)\b/.test(error.message ?? "");
  const tokenDead =
    !permissionCode &&
    (error.status === 401 ||
      msg.includes("identity not valid") ||
      msg.includes("token") ||
      msg.includes("unauthorized"));
  const permissionDenied = !tokenDead && isPermissionError(error);
  const throttled = error.status === 429 || msg.includes("throttl");
  const configMissing = msg.includes("is not configured");
  const bridgeDown = msg.includes("unreachable") || msg.includes("e_bridge") || kind === "network";

  let title = "This action did not go through";
  let hint = "The pod said no to this request. The message below has the details.";
  if (breakerOpen) {
    title = "The pod keeps refusing: give it a moment";
    hint = "Several calls failed in a row, so the dashboard paused new attempts for about 15 seconds. Usually the pod is unreachable or the access token was rejected. Look at the last error below, then try again when the pause ends.";
  } else if (configMissing) {
    title = "This property is not attached yet";
    hint = 'The dashboard has no address set for this pod. Add the VANT_PROPERTY_<ID>_ORIGIN entry in the hosting project settings, then reload the page.';
  } else if (bridgeDown) {
    title = "The pod is not reachable right now";
    hint = "The dashboard could not reach the pod. If you run the pod, check that it is running and that the address in Settings matches. Wait a short time, then try again.";
  } else if (tokenDead) {
    title = "Your access token was rejected";
    hint = "Your sign-in has no valid pod token, or the token was revoked or made for another pod. Paste a fresh token from the pod host (vant guest issue), or ask the pod owner for one.";
  } else if (operatorSeatDenied) {
    title = "This operator seat cannot run that tool";
    hint = "The pod's operator seat allowlist does not include this action. Use the pod host CLI, or ask the pod owner for a credential that allows it.";
  } else if (permissionDenied) {
    title = "This identity is not allowed to do that";
    hint = "The pod answered, but this account does not have permission for this action. Your token still works for other pages. Ask the pod owner for a role with this permission, or use the pod command line.";
  } else if (throttled) {
    title = "Too many requests just now";
    if (wait !== null) {
      hint = wait >= 60
        ? `Wait ${wait} seconds (about ${Math.round(wait / 60)} minute${Math.round(wait / 60) === 1 ? "" : "s"}), then retry.`
        : `Wait ${wait} second${wait === 1 ? "" : "s"}, then retry.`;
    } else {
      hint = "You have sent too many requests for now. Wait about a minute, then retry.";
    }
  } else if (error.status && error.status >= 500) {
    title = "The pod hit an error";
    hint = "The pod answered with a server error. The line below is the pod's own message. Share it with whoever runs the pod.";
  }
  return (
    <div role="alert" className="rounded-lg border border-err/40 bg-err/5 p-4 text-sm">
      <p className="font-medium text-err">
        <Help text="The dashboard grouped this failure by its cause: a missing property, an unreachable pod, a rejected token, a permission refusal, a rate limit, a breaker pause, or a server error. The pod's own message stays below.">
          {title}
        </Help>
      </p>
      <p className="mt-1 text-ink-soft">{hint}</p>
      {detail ? <p className="mt-2 font-mono text-xs text-ink-soft">{detail}</p> : null}
      <p className="mt-2 text-xs text-ink-soft">
        <span className="font-medium">
          <Help text="The verbatim error text from the pod door or the edge bridge. Share it with the pod owner when you need help; it names the refusal code or the failing step.">
            Message from the pod:{" "}
          </Help>
        </span>
        {error.message}
      </p>
      {permissionDenied && !operatorSeatDenied ? <PermissionExplainer testId="refusal-permission-explainer" /> : null}
      {onRetry && !permissionDenied ? (
        <button
          type="button"
          onClick={onRetry}
          className="mt-3 rounded border border-line px-2 py-1 hover:bg-ink/5"
        >
          Try again
        </button>
      ) : null}
    </div>
  );
}
