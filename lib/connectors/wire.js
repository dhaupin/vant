'use strict';
/**
 * Connector wire hygiene (2026-12-04).
 *
 * Every git provider in this directory builds its request URL by interpolating
 * a CALLER value into a path or a query string. `a058e0c1` metered the query
 * values that rewrite a request (`state`, `ref` in the gitea/gitlab/bitbucket
 * lanes) but left the PATH segments raw, and a path segment is the same door:
 *
 *   getFile('../../users')
 *     -> /repos/o/r/contents/../../users          (another API surface)
 *   getFile('docs/a.md?ref=other')
 *     -> /repos/o/r/contents/docs/a.md?ref=other  (the `?` truncates the path
 *                                                 and starts caller-controlled
 *                                                 query parameters)
 *   getIssue('3/../../admin')
 *     -> /repos/o/r/issues/3/../../admin
 *
 * Encoding alone is not enough: `encodeURIComponent('..')` is `..`, and a
 * server that decodes the path still walks it. So these helpers both ENCODE and
 * REFUSE the shapes that mean "another resource" - an empty, `.` or `..`
 * element, a leading slash, a backslash (a separator on one platform), a
 * control character, or an over-long value.
 *
 * Nothing here is provider-specific: s3's `_safeKey` is the S3 spelling of the
 * same law, and it stays where it is (its pins and its S3 semantics are its
 * own).
 *
 * Every refusal is a typed VantError so a caller can tell a rejected parameter
 * from a network failure.
 */
const errors = require('../error');

// Long enough for a real path (GitHub caps its own at 4096 chars across all
// segments) while still bounded: an unbounded caller string is how a logging
// or header-injection payload rides a URL.
const MAX_LEN = 2048;

function _refuse(code, message) {
    return new errors.VantError(message, { code, retryable: false });
}

function _string(value, what) {
    if (typeof value !== 'string') {
        throw _refuse(errors.CODES.VAF_INPUT_INVALID, what + ' must be a string (got ' + (value === null ? 'null' : typeof value) + ')');
    }
    if (value.length === 0) {
        throw _refuse(errors.CODES.VAF_PATH_BLOCKED, what + ' must not be empty');
    }
    if (value.length > MAX_LEN) {
        throw _refuse(errors.CODES.VAF_PATH_BLOCKED, what + ' is longer than ' + MAX_LEN + ' characters');
    }
    // Control characters (NUL, CR, LF, tab) never belong in a URL: a CR/LF is
    // header-splitting material in any proxy that logs the request line. Scanned
    // by code point rather than a regex - the house lint refuses a control
    // range in a regular expression (no-control-regex), and the loop is clearer
    // about what it is looking for.
    for (let i = 0; i < value.length; i++) {
        const code = value.charCodeAt(i);
        if (code < 0x20 || code === 0x7f) {
            throw _refuse(errors.CODES.VAF_PATH_BLOCKED, what + ' contains a control character (0x' + code.toString(16) + ')');
        }
    }
    return value;
}

function _elementBad(part) {
    return part === '' || part === '.' || part === '..';
}

/**
 * One path segment: no separator, no traversal, encoded.
 * Use for a single token (a workflow filename, a workspace, a repo slug).
 */
function segment(value, what) {
    const s = _string(value, what);
    if (s.includes('/') || s.includes('\\')) {
        throw _refuse(errors.CODES.VAF_PATH_BLOCKED, what + ' must be a single path segment (no "/" or "\\")');
    }
    if (_elementBad(s)) {
        throw _refuse(errors.CODES.VAF_PATH_BLOCKED, what + ' must not be "." or ".."');
    }
    return encodeURIComponent(s);
}

/**
 * A slash-joined path or ref (a repo file path, a branch name, a sha).
 * Multi-segment is legitimate here; traversal and empty elements are not.
 */
function segments(value, what) {
    const s = _string(value, what);
    if (s.startsWith('/')) {
        throw _refuse(errors.CODES.VAF_PATH_BLOCKED, what + ' must be relative (no leading "/")');
    }
    if (s.includes('\\')) {
        throw _refuse(errors.CODES.VAF_PATH_BLOCKED, what + ' must not contain a backslash');
    }
    const parts = s.split('/');
    for (const part of parts) {
        if (_elementBad(part)) {
            throw _refuse(errors.CODES.VAF_PATH_BLOCKED, what + ' must not contain an empty, "." or ".." element');
        }
    }
    return parts.map(encodeURIComponent).join('/');
}

/**
 * An issue / PR / pipeline / hook number: a non-negative integer, never a
 * path. `'1e3'` and `'3/../..'` are refused rather than coerced.
 */
function number(value, what) {
    const raw = typeof value === 'number' ? String(value) : value;
    if (typeof raw !== 'string' || !/^\d+$/.test(raw)) {
        throw _refuse(errors.CODES.VAF_INPUT_INVALID, what + ' must be a non-negative integer (got ' + JSON.stringify(value) + ')');
    }
    const n = Number(raw);
    if (!Number.isSafeInteger(n)) {
        throw _refuse(errors.CODES.VAF_INPUT_INVALID, what + ' is outside the safe integer range');
    }
    return String(n);
}

/**
 * A query parameter value: encoded, so it can carry no `&`, `=`, `#` or `?`
 * that would add or rewrite a parameter.
 */
function query(value, what) {
    if (typeof value === 'number') {
        if (!Number.isFinite(value)) {
            throw _refuse(errors.CODES.VAF_INPUT_INVALID, what + ' must be a finite number');
        }
        return encodeURIComponent(String(value));
    }
    return encodeURIComponent(_string(value, what));
}

/**
 * A dotted identifier from a caller (a function name for compute.invoke). The
 * name is interpolated into generated source by the language connectors, so a
 * value carrying quotes, spaces or punctuation is refused instead of becoming
 * code. Mirrors the MCP compute_invoke schema gate.
 */
const IDENTIFIER_RE = /^[A-Za-z_][A-Za-z0-9_]*(?:\.[A-Za-z_][A-Za-z0-9_]*)*$/;
const MAX_IDENTIFIER_LEN = 200;

function identifier(value, what = 'identifier') {
    if (typeof value !== 'string' || value.length === 0 || value.length > MAX_IDENTIFIER_LEN
        || !IDENTIFIER_RE.test(value)) {
        throw _refuse(errors.CODES.VAF_INPUT_INVALID,
            what + ' must be a dotted identifier (letters, digits, "_" and "."), got '
            + (typeof value === 'string' ? JSON.stringify(value.slice(0, 60)) : typeof value));
    }
    return value;
}

/**
 * A response body that must be a JSON OBJECT. The transport layer returns the
 * RAW TEXT when the body does not parse (`lib/remote.js` _requestJson), so a
 * provider that skips this check reads `.length`/`.then` off a string, and a
 * response that parses to an array or `null` reads its own missing fields.
 */
function jsonBody(body, what, code) {
    if (body && typeof body === 'object' && !Array.isArray(body)) return body;
    throw _refuse(code || errors.CODES.API_RESPONSE_ERROR,
        what + ' answered ' + (body === null ? 'null' : Array.isArray(body) ? 'an array' : typeof body) + ' instead of a JSON object');
}

module.exports = {
    segment,
    segments,
    number,
    query,
    identifier,
    jsonBody,
    MAX_LEN
};
