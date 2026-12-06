/**
 * Gate - shared safe-by-default security chain helpers (v0.8.6)
 *
 * Extracts the capability/rate-limit gate pattern that was cloned inline in
 * trust.js, market.js, memory.js (and mirrors storage.js). One implementation
 * instead of four divergent copies.
 *
 * SAFE-BY-DEFAULT SEMANTICS (single source of truth):
 * - Sandbox missing entirely            -> allow (standalone usage)
 * - Sandbox is the untouched default stub -> allow with ONE-TIME warning
 * - Sandbox explicitly configured       -> enforce (deny throws/returns blocked)
 *
 * Stub detection uses Sandbox._explicitlyConfigured (set true by constructor
 * options, setCapabilities(), setScopes()). The previous per-module clones
 * compared captured `sandbox.can` method references - but can() is a PROTOTYPE
 * method shared by every instance, so the comparison was always true and the
 * gate allowed everything even after explicit configuration. That hole is
 * closed here (see tests/security-hardening.test.js regression coverage).
 */

const WARN_INTERVAL_MS = 60000; // re-warn occasionally so misconfig isn't silent forever

let _lastWarnAt = {};
let _sandboxMod = null;
let SandboxClass = null;
// (round 58) A broken sandbox module is NOT an absent one. "No sandbox in
// process" is the documented standalone posture; "the sandbox could not be
// loaded" (syntax error, missing transitive dependency, partial build) used to
// fall into the same branch and read as allow-everything. This remembers the
// failure so checkCapability can refuse instead.
let _sandboxLoadError = null;

const SANDBOX_ABSENT_RE = /^Cannot find module '\.\/sandbox'/;

function _getSandboxMod() {
    // (F-2 fix) cache-resilient: during the gate→sandbox→vaf→storage→gate
    // require cycle, this can first run while sandbox.js is mid-init — caching
    // a PARTIAL export whose defaultSandbox lacks methods. Verify the member
    // we rely on before caching; retry until sandbox finishes initializing.
    if (_sandboxMod && _sandboxMod.defaultSandbox) return _sandboxMod;
    try {
        const candidate = require('./sandbox');
        if (candidate && candidate.defaultSandbox) {
            _sandboxMod = candidate;
            _sandboxLoadError = null;
        }
        return _sandboxMod;
    } catch (e) {
        // (round 58) A require that fails while sandbox.js is STILL INITIALIZING
        // is a transient circular-load artifact, not a broken build: the
        // gate→sandbox→vaf→storage→gate (and →escrow→config→gate) circles reach
        // this catch mid-load, where a sibling module's top-level code throws
        // on a partial export (measured: "Escrow is not a constructor"). Those
        // calls happen before the circle unwinds, so denying here would refuse
        // a legitimate read in a perfectly healthy tree. Only a load that fails
        // when sandbox is not mid-load is a real unavailable-sandbox verdict.
        let midLoad = false;
        try {
            const cached = require.cache[require.resolve('./sandbox')];
            midLoad = !!(cached && cached.loaded === false);
        } catch (ignored) { /* resolve failed: fall through to the real verdict */ }
        if (midLoad) return _sandboxMod || null;
        // Only the sandbox module's own absence is the standalone posture. Any
        // other failure means it is present but unusable, and a capability
        // gate that cannot ask must not answer "allowed".
        const message = String((e && e.message) || e || '');
        const absent = !!e && e.code === 'MODULE_NOT_FOUND' && SANDBOX_ABSENT_RE.test(message);
        // (round 58) Only a LOAD failure is evidence the sandbox is unusable: a
        // missing module (the sandbox's own deps included), a syntax error, or
        // an ESM/bundler load refusal. A TypeError such as "Escrow is not a
        // constructor" is a sibling module's top-level code running against a
        // partial export during the require circle - the sandbox module loads
        // fine once the circle unwinds - so it must not produce a deny.
        const loadFailure = !!e && (
            e.code === 'MODULE_NOT_FOUND' ||
            e.name === 'SyntaxError' ||
            e.code === 'ERR_REQUIRE_ESM' ||
            e.code === 'ERR_REQUIRE_ASYNC_MODULE'
        );
        if (!absent && loadFailure) {
            _sandboxLoadError = {
                code: (e && e.code) || 'GATE_SANDBOX_UNAVAILABLE',
                message: message.slice(0, 300)
            };
        }
        return _sandboxMod || null;
    }
}

function _getSandboxClass() {
    if (!SandboxClass) {
        const mod = _getSandboxMod();
        SandboxClass = mod && mod.Sandbox ? mod.Sandbox : null;
    }
    return SandboxClass;
}

/**
 * Is this sandbox the untouched default stub?
 * True when it is NOT explicitly configured and its `can` is the prototype
 * method (i.e. no per-instance override was installed).
 */
function _isUntouchedStub(sandbox) {
    if (sandbox._explicitlyConfigured === true) return false;
    if (sandbox._explicitlyConfigured === false) return true;
    // Sandbox without the flag (foreign object): fall back to prototype check
    const S = _getSandboxClass();
    if (S && sandbox instanceof S) return true;
    return false;
}

function _warn(scope, message) {
    // (issue #230) The vant dispatcher spawns each subcommand in a child
    // process; parent and child share the same posture decision, so the
    // per-process latch alone printed the advisory twice per invocation
    // (parent dispatch read + child route read). The dispatcher marks spawned
    // children with VANT_GATE_QUIET=1 — the invocation's ONE warning then
    // comes from the parent, the child stays quiet. The latch below remains
    // per-process so a LONG-LIVED process still re-warns if its posture
    // changes (60s). Explicitly configured sandboxes still enforce normally
    // and never touch the advisory at all.
    if (process.env.VANT_GATE_QUIET === '1') return;
    const now = Date.now();
    // Keyed by MESSAGE, not scope: config and storage both consult the same
    // untouched stub, so a scope key printed the identical sentence twice on
    // every command a fresh install ran.
    if (!_lastWarnAt[message] || now - _lastWarnAt[message] > WARN_INTERVAL_MS) {
        _lastWarnAt[message] = now;
        // eslint-disable-next-line no-console
        console.warn(`[${scope}] ${message}`);
    }
}

/**
 * Capability check -> { allowed, error? }
 *
 * @param {string} capability - e.g. 'canWrite'
 * @param {Object} options - { scope: 'trust'|'market'|..., sandbox: override }
 */
function checkCapability(capability, options = {}) {
    const scope = options.scope || 'gate';
    let sandbox = options.sandbox;

    if (!sandbox) {
        const mod = _getSandboxMod();
        sandbox = mod && mod.defaultSandbox;
    }
    if (!sandbox || typeof sandbox.can !== 'function') {
        if (!options.sandbox && _sandboxLoadError) {
            // Present but broken: fail closed and name the cause.
            return {
                allowed: false,
                error: 'sandbox unavailable: ' + _sandboxLoadError.message,
                code: 'GATE_SANDBOX_UNAVAILABLE',
                cause: _sandboxLoadError.code
            };
        }
        return { allowed: true }; // standalone usage, no sandbox in process
    }

    // Untouched default stub: allow (safe-by-default) with a warning
    if (_isUntouchedStub(sandbox)) {
        _warn(scope, 'Sandbox not configured; allowing by default. Configure sandbox capabilities to enforce.');
        return { allowed: true };
    }

    // Explicitly configured sandbox: enforce
    try {
        return { allowed: !!sandbox.can(capability) };
    } catch (e) {
        return { allowed: false, error: e.message };
    }
}

/**
 * Throwing variant - throws VantError CAPABILITY_NOT_ALLOWED when denied.
 *
 * @param {string} capability
 * @param {Object} options - { scope, sandbox, operation }
 */
function requireCapability(capability, options = {}) {
    const _scope = options.scope || 'gate';
    const check = checkCapability(capability, options);
    if (!check.allowed) {
        const errors = require('./error');
        throw new errors.VantError(`ECAP: ${options.operation || capability} not allowed`, {
            code: errors.CODES.CAPABILITY_NOT_ALLOWED,
            retryable: false
        });
    }
    return true;
}

/**
 * Rate limit via QoS -> { allowed, error? }
 * Missing QoS or QoS without check() allows (degraded but functional).
 *
 * @param {string} key - rate limit key, e.g. 'trust:record:agent-1'
 * @param {number} limit
 * @param {Object} options - { scope, qos: override }
 */
function checkRateLimit(key, limit, options = {}) {
    let qos = options.qos;
    if (!qos) {
        try { qos = require('./qos'); } catch (e) { return { allowed: true }; }
    }
    if (!qos || typeof qos.check !== 'function') {
        return { allowed: true };
    }
    try {
        return qos.check(key, limit);
    } catch (e) {
        return { allowed: false, error: e.message };
    }
}

/**
 * Sandbox null-guarded accessor for service modules.
 * Returns the module-level defaultSandbox or null.
 */
function getSandbox() {
    const mod = _getSandboxMod();
    return (mod && mod.defaultSandbox) || null;
}

module.exports = {
    checkCapability,
    requireCapability,
    checkRateLimit,
    getSandbox,
    _isUntouchedStub,
    // read-only test/status seam: null when the sandbox loaded (or was absent)
    _sandboxLoadError: () => (_sandboxLoadError ? { ..._sandboxLoadError } : null)
};
