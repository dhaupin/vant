'use strict';
/**
 * ONE grammar for an outbound header value (vant#664).
 *
 * THE FINDING. Node already refuses a CR, LF or NUL in a header name or value
 * (`ERR_INVALID_HTTP_TOKEN` / `ERR_INVALID_CHAR`) before the socket is opened,
 * so the relay could not be made to emit a second response or an injected
 * header: measured, the peer saw zero requests. What was missing is the
 * REFUSAL. A raw TypeError escaped `network.fetch` (and therefore
 * `relaySend`), so a caller could not tell a malformed header from a dead
 * network without regexing the runtime's message, and nothing stated which
 * characters are legal.
 *
 * THE RULE. Node's own: a name is an RFC 7230 token; a value is HTAB, SP,
 * visible ASCII (0x21-0x7E) or obs-text (0x80-0xFF). CR, LF, NUL, DEL and
 * every other C0/C1 control are refused typed. A value is ONE line - the whole
 * point of the grammar.
 *
 * The refusal never echoes the value (it can be a credential) and prints the
 * header name with control characters replaced, so a refusal cannot itself
 * split a log line.
 *
 * Used by `lib/network.js fetch()` (the one outbound chokepoint for the relay,
 * the webhook sender and the adapters) and by `lib/server.js` for the pod's OWN
 * response headers - graded once at boot and again at every `setHeader` /
 * `writeHead`, because a route can build a header from request input.
 * Pins: `tests/header-splitting.test.js`.
 */

const errors = require('./error');

const MAX_NAME = 256;
const MAX_VALUE = 8192;
// RFC 7230 token, the same set Node's `checkIsHttpToken` accepts.
const NAME_RE = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;

function _printable(value) {
    const s = String(value);
    let out = '';
    for (let i = 0; i < s.length; i++) {
        const code = s.charCodeAt(i);
        out += (code < 0x20 || code > 0x7e) ? '?' : s[i];
    }
    return out.length > 80 ? out.slice(0, 77) + '...' : out;
}

function _refuse(message, details) {
    return new errors.VantError(message, {
        code: (errors.CODES && errors.CODES.E_HEADER_INVALID) || 'E_HEADER_INVALID',
        statusCode: 400,
        retryable: false,
        details
    });
}

/** A header NAME is one RFC 7230 token: no CR, LF, colon or space. */
function assertHeaderName(name) {
    const text = String(name);
    if (!NAME_RE.test(text) || text.length > MAX_NAME) {
        throw _refuse('E_HEADER_INVALID: header name "' + _printable(text)
            + '" is not an HTTP token (no control character, colon or space) - an injected name is a split response', {
            header: _printable(text),
            reason: 'not-a-token'
        });
    }
    return text;
}

/** A header VALUE is ONE line: HTAB, SP, visible ASCII or obs-text. */
function assertHeaderValue(name, value) {
    const text = String(value);
    let bad = text.length > MAX_VALUE ? 'too-long' : null;
    if (!bad) {
        for (let i = 0; i < text.length; i++) {
            const code = text.charCodeAt(i);
            const legal = code === 0x09 || (code >= 0x20 && code <= 0x7e) || (code >= 0x80 && code <= 0xff);
            if (!legal) { bad = 'control-character'; break; }
        }
    }
    if (bad) {
        throw _refuse('E_HEADER_INVALID: header "' + _printable(name) + '" carries '
            + (bad === 'too-long' ? 'more than ' + MAX_VALUE + ' characters' : 'a control character (CR, LF, NUL or another C0/C1 byte)')
            + ' - an outbound header is one line, never a second response', {
            header: _printable(name),
            reason: bad
        });
    }
    return text;
}

/**
 * Validate a caller-built header map before it reaches the transport.
 * Returns the map unchanged, so it can wrap a call site in place.
 */
function assertHeaders(headers, where) {
    if (headers === undefined || headers === null) return headers;
    if (typeof headers !== 'object' || Array.isArray(headers)) {
        throw _refuse('E_HEADER_INVALID: ' + (where || 'outbound') + ' headers must be an object of name/value pairs', {
            reason: 'not-an-object'
        });
    }
    for (const key of Object.keys(headers)) {
        assertHeaderName(key);
        const raw = headers[key];
        // Node accepts a repeated header as an array; each item is graded.
        const list = Array.isArray(raw) ? raw : [raw];
        for (const item of list) {
            if (item === undefined || item === null) continue;
            assertHeaderValue(key, item);
        }
    }
    return headers;
}

module.exports = {
    MAX_NAME,
    MAX_VALUE,
    NAME_RE,
    assertHeaderName,
    assertHeaderValue,
    assertHeaders
};
