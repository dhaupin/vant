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
 * STALE IS NOT DEAD (2026-12-04): the window is narrowed by a bounded grace.
 * Takeover now needs mtime older than staleMs + graceMs (default 2000ms)
 * instead of staleMs, so a body that outlives the stale window keeps its lock
 * through the period a snapshot write can plausibly need, and a crashed holder
 * is still reclaimed ~2s later — bounded and predictable.
 *
 * HOW THE WINDOW USED TO BE "FIXED" (both built, both measured, neither ships):
 *   - A pid-liveness wait (`b99ba8fb` -> REVERTED in `c04bffab`): `habitat` and
 *     `agents` save with {staleMs:10000, waitMs:8000} and fail CLOSED when the
 *     lock reads as held, so a lockfile left by a running process made a
 *     legitimate peer REFUSE its own save (habitat-token's Bearer pin, every
 *     shard). Rule: no liveness fact may turn a correct save into a refusal.
 *   - A heartbeat worker thread (mtime refreshed while the holder lives): it
 *     passed this module's pins and failed the same habitat-token e2e by
 *     perturbing a live child's async save past the peer's 8s window. Reverted
 *     for the same rule — a mutex whose failure mode is a refused save is
 *     worse than the window it closes.
 *
 *   M1 (discriminating) a live holder that outlives staleMs is NOT entered; the
 *              contender waits its window and refuses (it WAS entered before;
 *              that is what this pin catches).
 *   M2 (ctrl)  a SIGKILLed holder is still recovered by a contender.
 *   M3 (ctrl)  N writers x R rounds are serialized with no lost row.
 *   M4 (ctrl)  a reader never observes a partial/empty file during atomic
 *              writes (temp+rename holds cross-process).
 *   M5a (discriminating) mtime past staleMs but INSIDE the grace is not taken
 *              over (age alone is no longer death).
 *   M5b (ctrl)  past staleMs + grace it IS taken over, so a crash still frees.
 *   M6 (ctrl)   the mutex consults no process liveness at all.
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
// M1 — the grace, pinned so it cannot silently revert to age-is-death
// ============================================
// A body that outlives staleMs keeps its lock through the grace window, so the
// contender (waitMs 800 < hold 1200 < staleMs+grace 2300) waits its window and
// refuses. Before the grace the contender entered at ~614ms and both wrote
// (rows A,B) — that is what this pin catches: revert lib/lock.js and B lands
// inside A's body again.
test('M1 (grace) a live holder that outlives staleMs is not entered by a contender', async () => {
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
        success: !bInside && !!bRefused && rowList.join(',') === 'A',
        error: 'the grace did not hold: contender inside=' + bInside
            + ' refused=' + (bRefused || 'none')
            + ' rows=' + JSON.stringify(rowList)
            + ' events=' + ev.join(' | ')
            + ' — a body outliving staleMs must keep its lock through the grace (no pid probe: that made correct saves refuse, see the header)'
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
// M5 — the window is bounded in both directions
// ============================================
// M5a: age alone is no longer death. A file past staleMs but inside the grace
// must NOT be taken over; before the grace this acquire succeeded (which is
// exactly how a slow body lost its lock).
test('M5a a lockfile past staleMs but inside the grace is not taken over', () => {
    const lockPath = p('m5a.lock');
    fs.writeFileSync(lockPath, JSON.stringify({ pid: process.pid, at: Date.now(), host: os.hostname() }));
    const aged = new Date(Date.now() - (300 + 500)); // staleMs 300, inside the 2000ms grace
    fs.utimesSync(lockPath, aged, aged);
    const r = lock.acquire(lockPath, { staleMs: 300, waitMs: 0 });
    if (r.ok) lock.release(lockPath);
    return {
        success: r.ok === false && r.reason === 'held',
        error: 'age alone still takes over: ' + JSON.stringify(r) + ' (the grace window is not in effect)'
    };
});

// M5b: past staleMs + grace a crash must still free the tree. The pid here is
// OURS and alive on purpose — the mutex must not care about pids, or the
// reverted liveness wait comes back and correct saves start refusing.
test('M5b a lockfile past staleMs + grace is taken over even though its pid is alive', () => {
    const lockPath = p('m5b.lock');
    fs.writeFileSync(lockPath, JSON.stringify({ pid: process.pid, at: Date.now(), host: os.hostname() }));
    const ancient = new Date(Date.now() - 5000);
    fs.utimesSync(lockPath, ancient, ancient);
    const r = lock.acquire(lockPath, { staleMs: 300, waitMs: 0 });
    if (r.ok) lock.release(lockPath);
    return {
        success: r.ok === true,
        error: 'a lock past staleMs + grace was not taken over (reason: ' + r.reason + ')'
    };
});

// ============================================
// M6 — the reverted class cannot come back: no pid liveness in the module
// ============================================
// The pid probe is the one "fix" that was measured to break correct saves
// (habitat/agents fail closed on a held lock). A structural pin is the right
// shape for it: the class is "lib/lock.js consults process liveness", and the
// grace needs none of it — mtime plus a bounded window is the signal.
test('M6 the mutex consults no process liveness (the reverted pid class)', () => {
    // The header EXPLAINS the reverted probe, so a raw scan would match its own
    // documentation: strip comments first ("a comment is a swallow" applies to
    // class scans too), then look at the code that runs.
    const raw = fs.readFileSync(path.join(ROOT, 'lib', 'lock.js'), 'utf8');
    const src = raw
        .replace(/\/\*[\s\S]*?\*\//g, ' ')
        .replace(/^\s*\/\/.*$/gm, ' ');
    const live = /process\.kill\s*\(/.test(src) || /_hasLiveOwner/.test(src);
    return {
        success: !live,
        error: 'lib/lock.js mentions process.kill/_hasLiveOwner again — that probe made habitat/agents fail-closed saves refuse; staleness must stay mtime + the bounded grace'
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
