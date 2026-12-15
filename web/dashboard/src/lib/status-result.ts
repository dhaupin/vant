/**
 * (round 115) The browser half of lib/status-result.js: recognize a RETURNED
 * refusal in a tool result (the door keeps HTTP 200 for it by decision, round
 * 114) and read the code it names. The status class and the catalogue sentence
 * live on the Node side in lib/error.js; the browser only needs to know THAT
 * the call was refused and WHY (code, raw detail, retryAfterSeconds hint), so
 * that a panel does not render a refusal as a plain success.
 *
 * The shape rules mirror lib/status-result.js exactly. tests/status-result.test.js
 * imports this file and compares both on the same shapes, so they cannot drift.
 */
export interface ReturnedRefusal {
  refusal: boolean;
  code: string | null;
  detail: string | null;
  retryAfterSeconds: number | null;
}

// Keys that describe a refusal and carry no payload. Any other key means the
// object carries data and is not a refusal.
const META_KEYS = new Set([
  "error", "code", "reason", "hint", "tool", "problems", "ok", "cast",
  "success", "refused", "details", "status", "message", "retryable",
  "gate", "workId", "holdReleased", "agentId", "retryAfterSeconds",
  "isError",
]);

const CODE_RE = /^[A-Z][A-Z0-9_]{1,63}$/;

function notRefusal(): ReturnedRefusal {
  return { refusal: false, code: null, detail: null, retryAfterSeconds: null };
}

export function refusalOf(result: unknown): ReturnedRefusal {
  if (!result || typeof result !== "object" || Array.isArray(result)) return notRefusal();
  const r = result as Record<string, unknown>;
  if (r.ok === true || r.success === true || r.cast === true) return notRefusal();

  const codeField = typeof r.code === "string" && r.code ? r.code : null;
  const errStr = typeof r.error === "string" && r.error ? r.error : null;
  const errIsCode = errStr !== null && CODE_RE.test(errStr);
  const code = codeField || (errIsCode ? errStr : null);
  const detail = errStr && !errIsCode
    ? errStr
    : (typeof r.reason === "string" && r.reason ? r.reason : null);

  const flagged = r.ok === false || r.cast === false || r.success === false || r.refused === true
    || r.isError === true;
  const hasData = Object.keys(r).some((k) => !META_KEYS.has(k));
  const hintRaw = r.retryAfterSeconds;
  const retryAfterSeconds = typeof hintRaw === "number" && Number.isFinite(hintRaw) && hintRaw >= 1
    ? Math.ceil(hintRaw) : null;

  if (flagged || code !== null || (errStr !== null && !hasData)) {
    return { refusal: true, code, detail, retryAfterSeconds };
  }
  return notRefusal();
}
