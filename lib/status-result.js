/**
 * (round 115) The ONE helper for a RETURNED refusal: a tool handler can put a
 * refusal in its RESULT (`{ ok: false, code }`, `{ error, code }`, the schema
 * gate's `{ error: 'MCP_INPUT_INVALID' }`, `{ cast: false, code }`) instead of
 * throwing it. By decision (round 114) such a refusal keeps HTTP 200, so a
 * client that reads only the transport status sees success. This module reads
 * the result object and answers the class the status table would give it.
 *
 *   statusForResult(result) -> { refusal, code, status, message, detail, retryAfterSeconds }
 *   classifyRows(result)   -> { batch, total, refused, rows }
 *            (round 123) per-row verdicts for a batch/array answer: each row
 *            is passed through the same shape rules, so a refused row gets
 *            its own status class, catalogue sentence and retry hint. A
 *            non-array input is one row with `batch: false`.
 *   formatRefusal(verdict)  -> '[CODE STATUS]' | '[no code STATUS]' + ' (retry after Ns)'
 *            (round 122) the short CLI line for a verdict; statusForResult's
 *            own fields and classification are unchanged
 *
 *   refusal  true when the whole call is refused (false for a success, an
 *            array, or an object that carries DATA beside `error`)
 *   code     the refusal code the result names, or null
 *   status   errors.httpStatusFor({ code }); 200 when not a refusal; a
 *            codeless refusal falls to the table's 500 fallback (it has no
 *            class the table knows)
 *   message  errors.doorMessageFor(code, status) - the catalogue sentence
 *   detail   the raw refusal text (result.error when it is a message, not a
 *            code; else result.reason), for the operator, never the sentence
 *   retryAfterSeconds  the hint the refusal carried (round 118): the numeric
 *            result.retryAfterSeconds when finite and >= 1, rounded up with
 *            Math.ceil; else null. The helper reports ONLY what the refusal
 *            carried - it never invents a time from the code table (a
 *            returned refusal keeps HTTP 200, so the door sent no header)
 *
 * CONSERVATIVE BY DESIGN. A degraded success like `{ query, results: [], error }`
 * or `{ count: 0, sources: [], error }` is NOT the whole call failing: it
 * carries data beside the error, so `refusal` is false. A batch answer is an
 * ARRAY: `statusForResult(array)` stays not-refusal (the rows are per-row
 * verdicts, not a whole-call failure). `classifyRows(array)` reads each row
 * with the same conservative rules: a refused row answers its own class and
 * retry hint, a success or degraded row stays not-refusal, and a nested array
 * row stays not-refusal.
 */
'use strict';

const errors = require('./error');

// Keys that describe a refusal and carry no payload. Any OTHER key means the
// object carries data (a query, a roster, results...) and is not a refusal.
const META_KEYS = new Set([
    'error', 'code', 'reason', 'hint', 'tool', 'problems', 'ok', 'cast',
    'success', 'refused', 'details', 'status', 'message', 'retryable',
    'gate', 'workId', 'holdReleased', 'agentId', 'retryAfterSeconds',
    'isError'
]);

// A code is an upper-case identifier, never a sentence. The same rule lives in
// web/dashboard/src/lib/status-result.ts; tests/status-result.test.js checks
// that the two agree.
const CODE_RE = /^[A-Z][A-Z0-9_]{1,63}$/;

function _notRefusal() {
    return { refusal: false, code: null, status: 200, message: null, detail: null, retryAfterSeconds: null };
}

function _hintOf(result) {
    const v = result && result.retryAfterSeconds;
    return typeof v === 'number' && Number.isFinite(v) && v >= 1 ? Math.ceil(v) : null;
}

function _refusal(code, detail, retryAfterSeconds) {
    const status = code ? errors.httpStatusFor({ code }) : 500;
    return {
        refusal: true,
        code: code || null,
        status,
        message: errors.doorMessageFor(code || null, status),
        detail: detail || null,
        retryAfterSeconds: retryAfterSeconds === undefined ? null : retryAfterSeconds,
    };
}

/**
 * Class one batch row / result object with the conservative shape rules.
 * @param {*} result
 * @returns {{refusal: boolean, code: string|null, status: number, message: string|null, detail: string|null, retryAfterSeconds: number|null}}
 */
function statusForResult(result) {
    if (!result || typeof result !== 'object' || Array.isArray(result)) return _notRefusal();

    // An explicit success is never a refusal, even if a note rides beside it.
    if (result.ok === true || result.success === true || result.cast === true) return _notRefusal();

    const codeField = typeof result.code === 'string' && result.code ? result.code : null;
    const errStr = typeof result.error === 'string' && result.error ? result.error : null;
    const errIsCode = errStr !== null && CODE_RE.test(errStr);
    const code = codeField || (errIsCode ? errStr : null);
    const detail = (errStr && !errIsCode) ? errStr
        : (typeof result.reason === 'string' && result.reason ? result.reason : null);

    // (round 122) The MCP door's `isError: true` flag is a refusal even when
    // the result carries data keys beside the error (a not-found answer with
    // an `available` list); a bare `error` plus data stays a degraded success.
    const flagged = result.ok === false || result.cast === false
        || result.success === false || result.refused === true
        || result.isError === true;
    const hasData = Object.keys(result).some((k) => !META_KEYS.has(k));

    if (flagged || code !== null || (errStr !== null && !hasData)) return _refusal(code, detail, _hintOf(result));
    return _notRefusal();
}

/**
 * (round 122) Format a refusal verdict for a CLI line. Pure string, no I/O.
 * `[CODE STATUS]` when the code exists, `[no code STATUS]` when it does not,
 * and ` (retry after Ns)` when the verdict carries a positive wait (already
 * rounded up by statusForResult; any direct caller's number is ceil'd here too).
 * @param {{code?: string|null, status?: number, retryAfterSeconds?: number|null}} verdict
 * @returns {string}
 */
function formatRefusal(verdict) {
    if (!verdict || typeof verdict !== 'object') return '';
    const code = typeof verdict.code === 'string' && verdict.code ? verdict.code : null;
    const status = Number.isInteger(verdict.status)
        ? verdict.status
        : (code ? errors.httpStatusFor({ code }) : 500);
    let out = '[' + (code || 'no code') + ' ' + status + ']';
    const wait = verdict.retryAfterSeconds;
    if (typeof wait === 'number' && Number.isFinite(wait) && wait >= 1) out += ' (retry after ' + Math.ceil(wait) + 's)';
    return out;
}

/**
 * (round 123) Class a batch/array result row by row. Each element answers the
 * same verdict shape as statusForResult (each refused row keeps its own code,
 * status class, message and retry hint). A non-array input is one row with
 * `batch: false`. A nested array row is not a refusal (same conservative rule
 * as statusForResult on an array).
 * @param {*} result
 * @returns {{batch: boolean, total: number, refused: number, rows: Array<{index: number, refusal: boolean, code: string|null, status: number, message: string|null, detail: string|null, retryAfterSeconds: number|null}>}}
 */
function classifyRows(result) {
    const batch = Array.isArray(result);
    const list = batch ? result : [result];
    const rows = list.map((row, index) => {
        const verdict = statusForResult(row);
        return {
            index,
            refusal: verdict.refusal,
            code: verdict.code,
            status: verdict.status,
            message: verdict.message,
            detail: verdict.detail,
            retryAfterSeconds: verdict.retryAfterSeconds,
        };
    });
    return {
        batch,
        total: rows.length,
        refused: rows.filter((row) => row.refusal).length,
        rows,
    };
}

module.exports = { statusForResult, classifyRows, formatRefusal };
