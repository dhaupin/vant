/**
 * Vant Server Class
 * HTTP/HTTPS server wrapper with TLS support + security chain
 *
 * Security chain: VAF → Sandbox → QoS Rate-Limit → Auth → Escrow → Handler
 *
 * Full HTTP stack included:
 *   - Body parsing (JSON, form, text)
 *   - CORS handling
 *   - Security headers (helmet)
 *   - Middleware chain
 *   - Session management
 *   - WebSocket support
 *
 * Usage:
 *   const { Server } = require('./server');
 *   const server = new Server({ port: 3456 });
 *   await server.listen();
 *
 * TLS:
 *   const server = new Server({
 *     port: 3456,
 *     cert: '/path/to/cert.pem',
 *     key: '/path/to/key.pem'
 *   });
 *
 * Environment:
 *   VANT_SERVER_PORT    - Server port (default: 3456)
 *   VANT_SERVER_BIND   - Bind address (default: 127.0.0.1)
 *   VANT_SERVER_CERT   - TLS certificate path
 *   VANT_SERVER_KEY   - TLS key path
 *   VANT_SERVER_INSECURE - Allow HTTP (default: false)
 *   VANT_SERVER_AUTH_REQUIRED - Require auth (default: false)
 */

const http = require('http');
const { numOr } = require('./num');
// (vant#617) ONE size-cap policy: the door's ceiling is `limits.capOf(...)`,
// never a literal of its own, so two doors cannot drift apart.
const limits = require('./limits');
// (T1270-VANT-M4Q2Z) The two surfaces this door used to leave to the runtime:
// the request header block (Node's 16 KiB default, which a `--max-http-header-size`
// flag raises for the whole process) and the serialized answer. Both are read
// from the policy, so the bound is vant's even when the runtime is loosened.
const HEADER_BLOCK_LIMIT = limits.capOf('rest.headers').bytes;

/**
 * The size of the request line plus header block, in bytes - what Node's own
 * `--max-http-header-size` counts. Measured from `rawHeaders` (the pairs as
 * sent, before folding) plus the "CRLF: " framing, because a header value is
 * attacker-controlled text and its LENGTH is the whole question.
 *
 * @param {import('http').IncomingMessage} req
 * @returns {number}
 */
function _headerBlockSize(req) {
    const raw = Array.isArray(req.rawHeaders) ? req.rawHeaders : [];
    let size = Buffer.byteLength(String(req.method || 'GET')) + 1
        + Buffer.byteLength(String(req.url || '/')) + 1;
    for (const part of raw) size += Buffer.byteLength(String(part)) + 2;
    return size;
}

/**
 * Drain an unread request body on a refusal path.
 *
 * A refusal must not depend on a method the request object may not carry: an
 * in-process shim (the crashtest `rest-request` arm, an adapter) hands the
 * chain a plain object with no `resume`, and an unguarded `req.resume()` turned
 * a correct 431 into a raw TypeError - the door answered nothing and the caller
 * saw a 500. Draining is hygiene (it frees the socket), never the verdict, so a
 * request without it is refused exactly the same way.
 *
 * @param {import('http').IncomingMessage} req
 */
function _drainRequest(req) {
    try {
        if (req && typeof req.resume === 'function') req.resume();
    } catch (e) { /* a drain that fails never changes the answer */ }
}

/**
 * Serialize an answer and enforce the response cap BEFORE anything is written.
 *
 * The door used to `JSON.stringify(result)` straight into `res.end`, so a
 * handler that serialized a whole brain wrote an unbounded body to the socket -
 * the caller could not tell a truncated answer from a complete one, and the
 * memory cost landed on the pod. A refusal here is the honest answer: the
 * payload is not sent at all, and the code names the surface and the cap.
 *
 * @param {*} payload
 * @param {string} requestId
 * @returns {string} the serialized body, at or under the cap
 */
function _serializeAnswer(payload, requestId) {
    const text = JSON.stringify(payload);
    limits.enforce('rest.response', String(text).length, { requestId });
    return text;
}
const https = require('https');
const fs = require('fs');
const path = require('path');
const Encrypt = require('./encrypt');
const config = require('./config');
// (#902) the door's credential reader + the named public paths. Shared with
// every other transport face so the doors cannot disagree about what counts as
// a credential or which paths answer without one.
const doorAuth = require('./door-auth');
const network = require('./network');
const VANT_VERSION = require('./version');
const vaf = require('./vaf');
const { QoS } = require('./qos');
const { Escrow, secondsUntilDailyReset } = require('./escrow');
const { Auth } = require('./auth');
const audit = require('./audit');
const errors = require('./error');
// (vant#664, the pod half) ONE grammar for an outbound header, shared with
// `lib/network.js`. The pod's own response headers were graded by Node per
// request - a raw `ERR_INVALID_CHAR` out of the middleware chain, which the
// door's catch reads as a 5xx fault.
const headerValue = require('./header-value');
// (vant#665) an upgrade request never enters `_handleRequest`, so it had no
// credential check at all. One policy module answers for it.
const upgradePolicy = require('./upgrade-policy');
let _event = null;
function _getEvent() {
    if (!_event) {
        try { _event = require('./event'); } catch (e) {}
    }
    return _event;
}
function _emit(event, data) {
    const ev = _getEvent();
    if (ev && ev.emit) {
        ev.emit(event, data);
    }
}
// Lazy-load sandbox to avoid circular dep
let _sandbox = null;
function _getSandbox() {
    if (!_sandbox) {
        try {
            const sb = require('./sandbox');
            _sandbox = sb.defaultSandbox || sb;  // Use instance, not module
        } catch (e) {}
    }
    return _sandbox;
}

// Sockets already carrying the dead-peer 'error' shield (see _handleRequest)
const _shieldedSockets = new WeakSet();

// Gate helpers
// (pass 127) The old _checkNetwork() gate on listen() made `vant server`
// refuse to bind on EVERY default install (sandbox network cap is deny by
// default) while lib/mcp.js bound freely - inconsistent, and it violated
// the PRD's own capability semantics: labs/prd-security.md scopes
// canNetwork to OUTBOUND HTTP/git. Binding a local listener is not
// outbound access. Inbound surface security stays: TLS enforcement,
// --auth/mcp.requireKey, rate limiting, escrow cost caps, body limits.
function _checkRead() {
    const sb = _getSandbox();
    if (!sb || !sb.canRead()) {
        throw new errors.VantError('Read permission required', { code: errors.CODES.STORAGE_READ_DENIED, retryable: false });
    }
}

function _checkWrite() {
    const sb = _getSandbox();
    if (!sb || !sb.canWrite()) {
        throw new errors.VantError('Write permission required', { code: errors.CODES.STORAGE_WRITE_DENIED, retryable: false });
    }
}

// ==================== RESPONSE HEADERS (vant#664) ====================
//
// THE GAP. `lib/header-value.js` closed the CALLER half: a header map handed to
// `network.fetch` is graded before the socket opens. The pod's own answers were
// not graded anywhere - every `res.setHeader` / `res.writeHead` handed its name
// and value straight to Node, which refused a CR/LF/NUL with a raw
// `ERR_INVALID_CHAR`. That refusal is typed nowhere: the door's catch reads it
// as a 500 fault, so an operator could not tell a malformed header from a real
// break, and nothing said which header or which option produced it.
//
// THE RULE, at two points:
//   1. BOOT. Every response header this server is CONFIGURED with (the
//      security map, the CORS allowlist that is echoed as
//      `Access-Control-Allow-Origin`) is graded in the constructor. A bad
//      option refuses the server before it binds a port, typed
//      `E_HEADER_INVALID` with `details.where` naming the option.
//   2. THE SET POINT. `_guardResponseHeaders(res)` wraps `setHeader` and
//      `writeHead` at the door's mouth, so a route or middleware that builds a
//      header from request input is also graded, before the response is
//      committed. A refusal is the same typed error; the header never reaches
//      Node, so there is no second line to split.
//
// A header set AFTER the body started is not graded: `res.headersSent` means
// Node refuses it anyway (`ERR_HTTP_HEADERS_SENT`) and no byte of it can be
// emitted - there is nothing left to split.

/** Grade one response header. Refuses typed; never echoes the value. */
function _assertResponseHeader(name, value, where) {
    try {
        headerValue.assertHeaderName(name);
        const list = Array.isArray(value) ? value : [value];
        for (const item of list) {
            if (item === undefined || item === null) continue;
            headerValue.assertHeaderValue(name, item);
        }
    } catch (e) {
        if (e && e.details) e.details.where = where || 'response';
        throw e;
    }
    return value;
}

/** Grade a header map (`setHeader`'s object form, or `writeHead`'s). */
function _assertResponseHeaderMap(headers, where) {
    if (headers === undefined || headers === null || typeof headers !== 'object') return headers;
    // `writeHead(status, [['name','value']])` is legal too: grade each pair.
    if (Array.isArray(headers)) {
        for (const pair of headers) {
            if (Array.isArray(pair)) _assertResponseHeader(pair[0], pair[1], where);
        }
        return headers;
    }
    for (const key of Object.keys(headers)) _assertResponseHeader(key, headers[key], where);
    return headers;
}

/**
 * Wrap a response so EVERY header is graded at the point it is set.
 * Idempotent: a keep-alive socket re-enters `_handleRequest` with a new
 * response, and a double wrap would grade twice for no gain.
 */
function _guardResponseHeaders(res) {
    if (!res || res.__vantHeaderGuard) return res;
    try { Object.defineProperty(res, '__vantHeaderGuard', { value: true, configurable: true }); }
    catch (e) { /* a frozen response still gets graded below */ }
    const rawSet = res.setHeader;
    const rawWrite = res.writeHead;
    res.setHeader = function (name, value) {
        if (!res.headersSent) _assertResponseHeader(name, value, 'response');
        return rawSet.call(res, name, value);
    };
    res.writeHead = function (status, reason, headers) {
        const map = (typeof reason === 'string') ? headers : reason;
        if (!res.headersSent) _assertResponseHeaderMap(map, 'response');
        return rawWrite.apply(res, arguments);
    };
    return res;
}

// (vant#666) A CREDENTIAL IN A URL IS A LEAK, NOT A CONVENIENCE.
//
// This door already authenticated from the `x-api-key` header only. The leak it
// still had was upstream of auth: the request URL (query string included) went
// straight into the `server:request` event, and any URL credential a caller
// appended was therefore copied into the event stream, a log, and anything
// consuming either. A URL also travels further than a header: a browser sends
// it in `Referer` to the next origin, and every proxy on the path keeps it.
//
// Two changes, one law: no query VALUE is logged (only the path and the query
// KEY names), and a request that carries a credential-shaped query parameter is
// refused before it is routed. The refusal names the parameter NAMES, never a
// value, so the secret cannot be echoed back in the error body either.
//
// The vocabulary and the log rule live in `lib/url-credential.js` because the
// MCP door asks the same module: one list, one message, no drift between the
// doors. It is deliberately the credential vocabulary, not a bare match on any
// parameter, so `?p=` (a property) and `?beat=` (a stream beat) still work.
const urlCredential = require('./url-credential');
const _urlCredentialNames = urlCredential.names;
const _logSafeUrl = urlCredential.logSafe;

// Built-in paths answer the exact methods documented in
// docs/reference/rest-api.md; a known path with the wrong verb gets 405 with
// an Allow header instead of a misleading 404 or a false 200.
const BUILTIN_ALLOW = Object.freeze({
    '/health': Object.freeze(['GET', 'HEAD']),
    '/tools': Object.freeze(['GET']),
    '/call': Object.freeze(['POST']),
    '/mcp': Object.freeze(['GET', 'HEAD']),
    '/islands': Object.freeze(['GET', 'HEAD']),
    '/brain': Object.freeze(['GET', 'HEAD'])
});

/**
 * BodyParser - Parse request body (JSON, form, text)
 */
class BodyParser {
    constructor(options = {}) {
        this.options = {
            limit: options.limit || '1mb',
            encoding: options.encoding || 'utf8'
        };
    }

    async parse(ctx) {
        const body = ctx.body || '';
        const contentType = ctx.headers['content-type'] || '';

        if (contentType.includes('application/json')) {
            try {
                return JSON.parse(body);
            } catch (e) {
                console.warn("[server] JSON parse failed:", e.message);
                return null;
            }
        }

        // Form parsing
        if (contentType.includes('application/x-www-form-urlencoded')) {
            const params = new URLSearchParams(body);
            return Object.fromEntries(params);
        }

        return body;
    }
}

/**
 * CORS - Cross-origin resource sharing
 */class CORS {
        constructor(options = {}) {
            this.options = {
                origin: options.origin || '*',   // '*' or string/array allowlist
                methods: options.methods || ['GET', 'POST', 'PUT', 'DELETE', 'OPTIONS'],
                headers: options.headers || ['Content-Type', 'Authorization'],
                // (pass 251, issue #203) credentials default FALSE. The old
                // default (any non-false => true) paired with origin-reflection
                // meant "lock the door down" was actually "any Origin reads
                // credentialed responses". Opt-in only, and never emitted
                // together with the '*' wildcard (browsers reject the combo —
                // we refuse to pretend it means something).
                credentials: options.credentials === true,
                maxAge: options.maxAge ?? 86400
            };
        }

        // Origin comparisons: scheme/host are case-insensitive, trailing
        // slashes are noise. Fail-closed normalization.
        static _normalizeOrigin(o) {
            return String(o || '').trim().replace(/\/+$/, '').toLowerCase();
        }

        handle(ctx) {
            const reqOrigin = ctx.headers.origin || '';
            let allow;
            if (this.options.origin === '*' && !this.options.credentials) {
                allow = '*';   // honest wildcard: no credentials attached
            } else if (this.options.origin === '*') {
                allow = null;  // '*' + credentials is not a real posture
            } else {
                // (pass 251, issue #203) STRICT allowlist match — the caller's
                // Origin is echoed only when it EXACTLY equals one configured
                // entry. Reflection of arbitrary origins was the PoC hole:
                // ACAO:<attacker> + Allow-Credentials:true.
                const list = Array.isArray(this.options.origin) ? this.options.origin : [this.options.origin];
                const matched = list.some((entry) => CORS._normalizeOrigin(entry) === CORS._normalizeOrigin(reqOrigin));
                allow = matched ? reqOrigin : null;   // fail-closed: no ACAO at all
            }
            if (allow) {
                ctx.setHeader('Access-Control-Allow-Origin', allow);
                ctx.setHeader('Access-Control-Allow-Methods', this.options.methods.join(', '));
                ctx.setHeader('Access-Control-Allow-Headers', this.options.headers.join(', '));
                ctx.setHeader('Access-Control-Max-Age', this.options.maxAge);
                if (this.options.credentials) ctx.setHeader('Access-Control-Allow-Credentials', 'true');
            }
        }
    }

/**
 * Helmet - Security headers
 */
class Helmet {
    constructor(options = {}) {
        this.options = {
            contentSecurityPolicy: options.contentSecurityPolicy !== false,
            strictTransportSecurity: options.strictTransportSecurity !== false,
            xContentTypeOptions: options.xContentTypeOptions !== false,
            xFrameOptions: options.xFrameOptions || 'DENY',
            referrerPolicy: options.referrerPolicy || 'no-referrer'
        };
    }

    apply(ctx) {
        if (this.options.contentSecurityPolicy) {
            ctx.setHeader('Content-Security-Policy', "default-src 'self'");
        }
        if (this.options.strictTransportSecurity) {
            ctx.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
        }
        if (this.options.xContentTypeOptions) {
            ctx.setHeader('X-Content-Type-Options', 'nosniff');
        }
        if (this.options.xFrameOptions) {
            ctx.setHeader('X-Frame-Options', this.options.xFrameOptions);
        }
        if (this.options.referrerPolicy) {
            ctx.setHeader('Referrer-Policy', this.options.referrerPolicy);
        }
    }
}

/**
 * MiddlewareStack - Chain middleware handlers
 */
class MiddlewareStack {
    constructor() {
        this._stack = [];
    }

    use(fn) {
        this._stack.push(fn);
        return this;
    }

    async execute(ctx, handler) {
        let index = 0;
        const next = async () => {
            if (index >= this._stack.length) return handler(ctx);
            return this._stack[index++](ctx, next);
        };
        return next();
    }
}

/**
 * Session - Request context with ID
 */
class Session {
    constructor(options = {}) {
        this.options = { ...options };
        this._startTime = Date.now();
    }

    create(ctx) {
        ctx.sessionId = ctx.sessionId || this._generateId();
        ctx.createdAt = Date.now();
        return ctx;
    }

    _generateId() {
        // Use crypto for secure random - Math.random() is PREDICTABLE
        const crypto = require('crypto');
        return 'sess_' + crypto.randomBytes(16).toString('hex') + Date.now().toString(36);
    }
}

/**
 * SessionStore - Session storage
 */
class SessionStore {
    constructor(options = {}) {
        // (T1022) `ttl: 0` expires a session at once (the strictest posture).
        this.options = { ttl: options.ttl ?? 3600000 };
        this._sessions = new Map();
    }

    create(data = {}) {
        const crypto = require('crypto');
        const id = 'sess_' + crypto.randomBytes(16).toString('hex');
        this._sessions.set(id, { data, createdAt: Date.now(), lastAccessedAt: Date.now() });
        return id;
    }

    get(id) {
        const sess = this._sessions.get(id);
        if (sess) {
            sess.lastAccessedAt = Date.now();
        }
        return sess;
    }

    destroy(id) {
        this._sessions.delete(id);
    }

    cleanup() {
        const now = Date.now();
        for (const [id, sess] of this._sessions) {
            // `>=`: a ttl of 0 expires the session at once, and `>` left it
            // alive for the rest of the millisecond (T1022).
            if (now - sess.lastAccessedAt >= this.options.ttl) {
                this._sessions.delete(id);
            }
        }
    }
}

class Server {
    constructor(options = {}) {
                    // Port + bind from options or env
        this.options = {
            // (issue #459) Which door this instance IS. `vant server` is the
            // bare face; lib/api.js's startREST/startMCP arm the SAME class
            // with face 'api'/'mcp', so /health can say where a client
            // landed instead of leaving two payload shapes behind one name.
            face: options.face || 'server',
            // An explicit 0 (ephemeral port) is a value, not an absence: the
            // falsy-|| chain bound the configured 3456 instead (the MCP door
            // fixed the same chain in pass 86).
            port: (options.port !== undefined && options.port !== null) ? options.port : (config.serverPort() || 3456),
            host: options.host || config.serverBind() || '127.0.0.1',
            // TLS options
            cert: options.cert || config.serverCert() || null,
            key: options.key || config.serverKey() || null,
            // Allow HTTP fallback for development (from config.server)
            allowInsecure: options.allowInsecure || config.get('server.insecure') || false,
            // Security options (from config.server)
            // (#902) This flag is THIS DOOR's own tightening (`vant server
            // --auth`). The process-wide posture (`mcp.requireKey` /
            // `server.authRequired`) is added by `_credentialRequired()`, so a
            // door can tighten the posture and can never loosen it.
            authRequired: options.authRequired === true,
            // (R12) Cross-origin browser access is opt-in. The old hardcoded
            // `Access-Control-Allow-Origin: *` let any page on the machine
            // read (and POST) this door; see _allowedCorsOrigin.
            corsOrigins: Array.isArray(options.corsOrigins) ? options.corsOrigins : config.serverCorsOrigins(),
            // Escrow per-request cost limit
            maxRequestCost: numOr(options.maxRequestCost, 100),
            // Request limits (security)
            // (vant#617) The policy's cap is the ceiling. An explicit option
            // may only TIGHTEN it: a caller that could raise its own door's
            // limit would be picking the weakest door, which is the defect
            // this policy exists to close.
            requestLimit: (() => {
                const policy = limits.capOf('rest.body');
                // A renamed/removed policy row fails CLOSED: cap 0 refuses every
                // body (a 413, not a silent unbounded door) and the census pin
                // names the drift on the next run.
                const cap = policy ? policy.bytes : 0;
                return Math.min(numOr(options.requestLimit, cap), cap);
            })(),
            requestTimeout: options.requestTimeout ?? 30000,  // 30s timeout
        };
        this._server = null;
        this._router = null;
        this._startTime = null;

        // Initialize security chain (QoS includes rate-limit + circuit-breaker + bulkhead)
        this._qos = new QoS();
        this._auth = new Auth();
        // The door's request budget is per-process: admitted writes now charge
        // it with recordSpend(), so persisting it would write the shared brain
        // escrow ledger on every POST and let one door exhaust another.
        this._escrow = new Escrow({ maxCost: this.options.maxRequestCost, persistBudgets: false });
        this._events = {};

        // (vant#664) GRADED AT BOOT, NOT PER REQUEST. A configured header that
        // cannot be an HTTP header line is an operator error with a blast
        // radius: Node refused it on EVERY answer as a raw TypeError, so the
        // pod served 500s with no row naming the header or the option. Refuse
        // here, once, before a port is bound.
        // Security headers
        this._securityHeaders = {
            'Content-Security-Policy': "default-src 'self'",
            'X-Content-Type-Options': 'nosniff',
            'X-Frame-Options': 'DENY',
            'X-XSS-Protection': '1; mode=block',
            'Strict-Transport-Security': 'max-age=31536000; includeSubDomains',
            'Referrer-Policy': 'strict-origin-when-cross-origin',
        };
        _assertResponseHeaderMap(this._securityHeaders, 'server.securityHeaders');
        // The CORS allowlist entries are emitted VERBATIM as
        // `Access-Control-Allow-Origin` for a matching caller, so they are
        // response header values and are graded as such.
        for (const origin of (this.options.corsOrigins || [])) {
            _assertResponseHeader('Access-Control-Allow-Origin', origin, 'server.corsOrigins');
        }
    }

    /**
     * Listen for events
     */
    on(event, fn) {
        this._events[event] = this._events[event] || [];
        this._events[event].push(fn);
    }

    /**
     * Emit event
     */
    _emit(event, data) {
        const handlers = this._events[event] || [];
        handlers.forEach(fn => fn(data));
    }

    /**
     * Set router
     */
    use(router) {
        this._router = router;
        return this;
    }

    /**
     * Get server address
     */
    address() {
        if (!this._server) return null;
        const addr = this._server.address();
        return { host: addr.address, port: addr.port };
    }

    /**
     * Check if TLS certificates are available
     */
    /**
     * (issue #452) Deep health with a hard budget: a probe that hangs is
     * worse than a probe that says "timeout", so the report races a timer.
     */
    async _deepHealth(budgetMs = 3000) {
        let timer;
        // (wave-2 health doors) A budget miss or a thrown report is a FAILED
        // VERDICT, not a bare `{ok:false}`: every other door answers from
        // lib/health-verdict, and a consumer reading `status`/`exitCode` here
        // must get the same vocabulary instead of guessing from `ok`.
        const failure = (error) => ({
            ok: false,
            status: 'fail',
            exitCode: 1,
            checks: [{ id: 'deep-health', status: 'fail', detail: error }],
            error
        });
        try {
            const healthReport = require('./health-report');
            return await Promise.race([
                healthReport.collect(),
                new Promise((resolve) => {
                    timer = setTimeout(() => resolve(Object.assign(failure('timeout'), { budgetMs })), budgetMs);
                })
            ]);
        } catch (e) {
            return failure(e.message);
        } finally {
            clearTimeout(timer);
        }
    }

    hasTls() {
        _checkRead();
        const { cert, key } = this.options;
        return cert && key && fs.existsSync(cert) && fs.existsSync(key);
    }

    /**
     * Get server info
     */
    getInfo() {
        return {
            port: this.options.port,
            host: this.options.host,
            tls: this.hasTls(),
            running: !!this._server,
            uptime: this._startTime ? Date.now() - this._startTime : 0
        };
    }

    /**
     * Start server with TLS or HTTP fallback
     */
    listen(port, host) {
        // (pass 127) Bind is no longer gated on sandbox canNetwork - that
        // cap governs OUTBOUND traffic (PRD), and gating the bind made the
        // REST server unstartable on default installs (MCP never had the
        // gate). Security happens per-REQUEST below.
        _checkRead();
        const p = (port !== undefined && port !== null) ? port : this.options.port;
        const h = host || this.options.host;

        // Determine protocol
        const useHttps = this.hasTls();
        const protocol = useHttps ? 'https' : 'http';

        // (pass 127) One coherent TLS rule, here where port+host are fully
        // resolved. Plaintext HTTP on a LOOPBACK bind is safe and is the
        // default posture (MCP parity - lib/mcp.js always allowed it).
        // Widening the bind without TLS is refused: that is how plaintext
        // leaks onto a network. Operators opt in explicitly via --insecure /
        // VANT_SERVER_INSECURE=1 (allowInsecure) if they really want it.
        // The old rule (TLS always required) made `vant server` refuse to
        // start on every default install.
        const isLoopback = (h === '127.0.0.1' || h === 'localhost' || h === '::1');

        // Create server
        let server;
        if (useHttps) {
            const cert = fs.readFileSync(this.options.cert);
            const key = fs.readFileSync(this.options.key);
            server = https.createServer({ cert, key }, this._handleRequest.bind(this));
        } else if (isLoopback || this.options.allowInsecure) {
            server = http.createServer(this._handleRequest.bind(this));
            if (!isLoopback) {
                audit.info('[Server] WARNING: plaintext HTTP bound to non-loopback address ' + h + '. Set VANT_SERVER_CERT/VANT_SERVER_KEY for TLS.');
            }
        } else {
            // Non-loopback bind, no TLS, no explicit opt-in
            throw new errors.VantError('TLS not configured: plaintext HTTP is only allowed on a loopback bind (127.0.0.1). Provide --cert/--key (or VANT_SERVER_CERT/VANT_SERVER_KEY), or pass --insecure to accept the risk explicitly.', { code: errors.CODES.CONFIG_MISSING });
        }

        this._server = server;

        // (vant#665) THE UPGRADE DOOR IS PART OF THE DOOR. `Connection: Upgrade`
        // never reaches `_handleRequest`, so nothing in the security chain ran
        // for it - the old behaviour was Node's default (no listener = destroy),
        // which is fail-closed by accident and typed nowhere. The policy
        // authenticates on the raw socket with the ROUTE's own rule and refuses
        // before a byte of stream, so a future streaming route cannot inherit
        // the hole.
        server.on('upgrade', (req, socket) => this._handleUpgrade(req, socket));

        // (r/2, prd-relay.md §2 - pass 236) THE RELAY MOVED OUT of this
        // server: the owner ruled the lib/relay module was a rogue parallel
        // system; the relay face now composes the WEBHOOK transport
        // (HMAC-gated POST /relay via lib/webhooks.js) + the api face
        // (lib/api.js relay). Mounted from the boot (vant.startFull), not
        // here — the REST listener serves exactly what it served before.

        return new Promise((resolve, reject) => {
            // A bind failure (EADDRINUSE, EACCES) had no listener: it threw
            // as an uncaughtException, the promise never settled, and the
            // Server's own 'error' subscribers (bin/server.js) never heard
            // it. Route it to both instead.
            server.once('error', (err) => {
                if (this._server === server && !server.listening) this._server = null;
                try { this._emit('error', err); } catch (e) { /* a subscriber's throw never masks the bind error */ }
                reject(err);
            });
            this._server.listen(p, h, () => {
                this._startTime = Date.now();
                const addr = { host: h, port: this._server.address().port };
                audit.info(`[Server] ${protocol.toUpperCase()} listening on ${h}:${addr.port}`);
                // (Battery item 4, #189 door sweep) The server prints its auth
                // posture truthfully on startup — the same line every key door
                // prints, derived from the R1 resolver itself.
                try { audit.info(config.authPosture().line); } catch (e) { /* posture never blocks listen */ }
                if (!useHttps) {
                    audit.info('[Warning] HTTP only. Use TLS certificates for production.');
                }
                this._emit('listening', addr);
                _emit('server:start', { addr, protocol });
                resolve(this);
            });
        });
    }

    /**
     * (#902) THE ONE ANSWER to "does this door require a credential?".
     *
     * The door's own flag can only TIGHTEN the process posture; the posture
     * (`config.transportAuthPosture()`) is re-read per call, so a knob set
     * after construction is honoured and no door can be built that quietly
     * ignores the operator's tool-surface posture.
     *
     * @returns {boolean}
     */
    _credentialRequired() {
        return this.options.authRequired === true || config.transportAuthPosture().required;
    }

    /**
     * (vant#665) An upgrade request: the same credential rule as the route,
     * answered on the raw socket. No streaming surface ships here, so an
     * AUTHORISED upgrade is refused `E_UPGRADE_NO_SURFACE` and pointed at the
     * MCP door's `/mcp/events` tap - the door never hands out a connection that
     * nothing implements.
     */
    _handleUpgrade(req, socket) {
        try {
            if (socket && typeof socket.on === 'function') {
                socket.on('error', () => { /* a dead peer before the verdict: nothing to answer */ });
            }
            const remote = req.socket && req.socket.remoteAddress;
            // (#902) the SAME posture as the route: an unauthenticated upgrade
            // must be refused as unauthenticated, not told which surface exists.
            const authRequired = this._credentialRequired();
            const credential = upgradePolicy.credentialFrom(req);
            const refuseLocked = (until) => {
                const wait = Math.max(1, Math.ceil(((until || Date.now()) - Date.now()) / 1000));
                const message = 'Too many failed authentication attempts from this address - try again in ' + wait
                    + 's (operator: vant vaf unblock ' + String(remote || 'unknown') + ')';
                const body = JSON.stringify({ error: message, code: 'BLOCKED_IP', reason: 'ip_blocked', retryAfterSeconds: wait });
                const head = 'HTTP/1.1 403 Forbidden\r\n'
                    + 'Content-Type: application/json\r\n'
                    + 'Content-Length: ' + Buffer.byteLength(body) + '\r\n'
                    + 'Retry-After: ' + String(wait) + '\r\n'
                    + 'Cache-Control: no-store\r\n'
                    + 'Connection: close\r\n\r\n' + body;
                if (socket && socket.writable) socket.write(head);
                if (socket && typeof socket.destroy === 'function') socket.destroy();
                _emit('server:upgrade-refused', {
                    status: 403,
                    code: 'BLOCKED_IP',
                    reason: 'ip_blocked',
                    credential: credential.kind
                });
                audit.warn('[Server] upgrade refused (BLOCKED_IP): ip_blocked');
            };
            // The upgrade door shares the route's credential rule AND its
            // brute-force ledger: a blocked address is refused before the
            // compare, and a refusal counts on the same persisted store.
            if (authRequired && remote) {
                const blocked = vaf.isBlocked(remote);
                if (blocked.blocked) {
                    refuseLocked(blocked.until);
                    return;
                }
            }
            let attempt = null;
            const verdict = upgradePolicy.decide({
                authRequired,
                credential,
                verify: (key) => {
                    attempt = this._auth.validateAttempt(key, remote);
                    return attempt.valid === true;
                }
            });
            if (attempt && attempt.reason === 'ip_blocked') {
                refuseLocked(attempt.until);
                return;
            }
            if (!verdict.ok) {
                upgradePolicy.refuse(socket, verdict);
                _emit('server:upgrade-refused', {
                    status: verdict.status,
                    code: verdict.code,
                    reason: verdict.reason,
                    credential: credential.kind
                });
                audit.warn('[Server] upgrade refused (' + verdict.code + '): ' + verdict.reason);
                return;
            }
            // Authorised, and still no socket: nothing in this tree serves an
            // upgrade. The refusal names the surface that does stream.
            upgradePolicy.refuse(socket, upgradePolicy.NO_SURFACE);
            _emit('server:upgrade-refused', {
                status: upgradePolicy.NO_SURFACE.status,
                code: upgradePolicy.NO_SURFACE.code,
                reason: upgradePolicy.NO_SURFACE.reason,
                credential: credential.kind
            });
        } catch (e) {
            // A refusal that could not be written is still a refusal: close.
            try { if (socket && typeof socket.destroy === 'function') socket.destroy(); } catch (e2) { /* already gone */ }
        }
    }

    /**
     * The one CORS verdict: echo the caller's Origin only when it is in the
     * configured allowlist. Fail-closed — an unset list allows no origin.
     * Normalization is the CORS class's own (case, trailing slashes).
     */
    _allowedCorsOrigin(origin) {
        const list = Array.isArray(this.options.corsOrigins) ? this.options.corsOrigins : [];
        if (!origin || !list.length) return null;
        const norm = (o) => String(o || '').trim().replace(/\/+$/, '').toLowerCase();
        return list.some((entry) => norm(entry) === norm(origin)) ? String(origin) : null;
    }

    /**
     * Handle request with security chain
     * Chain: VAF → Rate-Limit → Auth → Escrow → Handler
     */
    async _handleRequest(req, res) {
        // (live-walk fix) THE DEAD-PEER SHIELD. Probing the door with a 64MB
        // body and hanging up as the 413 came back killed the process with
        // '[FATAL] Uncaught Exception: write ECONNRESET' — every answer path
        // below is a bare res.end, and NOTHING listened on the failed
        // socket, so the peer's mid-write death escaped as a process-level
        // uncaughtException. Shield request, response, and socket once, at
        // the door's mouth — this covers every res.end in this file (413,
        // 408, 400, 410, 404, 2xx and the router wrappers) without touching
        // any refusal. A dead peer becomes a silent cleanup instead of a
        // door-wide crash.
        // (vant#664) EVERY HEADER THIS RESPONSE WILL CARRY IS GRADED, and this
        // is the only insertion point that covers all of them: the security
        // map below, the CORS echo, the rate-limit pair, `Retry-After`, the
        // route wrapper a handler writes through, and every refusal the catch
        // writes. Installed before the first `setHeader`; a refusal here is
        // still before the response is committed, so the catch answers it.
        _guardResponseHeaders(res);
        const _shieldError = () => { /* dead peer: the answer just goes nowhere */ };
        // A keep-alive socket serves many requests: shield it ONCE, not per
        // request (one listener per request piled up on the socket forever).
        if (req.socket && typeof req.socket.on === 'function' && !_shieldedSockets.has(req.socket)) {
            req.socket.on('error', _shieldError);
            _shieldedSockets.add(req.socket);
        }
        if (typeof req.on === 'function') req.on('error', _shieldError);
        if (typeof res.on === 'function' && typeof res.listenerCount === 'function' && res.listenerCount('error') === 0) res.on('error', _shieldError);

        // (round 21) THE SECURITY HEADERS WERE NEVER SENT. `this._securityHeaders`
        // was built in the constructor and read by nothing on the request path:
        // a live GET /health carried only x-request-id, the rate-limit pair and
        // content-type — no CSP, nosniff, frame, HSTS or referrer. Apply the map
        // at the door's mouth, BEFORE CORS and before the OPTIONS 204, so every
        // answer below (preflight, 503 offline, 413, 408, 404, tool results and
        // the router wrappers) inherits it and no route has to remember.
        for (const [header, headerValue] of Object.entries(this._securityHeaders)) {
            res.setHeader(header, headerValue);
        }

        // (crashtest #214) A POST answer is never cache-replayable. Set the
        // write-honesty headers at the door's mouth, before routing and
        // before a handler can answer for itself: a matched route handler
        // that calls res.json()/res.writeHead() used to skip the block below
        // (it sits after the `res.headersSent` guard), so every
        // handler-answered POST went out cacheable. A handler may still
        // override explicitly with its own setHeader/writeHead headers.
        if (req.method === 'POST') {
            res.setHeader('Cache-Control', 'no-store');
            res.setHeader('Pragma', 'no-cache');
        }

        // (R12) CORS IS AN ALLOWLIST, NEVER A BLANKET WILDCARD HERE.
        // The CORS class above has carried the strict engine (wildcard only
        // without credentials, else exact-origin match, else no header) since
        // pass 251, and tests/server.test.js pins all three of its postures —
        // but this request path never consulted it: it hardcoded `*` on EVERY
        // answer, including POST /call, which runs any registered tool (the
        // catalog is `vant tools list`; never hard-code its size here).
        // Measured: a page sending `Origin: https://evil.example` got
        // ACAO:* and a 200 from a real tool call, so any site the operator
        // visited could drive the local pod (authRequired defaults false) and
        // read the answers. The rule is the webhook intake's (R4-7): an
        // origin is echoed only when it is explicitly configured
        // (VANT_SERVER_CORS_ORIGINS / server.corsOrigins); the empty default
        // sets no ACAO, so a browser refuses both the read and the write.
        const corsOrigin = this._allowedCorsOrigin(req.headers.origin);
        if (corsOrigin) {
            res.setHeader('Access-Control-Allow-Origin', corsOrigin);
            res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
            res.setHeader('Access-Control-Allow-Headers', 'Content-Type, X-API-Key');
            // (round 122) the wait and the correlation id are headers, so a
            // cross-origin page can read them only when they are exposed.
            res.setHeader('Access-Control-Expose-Headers', 'Retry-After, X-Request-Id, X-RateLimit-Limit, X-RateLimit-Remaining');
            res.setHeader('Vary', 'Origin');
        }

        if (req.method === 'OPTIONS') {
            res.writeHead(204);
            res.end();
            return;
        }


        // Generate request ID early
        const requestId = Encrypt.generateId();
        // pass 78: clientIp was computed BELOW this emit - every request
        // threw ReferenceError (TDZ: cannot access before initialization)
        // before routing. Live-repro'd; moved the computation up.
        const clientIp = req.ip || req.socket?.remoteAddress || req.connection?.remoteAddress || 'unknown';
        // (vant#666) The event used to carry req.url whole, so any query value -
        // including a credential one - landed in the event stream and its logs.
        // Path plus query KEY names only; the values never leave this function.
        const safeUrl = _logSafeUrl(req.url);
        _emit('server:request', { requestId, method: req.method, url: safeUrl.url, queryKeys: safeUrl.queryKeys, clientIp });

        // (T1270-VANT-M4Q2Z) THE HEADER BLOCK IS A PAYLOAD. This door used to
        // leave the request-line + header size entirely to Node's
        // `--max-http-header-size` default, which is a PROCESS flag: one
        // `--max-http-header-size=1m` on the command line raised the bound for
        // every route, and nothing in vant said what the limit was. Measured
        // before this: 200 KiB of header bytes was accepted and routed. The
        // policy row (`rest.headers`) is enforced here instead, so the bound is
        // vant's own and the refusal names the surface. 431 is the caller's
        // class (their request was too big), not a server fault.
        const headerBytes = _headerBlockSize(req);
        if (headerBytes > HEADER_BLOCK_LIMIT) {
            _drainRequest(req);
            res.writeHead(431, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({
                error: 'Request header block too large',
                code: 'E_REST_HEADERS_TOO_LARGE',
                surface: 'rest.headers',
                measured: headerBytes,
                cap: HEADER_BLOCK_LIMIT,
                unit: 'bytes',
                requestId
            }));
            _emit('server:headers-refused', { requestId, measured: headerBytes, cap: HEADER_BLOCK_LIMIT, clientIp });
            return;
        }

        // (vant#666) REFUSED, NOT IGNORED. A credential-shaped query parameter
        // is a caller error with a real blast radius (Referer, proxy logs, this
        // pod's own logs), so the answer is a typed 401 that names the rule and
        // the parameter NAMES. Before this, such a request was routed normally
        // and the secret was written into the event stream above.
        const urlCredentialParams = _urlCredentialNames(req.url);
        if (urlCredentialParams.length > 0) {
            _drainRequest(req);
            // The refusal also sends no referrer: the answer inherits the
            // door map (`strict-origin-when-cross-origin`), which still sends
            // the FULL path and query for a same-origin request. Here the door
            // knows the URL carries a credential, so `no-referrer` is the
            // strict answer (vant#666; measured: the 401 carried the looser
            // policy and the URL travelled on).
            res.writeHead(401, urlCredential.refusalHeaders());
            res.end(JSON.stringify({
                error: urlCredential.MESSAGE,
                code: errors.CODES.AUTH_DENIED,
                requestId,
                params: urlCredentialParams
            }));
            _emit('server:auth-url-credential-refused', { requestId, params: urlCredentialParams, clientIp });
            return;
        }

        // Check network status
        if (!network.isOnline()) {
            res.writeHead(503, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: 'Service unavailable - network offline', requestId }));
            return;
        }

        // Collect body
        let body = '';
        let bodySize = 0;
        const requestLimit = this.options.requestLimit;
        const requestTimeout = this.options.requestTimeout;

        // Set request timeout
        req.setTimeout(requestTimeout, function() {
            res.writeHead(408, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: 'Request timeout', requestId: requestId }));
            req.destroy();
        });

        // Security headers + rate limit headers
        res.setHeader('X-Request-Id', requestId);
        var rateStatus = this._qos.getRateLimiterStatus();
        res.setHeader('X-RateLimit-Limit', String(rateStatus.config.maxPerMinute));
        // Note: client count tracking would need more complexity
        res.setHeader('X-RateLimit-Remaining', '0');

        // (vant#617) REFUSE BEFORE BUFFERING. A declared Content-Length over
        // the cap is answered here, before one body byte is read. Measured
        // pre-fix: a 5 MiB Content-Length with no body sent answered 408 only
        // at the 700ms request timeout, because the cap was checked on arriving
        // chunks - the door waited for (and could buffer) the body first.
        const declaredLength = Number(req.headers['content-length']);
        if (Number.isFinite(declaredLength) && declaredLength > requestLimit) {
            res.writeHead(413, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: 'Request body too large', code: limits.CODES.EXCEEDED, requestId }));
            req.destroy();
            return;
        }

        // Decode with a StringDecoder: `body += chunk` decoded each raw
        // chunk alone, so a multi-byte UTF-8 character split across TCP
        // chunks reached the handler as U+FFFD garbage.
        const bodyDecoder = new (require('string_decoder').StringDecoder)('utf8');
        req.on('data', function(chunk) {
            bodySize += chunk.length;
            if (bodySize > requestLimit) {
                // (vant#617) The same typed refusal as the declared-length
                // pre-check: a streamed body (no Content-Length) still stops
                // at the cap instead of buffering past it.
                res.writeHead(413, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ error: 'Request body too large', code: limits.CODES.EXCEEDED, requestId }));
                req.destroy();
                return;
            }
            body += bodyDecoder.write(chunk);
        });
        req.on('end', async () => {
            body += bodyDecoder.end();
            try {
                let result;
                const url = req.url.split('?')[0];

                // === SECURITY CHAIN ===

                // 1. VAF: Input validation
                vaf.check(url);  // throws on bad input
                if (body) vaf.check(body);  // validate body too

                // 2. QoS: Rate limiting + concurrency
                await this._qos.check(clientIp, 'read');

                // 3. Auth: THE TRANSPORT POSTURE (#902).
                //
                // This step used to gate on `this.options.authRequired` alone,
                // which is the REST door's OWN flag (`vant server --auth`,
                // VANT_SERVER_AUTH_REQUIRED). The posture an operator actually
                // sets - `VANT_MCP_REQUIRE_KEY=true`, the knob the banner and
                // docs describe - was invisible here, so `POST /call` (the REST
                // face of the SAME tool surface /mcp/exec serves) answered
                // `200 {"stored":true}` for a request carrying no credential
                // while /mcp/exec on the same process answered 401. Measured,
                // then fixed at this seam rather than per tool: the check runs
                // BEFORE routing, so no route, no tool registered later and no
                // mounted handler can be reached without the credential the
                // posture requires.
                //
                // The door may TIGHTEN the process posture (its own flag) and
                // may never loosen it: an explicit `authRequired: false` cannot
                // switch off the operator's tool-surface posture.
                const posture = config.transportAuthPosture();
                const credentialRequired = this._credentialRequired();
                if (credentialRequired && !doorAuth.isPublicPath(req.url)) {
                    // (pass 128) validateAttempt() returns a RESULT OBJECT; the
                    // old `!validateApiKey(apiKey)` was always object-truthy, so
                    // any PRESENT key (even a wrong one) passed.
                    // (T1275) A credential is accepted only in its own header.
                    // This face runs the OPERATOR tool surface, so an identity
                    // token (guest/seat/habitat) is refused here rather than
                    // silently compared as the shared key - and a credential in
                    // a header that does not carry its kind is a 401, never an
                    // anonymous request that the caller reads as "no identity".
                    const credential = doorAuth.resolveCredential(req.headers);
                    // The shared key presented in ITS OWN header is the strongest
                    // claim this face can honour (it runs the operator surface and
                    // binds no guest role, seat allowlist or RLS subject), so it
                    // wins over an identity token riding alongside it. An identity
                    // token in the shared-key header, or in place of the key, is
                    // refused - the operator surface never upgrades a weaker
                    // credential into the operator's.
                    const rawKeyHeader = typeof req.headers['x-api-key'] === 'string' ? req.headers['x-api-key'].trim() : '';
                    const keyInOwnHeader = !!rawKeyHeader && doorAuth.credentialKind(rawKeyHeader) === 'shared';
                    const _refuse = (reason, message) => {
                        const face = this.options.face === 'mcp' ? 'mcp' : 'rest';
                        const base = doorAuth.refusalFor({ face, attempt: {}, presented: undefined });
                        const body = face === 'mcp'
                            ? { jsonrpc: '2.0', error: { code: -32600, message, reasonCode: reason }, id: null }
                            : { code: 'AUTH_DENIED', error: message, reasonCode: reason };
                        res.writeHead(base.status, base.headers);
                        res.end(JSON.stringify(body));
                        _emit('server:auth-refused', { requestId, face: this.options.face, reason, clientIp });
                    };
                    if (!keyInOwnHeader) {
                        if (!credential.ok && (credential.code === 'E_WRONG_CREDENTIAL_HEADER' || credential.code === 'E_CONFLICTING_CREDENTIALS')) {
                            // An identity token in the wrong header answers the
                            // documented sentence for this face; any other
                            // mismatch names the header law itself.
                            const identity = credential.kind === 'guest' || credential.kind === 'seat' || credential.kind === 'habitat';
                            let message = credential.message;
                            if (identity) {
                                const why = doorAuth.refusalFor({ face: this.options.face === 'mcp' ? 'mcp' : 'rest', attempt: {}, presented: 'vguest_placeholder' });
                                message = String((why.body && why.body.error && why.body.error.message) || message);
                            }
                            _refuse(credential.code, message);
                            return;
                        }
                        if (credential.ok && credential.kind !== 'shared') {
                            const why = doorAuth.refusalFor({ face: this.options.face === 'mcp' ? 'mcp' : 'rest', attempt: {}, presented: credential.token });
                            const msg = (why.body && why.body.error && why.body.error.message) || (why.body && why.body.error) || 'Unauthorized';
                            _refuse('identity_token_on_operator_surface', String(msg));
                            return;
                        }
                    }
                    const presented = doorAuth.presentedKey(req.headers);
                    // (round 344) COUNT the refusal and honour the block: the
                    // pure compare refused each wrong key and forgot it, so an
                    // address could guess at wire speed forever. Only a GUESS
                    // counts (a missing credential and an identity token are
                    // not guesses), so a monitor probing /call cannot lock the
                    // operator's own host out.
                    const attempt = this._auth.validateAttempt(presented, clientIp);
                    // The MCP face speaks JSON-RPC (its clients read
                    // `error.code`) and this seam now refuses BEFORE the
                    // /mcp/exec handler that used to build that shape, so the
                    // face's answer comes from the one builder. The gate is what
                    // changed here, not the protocol.
                    if (this.options.face === 'mcp' && (attempt.reason === 'ip_blocked' || !attempt.valid)) {
                        const refusal = doorAuth.refusalFor({ face: 'mcp', attempt, presented });
                        res.writeHead(refusal.status, refusal.headers);
                        res.end(JSON.stringify(refusal.body));
                        _emit('server:auth-refused', { requestId, face: this.options.face, reason: attempt.reason || 'unauthenticated', clientIp });
                        return;
                    }
                    if (attempt.reason === 'ip_blocked') {
                        const wait = Math.max(1, Math.ceil(((attempt.until || Date.now()) - Date.now()) / 1000));
                        throw new errors.VantError('Too many failed authentication attempts from this address - try again in ' + wait + 's (operator: vant vaf unblock ' + clientIp + ')', {
                            code: 'BLOCKED_IP',
                            details: { retryAfterSeconds: wait }
                        });
                    }
                    if (!attempt.valid) {
                        // (round 115) AUTH_DENIED, not VAF_REQUIRED_FIELD: an auth
                        // refusal is 401 (the code now wins over the message text,
                        // tests/error-status-table.test.js T7).
                        //
                        // The thrown message names the posture that refused and
                        // the header forms that satisfy it (it reaches the
                        // server:error event and the log; the wire carries the
                        // catalogue sentence for the code, round 347).
                        const by = this.options.authRequired === true && !posture.required
                            ? 'vant server --auth'
                            : (posture.sources.join(' + ') || 'vant server --auth');
                        throw new errors.VantError('Unauthorized - this door requires the transport key (' + by + '); send x-api-key: <key> or Authorization: Bearer <key>', {
                            code: errors.CODES.AUTH_DENIED
                        });
                    }
                }

                // 4. Escrow: Budget check for MUTATING operations.
                // (round 38) This used to be `POST && url === '/call'`, so a
                // POST (or PUT/PATCH/DELETE) through a registered
                // Server.Router route mutated state with NO budget check at
                // all — the cap only ever covered the tool door, and a router
                // route could be hammered for free. Charge every mutating verb
                // that will actually dispatch: /call, or a route the router
                // matches. An unknown path is a 404, not a spend.
                const MUTATING = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);
                let isWrite = false;
                if (MUTATING.has(req.method)) {
                    if (url === '/call') {
                        isWrite = true;
                    } else if (url === '/bridges' || url.startsWith('/bridges/')) {
                        // A start mints an agent and a send appends to a
                        // channel, so both are spends. Charged here rather
                        // than in the door: one budget rule, at the chain.
                        isWrite = this._bridgesDoor().isWrite(req.method, req.url);
                    } else if (this._router && typeof this._router.match === 'function') {
                        try {
                            isWrite = !!this._router.match(req.method, url);
                        } catch (e3) {
                            // A router that cannot answer is not a reason to
                            // skip the budget: charge it (fail closed).
                            isWrite = true;
                        }
                    }
                }
                if (isWrite) {
                    // canSpend() answers a RESULT OBJECT ({allowed, ...}) -
                    // the old `!verdict` test was never true (the pass-128
                    // validateApiKey lesson), so an exhausted or frozen
                    // budget (escrow.defaultBudget 0) never refused a write.
                    const verdict = this._escrow.canSpend('request', 10);
                    const allowed = (verdict && typeof verdict === 'object') ? verdict.allowed === true : !!verdict;
                    if (!allowed) {
                        throw new errors.VantError('Budget exceeded', { code: errors.CODES.ESCROW_DENIED });
                    }
                    // The pre-check alone never reduced the budget: canSpend()
                    // is read-only, so every admitted write was free. Charge the
                    // request now; recordSpend re-checks the invariant under
                    // the store lock, so concurrent writes cannot overdraw.
                    let spend;
                    try {
                        spend = typeof this._escrow.recordSpend === 'function'
                            ? this._escrow.recordSpend('request', 10, { meter: true })
                            : { recorded: false };
                    } catch (e5) {
                        spend = { recorded: false };
                    }
                    if (!spend || spend.recorded !== true) {
                        throw new errors.VantError('Budget exceeded', { code: errors.CODES.ESCROW_DENIED });
                    }
                }

                // === HANDLE REQUEST ===

                // Route: /tools, /health, /call
                if (url === '/tools' && req.method === 'GET') {
                    // (#187 retire) This REST /tools duplicated the MCP
                    // doors' tools/list - exactly the dashboard-owned
                    // parallel surface the audit retired. Gone with an
                    // honest pointer; the MCP door on 3457 keeps its /tools
                    // alias and is the tool surface (the prime directive).
                    res.writeHead(410, { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify({
                        error: 'Retired: GET /tools on the REST sidecar is gone (issue #187 - no dashboard-owned parallel surface).',
                        use: 'The MCP door IS the API: GET <mcp-port>/tools lists the exact same surface; POST /call still executes tools here.'
                    }));
                    return;
                } else if (url === '/health' && (req.method === 'GET' || req.method === 'HEAD')) {
                    // (leftovers) HEAD is what a container healthcheck and most
                    // monitors actually send, and it answered 404 while GET
                    // answered 200 — a live pod read as absent. HEAD now takes
                    // the same branch and the writer drops the body (below),
                    // which is the whole difference between the two methods.
                    // (issue #452) `?deep=1` is the DEEP door: the same verdicts
                    // `vant health` prints, in the `--json` shape, reusing the
                    // library rather than shelling out to the CLI. Plain
                    // /health stays the cheap liveness probe it has always been
                    // (a deep check on every probe is a load and DoS concern).
                    // The security chain above already refused this request
                    // when the server requires auth and no valid key arrived.
                    const qs = req.url.indexOf('?');
                    const query = new URLSearchParams(qs === -1 ? '' : req.url.slice(qs + 1));
                    if (query.get('deep') === '1') {
                        result = { face: this.options.face, version: VANT_VERSION, ...(await this._deepHealth()) };
                    } else {
                        result = {
                            face: this.options.face,
                            version: VANT_VERSION,
                            status: 'ok',
                            uptime: this._startTime ? Date.now() - this._startTime : 0
                        };
                    }
                } else if (url === '/call' && req.method === 'POST') {
                    const request = body ? JSON.parse(body) : {};
                    if (!request || typeof request !== 'object' || Array.isArray(request)) {
                        throw new errors.VantError('POST /call requires a JSON object body', { code: errors.CODES.VAF_TYPE_INVALID });
                    }
                    // (pass 131) Honor the JSON-RPC 2.0 shape that
                    // docs/reference/rest-api.md has always documented for
                    // this endpoint ({jsonrpc, method:'tools/call',
                    // params:{name, arguments}, id}). The old handler read
                    // request.method as the TOOL NAME, so the documented
                    // example got {"error":"Unknown tool: tools/call"}.
                    // Flat shapes stay supported for existing callers:
                    // {method:'<tool>'} and {tool:'<tool>', args|params}.
                    const isRpc = request.jsonrpc === '2.0' || request.method === 'tools/call';
                    const rpcId = request.id !== undefined ? request.id : null;
                    // (crashtest #215) THE HOSTILE-JSON-RPC FAMILY answers
                    // typed 400, at the parse seam — never a silent drop
                    // (the old `result === undefined → return` below left
                    // these callers with NO response at all and never a
                    // 500: a malformed call is the CALLER's fault).
                    //   id present but not string/null/signed-int32 -> 400
                    //   params.name missing/not a string           -> 400
                    if (isRpc) {
                        // (T1278) THE PAIR, stated once: `/call` runs ONE tool.
                        // Two spellings reach it - the flat `{tool, args}` (or
                        // the legacy `{method:'<tool>'}`) and the JSON-RPC
                        // `tools/call` envelope - and `tools/list` / `initialize`
                        // belong to the MCP surfaces, not here. Without this
                        // check an MCP client that pointed its whole JSON-RPC
                        // loop at `/call` was told its PARAMS were wrong
                        // ("requires a string params.name") when the METHOD was
                        // never served by this endpoint.
                        if (request.jsonrpc === '2.0' && request.method !== 'tools/call') {
                            const asked = typeof request.method === 'string' && request.method ? request.method : '(none)';
                            throw new errors.VantError("POST /call runs ONE tool (method asked: " + asked + "). "
                                + "Send the JSON-RPC envelope {jsonrpc:'2.0', method:'tools/call', params:{name, arguments}} "
                                + "or the flat {tool, args}. tools/list and initialize are served by the MCP door "
                                + "(GET /mcp/tools, POST /mcp/exec) or the stdio transport (`vant mcp --stdio`).",
                                { code: errors.CODES.API_CALL_METHOD_UNSUPPORTED });
                        }
                        if (rpcId !== null && typeof rpcId !== 'string'
                            && !(typeof rpcId === 'number' && Number.isSafeInteger(rpcId) && Math.abs(rpcId) <= 2147483647)) {
                            throw new errors.VantError('JSON-RPC id must be a string or a signed int32 number (got: ' + typeof rpcId + ')', { code: errors.CODES.VAF_TYPE_INVALID });
                        }
                        const rpcParams = request.params;
                        if (!rpcParams || typeof rpcParams !== 'object' || Array.isArray(rpcParams)
                            || typeof rpcParams.name !== 'string' || rpcParams.name.trim() === '') {
                            throw new errors.VantError("JSON-RPC 'tools/call' requires a string params.name (the tool to run)", { code: errors.CODES.VAF_REQUIRED_FIELD });
                        }
                    } else if (request.tool === undefined && request.method === undefined) {
                        throw new errors.VantError("POST /call requires a tool name ({tool:'…'|method:'…'})", { code: errors.CODES.VAF_REQUIRED_FIELD });
                    }
                    let toolName = request.method;
                    let toolArgs = request.params;
                    if (isRpc) {
                        toolName = request.params.name;
                        toolArgs = request.params.arguments;
                    } else if (request.tool !== undefined) {
                        toolName = request.tool;
                        toolArgs = request.args !== undefined ? request.args : request.params;
                    }
                    const rpcWrap = (r) => isRpc
                        ? { jsonrpc: '2.0', id: rpcId, ...(r && r.error ? { error: r.error } : { result: r }) }
                        : r;
                    // (round 65) Derive the capability class from the TOOL, not
                    // from the caller's payload. `request.read` let a caller
                    // declare a write as a read (and `read: "false"` was
                    // truthy), so on a router that takes /call the sandbox
                    // checked canRead for a write. lib/mcp.js owns the honest
                    // classifier; an unknown name is a write (fail closed).
                    const opType = (() => {
                        try { return require('./mcp')._isMcpWriteMethod(toolName) ? 'write' : 'read'; } catch (e) { return 'write'; }
                    })();
                    // A path router (Server.Router, installed by route()/
                    // static()/startREST) has no tool dispatch: only a
                    // router that can handle(tool, args) takes /call.
                    // The bare `sandbox` reference here was never bound in
                    // this module (ReferenceError -> every /call 500'd).
                    if (this._router && typeof this._router.handle === 'function') {
                        result = rpcWrap(await _getSandbox().execute(() => this._router.handle(toolName, toolArgs), {type: opType}));
                    } else {
                        // Fallback: use vant executeTool. (R12) A refusal
                        // reaches the caller with its honest status now: the
                        // old bare catch wrapped EVERY failure into a 200
                        // `{error:'Tool execution failed: …'}` — a sandbox
                        // denial, a rate limit and an unknown tool all
                        // answered success. lib/vant.executeTool throws typed
                        // for an unknown tool and propagates the chain's
                        // refusals; the outer catch maps them (404 / 400 /
                        // 403 / 429), so no guard reads as a broken server
                        // and no refusal reads as an answer.
                        const vant = require('./vant');
                        result = rpcWrap(await vant.executeTool(toolName, toolArgs));
                    }
                } else if ((url === '/mcp' || url === '/islands') && (req.method === 'GET' || req.method === 'HEAD')) {
                    // Status aliases are built-ins on every face, including the
                    // api face with a router mounted; handle them before the
                    // router fallback so they never answer 404 there.
                    res.writeHead(200, { 'Content-Type': 'application/json' });
                    res.end(req.method === 'HEAD' ? undefined : JSON.stringify({ vant: 'running', face: this.options.face, version: VANT_VERSION }));
                    return;
                } else if (Object.prototype.hasOwnProperty.call(BUILTIN_ALLOW, url)
                    && !BUILTIN_ALLOW[url].includes(req.method)) {
                    const allow = BUILTIN_ALLOW[url].join(', ');
                    res.writeHead(405, { 'Content-Type': 'application/json', 'Allow': allow });
                    res.end(JSON.stringify({
                        error: 'Method not allowed',
                        message: 'Method not allowed',
                        code: 'E_METHOD_NOT_ALLOWED',
                        allow,
                        requestId
                    }));
                    try { req.resume(); } catch (e) { /* already closed */ }
                    return;
                } else if (url === '/bridges' || url.startsWith('/bridges/')) {
                    // (bridges door) bridgestruct's lane model, served by this
                    // install: the roster and the shared contract, one lane,
                    // its transcript, a send and a start. Consulted BY NAME
                    // rather than registered on the router, because the router
                    // branch below runs BEFORE /brain, /mcp and /islands -
                    // mounting one route there would shadow those answers for
                    // every install that mounts this door. The chain above
                    // (VAF, QoS, auth, escrow) has already run, which is why
                    // the door reads no credential and answers no 401 itself.
                    result = await this._bridgesDoor().handle(req.method, req.url, body);
                    if (result === null) {
                        res.writeHead(404);
                        res.end(JSON.stringify({ error: 'Not Found' }));
                        return;
                    }
                } else if (this._router) {
                    const route = this._router.match(req.method, url);
                    if (route) {
                        // Attach parsed body and params to req for handlers.
                        // A route that authenticates before reading its body can
                        // set handler.rawBody = true and parse req.rawBody itself.
                        req.rawBody = body;
                        if (route.handler && route.handler.rawBody === true) {
                            req.body = undefined;
                        } else {
                            req.body = body ? JSON.parse(body) : {};
                        }
                        req.params = route.params || {};
                        // The query string was split off for routing and then
                        // dropped: handlers reading req.query (GET
                        // /market/listings) always saw undefined - every
                        // filter was ignored.
                        const qs = req.url.indexOf('?');
                        req.query = qs === -1 ? {} : Object.fromEntries(new URLSearchParams(req.url.slice(qs + 1)));
                        // Wrap res with Server.Response for .json() support
                        const resWrapper = new Server.Response();
                        // (T1270-VANT-M4Q2Z) A route handler's answer is a door
                        // answer too: serialize and cap it before writeHead, so
                        // the same `rest.response` refusal covers a mounted
                        // route as the built-in paths. The throw is caught by
                        // this request's catch (the handler is awaited inside
                        // it) and answered as the typed refusal.
                        resWrapper.send = (data) => {
                            const text = _serializeAnswer(data, requestId);
                            res.writeHead(resWrapper.getStatus(), { 'Content-Type': 'application/json' });
                            res.end(text);
                        };
                        resWrapper.json = (data) => {
                            const text = _serializeAnswer(data, requestId);
                            res.writeHead(resWrapper.getStatus(), { 'Content-Type': 'application/json' });
                            res.end(text);
                        };
                        // (round 65) The handler is handed THIS WRAPPER, not the
                        // raw response. A handler written in raw-http style
                        // (`res.writeHead(400); res.end(...)`) threw TypeError
                        // on a missing method and the door answered 500 Internal
                        // error - a refusal read as a server fault. Give the
                        // wrapper the raw-write shape it is asked for.
                        resWrapper.writeHead = (status, headers) => { res.writeHead(status, headers); return resWrapper; };
                        resWrapper.setHeader = (k, v) => { res.setHeader(k, v); return resWrapper; };
                        resWrapper.end = (data) => { res.end(data); return resWrapper; };
                        result = await route.handler(req, resWrapper);
                    } else {
                        const allowed = typeof this._router.allowedMethods === 'function'
                            ? this._router.allowedMethods(url)
                            : [];
                        if (allowed.length) {
                            const allow = allowed.join(', ');
                            res.writeHead(405, { 'Content-Type': 'application/json', 'Allow': allow });
                            res.end(JSON.stringify({
                                error: 'Method not allowed',
                                message: 'Method not allowed',
                                code: 'E_METHOD_NOT_ALLOWED',
                                allow,
                                requestId
                            }));
                        } else {
                            res.writeHead(404, { 'Content-Type': 'application/json' });
                            res.end(JSON.stringify({ error: 'Not Found' }));
                        }
                        try { req.resume(); } catch (e) { /* already closed */ }
                        return;
                    }
                } else if (url === '/brain') {
                    // (#187 retire) The pre-brain-registry /brain stub is
                    // gone with an honest pointer; brain verbs live on the
                    // MCP surface (brain_read/brain_list/...) and the
                    // Router's registered brain routes still apply above.
                    res.writeHead(410, { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify({
                        error: 'Retired: GET /brain (pre-registry stub, issue #187).',
                        use: 'Brain verbs live on the MCP surface (brain_read / brain_list / brain_search).'
                    }));
                    return;
                } else {
                    // Unknown URL without router - return 404
                    res.writeHead(404, { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify({ error: 'Not Found' }));
                    try { req.resume(); } catch (e) { /* already closed */ }
                    return;
                }

                if (result === undefined) {
                    return;
                }

                // (crashtest #214) THE WRITE HONESTY HEADER: a POST that
                // mutated state must not be cache-replayable — a shared
                // intermediary serving the 200 from cache would fake an
                // answered write. no-store on every POST answer, 2xx or
                // otherwise (refusals carry no state to store, either).
                // (round 65) A handler that answered for itself has already
                // put a status on the wire. Writing the door's 200 here threw
                // ERR_HTTP_HEADERS_SENT, which the catch then graded as a 5xx:
                // the handler's own 400/204 became "Internal error". The first
                // answer wins - and the check must come BEFORE setHeader,
                // which throws on a sent response just the same.
                if (res.headersSent) return;
                if (req.method === 'POST') {
                    res.setHeader('Cache-Control', 'no-store');
                    res.setHeader('Pragma', 'no-cache');
                }
                // (T1270-VANT-M4Q2Z) The body is serialized and capped BEFORE
                // writeHead: an answer over `rest.response` throws the typed
                // refusal and the catch below answers it, so an oversize body
                // is never written and never silently truncated. (Serializing
                // after writeHead would throw into a response whose status is
                // already on the wire - ERR_HTTP_HEADERS_SENT, read as a fault.)
                const answerText = _serializeAnswer(result, requestId);
                res.writeHead(200, { 'Content-Type': 'application/json' });
                // (leftovers) HEAD carries the status and headers of the GET it
                // mirrors and no body (RFC 9110 §9.3.2).
                res.end(req.method === 'HEAD' ? undefined : answerText);
            } catch (e) {
                // (crashtest #215, THE GUARD-HONESTY LAW) the security chain
                // THROWS its refusals; the dispatcher may never observe
                // "a guard refused" as "the server broke".
                // The honest class for a thrown error lives in ONE place
                // (errors.httpStatusFor) so this door and the MCP door cannot
                // drift apart; only the Retry-After detail is local, because
                // it is this server's own limiter that knows the TTL.
                const status = errors.httpStatusFor(e);
                let retryAfter = null;
                // (round 117) ONE table decides the Retry-After for a 429, and
                // (#902) a refusal that knows its own wait carries it on ANY
                // status: the auth lockout answers 403 BLOCKED_IP with the
                // seconds until it lifts, and `retryAfterFor` returns the
                // thrower's `details.retryAfterSeconds` before it consults a
                // code's rule. A 403 with no wait still sends no header.
                if (status === 429 || (e && e.details && e.details.retryAfterSeconds !== undefined)) {
                    // (round 117) ONE table decides the Retry-After: the thrower's
                    // own details.retryAfterSeconds first, then the code's rule in
                    // lib/error.js (limiter TTL, daily reset boundary, a named
                    // window, or NONE for a hard cap). No silent 1s default: a code
                    // missing from the table sends no header. The status table and
                    // the rule table are pinned together in
                    // tests/rest-door-status.test.js R9.
                    retryAfter = errors.retryAfterFor(e, {
                        limiterSeconds: () => (this._qos ? this._qos.retryAfterSeconds() : null),
                        dailyResetSeconds: () => secondsUntilDailyReset()
                    });
                }
                if (retryAfter !== null) res.setHeader('Retry-After', String(retryAfter));
                // (crashtest #214) refusals answer no-store as well — a
                // refusal body is a caller-specific record, never a shared
                // cacheable fact.
                if (req.method === 'POST') {
                    res.setHeader('Cache-Control', 'no-store');
                    res.setHeader('Pragma', 'no-cache');
                }
                // (round 38) A genuine 5xx used to echo e.message to the
                // CLIENT; (vant#686) a 4xx used to do the same, and its message
                // quotes paths, module names and the caller's own input. Both
                // now answer the ONE catalogue body from lib/error.js: a fixed
                // sentence, the typed code on a 4xx, and a correlation id that
                // also keys the server-side detail (the server:error event and
                // the audit line). httpStatusFor still owns the status.
                const built = errors.doorErrorBody(e, {
                    status,
                    requestId,
                    // (round 122) the body carries the same wait as the header
                    retryAfterSeconds: retryAfter
                });
                const fault = built.fault;
                res.writeHead(status, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify(built.body));
                _emit('server:error', {
                    error: e.message,
                    status,
                    requestId,
                    correlationId: requestId,
                    fault,
                    stack: fault ? (e && e.stack) : undefined
                });
                if (fault) {
                    try {
                        audit.info('[Server] fault ' + requestId + ': ' + (e && (e.stack || e.message)));
                    } catch (e4) { /* a fault log never masks the response */ }
                }
            }
        });
    }

    /**
     * Stop server
     */
    stop() {
        return new Promise((resolve) => {
            if (this._server) {
                this._server.close(() => {
                    // pass 78: null the ref so getLayerStatus/getStatus stop
                    // reporting running:true after a real stop.
                    this._server = null;
                    audit.info('[Server] Stopped');
                    _emit('server:stop', { timestamp: Date.now() });
                    resolve(this);
                });
            } else {
                resolve(this);
            }
        });
    }

    getLayerStatus() {
        return { name: 'Server', type: 'http', enabled: true, config: { port: this.options.port }, state: { running: !!this._server, uptime: this._startTime ? Date.now() - this._startTime : 0 } };
    }

    isOperationAllowed(_op) {
        return { allowed: true, layer: 'Server' };
    }

    getStatus() {
        return { enabled: true, running: !!this._server };
    }
}


// ============================================================================
// INNER CLASSES - Consolidated from lib/request.js, lib/response.js, lib/router.js, lib/static.js
// ============================================================================

Server.Request = class Request {
    constructor(options = {}) {
        this.options = { ...options };
        this._headers = new Map();
        this._params = {};
        this._query = {};
        this._body = null;
        this._method = 'GET';
        this._url = '/';
    }
    header(k, v) { this._headers.set(k.toLowerCase(), v); return this; }
    get(k) { return this._headers.get(k.toLowerCase()); }
    body(b) { this._body = b; return this; }
    getBody() { return this._body; }
    method(m) { this._method = m; return this; }
    getMethod() { return this._method; }
    url(u) { this._url = u; return this; }
    getUrl() { return this._url; }
    getPath() { return this._url.split('?')[0]; }
};

Server.Response = class Response {
    constructor(options = {}) {
        this.options = { ...options };
        this._status = 200;
        this._headers = new Map();
        this._body = null;
        this._sent = false;
    }
    status(code) { this._status = code; return this; }
    getStatus() { return this._status; }
    header(k, v) { this._headers.set(k, v); return this; }
    send(b) { this._body = b; this._sent = true; return this; }
    json(obj) { this._headers.set('Content-Type', 'application/json'); this._body = JSON.stringify(obj); this._sent = true; return this; }
    getBody() { return this._body; }
    isSent() { return this._sent; }
};

Server.Router = class Router {
    constructor() { this._routes = []; }
    get(p, h) { this._routes.push({ method: 'GET', pattern: p, handler: h }); return this; }
    post(p, h) { this._routes.push({ method: 'POST', pattern: p, handler: h }); return this; }
    put(p, h) { this._routes.push({ method: 'PUT', pattern: p, handler: h }); return this; }
    delete(p, h) { this._routes.push({ method: 'DELETE', pattern: p, handler: h }); return this; }
    match(method, url) {
        const route = this._routes.find(r => r.method === method && this._match(r.pattern, url));
        if (!route) return null;
        // Extract params
        const params = {};
        const pa = route.pattern.split('/').filter(Boolean);
        const ua = url.split('/').filter(Boolean);
        pa.forEach((p, i) => {
            if (p.startsWith(':')) {
                params[p.slice(1)] = ua[i];
            }
        });
        return { ...route, params };
    }
    allowedMethods(url) {
        const out = [];
        for (const r of this._routes) {
            if (this._match(r.pattern, url) && !out.includes(r.method)) out.push(r.method);
        }
        return out;
    }
    _match(pattern, url) {
        const pa = pattern.split('/').filter(Boolean);
        const ua = url.split('/').filter(Boolean);
        return pa.length === ua.length && pa.every((p, i) => p === ua[i] || p.startsWith(':'));
    }
};

Server.Static = class Static {
    constructor(options = {}) {
        this.options = { root: options.root || 'public', index: options.index || 'index.html', ...options };
        // (R-2) resolve the root ONCE - containment checks below are absolute
        this._rootResolved = path.resolve(this.options.root);
        if (!fs.existsSync(this.options.root)) {
            _checkWrite();
            try { fs.mkdirSync(this.options.root, { recursive: true }); } catch (e) { console.warn("[server] mkdir failed:", e.message); }
        }
    }
    async serve(ctx, filePath) {
        _checkRead();
        // FIXED: the old containment check compared a RELATIVE join against an
        // ABSOLUTE root (fullPath.startsWith(path.resolve(root))) - always
        // false, so every request returned null. The traversal "protection"
        // was total denial, not containment. Now: resolve, then compare like
        // for like, plus a separator guard so prefix siblings can't escape.
        const fullPath = path.resolve(this._rootResolved, filePath);
        if (fullPath !== this._rootResolved && !fullPath.startsWith(this._rootResolved + path.sep)) return null;
        if (!fs.existsSync(fullPath)) return null;
        const stat = fs.statSync(fullPath);
        if (stat.isDirectory()) return this.serve(ctx, path.join(filePath, this.options.index));
        const ext = path.extname(fullPath);
        const types = { '.html': 'text/html', '.js': 'application/javascript', '.css': 'text/css', '.json': 'application/json', '.txt': 'text/plain', '.png': 'image/png', '.jpg': 'image/jpeg' };
        return { body: fs.readFileSync(fullPath), type: types[ext] || 'application/octet-stream' };
    }
};

// The bridges door is built on first use: it pulls teams, msg and agents, and
// a bare Server (a tool door with no orgchart) should never pay for those.
Server.prototype._bridgesDoor = function() {
    if (!this._bridges) {
        this._bridges = require('./bridges').create({ face: this.options.face });
    }
    return this._bridges;
};

Server.prototype.route = function(pattern, handler, method) {
    if (!this._router) this._router = new Server.Router();
    const m = (method || 'get').toLowerCase();
    if (m === 'get') this._router.get(pattern, handler);
    else if (m === 'post') this._router.post(pattern, handler);
    else if (m === 'put') this._router.put(pattern, handler);
    else if (m === 'delete') this._router.delete(pattern, handler);
    return this;
};

Server.prototype.static = function(root, options) {
    const st = new Server.Static({ root, ...options });
    return this.route('/*', async (ctx) => await st.serve(ctx, ctx.url.split('?')[0]), 'get');
};


// ============================================================================


// ============================================================================
// HTTP Export Wrapper (delegated to Server for DRY consolidation)
// ============================================================================
// pass 78: shared default instance for the module-surface helpers below -
// the old helpers built a throwaway Server per call (state-laundering).
function _sharedServer() {
    if (!_shared) _shared = new Server();
    return _shared;
}
let _shared = null;

module.exports = {
    // Classes
    Server,
    Request: Server.Request,
    Response: Server.Response,
    Router: Server.Router,
    Static: Server.Static,

    // NEW: HTTP Stack
    BodyParser,
    CORS,
    Helmet,
    MiddlewareStack,
    Session,
    SessionStore,

    create: (o) => new Server(o),
    _sharedServer,   // tests/observability hook (pass 78)
    // pass 78: use/listen/stop built a THROWAWAY Server each call -
    // middleware registered via module .use() vanished before module
    // .listen() booted, and module .stop() could never stop what module
    // .listen() started. lib/vant.js boots HTTP through module listen(),
    // so this is the production path. Shared default instance now.
    use: (r) => _sharedServer().use(r),
    listen: (p, h) => _sharedServer().listen(p, h),
    stop: () => _sharedServer().stop(),
    getLayerStatus: () => ({ name: 'Server', type: 'http', enabled: true, state: { running: !!(_sharedServer()._server) } }),
    isOperationAllowed: (_op) => ({ allowed: true, layer: 'Server' }),
    getStatus: () => ({ enabled: true, running: !!(_sharedServer()._server) })
};
