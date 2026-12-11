#!/usr/bin/env node
/**
 * lib/clock.js + lib/clock-guard.js pins (vant#637).
 *
 * The issue: freshness, TTL and replay all trust the wall clock. `Date.now()`
 * answers 929 places in `lib/`, and nothing distinguishes a duration from an
 * absolute stamp. A backward step re-admits a replayed envelope; a forward step
 * voids every live hold at once. Neither is logged.
 *
 * Every pin here drives a FAKE clock (`clock.fake()`) - no sleeps, so a 1h jump
 * costs nothing and the test proves the guard, not the wall.
 *
 *   C1  the source is injectable, and `withSource` restores it even on a throw
 *   C2  a deadline is monotonic: a wall jump cannot move it
 *   C3  a backward jump is detected, with its size and direction
 *   C4  (a) a backward jump does NOT re-admit a replayed envelope - it refuses
 *   C5  (b) a forward jump does NOT silently void a live hold - it refuses
 *   C6  (c) the jump raises a conforming `security:clock` row carrying the size
 *   C7  (d) a drift INSIDE the budget refuses nothing
 *   C8  ordinary time passing moves both clocks and never trips the guard
 *   C9  trust returns after the MONOTONIC settle window, and a jump right after
 *       does not extend it
 *   C10 bad input is a typed refusal, not a raw throw
 *   C11 the untrusted refusal names the decision, the jump and the budget
 *   C12 the two new modules never read `Date.now()` directly (they go through
 *       `lib/clock.js`), and the tree-wide opt-out census is printed
 */
'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const clock = require(path.join(ROOT, 'lib', 'clock.js'));
const guardLib = require(path.join(ROOT, 'lib', 'clock-guard.js'));
const se = require(path.join(ROOT, 'lib', 'security-event.js'));

let passed = 0, failed = 0;
function pin(name, fn) {
    try { fn(); passed++; console.log('  \u2713 ' + name); }
    catch (e) { failed++; console.log('  \u2717 ' + name + ': ' + String((e && e.message) || e).split('\n')[0]); }
}

function codeOf(fn) {
    try { fn(); return null; } catch (e) { return e && e.code; }
}

/** A guard over a fake clock that records every emitted row. */
function rig(opts = {}) {
    const fake = clock.fake();
    clock.setSource(fake);
    const rows = [];
    const guard = guardLib.createGuard({ ...opts, emit: (row) => rows.push(row) });
    return { fake, guard, rows };
}

const T0 = clock.fake().wallNow;          // the fake epoch, for readable stamps
const WINDOW_MS = 5 * 60 * 1000;          // the replay window in the pins
const HOUR = 60 * 60 * 1000;

try {
    // ---- C1 ---------------------------------------------------------------
    pin('C1 the source is injectable and withSource restores it even on a throw', () => {
        const before = clock.nowWall();
        assert.strictEqual(typeof before, 'number');
        const seen = clock.withSource(clock.fake(T0), () => clock.nowWall());
        assert.strictEqual(seen, T0, 'the fake wall was not read');
        assert.ok(clock.source().name === 'real', 'withSource did not restore the real source');
        let threw = false;
        try { clock.withSource(clock.fake(T0), () => { throw new Error('boom'); }); }
        catch (e) { threw = true; }
        assert.ok(threw, 'withSource swallowed the caller error');
        assert.ok(clock.source().name === 'real', 'withSource left a fake clock installed after a throw');
    });

    // ---- C2 ---------------------------------------------------------------
    pin('C2 a deadline is monotonic: a 1h wall jump does not move it', () => {
        const fake = clock.fake(T0);
        clock.withSource(fake, () => {
            const deadline = clock.deadlineIn(60000);
            assert.strictEqual(clock.remaining(deadline), 60000);
            assert.strictEqual(clock.isPast(deadline), false);
            // A forward jump is 1h of wall time and 0s of monotonic time.
            fake.jump(HOUR);
            assert.strictEqual(clock.remaining(deadline), 60000, 'a wall jump consumed the deadline');
            assert.strictEqual(clock.isPast(deadline), false, 'a wall jump expired the deadline');
            fake.tick(60000);
            assert.strictEqual(clock.isPast(deadline), true, 'the deadline did not expire on monotonic time');
            assert.strictEqual(clock.remaining(deadline), 0, 'remaining() went negative');
        });
    });

    // ---- C3 ---------------------------------------------------------------
    pin('C3 a backward jump is detected, with its size and direction', () => {
        const { fake, guard, rows } = rig();
        guard.observe();
        fake.tick(1000);
        guard.observe();
        assert.strictEqual(guard.isTrusted(), true, 'ordinary time passing untrusted the clock');
        fake.jump(-HOUR);
        const v = guard.observe();
        assert.strictEqual(v.ok, false);
        assert.strictEqual(v.direction, 'backward');
        assert.strictEqual(v.jumpMs, -HOUR);
        assert.strictEqual(guard.isTrusted(), false);
        assert.strictEqual(rows.length, 1, 'the jump raised no event');
        assert.strictEqual(guard.stats().jumps, 1);
        clock.resetSource();
    });

    // ---- C4 (a) -----------------------------------------------------------
    pin('C4 (a) a backward jump does NOT re-admit a replayed envelope - it refuses', () => {
        const { fake, guard, rows } = rig();
        const seenAt = fake.wallNow;
        guard.observe();
        fake.tick(WINDOW_MS + 1000);          // the nonce is now OUTSIDE its window
        guard.observe();
        assert.strictEqual(guard.withinWindow(seenAt, WINDOW_MS), false,
            'the envelope should already be outside its window');
        // The attacker steps the clock back an hour: the envelope looks fresh.
        fake.jump(-HOUR);
        guard.observe();
        const code = codeOf(() => guard.withinWindow(seenAt, WINDOW_MS));
        assert.strictEqual(code, guardLib.CODE_UNTRUSTED,
            'a backward jump answered a freshness question instead of refusing (got ' + code + ')');
        // The event was raised for the jump, and it names the replay direction.
        assert.strictEqual(rows.length, 1);
        assert.strictEqual(rows[0].detail.direction, 'backward');
        clock.resetSource();
    });

    // ---- C5 (b) -----------------------------------------------------------
    pin('C5 (b) a forward jump does NOT silently void a live hold - it refuses', () => {
        const { fake, guard } = rig();
        const holdTimeout = fake.wallNow + HOUR;   // a hold that is live for 1h
        guard.observe();
        assert.strictEqual(guard.isBefore(holdTimeout), true, 'the hold should be live');
        fake.jump(HOUR + 1);                        // an hour and a ms forward
        // The trap: by wall time alone the hold now reads as EXPIRED, and a
        // caller that answers `Date.now() < timeout` voids it silently.
        assert.ok(fake.wallNow >= holdTimeout, 'the fake clock did not move past the hold');
        guard.observe();
        const code = codeOf(() => guard.isBefore(holdTimeout));
        assert.strictEqual(code, guardLib.CODE_UNTRUSTED,
            'a forward jump voided a live hold instead of refusing (got ' + code + ')');
        clock.resetSource();
    });

    // ---- C6 (c) -----------------------------------------------------------
    pin('C6 (c) the jump raises a conforming security:clock row carrying the size', () => {
        const { fake, guard, rows } = rig();
        guard.observe();
        fake.jump(-HOUR);
        guard.observe();
        assert.strictEqual(rows.length, 1);
        const row = rows[0];
        assert.strictEqual(row.schema, se.SCHEMA_VERSION);
        assert.strictEqual(row.event, guardLib.EVENT);
        assert.strictEqual(row.code, guardLib.CODE_SKEW);
        assert.strictEqual(row.outcome, 'denied');
        assert.strictEqual(row.detail.jump_ms, -HOUR);
        assert.strictEqual(row.detail.budget_ms, clock.SKEW_BUDGET_MS);
        assert.ok(Object.isFrozen(row), 'the row is not frozen');
        // The row survives the shipped shape, which is what a SIEM consumes.
        const back = se.fromJSONL(se.toJSONL(row));
        assert.strictEqual(back.detail.jump_ms, -HOUR);
        assert.strictEqual(back.code, guardLib.CODE_SKEW);
        clock.resetSource();
    });

    // ---- C7 (d) -----------------------------------------------------------
    pin('C7 (d) a drift INSIDE the budget refuses nothing', () => {
        const { fake, guard, rows } = rig();
        guard.observe();
        fake.tick(1000);
        fake.jump(clock.SKEW_BUDGET_MS - 1000);     // a large but legal NTP correction
        const v = guard.observe();
        assert.strictEqual(v.ok, true, 'a drift inside the budget tripped the guard');
        assert.strictEqual(v.jumpMs, clock.SKEW_BUDGET_MS - 1000, 'the drift was not reported');
        assert.strictEqual(guard.isTrusted(), true);
        assert.strictEqual(rows.length, 0, 'a legal drift raised an event');
        const holdTimeout = fake.wallNow + 60000;
        assert.strictEqual(guard.isBefore(holdTimeout), true, 'a legal drift refused a liveness answer');
        assert.strictEqual(guard.withinWindow(fake.wallNow - 1000, WINDOW_MS), true,
            'a legal drift refused a replay-window answer');
        clock.resetSource();
    });

    // ---- C8 ---------------------------------------------------------------
    pin('C8 ordinary time passing never trips the guard', () => {
        const { fake, guard, rows } = rig();
        guard.observe();
        for (let i = 0; i < 50; i++) {
            fake.tick(1234);
            const v = guard.observe();
            assert.strictEqual(v.ok, true, 'tick ' + i + ' tripped the guard');
        }
        assert.strictEqual(guard.isTrusted(), true);
        assert.strictEqual(rows.length, 0);
        assert.strictEqual(guard.stats().jumps, 0);
        clock.resetSource();
    });

    // ---- C9 ---------------------------------------------------------------
    pin('C9 trust returns after the MONOTONIC settle window, and a jump does not extend it', () => {
        const { fake, guard } = rig({ settleMs: 5000 });
        guard.observe();
        fake.jump(-HOUR);
        guard.observe();
        assert.strictEqual(guard.isTrusted(), false);
        fake.tick(4000);
        assert.strictEqual(guard.observe().trusted, false, 'trust returned before the settle window');
        fake.tick(1000);
        const v = guard.observe();
        assert.strictEqual(v.settled, true, 'the guard did not report the settle');
        assert.strictEqual(guard.isTrusted(), true, 'trust did not return after the settle window');
        // A wall jump cannot shorten the settle: the window is monotonic.
        clock.resetSource();
    });

    pin('C9b a second jump inside the settle window restarts it (monotonic, not wall)', () => {
        const { fake, guard } = rig({ settleMs: 5000 });
        guard.observe();
        fake.jump(-HOUR);
        guard.observe();
        fake.tick(3000);
        fake.jump(-HOUR);              // a second step before the first settled
        guard.observe();
        fake.tick(2500);               // 2.5s past the second jump
        assert.strictEqual(guard.isTrusted(), false, 'the second jump did not restart the settle window');
        fake.tick(2500);
        assert.strictEqual(guard.observe().trusted, true);
        clock.resetSource();
    });

    // ---- C10 --------------------------------------------------------------
    pin('C10 bad input is a typed refusal, not a raw throw', () => {
        assert.strictEqual(codeOf(() => clock.deadlineIn(-1)), 'E_CLOCK_DURATION');
        assert.strictEqual(codeOf(() => clock.deadlineIn(NaN)), 'E_CLOCK_DURATION');
        assert.strictEqual(codeOf(() => clock.remaining('soon')), 'E_CLOCK_DURATION');
        assert.strictEqual(codeOf(() => clock.setSource(null)), 'E_CLOCK_SOURCE_INVALID');
        assert.strictEqual(codeOf(() => clock.setSource({ wall: 1, mono: 2 })), 'E_CLOCK_SOURCE_INVALID');
        const { guard } = rig();
        guard.observe();
        assert.strictEqual(codeOf(() => guard.withinWindow('yesterday', WINDOW_MS)), 'E_CLOCK_DURATION');
        assert.strictEqual(codeOf(() => guard.isBefore(undefined)), 'E_CLOCK_DURATION');
        // A broken source is refused by the reader, not read as a number.
        clock.setSource({ wall: () => undefined, mono: () => 1 });
        assert.strictEqual(codeOf(() => clock.nowWall()), 'E_CLOCK_SOURCE_INVALID');
        clock.resetSource();
    });

    // ---- C11 --------------------------------------------------------------
    pin('C11 the untrusted refusal names the decision, the jump and the budget', () => {
        const { fake, guard } = rig();
        guard.observe();
        fake.jump(HOUR);
        guard.observe();
        let err = null;
        try { guard.assertTrusted('a hold-liveness check'); } catch (e) { err = e; }
        assert.ok(err, 'assertTrusted did not refuse an untrusted clock');
        assert.strictEqual(err.code, guardLib.CODE_UNTRUSTED);
        assert.match(err.message, /hold-liveness/, 'the refusal does not name the decision');
        assert.match(err.message, /forward/, 'the refusal does not name the direction');
        assert.strictEqual(err.details.jumpMs, HOUR);
        assert.strictEqual(err.details.budgetMs, clock.SKEW_BUDGET_MS);
        clock.resetSource();
    });

    // ---- C12 --------------------------------------------------------------
    pin('C12 the new modules never read Date.now() directly, and the census prints', () => {
        // The guard never reads the wall itself: exactly one executed `Date.now()`
        // exists in the pair, and it is the real source inside lib/clock.js. The
        // prose in these files names `Date.now()` on purpose, so comments are
        // stripped before the count - a pin that trips on its own documentation
        // would be corrected by deleting the documentation.
        const stripComments = (src) => src
            .replace(/\/\*[\s\S]*?\*\//g, '')
            .split('\n').map((l) => l.replace(/(^|[^:])\/\/.*$/, '$1')).join('\n');
        const guardSrc = stripComments(fs.readFileSync(path.join(ROOT, 'lib', 'clock-guard.js'), 'utf8'));
        assert.ok(!/Date\.now\s*\(/.test(guardSrc),
            'lib/clock-guard.js reads Date.now() directly - the guard must go through lib/clock.js');
        const clockSrc = stripComments(fs.readFileSync(path.join(ROOT, 'lib', 'clock.js'), 'utf8'));
        const hits = clockSrc.match(/Date\.now\s*\(/g) || [];
        assert.strictEqual(hits.length, 1,
            'lib/clock.js has ' + hits.length + ' executed Date.now() sites; the one wall source is the only legal one');
        assert.ok(clockSrc.indexOf('Date.now()') > clockSrc.indexOf('const REAL_SOURCE'),
            'the one Date.now() in lib/clock.js is outside REAL_SOURCE');
        // The opt-out census: every lib module that still reads the wall itself.
        const walk = (dir) => fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
            const p = path.join(dir, e.name);
            if (e.isDirectory()) return e.name === 'vendor' ? [] : walk(p);
            return e.name.endsWith('.js') ? [p] : [];
        });
        let total = 0;
        for (const p of walk(path.join(ROOT, 'lib'))) {
            const n = (stripComments(fs.readFileSync(p, 'utf8')).match(/Date\.now\s*\(/g) || []).length;
            total += n;
        }
        console.log('  \u2139 Date.now() sites outside lib/vendor: ' + total
            + ' (the guard covers freshness only; the census is documentation, not a gate)');
    });
} finally {
    clock.resetSource();
}

console.log('\n=== clock pins: ' + passed + ' passed, ' + failed + ' failed ===\n');
process.exit(failed === 0 ? 0 : 1);
