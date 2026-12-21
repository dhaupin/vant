#!/usr/bin/env node
/**
 * QoS durations ride the monotonic clock (vant#810)
 *
 * THE FINDING: every duration in `lib/qos.js` was measured with `Date.now()`.
 * A window ("is this call inside the last minute"), a timeout ("has the
 * breaker been open for 30s") and an uptime are all ELAPSED-TIME questions, and
 * a wall clock can be moved by an NTP step, a VM resume or an operator with
 * root. The failure is asymmetric and silent:
 *
 *   - a BACKWARD step leaves `now` behind `openedAt + timeout`, so a 30s
 *     breaker stays open for the whole step (5 minutes of outage on a
 *     dependency that already recovered);
 *   - a FORWARD step empties a rate-limit window for free (fail-OPEN) and
 *     reopens a breaker early.
 *
 * THE FIX: `_now()` returns `clock.nowMono()` for every duration. Wall time is
 * kept only where the value must survive the process (a persisted breaker row,
 * an event stamp), and a row loaded from disk is compared with a CLAMPED
 * elapsed so a backwards step reads as zero elapsed - still open - rather than
 * a negative number that reopens early. `clockSkew()` reports how far this
 * process has watched the wall move, and a broken source (NaN) THROWS instead
 * of poisoning a comparison (`NaN > timeout` is false for every timeout, which
 * is a breaker that never opens).
 *
 * WHICH PINS DISCRIMINATE (measured against the pre-fix `lib/qos.js` in a
 * throwaway copy: 10 of 13 fail there):
 *   - BEHAVIOURAL, fail pre-fix: M1, M2, M4, M6, M7, M10, M11 - each steps the
 *     wall clock and watches the pre-fix code answer the wrong thing.
 *   - BEHAVIOURAL CONTROLS, hold on both trees: M3 (ordinary time opens and
 *     closes the window), M5 (ordinary time releases a throttle), M12 (a row
 *     loaded from disk keeps its wall semantics, clamped). Their job is to
 *     catch over-reach: a fix that broke ordinary time would fail them.
 *   - SHAPE / ABSENCE, fail pre-fix for a different reason: M8 (the skew
 *     census is not exported yet), M13 (29 direct clock reads). M9 fails
 *     pre-fix because a `Date.now()` implementation ignores the source
 *     entirely, which is itself the defect it names.
 *
 * Every pin drives `clock.fake()`, so a one-day jump costs no wall time.
 *
 * Run: node tests/qos-monotonic.test.js
 */

'use strict';

const path = require('path');

const ROOT = path.resolve(__dirname, '..');
require('./scratch-brain').scratchBrain('qm-' + process.pid);

const clock = require(path.join(ROOT, 'lib', 'clock.js'));
const qos = require(path.join(ROOT, 'lib', 'qos.js'));

const MIN = 60 * 1000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;

let passed = 0, failed = 0;
const failures = [];

// The fake clock must move EVERY clock the code could read. `clock.setSource`
// covers `clock.nowWall()`/`nowMono()`; `Date.now` is stubbed too, because the
// pre-fix module reads it DIRECTLY - a pin that only moves the injectable
// source would find a `Date.now()` implementation immune to the very step it
// exists to detect, and would grade nothing.
async function pin(name, fn) {
    const fake = clock.fake();
    const realDateNow = Date.now;
    clock.setSource(fake);
    Date.now = () => fake.wallNow;
    try {
        const value = await fn(fake);
        if (value === true) {
            passed++;
            console.log('  \u2713 ' + name);
        } else {
            failed++;
            failures.push(name);
            console.log('  \u2717 ' + name + ': ' + (value && value.error ? value.error : 'assertion failed'));
        }
    } catch (e) {
        failed++;
        failures.push(name);
        console.log('  \u2717 ' + name + ': ' + String((e && e.message) || e).split('\n')[0]);
    } finally {
        Date.now = realDateNow;
        clock.resetSource();
    }
}

function expect(condition, message) {
    return condition ? true : { error: message };
}

/** Run `fn` and answer the error (or null) - the breaker throws when open. */
async function errOf(fn) {
    try { await fn(); return null; } catch (e) { return e; }
}

async function main() {
    // ---- M1 ---------------------------------------------------------------
    // A FORWARD wall step must not reopen an open circuit early.
    await pin('M1 a forward wall step does not close an open circuit', async (fake) => {
        const b = new qos.CircuitBreaker({ threshold: 1, timeout: 30000 });
        b.recordFailure();
        if (b.isClosed()) return expect(false, 'baseline: the breaker did not open');
        fake.jump(5 * MIN);                    // wall only: no real time passed
        const err = await errOf(() => b.execute(async () => 'ran'));
        return expect(err && /Circuit OPEN/.test(err.message),
            err ? 'reopened: ' + err.message : 'the breaker CLOSED on a wall step and the call ran');
    });

    // ---- M2 ---------------------------------------------------------------
    // A BACKWARD step must not extend an open circuit by the length of the step.
    await pin('M2 a backward wall step does not extend an open circuit', async (fake) => {
        const b = new qos.CircuitBreaker({ threshold: 1, timeout: 30000 });
        b.recordFailure();
        fake.jump(-5 * MIN);                   // wall only
        fake.tick(31000);                      // 31s of REAL time
        const err = await errOf(() => b.execute(async () => 'ran'));
        return expect(err === null, 'still open after 31s of real time: ' + (err && err.message));
    });

    // ---- M3 (control) -----------------------------------------------------
    // Ordinary time still closes it, and not a moment early.
    await pin('M3 (control) ordinary elapsed time opens and closes the window', async (fake) => {
        const b = new qos.CircuitBreaker({ threshold: 1, timeout: 30000 });
        b.recordFailure();
        fake.tick(29000);
        const early = await errOf(() => b.execute(async () => 'ran'));
        fake.tick(2000);                       // 31s total
        const late = await errOf(() => b.execute(async () => 'ran'));
        return expect(early && /Circuit OPEN/.test(early.message) && late === null,
            'early=' + (early ? 'open' : 'closed') + ' late=' + (late ? 'open' : 'closed'));
    });

    // ---- M4 ---------------------------------------------------------------
    // A FORWARD step must not empty a throttle window.
    await pin('M4 a forward wall step does not empty a throttle window', async (fake) => {
        const t = new qos.Throttler({ limit: 1, window: 1000 });
        let runs = 0;
        const fn = function throttled() { runs++; };
        const call = t.throttle(fn);
        call();
        call();                                // suppressed
        fake.jump(5 * MIN);                    // wall only
        call();
        return expect(runs === 1, 'the throttled function ran ' + runs + ' times (expected 1)');
    });

    // ---- M5 (control) -----------------------------------------------------
    await pin('M5 (control) ordinary elapsed time releases the throttle', async (fake) => {
        const t = new qos.Throttler({ limit: 1, window: 1000 });
        let runs = 0;
        const call = t.throttle(function throttled() { runs++; });
        call();
        fake.tick(1000);
        call();
        return expect(runs === 2, 'runs=' + runs + ' (expected 2)');
    });

    // ---- M6 ---------------------------------------------------------------
    // The reported TTL is a duration: a backwards step must not inflate it.
    await pin('M6 a backward wall step does not inflate retryAfterSeconds', async (fake) => {
        const limiter = new qos.RateLimiter({ maxPerMinute: 2, maxPerHour: 1000, windowMs: 60000 });
        if (!(await limiter.check('c')) || !(await limiter.check('c'))) {
            return expect(false, 'baseline: the limiter refused under its limit');
        }
        const before = limiter.retryAfterSeconds('c');
        fake.jump(-HOUR);                      // wall only
        const after = limiter.retryAfterSeconds('c');
        return expect(before > 0 && before <= 60 && after > 0 && after <= 60,
            'before=' + before + 's after=' + after + 's (a wall step inflated the wait)');
    });

    // ---- M7 ---------------------------------------------------------------
    // A FORWARD step must not empty a rate window. The clock guard refuses for
    // one settle window first (that is #637's job, and it is why this pin has
    // to let the guard settle before it grades the WINDOW), so: jump, settle
    // the guard with monotonic time, then grade the decision.
    await pin('M7 a forward wall step does not empty a rate window', async (fake) => {
        qos._resetRateLimiterClockGuard();
        const limiter = new qos.RateLimiter({ maxPerMinute: 2, maxPerHour: 1000, windowMs: 10 * MIN });
        if (!(await limiter.check('c')) || !(await limiter.check('c'))) {
            return expect(false, 'baseline: the limiter refused under its limit');
        }
        fake.jump(DAY);                        // wall only: a day forward
        fake.tick(60001);                      // the jump is discovered here
        const duringJump = await limiter.check('c');
        fake.tick(60001);                      // monotonic settle: the guard trusts again
        const afterSettle = await limiter.check('c');
        qos._resetRateLimiterClockGuard();
        return expect(duringJump === false && afterSettle === false,
            'duringJump=' + duringJump + ' afterSettle=' + afterSettle
            + ' (only 120s of real time passed in a 600s window)');
    });

    // ---- M8 (shape) -------------------------------------------------------
    await pin('M8 the skew census reports a wall step, clamped, and resets', async (fake) => {
        if (typeof qos.clockSkew !== 'function') {
            return expect(false, 'qos.clockSkew is not exported');
        }
        qos._resetClockSkew();
        const b = new qos.CircuitBreaker({ threshold: 1, timeout: 1000 });
        b.recordFailure();                     // baseline sample
        fake.jump(10 * DAY);                   // absurd: the census clamps it
        b.recordFailure();                     // the next duration read samples
        const census = qos.clockSkew();
        const clamped = census.events === 1 && census.lastDirection === 'forward'
            && census.lastMs === DAY && census.totalMs === DAY;
        qos._resetClockSkew();
        const cleared = qos.clockSkew();
        return expect(clamped && cleared.events === 0 && cleared.totalMs === 0,
            JSON.stringify(census) + ' after reset ' + JSON.stringify(cleared));
    });

    // ---- M9 (control) -----------------------------------------------------
    // A source that answers NaN THROWS instead of poisoning every comparison.
    await pin('M9 (control) a broken clock source throws rather than answering', async () => {
        const before = clock.source();
        clock.setSource({ wall: () => NaN, mono: () => 0, name: 'nan' });
        let code = null;
        try {
            new qos.Throttler({ limit: 1, window: 1000 }).throttle(function f() {})();
        } catch (e) {
            code = e && e.code;
        } finally {
            clock.setSource(before);
        }
        return expect(code === 'E_CLOCK_SOURCE_INVALID', 'code=' + code);
    });

    // ---- M10 --------------------------------------------------------------
    // Full mode: the open window is a duration even though the ROW is wall time.
    await pin('M10 (full mode) a forward wall step does not reopen a provider', async (fake) => {
        const b = new qos.CircuitBreaker({ mode: 'full', threshold: 2, backoff: { base: 1000, max: 30000, multiplier: 2 } });
        b.recordFailure('api.example');
        b.recordFailure('api.example');
        if (b.isClosed('api.example')) return expect(false, 'baseline: the provider did not open');
        fake.jump(HOUR);                       // wall only
        return expect(b.isClosed('api.example') === false,
            'the provider CLOSED on a wall step (no real time passed)');
    });

    // ---- M11 --------------------------------------------------------------
    await pin('M11 (full mode) a backward wall step does not extend a provider', async (fake) => {
        const b = new qos.CircuitBreaker({ mode: 'full', threshold: 2, backoff: { base: 1000, max: 30000, multiplier: 2 } });
        b.recordFailure('api.example');
        b.recordFailure('api.example');
        // The row's backoff doubles on the first failure (1000 -> 2000), and
        // the second opens it, so the window to beat is 2000ms.
        fake.jump(-HOUR);                      // wall only
        fake.tick(3000);                       // 3s of real time, past the 2s backoff
        return expect(b.isClosed('api.example') === true,
            'still open after 3s of real time (the backwards step extended it)');
    });

    // ---- M12 (control) ----------------------------------------------------
    // A row LOADED FROM DISK carries only a wall stamp: the clamped elapsed
    // still closes it after the backoff, and a stamp from the future reads as
    // zero elapsed (still open) instead of a negative that reopens early.
    await pin('M12 (control) a disk row keeps its wall semantics, clamped', async (fake) => {
        const b = new qos.CircuitBreaker({ mode: 'full', threshold: 2, backoff: { base: 1000, max: 30000, multiplier: 2 } });
        b._fullState.providers.stale = { open: true, failures: 2, backoff: 1000, lastFailure: fake.wallNow - 5000 };
        b._fullState.providers.future = { open: true, failures: 2, backoff: 1000, lastFailure: fake.wallNow + HOUR };
        const staleClosed = b.isClosed('stale');
        const futureClosed = b.isClosed('future');
        return expect(staleClosed === true && futureClosed === false,
            'stale(5s old, 1s backoff)=' + staleClosed + ' future=' + futureClosed);
    });

    // ---- M13 (shape) ------------------------------------------------------
    // The module reads no clock directly: durations go through `_now()`, stamps
    // through `clock.nowWall()`. Pre-fix this fails on the 20+ `Date.now()`
    // sites; it is the guard that keeps the next window from sneaking back in.
    await pin('M13 (shape) lib/qos.js reads no clock directly', async () => {
        const src = require('fs').readFileSync(path.join(ROOT, 'lib', 'qos.js'), 'utf8');
        const code = src.split('\n').filter((line) => !/^\s*(\*|\/\/|\/\*)/.test(line)).join('\n');
        const direct = (code.match(/Date\.now\(\)|performance\.now\(\)/g) || []);
        return expect(direct.length === 0, 'direct clock reads: ' + direct.length);
    });

    console.log(`\nPassed: ${passed}`);
    console.log(`Failed: ${failed}`);
    process.exit(failed > 0 ? 1 : 0);
}

main().catch((e) => {
    console.error('SUITE ERROR: ' + ((e && e.stack) || e));
    process.exit(1);
});
