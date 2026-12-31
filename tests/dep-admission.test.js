#!/usr/bin/env node
/**
 * Dependency admission (vant#541).
 *
 * Pins: a new dependency with no ledger row fails the gate and the message
 * names the dep plus every required field; a row missing a field fails; a
 * 2 MB dep on the 1 MiB `code` lane fails on budget; a complete row under
 * budget passes; the 17 baseline rows pass unchanged; and the candidate
 * manifest lane is a real exit-1 verdict, not a printed opinion.
 *
 * The ledger itself is inline in scripts/audit-deps.js, so the pure admission
 * math is exported for the unit pins and the CLI is exercised with a
 * temporary candidate manifest (never the live package.json).
 */

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const admission = require(path.join(ROOT, 'scripts', 'audit-deps'));
const { LEDGER_BASELINE } = admission;

let passed = 0;
let failed = 0;
function test(name, fn) {
    try {
        fn();
        passed += 1;
        console.log('  \u2713 ' + name);
    } catch (e) {
        failed += 1;
        console.log('  \u2717 ' + name + ' \u2014 ' + e.message);
    }
}

const live = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));

function run(args) {
    return spawnSync(process.execPath, [path.join(ROOT, 'scripts', 'audit-deps.js'), ...args], {
        cwd: ROOT,
        encoding: 'utf8',
        timeout: 60000
    });
}

/**
 * The live manifest minus every dependency the ledger does not grandfather: the
 * "only baseline deps" shape. Derived, never frozen - a dependency added to the
 * tree after this pin was written must not turn it red (T1265 added one).
 */
function baselineOnlyPkg() {
    const pkg = JSON.parse(JSON.stringify(live));
    const keep = (obj) => Object.fromEntries(Object.entries(obj || {}).filter(([name]) => LEDGER_BASELINE.has(name)));
    pkg.dependencies = keep(pkg.dependencies);
    pkg.devDependencies = keep(pkg.devDependencies);
    return pkg;
}

function candidate(extra = {}) {
    const pkg = JSON.parse(JSON.stringify(live));
    pkg.dependencies = { ...(pkg.dependencies || {}), ...extra };
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vant-dep-admission-'));
    const file = path.join(dir, 'package.json');
    fs.writeFileSync(file, JSON.stringify(pkg, null, 2) + '\n');
    return file;
}

const fullRow = {
    lane: 'code',
    license: 'MIT',
    why: 'fixture: proves the admission template',
    size: '180 KB',
    alternatives: 'none needed for the fixture',
};

console.log('\n=== dependency admission (#541) ===\n');

// ---- pure admission math ----
test('a new dep with no ledger row names the dep and all five fields', () => {
    const verdict = admission.checkNewDep('fixture-new-dep', undefined, { declared: '^1.0.0' });
    assert.strictEqual(verdict.ok, false);
    const text = verdict.problems.join(' ');
    assert.match(text, /fixture-new-dep/);
    for (const field of admission.NEW_DEP_FIELDS) assert.match(text, new RegExp(field));
});

test('a bare two-field row fails on the missing fields', () => {
    const verdict = admission.checkNewDep('fixture-new-dep', {
        lane: 'code',
        note: 'the old shape',
    });
    assert.strictEqual(verdict.ok, false);
    const text = verdict.problems.join(' ');
    for (const field of ['license', 'why', 'size', 'alternatives']) assert.match(text, new RegExp(field));
});

test('a 2 MB dep on the code lane fails the 1 MiB budget', () => {
    const verdict = admission.checkNewDep('fixture-new-dep', { ...fullRow, size: '2 MB' });
    assert.strictEqual(verdict.ok, false);
    assert.match(verdict.problems.join(' '), /2\.0 MB/);
    assert.match(verdict.problems.join(' '), /1\.0 MB/);
});

test('a complete row under budget passes', () => {
    const verdict = admission.checkNewDep('fixture-new-dep', fullRow);
    assert.strictEqual(verdict.ok, true, verdict.problems.join(' '));
});

test('an unknown lane is refused', () => {
    const verdict = admission.checkNewDep('fixture-new-dep', { ...fullRow, lane: 'wizard' });
    assert.strictEqual(verdict.ok, false);
    assert.match(verdict.problems.join(' '), /wizard/);
});

test('size accepts bytes and human KB/MB, and refuses prose', () => {
    assert.strictEqual(admission.parseSize('2 MB'), 2 * 1024 * 1024);
    assert.strictEqual(admission.parseSize('180 KB'), 180 * 1024);
    assert.strictEqual(admission.parseSize(2048), 2048);
    assert.strictEqual(admission.parseSize('big'), null);
    const verdict = admission.checkNewDep('fixture-new-dep', { ...fullRow, size: 'big' });
    assert.strictEqual(verdict.ok, false);
});

// ---- the gate on the real tree ----
test('the live tree passes --require-new with 17 baseline rows unchanged', () => {
    const out = run(['--require-new', '--manifest', 'package.json']);
    assert.strictEqual(out.status, 0, out.stdout + out.stderr);
    assert.match(out.stdout, /DEP ADMISSION PASS/);
    assert.match(out.stdout, /baseline: 17 ledger rows unchanged/);
});

test('a synthetic dependency addition fails with a clear message', () => {
    const file = candidate({ 'fixture-new-dep': '^1.0.0' });
    const out = run(['--require-new', '--manifest', file]);
    assert.strictEqual(out.status, 1, out.stdout + out.stderr);
    for (const field of admission.NEW_DEP_FIELDS) assert.match(out.stdout, new RegExp(field));
    assert.match(out.stdout, /fixture-new-dep/);
});

test('the synthetic failure is JSON-shaped for a stamp consumer', () => {
    const file = candidate({ 'fixture-new-dep': '^1.0.0' });
    const out = run(['--require-new', '--manifest', file, '--json']);
    assert.strictEqual(out.status, 1, out.stderr);
    const report = JSON.parse(out.stdout);
    assert.strictEqual(report.schema, 1);
    assert.ok(report.counts.fail >= 1);
    assert.ok(report.findings.some((row) => row.id === 'admission:new-dep'));
});

test('a candidate manifest that only carries baseline deps passes', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vant-dep-baseline-'));
    const file = path.join(dir, 'package.json');
    fs.writeFileSync(file, JSON.stringify(baselineOnlyPkg(), null, 2) + '\n');
    const out = run(['--require-new', '--manifest', file]);
    assert.strictEqual(out.status, 0, out.stdout + out.stderr);
    assert.match(out.stdout, /new deps: 0/);
});

test('an unreadable candidate manifest is a tool fault (exit 2)', () => {
    const out = run(['--require-new', '--manifest', path.join(os.tmpdir(), 'no-such-vant-package.json')]);
    assert.strictEqual(out.status, 2, out.stdout + out.stderr);
});

console.log(`\n=== dep admission: ${passed} passed, ${failed} failed ===\n`);
process.exitCode = failed ? 1 : 0;
