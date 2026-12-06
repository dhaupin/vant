#!/usr/bin/env node
/**
 * Audit round 42 - the writer owns the baseline.
 *
 * Round 40 made `vant start` refuse when its health child fails; round 41 kept
 * brain-integrity DIVERGED as a hard fail (AGENTS.md: "a tripwire may not
 * excuse itself - move the baseline to the writer"). Both are right, and
 * together they mean:
 *
 *   - a brain edited by hand and NOT re-anchored is a FAILED install: health
 *     exits 1, `vant start` prints "Not ready:" and exits non-zero;
 *   - the operator (or a test fixture) that made that edit anchors it -
 *     `vant horcrux anchor "<why>"` - and the next `vant start` is clean;
 *   - a freshly seeded install is never a divergence.
 *
 * `tests/second-boot.test.js` deliberately edits identity.md out of band; it
 * was red from round 40 until it anchored its own write. These pins are the
 * same law, in isolation, so the fixture cannot be \"fixed\" later by softening
 * the tripwire without this suite saying so.
 *
 *   R42-P1  fresh seed -> `vant health` exit 0, no DIVERGED row (CONTROL)
 *   R42-P2  out-of-band edit, no re-anchor -> start exit != 0, "Not ready:",
 *           never "Ready!"  (DISCRIMINATING: HEAD's start.js exits 0)
 *   R42-P3  after `vant horcrux anchor "<cause>"` -> start exit 0, "Ready!"
 *   R42-P4  the anchor really is the difference: the brain content is
 *           byte-identical between P2's refusal and P3's success (CONTROL)
 *
 * Hermetic: one scratch brain (tests/scratch-brain.js) under the repo models/
 * tree, reaped on exit; every child bounded; no network.
 */

'use strict';

const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const { scratchBrain } = require('./scratch-brain');

const NAME = scratchBrain('r42-bootprobe');
const ROOT = path.resolve(__dirname, '..');
const BRAIN_DIR = path.join(ROOT, 'models', 'private', NAME);
const IDENTITY = path.join(BRAIN_DIR, 'identity.md');
const TIMEOUT = 120000;

function vant(args) {
    const r = spawnSync(process.execPath, [path.join(ROOT, 'bin', 'vant.js'), ...args], {
        cwd: ROOT,
        encoding: 'utf8',
        timeout: TIMEOUT,
        killSignal: 'SIGKILL',
        // scratchBrain() already pinned VANT_BRAIN in process.env; pass it
        // through explicitly so a caller's env cannot retarget the suite.
        env: Object.assign({}, process.env, { VANT_BRAIN: NAME })
    });
    return {
        status: r.status,
        signal: r.signal,
        out: String(r.stdout || '') + String(r.stderr || '')
    };
}

const sha = (f) => crypto.createHash('sha256').update(fs.readFileSync(f)).digest('hex');

let passed = 0;
let failed = 0;
const failures = [];

function check(name, fn) {
    try {
        fn();
        passed++;
        console.log('  \u2713 ' + name);
    } catch (e) {
        failed++;
        const msg = name + ': ' + (e && e.message ? e.message.split('\n')[0] : e);
        failures.push(msg);
        console.log('  \u2717 ' + msg);
    }
}

async function main() {
    console.log('\n\ud83e\uddf1 ROUND 42 - WRITER OWNS THE BASELINE\n');
    console.log('  (scratch brain: ' + NAME + ')');

    fs.rmSync(BRAIN_DIR, { recursive: true, force: true });
    const seed = vant(['start']);
    assert.strictEqual(seed.status, 0, 'seed failed: ' + seed.out.slice(-400));
    assert.ok(fs.existsSync(IDENTITY), 'seed wrote no identity.md');

    check('R42-P1 CONTROL: a freshly seeded install is not a divergence', () => {
        const h = vant(['health']);
        assert.ok(!/DIVERGED/.test(h.out), 'a fresh install reported DIVERGED: ' + h.out.slice(-300));
        assert.strictEqual(h.status, 0, 'vant health exited ' + h.status + ' on a fresh install: ' +
            h.out.slice(-300));
    });

    // The out-of-band edit: this is the fixture's own write, and nothing in
    // vant performed it. Before a re-anchor it must be treated as a tripwire.
    fs.appendFileSync(IDENTITY, '\n- R42 out-of-band edit (nobody anchored this).\n');
    const editedHash = sha(IDENTITY);

    let refused = null;
    check('R42-P2 an unanchored out-of-band edit refuses `vant start` (tripwire)', () => {
        const r = vant(['start']);
        refused = r;
        assert.notStrictEqual(r.status, 0,
            'vant start exited 0 over a diverged brain: ' + r.out.slice(-400));
        assert.ok(/\[Start\] Not ready:/.test(r.out),
            'no degraded line: ' + r.out.slice(-400));
        assert.ok(!/\[Start\] Ready!/.test(r.out),
            'printed Ready! over a diverged brain: ' + r.out.slice(-400));
    });

    check('R42-P3 re-anchoring the writer\u2019s own change makes start clean again', () => {
        const a = vant(['horcrux', 'anchor', 'r42 pin: deliberate out-of-band edit']);
        assert.strictEqual(a.status, 0, 'anchor failed: ' + a.out.slice(-300));
        assert.ok(/Anchored/.test(a.out), 'anchor did not report: ' + a.out.slice(-300));
        const r = vant(['start']);
        assert.strictEqual(r.status, 0,
            'vant start still refused after re-anchor: ' + r.out.slice(-400));
        assert.ok(/\[Start\] Ready!/.test(r.out), 'no Ready! after a clean re-anchor');
        assert.ok(!/\[Start\] Not ready:/.test(r.out), 'clean run still reported Not ready');
    });

    check('R42-P4 CONTROL: the content is the same in both verdicts (the anchor differed)', () => {
        assert.ok(refused, 'P2 did not run');
        assert.strictEqual(sha(IDENTITY), editedHash,
            'the brain content changed between the refusal and the success - ' +
            'that would mean a re-seed, not a re-anchor');
        assert.ok(fs.readFileSync(IDENTITY, 'utf8').includes('R42 out-of-band edit'),
            'the out-of-band edit did not survive');
    });

    console.log('\n' + passed + ' passed, ' + failed + ' failed');
    if (failed) {
        console.log('\nFailures:');
        for (const f of failures) console.log('  - ' + f);
    }
    process.exit(failed ? 1 : 0);
}

main().catch((e) => {
    console.error('FATAL:', e && e.message ? e.message : e);
    process.exit(1);
});
