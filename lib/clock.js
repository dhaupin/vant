/**
 * One clock surface (vant#637).
 *
 * The tree answers "what time is it" with `Date.now()` in 929 places (measured:
 * `grep -rno 'Date.now()' lib | wc -l`). Wall time is the right answer for an
 * absolute stamp - a ledger row, a file mtime, an expiry that must survive a
 * restart. It is the WRONG answer for a duration, because a wall clock can be
 * moved: an NTP step, a VM resume, an operator with root. A backward jump makes
 * every recent signature fresh again; a forward jump expires every hold at once.
 *
 * This module is the ONE place that answers both:
 *
 *   nowWall()  absolute timestamps only (epoch ms), and it is the value that
 *              `lib/clock-guard.js` watches for a jump.
 *   nowMono()  durations only (ms since an arbitrary origin, never negative,
 *              never moved by a clock set).
 *   deadlineIn(ms) / remaining(deadline)  the pair a timeout should use.
 *
 * The source is INJECTABLE (`setSource`, `withSource`) so a test drives a fake
 * clock instead of sleeping. Injection is the whole point: a guard that can only
 * be exercised by waiting is a guard nobody exercises.
 *
 * What this module is NOT: a replacement for the storage/audit timestamps. Those
 * stay `Date.now()` (via `nowWall()`) because a row must carry the instant a
 * human will read, not a monotonic offset that resets with the process.
 */

'use strict';

const errors = require('./error');

/**
 * How far the wall clock may move relative to monotonic time before a freshness
 * decision is refused. 5s: an NTP correction is normally far under this, and a
 * replay window that is seconds wide is a window this code should not trust
 * anyway. Deliberately NOT read from config: a knob that widens the trust window
 * at runtime would be a way to make the guard quiet, and #637 asks for a budget
 * that an attacker cannot move.
 */
const SKEW_BUDGET_MS = 5000;

/** The real sources. `mono` never goes backwards and never jumps. */
const REAL_SOURCE = Object.freeze({
    wall: () => Date.now(),
    mono: () => {
        // performance.now() is monotonic and sub-ms. It is absent on ancient
        // runtimes, and hrtime is the documented floor there.
        const perf = typeof performance !== 'undefined' && performance && typeof performance.now === 'function'
            ? performance
            : null;
        if (perf) return perf.now();
        const [s, ns] = process.hrtime();
        return (s * 1e9 + ns) / 1e6;
    },
    name: 'real'
});

let _source = REAL_SOURCE;

function _fail(message, code, details) {
    throw new errors.VantError(message, { code, retryable: false, details });
}

/** The wall clock. Use it for an absolute stamp, never for a duration. */
function nowWall() {
    const v = _source.wall();
    if (typeof v !== 'number' || !Number.isFinite(v)) {
        _fail('clock: the wall source answered ' + String(v), 'E_CLOCK_SOURCE_INVALID', { kind: 'wall' });
    }
    return v;
}

/** The monotonic clock. Use it for durations, never for a stored timestamp. */
function nowMono() {
    const v = _source.mono();
    if (typeof v !== 'number' || !Number.isFinite(v) || v < 0) {
        _fail('clock: the monotonic source answered ' + String(v), 'E_CLOCK_SOURCE_INVALID', { kind: 'mono' });
    }
    return v;
}

/** An ISO stamp for a row. The one legal way to format "now" in this tree. */
function nowIso() {
    return new Date(nowWall()).toISOString();
}

/** A duration deadline: a monotonic instant, immune to a wall-clock step. */
function deadlineIn(ms) {
    if (typeof ms !== 'number' || !Number.isFinite(ms) || ms < 0) {
        _fail('clock: deadlineIn needs a non-negative finite duration (got ' + String(ms) + ')',
            'E_CLOCK_DURATION', { ms: String(ms) });
    }
    return nowMono() + ms;
}

/** Milliseconds left on a deadline from `deadlineIn()`. Never negative. */
function remaining(deadline) {
    if (typeof deadline !== 'number' || !Number.isFinite(deadline)) {
        _fail('clock: remaining needs a deadline number (got ' + String(deadline) + ')',
            'E_CLOCK_DURATION', { deadline: String(deadline) });
    }
    const left = deadline - nowMono();
    return left > 0 ? left : 0;
}

/** True when a `deadlineIn()` deadline has passed. */
function isPast(deadline) {
    return remaining(deadline) === 0;
}

/** The active source, for a caller that must pass it on (never mutate it). */
function source() {
    return _source;
}

/**
 * Replace the source. Tests only: a production caller that swaps the clock is
 * changing the meaning of every timestamp in the process, so the name says so.
 * @param {{wall:Function, mono:Function, name?:string}} next
 */
function setSource(next) {
    if (!next || typeof next.wall !== 'function' || typeof next.mono !== 'function') {
        _fail('clock: setSource needs { wall(), mono() }', 'E_CLOCK_SOURCE_INVALID', { kind: '(source)' });
    }
    // Kept AS GIVEN (not copied field by field): a fake handle carries `tick()`
    // and `jump()`, and a test needs them back from `source()`.
    _source = next.name ? next : { ...next, name: 'injected' };
    return _source;
}

/** Back to the real clock. */
function resetSource() {
    _source = REAL_SOURCE;
}

/**
 * Run `fn` with a fake source, and always restore. A test that throws must not
 * leave the process on a fake clock - every later stamp would be wrong.
 */
function withSource(fake, fn) {
    const prev = _source;
    setSource(fake);
    try {
        return fn();
    } finally {
        _source = prev;
    }
}

/**
 * A fake clock, advanced by the test. Not a mock library: two counters and a
 * handle, so a pin reads as a scenario.
 * @param {number} [startWall] epoch ms
 */
function fake(startWall = 1765000000000) {
    let wall = startWall;
    let mono = 0;
    const handle = {
        name: 'fake',
        wall: () => wall,
        mono: () => mono,
        /** Move BOTH clocks forward by `ms` (ordinary time passing). */
        tick(ms) {
            if (typeof ms !== 'number' || !Number.isFinite(ms) || ms < 0) {
                _fail('clock: tick needs a non-negative duration (got ' + String(ms) + ')',
                    'E_CLOCK_DURATION', { ms: String(ms) });
            }
            wall += ms;
            mono += ms;
            return handle;
        },
        /** Move ONLY the wall clock (a `settimeofday`, an NTP step). */
        jump(ms) {
            if (typeof ms !== 'number' || !Number.isFinite(ms)) {
                _fail('clock: jump needs a finite offset (got ' + String(ms) + ')',
                    'E_CLOCK_DURATION', { ms: String(ms) });
            }
            wall += ms;
            return handle;
        },
        get wallNow() { return wall; },
        get monoNow() { return mono; }
    };
    return handle;
}

module.exports = {
    SKEW_BUDGET_MS,
    nowWall,
    nowMono,
    nowIso,
    deadlineIn,
    remaining,
    isPast,
    source,
    setSource,
    resetSource,
    withSource,
    fake
};
