/**
 * Gate - shared safe-by-default security chain helpers (v0.8.6)
 *
 * Extracts the capability/rate-limit gate pattern that was cloned inline in
 * trust.js, market.js, memory.js (and mirrors storage.js). One implementation
 * instead of four divergent copies.
 *
 * SAFE-BY-DEFAULT SEMANTICS (single source of truth):
 * - Sandbox explicitly configured       -> enforce (deny throws/returns blocked)
 * - Sandbox missing entirely            -> deny with a typed verdict by default
 * - Sandbox is the untouched default stub -> deny with a typed verdict by default
 * - VANT_GATE_STRICT unset/1/true       -> deny missing/untouched (default deny)
 * - VANT_GATE_STRICT=0/false            -> legacy opt-out: allow with a
 *   one-time advisory (standalone)
 * - This package's own bin/ operator CLI entrypoints -> untouched/absent
 *   keeps the one-time advisory unless VANT_GATE_STRICT=1/true is explicit
 * - A malformed VANT_GATE_STRICT value  -> deny (fail closed)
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

/** Is this module export something the gate can actually ask? */
function _sandboxUsable(candidate) {
    return !!(candidate && candidate.defaultSandbox && typeof candidate.defaultSandbox.can === 'function');
}

/** Is sandbox.js still executing (a require cycle), rather than finished? */
function _sandboxMidLoad() {
    try {
        const cached = require.cache[require.resolve('./sandbox')];
        return !!(cached && cached.loaded === false);
    } catch (e) {
        return false;
    }
}

function _getSandboxMod() {
    // (F-2 fix) cache-resilient: during the gate→sandbox→vaf→storage→gate
    // require cycle, this can first run while sandbox.js is mid-init — caching
    // a PARTIAL export whose defaultSandbox lacks methods. Verify the member
    // we rely on before caching; retry until sandbox finishes initializing.
    if (_sandboxMod && _sandboxUsable(_sandboxMod)) return _sandboxMod;
    let candidate = null;
    try {
        candidate = require('./sandbox');
    } catch (e) {
        // (round 58) A require that fails while sandbox.js is STILL INITIALIZING
        // is a transient circular-load artifact, not a broken build: the
        // gate→sandbox→vaf→storage→gate (and →escrow→config→gate) circles reach
        // this catch mid-load, where a sibling module's top-level code throws
        // on a partial export (measured: "Escrow is not a constructor"). Those
        // calls happen before the circle unwinds, so denying here would refuse
        // a legitimate read in a perfectly healthy tree. Only a load that fails
        // when sandbox is not mid-load is a real unavailable-sandbox verdict.
        if (_sandboxMidLoad()) return _sandboxMod || null;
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
    if (_sandboxUsable(candidate)) {
        _sandboxMod = candidate;
        _sandboxLoadError = null;
        return _sandboxMod;
    }
    // (round 60) The require RESOLVED but the module cannot be asked. Round 58
    // only recorded a load that THREW, so a module that hands back a partial
    // or foreign export (an early-exports object, a bundler shim, a cached
    // stub, a defaultSandbox whose can() is gone) still answered "no sandbox
    // in process" - the documented standalone posture, which ALLOWS. Presence
    // without a usable verdict is not absence; record it and let
    // checkCapability/getSandbox fail closed. A mid-load partial is still the
    // transient circle case and stays silent.
    if (!_sandboxMidLoad()) {
        const detail = !candidate
            ? 'it exported nothing'
            : (!candidate.defaultSandbox ? 'it exposes no defaultSandbox' : 'its defaultSandbox has no can()');
        _sandboxLoadError = {
            code: 'GATE_SANDBOX_UNAVAILABLE',
            message: 'the sandbox module loaded but ' + detail + ' (partial build or a foreign module loader)'
        };
    }
    return _sandboxMod || null;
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

const STRICT_ON = new Set(['1', 'true']);
const STRICT_OFF = new Set(['0', 'false']);

/**
 * Is this process one of Vant's own operator CLI entrypoints?
 *
 * The goal says untouched *standalone library* use is denied by default.
 * Vant's bin commands are operator tools, not embedded library callers; they
 * historically run against the untouched stub with the one-time advisory and
 * do not boot the full security chain. An explicit VANT_GATE_STRICT=1 still
 * denies them. Only paths inside this package's bin/ directory qualify.
 */
function _isCliEntry() {
    try {
        if (!require.main || !require.main.filename) return false;
        const path = require('path');
        const binDir = path.resolve(__dirname, '..', 'bin') + path.sep;
        const file = path.resolve(require.main.filename);
        return file.startsWith(binDir) && file.endsWith('.js');
    } catch (e) {
        return false;
    }
}

/** Parse VANT_GATE_STRICT fresh on every call: 1/true/unset on (default deny, except operator CLI entry), 0/false off (legacy opt-out), anything else fails closed. */
function _strictPolicy() {
    const raw = process.env.VANT_GATE_STRICT;
    if (raw === undefined) {
        return { enabled: !_isCliEntry(), invalid: null };
    }
    const value = String(raw).trim().toLowerCase();
    if (STRICT_ON.has(value)) return { enabled: true, invalid: null };
    if (STRICT_OFF.has(value)) return { enabled: false, invalid: null };
    return {
        enabled: true,
        invalid: {
            code: 'GATE_STRICT_INVALID',
            message: 'VANT_GATE_STRICT must be 1/true or 0/false (got ' + JSON.stringify(String(raw).slice(0, 60)) + ')'
        }
    };
}

function _strictUnconfiguredVerdict(capability) {
    return {
        allowed: false,
        refused: true,
        code: 'GATE_SANDBOX_NOT_CONFIGURED',
        cause: 'VANT_GATE_STRICT',
        error: 'sandbox not configured: default deny requires an explicitly configured sandbox for ' + capability + ' (set VANT_GATE_STRICT=0 for the legacy allow-with-advisory posture)'
    };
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
 * Did the OPERATOR declare this capability false?
 *
 * A persisted operator grant is the one statement a fresh CLI process cannot
 * see through `can()`: boot hydrates only the TRUE values (widen-only), so a
 * declared `canWrite:false` left the sandbox untouched and the advisory below
 * let the write through - while `vant sandbox status` printed
 * `canWrite: denied`. A declared deny is a decision and the gate enforces it.
 * An ABSENT key is not a declaration: a fresh install must keep working.
 */
function _declaredDeny(capability, sandbox) {
    try {
        const target = sandbox || (function () {
            const mod = _getSandboxMod();
            return mod && mod.defaultSandbox;
        })();
        if (!target || typeof target.declaredCapability !== 'function') return null;
        const d = target.declaredCapability(capability);
        return d && d.declared === false ? d : null;
    } catch (e) {
        return null;
    }
}

function _declaredGrant(capability, sandbox) {
    try {
        const target = sandbox || (function () {
            const mod = _getSandboxMod();
            return mod && mod.defaultSandbox;
        })();
        if (!target || typeof target.declaredCapability !== 'function') return false;
        const d = target.declaredCapability(capability);
        return !!(d && d.declared === true);
    } catch (e) {
        return false;
    }
}

function _declaredDenyVerdict(capability, denial) {
    const where = denial.brain ? "brain '" + denial.brain + "'" : 'this brain';
    const remedy = 'vant org config --set-operator-caps canRead,' + capability;
    return {
        allowed: false,
        refused: true,
        code: 'CAPABILITY_NOT_ALLOWED',
        cause: 'orgchart.operatorCapabilities',
        grant: { capability, brain: denial.brain || null, source: denial.source || 'operator-grant' },
        error: capability + ' is declared false in the operator grant for ' + where +
            ' (orgchart.operatorCapabilities); change it with `' + remedy + '`'
    };
}

/**
 * Capability check -> { allowed, error? }
 *
 * @param {string} capability - e.g. 'canWrite'
 * @param {Object} options - { scope: 'trust'|'market'|..., sandbox: override }
 */
function checkCapability(capability, options = {}) {
    const scope = options.scope || 'gate';
    const strict = _strictPolicy();
    if (strict.invalid) {
        return {
            allowed: false,
            refused: true,
            code: strict.invalid.code,
            cause: 'VANT_GATE_STRICT',
            error: 'sandbox unavailable: ' + strict.invalid.message + ' (capability ' + capability + ')'
        };
    }
    let sandbox = options.sandbox;

    if (!sandbox) {
        const mod = _getSandboxMod();
        sandbox = mod && mod.defaultSandbox;
    }
    if (!sandbox || typeof sandbox.can !== 'function') {
        if (options.sandbox) {
            // An explicitly supplied sandbox that cannot answer is broken
            // plumbing, not the standalone "no sandbox in process" posture.
            const detail = !sandbox
                ? 'the supplied sandbox is missing'
                : 'the supplied sandbox has no can() function';
            return {
                allowed: false,
                error: 'sandbox unavailable: ' + detail,
                code: 'GATE_SANDBOX_UNAVAILABLE',
                cause: 'GATE_SANDBOX_UNAVAILABLE'
            };
        }
        if (_sandboxLoadError) {
            // Present but broken: fail closed and name the cause.
            return {
                allowed: false,
                error: 'sandbox unavailable: ' + _sandboxLoadError.message,
                code: 'GATE_SANDBOX_UNAVAILABLE',
                cause: _sandboxLoadError.code
            };
        }
        // Transient require cycle: sandbox.js is still initializing, so this is
        // not the standalone "no sandbox in process" posture. Allow quietly.
        if (_sandboxMidLoad()) return { allowed: true };
        if (strict.enabled) return _strictUnconfiguredVerdict(capability);
        // Legacy opt-out (VANT_GATE_STRICT=0/false): standalone usage allows
        // with the one-time advisory as the untouched default stub did.
        _warn(scope, 'Sandbox not configured; allowing by default. Configure sandbox capabilities to enforce.');
        return { allowed: true };
    }

    // Untouched default stub: deny by default; explicit VANT_GATE_STRICT=0
    // keeps the legacy allow-with-warning posture.
    if (_isUntouchedStub(sandbox)) {
        if (strict.enabled) return _strictUnconfiguredVerdict(capability);
        // A DECLARED deny outranks the standalone advisory: the operator wrote
        // it down, so "not configured" is not true of this capability.
        const denial = _declaredDeny(capability, sandbox);
        if (denial) return _declaredDenyVerdict(capability, denial);
        if (_declaredGrant(capability, sandbox)) return { allowed: true };
        _warn(scope, 'Sandbox not configured; allowing by default. Configure sandbox capabilities to enforce.');
        return { allowed: true };
    }

    // Explicitly configured sandbox: enforce
    try {
        const allowed = !!sandbox.can(capability);
        if (!allowed) {
            // Name the grant when the deny IS one: `ECAP: ... not allowed`
            // alone sent the operator looking for a sandbox they never wrote.
            const denial = _declaredDeny(capability, sandbox);
            if (denial) return _declaredDenyVerdict(capability, denial);
        }
        return { allowed };
    } catch (e) {
        return { allowed: false, error: e.message, code: 'GATE_SANDBOX_UNAVAILABLE' };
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
        // Carry the gate's own reason: a declared-deny refusal has to name the
        // grant and the command that changes it, or the operator cannot act.
        const named = check.grant || /^sandbox unavailable/i.test(String(check.error || ''));
        const cause = check.error && named ? ' (' + check.error + ')' : '';
        throw new errors.VantError(`ECAP: ${options.operation || capability} not allowed${cause}`, {
            code: errors.CODES.CAPABILITY_NOT_ALLOWED,
            retryable: false,
            details: check.grant ? { cause: check.cause, grant: check.grant } : undefined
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
// (round 59) The rate-limit seam was dead: `checkRateLimit` required
// qos.check(), but qos has NEVER exported a `check` member (its lazy surface is
// QoS/RateLimiter/CircuitBreaker/Bulkhead/Throttler/Debouncer plus the
// concurrency counters). So every call took the `!qos.check` branch and answered
// `{allowed:true}`: trust:record (20/min), market:list (10/min) and market:bid
// (5/min) were all unlimited, and a qos load failure ALSO allowed - fail-open by
// construction. Two laws now hold:
//   1. The limiter is real: a per-key sliding window in this module (qos's
//      RateLimiter is async and carries a GLOBAL 60/min cap, so delegating to
//      it would let one caller's 20/min starve another's 5/min).
//   2. An unusable limiter refuses typed and stays refused: an injected
//      options.qos without check() is memoised in _rateLimitLoadError and every
//      later call is denied with the naming code, never silently allowed.
const RATE_WINDOW_MS = 60000;
const RATE_MAX_KEYS = 5000;
const _rateWindows = new Map();
let _rateLimitLoadError = null;

function _rateWindowFor(key, now) {
    let times = _rateWindows.get(key);
    if (!times) {
        // Bounded memory: evict the least-recently-touched key when full. The
        // eviction only forgets spent quota (fail-closed would be a lie here:
        // forgetting a window cannot grant permission, it resets a counter).
        if (_rateWindows.size >= RATE_MAX_KEYS) {
            const oldest = _rateWindows.keys().next();
            if (oldest && !oldest.done) _rateWindows.delete(oldest.value);
        }
        times = [];
        _rateWindows.set(key, times);
    }
    const cutoff = now - RATE_WINDOW_MS;
    while (times.length && times[0] <= cutoff) times.shift();
    return times;
}

function _denyRateLimit(code, message) {
    return { allowed: false, refused: true, code, error: message };
}

/**
 * Rate-limit a keyed action.
 *
 * Returns a verdict object: { allowed: true } or
 * { allowed: false, refused: true, code, error }. Callers (trust, market) gate
 * on `.allowed`, so a refusal is a verdict, not a throw.
 *
 * @param {string} key - rate limit key, e.g. 'trust:record:agent-1'
 * @param {number} limit - max calls per 60s window for this key
 * @param {Object} options - { scope, qos: override }
 */
function checkRateLimit(key, limit, options = {}) {
    if (typeof key !== 'string' || !key) {
        return _denyRateLimit('GATE_RATE_LIMIT_INPUT_INVALID',
            'checkRateLimit: a non-empty string key is required (refusing rather than sharing one bucket for every caller)');
    }
    const max = Number.isFinite(limit) && limit > 0 ? Math.floor(limit) : null;
    if (max === null) {
        return _denyRateLimit('GATE_RATE_LIMIT_INPUT_INVALID',
            'checkRateLimit: limit must be a positive number (got ' + JSON.stringify(limit) + ') - an unbounded limit would disable the cap');
    }

    // An injected limiter is honoured only if it can actually limit. A broken
    // one is a refusal that sticks (memoised), never a silent pass.
    const injected = options.qos;
    if (injected) {
        if (typeof injected.check !== 'function') {
            _rateLimitLoadError = {
                code: 'GATE_RATE_LIMIT_UNAVAILABLE',
                message: 'injected qos limiter has no check() function (scope ' + String(options.scope || 'default') + ')'
            };
            return _denyRateLimit(_rateLimitLoadError.code, _rateLimitLoadError.message);
        }
        _rateLimitLoadError = null;
        try {
            const verdict = injected.check(key, max);
            if (verdict && verdict.allowed === false) return verdict;
            if (verdict && verdict.allowed === true) return verdict;
            // A limiter that answers nothing is not a permission.
            return _denyRateLimit('GATE_RATE_LIMIT_UNAVAILABLE',
                'injected qos limiter answered no verdict for ' + key + ' - refusing rather than reading silence as consent');
        } catch (e) {
            const message = String((e && e.message) || e).slice(0, 300);
            _rateLimitLoadError = { code: (e && e.code) || 'GATE_RATE_LIMIT_UNAVAILABLE', message };
            return _denyRateLimit(_rateLimitLoadError.code, message);
        }
    }
    if (_rateLimitLoadError) {
        return _denyRateLimit(_rateLimitLoadError.code, _rateLimitLoadError.message);
    }

    const now = Date.now();
    const times = _rateWindowFor(key, now);
    if (times.length >= max) {
        const retryAfterMs = Math.max(1, (times[0] + RATE_WINDOW_MS) - now);
        return {
            allowed: false,
            refused: true,
            code: 'RATE_LIMIT_EXCEEDED',
            error: 'rate limit exceeded for ' + key + ' (' + times.length + '/' + max + ' per ' +
                Math.round(RATE_WINDOW_MS / 1000) + 's)',
            limit: max,
            retryAfterMs
        };
    }
    times.push(now);
    return { allowed: true, remaining: max - times.length, limit: max };
}

/**
 * A refusing stand-in for an unusable sandbox module.
 *
 * (round 60) The accessor below used to answer null for BOTH "this install
 * has no sandbox" (standalone posture: allow) and "the sandbox could not be
 * loaded" (present but unusable: must refuse). Callers read the null with
 * `if (sandbox && sandbox.canX())`, `if (!sandbox) return;` or
 * `if (userCtx && sandbox && sandbox.rls)` - every one of those skips the
 * check, so corruption read as absence. This object keeps the accessor
 * null-only-for-absence and non-throwing, while every capability question it
 * can answer is denied and it says what happened.
 */
function _unavailableSandbox(detailOverride) {
    const deny = () => false;
    const detail = detailOverride || _sandboxLoadError || { code: 'GATE_SANDBOX_UNAVAILABLE', message: 'sandbox unavailable' };
    return Object.freeze({
        _sandboxUnavailable: { ...detail },
        _explicitlyConfigured: true,
        can: deny,
        canRead: deny,
        canWrite: deny,
        canNetwork: deny,
        canExec: deny,
        canSpawn: deny,
        scopes: Object.freeze([]),
        getScopes: () => []
    });
}

/**
 * Sandbox accessor for service modules.
 * Returns the module-level defaultSandbox, a REFUSING stand-in when the
 * sandbox module is present but unusable (carries `_sandboxUnavailable`), or
 * null when there is genuinely no sandbox in the process (standalone).
 */
function getSandbox() {
    const strict = _strictPolicy();
    if (strict.invalid) {
        return _unavailableSandbox({ code: strict.invalid.code, message: strict.invalid.message });
    }
    const mod = _getSandboxMod();
    const sandbox = (mod && mod.defaultSandbox) || null;
    if (sandbox && typeof sandbox.can === 'function') {
        if (strict.enabled && _isUntouchedStub(sandbox)) {
            return _unavailableSandbox({
                code: 'GATE_SANDBOX_NOT_CONFIGURED',
                message: 'sandbox not configured: default deny requires an explicitly configured sandbox (set VANT_GATE_STRICT=0 for the legacy allow-with-advisory posture)'
            });
        }
        return sandbox;
    }
    if (_sandboxLoadError) return _unavailableSandbox();
    // Transient require cycle: sandbox.js is still initializing; keep the
    // pre-existing quiet absence rather than turning the circle into a denial.
    if (_sandboxMidLoad()) return null;
    if (strict.enabled) {
        return _unavailableSandbox({
            code: 'GATE_SANDBOX_NOT_CONFIGURED',
            message: 'sandbox not configured: default deny requires an explicitly configured sandbox (set VANT_GATE_STRICT=0 for the legacy allow-with-advisory posture)'
        });
    }
    return null;
}

/**
 * The remedy a refusal should carry, ready to append to a caller's own message.
 *
 * A module that gates with `checkCapability` and then throws its own sentence
 * ("Write permission required for succession operations") used to DROP the
 * verdict's reason, so the operator - or a suite run outside the harness - saw
 * a refusal with no cause and no way to act on it. The strict posture's reason
 * is the one that matters: it names VANT_GATE_STRICT and the opt-out.
 *
 * Returns '' when the verdict has no reason (an ordinary configured denial),
 * so a message that was already complete stays byte-identical.
 *
 * @param {Object} verdict - the object checkCapability answered
 * @returns {string} ' (<reason>)' or ''
 */
function refusalDetail(verdict) {
    const reason = verdict && (verdict.error || verdict.message);
    return reason ? ' (' + reason + ')' : '';
}

module.exports = {
    checkCapability,
    requireCapability,
    refusalDetail,
    checkRateLimit,
    getSandbox,
    _isUntouchedStub,
    // read-only test/status seam: null when the sandbox loaded (or was absent)
    _sandboxLoadError: () => (_sandboxLoadError ? { ..._sandboxLoadError } : null),
    // read-only test/status seam: a limiter that refused to load and keeps refusing
    _rateLimitLoadError: () => (_rateLimitLoadError ? { ..._rateLimitLoadError } : null),
    _resetRateLimitWindows: () => { _rateWindows.clear(); _rateLimitLoadError = null; }
};
