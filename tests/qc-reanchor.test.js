#!/usr/bin/env node
/**
 * (first-run lane) A battery leaves the brain it tested anchored.
 *
 * `vant qc` is the documented "prove it works" step, and it writes REAL
 * round-trip records into the operator's brain (config, escrow, forum,
 * universe, horcrux). The integrity ledger cannot tell those writes from
 * tampering, so the documented init -> qc -> start -> health sequence used to
 * finish with a red `DIVERGED from last anchor` line that `vant start` cannot
 * heal (it anchors only when seeding a brain). A fresh install's first
 * self-test left it looking tampered-with.
 *
 * The fix is an explicit re-anchor after the battery, on the brain the
 * battery's own children wrote to (VANT_BRAIN > models/state.json > default -
 * `brain.getBrainPath()` ignores VANT_BRAIN and would anchor the wrong tree).
 *
 *   R1  reanchorCurrent() anchors the resolved brain, and a divergence is
 *       cleared by it (fails pre-fix: the helper did not exist)
 *   R2  bin/qc.js actually calls it after its round-trips (wiring, structural:
 *       the behavioural path would cost the whole 9-step battery in the wall)
 *
 * Run: node tests/qc-reanchor.test.js
 */

'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const { BrainVerifier, reanchorCurrent } = require(path.join(ROOT, 'lib', 'state', 'brain-verify'));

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

/**
 * A scratch install root with a real `models/private/<brain>` tree, addressed
 * the way a battery child addresses it: cwd + VANT_BRAIN. (MODEL_PATH is a
 * CLI-era escape the libs ignore, so it would measure a different tree than
 * the writes landed in - which is the mistake this helper exists to avoid.)
 */
function fixture() {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vant-qc-anchor-'));
    const brain = 'qc-anchor-' + process.pid;
    const dir = path.join(root, 'models', 'private', brain);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'identity.md'), '# identity\nfirst\n');
    return { root, brain, dir };
}

/** Run fn with cwd + VANT_BRAIN pointing at the fixture (the battery-child env). */
function withBrainAt(f, fn) {
    const prevCwd = process.cwd();
    const prevBrain = process.env.VANT_BRAIN;
    process.chdir(f.root);
    process.env.VANT_BRAIN = f.brain;
    try {
        return fn();
    } finally {
        process.chdir(prevCwd);
        if (prevBrain === undefined) delete process.env.VANT_BRAIN; else process.env.VANT_BRAIN = prevBrain;
    }
}

test('R1: reanchorCurrent clears a divergence on the brain the process resolves', () => {
    const f = fixture();
    withBrainAt(f, () => {
        new BrainVerifier(f.dir).anchorNow('pin: baseline');
        fs.writeFileSync(path.join(f.dir, 'identity.md'), '# identity\nbattery wrote this\n');
        assert.strictEqual(new BrainVerifier(f.dir).verify().ok, false, 'fixture did not diverge before the re-anchor');

        const r = reanchorCurrent('pin: battery complete');
        assert.strictEqual(r.anchored, true, 'reanchorCurrent did not anchor: ' + JSON.stringify(r));
        assert(/qc-anchor-/.test(String(r.path)), 'anchored a different brain than the fixture: ' + r.path);
        assert.strictEqual(new BrainVerifier(f.dir).verify().ok, true, 'the brain is still diverged after the re-anchor');
    });
});

test('R2: bin/qc.js re-anchors after its round-trips', () => {
    const src = fs.readFileSync(path.join(ROOT, 'bin', 'qc.js'), 'utf8');
    assert(/reanchorCurrent\(\s*'vant qc complete'\s*\)/.test(src),
        'qc does not re-anchor the brain it just wrote to');
    assert(!/anchorBootstrapBaseline/.test(src),
        'qc used anchorBootstrapBaseline, which refuses once a baseline exists');
});

// (0.8.6 memo §7 residual) A battery writes real round-trips into the brain it
// resolves — on a fresh clone that is the TRACKED public template, so `vant qc`
// left an untracked `models/public/vant/config.json` behind every run. The
// janitor (bin/qc.js configFileSnapshot) restores the exact bytes it found and
// removes a file the run created. Graded in a CHILD process: the pre-fix bin
// has no janitor and no require.main guard, so importing it here would run the
// whole battery (and its process.exit) instead of failing this one pin.
test('R3: the battery restores the brain config it wrote into (fresh-clone dirt)', () => {
    const qcPath = path.join(ROOT, 'bin', 'qc.js');
    const probe = [
        "const fs=require('fs'),os=require('os'),path=require('path');",
        'const qc=require(' + JSON.stringify(qcPath) + ');',
        "const root=fs.mkdtempSync(path.join(os.tmpdir(),'vant-qc-clean-'));",
        "const f=path.join(root,'config.json');",
        "fs.writeFileSync(f,'{\"keep\":true}\\n');",
        'qc.configFileSnapshot(f);',
        "fs.writeFileSync(f,'{\"keep\":true,\"qc.battery.key\":1}\\n');",
        'qc.runCleanup();',
        "const restored=fs.readFileSync(f,'utf8');",
        "const g=path.join(root,'created.json');",
        'qc.configFileSnapshot(g);',
        "fs.writeFileSync(g,'{\"qc.battery.key\":1}\\n');",
        'qc.runCleanup();',
        "process.stdout.write('JANITOR:'+JSON.stringify({restored,removed:!fs.existsSync(g)}));"
    ].join('\n');
    const r = spawnSync(process.execPath, ['-e', probe], { encoding: 'utf8', timeout: 120000 });
    const stdout = r.stdout || '';
    const at = stdout.lastIndexOf('JANITOR:');
    assert(at !== -1, 'bin/qc.js exposes no config janitor (pre-fix bin runs its battery instead): ' +
        String(r.stderr || stdout || '').split('\n')[0]);
    const out = JSON.parse(stdout.slice(at + 'JANITOR:'.length));
    assert.strictEqual(out.restored, '{"keep":true}\n', 'a modified brain config was not restored to its pre-run bytes');
    assert.strictEqual(out.removed, true, 'a battery-created brain config was left behind (the dirty clone)');

    // Wiring: the battery must snapshot the resolved brain config BEFORE its pins.
    const src = fs.readFileSync(qcPath, 'utf8');
    const snapshotAt = src.indexOf('configFileSnapshot(cfgFile)');
    const firstPinAt = src.indexOf("pin('memory:");
    assert(snapshotAt !== -1, 'qc never snapshots the brain config');
    assert(firstPinAt === -1 || snapshotAt < firstPinAt, 'qc snapshots the config only after it already wrote into it');
});


// (0.8.6 truth mismatch) The battery printed its post-run re-anchor with the
// same ✓ mark as the nine checks, so a reader counted 10 green lines while the
// summary and `--json` said 9. The re-anchor is a STEP, printed with an arrow
// and carried outside the check total; the check marks, human summary and JSON
// must all count the same nine results.
test('R4: qc prints re-anchor as a step, and check marks, summary and JSON all count 9', () => {
    const bin = path.join(ROOT, 'bin', 'vant.js');
    function scratchProject() {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vant-qc-count-'));
        fs.mkdirSync(path.join(dir, 'models', 'private', 'vant'), { recursive: true });
        fs.writeFileSync(path.join(dir, 'models', 'private', 'vant', 'identity.md'), '# identity\n\nhello\n');
        fs.writeFileSync(path.join(dir, 'models', 'state.json'), JSON.stringify({ stack: ['vant'], currentBrain: 'vant' }));
        const git = spawnSync('git', ['init', '-q'], { cwd: dir, encoding: 'utf8', timeout: 15000 });
        assert.strictEqual(git.status, 0, 'git init failed: ' + (git.stderr || ''));
        return dir;
    }
    function runQc(dir, args) {
        const env = Object.assign({}, process.env, { VANT_GATE_QUIET: '1', VANT_GATE_STRICT: '0', HOME: dir });
        for (const k of ['VANT_BRAIN', 'VANT_BRAIN_PATH', 'MODEL_PATH', 'VANT_STORAGE_PATH',
            'VANT_REPO_ROOT', 'VANT_BRAIN_PASSWORD', 'VANT_STORAGE_ENCRYPT', 'VANT_STORAGE_KEY',
            'VANT_TOKEN_SECRET', 'VANT_AUDIT_HEAD_SECRET']) delete env[k];
        const r = spawnSync(process.execPath, [bin, 'qc', ...args], {
            cwd: dir, env, encoding: 'utf8', timeout: 150000
        });
        return { code: r.status === null ? -1 : r.status, out: (r.stdout || '') + (r.stderr || ''), stdout: r.stdout || '' };
    }

    let printedChecks = -1;
    const humanDir = scratchProject();
    try {
        const r = runQc(humanDir, []);
        assert.strictEqual(r.code, 0, 'qc exit ' + r.code + ': ' + r.out.slice(-500));
        printedChecks = r.out.split(/\r?\n/).filter((l) => /^\s*\u2713\s/.test(l)).length;
        assert.strictEqual(printedChecks, 9, 'printed ✓ lines: ' + printedChecks + '\n' + r.out.slice(-500));
        const m = /=== vant qc: (\d+) passed, (\d+) failed/.exec(r.out);
        assert.ok(m, 'no human summary line: ' + r.out.slice(-300));
        assert.strictEqual(Number(m[1]), printedChecks, 'summary passed count disagrees with printed ✓ lines');
        assert.strictEqual(Number(m[2]), 0, 'qc reported failures: ' + r.out.slice(-300));
        assert.ok(/^\s*\u2192 step: brain re-anchored after the battery/m.test(r.out),
            'the re-anchor is not printed as a step: ' + r.out.slice(-300));
        assert.ok(!/^\s*\u2713\s+brain re-anchored/m.test(r.out),
            'the re-anchor still uses the check mark');
    } finally {
        fs.rmSync(humanDir, { recursive: true, force: true });
    }

    const jsonDir = scratchProject();
    try {
        const r = runQc(jsonDir, ['--json']);
        assert.strictEqual(r.code, 0, 'qc --json exit ' + r.code + ': ' + r.out.slice(-500));
        const start = r.stdout.indexOf('{');
        assert.notStrictEqual(start, -1, 'qc --json printed no object: ' + r.out.slice(-300));
        const summary = JSON.parse(r.stdout.slice(start));
        assert.strictEqual(summary.total, printedChecks, 'JSON total disagrees with printed ✓ count');
        assert.strictEqual(summary.passed, printedChecks, 'JSON passed disagrees with printed ✓ count');
        assert.strictEqual(summary.failed, 0, 'JSON failed: ' + JSON.stringify(summary.failures || summary));
        assert.ok(Array.isArray(summary.steps) && summary.steps.some((s) => s.name === 'brain re-anchor'),
            'JSON does not report the re-anchor as a step: ' + JSON.stringify(summary.steps));
    } finally {
        fs.rmSync(jsonDir, { recursive: true, force: true });
    }
});

console.log(`\n=== qc-reanchor: ${passed} passed, ${failed} failed ===`);
process.exit(failed === 0 ? 0 : 1);
