/**
 * (vant#665) THE UPGRADE DOOR.
 *
 * An HTTP middleware that checks a bearer token does not automatically cover an
 * upgrade request. `lib/server.js` registered `_handleRequest` and no `'upgrade'`
 * listener, so Node fell back to the request handler: the upgrade was answered
 * as an ordinary request (measured on `10b3824e`: 401 for no key, 404 for the
 * path, no `101`). The chain did run - but by accident of that fallback, and
 * only while the door has no streaming route. The moment a route registers
 * `server.on('upgrade', ...)` the request leaves `_handleRequest` for good, and
 * with it the VAF check, the rate limit, the credential gate, the CORS verdict
 * and the escrow spend. There was no upgrade policy to inherit, so the first
 * streaming route would have been the hole.
 *
 * THE RULE, in three parts:
 *   1. AUTHENTICATE BEFORE THE SOCKET. `decide()` answers from the SAME policy
 *      the HTTP route applies (`server.authRequired` + `Auth.validateApiKey`
 *      over `x-api-key`). A missing, wrong or wrong-kind credential is
 *      `E_UPGRADE_UNAUTHORIZED` (401) or `E_UPGRADE_FORBIDDEN` (403), written
 *      on the raw socket before any `101` and before any byte of a stream.
 *   2. NO SURFACE, NO SOCKET. This tree ships no WebSocket/SSE upgrade route.
 *      The dashboard's live board is `/mcp/events` on the MCP door - a plain
 *      authenticated GET, not an upgrade. An AUTHORISED upgrade is therefore
 *      refused `E_UPGRADE_NO_SURFACE` (501) with the pointer to that route, so
 *      the door never hands out a connection nobody implemented.
 *   3. CAPS ARE THE SURFACE'S PRICE. Any future route that does accept an
 *      upgrade must wrap the socket in `guardStream()`: a message cap, a byte
 *      cap, a duration cap and an idle timeout, all enforced by destroying the
 *      socket and naming the limit that fired. `tests/upgrade-auth.test.js`
 *      U10 is the structural gate: an upgrade handler that does not consult
 *      this module fails the suite.
 *
 * WHAT THIS IS NOT: authentication at upgrade time cannot re-verify a
 * credential mid-stream. A revocation takes effect at the next connection, not
 * on a live one - the MCP door's event tap re-verifies a guest at each beat and
 * that is the only stream in this tree with a revocation rule. A future upgrade
 * route inherits this limit unless it re-checks per message.
 */

'use strict';

const errors = require('./error');

/** The per-connection caps. Module constants: a policy an operator can widen
 *  per install is a policy an operator can widen to zero. */
const DEFAULTS = Object.freeze({
    maxMessages: 1000,
    maxBytes: 1024 * 1024,        // 1 MiB over the whole connection
    maxDurationMs: 10 * 60 * 1000, // 10 minutes
    idleMs: 60 * 1000             // 60 s between messages
});

/** The 501 answer: this door has no streaming surface. */
const NO_SURFACE = Object.freeze({
    ok: false,
    status: 501,
    code: errors.CODES.E_UPGRADE_NO_SURFACE,
    reason: 'no_streaming_surface',
    message: 'No streaming surface on this door: a live board is GET /mcp/events '
        + 'on the MCP door (a plain authenticated request), not a protocol upgrade.'
});

/**
 * Normalise a cap set. A cap that is not a positive finite integer is an
 * operator error and refuses typed - never silently replaced with a default,
 * which is how a "tuned" ceiling becomes no ceiling.
 *
 * @param {object} [overrides]
 * @returns {{maxMessages:number, maxBytes:number, maxDurationMs:number, idleMs:number}}
 */
function limits(overrides = {}) {
    const out = Object.assign({}, DEFAULTS);
    for (const key of Object.keys(DEFAULTS)) {
        if (overrides[key] === undefined) continue;
        const n = Number(overrides[key]);
        if (!Number.isFinite(n) || n <= 0) {
            throw new errors.VantError('upgrade cap ' + key + ' must be a positive number', {
                code: errors.CODES.VAF_INPUT_INVALID,
                retryable: false,
                details: { cap: key }
            });
        }
        out[key] = n;
    }
    return out;
}

/**
 * Read the credential the ROUTE would read. The request path in
 * `lib/server.js` accepts `x-api-key` only (`_handleRequest`, the auth gate),
 * so this does too. A bearer-shaped credential is REPORTED, not accepted: it is
 * the wrong kind for this door, and accepting it here would make the upgrade
 * door's policy wider than the route's.
 *
 * @param {object} req - an http.IncomingMessage (or anything with `.headers`)
 * @returns {{kind:'api-key'|'token'|'none', value:string|null}}
 */
function credentialFrom(req) {
    const headers = (req && req.headers) || {};
    const key = headers['x-api-key'];
    if (typeof key === 'string' && key.trim()) return { kind: 'api-key', value: key.trim() };
    const auth = String(headers.authorization || '');
    const bearer = auth.replace(/^Bearer\s+/i, '').trim();
    const habitat = typeof headers['x-habitat-token'] === 'string' ? headers['x-habitat-token'].trim() : '';
    if (bearer || habitat) return { kind: 'token', value: bearer || habitat };
    return { kind: 'none', value: null };
}

/**
 * The one verdict for an upgrade request. Shaped like every other refusal in
 * this tree: `{ok:false, status, code, reason, message}`.
 *
 * @param {object} opts
 * @param {boolean} opts.authRequired - the door's own `server.authRequired`
 * @param {{kind:string, value:string|null}} opts.credential - from credentialFrom()
 * @param {function(string):boolean} opts.verify - x-api-key verdict (Auth.validateApiKey)
 * @returns {{ok:true}|{ok:false, status:number, code:string, reason:string, message:string}}
 */
function decide(opts = {}) {
    const authRequired = opts.authRequired === true;
    const credential = opts.credential || { kind: 'none', value: null };
    const verify = typeof opts.verify === 'function' ? opts.verify : null;

    if (!authRequired) return { ok: true };

    if (credential.kind === 'none') {
        return {
            ok: false,
            status: 401,
            code: errors.CODES.E_UPGRADE_UNAUTHORIZED,
            reason: 'no_credential',
            message: 'Unauthorized: this door requires an x-api-key for an upgrade request'
        };
    }
    if (credential.kind === 'token') {
        // A guest or habitat token is a credential the MCP door accepts and this
        // route does not. Saying so is the difference between "wrong scope" and
        // "a token we did not look at".
        return {
            ok: false,
            status: 403,
            code: errors.CODES.E_UPGRADE_FORBIDDEN,
            reason: 'credential_kind',
            message: 'Forbidden: this door authenticates with x-api-key; a bearer or habitat token is not accepted here'
        };
    }
    let valid = false;
    try {
        valid = verify ? verify(credential.value) === true : false;
    } catch (e) {
        valid = false; // a verifier that throws did not authenticate anything
    }
    if (!valid) {
        return {
            ok: false,
            status: 401,
            code: errors.CODES.E_UPGRADE_UNAUTHORIZED,
            reason: 'invalid_credential',
            message: 'Unauthorized: the presented x-api-key is not valid for this door'
        };
    }
    return { ok: true };
}

const REASONS = { 401: 'Unauthorized', 403: 'Forbidden', 404: 'Not Found', 501: 'Not Implemented' };

/**
 * Answer a refused upgrade on the RAW socket, then close it. Before any `101`,
 * before any stream byte. Header values are fixed strings and the body is built
 * from the verdict - a refusal never echoes what the caller sent.
 *
 * @param {import('net').Socket} socket
 * @param {object} verdict - a `{ok:false,...}` from decide(), or NO_SURFACE
 */
function refuse(socket, verdict) {
    const v = verdict && verdict.ok === false ? verdict : NO_SURFACE;
    const status = Number(v.status) || 403;
    const body = JSON.stringify({ error: v.message, code: v.code, reason: v.reason });
    const head = 'HTTP/1.1 ' + status + ' ' + (REASONS[status] || 'Refused') + '\r\n'
        + 'Content-Type: application/json\r\n'
        + 'Content-Length: ' + Buffer.byteLength(body) + '\r\n'
        + 'Cache-Control: no-store\r\n'
        + 'Connection: close\r\n'
        + '\r\n'
        + body;
    try {
        if (socket && socket.writable) socket.write(head);
    } catch (e) {
        /* the peer is already gone: the refusal simply has nowhere to go */
    }
    try {
        if (socket && typeof socket.destroy === 'function') socket.destroy();
    } catch (e) {
        /* same */
    }
    return v;
}

/**
 * The caps a live upgrade socket must carry. Returns a controller:
 * `note(bytes)` per inbound message, `stats()`, and `close(reason)`.
 *
 * Every limit destroys the socket and records the reason, so a connection can
 * never outlive its budget silently. Timers are unref'd: a guard must not be
 * the reason a process stays alive.
 *
 * @param {import('net').Socket} socket
 * @param {object} [overrides] - see limits()
 * @param {{onLimit?:function(string,object)}} [opts]
 */
function guardStream(socket, overrides, opts = {}) {
    const caps = limits(overrides);
    const state = {
        messages: 0,
        bytes: 0,
        startedAt: Date.now(),
        lastMessageAt: Date.now(),
        closed: false,
        reason: null
    };
    const onLimit = typeof opts.onLimit === 'function' ? opts.onLimit : null;

    const close = (reason) => {
        if (state.closed) return false;
        state.closed = true;
        state.reason = reason;
        clearInterval(idleTimer);
        clearTimeout(durationTimer);
        try { socket.destroy(); } catch (e) { /* already gone */ }
        if (onLimit) {
            try {
                onLimit(reason, { messages: state.messages, bytes: state.bytes, caps });
            } catch (e) {
                /* an observer's throw never keeps the socket open */
            }
        }
        return true;
    };

    // The idle check is a poll, not a per-message timer: a message arrives at an
    // arbitrary time, and a re-armed setTimeout per message is one timer per
    // packet on a busy stream.
    const tick = Math.max(10, Math.min(500, Math.floor(caps.idleMs / 4)));
    const idleTimer = setInterval(() => {
        if (!state.closed && Date.now() - state.lastMessageAt >= caps.idleMs) close('idle');
    }, tick);
    if (idleTimer.unref) idleTimer.unref();

    const durationTimer = setTimeout(() => {
        if (!state.closed) close('duration');
    }, caps.maxDurationMs);
    if (durationTimer.unref) durationTimer.unref();

    const note = (bytes) => {
        if (state.closed) return false;
        const n = Number(bytes);
        state.messages += 1;
        state.bytes += Number.isFinite(n) && n > 0 ? n : 0;
        state.lastMessageAt = Date.now();
        if (state.messages > caps.maxMessages) { close('messages'); return false; }
        if (state.bytes > caps.maxBytes) { close('bytes'); return false; }
        return true;
    };

    const stats = () => Object.assign({}, state, { caps });
    return { note, stats, close, caps };
}

module.exports = {
    DEFAULTS,
    NO_SURFACE,
    limits,
    credentialFrom,
    decide,
    refuse,
    guardStream
};
