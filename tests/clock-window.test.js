#!/usr/bin/env node
/**
 * The clock guard's DECISION law (vant#637).
 *
 * `tests/clock.test.js` proves the guard can SEE a jump: it samples with
 * `observe()`, then asks. That leaves the honest question open - what if the
 * caller never samples? The guard shipped with the sample left to the caller,
 * so a consumer that only called `withinWindow()` answered "still fresh" after a
 * backward step, because no sample had ever compared the two clocks. The
 * decision was trusting a flag nobody set.
 *
 * W1-W7 pin the law that closes it: A DECISION SAMPLES. `assertTrusted()` takes
 * its own sample before it answers, so `withinWindow()` and `isBefore()` are
 * safe on their own, the jump is reported at the moment a caller depends on the
 * clock, and a stamp from the future refuses instead of reading as fresh.
 *
 * Every pin drives `clock.fake()`: a one-hour jump costs no wall time and no
 * sleep, and the assertion grades the mechanism, not the machine.
 *
 * Run: node tests/clock-window.test.js
 */

'use strict';

const assert = require('assert');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const clock = require(path.join(ROOT, 'lib', 'clock.js'));
const guardLib = require(path.join(ROOT, 'lib', 'clock-guard.js'));

let passed = 0, failed = 0;
function pin(name, fn) {
    try { fn(); passed++; console.log('  \u2713 ' + name); }
    catch (e) { failed++; console.log('  \u2717 ' + name + ': ' + String((e && e.message) || e).split('\n')[0]); }
}

function codeOf(fn) {
    try { fn(); return null; } catch (e) { return e && e.code; }
}

function errOf(fn) {
    try { fn(); return null; } catch (e) { return e; }
}

/** A guard over a fake clock that records every emitted row. */
function rig(opts = {}) {
    const fake = clock.fake();
    clock.setSource(fake);
    const rows = [];
    const guard = guardLib.createGuard({ settleMs: 5000, ...opts, emit: (row) => rows.push(row) });
    return { fake, guard, rows };
}

const HOUR = 60 * 60 * 1000;
const WINDOW_MS = 5 * 60 * 1000;

try {
    // ---- W1 ---------------------------------------------------------------
    // The replay direction. The caller never samples; two decisions are all it
    // does. Pre-fix the second one answers "still fresh" through an hour-long
    // backward step, which is a replay admitted.
    pin('W1 a replay-window decision samples by itself and refuses after a backward jump', () => {
        const { fake, guard } = rig();
        const seenAt = fake.wallNow;
        assert.strictEqual(guard.withinWindow(seenAt, WINDOW_MS), true,
            'precondition: a stamp seen now is inside its window');
        fake.jump(-HOUR);                       // nobody calls observe()
        const code = codeOf(() => guard.withinWindow(seenAt, WINDOW_MS));
        assert.strictEqual(code, guardLib.CODE_UNTRUSTED,
            'the decision answered a freshness question through a backward jump (got ' + code + ')');
    });

    // ---- W2 ---------------------------------------------------------------
    // The hold direction, same shape: a forward step must not silently void a
    // live hold for a caller that never sampled.
    pin('W2 a hold-liveness decision samples by itself and refuses after a forward jump', () => {
        const { fake, guard } = rig();
        const holdTimeout = fake.wallNow + 60 * 1000;
        assert.strictEqual(guard.isBefore(holdTimeout), true, 'precondition: the hold is live');
        fake.jump(HOUR);
        const code = codeOf(() => guard.isBefore(holdTimeout));
        assert.strictEqual(code, guardLib.CODE_UNTRUSTED,
            'the hold read as expired through a forward jump instead of refusing (got ' + code + ')');
    });

    // ---- W3 ---------------------------------------------------------------
    // A stamp ahead of the clock is a clock event. Pre-fix the arithmetic
    // `now - atWall` went negative and read as "inside the window".
    pin('W3 a stamp from the future refuses instead of reading as fresh', () => {
        const { fake, guard } = rig();
        const now = fake.wallNow;
        const code = codeOf(() => guard.withinWindow(now + 10 * 60 * 1000, WINDOW_MS));
        assert.strictEqual(code, guardLib.CODE_FUTURE,
            'a stamp ten minutes in the future answered as fresh (got ' + code + ')');
        const err = errOf(() => guard.withinWindow(now + 10 * 60 * 1000, WINDOW_MS));
        assert.strictEqual(err.details.aheadMs, 10 * 60 * 1000, 'the refusal does not name how far ahead');
        assert.strictEqual(err.details.budgetMs, clock.SKEW_BUDGET_MS, 'the refusal does not name the budget');
    });

    // ---- W4 ---------------------------------------------------------------
    // CONTROL (passes on both trees): the new refusal is a budget, not a wall.
    // Ordinary cross-process rounding still answers, and an old stamp inside
    // the window still answers.
    pin('W4 (control) a stamp inside the budget or inside the window still answers', () => {
        const { fake, guard } = rig();
        const now = fake.wallNow;
        assert.strictEqual(guard.withinWindow(now + 500, WINDOW_MS), true,
            'a 500ms future stamp (inside the 5s budget) was refused');
        assert.strictEqual(guard.withinWindow(now - 1000, WINDOW_MS), true,
            'a one-second-old stamp was refused');
        assert.strictEqual(guard.withinWindow(now - (WINDOW_MS + 1), WINDOW_MS), false,
            'a stamp past the window answered as fresh');
    });

    // ---- W5 ---------------------------------------------------------------
    // The settle window is monotonic and it is reachable through decisions
    // alone: a caller that never calls observe() still recovers, and a stamp
    // taken after the jump answers again once the clock has settled.
    pin('W5 trust returns through the decision path after the monotonic settle', () => {
        const { fake, guard } = rig({ settleMs: 5000 });
        guard.withinWindow(fake.wallNow, WINDOW_MS);      // the baseline sample
        fake.jump(-HOUR);
        assert.strictEqual(codeOf(() => guard.withinWindow(fake.wallNow, WINDOW_MS)),
            guardLib.CODE_UNTRUSTED, 'the jump was not refused');
        const afterJump = fake.wallNow;                   // a stamp from the new clock
        fake.tick(4999);
        assert.strictEqual(codeOf(() => guard.withinWindow(afterJump, WINDOW_MS)),
            guardLib.CODE_UNTRUSTED, 'trust returned before the settle window');
        fake.tick(1);
        assert.strictEqual(guard.withinWindow(afterJump, WINDOW_MS), true,
            'a post-jump stamp did not answer after the settle window');
    });

    // ---- W6 ---------------------------------------------------------------
    // A jump discovered by a decision is REPORTED like one discovered by a
    // sample: one conforming row, and the guard's record carries the size and
    // the direction. Pre-fix a decision-time jump left no row at all.
    pin('W6 a jump found by a decision raises the row and the skew record', () => {
        const { fake, guard, rows } = rig();
        const seenAt = fake.wallNow;
        guard.withinWindow(seenAt, WINDOW_MS);
        fake.jump(-HOUR);
        codeOf(() => guard.withinWindow(seenAt, WINDOW_MS));
        assert.strictEqual(rows.length, 1, 'the decision-time jump raised ' + rows.length + ' rows, want 1');
        assert.strictEqual(rows[0].code, guardLib.CODE_SKEW);
        assert.strictEqual(rows[0].detail.jump_ms, -HOUR);
        assert.strictEqual(rows[0].detail.direction, 'backward');
        const stats = guard.stats();
        assert.strictEqual(stats.jumps, 1, 'the skew record did not count the jump');
        assert.strictEqual(stats.lastJumpMs, -HOUR);
        assert.strictEqual(stats.lastDirection, 'backward');
        assert.strictEqual(stats.trusted, false);
        // And the refusal names the decision the caller asked about.
        const err = errOf(() => guard.withinWindow(seenAt, WINDOW_MS));
        assert.match(err.message, /replay-window/, 'the refusal does not name the decision');
        assert.strictEqual(err.details.decision, 'a replay-window check');
    });

    // ---- W7 ---------------------------------------------------------------
    // Waiting out the settle must not launder a replay. A stamp recorded before
    // a backward step sits in the future of the corrected clock, so the window
    // refuses it as future-dated even when the clock is trusted again.
    pin('W7 a pre-jump stamp stays unusable after the settle (no laundering)', () => {
        const { fake, guard } = rig({ settleMs: 5000 });
        const seenAt = fake.wallNow;
        guard.withinWindow(seenAt, WINDOW_MS);
        fake.jump(-HOUR);
        codeOf(() => guard.withinWindow(seenAt, WINDOW_MS));
        fake.tick(5000);                                  // the clock is trusted again
        assert.strictEqual(guard.isTrusted(), true, 'precondition: the settle window has passed');
        const code = codeOf(() => guard.withinWindow(seenAt, WINDOW_MS));
        assert.strictEqual(code, guardLib.CODE_FUTURE,
            'a pre-jump stamp answered as fresh after the settle (got ' + code + ')');
    });
} finally {
    clock.resetSource();
}

console.log('\n=== clock-window pins: ' + passed + ' passed, ' + failed + ' failed ===\n');
process.exit(failed === 0 ? 0 : 1);
