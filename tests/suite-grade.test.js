#!/usr/bin/env node
/**
 * The wall's self-report backstop can actually read a suite (gate quality).
 *
 * `tests/run-all.js` grades by exit code first. For a suite that fails a pin,
 * logs it and still exits 0, the only evidence is the suite's own summary —
 * so the parser has to understand the summary the repo writes.
 *
 *   G1  the dominant shape `N passed, N failed` is read (300 of 316 suites)
 *   G2  the legacy `Failed: N` / `Passed: N` shape still is (1 suite)
 *   G3  max-over-lines: a nested `0 passed, 0 failed` group cannot hide or
 *       invent a total
 *   G4  a zero-test run is classified EMPTY (an empty pin is not a pass)
 *   G5  a healthy summary is not empty and not failed
 *   G6  the wiring: run-all requires this helper and asks it both questions
 *       (a shape pin, so the extraction cannot silently orphan)
 *   G7  a ONE-LINE labelled summary (`Passed: 20  Failed: 0`) is clean — the
 *       loose "N failed" form must never read the PASSED count (this exact
 *       false positive turned four green suites into shard failures)
 *   G8  a labelled line with a real failure is still caught
 *
 * Run: node tests/suite-grade.test.js
 */

'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const ROOT = path.resolve(__dirname, '..');
const { parseSelfReport } = require('./_suite-grade');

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

console.log('\nsuite-grade: the self-report backstop\n');

test('G1: reads the dominant `N passed, N failed` summary', () => {
    const g = parseSelfReport('=== wall: 12 passed, 3 failed ===');
    assert.strictEqual(g.passed, 12);
    assert.strictEqual(g.failed, 3);
    assert.strictEqual(g.empty, false);
});

test('G2: still reads `Passed: N` / `Failed: N`', () => {
    const g = parseSelfReport('--- RESULTS ---\n  Passed:  4\n  Failed:  0\n  Total:   4');
    assert.deepStrictEqual([g.passed, g.failed, g.total], [4, 0, 4]);
    const bad = parseSelfReport('  Passed: 0\n  Failed: 1');
    assert.strictEqual(bad.failed, 1);
    assert.strictEqual(bad.empty, false, 'a failed run is never "empty"');
});

test('G7: a one-line labelled summary reads its labels, not the passed count', () => {
    const r = parseSelfReport('==================================================\nPassed: 20  Failed: 0  Skipped: 0\n==================================================');
    assert.strictEqual(r.failed, 0, 'a clean one-line summary reported ' + r.failed + ' failures');
    assert.strictEqual(r.passed, 20);
    assert.strictEqual(r.empty, false);
});

test('G8: a labelled line with a real failure is still caught', () => {
    const r = parseSelfReport('Passed: 2  Failed: 3  Skipped: 0');
    assert.strictEqual(r.failed, 3);
    assert.strictEqual(r.passed, 2);
});

test('G3: max-over-lines — a nested zero group cannot hide the real total', () => {
    const out = [
        '  group a: 0 passed, 0 failed',
        '  group b: 7 passed, 0 failed',
        '=== suite: 7 passed, 1 failed ===',
    ].join('\n');
    const g = parseSelfReport(out);
    assert.strictEqual(g.passed, 7);
    assert.strictEqual(g.failed, 1);
    assert.strictEqual(g.empty, false, 'a nonzero sibling total means the run did work');
});

test('G4: a zero-test run is EMPTY, not a pass', () => {
    assert.strictEqual(parseSelfReport('=== empty: 0 passed, 0 failed ===').empty, true);
    assert.strictEqual(parseSelfReport('  Passed: 0\n  Failed: 0').empty, true);
    assert.strictEqual(parseSelfReport('  Total: 0').empty, true);
    // No summary at all is NOT evidence of emptiness: silence is graded by the
    // exit code alone (the runner must not invent a failure).
    assert.strictEqual(parseSelfReport('just some log lines').empty, false);
});

test('G5: a healthy summary is neither empty nor failed', () => {
    const g = parseSelfReport('19 passed, 0 failed');
    assert.deepStrictEqual([g.passed, g.failed, g.empty], [19, 0, false]);
});

test('G6: the wall actually calls this helper for both verdicts', () => {
    const src = fs.readFileSync(path.join(ROOT, 'tests', 'run-all.js'), 'utf8');
    assert(/require\('\.\/_suite-grade'\)/.test(src), 'run-all must require ./_suite-grade');
    assert(/parseSelfReport\(out\)/.test(src), 'run-all must grade the suite output through it');
    assert(/self-reported zero tests/.test(src), 'run-all must fail an empty suite, not just log it');
});

// ---------------------------------------------------------------------------
// G5 (vant#830 follow-up): a suite that QUEUES pins must drain the queue.
//
// `export-bundle.test.js` defined `async function _drain()` and never called
// it: `ok()` only pushed onto a queue, so the suite ran ZERO assertions and
// exited 0 - and it stayed that way long enough for 8 of its 11 pins to rot
// (an undeclared `bundle` that `'use strict'` refuses, a magic entry count, and
// an ordering bug where the refusal pin deleted the bundle the tamper pins
// needed). Only the runner's zero-test backstop ever noticed.
//
// The census is structural on purpose: a pin that has to RUN every suite to
// notice is the wall, not a suite. This one reads the source.
const DEAD_QUEUE = (() => {
    const fs = require('fs');
    const path = require('path');
    const dir = __dirname;
    const dead = [];
    for (const name of fs.readdirSync(dir)) {
        if (!name.endsWith('.test.js')) continue;
        if (name === path.basename(__filename)) continue;   // this file's own prose names the helper
        const src = fs.readFileSync(path.join(dir, name), 'utf8');
        const defs = (src.match(/function\s+_drain\s*\(/g) || []).length;
        if (defs === 0) continue;
        const total = (src.match(/(^|[^\w])_drain\s*\(/g) || []).length;
        if (total - defs < 1) dead.push(name);   // declared the queue, never drained it
    }
    return dead;
})();
assert.deepStrictEqual(DEAD_QUEUE, [], 'queued-pin suites that never drain (zero assertions, exit 0): ' + DEAD_QUEUE.join(', '));

console.log(`\n  ${passed} passed, ${failed} failed\n`);
process.exit(failed > 0 ? 1 : 0);
