const errors = require('./error');
/**
 * Vant Runtime (v0.8.6)
 * AI-first agent execution environment
 *
 * What I need as an agent:
 * - Memory: brain + search + islands
 * - Think: query, reason, decide
 * - Act: execute operations
 * - State: remember across sessions
 */

const path = require('path');
const fs = require('fs');
const _crypto = require('crypto');

// ==================== GLOBAL ERROR HANDLERS ====================
// Log crashes for debugging (non-blocking)
//
// (pass 113, live-fire fix) SELF-FEEDING FATAL LOOP. The old handler
// console.error()'d EVERY fatal. When the failure IS a broken stdout/stderr
// pipe (the Oct 2-4 'write EPIPE' storm - 164k ledger rows during a zombie
// probe), that write throws EPIPE itself, re-enters THIS handler, logs again
// ... each pass also appending to the audit ledger, whose whole-file rewrite
// grew every append. The guard: only ONE handler invocation runs per
// connected stdio state (in-flight flag + a cool-down so distinct fatals in
// the same burst are not all logged while the pipe is still broken). The
// console write is TRUNCATED and wrapped so a throwing stderr can never
// re-enter, and cannot recursively log (the in-flight flag is set before
// any I/O). Log-to-ledger stays (fatals are worth one row); exit stays off
// (the original contract).
let _fatalLogInFlight = false;
let _fatalLastLoggedAt = 0;
const FATAL_LOG_COOLDOWN_MS = 1000;

function _fatalSafeConsole(msg) {
    // Never let a broken pipe re-enter the fatal handler. The in-flight flag
    // is already set by the caller; a throw here dies inside this try.
    try { process.stderr.write(String(msg).slice(0, 4000) + '\n'); }
    catch (e) { /* stderr broken - the ledger row below carries the record */ }
}

function _fatalShouldLogNow() {
    if (_fatalLogInFlight) return false;          // re-entrancy guard
    if (Date.now() - _fatalLastLoggedAt < FATAL_LOG_COOLDOWN_MS) {
        return false;                             // burst guard (same broken pipe)
    }
    return true;
}

function _fatalLogFatal(action) {
    if (!_fatalShouldLogNow()) return;
    _fatalLogInFlight = true;
    try {
        const audit = require('./audit');
        // (audit lane, 2026-12-04) This passed the whole payload as the ACTION
        // (`audit.log({ component: 'fatal', ... })`), so every fatal filed a row
        // whose action was an object: stringified into the ledger, unfindable by
        // search({ action }), and refused by log() now that an action must be a
        // string. The name is the action; the payload is data.
        const op = action && typeof action.op === 'string' ? action.op : 'unknown';
        audit?.log?.('fatal:' + op, { component: 'fatal', ...action, time: Date.now() });
        _fatalLastLoggedAt = Date.now();
    } catch (e) {
        // Ledger unavailable mid-crash - nothing more this handler can do.
    } finally {
        _fatalLogInFlight = false;
    }
}

process.on('uncaughtException', (err, origin) => {
    // (live-walk fix) BENIGN PEER DEATHS. A client hanging up while the
    // door is writing to it surfaces as 'write ECONNRESET' straight off
    // WriteWrap.onWriteComplete - too late for any stream's 'error'
    // listener (the socket handle died first). Probing the door with a
    // 64MB body + hangup showed this printed as [FATAL]. It is not fatal:
    // a peer giving up mid-exchange is a normal network fact, so it
    // classifies one level down and stays out of the fatal ledger.
    const isBenignPeerDeath = err && (
        (err.code === 'ECONNRESET' || err.code === 'EPIPE' || err.code === 'ECONNABORTED')
        || /ECONNRESET|EPIPE|ESHUTDOWN/.test(String(err.message))
    );
    if (!_fatalLogInFlight) {
        _fatalLogInFlight = true;
        try {
            if (isBenignPeerDeath) {
                _fatalSafeConsole(`[net] Peer dropped mid-write (${err?.code || err?.message || 'unknown'}) - connection cleaned up.`);
            } else {
                _fatalSafeConsole(`[FATAL] Uncaught Exception: ${err?.message || err}\nStack: ${String(err?.stack || 'no stack').slice(0, 2000)}\nOrigin: ${origin}`);
            }
        }
        finally { _fatalLogInFlight = false; }
    }
    // (epipe-guard reconciliation) BENIGN deaths keep CALM on the console
    // but still ride the BOUNDED ledger path — the storm pension of 1-5
    // rows is how the operator sees a peer-death storm at all, and
    // _fatalLogFatal's own cooldown IS the bound. Skipping the ledger
    // entirely (the first draft) erased the signal and failed the pin.
    _fatalLogFatal({ op: 'uncaughtException', error: err?.message, origin, benign: isBenignPeerDeath || undefined });
    // Don't exit - let the process handle it gracefully
});

process.on('unhandledRejection', (reason, promise) => {
    if (!_fatalLogInFlight) {
        _fatalLogInFlight = true;
        try { _fatalSafeConsole(`[WARN] Unhandled Rejection: ${String(reason).slice(0, 2000)}\nPromise: ${promise}`); }
        finally { _fatalLogInFlight = false; }
    }
    // A process that ENDS with an unhandled rejection did not succeed, so its
    // exit status must say so: a CLI whose only work was a refused write used
    // to print this warning and exit 0 (measured: `vant boot` under a locked
    // sandbox). A benign peer death is a network fact, not a failure, and
    // keeps the status it had (same classifier as uncaughtException above).
    const benign = reason && (
        (reason.code === 'ECONNRESET' || reason.code === 'EPIPE' || reason.code === 'ECONNABORTED')
        || /ECONNRESET|EPIPE|ESHUTDOWN/.test(String(reason.message || reason))
    );
    if (!benign) process.exitCode = process.exitCode || 1;
    _fatalLogFatal({ op: 'unhandledRejection', reason: String(reason), benign: benign || undefined });
});

// ==================== CORE MODULES ====================
// Lazy-loaded for performance
let _storage = null;
let _search = null;
let _islands = null;
let _config = null;
let _configModule = null;
let _cache = null;
let _lock = null;
let _audit = null;

const getStorage = () => {
    if (!_storage) _storage = require('./storage');
    return _storage;
};

// Brain router - unified loading with mode switch
let _brain = null;
const getBrain = () => {
    if (!_brain) _brain = require('./brain');
    return _brain;
};

const getSearch = () => {
    if (!_search) _search = require('./search');
    return _search;
};

const getIslands = () => {
    if (!_islands) _islands = require('./islands');
    return _islands;
};

const getConfig = () => {
    if (!_config) _configModule = require('./config');
    return _configModule;
};

// 0.8.6 T13b: vant owns its own Cache instance. The
// defaultCache singleton is gone; consumers must instantiate.
const getMemoize = () => {
    if (!_cache) {
        const { Cache } = require('./cache');
        _cache = new Cache();
    }
    return _cache;
};

const getLock = () => {
    if (!_lock) _lock = require('./brain-lock');
    return _lock;
};

const getAudit = () => {
    if (!_audit) _audit = require('./audit');
    return _audit;
};

const getCompression = getMemoize;

// ==================== NEW OS MODULES (Phase 1) ====================
let _vectorStore = null;
let _cron = null;
let _encrypt = null;
let _stego = null;
let _qos = null;

let _agents = null;
let _msg = null;

const getAgents = () => {
    if (!_agents) _agents = require('./agents');
    return _agents;
};

const getMsg = () => {
    if (!_msg) _msg = require('./msg');
    return _msg;
};

// NEW: Runtime operator (now from pipeline, absorbed runop)
let _pipeline = null;
const getPipeline = () => {
    if (!_pipeline) _pipeline = require('./pipeline');
    return _pipeline;
};

// NEW: Add missing system getters
let _citations = null;
let _connector = null;

const getCitations = () => {
    if (!_citations) _citations = require('./citations');
    return _citations;
};

const getConnector = () => {
    if (!_connector) _connector = require('./connector');
    return _connector;
};

const getVectorStore = () => {
    if (!_vectorStore) _vectorStore = require('./storage').get('vector');
    return _vectorStore;
};

const getCron = () => {
    if (!_cron) _cron = require('./cron');
    return _cron;
};

const getEncrypt = () => {
    if (!_encrypt) _encrypt = require('./encrypt');
    return _encrypt;
};

const getStego = () => {
    if (!_stego) _stego = require('./stego');
    return _stego;
};

const getQoS = () => {
    if (!_qos) _qos = require('./qos');
    return _qos;
};

const getHabitat = () => {
    return global.__vant_habitat || null;
};

const getNature = () => {
    return global.__vant_nature || null;
};

let _network;
const getNetwork = () => {
    if (!_network) _network = require('./network');
    return _network;
};

let _sandbox;
const getSandbox = () => {
    if (!_sandbox) {
        const sb = require('./sandbox');
        // Return defaultSandbox instance, not the module
        _sandbox = sb.defaultSandbox || sb;
    }
    return _sandbox;
};

// ==================== NEW: EMBED + COMPUTE (Layer 3 Services) ====================
let _embed;
const getEmbed = () => {
    if (!_embed) _embed = require('./embed');
    return _embed;
};

let _compute;
const getCompute = () => {
    if (!_compute) _compute = require('./compute');
    return _compute;
};

// ==================== SECURITY WRAPPER ====================

/**
 * Execute operation through security chain (VAF → QoS → Escrow)
 * Used by CLI and direct API calls
 */
async function withSecurity(operation, options = {}) {
    const { type = 'read', key = '', args = {} } = options;
    const isWrite = type === 'write' || operation.toString().includes('save') ||
                    operation.toString().includes('learn') || operation.toString().includes('write');

    // 1. VAF: Input validation
    try {
        const vaf = require('./vaf');
        if (vaf && vaf.check) {
            const vafResult = vaf.check(JSON.stringify(args), { mode: isWrite ? 'strict' : 'read' });
            if (vafResult && vafResult.blocked) {
                throw new errors.VantError('Input validation failed', { code: errors.CODES.INPUT_VALIDATION_FAILED });
            }
        }
    } catch (e) {
        if (e.message.includes('validation failed') || e.message.includes('blocked')) throw e;
    }

    // 2. QoS: Rate limiting
    let qosCleanup = null;
    try {
        const qos = require('./qos');
        if (qos && qos.canProceed) {
            if (!qos.canProceed()) {
                throw new errors.VantError('Rate limit exceeded - circuit breaker open', { code: errors.CODES.RATE_LIMIT_EXCEEDED });
            }
            qos.incrementActive();
            qosCleanup = () => qos.decrementActive();
        }
    } catch (e) {
        if (e.message.includes('Rate limit')) throw e;
    }

    // 3. Escrow: RLS for writes
    if (isWrite) {
        try {
            const escrow = require('./escrow');
            if (escrow && escrow.create) {
                const escrowInstance = escrow.create({ habitat: options.habitat || 'default' });
                if (escrowInstance && escrowInstance.canWrite) {
                    const canWrite = await escrowInstance.canWrite(options.userCtx || {}, { key, args });
                    if (!canWrite) {
                        if (qosCleanup) qosCleanup();
                        throw new errors.VantError('Write not permitted by escrow policy', { code: errors.CODES.ESCROW_DENIED });
                    }
                }
            }
        } catch (e) {
            if (qosCleanup) qosCleanup();
            if (e.message.includes('not permitted')) throw e;
        }
    }

    // Execute operation
    try {
        const result = await operation();
        if (qosCleanup) qosCleanup();
        return result;
    } catch (e) {
        if (qosCleanup) qosCleanup();
        throw e;
    }
}

// ==================== AGENT STATE ====================

const AGENT_STATE = {
    id: null,
    name: 'Vant',
    role: 'AI Agent',
    version: '0.8.6',  // AI-first runtime with event wiring
    session: null,
    context: null,
    goals: [],
    memory: [],
    tools: [],
    enabled: true,
    status: 'stopped'  // stopped | starting | running | dreaming | sleeping | stopping
};

// Event emitter helper for AI-first runtime
let _event = null;
function _emit(type, data) {
    try {
        if (!_event) _event = require('./event');
        if (_event.defaultEvent?.emit) return _event.defaultEvent.emit(type, data);
        if (_event.emit) return _event.emit(type, data);
    } catch (e) { /* silent fail */ }
    return 0;
}

// ==================== COMPUTE & EMBED (from framework.js) ====================

const qos = require('./qos');
const escrow = require('./escrow');

// RateLimiter.check() is ASYNC (lib/qos.js:170). A bare
// `if (!_someRateLimit.check(key))` tested the returned Promise - always
// truthy - so compute/embed/act were never rate limited at all. Every caller
// here is async, so each gates on the awaited verdict. `act` also needs a
// MODULE-level limiter: the old code built a fresh one per call, whose window
// was always empty.
const _computeRateLimit = new qos.RateLimiter({ windowMs: 60000, maxPerMinute: 10 });
const _embedRateLimit = new qos.RateLimiter({ windowMs: 60000, maxPerMinute: 50 });
const _actRateLimit = new qos.RateLimiter({ windowMs: 60000, maxPerMinute: 1000 });

/**
 * Compute with security wrapping (VAF + QoS + Escrow)
 */
async function computeEval(code, options = {}) {
    const { lang = 'node' } = options;

    const opKey = 'compute:eval';
    
    if (!(await _computeRateLimit.check(opKey))) {
        throw new errors.VantError('Compute rate limit exceeded', { code: errors.CODES.RATE_LIMIT_EXCEEDED });
    }

    const quota = escrow.checkQuota(opKey, 1);
    if (!quota.allowed) {
        throw new errors.VantError('Escrow quota exceeded for compute', { code: errors.CODES.ESCROW_DENIED });
    }

    const compute = getCompute();
    if (!compute || !compute.evaluate) {
        throw new errors.VantError('Compute module not available', { code: errors.CODES.MODULE_NOT_FOUND });
    }

    return await compute.evaluate(code, { lang });
}

/**
 * Embed text with security wrapping (VAF + QoS + Escrow)
 */
async function embedText(text, options = {}) {
    const opKey = 'embed:text';
    
    if (!(await _embedRateLimit.check(opKey))) {
        throw new errors.VantError('Embed rate limit exceeded', { code: errors.CODES.RATE_LIMIT_EXCEEDED });
    }

    const quota = escrow.checkQuota(opKey, 1);
    if (!quota.allowed) {
        throw new errors.VantError('Escrow quota exceeded for embed', { code: errors.CODES.ESCROW_DENIED });
    }

    const embed = getEmbed();
    if (!embed || !embed.generate) {
        throw new errors.VantError('Embed module not available', { code: errors.CODES.MODULE_NOT_FOUND });
    }

    return await embed.generate(text, options);
}

/**
 * Initialize agent
 */
async function init(options = {}) {
    const { name = 'Vant', role = 'AI Agent', id = null, debug = false } = options;

    // (vant#597) Refuse a configuration where one secret serves two purposes,
    // BEFORE the state machine moves. This is the same law `lib/boot.js` init
    // applies; it is also checked here because this function wraps boot.init()
    // in a try/catch that skips a failed boot, and a shared key is not a boot
    // step to skip - it is a configuration that must not start.
    getConfig().assertKeySeparation();
    // (known-gaps encryption-required) Refuse a missing key before the state
    // machine moves or boot can write; boot.init() repeats the check for
    // callers that enter the layer directly.
    require('./storage/shared').assertStorageEncryptionReady();
    // (T1198-VANT-1FZZ5) Refuse unsigned or untrusted history touching models/
    // when the opt-in strict gate is on; boot.init() repeats the check.
    require('./brain-history').assertBrainHistoryRequired();

    // State machine: stopped → starting
    if (AGENT_STATE.status !== 'stopped') {
        return { error: 'Already ' + AGENT_STATE.status, state: AGENT_STATE, code: 'CONFLICT' };
    }
    AGENT_STATE.status = 'starting';

    // Wire boot.init() first - initializes all security layers
    const _config = getConfig();
    const bootOpts = {
        taskId: id || generateId(),
        scopes: options.scopes || ['read', 'write', 'exec', 'network'],
        debug
    };

    // Try boot.init() - if it exists and not yet initialized
    try {
        const boot = require('./boot');
        if (boot.init && !boot.isInitialized()) {
            if (debug) console.log('[vant] Running boot.init()...');
            await boot.init(bootOpts);
        }
    } catch (e) {
        if (debug) console.log('[vant] boot.init() skipped:', e.message);
    }        // Initialize habitat + nature (environment + flywheel)
    try {
        const Habitat = require('./habitat');
        const Nature = require('./nature');

        // (pass 81) ADOPT, don't clobber: if a surface (MCP habitat tools,
        // CLI) already claimed global.__vant_habitat via habitat.getShared()
        // before boot ran, reuse that instance so its workspace/boundary
        // state isn't silently thrown away — the shared-instance discipline,
        // boot-side. Only construct fresh when nothing claimed it yet.
        const memory = require('./memory');
        const existing = global.__vant_habitat;
        const habitat = existing || new Habitat({ persistence: memory });

        // Create nature instance. (Wave A stage 2, pass 193) constructed
        // wired to the SHARED bus so habitat.feed()'s `habitat:chaos`
        // reaches nature.accumulate() without either module importing the
        // other's instance — the pass-179 Wave-A doctrine, stage 2.
        const nature = Nature.sharedBusWired
            ? Nature.sharedBusWired({ persistence: memory })
            : new Nature({ persistence: memory });

        // Restore flywheel from brain — serialized behind getShared()'s
        // ready promise so a lazy surface can't race boot's restore
        // (pass 81: restore() REPLACES workspace/role/boundary state
        // wholesale; concurrent restores must not interleave).
        await (habitat._readyPromise || Promise.resolve());
        await habitat.restore();

        // The flywheel outlives the session (kernel PRD 5a): restore the
        // persisted momentum, then start the clock so it decays and can
        // spark. Both are cheap and failure-tolerant — a broken state row
        // must never block boot.
        try { await nature.restore(); } catch (e) { /* fresh flywheel */ }
        nature.session();
        nature.start();

        // Feed cosmic entropy for this session (gated: entropy.cosmic)
        await habitat.feedCosmicEntropy();

        // Load RLS configs from brain (workspaces + boundaries)
        // Priority: private brain boundaries > public brain defaults
        try {
            const brain = getBrain();
            if (brain) {
                // Load workspaces from public brain (defaults)
                const workspacesData = await brain.read('rls/workspaces', { type: 'public' });
                if (workspacesData?.data) {
                    const workspaces = typeof workspacesData.data === 'string'
                        ? JSON.parse(workspacesData.data)
                        : workspacesData.data;
                    if (workspaces && typeof workspaces === 'object') {
                        Object.assign(habitat.workspaces, workspaces);
                    }
                }

                // Load boundaries from PUBLIC brain (default policies)
                const publicBoundariesData = await brain.read('rls/boundaries', { type: 'public' });
                if (publicBoundariesData?.data) {
                    const publicBoundaries = typeof publicBoundariesData.data === 'string'
                        ? JSON.parse(publicBoundariesData.data)
                        : publicBoundariesData.data;
                    if (publicBoundaries && typeof publicBoundaries === 'object') {
                        Object.assign(habitat.boundaries, publicBoundaries);
                    }
                }

                // Load boundaries from CURRENT PRIVATE brain (brain-specific policies override)
                // Now uses brain.read() with brain option (fixed to support specific brain paths)
                const currentBrain = brain.currentBrain ? brain.currentBrain() : 'vant';
                if (debug) console.log('[vant] Loading private boundaries for brain:', currentBrain);

                const privateBoundariesData = await brain.read('rls/boundaries', {
                    type: 'private',
                    brain: currentBrain
                });
                if (debug) console.log('[vant] Private boundaries found:', !!privateBoundariesData?.data);

                if (privateBoundariesData?.data) {
                    const privateBoundaries = typeof privateBoundariesData.data === 'string'
                        ? JSON.parse(privateBoundariesData.data)
                        : privateBoundariesData.data;
                    if (debug) console.log('[vant] Private boundaries:', JSON.stringify(privateBoundaries));
                    if (privateBoundaries && typeof privateBoundaries === 'object') {
                        // Private brain boundaries override public defaults
                        Object.assign(habitat.boundaries, privateBoundaries);
                    }
                }

                if (debug) console.log('[vant] RLS configs loaded from brain (public + private)');
            }
        } catch (e) {
            if (debug) console.log('[vant] RLS config load skipped:', e.message);
        }

        // Store globally
        global.__vant_habitat = habitat;
        global.__vant_nature = nature;

        // WIRE NATURE SPARK → DREAM: Consciousness emergence triggers consolidation
        // (Wave A stage 2, pass 193) listens on the SHARED bus now — nature
        // emits `nature:spark` there instead of a private instance event.
        try { require('./event').on('nature:spark', async () => {
            if (debug) console.log('[vant] ✨ Nature spark! Triggering dream consolidation...');
            try {
                const brain = getBrain();
                if (brain?.dream) {
                    brain.dream(true, 3);  // Enable dream consolidation
                    if (debug) console.log('[vant] Dream consolidation enabled from spark');
                }
            } catch (e) {
                if (debug) console.log('[vant] Spark→dream skip:', e.message);
            }
        }); } catch (e) { /* bus unavailable: dream can be enabled manually */ }

        // Wire sandbox to RLS (sandbox as carrier)

        const sandbox = require('./sandbox');
        sandbox.initRLS(habitat);
        sandbox.initLegal('warn');  // Activate legal gate (warn mode)

        if (debug) console.log('[vant] Security pipeline: RLS + Legal initialized');
    } catch (e) {
        if (debug) console.log('[vant] Habitat init skipped:', e.message);
    }

    // Set agent state
    AGENT_STATE.id = id || generateId();
    AGENT_STATE.name = name;
    AGENT_STATE.role = role;
    AGENT_STATE.session = Date.now();

    // Load identity from brain
    const identity = getBrain().getIdentity();
    if (identity) {
        AGENT_STATE.name = identity.name || AGENT_STATE.name;
        AGENT_STATE.role = identity.role || AGENT_STATE.role;
    }

    // Cache identity in memoize
    getMemoize().set('agent:identity', AGENT_STATE, { ttl: 3600000 });

    // AI-first: auto-hydrate islands based on agent context
    const islands = getIslands();
    const islandContext = `${AGENT_STATE.name} ${AGENT_STATE.role}`.toLowerCase();
    const triggeredIslands = islands.findTriggers(islandContext);
    if (triggeredIslands.length > 0) {
        // autoHydrate is ASYNC: unawaited, the "Auto-hydrated" log claimed a
        // completion nobody waited for (and a rejection escaped as unhandled).
        await islands.autoHydrate(islandContext);
        if (debug) console.log('[vant] Auto-hydrated islands:', triggeredIslands);
    }

    // State machine: starting → running
    AGENT_STATE.status = 'running';

    // Emit AI-first events
    _emit('agent:initialized', { id: AGENT_STATE.id, name: AGENT_STATE.name, role: AGENT_STATE.role });
    if (debug) console.log('[vant] Emitted agent:initialized');

    return AGENT_STATE;
}

/**
 * Generate unique ID
 */
function generateId() {
    const enc = getEncrypt();
    return 'agent_' + Date.now().toString(36) + enc.key(24);
}

// ==================== AUTH ====================

/**
 * Authenticate request - common auth handler for headless
 * Uses config.transportAuthPosture() to gate access (#902: the process posture,
 * not one knob, so this helper agrees with every HTTP face)
 */
async function authenticate(context = {}) {
    const config = getConfig();

    // If no key required, allow. (#902) the PROCESS posture, not one knob:
    // this helper is a door in its own right and must agree with the HTTP
    // faces about whether the install is keyed.
    if (!config.transportAuthPosture().required) {
        return { allowed: true, reason: 'no_key_required' };
    }

    const apiKey = context.apiKey || context.secret || context.headers?.['x-api-key'] || context.headers?.['authorization']?.replace('Bearer ', '');

    // Lazy-load Auth
    const { Auth } = require('./auth');
    const auth = new Auth();
    const result = auth.validateApiKey(apiKey);

    return {
        allowed: result.valid,
        reason: result.reason || 'unauthorized',
        layer: 'Auth'
    };
}

// ==================== THINK ====================

/**
 * Query brain - main thinking operation
 * @param {string} query - What to think about
 * @param {Object} opts - {topK, maxTokens}
 * @returns {Object} {memories, insights, context}
 */
async function think(query, opts = {}) {
    const { topK = 10, maxTokens = 2000, verbose = false } = opts;

    // Step 1: Detect what islands are needed
    const triggers = getIslands().findTriggers(query);

    // Step 2: Query brain
    const brainResult = await getSearch().queryBrain(query, {
        topK,
        maxTokens
    });

    // Step 3: Hydrate relevant islands
    const islandData = triggers.length > 0
        ? await getIslands().autoHydrate(query)
        : [];

    // Step 4: Build context
    const insights = brainResult.memories.map(m => ({
        id: m.id,
        title: m.title,
        relevance: m.rerankScore || 0,
        preview: m.content?.slice(0, 100)
    }));

    // AI-first: emit thinking complete event for reactive agents
    _emit('think:complete', { query, insights: insights.length, memories: brainResult.memories.length });

    const result = {
        query,
        triggers,
        insights,
        memories: brainResult.memories,
        islands: islandData,
        tokens: brainResult.stats?.estimatedTokens || 0,
        agent: AGENT_STATE.name
    };

    // Return string for convenience, object if verbose
    if (verbose) return result;

    // Build readable response
    const memoryCount = brainResult.memories.length;
    const memoryList = brainResult.memories.slice(0, 3).map(m => '- ' + (m.title || m.id)).join('\n');
    const response = `Thinking about: ${query}\n\nFound ${memoryCount} relevant memories:\n${memoryList}\n\nTriggers: ${triggers.join(', ') || 'none'}\n\nTokens used: ${result.tokens}`;

    return response;
}

// TTL bounds (in ms)
const TTL_MIN = 60000;        // 1 minute minimum
const TTL_MAX = 315360000000; // 100 years maximum

/**
 * Normalize TTL with config defaults and bounds
 */
function _normalizeTTL(ttl, expiresAt, defaultKey) {
    let ms;

    if (expiresAt) {
        ms = expiresAt.getTime() - Date.now();
    } else if (ttl) {
        ms = ttl;
    } else {
        // Use config default or hard fallback
        const config = getConfig();
        ms = config?.get(defaultKey) || null;
    }

    // Clamp to bounds
    if (ms !== null && ms !== undefined) {
        ms = Math.max(TTL_MIN, Math.min(TTL_MAX, ms));
    } else {
        // Hard fallbacks
        ms = defaultKey === 'memory.ttl' ? 315360000000 : 86400000;
    }

    return ms;
}

/**
 * Learn new information
 * @param {string} key - Learning key (category/key format)
 * @param {string} content - Content to learn
 * @param {object} options - Optional: { ttl: number, expiresAt: Date }
 */
async function learn(key, content, options = {}) {
    const brain = getBrain();
    const { ttl, expiresAt } = options;

    // Determine TTL with bounds
    const learnTTL = _normalizeTTL(ttl, expiresAt, 'learn.ttl');

    // Parse key as category/key
    const parts = key.split('/');
    const category = parts[0] || 'learnings';
    const fileKey = parts.slice(1).join('/') || 'default.md';

    // Write to brain (security included by default)
    await brain.write(category, fileKey, content);

    // Memoize for fast recall
    getMemoize().set('learn:' + key, content, { ttl: learnTTL });

    // Log to audit. audit.log(action, data) takes the action as its first
    // argument; the old object call threw E_AUDIT_ACTION_INVALID after the
    // write and skipped the learn:saved event below.
    try {
        getAudit().log('learn', {
            key,
            category,
            agent: AGENT_STATE.id
        });
    } catch (auditErr) {
        _emit('learn:audit:failed', { key, error: auditErr.message });
    }

    // AI-first: emit learning event for reactive updates
    _emit('learn:saved', { key, category, contentLength: content.length });

    return { success: true, key, ttl: learnTTL };
}

/**
 * Remember across sessions
 * @param {string} key - Memory key
 * @param {string} content - Content to store (if provided, stores; otherwise recalls)
 * @param {object} options - Optional: { ttl: number, expiresAt: Date }
 */
async function remember(key, content, options = {}) {
    const { ttl, expiresAt } = options;

    // Determine TTL with bounds
    const memoryTTL = _normalizeTTL(ttl, expiresAt, 'memory.ttl');

    if (content) {
        // Store in cache (fast)
        getMemoize().set('memory:' + key, content, { ttl: memoryTTL });

        // Store persistently in brain as a brain file. Await the write so a
        // resolved remember() means the file is on disk for the next process,
        // not a promise racing process exit.
        try {
            await getBrain().write('memory', key + '.md', content);
        } catch (e) {
            // The write did not land. The cache still holds the value for THIS
            // process, but the promise above is a durability promise, so the
            // call reports it: a caller branching on `success` must not read a
            // failed save as a save. Same vocabulary as lib/memory.js
            // (`persisted: false` + the error), which is where the CLI already
            // gets its verdict from.
            return {
                success: false,
                persisted: false,
                persistError: e && e.message ? e.message : String(e),
                key,
                content,
                ttl: memoryTTL
            };
        }

        return { success: true, key, content, ttl: memoryTTL };
    } else {
        // Recall - try cache first, then brain as fallback
        const cached = getMemoize().get('memory:' + key);
        if (cached !== undefined) {
            return cached;
        }

        // Cache miss - try to load from brain
        try {
            const brain = getBrain();
            if (brain && brain.load) {
                const result = await brain.load('memory/' + key);
                if (result && result.content) {
                    // Restore to cache with fresh TTL
                    getMemoize().set('memory:' + key, result.content, { ttl: memoryTTL });
                    return result.content;
                }
            }
        } catch (e) {
            // Brain load failed, return undefined
        }

        return undefined;
    }
}

// ==================== ACT ====================

/**
 * Execute operation with AI-first security chain + events
 * Adds: VAF validation + QoS rate limiting + Escrow budget + lock serialization
 * Uses existing module getters from vant.js
 */

let _vaf = null;
function _getVaf() {
    if (!_vaf) try { _vaf = require('./vaf'); } catch (e) {}
    return _vaf;
}
// Uses existing getQoS and getEscrow from vant.js (lines ~138-141, ~??)

// (round 30) act() used the AUTHORIZATION LEASE as its serializer. Because the
// lease is keyed on AGENT_STATE.id, two concurrent act() calls in one process
// merely REFRESHED it and ran their bodies at the same time (measured
// A:enter -> B:enter -> A:exit -> B:exit), so it serialized nothing; and a body
// longer than the 10 s lease TTL let a peer take over mid-write with nothing
// re-checking ownership afterwards. lib/brain-lock.js's own header warns that
// the lease is not a mutex; lib/lock.js is the cross-process mutex.
//
// Two primitives, two jobs, both kept:
//   - the LEASE still answers "may this agent write the brain right now" (its
//     refusal is the honest LOCKED verdict) and a heartbeat renews it while a
//     long body runs, so that body cannot be preempted;
//   - the CHAIN below is the in-process serializer, so act() bodies never
//     interleave at all.
let _actChain = Promise.resolve();
function _withActSerializer(fn) {
    const run = _actChain.then(() => fn());
    // Keep the chain non-rejecting: one failed body must not poison the queue
    // for every later act() in this process.
    _actChain = run.then(() => {}, () => {});
    return run;
}

async function act(operation, options = {}) {
    const { _timeout = 30000, _retries = 0, validation = {} } = options;

    const startTime = Date.now();
    const opKey = operation?.type || operation?.name || 'default';

    // AI-first: emit executing event
    _emit('act:executing', { opKey, operation: typeof operation === 'function' ? operation.name : 'value' });

    // VAF: Validate input if schema provided
    const vaf = _getVaf();
    if (validation.schema && vaf?.check) {
        try { vaf.check(operation, validation.schema); } catch (e) {
            _emit('act:blocked', { opKey, reason: 'VAF validation failed', error: e.message });
            return { error: e.message, code: 'VAF_DENIED' };
        }
    }

    // QoS: rate limiting per operation type. check() is ASYNC and the limiter
    // is module-level (a per-call limiter started with an empty window, so it
    // could never refuse); gate on the awaited verdict.
    if (!(await _actRateLimit.check(opKey))) {
        _emit('act:blocked', { opKey, reason: 'Rate limit exceeded' });
        // (round 117) the limiter knows the wait; the refusal names it.
        return { error: 'Rate limit exceeded for: ' + opKey, code: 'RATE_LIMIT', retryAfterSeconds: Math.max(1, _actRateLimit.retryAfterSeconds(opKey)) };
    }

    // Escrow: Budget quota check (needs to be fetched)
    let _escrow = null;
    try { _escrow = require('./escrow'); } catch(e) {}
    if (_escrow?.checkQuota) {
        const quota = _escrow.checkQuota(opKey, 1);
        if (!quota.allowed) {
            _emit('act:blocked', { opKey, reason: 'Escrow quota exceeded' });
            // (round 117) checkQuota names the seconds to its window reset.
            return Object.assign({ error: 'Escrow quota exceeded for: ' + opKey, code: 'ESCROW_LIMIT' },
                quota.retryAfterSeconds ? { retryAfterSeconds: quota.retryAfterSeconds } : {});
        }
    }

    // Authorization (NOT serialization - see the header above): who may write
    // the brain right now. A same-agent re-acquire refreshes in place and keeps
    // the file token stable, which is what makes the heartbeat below safe.
    // Capture the lease identity once: runtime.init() is fire-and-forget and can
    // assign AGENT_STATE.id while this act is in flight. Releasing under a
    // different id used to leave the original lease held forever.
    const LEASE_TTL_MS = 10000;
    const leaseAgent = AGENT_STATE.id || null;
    const lock = await getLock().acquireBrainLock(leaseAgent, LEASE_TTL_MS);
    if (!lock) {
        _emit('act:blocked', { opKey, reason: 'Lock held by another agent' });
        return { error: 'Locked', code: 'LOCKED' };
    }

    // A body longer than the TTL must not be preempted mid-write: renew at half
    // the TTL. The flag closes the race where an in-flight refresh resolves
    // after the release below and resurrects the lease.
    let _leaseReleased = false;
    const _leaseBeat = setInterval(() => {
        if (_leaseReleased) return;
        Promise.resolve()
            .then(() => getLock().acquireBrainLock(leaseAgent, LEASE_TTL_MS))
            .then(() => (_leaseReleased ? getLock().releaseBrainLock(leaseAgent) : null))
            .catch(() => { /* the next beat retries; the body keeps its verdict */ });
    }, LEASE_TTL_MS / 2);
    if (_leaseBeat && typeof _leaseBeat.unref === 'function') _leaseBeat.unref();

    try {
        // The serializer owns the BODY; the lease above owns authorization.
        return await _withActSerializer(async () => {
            try {
                // Execute operation
                const result = typeof operation === 'function'
                    ? await operation()
                    : operation;

                // Audit. audit.log(action, data) takes the ACTION as its first argument
                // (lib/audit.js _requireAction refuses a non-string), so the old object
                // call threw E_AUDIT_ACTION_INVALID AFTER the operation's side effect -
                // every act() reported failure no matter what it had done. Audit is a
                // side-channel: it must never turn a completed operation into an error
                // receipt.
                try {
                    getAudit().log('act', {
                        operation: opKey,
                        duration: Date.now() - startTime,
                        agent: AGENT_STATE.id
                    });
                } catch (auditErr) {
                    _emit('act:audit:failed', { opKey, error: auditErr.message });
                }

                // AI-first: emit completed event
                _emit('act:completed', { opKey, duration: Date.now() - startTime, success: true });

                return { success: true, result, duration: Date.now() - startTime };

            } catch (e) {
                _emit('act:failed', { opKey, error: e.message, duration: Date.now() - startTime });
                return { error: e.message, code: 'ERROR' };
            }
        });
    } finally {
        _leaseReleased = true;
        clearInterval(_leaseBeat);
        await getLock().releaseBrainLock(leaseAgent);
    }
}

/**
 * Execute with retries
 */
async function actWithRetry(operation, options = {}) {
    const { retries = 3, backoff = 1000 } = options;

    let lastError = null;
    for (let i = 0; i <= retries; i++) {
        try {
            return await act(operation);
        } catch (e) {
            lastError = e;
            if (i < retries) await sleep(backoff * Math.pow(2, i));
        }
    }
    return { error: lastError.message, code: 'RETRY_EXHAUSTED' };
}


// ==================== STATE ====================

/**
 * Get current agent state
 */
function getState() {
    return {
        ...AGENT_STATE,
        uptime: AGENT_STATE.session ? Date.now() - AGENT_STATE.session : 0,
        memoizeSize: getMemoize().size(),
        // (pass 105) Report the live lease STATUS, not the function reference.
        lockStatus: (() => { try { return getLock().brainLockStatus(); } catch (e) { return null; } })()
    };
}

/**
 * Get system status
 */
function getStatus() {
    let cfg = null;
    try {
        const config = getConfig();
        cfg = config && config.get ? config.get() : null;
    } catch (e) {
        // Config not loaded
    }

    // Get MCP status if available
    let mcpStatus = null;
    try {
        const mcp = require('./mcp');
        mcpStatus = {
            enabled: true,
            tools: mcp.listTools?.()?.length || 0
        };
    } catch (e) {
        mcpStatus = { enabled: false };
    }

    return {
        agent: AGENT_STATE.name,
        version: AGENT_STATE.version,
        enabled: AGENT_STATE.enabled,
        brain: getBrain().getVersion(),
        search: getSearch().getSummary(),
        islands: getIslands().getSummary(),
        mcp: mcpStatus,
        config: cfg ? 'prod' : 'dev'
    };
}

/**
 * Get layer status for framework reporting
 */
function getLayerStatus() {
    return {
        name: 'Vant',
        type: 'agent-runtime',
        version: '0.8.6',
        enabled: AGENT_STATE.enabled,
        components: 14,
        status: AGENT_STATE.status
    };
}

/**
 * Shutdown agent gracefully
 */
async function shutdown(options = {}) {
    const { force = false, debug = false } = options;

    if (AGENT_STATE.status === 'stopped') {
        return { alreadyStopped: true };
    }

    if (AGENT_STATE.status !== 'running' && !force) {
        return { error: 'Cannot shutdown in state: ' + AGENT_STATE.status, code: 'CONFLICT' };
    }

    AGENT_STATE.status = 'stopping';

    try {
        // Brain shutdown hooks now auto-register via brain.onShutdown()
        // See brain.js: Auto-register lifecycle hooks

        // Close MCP server
        try {
            const mcp = require('./mcp');
            if (mcp.stop) {
                if (debug) console.log('[vant] Stopping MCP server...');
                await mcp.stop();
            }
        } catch (e) {
            if (debug) console.log('[vant] MCP stop skipped:', e.message);
        }

        // (issues #252 follow-up) Full shutdown cancels the backup cadence
        // completely — the runaway/kill path: every backed-up timer, cron
        // job, and nature trigger stops with the process lifecycle.
        try {
            const backup = require('./backup');
            backup.stop();
            if (debug) console.log('[vant] Backup cadence stopped (shutdown)');
        } catch (e) {
            if (debug) console.log('[vant] Backup stop skipped:', e.message);
        }

        // Reset boot
        try {
            const boot = require('./boot');
            if (boot.reset) {
                if (debug) console.log('[vant] Resetting boot...');
                await boot.reset();
            }
        } catch (e) {
            if (debug) console.log('[vant] boot.reset skipped:', e.message);
        }

        AGENT_STATE.status = 'stopped';
        AGENT_STATE.id = null;
        AGENT_STATE.session = null;

        return { shutdown: true };

    } catch (e) {
        AGENT_STATE.status = 'stopped';
        return { error: e.message, code: (e && typeof e.code === 'string' && e.code) || 'INTERNAL_ERROR' };
    }
}

/**
 * Sleep - stop servers but keep state in memory
 * Can wake back up with wake() or start()
 *
 * @param {object} options - Configuration
 * @param {boolean} options.debug - Enable debug logging
 * @returns {Promise<object>} Sleep result
 */
async function sleep(options = {}) {
    const { debug = false } = options;

    if (AGENT_STATE.status !== 'running') {
        return { error: 'Cannot sleep - not running (status: ' + AGENT_STATE.status + ')', code: 'CONFLICT' };
    }

    if (debug) console.log('[vant] Going to sleep...');

    // Stop MCP server
    try {
        const mcp = require('./mcp');
        if (mcp.stop) {
            if (debug) console.log('[vant] Stopping MCP server...');
            await mcp.stop();
        }
    } catch (e) {
        if (debug) console.log('[vant] MCP stop skipped:', e.message);
    }

    // (issues #252 follow-up) Sleep stops the backup cadence too — the
    // cancel path for the watchdog that startFull armed. A sleeping vant
    // is not a running vant: no timers, no cron jobs, no silent pushes.
    // Idempotent; wake() re-arms, so sleep/wake cycles stay balanced.
    try {
        const backup = require('./backup');
        backup.stop();
        if (debug) console.log('[vant] Backup cadence stopped (sleep)');
    } catch (e) {
        if (debug) console.log('[vant] Backup stop skipped:', e.message);
    }

    // Mark as sleeping
    AGENT_STATE.status = 'sleeping';

    if (debug) console.log('[vant] Zzz... (brain state preserved)');

    return { slept: true, status: AGENT_STATE.status };
}

/**
 * Wake - restart servers after sleep
 *
 * @param {object} options - Configuration
 * @param {number} options.mcpPort - MCP port (default: 3457)
 * @param {number} options.apiPort - API port (default: 3456)
 * @param {boolean} options.debug - Enable debug logging
 * @returns {Promise<object>} Wake result
 */
async function wake(options = {}) {
    // (pass 71, issue #94) bare `config()` was never defined in this scope -
    // every wake() died on ReferenceError: config is not defined (unhandled
    // rejection in the boot pipeline). Same call as startFull below.
    const cfg = getConfig();
    const mcpPort = options.mcpPort || cfg.mcpPort() || 3457;
    const _apiPort = options.apiPort || cfg.serverPort() || 3456;
    const debug = options.debug || false;

    if (AGENT_STATE.status !== 'sleeping' && AGENT_STATE.status !== 'dreaming') {
        return { error: 'Cannot wake - not sleeping (status: ' + AGENT_STATE.status + ')', code: 'CONFLICT' };
    }

    if (debug) console.log('[vant] Waking up...');

    // Restart MCP
    try {
        if (debug) console.log('[vant] Starting MCP on port', mcpPort);
        const mcp = require('./mcp');
        await mcp.start({ port: mcpPort });
    } catch (e) {
        if (debug) console.log('[vant] MCP start error:', e.message);
    }

    // (issues #252 follow-up) The sleep/wake counterpart: re-arm the backup
    // cadence a stopped sleep left behind. Idempotent when startFull armed
    // it already (start() guards re-entry), mandatory when sleep() cleaned
    // up — either way the runtime that is running again owns the cadence.
    try {
        const backup = require('./backup');
        backup.start();
        if (debug) console.log('[vant] Backup cadence re-armed (wake)');
    } catch (e) {
        if (debug) console.log('[vant] Backup arm skipped:', e.message);
    }

    AGENT_STATE.status = 'running';

    if (debug) console.log('[vant] Awake!');

    return { woke: true, status: AGENT_STATE.status };
}

/**
 * Dream - AFK but still processing in background
 * Like sleeping but can run background tasks
 *
 * @param {object} options - Configuration
 * @param {boolean} options.debug - Enable debug logging
 * @returns {Promise<object>} Dream result
 */
async function dream(options = {}) {
    const { debug = false, hour = 3 } = options;

    if (AGENT_STATE.status !== 'running' && AGENT_STATE.status !== 'sleeping') {
        return { error: 'Cannot dream - not running (status: ' + AGENT_STATE.status + ')', code: 'CONFLICT' };
    }

    if (debug) console.log('[vant] Dreaming...');

    // Keep MCP running but mark as dreaming
    AGENT_STATE.status = 'dreaming';

    if (debug) console.log('[vant] 💭 zzz... (dreaming)');

    // Trigger brain dream consolidation (run immediately)
    try {
        const brain = require('./brain');
        if (brain.dream) {
            await brain.dream(true, hour, true);  // runNow=true to execute immediately
            if (debug) console.log('[vant] Brain dream executed:', { hour });
        }
    } catch (e) {
        if (debug) console.log('[vant] Brain dream skip:', e.message);
    }

    return { dreaming: true, status: AGENT_STATE.status };
}

/**
 * Full start - boot → event → cron → msg → mcp
 * Run this to get a fully running Vant system
 */
/**
 * Full start - boot → event → cron → msg → mcp
 * Run this to get a fully running Vant system
 *
 * @param {object} options - Configuration
 * @param {string} options.mode - 'mcp' | 'api' | 'all' (default: 'mcp')
 * @param {number} options.port - Port for single mode
 * @param {number} options.mcpPort - MCP port (default: 3457)
 * @param {number} options.apiPort - API port (default: 3456)
 * @param {boolean} options.debug - Enable debug logging
 * @returns {Promise<object>} Startup result
 */
async function startFull(options = {}) {
    const cfg = getConfig();
    const {
        mode = 'mcp',
        port = null,
        mcpPort = cfg.mcpPort() || 3457,
        apiPort = cfg.serverPort() || 3456,
        debug = false,
        taskId = null
    } = options;

    // Already running?
    if (AGENT_STATE.status === 'running') {
        return { error: 'Already running', status: AGENT_STATE.status, code: 'CONFLICT' };
    }

    if (debug) console.log('[vant] Starting full runtime...');

    // Step 1: Init agent (includes boot.init())
    await init({ taskId, debug });

    // Step 2: Start servers based on mode
    const ports = {};

    // Start MCP if mode includes 'mcp' (pass 127: 'all' was a silent
    // no-op - both branches demanded the EXACT mode string, so `vant all`
    // started neither server. Inclusive match: mcp|all start MCP,
    // api|all start REST.)
    const startMcp = (mode === 'mcp' || mode === 'all');
    // (T1281-VANT-X80ZQ) A BIND FAILURE IS NOT A START WARNING. This catch used to swallow
    // EADDRINUSE, so `vant headless` printed "Headless pod up" with no MCP door
    // and kept running; the operator believed a pod was serving. A requested
    // listener that could not bind is collected and thrown as ONE typed refusal
    // (lib/port-guard) naming the port, the knob and the command that shows the
    // holder. Nothing is killed and no port is moved.
    const bindFailures = [];
    const portGuard = require('./port-guard');
    // The bind the listener will ask for (the same resolver lib/mcp.js and
    // lib/server.js use), so the refusal names the address that failed.
    let mcpBind = null;
    let apiBind = null;
    try { mcpBind = require('./config').mcpBindAddress() || '127.0.0.1'; } catch (e) { /* named without the bind */ }
    try { apiBind = require('./config').serverBind() || '127.0.0.1'; } catch (e) { /* named without the bind */ }
    if (startMcp) {
        const mcpPortToUse = port || mcpPort;
        try {
            if (debug) console.log('[vant] Starting MCP on port', mcpPortToUse);
            const mcp = require('./mcp');
            await mcp.start({ port: mcpPortToUse });
            ports.mcp = mcpPortToUse;
        } catch (e) {
            if (portGuard.isBindError(e)) {
                bindFailures.push(portGuard.refusal('mcp', mcpPortToUse, e, mcpBind));
            } else if (debug) {
                console.log('[vant] MCP start error:', e.message);
            }
        }
    }

    // Start API if mode includes 'api' (mcp|all|api are the runtime modes;
    // 'all' gets both - port, when given, pins MCP and apiPort pins REST)
    const startApi = (mode === 'api' || mode === 'all');
    if (startApi) {
        const apiPortToUse = mode === 'api' ? (port || apiPort) : apiPort;
        try {
            if (debug) console.log('[vant] Starting API on port', apiPortToUse);
            // (pass 127) Composite runtimes mirror MCP's posture: plaintext
            // HTTP is allowed because the bind is loopback by default; TLS
            // still wins automatically when VANT_SERVER_CERT/KEY are set.
            // allowInsecure is deliberate here: these are the runtime/
            // embedding paths (a crash-on-start hurts more than plaintext
            // on an operator-widened bind), and the listener prints a loud
            // warning when bound non-loopback in plaintext. The deliberate
            // `vant server` CLI path keeps the strict rule: non-loopback
            // bind without certs refuses unless --insecure is passed.
            const { Server } = require('./server');
            const apiServer = new Server({ port: apiPortToUse, allowInsecure: true });
            await apiServer.listen();
            if (!apiServer.hasTls()) {
                console.log('[vant] API on plain HTTP (loopback by default). For direct TLS set VANT_SERVER_CERT/VANT_SERVER_KEY, or front it with a reverse proxy.');
            }
            ports.api = apiPortToUse;
        } catch (e) {
            if (portGuard.isBindError(e)) {
                bindFailures.push(portGuard.refusal('api', apiPortToUse, e, apiBind));
            } else if (debug) {
                console.log('[vant] API start error:', e.message);
            }
        }
    }
    // One refusal, after both attempts, so the message can be read once.
    if (bindFailures.length) {
        const first = bindFailures[0];
        first.details.also = bindFailures.slice(1).map((x) => x.details);
        throw first;
    }

    // Step 3: Initialize event system (ready for pub/sub)
    try {
        if (debug) console.log('[vant] Initializing events...');
        const event = require('./event');
        // Event is singleton, just accessing it ready
        event.getStatus?.();
    } catch (e) {
        if (debug) console.log('[vant] Event init skipped:', e.message);
    }

    // Step 4: Initialize msg (ready for agent comms)
    try {
        if (debug) console.log('[vant] Initializing msg...');
        const msg = require('./msg');
        msg.getStatus?.();
    } catch (e) {
        if (debug) console.log('[vant] Msg init skipped:', e.message);
    }

    // Step 5: The relay face (r/2, webhook-native — prd-relay.md §2, pass
    // 236): when the relay posture is ON with a gate secret, the boot mounts
    // the face onto the webhook transport (route /relay, HMAC gate). OFF is
    // first-class: no register, no server, no route.
    try {
        const relay = require('./api').relay;
        const relayStatus = relay.mount();
        if (relayStatus.mounted) {
            if (debug) console.log('[vant] Relay mounted: POST /relay (contract ' + relayStatus.contract + ', HMAC gate)');
            console.log('[vant] relay ONLINE: webhook route /relay signed HMAC-only (contract ' + relayStatus.contract + '). Status: vant relay status');
        } else if (relayStatus.enabled && !relayStatus.gateReady) {
            console.log('[vant] relay posture is ON but dialled off: no relay.gateKey — set one with: vant relay gate');
        }
    } catch (e) {
        if (debug) console.log('[vant] Relay mount skipped:', e.message);
    }

    // Step 6: Own the backup cadence (issues #252 follow-up). A long-lived
    // runtime is exactly where the backup scheduler belongs: the cron
    // schedules, the nature entropy trigger, and the #252 active-brain
    // watchdog (silent push of the active brain kit to a durable
    // destination OUTSIDE the repo mount) all arm with the process.
    // Idempotent (start() guards re-entry); a refused arming voices itself
    // (backup:watchdog-not-armed) instead of going silently green.
    try {
        const backup = require('./backup');
        backup.start();
        if (debug) console.log('[vant] Backup cadence armed (active-brain watchdog rides it)');
    } catch (e) {
        if (debug) console.log('[vant] Backup arm skipped:', e.message);
    }

    return {
        started: true,
        mode,
        ports,
        relay: (function () { try { return require('./api').relay.status(); } catch (e) { return null; } })(),
        status: AGENT_STATE.status,
        id: AGENT_STATE.id,
        session: AGENT_STATE.session
    };
}

/**
 * Start the HEADLESS serving pod (issue #187: the pod, not "REST without MCP").
 *
 * The prime directive: the MCP door IS the headless API - no privileged
 * private REST surface exists for the dashboard to keep for itself. This
 * boots the combined pod (MCP door + REST /health sidecar) through
 * startFull('all')'s internals, registers the node so peers/dashboards can
 * discover it, prints the ONE auth posture the operator is actually
 * running, and hands back a pairing code for a dashboard session. The old
 * "headless = MCP-less REST" framing is retired; the REST listener keeps
 * /health, POST /call (any registered tool) and the registered routes, and
 * retires only the /tools and /brain dups (both answer 410) - the
 * same 300+ tools any third-party client uses are the whole surface.
 * Per-identity multi-guest auth (H1, #185) LANDED: guest tokens verify at
 * the door with per-role capability gating + denylist revocation; this door
 * hands out a single-use pairing voucher for the operator's first guest.
 *
 * @param {object} options - Configuration
 * @param {number} options.mcpPort - MCP door port (default: VANT_MCP_PORT or 3457)
 * @param {number} options.apiPort - REST sidecar port (default: VANT_SERVER_PORT or 3456)
 * @param {string} options.bind - Bind address (default: VANT_SERVER_BIND or 127.0.0.1)
 * @param {boolean} options.debug - Enable debug logging
 * @returns {Promise<object>} Startup result { mode:'headless', ports, endpoints: {health, mcp}, posture, pairing, registered }
 */

async function startHeadless(options = {}) {
    const cfg = getConfig();
    const {
        mcpPort = cfg.mcpPort() || 3457,
        apiPort = cfg.serverPort() || 3456,
        bind = cfg.serverBind() || '127.0.0.1',
        debug = false,
        taskId = null
    } = options;

    if (AGENT_STATE.status === 'running') {
        return { error: 'Already running', status: AGENT_STATE.status, code: 'CONFLICT' };
    }

    if (debug) console.log('[vant] Starting headless pod...');

    // The pod = the combined runtime (today's 'all' internals). The MCP
    // door carries the API; the REST listener keeps /health and POST /call
    // and retires only /tools and /brain (the #187 dups, both 410).

    // Boot the combined pod (it inits the agent itself). bind is honored
    // through the config resolver (VANT_SERVER_BIND) - the same posture
    // every listener follows.
    try {
        process.env.VANT_SERVER_BIND = process.env.VANT_SERVER_BIND || bind;
    } catch (e) { /* env frozen in some embedders */ }
    const result = await startFull({ mode: 'all', mcpPort, apiPort, debug, taskId });
    if (result && result.error) return result;

    // Node registration: peers/dashboards can discover the pod
    // (best-effort - an unreachable registry never takes the door down).
    let registered = null;
    try {
        const nodes = require('./node-registry');
        if (nodes && typeof nodes.register === 'function') {
            registered = nodes.register({
                name: AGENT_STATE.name || 'headless-pod',
                host: bind,
                port: mcpPort,
                role: 'headless'
            });
        }
    } catch (e) {
        if (debug) console.log('[vant] node registration skipped:', e.message);
    }

    // ONE honest posture line (printed posture == enforced posture) and a
    // pairing code for a dashboard session (gistory's pairing UX). The code
    // is a single-use VOUCHER (persisted hashed in the guest ledger,
    // redeemable by any process into an operator guest token) — it is not a
    // standing credential.
    let posture = null;
    try { posture = require('./config').authPosture(); } catch (e) { posture = null; }
    if (posture) console.log('[vant] headless auth posture: ' + posture.line);
    const pairing = 'vhpair-' + String(AGENT_STATE.id || 'pod').slice(-6) + '-' + Date.now().toString(36).slice(-6);
    console.log('[vant] pairing code (share with YOUR dashboard only): ' + pairing);
    // (pass 211, #185 H1) The code is persisted as a HASH in the guest ledger
    // so ANY process can redeem it into an operator guest token — a voucher,
    // not a standing credential (single-use, expires with the boot ledger). A
    // failed persist is honest-noise; the code still prints for manual use.
    try {
        const persisted = require('./guests').offerPairing(pairing);
        if (persisted) {
            console.log('[vant] redeem it with: vant guest pair --code ' + pairing);
        }
    } catch (e) { if (debug) console.log('[vant] pairing persistence skipped:', e.message); }
    console.log('[vant] guest auth is LIVE: issue scoped identities with `vant guest issue --name <name>` (roles observer/human/agent ride the sandbox capability vocabulary; revoke with `vant guest revoke <id>`).');
    console.log('[vant] headless API = the MCP door on port ' + (result.ports && result.ports.mcp || mcpPort) + ' (GET /tools to browse the surface; POST /mcp/exec to execute). REST sidecar: /health, POST /call (any registered tool) and the registered routes; /tools and /brain answer 410.');

    return {
        ...result,
        mode: 'headless',
        endpoints: {
            mcp: `http://localhost:${(result.ports && result.ports.mcp) || mcpPort}/tools`,
            health: `http://localhost:${(result.ports && result.ports.api) || apiPort}/health`
        },
        posture,
        pairing,
        registered
    };
}

/**
 * Check if operation is allowed
 */
function isOperationAllowed(operation) {
    return { allowed: true, layer: 'Vant', operation };
}

// ==================== DISCOVERY REGISTRY ====================
// AI-first module auto-discovery
// Uses existing fs and path from top of file
// Note: Named _discoveryReg to avoid collision with node-registry getter

let _discoveryReg = null;
let _discoveryBuilt = false;

/**
 * Auto-scan lib/ and build module registry with capabilities
 * Returns: { modules: Map<name, { path, capabilities, status }> }
 */
function buildRegistry() {
    if (_discoveryBuilt) return _discoveryReg;

    _discoveryReg = {
        version: '0.8.6',
        built: Date.now(),
        modules: new Map(),
        byCapability: new Map()
    };

    const libDir = path.join(__dirname);
    if (!fs.existsSync(libDir)) return _discoveryReg;

    const files = fs.readdirSync(libDir).filter(f => f.endsWith('.js') && !f.startsWith('.'));

    for (const file of files) {
        const name = file.replace('.js', '');
        const filePath = path.join(libDir, file);

        // Derive capabilities from filename patterns
        const caps = [];
        if (/brain|storage|islands|memory/.test(name)) caps.push('memory');
        if (/search|query/.test(name)) caps.push('search');
        if (/agent|msg|delegate/.test(name)) caps.push('agency');
        if (/sandbox|vaf|lock|escrow|security/.test(name)) caps.push('security');
        if (/compute|embed/.test(name)) caps.push('compute');
        if (/network|http|fetch/.test(name)) caps.push('network');
        if (/event|pub|sub|queue/.test(name)) caps.push('events');
        if (/cron|schedule|job/.test(name)) caps.push('scheduling');
        if (/metric|audit|health/.test(name)) caps.push('observability');
        if (/config|option/.test(name)) caps.push('config');

        _discoveryReg.modules.set(name, { file: name + '.js', path: filePath, capabilities: caps, status: 'discovered' });

        // Index by capability
        for (const cap of caps) {
            if (!_discoveryReg.byCapability.has(cap)) {
                _discoveryReg.byCapability.set(cap, []);
            }
            _discoveryReg.byCapability.get(cap).push(name);
        }
    }

    _discoveryBuilt = true;

    // AI-first: emit discovery complete event
    _emit('module:discovered', { count: _discoveryReg.modules.size, capabilities: _discoveryReg.byCapability.size });

    return _discoveryReg;
}

/**
 * Discover available modules - returns list of discovered modules
 */
function discover(filter = {}) {
    const reg = buildRegistry();

    if (filter.capability) {
        const byCap = reg.byCapability.get(filter.capability) || [];
        return byCap.map(name => ({ name, ...reg.modules.get(name) }));
    }

    if (filter.status) {
        return Array.from(reg.modules.entries())
            .filter(([_, v]) => v.status === filter.status)
            .map(([name, v]) => ({ name, ...v }));
    }

    return Array.from(reg.modules.entries())
        .map(([name, v]) => ({ name, ...v }));
}

/**
 * Find module by capability
 */
function findByCapability(cap) {
    const reg = buildRegistry();
    return reg.byCapability.get(cap) || [];
}

/**
 * Get module registry (discovery registry)
 */
function getRegistry() {
    return buildRegistry();
}

// ==================== EXPORTS ====================

module.exports = {
    // Core
    version: '0.8.6',
    init,
    startFull,
    startHeadless,
    shutdown,
    sleep,
    wake,
    dream,
    think,
    learn,
    remember,
    act,
    actWithRetry,

    // State
    getState,
    getStatus,

    // Re-export for direct access
    brain: () => getBrain(),
    search: () => getSearch(),
    islands: () => getIslands(),
    config: getConfig,
    memoize: () => getMemoize(),
    cache: () => getMemoize(),     // Unified cache
    compression: () => getMemoize(), // Unified cache handles compression too
    lock: () => getLock(),
    audit: () => getAudit(),

    // NEW OS MODULES (Phase 1) - shortucts to systems
    vectorStore: () => getVectorStore(),
    cron: () => getCron(),
    msg: () => getMsg(),
    agents: () => getAgents(),
    runop: () => getPipeline(),
    encrypt: getEncrypt,
    stego: getStego,
    qos: getQoS,
    network: getNetwork,
    sandbox: getSandbox,
    event: require('./event'), // Unified Event (Event + PubSub + Queue)

    // The Vant Class - Ultimate agent
    Vant: class {
        constructor(options = {}) {
            this._state = { ...AGENT_STATE, ...options };
            this._initialized = false;
        }
        async init(opts) {
            if (opts) Object.assign(this._state, opts);
            const result = await init(this._state);
            this._initialized = true;
            return result;
        }
        async think(query, opts) {
            return think(query, opts);
        }
        async learn(key, content) {
            return learn(key, content);
        }
        async remember(key, content) {
            return remember(key, content);
        }
        async act(operation, opts) {
            return act(operation, opts);
        }
        getState() {
            return getState();
        }
        getStatus() {
            return getStatus();
        }
        getLayerStatus() {
            return getLayerStatus();
        }
        isOperationAllowed(op) {
            return isOperationAllowed(op);
        }
        // Direct access to all modules
        get brain() { return getBrain(); }
        get search() { return getSearch(); }
        get islands() { return getIslands(); }
        get config() { return getConfig(); }
        get memoize() { return getMemoize(); }
        get lock() { return getLock(); }
        get audit() { return getAudit(); }
        get compression() { return getCompression(); }
        get vectorStore() { return getVectorStore(); }
        get cron() { return getCron(); }
        get msg() { return getMsg(); }
        get agents() { return getAgents(); }
        get encrypt() { return getEncrypt(); }
        get stego() { return getStego(); }
        get qos() { return getQoS(); }
    },

    // 0.8.6 T14b: removed `Runtime` legacy alias class
    // (a thin wrapper exposing init/think/getStatus). Use the
    // top-level init/think/getStatus functions directly.

    getLayerStatus: () => ({ name: 'Runtime', type: 'runtime', version: require('./version'), enabled: true }),
    isOperationAllowed: () => ({ allowed: true, layer: 'Runtime' }),
    getStatus: () => ({ enabled: true })
};

// ==================== TOOLS ====================

/**
 * Get available tools
 */
function getTools() {
    return [
        { name: 'think', description: 'Query brain for context' },
        { name: 'learn', description: 'Store new information' },
        { name: 'remember', description: 'Remember across sessions' },
        { name: 'act', description: 'Execute operation with locks' },
        { name: 'search', description: 'Search brain memories' },
        { name: 'brain', description: 'Direct brain access' },
    ];
}

/**
 * Execute tool by name - routes to MCP tools for OS-level function gating
 */
async function executeTool(toolName, args = {}) {
    // Built-in tools (6)
    const tools = {
        think: () => think(args.query, args.opts),
        learn: () => learn(args.key, args.content),
        remember: () => remember(args.key, args.content),
        act: () => act(args.operation, args.opts),
        search: () => getSearch().queryBrain(args.query, args.opts),
        brain: () => {
            // Parse key as category/key (same as learn)
            const parts = args.key.split('/');
            const category = parts[0] || 'brain';
            const fileKey = parts.slice(1).join('/') || 'default.md';
            return getBrain().get(category, fileKey, { userCtx: args.userCtx || { anonymous: true } });
        },
    };

    // Check built-in first. OWN properties only: the old `tools[toolName]`
    // truthiness test dispatched every Object.prototype member, so
    // POST /call {tool:'constructor'} answered 200 `{}` and {tool:'toString'}
    // answered 200 `"[object Object]"` — an unknown tool reporting SUCCESS.
    if (Object.prototype.hasOwnProperty.call(tools, toolName)) {
        return tools[toolName]();
    }

    // Fallback: route to MCP tools (158+ tools). The answer is returned
    // FAITHFULLY. The old `if (result && !result.error) return result`
    // replaced every refusal with the not-found answer: a caller who got
    // `MCP_INPUT_INVALID: missing required param` (measured) was told
    // "Unknown tool", and the bare `catch` swallowed the chain's typed
    // VantErrors the same way — a sandbox denial or a rate limit came back
    // as a 200 that named a nonexistent tool. Only a genuine not-found is a
    // refusal now, and it is typed so the door can answer 404.
    const mcp = require('./mcp');
    if (!mcp || typeof mcp.execute !== 'function') {
        throw new errors.VantError('Unknown tool: ' + toolName, { code: errors.CODES.NOT_FOUND, statusCode: 404, retryable: false });
    }
    const result = await mcp.execute(toolName, args);
    if (result && result.error === 'not found') {
        throw new errors.VantError('Unknown tool: ' + toolName, { code: errors.CODES.NOT_FOUND, statusCode: 404, retryable: false });
    }
    return result;
}

// Attach to exports - use getters for lazy loading + proper object access
// This fixes: vant.brain.listBrains() instead of vant.brain().listBrains()
//
// THESE SEVEN are the lazy object getters (vant.brain, .storage, .search,
// .islands, .mcp, .agents, .msg) - the documented programmatic surface.
// THIS IS NOT THE WHOLE EXPORT SURFACE: the "NEW:" section near the end of
// this file eagerly attaches more modules (docs, memory, experience, audit,
// watch, governance, consciousness) and OVERRIDES two of the plain-function
// exports below (audit -> module object, not the getAudit function). When
// making getter-count claims in docs, grep defineProperty HERE first.
Object.defineProperty(module.exports, 'brain', { get: () => getBrain(), configurable: true });
Object.defineProperty(module.exports, 'storage', { get: () => getStorage(), configurable: true });
Object.defineProperty(module.exports, 'search', { get: () => getSearch(), configurable: true });
Object.defineProperty(module.exports, 'islands', { get: () => getIslands(), configurable: true });
Object.defineProperty(module.exports, 'mcp', { get: () => getMcp(), configurable: true });
Object.defineProperty(module.exports, 'agents', { get: () => getAgents(), configurable: true });
Object.defineProperty(module.exports, 'msg', { get: () => getMsg(), configurable: true });
module.exports.config = getConfig;
module.exports.cache = getMemoize;
module.exports.lock = getLock;
module.exports.audit = getAudit;
module.exports.getTools = getTools;
module.exports.executeTool = executeTool;
module.exports.Tools = { getTools, executeTool };

// Agents + Messaging - now handled via getters above

// NEW: Missing systems
module.exports.citations = getCitations;
module.exports.connector = getConnector;
module.exports.pipeline = getPipeline;

// NEW: Layer 3 Services (embed + compute)
module.exports.embed = getEmbed;
module.exports.compute = getCompute;

// NEW: Habitat + Nature (environment + spark)
module.exports.habitat = getHabitat;
module.exports.nature = getNature;

// NEW: System status dashboard
let _system;
const getSystem = () => {
    if (!_system) _system = require('./system');
    return _system;
};
module.exports.system = getSystem;

// NEW: Metrics
let _metrics;
const getMetrics = () => {
    if (!_metrics) _metrics = require('./metrics');
    return _metrics;
};
module.exports.metrics = getMetrics;

// Context Engine (prompt caching)
let _context;
const getContext = () => {
    if (!_context) _context = require('./context');
    return _context;
};
module.exports.context = getContext;

// MCP (tools)
let _mcp;
const getMcp = () => {
    if (!_mcp) try { _mcp = require('./mcp'); } catch(e) {}
    return _mcp;
};

// NODE REGISTRY (distributed peer discovery)
let _nodeRegistry;
const getNodeRegistry = () => {
    if (!_nodeRegistry) _nodeRegistry = require('./node-registry');
    return _nodeRegistry;
};
module.exports.nodeRegistry = getNodeRegistry;
module.exports.registry = getNodeRegistry; // also exposed as 'registry'

// Core OS services - add if missing
let _sync, _remote, _lineage, _schema, _rules;
try {
    const _s = require('./sync');
    if (_s) { _sync = () => _s; module.exports.sync = () => _s; }
} catch(e) {}
try {
    const _r = require('./remote');
    if (_r) { _remote = () => _r; module.exports.remote = () => _r; }
} catch(e) {}
try {
    const _l = require('./lineage');
    if (_l) { _lineage = () => _l; module.exports.lineage = () => _l; }
} catch(e) {}
try {
    const _sc = require('./schema');
    if (_sc) { _schema = () => _sc; module.exports.schema = () => _sc; }
} catch(e) {}
try {
    const _ru = require('./rules');
    if (_ru) { _rules = () => _ru; module.exports.rules = () => _ru; }
} catch(e) {}

// CONSENSUS (51% voting)
try {
    const _c = require('./consensus');
    if (_c) { _consensus = () => _c; module.exports.consensus = () => _c; }
} catch(e) {}

// Core functions
module.exports.init = init;
module.exports.think = think;
// learn/remember removed - use memory module instead
module.exports.act = act;
module.exports.shutdown = shutdown;
module.exports.getState = getState;
module.exports.getStatus = getStatus;
module.exports.authenticate = authenticate;

// Security wrapper for CLI/direct calls
module.exports.withSecurity = withSecurity;

// Compute & Embed (from framework, v0.9.6)
module.exports.computeEval = computeEval;
module.exports.embedText = embedText;

// NEW: AI-first Discovery Registry
module.exports.discover = discover;
module.exports.findByCapability = findByCapability;
module.exports.buildRegistry = buildRegistry;
module.exports.getRegistry = getRegistry;

// NEW: Zen - Meditative agent state
const zen = require('./zen');
module.exports.zen = zen;
module.exports.Ohm = zen.Ohm;

// NEW: Docs - API documentation generator
const docs = require('./docs');
module.exports.docs = docs;

// NEW: Memory - Experience & pattern memory (clearer naming)
const memory = require('./memory');
module.exports.memory = memory;

// NEW: Experience - Same as memory (for clarity)
module.exports.experience = module.exports.memory;

// NEW: Audit - Compliance & transparency
const audit = require('./audit');
module.exports.audit = audit;

// NEW: Watch - Self-healing & recovery system
const watch = require('./watch');
module.exports.watch = watch;
module.exports.Spring = watch.Spring;

// NEW: Governance - Ethics & "biased to good"
const governance = require('./governance');
module.exports.governance = governance;

// NEW: Consciousness - Self-awareness & identity
const consciousness = require('./consciousness');
module.exports.consciousness = consciousness.consciousness;
