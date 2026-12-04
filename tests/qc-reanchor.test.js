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

console.log(`\n=== qc-reanchor: ${passed} passed, ${failed} failed ===`);
process.exit(failed === 0 ? 0 : 1);
