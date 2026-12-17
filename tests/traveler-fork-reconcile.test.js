#!/usr/bin/env node
/**
 * Rejoin reconciliation (vant#563) - pins.
 *
 * THE GAP. Two nodes that each advanced the same traveler during a partition
 * hold two valid ledgers: the same seq count, different rows at the same seq.
 * Nothing compared them. The pin index is a bag of content addresses, so both
 * bodies landed, `status()` answered `seen:true` for each, and `lineage()` read
 * the second history as "another job". That is a FORK presented as history, and
 * it breaks the one property the evidence lane depends on: a content address
 * identifies a unique execution.
 *
 * THE LAW THE PINS GRADE.
 *   F1-F4  reconcile(): same branch, one side ahead, a disagreeing row is a
 *          fork at that seq, and the fork key is the SAME on both sides.
 *   F5-F6  quarantineFork(): one dated record, BOTH branch bodies kept as
 *          evidence, and each evidence body still verifies at its address.
 *   F7-F9  advance()/persist() refuse a quarantined branch AND a descendant,
 *          typed E_TRAVELER_FORKED, before anything is appended.
 *   F10    mergeOnRejoin() never adopts a forked history.
 *   F11    resolveFork() is the only exit: the chosen branch rides, the
 *          unchosen branch stays closed and readable.
 *   F12    a tampered packet refuses as TAMPER, never as a fork.
 *
 * DISCRIMINATION, stated honestly. Every pin below exercises `reconcile`,
 * `quarantineFork`, `forkVerdict`, `mergeOnRejoin` or `resolveFork`, which do
 * not exist on the pre-fix tree: F1 throws "reconcile is not a function" there.
 * That is a missing-API discrimination, not a behavioural one. The behavioural
 * half is measurable separately: on the pre-fix tree two branch heads both pass
 * `verify()`, both persist, and `status(b).seen` answers true for both - which
 * pins F7's assertion that a forked branch is now refused.
 *
 * Run: node tests/traveler-fork-reconcile.test.js
 */

'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
require('./scratch-brain').scratchBrain('trfork-' + Date.now().toString(36));
require(path.join(ROOT, 'lib', 'sandbox')).defaultSandbox.setCapabilities({
    canRead: true, canWrite: true, canNetwork: true, canExec: true
});

const T = require(path.join(ROOT, 'lib', 'traveler'));

let pass = 0, fail = 0;
function ok(name, cond, extra) {
    if (cond) { pass++; console.log('  \u2713 ' + name); }
    else { fail++; console.log('  \u2717 ' + name + (extra ? ' :: ' + extra : '')); }
}
function errOf(fn) {
    try { fn(); return null; } catch (e) { return e; }
}
function wipeForks() {
    try { fs.rmSync(T._forkDir(), { recursive: true, force: true }); } catch (e) { /* absent */ }
    try { fs.rmSync(path.join(path.dirname(T._ledgerPath()), 'traveler-forks.json'), { force: true }); } catch (e) { /* absent */ }
}

const FIXED = 1796190000000;

console.log('\n\ud83d\udd00 TRAVELER REJOIN RECONCILIATION SUITE (vant#563)\n');

// A job that lands once, then advances down TWO different stations: the
// synthetic partition. Both branches verify; neither knows about the other.
const birth = T.mint({ from: 'fork-hall', slots: { title: 'the fork job' }, now: FIXED });
const left = T.advance(birth, { op: 'station:cut', by: 'node-left' });
const right = T.advance(birth, { op: 'station:weld', by: 'node-right' });
// A descendant built BEFORE the fork is known (the realistic partition case).
const leftNext = T.advance(left, { op: 'station:ship', by: 'node-left' });

wipeForks();

// ---------------------------------------------------------------- F1 ---
{
    const v = T.reconcile(birth, left);
    ok('F1 a shared prefix with one side longer is the ordinary hand-off (b-ahead), not a fork',
        v.ok === true && v.status === 'b-ahead' && v.forked === false && v.commonSeq === 1,
        JSON.stringify(v));
}

// ---------------------------------------------------------------- F2 ---
{
    const v = T.reconcile(left, birth);
    ok('F2 the comparison is symmetric: swapping the pair answers a-ahead', v.status === 'a-ahead' && v.forked === false, JSON.stringify(v));
    const same = T.reconcile(left, left);
    ok('F2b the same packet answers same', same.status === 'same' && same.forked === false, JSON.stringify(same));
}

// ---------------------------------------------------------------- F3 ---
{
    const v = T.reconcile(left, right);
    ok('F3 two branches that advanced past the same seq are a FORK at the conflicting seq',
        v.status === 'forked' && v.forked === true && v.forkAt === 2, JSON.stringify(v));
    ok('F3b the fork names the last shared seq (commonSeq 1)', v.commonSeq === 1, String(v.commonSeq));
}

// ---------------------------------------------------------------- F4 ---
{
    const a = T.reconcile(left, right);
    const b = T.reconcile(right, left);
    ok('F4 both sides derive the SAME fork key from the shared prefix',
        typeof a.key === 'string' && a.key.length === 64 && a.key === b.key, a.key + ' vs ' + b.key);
    ok('F4b a different job derives a different fork key',
        T.reconcile(birth, T.mint({ from: 'fork-hall', slots: { title: 'other job' }, now: FIXED })).key !== a.key,
        'keys collided');
}

// ---------------------------------------------------------------- F5 ---
{
    const rec = T.quarantineFork(left, right, { by: 'pin-operator' });
    ok('F5 quarantineFork() records the fork with both branches',
        rec.quarantined === true && Array.isArray(rec.branches) && rec.branches.length === 2 && rec.resolution === null,
        JSON.stringify(rec && rec.branches && rec.branches.map((x) => x.id)));
    const key = T.reconcile(left, right).key;
    ok('F5b the record rides the protocol-state lane (state/traveler-forks.json)'
        + ' and the evidence is a dated directory under state/traveler-forks/',
        fs.existsSync(path.join(path.dirname(T._ledgerPath()), 'traveler-forks.json'))
            && fs.existsSync(path.join(T._forkDir(), key)), T._forkDir());
    ok('F5c a clean pair is not quarantined', T.quarantineFork(birth, left).quarantined === false);
    ok('F5d forks() lists the record', T.forks().some((r) => r.key === key && r.kind === 'vant-traveler-fork'));
}

// ---------------------------------------------------------------- F6 ---
{
    const rec = T.forks()[0];
    let allReadable = true, allVerify = true;
    for (const br of rec.branches) {
        let body = null;
        try { body = JSON.parse(fs.readFileSync(br.file, 'utf8')); } catch (e) { body = null; }
        if (!body || body.id !== br.id) allReadable = false;
        else if (!T.verify(body).ok) allVerify = false;
    }
    ok('F6 both branches stay READABLE as evidence (one body file per branch)', allReadable);
    ok('F6b each evidence body still verifies at its own address', allVerify);
    ok('F6c the record names the last station of each branch',
        rec.branches.every((x) => typeof x.lastStation === 'string' && x.lastStation.length > 0),
        JSON.stringify(rec.branches.map((x) => x.lastStation)));
}

// ---------------------------------------------------------------- F7 ---
{
    const e = errOf(() => T.advance(left, { op: 'station:cut', by: 'node-left' }));
    ok('F7 a quarantined branch head refuses to advance, typed E_TRAVELER_FORKED',
        e && e.code === 'E_TRAVELER_FORKED', e && e.code);
    ok('F7b the refusal names the fork and the exit', !!e && /resolveFork/.test(String(e.message)), e && e.message);
    const e2 = errOf(() => T.advance(right, { op: 'station:weld', by: 'node-right' }));
    ok('F7c the other branch of the same fork is refused too', e2 && e2.code === 'E_TRAVELER_FORKED', e2 && e2.code);
}

// ---------------------------------------------------------------- F8 ---
{
    const e = errOf(() => T.advance(leftNext, { op: 'station:ship', by: 'node-left' }));
    ok('F8 a packet DESCENDED from a quarantined branch refuses to advance',
        e && e.code === 'E_TRAVELER_FORKED' && e.details && e.details.role === 'descendant',
        e && JSON.stringify(e.details));
    const verdict = T.forkVerdict(leftNext);
    ok('F8b forkVerdict() names the branch the descendant came from',
        !!verdict && verdict.quarantined === true && verdict.role === 'descendant', JSON.stringify(verdict));
    ok('F8c an unrelated job is not quarantined', T.forkVerdict(birth) === null);
}

// ---------------------------------------------------------------- F9 ---
{
    const e = errOf(() => T.persist(left));
    ok('F9 a quarantined branch cannot be persisted as the live history (typed)',
        e && e.code === 'E_TRAVELER_FORKED', e && e.code);
}

// ---------------------------------------------------------------- F10 ---
{
    const before = T.status(right).seen;
    const out = T.mergeOnRejoin(left, right, { by: 'pin-operator' });
    ok('F10 mergeOnRejoin() never adopts a forked history',
        out.status === 'forked' && out.merged === false && out.adopted === null && out.quarantined === true,
        JSON.stringify({ status: out.status, merged: out.merged, adopted: out.adopted }));
    ok('F10b the fork key rides the verdict', typeof out.forkKey === 'string' && out.forkKey.length === 64);
    const after = T.status(right).seen;
    ok('F10c nothing was appended to the pin ledger by the merge path (it never merges)',
        before === after, String(before) + ' -> ' + String(after));
    const ahead = T.mergeOnRejoin(birth, left);
    ok('F10d the honest hand-off still answers the ahead packet for the caller to persist',
        ahead.status === 'remote-ahead' && ahead.adopted === left && ahead.quarantined === false,
        JSON.stringify({ status: ahead.status, adopted: ahead.adopted && ahead.adopted.id }));
}

// ---------------------------------------------------------------- F11 ---
{
    const key = T.reconcile(left, right).key;
    const eNoBy = errOf(() => T.resolveFork(key, left.id));
    ok('F11 a resolution with no author refuses', eNoBy && eNoBy.code === 'E_TRAVELER_FORKED', eNoBy && eNoBy.code);
    const eBad = errOf(() => T.resolveFork(key, 'deadbeef', { by: 'operator' }));
    ok('F11b a branch the record does not hold refuses', eBad && eBad.code === 'E_TRAVELER_FORKED', eBad && eBad.code);
    const rec = T.resolveFork(key, left.id, { by: 'operator', reason: 'left node held the floor' });
    ok('F11c the resolution names the chosen branch, the author and the instant',
        rec.resolution && rec.resolution.branchId === left.id && rec.resolution.by === 'operator' && rec.resolution.at > 0,
        JSON.stringify(rec.resolution));
    const ridden = errOf(() => T.advance(left, { op: 'station:ship', by: 'node-left' }));
    ok('F11d the chosen branch rides again', ridden === null, ridden && ridden.code);
    const stillClosed = errOf(() => T.advance(right, { op: 'station:weld', by: 'node-right' }));
    ok('F11e the unchosen branch stays closed (a resolution is not a merge)', stillClosed && stillClosed.code === 'E_TRAVELER_FORKED',
        stillClosed && stillClosed.code);
    let readable = true;
    for (const br of rec.branches) { try { fs.readFileSync(br.file, 'utf8'); } catch (e) { readable = false; } }
    ok('F11f the unchosen branch stays readable as evidence', readable);
}

// ---------------------------------------------------------------- F12 ---
{
    const bent = JSON.parse(JSON.stringify(left));
    bent.slots.title = 'edited after the fact';
    wipeForks();
    const e = errOf(() => T.reconcile(bent, right));
    ok('F12 a tampered packet refuses as TAMPER, never as a fork',
        e && (e.code === 'E_TRAVELER_ADDRESS' || e.code === 'E_TRAVELER_SHAPE'), e && e.code);
    const e2 = errOf(() => T.quarantineFork(bent, right, { by: 'operator' }));
    ok('F12b a tampered packet cannot be quarantined as a fork', e2 && e2.code === 'E_TRAVELER_ADDRESS', e2 && e2.code);
}

wipeForks();

console.log('\n' + (fail ? '\u2717' : '\u2713') + ' ' + pass + ' passed, ' + fail + ' failed\n');
process.exit(fail ? 1 : 0);
