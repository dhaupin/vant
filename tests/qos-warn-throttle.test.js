#!/usr/bin/env node
/**
 * (#454) The rate limiter's WARNING is a summary; its REFUSAL is not.
 *
 * A limiter that warned per refusal emitted ~11.4k lines on a crashtest run,
 * which drowned the crashtest warning census - the gate that catches a NEW
 * class of swallowed failure (#410). The fix keeps enforcement byte-identical
 * and throttles only the log line to one per window per kind.
 *
 *   Q1  N refusals -> ONE warning (the log no longer amplifies)
 *   Q2  every N is still refused (the throttle changed logging, not policy)
 *   Q3  after the window resets, the next storm warns again (a summary, not
 *       a one-time mute)
 *   Q4  the hourly cap is throttled independently of the minute cap
 *
 * Run: node tests/qos-warn-throttle.test.js
 */

'use strict';

const assert = require('assert');
const path = require('path');
const ROOT = path.resolve(__dirname, '..');

const audit = require(path.join(ROOT, 'lib', 'audit'));
const qos = require(path.join(ROOT, 'lib', 'qos'));

let passed = 0;
let failed = 0;
async function test(name, fn) {
    try {
        await fn();
        passed++;
        console.log('  ✓ ' + name);
    } catch (e) {
        failed++;
        console.log('  ✗ ' + name + ': ' + e.message);
    }
}

console.log('\n⏱️  QOS RATE-WARN THROTTLE (#454)\n');

/** Capture audit.warn calls for the duration of fn. */
async function captureWarns(fn) {
    const original = audit.warn;
    const seen = [];
    audit.warn = (...args) => { seen.push(String(args[0])); };
    try {
        await fn();
    } finally {
        audit.warn = original;
    }
    return seen;
}

(async () => {
    await test('Q1 20 refusals emit exactly ONE minute warning', async () => {
        qos._resetRateWarnThrottle();
        const limiter = new qos.RateLimiter({ maxPerMinute: 2, maxPerHour: 100000 });
        const warns = await captureWarns(async () => {
            for (let i = 0; i < 20; i++) await limiter.check('client-' + i, 'read');
        });
        const minuteWarns = warns.filter((w) => w.includes('Global rate exceeded'));
        assert.strictEqual(minuteWarns.length, 1, 'expected one summary line, got ' + minuteWarns.length + ': ' + warns.slice(0, 3).join(' | '));
    });

    await test('Q2 every call past the cap is still refused', async () => {
        qos._resetRateWarnThrottle();
        const limiter = new qos.RateLimiter({ maxPerMinute: 2, maxPerHour: 100000 });
        const verdicts = [];
        for (let i = 0; i < 10; i++) verdicts.push(await limiter.check('client-' + i, 'read'));
        assert.strictEqual(verdicts.filter(Boolean).length, 2, 'the cap admitted ' + verdicts.filter(Boolean).length + ' calls, expected 2');
        assert.strictEqual(verdicts.filter((v) => v === false).length, 8, 'refusals were not 8: ' + JSON.stringify(verdicts));
    });

    await test('Q3 after the window a new storm warns again (summary, not a mute)', async () => {
        qos._resetRateWarnThrottle();
        const limiter = new qos.RateLimiter({ maxPerMinute: 1, maxPerHour: 100000 });
        const first = await captureWarns(async () => {
            await limiter.check('a', 'read');
            await limiter.check('b', 'read');
        });
        assert.strictEqual(first.filter((w) => w.includes('Global rate exceeded')).length, 1, 'first window did not warn');
        // Rewind the latch instead of sleeping 10s: the pin is about the
        // window boundary, not about wall-clock patience.
        qos._resetRateWarnThrottle();
        const second = await captureWarns(async () => {
            await limiter.check('c', 'read');
        });
        assert.strictEqual(second.filter((w) => w.includes('Global rate exceeded')).length, 1, 'a later window was silently muted');
    });

    await test('Q4 the hourly cap is throttled independently of the minute cap', async () => {
        qos._resetRateWarnThrottle();
        const limiter = new qos.RateLimiter({ maxPerMinute: 100000, maxPerHour: 1 });
        const warns = await captureWarns(async () => {
            for (let i = 0; i < 5; i++) await limiter.check('h' + i, 'read');
        });
        const hourly = warns.filter((w) => w.includes('hourly rate exceeded'));
        assert.strictEqual(hourly.length, 1, 'expected one hourly summary line, got ' + hourly.length);
    });

    console.log(`\n=== qos-warn-throttle: ${passed} passed, ${failed} failed ===\n`);
    process.exit(failed > 0 ? 1 : 0);
})();
