#!/usr/bin/env node
/**
 * Round 59b pins - identity must survive a parse -> re-encode hop.
 *
 * Run from the repo root:
 *   node tests/traveler-transport-address.test.js
 *
 * `#630` moved the crew bus onto a CANONICAL envelope encoding (sorted keys)
 * instead of `JSON.stringify`. That is the right property for signing, and it
 * silently broke the traveler: `contentAddress()` hashed
 * `JSON.stringify(slots)` in the sender's insertion order, so a payload that
 * came back through the bus re-serialized with SORTED keys, the receiver
 * re-derived a different address, and a valid traveler was refused with
 * `E_TRAVELER_ADDRESS`. Measured on the tree: `tests/traveler-mesh.test.js`
 * green before `#630`, red after, and red at every commit since.
 *
 * The address is a content identity, so it has to be hashed over the canonical
 * encoder - key order is not content. The legacy derivation stays verifiable so
 * a traveler minted before the switch does not become "tampered" on upgrade.
 *
 *   R59b-T1  a minted traveler verifies
 *   R59b-T2  a slots object with DIFFERENT key insertion order, same content,
 *            re-derives the SAME address (the transport-stability law)
 *   R59b-T3  the canonical encode of a packet survives a plain JSON
 *            round-trip (a CONTROL: JSON.parse/stringify preserves key order,
 *            so the round-trip alone was never the problem - the bus SORTS,
 *            and T2 is the pin that models that)
 *   R59b-T4  a bent slot still refuses typed (the tamper law is intact)
 *   R59b-T5  a LEGACY (JSON.stringify) address still verifies, flagged, and a
 *            changed payload under the legacy form still refuses (COMPAT)
 *   R59b-T6  a v1 (pre-signer-set) address verifies READ-ONLY, cannot be
 *            advanced, and still refuses a changed payload (vant#559 compat)
 */

'use strict';

process.env.VANT_BRAIN = require('./scratch-brain').scratchBrain('r59baddr' + Date.now().toString(36));

let passed = 0, failed = 0;
const failures = [];

function check(name, fn) {
    try { fn(); passed++; console.log('  \u2713 ' + name); }
    catch (e) {
        failed++;
        failures.push(name + ': ' + (e && e.message ? e.message : e));
        console.log('  \u2717 ' + name + ': ' + (e && e.message ? e.message.split('\n')[0] : e));
    }
}
function assert(cond, msg) { if (!cond) throw new Error(msg); }

const T = require('../lib/traveler');

console.log('R59b - the traveler address must not depend on key order\n');

check('R59b-T1 a minted traveler verifies', () => {
    const p = T.mint({ from: 'r59b', slots: { title: 'handoff', job: 'J-1' } });
    const v = T.verify(p);
    assert(v.ok === true, 'a freshly minted traveler does not verify: ' + JSON.stringify(v));
    assert(v.legacyAddressing !== true, 'a fresh mint used the legacy address');
});

check('R59b-T2 key insertion order is not content', () => {
    const a = T.mint({ from: 'r59b', slots: { title: 'handoff', job: 'J-1' }, now: 1764556800000 });
    // Same content, keys inserted in the opposite order - exactly what a
    // sorted-key transport hands the receiver.
    const b = Object.assign({}, a, { slots: { job: 'J-1', title: 'handoff' } });
    assert(T.contentAddress(b) === T.contentAddress(a),
        'a reordered slots object derived a different address: ' + T.contentAddress(b) + ' vs ' + T.contentAddress(a));
    const v = T.verify(b);
    assert(v.ok === true, 'the receiver refused a byte-equivalent packet: ' + JSON.stringify(v));
});

check('R59b-T3 the address survives the JSON round-trip a bus performs', () => {
    const p = T.mint({ from: 'r59b', slots: { zeta: 1, alpha: 2 }, now: 1764556800000 });
    const onTheWire = JSON.parse(JSON.stringify(p));
    assert(T.contentAddress(onTheWire) === p.id,
        'the wire copy no longer answers to its own id (' + T.contentAddress(onTheWire) + ' vs ' + p.id + ')');
    assert(T.verify(onTheWire).ok === true, 'the wire copy was refused');
});

check('R59b-T4 a bent slot still refuses (the tamper law is intact)', () => {
    const p = T.mint({ from: 'r59b', slots: { title: 'handoff' }, now: 1764556800000 });
    const bent = JSON.parse(JSON.stringify(p));
    bent.slots.title = 'bent on the wire';
    const v = T.verify(bent);
    assert(v.ok === false, 'a bent packet verified');
    assert(v.code === 'E_TRAVELER_ADDRESS', 'the refusal code is ' + v.code + ', expected E_TRAVELER_ADDRESS');
});

check('R59b-T5 a LEGACY address still verifies and still catches a change', () => {
    const p = T.mint({ from: 'r59b', slots: { title: 'handoff', job: 'J-1' }, now: 1764556800000 });
    const legacyId = T.contentAddressLegacy(p);
    // A pre-canonical packet predates BOTH the address version and the ring,
    // so the compat fixture models that: no `av`, no `signers`. (A packet that
    // DECLARES av:2 must never fall back to an older derivation.)
    const legacy = Object.assign({}, p, { id: legacyId });
    delete legacy.av;
    delete legacy.signers;
    const v = T.verify(legacy);
    assert(v.ok === true, 'a pre-canonical traveler was called tampered: ' + JSON.stringify(v));
    assert(v.legacyAddressing === true, 'the legacy path was not reported');

    const changed = JSON.parse(JSON.stringify(legacy));
    changed.slots.job = 'J-2';
    assert(T.verify(changed).ok === false, 'a changed payload verified under the legacy address');
});

check('R59b-T6 a v1 address verifies READ-ONLY and cannot be advanced (vant#559 compat)', () => {
    const p = T.mint({ from: 'r59b', slots: { title: 'handoff', job: 'J-1' }, now: 1764556800000 });
    const v1 = Object.assign({}, p, { id: T.contentAddressV1(p) });
    delete v1.av;
    delete v1.signers;
    const v = T.verify(v1);
    assert(v.ok === true, 'a v1 traveler was called tampered: ' + JSON.stringify(v));
    assert(v.addressVersion === 1 && v.legacyAddressing === true && v.readOnly === true,
        'the v1 verdict is not labelled read-only: ' + JSON.stringify(v));
    let refused = null;
    try { T.advance(v1, { op: 'hop', by: 'r59b' }); } catch (e) { refused = e && e.code; }
    assert(refused === 'E_TRAVELER_ADDRESS_READ_ONLY',
        'a v1 packet was extended (or refused with ' + refused + ') - it must be read-only');
    const bent = JSON.parse(JSON.stringify(v1));
    bent.slots.job = 'J-2';
    assert(T.verify(bent).ok === false, 'a changed payload verified under the v1 address');
});

console.log('\n' + passed + ' passed, ' + failed + ' failed');
if (failed) { console.log('\nFailures:'); for (const f of failures) console.log('  - ' + f); }
process.exit(failed ? 1 : 0);
