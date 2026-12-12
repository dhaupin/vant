#!/usr/bin/env node
/**
 * Orphaned work is reclaimable: the brain WRITE LEASE half of vant#640.
 *
 * ALREADY LANDED (01e0943e): lib/orphan-reaper.js reclaims escrow holds, in-
 * flight traveler claims and mutex lockfiles by LIVENESS, and
 * tests/orphan-reaper.test.js owns those pins (P1-P4). The reaper's lock lane
 * covers lib/lock.js mutexes only; it does not grade the authorization lease
 * in lib/brain-lock.js, which answers "who may write this brain".
 *
 * THE GAP, MEASURED ON THIS TREE BEFORE THIS CHANGE. A lease body carries
 * `pid` + `hostname`, but `_leaseVerdict()` graded it by its TTL alone. With a
 * dead owner pid on THIS host and a 1-hour TTL (3600000 ms):
 *
 *   status  { state:'valid', valid:true, stale:false, reason:null }
 *   acquire { token:null, state:'held', reason:'lease-held-by-peer' }
 *           after 5 attempts / 1570 ms
 *
 * so a killed session blocked every next session for up to a full hour
 * (default TTL) with no reclaim path that used the pid it had written.
 *
 * THE FIX: `_ownerAlive()` answers true / false / null from `pid` + `hostname`.
 * Only a LOCAL, recorded pid is judged (`ESRCH` = gone, `EPERM` = alive); a
 * lease from another hostname, or one written before the field existed, is
 * `null` and keeps its TTL bound exactly as before. A `false` grades the lease
 * `stale` with `reason:'owner-gone'`, so `isLockValid()` is false, the existing
 * contended takeover path reclaims it, and `brainLockStatus()` says why.
 *
 * PINS
 *   H1 (behavioural) a dead local owner's lease is STALE / owner-gone
 *   H2 (behavioural) the next session takes it over and the old token cannot
 *                    release what it no longer owns
 *   H3 (CONTROL) a LIVE owner's lease is untouchable, however new it is
 *   H4 (CONTROL, compatibility) a remote host and a pre-field lease are never
 *      judged: TTL still bounds them
 *   H5 (idempotent + read-only) status changes nothing on disk, and a repeat
 *      acquire refreshes the same lease instead of duplicating it
 *
 * DISCRIMINATION, stated honestly. Measured on the reverted lib/brain-lock.js:
 * 0 passed, 6 failed. H1 and H2 fail on BEHAVIOUR (the same dead lease answers
 * `valid:true`, and the peer is `held` after 1592 ms). H3, H4 and H5 also fail
 * there, but for a SHAPE reason: they assert `ownerAlive`/`ownerPid`, which the
 * old module does not publish. Their behavioural half - a live lease reads
 * valid and refuses the peer, a remote/pre-field lease keeps its TTL, grading
 * writes nothing - holds on BOTH trees. So H3/H4/H5 are the controls that the
 * fix must not break, and H1/H2 are the flips.
 *
 * Run: node tests/orphaned-holds.test.js
 */

'use strict';

const SCRATCH_BRAIN = require('./scratch-brain').scratchBrain('rb-orphaned-holds-' + process.pid.toString(36));
const cp = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const bl = require(path.join(ROOT, 'lib', 'brain-lock'));
const brain = require(path.join(ROOT, 'lib', 'brain'));

// The lease root is <brain path>/../.locks: models/private/.locks/.lock-<brain>.json
const LEASE_DIR = path.join(brain.getBrainPath(), '..', '.locks');
const LEASE_FILE = path.join(LEASE_DIR, '.lock-' + SCRATCH_BRAIN + '.json');

const results = { passed: 0, failed: 0 };
function report(name, ok, err) {
    if (ok) { results.passed++; console.log('  \u2713 ' + name); }
    else { results.failed++; console.log('  \u2717 ' + name + ': ' + (err === undefined ? 'assertion failed' : err)); }
}

function clearLease() {
    fs.mkdirSync(LEASE_DIR, { recursive: true });
    try { fs.rmSync(LEASE_FILE, { recursive: true, force: true }); } catch (e) { /* already gone */ }
}

function writeLease(overrides) {
    const body = Object.assign({
        token: 'tok-dead',
        agentId: 'dead-agent',
        timestamp: Date.now(),
        timeout: 3600000,
        pid: process.pid,
        hostname: os.hostname()
    }, overrides || {});
    fs.mkdirSync(LEASE_DIR, { recursive: true });
    fs.writeFileSync(LEASE_FILE, JSON.stringify(body, null, 2) + '\n---\n' + body.token);
    return body;
}

function readDisk() {
    try { return fs.readFileSync(LEASE_FILE, 'utf8'); } catch (e) { return null; }
}

/** A pid that is certainly dead: a child that exited, reaped by spawnSync. */
function deadPid() {
    const run = cp.spawnSync(process.execPath, ['-e', 'process.exit(0)'], { timeout: 30000 });
    if (!run.pid) throw new Error('could not mint a dead pid');
    return run.pid;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

(async () => {
    console.log('\n\ud83d\udd51 ORPHANED LEASE RECLAIM (vant#640)\n');

    // ------------------------------------------------------------------ H1 ---
    // A dead owner on this host is a proven fact. Pre-fix: the same lease read
    // `valid:true` for its whole 3,600,000 ms.
    {
        clearLease();
        const gone = deadPid();
        writeLease({ pid: gone });
        const s = bl.brainLockStatus();
        report('H1 a dead owner\'s lease is STALE with reason owner-gone, not valid',
            !!s && s.valid === false && s.state === 'stale' && s.stale === true
            && s.reason === 'owner-gone' && s.ownerPid === gone && s.ownerAlive === false
            && s.agentId === 'dead-agent' && s.timeout === 3600000,
            JSON.stringify(s));
    }

    // ------------------------------------------------------------------ H2 ---
    // The reclaim rides the existing takeover path: the next session gets a
    // real token, the lease names IT, and the dead token cannot release it.
    {
        const s0 = bl.brainLockStatus();
        const t0 = Date.now();
        const got = await bl.acquireBrainLockResult('next-session', 60000);
        const waited = Date.now() - t0;
        const body = readDisk() || '';
        const oldRelease = await bl.releaseBrainLock('dead-agent', 'tok-dead');
        const s1 = bl.brainLockStatus();
        report('H2 the next session takes a dead owner\'s lease over (no wait, real token, lease names it)',
            !!s0 && s0.stale === true
            && !!got && typeof got.token === 'string' && got.token.length > 0
            && got.state === 'acquired' && waited < 1500
            && /next-session/.test(body) && !/tok-dead/.test(body)
            && !!s1 && s1.agentId === 'next-session' && s1.ownerAlive === true
            && !!oldRelease && oldRelease.success === false,
            JSON.stringify({ s0, got, waited, oldRelease, s1 }));
        // H5 (part 1): a repeat acquire by the SAME holder refreshes, never
        // duplicates - and status stayed read-only along the way.
        const again = await bl.acquireBrainLockResult('next-session', 60000);
        report('H5 (part 1) a repeat acquire refreshes the taken-over lease instead of duplicating it',
            !!again && again.token === got.token && again.state === 'refreshed'
            && fs.existsSync(LEASE_FILE),
            JSON.stringify({ first: got && got.state, again }));
        if (got && got.token) await bl.releaseBrainLock('next-session', got.token);
        clearLease();
    }

    // ------------------------------------------------------------------ H3 ---
    // CONTROL: a live owner is never judged, however new its lease.
    {
        // A real child, held open and killed in `finally`.
        const holder = cp.spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], { stdio: 'ignore' });
        const killer = setTimeout(() => { try { holder.kill('SIGKILL'); } catch (e) { /* gone */ } }, 60000);
        try {
            const end = Date.now() + 10000;
            let alive = false;
            while (Date.now() < end) {
                try { process.kill(holder.pid, 0); alive = true; break; } catch (e) { await sleep(20); }
            }
            clearLease();
            writeLease({ agentId: 'live-agent', token: 'tok-live', pid: holder.pid });
            const s = bl.brainLockStatus();
            const peer = await bl.acquireBrainLockResult('peer-agent', 3000);
            report('H3 CONTROL: a live owner\'s lease stays valid and the peer is refused',
                alive && !!s && s.valid === true && s.state === 'valid' && s.ownerAlive === true
                && !!peer && peer.token === null && peer.state === 'held' && peer.holder === 'live-agent'
                && !!readDisk(),
                JSON.stringify({ alive, s, peer }));
        } finally {
            clearTimeout(killer);
            try { holder.kill('SIGKILL'); } catch (e) { /* gone */ }
            await new Promise((r) => holder.once('exit', r));
            clearLease();
        }
    }

    // ------------------------------------------------------------------ H4 ---
    // CONTROL (compatibility): only a local, recorded pid is proof. A lease
    // from another host, and one written before `hostname` existed, keep the
    // TTL bound they always had - and say that they were not judged.
    {
        clearLease();
        const gone = deadPid();
        writeLease({ pid: gone, hostname: 'some-other-host.invalid' });
        const remote = bl.brainLockStatus();
        clearLease();
        const legacyBody = writeLease({ pid: gone });
        delete legacyBody.hostname;
        fs.writeFileSync(LEASE_FILE, JSON.stringify(legacyBody, null, 2) + '\n---\n' + legacyBody.token);
        const legacy = bl.brainLockStatus();
        const peer = await bl.acquireBrainLockResult('peer-agent', 1500);
        report('H4 CONTROL: a remote-host and a pre-field lease are never judged (ownerAlive null, TTL still bounds them)',
            !!remote && remote.valid === true && remote.state === 'valid' && remote.ownerAlive === null
            && !!legacy && legacy.valid === true && legacy.state === 'valid' && legacy.ownerAlive === null
            && !!peer && peer.token === null,
            JSON.stringify({ remote, legacy, peer }));
        clearLease();
    }

    // ------------------------------------------------------------------ H5b ---
    // Idempotent and read-only: grading a lease writes nothing, and grading it
    // twice answers the same thing (a reclaim pass may run twice).
    {
        clearLease();
        const gone = deadPid();
        writeLease({ pid: gone });
        const before = readDisk();
        const a = bl.brainLockStatus();
        const mid = readDisk();
        const b = bl.brainLockStatus();
        const after = readDisk();
        report('H5 (part 2) grading a dead lease is read-only and idempotent',
            before === mid && mid === after
            && !!a && !!b && JSON.stringify({ s: a.state, r: a.reason }) === JSON.stringify({ s: b.state, r: b.reason })
            && a.ownerPid === gone && b.ownerPid === gone,
            JSON.stringify({ changed: before !== after, a, b }));
        clearLease();
    }

    console.log('\n=== orphaned lease reclaim: ' + results.passed + ' passed, ' + results.failed + ' failed ===');
    process.exit(results.failed > 0 ? 1 : 0);
})().catch((e) => {
    console.error('SUITE ERROR:', (e && e.stack) || e);
    process.exit(1);
});
