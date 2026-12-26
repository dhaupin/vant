#!/usr/bin/env node
/**
 * TRAVELER SUITE - the enterprise router object (pass 254, prd-web.md)
 *
 * Pins the traveler-contract kit (web/kit/contracts/traveler-contract.js):
 *   1. the builder composes the schema-stamped packet, shape law null
 *   2. the LEDGER law: append-only, ascending seq, seq == ledger length
 *      (re-open / rewrite / gap refusals are typed E_TRAVELER_STEP)
 *   3. the ADDRESS law: id is an opaque hex content address (traversal
 *      attempts refuse E_TRAVELER_ADDRESS)
 *   4. THE SCHEMA-RIZER: legacy tr/0 migrates + stamps; unknown FUTURE
 *      versions refuse typed E_TRAVELER_SCHEMA (never guesses forward)
 *   5. runtime-agnostic kit (same scan law as the r/2 contract)
 *   6. vendored copies are byte-identical to kit head, pins at head
 *   7. the pod face's plain-copy agrees with kit head (constants + law)
 *
 * Run: node tests/traveler.test.js (after node scripts/vendor-relay-kit.js)
 */

const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const kitPath = path.join(ROOT, 'web', 'kit', 'contracts', 'traveler-contract.js');
const T = require(kitPath);

let pass = 0, fail = 0;
function ok(name, cond, extra) {
    if (cond) { pass++; console.log('  \u2713 ' + name); }
    else { fail++; console.log('  \u2717 ' + name + (extra ? ' :: ' + extra : '')); }
}

console.log('\n\u2708 TRAVELER SUITE (the enterprise router object, tr/1)\n');

// ---- 1. builder + shape law ----
const t = T.wireTraveler({ id: 'aabbccdd11223344', from: 'bolete-browser', slots: { wish: 'hello' } });
ok('1a. builder stamps tr/1 + ledger birth step', t.tr === 'tr/1' && t.seq === 1 && t.steps[0].op === 'open');
ok('1b. shape law: a legal packet refuses nothing', T.travelerShape(t) === null);
ok('1c. shape law: non-object refuses SHAPE', T.travelerShape(null) !== null && T.travelerShape('x').code === 'E_TRAVELER_SHAPE');
ok('1d. slots ceiling enforced (state > 512KiB refuses)',
    T.travelerShape(Object.assign({}, t, { slots: { wall: 'x'.repeat(T.TRAVEL_MAX_CTEXT + 1) } })).code === 'E_TRAVELER_SHAPE');

// ---- 2. ledger law ----
const two = Object.assign({}, t, { steps: t.steps.concat([{ seq: 2, op: 'hop', by: 'relay-1', ts: 1 }]) });
two.seq = two.steps.length;
ok('2a. an appended hop stays legal', T.travelerShape(two) === null);
ok('2b. re-opened seq refuses STEP', T.travelerShape(Object.assign({}, two, { steps: two.steps.concat([{ seq: 2, op: 'hop', by: 'evil', ts: 2 }]) })).code === 'E_TRAVELER_STEP');
ok('2c. seq stamp != ledger length refuses STEP', T.travelerShape(Object.assign({}, two, { seq: 99 })).code === 'E_TRAVELER_STEP');
ok('2d. gapped seq refuses STEP',
    T.travelerShape(Object.assign({}, two, { steps: [{ seq: 7, op: 'hop', by: 'x', ts: 0 }] })).code === 'E_TRAVELER_STEP');

// ---- 3. address law ----
ok('3a. traversal-shaped id refuses ADDRESS', T.travelerShape(Object.assign({}, t, { id: '../etc/passwd' })).code === 'E_TRAVELER_ADDRESS');
ok('3b. short id refuses ADDRESS', T.travelerShape(Object.assign({}, t, { id: 'abcd' })).code === 'E_TRAVELER_ADDRESS');
ok('3c. a legit 32-hex id is opaque-legal', T.travelerShape(Object.assign({}, t, { id: '0123456789abcdef0123456789abcdef' })) === null);

// ---- 4. the schema-rizer ----
const legacy = { tr: 'tr/0', id: 'aabbccdd11223344', from: 'old-front', slots: { x: 1 }, steps: [{ seq: 1, op: 'open', by: 'old-front', ts: 0 }] };
const rized = T.schemaRize(legacy);
ok('4a. legacy migrates forward + stamps truthfully', rized.tr === 'tr/1' && rized.rized && rized.rized.from === 'tr/0' && rized.rized.to === 'tr/1');
ok('4b. the migration lands IN the ledger (append, never rewrite)', rized.steps.length === 2 && rized.steps[1].op === 'rize');
ok('4c. slots ride verbatim through the rize', JSON.stringify(rized.slots) === JSON.stringify(legacy.slots));
ok('4d. current-version input is untouched (no phantom stamp)', T.schemaRize(t).tr === 'tr/1' && !T.schemaRize(t).rized);
ok('4e. unknown FUTURE version refuses typed (never guesses forward)',
    T.travelerShape(Object.assign({}, t, { tr: 'tr/9' })).code === 'E_TRAVELER_SCHEMA');

// ---- 5. runtime-agnostic kit ----
const kitSource = fs.readFileSync(kitPath, 'utf8');
ok('5. the traveler kit stays runtime-agnostic (no Node/Workers APIs)',
    !(/require\(|process\.|Buffer|Response|caches|crypto\.subtle/).test(kitSource));

// ---- 6. vendored copies + pins ----
const vendoredTargets = [
    'web/dashboard/functions/lib/traveler-contract.cjs',
    'web/dashboard/functions/lib/traveler-contract.d.cts',
    'web/relay/functions/lib/traveler-contract.cjs',
    'web/relay/functions/lib/traveler-contract.d.cts'
];
const crypto = require('crypto');
const kitHead = crypto.createHash('sha256').update(kitSource).digest('hex');
const typesSource = fs.readFileSync(path.join(ROOT, 'web', 'kit', 'contracts', 'traveler-contract.d.ts'));
const typesHead = crypto.createHash('sha256').update(typesSource).digest('hex');
for (const rel of vendoredTargets) {
    const abs = path.join(ROOT, rel);
    const isTypes = rel.endsWith('.d.cts');
    const head = isTypes ? typesHead : kitHead;
    const pinFile = abs + '.sha256';
    const present = fs.existsSync(abs) && fs.existsSync(pinFile);
    const pin = present ? fs.readFileSync(pinFile, 'utf8').trim().split(/\s+/)[0] : null;
    const actual = present ? crypto.createHash('sha256').update(fs.readFileSync(abs)).digest('hex') : null;
    ok('6. vendored+pin at kit head: ' + rel, pin === head && actual === head, 'rerun: node scripts/vendor-relay-kit.js');
}

// ---- 7. the pod face's plain-copy agrees with kit head ----
const face = require(path.join(ROOT, 'lib', 'api')).relay;
ok('7a. face event + version mirror kit head', face.EVENT_TRAVEL === T.TRAVEL_WIRE_EVENT && face.TRAVEL_VERSION === T.TRAVEL_VERSION);
ok('7b. face known-schema set mirrors kit head', JSON.stringify(face.TRAVEL_KNOWN) === JSON.stringify(T.TRAVEL_KNOWN));
const faceVerdict = face.TRAVEL_SHAPE_LAW(two);
ok('7c. the face law agrees with the kit law on a legal packet', faceVerdict === null);
ok('7d. the face law agrees on a rewrite attempt (typed code)',
    String(face.TRAVEL_SHAPE_LAW(Object.assign({}, two, { seq: 99 }))).includes('E_TRAVELER_STEP'));
// the bridge family dispatches the traveler onto the door's verbs
const fam = face.BRIDGE_FAMILIES || [];
ok('7e. relay.travel is a registered bridge family', fam.indexOf('relay.travel') !== -1, 'families=' + fam.join(','));

// full kit-law parity: the pod's plain copy must agree with the kit on every
// shape branch, not only the legal packet and seq rewrite.
const faceAgrees = (packet) => {
    const kr = T.travelerShape(packet);
    return (kr ? kr.code : null) === face.TRAVEL_SHAPE_LAW(packet);
};
const v1 = Object.assign({}, two);
delete v1.av;
const v2 = Object.assign({}, v1, { av: 2, signers: ['b', 'a'] });
const legalCases = [
    two,
    v1,
    v2,
    legacy,
    Object.assign({}, two, { seq: undefined }),
    Object.assign({}, two, { seq: '2' }),
];
ok('7f. face and kit accept the same legal v1/v2/tr-0 packets (absent or non-number seq accepted)',
    legalCases.every((p) => faceAgrees(p) && T.travelerShape(p) === null && face.TRAVEL_SHAPE_LAW(p) === null),
    JSON.stringify(legalCases.map((p) => ({ kit: T.travelerShape(p), face: face.TRAVEL_SHAPE_LAW(p) }))));
const signerCases = [
    Object.assign({}, v2, { av: 1 }),
    Object.assign({}, v2, { av: '2' }),
    Object.assign({}, v1, { signers: ['a'] }),
    Object.assign({}, v2, { signers: [] }),
    Object.assign({}, v2, { signers: 'a' }),
    Object.assign({}, v2, { signers: Array.from({ length: T.TRAVEL_SIGNER_MAX + 1 }, (_, i) => 's' + i) }),
    Object.assign({}, v2, { signers: ['a', 'a'] }),
    Object.assign({}, v2, { signers: ['bad name'] }),
];
ok('7g. face and kit agree on av and signer-ring refusals (E_TRAVELER_SHAPE)',
    signerCases.every((p) => faceAgrees(p) && face.TRAVEL_SHAPE_LAW(p) === 'E_TRAVELER_SHAPE'),
    JSON.stringify(signerCases.map((p) => ({ kit: T.travelerShape(p), face: face.TRAVEL_SHAPE_LAW(p) }))));
const manySteps = Array.from({ length: T.TRAVEL_STEP_MAX + 1 }, (_, i) => ({ seq: i + 1, op: 'hop', by: 'x', ts: i }));
const ceilingCases = [
    Object.assign({}, two, { slots: { wall: 'x'.repeat(T.TRAVEL_MAX_CTEXT + 1) } }),
    Object.assign({}, two, { steps: manySteps, seq: manySteps.length }),
];
ok('7h. face and kit agree on slots ceiling (SHAPE) and 513-step ledger ceiling (STEP)',
    faceAgrees(ceilingCases[0]) && face.TRAVEL_SHAPE_LAW(ceilingCases[0]) === 'E_TRAVELER_SHAPE'
    && faceAgrees(ceilingCases[1]) && face.TRAVEL_SHAPE_LAW(ceilingCases[1]) === 'E_TRAVELER_STEP',
    JSON.stringify(ceilingCases.map((p) => ({ kit: T.travelerShape(p), face: face.TRAVEL_SHAPE_LAW(p) }))));
const maxSteps = manySteps.slice(0, T.TRAVEL_STEP_MAX);
const maxPacket = Object.assign({}, two, { steps: maxSteps, seq: maxSteps.length });
ok('7h-2. face and kit both accept a 512-step ledger at the ceiling (boundary)',
    faceAgrees(maxPacket) && T.travelerShape(maxPacket) === null
    && face.TRAVEL_SHAPE_LAW(maxPacket) === null,
    JSON.stringify({ kit: T.travelerShape(maxPacket), face: face.TRAVEL_SHAPE_LAW(maxPacket) }));
const otherCases = [
    Object.assign({}, two, { seq: 99 }),
    Object.assign({}, two, { seq: NaN }),
    Object.assign({}, two, { steps: [] }),
    Object.assign({}, two, { steps: [{ seq: '1', op: 'open' }] }),
    Object.assign({}, two, { steps: [{ seq: 1, op: 7 }] }),
    null,
    'x',
    [],
    Object.assign({}, two, { tr: 9 }),
    Object.assign({}, two, { tr: 'tr/9' }),
    Object.assign({}, two, { id: '../etc/passwd' }),
];
ok('7i. face and kit agree on ledger, shape and schema refusals',
    otherCases.every(faceAgrees),
    JSON.stringify(otherCases.map((p) => ({ kit: T.travelerShape(p), face: face.TRAVEL_SHAPE_LAW(p) }))));

console.log('\n--- RESULTS ---');
console.log('  Passed:  ' + pass);
console.log('  Failed:  ' + fail);
process.exit(fail > 0 ? 1 : 0);
