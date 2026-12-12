#!/usr/bin/env node
/**
 * The kit traveler writer stamps the address generation (vant#559, kit half).
 *
 * THE GAP. lib/traveler.js derives a v2 address over
 * {av:2, tr, slots, steps, policy?, signers?} with the ring sorted, and a
 * packet with NO `av` verifies as a v1 address that `advance()` refuses
 * (E_TRAVELER_ADDRESS_READ_ONLY). web/kit/contracts/traveler-contract.js
 * `wireTraveler()` stamped neither `av` nor `signers`, so every newly built
 * kit packet was a v1 packet by accident - it read fine and could not move.
 *
 * THE FIX. The builder always stamps `av: 2` and, when given one, the sorted
 * + de-duplicated `signers` ring; `travelerShape()` validates both (absent
 * `av` stays legal: the door still relays old packets; present `av` must be 2;
 * a ring needs av:2, unique principal names, max 64); `schemaRize()` stamps
 * the generation on a legacy lift and preserves the ring.
 *
 * THE KIT STILL DOES NOT COMPUTE THE ID. The sender's hash layer must derive
 * the v2 address with the lib's formula. This suite proves the two halves fit:
 * a kit-shaped packet whose id is the LIB's v2 derivation verifies and
 * advances; the same packet under a v1 id verifies read-only and is refused.
 *
 * THE PINS
 *   K1  the builder stamps av:2 (DISCRIMINATING: pre-fix the key is absent);
 *       deleting it leaves a legal v1 packet (CONTROL)
 *   K2  the ring is sorted/de-duplicated; bad principals, an empty ring, a
 *       duplicate, >64, and a ring without av:2 all refuse E_TRAVELER_SHAPE
 *       (the refusal pins are DISCRIMINATING: pre-fix all were accepted)
 *   K3  cross-boundary: kit fields + the lib's v2 id -> verify ok + advance ok;
 *       the same packet under a v1 id -> read-only + advance refused. The v2
 *       half is a CONTRACT control (the lib half landed already); the refusal
 *       half is the behaviour the kit change exists to end
 *   K4  schemaRize stamps av:2 on a tr/0 lift and keeps the legacy id until
 *       the caller re-addresses; a current tr/1 packet is untouched
 *   K5  the vendored dashboard copy behaves the same (one law, vendored bytes)
 *
 * Run: node tests/kit-traveler-address.test.js
 */
'use strict';

const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const KIT = require(path.join(ROOT, 'web', 'kit', 'contracts', 'traveler-contract.js'));
const VENDORED = require(path.join(ROOT, 'web', 'dashboard', 'functions', 'lib', 'traveler-contract.cjs'));
const T = require(path.join(ROOT, 'lib', 'traveler.js'));

let pass = 0, fail = 0;
function ok(name, cond, extra) {
    if (cond) { pass++; console.log('  \u2713 ' + name); }
    else { fail++; console.log('  \u2717 ' + name + (extra ? ' :: ' + extra : '')); }
}
const id16 = 'a'.repeat(16);
const shapeCode = (t) => (KIT.travelerShape(t) || {}).code || null;

console.log('\n\ud83e\uddf3 KIT TRAVELER ADDRESS (vant#559, kit half)\n');

// ---------------------------------------------------------------- K1 ---
{
    const t = KIT.wireTraveler({ id: id16, from: 'kit-sender', slots: { title: 'k1' } });
    ok('K1 the builder stamps av:2 (a newly built packet is advanceable)', t.av === 2, JSON.stringify(t.av));
    ok('K1b the schema stamp is still tr/1 + v.major 2', t.tr === 'tr/1' && t.v && t.v.major === 2);
    const v1 = Object.assign({}, t);
    delete v1.av;
    ok('K1c a packet with no av is still a legal v1 packet (the door relays old packets)', KIT.travelerShape(v1) === null);
}

// ---------------------------------------------------------------- K2 ---
{
    const r = KIT.wireTraveler({ id: id16, signers: ['b-station', 'a-station', 'a-station'] });
    ok('K2 the writer sorts and de-duplicates the ring', JSON.stringify(r.signers) === JSON.stringify(['a-station', 'b-station']), JSON.stringify(r.signers));
    ok('K2b a legal ring passes the shape law', KIT.travelerShape(r) === null);

    const base = KIT.wireTraveler({ id: id16 });
    const withRing = (extra) => Object.assign({}, base, extra);
    ok('K2c a non-principal signer refuses E_TRAVELER_SHAPE', shapeCode(withRing({ signers: ['not a principal!'] })) === 'E_TRAVELER_SHAPE');
    ok('K2d an empty ring refuses E_TRAVELER_SHAPE', shapeCode(withRing({ signers: [] })) === 'E_TRAVELER_SHAPE');
    ok('K2e a duplicate signer refuses E_TRAVELER_SHAPE', shapeCode(withRing({ signers: ['a', 'a'] })) === 'E_TRAVELER_SHAPE');
    const tooMany = []; for (let i = 0; i <= KIT.TRAVEL_SIGNER_MAX; i++) tooMany.push('s' + i);
    ok('K2f a ring over the 64-member ceiling refuses E_TRAVELER_SHAPE', shapeCode(withRing({ signers: tooMany })) === 'E_TRAVELER_SHAPE');
    const noAv = withRing({ signers: ['a'] });
    delete noAv.av;
    ok('K2g a ring without av:2 refuses E_TRAVELER_SHAPE (a v1 address does not cover it)', shapeCode(noAv) === 'E_TRAVELER_SHAPE');
    ok('K2h av:1 refuses E_TRAVELER_SHAPE (the kit never speaks a past generation)', shapeCode(withRing({ av: 1 })) === 'E_TRAVELER_SHAPE');
}

// ---------------------------------------------------------------- K3 ---
{
    // The lib's derivation over the kit's own field set: this is the address a
    // sender's hash layer must compute. The builder never does it.
    const packet = KIT.wireTraveler({
        id: '', from: 'kit-sender', slots: { title: 'k3' },
        signers: ['station-a', 'station-b']
    });
    packet.id = T.contentAddress(packet);
    const at = T.verify(packet);
    ok('K3 a kit-shaped packet under the lib v2 id verifies (addressVersion 2, not read-only)',
        at.ok === true && at.addressVersion === 2 && at.readOnly === false, JSON.stringify(at));
    const next = T.advance(packet, { op: 'hop', by: 'station-b' });
    ok('K3b ... and a hop extends it (new id, new packet verifies)',
        next.id !== packet.id && T.verify(next).ok === true);

    const v1 = KIT.wireTraveler({ id: '', from: 'kit-sender', slots: { title: 'k3-v1' } });
    delete v1.av;
    v1.id = T.contentAddressV1(v1);
    const v1at = T.verify(v1);
    ok('K3c the same shape under a v1 id verifies READ-ONLY (the gap this change ends)',
        v1at.ok === true && v1at.addressVersion === 1 && v1at.readOnly === true, JSON.stringify(v1at));
    let refused = null;
    try { T.advance(v1, { op: 'hop', by: 'station-a' }); } catch (e) { refused = e && e.code; }
    ok('K3d ... and a hop is refused E_TRAVELER_ADDRESS_READ_ONLY (the measured pre-fix behaviour)',
        refused === 'E_TRAVELER_ADDRESS_READ_ONLY', String(refused));
}

// ---------------------------------------------------------------- K4 ---
{
    const legacy = { tr: 'tr/0', id: 'b'.repeat(16), slots: {}, steps: [{ seq: 1, op: 'open', by: 'legacy', ts: 0 }] };
    const rized = KIT.schemaRize(legacy);
    ok('K4 a tr/0 lift stamps av:2 so the caller re-addresses under v2', rized.av === 2 && rized.tr === 'tr/1', JSON.stringify({ av: rized.av, tr: rized.tr }));
    ok('K4b ... and keeps the legacy id until that re-address (no silent move)', rized.id === legacy.id);
    const current = KIT.wireTraveler({ id: id16 });
    ok('K4c a current tr/1 packet is untouched (same id, no rize stamp)',
        KIT.schemaRize(current).id === current.id && KIT.schemaRize(current).rized === undefined);
    const ring = KIT.wireTraveler({ id: id16, signers: ['b', 'a'] });
    ok('K4d the rizer preserves a carried ring', JSON.stringify(KIT.schemaRize(ring).signers) === JSON.stringify(['a', 'b']));
}

// ---------------------------------------------------------------- K5 ---
{
    const t = VENDORED.wireTraveler({ id: id16, signers: ['b', 'a'] });
    ok('K5 the vendored copy stamps av:2 and the same sorted ring',
        t.av === 2 && JSON.stringify(t.signers) === JSON.stringify(['a', 'b']));
    ok('K5b the vendored type head names the generation and the ring',
        /TRAVEL_ADDRESS_VERSION/.test(fs.readFileSync(path.join(ROOT, 'web/dashboard/functions/lib/traveler-contract.d.cts'), 'utf8'))
        && /signers\?: string\[\]/.test(fs.readFileSync(path.join(ROOT, 'web/dashboard/functions/lib/traveler-contract.d.cts'), 'utf8')));
}

console.log('\n' + pass + ' passed, ' + fail + ' failed\n');
process.exit(fail === 0 ? 0 : 1);
