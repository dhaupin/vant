/**
 * (round 115) The browser half of lib/status-result.js: recognize a RETURNED
 * refusal in a tool result (the door keeps HTTP 200 for it by decision, round
 * 114) and read the code it names. The catalogue sentence lives on the Node
 * side in lib/error.js; the status class comes from the generated map in
 * ./error-status.ts (same table, written by scripts/gen-error-status.js), so
 * the browser reports the SAME status class Node would. The browser also needs
 * the raw detail and the retryAfterSeconds hint so a panel does not render a
 * refusal as a plain success.
 *
 * The shape rules mirror lib/status-result.js exactly. tests/status-result.test.js
 * imports this file and compares both on the same shapes, so they cannot drift.
 */
import { STATUS_BY_CODE } from "./error-status.ts";

export interface ReturnedRefusal {
  refusal: boolean;
  code: string | null;
  status: number;
  detail: string | null;
  retryAfterSeconds: number | null;
}

export interface ClassifiedRow extends ReturnedRefusal {
  index: number;
}

export interface ClassifiedRows {
  batch: boolean;
  total: number;
  refused: number;
  rows: ClassifiedRow[];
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
  return { refusal: false, code: null, status: 200, detail: null, retryAfterSeconds: null };
}

/** The same class errors.httpStatusFor({ code }) answers on the Node side. */
function statusForCode(code: string | null): number {
  if (code && Object.prototype.hasOwnProperty.call(STATUS_BY_CODE, code)) {
    return STATUS_BY_CODE[code];
  }
  if (code && code.indexOf("VAF_") === 0) return 400;
  return 500;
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
    return { refusal: true, code, status: code ? statusForCode(code) : 500, detail, retryAfterSeconds };
  }
  return notRefusal();
}

/**
 * (round 123) Class a batch/array result row by row. Each element answers the
 * same verdict shape as refusalOf; a non-array input is one row with
 * `batch: false`; a nested array row stays not-refusal. Mirrors
 * classifyRows() in lib/status-result.js (Node also carries `message`).
 */
export function classifyRows(result: unknown): ClassifiedRows {
  const batch = Array.isArray(result);
  const list: unknown[] = batch ? (result as unknown[]) : [result];
  const rows: ClassifiedRow[] = list.map((row, index) => ({
    index,
    ...refusalOf(row),
  }));
  return {
    batch,
    total: rows.length,
    refused: rows.filter((row) => row.refusal).length,
    rows,
  };
}
