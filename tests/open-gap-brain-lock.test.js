#!/usr/bin/env node
/**
 * Brain-lock refresh/release race pins (T1104-VANT-CR3C6).
 *
 * THE GAP: refresh and release both read the lease, then mutate the path
 * without re-checking who owns it now. A stale read can therefore refresh over
 * a peer's newer lease, or release-delete a peer's newer lease. Release also
 * accepted a cached token even when the file token had changed.
 *
 * THE PINS: deterministic fs.readFileSync hook swaps the lease to a peer's
 * fresh lease right after the outer read (the race window). Pre-fix acquire
 * overwrote the peer (state refreshed), and release deleted the peer lease
 * (success released). The guarded re-read must keep the peer lease intact.
 *
 * Run: node tests/open-gap-brain-lock.test.js
 */

'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');

const SCRATCH_BRAIN = require('./scratch-brain').scratchBrain('qc-blrace-' + process.pid.toString(36));
const ROOT = path.resolve(__dirname, '..');
const bl = require(path.join(ROOT, 'lib', 'brain-lock'));
const brain = require(path.join(ROOT, 'lib', 'brain'));

const LEASE_DIR = path.join(brain.getBrainPath(), '..', '.locks');
const LEASE_FILE = path.join(LEASE_DIR, '.lock-' + SCRATCH_BRAIN + '.json');
const GUARD_FILE = LEASE_FILE + '.guard';

let passed = 0;
let failed = 0;
function check(name, ok, detail) {
    if (ok) {
        passed++;
        console.log('  ✓ ' + name);
    } else {
        failed++;
        console.log('  ✗ ' + name + (detail ? ' :: ' + detail : ''));
    }
}

function leaseText(agentId, token, overrides = {}) {
    const body = {
        token,
        agentId,
        timestamp: Date.now(),
        timeout: 60000,
        pid: process.pid,
        hostname: os.hostname(),
        ...overrides
    };
    return JSON.stringify(body, null, 2) + '\n---\n' + token;
}

function readLease() {
    const raw = fs.readFileSync(LEASE_FILE, 'utf8');
    const parts = raw.split('\n---\n');
    return { data: JSON.parse(parts[0]), token: (parts[1] || '').trim() };
}

function clearLease() {
    for (const f of [LEASE_FILE, GUARD_FILE]) {
        try { fs.rmSync(f, { force: true }); } catch (e) { /* already gone */ }
    }
}

/** Replace the lease right after the first lease read returns. */
function swapAfterNextLeaseRead(replacementText) {
    const origRead = fs.readFileSync;
    let fired = false;
    fs.readFileSync = function patchedRead(target, ...args) {
        const result = origRead.call(this, target, ...args);
        if (!fired && path.resolve(String(target)) === path.resolve(LEASE_FILE)) {
            fired = true;
            fs.writeFileSync(LEASE_FILE, replacementText, 'utf8');
        }
        return result;
    };
    return {
        restore() { fs.readFileSync = origRead; },
        get fired() { return fired; }
    };
}

(async () => {
    console.log('\n🔑 BRAIN-LOCK REFRESH/RELEASE RACES\n');

    const prevConfig = {
        MAX_ATTEMPTS: bl.BRAIN_LOCK_CONFIG.MAX_ATTEMPTS,
        BASE_BACKOFF_MS: bl.BRAIN_LOCK_CONFIG.BASE_BACKOFF_MS,
        MAX_BACKOFF_MS: bl.BRAIN_LOCK_CONFIG.MAX_BACKOFF_MS
    };
    bl.BRAIN_LOCK_CONFIG.MAX_ATTEMPTS = 2;
    bl.BRAIN_LOCK_CONFIG.BASE_BACKOFF_MS = 1;
    bl.BRAIN_LOCK_CONFIG.MAX_BACKOFF_MS = 2;

    try {
        fs.mkdirSync(LEASE_DIR, { recursive: true });

        // ---------------------------------------------------------------- R1 ---
        // A stale same-agent read must not refresh over a peer's new lease.
        clearLease();
        fs.writeFileSync(LEASE_FILE, leaseText('agent-A', 'tok-A'), 'utf8');
        const hookR1 = swapAfterNextLeaseRead(leaseText('agent-B', 'tok-B'));
        let r1 = null;
        try {
            r1 = await bl.acquireBrainLockResult('agent-A', 60000, { brain: SCRATCH_BRAIN });
        } finally {
            hookR1.restore();
        }
        const afterR1 = fs.existsSync(LEASE_FILE) ? readLease() : null;
        check('R1 race hook fired on the outer lease read', hookR1.fired === true);
        check('R1 stale refresh does not overwrite the peer lease',
            !!afterR1 && afterR1.data.agentId === 'agent-B' && afterR1.token === 'tok-B'
                && !!r1 && r1.token === null && r1.state === 'held',
            'result=' + JSON.stringify(r1) + ' after=' + JSON.stringify(afterR1 && { agentId: afterR1.data.agentId, token: afterR1.token }));
        check('R1 guard file is cleaned up', !fs.existsSync(GUARD_FILE));

        // ---------------------------------------------------------------- R2 ---
        // A stale release must not delete a peer's new lease.
        clearLease();
        fs.writeFileSync(LEASE_FILE, leaseText('agent-A', 'tok-A'), 'utf8');
        const hookR2 = swapAfterNextLeaseRead(leaseText('agent-B', 'tok-B'));
        let r2 = null;
        try {
            r2 = await bl.releaseBrainLock('agent-A', 'tok-A', { brain: SCRATCH_BRAIN });
        } finally {
            hookR2.restore();
        }
        const afterR2 = fs.existsSync(LEASE_FILE) ? readLease() : null;
        check('R2 race hook fired on the outer lease read', hookR2.fired === true);
        check('R2 stale release leaves the peer lease intact',
            !!afterR2 && afterR2.data.agentId === 'agent-B' && afterR2.token === 'tok-B'
                && !!r2 && r2.success === false && r2.state === 'wrong-agent',
            'result=' + JSON.stringify(r2) + ' after=' + JSON.stringify(afterR2 && { agentId: afterR2.data.agentId, token: afterR2.token }));
        check('R2 guard file is cleaned up', !fs.existsSync(GUARD_FILE));

        // ---------------------------------------------------------------- R3 ---
        // A cached token that no longer matches the file token must not release.
        clearLease();
        const acquired = await bl.acquireBrainLockResult('agent-A', 60000, { brain: SCRATCH_BRAIN });
        fs.writeFileSync(LEASE_FILE, leaseText('agent-A', 'tok-new'), 'utf8');
        const r3 = await bl.releaseBrainLock('agent-A', null, { brain: SCRATCH_BRAIN });
        const afterR3 = fs.existsSync(LEASE_FILE) ? readLease() : null;
        check('R3 stale cached token cannot release a changed lease token',
            !!acquired.token && !!afterR3 && afterR3.data.agentId === 'agent-A' && afterR3.token === 'tok-new'
                && !!r3 && r3.success === false && r3.state === 'token-mismatch',
            'result=' + JSON.stringify(r3) + ' after=' + JSON.stringify(afterR3 && { agentId: afterR3.data.agentId, token: afterR3.token }));
        const released = await bl.releaseBrainLock('agent-A', 'tok-new', { brain: SCRATCH_BRAIN });
        check('R3 matching file token still releases (control)',
            !!released && released.success === true && released.state === 'released' && !fs.existsSync(LEASE_FILE),
            JSON.stringify(released));

        // ---------------------------------------------------------------- R4 ---
        // Control: an uncontended same-agent refresh still works and cleans guard.
        clearLease();
        const first = await bl.acquireBrainLockResult('agent-A', 60000, { brain: SCRATCH_BRAIN });
        const refreshed = await bl.acquireBrainLockResult('agent-A', 60000, { brain: SCRATCH_BRAIN });
        check('R4 healthy same-agent refresh still returns the same token (control)',
            !!first.token && !!refreshed && refreshed.state === 'refreshed' && refreshed.token === first.token
                && !fs.existsSync(GUARD_FILE),
            JSON.stringify({ first, refreshed }));
    } finally {
        bl.BRAIN_LOCK_CONFIG.MAX_ATTEMPTS = prevConfig.MAX_ATTEMPTS;
        bl.BRAIN_LOCK_CONFIG.BASE_BACKOFF_MS = prevConfig.BASE_BACKOFF_MS;
        bl.BRAIN_LOCK_CONFIG.MAX_BACKOFF_MS = prevConfig.MAX_BACKOFF_MS;
        clearLease();
    }

    console.log('\n=== brain-lock races: ' + passed + ' passed, ' + failed + ' failed ===');
    process.exit(failed ? 1 : 0);
})().catch((e) => {
    console.error('SUITE ERROR:', (e && e.stack) || e);
    try { clearLease(); } catch (err) { /* best effort */ }
    process.exit(1);
});
