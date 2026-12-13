'use strict';

/**
 * A credential in a URL is a leak, not a convenience (vant#666).
 *
 * One vocabulary and one log rule, so the two HTTP doors cannot drift. The REST
 * door (`lib/server.js`) and the MCP door (`lib/mcp.js`) both ask this module.
 *
 * Two facts live here:
 *
 *   1. Which query parameter NAMES are credential-shaped. The list is the
 *      credential vocabulary, not a bare match on every parameter: a shipped
 *      route may read `?p=` (a property) or `?beat=` (a stream beat) and those
 *      must keep working.
 *   2. How a request URL becomes safe to log. The PATH is the routing fact and
 *      stays. A query VALUE is caller data, and caller data may be a credential
 *      whatever the parameter is called, so no value is ever kept.
 *
 * A URL travels further than a header: a browser sends it in `Referer` to the
 * next origin, and every proxy on the path keeps it. That is why the answer to
 * a credential-shaped parameter is a refusal, not a silent ignore.
 */

/** The credential vocabulary, lowercased (matched case-insensitively). */
const PARAMS = Object.freeze([
    'token', 'access_token', 'api_key', 'apikey', 'api-key', 'key',
    'auth', 'secret', 'password', 'passwd', 'sig', 'signature', 'bearer'
]);

/** The refusal message. It names the rule, never a value. */
const MESSAGE = 'Unauthorized - a credential in the URL query string is refused: a URL travels in Referer headers, access logs and proxies. Send the key in the x-api-key header';

/** Credential-shaped query parameter NAMES, lowercased, in arrival order. */
function names(rawUrl) {
    const url = String(rawUrl === undefined || rawUrl === null ? '' : rawUrl);
    const qs = url.indexOf('?');
    if (qs === -1) return [];
    const found = [];
    for (const [name] of new URLSearchParams(url.slice(qs + 1))) {
        const low = name.toLowerCase();
        if (PARAMS.includes(low) && !found.includes(low)) found.push(low);
    }
    return found;
}

/**
 * The headers of a URL-credential refusal, in one place so the doors cannot
 * drift.
 *
 * `Referrer-Policy: no-referrer` is the load-bearing one. The door default is
 * `strict-origin-when-cross-origin`, which still sends the FULL path and query
 * for a SAME-ORIGIN request: the refusal page would tell the pod's own assets
 * (and any same-origin link) the exact URL that carried the credential. This
 * answer is the one place the door KNOWS the URL is a leak, so it sends no
 * referrer at all.
 */
function refusalHeaders() {
    return {
        'Content-Type': 'application/json',
        'Cache-Control': 'no-store',
        'Pragma': 'no-cache',
        'WWW-Authenticate': 'x-api-key',
        'Referrer-Policy': 'no-referrer'
    };
}

/**
 * The log-safe form of a request URL: the path plus the query parameter NAMES.
 * Every query VALUE is dropped, even for a name no list could know.
 */
function logSafe(rawUrl) {
    const url = String(rawUrl === undefined || rawUrl === null ? '' : rawUrl);
    const qs = url.indexOf('?');
    if (qs === -1) return { url, queryKeys: [] };
    const queryKeys = [];
    for (const [name] of new URLSearchParams(url.slice(qs + 1))) {
        if (!queryKeys.includes(name)) queryKeys.push(name);
    }
    return { url: url.slice(0, qs), queryKeys };
}

module.exports = {
    PARAMS,
    MESSAGE,
    names,
    logSafe,
    refusalHeaders
};
