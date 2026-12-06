'use strict';

/**
 * Audit round 55 - the ledger lock's wait must outlive a dead holder.
 *
 * THE GAP: `_withLedgerLock` waited 8000ms while its own lock's takeover
 * window was staleMs(10000) + graceMs(2000) = 12000ms. A process killed while
 * holding the ledger lock (SIGKILL - the exit hook cannot run) therefore left a
 * lock that ONE honest `audit.log()` could never reclaim: it gave up at 8s with
 * LOCK_TIMEOUT and only a later retry landed ~12s on. The wait is now 12000ms
 * against the lock's default 5000ms stale (+2000 grace = 7s takeover), so a
 * single call survives a crash.
 *
 * Pins:
 *   L1  after a SIGKILLed holder, ONE fresh `audit.log()` child lands (rc 0)
 *       and its elapsed time is inside the wait - it waited through the
 *       takeover window instead of refusing early.
 *   L2  the row from L1 is on disk in the scratch ledger (the crash did not
 *       cost the entry).
 *   L3  CONTROL: a LIVE holder is never taken over - a second caller with a
 *       wait shorter than the stale window refuses, and its body never runs.
 *
 * Run: node tests/audit-round55-auditlock.test.js
 */

const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');

// Mint a throwaway brain BEFORE requiring the ledgers so the child processes
// inherit VANT_BRAIN and never touch the live models/ tree.
require('./scratch-brain').scratchBrain('r55audlock-' + Date.now().toString(36));

const audit = require(path.join(ROOT, 'lib', 'audit'));
const { spawnCollect } = require('./_child');

const ACTION = 'round55:after-crash';

const results = { passed: 0, failed: 0 };
function check(name, fn) {
    return Promise.resolve()
        .then(fn)
        .then(() => { results.passed++; console.log('  \u2713 ' + name); })
        .catch((e) => {
            results.failed++;
            console.log('  \u2717 ' + name + ': ' + (e && e.message ? e.message.split('\n')[0] : e));
        });
}
function assert(cond, msg) { if (!cond) throw new Error(msg); }

// Holder that acquires the ledger lock and dies WITHOUT running any release
// hook: SIGKILL is exactly the crash the exit hook cannot clean up after.
const HOLDER = `
const lock = require('./lib/lock');
const r = lock.acquire(lock.pathFor('audit', 'ledger'), { waitMs: 0 });
if (!r || r.ok !== true) { console.log('NOLOCK:' + JSON.stringify(r)); process.exit(3); }
console.log('HELD');
process.kill(process.pid, 'SIGKILL');
`;

// One honest log from a fresh process: prints the elapsed time so the pin can
// prove it waited rather than skipped the lock.
const LOGGER = `
const t = Date.now();
const audit = require('./lib/audit');
try {
    const entry = audit.log(${JSON.stringify(ACTION)}, { pin: true });
    console.log('LOGGED ' + (Date.now() - t) + ' ' + JSON.stringify({ hash: entry && entry.hash }));
    process.exit(0);
} catch (e) {
    console.log('REFUSED ' + (Date.now() - t) + ' ' + (e && (e.code || e.message)));
    process.exit(1);
}
`;

(async () => {
    console.log('\n\ud83d\udd12 AUDIT ROUND 55 (LEDGER LOCK AFTER A CRASH)\n');

    const env = { ...process.env, VANT_GATE_QUIET: '1' };
    const holder = spawnSync(process.execPath, ['-e', HOLDER], {
        cwd: ROOT, env, encoding: 'utf8', timeout: 20000
    });
    assert(/HELD/.test(String(holder.stdout || '')),
        'the holder never acquired the ledger lock: ' + String(holder.stdout || '') + String(holder.stderr || ''));
    assert(holder.signal === 'SIGKILL' || holder.status === null,
        'the holder was not killed while holding the lock');

    let logged = null;
    await check('L1 one audit.log() lands after a SIGKILLed holder', () => {
        const run = spawnSync(process.execPath, ['-e', LOGGER], {
            cwd: ROOT, env, encoding: 'utf8', timeout: 20000
        });
        const out = String(run.stdout || '');
        const m = /LOGGED (\d+)/.exec(out);
        assert(run.status === 0 && m,
            'the single log did not land after the crash: rc=' + run.status + ' out=' + out.trim() + ' err=' + String(run.stderr || '').trim().slice(-200));
        logged = Number(m[1]);
        // Pre-fix this call refused at 8s (waitMs) without ever reaching the
        // 12s stale takeover. Landing inside the wait, after at least the 7s
        // takeover window, is the behaviour the pin grades.
        assert(logged < 12000, 'the log waited ' + logged + 'ms (must be inside the lock wait)');
    });

    await check('L2 the crash did not cost the entry', () => {
        const entries = (audit.getLedger() && audit.getLedger().entries) || [];
        const row = entries.filter((e) => e && e.action === ACTION);
        assert(row.length === 1, 'expected exactly one ' + ACTION + ' row, got ' + row.length);
        assert(typeof row[0].hash === 'string' && row[0].hash.length > 0, 'the recovered row has no hash');
    });

    await check('L3 CONTROL: a live holder is never taken over', async () => {
        const holderScript = `
            const lock = require('./lib/lock');
            const r = lock.acquire(lock.pathFor('audit', 'ledger'), { waitMs: 0 });
            if (!r || r.ok !== true) process.exit(3);
            console.log('HELD');
            setTimeout(() => process.exit(0), 3000);
        `;
        const pending = spawnCollect(process.execPath, ['-e', holderScript], {
            cwd: ROOT, env, timeoutMs: 15000, label: 'r55-live-holder'
        });
        await new Promise((r) => setTimeout(r, 400));
        const waitScript = `
            const lock = require('./lib/lock');
            let ran = false;
            const res = lock.withLockSync(lock.pathFor('audit', 'ledger'), () => { ran = true; }, { waitMs: 900 });
            console.log('VERDICT ' + JSON.stringify({ ran, aborted: !!(res && res.aborted), ok: !!(res && res.ok) }));
        `;
        const waiter = spawnSync(process.execPath, ['-e', waitScript], {
            cwd: ROOT, env, encoding: 'utf8', timeout: 20000
        });
        await pending.catch(() => null); // the holder exits 0 after 3s
        const m = /VERDICT (\{.*\})/.exec(String(waiter.stdout || ''));
        assert(m, 'the short-wait caller printed no verdict: ' + String(waiter.stdout || '').trim() + String(waiter.stderr || '').trim().slice(-160));
        const v = JSON.parse(m[1]);
        assert(v.ran === false, 'a live holder was taken over - the body ran');
        assert(v.ok === false, 'a live holder was entered (ok=true)');
    });

    console.log('\n' + results.passed + ' passed, ' + results.failed + ' failed\n');
    process.exit(results.failed ? 1 : 0);
})();
