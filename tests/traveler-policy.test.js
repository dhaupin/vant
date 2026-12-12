#!/usr/bin/env node
/**
 * The traveler carries its own deadline (vant#560).
 *
 * THE DEFECT, measured on the pre-fix tree:
 *
 *   mint({policy:{deadline: at+1000, maxSteps: 2}}) -> policy: undefined
 *   advance(t, {op:'hop'})  ~1 year later          -> ran, seq 2
 *
 * So a policy handed to the builder was dropped, and nothing checked a
 * deadline at a hop because no packet ever carried one. Bounds were module
 * constants only.
 *
 * THE FIX: a packet may carry `policy: {maxSteps, maxBytes, deadline,
 * onExpire}`. It may only TIGHTEN the module defaults. The policy enters the
 * content address (an edited deadline breaks `verify()`), it rides every hop,
 * and `advance()` / `persist()` / `sendTraveler()` refuse an expired packet
 * with `E_TRAVELER_EXPIRED` and write one dated `traveler:expired` audit row
 * before refusing.
 *
 * DISCRIMINATION, stated honestly. The pins below are behavioural, not
 * shape guards: against the pre-fix tree P2 fails because the policy is
 * dropped (`policy: undefined`), P3/P7 fail because a late hop lands, and P5
 * has no policy to edit. P1 (the no-policy packet is byte-identical) is the
 * CONTROL and holds on both trees. Verified by reverting the fix in place and
 * re-running (see the report on the issue).
 *
 * Run: node tests/traveler-policy.test.js
 */

'use strict';

require('./scratch-brain').scratchBrain('rb-traveler-policy');

const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const T = require(path.join(ROOT, 'lib', 'traveler'));
const brain = require(path.join(ROOT, 'lib', 'brain'));

let pass = 0, fail = 0;
function ok(name, cond, extra) {
    if (cond) { pass++; console.log('  \u2713 ' + name); }
    else { fail++; console.log('  \u2717 ' + name + (extra ? ' :: ' + extra : '')); }
}
function throwsCode(fn) {
    try { fn(); return { threw: false }; } catch (e) { return { threw: true, code: e && e.code, message: e && e.message, details: e && e.details }; }
}
/** The audit rows this brain wrote for one action + traveler id. */
function auditRows(action, id) {
    const file = path.join(process.cwd(), brain.getBrainPath(), '.audit.json');
    try {
        const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
        return (parsed.entries || []).filter((e) => e && e.action === action && e.data && e.data.id === id);
    } catch (e) { return []; }
}
const clone = (v) => JSON.parse(JSON.stringify(v));
const FIXED = 1765000000000;   // a fixed birth instant: the address is deterministic
const FUTURE = Date.now() + 60000;

console.log('\n\u23f1  TRAVELER POLICY (#560)\n');

// ---------------------------------------------------------------- P1 ---
// CONTROL: a packet with no carried policy gets the defaults - said out loud,
// not implied - and still answers to ONE deterministic address.
{
    const t = T.mint({ from: 'qa-a', slots: { title: 'plain' }, now: FIXED });
    const p = T.policyFor(t);
    // The literal address moved at the v2 ADDRESS bump (vant#559, signer-set
    // half): the id now folds the address version and the carried ring. The
    // pre-bump id for these exact args was b61d2081...3508, and it is still
    // the v1 derivation of this packet (`T.contentAddressV1(t)`), which is why
    // an old id verifies read-only instead of becoming "tampered". A
    // no-policy packet is still byte-identical in every OTHER field.
    const v2Address = 'daae630ca79d1424104842b83c06bcbeff37c48a23ea53f3db392a8e91ec217e';
    const preFixAddress = v2Address;
    ok('P1 control: no policy -> defaults, and the packet address is the deterministic v2 one',
        t.policy === undefined && p.defaults === true && p.maxSteps === T.TRAVEL_STEP_MAX
        && p.maxBytes === T.TRAVEL_MAX_CTEXT && p.deadline === null
        && t.id === preFixAddress,
        JSON.stringify({ policy: t.policy, id: t.id, p }));
    const hop = T.advance(t, { op: 'hop', by: 'qa-b' });
    ok('P1b control: a no-policy traveler still hops, and carries no policy it was not given',
        hop.seq === 2 && hop.policy === undefined && T.verify(hop).ok === true);
}

// ---------------------------------------------------------------- P2 ---
// The policy LANDS on the packet and rides every hop.
{
    const t = T.mint({ from: 'qa-a', slots: { title: 'carried' }, now: FIXED, policy: { maxSteps: 3, maxBytes: 1024, deadline: FUTURE } });
    ok('P2 a policy handed to the builder lands on the packet, defaults filled in',
        t.policy && t.policy.maxSteps === 3 && t.policy.maxBytes === 1024
        && t.policy.deadline === FUTURE && t.policy.onExpire === 'refuse',
        JSON.stringify(t.policy));
    ok('P2b policyFor() reports it as CARRIED, never as defaults',
        T.policyFor(t).defaults === false && T.policyFor(t).deadline === FUTURE);
    const hop = T.advance(t, { op: 'hop', by: 'qa-b' });
    ok('P2c the policy rides the hop (a hand-off would otherwise drop the deadline)',
        JSON.stringify(hop.policy) === JSON.stringify(t.policy) && T.policyFor(hop).deadline === FUTURE
        && T.verify(hop).ok === true, JSON.stringify(hop.policy));
    const report = T.auditReport(hop);
    ok('P2d the 8.5.2 report states the carried deadline',
        /deadline=\d{4}-\d{2}-\d{2}T/.test(report) && /\(carried by the packet\)/.test(report),
        report.split('\n').filter((l) => /policy:/.test(l)).join(' | '));
    ok('P2e status() publishes the effective policy', T.status(hop).policy.deadline === FUTURE);
}

// ---------------------------------------------------------------- P3 ---
// An expired traveler refuses at the next hop, with a dated row.
{
    const id = T.mint({ from: 'qa-a', slots: { title: 'late' }, now: FIXED, policy: { deadline: Date.now() - 1000 } });
    const out = throwsCode(() => T.advance(id, { op: 'hop', by: 'qa-b' }), 'E_TRAVELER_EXPIRED');
    ok('P3 an expired traveler refuses the hop, typed E_TRAVELER_EXPIRED',
        out.threw && out.code === 'E_TRAVELER_EXPIRED', JSON.stringify({ code: out.code, message: out.message }));
    ok('P3b the refusal names the deadline it measured and whether it was recorded',
        out.details && out.details.deadline === id.policy.deadline && typeof out.details.recorded === 'boolean'
        && out.details.id === id.id, JSON.stringify(out.details));
    ok('P3c the packet is untouched (advance is pure: no step was appended)',
        id.seq === 1 && id.steps.length === 1);
    const rows = auditRows('traveler:expired', id.id);
    ok('P3d the refusal left a DATED row (action traveler:expired, ISO timestamp, the measured deadline)',
        rows.length >= 1 && typeof rows[0].timestamp === 'string'
        && !Number.isNaN(Date.parse(rows[0].timestamp))
        && rows[0].data.deadline === id.policy.deadline,
        JSON.stringify(rows[0] || null).slice(0, 300));
    ok('P3e a REFUSED hop was never persisted', T.loadById(id.id) === null);
}

// ---------------------------------------------------------------- P4 ---
// CONTROL: before the deadline the same lane works.
{
    const t = T.mint({ from: 'qa-a', slots: { title: 'on time' }, now: FIXED, policy: { deadline: FUTURE } });
    const hop = T.advance(t, { op: 'hop', by: 'qa-b' });
    ok('P4 control: a traveler inside its window hops normally',
        hop.seq === 2 && hop.policy.deadline === FUTURE && T.verify(hop).ok === true);
}

// ---------------------------------------------------------------- P5 ---
// The policy is CONTENT: an edited deadline breaks the address.
{
    const t = T.mint({ from: 'qa-a', slots: { title: 'addr' }, now: FIXED, policy: { deadline: FUTURE } });
    const edited = clone(t);
    edited.policy.deadline = FUTURE + 86400000;
    const v = T.verify(edited);
    ok('P5 an edited deadline does not verify (the policy is in the content address)',
        v.ok === false && v.code === 'E_TRAVELER_ADDRESS', JSON.stringify(v));
    const forged = clone(t);
    delete forged.policy;                     // strip the bound entirely
    ok('P5b stripping the policy does not verify either', T.verify(forged).ok === false);
}

// ---------------------------------------------------------------- P6 ---
// A carried policy may only tighten, and a malformed one refuses typed.
{
    const wideSteps = throwsCode(() => T.mint({ from: 'qa-a', slots: { title: 'w' }, policy: { maxSteps: T.TRAVEL_STEP_MAX + 1 } }), 'E_TRAVELER_POLICY');
    const wideBytes = throwsCode(() => T.mint({ from: 'qa-a', slots: { title: 'w' }, policy: { maxBytes: T.TRAVEL_MAX_CTEXT + 1 } }), 'E_TRAVELER_POLICY');
    const badDeadline = throwsCode(() => T.mint({ from: 'qa-a', slots: { title: 'w' }, policy: { deadline: 'tomorrow' } }), 'E_TRAVELER_POLICY');
    const badVerb = throwsCode(() => T.mint({ from: 'qa-a', slots: { title: 'w' }, policy: { onExpire: 'ignore' } }), 'E_TRAVELER_POLICY');
    ok('P6 a policy that WIDENS a default refuses (maxSteps, maxBytes)',
        wideSteps.code === 'E_TRAVELER_POLICY' && wideBytes.code === 'E_TRAVELER_POLICY',
        JSON.stringify([wideSteps.code, wideBytes.code]));
    ok('P6b a malformed deadline or an unimplemented onExpire refuses typed',
        badDeadline.code === 'E_TRAVELER_POLICY' && badVerb.code === 'E_TRAVELER_POLICY',
        JSON.stringify([badDeadline.code, badVerb.code]));
    const restored = clone(T.mint({ from: 'qa-a', slots: { title: 'r' }, now: FIXED }));
    restored.policy = { maxSteps: 99999 };
    ok('P6c the SHAPE law grades a restored record the same way',
        T.shapeRefusalFor(restored) && T.shapeRefusalFor(restored).code === 'E_TRAVELER_POLICY');

    const tight = T.mint({ from: 'qa-a', slots: { title: 'tight' }, now: FIXED, policy: { maxSteps: 1 } });
    const second = throwsCode(() => T.advance(tight, { op: 'hop', by: 'qa-b' }), 'E_TRAVELER_STEP');
    ok('P6d a tightened maxSteps is enforced (1 step: the first hop refuses, typed)',
        second.code === 'E_TRAVELER_STEP' && /carried policy/.test(second.message || ''), JSON.stringify(second.message));
}

// ---------------------------------------------------------------- P7 ---
// A landing is a hop: persist() refuses an expired packet too.
{
    const t = T.mint({ from: 'qa-a', slots: { title: 'mesh' }, now: FIXED, policy: { deadline: Date.now() - 1000 } });
    const out = throwsCode(() => T.persist(t), 'E_TRAVELER_EXPIRED');
    const rows = auditRows('traveler:expired', t.id).filter((r) => r.data && r.data.lane === 'persist');
    ok('P7 a mesh landing refuses an expired packet and records the refusal on the persist lane',
        out.code === 'E_TRAVELER_EXPIRED' && rows.length >= 1 && T.loadById(t.id) === null,
        JSON.stringify({ code: out.code, rows: rows.length }));
}

console.log('\n--- RESULTS ---');
console.log('  Passed:  ' + pass);
console.log('  Failed:  ' + fail);
process.exit(fail > 0 ? 1 : 0);
