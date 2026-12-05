#!/usr/bin/env node
/**
 * Lock STALE-GRACE pins (2026-12-04).
 *
 * The mutex used to treat AGE as DEATH: any lockfile older than staleMs was
 * taken over, so a holder whose body outlived that window was entered by a
 * contender (a silent lost update). Two liveness probes were built and both
 * were reverted — a pid check (it made `habitat`/`agents` fail-closed saves
 * refuse, `b99ba8fb` -> `c04bffab`) and a heartbeat worker thread (it perturbed
 * a live child's async save past a peer's 8s window in the same e2e).
 *
 * What ships is the smallest rule that narrows the window without adding a
 * failure mode: takeover needs mtime older than staleMs + graceMs (default
 * 2000ms). Nothing new can refuse; recovery from a crash is bounded and ~2s
 * later than before.
 *
 *   G1 the grace is an OPTION: graceMs 0 restores the old instant takeover.
 *   G2 cross-process, a body outliving staleMs inside the grace keeps its lock
 *      (contender refused `held`), and the lock is free the moment it ends.
 *   G3 a SIGKILLed holder is still recovered, bounded by staleMs + grace
 *      (measured: the contender wins inside 5s with a 600ms stale + 2s grace).
 *
 * Run: node tests/lock-stale-grace.test.js
 */

'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const lock = require(path.join(ROOT, 'lib', 'lock'));

const results = { passed: 0, failed: 0 };
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'vant-lock-grace-'));
const p = (n) => path.join(scratch, n);

function report(name, r) {
    if (r === true || (r && r.success)) {
        results.passed++;
        console.log('  \u2713 ' + name);
    } else {
        results.failed++;
        console.log('  \u2717 ' + name + ': ' + ((r && r.error) || 'assertion failed'));
    }
}

const syncPins = [];
function test(name, fn) { syncPins.push({ name, fn }); }

const LOCK_MOD = JSON.stringify(path.join(ROOT, 'lib', 'lock'));

function backdate(file, ms) {
    const t = new Date(Date.now() - ms);
    fs.utimesSync(file, t, t);
}

/** A child that holds the lock in a SYNC body for holdMs, announcing itself. */
function holdChild(lockPath, staleMs, holdMs) {
    const src = `
        const lock = require(${LOCK_MOD});
        lock.withLockSync(${JSON.stringify(lockPath)}, () => {
            process.stdout.write('inside\\n');
            const end = Date.now() + ${Number(holdMs)};
            while (Date.now() < end) { /* sync body */ }
            return { ok: true };
        }, { staleMs: ${Number(staleMs)}, waitMs: 0 });
        process.exit(0);
    `;
    const child = spawn(process.execPath, ['-e', src], { cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'] });
    const killer = setTimeout(() => child.kill('SIGKILL'), 30000);
    let out = '';
    child.stdout.on('data', (d) => { out += d; });
    const done = new Promise((resolve) => child.on('close', (code, signal) => {
        clearTimeout(killer);
        resolve({ code, signal, out });
    }));
    return { child, done, get out() { return out; } };
}

// ---- G1 -------------------------------------------------------------------
test('G1 graceMs is an option: 0 restores the instant takeover', () => {
    const lockPath = p('g1.lock');
    fs.writeFileSync(lockPath, JSON.stringify({ pid: process.pid, at: Date.now() }));
    backdate(lockPath, 600); // past staleMs 300, inside the default grace
    const withGrace = lock.acquire(lockPath, { staleMs: 300, waitMs: 0 });
    const withoutGrace = lock.acquire(lockPath, { staleMs: 300, graceMs: 0, waitMs: 0 });
    if (withoutGrace.ok) lock.release(lockPath);
    return {
        success: withGrace.ok === false && withoutGrace.ok === true,
        error: 'graceMs is not honoured: default=' + JSON.stringify(withGrace) + ' graceMs0=' + JSON.stringify(withoutGrace)
    };
});

// ---- G2 (async) -----------------------------------------------------------
async function g2() {
    const lockPath = p('g2.lock');
    const holder = holdChild(lockPath, 300, 1200);
    const end = Date.now() + 5000;
    while (Date.now() < end && !/inside/.test(holder.out)) await new Promise((r) => setTimeout(r, 20));
    if (!/inside/.test(holder.out)) return { success: false, error: 'the holder never entered its body' };
    const contended = lock.acquire(lockPath, { staleMs: 300, waitMs: 800 });
    const refused = contended.ok === false && contended.reason === 'held';
    const finished = await holder.done;
    const after = lock.acquire(lockPath, { staleMs: 300, waitMs: 3000 });
    if (after.ok) lock.release(lockPath);
    if (finished.code !== 0) return { success: false, error: 'holder child failed: code ' + finished.code + ' signal ' + finished.signal };
    return {
        success: refused && after.ok === true,
        error: 'contender saw ' + JSON.stringify(contended) + ' (wanted reason "held"); post-release acquire ' + JSON.stringify(after)
    };
}

// ---- G3 (async) -----------------------------------------------------------
async function g3() {
    const lockPath = p('g3.lock');
    const holder = holdChild(lockPath, 600, 20000);
    const end = Date.now() + 5000;
    while (Date.now() < end && !/inside/.test(holder.out)) await new Promise((r) => setTimeout(r, 20));
    if (!/inside/.test(holder.out)) return { success: false, error: 'the holder never entered its body' };
    holder.child.kill('SIGKILL'); // no exit hook, no finally: a real crash
    await holder.done;
    const t0 = Date.now();
    const r = lock.acquire(lockPath, { staleMs: 600, waitMs: 6000 }); // 600 + 2000 grace = 2600ms
    const elapsed = Date.now() - t0;
    if (r.ok) lock.release(lockPath);
    return {
        success: r.ok === true && elapsed < 5000,
        error: 'a dead holder was not reclaimed inside the bound: ' + JSON.stringify(r) + ' after ' + elapsed + 'ms (staleMs 600 + grace 2000)'
    };
}

(async () => {
    console.log('\n\u{1F510} LOCK STALE-GRACE PINS\n');
    for (const pin of syncPins) {
        try { report(pin.name, pin.fn()); } catch (e) { report(pin.name, { success: false, error: e.message }); }
    }
    report('G2 a body outliving staleMs inside the grace keeps its lock (cross-process)', await g2());
    report('G3 a SIGKILLed holder is still recovered, bounded by staleMs + grace', await g3());
    try { fs.rmSync(scratch, { recursive: true, force: true }); } catch (e) { /* scratch */ }
    console.log('\n--- RESULTS ---\n');
    console.log('  Passed:  ' + results.passed);
    console.log('  Failed:  ' + results.failed);
    process.exit(results.failed > 0 ? 1 : 0);
})();
