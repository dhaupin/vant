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
 * (T1275) A CREDENTIAL IS ACCEPTED ONLY IN ITS OWN HEADER, AS ITS OWN KIND.
 *
 * Measured on the 0.8.6 artifact: a valid `vguest_` token sent in `x-api-key`
 * satisfied the door's key boundary and then carried NO identity into the
 * execution - the request ran as the operator (full access, no guest context).
 * One wrong header was a privilege upgrade.
 *
 * Two facts make that impossible now:
 *   - each header declares which credential KINDS it carries (below), and a
 *     credential presented in a header that does not accept its kind is a 401,
 *     never a silent fall-through to "no identity";
 *   - the winning credential is derived from the header it ARRIVED in, so a
 *     door cannot satisfy its boundary with a credential whose identity it
 *     then ignores.
 *
 * `x-habitat-token` keeps accepting guests and seats: that compatibility is
 * pinned by T1100 (a pod behind a proxy that only forwards that header must
 * still see the seat), and it is safe because the identity travels with it.
 * The shared key is never accepted there - a header named for one credential
 * must not carry the master key.
 */
const CREDENTIAL_HEADERS = Object.freeze({
    'x-api-key': Object.freeze(['shared']),
    authorization: Object.freeze(['shared', 'habitat', 'guest', 'seat']),
    'x-habitat-token': Object.freeze(['habitat', 'guest', 'seat'])
});

/** Which kind of credential is this value? Shape only - verification is the
 *  door's job (`guests.verify`, `operator-seat.verify`, `_tokenToContext`). */
function credentialKind(value) {
    const v = typeof value === 'string' ? value.trim() : '';
    if (!v) return 'none';
    if (v.startsWith('vguest_')) return 'guest';
    if (v.startsWith('vopcap_')) return 'seat';
    if (v.startsWith('vant_')) return 'habitat';
    return 'shared';
}

/** The value each credential header carries, normalised (the Bearer scheme is
 *  required on Authorization; a scheme-less value there is not a credential). */
function _headerValues(headers) {
    const h = headers || {};
    const out = [];
    const direct = typeof h['x-api-key'] === 'string' ? h['x-api-key'].trim() : '';
    if (direct) out.push({ header: 'x-api-key', value: direct });
    const authz = typeof h.authorization === 'string' ? h.authorization.trim() : '';
    if (authz) {
        const match = /^Bearer\s+(\S.*)$/i.exec(authz);
        if (match) out.push({ header: 'authorization', value: match[1].trim() });
    }
    const hab = typeof h['x-habitat-token'] === 'string' ? h['x-habitat-token'].trim() : '';
    if (hab) out.push({ header: 'x-habitat-token', value: hab });
    return out;
}

/**
 * Resolve the ONE credential a request presents, its kind, and the header it
 * arrived in.
 *
 * Refusals are typed and total (never a throw):
 *   - `E_WRONG_CREDENTIAL_HEADER` - a credential in a header that does not
 *     carry its kind (a guest token in `x-api-key`, the shared key in
 *     `x-habitat-token`). This is the finding: a wrong header is a 401, never
 *     an upgrade and never an anonymous request.
 *   - `E_CONFLICTING_CREDENTIALS` - two DIFFERENT identity tokens presented at
 *     once (which one is the caller?).
 *
 * @param {object} headers
 * @returns {{ok: boolean, kind?: string, token?: string, header?: string,
 *            code?: string, message?: string}}
 */
function resolveCredential(headers) {
    const found = _headerValues(headers);
    for (const item of found) {
        const kind = credentialKind(item.value);
        const accepted = CREDENTIAL_HEADERS[item.header] || [];
        if (!accepted.includes(kind)) {
            return {
                ok: false,
                code: 'E_WRONG_CREDENTIAL_HEADER',
                header: item.header,
                kind,
                message: 'a ' + kind + ' credential is not accepted in ' + item.header +
                    ' (that header carries: ' + accepted.join(', ') + ') - send it in the header its kind belongs to'
            };
        }
    }
    const identities = found.filter((i) => credentialKind(i.value) !== 'shared' && credentialKind(i.value) !== 'none');
    if (identities.length > 1 && identities.some((i) => i.value !== identities[0].value)) {
        return {
            ok: false,
            code: 'E_CONFLICTING_CREDENTIALS',
            message: 'conflicting identity tokens presented (' + identities.map((i) => i.header).join(', ') + ')'
        };
    }
    // An identity token WINS over a shared key: the caller told us who it is,
    // and honouring the weaker claim would silently drop that identity.
    const winner = identities[0] || found.find((i) => credentialKind(i.value) === 'shared');
    if (!winner) return { ok: false, code: 'E_NO_CREDENTIAL', message: 'no_api_key_provided' };
    return { ok: true, kind: credentialKind(winner.value), token: winner.value, header: winner.header };
}

/**
 * The credential a request presents as the shared key.
 *
 * An identity token is NOT a shared key: it answers `undefined` here even when
 * it arrived in a shared-key header, so a boundary can never be satisfied by a
 * credential whose identity it does not bind (the T1275 finding). The header
 * law above is what turns that into a 401 rather than an anonymous request.
 *
 * @param {object} headers - the request headers
 * @returns {string|undefined} the key, or undefined when none was presented
 */
function presentedKey(headers) {
    const found = _headerValues(headers);
    const shared = found.find((i) => credentialKind(i.value) === 'shared');
    return shared ? shared.value : undefined;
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

module.exports = {
    PUBLIC_PATHS,
    CREDENTIAL_HEADERS,
    credentialKind,
    resolveCredential,
    presentedKey,
    isPublicPath,
    refusalFor
};
