#!/usr/bin/env node
/**
 * Smoke-watchdog budget sizing pins.
 *
 * tests/ci.js runs every bin/ smoke test under a watchdog: a binary still alive
 * at the deadline passes only if it is a known server, otherwise the harness
 * calls it hung. The default budget is 5s, and `bin/qc.js` - a battery of nine
 * checks, each a FRESH process - measured 4.3s on an idle machine. That is 87%
 * of the budget before any CI load, so `smoke:qc` failed on a shard runner
 * ("hung past 5000ms watchdog") while every other smoke binary finished under
 * 500ms.
 *
 * The law this pins: a per-binary budget must be sized with real headroom over
 * the binary's measured cost (3x here), not left at the default because nobody
 * looked. A hang is infinite, so a generous budget still catches one.
 *
 * Run: node tests/ci-bin-budget.test.js
 */

'use strict';

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const HEADROOM = 3;

const results = { passed: 0, failed: 0 };
function test(name, fn) {
    try {
        const r = fn();
        if (r === true || (r && r.success)) { results.passed++; console.log(`  ✓ ${name}`); }
        else { results.failed++; console.log(`  ✗ ${name}: ${(r && r.error) || 'assertion failed'}`); }
    } catch (e) { results.failed++; console.log(`  ✗ ${name}: ${e.message}`); }
}

function budgets() {
    const src = fs.readFileSync(path.join(ROOT, 'tests', 'ci.js'), 'utf8');
    const map = /const BIN_BUDGETS = \{([^}]*)\}/.exec(src);
    const def = /testTimeout:\s*(\d+)/.exec(src);
    if (!map || !def) throw new Error('could not read BIN_BUDGETS/testTimeout from tests/ci.js');
    const entries = {};
    for (const m of map[1].matchAll(/'?([\w-]+)'?\s*:\s*(\d+)/g)) entries[m[1]] = Number(m[2]);
    return { entries, fallback: Number(def[1]) };
}

function measure(bin) {
    const start = process.hrtime.bigint();
    spawnSync(process.execPath, [path.join(ROOT, 'bin', bin)], { input: '', stdio: ['ignore', 'ignore', 'ignore'], timeout: 120000 });
    return Number(process.hrtime.bigint() - start) / 1e6;
}

console.log('\n⏱  SMOKE-WATCHDOG BUDGET PINS\n');

test('the qc battery has a budget with headroom over its measured cost', () => {
    const { entries, fallback } = budgets();
    const budget = entries.qc || fallback;
    const measured = measure('qc.js');
    const need = Math.ceil(measured * HEADROOM);
    return budget >= need
        ? { success: true }
        : { success: false, error: `qc measures ${measured.toFixed(0)}ms, so ${HEADROOM}x headroom needs ${need}ms but the watchdog gives ${budget}ms` };
});

test('the default budget still covers a fast binary (no blanket inflation)', () => {
    const { entries, fallback } = budgets();
    const budget = entries.memory || fallback;
    const measured = measure('memory.js');
    return measured * HEADROOM <= budget
        ? { success: true }
        : { success: false, error: `memory.js measures ${measured.toFixed(0)}ms against a ${budget}ms budget` };
});

test('the budget map stays small and named (no wildcard escape hatch)', () => {
    const { entries } = budgets();
    const names = Object.keys(entries);
    if (names.length > 8) return { success: false, error: `BIN_BUDGETS grew to ${names.length} entries - a default that fits every binary is the point` };
    return names.every((n) => /^[\w-]+$/.test(n)) ? { success: true } : { success: false, error: `unexpected key in BIN_BUDGETS: ${names.join(',')}` };
});

console.log('\n--- RESULTS ---');
console.log(`  Passed:  ${results.passed}`);
console.log(`  Failed:  ${results.failed}`);
console.log(`  Total:   ${results.passed + results.failed}\n`);
process.exit(results.failed > 0 ? 1 : 0);
