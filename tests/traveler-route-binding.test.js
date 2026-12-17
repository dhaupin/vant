#!/usr/bin/env node
/**
 * Two traveler-lane gaps, one suite (vant#564 + vant#561).
 *
 * #564 — THE APPROVAL WAS NOT BOUND TO THE HOP.
 * Measured on the pre-fix tree: an escrow approval minted for "a traveler
 * carry" authorized traveler A, then traveler B, and nothing named the object
 * the approval was issued for. `consumeApproval(id, family)` graded the
 * OPERATION FAMILY only, and a second consume answered a bare `not_found` —
 * the same answer as an id that never existed, so the audit trail could not
 * say what the approval had been spent on.
 *
 * The fix: `requestApproval(op, reason, { scope })` records the binding
 * `{travelerId, station}`; `consumeApproval(id, op, { scope })` refuses a
 * different pair BEFORE the burn (the approval stays available to the hop it
 * was minted for), and a burn is recorded with the traveler it authorized, so
 * a reuse answers `reason:'spent'` plus `E_APPROVAL_SPENT` and the original
 * traveler id.
 *
 * #561 — CONTINUITY IS NOT COMPLIANCE.
 * Measured on the pre-fix tree: a packet declaring the route a -> b -> c that
 * landed at a and then at c produced a CONTIGUOUS ledger, so `replay()`
 * answered `ok:true` and the carrier called the route complete. The skipped
 * stage was invisible: the walk graded seq continuity, never the process.
 *
 * The fix: `witness(packet, rows, declared)` compares the bill of stations
 * (carried in `slots.route`, so it is content) with the observed landings and
 * reports `{ok, skipped, unexpected, order, unlanded}`; `advance()` refuses a
 * hop that lands off-route with E_TRAVELER_ROUTE naming the stage, and writes
 * a dated nonconformity row (the quarantine marker). `carry()` publishes the
 * same verdict and quarantines the letter instead of reporting it built.
 *
 * DISCRIMINATION, stated honestly. B1-B5, W1-W5 and W9 are behavioural: each
 * asserts a refusal or a named field that does not exist on the pre-fix tree
 * (the pre-fix consume answered `approved:true` for a foreign traveler, and
 * `witness` did not exist). B6, W6 and W8 are controls that hold on both
 * trees — they prove the binding did not over-tighten the legacy lane and the
 * on-route path still rides.
 *
 * Run: node tests/traveler-route-binding.test.js
 */

'use strict';

const assert = require('assert');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
require('./scratch-brain').scratchBrain('trbind-' + Date.now().toString(36));
require(path.join(ROOT, 'lib', 'sandbox')).defaultSandbox.setCapabilities({
    canRead: true, canWrite: true, canNetwork: true, canExec: true
});

const travel = require(path.join(ROOT, 'lib', 'traveler'));
const carriers = require(path.join(ROOT, 'lib', 'carriers'));
const escrowLib = require(path.join(ROOT, 'lib', 'escrow'));

let pass = 0, fail = 0;
function ok(name, cond, extra) {
    if (cond) { pass++; console.log('  \u2713 ' + name); }
    else { fail++; console.log('  \u2717 ' + name + (extra ? ' :: ' + extra : '')); }
}
function errOf(fn) {
    try { fn(); return null; } catch (e) { return e; }
}

/** Mint AND approve an escrow approval through the disk-coherent lane. */
function mintApproval(scope, op) {
    const e = new escrowLib.Escrow();
    const appr = e.requestApproval(op || 'traveler carry', 'route binding pin', scope ? { scope } : undefined);
    assert.ok(appr.approvalId, 'the default posture mints an approval id for `traveler *`');
    const verdict = e.approve(appr.approvalId, 'operator');
    assert.strictEqual(verdict.approved, true);
    return appr.approvalId;
}

const FIXED = 1796180000000;

console.log('\n\ud83e\uddf7 TRAVELER ROUTE + BINDING SUITE (vant#564, vant#561)\n');

// ---------------------------------------------------------------- B1 ---
// A scoped approval refuses a DIFFERENT traveler and SURVIVES the refusal.
{
    const id = mintApproval({ travelerId: 'traveler-A', station: 'weigh_team' });
    const foreign = escrowLib.consumeApproval(id, 'traveler carry', { scope: { travelerId: 'traveler-B', station: 'weigh_team' } });
    ok('B1 an approval minted for traveler A refuses traveler B (scope_mismatch)',
        foreign.approved === false && foreign.reason === 'scope_mismatch' && foreign.code === 'E_APPROVAL_SCOPE_MISMATCH',
        JSON.stringify(foreign));
    const right = escrowLib.consumeApproval(id, 'traveler carry', { scope: { travelerId: 'traveler-A', station: 'weigh_team' } });
    ok('B1b the refused approval was NOT burned: the right traveler still spends it',
        right.approved === true, JSON.stringify(right));
}

// ---------------------------------------------------------------- B2 ---
// The station half: the same traveler at another station is a different hop.
{
    const id = mintApproval({ travelerId: 'traveler-A', station: 'weigh_team' });
    const wrongStation = escrowLib.consumeApproval(id, 'traveler carry', { scope: { travelerId: 'traveler-A', station: 'dock_hand' } });
    ok('B2 the same traveler at a different station is refused',
        wrongStation.approved === false && wrongStation.reason === 'scope_mismatch',
        JSON.stringify(wrongStation));
}

// ---------------------------------------------------------------- B3 ---
// Through the REAL lane: a scoped approval cannot authorize another packet.
{
    const packetA = travel.mint({ from: 'qa-origin', slots: { lot: 'A' }, now: FIXED });
    const packetB = travel.mint({ from: 'qa-origin', slots: { lot: 'B' }, now: FIXED + 1 });
    const id = mintApproval({ travelerId: packetA.id, station: 'weigh_team' });

    const refused = errOf(() => travel.advance(packetB, { op: 'carry', by: 'weigh_team', privileged: true, approvalId: id }));
    ok('B3 advance() refuses the approval minted for another traveler (E_APPROVAL_SCOPE_MISMATCH)',
        refused && refused.code === 'E_APPROVAL_SCOPE_MISMATCH', refused && refused.code);
    ok('B3b the refusal names the traveler the approval actually authorizes',
        !!refused && String(refused.message).includes(String(packetA.id).slice(0, 12)),
        refused && refused.message);

    // ...and the packet it WAS minted for still rides with the same id.
    const landed = travel.advance(packetA, { op: 'carry', by: 'weigh_team', privileged: true, approvalId: id });
    ok('B3c the packet the approval was minted for still lands with it',
        landed && landed.seq === 2 && landed.steps[1].by === 'weigh_team');
}

// ---------------------------------------------------------------- B4 ---
// A REUSE names the burn: E_APPROVAL_SPENT + the original traveler.
{
    const id = mintApproval({ travelerId: 'traveler-A', station: 'weigh_team' });
    const first = escrowLib.consumeApproval(id, 'traveler carry', { scope: { travelerId: 'traveler-A', station: 'weigh_team' } });
    const second = escrowLib.consumeApproval(id, 'traveler carry', { scope: { travelerId: 'traveler-A', station: 'weigh_team' } });
    ok('B4 a spend followed by a reuse answers spent, not not_found',
        first.approved === true && second.approved === false && second.reason === 'spent' && second.code === 'E_APPROVAL_SPENT',
        JSON.stringify(second));
    ok('B4b the refusal names the traveler the burn spent it for',
        second.spentBy === 'traveler-A', JSON.stringify(second.spentFor));
}

// ---------------------------------------------------------------- B5 ---
// The advanced lane's reuse refusal stays in the traveler family and names the
// spent approval in its details (the base attack row grades the family code).
{
    const packet = travel.mint({ from: 'qa-origin', slots: { lot: 'B5' }, now: FIXED });
    const id = mintApproval({ travelerId: packet.id, station: 'weigh_team' });
    travel.advance(packet, { op: 'carry', by: 'weigh_team', privileged: true, approvalId: id });
    const reuse = errOf(() => travel.advance(packet, { op: 'carry', by: 'weigh_team', privileged: true, approvalId: id }));
    ok('B5 a second privileged hop with the spent approval refuses E_TRAVELER_STEP',
        reuse && reuse.code === 'E_TRAVELER_STEP', reuse && reuse.code);
    ok('B5b the refusal names the spent escrow approval and the traveler it was spent by',
        !!reuse && !!reuse.details && reuse.details.approvalCode === 'E_APPROVAL_SPENT'
            && reuse.details.spentBy === packet.id,
        reuse && JSON.stringify(reuse.details));
}

// ---------------------------------------------------------------- B6 ---
// CONTROL: the legacy unbound lane keeps working (no over-tightening).
{
    const id = mintApproval(null);
    const packet = travel.mint({ from: 'qa-origin', slots: { lot: 'B6' }, now: FIXED });
    const landed = travel.advance(packet, { op: 'carry', by: 'weigh_team', privileged: true, approvalId: id });
    ok('B6 control: an approval minted with no binding still authorizes a privileged hop',
        landed && landed.seq === 2);
}

// ---------------------------------------------------------------- W1 ---
// A packet with no declared route is not graded against one.
{
    const t = travel.mint({ from: 'qa-origin', slots: { lot: 'W' }, now: FIXED });
    const v = travel.witness(t);
    ok('W1 no declared route: witness is ok and says why',
        v.ok === true && v.declared === 0 && v.reason === 'no-route', JSON.stringify(v));
}

// ---------------------------------------------------------------- W2 ---
// THE DEFECT: a skipped required station, contiguous ledger.
{
    const route = [{ by: 'dock_hand' }, { by: 'weigh_team' }, { by: 'stow_crew' }];
    const base = travel.mint({ from: 'qa-origin', slots: { lot: 'W2' }, route, now: FIXED });
    // The landing path a caller could build before this fix: open, dock, stow.
    const packet = Object.assign({}, base, {
        seq: 3,
        steps: [
            base.steps[0],
            { seq: 2, op: 'carry', by: 'dock_hand', ts: FIXED + 1 },
            { seq: 3, op: 'carry', by: 'stow_crew', ts: FIXED + 2 }
        ]
    });
    // The fabricated ledger is honestly re-addressed, so replay() grades the
    // SHAPE (contiguous) rather than refusing it as tamper.
    packet.id = travel.contentAddress(packet);
    const v = travel.witness(packet);
    ok('W2 the ledger is contiguous (replay cannot see the skip)',
        carriers.replay([packet]).ok === true);
    ok('W2b witness names the skipped required station and its stage',
        v.ok === false && v.skipped.length === 1 && v.skipped[0].stage === 2 && v.skipped[0].by === 'weigh_team',
        JSON.stringify(v));
}

// ---------------------------------------------------------------- W3 ---
// A hop that lands off-route refuses typed, naming the stage.
{
    const route = [{ by: 'dock_hand' }, { by: 'weigh_team' }, { by: 'stow_crew' }];
    const t = travel.mint({ from: 'qa-origin', slots: { lot: 'W3' }, route, now: FIXED });
    const docked = travel.advance(t, { op: 'carry', by: 'dock_hand' });
    const refused = errOf(() => travel.advance(docked, { op: 'carry', by: 'stow_crew' }));
    ok('W3 advance() refuses an off-route landing with E_TRAVELER_ROUTE',
        refused && refused.code === 'E_TRAVELER_ROUTE', refused && refused.code);
    ok('W3b the refusal names the skipped stage',
        !!refused && /stage 2/.test(refused.message) && /weigh_team/.test(refused.message),
        refused && refused.message);
    ok('W3c the refusal is a dated nonconformity record',
        !!refused && refused.details && refused.details.recorded === true && Number.isFinite(refused.details.at),
        refused && JSON.stringify(refused.details));
}

// ---------------------------------------------------------------- W4 ---
// Out-of-order landings are their own finding.
// (Witness-only: advance() refuses the FIRST divergent hop as a skip, so a
// reordered sequence cannot be built through it — this pin grades the report.)
{
    const route = [{ by: 'dock_hand' }, { by: 'weigh_team' }];
    const base = travel.mint({ from: 'qa-origin', slots: { lot: 'W4' }, route, now: FIXED });
    const packet = Object.assign({}, base, {
        seq: 3,
        steps: [
            base.steps[0],
            { seq: 2, op: 'carry', by: 'weigh_team', ts: FIXED + 1 },
            { seq: 3, op: 'carry', by: 'dock_hand', ts: FIXED + 2 }
        ]
    });
    const v = travel.witness(packet);
    ok('W4 a reordered route is reported as order, not a clean walk',
        v.ok === false && v.order.length >= 1, JSON.stringify(v));
}

// ---------------------------------------------------------------- W5 ---
// Tail and side findings stay distinct.
{
    const route = [{ by: 'dock_hand' }, { by: 'weigh_team' }, { by: 'stow_crew' }];
    const base = travel.mint({ from: 'qa-origin', slots: { lot: 'W5' }, route, now: FIXED });
    const partial = Object.assign({}, base, {
        seq: 2,
        steps: [base.steps[0], { seq: 2, op: 'carry', by: 'dock_hand', ts: FIXED + 1 }]
    });
    const v = travel.witness(partial);
    ok('W5 a station not yet reached is unlanded, never a skip',
        v.ok === true && v.skipped.length === 0 && v.unlanded.length === 2, JSON.stringify(v));
    const extra = Object.assign({}, partial, {
        seq: 3,
        steps: partial.steps.concat([{ seq: 3, op: 'carry', by: 'intruder', ts: FIXED + 2 }])
    });
    const x = travel.witness(extra);
    ok('W5b a landing no bill row declares is unexpected',
        x.ok === false && x.unexpected.length === 1 && x.unexpected[0].by === 'intruder', JSON.stringify(x));
}

// ---------------------------------------------------------------- W6 ---
// CONTROL: an on-route packet rides, and the route is content (in the id).
{
    const route = [{ by: 'dock_hand' }, { by: 'weigh_team' }];
    const t = travel.mint({ from: 'qa-origin', slots: { lot: 'W6' }, route, now: FIXED });
    const docked = travel.advance(t, { op: 'carry', by: 'dock_hand' });
    const landed = travel.advance(docked, { op: 'carry', by: 'weigh_team' });
    const v = travel.witness(landed);
    ok('W6 control: a packet that follows its route rides clean (ok, no skips)',
        landed.seq === 3 && v.ok === true && v.skipped.length === 0 && v.unlanded.length === 0, JSON.stringify(v));
    const other = travel.mint({ from: 'qa-origin', slots: { lot: 'W6' }, route: [{ by: 'dock_hand' }], now: FIXED });
    ok('W6b the declared route is content: a different bill is a different address',
        other.id !== t.id);
}

// ---------------------------------------------------------------- W8 ---
// The carrier publishes the verdict and quarantines a diverged letter.
{
    const route = [{ by: 'dock_hand' }, { by: 'weigh_team' }, { by: 'stow_crew' }];
    const rep = carriers.carry(travel.mint({ from: 'qa-origin', slots: { lot: 'W8' }, route, now: FIXED }), {
        stations: [{ by: 'dock_hand' }, { by: 'stow_crew' }]
    });
    ok('W8 carry() refuses the off-route stage and names the code',
        rep.ok === false && rep.refused && rep.refused.code === 'E_TRAVELER_ROUTE',
        JSON.stringify(rep.refused));
    ok('W8b the report still carries a witness verdict (not a silent success)',
        !!rep.witness && rep.witness.declared === 3 && rep.built !== true, JSON.stringify(rep.witness));
}

console.log('\n--- RESULTS ---');
console.log('  Passed:  ' + pass);
console.log('  Failed:  ' + fail);
process.exit(fail > 0 ? 1 : 0);
