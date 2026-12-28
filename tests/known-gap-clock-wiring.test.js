#!/usr/bin/env node
/**
 * T1200-VANT-FTZ79 — shared clock guard timer + security:clock wiring pins.
 *
 * Closes the two clock open items without changing the healthy path:
 *   - the shared guard is sampled by a bounded, unref'd timer with idempotent
 *     start/stop;
 *   - a real wall jump (or a sampling failure) becomes one conforming
 *     security:clock row that reaches the bus and event-wiring persists it to
 *     the audit ledger (deduped/rate-limited, never unbounded);
 *   - malformed guard state and thrown sources fail closed into a typed
 *     failure row instead of escaping the timer.
 *
 * The ledger is a stub installed before lib/event-wiring loads, so the test
 * never touches the operator's real ledger. Run: node tests/known-gap-clock-wiring.test.js
 */

'use strict';

const assert = require('assert');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');

let passed = 0;
let failed = 0;
function pin(name, fn) {
    try { fn(); passed++; console.log('  \u2713 ' + name); }
    catch (e) { failed++; console.log('  \u2717 ' + name + ': ' + String((e && e.message) || e).split('\n')[0]); }
}

// ---- ledger stub, installed BEFORE the wiring loads ------------------------
const AUDIT_PATH = require.resolve(path.join(ROOT, 'lib', 'audit.js'));
const ledgerCalls = [];
require.cache[AUDIT_PATH] = {
    id: AUDIT_PATH,
    filename: AUDIT_PATH,
    loaded: true,
    exports: {
        log(name, data) { ledgerCalls.push({ name, data }); return { name, data }; }
    }
};

const se = require(path.join(ROOT, 'lib', 'security-event.js'));
const bus = require(path.join(ROOT, 'lib', 'event.js'));
const clock = require(path.join(ROOT, 'lib', 'clock.js'));
const guardLib = require(path.join(ROOT, 'lib', 'clock-guard.js'));
const wiring = require(path.join(ROOT, 'lib', 'event-wiring.js'));

const T0 = 1765000000000;
const HOUR = 3600 * 1000;
const fake = clock.fake(T0);
clock.setSource(fake);

const seenBus = [];
const onBus = (row) => seenBus.push(row);
bus.on('security:clock', onBus);

try {
    let sharedStarted = null;

    pin('W1 event wiring includes security:clock once and is idempotent', () => {
        wiring.wire();
        assert.strictEqual(wiring.isWired('security:clock'), true);
        const hits = wiring.listWired().filter((w) => w.event === 'security:clock');
        assert.strictEqual(hits.length, 1, 'security:clock was not registered exactly once');
        const before = wiring.listWired().length;
        const again = wiring.wire();
        assert.strictEqual(again.length, before, 'wire() stacked listeners');
        sharedStarted = wiring.startClockSampler();
        assert.ok(sharedStarted && sharedStarted.isRunning());
        assert.strictEqual(wiring.startClockSampler(), sharedStarted, 'startClockSampler is not idempotent');
        assert.strictEqual(guardLib.sharedSampler(), sharedStarted);
    });

    pin('W2 healthy periodic sampling is silent (no row, no bus event)', () => {
        assert.strictEqual(ledgerCalls.length, 0, 'startup wrote a row on a healthy clock');
        assert.strictEqual(seenBus.length, 0, 'startup emitted a bus event on a healthy clock');
        fake.tick(1000);
        const v = sharedStarted.sample();
        assert.strictEqual(v.ok, true);
        assert.strictEqual(v.emitted, false);
        assert.strictEqual(sharedStarted.stats().emitted, 0);
        assert.strictEqual(ledgerCalls.length, 0);
        assert.strictEqual(seenBus.length, 0);
    });

    pin('W3 a wall jump samples into one conforming security:clock row on bus + ledger', () => {
        fake.jump(-HOUR);
        const v = sharedStarted.sample();
        assert.strictEqual(v.ok, false);
        assert.strictEqual(v.emitted, true);
        assert.strictEqual(seenBus.length, 1, 'the trip was not emitted on the bus');
        assert.strictEqual(ledgerCalls.length, 1, 'event-wiring did not persist the trip');
        const call = ledgerCalls[0];
        assert.strictEqual(call.name, 'event-wiring:security:clock');
        assert.strictEqual(call.data.schema, se.SCHEMA_VERSION);
        assert.strictEqual(call.data.event, 'security:clock');
        assert.strictEqual(call.data.code, guardLib.CODE_SKEW);
        assert.strictEqual(call.data.outcome, 'denied');
        assert.strictEqual(call.data.detail.jump_ms, -HOUR);
        assert.strictEqual(call.data.detail.direction, 'backward');
        assert.strictEqual(call.data.detail.budget_ms, clock.SKEW_BUDGET_MS);
        assert.strictEqual(call.data.detail.settle_ms, guardLib.SETTLE_MS);
        assert.strictEqual(seenBus[0].schema, se.SCHEMA_VERSION, 'the bus row is not the conforming row');
        assert.strictEqual(seenBus[0].code, guardLib.CODE_SKEW);
        const projected = se.fromAuditRow({ timestamp: call.data.at, action: call.name, data: call.data });
        assert.strictEqual(projected.event, 'security:clock');
        assert.strictEqual(projected.detail.jump_ms, -HOUR);
        assert.strictEqual(guardLib.shared().isTrusted(), false, 'the shared guard stayed trusted after a jump');
    });

    pin('W4 repeated trips inside one untrusted episode are deduped', () => {
        fake.tick(1000);
        sharedStarted.sample(); // ordinary sample while still untrusted
        fake.jump(-10000);
        const v = sharedStarted.sample();
        assert.strictEqual(v.ok, false);
        assert.strictEqual(v.emitted, false);
        assert.strictEqual(v.suppressed, true);
        assert.strictEqual(seenBus.length, 1, 'a duplicate row reached the bus');
        assert.strictEqual(ledgerCalls.length, 1, 'a duplicate row reached the ledger');
        const stats = sharedStarted.stats();
        assert.strictEqual(stats.emitted, 1);
        assert.ok(stats.suppressed >= 1, 'the suppression counter did not move');
    });

    pin('W5 shared sampler stop is clean, idempotent and detaches the singleton', () => {
        assert.strictEqual(wiring.stopClockSampler(), true);
        assert.strictEqual(wiring.stopClockSampler(), false);
        assert.strictEqual(guardLib.sharedSampler(), null);
        assert.strictEqual(sharedStarted.isRunning(), false);
        assert.strictEqual(sharedStarted.stop(), false, 'stopping the sampler twice reported a second stop');
    });

    pin('W6 sampler timer is unrefed, bounded, idempotent and cleared on stop', () => {
        let tickFn = null;
        let intervalArg = null;
        let cleared = 0;
        let observations = 0;
        const timerObj = { unrefed: false, unref() { this.unrefed = true; } };
        const healthyGuard = {
            observe() {
                observations++;
                return { ok: true, trusted: true, settled: false };
            }
        };
        const sampler = guardLib.createSampler({
            guard: healthyGuard,
            intervalMs: 500,
            setInterval: (fn, ms) => { tickFn = fn; intervalArg = ms; return timerObj; },
            clearInterval: (id) => { assert.strictEqual(id, timerObj); cleared++; }
        });
        assert.strictEqual(sampler.isRunning(), false);
        assert.strictEqual(sampler.start(), sampler);
        assert.strictEqual(observations, 1, 'start() did not take an immediate baseline sample');
        assert.strictEqual(intervalArg, 500);
        assert.strictEqual(timerObj.unrefed, true, 'the sampler timer was not unrefed');
        assert.strictEqual(sampler.isRunning(), true);
        sampler.start();
        assert.strictEqual(observations, 1, 'a second start() stacked another sample/timer');
        tickFn();
        assert.strictEqual(observations, 2);
        assert.strictEqual(sampler.stop(), true);
        assert.strictEqual(cleared, 1);
        assert.strictEqual(sampler.isRunning(), false);
        assert.strictEqual(sampler.stop(), false);
        assert.strictEqual(cleared, 1, 'a second stop() cleared the timer twice');

        assert.strictEqual(guardLib.createSampler({ guard: healthyGuard, intervalMs: 999999 }).stats().intervalMs,
            guardLib.MAX_SAMPLE_INTERVAL_MS);
        assert.strictEqual(guardLib.createSampler({ guard: healthyGuard, intervalMs: -5 }).stats().intervalMs,
            guardLib.SAMPLE_INTERVAL_MS);
        assert.strictEqual(guardLib.createSampler({ guard: healthyGuard, intervalMs: 0 }).stats().intervalMs,
            guardLib.SAMPLE_INTERVAL_MS);
    });

    pin('W7 the monotonic rate limit bounds rapid separate untrusted episodes', () => {
        const rf = clock.fake(T0);
        clock.setSource(rf);
        try {
            const rguard = guardLib.createGuard({ budgetMs: 100, settleMs: 1000 });
            const rows = [];
            const sampler = guardLib.createSampler({ guard: rguard, dedupeMs: 60000, emit: (r) => rows.push(r) });
            sampler.sample();
            rf.jump(-1000);
            assert.strictEqual(sampler.sample().emitted, true);
            assert.strictEqual(rows.length, 1);
            rf.tick(1000);
            sampler.sample(); // settles trusted again
            rf.jump(1000);
            assert.strictEqual(sampler.sample().emitted, false, 'a second episode inside dedupe emitted again');
            assert.strictEqual(rows.length, 1);
            rf.tick(1000);
            sampler.sample(); // settled again
            rf.tick(60000);
            sampler.sample();
            rf.jump(-1000);
            assert.strictEqual(sampler.sample().emitted, true, 'the rate window never reopened');
            assert.strictEqual(rows.length, 2);
        } finally {
            clock.setSource(fake);
        }
    });

    pin('W8 sampling failures and malformed guard state fail closed into one row', () => {
        let mode = 'throw';
        const rows = [];
        const weird = {
            observe() {
                if (mode === 'throw') throw new Error('clock source bad');
                if (mode === 'malformed') return { ok: 'yes' };
                if (mode === 'badrow') return { ok: false, trusted: false, row: { schema: se.SCHEMA_VERSION, event: 'security:clock' } };
                return { ok: true, trusted: true, settled: false };
            }
        };
        const sampler = guardLib.createSampler({ guard: weird, dedupeMs: 0, emit: (r) => rows.push(r) });

        let v = sampler.sample();
        assert.strictEqual(v.failed, true);
        assert.strictEqual(v.emitted, true);
        assert.strictEqual(rows.length, 1);
        assert.strictEqual(rows[0].schema, se.SCHEMA_VERSION);
        assert.strictEqual(rows[0].event, 'security:clock');
        assert.strictEqual(rows[0].code, guardLib.CODE_SAMPLE_FAILED);
        assert.strictEqual(rows[0].outcome, 'failed');
        assert.match(rows[0].detail.reason, /clock source bad/);
        assert.ok(se.fromJSONL(se.toJSONL(rows[0])).code === guardLib.CODE_SAMPLE_FAILED);

        v = sampler.sample();
        assert.strictEqual(v.failed, true);
        assert.strictEqual(v.emitted, false, 'a persistent failure wrote a row on every tick');
        assert.strictEqual(rows.length, 1);

        mode = 'healthy';
        assert.strictEqual(sampler.sample().ok, true);

        mode = 'malformed';
        v = sampler.sample();
        assert.strictEqual(v.failed, true);
        assert.strictEqual(v.emitted, true);
        assert.strictEqual(rows.length, 2);
        assert.strictEqual(rows[1].code, guardLib.CODE_SAMPLE_FAILED);
        assert.match(rows[1].detail.reason, /malformed clock guard verdict/);

        mode = 'healthy';
        sampler.sample();

        mode = 'badrow';
        v = sampler.sample();
        assert.strictEqual(v.failed, true);
        assert.strictEqual(v.emitted, true);
        assert.match(rows[2].detail.reason, /malformed clock guard row/);
        assert.strictEqual(rows.length, 3);
    });

    pin('W9 a guard trip without a prebuilt row still produces a valid row', () => {
        const rows = [];
        const tripGuard = {
            observe() {
                return { ok: false, trusted: false, settled: false, jumpMs: -2500, direction: 'backward' };
            }
        };
        const sampler = guardLib.createSampler({ guard: tripGuard, emit: (r) => rows.push(r) });
        const v = sampler.sample();
        assert.strictEqual(v.emitted, true);
        assert.strictEqual(rows.length, 1);
        assert.strictEqual(rows[0].code, guardLib.CODE_SKEW);
        assert.strictEqual(rows[0].detail.jump_ms, -2500);
        assert.strictEqual(rows[0].detail.direction, 'backward');
        assert.strictEqual(se.fromJSONL(se.toJSONL(rows[0])).event, 'security:clock');
    });
} finally {
    bus.off('security:clock', onBus);
    wiring.stopClockSampler();
    clock.resetSource();
}

console.log('\n=== clock wiring pins: ' + passed + ' passed, ' + failed + ' failed ===\n');
process.exit(failed === 0 ? 0 : 1);
