/**
 * The clock guard (vant#637).
 *
 * `lib/clock.js` gives the two readings. This module is the part that decides
 * whether a freshness answer may be given at all.
 *
 * THE RULE: sample wall and monotonic time together. Ordinary time passing moves
 * both by the same amount, so `wallDelta - monoDelta` is zero. A wall-clock step
 * leaves a difference behind - that difference is the jump, with a sign. When a
 * jump is bigger than `SKEW_BUDGET_MS`, the clock is UNTRUSTED, and every
 * freshness decision refuses with `E_CLOCK_UNTRUSTED` rather than answering:
 *
 *   a replay window  "is this nonce inside its TTL?"   → refuse, do not answer
 *   a hold           "is this hold still live?"        → refuse, do not answer
 *
 * Refusing is the whole point. The two failure modes are opposite and both
 * silent: a backward jump RE-ADMITS a replayed envelope (the window looks fresh
 * again), and a forward jump VOIDS a live hold (the system thinks the hold
 * expired at once). Answering either way after a step is guessing; a typed
 * refusal is the only honest answer until the clock settles.
 *
 * Trust returns after `SETTLE_MS` of monotonic time with no further jump. That
 * window is monotonic, so it cannot itself be shortened or stretched by the clock
 * being wrong.
 *
 * A DECISION SAMPLES. `observe()` is the sample, and `assertTrusted()` takes one
 * before it answers, so a caller that forgot to sample cannot read a freshness
 * answer through a jump. The earlier shape left the sample to the caller: a
 * consumer that only called `withinWindow()` answered "still fresh" after a
 * backward step, because no sample had ever compared the two clocks.
 *
 * A STAMP FROM THE FUTURE IS A CLOCK EVENT, NOT A FRESH ENVELOPE. `now - atWall`
 * is negative when the stamp is ahead of the clock, which the old comparison read
 * as "inside the window". A stamp further ahead than the budget refuses with
 * `E_CLOCK_STAMP_FUTURE`: either this clock stepped back, or the stamp is not the
 * local reading it claims to be. The budget is the tolerance, so a few hundred
 * milliseconds of ordinary cross-process rounding still answers.
 *
 * The event conforms to `lib/security-event.js` (`vant.security-event/1`) and is
 * built through `create()`, so a shipping consumer gets the closed shape. It is
 * NOT built through `fromBusEvent()`: that adapter derives the code from the
 * payload and would answer `SECURITY_EVENT_UNCLASSIFIED` for a clock jump, which
 * is exactly the row an aggregator needs to be able to count.
 */

'use strict';

const errors = require('./error');
const clock = require('./clock');
const securityEvent = require('./security-event');

const EVENT = 'security:clock';
const CODE_SKEW = 'CLOCK_SKEW_EXCEEDED';
const CODE_UNTRUSTED = 'E_CLOCK_UNTRUSTED';
const CODE_FUTURE = 'E_CLOCK_STAMP_FUTURE';

/**
 * How long the clock stays untrusted after a jump, in monotonic ms. 60s: long
 * enough for an NTP correction to finish stepping, short enough that a laptop
 * resume does not take the process out of service for the rest of the day.
 * Monotonic, so a second jump cannot extend it by moving the wall clock.
 */
const SETTLE_MS = 60000;

/**
 * Periodic shared-guard sampler bounds. The cadence is deliberately short
 * enough to notice a step promptly and long enough to stay cheap; the dedupe
 * window is monotonic and caps repeated `security:clock` rows during a burst
 * of clock changes. Neither is configurable from the environment: a knob that
 * silences the guard is the one knob it must not have.
 */
const SAMPLE_INTERVAL_MS = 1000;
const MAX_SAMPLE_INTERVAL_MS = 60000;
const SAMPLE_DEDUPE_MS = 60000;
const CODE_SAMPLE_FAILED = 'CLOCK_SAMPLE_FAILED';

function _fail(message, code, details) {
    throw new errors.VantError(message, { code, retryable: false, details });
}

/**
 * Build a guard. One per process (or one per subsystem that must be refused
 * independently); the state is two numbers, so it is cheap to keep several.
 *
 * @param {object} [opts]
 * @param {number} [opts.budgetMs]  the skew budget (default `clock.SKEW_BUDGET_MS`)
 * @param {number} [opts.settleMs]  the re-trust window (default `SETTLE_MS`)
 * @param {Function} [opts.emit]    called with the conforming row; the caller
 *                                  decides whether it goes to the bus, the
 *                                  audit ledger, or both
 */
function createGuard(opts = {}) {
    const budgetMs = Number(opts.budgetMs) >= 0 ? Number(opts.budgetMs) : clock.SKEW_BUDGET_MS;
    const settleMs = Number(opts.settleMs) >= 0 ? Number(opts.settleMs) : SETTLE_MS;
    const emit = typeof opts.emit === 'function' ? opts.emit : null;

    // The last sample. `wallAt`/`monoAt` are what the NEXT sample is compared
    // to; `untrustedAtMono` is set only by a jump and cleared by the settle.
    let wallAt = null;
    let monoAt = null;
    let untrustedAtMono = null;
    let lastJumpMs = 0;
    let lastDirection = null;
    let jumps = 0;

    function _trusted() {
        if (untrustedAtMono === null) return true;
        return (clock.nowMono() - untrustedAtMono) >= settleMs;
    }

    function _settleIfDue() {
        if (untrustedAtMono === null) return false;
        if (!_trusted()) return false;
        untrustedAtMono = null;
        return true;
    }

    /**
     * Take a sample. Returns the verdict for that sample:
     * `{ ok, jumpMs, direction, trusted, settled }`.
     *
     * `jumpMs` is signed: negative is a backward step (the replay direction),
     * positive is a forward step (the hold-voiding direction). Within the budget
     * it is still reported - a 300ms NTP correction is information, not an
     * incident.
     */
    function observe() {
        const wall = clock.nowWall();
        const mono = clock.nowMono();
        if (wallAt === null) {
            wallAt = wall; monoAt = mono;
            return { ok: true, jumpMs: 0, direction: null, trusted: true, settled: false };
        }
        const wallDelta = wall - wallAt;
        const monoDelta = mono - monoAt;
        const skew = wallDelta - monoDelta;
        wallAt = wall; monoAt = mono;

        if (Math.abs(skew) > budgetMs) {
            jumps++;
            lastJumpMs = Math.round(skew);
            lastDirection = skew < 0 ? 'backward' : 'forward';
            untrustedAtMono = mono;
            const at = new Date(wall).toISOString();
            const row = securityEvent.create({
                event: EVENT,
                severity: 'high',
                outcome: 'denied',
                code: CODE_SKEW,
                actor: null,
                subject: null,
                action: 'skew',
                at,
                detail: {
                    jump_ms: lastJumpMs,
                    direction: lastDirection,
                    budget_ms: budgetMs,
                    settle_ms: settleMs
                }
            });
            if (emit) emit(row);
            return { ok: false, jumpMs: lastJumpMs, direction: lastDirection, trusted: false, settled: false, row };
        }
        const settled = _settleIfDue();
        return { ok: true, jumpMs: Math.round(skew), direction: null, trusted: _trusted(), settled };
    }

    function isTrusted() {
        return _trusted();
    }

    /**
     * A refusal for a caller that must not proceed on an untrusted clock.
     *
     * It SAMPLES first (see "A DECISION SAMPLES" above): the check is a look at
     * the clocks, not a look at a flag a caller had to set. That makes a decision
     * safe on its own, and it means a jump is discovered - and reported - at the
     * moment a caller depends on the clock rather than only when a timer ran.
     */
    function assertTrusted(decision) {
        observe();
        if (_trusted()) return true;
        _fail('clock: refusing ' + String(decision) + ' - the wall clock moved ' + lastJumpMs
            + 'ms (' + lastDirection + '), more than the ' + budgetMs + 'ms budget',
        CODE_UNTRUSTED,
        { decision, jumpMs: lastJumpMs, direction: lastDirection, budgetMs });
        return false;
    }

    /**
     * A replay-window decision: is an envelope seen at `atWall` still inside
     * `maxAgeMs`? While the clock is untrusted this REFUSES - it never answers
     * "still fresh", which is the answer a backward jump would fabricate.
     */
    function withinWindow(atWall, maxAgeMs, opts2 = {}) {
        assertTrusted('a replay-window check');
        if (typeof atWall !== 'number' || !Number.isFinite(atWall)) {
            _fail('clock: withinWindow needs the wall stamp the envelope was seen at (got ' + String(atWall) + ')',
                'E_CLOCK_DURATION', { at: String(atWall) });
        }
        if (typeof maxAgeMs !== 'number' || !Number.isFinite(maxAgeMs) || maxAgeMs < 0) {
            _fail('clock: withinWindow needs a non-negative window (got ' + String(maxAgeMs) + ')',
                'E_CLOCK_DURATION', { maxAgeMs: String(maxAgeMs) });
        }
        const now = opts2.now === undefined ? clock.nowWall() : opts2.now;
        const age = now - atWall;
        if (age < -budgetMs) {
            _fail('clock: refusing a replay-window check - the stamp is ' + Math.round(-age)
                + 'ms in the future, more than the ' + budgetMs + 'ms budget; either this clock'
                + ' stepped back or the stamp is not the local reading it claims to be',
            CODE_FUTURE, { atWall, now, aheadMs: Math.round(-age), budgetMs, windowMs: maxAgeMs });
        }
        return age <= maxAgeMs;
    }

    /**
     * A liveness decision: is a hold whose expiry is `timeoutWall` still live?
     * Untrusted refuses - a forward jump would otherwise void a live hold.
     */
    function isBefore(timeoutWall, opts2 = {}) {
        assertTrusted('a hold-liveness check');
        if (typeof timeoutWall !== 'number' || !Number.isFinite(timeoutWall)) {
            _fail('clock: isBefore needs the wall timeout of the hold (got ' + String(timeoutWall) + ')',
                'E_CLOCK_DURATION', { timeout: String(timeoutWall) });
        }
        const now = opts2.now === undefined ? clock.nowWall() : opts2.now;
        return now < timeoutWall;
    }

    /** Test/diagnostic view. Frozen: a caller cannot move the guard's state. */
    function stats() {
        return Object.freeze({
            budgetMs,
            settleMs,
            trusted: _trusted(),
            jumps,
            lastJumpMs,
            lastDirection
        });
    }

    return Object.freeze({ observe, isTrusted, assertTrusted, withinWindow, isBefore, stats });
}

/** The process guard, for a caller that has no reason to keep its own. */
let _shared = null;
function shared() {
    if (!_shared) _shared = createGuard();
    return _shared;
}

function _boundText(value, max = 200) {
    let text;
    if (value instanceof Error) text = value.message || value.name || 'error';
    else text = String(value === undefined ? 'unknown' : value);
    text = text.replace(/\s+/g, ' ').trim();
    if (!text) text = 'unknown';
    return text.length > max ? text.slice(0, max) + '...' : text;
}

/** Best-effort monotonic reading for a dedupe decision: a broken source is
 *  itself the failure, and must never make the sampler throw inside a timer. */
function _safeMono() {
    try { return clock.nowMono(); } catch { return null; }
}

/** Best-effort wall stamp for a failure row; create() supplies a fallback. */
function _safeAt() {
    try { return new Date(clock.nowWall()).toISOString(); } catch { return null; }
}

function _validClockRow(row) {
    if (!row || typeof row !== 'object' || row.schema !== securityEvent.SCHEMA_VERSION || row.event !== EVENT) return null;
    try { return securityEvent.create(row); } catch { return null; }
}

/**
 * A bounded, unref'd periodic sampler for a guard (by default `shared()`).
 *
 * `sample()` observes the guard and turns a real trip or a sampling failure
 * into one conforming `security:clock` row. Rows are deduped per untrusted
 * episode and rate-limited monotonically (`dedupeMs`), so a wall clock that
 * oscillates cannot fill the ledger. A healthy sample emits nothing. Sampling
 * errors are converted to a failure row and never escape the timer.
 *
 * The timer is injectable for deterministic tests (`setInterval` /
 * `clearInterval`) and is unref'd so it never keeps the process alive. `start()`
 * is idempotent, takes an immediate baseline sample, and `stop()` clears the
 * timer; both are safe to call repeatedly.
 */
function createSampler(opts = {}) {
    const guard = opts.guard || shared();
    if (!guard || typeof guard.observe !== 'function') {
        _fail('clock: a sampler needs a guard with observe()', 'E_CLOCK_SOURCE_INVALID', { kind: 'guard' });
    }
    const asked = Number(opts.intervalMs);
    const intervalMs = Number.isFinite(asked) && asked > 0
        ? Math.min(MAX_SAMPLE_INTERVAL_MS, Math.max(1, Math.floor(asked)))
        : SAMPLE_INTERVAL_MS;
    const askedDedupe = Number(opts.dedupeMs);
    const dedupeMs = Number.isFinite(askedDedupe) && askedDedupe >= 0
        ? Math.floor(askedDedupe)
        : SAMPLE_DEDUPE_MS;
    const emit = typeof opts.emit === 'function' ? opts.emit : null;
    const setIntervalFn = typeof opts.setInterval === 'function' ? opts.setInterval : setInterval;
    const clearIntervalFn = typeof opts.clearInterval === 'function' ? opts.clearInterval : clearInterval;

    let timer = null;
    let running = false;
    let samples = 0;
    let failures = 0;
    let emitted = 0;
    let suppressed = 0;
    let emitFailures = 0;
    let lastError = null;
    let lastEmitMono = null;
    let untrustedEpisode = false;
    let failureEpisode = false;

    function _rateAllowed(mono) {
        if (dedupeMs <= 0) {
            lastEmitMono = mono;
            return true;
        }
        if (mono === null) return emitted === 0;
        if (lastEmitMono !== null) {
            if (mono < lastEmitMono) {
                // The clock source changed (a test fake or a reset): start a
                // fresh rate window rather than suppressing until it catches up.
                lastEmitMono = null;
            } else if (mono - lastEmitMono < dedupeMs) {
                return false;
            }
        }
        lastEmitMono = mono;
        return true;
    }

    function _dispatch(row) {
        emitted++;
        if (!emit) return;
        try { emit(row); } catch (e) {
            emitFailures++;
            lastError = _boundText(e);
        }
    }

    function _failureRow(reason) {
        const input = {
            event: EVENT,
            severity: 'high',
            outcome: 'failed',
            code: CODE_SAMPLE_FAILED,
            actor: null,
            subject: null,
            action: 'sample',
            detail: { reason: _boundText(reason) }
        };
        const at = _safeAt();
        if (at) input.at = at;
        return securityEvent.create(input);
    }

    function _skewRow(verdict) {
        if (verdict && verdict.row !== undefined) {
            const row = _validClockRow(verdict.row);
            if (!row) _fail('clock: malformed clock guard row', 'E_CLOCK_SOURCE_INVALID', { kind: 'row' });
            return row;
        }
        const jump = Number.isFinite(verdict && verdict.jumpMs) ? Math.round(verdict.jumpMs) : 0;
        const direction = verdict && (verdict.direction === 'backward' || verdict.direction === 'forward')
            ? verdict.direction : 'unknown';
        let budget = clock.SKEW_BUDGET_MS;
        let settle = SETTLE_MS;
        try {
            const s = typeof guard.stats === 'function' ? guard.stats() : null;
            if (s && Number.isFinite(s.budgetMs)) budget = s.budgetMs;
            if (s && Number.isFinite(s.settleMs)) settle = s.settleMs;
        } catch { /* diagnostics are best effort */ }
        const input = {
            event: EVENT,
            severity: 'high',
            outcome: 'denied',
            code: CODE_SKEW,
            actor: null,
            subject: null,
            action: 'skew',
            detail: { jump_ms: jump, direction, budget_ms: budget, settle_ms: settle }
        };
        const at = _safeAt();
        if (at) input.at = at;
        return securityEvent.create(input);
    }

    function _failed(reason, kind) {
        failures++;
        lastError = _boundText(reason);
        const mono = _safeMono();
        if (!failureEpisode && _rateAllowed(mono)) {
            const row = _failureRow(reason);
            _dispatch(row);
            failureEpisode = true;
            return { ok: false, failed: true, emitted: true, row, kind };
        }
        failureEpisode = true;
        suppressed++;
        return { ok: false, failed: true, emitted: false, suppressed: true, kind };
    }

    function sample() {
        samples++;
        let verdict;
        try {
            verdict = guard.observe();
        } catch (e) {
            return _failed(e, 'observe');
        }
        if (!verdict || typeof verdict !== 'object' || Array.isArray(verdict)
            || typeof verdict.ok !== 'boolean' || typeof verdict.trusted !== 'boolean') {
            return _failed('malformed clock guard verdict', 'verdict');
        }
        failureEpisode = false;
        if (verdict.ok === false) {
            let row;
            try {
                row = _skewRow(verdict);
            } catch (e) {
                return _failed(e, 'row');
            }
            const first = !untrustedEpisode;
            untrustedEpisode = true;
            if (first && _rateAllowed(_safeMono())) {
                _dispatch(row);
                return { ok: false, emitted: true, row, direction: row.detail.direction, jumpMs: row.detail.jump_ms };
            }
            suppressed++;
            return { ok: false, emitted: false, suppressed: true, direction: row.detail.direction, jumpMs: row.detail.jump_ms };
        }
        if (verdict.trusted === true) {
            untrustedEpisode = false;
        }
        return { ok: true, emitted: false, trusted: verdict.trusted, settled: verdict.settled === true };
    }

    function _tick() {
        // A timer callback must never throw into the event loop: an unexpected
        // guard getter error is still a clock failure, not a process crash.
        try {
            sample();
        } catch (e) {
            try { _failed(e, 'timer'); } catch { /* the timer callback stays silent */ }
        }
    }

    function start() {
        if (running) return sampler;
        running = true;
        _tick();
        if (!running) return sampler;
        timer = setIntervalFn(() => { _tick(); }, intervalMs);
        if (timer && typeof timer.unref === 'function') timer.unref();
        return sampler;
    }

    function stop() {
        const had = running || timer !== null;
        running = false;
        if (timer !== null) {
            try { clearIntervalFn(timer); } catch { /* timer already gone */ }
            timer = null;
        }
        return had;
    }

    function stats() {
        return Object.freeze({
            running,
            intervalMs,
            dedupeMs,
            samples,
            failures,
            emitted,
            suppressed,
            emitFailures,
            lastError,
            lastEmitMono
        });
    }

    const sampler = Object.freeze({
        start,
        stop,
        sample,
        stats,
        isRunning() { return running; },
        get running() { return running; },
        guard
    });
    return sampler;
}

/** The process-level shared sampler. Starting it twice returns the same one. */
let _sharedSampler = null;
function startSharedSampler(opts = {}) {
    if (_sharedSampler && _sharedSampler.isRunning()) return _sharedSampler;
    _sharedSampler = createSampler({ ...opts, guard: opts.guard || shared() });
    _sharedSampler.start();
    return _sharedSampler;
}

function stopSharedSampler() {
    if (!_sharedSampler) return false;
    const sampler = _sharedSampler;
    _sharedSampler = null;
    return sampler.stop();
}

function sharedSampler() {
    return _sharedSampler;
}

module.exports = {
    EVENT,
    CODE_SKEW,
    CODE_UNTRUSTED,
    CODE_FUTURE,
    CODE_SAMPLE_FAILED,
    SETTLE_MS,
    SAMPLE_INTERVAL_MS,
    MAX_SAMPLE_INTERVAL_MS,
    SAMPLE_DEDUPE_MS,
    createGuard,
    createSampler,
    shared,
    startSharedSampler,
    stopSharedSampler,
    sharedSampler
};
