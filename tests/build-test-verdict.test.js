#!/usr/bin/env node
/**
 * Round 22 - the suite that printed "0 failed" and exited 1.
 *
 * `bin/build-test.js` runs `require('./health')` as one of its tests. The
 * health CLI prints a report and sets `process.exitCode` when a check fails,
 * but the test only caught a THROW - so the exit code moved while the summary
 * kept saying `Results: 15 passed, 0 failed`. A caller (CI, the CLI census, a
 * human) could not tell what broke, and the census classified the run by its
 * exit code alone.
 *
 * Pins:
 *   1. control - a seeded brain: exit 0 and the summary agrees with it;
 *   2. a failing health check is COUNTED as a failure, named in the summary;
 *   3. the exit code always equals the summary's verdict (both postures).
 *
 * Run: node tests/build-test-verdict.test.js
 */

'use strict';

const { spawnSync } = require('child_process');
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const BIN = path.join(ROOT, 'bin');
const SCRATCH = require('./scratch-brain').scratchBrain('bt-verdict-' + process.pid.toString(36));

const results = { passed: 0, failed: 0 };

function test(name, fn) {
    try {
        const r = fn();
        if (r === true || (r && r.success)) { results.passed++; console.log(`  ✓ ${name}`); }
        else { results.failed++; console.log(`  ✗ ${name}: ${(r && r.error) || 'assertion failed'}`); }
    } catch (e) { results.failed++; console.log(`  ✗ ${name}: ${e.message}`); }
}
const ok = () => ({ success: true });
const bad = (m) => ({ success: false, error: m });

// A brain the pin owns, with both halves: build-test's "public model exists"
// reads the ACTIVE brain's public tree, and health's brain checks read the
// private one. identity.md is enough for both; the template supplies it.
const TEMPLATE = path.join(ROOT, 'models', 'public', 'vant', 'identity.md');
for (const side of ['private', 'public']) {
    const dir = path.join(ROOT, 'models', side, SCRATCH);
    fs.mkdirSync(dir, { recursive: true });
    fs.copyFileSync(TEMPLATE, path.join(dir, 'identity.md'));
}

const runBin = (file, args = []) => spawnSync(process.execPath, [path.join(BIN, file), ...args], {
    cwd: ROOT, encoding: 'utf8', timeout: 60000, input: '',
    env: { ...process.env, VANT_BRAIN: SCRATCH, VANT_GATE_QUIET: '1' }
});

const summaryOf = (out) => {
    const m = /Results: (\d+) passed, (\d+) failed/.exec(out || '');
    if (!m) return null;
    return { passed: Number(m[1]), failed: Number(m[2]), text: m[0] };
};

const first = runBin('build-test.js');
const firstSummary = summaryOf(first.stdout + first.stderr);

test('control: a seeded brain runs clean and the summary says so', () => {
    if (!firstSummary) return bad('no Results summary: ' + (first.stdout || first.stderr).slice(0, 120));
    if (firstSummary.failed !== 0) return bad('expected 0 failed on a seeded brain: ' + firstSummary.text);
    if (first.status !== 0) return bad('exit ' + first.status + ' with ' + firstSummary.text);
    return ok();
});

test('control: the summary counts every check it ran', () => {
    // build-test's own lines are flush left; health's report is indented, so
    // the anchor is what separates its 15 checks from health's own output.
    const lines = (first.stdout || '').split('\n').filter((l) => /^[✓✗] /.test(l));
    if (!firstSummary) return bad('no summary');
    const total = firstSummary.passed + firstSummary.failed;
    return lines.length === total ? ok() : bad(lines.length + ' check line(s) vs ' + total + ' counted');
});

// Anchor the seeded brain, then change it: health's brain-integrity check
// reports a real failure and sets a non-zero exit code.
const anchored = runBin('horcrux.js', ['anchor']);
if (anchored.status !== 0) {
    console.log('  ✗ fixture: vant horcrux anchor exited ' + anchored.status + ': ' + (anchored.stderr || anchored.stdout).slice(0, 160));
    results.failed++;
} else {
    fs.appendFileSync(path.join(ROOT, 'models', 'private', SCRATCH, 'identity.md'), '\n<!-- diverged by the pin -->\n');
    const second = runBin('build-test.js');
    const secondSummary = summaryOf(second.stdout + second.stderr);
    const out = second.stdout + second.stderr;

    test('a failing health check is COUNTED, not just an exit code', () => {
        if (!secondSummary) return bad('no Results summary');
        if (second.status === 0) return bad('expected a non-zero exit for a diverged brain');
        if (secondSummary.failed < 1) return bad('exit ' + second.status + ' but the summary claims ' + secondSummary.text);
        return ok();
    });

    test('the failing check is named in the summary', () => {
        return /✗ health\.js runs: health reported a failing check/.test(out)
            ? ok()
            : bad('no named health failure: ' + out.split('\n').filter((l) => l.includes('✗')).slice(0, 2).join(' | '));
    });

    test('the exit code always equals the summary verdict', () => {
        const want = secondSummary && secondSummary.failed > 0 ? 1 : 0;
        return second.status === want ? ok() : bad('exit ' + second.status + ' vs summary ' + (secondSummary && secondSummary.text));
    });
}

console.log('\n--- RESULTS ---');
console.log(`  Passed:  ${results.passed}`);
console.log(`  Failed:  ${results.failed}`);
console.log(`  Total:   ${results.passed + results.failed}\n`);
process.exit(results.failed > 0 ? 1 : 0);
