/**
 * Analysis pass 469 (round 53) - the lock that froze its own holder.
 *
 * withLock used to wait by calling the SYNCHRONOUS acquire(), whose wait is an
 * Atomics.wait poll. When a peer held the lock with an async body, the waiter
 * froze the only event loop the holder needed, so the holder could never
 * finish and release. After staleMs + grace the waiter then TOOK OVER A LIVE
 * LOCK: two bodies inside the mutex, i.e. a split-brain write.
 *
 * Measured pre-fix (50ms body, default 500ms wait): 500ms frozen, the second
 * body never ran, 0 heartbeat ticks. Post-fix: ~50-80ms, both bodies run in
 * order, heartbeat keeps ticking, takeovers stay 0.
 *
 * Run: node tests/audit-round53-lock.test.js
 */

'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const lock = require(path.join(ROOT, 'lib', 'lock.js'));

const results = { passed: 0, failed: 0 };
const failures = [];

async function test(name, fn) {
    try {
        await fn();
        results.passed++;
        console.log('  \u2713 ' + name);
    } catch (e) {
        results.failed++;
        failures.push(name + ': ' + (e && e.message ? e.message : e));
        console.log('  \u2717 ' + name + ': ' + (e && e.message ? e.message.split('\n')[0] : e));
    }
}

function assert(cond, msg) { if (!cond) throw new Error(msg || 'assertion failed'); }
function eq(actual, expected, msg) {
    if (actual !== expected) throw new Error((msg || 'mismatch') + ': expected ' + expected + ', got ' + actual);
}

const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'vant-r53-lock-'));
const tick = (ms) => new Promise((r) => setTimeout(r, ms));
let seq = 0;
function lockPath() {
    const p = path.join(scratch, 'r53-' + (++seq) + '.lock');
    try { fs.unlinkSync(p); } catch (e) { /* absent */ }
    return p;
}

/** Plant a lockfile owned by somebody else (a live peer). */
function plantLive(p) {
    fs.writeFileSync(p, JSON.stringify({ pid: process.pid + 1, at: Date.now() }));
}

/** Plant a lockfile whose owner crashed long ago. */
function plantStale(p, ageMs) {
    fs.writeFileSync(p, JSON.stringify({ pid: 999999, at: Date.now() - ageMs }));
    const seconds = (Date.now() - ageMs) / 1000;
    fs.utimesSync(p, seconds, seconds);
}

async function main() {
    console.log('\n\ud83d\udd12 AUDIT ROUND 53 (LOCK WAIT) PINS\n');

    // A contended run: the first holder's body is async (50ms), the second
    // withLock is issued in the SAME tick while the lock is live.
    async function contendedRun() {
        const p = lockPath();
        let ticks = 0;
        const hb = setInterval(() => { ticks++; }, 10);
        const order = [];
        const before = lock.stats();
        const t0 = Date.now();
        const first = lock.withLock(p, async () => {
            order.push('first-in');
            await tick(50);
            order.push('first-out');
            return 'first';
        });
        const second = lock.withLock(p, async () => {
            order.push('second-in');
            await tick(5);
            order.push('second-out');
            return 'second';
        });
        const out = await Promise.all([first, second]);
        const elapsed = Date.now() - t0;
        clearInterval(hb);
        return { p, ticks, order, out, elapsed, before, after: lock.stats() };
    }

    // ---------------------------------------------------------------- L1
    await test('L1: a contended withLock waits for the holder instead of refusing it', async () => {
        const run = await contendedRun();
        eq(run.out[0], 'first', 'first body result');
        eq(run.out[1], 'second', 'second body result (pre-fix this was an aborted refusal)');
        assert(run.order.join(',') === 'first-in,first-out,second-in,second-out',
            'bodies did not serialize in acquisition order: ' + run.order.join(','));
        eq(run.after.takeovers, run.before.takeovers, 'the waiter took over a live lock');
        assert(run.after.holdMsMax >= 40, 'hold time was not recorded (max ' + run.after.holdMsMax + 'ms)');
    });

    // ---------------------------------------------------------------- L1b
    await test('L1b: the event loop keeps running while a withLock waits', async () => {
        const run = await contendedRun();
        assert(run.elapsed < 400, 'the contended wait took ' + run.elapsed + 'ms for a 50ms body');
        // (2026-12-13) The property is RUNNING vs FROZEN: the pre-fix wait froze
        // the loop for 500ms and took 0 ticks. The old threshold of 4 sampled a
        // 10ms heartbeat on a shared runner and answered 3 ticks in 143ms on CI
        // shard 6 while the loop was demonstrably running, so it graded
        // scheduler jitter, not the freeze. 2 still cannot be reached by a
        // frozen loop.
        assert(run.ticks >= 2,
            'the event loop was frozen during the wait (' + run.ticks + ' heartbeat ticks in ' + run.elapsed + 'ms)');
    });

    // ---------------------------------------------------------------- L2
    await test('L2: one busy withLock records ONE held refusal, not one per poll', async () => {
        const p = lockPath();
        plantLive(p);
        const before = lock.stats();
        const res = await lock.withLock(p, () => { throw new Error('body must not run'); }, { waitMs: 80 });
        const after = lock.stats();
        assert(res && res.ok === false && res.aborted === true,
            'a fail-closed refusal did not abort: ' + JSON.stringify(res));
        eq(res.reason, 'held', 'refusal reason');
        eq(after.held - before.held, 1, 'held refusals counted for one call');
        eq(after.bodiesRun, before.bodiesRun, 'the body ran without the lock');
        fs.unlinkSync(p);
    });

    // ---------------------------------------------------------------- L3
    await test('L3: withLockSync still waits and refuses synchronously', async () => {
        const p = lockPath();
        plantLive(p);
        const before = lock.stats();
        const t0 = Date.now();
        const res = lock.withLockSync(p, () => 'never', { waitMs: 70 });
        const elapsed = Date.now() - t0;
        assert(res && res.ok === false && res.aborted === true,
            'withLockSync did not refuse a live peer lock: ' + JSON.stringify(res));
        assert(elapsed >= 50, 'withLockSync returned before its wait budget (' + elapsed + 'ms)');
        eq(lock.stats().held - before.held, 1, 'withLockSync refusal not counted once');
        fs.unlinkSync(p);
    });

    // ---------------------------------------------------------------- L4
    await test('L4: a genuinely stale lock is still reclaimed', async () => {
        const p = lockPath();
        plantStale(p, 60000);
        let ran = false;
        const out = await lock.withLock(p, () => { ran = true; return 'ok'; },
            { staleMs: 1000, graceMs: 500 });
        eq(out, 'ok', 'stale lock was not reclaimed');
        assert(ran, 'the body did not run after the takeover');
        assert(!fs.existsSync(p), 'the reclaimed lockfile was not released');
    });

    // ---------------------------------------------------------------- L5
    await test('L5: an uncontended sync body still runs before withLock returns', async () => {
        const p = lockPath();
        let ran = false;
        const promise = lock.withLock(p, () => { ran = true; return 'sync'; });
        assert(ran, 'an uncontended sync body is no longer run synchronously');
        eq(await promise, 'sync', 'sync body result');
        assert(!fs.existsSync(p), 'the uncontended lockfile was not released');
    });

    console.log('\n' + (results.failed === 0 ? '=== round 53 lock wait: all pins passed ===' : '=== round 53 lock wait: ' + results.failed + ' FAILED ==='));
    for (const f of failures) console.log('  - ' + f);
    try { fs.rmSync(scratch, { recursive: true, force: true }); } catch (e) { /* residue */ }
    process.exit(results.failed === 0 ? 0 : 1);
}

main().catch((e) => {
    console.error('round 53 lock suite crashed:', e && e.stack ? e.stack : e);
    process.exit(1);
});
