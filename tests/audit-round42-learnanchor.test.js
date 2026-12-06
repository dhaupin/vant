'use strict';

/**
 * round 42 — the command that WRITES owns the baseline.
 *
 * THE FINDING (measured twice, by the round 40 boot lane and the round 41
 * integrity lane): `vant learn` writes brain content
 * (`models/private/<brain>/<key>/default.md`) and never anchored, so the next
 * `vant health` reported
 *
 *     brain-integrity  fail  DIVERGED from the last anchor
 *
 * and exited 1 for a change the install itself had just made. Round 40 made
 * `vant start` refuse a non-zero health child, so an ordinary install stopped
 * booting and `tests/second-boot` went red on its boot-2 step. Health must stay
 * strict (AGENTS.md: "a tripwire may not excuse itself - move the baseline to
 * the writer"), so the fix is here: learn anchors its own write.
 *
 * The two directions are pinned separately:
 *   - a learn on a verified brain leaves NO divergence behind (the write is
 *     anchored, with a cause naming the command);
 *   - a brain that was ALREADY diverged before the command is NOT re-blessed:
 *     the write still lands (blocking content over an unrelated change is not
 *     this command's job) but no anchor is taken, so health still fails and the
 *     tripwire keeps its teeth;
 *   - an out-of-band edit AFTER a learn still DIVERGES.
 *
 * All runs are children in a throwaway tree (cwd + VANT_BRAIN), bounded by
 * spawnSync timeouts, so the live brain/ledger is never read or written.
 *
 * L1 (DISCRIMINATING) learn anchors its own write: clean baseline -> learn ->
 *    verify().ok === true and health's brain-integrity row is not `fail`
 *    (pre-fix: fail / DIVERGED, health exit 1).
 * L2 (DISCRIMINATING) the tripwire still has teeth: an out-of-band edit after
 *    the learn DIVERGES (health row `fail`, detail names DIVERGED, exit 1).
 * L3 (DISCRIMINATING) an already-diverged brain is not re-baselined: learn
 *    writes, verify().ok stays false, stderr says it will not re-anchor
 *    (pre-fix this passed by accident - nothing anchored either - see L3 note).
 * L4 (CONTROL) learn still writes the document it reports.
 */

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const { BrainVerifier } = require(path.join(ROOT, 'lib', 'state', 'brain-verify'));

let passed = 0;
let failed = 0;
function test(name, fn) {
    try {
        fn();
        passed++;
        console.log('  \u2713 ' + name);
    } catch (e) {
        failed++;
        console.log('  \u2717 ' + name + ': ' + e.message);
    }
}

const BRAIN = 'learn-anchor-' + process.pid;
const TIMEOUT = 180000;

/** A throwaway install root with a real `models/private/<brain>` tree. */
function fixture(anchored) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vant-learn-anchor-'));
    const dir = path.join(root, 'models', 'private', BRAIN);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'identity.md'), '# identity\nfirst\n');
    if (anchored) new BrainVerifier(dir).anchorNow('pin: baseline');
    return { root, dir };
}

/** Run a CLI in the fixture tree (cwd + VANT_BRAIN, the way children resolve). */
function runBin(f, bin, args) {
    const env = Object.assign({}, process.env, { VANT_BRAIN: BRAIN });
    delete env.VANT_MODEL_PATH;
    return spawnSync(process.execPath, [path.join(ROOT, 'bin', bin)].concat(args), {
        cwd: f.root, env, encoding: 'utf8', timeout: TIMEOUT
    });
}

function learn(f, key, content) {
    return runBin(f, 'vant.js', ['learn', key, content]);
}

function health(f) {
    const res = runBin(f, 'health.js', ['--json']);
    let json = null;
    try { json = JSON.parse(res.stdout); } catch (e) { /* L2 reports it */ }
    const rows = json && Array.isArray(json.checks) ? json.checks
        : (json && Array.isArray(json.rows) ? json.rows : []);
    return { res, row: rows.find(r => r && r.id === 'brain-integrity') || null };
}

function verify(f) {
    return new BrainVerifier(f.dir).verify();
}

function reap(f) {
    try { fs.rmSync(f.root, { recursive: true, force: true }); } catch (e) { /* best effort */ }
}

test('L1 (DISCRIMINATING) learn anchors the write it made: no DIVERGED left behind', () => {
    const f = fixture(true);
    try {
        assert.strictEqual(verify(f).ok, true, 'fixture was diverged before the learn');
        const res = learn(f, 'probe', 'round 42 write');
        assert.strictEqual(res.status, 0, 'learn failed: ' + (res.stderr || '').slice(-400));
        const v = verify(f);
        assert.strictEqual(v.ok, true,
            'learn did not own its baseline: still diverged (' + (v.divergence || '') + ')');
        const h = health(f);
        assert.ok(h.row, 'health --json had no brain-integrity row: ' + (h.res.stdout || '').slice(0, 200));
        assert.notStrictEqual(h.row.status, 'fail',
            'health still fails brain-integrity after a learn: ' + JSON.stringify(h.row));
        assert.strictEqual(h.res.status, 0,
            'health exited ' + h.res.status + ' after a learn: ' + (h.res.stdout || '').slice(0, 300));
    } finally { reap(f); }
});

test('L2 (DISCRIMINATING) an out-of-band edit after the learn still DIVERGES', () => {
    const f = fixture(true);
    try {
        assert.strictEqual(learn(f, 'probe', 'round 42 write').status, 0, 'learn failed');
        fs.writeFileSync(path.join(f.dir, 'identity.md'), '# identity\nTAMPERED\n');
        const h = health(f);
        assert.ok(h.row, 'health --json had no brain-integrity row');
        assert.strictEqual(h.row.status, 'fail',
            'a tamper after learn was not a fail: ' + JSON.stringify(h.row.status));
        assert.ok(/DIVERGED/.test(String(h.row.detail)), 'the row stopped naming DIVERGED');
        assert.strictEqual(h.res.status, 1, 'health exited ' + h.res.status + ' on a divergence');
    } finally { reap(f); }
});

test('L3 (DISCRIMINATING) an already-diverged brain is NOT re-baselined by learn', () => {
    // Pre-fix this pin holds for the wrong reason (nothing anchored at all); it
    // is a law pin: the fix must not turn "anchor after every learn" into
    // "bless whatever was on disk before this command".
    const f = fixture(true);
    try {
        fs.writeFileSync(path.join(f.dir, 'identity.md'), '# identity\nsomeone else wrote this\n');
        assert.strictEqual(verify(f).ok, false, 'fixture did not diverge before the learn');
        const res = learn(f, 'probe', 'round 42 write');
        assert.strictEqual(res.status, 0, 'learn refused the write: ' + (res.stderr || '').slice(-300));
        assert.strictEqual(verify(f).ok, false,
            'learn re-blessed a change it did not make: the baseline moved over a divergence');
        assert.ok(/DIVERGED/.test(res.stderr), 'learn did not name the pre-existing divergence');
        assert.ok(/will NOT re-anchor/i.test(res.stderr),
            'learn did not say it refuses to re-anchor: ' + (res.stderr || '').slice(-300));
        const h = health(f);
        assert.strictEqual(h.res.status, 1, 'health exited 0 after a learn on a diverged brain');
    } finally { reap(f); }
});

test('L4 (CONTROL) learn still writes the document it reports', () => {
    const f = fixture(true);
    try {
        const res = learn(f, 'probe', 'round 42 document body');
        assert.strictEqual(res.status, 0, 'learn failed: ' + (res.stderr || '').slice(-300));
        assert.ok(/Learned: probe/.test(res.stdout), 'learn stopped reporting its document');
        const doc = path.join(f.dir, 'probe', 'default.md');
        assert.ok(fs.existsSync(doc), 'learn did not write ' + doc);
        assert.ok(/round 42 document body/.test(fs.readFileSync(doc, 'utf8')),
            'the learned document does not carry the content');
    } finally { reap(f); }
});

console.log('\n  ' + passed + ' passed, ' + failed + ' failed\n');
process.exit(failed === 0 ? 0 : 1);
