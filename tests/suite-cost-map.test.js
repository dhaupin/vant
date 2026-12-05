#!/usr/bin/env node
/**
 * The shard balancer's cost table must name real, heavy suites.
 *
 * `tests/run-all.js --shard N/T` splits the wall by LPT over `SUITE_COST_MS`.
 * The table has a documented rule — only suites at or above the default are
 * listed; everything else takes the default — so it is a deliberate SHORT
 * list. That makes two kinds of drift silent:
 *
 *   - a stale name: a suite was renamed/deleted and its cost row stayed,
 *     so the balancer weights a suite nobody runs;
 *   - a redundant row: a cost at or below the default, which changes nothing
 *     while pretending the suite is measured;
 *   - a duplicate key: the last one wins, and the earlier measurement is lost.
 *
 * A missing heavy suite cannot be proven without re-measuring the wall (a
 * 6-minute run with machine-dependent numbers), so this pin does NOT pretend
 * to: it prints the census (listed vs riding the default) instead.
 *
 *   C1  the table and the default are still in run-all.js (shape/wiring)
 *   C2  every listed name exists in tests/ (no stale rows)
 *   C3  no duplicate names
 *   C4  every listed cost is above the default (a row must do something)
 *   C5  the lookup falls back to the default (the documented rule)
 *
 * Run: node tests/suite-cost-map.test.js
 */

'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const ROOT = path.resolve(__dirname, '..');

const RUN_ALL = path.join(ROOT, 'tests', 'run-all.js');
const src = fs.readFileSync(RUN_ALL, 'utf8');

const defaultMatch = src.match(/const SUITE_COST_DEFAULT_MS\s*=\s*(\d+)/);
const tableMatch = src.match(/const SUITE_COST_MS\s*=\s*\{([\s\S]*?)\n\};/);

const entries = tableMatch
    ? [...tableMatch[1].matchAll(/'([^']+\.test\.js)'\s*:\s*(\d+)/g)].map((m) => ({ name: m[1], ms: parseInt(m[2], 10) }))
    : [];
const suites = fs.readdirSync(path.join(ROOT, 'tests')).filter((f) => f.endsWith('.test.js'));
const names = new Set(suites);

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

console.log('\nsuite-cost-map: the shard balancer\n');

test('C1: the cost table and its default are still in run-all.js', () => {
    assert(defaultMatch, 'SUITE_COST_DEFAULT_MS is missing — did the balancer move?');
    assert(tableMatch, 'SUITE_COST_MS is missing — did the balancer move?');
    assert(parseInt(defaultMatch[1], 10) > 0, 'the default must be a positive cost');
});

test('C2: every listed name is a suite that exists', () => {
    const stale = entries.filter((e) => !names.has(e.name)).map((e) => e.name);
    assert.deepStrictEqual(stale, [], 'stale cost rows (renamed or deleted suite): ' + stale.join(', '));
});

test('C3: no suite is listed twice', () => {
    const seen = new Set();
    const dupes = entries.map((e) => e.name).filter((n) => (seen.has(n) ? true : (seen.add(n), false)));
    assert.deepStrictEqual(dupes, [], 'duplicate cost rows (last one silently wins): ' + dupes.join(', '));
});

test('C4: every listed cost is above the default (a row must change the balance)', () => {
    const def = parseInt(defaultMatch[1], 10);
    const useless = entries.filter((e) => e.ms <= def).map((e) => `${e.name}:${e.ms}`);
    assert.deepStrictEqual(useless, [], 'rows at or below the default change nothing: ' + useless.join(', '));
});

test('C5: unseen suites fall back to the default (the documented rule)', () => {
    assert(/return SUITE_COST_MS\[file\] \|\| SUITE_COST_DEFAULT_MS;/.test(src),
        'suiteCost() must fall back to the default for an unlisted suite');
});

const unlisted = suites.length - entries.length;
console.log(`\n  census: ${entries.length} suites measured, ${suites.length} in the wall, ` +
    `${unlisted} riding the ${defaultMatch ? defaultMatch[1] : '?'}ms default`);
console.log(`  (a heavy suite with no row is invisible to this pin — that needs a re-measured sweep)\n`);

console.log(`  ${passed} passed, ${failed} failed\n`);
process.exit(failed > 0 ? 1 : 0);
