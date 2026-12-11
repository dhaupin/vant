#!/usr/bin/env node
/**
 * ONE VERDICT, TWO SURFACES (the 0.8.6 checkpoint sweep).
 *
 * The bug: `bin/health.js` judged every check a second time, with its own
 * glyphs and NO exit path. `vant health` printed
 *   ✗ DIVERGED from last anchor
 * and exited 0, so `vant start` (which reads the child's code) stamped
 * `Health: OK` over a failing tree. The machine report disagreed in the other
 * direction too: it drew a never-backed-up brain as `warn` while the human
 * surface drew it as `✗`, and it had no `dirs` check at all, so a missing
 * `models/` was invisible to `--json`.
 *
 * The fix: `lib/health-report.collect()` judges, `lib/health-human.render()`
 * draws from those rows, `lib/health-verdict.js` is the only status -> exit
 * mapping, and BOTH surfaces exit from it. A `warn` stays exit 0 (a fresh
 * install has no .env and has never backed up; making warnings fatal is what
 * turned every first boot into a warning boot).
 *
 * Pins (each names the old behaviour it kills):
 *   V1  one mapping            - ok/warn -> 0, fail/unknown -> 1 (vant#609: silent probe = no answer = not a pass)
 *   V2  CONTROL: healthy tree  - both surfaces 0 / ok:true (passed before too; the control)
 *   V3  warning-only tree      - BOTH exit 0, and the ids each surface names are the same set
 *                                (pre-fix: the human surface named no ids at all - no verdict line)
 *   V4  real failure           - BOTH exit 1, ok:false, and the failing ids match
 *                                (pre-fix: the human surface printed ✗ and exited 0)
 *   V5  diverge after anatomy  - tampered brain: both name 'brain-integrity' and exit 1
 *                                (pre-fix: the human surface exited 0 on ✗ DIVERGED)
 *   V6  a warning stays a warn - never-backed-up brain: json `backup: warn`, human `⚠`, exit 0
 *                                (pre-fix: human drew `✗ NEVER backed up`)
 *   V7  dirs is judged         - a missing models/ is a `fail` row in --json AND named by the
 *                                human FAIL line (pre-fix: the report had no dirs check, so
 *                                --json said ok while the human surface drew ✗)
 *   V8  report.status agrees   - report.status/exitCode are the verdict's, not a second opinion
 *
 * Run: node tests/health-verdict.test.js
 */

'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const BIN = path.join(ROOT, 'bin', 'health.js');
const { classify, verdict } = require(path.join(ROOT, 'lib', 'health-verdict'));
const { collect } = require(path.join(ROOT, 'lib', 'health-report'));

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

console.log('\n🩺 ONE VERDICT / TWO SURFACES\n');

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'vant-verdict-'));

/** A tree with a real private brain and NO config.ini/.env: warns only. */
function warningTree(name) {
    const dir = path.join(TMP, name);
    const brain = path.join(dir, 'models', 'private', 'vant');
    fs.mkdirSync(brain, { recursive: true });
    fs.writeFileSync(path.join(brain, 'identity.md'), '# identity.md\n\nNAME: pin\nMODEL: pin\n');
    return { dir, brain };
}

/** A tree with nothing at all: no brain, no models/ (a real failure). */
function brokenTree(name) {
    const dir = path.join(TMP, name);
    fs.mkdirSync(dir, { recursive: true });
    return dir;
}

/** A tree that resolves a brain through a public starter layer (no private content). */
function layeredTree(name) {
    const dir = path.join(TMP, name);
    const pub = path.join(dir, 'models', 'public', 'vant');
    fs.mkdirSync(pub, { recursive: true });
    fs.writeFileSync(path.join(pub, 'identity.md'), '# identity.md\n\nNAME: template\nMODEL: template-model\n');
    return dir;
}

function env(cwd) {
    const e = { ...process.env, VANT_GATE_QUIET: '1', VANT_BRAIN_QUIET: '1' };
    for (const k of ['VANT_BRAIN', 'MODEL_PATH', 'VANT_BRAIN_PATH', 'VANT_STORAGE_PATH']) delete e[k];
    if (cwd) e.PWD = cwd;
    return e;
}

function runHealth(cwd, argv = []) {
    return spawnSync(process.execPath, [BIN, ...argv], {
        cwd, env: env(cwd), encoding: 'utf8', timeout: 120000,
    });
}

/** The ids the human surface names on its verdict line, or null if it has none. */
function humanNamed(stdout) {
    const m = String(stdout).match(/Health: (OK|WARN|FAIL)(?: — ([^(]+))?/);
    if (!m) return null;
    const ids = (m[2] || '').split(',').map((s) => s.trim()).filter(Boolean);
    return { status: m[1], ids };
}

function jsonReport(r) {
    return JSON.parse(r.stdout); // throws if anything but JSON reached stdout
}

function statuses(report) {
    const out = {};
    for (const c of report.checks) out[c.id] = c.status;
    return out;
}

const idsWith = (report, status) => report.checks.filter((c) => c.status === status).map((c) => c.id).sort();

// ---- V1 -------------------------------------------------------------------
// (vant#609) The tri-state. `warn` is the issue's `degraded` and stays exit 0
// (a fresh install warns); `unknown` - a row that did not answer, or an answer
// this module cannot classify - is exit 1 in both modes. Before this pin, a
// garbage status was counted as a `warn`, so an unreadable verdict bought the
// same green light as a passing probe.
test('V1 one mapping: ok/warn exit 0, fail/unknown exit 1, and garbage is never a green light', () => {
    assert.deepStrictEqual(classify([{ id: 'a', status: 'ok' }]),
        { status: 'ok', exitCode: 0, strict: false, fails: [], warns: [], unknowns: [], counts: { ok: 1, warn: 0, unknown: 0, fail: 0 }, total: 1 });
    assert.strictEqual(classify([{ id: 'a', status: 'warn' }]).exitCode, 0, 'a warn must not be fatal');
    const f = classify([{ id: 'a', status: 'fail' }, { id: 'b', status: 'warn' }]);
    assert.strictEqual(f.status, 'fail');
    assert.strictEqual(f.exitCode, 1);
    assert.deepStrictEqual(f.fails, ['a']);
    assert.deepStrictEqual(f.warns, ['b']);
    // An unclassified row is UNKNOWN now: it buys neither a pass nor a break,
    // but it does not buy a green light either (vant#609).
    const g = classify([{ id: 'x', status: 'banana' }]);
    assert.strictEqual(g.status, 'unknown');
    assert.strictEqual(g.exitCode, 1);
    assert.deepStrictEqual(g.unknowns, ['x']);
    assert.deepStrictEqual(g.warns, []);
    // `degraded` is the issue's word for the same state as `warn`.
    const d = classify([{ id: 'y', status: 'degraded' }]);
    assert.strictEqual(d.status, 'warn');
    assert.strictEqual(d.exitCode, 0);
    // STRICT: warn becomes fatal; unknown was already fatal.
    assert.strictEqual(classify([{ id: 'a', status: 'warn' }], { strict: true }).exitCode, 1);
    assert.strictEqual(classify([{ id: 'a', status: 'unknown' }], { strict: true }).exitCode, 1);
    assert.strictEqual(classify([{ id: 'a', status: 'ok' }], { strict: true }).exitCode, 0);
});

// ---- V2 -------------------------------------------------------------------
test('V2 CONTROL: a healthy tree exits 0 on both surfaces with ok:true', () => {
    const { dir } = warningTree('healthy');
    fs.writeFileSync(path.join(dir, 'config.ini'), '[core]\n');
    fs.writeFileSync(path.join(dir, '.env'), 'X=1\n');
    const human = runHealth(dir);
    const json = runHealth(dir, ['--json']);
    assert.strictEqual(human.status, 0, 'human exited ' + human.status + ': ' + human.stdout.slice(0, 300));
    assert.strictEqual(json.status, 0, 'json exited ' + json.status);
    const report = jsonReport(json);
    assert.strictEqual(report.ok, true);
    assert.deepStrictEqual(idsWith(report, 'fail'), []);
    // One check is expected to warn (no backup yet); that must not fail.
    assert.ok(report.checks.some((c) => c.id === 'brain' && c.status === 'ok'), 'healthy brain not ok');
});

// ---- V3 -------------------------------------------------------------------
test('V3 warning-only tree: exit 0 on BOTH surfaces, naming the SAME warn ids', () => {
    const { dir } = warningTree('warn-only');
    // Warm the tree first: the very first human run anchors a baseline (the
    // one state transition health has), so comparing a cold human run to a
    // post-anchor json run would compare two different states, not two
    // surfaces. Both surfaces here see the same tree.
    runHealth(dir);
    const json = runHealth(dir, ['--json']);
    const human = runHealth(dir);
    const report = jsonReport(json);
    assert.deepStrictEqual(idsWith(report, 'fail'), [], 'a warning-only tree reported a fail');
    assert.ok(idsWith(report, 'warn').length >= 3, 'expected several warns, got ' + idsWith(report, 'warn'));
    assert.strictEqual(human.status, 0, 'human treated a warning as fatal (exit ' + human.status + ')');
    assert.strictEqual(json.status, 0, 'json treated a warning as fatal');
    const named = humanNamed(human.stdout);
    assert.ok(named, 'the human surface printed no verdict line at all');
    assert.strictEqual(named.status, 'WARN');
    assert.deepStrictEqual(named.ids.slice().sort(), idsWith(report, 'warn'),
        'human named ' + JSON.stringify(named.ids) + ' but the report warns ' + JSON.stringify(idsWith(report, 'warn')));
});

// ---- V4 -------------------------------------------------------------------
test('V4 real failure: exit 1 on BOTH surfaces, ok:false, identical failing ids', () => {
    const dir = brokenTree('broken');
    // json FIRST: the human path's first-run anchor seeds a brain store, so a
    // human run would change the tree the json run then measures. The
    // read-only surface is the one that must not write.
    const json = runHealth(dir, ['--json']);
    const human = runHealth(dir);
    const report = jsonReport(json);
    const fails = idsWith(report, 'fail');
    assert.ok(fails.includes('brain'), 'an empty tree did not fail the brain check: ' + JSON.stringify(statuses(report)));
    assert.strictEqual(report.ok, false);
    assert.strictEqual(json.status, 1, 'json exited ' + json.status);
    assert.strictEqual(human.status, 1, 'the human surface printed a FAIL and exited ' + human.status);
    const named = humanNamed(human.stdout);
    assert.ok(named, 'no human verdict line');
    assert.strictEqual(named.status, 'FAIL');
    assert.deepStrictEqual(named.ids.slice().sort(), fails,
        'human named ' + JSON.stringify(named.ids) + ' but the report fails ' + JSON.stringify(fails));
});

// ---- V5 -------------------------------------------------------------------
test('V5 a tampered brain fails brain-integrity on BOTH surfaces (not just in --json)', () => {
    const { dir, brain } = warningTree('tamper');
    // The first human run anchors a baseline (the one side effect health has).
    const first = runHealth(dir);
    assert.strictEqual(first.status, 0, 'the anchoring run should be a warning-only pass: ' + first.stdout.slice(-300));
    fs.writeFileSync(path.join(brain, 'identity.md'), '# identity.md\n\nNAME: pin\nMODEL: pin\nTAMPERED\n');
    const human = runHealth(dir);
    const json = runHealth(dir, ['--json']);
    const report = jsonReport(json);
    assert.ok(idsWith(report, 'fail').includes('brain-integrity'),
        'the report did not fail brain-integrity: ' + JSON.stringify(statuses(report)));
    assert.ok(/DIVERGED/.test(human.stdout), 'the human surface never said DIVERGED');
    assert.strictEqual(human.status, 1, 'DIVERGED printed but health exited ' + human.status);
    const named = humanNamed(human.stdout);
    assert.ok(named && named.ids.includes('brain-integrity'),
        'the human verdict line did not name brain-integrity: ' + JSON.stringify(named));
});

// ---- V6 -------------------------------------------------------------------
test('V6 a never-backed-up brain is a WARN on both surfaces, drawn ⚠ not ✗', () => {
    const { dir } = warningTree('never-backed');
    const human = runHealth(dir);
    const report = jsonReport(runHealth(dir, ['--json']));
    assert.strictEqual(statuses(report).backup, 'warn', 'the report called a fresh backup state ' + statuses(report).backup);
    assert.ok(/⚠ vant: NEVER backed up/.test(human.stdout), 'the human surface did not draw the finding as ⚠');
    assert.ok(!/✗ vant: NEVER backed up/.test(human.stdout), 'the human surface still draws a fatal ✗ for a warning');
    assert.strictEqual(human.status, 0);
});

// ---- V7 -------------------------------------------------------------------
test('V7 dirs is a judged check: a missing models/ fails --json AND is named by the human verdict', () => {
    const dir = brokenTree('dirs');
    const report = jsonReport(runHealth(dir, ['--json']));
    assert.ok(report.checks.some((c) => c.id === 'dirs'), 'the report has no dirs check at all');
    assert.strictEqual(statuses(report).dirs, 'fail');
    const human = runHealth(dir);
    const named = humanNamed(human.stdout);
    assert.ok(named && named.ids.includes('dirs'), 'the human verdict did not name dirs: ' + JSON.stringify(named));
    assert.ok(/✗ models\/ missing/.test(human.stdout), 'the per-path line is missing');
});

// ---- V8 -------------------------------------------------------------------
test('V8 report.status and report.exitCode are the verdict, not a second opinion', () => {
    for (const maker of [warningTree, brokenTree]) {
        const made = maker(maker.name + '-agree');
        const dir = typeof made === 'string' ? made : made.dir;
        const r = runHealth(dir, ['--json']);
        const report = jsonReport(r);
        const v = verdict(report);
        assert.strictEqual(report.status, v.status);
        assert.strictEqual(report.exitCode, v.exitCode);
        assert.strictEqual(report.ok, v.exitCode === 0);
        assert.strictEqual(r.status, v.exitCode);
    }
});

// ---- V9 -------------------------------------------------------------------
test('V9 the layered fresh brain (#297) is not a fail on either surface', () => {
    const dir = layeredTree('layered');
    const report = jsonReport(runHealth(dir, ['--json']));
    const human = runHealth(dir);
    assert.strictEqual(statuses(report).brain, 'ok',
        'the report fails a brain the human surface calls initialized: ' + JSON.stringify(statuses(report)));
    assert.ok(/Starter content layered from public template/.test(human.stdout));
    assert.ok(!/not initialized/.test(human.stdout));
    assert.strictEqual(human.status, 0, 'exit ' + human.status + ' on a layered fresh brain');
});

// ---- report the counts the collector really produced (diagnostic) ----------
// An explicit brainPath is measured AS-IS (no public layer), so a checkout
// whose models/private/vant is empty reads `fail` here - that is the pinned
// no-overlay rule, not a problem with this run.
const sample = collect({ brainPath: path.join(ROOT, 'models', 'private', 'vant') });
console.log('\n  (sample collect() on the repo brain path: ' + sample.checks.length + ' checks, status=' + sample.status
    + ', exit=' + sample.exitCode + ' - explicit paths are measured as-is)');

console.log(`\n=== health-verdict: ${passed} passed, ${failed} failed ===`);
fs.rmSync(TMP, { recursive: true, force: true });
process.exit(failed === 0 ? 0 : 1);
