/**
 * Pipeline (0.8.6)
 * Unified security pipeline for all brain operations
 *
 * Modes:
 * - public:  sandbox(read) → vaf → qos → escrow(read)
 * - private: sandbox → vaf → qos → escrow
 * - remote:  sandbox → vaf → qos → escrow
 * - dual:    public + private combined
 * - stack:   all brains in stack (iterates)
 *
 * Handler Interface:
 * - sandbox.can(capability) - capability check
 * - vaf.check(ctx)         - input validation (flexible ctx)
 * - qos.execute(ctx)       - rate limiting
 * - escrow.execute(ctx)     - operation approval
 *
 * RUNTIME OPERATOR (absorbed from runop.js):
 * - Layer initialization with gates
 * - State machine: stopped → starting → running → stopping → stopped
 */

const errors = require('./error');
// (vant#547) The per-process chain witness. A control that is wired today is
// one refactor away from decorative (round 3: the whole chain ran ZERO times),
// so entry into this file is COUNTED and the MCP door asserts the count moved.
const chainWitness = require('./chain-witness');

// ==================== RUNTIME STATE ====================

let _state = {
    status: 'stopped',  // stopped | starting | running | stopping
    agentId: null,
    session: null,
    config: null,
    layers: {},
    // (round 40) Gated layers that did not start, so a status surface can tell
    // "running" from "some layer never bound". See _startLayers.
    failedLayers: []
};

// ==================== DEPENDENCIES ====================

let _sandbox = null;
let _vaf = null;
let _qos = null;
let _escrow = null;
let _event = null;
let _brain = null;

// ==================== HANDLERS ====================

function _getSandbox() {
    if (!_sandbox) {
        try { _sandbox = require('./sandbox'); } catch (e) {}
    }
    return _sandbox;
}

function _getVaf() {
    if (!_vaf) {
        try { _vaf = require('./vaf'); } catch (e) {}
    }
    return _vaf;
}

function _getQos() {
    if (!_qos) {
        try { _qos = require('./qos'); } catch (e) {}
    }
    return _qos;
}

function _getEscrow() {
    if (!_escrow) {
        try { _escrow = require('./escrow'); } catch (e) {}
    }
    return _escrow;
}

function _getBrain() {
    if (!_brain) {
        try { _brain = require('./brain'); } catch (e) {}
    }
    return _brain;
}

function _emit(event, data) {
    if (!_event) {
        try { _event = require('./event'); } catch (e) { return; }
    }
    if (_event && _event.emit) {
        _event.emit(event, data);
    }
}

// ==================== PIPELINE MODES ====================

const MODES = {
    PUBLIC: 'public',    // read-only operations
    PRIVATE: 'private', // read/write operations
    REMOTE: 'remote',   // remote brain operations
    DUAL: 'dual',       // public + private combined
    STACK: 'stack'      // all brains in stack
};

// Handler chains per mode
const MODE_CHAINS = {
    [MODES.PUBLIC]: [
        { name: 'sandbox', type: 'capability', capability: 'canRead' },
        { name: 'vaf', type: 'validate' },
        { name: 'qos', type: 'rateLimit' },
        { name: 'escrow', type: 'approve', readOnly: true }
    ],
    [MODES.PRIVATE]: [
        { name: 'sandbox', type: 'capability', capability: 'canWrite' },
        { name: 'vaf', type: 'validate' },
        { name: 'qos', type: 'rateLimit' },
        { name: 'escrow', type: 'approve' }
    ],
    [MODES.REMOTE]: [
        { name: 'sandbox', type: 'capability', capability: 'canRemote' },
        { name: 'vaf', type: 'validate' },
        { name: 'qos', type: 'rateLimit' },
        { name: 'escrow', type: 'approve' }
    ],
    [MODES.DUAL]: [
        // Run public then private
        { name: 'sandbox', type: 'capability', capability: 'canRead' },
        { name: 'vaf', type: 'validate' },
        { name: 'qos', type: 'rateLimit' },
        { name: 'escrow', type: 'approve', readOnly: true }
    ],
    [MODES.STACK]: [
        // Stack mode - iterate through all brains
        { name: 'sandbox', type: 'capability', capability: 'canRead' },
        { name: 'vaf', type: 'validate' },
        { name: 'qos', type: 'rateLimit' },
        { name: 'escrow', type: 'approve' }
    ]
};

// ==================== EXECUTION ====================

/**
 * (round 35) Ask lib/gate.js for the capability verdict without ever letting a
 * broken sandbox escape untyped. `handler` is the sandbox MODULE (see
 * _getSandbox); the sandbox instance the gate needs is defaultSandbox.
 *
 * A module without defaultSandbox (an embedder-supplied object) keeps the old
 * direct-call contract, still wrapped so a throw becomes answerable.
 */
function _sandboxVerdict(handler, capability, ctx) {
    const inst = handler && handler.defaultSandbox;
    try {
        const gate = require('./gate');
        if (gate && typeof gate.checkCapability === 'function') {
            // A missing/unloadable sandbox module still asks the shared gate:
            // gate distinguishes the standalone "no sandbox in process"
            // posture (allow + advisory) from a present-but-broken module
            // (typed refusal). An embedder-supplied module without a
            // defaultSandbox keeps its direct can() contract below.
            const options = {
                scope: 'pipeline',
                operation: (ctx && ctx.operation) || capability
            };
            if (inst) options.sandbox = inst;
            if (inst || !handler) return gate.checkCapability(capability, options);
        }
        if (handler && typeof handler.can === 'function') {
            return { allowed: !!handler.can(capability) };
        }
        return { allowed: true };
    } catch (e) {
        return { allowed: false, error: (e && e.message) || 'sandbox-unavailable' };
    }
}

/**
 * Run a single handler
 * @private
 */
async function _runHandler(handlerConfig, ctx) {
    const { name, type: _type, capability, readOnly } = handlerConfig;
    let handler = null;

    switch (name) {
        case 'sandbox':
            handler = _getSandbox();
            if (!handler && !capability) return true;

            if (capability) {
                // (round 35) ONE policy owner, and a sandbox that THROWS must
                // answer a TYPED refusal. This used to call handler.can()
                // directly: a corrupt/throwing sandbox escaped as an untyped
                // error out of every pipeline.run handler (no caller can
                // branch on that), and the verdict bypassed lib/gate.js — the
                // safe-by-default stub rule plus whatever the sandbox itself
                // consults behind can() (sudo task scope). gate is total: a
                // throwing can() comes back as {allowed:false, error}, so the
                // outcomes are allow (a stub advisory is gate's, once per
                // process) or a typed CAPABILITY_NOT_ALLOWED.
                const verdict = _sandboxVerdict(handler, capability, ctx);
                if (verdict.allowed !== true) {
                    const why = verdict.error ? ' (sandbox unavailable: ' + verdict.error + ')' : '';
                    throw new errors.VantError(`Pipeline blocked: ${capability} denied${why}`, {
                        code: errors.CODES.CAPABILITY_NOT_ALLOWED,
                        retryable: false
                    });
                }
            }
            return true;

        case 'vaf':
            handler = _getVaf();
            if (!handler) return true;

            if (handler.check) {
                // VAF validate - flexible ctx handled
                // (P4 RAG seam) ctx.options.blobContent (lib/search.js'
                // internal corpus scorer) rides this narrow opt-in: the
                // length gate stays, the caller-input pattern scans don't
                // apply to owner-owned doc content. Callers can never set
                // it - MCP schemas expose no such field.
                const vafOpts = { mode: readOnly ? 'read' : 'strict' };
                if (ctx && ctx.options && ctx.options.blobContent) vafOpts.blobContent = true;
                try {
                    handler.check(ctx, vafOpts);
                } catch (e) {
                    _emit('pipeline:vaf:blocked', { ctx, error: e.message });
                    throw new errors.VantError('Pipeline VAF blocked: ' + e.message, {
                        code: errors.CODES.VAF_INPUT_INVALID,
                        retryable: false
                    });
                }
            }
            return true;

        case 'qos':
            handler = _getQos();
            if (!handler) return true;

            if (handler.execute) {
                try {
                    await handler.execute(ctx);
                } catch (e) {
                    if (e.code === errors.CODES.RATE_LIMITED ||
                        e.code === errors.CODES.RATE_LIMIT_EXCEEDED) {
                        _emit('pipeline:qos:rate-limited', { ctx });
                        throw e;
                    }
                    throw e;
                }
            } else if (handler.QoS) {
                // QoS class with check method
                const qos = new handler.QoS({ maxPerMinute: 60, maxPerSecond: 10 });
                try {
                    await qos.check(ctx.operation || '_pipeline_', 'execute');
                } catch (e) {
                    _emit('pipeline:qos:rate-limited', { ctx });
                    throw new errors.VantError('Pipeline rate limited', {
                        code: errors.CODES.RATE_LIMITED,
                        retryable: true
                    });
                }
            }
            return true;

        case 'escrow':
            handler = _getEscrow();
            if (!handler) return true;

            if (handler.execute) {
                try {
                    await handler.execute(ctx);
                } catch (e) {
                    _emit('pipeline:escrow:blocked', { ctx, error: e.message });
                    throw e;
                }
            }
            return true;

        default:
            console.warn('[PIPELINE] Unknown handler:', name);
            return true;
    }
}

/**
 * Main pipeline execution
 * @param {Object} ctx - Context with input, operation, etc
 * @param {Function} operation - Operation to run
 * @param {Object} options - Options: mode, stack, etc
 */
async function run(ctx, operation, options = {}) {
    // (settle-truth) The two arguments this function dereferences before it can
    // do anything used to fail with a RAW TypeError from inside the first
    // _emit (`ctx.operation`) or from `await operation()`. A caller cannot
    // branch on a TypeError, which is the same refusal class the rest of the
    // library names.
    if (!ctx || typeof ctx !== 'object') {
        throw new errors.VantError('Pipeline run requires a context object (got ' +
            (ctx === null ? 'null' : typeof ctx) + ')',
            { code: errors.CODES.INPUT_VALIDATION_FAILED, retryable: false });
    }
    if (typeof operation !== 'function') {
        throw new errors.VantError('Pipeline run requires an operation function (got ' + typeof operation + ')',
            { code: errors.CODES.INPUT_VALIDATION_FAILED, retryable: false });
    }

    const mode = options.mode || MODES.DUAL;
    const chain = MODE_CHAINS[mode] || MODE_CHAINS[MODES.DUAL];

    // (vant#547) The chain has RUN from here on, whatever the verdict is. This
    // increments BEFORE the middleware so a refusal (capability, VAF, QoS,
    // escrow) still counts as a chain execution - a caller that bypassed the
    // chain is a zero delta, not a refusal.
    chainWitness.chainEntered(mode);

    // Emit start
    _emit('pipeline:start', { ctx, mode, operation: ctx.operation });

    try {
        // Run handler chain
        for (const handlerConfig of chain) {
            await _runHandler(handlerConfig, ctx);
        }

        // Execute the actual operation
        const result = await operation();

        // Emit complete
        _emit('pipeline:complete', { ctx, mode, operation: ctx.operation });

        return result;
    } catch (e) {
        // (settle-truth) The bus heard 'start' and then nothing: a refused run
        // was invisible to every listener, which is how a rejection could look
        // like a run that simply never finished. One settle, named, and the
        // original error is what the caller still gets.
        _emit('pipeline:error', {
            ctx,
            mode,
            operation: ctx.operation,
            code: (e && e.code) || null,
            message: (e && e.message) || String(e)
        });
        throw e;
    }
}

/**
 * Run pipeline across all brains in stack
 * @param {Object} ctx - Context
 * @param {Function} operation - Operation to run per brain
 * @param {Object} options - Options
 */
async function runStack(ctx, operation, options = {}) {
    const brain = _getBrain();
    if (!brain || !brain.getStack) {
        // No brain - just run once
        return await run(ctx, operation, { ...options, mode: MODES.PRIVATE });
    }

    const stack = brain.getStack();
    const results = [];

    for (const brainName of stack) {
        const brainCtx = {
            ...ctx,
            brain: brainName,
            operation: ctx.operation + ':' + brainName
        };

        // Push brain context
        if (brain.pushBrain) {
            brain.pushBrain(brainName);
        }

        try {
            const result = await run(brainCtx, operation, { ...options, mode: MODES.PRIVATE });
            results.push({ brain: brainName, success: true, result });
        } catch (e) {
            results.push({ brain: brainName, success: false, error: e.message });
        } finally {
            if (brain.removeBrain) {
                // (settle-truth) removeBrain persists the stack, so it can fail —
                // and a throw from a finally REPLACES the return value: every
                // result this loop collected was discarded and runStack rejected
                // after doing the work (measured: 'persist refused' out of a
                // completed run). A pointer that could not be popped is a fact
                // to report, never a reason to lose the results.
                try {
                    brain.removeBrain();
                } catch (e) {
                    _emit('pipeline:stack:pointer-stuck', { brain: brainName, error: e.message });
                }
            }
        }
    }

    // (K7-row witness) attest of outcomes: the stack's completion journals
    // through the kernel gate, best-effort (clerk-not-judge: the pipeline
    // never blocks on bookkeeping; a witness fault is swallowed and the
    // kernel's own ledger carries the typed refusal). Kernel time only.
    try {
        const { kernelWitnessOutcome } = require('./pipeline-kernel-witness');
        kernelWitnessOutcome(operation, results);
    } catch (_e) { /* best effort */ }

    return results;
}

// ==================== UTILITIES ====================

/**
 * Get pipeline status
 */
function getStatus() {
    return {
        name: 'Pipeline',
        version: '0.8.6',
        modes: Object.keys(MODES),
        handlers: {
            sandbox: !!_getSandbox(),
            vaf: !!_getVaf(),
            qos: !!_getQos(),
            escrow: !!_getEscrow()
        }
    };
}

/**
 * Get available modes
 */
function getModes() {
    return { ...MODES };
}

// ==================== RUNTIME OPERATOR ====================
// Absorbed from runop.js

/**
 * Get config gate value
 */
function _gate(cfg, path, defaultVal) {
    if (!cfg) return defaultVal;

    const shortKey = path.replace('layers.', '');

    if (cfg.getFlag) {
        const flag = cfg.getFlag(shortKey);
        if (flag !== null && flag !== undefined) return flag;
    }

    if (cfg.get) {
        const val = cfg.get(path);
        if (val !== null && val !== undefined) return val;
    }

    return defaultVal;
}

/**
 * Initialize runtime layers based on config gates
 */
async function initLayers(options = {}) {
    const { taskId = null, debug = false } = options;
    // `let`, not a destructured const: the fallback below ASSIGNS cfg, and
    // assigning a const threw a TypeError that the try swallowed — so a
    // call without options.config ran on cfg = null: every layers.* config
    // gate was ignored (defaults only) and the MCP layer bound 3457 no
    // matter what mcp.port said.
    let cfg = options.config || null;

    if (_state.status === 'running') {
        return { error: 'Already running', agentId: _state.agentId, code: 'CONFLICT' };
    }

    _state.status = 'starting';

    // (settle-truth) A start that THREW left the state machine claiming
    // 'starting' forever: measured with a config whose get() throws, the status
    // after the rejected initLayers was 'starting', so runtimeRun answered "Not
    // running" under a status that said otherwise and no supervisor could tell
    // a failed start from one still in flight. The span below either settles
    // 'running' or resets to 'stopped' on its way out.
    try {
        return await _startLayers(cfg, taskId, debug);
    } catch (e) {
        _state.layers = {};
        _state.status = 'stopped';
        throw e;
    }
}

/**
 * The body of a start, split out so initLayers can settle the state machine in
 * one place whichever line throws first.
 * @private
 */
async function _startLayers(cfg, taskId, debug) {
    if (!cfg) {
        try { cfg = require('./config'); } catch (e) {}
    }
    _state.config = cfg;

    if (debug) console.log('[pipeline] Config:', cfg ? 'loaded' : 'none');

    const gates = {
        sudo: _gate(cfg, 'layers.sudo', true),
        sandbox: _gate(cfg, 'layers.sandbox', true),
        format: _gate(cfg, 'layers.format', true),
        qos: _gate(cfg, 'layers.qos', false),
        escrow: _gate(cfg, 'layers.escrow', false),
        audit: _gate(cfg, 'layers.audit', true),
        legal: _gate(cfg, 'layers.legal', true),
        mcp: _gate(cfg, 'layers.mcp', true),
        brain: _gate(cfg, 'layers.brain', true),
        consensus: _gate(cfg, 'layers.consensus', true)
    };

    if (debug) console.log('[pipeline] Gates:', JSON.stringify(gates));

    const layers = {};
    // (round 40) A gated layer that fails to load/init/start is NOT a running
    // runtime. Every branch used to swallow its error into a debug-only log and
    // the tail unconditionally claimed `started:true, status:'running'` while
    // listing the failed module — measured with mcp.start throwing EADDRINUSE:
    // the door never bound, yet {"started":true,"status":"running"}. Failures
    // are collected here and the answer is degraded (state machine stays
    // 'stopped'); a successfully-started layer is only listed after it started.
    const failures = [];
    const failed = (name, e) => {
        const error = e && e.message ? e.message : String(e);
        const code = e && e.code;
        failures.push(code ? { name, error, code } : { name, error });
        if (debug) console.log('[pipeline] ' + name + ':', error);
    };

    // Initialize gated layers
    if (gates.sudo) {
        try {
            const sudoLayer = require('./sudo');
            await sudoLayer.init?.({ taskId, layers: ['read', 'write', 'exec', 'network'] });
            layers.sudo = sudoLayer;   // listed only once it started
        } catch (e) { failed('sudo', e); }
    }

    if (gates.sandbox) {
        try {
            const sandboxLayer = require('./sandbox');
            await sandboxLayer.init?.({ taskId });
            layers.sandbox = sandboxLayer;   // listed only once it started
        } catch (e) { failed('sandbox', e); }
    }

    if (gates.qos) {
        try { layers.qos = require('./qos'); } catch (e) { failed('qos', e); }
    }

    if (gates.escrow) {
        try { layers.escrow = require('./escrow'); } catch (e) { failed('escrow', e); }
    }

    if (gates.audit) {
        try { layers.audit = require('./audit'); } catch (e) { failed('audit', e); }
    }

    if (gates.legal) {
        try { layers.legal = require('./legal'); } catch (e) { failed('legal', e); }
    }

    if (gates.brain) {
        try { layers.brain = require('./brain'); } catch (e) { failed('brain', e); }
    }

    if (gates.consensus) {
        try { layers.consensus = require('./consensus'); } catch (e) { failed('consensus', e); }
    }

    if (gates.mcp) {
        try {
            const mcpLayer = require('./mcp');
            const port = cfg?.get?.('mcp.port') || 3457;
            // Assign AFTER start: a failed bind must not leave the door in
            // `layers`, or the answer names a layer that never listened.
            await mcpLayer.start?.({ port });
            layers.mcp = mcpLayer;
        } catch (e) { failed('mcp', e); }
    }

    _state.layers = layers;
    _state.failedLayers = failures;

    if (failures.length) {
        // Degraded, never "running": the supervisor/status surfaces must be
        // able to refuse to proceed on a runtime whose door never bound.
        _state.status = 'stopped';
        return {
            started: false,
            status: 'degraded',
            gates,
            layers: Object.keys(layers),
            failedLayers: failures
        };
    }

    _state.status = 'running';

    return {
        started: true,
        status: _state.status,
        gates,
        layers: Object.keys(layers),
        failedLayers: []
    };
}

/**
 * Run operation through runtime layers
 */
async function runtimeRun(operation, options = {}) {
    if (_state.status !== 'running') {
        return { error: 'Not running', status: _state.status, code: 'CONFLICT' };
    }

    const { _debug = false } = options;

    try {
        if (_state.layers.sudo?.can && !_state.layers.sudo.can(operation)) {
            return { error: 'sudo denied', operation, code: 'SUDO_DENIED' };
        }

        // DECISION (round 29): this is a layer REPORT, not the write gate, and
        // it is deliberately NOT migrated to gate.checkCapability. runtimeRun is
        // the runtime layer-diagnostic runner — no in-tree caller (pinned by
        // tests/audit-round29-netgate.test.js R29-P1) — and its job is to say
        // WHICH layers deny an operation, so it must report the sandbox's raw
        // verdict. Migrating this line would make the diagnostic claim a
        // posture it is not enforcing. ENFORCEMENT lives in runChain above,
        // which routes through gate.requireCapability (safe-by-default: an
        // untouched stub allows with one advisory, an explicit deny throws).
        if (_state.layers.sandbox?.can && !_state.layers.sandbox.can(operation)) {
            return { error: 'sandbox denied', operation, code: 'CAPABILITY_NOT_ALLOWED' };
        }

        if (_state.layers.qos?.check) {
            const qosOk = await _state.layers.qos.check(operation);
            if (!qosOk) return { error: 'qos denied', operation, code: 'RATE_LIMIT_EXCEEDED' };
        }

        if (_state.layers.escrow?.can && !_state.layers.escrow.can(operation)) {
            return { error: 'escrow denied', operation, code: 'ESCROW_DENIED' };
        }

        if (_state.layers.legal?.checkGate) {
            const legalCheck = _state.layers.legal.checkGate('run', operation);
            if (!legalCheck) {
                return { error: 'legal denied', blocked: true, operation, code: 'PERMISSION_DENIED' };
            }
        }

        _emit('pipeline:executing', { operation });

        return { success: true, operation };

    } catch (e) {
        return { error: e.message, operation, code: (e && typeof e.code === 'string' && e.code) || 'INTERNAL_ERROR' };
    }
}

/**
 * Stop runtime
 */
// (settle-truth) A shutdown may not wait on a layer that never answers. The
// measured case: mcp.stop() returning a promise that never settles left
// runtimeStop unresolved forever and the status stamped 'stopping', so a
// supervisor could neither finish nor retry. The deadline is a bound on the
// WAIT, not a verdict on the layer: a layer that misses it is named in the
// result and shutdown proceeds.
const STOP_LAYER_DEADLINE_MS = 5000;

async function runtimeStop(_options = {}) {
    if (_state.status === 'stopped') {
        // (round 40) A DEGRADED start settles 'stopped' while some layers did
        // load and the failure list is still set. Stop is where a supervisor
        // expects a clean slate, so it clears both instead of reporting a bare
        // alreadyStopped over state that still names a failed layer.
        const partial = (_state.failedLayers && _state.failedLayers.length) ||
            Object.keys(_state.layers).length > 0;
        if (partial) {
            _state.layers = {};
            _state.failedLayers = [];
            return { alreadyStopped: true, cleared: true };
        }
        return { alreadyStopped: true };
    }

    _state.status = 'stopping';

    let mcp = null;
    if (_state.layers.mcp?.stop) {
        const deadlineMs = Number(_options.deadlineMs) > 0 ? Number(_options.deadlineMs) : STOP_LAYER_DEADLINE_MS;
        let timer = null;
        // The layer is discarded next line, so a refusal has no caller to act on;
        // the ONLY fact worth keeping is whether it answered in time.
        const timeout = new Promise((resolve) => {
            timer = setTimeout(() => resolve('timeout'), deadlineMs);
            if (timer && typeof timer.unref === 'function') timer.unref();
        });
        try {
            const answer = await Promise.race([
                Promise.resolve()
                    .then(() => _state.layers.mcp.stop())
                    .then(() => 'stopped', (e) => 'failed: ' + e.message),
                timeout
            ]);
            mcp = answer;
        } finally {
            clearTimeout(timer);
        }
    }

    _state.layers = {};
    _state.status = 'stopped';
    // (round 40) A stop clears the degraded record too: the next start owns the
    // verdict, and a stale failure list must not outlive the runtime it named.
    _state.failedLayers = [];

    return mcp === null ? { stopped: true } : { stopped: true, mcp };
}

/**
 * Get runtime status
 */
function getRuntimeStatus() {
    return {
        status: _state.status,
        agentId: _state.agentId,
        session: _state.session,
        layers: Object.keys(_state.layers),
        // (round 40) Which gated layers did not start. Empty means every gate
        // that was on loaded; a non-empty list with status 'stopped' is the
        // honest answer to a degraded start.
        failedLayers: Array.isArray(_state.failedLayers) ? _state.failedLayers.slice() : [],
        gates: {
            sudo: !!_state.layers.sudo,
            sandbox: !!_state.layers.sandbox,
            qos: !!_state.layers.qos,
            escrow: !!_state.layers.escrow,
            audit: !!_state.layers.audit,
            mcp: !!_state.layers.mcp
        }
    };
}

// ==================== SECURITY CHAIN (B-2) ====================
//
// The ONE security chain (consolidates the divergent hand-rolled copies that
// used to live in brain.js and agents.js — see labs/COHESION_AUDIT.md B-2).
// Canonical sequence for brain/agent flows:
//
//   sandbox capability (safe-by-default) → vaf → qos → rls → escrow (writes)
//
// Contract:
//  - SECURITY DENIALS (capability, validation, rate-limit, rls, escrow)
//    throw VantError with a code — never swallowed.
//  - INFRASTRUCTURE unavailability (module missing/broken) degrades to
//    warn + allow for that layer only. Fail-open applies to broken plumbing,
//    never to a configured verdict.
//  - Returns { cleanup } — call to release the qos concurrency slot
//    (idempotent-safe). Callers that skip it leak the slot.
//
// Two fail-open bugs this chain fixes vs the old brain.js copy:
//  1. vaf.check THROWS its coded rejections (VAF_CONTENT_BLOCKED,
//     SECURITY_PATH_TRAVERSAL, ...). The old chain only rethrew
//     INPUT_VALIDATION_FAILED, so real rejections hit the catch branch and
//     were logged as "vaf check unavailable" — malicious content PASSED.
//  2. escrow canWrite returns { allowed, results } OBJECTS. The old chain
//     tested `if (!canWrite)` — an object denial was truthy and PASSED.

const _CHAIN_VAF_REJECT = (code) => {
    const c = String(code || '');
    return c.startsWith('VAF_') ||
        c === 'SECURITY_PATH_TRAVERSAL' ||
        c === 'INPUT_VALIDATION_FAILED';
};

async function runChain(operation, options = {}) {
    // (vant#547) The brain/agent chain is the same witness: a process that only
    // does brain work must still be able to say its chain ran.
    chainWitness.chainEntered('chain');
    const { type = 'read', category = '', key = '', content = '' } = options;
    const isWrite = options.write === true ||
        type === 'write' || operation === 'write' || operation === 'save';

    // 0. Sandbox capability gate — the layer the old hand-rolled chains
    //    skipped entirely. Safe-by-default: an untouched (never-configured)
    //    sandbox allows with a one-time warning (gate.js handles both);
    //    an explicitly configured sandbox is enforced strictly.
    try {
        const gate = require('./gate');
        if (gate && gate.requireCapability) {
            gate.requireCapability(isWrite ? 'canWrite' : 'canRead', {
                scope: options.scope || 'brain',
                operation
            });
        }
    } catch (e) {
        if (e.code === 'CAPABILITY_NOT_ALLOWED') throw e;
        console.warn('[pipeline] capability gate unavailable:', e.message);
    }

    // 1. VAF: input validation. check() throws its own coded verdicts —
//    those ARE the security decision and must propagate (fix #1).
//    (issues #212/#213) THE FIELD-SPLIT SCAN. The old blob scan ran the
//    whole path+content wall over ONE serialized JSON string, so the learn
//    CONTENT — owner-owned agent-voice prose — was scanned as if it were
//    a path AND a command line: any note mentioning ~/x, ../x, /home/x,
//    $HOME, '; ', ' | ', '&&' failed the entire write with 'Path
//    blocked'/'Content blocked' (issue #212 even quotes vaf's own comment
//    promising the opposite). Now the fields are validated for what they
//    ARE: category/key are CALLER path input (full wall, traversal
//    normally refused), content is owner-owned prose (narrowed
//    PROSE_PATTERNS lane via vaf.check proseContent: payload checks kept,
//    bare metacharacter heuristics dropped). The content scan is also
//    FULL-LENGTH now — the old content.slice(0, 500) serialized slice
//    let an attack hide at offset 500. proseContent rides the same
//    library-internal seam as blobContent: callers cannot set it from
//    tool schemas.
    try {
        const vaf = require('./vaf');
        if (vaf && vaf.check) {
            if (category != null && String(category).length > 0) {
                vaf.check(String(category).slice(0, 200), { type: 'string', name: 'category', required: false, maxLength: 200, mode: isWrite ? 'strict' : 'read' });
            }
            if (key != null && String(key).length > 0) {
                vaf.check(String(key).slice(0, 200), { type: 'string', name: 'key', required: false, maxLength: 200, mode: isWrite ? 'strict' : 'read' });
            }
            if (typeof content === 'string' && content.length > 0) {
                vaf.check(content, { type: 'string', name: 'content', required: false, proseContent: true, mode: isWrite ? 'strict' : 'read' });
            } else if (content && typeof content !== 'string') {
                vaf.check(JSON.stringify(content), { type: 'string', name: 'content', required: false, proseContent: true, mode: isWrite ? 'strict' : 'read' });
            }
        }
    } catch (e) {
        if (_CHAIN_VAF_REJECT(e.code)) throw e;
        console.warn('[pipeline] vaf check unavailable:', e.message);
    }

    // 2. QoS: concurrency slot + write size limit
    //
    // (settle-truth) ONE refund per acquire. This closure is handed back to the
    // caller as "idempotent-safe" (see the header contract) and it was not: the
    // RLS and escrow denial paths ALSO called it before throwing, so a denial
    // refunded TWICE. qos.decrementActive() clamps at zero, so the damage is not
    // a negative counter - it is that a PEER's held slot disappears: measured
    // with one peer holding a slot, an RLS denial took the count 1 -> 0, i.e.
    // one refusal widened the concurrency cap for the rest of the process.
    let qosCleanup = null;
    let qosRefunded = false;
    const refundQos = () => {
        if (!qosCleanup || qosRefunded) return;
        qosRefunded = true;
        qosCleanup();
    };
    try {
        const qos = require('./qos');
        if (qos && qos.canProceed) {
            if (!qos.canProceed()) {
                _emit('pipeline:chain:throttled', { operation, timestamp: Date.now() });
                throw new errors.VantError('Circuit breaker open', { code: errors.CODES.CIRCUIT_BREAKER_OPEN });
            }
            if (isWrite && content) {
                const sizeCheck = qos.checkInputSize(JSON.stringify({ category, key, content }));
                if (sizeCheck && !sizeCheck.valid) {
                    throw new errors.VantError('Input too large', { code: errors.CODES.VAF_TOO_LONG });
                }
            }
            qos.incrementActive();
            qosCleanup = () => qos.decrementActive();
        }
    } catch (e) {
        refundQos();
        if (e.code === errors.CODES.CIRCUIT_BREAKER_OPEN || e.code === errors.CODES.VAF_TOO_LONG) throw e;
        console.warn('[pipeline] qos check unavailable:', e.message);
    }

    // 3. RLS: row-level permission (reads and writes). Denials may be
    //    boolean false OR { allowed: false } shapes — accept both.
    try {
        const rls = require('./rls');
        if (rls && (rls.checkRead || rls.checkWrite)) {
            const userCtx = options.userCtx || {};
            const hasSubject = !!(userCtx.userId || userCtx.workspace ||
                (Array.isArray(userCtx.roles) && userCtx.roles.length));
            if (hasSubject) {
                // RLS judges a user context. No user in the context (bare CLI
                // call, internal job) means there is no RLS subject to check,
                // so skip instead of denying every anonymous write (which
                // fired a misleading "rls check unavailable: Access denied"
                // warning on every local write).
                const resource = options.category || options.key || 'brain';
                const op = isWrite ? 'write' : 'read';
                const checkFn = isWrite ? (rls.checkWrite || rls.checkRead) : (rls.checkRead || rls.checkWrite);
                const permitted = await checkFn.call(rls, userCtx, resource, op);
                const denied = permitted === false ||
                    (permitted && typeof permitted === 'object' && permitted.allowed === false);
                if (denied) {
                    _emit('pipeline:chain:rls-denied', { operation, category, key, timestamp: Date.now() });
                    throw new errors.VantError('RLS: Access denied', { code: errors.CODES.ESCROW_DENIED });
                }
            }
        }
    } catch (e) {
        refundQos();
        // rls.checkRead/checkWrite THROW RLS_DENIED on a configured denial (the
        // boolean-false shape is only the other accepted spelling). Swallowing
        // that coded refusal as "rls check unavailable" let the write proceed.
        if (e.code === errors.CODES.ESCROW_DENIED || e.code === errors.CODES.RLS_DENIED) throw e;
        console.warn('[pipeline] rls check unavailable:', e.message);
    }

    // 4. Escrow: write approval. canWrite returns { allowed, results } —
    //    judge the .allowed flag, never truthiness of the object (fix #2).
    if (isWrite) {
        try {
            const escrow = require('./escrow');
            if (escrow && escrow.create) {
                const escrowInstance = escrow.create({ habitat: options.habitat || 'default' });
                if (escrowInstance && escrowInstance.canWrite) {
                    const verdict = await escrowInstance.canWrite(options.userCtx || {}, { category, key });
                    const allowed = verdict === true ||
                        (verdict && typeof verdict === 'object' && verdict.allowed === true);
                    if (!allowed) {
                        _emit('pipeline:chain:escrow-denied', { operation, category, key, timestamp: Date.now() });
                        throw new errors.VantError('Write not permitted', { code: errors.CODES.ESCROW_DENIED });
                    }
                }
            }
        } catch (e) {
            if (e.code === errors.CODES.ESCROW_DENIED || e.code === errors.CODES.RLS_DENIED) {
                refundQos();
                throw e;
            }
            console.warn('[pipeline] escrow check unavailable:', e.message);
        }
    }

    // Always a function, always safe to call more than once (the header's
    // contract), and a no-op when no slot was ever taken.
    return { cleanup: refundQos };
}

// ==================== EXPORTS ====================

module.exports = {
    // Middleware pipeline executor (used by all services)
    run,
    runStack,

    // The single security chain (B-2) — brain/agent flows
    runChain,

    // Modes
    MODES,
    getModes,

    // Middleware status
    getStatus,

    // (vant#547) chain_calls: the monotonic count of chain executions in this
    // process, plus the tool-call ratio the MCP door grades itself against.
    witness: chainWitness.snapshot,

    // Runtime operator (runop) - explicit names, never shadow middleware `run`
    initLayers,
    runtimeRun,
    runtimeStop,
    runtimeStatus: getRuntimeStatus,

    // Constants for other modules
    PUBLIC: MODES.PUBLIC,
    PRIVATE: MODES.PRIVATE,
    REMOTE: MODES.REMOTE,
    DUAL: MODES.DUAL,
    STACK: MODES.STACK,
};

// (K7-row) the witness lives in its own module (one-way: it requires
// nothing but the kernel and this file's exports read through require('.')
// lazily — see pipeline-kernel-witness.js header).
