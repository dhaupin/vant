#!/usr/bin/env node
/**
 * A landing is signed by the hop that wrote it (vant#559).
 *
 * THE DEFECT, measured on the pre-fix tree:
 *
 *   mint + advance, then append a landing for a station never visited and
 *   re-derive the id -> verify(): { ok: true }
 *
 * The ledger was internally consistent, so a fabricated row certified a route
 * that never ran, and `verifyLandings` did not exist. Nothing bound a row to
 * the hop that produced it.
 *
 * THE FIX: a hop that names a `signer` signs its landing claim
 * `{travelerId, seq, station, ts, receiptRef}` with lib/agent-keys (Ed25519).
 * The row carries `signer`, `sig` and the `landedId` it certifies.
 * `verifyLandings()` grades every row against the ENROLLED ring and reports
 * three named gap classes - `unsigned`, `unknownSigner`, `badSignature` -
 * instead of one boolean. `status()` and the 8.5.2 report publish that verdict.
 *
 * THE ADDRESS DOES NOT INCLUDE THE SIGNATURE, on purpose: the claim names the
 * content address, so a signature over the address cannot also be inside it.
 * S6 pins that property, and it is why `verify()` alone is not enough - the
 * two verdicts answer different questions (`verify` = the payload answers to
 * its address; `verifyLandings` = the hops that wrote it did).
 *
 * THE UPGRADE (follow-up to #559; S9-S13). A v1/v0 address is read-only, but
 * `advance()` may UPGRADE it to v2 when the ring is PROVEN: the hop names
 * `signers`, or every landing verifies under ONE enrolled principal. The
 * upgrade sets `av:2`, re-derives the id, and records `upgradedFrom` OUTSIDE
 * the address, so the old id stays evidence. Unproven packets still refuse
 * with the successor rule, and a packet whose address does not derive refuses
 * E_TRAVELER_ADDRESS instead of being re-addressed (the pre-existing
 * advance()-does-not-verify-its-input gap, closed here too).
 *
 * THE BINDING (follow-up to the two halves above; S14-S15). A row's claim
 * names the id it certifies (`landedId`), and the claim was graded against
 * ITSELF, so a signature lifted from another packet verified here: two packets
 * minted at the same instant by the same station have byte-identical step
 * coordinates (seq/op/by/ts), and those are the only fields in the address,
 * so swapping one row for the other left `verify()` green and the stolen
 * signature read as a landing. `verifyLandings()` now names that class
 * (`foreignLanding`) unless the row certifies an address this packet can
 * DERIVE for itself: its own id, or the id of one of its prefixes (a row at
 * seq k was written when the packet had k steps). The derivation reconstructs
 * the two shapes a hop may change - a part merged into `slots` and a ring that
 * narrowed - so a genuine earlier row still binds. The boundary is named in
 * S16: a ring that DROPPED a principal who never landed is not
 * reconstructible, so such an earlier row reads as unproven (never as
 * foreign-signed); it is a fail-closed verdict, not an over-certification.
 *
 * THE SPLIT (S17). Those two outcomes answer different questions and were
 * one class for a while: a narrowed-ring route names an address this packet's
 * own bytes produce only when a principal nobody can place on the ring is
 * added, while a row lifted from another packet names an address these bytes
 * never produce at all. `verifyLandings()` now tries the weaker derivation,
 * over principals the packet cannot prove were on the ring, and names a hit
 * `unprovableLanding`. A hit is still NOT credited (ok stays false); the value
 * is that a narrowed route is no longer reported as another packet's row. The
 * weaker list is a hash of THIS payload, so a genuine foreign row never enters
 * it (S17d).
 *
 * THE RING (the second half of #559). The allowed signer set was NOT in the
 * address, so two deployments with different trusted signers resolved the same
 * id. Measured pre-fix: mint at a fixed instant with `signers:['station-a']`
 * and with `signers:['station-a','station-b']` both answered
 * e67c7573...9fbf, and neither packet carried a ring at all. v2 folds the
 * sorted set into the id; a v1 id still verifies READ-ONLY.
 *
 * WHICH S8 PINS DISCRIMINATE, stated honestly. Measured on a clean worktree of
 * 164bbeff with this file copied in: S8 (different ids) and S8c (the ring is
 * carried + the v2 verdict) fail on BEHAVIOUR. S8b (set order does not
 * re-address) is a CONTROL that holds on both trees. S8d is a SHAPE GUARD -
 * `contentAddressV1` did not exist, so the pre-fix run ABORTS there; S8e, S8f
 * and S8g were therefore never reached on the old tree and their
 * discrimination is by construction (the old advance ignores `signers` and the
 * old verify ignores a bolted-on ring), not a number this header can show.
 *
 * DISCRIMINATION, stated honestly. The signature CONTRACT did not exist before
 * this change, so S1/S2/S3/S5/S6 fail pre-fix by absence, not by a wrong
 * answer. S4 is the behavioural pin: its first assertion (a fabricated packet
 * passes `verify()`) holds on BOTH trees - that is the control - and its
 * second assertion (`badSignature`) is the flip. Measured pre-fix: S4's first
 * assertion true, second assertion unreachable because the function was
 * absent.
 *
 * Run: node tests/traveler-signatures.test.js
 */

'use strict';

require('./scratch-brain').scratchBrain('rb-traveler-sign');

const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const T = require(path.join(ROOT, 'lib', 'traveler'));
const agentKeys = require(path.join(ROOT, 'lib', 'agent-keys'));

let pass = 0, fail = 0;
function ok(name, cond, extra) {
    if (cond) { pass++; console.log('  \u2713 ' + name); }
    else { fail++; console.log('  \u2717 ' + name + (extra ? ' :: ' + extra : '')); }
}
const clone = (v) => JSON.parse(JSON.stringify(v));
const FIXED = 1765000000000;

console.log('\n\u270d  TRAVELER LANDING SIGNATURES (#559)\n');

agentKeys.clear();

// ---------------------------------------------------------------- S1 ---
// The named gap: an unsigned row is reported as such, not silently clean.
{
    const t = T.mint({ from: 'station-a', slots: { title: 'plain' }, now: FIXED });
    const sig = T.verifyLandings(t);
    ok('S1 control: an unsigned packet still verifies at its address', T.verify(t).ok === true);
    ok('S1b an unsigned ledger is reported as UNSIGNED, not clean',
        sig.ok === false && JSON.stringify(sig.unsigned) === JSON.stringify([1]) && sig.signed.length === 0,
        JSON.stringify(sig));
}

// ---------------------------------------------------------------- S2 ---
// The birth landing is signed, and verifies against the enrolled key.
{
    const t = T.mint({ from: 'station-a', slots: { title: 'signed birth' }, now: FIXED, signer: 'station-a' });
    ok('S2 a minted packet with a signer carries signer + sig + the landedId it certifies',
        t.steps[0].signer === 'station-a' && typeof t.steps[0].sig === 'string'
        && t.steps[0].landedId === t.id, JSON.stringify(t.steps[0]).slice(0, 200));
    ok('S2b enrolling the public key is what makes the row verifiable',
        agentKeys.enroll('station-a', agentKeys.publicKeyFor('station-a')) === true);
    const sig = T.verifyLandings(t);
    ok('S2c the signed route verifies clean (signed, no gaps)',
        sig.ok === true && JSON.stringify(sig.signed) === JSON.stringify([1]) && sig.signers[0] === 'station-a',
        JSON.stringify(sig));
    ok('S2d status() publishes the signature verdict and the station signer',
        T.status(t).signatures.ok === true && T.status(t).stations[0].signer === 'station-a');
    ok('S2e the 8.5.2 report says VERIFIED, naming the signer',
        /landing signatures: VERIFIED \(1\/1 signed by station-a\)/.test(T.auditReport(t)),
        T.auditReport(t).split('\n').filter((l) => /signatures/.test(l)).join(''));
}

// ---------------------------------------------------------------- S3 ---
// Every hop signs its own landing; the whole route verifies.
{
    // A multi-hop route declares its ring at birth: station-a's birth signature
    // alone would imply a one-member set, and a later widening is refused.
    const t = T.mint({ from: 'station-a', slots: { title: 'route' }, now: FIXED, signer: 'station-a', signers: ['station-a', 'station-b'] });
    agentKeys.enroll('station-a', agentKeys.publicKeyFor('station-a'));
    const hop1 = T.advance(t, { op: 'hop', by: 'station-b', signer: 'station-b' });
    const hop2 = T.advance(hop1, { op: 'hop', by: 'station-a', signer: 'station-a' });
    agentKeys.enroll('station-b', agentKeys.publicKeyFor('station-b'));
    const sig = T.verifyLandings(hop2);
    ok('S3 a three-landing route signed by two hops verifies clean',
        sig.ok === true && JSON.stringify(sig.signed) === JSON.stringify([1, 2, 3]) && sig.signers.length === 2,
        JSON.stringify(sig));
    ok('S3b the batch of S3 was persisted for the fabrication pin',
        T.persist(hop2).ok === true);
}

// ---------------------------------------------------------------- S4 ---
// THE FABRICATION: a relay appends a landing for a station it never visited,
// keeps the ledger internally consistent (re-derives the id), and copies a
// valid signature from a real row. verify() passes; verifyLandings does not.
{
    const t = T.mint({ from: 'station-a', slots: { title: 'forged' }, now: FIXED, signer: 'station-a', signers: ['station-a', 'station-b'] });
    agentKeys.enroll('station-a', agentKeys.publicKeyFor('station-a'));
    const hop = T.advance(t, { op: 'hop', by: 'station-b', signer: 'station-b' });
    agentKeys.enroll('station-b', agentKeys.publicKeyFor('station-b'));
    const stolen = hop.steps[1].sig;

    const forged = clone(hop);
    forged.steps = forged.steps.concat([{
        seq: 3, op: 'hop', by: 'relay-evil', ts: FIXED + 5000,
        landedId: forged.id, signer: 'station-b', sig: stolen   // a real signature, over a different claim
    }]);
    forged.seq = forged.steps.length;
    forged.id = T.contentAddress(forged);

    ok('S4 CONTROL: a fabricated landing is internally consistent - verify() passes on both trees',
        T.verify(forged).ok === true, JSON.stringify(T.verify(forged)));
    const sig = T.verifyLandings(forged);
    ok('S4b the fabricated row is a BAD SIGNATURE, by name',
        sig.ok === false && JSON.stringify(sig.badSignature) === JSON.stringify([3])
        && sig.signed.length === 2, JSON.stringify(sig));
    ok('S4c the 8.5.2 report names the gap instead of certifying the route',
        /landing signatures: GAPS \(.*bad signature: 3/.test(T.auditReport(forged)));
}

// ---------------------------------------------------------------- S5 ---
// A signature from a key this node never enrolled proves nothing.
{
    const t = T.mint({ from: 'station-c', slots: { title: 'stranger' }, now: FIXED, signer: 'station-c' });
    const sig = T.verifyLandings(t);
    ok('S5 an unenrolled signer is UNKNOWN, not verified and not a bad signature',
        sig.ok === false && JSON.stringify(sig.unknownSigner) === JSON.stringify([1])
        && sig.badSignature.length === 0 && sig.signed.length === 0, JSON.stringify(sig));
}

// ---------------------------------------------------------------- S6 ---
// The signature rides OUTSIDE the address, which is why both verdicts exist.
{
    const t = T.mint({ from: 'station-a', slots: { title: 'addr' }, now: FIXED, signer: 'station-a' });
    const stripped = clone(t);
    delete stripped.steps[0].sig;
    delete stripped.steps[0].signer;
    delete stripped.steps[0].landedId;
    ok('S6 stripping the signature does NOT change the content address (verify still passes)',
        T.contentAddress(stripped) === t.id && T.verify(stripped).ok === true);
    ok('S6b ... which is exactly why verifyLandings is the required second verdict',
        T.verifyLandings(stripped).ok === false
        && JSON.stringify(T.verifyLandings(stripped).unsigned) === JSON.stringify([1]));
}

// ---------------------------------------------------------------- S7 ---
// A signing request that cannot be answered refuses; it never lands unsigned.
{
    const out = (() => {
        try { T.mint({ from: 'station-a', slots: { title: 'bad principal' }, now: FIXED, signer: 'not a principal!' }); return { threw: false }; }
        catch (e) { return { threw: true, code: e && e.code }; }
    })();
    ok('S7 a signer the key lane cannot name refuses typed E_TRAVELER_SIGNATURE',
        out.threw && out.code === 'E_TRAVELER_SIGNATURE', JSON.stringify(out));
}

// ---------------------------------------------------------------- S8 ---
// THE RING: the allowed signer set is address content (vant#559, 2nd half).
{
    const a = T.mint({ from: 'station-a', slots: { title: 'ring' }, now: FIXED, signers: ['station-a'] });
    const b = T.mint({ from: 'station-a', slots: { title: 'ring' }, now: FIXED, signers: ['station-a', 'station-b'] });
    ok('S8 the same payload under DIFFERENT signer sets has different addresses',
        a.id !== b.id, JSON.stringify({ one: a.id, two: b.id }));
    const reordered = T.mint({ from: 'station-a', slots: { title: 'ring' }, now: FIXED, signers: ['station-b', 'station-a'] });
    ok('S8b the set is sorted: insertion order does not re-address', reordered.id === b.id,
        JSON.stringify({ b: b.id, reordered: reordered.id }));
    ok('S8c the packet carries the SORTED ring and verifies at the v2 address',
        JSON.stringify(b.signers) === JSON.stringify(['station-a', 'station-b'])
        && T.verify(b).ok === true && T.verify(b).addressVersion === 2 && T.verify(b).readOnly === false,
        JSON.stringify({ signers: b.signers, verdict: T.verify(b) }));
    const v1 = clone(a);
    delete v1.av;
    delete v1.signers;   // a pre-ring packet exists before the ring did
    v1.id = T.contentAddressV1(v1);
    const v1v = T.verify(v1);
    ok('S8d an old v1 address still verifies, flagged legacy AND read-only',
        v1v.ok === true && v1v.addressVersion === 1 && v1v.readOnly === true && v1v.legacyAddressing === true,
        JSON.stringify(v1v));
    let widened = null;
    try { T.advance(a, { op: 'hop', by: 'station-b', signers: ['station-a', 'station-b'] }); } catch (e) { widened = e && e.code; }
    let offRingHop = null;
    try { T.advance(a, { op: 'hop', by: 'station-b', signer: 'station-b' }); } catch (e) { offRingHop = e && e.code; }
    const narrowed = T.advance(b, { op: 'hop', by: 'station-a', signers: ['station-a'] });
    ok('S8e a hop may NARROW the ring, never widen it, and an off-ring signer cannot land',
        widened === 'E_TRAVELER_SIGNERS' && offRingHop === 'E_TRAVELER_SIGNERS'
        && JSON.stringify(narrowed.signers) === JSON.stringify(['station-a']) && T.verify(narrowed).ok === true,
        JSON.stringify({ widened, offRingHop, narrowed: narrowed.signers }));
    // A signature that is real but outside the packet's own ring is its own
    // gap class - the enrolled ring is this NODE's trust, not the route's.
    const off = clone(a);
    const row = { seq: 2, op: 'hop', by: 'station-b', ts: FIXED + 1 };
    off.steps = off.steps.concat([row]);
    off.seq = 2;
    off.id = T.contentAddress(off);
    row.landedId = off.id;
    row.signer = 'station-b';
    row.sig = agentKeys.sign('station-b', T.landingClaim(row));
    const offVerdict = T.verifyLandings(off);
    const bolted = clone(v1);
    bolted.signers = ['station-b'];
    ok('S8g a ring bolted onto a v1 id does not verify (the legacy fallback is closed)',
        T.verify(bolted).ok === false, JSON.stringify(T.verify(bolted)));
    ok('S8f a well-formed signature from outside the carried ring is named OFF RING, not signed',
        offVerdict.ok === false && JSON.stringify(offVerdict.offRing) === JSON.stringify([2])
        && offVerdict.signed.length === 0 && /off ring: 2/.test(T.auditReport(off)),
        JSON.stringify(offVerdict));
}

// ---------------------------------------------------------------- S9 ---
// (upgrade half) A v1 packet upgrades when the HOP names the ring.
function asV1(t, opts) {
    const o = opts || {};
    const out = clone(t);
    delete out.av;
    delete out.signers;
    delete out.upgradedFrom;
    if (o.unsigned) {
        for (const row of out.steps) { delete row.sig; delete row.signer; delete row.landedId; }
    }
    out.id = T.contentAddressV1(out);
    // A real v1 packet signed over ITS OWN address. Re-stamp and re-sign, or
    // the fixture would carry a claim naming the v2 id it never had.
    if (!o.unsigned) {
        const recordAlg = require(path.join(ROOT, 'lib', 'record-alg'));
        for (const row of out.steps) {
            if (!row.signer) continue;
            row.landedId = out.id;
            // (vant#595) A landing row's bytes now bind its `alg`/`kid` stamp,
            // so a re-signed fixture must bind them too.
            row.sig = agentKeys.sign(row.signer, recordAlg.bindBody(T.landingClaim(row), row.alg, row.kid));
        }
    }
    return out;
}
{
    const base = T.mint({ from: 'up-a', slots: { title: 'v1 explicit ring' }, now: FIXED });
    const v1 = asV1(base, { unsigned: true });
    agentKeys.enroll('up-a', agentKeys.ensure('up-a').publicKey);
    let next = null, threw = null;
    try { next = T.advance(v1, { op: 'hop', by: 'up-a', signer: 'up-a', signers: ['up-a'] }); }
    catch (e) { threw = e; }
    const nv = next ? T.verify(next) : {};
    ok('S9 a v1 packet upgrades when the hop names the ring: av 2, ring carried, verifies',
        !!next && next.av === 2 && JSON.stringify(next.signers) === JSON.stringify(['up-a'])
        && nv.ok === true && nv.addressVersion === 2 && nv.readOnly === false,
        threw ? threw.code + ': ' + threw.message : JSON.stringify({ av: next && next.av, signers: next && next.signers, verdict: nv }));
    ok('S9b the upgrade records the OLD id outside the address, and status reports it',
        !!next && next.upgradedFrom && next.upgradedFrom.id === v1.id && next.upgradedFrom.addressVersion === 1
        && next.id !== v1.id && T.status(next).upgradedFrom.id === v1.id
        && T.status(next).addressVersion === 2,
        !next ? 'no upgraded packet' : JSON.stringify({ upgradedFrom: next.upgradedFrom, status: T.status(next) }));
    if (!next) {
        ok('S9c the upgraded packet is then advanceable, and the provenance rides every hop', false, 'no upgraded packet');
    } else {
        const again = T.advance(next, { op: 'hop', by: 'up-a', signer: 'up-a' });
        ok('S9c the upgraded packet is then advanceable, and the provenance rides every hop',
            again.upgradedFrom && again.upgradedFrom.id === v1.id && T.verify(again).ok === true
            && T.verify(again).addressVersion === 2,
            JSON.stringify({ again: again.id, upgradedFrom: again.upgradedFrom, verdict: T.verify(again) }));
    }
}

// ---------------------------------------------------------------- S10 ---
// A v1 packet whose landings all verify under one enrolled key proves its
// own one-member ring; no hop declaration needed.
{
    agentKeys.enroll('up-b', agentKeys.ensure('up-b').publicKey);
    const base = T.mint({ from: 'up-b', slots: { title: 'v1 signed birth' }, now: FIXED, signer: 'up-b' });
    const v1 = asV1(base);
    ok('S10 control: the v1 packet carries a valid landing signature, and no ring',
        T.verifyLandings(v1).ok === true && v1.signers === undefined);
    let next = null, threw = null;
    try { next = T.advance(v1, { op: 'hop', by: 'up-b', signer: 'up-b' }); } catch (e) { threw = e; }
    ok('S10 a v1 packet with one signed principal derives that one-member ring and upgrades',
        !!next && JSON.stringify(next.signers) === JSON.stringify(['up-b']) && T.verify(next).ok === true
        && next.upgradedFrom && next.upgradedFrom.id === v1.id,
        threw ? threw.code + ': ' + threw.message : JSON.stringify({ signers: next && next.signers, upgradedFrom: next && next.upgradedFrom }));
}

// ---------------------------------------------------------------- S11 ---
// An unproven packet still refuses - the successor rule, not an invented ring.
{
    const v1 = asV1(T.mint({ from: 'up-a', slots: { title: 'v1 unproven' }, now: FIXED }), { unsigned: true });
    let err = null;
    try { T.advance(v1, { op: 'hop', by: 'up-a' }); } catch (e) { err = e; }
    ok('S11 (control) an unsigned v1 packet with no hop ring REFUSES with the successor rule',
        err && err.code === 'E_TRAVELER_ADDRESS_READ_ONLY' && /Mint a successor/.test(err.message),
        JSON.stringify(err && { code: err.code, message: err.message }));
    ok('S11b the refusal NAMES why no ring could be proven (a signature condition)',
        err && /landing\(s\) carry no signature/.test(err.message),
        JSON.stringify(err && { message: err.message }));
}

// ---------------------------------------------------------------- S12 ---
// The upgrade runs only on an address that DERIVES. Tamper never re-addresses.
{
    const v1 = asV1(T.mint({ from: 'up-a', slots: { title: 'v1 bent' }, now: FIXED }), { unsigned: true });
    v1.slots.title = 'bent after the address was written';
    let err = null;
    try { T.advance(v1, { op: 'hop', by: 'up-a', signers: ['up-a'] }); } catch (e) { err = e; }
    ok('S12 a tampered v1 packet refuses E_TRAVELER_ADDRESS, not the upgrade path',
        err && err.code === 'E_TRAVELER_ADDRESS', JSON.stringify(err && { code: err.code }));
    const v2 = T.mint({ from: 'up-a', slots: { title: 'v2 bent' }, now: FIXED });
    v2.slots.title = 'bent after the address was written';
    let err2 = null;
    try { T.advance(v2, { op: 'hop', by: 'up-a' }); } catch (e) { err2 = e; }
    ok('S12b a tampered v2 packet refuses too (advance verifies its input)',
        err2 && err2.code === 'E_TRAVELER_ADDRESS', JSON.stringify(err2 && { code: err2.code }));
}

// ---------------------------------------------------------------- S13 ---
// A hop-declared ring must COVER the landings the old packet already carries.
{
    const base = T.mint({ from: 'up-b', slots: { title: 'v1 off-ring' }, now: FIXED, signer: 'up-b' });
    const v1 = asV1(base);
    let err = null;
    try { T.advance(v1, { op: 'hop', by: 'up-a', signers: ['up-a'] }); } catch (e) { err = e; }
    ok('S13 an upgrade ring that omits a real landing signer refuses E_TRAVELER_SIGNERS',
        err && err.code === 'E_TRAVELER_SIGNERS' && /up-b/.test(err.message),
        JSON.stringify(err && { code: err.code, message: err.message }));
}

// ---------------------------------------------------------------- S14 ---
// THE BINDING: a row certifies ONE packet. Two packets minted by the same
// station at the same instant share their step coordinates, so a row moved
// between them does not move the content address. Pre-fix the stolen
// signature read as a landing; now it is named FOREIGN.
{
    agentKeys.enroll('up-a', agentKeys.ensure('up-a').publicKey);
    const a = T.mint({ from: 'up-a', slots: { title: 'packet a' }, now: FIXED, signer: 'up-a' });
    const b = T.mint({ from: 'up-a', slots: { title: 'packet b' }, now: FIXED, signer: 'up-a' });
    ok('S14 control: two packets share their step coordinates and differ only by id',
        a.id !== b.id && JSON.stringify(a.steps[0]) !== JSON.stringify(b.steps[0])
        && a.steps[0].seq === b.steps[0].seq && a.steps[0].by === b.steps[0].by && a.steps[0].ts === b.steps[0].ts,
        JSON.stringify({ a: a.id, b: b.id }));
    ok('S14a control: the genuine packet is SIGNED (so the lift below is a real signature)',
        T.verifyLandings(a).ok === true && JSON.stringify(T.verifyLandings(a).signed) === JSON.stringify([1]));

    const lifted = clone(a);
    lifted.steps[0] = clone(b.steps[0]);          // same coords -> the address does not move
    ok('S14b control: the lifted row leaves the address untouched - verify() still passes',
        T.contentAddress(lifted) === a.id && T.verify(lifted).ok === true);
    const sig = T.verifyLandings(lifted);
    ok('S14c a signature lifted from another packet is named ANOTHER PACKET, not signed',
        sig.ok === false && JSON.stringify(sig.foreignLanding) === JSON.stringify([1])
        && sig.signed.length === 0 && sig.badSignature.length === 0 && sig.unsigned.length === 0,
        JSON.stringify(sig));
    ok('S14d the 8.5.2 report names the foreign landing instead of certifying the route',
        /landing signatures: GAPS \(.*another packet: 1/.test(T.auditReport(lifted)));
    ok('S14e status() publishes the gap too',
        (T.status(lifted).signatures.foreignLanding || []).length === 1
        && T.status(lifted).signatures.foreignLanding[0] === 1);
    ok('S14f a stamped id that names no row is FOREIGN, not merely unsigned',
        (T.verifyLandings(Object.assign(clone(lifted), { steps: [Object.assign(clone(lifted.steps[0]), { landedId: 'deadbeef' })] })).foreignLanding || []).length === 1);
}

// ---------------------------------------------------------------- S15 ---
// The upgrade keeps its own evidence: rows signed under the predecessor id
// stay signed (the old id is a prefix derivation of this payload), and naming
// a stranger as the predecessor buys nothing.
{
    const base = T.mint({ from: 'up-b', slots: { title: 'upgrade chain' }, now: FIXED, signer: 'up-b' });
    agentKeys.enroll('up-b', agentKeys.ensure('up-b').publicKey);
    const v1 = asV1(base);
    const upgraded = T.advance(v1, { op: 'hop', by: 'up-b', signer: 'up-b' });
    const sig = T.verifyLandings(upgraded);
    ok('S15 control: a real upgrade keeps BOTH rows signed (the predecessor id derives from this payload)',
        !!upgraded.upgradedFrom && upgraded.upgradedFrom.id === v1.id
        && sig.ok === true && JSON.stringify(sig.signed) === JSON.stringify([1, 2]) && (sig.foreignLanding || []).length === 0,
        JSON.stringify({ upgradedFrom: upgraded.upgradedFrom, sig }));

    const stranger = T.mint({ from: 'up-b', slots: { title: 'another route' }, now: FIXED, signer: 'up-b' });
    const declared = clone(upgraded);
    declared.upgradedFrom = { id: stranger.id, addressVersion: 1 };
    ok('S15b the verdict binds by DERIVATION, not by the declared upgradedFrom: re-declaring it changes nothing',
        T.verifyLandings(declared).ok === true && T.verify(declared).ok === true);

    const lifted = clone(declared);
    lifted.steps[0] = clone(stranger.steps[0]);    // same coords -> the address does not move
    ok('S15c control: the lifted row leaves the address untouched - verify() passes',
        T.contentAddress(lifted) === upgraded.id && T.verify(lifted).ok === true);
    const lv = T.verifyLandings(lifted);
    ok('S15d a row lifted from another packet stays FOREIGN even when upgradedFrom names that packet',
        lv.ok === false && JSON.stringify(lv.foreignLanding) === JSON.stringify([1])
        && JSON.stringify(lv.signed) === JSON.stringify([2]), JSON.stringify(lv));
}

// ---------------------------------------------------------------- S16 ---
// The prefix reconstruction: a station merges a part into `slots`, so the
// earlier address had different slots. The row still binds, and it gets its
// LAST part below.
{
    agentKeys.enroll('up-a', agentKeys.ensure('up-a').publicKey);
    const t = T.mint({ from: 'up-a', slots: { title: 'assembly' }, now: FIXED, signer: 'up-a', signers: ['up-a'] });
    const h1 = T.advance(t, { op: 'hop', by: 'up-a', signer: 'up-a', part: { name: 'gear', payload: { teeth: 12 } } });
    const h2 = T.advance(h1, { op: 'hop', by: 'up-a', signer: 'up-a' });
    const sig = T.verifyLandings(h2);
    ok('S16 a part merged mid-route does not orphan the earlier rows (slots are reconstructed per prefix)',
        h2.slots.assembly && h2.slots.assembly.gear && sig.ok === true
        && JSON.stringify(sig.signed) === JSON.stringify([1, 2, 3]), JSON.stringify(sig));
    // The named boundary: a ring that dropped a principal who never landed is
    // not in the packet, so that earlier address cannot be re-derived. The
    // verdict is unproven (fail-closed), never a signature credited to a row
    // this payload cannot answer for.
    const narrow = T.mint({ from: 'up-a', slots: { title: 'narrowed' }, now: FIXED, signer: 'up-a', signers: ['up-a', 'up-b'] });
    const n1 = T.advance(narrow, { op: 'hop', by: 'up-a', signer: 'up-a', signers: ['up-a'] });
    const nsig = T.verifyLandings(n1);
    ok('S16b boundary: an unlanded signer dropped by a narrowing ring leaves seq 1 UNPROVABLE (named, never credited)',
        nsig.ok === false && JSON.stringify(nsig.unprovableLanding) === JSON.stringify([1])
        && nsig.foreignLanding.length === 0
        && JSON.stringify(nsig.signed) === JSON.stringify([2]), JSON.stringify(nsig));
}

// ---------------------------------------------------------------- S17 ---
// THE SPLIT: unprovable history is not another packet's row. The weaker list
// is a hash of THIS payload, so the narrowed row lands there and a row lifted
// from a different packet still reads FOREIGN.
{
    agentKeys.enroll('up-a', agentKeys.ensure('up-a').publicKey);
    agentKeys.enroll('up-b', agentKeys.ensure('up-b').publicKey);
    const narrow = T.mint({ from: 'up-a', slots: { title: 'split' }, now: FIXED, signer: 'up-a', signers: ['up-a', 'up-b'] });
    const n1 = T.advance(narrow, { op: 'hop', by: 'up-a', signer: 'up-a', signers: ['up-a'] });
    const v = T.verifyLandings(n1);
    ok('S17 a row whose address needs a dropped principal is UNPROVABLE, not FOREIGN',
        JSON.stringify(v.unprovableLanding) === JSON.stringify([1]) && v.foreignLanding.length === 0
        && JSON.stringify(v.signed) === JSON.stringify([2]) && v.ok === false, JSON.stringify(v));
    ok('S17b the 8.5.2 report names the unprovable class and keeps "another packet" empty',
        /unprovable: 1/.test(T.auditReport(n1)) && /another packet: none/.test(T.auditReport(n1)));
    const other = T.mint({ from: 'up-a', slots: { title: 'elsewhere' }, now: FIXED, signer: 'up-a', signers: ['up-a'] });
    const lifted = clone(n1);
    lifted.steps[0] = clone(other.steps[0]);   // same coords -> the address does not move
    ok('S17c control: the lifted row leaves the address untouched - verify() still passes',
        T.contentAddress(lifted) === n1.id && T.verify(lifted).ok === true);
    const lv = T.verifyLandings(lifted);
    ok('S17d a row from another packet stays FOREIGN (the unprovable list never absorbs it)',
        JSON.stringify(lv.foreignLanding) === JSON.stringify([1]) && lv.unprovableLanding.length === 0,
        JSON.stringify(lv));
}

console.log('\n--- RESULTS ---');
console.log('  Passed:  ' + pass);
console.log('  Failed:  ' + fail);
process.exit(fail > 0 ? 1 : 0);
