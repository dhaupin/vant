/**
 * Vant API Layer (v0.8.6)
 * WITH EVENT EMISSIONS - HTTP server lifecycle emits globally
 *
 * Unified interface for CLI/MCP - wraps framework (headless is a serving
 * pod from its own door per #187, not a detected default)
 * Pre/post execution hooks, mode detection
 *
 * Usage:
 *   const api = require('./api');
 *
 *   // Same interface for CLI, MCP, or headless
 *   const result = await api.execute('read', () => brain.get('learnings', 'lesson-1'));
 *   const result = await api.execute('write', () => brain.write('lessons', 'new', 'content'));
 *
 *   // Hooks
 *   api.onBeforeExecute((ctx) => { audit.info('before', ctx); });
 *   api.onAfterExecute((ctx) => { audit.info('after', ctx); });
 *
 *   // Mode detection
 *   audit.info(api.getMode()); // 'cli' | 'mcp' | 'headless'
 */

const errors = require('./error');
const { numOr } = require('./num');
// (vant#617) ONE size-cap policy: the relay hop's answer cap is the policy's
// number, never a local literal.
const limits = require('./limits');

// ==================== EVENT SYSTEM ====================
let _event = null;
function _emit(event, data) {
    if (!_event) {
        try { _event = require('./event'); } catch (e) { return; }
    }
    if (_event && _event.emit) {
        _event.emit(event, data);
    }
}

// Lazy load to avoid circular dependency
let _framework = null;
function getFramework() {
    if (!_framework) {
        _framework = require('./vant');
    }
    return _framework;
}

require('./vaf');
// Lazy-load sandbox to avoid circular dep
let _sandbox = null;
function _getSandbox() {
    if (!_sandbox) {
        try { _sandbox = require('./sandbox'); } catch (e) {}
    }
    return _sandbox;
}
require('./qos');
const security = require('./security');
const pipeline = require('./pipeline');
const config = require("./config");
const { Auth } = require('./auth');
require("./network");
const clock = require('./clock');

// Durations (uptime, lockout, execution, ride nonce TTL, hop time) use the
// monotonic clock; wall time is kept only for stored/emitted row stamps.
function _now() {
    return clock.nowMono();
}

/**
 * API Mode detection
 * Supports: cli, mcp (explicit), headless (EXPLICIT serving mode only)
 *
 * (issue #187 retire: the cli/mcp/headless sibling-invocation fossil) —
 * "headless" is NO LONGER the ambient import fallback. An imported
 * module claims no serving origin; the headless POD comes from its door
 * (`vant headless` / startHeadless), never from import detection.
 *
 * Detection order:
 * 1. VANT_MODE env var (explicit override, incl. an explicit 'headless')
 * 2. VANT_MCP_PORT env var → mcp
 * 3. stdin TTY or --cli flag → cli
 * 4. Otherwise → null (imported as module: no origin claimed; serving
 *    modes come from doors, not from being imported)
 */
function detectMode() {
    // 1. Explicit override via env var
    if (process.env.VANT_MODE) {
        const mode = process.env.VANT_MODE.toLowerCase();
        if (mode === 'cli' || mode === 'mcp' || mode === 'headless') {
            return mode;
        }
    }

    // 2. Check if running as MCP
    if (process.env.VANT_MCP_PORT || process.config.VANT_MCP_PORT) {
        return 'mcp';
    }

    // 3. Check if running as CLI (has stdin/stdout attached)
    if (process.stdin?.isTTY || process.argv.includes('--cli')) {
        return 'cli';
    }

    // 4. Imported as module: no serving origin claimed (#187 retire of the
    // ambient headless fallback). Explicit VANT_MODE=headless still works.
    return null;
}

/**
 * API Class
 * Wraps framework, provides unified API for all modes
 */
class API {
    /**
     * Create API instance
     * @param {object} options - Configuration
     */
    constructor(options = {}) {
        this.options = {
            mode: options.mode !== undefined ? options.mode : detectMode(),
            prefix: options.prefix || 'vant_',
            hooksEnabled: options.hooksEnabled !== false
        };

        // Pre/post hooks
        this._beforeHooks = [];
        this._afterHooks = [];
        this._errorHooks = [];

        // State
        this._mode = this.options.mode;
        this._startTime = clock.nowWall();
        this._startTimeMono = _now();
        this._requestCount = 0;
        this._errorCount = 0;

        // Authentication
        this._secret = options.secret || config.apiKey(options) || null;
        this._requireAuth = options.requireAuth !== false;
        this._authFailures = 0;
        this._maxAuthFailures = numOr(options.maxAuthFailures, 5);
        // (round 344) presence-checked, not `||`: `lockoutDuration: 0` means "no
        // window", and the falsy default silently turned it into 60 seconds.
        this._lockoutDuration = numOr(options.lockoutDuration, 60000);
        this._lockedAt = null;
        this._lockedAtMono = null;
        this._lockoutWallStamp = null;
    }

    /**
     * Get current mode
     */
    getMode() {
        return this._mode;
    }

    /**
     * Set mode explicitly
     * @param {string|null} mode - 'cli' | 'mcp' | 'headless' | null (imported: no claim)
     */
    setMode(mode) {
        this._mode = mode;
    }

    /**
     * Set secret for authentication
     * @param {string} secret - API secret key
     */
    setSecret(secret) {
        this._secret = secret;
    }

    /**
     * Require authentication for execute
     * @param {boolean} required - True to require auth
     */
    requireAuth(required = true) {
        this._requireAuth = required;
    }

    /**
     * Authenticate request
     * @param {string} secret - API key to verify
     */    authenticate(secret) {
        // (round 344) the lockout is ENFORCED, not just reported. `_lockedAt`
        // was never assigned by anything, so the window half of getAuthStatus's
        // `locked` expression could not be true and the counter half latched
        // forever - a status page that said "locked" while every attempt was
        // still compared at full speed.
        if (this._isLockedOut()) {
            return { allowed: false, reason: 'locked_out', retryAfterSeconds: this._lockoutRemainingSeconds() };
        }
        const auth = this._getAuth();
        const result = auth.validateApiKey(secret);
        if (!result.valid) {
            this._authFailures++;
            // (round 8's zero-is-a-value law) `maxAuthFailures: 0` is the
            // strictest setting: the first refusal locks.
            if (this._authFailures >= this._maxAuthFailures) {
                this._lockedAt = clock.nowWall();
                this._lockedAtMono = _now();
                this._lockoutWallStamp = this._lockedAt;
            }
        } else {
            this._authFailures = 0;
            this._lockedAt = null;
            this._lockedAtMono = null;
            this._lockoutWallStamp = null;
        }
        return { allowed: result.valid, reason: result.valid ? 'authorized' : 'unauthorized' };
    }

    /** Elapsed lockout time. Normal lockouts ride the monotonic deadline; a
     * test/legacy caller that replaced `_lockedAt` directly with a wall stamp
     * keeps the old wall-elapsed reading. */
    _lockoutElapsedMs() {
        if (this._lockedAtMono !== null && Number.isFinite(this._lockedAtMono)
            && this._lockedAt === this._lockoutWallStamp) {
            return _now() - this._lockedAtMono;
        }
        return clock.nowWall() - this._lockedAt;
    }

    /**
     * Is the lockout window open right now? Expiry is decided here so the
     * status reader and the gate cannot disagree.
     */
    _isLockedOut() {
        if (!this._lockedAt) return false;
        // A zero duration is "no window" (zero is a value), so it never holds.
        if (!(this._lockoutDuration > 0) || this._lockoutElapsedMs() >= this._lockoutDuration) {
            this._lockedAt = null;
            this._lockedAtMono = null;
            this._lockoutWallStamp = null;
            this._authFailures = 0;
            return false;
        }
        return true;
    }

    _lockoutRemainingSeconds() {
        if (!this._lockedAt) return 0;
        const ms = this._lockoutDuration - this._lockoutElapsedMs();
        return Math.max(1, Math.ceil(ms / 1000));
    }

    // Lazy Auth instance
    _auth = null;
    _getAuth() {
        if (!this._auth) {
            this._auth = new Auth({ apiKeyRequired: this._requireAuth });
        }
        return this._auth;
    }

    /**
     * Get auth status
     */
    getAuthStatus() {
        return {
            secretSet: !!this._secret,
            requireAuth: this._requireAuth,
            authFailures: this._authFailures,
            locked: this._isLockedOut(),
            lockoutDuration: this._lockoutDuration,
            lockoutRemainingSeconds: this._isLockedOut() ? this._lockoutRemainingSeconds() : 0
        };
    }

    /**

    /**
     * Register before execution hook
     * @param {Function} fn - Hook function(ctx)
     */
    onBeforeExecute(fn) {
        this._beforeHooks.push(fn);
    }

    /**
     * Register after execution hook
     * @param {Function} fn - Hook function(ctx)
     */
    onAfterExecute(fn) {
        this._afterHooks.push(fn);
    }

    /**
     * Register error hook
     * @param {Function} fn - Hook function(ctx, error)
     */
    onError(fn) {
        this._errorHooks.push(fn);
    }

    /**
     * Execute through API layer
     * @param {string} type - Operation type 'read' | 'write' | 'execute'
     * @param {Function} operation - Operation to execute
     * @param {object} context - Additional context
     */
    async execute(type, operation, context = {}) {
        // EVENT: api:executing
        _emit('api:executing', { type, timestamp: Date.now() });

        // Authentication check
        if (this._requireAuth) {
            // (R12) EXACT Bearer only. `.replace('Bearer ', '')` strips the
            // scheme ANYWHERE in the header and passes a scheme-less value
            // through whole, so `Basic <cred>` or a raw token was handed to
            // validateApiKey as if it were a Bearer token — the same shape
            // the rls middleware closed in R5-4. A non-Bearer scheme now
            // yields no secret at all (and therefore a typed refusal).
            const authHeader = context.headers && context.headers['authorization'];
            const bearerMatch = typeof authHeader === 'string' ? /^Bearer\s+(\S.*)$/i.exec(authHeader.trim()) : null;
            const bearer = bearerMatch ? bearerMatch[1].trim() : null;
            const secret = context.secret || (context.headers && context.headers['x-api-key']) || bearer;
            const auth = this.authenticate(secret);
            if (!auth.allowed) {
                _emit('api:auth:failed', { type, timestamp: Date.now() });
                throw new errors.VantError('Unauthorized', { code: errors.CODES.AUTH_DENIED, retryable: false });
            }
        }

        const startedWall = clock.nowWall();
        const startTime = _now();
        this._requestCount++;

        // Build context
        const ctx = {
            type,
            mode: this._mode,
            timestamp: startedWall,
            requestId: this._requestCount,
            name: operation?.name || (typeof operation === 'function' ? operation.toString().slice(0, 50) : String(operation)),
            ...context
        };

        // Determine pipeline mode from type
        const pipelineMode = type === 'write' ? pipeline.PRIVATE : pipeline.PUBLIC;

        // Run before hooks
        for (const hook of this._beforeHooks) {
            try {
                await hook(ctx);
            } catch(e) {
                // Log but continue
            }
        }

        try {
            // Execute through unified pipeline (replaces inline security chain)
            const result = await pipeline.run(
                ctx,
                async () => {
                    // (api-object census 2026-10-27): the old body called a
                    // `getFramework().execute` that lib/vant never exports —
                    // the TypeError escaped the executor and even
                    // AUTHENTICATED callers crashed untyped instead of an
                    // honest answer. Function ops run direct under this
                    // pipeline's mode chain (the documented shape); tool ops
                    // answer through the ONE validated executor
                    // (lib/mcp.execute): schema gate + typed refusals, no drift.
                    if (typeof operation === 'function') {
                        return await operation();
                    }
                    const tool = typeof operation === 'string' ? operation : (operation && operation.name);
                    if (!tool) {
                        throw new errors.VantError('api.execute: operation names no tool', { code: errors.CODES.INPUT_VALIDATION_FAILED, retryable: false });
                    }
                    const params = (operation && typeof operation === 'object' && operation.params) || {};
                    return await require('./mcp').execute(tool, params);
                },
                { mode: pipelineMode }
            );

            // Success context
            ctx.result = result;
            ctx.duration = _now() - startTime;

            // Run after hooks
            for (const hook of this._afterHooks) {
                try {
                    await hook(ctx);
                } catch(e) {
                    // Log but continue
                }
            }

            // EVENT: api:executed
            _emit('api:executed', { type, duration: ctx.duration, timestamp: Date.now() });

            return result;

        } catch(error) {
            // Error context
            ctx.error = error;
            ctx.duration = _now() - startTime;
            this._errorCount++;

            // EVENT: api:error
            _emit('api:error', { type, error: error.message, timestamp: Date.now() });

            // Run error hooks
            for (const hook of this._errorHooks) {
                try {
                    await hook(ctx, error);
                } catch(e) {
                    // Log but continue
                }
            }

            throw error;
        }
    }

    /**
     * Execute read (picking up)
     */
    async read(operation, context = {}) {
        return this.execute('read', operation, context);
    }

    /**
     * Execute write (doing)
     */
    async write(operation, context = {}) {
        return this.execute('write', operation, context);
    }

/**
     * Brain operations
     */
    async brain(name) {
        const brain = require('./brain');
        return brain.load(name);
    }

    async brainCorpus() {
        const brain = require('./brain');
        return brain.loadCorpus();
    }

    async brainState() {
        const brain = require('./brain');
        return brain.getNeuronState();
    }

    async brainList() {
        const brain = require('./brain');
        return brain.listBrains();
    }

    // ==================== MEMORY ====================
    /**
     * Memory: Store state (key-value with TTL)
     */
    async memoryState(key, value, opts = {}) {
        const memory = require('./memory');
        return await memory.state(key, value, opts);
    }

    /**
     * Memory: Recall state by key
     */
    async memoryRecall(key) {
        const memory = require('./memory');
        return await memory.recall(key);
    }

    /**
     * Memory: Learn document (markdown)
     */
    async memoryLearn(key, content, opts = {}) {
        const memory = require('./memory');
        return await memory.learn(key, content, opts);
    }

    /**
     * Memory: Query document
     */
    async memoryQuery(key) {
        const memory = require('./memory');
        return await memory.query(key);
    }

    /**
     * Memory: Store at NSC9 geometric address
     */
    async memoryAddress(data, opts = {}) {
        const memory = require('./memory');
        return await memory.address(data, opts);
    }

    /**
     * Memory: Locate by barcode
     */
    async memoryLocate(barcode) {
        const memory = require('./memory');
        return await memory.locate(barcode);
    }

    /**
     * Memory: Get statistics
     */
    memoryStats() {
        const memory = require('./memory');
        return memory.getStats();
    }

    /**
     * Memory: clear semantic rows, persisted state rows, learned documents and caches
     */
    async memoryClear() {
        const memory = require('./memory');
        return await memory.clear();
    }

    /**
     * Islands: get all functions
     */
    islands() {
        const islands = require('./islands');
        return {
            list: () => islands.getAvailable(),
            get: (name) => islands.getIsland(name),
            create: (name, options) => islands.createIsland(name, options),
            delete: (name) => islands.deleteIsland(name),
            enable: (name) => islands.enableIsland(name),
            disable: (name) => islands.disableIsland(name),
            triggers: (name, triggers) => islands.updateTriggers(name, triggers)
        };
    }

    /**
     * Islands: list all
     */
    islandsList() {
        const islands = require('./islands');
        return { islands: islands.getAvailable() };
    }

    /**
     * Islands: get one
     */
    islandsGet(name) {
        const islands = require('./islands');
        return islands.getIsland(name);
    }

    /**
     * Islands: create
     */
    islandsCreate(name, options) {
        const islands = require('./islands');
        return islands.createIsland(name, options);
    }

    /**
     * Citations: list sources
     */
    citationsList() {
        const citations = require('./citations');
        return { sources: citations.listSources?.() || [] };
    }

    /**
     * Citations: add source
     */
    citationsAdd(commit, context) {
                require('./citations');
        return { commit, context, added: true };
    }

    /**
     * Connector: list
     */
    connectorList() {
        const connector = require('./connector');
        return { connectors: connector.getConnectors?.() || [] };
    }

    /**
     * Framework: status
     */
    frameworkStatus() {
        const vant = require('./vant');
        return vant.getStatus?.() || { name: 'framework', type: 'runtime' };
    }

    /**
     * Execute with custom type
     */
    async call(type, operation, context = {}) {
        return this.execute(type, operation, context);
    }

    /**
     * Get layer status
     */
    getLayerStatus() {
        return {
            name: 'API',
            type: 'interface',
            enabled: true,
            config: {
                mode: this._mode,
                prefix: this.options.prefix,
                hooksEnabled: this.options.hooksEnabled,
                beforeHooks: this._beforeHooks.length,
                afterHooks: this._afterHooks.length,
                errorHooks: this._errorHooks.length
            },
            state: {
                requests: this._requestCount,
                errors: this._errorCount,
                uptime: _now() - this._startTimeMono
            }
        };
    }

    /**
     * Check if operation allowed (API layer check)
     */
    isOperationAllowed(operationType, context = {}) {
        // API is a pass-through - delegate to underlying layers via framework only at execution time
        // This avoids circular dependency

        // Basic API-specific checks
        if (operationType === 'write' && context.requireApiKey) {
            const secResult = security.isOperationAllowed('write', context);
            if (!secResult.allowed) {
                return secResult;
            }
        }

        return {allowed: true, layer: 'API'};
    }

    /**
     * Get status
     */
    getStatus() {
        return {
            mode: this._mode,
            requests: this._requestCount,
            errors: this._errorCount,
            uptime: _now() - this._startTimeMono
        };
    }

    /**
     * Initialize API and framework
     */
    async init() {
        await getFramework().init();
        return this;
    }

    /**
     * Get framework status
     */
    getFrameworkStatus() {
        return getFramework().getStatus();
    }
}

// REST door route TABLE (2026-10-27 door-parity audit): the REST surface's
// tool calls live here as data so in-process Edge-chain fixtures can arm it
// without binding a port; startREST just wires it onto a live Server. Arg
// names must MATCH the tool's declared inputSchema: stream_info / enqueue /
// poll take `stream`, trust_getScore takes `entityId` — a wrong-name door
// answers the tool's arg gate instead of the tool.
// (security round 57, #601) ONE ROW SHAPE, ONE TOOL NAME PER ROUTE.
//
// A row used to be {method, path, handler}, with the tool name spelled inside
// the handler closure: nothing could answer "which capability does this route
// need?" without reading 18 closures, and `vant api routes` answered the
// question by listing MCP TOOL names instead (a command that described a
// different surface than the one it named). Now the row NAMES its tool, the
// handler is built from that name, and the capability is DERIVED from the same
// write classifier the MCP chain uses - a route cannot declare one thing and
// dispatch another, because there is only one name.
//
// `args(req)` maps the request onto the tool's declared inputSchema. Arg names
// must MATCH that schema: stream_info / enqueue / poll take `stream`,
// trust_getScore takes `entityId` — a wrong-name door answers the tool's arg
// gate instead of the tool.
function _restRow(method, path, tool, args) {
    return {
        method,
        path,
        tool,
        args: args || null,
        handler: async (req, res) => {
            const mapped = typeof args === 'function' ? args(req || {}) : {};
            return res.json(await require('./mcp').execute(tool, mapped));
        },
    };
}

const REST_ROUTES = [
    _restRow('get', '/streams', 'stream_list'),
    _restRow('post', '/streams', 'stream_create', (r) => r.body || {}),
    _restRow('get', '/streams/:id', 'stream_info', (r) => ({ stream: r.params.id })),
    _restRow('post', '/streams/:id/enqueue', 'stream_enqueue', (r) => ({ ...(r.body || {}), stream: r.params.id })),
    _restRow('post', '/streams/:id/poll', 'stream_poll', (r) => ({ ...(r.body || {}), stream: r.params.id })),
    _restRow('get', '/brain', 'brain_state'),
    _restRow('get', '/brain/ls', 'brain_list'),
    // (round 21) brain_load's LIVE schema is { brains } (required) — round 20
    // removed the dead earlier registration that took { name }, and this row
    // was never updated, so GET /brain/:name answered
    // MCP_INPUT_INVALID: missing required param: brains on every call. The
    // tool accepts a single string name in `brains`, so the route is one
    // word away from working.
    _restRow('get', '/brain/:name', 'brain_load', (r) => ({ brains: r.params.name })),
    _restRow('post', '/brain/:name', 'brain_save', (r) => ({ ...(r.body || {}), name: r.params.name })),
    // (issue #459) NO /health row: lib/server.js answers /health (and
    // /health?deep=1) in its built-in branch BEFORE the router is consulted,
    // so a REST_ROUTES health handler was unreachable — the dead second
    // shape behind one name. The built-in now names its face ('api' here,
    // 'server' on the bare door) and `?deep=1` is the vant_health verdict.
    _restRow('get', '/trust/score/:entity', 'trust_getScore', (r) => ({ entityId: r.params.entity })),
    _restRow('post', '/trust/record', 'trust_record', (r) => r.body || {}),
    _restRow('get', '/trust/leaderboard', 'trust_leaderboard'),
    _restRow('get', '/market/listings', 'market_search', (r) => r.query || {}),
    _restRow('post', '/market/list', 'market_list', (r) => r.body || {}),
    _restRow('post', '/market/bid', 'market_bid', (r) => r.body || {}),
    _restRow('post', '/market/trade', 'market_trade', (r) => r.body || {}),
    _restRow('get', '/market/stats', 'market_stats'),
    _restRow('get', '/market/listing/:id', 'market_get', (r) => ({ listingId: r.params.id })),
];

const REST_ROUTE_METHODS = ['get', 'post', 'put', 'delete'];

/**
 * The route table's own contract, checked before a single row is mounted.
 *
 * #601's point: an authorisation map that lives only in each handler's code
 * is an authorisation map that will drift - "the first route added without a
 * check is the finding". So the table is validated as DATA, at boot, and a
 * table that fails validation refuses to mount rather than serving a route
 * nobody has classified:
 *
 *   - a row must name its method (a known verb), a path (leading '/'), and a
 *     TOOL that is actually registered (a route onto an unregistered tool is
 *     dead on arrival - the exact shape round 21 found),
 *   - a (method, path) pair may appear once,
 *   - the capability is DERIVED from the tool through the same classifier the
 *     MCP chain runs, so a declared value cannot disagree with the dispatch.
 *
 * `rows` is injectable so the validator itself can be graded against a bent
 * table (tests/rest-route-table.test.js) without breaking the real one.
 */
function validateRouteTable(rows = REST_ROUTES) {
    const problems = [];
    const out = [];
    const seen = new Set();
    let tools = null;
    for (const r of rows) {
        if (!r || typeof r !== 'object') { problems.push('a route row is not an object'); continue; }
        const method = String(r.method || '').toLowerCase();
        const id = (method ? method.toUpperCase() : '?') + ' ' + String(r.path || '?');
        if (!REST_ROUTE_METHODS.includes(method)) problems.push(id + ': unknown method');
        if (!String(r.path || '').startsWith('/')) problems.push(id + ': path must start with "/"');
        if (seen.has(id)) problems.push(id + ': registered twice');
        seen.add(id);
        if (typeof r.handler !== 'function') problems.push(id + ': has no handler');
        let capability = 'unknown';
        if (!r.tool) {
            problems.push(id + ': names no tool, so no capability can be derived');
        } else {
            if (!tools) {
                const mcp = require('./mcp');
                tools = new Set(mcp.listTools().map((t) => t.name));
            }
            if (!tools.has(r.tool)) problems.push(id + ': backs onto an unregistered tool ' + r.tool);
            capability = require('./mcp')._isMcpWriteMethod(r.tool) ? 'write' : 'read';
        }
        out.push({ method: method.toUpperCase(), path: r.path, tool: r.tool || null, capability });
    }
    return { ok: problems.length === 0, problems, rows: out };
}

/**
 * Default API instance
 */
const defaultApi = new API();

module.exports = {
    API,
    create(options = {}) {
        return new API(options);
    },
    // (pass 271 e2e rung) the SHARED ride core — the relay_ride door verb
    // answers through this, so webhook and door can never drift apart.
    rideAnswer,
    execute(type, operation, context) {
        return defaultApi.execute(type, operation, context);
    },
    read(operation, context) {
        return defaultApi.read(operation, context);
    },
    write(operation, context) {
        return defaultApi.write(operation, context);
    },
    // Memory API
    memoryState(key, value, opts) { return defaultApi.memoryState(key, value, opts); },
    memoryRecall(key) { return defaultApi.memoryRecall(key); },
    memoryLearn(key, content, opts) { return defaultApi.memoryLearn(key, content, opts); },
    memoryQuery(key) { return defaultApi.memoryQuery(key); },
    memoryAddress(data, opts) { return defaultApi.memoryAddress(data, opts); },
    memoryLocate(barcode) { return defaultApi.memoryLocate(barcode); },
    memoryStats() { return defaultApi.memoryStats(); },
    memoryClear() { return defaultApi.memoryClear(); },
    call(type, operation, context) {
        return defaultApi.call(type, operation, context);
    },
    brain(name) {
        return defaultApi.brain(name);
    },
    brainCorpus() {
        return defaultApi.brainCorpus();
    },
    brainState() {
        return defaultApi.brainState();
    },
    brainList() {
        return defaultApi.brainList();
    },
    islands() {
        return defaultApi.islands();
    },
    islandsList() {
        return defaultApi.islandsList();
    },
    islandsGet(name) {
        return defaultApi.islandsGet(name);
    },
    islandsCreate(name, options) {
        return defaultApi.islandsCreate(name, options);
    },
    citationsList() {
        return defaultApi.citationsList();
    },
    citationsAdd(commit, context) {
        return defaultApi.citationsAdd(commit, context);
    },
    connectorList() {
        return defaultApi.connectorList();
    },

    // Trust API
    trustGetScore(entity) {
        const mcp = require('./mcp');
        return mcp.execute('trust_getScore', { entityId: entity });
    },
    trustRecord(entity, type, delta, note) {
        const mcp = require('./mcp');
        // trust_record's contract: entityId + type + positive(bool) + value ->
        // the delta maps honestly onto the tool's own vocabulary.
        return mcp.execute('trust_record', { entityId: entity, type, positive: delta >= 0, value: Math.abs(Number(delta) || 0), note });
    },
    trustLeaderboard() {
        const mcp = require('./mcp');
        return mcp.execute('trust_leaderboard', {});
    },
    trustCan(entity, permission) {
        const mcp = require('./mcp');
        // (round-20 audit) trust_can's schema is {entityId, action}; the
        // wrapper sent {entity, permission}, so every call through this API
        // answered MCP_INPUT_INVALID ('missing required param: entityId')
        // instead of a verdict. Same mis-wiring trust_record was already
        // corrected for.
        return mcp.execute('trust_can', { entityId: entity, action: permission });
    },

    // Market API
    marketList(type, data, context) {
        const mcp = require('./mcp');
        return mcp.execute('market_list', { type, ...data, context });
    },
    marketBid(title, data, context) {
        const mcp = require('./mcp');
        return mcp.execute('market_bid', { title, ...data, context });
    },
    marketSearch(filters) {
        const mcp = require('./mcp');
        return mcp.execute('market_search', filters);
    },
    marketTrade(listingId, buyerId, context) {
        const mcp = require('./mcp');
        return mcp.execute('market_trade', { listingId, buyerId, context });
    },
    marketStats() {
        const mcp = require('./mcp');
        return mcp.execute('market_stats', {});
    },

    frameworkStatus() {
        return defaultApi.frameworkStatus();
    },
    onBeforeExecute(fn) { defaultApi.onBeforeExecute(fn); },
    onAfterExecute(fn) { defaultApi.onAfterExecute(fn); },
    onError(fn) { defaultApi.onError(fn); },

    // Re-export sandbox
    get sandbox() { return _getSandbox(); },
    // ALL PROTECTED - require context.secret or config.VANT_API_KEY
    getMode(context) {
        const secret = config.apiKey(context);
        const auth = defaultApi.authenticate(secret);
        if (!auth.allowed) throw new errors.VantError('Unauthorized', { code: errors.CODES.AUTH_DENIED, retryable: false });
        return defaultApi.getMode();
    },
    setMode(mode, context) {
        // Allow internal mode setting without auth if context.internal is true
        if (context && context.internal) {
            defaultApi.setMode(mode);
            return;
        }
        const secret = config.apiKey(context);
        const auth = defaultApi.authenticate(secret);
        if (!auth.allowed) throw new errors.VantError('Unauthorized', { code: errors.CODES.AUTH_DENIED, retryable: false });
        defaultApi.setMode(mode);
    },
    getLayerStatus(context) {
        const secret = config.apiKey(context);
        const auth = defaultApi.authenticate(secret);
        if (!auth.allowed) throw new errors.VantError('Unauthorized', { code: errors.CODES.AUTH_DENIED, retryable: false });
        return defaultApi.getLayerStatus();
    },
    isOperationAllowed(operationType, context) {
        const secret = config.apiKey(context);
        const auth = defaultApi.authenticate(secret);
        if (!auth.allowed) throw new errors.VantError('Unauthorized', { code: errors.CODES.AUTH_DENIED, retryable: false });
        return defaultApi.isOperationAllowed(operationType, context);
    },
    getStatus(context) {
        const secret = config.apiKey(context);
        const auth = defaultApi.authenticate(secret);
        if (!auth.allowed) throw new errors.VantError('Unauthorized', { code: errors.CODES.AUTH_DENIED, retryable: false });
        return defaultApi.getStatus();
    },
    async init(context) {
        const secret = config.apiKey(context);
        const auth = defaultApi.authenticate(secret);
        if (!auth.allowed) throw new errors.VantError('Unauthorized', { code: errors.CODES.AUTH_DENIED, retryable: false });
        return defaultApi.init();
    },
    detectMode,
    setSecret(secret, context) {
        // Allow bootstrap - no auth needed if no secret configured yet
        const current = defaultApi.getAuthStatus();
        if (!current.secretSet) { defaultApi.setSecret(secret); return; }
        const key = config.apiKey(context);
        const auth = defaultApi.authenticate(key);
        if (!auth.allowed) throw new errors.VantError('Unauthorized', { code: errors.CODES.AUTH_DENIED, retryable: false });
        defaultApi.setSecret(secret);
    },
    requireAuth(required, context) {
        const key = config.apiKey(context);
        const auth = defaultApi.authenticate(key);
        if (!auth.allowed) throw new errors.VantError('Unauthorized', { code: errors.CODES.AUTH_DENIED, retryable: false });
        defaultApi.requireAuth(required);
    },
    authenticate(secret, context) {
        const key = config.apiKey(context);
        const auth = defaultApi.authenticate(key);
        if (!auth.allowed) throw new errors.VantError('Unauthorized', { code: errors.CODES.AUTH_DENIED, retryable: false });
        return defaultApi.authenticate(secret);
    },
    getAuthStatus(context) {
        const secret = config.apiKey(context);
        const auth = defaultApi.authenticate(secret);
        if (!auth.allowed) throw new errors.VantError('Unauthorized', { code: errors.CODES.AUTH_DENIED, retryable: false });
        return defaultApi.getAuthStatus();
    },

    // REST MCP server - use lib/server.js
    async startMCP({ port = 3457 } = {}) {
        const { Server } = require('./server');
        const mcp = require('./mcp');

        const server = new Server({ port, face: 'mcp' });

        // A vant_call target is what actually runs; unwrap it (depth 8, same
        // as lib/mcp.js) before the tier/existence check.
        const resolveCallTarget = (tool, args, depth = 0) => {
            if (tool !== 'vant_call' || depth >= 8) return tool;
            if (!args || typeof args !== 'object') return tool;
            const inner = args.name;
            if (typeof inner !== 'string' || !inner) return tool;
            const innerArgs = (args.args && typeof args.args === 'object') ? args.args : {};
            return resolveCallTarget(inner, innerArgs, depth + 1);
        };

        // (mcp.requireKey parity) /mcp/exec obeys the mcp.requireKey gate:
        // the shared API key (x-api-key or Authorization: Bearer). Identity
        // tokens (vguest_ / vopcap_ / vant_) are NOT accepted here: they carry
        // a guest role, a seat allowlist or an RLS subject that only the real
        // MCP door binds. Validating one here without that binding would run
        // the call unrestricted, and mcp.execute has no context for the guest
        // authority guards. Returns true when it answered.
        const requireKeyRefusal = (req, res) => {
            if (config.mcpRequireKey() !== 'true') return false;
            const header = req.headers || {};
            const xApiKey = typeof header['x-api-key'] === 'string' ? header['x-api-key'].trim() : '';
            const authz = typeof header.authorization === 'string' ? header.authorization.trim() : '';
            const bearer = /^Bearer\s+/i.test(authz) ? authz.replace(/^Bearer\s+/i, '').trim() : '';
            const apiKey = xApiKey || bearer || undefined;
            const remote = req.socket && req.socket.remoteAddress;
            const authResult = new (require('./auth').Auth)().validateAttempt(apiKey, remote);
            if (authResult.reason === 'ip_blocked') {
                // `until` is the persisted wall stamp of a vaf block (a row that
                // must survive a restart); only the Retry-After display reads it.
                const nowWall = clock.nowWall();
                const until = typeof authResult.until === 'number' && Number.isFinite(authResult.until)
                    ? authResult.until : nowWall;
                const wait = Math.max(1, Math.ceil((until - nowWall) / 1000));
                res.writeHead(403, { 'Retry-After': String(wait), 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ error: 'Too many failed authentication attempts - retry later', code: 'BLOCKED_IP', retryAfterSeconds: wait }));
                return true;
            }
            if (!authResult.valid) {
                const identity = [xApiKey, bearer].find((v) => /^(vguest_|vopcap_|vant_)/.test(v));
                const message = identity
                    ? 'this face does not accept identity tokens (operator seat token, guest token, or habitat token) - use the shared API key; the MCP door accepts them'
                    : (authResult.reason || 'Unauthorized');
                res.writeHead(401, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ jsonrpc: '2.0', error: { code: -32600, message }, id: null }));
                return true;
            }
            return false;
        };

        // Add MCP routes with security chain
        server.route('/mcp/tools', (req, res) => {
            // (vant#684) this face is external: list the exposed surface only.
            res.json({ tools: mcp.listTools({ door: true }) });
        }, 'get');

        const mcpExecHandler = async (req, res) => {
            // Auth first: a malformed body must not become a 400 oracle for an
            // unauthenticated caller when mcp.requireKey is on.
            if (requireKeyRefusal(req, res)) return;
            let input;
            try {
                input = require('./tool-payload').parse(req.rawBody || '', { where: 'the REST MCP door body' });
            } catch (parseErr) {
                const status = errors.httpStatusFor(parseErr);
                return res.status(status >= 400 && status < 500 ? status : 400).json({
                    jsonrpc: '2.0',
                    error: {
                        code: -32700,
                        message: parseErr.code === 'E_TOOL_PAYLOAD_TOO_LARGE'
                            ? 'Request body too large'
                            : 'Invalid JSON body',
                        reason: parseErr.code || null
                    },
                    id: null
                });
            }
            if (!input || typeof input !== 'object' || Array.isArray(input)) {
                return res.status(400).json({
                    jsonrpc: '2.0',
                    error: { code: -32600, message: 'Invalid Request: body must be a JSON object' },
                    id: null
                });
            }
            const tool = input.tool || input.method;
            const args = input.args !== undefined ? input.args : (input.params !== undefined ? input.params : {});
            if (typeof tool !== 'string' || !tool.trim()) {
                return res.status(400).json({
                    jsonrpc: '2.0',
                    error: { code: -32600, message: 'Invalid Request: tool or method must be a non-empty string' },
                    id: null
                });
            }
            // (vant#684) A tool outside the effective tier answers exactly as
            // an unknown one, so this face is not an existence oracle.
            if (typeof mcp.isToolExposed === 'function') {
                if (!mcp.isToolExposed(tool)) return res.json({ result: { error: 'not found', tool } });
                const target = resolveCallTarget(tool, args);
                if (!mcp.isToolExposed(target)) return res.json({ result: { error: 'not found', tool: target } });
            }
            const result = await mcp.execute(tool, args);
            res.json({ result });
        };
        mcpExecHandler.rawBody = true;
        server.route('/mcp/exec', mcpExecHandler, 'post');
        await server.listen();

        const bound = server._server && server._server.address && server._server.address();
        const actualPort = bound && typeof bound === 'object' ? bound.port : port;
        return { port: actualPort, url: 'http://localhost:' + actualPort, server };
    },

    // REST API server - all REST endpoints live here
    async startREST({ port = 3456, rows = REST_ROUTES } = {}) {
        const { Server } = require('./server');

        // (#601) the table is validated BEFORE a single row is mounted: a
        // route nobody classified never reaches the wire. `rows` is the seam
        // the boot refusal is graded through; the real table is the default.
        const table = validateRouteTable(rows);
        if (!table.ok) {
            throw new errors.VantError('REST route table refused: ' + table.problems.join('; '), {
                code: errors.CODES.CONFIG_INVALID, retryable: false
            });
        }

        const server = new Server({ port, face: 'api' });
        // Mount the validated rows before the listener opens, so no request
        // can land in the gap between listen() and route registration.
        for (const r of rows) server.route(r.path, r.handler, r.method);
        await server.listen();

        const bound = server._server && server._server.address && server._server.address();
        const actualPort = bound && typeof bound === 'object' ? bound.port : port;
        return { port: actualPort, url: 'http://localhost:' + actualPort, server };
    },

    // The published route table (method, path, tool, derived capability).
    // `vant api routes` prints this; tests grade it. Validation problems ride
    // along so a caller can refuse to trust a bent table.
    routeTable(rows = REST_ROUTES) {
        return validateRouteTable(rows);
    },

    // Start both REST and MCP servers (all mode)
    async startAll({ apiPort = 3456, mcpPort = 3457 } = {}) {
        const api = await this.startREST({ port: apiPort });
        const mcp = await this.startMCP({ port: mcpPort });
        return { api, mcp };
    }
};

// ==================== MULTIBRAIN STACK SUPPORT ====================

/**
 * Get API stats from all brains in the stack
 * @returns {Object} Combined API info
 */
function getStackAPIStatus() {
    const brain = require('./brain');
    const stack = brain.getStack();
    const results = {
        source: 'stack',
        brains: stack,
        byBrain: {}
    };

    for (const brainName of stack) {
        try {
            // Each member is probed in its own active context; pushBrain() was
            // a no-op for a stacked name and removeBrain() popped the wrong row.
            results.byBrain[brainName] = typeof brain.withActiveBrain === 'function'
                ? brain.withActiveBrain(brainName, () => ({ status: 'ok' }))
                : { status: 'ok' };
        } catch (e) {
            results.byBrain[brainName] = { error: e.message };
        }
    }

    return results;
}

module.exports.getStackAPIStatus = getStackAPIStatus;
module.exports.REST_ROUTES = REST_ROUTES;
module.exports.validateRouteTable = validateRouteTable;


// ==================== THE RELAY FACE (r/2 — webhook-native) ================
/**
 * Vant Relay — the r/2 face (prd-relay.md v0.2.1). NOT a module of its own:
 * the ruling (recorded in labs/tasks/log/, pass 236) is that the relay has no
 * house in lib/ — it is composed OUT OF the existing webhook/door transports:
 *
 *   intake      = lib/webhooks.js (HMAC-verified routes, replay gate, 1 MiB
 *                 cap) — the relay registers ONE route, exactly like a crew
 *                 node does; the gate IS the route's HMAC secret.
 *   outbound    = lib/network.fetch (SSRF IP wall, DNS-rebinding refusal,
 *                 circuit breaker, system:true transport).
 *   envelope    = lib/encrypt.js (Encrypt.encrypt/decrypt AES-256-GCM,
 *                 Encrypt.hmacSign/hmacVerify — zero new crypto, crew-bus
 *                 precedent).
 *   dispatch    = the pod's OWN MCP door (127.0.0.1 POST /mcp/exec) — the
 *                 door's full auth chain stays the single authority.
 *   boot        = vant.startFull/startHeadless mount this face when the
 *                 relay posture is ON; the dashboard is a SECONDARY
 *                 consumer of the same r/2 wire (web/kit).
 *
 * THE WIRE (r/2, one registered POST route, path `relay`):
 *   header  X-Signature-256: HMAC-SHA256 hex over the RAW UTF-8 body bytes.
 *   body    { event: 'relay.hop' | 'relay.ride', from, ts, nonce,
 *             payload, v: { major: 2 } }  (crew-bus envelope shape)
 *   relay.hop  payload = { origin, path, ct }  — forward, answer rides the
 *             ack back (ack.reply.raw verbatim).
 *   relay.ride payload = { ct } — the e2e envelope opens with the pod's
 *             channel key; inner = { nonce, bearer?, body } dispatches to
 *             the door; the door's answer re-envelopes and rides the ack.
 * The hop face stays BLIND: gate secret spent at verification, hop bodies
 * only ever ciphertext. The ride endpoint opens its envelope with this
 * pod's channel key and re-seals the answer.
 */

const rErrors = require('./error');

const RELAY_CONTRACT = 'r/2';
const RELAY_ROUTE = 'relay';              // webhooks path: POST /relay
const RELAY_SOURCE = 'vant-relay';
const RELAY_SIGNATURE_HEADER = 'X-Signature-256';
const RELAY_EVENT_HOP = 'relay.hop';
const RELAY_EVENT_RIDE = 'relay.ride';
// (pass 254) the Traveler — the ENTERPRISE router object (the industrial
// lane's counterpart in prd-automation.md): a schema-versioned,
// content-addressed state packet riding 'relay.travel'. The face mirrors
// the kit's law as a PLAIN COPY (the pod never requires web/), and the
// fresh suite pins the copy to kit head (tests/traveler.test.js).
const RELAY_EVENT_TRAVEL = 'relay.travel';
const RELAY_TRAVEL_VERSION = 'tr/1';
const RELAY_TRAVEL_KNOWN = ['tr/1', 'tr/0'];
const RELAY_WIRE_MAJOR = 2;
const RELAY_HOP_TIMEOUT_MS = 15000;
// (repo lint gate) built from char codes to avoid the no-control-regex rule -
// the same convention lib/vaf.js uses; semantics match /[\x00-\x1f]/.
const _RELAY_HAS_CONTROL_CHARS = new RegExp(
    '[' + String.fromCharCode(0) + '-' + String.fromCharCode(31) + ']',
    'u'
);
const RIDE_NONCE_TTL_MS = 10 * 60 * 1000;
const RIDE_NONCE_CAP = 4096;
// Edge-answer parity: the outbound hop answer is capped at 512 KiB (the r/2
// MAX_CTEXT) and 4xx/5xx answers ride the ack raw instead of becoming UPST.
const RELAY_HOP_ANSWER_CAP = 512 * 1024;
const RELAY_HOP_UNREACHABLE_ERROR = 'The hop target could not be reached.';
const RELAY_HOP_BODY_CAP_ERROR = 'The hop target answered beyond the body cap.';
const RELAY_FORWARD_STATUSES = Object.freeze(Array.from({ length: 200 }, (_, i) => 400 + i));
// Traveler structural-law constants mirrored from web/kit/contracts/traveler-contract.js.
const RELAY_TRAVEL_ADDRESS_VERSION = 2;
const RELAY_TRAVEL_MAX_CTEXT = 524288;
const RELAY_TRAVEL_STEP_MAX = 512;
const RELAY_TRAVEL_SIGNER_MAX = 64;
const RELAY_TRAVEL_PRINCIPAL_RE = /^[A-Za-z0-9_-]{1,64}$/;

let _eventMod = null;
function _rEmit(event, data) {
    if (!_eventMod) {
        try { _eventMod = require('./event'); } catch (e) { return; }
    }
    if (_eventMod && _eventMod.emit) _eventMod.emit(event, data);
}

function _truthy(v) { return v === true || v === 'true' || v === 1 || v === '1'; }

function _relayConfig() {
    const config = require('./config');
    return {
        get enabled() { return _truthy(config.get('relay.enabled')); },
        get gateKey() {
            const k = config.get('relay.gateKey');
            return (typeof k === 'string' && k.length >= 16) ? k : null;
        },
        get channelKey() {
            const k = config.get('relay.channelKey');
            return (typeof k === 'string' && k.length >= 16) ? k : null;
        },
        get allowPrivate() {
            return _truthy(config.get('relay.allowPrivateOrigins'));
        },
        get intranet() {
            return _truthy(config.get('relay.intranetOrigins'));
        }
    };
}

/** (pass 270) THE ORIGIN POLICY — one resolver, three postures (order =
 *  widening):
 *
 *  1. PUBLIC (default): https:// origins only; outbound rides the standing
 *     SSRF wall (private IPs, DNS rebinding, cloud metadata refused).
 *  2. INTRANET (relay.intranetOrigins true, the LAN-scope posture): plain
 *     http:// is admitted ONLY for private-LAN scopes (loopback / RFC1918 /
 *     IPv6 ULA — network.isPrivateLanIP is the law). The SSRF wall STAYS
 *     scoped: the privateLan fetch policy still refuses link-local (cloud
 *     metadata), multicast and 0.0.0.0 — a pod on a LAN can relay to its
 *     neighbors without becoming a LAN prober.
 *  3. LAB ESCAPE (relay.allowPrivateOrigins true): the full pre-270 escape,
 *     unchanged — http anywhere + skipDomainCheck. Host posture, never a
 *     default.
 *
 *  Typed refusal is E_RELAY_BAD_ORIGIN in every refusal branch (one
 *  language); exported for the test pins. */
function _relayOriginPolicy(origin, cfg) {
    const refusal = (error) => ({ ok: false, code: 'E_RELAY_BAD_ORIGIN', error });
    if (typeof origin !== 'string' || !origin.length) return refusal('an origin is required.');
    let u = null;
    try { u = new URL(origin); } catch (e) { return refusal('the origin does not parse.'); }
    const scheme = u.protocol.replace(/:$/, '');
    if (scheme === 'https') return { ok: true, policy: 'refuse' };
    if (cfg.allowPrivate) return { ok: true, policy: 'off' };
    if (cfg.intranet) {
        if (scheme !== 'http') return refusal('plain ' + scheme + ': is never admitted (intranet posture scopes plain http to LAN scopes; https for the open wire).');
        const network = require('./network');
        if (typeof network.isPrivateLanIP === 'function' && network.isPrivateLanIP(u.hostname)) {
            return { ok: true, policy: 'privateLan' };
        }
        return refusal('http origin is not a private-LAN scope (intranet posture admits loopback/RFC1918; https-only for the open wire).');
    }
    return refusal('https-only origins (relay.intranetOrigins scopes loopback/RFC1918 LAN lanes; relay.allowPrivateOrigins opens the full lab escape).');
}

// ---- counters (liveness: about FLOW, never a ledger) ----------------------
const _relayStats = {
    startedAt: clock.nowWall(),
    hopsServed: 0,
    hopsForwarded: 0,
    gateRefused: 0,
    ridesServed: 0,
    rideDecodeRefused: 0,
    ridesReplayed: 0,
    rideClockRefused: 0,
    upstreamRefs: 0
};

// ==================== A RIDE NONCE ASKS THE CLOCK GUARD (vant#637) =========
// The ride nonce TTL is a freshness decision: a nonce stops being a replay
// guard when its entry expires. A FORWARD step expires every entry early and a
// captured ride is admitted again. The guard samples wall against monotonic
// time and refuses while they disagree, so a ride is refused with a typed code
// instead of being admitted on a moved clock.
//
// The guard is created lazily and re-created when the clock SOURCE changes, so
// a test that installs `clock.fake()` gets a fresh baseline.
let _rideClockGuard = null;
let _rideClockGuardSource = null;

function _rideClockTrust(decision) {
    const clockGuard = require('./clock-guard');
    const src = clock.source();
    if (!_rideClockGuard || src !== _rideClockGuardSource) {
        _rideClockGuard = clockGuard.createGuard();
        _rideClockGuardSource = src;
    }
    try {
        _rideClockGuard.assertTrusted(decision);
        return { trusted: true };
    } catch (e) {
        return { trusted: false, code: e.code, details: e.details || {} };
    }
}

/** Test seam: drop the guard so the next decision takes a fresh baseline. */
function _resetRideClockGuard() {
    _rideClockGuard = null;
    _rideClockGuardSource = null;
}

/**
 * The ride replay decision, in one place: the clock first, then the nonce map.
 * A moved clock refuses by name (`E_RIDE_CLOCK_UNTRUSTED`) instead of letting a
 * forward step expire the entry and admit a captured ride.
 *
 * @param {string} nonceName
 * @returns {{ok: boolean, code?: string, jumpMs?: number, capacity?: boolean}}
 */
function _rideReplayDecision(nonceName) {
    const trust = _rideClockTrust('a ride nonce TTL check');
    if (!trust.trusted) {
        return { ok: false, code: 'E_RIDE_CLOCK_UNTRUSTED', jumpMs: trust.details.jumpMs };
    }
    const touched = _relayNonceTouched(nonceName);
    if (touched === 'replay') return { ok: false, code: 'E_RIDE_REPLAY' };
    if (touched === 'full') return { ok: false, code: 'E_RIDE_REPLAY', capacity: true };
    return { ok: true };
}

/** Record a fresh nonce. Returns 'replay' when the nonce is already live,
 *  'full' when the live table is at the cap (fail closed: never evict a live
 *  entry, because that would admit the evicted nonce again), or null. */
let _relayNonceSource = null;
function _relayNonceTouched(nonce) {
    const src = clock.source();
    if (src !== _relayNonceSource) {
        _relayNonces.clear();
        _relayNonceSource = src;
    }
    const now = _now();
    const seen = _relayNonces;
    for (const [n, exp] of seen) if (exp <= now) seen.delete(n);
    if (seen.has(nonce)) return 'replay';
    if (seen.size >= RIDE_NONCE_CAP) return 'full';
    seen.set(nonce, now + RIDE_NONCE_TTL_MS);
    return null;
}
// seen-nonce map: monotonic TTL deadlines; bounded by RIDE_NONCE_CAP
const _relayNonces = new Map();

// ---- envelope law (Pure AOxcrypt: lib/encrypt is the ONLY crypto canon) ---
function relayEnvelope(payload, channelKey) {
    const Encrypt = require('./encrypt').default;
    // (vant#598) The r/2 envelope shape is a FROZEN contract (`web/kit`,
    // ENVELOPE_RE_SOURCE below): 32-hex salt first. The v2 at-rest record
    // header would break every peer's shape check, so the wire asks for the
    // legacy record by name. Decrypt reads either.
    return Encrypt.encrypt(String(payload), channelKey, { envelope: 'legacy' });
}
function relayOpenEnvelope(ct, channelKey) {
    const Encrypt = require('./encrypt').default;
    return Encrypt.decrypt(String(ct), channelKey);
}

// ---- dispatch: the pod's OWN door (loopback POST, door auth intact) -------
let _doorTransport = null;
function setDoorTransport(fn) { _doorTransport = (typeof fn === 'function') ? fn : null; }
function _loopbackDoorTransport() {
    return async ({ bearer, body }) => {
        const http = require('http');
        const config = require('./config');
        let host = String(config.mcpBindAddress() || '127.0.0.1').replace(/^\[|\]$/g, '');
        if (host === '0.0.0.0' || host === '::' || host === '*') host = '127.0.0.1';
        const port = parseInt(config.mcpPort(), 10) || 3457;
        const payload = JSON.stringify(body);
        // (vant#617) THE HOP ANSWER CAP COMES FROM THE POLICY. The old reader
        // stopped APPENDING at 1 MiB mid-stream but answered `ok: true` with a
        // partial body: measured pre-fix, a 1,572,908-byte door answer became
        // 1,077,088 chars that no longer parse as JSON, reported as success.
        // A partial body is never an answer, so the hop REFUSES typed instead.
        const answerCap = limits.capOf('rest.body').bytes;
        return await new Promise((resolve) => {
            let settled = false;
            const finish = (v) => { if (settled) return; settled = true; resolve(v); };
            const req = http.request({
                host, port, path: '/mcp/exec', method: 'POST', timeout: RELAY_HOP_TIMEOUT_MS,
                headers: Object.assign({ 'content-type': 'application/json',
                    'content-length': Buffer.byteLength(payload) },
                    bearer ? { Authorization: 'Bearer ' + bearer } : null)
            }, (res) => {
                let data = '';
                res.setEncoding('utf8');
                res.on('data', (c) => {
                    if (settled) return;
                    data += c;
                    if (data.length > answerCap) {
                        try { req.destroy(); } catch (e) { /* already closed */ }
                        finish({ ok: false, status: 413, body: '',
                            error: 'door answer exceeds ' + answerCap + ' chars (limits: rest.body) - the hop refused a partial body' });
                    }
                });
                res.on('end', () => finish({ ok: res.statusCode >= 200 && res.statusCode < 300, status: res.statusCode, body: data }));
            });
            req.on('timeout', () => req.destroy(new Error('door timeout')));
            req.on('error', (e) => finish({ ok: false, status: 0, body: '', error: e.message }));
            req.end(payload);
        });
    };
}
function _getDoorTransport() { return _doorTransport || _loopbackDoorTransport(); }

// ---- the two dispatch handlers (subscribed at mount) ----------------------

/** relay.hop: this pod IS the relay — forward and answer. */
async function _dispatchHop(ctx) {
    const { body, _dispatchState } = ctx;
    try {
        const payload = body && body.payload;
        const frame = (payload && typeof payload === 'object' && !Array.isArray(payload)) ? payload : null;
        const origin = frame ? frame.origin : null;
        const path = frame ? frame.path : null;
        const ct = frame ? frame.ct : null;
        const cfg = _relayConfig();
        // (pass 270) THE ORIGIN POLICY (the posture ends here, typed):
        // https-only public / scoped-LAN intranet / full lab escape.
        const policy = _relayOriginPolicy(origin, cfg);
        if (!policy.ok) {
            _relayStats.gateRefused++;
            _dispatchState.reply = { ok: false, code: policy.code, error: policy.error };
            return;
        }
        const refusePath = () => {
            _relayStats.gateRefused++;
            _dispatchState.reply = { ok: false, code: 'E_RELAY_BAD_PATH', error: 'rooted, sane path required.' };
        };
        if (!path || typeof path !== 'string' || !path.startsWith('/') || path.length > 512
            || path.includes('..') || _RELAY_HAS_CONTROL_CHARS.test(path)) {
            refusePath();
            return;
        }
        try {
            const base = new URL(origin);
            if (new URL(path, base).origin !== base.origin) { refusePath(); return; }
        } catch (_e) {
            refusePath();
            return;
        }
        if (!ct || typeof ct !== 'string' || ct.length > (1024 * 512)) {
            _relayStats.gateRefused++;
            _dispatchState.reply = { ok: false, code: 'E_RELAY_NEEDS_ENVELOPE', error: 'the hop body must be an AES-256-GCM envelope < 512 KiB.' };
            return;
        }
        // Encrypted tx is the DEFAULT (the law survived the r/1 -> r/2 move):
        // a hop body that is not an ENVELOPE shape (salt:iv:tag:cipher hex,
        // lib/encrypt.js canon) is a typed refusal, never a downgrade.
        if (!new RegExp('^[0-9a-f]{32}:[0-9a-f]{24,32}:[0-9a-f]{32}:[0-9a-f]{2,}$').test(ct)) {
            _relayStats.gateRefused++;
            _dispatchState.reply = { ok: false, code: 'E_RELAY_NEEDS_ENVELOPE', error: 'hop ct is not an envelope shape (salt:iv:tag:cipher) - plaintext never hops.' };
            return;
        }
        // OUTBOUND = lib/network.fetch: the SSRF IP wall, DNS-rebinding
        // refusal and circuit breaker are ALREADY there — nothing here does
        // its own networking.
        const network = require('./network');
        const t0 = _now();
        let raw = null;
        try {
            // (pass 270) The origin policy's posture dial IS the fetch dial:
            //   refuse    -> the standing SSRF wall (default)
            //   privateLan-> LAN carve-out, link-local/multicast STILL refused
            //   off       -> the lab escape (skipDomainCheck, unchanged)
            raw = await network.fetch(origin + path, {
                method: 'POST',
                // (r/2 SEALED hop-LAST-MILE) the hop forward rides the
                // payload's seal beside the ct when the sender shipped one:
                // the last mile into a POD's own webhook route stays
                // credentialed even though a middlebox holds no gate key —
                // the seal is the credential the rider sealed with ITS own
                // key, and every pod in the verify set honors it. No seal,
                // no change: the bare { ct } forward stays byte-exact.
                body: JSON.stringify((frame && frame.seal && typeof frame.seal === 'object') ? { ct, seal: frame.seal } : { ct }),
                headers: { 'content-type': 'application/json' },
                timeout: RELAY_HOP_TIMEOUT_MS,
                // Edges forward any non-3xx answer raw; allowStatus keeps the
                // 4xx/5xx body instead of turning it into NETWORK_HTTP_ERROR.
                allowStatus: RELAY_FORWARD_STATUSES,
                maxBodyChars: RELAY_HOP_ANSWER_CAP,
                circuit: true,
                system: true,
                cache: false,
                skipDomainCheck: policy.policy === 'off',
                internalPolicy: policy.policy === 'privateLan' ? 'privateLan' : 'refuse'
            });
        } catch (e) {
            _relayStats.upstreamRefs++;
            const capped = e && e.code === 'NETWORK_BODY_TOO_LARGE';
            _dispatchState.reply = {
                ok: false,
                code: 'E_RELAY_UPST',
                error: capped ? RELAY_HOP_BODY_CAP_ERROR : RELAY_HOP_UNREACHABLE_ERROR,
                ms: _now() - t0
            };
            return;
        }
        const rawText = (typeof raw === 'string') ? raw : String(raw);
        // network.fetch bounds the answer by UTF-16 characters; the edges
        // bound by UTF-8 bytes. Refuse a multibyte body over 512 KiB of bytes
        // that still fit under the character cap.
        if (Buffer.byteLength(rawText, 'utf8') > RELAY_HOP_ANSWER_CAP) {
            _relayStats.upstreamRefs++;
            _dispatchState.reply = {
                ok: false, code: 'E_RELAY_UPST', error: RELAY_HOP_BODY_CAP_ERROR, ms: _now() - t0
            };
            return;
        }
        _relayStats.hopsForwarded++;
        _relayStats.hopsServed++;
        const hopMs = _now() - t0;
        _rEmit('relay:hop:served', { origin, bytes: rawText.length, ms: hopMs, timestamp: Date.now() });
        _dispatchState.reply = { ok: true, raw: rawText, ms: hopMs };
    } catch (_e) {
        _dispatchState.reply = { ok: false, code: 'E_RELAY_UPST', error: RELAY_HOP_UNREACHABLE_ERROR };
    }
}

/** relay.ride: this pod is the ENDPOINT — open, check, dispatch to the door. */
async function _dispatchRide(ctx) {
    const { body, _dispatchState } = ctx;
    const payload = body && body.payload;
    const ct = (payload && typeof payload === 'object') ? payload.ct : null;
    // (pass 271 e2e rung) ONE LAW, BOTH FACES: the webhook dispatch and the
    // relay_ride door verb share this exact answer core — the ride rules
    // (decode, replay, dispatch, re-seal) can never drift between faces.
    _dispatchState.reply = await rideAnswer(ct);
}

/**
 * (pass 271 e2e rung, prd-relay.md §5) THE RIDE CORE: open the sealed e2e
 * envelope with this pod's channel key, ride the inner door call through
 * the REAL door transport, and re-seal the answer. Shared by the webhook
 * relay.ride dispatch AND the relay_ride door verb. Returns a reply-capable
 * ack object: { ok:true, rode:true, ct } or { ok:false, code, error } from
 * the typed E_RIDE_* family — never an HTTP class, never silent.
 * @param {string|null} ct the AES-256-GCM envelope (Encrypt canon)
 */
async function rideAnswer(ct) {
    const cfg = _relayConfig();
    try {
        if (!cfg.enabled || !cfg.channelKey) {
            return { ok: false, code: 'E_RIDE_OFFLINE',
                error: 'the ride face is not bound: relay.enabled + relay.channelKey required (vant relay channel).' };
        }
        if (!ct || typeof ct !== 'string') {
            _relayStats.rideDecodeRefused++;
            return { ok: false, code: 'E_RIDE_DECODE', error: 'the ride expects the e2e envelope payload { ct }.' };
        }
        let inner = null;
        try {
            inner = JSON.parse(relayOpenEnvelope(ct, cfg.channelKey));
        } catch (e) {
            _relayStats.rideDecodeRefused++;
            return { ok: false, code: 'E_RIDE_DECODE',
                error: 'this ride could not open with this pod\'s channel key (wrong or stale).' };
        }
        const nonce = (inner && typeof inner === 'object') ? inner.nonce : null;
        if (!nonce || !/^[a-z0-9-]{16,64}$/i.test(nonce)) {
            _relayStats.rideDecodeRefused++;
            return { ok: false, code: 'E_RIDE_DECODE', error: 'ride inner payload needs a nonce (16-64 url-safe chars).' };
        }
        // (vant#637) A moved clock cannot answer the replay question.
        const replay = _rideReplayDecision(nonce);
        if (!replay.ok && replay.code === 'E_RIDE_CLOCK_UNTRUSTED') {
            _relayStats.rideClockRefused++;
            _rEmit('relay:ride:clock-untrusted', {
                code: replay.code,
                jumpMs: replay.jumpMs,
                timestamp: Date.now()
            });
            return { ok: false, code: 'E_RIDE_CLOCK_UNTRUSTED',
                error: 'this pod refuses a ride while its wall clock is untrusted: a clock step'
                    + ' could expire a nonce early and admit a replay.' };
        }
        if (!replay.ok && replay.capacity) {
            return { ok: false, code: 'E_RIDE_REPLAY',
                error: 'this pod ride replay table is full of live nonces - retry after the TTL window.' };
        }
        if (!replay.ok) {
            _relayStats.ridesReplayed++;
            return { ok: false, code: 'E_RIDE_REPLAY',
                error: 'this ride nonce was already used inside the TTL window - replays refuse.' };
        }
        // (pass 272, prd-relay.md §5 rung 2) CONTEXT-NONCE BINDING: the
        // ciphertext binds to the request context it was sealed FOR —
        // { origin, path } + the same nonce — verified client-side per
        // route and enforced here. A ctx-less (or nonce-mismatched) ride
        // is a DOWNGRADE attempt, refused typed, never salvaged.
        const ctx = (inner && typeof inner === 'object') ? inner.ctx : null;
        if (!ctx || typeof ctx !== 'object'
            || typeof ctx.origin !== 'string' || ctx.origin.length < 1 || ctx.origin.length > 253
            || typeof ctx.path !== 'string' || !/^\//.test(ctx.path) || ctx.path.length > 512
            || ctx.nonce !== nonce) {
            _relayStats.rideDecodeRefused++;
            return { ok: false, code: 'E_RIDE_DECODE',
                error: 'ride refuses its downgrade by construction: the seal must bind its context ctx { origin, path, nonce:nonce } (prd-relay.md §5 rung 2).' };
        }
        const innerBody = inner.body;
        if (!innerBody || typeof innerBody !== 'object' || !(typeof innerBody.tool === 'string' || typeof innerBody.method === 'string')) {
            _relayStats.rideDecodeRefused++;
            return { ok: false, code: 'E_RIDE_DECODE', error: 'ride body must carry a tool/method call.' };
        }
        const up = await _getDoorTransport()({
            bearer: (typeof inner.bearer === 'string' && inner.bearer) ? inner.bearer : null,
            body: innerBody
        });
        if (!up || !up.ok || typeof up.body !== 'string') {
            return { ok: false, code: 'E_RIDE_DISPATCH', error: 'the door could not be reached or answered nothing.' };
        }
        _relayStats.ridesServed++;
        _rEmit('relay:ride:served', { bytes: up.body.length, timestamp: Date.now() });
        // (pass 272) the ANSWER binds to the request nonce too: the client
        // opens it and refuses any record whose nonce ≠ the nonce it sent
        // (the W1 lesson from pass 268 — a swapped or replayed answer can
        // no longer be spliced into a different request).
        return { ok: true, rode: true, ct: relayEnvelope(JSON.stringify({ nonce, answer: up.body }), cfg.channelKey) };
    } catch (e) {
        return { ok: false, code: 'E_RIDE_DISPATCH', error: e.message };
    }
}

// ---- the interface-handler bridge (pass 237, §3.3) ------------------------
// sync / lost / call: typed families that TRANSLATE onto the door's
// existing verbs - the webapp hands INTENT, the face spends its own gate
// and pod-realm bearer; auth, tunneling, trimming all handled HERE so
// front-end or back-end code never rolls their own door plumbing.
// Errors: E_RIDE_* family reused on purpose - the bridge IS a ride, only
// one refusal language per door disposition.

// ---- the Traveler law (plain copy of web/kit/contracts/traveler-contract.js) --
// mirrors the kit exactly: opaque hex address, ledger append-only with
// ascending seq, seq == ledger length, known-schema set, rizer never
// guesses forward. Structural only; identity-by-content stays sender-side.
function _travelerShapeRel(t) {
    if (!t || typeof t !== 'object' || Array.isArray(t)) return 'E_TRAVELER_SHAPE';
    if (typeof t.tr !== 'string' || RELAY_TRAVEL_KNOWN.indexOf(t.tr) === -1) {
        return (typeof t.tr === 'string' && /^tr\//.test(t.tr)) ? 'E_TRAVELER_SCHEMA' : 'E_TRAVELER_SHAPE';
    }
    if (t.av !== undefined && t.av !== RELAY_TRAVEL_ADDRESS_VERSION) return 'E_TRAVELER_SHAPE';
    if (t.signers !== undefined) {
        if (t.av !== RELAY_TRAVEL_ADDRESS_VERSION) return 'E_TRAVELER_SHAPE';
        if (!Array.isArray(t.signers) || t.signers.length === 0 || t.signers.length > RELAY_TRAVEL_SIGNER_MAX) {
            return 'E_TRAVELER_SHAPE';
        }
        const seen = [];
        for (const s of t.signers) {
            if (typeof s !== 'string' || !RELAY_TRAVEL_PRINCIPAL_RE.test(s) || seen.indexOf(s) !== -1) {
                return 'E_TRAVELER_SHAPE';
            }
            seen.push(s);
        }
    }
    if (typeof t.id !== 'string' || !/^[0-9a-f]{16,64}$/.test(t.id)) return 'E_TRAVELER_ADDRESS';
    if (!t.slots || typeof t.slots !== 'object' || Array.isArray(t.slots)) return 'E_TRAVELER_SHAPE';
    if (JSON.stringify(t.slots).length > RELAY_TRAVEL_MAX_CTEXT) return 'E_TRAVELER_SHAPE';
    if (!Array.isArray(t.steps) || t.steps.length === 0 || t.steps.length > RELAY_TRAVEL_STEP_MAX) {
        return 'E_TRAVELER_STEP';
    }
    let lastSeq = 0;
    for (const s of t.steps) {
        if (!s || typeof s !== 'object' || typeof s.op !== 'string'
            || !Number.isFinite(s.seq) || s.seq !== lastSeq + 1) return 'E_TRAVELER_STEP';
        lastSeq = s.seq;
    }
    if (typeof t.seq === 'number' && t.seq !== t.steps.length) return 'E_TRAVELER_STEP';
    return null;
}

function _travelerToDoor(t) {
    // the r/2 bridge translates onto the door's EXISTING verbs: the packet
    // lands as one brain_write record, schema-stamped, id-named (hex, so
    // the door's own name sanitation has nothing to fear).
    return [{ tool: 'brain_write', args: {
        name: 'traveler-' + t.id + '-tr' + (String(t.tr).endsWith('1') ? '1' : String(t.tr).slice(3)) + '.json',
        content: JSON.stringify(t),
        format: 'json'
    } }];
}

const RELAY_BRIDGE_FAMILIES = Object.freeze({
    // keyed BY THE WIRE EVENT (the face dispatches by envelope event string)
    'relay.sync': {
        // entries land through the door's EXISTING brain_write
        guard(payload) {
            const msg = 'sync expects { name, content, format? } (or { entries: [..] } of those).';
            if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return msg;
            const entries = Array.isArray(payload.entries) && payload.entries.length ? payload.entries : null;
            if (entries) {
                if (entries.length > 64) return 'sync batch is limited to 64 entries.';
                const entryOk = (en) => en && typeof en === 'object' && !Array.isArray(en)
                    && typeof en.name === 'string' && typeof en.content === 'string';
                return entries.every(entryOk) ? null : msg;
            }
            return (typeof payload.name === 'string' && typeof payload.content === 'string') ? null : msg;
        },
        toDoor(payload) {
            const entries = Array.isArray(payload.entries) && payload.entries.length
                ? payload.entries : [payload];
            return entries.slice(0, 64).map((en) => ({
                tool: 'brain_write',
                args: { name: en.name, content: en.content, format: en.format }
            }));
        }
    },
    'relay.lost': {
        // the beacon: the door's own posture truth answers WHERE one stands
        guard(payload) {
            return (payload && typeof payload === 'object' || payload === undefined) ? null
                : 'lost takes {} or { hint: <string> } (context rides nothing - the door answers posture).';
        },
        toDoor() {
            return [{
                tool: 'context_heartbeat',
                args: { action: 'status' }
            }, {
                tool: 'brain_current',
                args: {}
            }];
        }
    },
    'relay.call': {
        // the api bridge: any door tool call
        guard(payload) {
            return (payload && typeof payload === 'object' && !Array.isArray(payload)
                && (typeof payload.tool === 'string' || typeof payload.method === 'string')) ? null
                : 'call expects { tool | method, args? } - the door verifies the rest.';
        },
        toDoor(payload) {
            return [{ tool: payload.tool || payload.method, args: payload.args }];
        }
    },
    // (pass 254) the Traveler family: the enterprise router object lands
    // through the r/2 bridge. guard = the kit's structural law (plain
    // copy, parity-pinned to kit head); toDoor = the door's brain_write
    // record slot, id-named so the ledger is address-greppable.
    'relay.travel': {
        guard(payload) {
            return _travelerShapeRel(payload) || null;
        },
        toDoor(payload) {
            return _travelerToDoor(payload);
        }
    }
});

async function _dispatchBridge(event, payload, extra) {
    const family = RELAY_BRIDGE_FAMILIES[event];
    if (!family) {
        return { ok: false, code: 'E_RELAY_UNKNOWN_EVENT', error: 'unknown relay event (bridge: relay.sync | relay.lost | relay.call).' };
    }
    const guardErr = family.guard(payload);
    if (guardErr) {
        _relayStats.rideDecodeRefused++; // same door-disposition counter: they share the door
        return { ok: false, code: 'E_RIDE_DECODE', error: guardErr };
    }
    const bearer = (extra && typeof extra.bearer === 'string' && extra.bearer) ? extra.bearer : null;
    let up = null;
    for (const doorCall of family.toDoor(payload)) {
        up = await _getDoorTransport()({ bearer, body: doorCall });
        if (!up || !up.ok || typeof up.body !== 'string') {
            return { ok: false, code: 'E_RIDE_DISPATCH', error: 'the door could not be reached for ' + doorCall.tool + ' or answered nothing.' };
        }
        let parsed = null;
        try { parsed = JSON.parse(up.body); } catch (e) { parsed = null; }
        // the door's typed refusals travel BOTH bands: top-level (plain
        // transport errors) and IN-BAND (the jsonrpc result payload's own
        // { error } — the mcp executor answers its refusals in-band). Either
        // way the bridge surfaces them typed as E_RIDE_DISPATCH; an in-band
        // refusal answered as a clean ok:true would be the lie that hides
        // an append-only reversal behind a delivered ack.
        const parsedResult = (parsed && typeof parsed === 'object' && parsed.result && typeof parsed.result === 'object')
            ? parsed.result : null;
        // A refusal can ride parsed.error, result.error, or an explicit
        // in-band marker (isError / ok:false / truncated) with no error
        // string. All three mean the door said no: never report success.
        const resultMarker = parsedResult
            && (parsedResult.isError === true || parsedResult.ok === false || parsedResult.truncated === true);
        const bandErr = (parsed && parsed.error)
            ? parsed.error
            : (parsedResult && parsedResult.error)
                ? parsedResult.error
                : (resultMarker
                    ? (parsedResult.code || parsedResult.reason || parsedResult.message || 'refused')
                    : null);
        if (bandErr) {
            return { ok: false, code: 'E_RIDE_DISPATCH', error: 'the door refused ' + doorCall.tool + ': ' + (typeof bandErr === 'string' ? bandErr : JSON.stringify(bandErr)) };
        }
    }
    let answer = null;
    try { answer = JSON.parse(up.body); } catch (e) { answer = up.body; }
    return { ok: true, rode: true, family: event, answer };
}

// ---- mount / unmount (the POSTURE, called from the boot) ------------------

let _mounted = null;   // { registered, subscriptions: [handler…] } | null

function relayStatus() {
    const cfg = _relayConfig();
    return {
        contract: RELAY_CONTRACT,
        flavor: 'headless-pod-relay',
        enabled: cfg.enabled,
        mounted: !!_mounted,
        gateReady: !!cfg.gateKey,
        channelReady: !!cfg.channelKey,
        allowPrivate: cfg.allowPrivate,
        intranet: cfg.intranet,
        route: 'POST /' + RELAY_ROUTE,
        events: [RELAY_EVENT_HOP, RELAY_EVENT_RIDE],
        stats: { ..._relayStats }
    };
}

/**
 * Idempotent mount from the boot (vant.startFull / startHeadless) when
 * relay.enabled is ON with a gate key. Registers the webhook route (the
 * HMAC secret IS the gate) + subscribes the two dispatch handlers + starts
 * the webhook server on its configured port. Mount without posture is a
 * no-op (OFF is first-class).
 */
function relayMount(opts = {}) {
    const cfg = _relayConfig();
    if (!cfg.enabled) return relayStatus();
    if (!cfg.gateKey) {
        // fail-closed: the posture is ON but no gate secret — nothing binds
        return relayStatus();
    }
    if (_mounted) return relayStatus();
    const webhooks = require('./webhooks');
    // (pass 236 live-fire) The dispatch is the route's AWAITED hook: the
    // plain event.emit fires handlers without awaiting promises, so an
    // async relay hop/ride completed AFTER the ack - the sender never got
    // the reply. The hook runs before the ack; the event.emit stays as
    // the system-wide OBSERVABILITY feed (never dispatches - no double
    // hops).
    const webhooksEvent = require('./event');
    const dispatchHook = async (body) => {
        const ds = { dispatched: 0 };
        if (!body || typeof body !== 'object') {
            return { ok: false, code: 'E_RELAY_UNKNOWN_EVENT', error: 'the relay route expects a JSON envelope.' };
        }
        if (body.event === RELAY_EVENT_HOP) await _dispatchHop({ body, _dispatchState: ds });
        else if (body.event === RELAY_EVENT_RIDE) await _dispatchRide({ body, _dispatchState: ds });
        else if (body.event === 'relay.sync' || body.event === 'relay.lost' || body.event === 'relay.call' || body.event === RELAY_EVENT_TRAVEL) {
            ds.reply = await _dispatchBridge(body.event, body.payload, { bearer: (body.payload && body.payload.bearer) });
        }
        else return { ok: false, code: 'E_RELAY_UNKNOWN_EVENT', error: 'unknown relay event (relay.hop | relay.ride | relay.sync | relay.lost | relay.call | relay.travel).' };
        return ds.reply;
    };
    webhooks.register({
        name: RELAY_ROUTE,
        source: RELAY_SOURCE,
        eventKeyExpr: 'event',
        signatureHeader: RELAY_SIGNATURE_HEADER,
        secret: cfg.gateKey,
        replyCapable: true,
        dispatch: dispatchHook,
        // (r/2 SEALED lane, prd-relay.md §2.2) THE KEYLESS LAST MILE: the
        // route verifies seals as its second credential lane. The paired
        // rider holds ONLY the channel key (the binding moment's one-time
        // delivery) - never the gate key - so the verify set is BOTH: the
        // gate key (pod/crew senders) AND the channel key (the paired
        // sovereign browser sealing a ride/hop). A valid seal over the ct
        // skips the header law; everything else unchanged.
        sealMode: true,
        sealKeys: [cfg.gateKey, cfg.channelKey].filter((k) => typeof k === 'string' && k.length >= 16),
        // (wave v15) The serving boot publishes its own liveness counters on
        // the unauthenticated /info/relay metadata route (flow counts only,
        // never secrets), so `vant relay status` reports the counters of the
        // process that actually serves rides instead of its own zeros.
        liveInfo: () => ({ stats: { ..._relayStats } })
    });
    const unknownHandler = () => { /* observability only - dispatch is the awaited hook */ };
    webhooksEvent.on('webhook:' + RELAY_EVENT_HOP, unknownHandler);
    webhooksEvent.on('webhook:' + RELAY_EVENT_RIDE, unknownHandler);
    _mounted = { subscriptions: [unknownHandler, unknownHandler] };
    // webhook transport's own port/bind posture; tests pin port via opts
    const server = webhooks.startServer(typeof opts.port === 'number' ? opts.port : undefined);
    _mounted.server = server;
    _rEmit('relay:mounted', { route: 'POST /' + RELAY_ROUTE, contract: RELAY_CONTRACT, timestamp: Date.now() });
    return relayStatus();
}

/** Unmount (test seam / posture flip): drop subscriptions + close the
 * webhook server (a posture flip is a restart in production; this seam
 * exists for the fresh suite to come up and go down cleanly). */
async function relayUnmount() {
    if (!_mounted) return;
    const event = require('./event');
    event.off && event.off('webhook:' + RELAY_EVENT_HOP, _mounted.subscriptions[0]);
    event.off && event.off('webhook:' + RELAY_EVENT_RIDE, _mounted.subscriptions[1]);
    const server = _mounted.server;
    _mounted = null;
    if (server && typeof server.close === 'function') {
        await new Promise((resolve) => server.close(() => resolve()));
    }
}

// ---- the CLIENT seam: send an envelope THROUGH a relay (any client) -------
/**
 * Compose the crew-shaped r/2 envelope, HMAC-sign the raw bytes, post to a
 * relay's webhook route, return the merged ack. This is the function the
 * dashboard edge / CLI / tests bind to — the sender-side of the wire.
 *
 * @param {string} relayUrl - relay intake root, e.g. http://127.0.0.1:3467
 * @param {string} gateKey  - the RELAY's gate secret (shared at pairing)
 * @param {object} payload  - { origin, path, ct } (hop) or { ct } (ride)
 * @param {{event?: 'relay.hop'|'relay.ride', from?: string, timeout?: number}} opts
 */
async function relaySend(relayUrl, gateKey, payload, opts = {}) {
    if (typeof gateKey !== 'string' || gateKey.length < 16) {
        throw new rErrors.VantError('E_RELAY_GATE_REQUIRED: relaySend needs the relay gate secret (>= 16 chars) - signed envelopes only, no anonymous hops',
            { code: 'E_RELAY_GATE_REQUIRED', statusCode: 400, retryable: false });
    }
    const Encrypt = require('./encrypt').default;
    const network = require('./network');
    const eventName = opts.event || 'relay.hop';
    // (r/2 SEALED lane, prd-relay.md §2.2) opts.seal === true composes the
    // browser-rider credential: the seal rides INSIDE the payload, binding
    // HMAC-SHA256(gateKey, ct) + a freshness ts to the ct bytes themselves.
    // A sealMode receiver (webhook transport / Pages intake) verifies the
    // seal and skips the header law, so the sender omits the header in
    // this mode - the seal IS the credential. The caller's payload is not
    // mutated (the sealed clone ships, not the caller's object).
    const wirePayload = (opts.seal === true && payload && typeof payload.ct === 'string')
        ? Object.assign({}, payload, {
            seal: { sig: Encrypt.hmacSign(String(payload.ct), gateKey), ts: Date.now() }
        })
        : payload;
    const envelope = {
        event: eventName,
        from: opts.from || 'vant-client',
        ts: Date.now(),
        nonce: (require('crypto').randomBytes(16).toString('hex')),
        payload: wirePayload,
        v: { major: RELAY_WIRE_MAJOR }
    };
    const raw = JSON.stringify(envelope);
    const url = String(relayUrl || '').replace(/\/+$/, '') + '/' + RELAY_ROUTE;
    const headers = { 'content-type': 'application/json' };
    if (opts.seal !== true) headers[RELAY_SIGNATURE_HEADER] = Encrypt.hmacSign(raw, gateKey);
    const data = await network.fetch(url, {
        method: 'POST',
        body: raw,
        headers,
        timeout: typeof opts.timeout === 'number' ? opts.timeout : RELAY_HOP_TIMEOUT_MS,
        circuit: true,
        system: true,
        cache: false,
        // loopback/private relays (lab) ride the explicit escape; the
        // default stays the transport's full DNS/private-IP posture
        skipDomainCheck: opts.insecure === true
    });
    let ack = null;
    try { ack = JSON.parse(data); } catch (e) { ack = { received: false, rawError: String(data).slice(0, 200) }; }
    return { ok: !!(ack && ack.received), reply: (ack && ack.reply !== undefined) ? ack.reply : null, ack };
}

// rd helper retired with the rewired byte accounting above
const relay = {
    // contract + truth
    CONTRACT: RELAY_CONTRACT, ROUTE: RELAY_ROUTE, EVENT_HOP: RELAY_EVENT_HOP,
    EVENT_RIDE: RELAY_EVENT_RIDE, WIRE_MAJOR: RELAY_WIRE_MAJOR,
    EVENT_TRAVEL: RELAY_EVENT_TRAVEL, TRAVEL_VERSION: RELAY_TRAVEL_VERSION,
    TRAVEL_KNOWN: RELAY_TRAVEL_KNOWN, TRAVEL_SHAPE_LAW: _travelerShapeRel,
    ENVELOPE_RE_SOURCE: '^[0-9a-f]{32}:[0-9a-f]{24,32}:[0-9a-f]{32}:[0-9a-f]{2,}$',
    RIDE_NONCE_TTL_MS, RIDE_NONCE_CAP,
    status: relayStatus,
    mount: relayMount,
    unmount: relayUnmount,
    // the interface-handler bridge (pass 237)
    BRIDGE_FAMILIES: RELAY_BRIDGE_FAMILIES ? Object.keys(RELAY_BRIDGE_FAMILIES) : [],
    dispatchBridge: _dispatchBridge,
    // the mount options surface (port pin for isolated tests)
    _mountOptsDefaults: {},
    envelope: relayEnvelope,
    openEnvelope: relayOpenEnvelope,
    send: relaySend,
    // dispatch handlers (exported for the fresh suite + MCP relay_status tool)
    _dispatchHop, _dispatchRide, dispatchHop: _dispatchHop, dispatchRide: _dispatchRide,
    // door seam
    setDoorTransport: setDoorTransport,
    _loopbackDoorTransport,
    _setMountedState: (v) => { _mounted = v; },
    _getMountedState: () => _mounted,
    // documented seams
    _stats: () => _relayStats,
    _resetStats: () => { for (const k of Object.keys(_relayStats)) _relayStats[k] = 0; _relayStats.startedAt = clock.nowWall(); },
    _resetNonces: () => { _relayNonces.clear(); _relayNonceSource = null; }
};
module.exports.relay = relay;
module.exports.relayStatus = function relayStatusShortcut() { return relayStatus(); };
// (pass 270) the origin-policy resolver, exposed for the policy pins
module.exports._relayOriginPolicy = _relayOriginPolicy;
// (vant#637) the ride clock refusal: a fresh baseline for a pin, and the count
module.exports._resetRideClockGuard = _resetRideClockGuard;
module.exports._rideReplayDecision = _rideReplayDecision;
module.exports._relayStats = _relayStats;
