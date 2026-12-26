/**
 * Vant QoS - Quality of Service (v0.8.6)
 * WITH EVENT EMISSIONS - rate limits emit globally
 * Includes: RateLimiter, CircuitBreaker, Bulkhead, Throttler, Debouncer
 */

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

const _vaf = require('./vaf');
const { numOr } = require('./num');

// A lazy config read: `lib/config` pulls in audit/event, and qos is required
// during boot, so the hop stays lazy and answers null when config cannot load.
let _configMod;
function _configValue(key) {
    if (_configMod === undefined) {
        try { _configMod = require('./config'); } catch (_e) { _configMod = null; }
    }
    if (!_configMod || typeof _configMod.get !== 'function') return null;
    try { return _configMod.get(key); } catch (_e) { return null; }
}
const _crypto = require('crypto');
const Encrypt = require('./encrypt');
const errors = require('./error');
const audit = require('./audit');
const clock = require('./clock');

// ==================== A RATE WINDOW ASKS THE CLOCK GUARD (vant#637) ========
// A sliding window is a freshness decision: entries older than `windowStart`
// stop counting. A FORWARD step empties the window and a flood is admitted; a
// BACKWARD step keeps stale entries (the safe direction, but still a guess).
// The guard samples wall against monotonic time and refuses while they
// disagree, so the limiter refuses rather than admits on a moved clock.
//
// The guard is created lazily and re-created when the clock SOURCE changes, so
// a test that installs `clock.fake()` gets a fresh baseline rather than a
// one-hour apparent jump on its first decision.
let _clockGuard = null;
let _clockGuardSource = null;
let _clockRefusals = 0;

function _clockTrust(decision) {
    const clock = require('./clock');
    const clockGuard = require('./clock-guard');
    const src = clock.source();
    if (!_clockGuard || src !== _clockGuardSource) {
        _clockGuard = clockGuard.createGuard();
        _clockGuardSource = src;
    }
    try {
        _clockGuard.assertTrusted(decision);
        return { trusted: true };
    } catch (e) {
        return { trusted: false, code: e.code, details: e.details || {} };
    }
}

/** Test seam: drop the guard so the next decision takes a fresh baseline. */
function _resetClockGuard() {
    _clockGuard = null;
    _clockGuardSource = null;
}

/** How many rate-window decisions were refused because the clock was untrusted. */
function _clockRefusalCount() {
    return _clockRefusals;
}

// ==================== DURATIONS RIDE THE MONOTONIC CLOCK (vant#810) =======
// Every window, timeout and uptime in this module is a DURATION: "how long
// since X". A wall clock can be moved (NTP, a VM resume, an operator with
// root), so a `Date.now()` duration either stretches a breaker's open window
// by the length of a backwards step or collapses it on a forward one - and the
// forward direction is fail-OPEN, because a step empties a rate window for
// free. `clock.nowMono()` is the reading a duration wants; it cannot be moved.
//
// The stamps that must survive the process (a persisted breaker row, an event
// a listener records) stay wall time via `clock.nowWall()`, and a row loaded
// from disk is compared with a CLAMPED elapsed (see `_elapsedSinceOpen`), so a
// backwards step reads as zero elapsed - still open - instead of a negative
// number that reopens the origin early.
//
// A broken source (NaN, a negative monotonic reading) THROWS out of
// `lib/clock.js` rather than poisoning a comparison: `NaN > timeout` is false
// for every timeout, which is a breaker that never opens.
let _clockSkew = { totalMs: 0, events: 0, lastMs: 0, lastDirection: null };
let _skewWallAt = null;
let _skewMonoAt = null;

/** The monotonic reading every duration uses, plus a wall-vs-mono skew census. */
function _now() {
    const mono = clock.nowMono();
    const wall = clock.nowWall();
    if (_skewWallAt !== null) {
        const step = (wall - _skewWallAt) - (mono - _skewMonoAt);
        if (Math.abs(step) > clock.SKEW_BUDGET_MS) {
            // Clamped per event: one absurd step must not make the counter
            // meaningless, and the census is a "this machine flaps" signal,
            // not an audit ledger.
            const clamped = Math.min(Math.abs(step), 24 * 60 * 60 * 1000);
            _clockSkew.totalMs += clamped;
            _clockSkew.events += 1;
            _clockSkew.lastMs = clamped;
            _clockSkew.lastDirection = step < 0 ? 'backward' : 'forward';
        }
    }
    _skewWallAt = wall;
    _skewMonoAt = mono;
    return mono;
}

/** How far this process has watched the wall clock move against monotonic time. */
function clockSkew() {
    return { ..._clockSkew };
}

/** Test seam: zero the skew census and its sample baseline. */
function _resetClockSkew() {
    _clockSkew = { totalMs: 0, events: 0, lastMs: 0, lastDirection: null };
    _skewWallAt = null;
    _skewMonoAt = null;
}

// ==================== THROTTLER ====================
/**
 * Throttler - Throttle function calls by rate limit
 */
class Throttler {
    constructor(options = {}) {
        this.options = { limit: numOr(options.limit, 10), window: numOr(options.window, 1000) };
        this._calls = new Map();
        this._startTime = _now();
    }

    // (audit R6-1) The limiter key was computed INSIDE the returned wrapper,
    // so an anonymous function got a FRESH random key on every call — its
    // calls array was always length 1 and the limit never bound: the throttle
    // was a silent no-op for exactly the functions users throttle most
    // (inline arrows). Compute the key ONCE at throttle() time.
    throttle(fn) {
        const key = fn.name || Encrypt.key(16);
        return (...args) => {
            const now = _now();
            const calls = (this._calls.get(key) || []).filter(t => now - t < this.options.window);
            if (calls.length >= this.options.limit) return;
            calls.push(now);
            this._calls.set(key, calls);
            fn(...args);
        };
    }

    clear() { this._calls.clear(); }

    stats() {
        return {
            tracked: this._calls.size,
            uptime: _now() - this._startTime
        };
    }

    getLayerStatus() {
        return { name: 'Throttler', type: 'qos', enabled: true, state: this.stats() };
    }

    isOperationAllowed(_op) {
        return { allowed: true, layer: 'Throttler' };
    }
}

// ==================== DEBOUNCER ====================
/**
 * Debouncer - Debounce function calls by wait time
 */
class Debouncer {
    constructor(options = {}) {
        this.options = { wait: options.wait || 100 };
        this._timers = new Map();
        this._startTime = _now();
    }

    debounce(fn, wait) {
        const w = wait || this.options.wait;
        return (...args) => {
            if (this._timers.has(fn)) clearTimeout(this._timers.get(fn));
            this._timers.set(fn, setTimeout(() => {
                fn(...args);
                this._timers.delete(fn);
            }, w));
        };
    }

    cancel(fn) {
        // (census 2026-10-28: the timer was cleared but the _timers entry
        // was never deleted - stats().timers stayed inflated forever after
        // a cancel. The kill is now complete.)
        if (this._timers.has(fn)) {
            clearTimeout(this._timers.get(fn));
            this._timers.delete(fn);
        }
    }

    stats() {
        return {
            timers: this._timers.size,
            uptime: _now() - this._startTime
        };
    }

    getLayerStatus() {
        return { name: 'Debouncer', type: 'qos', enabled: true, state: this.stats() };
    }

    isOperationAllowed(_op) {
        return { allowed: true, layer: 'Debouncer' };
    }
}

// (#454) THE WARNING IS A SUMMARY; THE REFUSAL IS NOT.
//
// A limiter that warns on EVERY refusal is a log amplifier: the crashtest
// fleet refuses ~11.4k calls per run, and those lines drowned the warning
// census that exists to surface a NEW class of failure (#410). Nothing about
// enforcement changes here - `check()` still refuses exactly as before, the
// per-window counters stay exact - but the WARNING is emitted at most once per
// window, so a real one is loud again. The throttle is module-level on
// purpose: the fleet builds a RateLimiter per sandbox and a per-instance latch
// would warn once per instance (thousands of times).
const RATE_WARN_WINDOW_MS = 10000;
const _rateWarnLast = Object.create(null);
function _warnRateThrottled(kind, message) {
    const now = _now();
    // (vant#810) PRESENCE, not a falsy default: `now` is a MONOTONIC reading,
    // so a fresh process starts near zero and `now - 0 < window` is true - the
    // sentinel would mute the very first warning for the first 10s of uptime.
    // (The wall-clock version got away with `|| 0` only because epoch ms are
    // enormous; a monotonic origin is not.)
    const last = _rateWarnLast[kind];
    if (typeof last === 'number' && now - last < RATE_WARN_WINDOW_MS) return;
    _rateWarnLast[kind] = now;
    audit.warn(message);
}
/** Test DI: clear the throttle so a pin can measure one window from zero. */
function _resetRateWarnThrottle() {
    for (const k of Object.keys(_rateWarnLast)) delete _rateWarnLast[k];
}

/**
 * RateLimiter - Per-client rate limiting with sliding window
 */
class RateLimiter {
    constructor(options) {
        // Precedence: explicit option -> config (`qos.maxPerMinute`, which
        // resolves flag -> env -> persisted brain config) -> the env var ->
        // the documented default. The config hop is why `vant config set
        // qos.maxPerMinute 30` does anything at all (T1026): the keys were
        // registered and this constructor read the raw env.
        //
        // ZERO IS A VALUE, and the two kinds of zero differ:
        //   a CAP of 0 is a FREEZE - "admit nothing" is a posture an operator
        //     may want (an incident, a billing stop), so it is honoured;
        //   a WINDOW of 0 is a HOLE - a zero-length sliding window matches no
        //     entry, so every request is admitted. It is refused, because a
        //     typo must not disable the limiter.
        // Garbage and negatives are refused either way: NaN makes every `>=`
        // comparison false, which was an env-only route to turning the
        // limiter off (audit R6-2).
        const envInt = (v, d, allowZero) => {
            const n = parseInt(v, 10);
            if (!Number.isFinite(n)) return d;
            return n > 0 || (allowZero && n === 0) ? n : d;
        };
        // Literal reads on purpose: `tests/env-inventory-truth.test.js` derives
        // the env inventory from `process.env.VANT_*` sites, so a dynamic
        // `process.env[key]` makes a real knob read as "declared but never read".
        const ENV_VALUES = {
            maxPerMinute: process.env.VANT_QOS_MAX_PER_MINUTE,
            maxPerHour: process.env.VANT_QOS_MAX_PER_HOUR,
            windowMs: process.env.VANT_QOS_WINDOW_MS
        };
        const pick = (optKey, cfgKey, dflt, allowZero) => {
            const explicit = numOr(options && options[optKey], null);
            if (explicit !== null && (explicit > 0 || (allowZero && explicit === 0))) return explicit;
            const configured = numOr(_configValue(cfgKey), null);
            if (configured !== null && (configured > 0 || (allowZero && configured === 0))) return configured;
            return envInt(ENV_VALUES[optKey], dflt, allowZero);
        };
        this.options = {
            maxPerMinute: pick('maxPerMinute', 'qos.maxPerMinute', 60, true),
            maxPerHour: pick('maxPerHour', 'qos.maxPerHour', 3600, true),
            windowMs: pick('windowMs', 'qos.windowMs', 60000, false)
        };
        this._requests = new Map();
        // (audit R6-2) The hourly window state. maxPerHour was parsed and
        // surfaced in config but NEVER enforced anywhere — the hourly cap was
        // config fiction: a client could spend its full quota every minute
        // and stay under the advertised hour ceiling 24x over.
        this._hourRequests = new Map();
        this._startTime = _now();
        this._lastCleanup = _now();
    }

    static get HOUR_WINDOW_MS() { return 3600000; }

    async check(clientId, _operation) {
        // (vant#637) THE WINDOW IS A FRESHNESS DECISION. Refuse while the clock
        // is untrusted: a forward jump would drop every entry and admit a
        // flood, which is the fail-open direction. `false` is this limiter's
        // word for "not admitted", so the refusal rides the existing 429 path.
        const trust = _clockTrust('a rate-limit window check');
        if (!trust.trusted) {
            _clockRefusals++;
            _warnRateThrottled('clock', `[RateLimiter] wall clock untrusted (${trust.code}) - rate checks refuse`);
            _emit('qos:clock-untrusted', {
                clientId, code: trust.code, jumpMs: trust.details.jumpMs, timestamp: clock.nowWall()
            });
            return false;
        }
        this._maybeCleanup();

        // (vant#810) MONOTONIC: the window is a duration, so a wall step can
        // neither empty it (fail-open) nor extend it.
        var now = _now();
        var windowStart = now - this.options.windowMs;

        // Global rate limit (not per-client) to prevent bypass via rotation
        var globalRequests = this._requests.get('_global_') || [];
        globalRequests = globalRequests.filter(function(t) { return t > windowStart; });

        if (globalRequests.length >= this.options.maxPerMinute) {
            _warnRateThrottled('minute', `[RateLimiter] Global rate exceeded: ${globalRequests.length}/${this.options.maxPerMinute}`);

            // EVENT: rate limited
            _emit('qos:rate-limit', { clientId: '_global_', limit: this.options.maxPerMinute, timestamp: clock.nowWall() });

            return false;
        }

        globalRequests.push(now);
        this._requests.set('_global_', globalRequests);

        var requests = this._requests.get(clientId) || [];

        requests = requests.filter(function(t) { return t > windowStart; });

        if (requests.length >= this.options.maxPerMinute) {
            return false;
        }

        // (audit R6-2) Enforce the hourly cap that was parsed but never
        // applied — a global hour window (rotation stays a bypass, same law
        // as the global minute window) and the per-client hour window.
        const hourStart = now - RateLimiter.HOUR_WINDOW_MS;
        var globalHour = this._hourRequests.get('_global_') || [];
        globalHour = globalHour.filter(function(t) { return t > hourStart; });
        if (globalHour.length >= this.options.maxPerHour) {
            _warnRateThrottled('hour', `[RateLimiter] Global hourly rate exceeded: ${globalHour.length}/${this.options.maxPerHour}`);
            _emit('qos:rate-limit', { clientId: '_global_', limit: this.options.maxPerHour, window: '1hour', timestamp: clock.nowWall() });
            return false;
        }
        var hourRequests = this._hourRequests.get(clientId) || [];
        hourRequests = hourRequests.filter(function(t) { return t > hourStart; });
        if (hourRequests.length >= this.options.maxPerHour) {
            _emit('qos:rate-limit', { clientId, limit: this.options.maxPerHour, window: '1hour', timestamp: clock.nowWall() });
            return false;
        }

        requests.push(now);
        this._requests.set(clientId, requests);
        globalHour.push(now);
        this._hourRequests.set('_global_', globalHour);
        hourRequests.push(now);
        this._hourRequests.set(clientId, hourRequests);

        return true;
    }

    _maybeCleanup() {
        var now = _now();
        if (now - this._lastCleanup > 60000) {
            this._lastCleanup = now;
            var windowStart = now - this.options.windowMs;
            var self = this;
            this._requests.forEach(function(requests, clientId) {
                var filtered = requests.filter(function(t) { return t > windowStart; });
                if (filtered.length === 0) {
                    self._requests.delete(clientId);
                } else {
                    self._requests.set(clientId, filtered);
                }
            });
            // (audit R6-2) the hour map prunes on the same cadence
            var hourStart = now - RateLimiter.HOUR_WINDOW_MS;
            this._hourRequests.forEach(function(requests, clientId) {
                var filtered = requests.filter(function(t) { return t > hourStart; });
                if (filtered.length === 0) {
                    self._hourRequests.delete(clientId);
                } else {
                    self._hourRequests.set(clientId, filtered);
                }
            });
        }
    }

    reset(clientId) {
        this._requests.delete(clientId);
        this._hourRequests.delete(clientId);   // (audit R6-2) the hour state rides the same reset
    }

    /**
     * (crashtest #215) SECONDS until the window that refused admits the next
     * request. (round 117) The limiter has a minute AND an hour window, global
     * and per client: only the windows that are AT their limit count, and the
     * answer is the longest of their waits (a request is admitted only when
     * every window admits it). 0 = no window is full.
     */
    retryAfterSeconds(clientId) {
        const now = _now();
        const waitOf = (map, key, windowMs, max) => {
            const list = (map.get(key) || []).filter((t) => t > now - windowMs);
            return list.length >= max ? Math.max(1, Math.ceil((list[0] + windowMs - now) / 1000)) : 0;
        };
        const waits = [
            waitOf(this._requests, '_global_', this.options.windowMs, this.options.maxPerMinute),
            waitOf(this._hourRequests, '_global_', RateLimiter.HOUR_WINDOW_MS, this.options.maxPerHour)
        ];
        if (clientId) {
            waits.push(waitOf(this._requests, clientId, this.options.windowMs, this.options.maxPerMinute));
            waits.push(waitOf(this._hourRequests, clientId, RateLimiter.HOUR_WINDOW_MS, this.options.maxPerHour));
        }
        return waits.reduce((a, b) => Math.max(a, b), 0);
    }

    getStatus() {
        return {
            name: 'RateLimiter',
            type: 'rate-limiting',
            enabled: true,
            config: this.options,
            state: {
                uniqueClients: this._requests.size,
                uptime: _now() - this._startTime
            }
        };
    }
}

/**
 * (round-23) A persisted number is DATA, not a promise: coerce it to a finite
 * number or the caller's default. `undefined + 1` is NaN, and `NaN > x` is
 * false for every x - which silently disables the comparison it feeds.
 */
function _finiteNum(value, fallback) {
    const n = Number(value);
    return Number.isFinite(n) ? n : fallback;
}

/** Own-property helpers: a provider key can be any string (an origin or a
 * caller-supplied id), so inherited names like __proto__/toString must never
 * be read as rows or written through the prototype setter. */
function _hasOwn(obj, key) {
    return obj !== null && obj !== undefined && Object.prototype.hasOwnProperty.call(obj, key);
}
function _ownRow(providers, key, fallback) {
    return _hasOwn(providers, key) ? providers[key] : fallback;
}
function _setOwnRow(providers, key, value) {
    Object.defineProperty(providers, key, {
        value, enumerable: true, writable: true, configurable: true
    });
}

/**
 * CircuitBreaker - Circuit breaker pattern
 */
class CircuitBreaker {
    constructor(options) {
        // Mode: 'default' | 'full'
        this._mode = (options && options.mode) || 'default';

        // Shared options
        this._options = {
            threshold: (options && options.threshold) || 5,
            timeout: (options && options.timeout) || 60000
        };

        // Full mode options
        this._fullOptions = {
            file: options && options.file,
            basePath: options && options.basePath || '.',
            backoff: options && options.backoff || { base: 1000, max: 30000, multiplier: 2 },
            autoRetry: options && options.autoRetry !== false
        };

        // Default mode state
        this._failures = 0;
        this._state = 'CLOSED';
        this._lastFailure = 0;                 // monotonic: the open window is a duration
        this._startTime = _now();
        // (vant#810) Full mode persists `lastFailure` as WALL time (a row must
        // survive the process), so the in-process elapsed rides this side map
        // instead. A key absent here is a row loaded from disk.
        this._openedMono = new Map();

        // Full mode state
        this._fullState = { providers: {} };

        // Load from file if full mode with file
        if (this._mode === 'full' && this._fullOptions.file) {
            this._load();
        }
    }

    getMode() { return this._mode; }

    isClosed(key) {
        if (this._mode === 'full') return this._isClosedFull(key);
        return this._state === 'CLOSED';
    }

    _isClosedFull(key) {
        const baseBackoff = this._fullOptions.backoff.base;
        const state = _ownRow(this._fullState.providers, key, { failures: 0, open: false, backoff: 0 });
        // (round-23) compute the backoff from numbers only. A row persisted
        // without `failures` used to make the exponent NaN, so `elapsed > NaN`
        // was false on every call and the origin stayed OPEN forever.
        const failures = _finiteNum(state.failures, 0);
        if (state.open) {
            const lastFailure = _finiteNum(state.lastFailure, 0);
            const backoff = _finiteNum(state.backoff, baseBackoff);
            const actualBackoff = Math.min(
                backoff * Math.pow(this._fullOptions.backoff.multiplier, failures - this._options.threshold),
                this._fullOptions.backoff.max
            );
            if (this._elapsedSinceOpen(key, state) > actualBackoff) {
                // lastFailure is part of the healthiest row shape: omitting it
                // made the normaliser report a false "repaired" row.
                this._openedMono.delete(key);
                _setOwnRow(this._fullState.providers, key, { failures: 0, open: false, backoff: this._fullOptions.backoff.base, lastFailure: 0 });
                this._save(key);
                if (this._fullOptions.autoRetry) audit.info(`[CircuitBreaker] Retrying ${key} after ${actualBackoff}ms`);
                return true;
            }
            return false;
        }
        return true;
    }

    /**
     * (vant#810) Elapsed since this provider opened. In-process the breaker
     * rides the monotonic clock; a row loaded from disk carries only its wall
     * stamp, and a BACKWARDS step must read as zero elapsed (still open) - a
     * negative elapsed would reopen a dependency that has not recovered.
     */
    _elapsedSinceOpen(key, state) {
        const mono = this._openedMono.get(key);
        if (typeof mono === 'number') return Math.max(0, _now() - mono);
        return Math.max(0, clock.nowWall() - _finiteNum(state.lastFailure, 0));
    }

    recordFailure(key) {
        if (this._mode === 'full') return this._recordFailureFull(key);
        this._failures++;
        this._lastFailure = _now();
        if (this._failures >= this._options.threshold) this._state = 'OPEN';
    }

    _recordFailureFull(key) {
        const baseBackoff = this._fullOptions.backoff.base;
        const state = _ownRow(this._fullState.providers, key, { failures: 0, open: false, backoff: baseBackoff });
        // (round-23) same law on the write side: `undefined + 1` is NaN, and
        // `NaN >= threshold` is false, so a partial row could never open.
        state.failures = _finiteNum(state.failures, 0) + 1;
        state.backoff = _finiteNum(state.backoff, baseBackoff);
        // The PERSISTED stamp is wall time; the in-process duration is monotonic.
        state.lastFailure = clock.nowWall();
        if (state.failures >= this._options.threshold) {
            state.open = true;
            this._openedMono.set(key, clock.nowMono());
            audit.info(`[CircuitBreaker] OPEN for ${key} after ${state.failures} failures`);
        } else {
            state.backoff = Math.min(state.backoff * this._fullOptions.backoff.multiplier, this._fullOptions.backoff.max);
        }
        _setOwnRow(this._fullState.providers, key, state);
        this._save(key);
    }

    recordSuccess(key) {
        if (this._mode === 'full') return this._recordSuccessFull(key);
        this._failures = 0;
        this._state = 'CLOSED';
    }

    _recordSuccessFull(key) {
        this._openedMono.delete(key);
        _setOwnRow(this._fullState.providers, key, { failures: 0, open: false, backoff: this._fullOptions.backoff.base, lastFailure: 0 });
        this._save(key);
    }

    getState() {
        if (this._mode === 'full') return this._fullState;
        return this._state;
    }

    getAllStates() {
        if (this._mode === 'full') return { ...this._fullState };
        return { [this._state]: { failures: this._failures } };
    }

    /**
     * (round-23) A circuit file that PARSES can still be the wrong SHAPE. `{}`
     * (no `providers`) made `this._fullState.providers[key]` a TypeError out of
     * every `network.fetch(..., {circuit:true})` caller (webhooks, relay, the
     * synmergia adapter); a row missing `failures` made the backoff NaN. The
     * file is normalised on load and a repair is reported - never trusted.
     */
    _normalizeFullState(parsed) {
        const plain = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
        if (!plain(parsed)) return { providers: {} };
        const providers = plain(parsed.providers) ? parsed.providers : {};
        const base = this._fullOptions.backoff.base;
        let repaired = 0;
        for (const key of Object.keys(providers)) {
            const row = providers[key];
            if (!plain(row)) { delete providers[key]; repaired++; continue; }
            const failures = _finiteNum(row.failures, 0);
            const backoff = _finiteNum(row.backoff, base);
            const lastFailure = _finiteNum(row.lastFailure, 0);
            if (failures !== row.failures || backoff !== row.backoff || lastFailure !== row.lastFailure) repaired++;
            row.failures = failures;
            row.backoff = backoff;
            row.lastFailure = lastFailure;
            row.open = row.open === true;
        }
        if (!plain(parsed.providers)) {
            audit.info('[CircuitBreaker] circuit snapshot has no providers object - breakers start from a clean state');
        } else if (repaired > 0) {
            audit.info(`[CircuitBreaker] repaired ${repaired} unusable provider row(s) in the circuit snapshot`);
        }
        return { ...parsed, providers };
    }

    _load() {
        const fs = require('fs');
        const path = require('path');
        const filePath = path.join(this._fullOptions.basePath, this._fullOptions.file);
        try {
            // (F-2) when basePath is the models tree, read through FileStorage
            // (containment + atomic-contract); other basePaths keep raw fs
            const modelsRoot = path.resolve(process.cwd(), 'models');
            if (path.resolve(this._fullOptions.basePath) === modelsRoot) {
                const store = new (require('./storage').FileStorage)({ basePath: modelsRoot });
                const rel = path.relative(modelsRoot, path.resolve(filePath));
                const raw = store.read(rel);
                // (round-23) shape-validate what parsed (see _normalizeFullState)
                this._fullState = this._normalizeFullState(raw !== null ? JSON.parse(raw) : { providers: {} });
            } else if (fs.existsSync(filePath)) {
                this._fullState = this._normalizeFullState(JSON.parse(fs.readFileSync(filePath, 'utf8')));
            }
        } catch (e) {
            // A parse failure still resets every breaker (the documented
            // posture) - but it is no longer silent: the operator can see that
            // the snapshot was discarded.
            audit.info(`[CircuitBreaker] unreadable circuit snapshot (${e.message}) - breakers start from a clean state`);
            this._fullState = { providers: {} };
        }
    }

    /**
     * (round-24) Read the providers map from DISK for a merge. The writer used
     * to replace the whole file with its own in-memory snapshot, so two
     * processes recording failures concurrently clobbered each other's breaker
     * state - the last writer won and a real outage seen by one process was
     * erased by a stale save from another. Answers `{providers, unreadable}`;
     * an unreadable file is NAMED, never allowed to look like an empty one.
     */
    _readProvidersForMerge(filePath) {
        const fs = require('fs');
        const path = require('path');
        try {
            const modelsRoot = path.resolve(process.cwd(), 'models');
            let raw = null;
            if (path.resolve(this._fullOptions.basePath) === modelsRoot) {
                const store = new (require('./storage').FileStorage)({ basePath: modelsRoot });
                raw = store.read(path.relative(modelsRoot, path.resolve(filePath)));
            } else if (fs.existsSync(filePath)) {
                raw = fs.readFileSync(filePath, 'utf8');
            }
            if (raw === null || raw === undefined) return { providers: {}, unreadable: false };
            return { providers: this._normalizeFullState(JSON.parse(raw)).providers, unreadable: false };
        } catch (e) {
            return { providers: {}, unreadable: true, reason: e.message };
        }
    }

    /** The one write path (F-2 models tree via FileStorage, P2 #27 atomic
     * elsewhere). Split out so the locked merge below is the ONLY writer. */
    _writeSnapshot(filePath, snapshot) {
        const path = require('path');
        const modelsRoot = path.resolve(process.cwd(), 'models');
        if (path.resolve(this._fullOptions.basePath) === modelsRoot) {
            const store = new (require('./storage').FileStorage)({ basePath: modelsRoot });
            const rel = path.relative(modelsRoot, path.resolve(filePath));
            store.write(rel, JSON.stringify(snapshot, null, 2));
        } else {
            // A crash mid-save must never leave a truncated circuit snapshot
            // that loads as null and silently resets every breaker on boot.
            require('./primitives').atomicWriteFile(filePath, JSON.stringify(snapshot, null, 2));
        }
    }

    /**
     * (round-24) Save ONE key's row under the cross-process mutex, merged with
     * whatever a peer wrote since this instance loaded. `key` is the row this
     * operation touched; `deleted` marks a reset (a deletion must not be
     * resurrected by a peer's older row). The merge is per-key so unrelated
     * breakers are never rolled back. When the lock cannot be taken the save
     * is DEFERRED (named) rather than silently dropped: the in-memory row is
     * still right and the next save will carry it.
     */
    _save(key, opts = {}) {
        if (!this._fullOptions.file) return;
        const path = require('path');
        const filePath = path.join(this._fullOptions.basePath, this._fullOptions.file);
        const lock = require('./lock');
        // One lock per SNAPSHOT FILE (a global root: the state file may live
        // outside models/, e.g. network's .circuit-network.json in cwd).
        const lockPath = lock.pathForGlobal('qos-circuit', path.resolve(filePath));
        let res;
        try {
            res = lock.withLockSync(lockPath, () => {
                const disk = this._readProvidersForMerge(filePath);
                if (disk.unreadable) {
                    audit.info('[CircuitBreaker] existing snapshot unreadable (' + disk.reason +
                        ') - writing this breaker alone');
                }
                const providers = {};
                for (const k of Object.keys(disk.providers || {})) _setOwnRow(providers, k, disk.providers[k]);
                if (key) {
                    if (opts.deleted) delete providers[key];
                    else if (_hasOwn(this._fullState.providers, key) && this._fullState.providers[key]) {
                        _setOwnRow(providers, key, this._fullState.providers[key]);
                    }
                } else {
                    for (const k of Object.keys(this._fullState.providers)) {
                        _setOwnRow(providers, k, this._fullState.providers[k]);
                    }
                }
                const next = { ...this._fullState, providers };
                this._fullState = next;
                this._writeSnapshot(filePath, next);
            }, { staleMs: 15000, waitMs: 2000 });
        } catch (e) {
            audit.info(`[CircuitBreaker] Save error: ${e.message}`);
            return;
        }
        if (res && res.ok === false) {
            audit.info('[CircuitBreaker] save deferred - circuit lock ' + (res.reason || 'held') +
                ' (' + lockPath + ')');
        }
    }

    reset(key) {
        this._openedMono.delete(key);
        if (this._mode === 'full') { delete this._fullState.providers[key]; this._save(key, { deleted: true }); return; }
        this._failures = 0;
        this._state = 'CLOSED';
    }

    async execute(fn) {
        if (this._mode === 'full') return fn();
        if (this._state === 'OPEN') {
            if (_now() - this._lastFailure > this._options.timeout) this._state = 'CLOSED';
            else throw new errors.VantError('Circuit OPEN', { code: errors.CODES.SANDBOX_CIRCUIT_OPEN, retryable: true });
        }
        try {
            var result = await fn();
            this._failures = 0;
            this._state = 'CLOSED';
            return result;
        } catch (e) {
            this._failures++;
            this._lastFailure = _now();
            if (this._failures >= this._options.threshold) this._state = 'OPEN';
            throw e;
        }
    }

    getStatus(key) {
        if (this._mode === 'full') {
            // (round-24) An origin the map has NEVER seen answered `{}` - an
            // empty disclosure that reads as a real verdict ("nothing wrong
            // here") to anyone truthy-testing `.state`. Answer an explicit
            // unknown instead; a KNOWN row keeps its own fields and gains a
            // readable state word, so existing `.state.open` readers are
            // unaffected (lib/network.js getCircuitStatus, sandbox status).
            const known = Object.prototype.hasOwnProperty.call(this._fullState.providers, key)
                ? this._fullState.providers[key] : null;
            const state = known
                ? { state: known.open ? 'open' : 'closed', ...known }
                : { state: 'unknown', failures: 0, open: false, backoff: this._fullOptions.backoff.base };
            return { name: 'CircuitBreaker', type: 'circuit-breaker', mode: 'full', enabled: true, config: { ...this._options, ...this._fullOptions }, state };
        }
        return { name: 'CircuitBreaker', type: 'circuit-breaker', mode: 'default', enabled: true, config: this._options, state: { state: this._state, failures: this._failures, uptime: _now() - this._startTime } };
    }
}

/**
 * Bulkhead - Concurrency isolation
 */
class Bulkhead {
    constructor(options) {
        this.options = {
            concurrency: (options && options.concurrency) || 10
        };
        this._running = 0;
        this._queue = [];
        this._startTime = _now();
    }

    async run(fn) {
        if (this._running >= this.options.concurrency) {
            return new Promise((resolve, reject) => {
                this._queue.push({ fn: fn, resolve: resolve, reject: reject });
            });
        }
        // (census 2026-10-28: the OLD shape ran a queued task INLINE inside
        // this finally and incremented _running WITHOUT ever decrementing -
        // every drained task leaked one slot, and under sustained queueing
        // the leaks accumulated until isFull stayed true forever with the
        // queue starved. The dispatch is now a proper slot: increment, run,
        // decrement (in _execute's finally), redrain.)
        return this._execute(fn);
    }

    _execute(fn) {
        this._running++;
        const self = this;
        return (async () => {
            try {
                return await fn();
            } finally {
                self._running--;
                self._drain();
            }
        })();
    }

    _drain() {
        while (this._running < this.options.concurrency && this._queue.length > 0) {
            const next = this._queue.shift();
            this._execute(next.fn).then(next.resolve, next.reject);
        }
    }

    isFull() {
        return this._running >= this.options.concurrency;
    }

    getStatus() {
        return {
            name: 'Bulkhead',
            type: 'concurrency',
            enabled: true,
            config: this.options,
            state: {
                running: this._running,
                queued: this._queue.length,
                uptime: _now() - this._startTime
            }
        };
    }
}

/**
 * QoS - Unified Quality of Service
 */
class QoS {
    constructor(options) {
        this._rateLimiter = new RateLimiter(options);
        this._circuitBreaker = new CircuitBreaker(options);
        this._bulkhead = new Bulkhead(options);
        this._startTime = _now();
    }

    async check(clientId, operation) {
        var rateAllowed = await this._rateLimiter.check(clientId, operation);
        if (!rateAllowed) {
            // (round 117) the limiter that refused knows its window: the
            // refusal carries the exact TTL, not a code-level guess.
            const hint = this._rateLimiter.retryAfterSeconds(clientId);
            throw new errors.VantError('Rate limited', {
                code: errors.CODES.RATE_LIMIT_EXCEEDED,
                retryable: true,
                details: { retryAfterSeconds: Math.max(1, hint || 1) }
            });
        }

        if (this._bulkhead.isFull()) {
            // a concurrency slot frees as an in-flight call finishes: short backoff
            throw new errors.VantError('Too many concurrent requests', {
                code: errors.CODES.RATE_LIMIT_EXCEEDED,
                retryable: true,
                details: { retryAfterSeconds: 1 }
            });
        }

        return true;
    }

    /**
     * (crashtest #215) the limiter's precise TTL, surfaced by the HTTP
     * layer as the Retry-After header on a 429 the wall produced.
     */
    retryAfterSeconds(clientId) {
        try {
            return this._rateLimiter && typeof this._rateLimiter.retryAfterSeconds === 'function'
                ? this._rateLimiter.retryAfterSeconds(clientId) : 0;
        } catch (e) { return 0; }
    }

    async execute(fn) {
        return this._bulkhead.run(function() {
            return this._circuitBreaker.execute(fn);
        }.bind(this));
    }

    getLayerStatus() {
        return {
            name: 'QoS',
            type: 'quality-of-service',
            enabled: true,
            layers: [
                this._rateLimiter.getStatus(),
                this._circuitBreaker.getStatus(),
                this._bulkhead.getStatus()
            ]
        };
    }

    getRateLimiterStatus() {
        return this._rateLimiter.getStatus();
    }

    /**
     * Reset rate-limit state for a client
     * @param {string} clientId
     */
    reset(clientId) {
        this._rateLimiter.reset(clientId);
    }

    /**
     * Alias of reset() - reset rate-limit state for a client
     * @param {string} clientId
     */
    resetRateLimiter(clientId) {
        this._rateLimiter.reset(clientId);
    }

    getCircuitBreakerStatus() {
        return this._circuitBreaker.getStatus();
    }

    getBulkheadStatus() {
        return this._bulkhead.getStatus();
    }

    isOperationAllowed(_op) {
        return { allowed: true, layer: 'QoS' };
    }

    getStatus() {
        return { enabled: true };
    }
}

// Lazy loader to avoid circular dependency at module load time
// Each export is a getter that returns the class only when accessed
const lazyExport = (name, value) => {
    Object.defineProperty(module.exports, name, {
        get: () => value,
        enumerable: true,
        configurable: true
    });
};

// Define exports lazily to prevent circular dep warnings
lazyExport('QoS', QoS);
lazyExport('RateLimiter', RateLimiter);
lazyExport('CircuitBreaker', CircuitBreaker);
lazyExport('Bulkhead', Bulkhead);
lazyExport('Throttler', Throttler);
lazyExport('Debouncer', Debouncer);

// Add aliases to QoS for backward compat (T12b — removed)
// All these were duplicates of methods already defined on the QoS class
// above. Removing the duplicates and the dead `defaultQoS` singleton.

// `RateLimit` alias (T12b — removed) was unused in the codebase; callers
// should `require('./qos').RateLimiter` directly.

// Default instances (T12b — removed; the canonical way to use QoS is
// `new QoS()` and pass it where needed).

// =============================================
// Protection layer helpers (merged from protection.js)
// =============================================
const MAX_CONCURRENT = 3;
const DEFAULT_TIMEOUT_MS = 30000;
const MAX_INPUT_SIZE = 1048576;
const FAILURE_THRESHOLD = 5;
// (audit R6-3) The protection-layer circuit window was a dead constant: the
// state machine had NO clock anywhere, so five failures inside one bad
// minute bricked the circuit FOREVER (no auto-close, no decay) — an
// availability denial any transient blip could leave behind. The window is
// now applied: a circuit that has been open longer than its window recovers
// closed on the next read (fail-closed still holds for an in-window open),
// and the window is env-tunable per the VANT_* convention plus a test seam
// (setFailureWindow — documented test-only, the pins' isolation hook).
const FAILURE_WINDOW_MS = (() => {
    const n = parseInt(process.env.VANT_QOS_FAILURE_WINDOW_MS, 10);
    return Number.isFinite(n) && n >= 0 ? n : 60000;
})();
let _failureWindowMs = FAILURE_WINDOW_MS;
/**
 * TEST-ONLY: re-arm the protection-layer circuit window (the pins run an
 * in-window open and a post-window recovery in one process). Production
 * callers never need this; a non-finite/negative value refuses typed.
 */
function setFailureWindow(ms) {
    if (typeof ms !== 'number' || !Number.isFinite(ms) || ms < 0) {
        throw new errors.VantError('setFailureWindow needs a nonnegative finite ms', { code: errors.CODES.VAF_INPUT_INVALID, retryable: false });
    }
    _failureWindowMs = ms;
    return _failureWindowMs;
}

let _activeCount = 0;
let _failureCount = 0;
let _circuitOpen = false;
let _lastFailureTime = 0;          // wall stamp, reported
let _lastFailureMono = null;       // monotonic stamp, the duration (vant#810)

function getActiveCount() { return _activeCount; }
function canProceed() { return _activeCount < MAX_CONCURRENT; }
// (T1032) The private _incrementActive/_decrementActive pair had no callers:
// the exported anonymous functions below are the protocol every caller uses
// (lib/vant.js, lib/brain.js, lib/pipeline.js). Two names for one counter is
// how a reader concludes the counter is wired twice - or not at all.

function withTimeout(promise, ms = DEFAULT_TIMEOUT_MS) {
    // The deadline timer is cleared once the race settles: left armed it
    // held the event loop open for the full `ms` after a fast promise.
    let timer;
    return Promise.race([
        promise,
        new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('Timeout')), ms); })
    ]).finally(() => clearTimeout(timer));
}

function getMaxInputSize() { return MAX_INPUT_SIZE; }
function checkInputSize(content) {
    if (content && content.length > MAX_INPUT_SIZE) {
        throw new errors.VantError('Input too large: max ' + MAX_INPUT_SIZE + ' bytes', { code: errors.CODES.VAF_INPUT_INVALID, retryable: false });
    }
}

function recordFailure() {
    _failureCount++;
    _lastFailureTime = clock.nowWall();
    _lastFailureMono = clock.nowMono();
    if (_failureCount >= FAILURE_THRESHOLD) {
        _circuitOpen = true;
    }
}
function getFailureCount() { return _failureCount; }
/** (audit R6-3) The open state AUTO-RECOVERS once its window has elapsed
 * since the last failure — the FAILURE_WINDOW_MS the module always exported
 * finally means something. An in-window open stays open (fail-closed). */
function _openElapsedMs() {
    if (_lastFailureMono !== null) return Math.max(0, _now() - _lastFailureMono);
    return Math.max(0, clock.nowWall() - _lastFailureTime);
}
function isCircuitOpen() {
    if (_circuitOpen && _openElapsedMs() > _failureWindowMs) {
        resetCircuit();
    }
    return _circuitOpen;
}
function getCircuitStatus() {
    if (_circuitOpen && _openElapsedMs() > _failureWindowMs) {
        resetCircuit();
    }
    return {
        open: _circuitOpen,
        failures: _failureCount,
        lastFailure: _lastFailureTime
    };
}
function resetCircuit() {
    _failureCount = 0;
    _circuitOpen = false;
    _lastFailureTime = 0;
    _lastFailureMono = null;
}

function getStatus() {
    return {
        active: _activeCount,
        canProceed: canProceed(),
        circuit: getCircuitStatus(),
        maxInputSize: MAX_INPUT_SIZE
    };
}

// Export protection layer
module.exports.getActiveCount = getActiveCount;
module.exports.canProceed = canProceed;
module.exports.incrementActive = function() { _activeCount++; };
module.exports.decrementActive = function() { if (_activeCount > 0) _activeCount--; };
module.exports.MAX_CONCURRENT = MAX_CONCURRENT;
module.exports.withTimeout = withTimeout;
module.exports.DEFAULT_TIMEOUT_MS = DEFAULT_TIMEOUT_MS;
module.exports.checkInputSize = checkInputSize;
module.exports.getMaxInputSize = getMaxInputSize;
module.exports.MAX_INPUT_SIZE = MAX_INPUT_SIZE;
module.exports.recordFailure = recordFailure;
module.exports.getFailureCount = getFailureCount;
module.exports.isCircuitOpen = isCircuitOpen;
module.exports.getCircuitStatus = getCircuitStatus;
module.exports.resetCircuit = resetCircuit;
module.exports.FAILURE_THRESHOLD = FAILURE_THRESHOLD;
module.exports.FAILURE_WINDOW_MS = FAILURE_WINDOW_MS;
module.exports.setFailureWindow = setFailureWindow;   // (audit R6-3) test seam: re-arm the recovery window in-process
module.exports.getStatus = getStatus;

// NEW: Island QoS (simplified)
module.exports.canCreateIsland = function() {
    // Simple rate check - allow by default
    return true;
};

module.exports.canDeleteIsland = function() {
    return true;
};

module.exports.canLoadIsland = function() {
    return canProceed('island:load');
};

// Brain pipeline integration: execute middleware
// NOTE: Rate limit check is already done in _runBrainSecurityChain before pipeline runs
// This middleware is a pass-through that allows the operation if we got this far
module.exports.execute = async function(ctx) {
    // The rate limit was already checked in _runBrainSecurityChain before pipeline started
    // This is just a pass-through - if we got here, the operation was allowed
    return { allowed: true, layer: 'QoS', operation: ctx?.name || ctx?.operation || 'default' };
};

// ==================== MULTIBRAIN STACK SUPPORT ====================

/**
 * Get QoS stats from all brains in the stack
 * @returns {Object} Combined QoS info
 */
function getStackQoSStatus() {
    const brain = require('./brain');
    const stack = brain.getStack();
    const results = {
        source: 'stack',
        brains: stack,
        byBrain: {}
    };

    for (const brainName of stack) {
        try {
            const status = typeof brain.withActiveBrain === 'function'
                ? brain.withActiveBrain(brainName, () => getStatus())
                : getStatus();
            results.byBrain[brainName] = status;
        } catch (e) {
            results.byBrain[brainName] = { error: e.message };
        }
    }

    return results;
}

module.exports.getStackQoSStatus = getStackQoSStatus;
// (#454) Test DI for the rate-warn throttle (the warning is a summary; the
// refusal it reports is unchanged).
module.exports._resetRateWarnThrottle = _resetRateWarnThrottle;
module.exports.RATE_WARN_WINDOW_MS = RATE_WARN_WINDOW_MS;
// (vant#637) the clock refusal seam and its census
module.exports._resetRateLimiterClockGuard = _resetClockGuard;
module.exports.clockRefusals = _clockRefusalCount;
// (vant#810) the skew census and its seam
module.exports.clockSkew = clockSkew;
module.exports._resetClockSkew = _resetClockSkew;
