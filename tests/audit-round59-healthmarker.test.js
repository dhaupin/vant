#!/usr/bin/env node
/**
 * Round 59 pin: a corrupt or unreadable layout marker is a health FAIL.
 *
 * The bug class: corruption/denial read as absence. Round 58 taught
 * `lib/migrations.status()` to answer `markerState: corrupt|unreadable` with
 * evidence instead of pretending the tree is a fresh install. `lib/health-report`
 * only looked for one pending step id (`legacy.multibrain-import`), so a brain
 * whose layout marker was corrupt or unreadable printed
 *
 *     migration   ok   no pending migrations
 *
 * and `vant health` exited 0 on it. That is the report lying about a tree it
 * cannot vouch for.
 *
 * Pins:
 *   M1 corrupt marker      -> migration row FAIL, report ok:false, exitCode 1,
 *                             evidence names the marker file + reason + code.
 *   M2 unreadable marker   -> migration row FAIL naming the read failure
 *                             (denial is not absence: we cannot know).
 *   M3 CONTROL absent ok   -> a clean tree with a healthy marker still answers
 *                             `ok` "no pending migrations" (unchanged).
 *   M4 CONTROL legacy      -> a genuinely pending legacy import still WARNS with
 *                             the OLD-STYLE BRAIN banner and does NOT fail
 *                             (the crashtest row grades warns-before/silent-after).
 *
 * Fixtures are copied trees (lib + package.json) so the real repo marker is
 * never written: `migrations.status()` resolves the marker against the project
 * root, which the fixture pins with `setProjectRoot(dir)` the same way
 * bin/migrate.js pins the caller's cwd. (fit-check #2 moved that default from
 * the module root to cwd - the layout describes the models/ tree the brain
 * lives in, and cwd is what every other brain path in Vant uses.)
 *
 * Run: node tests/audit-round59-healthmarker.test.js
 */

'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const MARKER_REL = path.join('models', 'private', '.layout-version.json');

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

console.log('\n🩺 ROUND 59: A CORRUPT LAYOUT MARKER IS A HEALTH FAIL\n');

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'vant-r59-health-'));
const cleanups = [];

/** A copied vant tree: lib + package.json + a models/ dir. */
function makeTree(name, { marker } = {}) {
    const dir = path.join(TMP, name);
    fs.mkdirSync(dir, { recursive: true });
    fs.copyFileSync(path.join(ROOT, 'package.json'), path.join(dir, 'package.json'));
    fs.cpSync(path.join(ROOT, 'lib'), path.join(dir, 'lib'), { recursive: true });
    fs.mkdirSync(path.join(dir, 'models', 'private'), { recursive: true });
    fs.mkdirSync(path.join(dir, 'models', 'public'), { recursive: true });
    if (marker !== undefined) {
        const abs = path.join(dir, MARKER_REL);
        if (marker && marker.directory === true) {
            // A directory where the marker file belongs: readFileSync answers
            // EISDIR, i.e. "present but unreadable" - not absent.
            fs.mkdirSync(abs, { recursive: true });
        } else {
            fs.writeFileSync(abs, marker);
        }
    }
    cleanups.push(dir);
    return dir;
}

function reportFor(dir) {
    // Pin the copied tree as the project root before anything reads the
    // layout: the default is cwd, and this suite runs from the repo.
    require(path.join(dir, 'lib', 'migrations')).setProjectRoot(dir);
    // Fresh module per tree: migrations caches nothing path-wise, but
    // health-report pulls a wide require graph that must resolve against the
    // fixture's own lib/.
    const report = require(path.join(dir, 'lib', 'health-report')).collect({
        brainPath: path.join(dir, 'models', 'private', 'vant')
    });
    return report;
}

function rowOf(report, id) {
    return (report.checks || []).find((c) => c.id === id);
}

// ---- M1: corrupt marker ---------------------------------------------------

test('M1 a CORRUPT layout marker fails health, naming the evidence', () => {
    const dir = makeTree('m1', { marker: '{ "version": ' });
    const report = reportFor(dir);
    const row = rowOf(report, 'migration');
    assert.ok(row, 'no migration row in the report');
    assert.strictEqual(row.status, 'fail',
        'a corrupt marker must FAIL the migration row, got ' + row.status + ': ' + row.detail);
    assert.strictEqual(report.ok, false, 'the report must not be ok with a corrupt marker');
    assert.strictEqual(report.exitCode, 1, 'a corrupt marker must exit 1, got ' + report.exitCode);
    assert.ok(/corrupt/i.test(row.detail), 'the detail must say corrupt: ' + row.detail);
    assert.ok(row.detail.includes('layout-version.json'),
        'the detail must name the marker file: ' + row.detail);
    assert.ok(/E_LAYOUT_MARKER_CORRUPT/.test(row.detail),
        'the detail must carry the typed code: ' + row.detail);
    assert.strictEqual(row.data && row.data.markerState, 'corrupt',
        'the row data must carry markerState, got ' + JSON.stringify(row.data));
    assert.ok(Array.isArray(row.data.evidence) && row.data.evidence.length >= 1,
        'the row data must carry evidence paths');
    // It must be actionable, not just loud.
    assert.ok(/move it aside|migrate --status/.test(row.detail),
        'the detail must tell the operator what to do: ' + row.detail);
});

// ---- M2: unreadable marker ------------------------------------------------

test('M2 an UNREADABLE layout marker fails health (denial is not absence)', () => {
    const dir = makeTree('m2', { marker: { directory: true } });
    const report = reportFor(dir);
    const row = rowOf(report, 'migration');
    assert.strictEqual(row.status, 'fail',
        'an unreadable marker must FAIL the migration row, got ' + row.status + ': ' + row.detail);
    assert.strictEqual(report.ok, false, 'the report must not be ok with an unreadable marker');
    assert.ok(/cannot be read/i.test(row.detail), 'the detail must say it cannot be read: ' + row.detail);
    assert.strictEqual(row.data && row.data.markerState, 'unreadable',
        'the row data must carry markerState unreadable, got ' + JSON.stringify(row.data));
});

// ---- M3: CONTROL - a healthy marker is unchanged --------------------------

test('M3 CONTROL a healthy marker still answers ok "no pending migrations"', () => {
    const dir = makeTree('m3', { marker: JSON.stringify({ version: 3, appliedAt: new Date().toISOString() }) });
    const report = reportFor(dir);
    const row = rowOf(report, 'migration');
    assert.strictEqual(row.status, 'ok',
        'a healthy tree must not be failed by the marker check, got ' + row.status + ': ' + row.detail);
    assert.strictEqual(row.detail, 'no pending migrations',
        'the healthy wording must not change: ' + row.detail);
    assert.strictEqual(row.data, undefined, 'a healthy row carries no marker data');
});

// ---- M4: CONTROL - the legacy warn is untouched ---------------------------

test('M4 CONTROL a pending legacy import still WARNS and does not fail', () => {
    // A pre-multi-brain (main-style) tree: flat models/public dropfiles, no
    // nested brain, no marker. `legacy.multibrain-import` detects it.
    // The detector is conservative: >=3 flat .md under models/public (or >=1
    // under models/private) and a state.json with no user stack.
    const dir = makeTree('m4', { marker: undefined });
    for (const f of ['identity.md', 'lessons.md', 'goals.md']) {
        fs.writeFileSync(path.join(dir, 'models', 'public', f), 'legacy ' + f + '\n');
    }
    const report = reportFor(dir);
    const row = rowOf(report, 'migration');
    assert.strictEqual(row.status, 'warn',
        'a pending legacy import must stay a WARN, got ' + row.status + ': ' + row.detail);
    assert.ok(/OLD-STYLE BRAIN/.test(row.detail),
        'the legacy banner wording must not change: ' + row.detail);
});

// ---- report --------------------------------------------------------------

for (const dir of cleanups) {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch (e) { /* best effort */ }
}

console.log('\n=== round 59 health marker: ' + passed + ' passed, ' + failed + ' failed ===\n');
process.exit(failed === 0 ? 0 : 1);
