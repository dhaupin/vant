#!/usr/bin/env node
/**
 * Audit round 32 pins - a lockfile must never be visible without its owner.
 *
 * Creation used to be `openSync(lockPath,'wx')` + `writeSync`, so a crash
 * between the two left an EMPTY lockfile: no owner, and every peer blocked for
 * the full staleMs + grace window. The fd also leaked if the write threw.
 * Creation now writes a temp file, fsyncs, closes in a `finally`, and
 * hard-links it into place (atomic EEXIST, content already present), and a
 * zero-byte lock older than EMPTY_CORRUPT_MS is recoverable rather than
 * blocking.
 *
 *   R32-L1  an ownerless zero-byte lock is recovered in one acquire, and the
 *           result NAMES it (`takeover: 'stale-empty'`) — pre-fix: `held`
 *   R32-L2  a FRESH empty file is not stolen (a legacy writer inside its
 *           create window must not be entered)
 *   R32-L3  CONTROL: a live peer still refuses a contender (`held`), and the
 *           lock is free after it releases
 *   R32-L4  CONTROL: a throwing sync body still releases the lock
 *   R32-L5  contention leaves no `.tmp-` debris beside the lock
 */

'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const lock = require(path.join(ROOT, 'lib', 'lock'));
const LOCK_MOD = JSON.stringify(path.join(ROOT, 'lib', 'lock'));

const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'vant-lock-atomic-'));
const p = (n) => path.join(scratch, n);

let passed = 0, failed = 0;
const failures = [];

function check(name, fn) {
    try {
        const r = fn();
        if (r && r.success === false) throw new Error(r.error || 'assertion failed');
        passed++;
        console.log('  \u2713 ' + name);
    } catch (e) {
        failed++;
        failures.push(name + ': ' + (e && e.message ? e.message : e));
        console.log('  \u2717 ' + name + ': ' + (e && e.message ? e.message.split('\n')[0] : e));
    }
}

function backdate(file, ms) {
    const t = new Date(Date.now() - ms);
    fs.utimesSync(file, t, t);
}

function assert(cond, msg) { if (!cond) throw new Error(msg); }

/** A child that holds the lock in a sync body and announces itself. */
function holdChild(lockPath, holdMs) {
    const src = `
        const lock = require(${LOCK_MOD});
        const res = lock.withLockSync(${JSON.stringify(lockPath)}, () => {
            process.stdout.write('inside\\n');
            const end = Date.now() + ${Number(holdMs)};
            while (Date.now() < end) { /* sync body */ }
            return { ok: true };
        }, { staleMs: 300, waitMs: 0 });
        process.exit(res && res.ok ? 0 : 3);
    `;
    const child = spawn(process.execPath, ['-e', src], {
        cwd: ROOT,
        stdio: ['ignore', 'pipe', 'pipe'],
        timeout: 30000,
        killSignal: 'SIGKILL'
    });
    const killer = setTimeout(() => child.kill('SIGKILL'), 30000);
    let out = '';
    child.stdout.on('data', (d) => { out += d; });
    const done = new Promise((resolve) => child.on('close', (code, signal) => {
        clearTimeout(killer);
        resolve({ code, signal, out });
    }));
    return { child, done, get out() { return out; } };
}

(async () => {
    // ---- R32-L1: torn zero-byte lock is recovered, and named --------------
    check('R32-L1 an ownerless zero-byte lock is recovered and named stale-empty', () => {
        const lockPath = p('l1.lock');
        fs.writeFileSync(lockPath, '');
        // Older than EMPTY_CORRUPT_MS, younger than staleMs + grace.
        backdate(lockPath, lock.EMPTY_CORRUPT_MS + 500);
        const t0 = Date.now();
        const r = lock.acquire(lockPath, { staleMs: 60000, graceMs: 60000, waitMs: 0 });
        const elapsed = Date.now() - t0;
        try {
            assert(r.ok === true,
                'a torn lock blocked the acquire: ' + JSON.stringify(r) + ' after ' + elapsed + 'ms');
            assert(r.takeover === 'stale-empty',
                'the acquire did not name the torn-lock recovery: ' + JSON.stringify(r));
            const body = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
            assert(body && body.pid === process.pid,
                'the recovered lock carries no owner: ' + JSON.stringify(body));
        } finally {
            if (r.ok) lock.release(lockPath);
        }
    });

    // ---- R32-L2: a FRESH empty file is not stolen -------------------------
    check('R32-L2 a fresh empty lock is not stolen from a legacy create window', () => {
        const lockPath = p('l2.lock');
        fs.writeFileSync(lockPath, '');
        const r = lock.acquire(lockPath, { staleMs: 60000, graceMs: 60000, waitMs: 0 });
        if (r.ok) lock.release(lockPath);
        assert(r.ok === false && r.reason === 'held',
            'a just-created empty lock was taken over immediately: ' + JSON.stringify(r));
    });

    // ---- R32-L3: live peer still refuses (cross-process) ------------------
    {
        const lockPath = p('l3.lock');
        const holder = holdChild(lockPath, 900);
        const waitUntil = Date.now() + 5000;
        while (Date.now() < waitUntil && !/inside/.test(holder.out)) {
            await new Promise((r) => setTimeout(r, 20));
        }
        check('R32-L3 CONTROL: a live peer still refuses a contender', () => {
            assert(/inside/.test(holder.out), 'the holder never entered its body');
            const res = lock.acquire(lockPath, { staleMs: 300, waitMs: 250 });
            assert(res.ok === false && res.reason === 'held',
                'the contender was not refused: ' + JSON.stringify(res));
            assert(/inside/.test(holder.out) && holder.out.split('inside').length === 2,
                'the child body ran twice');
        });
        const finished = await holder.done;
        check('R32-L3b the lock is free once the holder exits', () => {
            assert(finished.code === 0,
                'the holder child failed: code ' + finished.code + ' signal ' + finished.signal +
                ' out=' + JSON.stringify(holder.out));
            const after = lock.acquire(lockPath, { staleMs: 300, waitMs: 3000 });
            try {
                assert(after.ok === true, 'the lock was not free after release: ' + JSON.stringify(after));
            } finally {
                if (after.ok) lock.release(lockPath);
            }
        });
    }

    // ---- R32-L4: a throwing body releases ---------------------------------
    check('R32-L4 CONTROL: a throwing sync body still releases the lock', () => {
        const lockPath = p('l4.lock');
        let threw = false;
        try {
            lock.withLockSync(lockPath, () => { throw new Error('pin-body'); }, { waitMs: 0 });
        } catch (e) {
            threw = true;
        }
        assert(threw, 'the body error was swallowed');
        const after = lock.acquire(lockPath, { waitMs: 0 });
        try {
            assert(after.ok === true, 'the lock leaked after a throwing body: ' + JSON.stringify(after));
        } finally {
            if (after.ok) lock.release(lockPath);
        }
    });

    // ---- R32-L5: no temp debris ------------------------------------------
    check('R32-L5 contention leaves no .tmp- debris beside the lock', () => {
        const debris = fs.readdirSync(scratch).filter((f) => f.includes('.tmp-'));
        assert(debris.length === 0, 'temp lock files were left behind: ' + JSON.stringify(debris));
        const morgues = fs.readdirSync(scratch).filter((f) => f.includes('.stale-'));
        assert(morgues.length === 0, 'swept morgue files were left behind: ' + JSON.stringify(morgues));
    });

    try { fs.rmSync(scratch, { recursive: true, force: true }); } catch (e) { /* scratch */ }

    console.log('\n' + passed + ' passed, ' + failed + ' failed');
    if (failed) {
        console.log('\nFailures:');
        for (const f of failures) console.log('  - ' + f);
    }
    process.exit(failed ? 1 : 0);
})();
