#!/usr/bin/env node
/**
 * Clock-guard callers (vant#637, second half)
 *
 * THE DEFECT: `lib/clock-guard.js` could refuse, and nothing asked it. Three
 * freshness decisions in the tree answered from `Date.now()` alone:
 *
 *   lib/sudo.js  a TTL escalation grant is live while `expiresAt > Date.now()`.
 *                A BACKWARD step extends the grant (a window that ended comes
 *                back); a FORWARD step ends a running task's escalation early.
 *   lib/qos.js   a sliding rate window drops entries older than `windowStart`.
 *                A FORWARD step empties the window and a flood is admitted.
 *   lib/api.js   a ride nonce is remembered for a TTL as a replay guard. A
 *                FORWARD step expires every entry and a captured ride rides
 *                again.
 *
 * THE FIX: each site asks `clock-guard` before it answers. An untrusted clock
 * refuses by name (a grant check that answers "no", a rate check that answers
 * "not admitted", a ride that answers `E_RIDE_CLOCK_UNTRUSTED`) instead of
 * guessing in either direction. The ordinary clock behaves exactly as before.
 *
 * DISCRIMINATION, stated honestly. The guard reads its time from `lib/clock`,
 * so every pin injects a jump through `clock.fake()` and never sleeps. Against
 * the pre-fix tree:
 *
 *   discriminating (they fail pre-fix because the answer is WRONG):
 *     C2, C3 (first half), C5, C8
 *   controls (they pass on both trees and grade the ordinary path):
 *     C1, C3 (second half), C4, C6, C7, C9
 *
 * The parts that fail pre-fix with a missing export (`_resetClockGuard`,
 * `clockRefusals`, `_resetRateLimiterClockGuard`, `_rideReplayDecision`) are a
 * MISSING CONTRACT, not a behaviour flip, and the header says so here rather
 * than claiming otherwise: those exports exist so a pin can take a fresh
 * baseline and read the census, and the behavioural half is C2/C3/C5/C8.
 *
 * Run: node tests/clock-callers.test.js
 */

'use strict';

const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const clock = require(path.join(ROOT, 'lib', 'clock'));
const sudo = require(path.join(ROOT, 'lib', 'sudo'));
const qos = require(path.join(ROOT, 'lib', 'qos'));
const api = require(path.join(ROOT, 'lib', 'api'));

const HOUR = 3600 * 1000;
const SETTLE_MS = 61000;          // the guard's 60s settle, plus a second

const results = { passed: 0, failed: 0 };
function report(name, ok, err) {
    if (ok) { results.passed++; console.log('  ✓ ' + name); }
    else { results.failed++; console.log('  ✗ ' + name + ': ' + (err === undefined ? 'assertion failed' : err)); }
}

/**
 * Install a fake clock at the real "now", and always restore it.
 *
 * AWAITED on purpose. The first draft returned `fn(fake)` from a synchronous
 * `try/finally`, so `resetSource()` ran the moment the async body started and
 * every wait inside it resumed on the REAL clock - which made a jump that had
 * been injected and then undone look like no jump at all.
 */
async function withFake(fn) {
    const fake = clock.fake(Date.now());
    clock.setSource(fake);
    try {
        return await fn(fake);
    } finally {
        clock.resetSource();
    }
}

async function main() {
    // --------------------------------------------------------------- C1 ---
    // CONTROL: a live grant still authorises on an ordinary clock, and an
    // ordinary second passing does not disturb it.
    await withFake(async (fake) => {
        sudo.reset();
        sudo._resetClockGuard();
        try {
            sudo.createTask('clock-callers-task', []);
            await sudo.escalate('clock-callers-task', 'write', { service: 'boot', ttl: 60000 });
            const first = sudo.can('clock-callers-task', 'write');
            fake.tick(1000);                     // ordinary time passing
            const second = sudo.can('clock-callers-task', 'write');
            report('C1 control: a live TTL grant authorises on an ordinary clock',
                first === true && second === true,
                JSON.stringify({ first, second }));
        } finally {
            sudo.reset();
            sudo._resetClockGuard();
        }
    });

    // --------------------------------------------------------------- C2 ---
    // A backward step re-admits a grant that has ended. The check must refuse.
    await withFake(async (fake) => {
        sudo.reset();
        sudo._resetClockGuard();
        try {
            sudo.createTask('clock-callers-task', []);
            await sudo.escalate('clock-callers-task', 'write', { service: 'boot', ttl: 60000 });
            sudo.can('clock-callers-task', 'write');       // the baseline sample
            fake.jump(-HOUR);                              // a settimeofday
            const refused = sudo.can('clock-callers-task', 'write');
            const census = typeof sudo.clockRefusals === 'function' ? sudo.clockRefusals() : null;
            report('C2 a backward clock step refuses the grant check instead of extending the grant',
                refused === false && census !== null && census >= 1,
                JSON.stringify({ refused, census }));
        } finally {
            sudo.reset();
            sudo._resetClockGuard();
        }
    });

    // --------------------------------------------------------------- C3 ---
    // A forward step must not end a running task's escalation. The check
    // refuses for a while, and the grant is still there once the clock settles.
    await withFake(async (fake) => {
        sudo.reset();
        sudo._resetClockGuard();
        try {
            sudo.createTask('clock-callers-task', []);
            await sudo.escalate('clock-callers-task', 'write', { service: 'boot', ttl: 60000 });
            sudo.can('clock-callers-task', 'write');       // the baseline sample
            fake.jump(HOUR);
            const duringJump = sudo.can('clock-callers-task', 'write');
            fake.tick(SETTLE_MS);                          // the clock settles
            const afterSettle = sudo.can('clock-callers-task', 'write');
            report('C3 a forward clock step refuses, and does NOT revoke the grant (it returns after the settle)',
                duringJump === false && afterSettle === true,
                JSON.stringify({ duringJump, afterSettle }));
        } finally {
            sudo.reset();
            sudo._resetClockGuard();
        }
    });

    // --------------------------------------------------------------- C4 ---
    // CONTROL: the limiter still admits under the limit and refuses over it.
    await withFake(async () => {
        qos._resetRateLimiterClockGuard();
        const limiter = new qos.RateLimiter({ maxPerMinute: 2, maxPerHour: 100 });
        const a = await limiter.check('clock-client');
        const b = await limiter.check('clock-client');
        const c = await limiter.check('clock-client');
        report('C4 control: under the limit admits, over the limit refuses, on an ordinary clock',
            a === true && b === true && c === false,
            JSON.stringify({ a, b, c }));
        qos._resetRateLimiterClockGuard();
    });

    // --------------------------------------------------------------- C5 ---
    // A forward step empties the window: every entry is "older" than the new
    // window start, so a flood is admitted. The check must refuse instead.
    await withFake(async (fake) => {
        qos._resetRateLimiterClockGuard();
        const limiter = new qos.RateLimiter({ maxPerMinute: 2, maxPerHour: 100 });
        await limiter.check('clock-client');           // the baseline sample
        fake.jump(HOUR);                               // the window is emptied
        const admitted = await limiter.check('clock-client');
        const census = typeof qos.clockRefusals === 'function' ? qos.clockRefusals() : null;
        report('C5 a forward clock step refuses the rate check instead of emptying the window',
            admitted === false && census !== null && census >= 1,
            JSON.stringify({ admitted, census }));
        qos._resetRateLimiterClockGuard();
    });

    // --------------------------------------------------------------- C6 ---
    // The refusal is bounded: it ends when the clock settles, and the limiter
    // answers again with the history it already had.
    await withFake(async (fake) => {
        qos._resetRateLimiterClockGuard();
        const limiter = new qos.RateLimiter({ maxPerMinute: 2, maxPerHour: 100 });
        await limiter.check('clock-client');           // the baseline sample
        fake.jump(HOUR);
        const duringJump = await limiter.check('clock-client');
        fake.tick(SETTLE_MS);
        const afterSettle = await limiter.check('clock-client');
        report('C6 control: the rate refusal ends when the clock settles',
            duringJump === false && afterSettle === true,
            JSON.stringify({ duringJump, afterSettle }));
        qos._resetRateLimiterClockGuard();
    });

    // --------------------------------------------------------------- C7 ---
    // CONTROL: a fresh ride nonce is accepted once, and the replay is refused.
    await withFake(async () => {
        api._resetRideClockGuard();
        if (typeof api._rideReplayDecision !== 'function') {
            report('C7 control: a fresh ride nonce is accepted once and the replay is refused',
                false, 'api._rideReplayDecision is not exported');
            return;
        }
        const fresh = api._rideReplayDecision('clock-callers-nonce-0001');
        const replay = api._rideReplayDecision('clock-callers-nonce-0001');
        report('C7 control: a fresh ride nonce is accepted once and the replay is refused',
            fresh.ok === true && replay.ok === false && replay.code === 'E_RIDE_REPLAY',
            JSON.stringify({ fresh, replay }));
        api._resetRideClockGuard();
    });

    // --------------------------------------------------------------- C8 ---
    // A forward step expires every nonce early, so a captured ride would ride
    // again. The decision must refuse by name.
    await withFake(async (fake) => {
        api._resetRideClockGuard();
        if (typeof api._rideReplayDecision !== 'function') {
            report('C8 a forward clock step refuses the ride replay check', false,
                'api._rideReplayDecision is not exported');
            return;
        }
        api._rideReplayDecision('clock-callers-nonce-0002');   // the baseline sample
        fake.jump(HOUR);
        const decision = api._rideReplayDecision('clock-callers-nonce-0003');
        report('C8 a forward clock step refuses the ride replay check by name',
            decision.ok === false && decision.code === 'E_RIDE_CLOCK_UNTRUSTED',
            JSON.stringify(decision));
        api._resetRideClockGuard();
    });

    // --------------------------------------------------------------- C9 ---
    // The ride refusal is bounded: after the settle a new nonce is accepted.
    await withFake(async (fake) => {
        api._resetRideClockGuard();
        if (typeof api._rideReplayDecision !== 'function') {
            report('C9 control: the ride refusal ends when the clock settles', false,
                'api._rideReplayDecision is not exported');
            return;
        }
        api._rideReplayDecision('clock-callers-nonce-0004');   // the baseline sample
        fake.jump(HOUR);
        const duringJump = api._rideReplayDecision('clock-callers-nonce-0005');
        fake.tick(SETTLE_MS);
        const afterSettle = api._rideReplayDecision('clock-callers-nonce-0006');
        report('C9 control: the ride refusal ends when the clock settles',
            duringJump.code === 'E_RIDE_CLOCK_UNTRUSTED' && afterSettle.ok === true,
            JSON.stringify({ duringJump, afterSettle }));
        api._resetRideClockGuard();
    });

    // -------------------------------------------------------------- C10 ---
    // A source SWAP is not a jump. A guest that installs a fake clock mid-run
    // must not be refused on its first decision (that would break every suite
    // that pins a fake clock and then exercises a door).
    {
        api._resetRideClockGuard();
        const real = clock.source();
        const fake = clock.fake(Date.now());
        let swapped = null;
        try {
            clock.setSource(fake);
            swapped = api._rideReplayDecision('clock-callers-nonce-0007');
        } finally {
            clock.resetSource();
        }
        const afterRestore = api._rideReplayDecision('clock-callers-nonce-0008');
        report('C10 control: installing a clock source is a new baseline, not a jump',
            swapped && swapped.ok === true && afterRestore.ok === true
                && clock.source() === real,
            JSON.stringify({ swapped, afterRestore }));
        api._resetRideClockGuard();
    }

    console.log('\nPassed: ' + results.passed);
    console.log('Failed: ' + results.failed);
    process.exit(results.failed > 0 ? 1 : 0);
}

main().catch((e) => {
    console.error('clock-callers harness error:', e && e.stack ? e.stack : e);
    process.exit(1);
});
