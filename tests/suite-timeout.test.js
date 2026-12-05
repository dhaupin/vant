#!/usr/bin/env node
/**
 * The wall's per-suite guard must scale with the suite's measured cost.
 *
 * `forum-decisions-persistence` is bound by fsync, not CPU: 28s on the 4-vCPU
 * baseline, 196s on a filesystem answering fsync in ~150ms, with all 12 pins
 * passing either way. A flat 120s guard therefore reported a healthy suite as
 * TIMEOUT (exit 2) and CI went red on `sweep (2)`.
 *
 *   T1  an unlisted (default-cost) suite keeps the full base guard
 *   T2  a suite under the base guard stays at the base guard
 *   T3  a measured-heavy suite gets GUARD_MULTIPLE x its cost
 *   T4  the guard is clamped: an absurd cost does not buy an unbounded wait
 *   T5  the guard never decreases as the cost grows
 *   T6  run-all wires it: the child's timeout comes from timeoutFor(suiteCost())
 *   T7  the cost table's heaviest row is above the base guard's quarter (so a
 *       suite that needs the derivation cannot hide behind a 2s default)
 *   T9  every cost row names a file that exists, with a positive integer, and
 *       no row is duplicated (an object literal keeps the last silently)
 *
 * The table is a MEASUREMENT, so T9 deliberately grades only its plumbing.
 * An "every suite has a row" pin would have to invent a number for each of the
 * ~300 unlisted suites; a suite's own runtime cannot be asserted from source.
 * What can be asserted is that a row still describes the repo (a rename must
 * not leave a dead load) and that its number is one suiteCost() will use —
 * `0` falls through `||` to the 2s default, so a zero row means nothing.
 *
 * Measured 2026-12-04 (3 runs, max, this sandbox) for the suites this lane
 * touched: health-verdict 2027ms, world-reconnect 2960ms, qc-reanchor 119ms,
 * brain-resolver-env 417ms, release-workflow 33ms. None reaches the 30000ms
 * point where 4x would pass the 120s base guard, so none takes a row: the base
 * guard is already ~40x their cost, and the 2s default is accurate enough for
 * shard load (LPT assigns within a second of their real weight).
 *
 * Run: node tests/suite-timeout.test.js
 */

'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const ROOT = path.resolve(__dirname, '..');
const { PER_SUITE_TIMEOUT_MS, HEAVY_SUITE_TIMEOUT_MS, GUARD_MULTIPLE, timeoutFor } = require('./_suite-timeout');

const src = fs.readFileSync(path.join(ROOT, 'tests', 'run-all.js'), 'utf8');
const tableMatch = src.match(/const SUITE_COST_MS\s*=\s*\{([\s\S]*?)\n\};/);
const entries = tableMatch
    ? [...tableMatch[1].matchAll(/'([^']+\.test\.js)'\s*:\s*(\d+)/g)].map((m) => ({ name: m[1], ms: parseInt(m[2], 10) }))
    : [];

let passed = 0;
let failed = 0;
function test(name, fn) {
    try {
        fn();
        passed++;
        console.log('  ✓ ' + name);
    } catch (e) {
        failed++;
        console.log('  ✗ ' + name + ': ' + e.message);
    }
}

console.log('\nsuite-timeout: the wall\'s guard scales with measured cost\n');

test('T1: an unlisted suite keeps the base guard', () => {
    assert.strictEqual(timeoutFor(0), PER_SUITE_TIMEOUT_MS);
    assert.strictEqual(timeoutFor(undefined), PER_SUITE_TIMEOUT_MS);
    assert.strictEqual(timeoutFor(NaN), PER_SUITE_TIMEOUT_MS);
});

test('T2: a suite under the base guard stays at the base guard', () => {
    assert.strictEqual(timeoutFor(2000), PER_SUITE_TIMEOUT_MS);
    // 4 x 20000 = 80s is still below 120s, so the base guard wins.
    assert.strictEqual(timeoutFor(20000), PER_SUITE_TIMEOUT_MS);
});

test('T3: a measured-heavy suite gets GUARD_MULTIPLE x its cost', () => {
    // forum-decisions-persistence's re-measured cost.
    assert.strictEqual(timeoutFor(40000), 160000);
    assert.strictEqual(timeoutFor(50000), 200000);
    assert.strictEqual(timeoutFor(60000), HEAVY_SUITE_TIMEOUT_MS);
});

test('T4: the guard is clamped, never unbounded', () => {
    assert.strictEqual(timeoutFor(3600000), HEAVY_SUITE_TIMEOUT_MS);
    assert.ok(HEAVY_SUITE_TIMEOUT_MS > PER_SUITE_TIMEOUT_MS, 'the heavy ceiling must exceed the base guard');
    assert.ok(GUARD_MULTIPLE >= 2, 'a guard below 2x the measurement cannot distinguish slow from stuck');
});

test('T5: the guard never decreases as cost grows', () => {
    let prev = 0;
    for (const cost of [0, 1000, 2000, 20000, 30000, 60000, 120000, 600000]) {
        const t = timeoutFor(cost);
        assert.ok(t >= prev, `guard fell from ${prev} to ${t} at cost ${cost}`);
        prev = t;
    }
});

test('T6: run-all derives the child timeout from the cost table', () => {
    assert(/require\('\.\/_suite-timeout'\)/.test(src), 'run-all must import the guard helper');
    assert(/timeout:\s*timeoutFor\(suiteCost\((suite|file)\)\)/.test(src),
        'the child spawn must use timeoutFor(suiteCost(suite)) — a flat constant is the bug this pin exists for');
});

test('T7: the heaviest measured suite is above a quarter of the base guard', () => {
    assert.ok(entries.length > 0, 'the cost table is empty — did it move?');
    const heaviest = entries.reduce((a, b) => (b.ms > a.ms ? b : a));
    assert.ok(heaviest.ms * GUARD_MULTIPLE > PER_SUITE_TIMEOUT_MS,
        `${heaviest.name} at ${heaviest.ms}ms would still ride the base guard; a disk-bound suite must be named`);
});

test('T8: a fire names its suite as a check annotation, not only in the log', () => {
    assert(/::error title=/.test(src), 'a red shard must annotate the failing suite (the log needs credentials)');
    assert(/GITHUB_STEP_SUMMARY/.test(src), 'the job summary should carry the same fire table');
});

test('T9: every cost row names a real suite, a positive number, and only once', () => {
    assert.ok(entries.length > 0, 'the cost table moved or changed shape - this pin reads it, not the source of truth');
    for (const { name, ms } of entries) {
        assert.ok(fs.existsSync(path.join(ROOT, 'tests', name)),
            `${name} has a cost row but is not on disk - a rename left a dead load in the table`);
        assert.ok(Number.isInteger(ms) && ms > 0,
            `${name} costs ${ms}ms - suiteCost() falls through \`||\` on 0/false, so that row silently means the 2s default`);
    }
    const names = entries.map((e) => e.name);
    assert.strictEqual(new Set(names).size, names.length,
        'duplicate cost rows: an object literal keeps only the last, so the table that runs is not the table you read');
});

console.log(`\n  ${passed} passed, ${failed} failed\n`);
process.exit(failed > 0 ? 1 : 0);
