#!/usr/bin/env node
/**
 * Detached piggyback backup worker (T1253-VANT-A37G3).
 *
 * lib/backup.js spawns this with fixed argv (`--brains a,b`) when the active
 * brain has too many files for an inline gather on a save path. It runs the
 * same piggybackPush() under the cross-process piggyback lock, so several
 * writers that start together still produce at most one backup. Errors are
 * swallowed: a failed background backup never fails the save that scheduled it,
 * and the missing receipt keeps the next save retryable.
 */
'use strict';

const path = require('path');
const os = require('os');

async function main(argv) {
    let raw = '';
    for (let i = 0; i < argv.length; i++) {
        if (argv[i] === '--brains' && argv[i + 1]) { raw = String(argv[++i]); break; }
    }
    const brains = raw.split(',').map((s) => s.trim()).filter((s) => /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(s));
    if (!brains.length) return 0;
    // T1253-VANT-A37G3: yield CPU to the writers that scheduled this backup.
    try { os.setPriority(0, 19); } catch (e) { /* best effort */ }
    try { require(path.join(__dirname, '..', 'lib', 'primitives')).loadEnvFile(); } catch (e) { /* env may already be inherited */ }
    const backup = require(path.join(__dirname, '..', 'lib', 'backup'));
    const inst = backup.getInstance({ schedules: [], activeBrainWatchdog: false });
    try {
        await inst.piggybackPush({ brains, background: true });
    } catch (e) { /* retryable: no receipt was stamped */ }
    return 0;
}

main(process.argv.slice(2)).then((code) => process.exit(code || 0), () => process.exit(0));
