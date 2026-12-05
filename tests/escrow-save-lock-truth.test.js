#!/usr/bin/env node
/**
 * Escrow STORE-LOCK truth gates (lib/escrow.js, 2026-12-05)
 *
 * `escrow.json` is one file holding four maps, and every mutation is a
 * read-modify-write: a caller constructs an Escrow (which LOADS the file),
 * changes one key, and writes the whole file back. `_saveEscrow` merges per key
 * so different keys never destroy each other, but that union cannot make
 * `load -> mutate -> save` atomic, and nobody took the store lock at all:
 *
 *   L1  A spend applied to a STALE in-memory snapshot overwrote a peer's newer
 *       total. `budgets.alice` is a single key, so the later writer wins with
 *       the older number. Measured with two real processes issuing 50 spends
 *       each round: 20 of 50, then 5 of 50, vanished from the ledger (the
 *       money was spent and the record was not).
 *   L2  A stale snapshot RESURRECTED a hold a peer had already released: the
 *       tombstone lives in the releasing process's instance, so the peer's
 *       `{disk, data}` union re-added the row from its out-of-date copy.
 *   L3  Nothing refused when the store was already being written by another
 *       process - there was no lock to lose, so a mutation proceeded into the
 *       race and answered success.
 *   L4  A store that exists and cannot be PARSED was silently replaced by the
 *       caller's fresh snapshot (the merge read falls through to a plain
 *       overwrite), destroying whatever a peer had written.
 *
 * The fix is the lock the audit ledger already uses: acquire, RELOAD the disk
 * snapshot, apply the delta, write, release - and when the lock cannot be had,
 * refuse by name and write nothing.
 *
 * Pins L1..L4 each fail on the reverted lib/escrow.js (pre-fix values quoted in
 * the failure message); L5 is a control that must hold on BOTH trees. Real
 * files in a throwaway cwd (the store is cwd-anchored), real children with
 * deadlines for the cross-process halves.
 */

'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const Escrow = require(path.join(ROOT, 'lib', 'escrow.js')).Escrow;
const BRAIN = 'qc-escrowlock-' + process.pid.toString(36);
const ORIG_CWD = process.cwd();

const results = { passed: 0, failed: 0 };
function report(name, ok, err) {
    if (ok) { results.passed++; console.log('  ✓ ' + name); }
    else { results.failed++; console.log('  ✗ ' + name + ': ' + (err === undefined ? 'assertion failed' : err)); }
}
function test(name, fn) {
    try {
        const r = fn();
        if (r === true) return report(name, true);
        report(name, false, typeof r === 'string' ? r : JSON.stringify(r));
    } catch (e) {
        report(name, false, 'threw: ' + (e && e.message));
    }
}

/** A throwaway cwd with the brain tree the (cwd-anchored) store path needs. */
function tree() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vant-escrowlock-'));
    fs.mkdirSync(path.join(dir, 'models', 'private', BRAIN, 'orgchart'), { recursive: true });
    return dir;
}
function storeFile(dir) {
    return path.join(dir, 'models', 'private', BRAIN, 'orgchart', 'escrow.json');
}
function readStore(dir) {
    try { return JSON.parse(fs.readFileSync(storeFile(dir), 'utf8')); } catch (e) { return null; }
}
/** A fresh Escrow standing where a real caller stands: cwd = dir, brain = BRAIN. */
function escrowIn(dir) {
    process.chdir(dir);
    process.env.VANT_BRAIN = BRAIN;
    return new Escrow({ persistBudgets: true, defaultBudget: 1000 });
}
function spentOf(dir, agent) {
    const disk = readStore(dir);
    return disk && disk.budgets && disk.budgets[agent] ? disk.budgets[agent].spent : null;
}

console.log('\n🔒 ESCROW STORE-LOCK TRUTH (lib/escrow.js)\n');

// ------------------------------------------------------------------ L1 ---
// The lost spend: an instance loaded BEFORE a peer's write must not apply its
// delta to that stale snapshot.
test('L1 a spend applies to the store on disk, not to a stale load', () => {
    const dir = tree();
    const stale = escrowIn(dir);                 // loaded at spent 0
    const peer = new Escrow({ persistBudgets: true, defaultBudget: 1000 });
    const peerRes = peer.recordSpend('alice', 5);   // the peer's write lands first
    if (!peerRes || peerRes.persisted !== true) return 'the peer spend did not persist: ' + JSON.stringify(peerRes);
    const r = stale.recordSpend('alice', 1);        // stale snapshot still says 0
    const onDisk = spentOf(dir, 'alice');
    if (!r || r.recorded !== true) return 'the second spend was refused: ' + JSON.stringify(r);
    if (onDisk !== 6) return `persisted spent is ${onDisk}, expected 6 (the peer's 5 was lost: pre-fix this answered 1)`;
    return true;
});

// ------------------------------------------------------------------ L2 ---
// The resurrected release: a stale snapshot's save re-adds a hold another
// process had just released.
test('L2 a stale snapshot cannot resurrect a released hold', () => {
    const dir = tree();
    const stale = escrowIn(dir);
    stale.hold('trade:9:buyer', { amount: 5, agent: 'buyer', type: 'market_trade' });
    const peer = new Escrow({ persistBudgets: true, defaultBudget: 1000 });   // sees the hold on disk
    const rel = peer.release('trade:9:buyer');
    if (!rel || rel.released !== true) return 'the peer release failed: ' + JSON.stringify(rel);
    if (readStore(dir).holds['trade:9:buyer']) return 'the release did not reach the disk';
    // the stale instance's own view still holds the reservation
    const r = stale.recordSpend('bob', 1);
    if (!r || r.recorded !== true) return 'the stale instance could not spend: ' + JSON.stringify(r);
    const back = readStore(dir).holds['trade:9:buyer'];
    if (back) return 'the released hold was resurrected by a stale save (pre-fix: ' + JSON.stringify(back) + ')';
    return true;
});

// ------------------------------------------------------------------ L3 ---
// The refusal: while another process holds the store lock, a mutation refuses
// by name and writes nothing (pre-fix it proceeded into the race and answered
// success). The holder holds longer than the module's 8s wait.
function holdLockFor(dir, ms, { timeoutMs = 30000 } = {}) {
    return new Promise((resolve, reject) => {
        const marker = path.join(dir, 'held.marker');
        const script = `
            const lock = require(${JSON.stringify(path.join(ROOT, 'lib', 'lock.js'))});
            // the child stands in the same cwd and brain, so pathFor resolves
            // the SAME lock the module under test takes
            const res = lock.acquire(lock.pathFor('escrow', 'store'), { waitMs: 5000 });
            require('fs').writeFileSync(${JSON.stringify(marker)}, JSON.stringify(res));
            // a clean sleep, not a spin: hold the lock past the waiter's window
            Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ${ms});
        `;
        const child = spawn(process.execPath, ['-e', script], {
            cwd: dir,
            env: { ...process.env, VANT_BRAIN: BRAIN, VANT_GATE_QUIET: '1' },
            stdio: ['ignore', 'pipe', 'pipe'],
        });
        let out = '';
        child.stdout.on('data', (d) => { out += d; });
        child.stderr.on('data', (d) => { out += d; });
        // (child-bounds) a holder that never reports dies with its name attached.
        const killer = setTimeout(() => {
            try { child.kill('SIGKILL'); } catch (e) { /* already gone */ }
            reject(new Error('lock holder exceeded ' + timeoutMs + 'ms: ' + out.slice(0, 200)));
        }, timeoutMs);
        child.on('close', () => clearTimeout(killer));
        const deadline = Date.now() + timeoutMs;
        const wait = () => {
            if (fs.existsSync(marker)) {
                try { return resolve({ child, held: JSON.parse(fs.readFileSync(marker, 'utf8')), out }); }
                catch (e) { return reject(new Error('marker unreadable: ' + e.message)); }
            }
            if (Date.now() > deadline) return reject(new Error('lock holder never reported: ' + out.slice(0, 200)));
            setTimeout(wait, 25);
        };
        wait();
    });
}

(async () => {
    {
        const name = 'L3 a mutation refuses while another process holds the store lock';
        const dir = tree();
        escrowIn(dir).recordSpend('alice', 1);          // the store exists before the race
        let problem = null;
        let held = null;
        try {
            held = await holdLockFor(dir, 9000);
        } catch (e) {
            problem = 'the holder never reported: ' + e.message;
        }
        if (!problem && (!held.held || held.held.ok !== true)) {
            problem = 'the holder could not take the lock: ' + JSON.stringify(held.held);
        }
        if (!problem) {
            const before = fs.readFileSync(storeFile(dir), 'utf8');
            const e = new Escrow({ persistBudgets: true, defaultBudget: 1000 });
            const r = e.recordSpend('alice', 7);
            const after = fs.readFileSync(storeFile(dir), 'utf8');
            if (!r || r.recorded !== false) {
                problem = 'it proceeded into the race and answered ' + JSON.stringify(r) + ' (pre-fix: recorded:true while the lock was held)';
            } else if (r.code !== 'E_ESCROW_LOCKED') {
                problem = 'the refusal does not name the lock: ' + JSON.stringify(r);
            } else if (after !== before) {
                problem = 'it wrote despite the refusal';
            }
        }
        if (held && held.child) { try { held.child.kill('SIGKILL'); } catch (e) { /* already gone */ } }
        report(name, problem === null, problem === null ? undefined : problem);
    }

    // -------------------------------------------------------------- L4 ---
    // A store that exists and cannot be parsed is REFUSED, not overwritten:
    // the union's read falls through to a plain overwrite otherwise, which
    // destroys whatever the peer wrote (and the evidence of the tear).
    test('L4 a corrupt store refuses the mutation instead of overwriting it', () => {
        const dir = tree();
        fs.writeFileSync(storeFile(dir), '{not json');
        const e = escrowIn(dir);                     // the load path answers null
        const r = e.recordSpend('alice', 1);
        const after = fs.readFileSync(storeFile(dir), 'utf8');
        if (after !== '{not json') return 'the corrupt bytes were replaced (pre-fix: the store was overwritten with a fresh snapshot) - now ' + after.slice(0, 80);
        if (!r || r.recorded !== false) return 'it did not refuse: ' + JSON.stringify(r);
        if (String(r.reason || '') !== 'store-corrupt') return 'the refusal does not name the tear: ' + JSON.stringify(r);
        return true;
    });

    // -------------------------------------------------------------- L5 ---
    // Control (holds on both trees): the ordinary single-process flow is
    // unchanged - spend persists, hold checks, release answers.
    test('L5 control: the single-process flow still answers exactly as before', () => {
        const dir = tree();
        const e = escrowIn(dir);
        const spend = e.recordSpend('alice', 5);
        if (!spend || spend.recorded !== true || spend.persisted !== true) return 'spend shape changed: ' + JSON.stringify(spend);
        const saved = e.save();
        if (!saved || saved.saved !== true) return 'save shape changed: ' + JSON.stringify(saved);
        const hold = e.hold('t:1', { amount: 5, agent: 'alice' });
        if (!hold || hold.held !== true) return 'hold refused: ' + JSON.stringify(hold);
        const check = e.checkHold('t:1');
        if (!check || check.held !== true) return 'checkHold lost the hold: ' + JSON.stringify(check);
        const rel = e.release('t:1');
        if (!rel || rel.released !== true) return 'release refused: ' + JSON.stringify(rel);
        const second = e.checkHold('t:1');
        if (!second || second.reason !== 'not_found') return 'the released hold is still there: ' + JSON.stringify(second);
        if (spentOf(dir, 'alice') !== 5) return 'persisted spent is ' + spentOf(dir, 'alice') + ', expected 5';
        return true;
    });

    finish();
})().catch((e) => {
    console.log('  ✗ suite error: ' + ((e && e.stack) || e));
    results.failed += 1;
    finish();
});

/** Always print the tally, even after a suite error (a silent exit hides a red). */
function finish() {
    try { process.chdir(ORIG_CWD); } catch (e) { /* keep going: the report matters more */ }
    const ok = results.failed === 0;
    console.log(`\nRESULT: ${ok ? 'PASS' : 'FAIL'} (${results.passed} passed, ${results.failed} failed)\n`);
    process.exit(ok ? 0 : 1);
}
