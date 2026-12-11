#!/usr/bin/env node
/**
 * Round 58 — the lock audit must fail on a code defect, not on a test's corpse.
 *
 * THE GAP (round-57 sweep item 8): tests/scratch-brain.js mints real
 * directories under models/private and reaps them on exit, but a killed suite
 * (SIGKILL, runner restart) leaves the directory and its `.locks/` behind.
 * `scripts/audit-locks.js` counted every leftover `.lock` as a leak, so after
 * the forum suite was killed this audit failed with
 *   `code=1 .locks/stream__forum_pub.lock, models/private/forum-dec-…`
 * and tests/audit-round50-ledger P7 stayed red until the dirs were deleted by
 * hand. A gate must not report residue as a code defect.
 *
 * THE FIX: the tolerance is the `.vant-scratch` MARKER that
 * tests/scratch-brain.js writes (no production brain ever carries it) - not a
 * name pattern and not a blanket `models/private` exception. A lock under any
 * unmarked brain, or under a global root, still fails.
 *
 * Pins:
 *   S1  a marked scratch brain's leftover lock is tolerated (exit 0, named)
 *   S2  CONTROL: an unmarked brain's lock is still a leak (exit 1, named)
 *   S3  CONTROL: a clean tree passes
 *
 * Run: node tests/audit-round58-lockaudit.test.js
 */

'use strict';

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const SCRIPT = path.join(ROOT, 'scripts', 'audit-locks.js');
const PRIVATE = path.join(ROOT, 'models', 'private');
const TAG = Date.now().toString(36);
const SCRATCH = path.join(PRIVATE, 'r58audit-scratch-' + TAG);
const REALISH = path.join(PRIVATE, 'r58audit-leaf-' + TAG);

let passed = 0, failed = 0;
const failures = [];

function check(name, fn) {
    try {
        fn();
        passed++;
        console.log('  \u2713 ' + name);
    } catch (e) {
        failed++;
        failures.push(name + ': ' + (e && e.message ? e.message : e));
        console.log('  \u2717 ' + name + ': ' + (e && e.message ? e.message.split('\n')[0] : e));
    }
}

function assert(cond, msg) { if (!cond) throw new Error(msg); }

/** Run the real audit; never throw on a non-zero exit. */
function audit() {
    try {
        const out = execFileSync(process.execPath, [SCRIPT], {
            cwd: ROOT, encoding: 'utf8', timeout: 60000,
            env: { ...process.env, VANT_BRAIN: '' }
        });
        return { code: 0, out: String(out) };
    } catch (e) {
        return {
            code: typeof e.status === 'number' ? e.status : 1,
            out: String(e.stdout || '') + String(e.stderr || '')
        };
    }
}

function lockIn(dir, name) {
    const locks = path.join(dir, '.locks');
    fs.mkdirSync(locks, { recursive: true });
    fs.writeFileSync(path.join(locks, name), 'lock\n');
}

function cleanup() {
    for (const d of [SCRATCH, REALISH]) {
        try { fs.rmSync(d, { recursive: true, force: true }); } catch (e) { /* absent */ }
    }
}

console.log('\n\ud83d\udd10 ROUND 58 (LOCK AUDIT RESIDUE) PINS\n');
cleanup();

try {
    // ---------------------------------------------------------------- S1
    check('S1: a .vant-scratch-marked test brain\'s leftover lock is tolerated', () => {
        fs.mkdirSync(SCRATCH, { recursive: true });
        fs.writeFileSync(path.join(SCRATCH, '.vant-scratch'),
            'scratch brain minted by tests/scratch-brain.js\n');
        lockIn(SCRATCH, 'stream__round58.lock');

        const r = audit();
        assert(r.code === 0, 'the audit failed on scratch residue (rc ' + r.code + '): ' + r.out.slice(-400));
        // The count is not pinned to 1: another suite in the same shard may
        // leave its own marked scratch brain behind, and that residue is
        // exactly what this pin exists to keep visible, not to fail on. S1's
        // own path is named below, so a pin that never fires is impossible.
        assert(/tolerated scratch locks:\s+[1-9]\d*/.test(r.out),
            'the tolerated lock was not reported (residue must stay visible): ' + r.out.slice(-400));
        assert(r.out.indexOf('r58audit-scratch') !== -1,
            'the tolerated lock was not named');
        assert(/leaked lockfiles:\s+0/.test(r.out),
            'a tolerated lock was also counted as a leak');
    });

    // ---------------------------------------------------------------- S2
    check('S2 CONTROL: an unmarked brain\'s lock is still a leak', () => {
        fs.mkdirSync(REALISH, { recursive: true }); // no .vant-scratch marker
        lockIn(REALISH, 'stream__round58.lock');

        const r = audit();
        assert(r.code === 1, 'the audit passed a lock in an unmarked brain (rc ' + r.code + ')');
        assert(/leaked lockfile\(s\)/.test(r.out), 'the leak was not named: ' + r.out.slice(-400));
        assert(r.out.indexOf('r58audit-leaf') !== -1, 'the leaked path was not named');
    });

    // ---------------------------------------------------------------- S3
    check('S3 CONTROL: a clean tree passes', () => {
        cleanup();
        const r = audit();
        assert(r.code === 0, 'a clean tree failed the audit (rc ' + r.code + '): ' + r.out.slice(-400));
        assert(/LOCK-AUDIT PASS/.test(r.out), 'no pass line on a clean tree');
        assert(/leaked lockfiles:\s+0/.test(r.out), 'clean tree reports leaks');
    });
} finally {
    cleanup();
}

console.log('\n=== round 58 lock audit: ' + passed + ' passed, ' + failed + ' failed ===\n');
if (failed) {
    console.log('Failures:');
    for (const f of failures) console.log('  - ' + f);
}
process.exit(failed ? 1 : 0);
