'use strict';

/**
 * (#902) THE TRANSPORT DOORS' ONE CREDENTIAL READER.
 *
 * The doors had three ways of reading a presented credential and two ways of
 * deciding whether one was needed, which is how `POST /call` ended up answering
 * `200 {"stored":true}` with no credential on a process whose banner said
 * `[auth] KEYED`. The DECISION lives in `config.transportAuthPosture()`; this
 * module owns the two pieces every door must read identically:
 *
 *   1. `presentedKey(headers)` - which header, and in what form, counts as the
 *      shared key. `x-api-key` or `Authorization: Bearer <key>`, because that
 *      is what the banner promises and what the MCP door accepts. The Bearer
 *      scheme is REQUIRED (round 5's rls lesson: `.replace('Bearer ', '')`
 *      strips the scheme anywhere in the string, so a `Basic` credential or a
 *      bare token sailed through as if it were a bearer token).
 *
 *   2. `isPublicPath(rawUrl)` - the paths a keyed posture deliberately leaves
 *      open, by NAME, with the reason each one is public. A door that answers
 *      without a credential must say so here rather than by omission; the
 *      default for anything not named is "requires the credential".
 *
 * Identity tokens (`vguest_` / `vopcap_` / `vant_`) are NOT read here. They
 * carry a guest role, a seat allowlist or an RLS subject that only the MCP door
 * binds; accepting one at a door that does not bind it would run the call
 * unrestricted (lib/api.js states the same rule for its /mcp/exec face). The
 * shared key is the only credential a generic transport door can honour.
 */

/**
 * The paths a keyed posture leaves open, and WHY. Every entry is a promise to
 * the operator, so each one carries its reason.
 *
 * IT IS EMPTY ON PURPOSE, and that is the decision this table exists to state:
 * when the posture requires a credential, EVERY path on a transport door
 * requires it - the liveness probe included. A probe that answers without a
 * credential is an unauthenticated surface, and `/health` is not empty (it
 * names the face, the version and the uptime, and `?deep=1` answers the same
 * verdicts `vant health` prints). So the pod's own probes authenticate instead:
 * the image HEALTHCHECK and the compose probe send `x-api-key` when the
 * operator has set one (Dockerfile, docker-compose.yml), and an unkeyed pod
 * needs no header because the posture is off.
 *
 * The table stays here, empty and frozen, so a path that genuinely MUST be
 * public is one reviewed edit in one place - never an omission in a door.
 *
 * Scope: this is the REST door's table. The MCP door keeps its own documented
 * status set (`/tools`, `/mcp/tools`, `/health`), which carries no brain data
 * and lists only the exposed tier; the two doors agree on whether the PROCESS
 * is keyed (`config.transportAuthPosture()`), not on having identical tables.
 */
const PUBLIC_PATHS = Object.freeze({});

/**
 * The credential a request presents as the shared key.
 *
 * @param {object} headers - the request headers
 * @returns {string|undefined} the key, or undefined when none was presented
 */
function presentedKey(headers) {
    const h = headers || {};
    const direct = typeof h['x-api-key'] === 'string' ? h['x-api-key'].trim() : '';
    if (direct) return direct;
    const authz = typeof h.authorization === 'string' ? h.authorization.trim() : '';
    if (!authz) return undefined;
    const match = /^Bearer\s+(\S.*)$/i.exec(authz);
    return match ? match[1].trim() : undefined;
}

/**
 * Is this request one a keyed posture answers without a credential?
 *
 * @param {string} rawUrl - `req.url`, query included
 * @returns {boolean}
 */
function isPublicPath(rawUrl) {
    const raw = String(rawUrl || '');
    const qs = raw.indexOf('?');
    const path = qs === -1 ? raw : raw.slice(0, qs);
    return Object.prototype.hasOwnProperty.call(PUBLIC_PATHS, path);
}

/**
 * The answer a face gives when the posture requires a credential and the
 * request did not satisfy it - ONE shape per face, so the seam and any handler
 * that also guards itself cannot drift apart.
 *
 * The REST face keeps its catalogue body (it throws `AUTH_DENIED` and the
 * request catch renders `errors.doorErrorBody`, the same body every other
 * refusal uses). The MCP face speaks JSON-RPC: its clients read `error.code`,
 * so a seam that answered the REST body would break the protocol for a correct
 * refusal.
 *
 * @param {{face: string, attempt: object, presented: string|undefined}} input
 * @returns {{status: number, headers: object, body: object}}
 */
function refusalFor({ face, attempt, presented }) {
    const jsonHeaders = { 'Content-Type': 'application/json' };
    const blocked = attempt && attempt.reason === 'ip_blocked';
    if (blocked) {
        const until = typeof attempt.until === 'number' && Number.isFinite(attempt.until) ? attempt.until : Date.now();
        const wait = Math.max(1, Math.ceil((until - Date.now()) / 1000));
        return {
            status: 403,
            headers: { ...jsonHeaders, 'Retry-After': String(wait) },
            body: { error: 'Too many failed authentication attempts - retry later', code: 'BLOCKED_IP', retryAfterSeconds: wait }
        };
    }
    const identity = typeof presented === 'string' && /^(vguest_|vopcap_|vant_)/.test(presented);
    const message = identity
        ? 'this face does not accept identity tokens (operator seat token, guest token, or habitat token) - use the shared API key; the MCP door accepts them'
        : (presented ? ((attempt && attempt.reason) || 'Unauthorized') : 'no_api_key_provided');
    if (face === 'mcp') {
        return { status: 401, headers: jsonHeaders, body: { jsonrpc: '2.0', error: { code: -32600, message }, id: null } };
    }
    return { status: 401, headers: jsonHeaders, body: { code: 'AUTH_DENIED', error: message } };
}

module.exports = { PUBLIC_PATHS, presentedKey, isPublicPath, refusalFor };
