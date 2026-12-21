#!/usr/bin/env node
// Hermetic: this suite owns its brain; the operator's active brain is never touched.
require('./scratch-brain').scratchBrain('rb-test-core-path');

/**
 * `vant test` resolved a directory that has not existed since wave 20.
 *
 * `cff2a8c5` (vant#277) renamed the repo-root `test/` to `tests/` and moved
 * package.json, the workflow and the ignore files with it. `bin/test-core.js`
 * kept `path.join(DIR, 'test')`, so:
 *
 *   - `vant test full` found ZERO suites (a missing dir read as "no tests"),
 *   - `vant test` / `vant test core` joined their five named files against the
 *     missing dir and reported all five as failures.
 *
 * The only receipt was the battery's `smoke:test-core` line, and it read like
 * five broken suites rather than one broken path - `ci` and `ceiling` were red
 * on the tip for it. The pins below grade the path AND the outcome.
 */

const fs = require('fs');
const path = require('path');
const assert = require('assert');
const { spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const BIN = path.join(ROOT, 'bin', 'test-core.js');

let passed = 0;
let failed = 0;
function pin(name, fn) {
    try { fn(); passed++; console.log(`  ✓ ${name}`); }
    catch (e) { failed++; console.log(`  ✗ ${name}: ${e.message}`); }
}

pin('P1 test-core resolves the `tests/` directory that exists', () => {
    const src = fs.readFileSync(BIN, 'utf8');
    assert.ok(/path\.join\(DIR, 'tests'\)/.test(src), 'TEST_DIR no longer names tests/');
    assert.ok(!/path\.join\(DIR, 'test'\)/.test(src), "the pre-wave-20 `test/` path is back");
    assert.ok(fs.statSync(path.join(ROOT, 'tests')).isDirectory());
});

pin('P2 `vant test` (smoke mode) runs its five suites green', () => {
    const r = spawnSync(process.execPath, [BIN], {
        cwd: ROOT,
        encoding: 'utf8',
        timeout: 180000,
        env: { ...process.env, VANT_GATE_QUIET: '1' }
    });
    const out = (r.stdout || '') + (r.stderr || '');
    assert.strictEqual(r.status, 0, 'exit ' + r.status + ': ' + out.slice(-400));
    assert.ok(/Passed:\s+5/.test(out), 'did not report 5 passed: ' + out.slice(-300));
    assert.ok(/Failed:\s+0/.test(out), 'reported a failure: ' + out.slice(-300));
});

pin('P3 the full mode finds the tree it is meant to run', () => {
    // The mode list is built by reading TEST_DIR; a wrong path is a silent
    // zero. Assert the resolved dir holds the suites the runner looks for.
    const files = fs.readdirSync(path.join(ROOT, 'tests'))
        .filter(f => f.endsWith('.test.js') || f.endsWith('-test.js'));
    assert.ok(files.length > 100, `tests/ holds only ${files.length} suite files`);
});

console.log(`\n=== test-core path: ${passed} passed, ${failed} failed ===`);
process.exit(failed === 0 && passed > 0 ? 0 : 1);
