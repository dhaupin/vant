#!/usr/bin/env node
/**
 * Multi-process concurrency pins (concurrency pass).
 *
 * The lock mutex's stale branch used to treat AGE as DEATH: any lockfile whose
 * mtime was older than staleMs was taken over, so a holder whose BODY outlived
 * staleMs was indistinguishable from a crashed one. Measured before the fix:
 * owner held 1500ms with staleMs 600, the contender entered the body at 614ms
 * and both wrote — a silent lost update, the one thing the mutex exists to
 * prevent. A heartbeat timer cannot help, because the real bodies
 * (state-store persistMerged, teams, habitat, agents, config, auth) are
 * SYNCHRONOUS: no timer can run inside them.
 *
 * THE ACCEPTED RISK (read this before "fixing" M1 again): a pid-liveness wait
 * was built for exactly this and then REVERTED. `habitat` and `agents` save
 * through withLock with {staleMs:10000, waitMs:8000} and fail closed when the
 * lock reads as held, so a lockfile left by a still-running process made a
 * legitimate second process refuse its own save — measured, not theorised:
 * tests/habitat-token.test.js's Bearer pin went red ("org-http workspace from
 * TOKEN subject, got: null") on every CI shard. A mutex whose liveness rule
 * makes correct cross-process saves fail is worse than the window it closes,
 * so the age rule stands until the mutex grows a real lease (heartbeat plus a
 * takeover handshake). M1 asserts the CURRENT behaviour and is the alarm that
 * fires when someone changes it.
 *
 *   M1 (ACCEPTED RISK) a live holder that outlives staleMs IS entered alongside.
 *   M2 (ctrl)  a SIGKILLed holder is still recovered by a contender.
 *   M3 (ctrl)  N writers x R rounds are serialized with no lost row.
 *   M4 (ctrl)  a reader never observes a partial/empty file during atomic
 *              writes (temp+rename holds cross-process).
 *
 * Run: node tests/concurrency-multiprocess.test.js
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

require('./scratch-brain').scratchBrain('qc-concurrency');

const ROOT = path.resolve(__dirname, '..');
const lock = require(path.join(ROOT, 'lib', 'lock'));

const results = { passed: 0, failed: 0 };
const suite = [];
function test(name, fn) { suite.push({ name, fn }); }

const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'vant-concurrency-'));
const p = (name) => path.join(scratch, name);

const LOCK_MOD = JSON.stringify(path.join(ROOT, 'lib', 'lock'));
const PRIM_MOD = JSON.stringify(path.join(ROOT, 'lib', 'primitives'));

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Poll a file's lines until they satisfy `pred`, or the deadline passes. */
async function waitFor(file, pred, timeoutMs) {
    const end = Date.now() + timeoutMs;
    while (Date.now() < end) {
        const lines = fs.existsSync(file) ? fs.readFileSync(file, 'utf8').split('\n').filter(Boolean) : [];
        if (pred(lines)) return lines;
        await sleep(10);
    }
    return fs.existsSync(file) ? fs.readFileSync(file, 'utf8').split('\n').filter(Boolean) : [];
}

/**
 * One writer child, bounded. It appends `who` to `rows` INSIDE the body and
 * `who:inside` / `who:refused:<reason>` to `events`, so overlap is readable
 * from the outside without trusting either child's clock.
 */
function writer({ who, lockPath, rows, events, staleMs, holdMs, waitMs }) {
    const src = `
        const lock = require(${LOCK_MOD});
        const fs = require('fs');
        const [who, lockPath, rows, events, staleMs, holdMs, waitMs] = process.argv.slice(1);
        const r = lock.withLockSync(lockPath, () => {
            fs.appendFileSync(events, who + ':inside\\n');
            fs.appendFileSync(rows, who + '\\n');
            if (Number(holdMs) > 0) {
                const end = Date.now() + Number(holdMs);
                while (Date.now() < end) { /* synchronous body: the real shape */ }
            }
            fs.appendFileSync(events, who + ':exit\\n');
            return { ok: true };
        }, { staleMs: Number(staleMs), waitMs: Number(waitMs) });
        if (r && r.aborted) fs.appendFileSync(events, who + ':refused:' + r.reason + '\\n');
        process.exit(0);
    `;
    const child = spawn(process.execPath, ['-e', src, who, lockPath, rows, events, String(staleMs), String(holdMs), String(waitMs)], {
        cwd: ROOT,
        stdio: ['ignore', 'pipe', 'pipe']
    });
    let err = '';
    child.stderr.on('data', (d) => { err += d; });
    // child-bounds: every child carries a deadline and a killer.
    const killer = setTimeout(() => child.kill('SIGKILL'), 30000);
    const done = new Promise((resolve) => child.on('close', (code, signal) => {
        clearTimeout(killer);
        resolve({ code, signal, err });
    }));
    return { child, done };
}

console.log('\n🧵 MULTI-PROCESS CONCURRENCY PINS\n');

// ============================================
// M1 — THE ACCEPTED RISK, pinned so it cannot change silently
// ============================================
// A body that outlives staleMs IS entered by a second writer: the age rule
// takes over and both write. That lost update is the price of not failing
// correct cross-process saves (see the header). This pin exists to make the
// price visible, not to bless it.
test('M1 (accepted risk) a body that outlives staleMs is entered by a second writer', async () => {
    const lockPath = p('m1.lock');
    const rows = p('m1.rows');
    const events = p('m1.events');
    const A = writer({ who: 'A', lockPath, rows, events, staleMs: 300, holdMs: 1200, waitMs: 0 });
    // Wait until A is provably INSIDE the body, then contend with it.
    const inside = await waitFor(events, (l) => l.includes('A:inside'), 5000);
    if (!inside.includes('A:inside')) throw new Error('holder never entered the body: ' + (A.err || ''));
    const B = writer({ who: 'B', lockPath, rows, events, staleMs: 300, holdMs: 0, waitMs: 800 });
    const [a, b] = await Promise.all([A.done, B.done]);
    if (a.code !== 0) throw new Error('holder child failed: ' + a.err);
    if (b.code !== 0) throw new Error('contender child failed: ' + b.err);
    const ev = fs.readFileSync(events, 'utf8').split('\n').filter(Boolean);
    const bInside = ev.includes('B:inside');
    const bRefused = ev.find((l) => l.startsWith('B:refused:'));
    const rowList = fs.readFileSync(rows, 'utf8').split('\n').filter(Boolean);
    return {
        success: bInside,
        error: 'the takeover no longer happens (a liveness wait landed?) — if the mutex now has a real lease, rewrite this pin AND re-check that habitat/agents saves still succeed cross-process; otherwise the age rule regressed (events: ' + ev.join(' | ') + ')'
    };
});

// ============================================
// M2 — a genuinely dead holder is still recovered (no liveness regression)
// ============================================
test('M2 a SIGKILLed holder is recovered by a contender after staleMs', async () => {
    const lockPath = p('m2.lock');
    const rows = p('m2.rows');
    const events = p('m2.events');
    const A = writer({ who: 'A', lockPath, rows, events, staleMs: 300, holdMs: 6000, waitMs: 0 });
    await waitFor(events, (l) => l.includes('A:inside'), 5000);
    if (!fs.existsSync(events)) throw new Error('holder never entered the body');
    A.child.kill('SIGKILL'); // no exit hook, no finally: a real crash
    await A.done;
    const B = writer({ who: 'B', lockPath, rows, events, staleMs: 300, holdMs: 0, waitMs: 3000 });
    const b = await B.done;
    if (b.code !== 0) throw new Error('contender child failed: ' + b.err);
    const ev = fs.readFileSync(events, 'utf8').split('\n').filter(Boolean);
    return {
        success: ev.includes('B:inside'),
        error: 'a dead holder was not recovered: ' + ev.join(' | ')
    };
});

// ============================================
// M3 — N writers x R rounds, no lost row (the brief's item 1)
// ============================================
test('M3 6 writers x 8 rounds serialize with no lost row', async () => {
    const lockPath = p('m3.lock');
    const rows = p('m3.rows');
    const events = p('m3.events');
    const N = 6;
    const R = 8;
    for (let r = 0; r < R; r++) {
        const round = [];
        for (let i = 0; i < N; i++) {
            round.push(writer({
                who: `r${r}w${i}`, lockPath, rows, events,
                staleMs: 2000, holdMs: 2, waitMs: 5000
            }).done);
        }
        const out = await Promise.all(round);
        const bad = out.find((o) => o.code !== 0);
        if (bad) throw new Error('a writer child failed: ' + bad.err);
    }
    const rowList = fs.readFileSync(rows, 'utf8').split('\n').filter(Boolean);
    const unique = new Set(rowList);
    const ev = fs.readFileSync(events, 'utf8').split('\n').filter(Boolean);
    const refused = ev.filter((l) => l.includes(':refused:'));
    return {
        success: rowList.length === N * R && unique.size === N * R && refused.length === 0,
        error: `rows ${rowList.length}/${N * R}, unique ${unique.size}, refused ${refused.length}`
    };
});

// ============================================
// M4 — a reader never sees a torn file (temp+rename holds cross-process)
// ============================================
test('M4 a reader never observes a partial or empty file during atomic writes', async () => {
    const target = p('m4.json');
    fs.writeFileSync(target, JSON.stringify({ n: 0, pad: 'x'.repeat(2048) }));
    const src = `
        const fs = require('fs');
        const atomicWriteFile = require(${PRIM_MOD}).atomicWriteFile;
        const target = process.argv[1];
        for (let i = 1; i <= 300; i++) {
            atomicWriteFile(target, JSON.stringify({ n: i, pad: 'x'.repeat(2048) }));
        }
        process.exit(0);
    `;
    const child = spawn(process.execPath, ['-e', src, target], { cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'] });
    const killer = setTimeout(() => child.kill('SIGKILL'), 30000);
    const closed = new Promise((resolve) => child.on('close', resolve));
    let samples = 0;
    let bad = null;
    let finished = false;
    closed.then(() => { finished = true; });
    // YIELD between samples: the close handler can only fire on the event loop,
    // so a synchronous spin would never observe the child exiting (and would
    // hang the suite instead of failing it).
    while (!finished && samples < 5000) {
        const raw = fs.readFileSync(target, 'utf8');
        samples++;
        if (!raw) { bad = 'empty file'; break; }
        try {
            const parsed = JSON.parse(raw);
            if (typeof parsed.n !== 'number') { bad = 'parsed without n'; break; }
        } catch (e) { bad = 'unparseable sample: ' + raw.slice(0, 60); break; }
        await sleep(1);
    }
    await closed;
    clearTimeout(killer);
    return {
        success: !bad && samples > 0,
        error: bad || 'no samples taken (writer finished before the first read)'
    };
});

// ============================================
// M5 — the hard ceiling: liveness must not become a permanent wedge
// ============================================
test('M5 a lock past the hard stale ceiling is taken over despite a live pid', () => {
    const lockPath = p('m5.lock');
    // A live pid (ours) that is NOT holding this file, at a backdated mtime.
    fs.writeFileSync(lockPath, JSON.stringify({ pid: process.pid, at: Date.now(), host: os.hostname() }));
    const ancient = new Date(Date.now() - (300 * 12) - 2000); // beyond staleMs * HARD_STALE_FACTOR
    fs.utimesSync(lockPath, ancient, ancient);
    const r = lock.acquire(lockPath, { staleMs: 300, waitMs: 0 });
    if (r.ok) lock.release(lockPath);
    return {
        success: r.ok === true,
        error: 'a lock past the ceiling was not taken over (reason: ' + r.reason + ') — a recycled pid would wedge the tree'
    };
});

// ============================================

(async () => {
    for (const t of suite) {
        try {
            const r = await t.fn();
            if (r === true || (r && r.success)) {
                results.passed++;
                console.log(`  ✓ ${t.name}`);
            } else {
                results.failed++;
                console.log(`  ✗ ${t.name}: ${(r && r.error) || 'assertion failed'}`);
            }
        } catch (e) {
            results.failed++;
            console.log(`  ✗ ${t.name}: ${e.message}`);
        }
    }
    try { fs.rmSync(scratch, { recursive: true, force: true }); } catch (e) { /* scratch is fine to leak */ }

    console.log('\n--- RESULTS ---\n');
    console.log(`  Passed:  ${results.passed}`);
    console.log(`  Failed:  ${results.failed}`);
    console.log(`  Total:   ${results.passed + results.failed}`);
    process.exit(results.failed > 0 ? 1 : 0);
})();
