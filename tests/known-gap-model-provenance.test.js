#!/usr/bin/env node
/**
 * Known-gap row: "A model provenance is self-attested" (T1136-VANT-CPA4D).
 *
 * Vant calls no language model itself, so a caller or env-declared provenance
 * stays self-attestation. This suite pins the safe closure half the row named:
 * a gateway that terminates the model call stamps the resolved version into
 * the row (source: 'gateway') and Vant VERIFIES the HMAC-SHA256 attestation
 * before the row or pin is written.
 *
 *   G1  a valid gateway provenance normalizes with attested:true, lands in
 *       the audit row and the pin store with its non-secret attestation info
 *   G2  the canonical signing bytes are pinned (sorted keys, trimmed values,
 *       null placeholders, source fixed to "gateway")
 *   G3  a tampered field or signature refuses typed and writes no row and no
 *       pin (fail closed, never downgraded to self-attested)
 *   G4  a gateway provenance with no VANT_MODEL_GATEWAY_KEY refuses typed
 *   G5  VANT_MODEL_GATEWAY_KID must match the attestation kid
 *   G6  CONTROL: caller and declared provenance keep their old shape and path
 *   G7  an attestation on a caller/declared row refuses typed, and malformed
 *       attestations refuse typed
 *   G8  a gateway version change appends a model:drift row carrying the
 *       attested marker and moves the pin
 *   G9  verifyAttestation is total: boolean on hostile input, never throws
 *   G10 the export bundle's provenance.json stays honest about
 *       self-attestation and carries the verified gateway pin
 *   G11 a VANT_MODEL_GATEWAY_KEYS ring verifies each configured kid, refuses
 *       unknown/missing kids and wrong keys, and still honours a pinned KID
 *   G12 a malformed ring refuses typed and wins over the single key; unset
 *       ring restores the legacy VANT_MODEL_GATEWAY_KEY path
 *   G13 VANT_MODEL_GATEWAY_REQUIRED refuses caller/declared provenance and
 *       malformed policy values typed, while a valid gateway attestation passes
 *   G14 template and model changes append drift rows naming both identities
 *   G15 responseDigest and attestationBytes bind an optional responseSha256
 *       while legacy untied attestations keep the exact old canonical bytes
 *   G16 a response-bound gateway attestation rides the normalized row, audit
 *       rows and pin metadata without false model drift or breaking old pins
 *   G17 malformed or tampered responseSha256 values refuse typed and
 *       verifyAttestation answers false; caller/declared responseSha256 refuses
 *   G18 Ed25519 gateway attestations verify against pinned base64/PEM public
 *       keys, rotate by kid, audit and pin, and keep HMAC compatible
 *   G19 malformed public-key config and hostile Ed25519 signatures/keys fail
 *       closed typed or answer false, never throw
 *   G20 VANT_MODEL_GATEWAY_REQUIRED requires responseSha256 for both HMAC and
 *       Ed25519 gateway attestations while explicit legacy opt-out keeps untied
 *   G21 provider-signed responses verify Ed25519 bytes with mandatory
 *       responseSha256 and pinned VANT_MODEL_PROVIDER_PUBLIC_KEYS
 *   G22 provider key rotation, kid pinning, wrong keys and malformed keyrings
 *       fail closed
 *   G23 tampered/missing provider response binding, bad signatures, hostile
 *       inputs and strict policy accept verified provider-signed rows
 *   G24 provider-signed provenance observes, pins, audits and avoids false
 *       response-digest drift
 *   G25 signProviderResponse/signGatewayResponse emit response-bound
 *       Ed25519/HMAC attestations that round-trip through normalize() and
 *       verifyAttestation(), and refuse malformed keys, inputs and kids
 *   G26 `vant model sign` emits a JSON row verified by pinned keys, never
 *       prints key material, and refuses bad args/files/keys with clean exits
 *
 * Run: node tests/known-gap-model-provenance.test.js
 */

'use strict';

const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const SCRATCH_BRAIN = require('./scratch-brain').scratchBrain('k1136prov' + Date.now().toString(36));

const audit = require(path.join(ROOT, 'lib', 'audit'));
const provenance = require(path.join(ROOT, 'lib', 'model-provenance'));
const Encrypt = require(path.join(ROOT, 'lib', 'encrypt'));

const results = { passed: 0, failed: 0 };
function pin(name, fn) {
    try {
        fn();
        results.passed++;
        console.log('  \u2713 ' + name);
    } catch (e) {
        results.failed++;
        console.log('  \u2717 ' + name + ': ' + ((e && e.message) || e));
    }
}

const ENV_KEYS = ['VANT_MODEL_GATEWAY_KEY', 'VANT_MODEL_GATEWAY_KID', 'VANT_MODEL_GATEWAY_KEYS', 'VANT_MODEL_GATEWAY_PUBLIC_KEYS', 'VANT_MODEL_GATEWAY_REQUIRED', 'VANT_MODEL_PROVIDER_PUBLIC_KEYS', 'VANT_MODEL_PROVIDER_KID', 'VANT_MODEL_PROVIDER', 'VANT_MODEL', 'VANT_MODEL_VERSION', 'VANT_PROMPT_TEMPLATE_ID'];
const savedEnv = {};
for (const k of ENV_KEYS) savedEnv[k] = process.env[k];
function clearEnv() {
    for (const k of ENV_KEYS) delete process.env[k];
}
function restoreEnv() {
    for (const k of ENV_KEYS) {
        if (savedEnv[k] === undefined) delete process.env[k]; else process.env[k] = savedEnv[k];
    }
}

const GW_KEY = 'gateway-test-key-1136-shared-secret';
const GW_PROVIDER = 'gateway-vendor';
const GW_BASE = {
    provider: GW_PROVIDER,
    model: 'gateway-model',
    modelVersion: '2025-09-29',
    promptTemplateId: 'vant.decision.v1'
};

function brainDir() { return path.resolve(ROOT, 'models', 'private', SCRATCH_BRAIN); }
function pinsPath() { return path.join(brainDir(), 'state', 'model-pins.json'); }
function entries() { const l = audit.getLedger(); return (l && l.entries) || []; }
function appendCount(fn) {
    const before = entries().length;
    fn();
    return entries().length - before;
}
function makeGateway(payload, opts = {}) {
    const fields = Object.assign({}, GW_BASE, payload);
    const bytes = provenance.attestationBytes(fields);
    const sig = opts.signature || Encrypt.hmacSign(bytes, opts.key || process.env.VANT_MODEL_GATEWAY_KEY || GW_KEY);
    const att = { alg: opts.alg || 'hmac-sha256', signature: sig };
    if (opts.noKid !== true) att.kid = opts.kid === undefined ? 'gw-1' : opts.kid;
    return Object.assign({}, fields, { source: 'gateway', attestation: att });
}
const ED_KEYS = {
    'ed-1': crypto.generateKeyPairSync('ed25519'),
    'ed-2': crypto.generateKeyPairSync('ed25519')
};
function edRawPublicB64(keyPair) {
    const der = keyPair.publicKey.export({ format: 'der', type: 'spki' });
    return Buffer.from(der).subarray(-32).toString('base64');
}
function edPublicPem(keyPair) {
    return keyPair.publicKey.export({ format: 'pem', type: 'spki' });
}
function makeEdGateway(payload, opts = {}) {
    const fields = Object.assign({}, GW_BASE, payload);
    const bytes = provenance.attestationBytes(fields);
    const keyPair = opts.keyPair || ED_KEYS['ed-1'];
    const sig = opts.signature || crypto.sign(null, Buffer.from(bytes, 'utf8'), keyPair.privateKey).toString('base64');
    const att = { alg: 'ed25519', signature: sig };
    if (opts.noKid !== true) att.kid = opts.kid === undefined ? 'ed-1' : opts.kid;
    return Object.assign({}, fields, { source: 'gateway', attestation: att });
}
const PROV_KEYS = {
    'prov-1': crypto.generateKeyPairSync('ed25519'),
    'prov-2': crypto.generateKeyPairSync('ed25519')
};
const PROV_BASE = {
    provider: 'provider-sign-vendor',
    model: 'provider-model',
    modelVersion: '2026-03-01',
    promptTemplateId: 'vant.decision.v1'
};
function makeProvider(payload, opts = {}) {
    const fields = Object.assign({}, PROV_BASE, payload);
    if (fields.responseSha256 === undefined) fields.responseSha256 = provenance.responseDigest('provider response');
    const bytes = provenance.providerAttestationBytes(fields);
    const keyPair = opts.keyPair || PROV_KEYS['prov-1'];
    const sig = opts.signature || crypto.sign(null, Buffer.from(bytes, 'utf8'), keyPair.privateKey).toString('base64');
    const att = { alg: opts.alg || 'ed25519', signature: sig };
    if (opts.noKid !== true) att.kid = opts.kid === undefined ? 'prov-1' : opts.kid;
    return Object.assign({}, fields, { source: 'provider', attestation: att });
}
function setProviderRing(keys) {
    process.env.VANT_MODEL_PROVIDER_PUBLIC_KEYS = JSON.stringify(keys);
}
function snapshotModelEnv() {
    const snap = {};
    for (const k of ENV_KEYS) snap[k] = process.env[k];
    return snap;
}
function restoreModelEnv(snap) {
    for (const k of ENV_KEYS) {
        if (snap[k] === undefined) delete process.env[k]; else process.env[k] = snap[k];
    }
}
/** Run the real `vant model sign` child. A child needs a deadline (child-bounds). */
function cliSign(argv, opts = {}) {
    const env = Object.assign({}, process.env);
    for (const k of ENV_KEYS) delete env[k];
    if (opts.env) Object.assign(env, opts.env);
    const r = spawnSync(process.execPath, [path.join(ROOT, 'bin', 'vant.js'), 'model', 'sign'].concat(argv), {
        cwd: opts.cwd || ROOT,
        env,
        encoding: 'utf8',
        timeout: 60000,
        killSignal: 'SIGKILL'
    });
    return { status: r.status, stdout: r.stdout || '', stderr: r.stderr || '', error: r.error };
}
function expectInvalid(fn, label) {
    let err = null;
    try { fn(); } catch (e) { err = e; }
    assert(err, label + ': was accepted');
    assert.strictEqual(err.code, 'E_MODEL_PROVENANCE_INVALID', label + ': wrong code ' + err.code);
    return err;
}

clearEnv();
// This suite grades model provenance, not the standalone gate posture.
process.env.VANT_GATE_STRICT = '0';
// Keep the legacy assertions below explicit: unset is now strict by default.
process.env.VANT_MODEL_GATEWAY_REQUIRED = '0';
process.env.VANT_MODEL_GATEWAY_KEY = GW_KEY;
process.env.VANT_MODEL_GATEWAY_KID = 'gw-1';

console.log('\n=== known-gap model provenance gateway attestation (T1136-VANT-CPA4D) ===\n');

pin('G1 a valid gateway provenance verifies, lands in the audit row and pins attested:true', () => {
    const gw = makeGateway({});
    const out = provenance.normalize(gw);
    assert.strictEqual(out.source, 'gateway', 'source is ' + out.source);
    assert.strictEqual(out.attested, true, 'attested marker missing: ' + JSON.stringify(out));
    assert.strictEqual(out.attestation.alg, 'hmac-sha256');
    assert.strictEqual(out.attestation.kid, 'gw-1');
    assert.ok(/^[0-9a-f]{64}$/.test(out.attestation.signature), 'signature not hex: ' + out.attestation.signature);

    audit.log('agent:decision', { subject: 'gateway row', provenance: gw });
    const row = entries()[entries().length - 1];
    assert.strictEqual(row.action, 'agent:decision');
    const p = row.data && row.data.provenance;
    assert(p && p.attested === true && p.source === 'gateway', 'audit row lost the attestation: ' + JSON.stringify(p));
    assert.strictEqual(p.attestation.kid, 'gw-1', 'audit row lost the kid');
    assert.strictEqual(p.attestation.signature, out.attestation.signature, 'audit row dropped the signature');

    const store = JSON.parse(fs.readFileSync(pinsPath(), 'utf8'));
    const pinned = store.pins[GW_PROVIDER];
    assert(pinned && pinned.attested === true, 'pin is not marked attested: ' + JSON.stringify(pinned));
    assert.strictEqual(pinned.modelVersion, '2025-09-29');
    assert.strictEqual(pinned.attestation.kid, 'gw-1');
    assert.strictEqual(audit.verify().valid, true, 'the ledger does not verify after a gateway row');
});

pin('G2 canonical signing bytes are sorted, trimmed, null-padded and source-fixed', () => {
    const full = provenance.attestationBytes({
        provider: '  gateway-vendor  ',
        model: 'gateway-model',
        modelVersion: '2025-09-29',
        promptTemplateId: 'vant.decision.v1',
        source: 'caller',
        attested: true,
        attestation: { alg: 'hmac-sha256', signature: 'x' }
    });
    assert.strictEqual(full,
        '{"model":"gateway-model","modelVersion":"2025-09-29","promptTemplateId":"vant.decision.v1","provider":"gateway-vendor","source":"gateway"}',
        'canonical bytes drifted: ' + full);
    const minimal = provenance.attestationBytes({ provider: 'p', model: 'm' });
    assert.strictEqual(minimal, '{"model":"m","modelVersion":null,"promptTemplateId":null,"provider":"p","source":"gateway"}',
        'null placeholders drifted: ' + minimal);
});

pin('G3 a tampered field or signature refuses typed and writes no row and no pin', () => {
    const pinsBefore = fs.readFileSync(pinsPath(), 'utf8');
    const valid = makeGateway({ modelVersion: '2026-02-02' });
    const tamperedField = Object.assign({}, valid, { model: 'someone-elses-model' });
    const tamperedVersion = Object.assign({}, valid, { modelVersion: '2026-03-03' });
    const badSig = makeGateway({ modelVersion: '2026-02-02' }, {
        signature: valid.attestation.signature.replace(/^./, (c) => (c === 'a' ? 'b' : 'a'))
    });
    for (const [label, bad] of [['model tamper', tamperedField], ['version tamper', tamperedVersion], ['signature tamper', badSig]]) {
        expectInvalid(() => provenance.normalize(bad), label);
        const before = entries().length;
        expectInvalid(() => audit.log('agent:decision', { provenance: bad }), label + ' via audit.log');
        assert.strictEqual(entries().length, before, label + ': a refused row still wrote ' + (entries().length - before) + ' row(s)');
    }
    assert.strictEqual(fs.readFileSync(pinsPath(), 'utf8'), pinsBefore, 'a refused gateway provenance rewrote the pin store');
});

pin('G4 a gateway provenance with no key refuses typed', () => {
    const gw = makeGateway({}, { key: GW_KEY });
    delete process.env.VANT_MODEL_GATEWAY_KEY;
    try {
        const err = expectInvalid(() => provenance.normalize(gw), 'gateway with no key');
        assert(/VANT_MODEL_GATEWAY_KEY/.test(err.message), 'the refusal does not name the key: ' + err.message);
        const before = entries().length;
        expectInvalid(() => audit.log('agent:decision', { provenance: gw }), 'gateway with no key via audit.log');
        assert.strictEqual(entries().length, before, 'a refused row landed');
    } finally {
        process.env.VANT_MODEL_GATEWAY_KEY = GW_KEY;
    }
});

pin('G5 VANT_MODEL_GATEWAY_KID must match the attestation kid', () => {
    const good = makeGateway({}, { kid: 'gw-1' });
    assert.strictEqual(provenance.normalize(good).attestation.kid, 'gw-1');
    expectInvalid(() => provenance.normalize(makeGateway({}, { kid: 'gw-2' })), 'wrong kid');
    const noKid = makeGateway({}, { noKid: true });
    expectInvalid(() => provenance.normalize(noKid), 'missing kid under required kid');
    delete process.env.VANT_MODEL_GATEWAY_KID;
    try {
        const out = provenance.normalize(makeGateway({}, { kid: 'gw-2' }));
        assert.strictEqual(out.attestation.kid, 'gw-2', 'an unconstrained kid should pass when the env kid is unset');
    } finally {
        process.env.VANT_MODEL_GATEWAY_KID = 'gw-1';
    }
});

pin('G6 CONTROL: caller and declared provenance keep their old shape and path', () => {
    const caller = provenance.normalize({ provider: 'anthropic', model: 'claude-sonnet-4-5', modelVersion: '2025-09-29' });
    assert.strictEqual(caller.source, 'caller');
    assert.strictEqual(caller.attested, undefined, 'caller provenance grew an attested marker');
    assert.strictEqual(caller.attestation, undefined, 'caller provenance grew an attestation');
    assert.deepStrictEqual(Object.keys(caller), ['version', 'provider', 'model', 'modelVersion', 'promptTemplateId', 'source']);
    const added = appendCount(() => audit.log('agent:decision', { subject: 'caller control', provenance: caller }));
    assert.strictEqual(added, 1, 'caller provenance stopped landing one row (got ' + added + ')');
    process.env.VANT_MODEL_PROVIDER = 'openai';
    process.env.VANT_MODEL = 'gpt-4o';
    try {
        const d = provenance.declared();
        assert(d && d.source === 'declared' && d.attested === undefined, 'declared provenance changed shape: ' + JSON.stringify(d));
    } finally {
        delete process.env.VANT_MODEL_PROVIDER;
        delete process.env.VANT_MODEL;
    }
});

pin('G7 attestations on caller/declared rows and malformed attestations refuse typed', () => {
    const att = { alg: 'hmac-sha256', signature: 'a'.repeat(64), kid: 'gw-1' };
    const before = entries().length;
    expectInvalid(() => provenance.normalize({ provider: 'anthropic', model: 'm', source: 'caller', attestation: att }), 'caller with attestation');
    expectInvalid(() => provenance.normalize({ provider: 'anthropic', model: 'm', source: 'declared', attestation: att }), 'declared with attestation');
    expectInvalid(() => provenance.normalize({ provider: 'anthropic', model: 'm', attestation: att }), 'default caller with attestation');
    expectInvalid(() => provenance.normalize({ provider: 'anthropic', model: 'm', source: 'gateway' }), 'gateway without attestation');
    expectInvalid(() => provenance.normalize(makeGateway({}, { alg: 'hs256' })), 'wrong alg');
    expectInvalid(() => provenance.normalize(makeGateway({}, { signature: 'not-hex' })), 'non-hex signature');
    expectInvalid(() => provenance.normalize(makeGateway({}, { signature: 'ab'.repeat(31) })), 'short signature');
    expectInvalid(() => provenance.normalize(makeGateway({}, { kid: 'gw\u001b1' })), 'control character kid');
    const arrAtt = makeGateway({});
    arrAtt.attestation = [att];
    expectInvalid(() => provenance.normalize(arrAtt), 'array attestation');
    assert.strictEqual(entries().length, before, 'a refused provenance wrote rows');
});

pin('G8 a gateway version change appends an attested model:drift row before the decision', () => {
    const before = entries().length;
    audit.log('agent:decision', { subject: 'gateway upgrade', provenance: makeGateway({ modelVersion: '2026-01-15' }) });
    const list = entries();
    assert.strictEqual(list.length, before + 2, 'expected drift + decision rows, got ' + (list.length - before));
    const drift = list[list.length - 2];
    const decision = list[list.length - 1];
    assert.strictEqual(drift.action, 'model:drift', 'row before decision is ' + drift.action);
    assert.strictEqual(drift.data.previousVersion, '2025-09-29');
    assert.strictEqual(drift.data.currentVersion, '2026-01-15');
    assert.strictEqual(drift.data.source, 'gateway');
    assert.strictEqual(drift.data.attested, true, 'drift row lost the attested marker: ' + JSON.stringify(drift.data));
    assert.deepStrictEqual(drift.data.attestation, { alg: 'hmac-sha256', kid: 'gw-1' }, 'drift row attestation info wrong');
    assert.strictEqual(decision.data.provenance.attested, true);
    const store = JSON.parse(fs.readFileSync(pinsPath(), 'utf8'));
    assert.strictEqual(store.pins[GW_PROVIDER].modelVersion, '2026-01-15', 'gateway pin did not move');
    assert.strictEqual(store.pins[GW_PROVIDER].attested, true);
});

pin('G9 verifyAttestation is total and answers a boolean', () => {
    const gw = makeGateway({ modelVersion: '2026-01-15' });
    assert.strictEqual(provenance.verifyAttestation(gw, { key: GW_KEY, kid: 'gw-1' }), true);
    assert.strictEqual(provenance.verifyAttestation(gw, { key: 'wrong-key', kid: 'gw-1' }), false);
    assert.strictEqual(provenance.verifyAttestation(gw, { key: GW_KEY, kid: 'other' }), false);
    assert.strictEqual(provenance.verifyAttestation(Object.assign({}, gw, { model: 'tampered' }), { key: GW_KEY, kid: 'gw-1' }), false);
    for (const hostile of [null, undefined, 'string', 42, [], {}, { attestation: null }, { attestation: { alg: 'hmac-sha256', signature: 7 } }]) {
        assert.strictEqual(provenance.verifyAttestation(hostile, { key: GW_KEY }), false, 'hostile input did not answer false: ' + JSON.stringify(hostile));
    }
});

pin('G11 a gateway key ring verifies each configured kid and refuses unknown or missing kids', () => {
    const oldKey = 'gateway-ring-old-key-1136';
    const newKey = 'gateway-ring-new-key-1136';
    const rotatedProvider = 'gateway-rotated-vendor';
    process.env.VANT_MODEL_GATEWAY_KEYS = JSON.stringify({ 'gw-1': oldKey, 'gw-2': newKey });
    delete process.env.VANT_MODEL_GATEWAY_KEY;
    delete process.env.VANT_MODEL_GATEWAY_KID;
    try {
        const oldGw = makeGateway({ provider: rotatedProvider }, { kid: 'gw-1', key: oldKey });
        const newGw = makeGateway({ provider: rotatedProvider }, { kid: 'gw-2', key: newKey });
        assert.strictEqual(provenance.normalize(oldGw).attestation.kid, 'gw-1');
        const out = provenance.normalize(newGw);
        assert.strictEqual(out.attested, true, 'narrowed child: rotated kid not attested');
        assert.strictEqual(out.attestation.kid, 'gw-2');
        assert.strictEqual(provenance.verifyAttestation(oldGw), true, 'ring did not verify the old kid');
        assert.strictEqual(provenance.verifyAttestation(newGw), true, 'ring did not verify the rotated kid');
        const wrongKey = makeGateway({ provider: rotatedProvider }, { kid: 'gw-2', key: oldKey });
        expectInvalid(() => provenance.normalize(wrongKey), 'wrong ring key for kid');
        assert.strictEqual(provenance.verifyAttestation(wrongKey), false);
        const unknownKid = makeGateway({ provider: rotatedProvider }, { kid: 'gw-3', key: newKey });
        const unknownErr = expectInvalid(() => provenance.normalize(unknownKid), 'unknown ring kid');
        assert(/VANT_MODEL_GATEWAY_KEYS/.test(unknownErr.message), 'unknown kid refusal does not name the ring: ' + unknownErr.message);
        assert.strictEqual(provenance.verifyAttestation(unknownKid), false);
        const noKid = makeGateway({ provider: rotatedProvider }, { noKid: true, key: newKey });
        expectInvalid(() => provenance.normalize(noKid), 'missing kid under ring');
        assert.strictEqual(provenance.verifyAttestation(noKid), false);

        const before = entries().length;
        audit.log('agent:decision', { subject: 'rotated gateway', provenance: newGw });
        assert.strictEqual(entries().length, before + 1, 'first pin for the rotated provider should add one decision row');
        assert.strictEqual(entries()[entries().length - 1].data.provenance.attestation.kid, 'gw-2');
        const store = JSON.parse(fs.readFileSync(pinsPath(), 'utf8'));
        assert.strictEqual(store.pins[rotatedProvider].attestation.kid, 'gw-2', 'rotated ring kid did not pin');

        process.env.VANT_MODEL_GATEWAY_KID = 'gw-1';
        expectInvalid(() => provenance.normalize(newGw), 'pinned kid mismatch under ring');
        assert.strictEqual(provenance.verifyAttestation(newGw), false, 'pinned KID accepted another ring kid');
        assert.strictEqual(provenance.normalize(oldGw).attestation.kid, 'gw-1');
    } finally {
        delete process.env.VANT_MODEL_GATEWAY_KEYS;
        process.env.VANT_MODEL_GATEWAY_KEY = GW_KEY;
        process.env.VANT_MODEL_GATEWAY_KID = 'gw-1';
    }
});

pin('G12 malformed key ring refuses typed, takes precedence, and unset falls back to the single key', () => {
    const rotatedProvider = 'gateway-ring-error-vendor';
    delete process.env.VANT_MODEL_GATEWAY_KID;
    try {
        for (const raw of ['{', '[]', '{}', '{"gw-1":7}', '{"gw-1":""}', '{" gw-1":"x"}', '{"gw\\u001b1":"x"}', '"gw-1"']) {
            process.env.VANT_MODEL_GATEWAY_KEYS = raw;
            delete process.env.VANT_MODEL_GATEWAY_KEY;
            const gw = makeGateway({ provider: rotatedProvider }, { kid: 'gw-1', key: GW_KEY });
            const err = expectInvalid(() => provenance.normalize(gw), 'malformed ring ' + raw);
            assert(/VANT_MODEL_GATEWAY_KEYS/.test(err.message), 'malformed ring refusal does not name the ring: ' + err.message);
            assert.strictEqual(provenance.verifyAttestation(gw), false, 'verifyAttestation accepted malformed ring ' + raw);
        }
        process.env.VANT_MODEL_GATEWAY_KEY = GW_KEY;
        process.env.VANT_MODEL_GATEWAY_KEYS = '{';
        expectInvalid(() => provenance.normalize(makeGateway({ provider: rotatedProvider }, { kid: 'gw-1', key: GW_KEY })), 'malformed ring with legacy key set');
        process.env.VANT_MODEL_GATEWAY_KEYS = JSON.stringify({ 'gw-2': 'ring-only-secret' });
        const legacySigned = makeGateway({ provider: rotatedProvider }, { kid: 'gw-1', key: GW_KEY });
        expectInvalid(() => provenance.normalize(legacySigned), 'legacy key accepted while ring is set');
        assert.strictEqual(provenance.verifyAttestation(legacySigned), false);
        const ringSigned = makeGateway({ provider: rotatedProvider }, { kid: 'gw-2', key: 'ring-only-secret' });
        assert.strictEqual(provenance.normalize(ringSigned).attestation.kid, 'gw-2');
        assert.strictEqual(provenance.verifyAttestation(ringSigned), true);
        delete process.env.VANT_MODEL_GATEWAY_KEYS;
        process.env.VANT_MODEL_GATEWAY_KID = 'gw-1';
        const single = makeGateway({ provider: rotatedProvider }, { kid: 'gw-1', key: GW_KEY });
        assert.strictEqual(provenance.normalize(single).attested, true);
        assert.strictEqual(provenance.verifyAttestation(single), true);
    } finally {
        delete process.env.VANT_MODEL_GATEWAY_KEYS;
        process.env.VANT_MODEL_GATEWAY_KEY = GW_KEY;
        process.env.VANT_MODEL_GATEWAY_KID = 'gw-1';
    }
});

pin('G13 VANT_MODEL_GATEWAY_REQUIRED refuses self-attested provenance and malformed policy values', () => {
    const rowsBefore = entries().length;
    const pinsBefore = fs.readFileSync(pinsPath(), 'utf8');
    const declaredKeys = ['VANT_MODEL_PROVIDER', 'VANT_MODEL', 'VANT_MODEL_VERSION', 'VANT_PROMPT_TEMPLATE_ID'];
    const savedDeclared = {};
    for (const k of declaredKeys) {
        savedDeclared[k] = process.env[k];
        delete process.env[k];
    }
    try {
        delete process.env.VANT_MODEL_GATEWAY_REQUIRED;
        expectInvalid(() => provenance.normalize({ provider: 'anthropic', model: 'claude-sonnet-4-5', modelVersion: '2025-09-29' }), 'caller under unset default strict policy');
        process.env.VANT_MODEL_GATEWAY_REQUIRED = '1';
        expectInvalid(() => provenance.normalize({ provider: 'anthropic', model: 'claude-sonnet-4-5', modelVersion: '2025-09-29' }), 'caller under strict policy');
        expectInvalid(() => provenance.normalize({ provider: 'anthropic', model: 'm', source: 'declared' }), 'declared under strict policy');
        expectInvalid(() => audit.log('agent:decision', { provenance: { provider: 'anthropic', model: 'm' } }), 'audit caller under strict policy');
        assert.strictEqual(entries().length, rowsBefore, 'strict refusal wrote audit rows');
        assert.strictEqual(fs.readFileSync(pinsPath(), 'utf8'), pinsBefore, 'strict refusal rewrote the pin store');
        const untied = makeGateway({ modelVersion: '2026-01-15' });
        const strictMiss = expectInvalid(() => provenance.normalize(untied), 'untied gateway under strict policy');
        assert(/responseSha256/.test(strictMiss.message), 'strict refusal does not name responseSha256: ' + strictMiss.message);
        assert.strictEqual(provenance.verifyAttestation(untied), false, 'strict verify accepted an untied gateway attestation');
        const gw = makeGateway({ modelVersion: '2026-01-15', responseSha256: provenance.responseDigest('strict response') });
        assert.strictEqual(provenance.normalize(gw).attested, true, 'strict policy refused a valid response-bound gateway provenance');
        process.env.VANT_MODEL_PROVIDER = 'openai';
        process.env.VANT_MODEL = 'gpt-4o';
        expectInvalid(() => provenance.declared(), 'declared() under strict policy');
        delete process.env.VANT_MODEL_PROVIDER;
        delete process.env.VANT_MODEL;

        for (const raw of ['0', 'false', 'FALSE']) {
            process.env.VANT_MODEL_GATEWAY_REQUIRED = raw;
            assert.strictEqual(provenance.normalize({ provider: 'anthropic', model: 'm' }).source, 'caller',
                'policy value ' + raw + ' did not turn strict mode off');
        }
        for (const raw of ['', ' ', 'yes', 'on', '2']) {
            process.env.VANT_MODEL_GATEWAY_REQUIRED = raw;
            const err = expectInvalid(() => provenance.normalize(gw), 'malformed policy ' + JSON.stringify(raw));
            assert(/VANT_MODEL_GATEWAY_REQUIRED/.test(err.message), 'malformed policy refusal does not name the env: ' + err.message);
            expectInvalid(() => provenance.declared(), 'malformed policy declared ' + JSON.stringify(raw));
        }
        process.env.VANT_MODEL_GATEWAY_REQUIRED = 'TRUE';
        expectInvalid(() => provenance.normalize({ provider: 'anthropic', model: 'm' }), 'case-insensitive strict true');
        assert.strictEqual(provenance.normalize(gw).attested, true, 'strict true refused a valid gateway provenance');
    } finally {
        process.env.VANT_MODEL_GATEWAY_REQUIRED = '0';
        for (const k of declaredKeys) {
            if (savedDeclared[k] === undefined) delete process.env[k]; else process.env[k] = savedDeclared[k];
        }
    }
});

pin('G15 responseDigest and attestationBytes bind optional responseSha256 with legacy compatibility', () => {
    const response = 'the gateway response body';
    const digest = provenance.responseDigest(response);
    assert(/^[0-9a-f]{64}$/.test(digest), 'responseDigest is not lowercase sha256 hex: ' + digest);
    assert.strictEqual(provenance.responseDigest(Buffer.from(response, 'utf8')), digest,
        'Buffer and string digests differ');
    assert.strictEqual(provenance.responseDigest({ b: 2, a: 1 }), provenance.responseDigest({ a: 1, b: 2 }),
        'object response digest is not canonical');
    assert.notStrictEqual(provenance.responseDigest('other response'), digest, 'different responses share a digest');
    expectInvalid(() => provenance.responseDigest(42), 'non-bytes response digest');

    const legacy = provenance.attestationBytes({ provider: 'p', model: 'm' });
    assert.strictEqual(legacy,
        '{"model":"m","modelVersion":null,"promptTemplateId":null,"provider":"p","source":"gateway"}',
        'legacy canonical bytes drifted: ' + legacy);
    const bound = provenance.attestationBytes({ provider: ' p ', model: 'm', responseSha256: digest });
    assert.strictEqual(bound,
        '{"model":"m","modelVersion":null,"promptTemplateId":null,"provider":"p","responseSha256":"' + digest + '","source":"gateway"}',
        'response-bound canonical bytes are wrong: ' + bound);
    expectInvalid(() => provenance.attestationBytes({ provider: 'p', model: 'm', responseSha256: digest.toUpperCase() }),
        'uppercase responseSha256');
});

pin('G16 response-bound gateway evidence rides rows and pin metadata without drift', () => {
    const digestA = provenance.responseDigest('response A');
    const digestB = provenance.responseDigest('response B');
    const bound = makeGateway({ provider: 'gateway-response-vendor', responseSha256: digestA });
    const normalized = provenance.normalize(bound);
    assert.strictEqual(normalized.responseSha256, digestA, 'normalized row lost responseSha256');
    assert.strictEqual(normalized.attested, true, 'response-bound attestation is not attested');
    assert.strictEqual(provenance.verifyAttestation(bound), true, 'response-bound attestation did not verify');

    const legacy = makeGateway({ provider: 'gateway-legacy-vendor' });
    assert(!Object.prototype.hasOwnProperty.call(provenance.normalize(legacy), 'responseSha256'),
        'untied gateway row grew responseSha256');
    assert.strictEqual(provenance.verifyAttestation(legacy), true, 'legacy untied attestation stopped verifying');

    // Old pin file (no responseSha256) with a response-bound row: no drift and
    // the pin identity store stays free of the per-row digest. The gateway
    // pin from G8 is an existing old-format pin for gateway-vendor.
    const base = { provider: GW_PROVIDER, model: 'gateway-model', modelVersion: '2026-01-15', promptTemplateId: 'vant.decision.v1' };
    const tiedA = provenance.observe(makeGateway(Object.assign({}, base, { responseSha256: digestA })));
    assert(!tiedA.drift && !tiedA.recorded, 'response-bound row falsely drifted an old pin: ' + JSON.stringify(tiedA));
    assert.strictEqual(tiedA.current.responseSha256, digestA, 'observed row lost responseSha256');
    assert(!Object.prototype.hasOwnProperty.call(tiedA.previous, 'responseSha256'), 'old pin unexpectedly had responseSha256');
    const tiedB = provenance.observe(makeGateway(Object.assign({}, base, { responseSha256: digestB })));
    assert(!tiedB.drift && !tiedB.recorded, 'a changed response digest falsely reported model drift: ' + JSON.stringify(tiedB));
    const stored = provenance.pins().pins[base.provider];
    assert(!Object.prototype.hasOwnProperty.call(stored, 'responseSha256'),
        'per-row responseSha256 leaked into the model pin identity: ' + JSON.stringify(stored));

    audit.log('agent:decision', { subject: 'response-bound gateway', provenance: bound });
    const row = entries()[entries().length - 1];
    assert.strictEqual(row.data.provenance.responseSha256, digestA, 'audit row lost responseSha256');
    const pinOut = provenance.pin(makeGateway({ provider: 'gateway-response-pin', responseSha256: digestA }));
    assert.strictEqual(pinOut.current.responseSha256, digestA, 'pin result lost responseSha256');
    const pinRow = entries().filter((e) => e.action === 'model:pin' && e.data && e.data.provider === 'gateway-response-pin').pop();
    assert(pinRow && pinRow.data.responseSha256 === digestA, 'model:pin audit row lost responseSha256: ' + JSON.stringify(pinRow && pinRow.data));
    assert.strictEqual(audit.verify().valid, true, 'ledger does not verify after response-bound rows');

    process.env.VANT_MODEL_GATEWAY_REQUIRED = '1';
    try {
        assert.strictEqual(provenance.normalize(bound).responseSha256, digestA,
            'strict gateway policy refused a valid response-bound attestation');
    } finally {
        process.env.VANT_MODEL_GATEWAY_REQUIRED = '0';
    }
});

pin('G17 tampered, malformed, and non-gateway responseSha256 values refuse typed', () => {
    const digest = provenance.responseDigest('response A');
    const other = provenance.responseDigest('response B');
    const valid = makeGateway({ provider: 'gateway-response-refuse', responseSha256: digest });
    const tampered = Object.assign({}, valid, { responseSha256: other });
    expectInvalid(() => provenance.normalize(tampered), 'tampered responseSha256');
    assert.strictEqual(provenance.verifyAttestation(tampered), false, 'tampered responseSha256 verified');
    for (const bad of [digest.toUpperCase(), 'a'.repeat(63), 'g'.repeat(64), null, 42, {}]) {
        const input = Object.assign({}, valid, { responseSha256: bad });
        expectInvalid(() => provenance.normalize(input), 'malformed responseSha256 ' + JSON.stringify(bad));
        assert.strictEqual(provenance.verifyAttestation(input), false,
            'verifyAttestation accepted malformed responseSha256 ' + JSON.stringify(bad));
    }
    for (const source of ['caller', 'declared']) {
        expectInvalid(() => provenance.normalize({ provider: 'anthropic', model: 'm', source, responseSha256: digest }),
            source + ' with responseSha256');
    }
    const callerWithSig = Object.assign({}, valid, { source: 'caller' });
    assert.strictEqual(provenance.verifyAttestation(callerWithSig), false, 'caller with a gateway attestation verified');
    assert.strictEqual(provenance.verifyAttestation(valid), true, 'valid response-bound attestation did not verify');
});

pin('G18 Ed25519 gateway attestations verify, rotate by kid, audit and pin', () => {
    delete process.env.VANT_MODEL_GATEWAY_KID;
    process.env.VANT_MODEL_GATEWAY_PUBLIC_KEYS = JSON.stringify({
        'ed-1': edRawPublicB64(ED_KEYS['ed-1']),
        'ed-2': edPublicPem(ED_KEYS['ed-2'])
    });
    try {
        const ed1 = makeEdGateway({ provider: 'gateway-ed-vendor', modelVersion: '2026-02-01' });
        const out = provenance.normalize(ed1);
        assert.strictEqual(out.attested, true, 'ed25519 provenance was not attested');
        assert.strictEqual(out.attestation.alg, 'ed25519');
        assert.strictEqual(out.attestation.kid, 'ed-1');
        assert.strictEqual(out.attestation.signature, ed1.attestation.signature, 'base64 signature case/bytes changed');
        assert.strictEqual(provenance.verifyAttestation(ed1), true, 'ed25519 attestation did not verify');

        const ed2 = makeEdGateway({ provider: 'gateway-ed-rotated-vendor' }, { keyPair: ED_KEYS['ed-2'], kid: 'ed-2' });
        assert.strictEqual(provenance.normalize(ed2).attestation.kid, 'ed-2');
        assert.strictEqual(provenance.verifyAttestation(ed2), true, 'PEM ed25519 key did not verify');

        const wrongKey = makeEdGateway({ provider: 'gateway-ed-vendor' }, { keyPair: ED_KEYS['ed-2'], kid: 'ed-1' });
        expectInvalid(() => provenance.normalize(wrongKey), 'ed25519 wrong key for kid');
        assert.strictEqual(provenance.verifyAttestation(wrongKey), false);
        const tampered = Object.assign({}, ed1, { model: 'tampered-model' });
        expectInvalid(() => provenance.normalize(tampered), 'ed25519 field tamper');
        assert.strictEqual(provenance.verifyAttestation(tampered), false);
        const badSig = makeEdGateway({ provider: 'gateway-ed-vendor' }, { signature: Buffer.alloc(64, 1).toString('base64') });
        expectInvalid(() => provenance.normalize(badSig), 'ed25519 bad signature');
        assert.strictEqual(provenance.verifyAttestation(badSig), false);

        process.env.VANT_MODEL_GATEWAY_KID = 'ed-1';
        expectInvalid(() => provenance.normalize(ed2), 'ed25519 pinned kid mismatch');
        assert.strictEqual(provenance.verifyAttestation(ed2), false);
        delete process.env.VANT_MODEL_GATEWAY_KID;
        const unknown = makeEdGateway({ provider: 'gateway-ed-vendor' }, { kid: 'ed-9' });
        const unknownErr = expectInvalid(() => provenance.normalize(unknown), 'ed25519 unknown kid');
        assert(/VANT_MODEL_GATEWAY_PUBLIC_KEYS/.test(unknownErr.message), 'unknown kid refusal does not name public key env: ' + unknownErr.message);
        assert.strictEqual(provenance.verifyAttestation(unknown), false);
        const noKid = makeEdGateway({ provider: 'gateway-ed-vendor' }, { noKid: true });
        expectInvalid(() => provenance.normalize(noKid), 'ed25519 missing kid');
        assert.strictEqual(provenance.verifyAttestation(noKid), false);

        const edPin = makeEdGateway({ provider: 'gateway-ed-pin-vendor', responseSha256: provenance.responseDigest('ed response') });
        const before = entries().length;
        audit.log('agent:decision', { subject: 'ed25519 gateway', provenance: edPin });
        assert.strictEqual(entries().length, before + 1, 'ed25519 row did not land one decision row');
        const row = entries()[entries().length - 1];
        assert.strictEqual(row.data.provenance.attestation.alg, 'ed25519');
        assert.strictEqual(row.data.provenance.attestation.kid, 'ed-1');
        const pinOut = provenance.pin(edPin);
        assert.strictEqual(pinOut.current.attested, true, 'ed25519 pin lost attested');
        const pinRow = entries().filter((e) => e.action === 'model:pin' && e.data && e.data.provider === 'gateway-ed-pin-vendor').pop();
        assert(pinRow && pinRow.data.attested === true && pinRow.data.attestation.alg === 'ed25519', 'ed25519 pin row is wrong: ' + JSON.stringify(pinRow && pinRow.data));

        const hmac = provenance.normalize(makeGateway({}, { key: GW_KEY, kid: 'gw-1' }));
        assert.strictEqual(hmac.attestation.alg, 'hmac-sha256', 'HMAC path broke while Ed25519 keys are configured');
    } finally {
        delete process.env.VANT_MODEL_GATEWAY_PUBLIC_KEYS;
        process.env.VANT_MODEL_GATEWAY_KID = 'gw-1';
    }
});

pin('G19 malformed public-key config and hostile Ed25519 inputs fail closed', () => {
    delete process.env.VANT_MODEL_GATEWAY_KID;
    try {
        const ec = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
        const badRings = [
            '{', '[]', '{}', '{"ed-1":7}', '{"ed-1":""}', '{" ed-1":"x"}',
            '{"ed\\u001b1":"x"}',
            JSON.stringify({ 'ed-1': 'not-a-key' }),
            JSON.stringify({ 'ed-1': Buffer.alloc(31).toString('base64') }),
            JSON.stringify({ 'ed-1': ec.publicKey.export({ format: 'pem', type: 'spki' }) }),
            JSON.stringify({ 'ed-1': '-----BEGIN PUBLIC KEY-----\nbad\n-----END PUBLIC KEY-----' })
        ];
        for (const raw of badRings) {
            process.env.VANT_MODEL_GATEWAY_PUBLIC_KEYS = raw;
            const gw = makeEdGateway({});
            const err = expectInvalid(() => provenance.normalize(gw), 'malformed public key ring ' + raw.slice(0, 48));
            assert(/VANT_MODEL_GATEWAY_PUBLIC_KEYS/.test(err.message), 'malformed keyring refusal does not name the env: ' + err.message);
            assert.strictEqual(provenance.verifyAttestation(gw), false, 'verifyAttestation accepted malformed keyring ' + raw.slice(0, 48));
        }
        delete process.env.VANT_MODEL_GATEWAY_PUBLIC_KEYS;
        const gw = makeEdGateway({});
        assert.strictEqual(provenance.verifyAttestation(gw, { publicKey: ED_KEYS['ed-1'].publicKey, kid: 'ed-1' }), true);
        assert.strictEqual(provenance.verifyAttestation(gw, { publicKey: edRawPublicB64(ED_KEYS['ed-1']), kid: 'ed-1' }), true);
        assert.strictEqual(provenance.verifyAttestation(gw, { publicKey: ED_KEYS['ed-2'].publicKey }), false);
        assert.strictEqual(provenance.verifyAttestation(gw, { publicKeys: { 'ed-1': ED_KEYS['ed-1'].publicKey } }), true);
        assert.strictEqual(provenance.verifyAttestation(gw, { publicKeys: { 'ed-2': edPublicPem(ED_KEYS['ed-2']) } }), false);
        assert.strictEqual(provenance.verifyAttestation(gw, { publicKeys: {} }), false);
        assert.strictEqual(provenance.verifyAttestation(gw, { publicKeys: [] }), false);
        for (const sig of [null, 42, '', 'not-base64!', Buffer.alloc(63).toString('base64'), Buffer.alloc(65).toString('base64')]) {
            const bad = Object.assign({}, gw, { attestation: Object.assign({}, gw.attestation, { signature: sig }) });
            assert.strictEqual(provenance.verifyAttestation(bad, { publicKey: ED_KEYS['ed-1'].publicKey }), false,
                'hostile ed25519 signature verified: ' + String(sig));
            expectInvalid(() => provenance.normalize(bad), 'hostile ed25519 signature ' + String(sig));
        }
    } finally {
        delete process.env.VANT_MODEL_GATEWAY_PUBLIC_KEYS;
        process.env.VANT_MODEL_GATEWAY_KID = 'gw-1';
    }
});

pin('G20 strict policy requires response binding for HMAC and Ed25519 gateway attestations', () => {
    const digest = provenance.responseDigest('strict bound response');
    const hmacUntied = makeGateway({ provider: 'gateway-strict-vendor' }, { kid: 'gw-1', key: GW_KEY });
    const hmacBound = makeGateway({ provider: 'gateway-strict-vendor', responseSha256: digest }, { kid: 'gw-1', key: GW_KEY });
    assert.strictEqual(provenance.normalize(hmacUntied).attested, true, 'default policy refused a legacy untied HMAC attestation');
    assert.strictEqual(provenance.verifyAttestation(hmacUntied), true, 'default verify refused a legacy untied HMAC attestation');
    delete process.env.VANT_MODEL_GATEWAY_KID;
    process.env.VANT_MODEL_GATEWAY_PUBLIC_KEYS = JSON.stringify({ 'ed-1': edRawPublicB64(ED_KEYS['ed-1']) });
    try {
        const edUntied = makeEdGateway({ provider: 'gateway-strict-ed-vendor' });
        const edBound = makeEdGateway({ provider: 'gateway-strict-ed-vendor', responseSha256: digest });
        assert.strictEqual(provenance.normalize(edUntied).attested, true, 'default policy refused a legacy untied Ed25519 attestation');
        assert.strictEqual(provenance.verifyAttestation(edUntied), true, 'default verify refused a legacy untied Ed25519 attestation');
        process.env.VANT_MODEL_GATEWAY_REQUIRED = '1';
        for (const [label, gw] of [['hmac', hmacUntied], ['ed25519', edUntied]]) {
            const err = expectInvalid(() => provenance.normalize(gw), label + ' untied under strict policy');
            assert(/responseSha256/.test(err.message), label + ' strict refusal does not name responseSha256: ' + err.message);
            assert.strictEqual(provenance.verifyAttestation(gw), false, label + ' untied verified under strict policy');
            const before = entries().length;
            expectInvalid(() => audit.log('agent:decision', { provenance: gw }), label + ' untied audit under strict policy');
            assert.strictEqual(entries().length, before, label + ' strict refusal wrote rows');
        }
        assert.strictEqual(provenance.normalize(hmacBound).attested, true, 'strict policy refused a bound HMAC attestation');
        assert.strictEqual(provenance.normalize(edBound).attested, true, 'strict policy refused a bound Ed25519 attestation');
        assert.strictEqual(provenance.verifyAttestation(hmacBound), true, 'strict verify refused bound HMAC');
        assert.strictEqual(provenance.verifyAttestation(edBound), true, 'strict verify refused bound Ed25519');
    } finally {
        process.env.VANT_MODEL_GATEWAY_REQUIRED = '0';
        delete process.env.VANT_MODEL_GATEWAY_PUBLIC_KEYS;
        process.env.VANT_MODEL_GATEWAY_KID = 'gw-1';
    }
});

pin('G21 provider-signed responses verify Ed25519 bytes with mandatory responseSha256', () => {
    const digest = provenance.responseDigest('provider response body');
    const canonical = provenance.providerAttestationBytes({
        provider: '  provider-sign-vendor  ', model: 'provider-model', modelVersion: '2026-03-01',
        promptTemplateId: 'vant.decision.v1', responseSha256: digest
    });
    assert.strictEqual(canonical,
        '{"model":"provider-model","modelVersion":"2026-03-01","promptTemplateId":"vant.decision.v1","provider":"provider-sign-vendor","responseSha256":"' + digest + '","source":"provider"}',
        'provider canonical bytes drifted: ' + canonical);
    expectInvalid(() => provenance.providerAttestationBytes({ provider: 'p', model: 'm' }), 'provider bytes without responseSha256');
    setProviderRing({ 'prov-1': edRawPublicB64(PROV_KEYS['prov-1']) });
    delete process.env.VANT_MODEL_PROVIDER_KID;
    try {
        const input = makeProvider({ provider: 'provider-signed-vendor', modelVersion: '2026-03-01', responseSha256: digest });
        const out = provenance.normalize(input);
        assert.strictEqual(out.source, 'provider', 'source is ' + out.source);
        assert.strictEqual(out.attested, true, 'provider provenance is not attested: ' + JSON.stringify(out));
        assert.strictEqual(out.responseSha256, digest, 'provider row lost responseSha256');
        assert.strictEqual(out.attestation.alg, 'ed25519');
        assert.strictEqual(out.attestation.kid, 'prov-1');
        assert.strictEqual(out.attestation.signature, input.attestation.signature, 'provider signature bytes changed');
        assert.strictEqual(provenance.verifyAttestation(input), true, 'provider attestation did not verify');
        assert.strictEqual(provenance.verifyAttestation(input, { providerPublicKey: PROV_KEYS['prov-1'].publicKey }), true);
        assert.strictEqual(provenance.verifyAttestation(input, { providerPublicKey: edRawPublicB64(PROV_KEYS['prov-1']) }), true);
        assert.strictEqual(provenance.verifyAttestation(input, { providerPublicKeys: { 'prov-1': edPublicPem(PROV_KEYS['prov-1']) } }), true);
    } finally {
        delete process.env.VANT_MODEL_PROVIDER_PUBLIC_KEYS;
        delete process.env.VANT_MODEL_PROVIDER_KID;
    }
});

pin('G22 provider key rotation, kid pinning, wrong keys and malformed keyrings fail closed', () => {
    setProviderRing({
        'prov-1': edRawPublicB64(PROV_KEYS['prov-1']),
        'prov-2': edPublicPem(PROV_KEYS['prov-2'])
    });
    delete process.env.VANT_MODEL_PROVIDER_KID;
    try {
        const p1 = makeProvider({ provider: 'provider-rot-vendor' });
        const p2 = makeProvider({ provider: 'provider-rot-vendor' }, { keyPair: PROV_KEYS['prov-2'], kid: 'prov-2' });
        assert.strictEqual(provenance.normalize(p1).attestation.kid, 'prov-1');
        assert.strictEqual(provenance.normalize(p2).attestation.kid, 'prov-2');
        assert.strictEqual(provenance.verifyAttestation(p1), true, 'ring did not verify prov-1');
        assert.strictEqual(provenance.verifyAttestation(p2), true, 'PEM ring key did not verify prov-2');
        const wrongKey = makeProvider({ provider: 'provider-rot-vendor' }, { keyPair: PROV_KEYS['prov-2'], kid: 'prov-1' });
        expectInvalid(() => provenance.normalize(wrongKey), 'provider wrong key for kid');
        assert.strictEqual(provenance.verifyAttestation(wrongKey), false);
        const unknown = makeProvider({ provider: 'provider-rot-vendor' }, { kid: 'prov-9' });
        const unknownErr = expectInvalid(() => provenance.normalize(unknown), 'provider unknown kid');
        assert(/VANT_MODEL_PROVIDER_PUBLIC_KEYS/.test(unknownErr.message), 'unknown provider kid refusal does not name the env: ' + unknownErr.message);
        assert.strictEqual(provenance.verifyAttestation(unknown), false);
        const noKid = makeProvider({ provider: 'provider-rot-vendor' }, { noKid: true });
        expectInvalid(() => provenance.normalize(noKid), 'provider missing kid under ring');
        assert.strictEqual(provenance.verifyAttestation(noKid), false);
        process.env.VANT_MODEL_PROVIDER_KID = 'prov-1';
        expectInvalid(() => provenance.normalize(p2), 'provider pinned kid mismatch');
        assert.strictEqual(provenance.verifyAttestation(p2), false, 'pinned provider KID accepted another kid');
        assert.strictEqual(provenance.normalize(p1).attestation.kid, 'prov-1');
        delete process.env.VANT_MODEL_PROVIDER_KID;
        const badSig = makeProvider({ provider: 'provider-rot-vendor' }, { signature: Buffer.alloc(64, 2).toString('base64') });
        expectInvalid(() => provenance.normalize(badSig), 'provider bad signature');
        assert.strictEqual(provenance.verifyAttestation(badSig), false);
        const tampered = Object.assign({}, p1, { model: 'other-model' });
        expectInvalid(() => provenance.normalize(tampered), 'provider field tamper');
        assert.strictEqual(provenance.verifyAttestation(tampered), false);
        delete process.env.VANT_MODEL_PROVIDER_PUBLIC_KEYS;
        assert.strictEqual(provenance.verifyAttestation(p1, { providerPublicKey: PROV_KEYS['prov-1'].publicKey, providerKid: 'prov-1' }), true);
        assert.strictEqual(provenance.verifyAttestation(p1, { providerPublicKey: PROV_KEYS['prov-1'].publicKey, providerKid: 'prov-2' }), false);
    } finally {
        delete process.env.VANT_MODEL_PROVIDER_PUBLIC_KEYS;
        delete process.env.VANT_MODEL_PROVIDER_KID;
    }
});

pin('G23 tampered/missing provider response binding, bad keys and strict policy fail closed', () => {
    setProviderRing({ 'prov-1': edRawPublicB64(PROV_KEYS['prov-1']) });
    delete process.env.VANT_MODEL_PROVIDER_KID;
    try {
        const digest = provenance.responseDigest('provider strict response');
        const other = provenance.responseDigest('provider other response');
        const valid = makeProvider({ provider: 'provider-refuse-vendor', responseSha256: digest });
        const tampered = Object.assign({}, valid, { modelVersion: '2099-01-01' });
        expectInvalid(() => provenance.normalize(tampered), 'provider version tamper');
        assert.strictEqual(provenance.verifyAttestation(tampered), false);
        const tamperedResponse = Object.assign({}, valid, { responseSha256: other });
        expectInvalid(() => provenance.normalize(tamperedResponse), 'provider responseSha256 tamper');
        assert.strictEqual(provenance.verifyAttestation(tamperedResponse), false);
        const noResponse = Object.assign({}, valid);
        delete noResponse.responseSha256;
        const noResponseErr = expectInvalid(() => provenance.normalize(noResponse), 'provider without responseSha256');
        assert(/responseSha256/.test(noResponseErr.message), 'missing provider response refusal does not name responseSha256: ' + noResponseErr.message);
        assert.strictEqual(provenance.verifyAttestation(noResponse), false);
        for (const bad of [digest.toUpperCase(), 'a'.repeat(63), 'g'.repeat(64), null, 42, {}]) {
            const input = Object.assign({}, valid, { responseSha256: bad });
            expectInvalid(() => provenance.normalize(input), 'malformed provider responseSha256 ' + JSON.stringify(bad));
            assert.strictEqual(provenance.verifyAttestation(input), false,
                'verifyAttestation accepted malformed provider responseSha256 ' + JSON.stringify(bad));
        }
        expectInvalid(() => provenance.normalize(makeProvider({ provider: 'provider-refuse-vendor' }, { alg: 'hmac-sha256' })), 'provider HMAC alg');
        assert.strictEqual(provenance.verifyAttestation(makeProvider({ provider: 'provider-refuse-vendor' }, { alg: 'hmac-sha256' })), false);
        expectInvalid(() => provenance.normalize(Object.assign({}, valid, { source: 'provider', attestation: [] })), 'provider array attestation');
        expectInvalid(() => provenance.normalize(Object.assign({}, valid, { source: 'provider', attestation: undefined })), 'provider missing attestation');
        expectInvalid(() => provenance.normalize(makeProvider({ provider: 'provider-refuse-vendor' }, { kid: 'prov\u001b1' })), 'provider control character kid');
        const stripped = JSON.parse(JSON.stringify(valid));
        delete stripped.attestation.alg;
        expectInvalid(() => provenance.normalize(stripped), 'provider stripped alg');
        assert.strictEqual(provenance.verifyAttestation(stripped), false);
        const callerWithProviderAtt = Object.assign({}, valid, { source: 'caller' });
        expectInvalid(() => provenance.normalize(callerWithProviderAtt), 'caller with provider attestation');
        assert.strictEqual(provenance.verifyAttestation(callerWithProviderAtt), false);
        expectInvalid(() => provenance.normalize({ provider: 'anthropic', model: 'm', source: 'provider', responseSha256: digest }), 'provider source without attestation');
        expectInvalid(() => provenance.normalize({ provider: 'anthropic', model: 'm', source: 'caller', responseSha256: digest }), 'caller with provider responseSha256');
        const ec = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
        const badRings = [
            '{', '[]', '{}', '{"prov-1":7}', '{"prov-1":""}', '{" prov-1":"x"}',
            '{"prov\\u001b1":"x"}',
            JSON.stringify({ 'prov-1': 'not-a-key' }),
            JSON.stringify({ 'prov-1': Buffer.alloc(31).toString('base64') }),
            JSON.stringify({ 'prov-1': ec.publicKey.export({ format: 'pem', type: 'spki' }) })
        ];
        for (const raw of badRings) {
            process.env.VANT_MODEL_PROVIDER_PUBLIC_KEYS = raw;
            const err = expectInvalid(() => provenance.normalize(valid), 'malformed provider keyring ' + raw.slice(0, 48));
            assert(/VANT_MODEL_PROVIDER_PUBLIC_KEYS/.test(err.message), 'malformed provider keyring refusal does not name the env: ' + err.message);
            assert.strictEqual(provenance.verifyAttestation(valid), false, 'verifyAttestation accepted malformed provider keyring ' + raw.slice(0, 48));
        }
        setProviderRing({ 'prov-1': edRawPublicB64(PROV_KEYS['prov-1']) });
        process.env.VANT_MODEL_GATEWAY_REQUIRED = '1';
        try {
            assert.strictEqual(provenance.normalize(valid).attested, true, 'strict policy refused a verified provider-signed response');
            assert.strictEqual(provenance.verifyAttestation(valid), true, 'strict verify refused a verified provider-signed response');
            expectInvalid(() => provenance.normalize({ provider: 'anthropic', model: 'm', source: 'caller' }), 'caller under strict policy with provider keys');
            expectInvalid(() => provenance.normalize({ provider: 'anthropic', model: 'm', source: 'declared' }), 'declared under strict policy with provider keys');
            expectInvalid(() => provenance.normalize(noResponse), 'untied provider under strict policy');
            assert.strictEqual(provenance.verifyAttestation(noResponse), false);
        } finally {
            process.env.VANT_MODEL_GATEWAY_REQUIRED = '0';
        }
    } finally {
        delete process.env.VANT_MODEL_PROVIDER_PUBLIC_KEYS;
        delete process.env.VANT_MODEL_PROVIDER_KID;
        process.env.VANT_MODEL_GATEWAY_REQUIRED = '0';
    }
});

pin('G24 provider-signed provenance observes, pins, audits and avoids false response drift', () => {
    setProviderRing({ 'prov-1': edRawPublicB64(PROV_KEYS['prov-1']) });
    delete process.env.VANT_MODEL_PROVIDER_KID;
    try {
        const digestA = provenance.responseDigest('provider pin response A');
        const digestB = provenance.responseDigest('provider pin response B');
        const providerName = 'provider-ed-pin-vendor';
        const input = makeProvider({ provider: providerName, modelVersion: '2026-04-01', responseSha256: digestA });
        const observed = provenance.observe(input);
        assert.strictEqual(observed.pinned, true, 'provider observe did not pin first sight: ' + JSON.stringify(observed));
        assert.strictEqual(observed.recorded, true, 'provider observe did not record: ' + JSON.stringify(observed));
        assert.strictEqual(observed.drift, false, 'first provider sight reported drift');
        assert.strictEqual(observed.current.source, 'provider');
        assert.strictEqual(observed.current.responseSha256, digestA);
        const storeA = JSON.parse(fs.readFileSync(pinsPath(), 'utf8'));
        const pinned = storeA.pins[providerName];
        assert(pinned && pinned.source === 'provider' && pinned.attested === true && pinned.attestation.alg === 'ed25519' && pinned.attestation.kid === 'prov-1',
            'provider pin lost attestation metadata: ' + JSON.stringify(pinned));
        assert(!Object.prototype.hasOwnProperty.call(pinned, 'responseSha256'),
            'responseSha256 leaked into provider pin identity: ' + JSON.stringify(pinned));
        const observedB = provenance.observe(makeProvider({ provider: providerName, modelVersion: '2026-04-01', responseSha256: digestB }));
        assert.strictEqual(observedB.drift, false, 'changed provider response digest falsely drifted: ' + JSON.stringify(observedB));
        assert.strictEqual(observedB.recorded, false, 'changed provider response digest rewrote pin: ' + JSON.stringify(observedB));
        const before = entries().length;
        audit.log('agent:decision', { subject: 'provider signed decision', provenance: input });
        assert.strictEqual(entries().length, before + 1, 'provider decision row did not land one row');
        const row = entries()[entries().length - 1];
        assert.strictEqual(row.data.provenance.source, 'provider');
        assert.strictEqual(row.data.provenance.attested, true);
        assert.strictEqual(row.data.provenance.attestation.alg, 'ed25519');
        assert.strictEqual(row.data.provenance.responseSha256, digestA);
        const pinOut = provenance.pin(makeProvider({ provider: providerName, modelVersion: '2026-05-01', responseSha256: digestB }));
        assert.strictEqual(pinOut.drift, true, 'provider version change did not drift');
        assert.strictEqual(pinOut.current.source, 'provider');
        const driftRow = entries().filter((e) => e.action === 'model:drift' && e.data && e.data.provider === providerName).pop();
        assert(driftRow && driftRow.data.attested === true && driftRow.data.attestation.alg === 'ed25519'
            && driftRow.data.attestation.kid === 'prov-1' && driftRow.data.responseSha256 === digestB,
            'provider drift row lost attestation metadata: ' + JSON.stringify(driftRow && driftRow.data));
        assert.strictEqual(audit.verify().valid, true, 'ledger does not verify after provider-signed rows');
    } finally {
        delete process.env.VANT_MODEL_PROVIDER_PUBLIC_KEYS;
        delete process.env.VANT_MODEL_PROVIDER_KID;
    }
});

pin('G25 signing helpers emit response-bound provider and gateway attestations that verify', () => {
    const snap = snapshotModelEnv();
    try {
        clearEnv();
        const response = 'provider response bytes \u00e9';
        const digest = provenance.responseDigest(response);
        const seedB64 = Buffer.from(PROV_KEYS['prov-1'].privateKey.export({ format: 'der', type: 'pkcs8' })).subarray(-32).toString('base64');
        const seedHex = Buffer.from(PROV_KEYS['prov-1'].privateKey.export({ format: 'der', type: 'pkcs8' })).subarray(-32).toString('hex');
        const pem = PROV_KEYS['prov-2'].privateKey.export({ format: 'pem', type: 'pkcs8' });
        const identity = { provider: 'provider-sign-vendor', model: 'provider-model', modelVersion: '2026-03-01', promptTemplateId: 'vant.decision.v1' };

        const signedRaw = provenance.signProviderResponse(Object.assign({ response }, identity), { privateKey: seedB64, kid: 'prov-1' });
        assert.strictEqual(signedRaw.source, 'provider');
        assert.strictEqual(signedRaw.responseSha256, digest, 'signer digest disagrees with responseDigest');
        assert.strictEqual(signedRaw.attestation.alg, 'ed25519');
        assert.strictEqual(signedRaw.attestation.kid, 'prov-1');
        assert(!Object.prototype.hasOwnProperty.call(signedRaw, 'version'), 'raw signing output must normalize, not carry version');
        setProviderRing({ 'prov-1': edRawPublicB64(PROV_KEYS['prov-1']) });
        assert.strictEqual(provenance.verifyAttestation(signedRaw), true, 'raw-seed provider signature did not verify');
        const normalized = provenance.normalize(signedRaw);
        assert.strictEqual(normalized.attested, true, 'signed provider row did not normalize attested');
        assert.strictEqual(normalized.responseSha256, digest);
        assert.strictEqual(provenance.verifyAttestation(Object.assign({}, signedRaw, { model: 'other-model' })), false, 'tampered model still verified');
        assert.strictEqual(provenance.verifyAttestation(Object.assign({}, signedRaw, { responseSha256: provenance.responseDigest('other') })), false, 'tampered responseSha256 still verified');
        expectInvalid(() => provenance.normalize(Object.assign({}, signedRaw, { model: 'other-model' })), 'tampered signed provider row');

        const signedHex = provenance.signProviderResponse(Object.assign({}, identity, { responseSha256: digest }), { privateKey: seedHex });
        assert.strictEqual(provenance.verifyAttestation(signedHex, { providerPublicKey: edRawPublicB64(PROV_KEYS['prov-1']) }), true, 'hex-seed signature did not verify');
        assert(!Object.prototype.hasOwnProperty.call(signedHex.attestation, 'kid'), 'absent kid should stay absent');

        const signedPem = provenance.signProviderResponse({ responseSha256: digest, provider: 'provider-pem-vendor', model: 'provider-model' }, { privateKey: pem, kid: 'prov-2' });
        setProviderRing({ 'prov-2': edPublicPem(PROV_KEYS['prov-2']) });
        assert.strictEqual(provenance.verifyAttestation(signedPem), true, 'PEM provider signature did not verify');
        process.env.VANT_MODEL_PROVIDER_KID = 'prov-2';
        assert.strictEqual(provenance.normalize(signedPem).attestation.kid, 'prov-2');
        delete process.env.VANT_MODEL_PROVIDER_KID;

        expectInvalid(() => provenance.signProviderResponse({ response, responseSha256: provenance.responseDigest('different'), provider: 'p', model: 'm' }, { privateKey: pem }), 'mismatched response digest');
        expectInvalid(() => provenance.signProviderResponse({ provider: 'p', model: 'm' }, { privateKey: pem }), 'missing response');
        expectInvalid(() => provenance.signProviderResponse(Object.assign({ response }, identity), {}), 'missing private key');
        expectInvalid(() => provenance.signProviderResponse(Object.assign({ response }, identity), { privateKey: 'not-a-key' }), 'malformed private key');
        expectInvalid(() => provenance.signProviderResponse(Object.assign({ response }, identity), { privateKey: ED_KEYS['ed-1'].publicKey }), 'public key as private key');
        expectInvalid(() => provenance.signProviderResponse(Object.assign({ response }, identity), { privateKey: pem, kid: 'bad\u001bkid' }), 'control character kid');
        expectInvalid(() => provenance.signProviderResponse(Object.assign({ response }, identity), { privateKey: pem, kid: 7 }), 'non-string kid');

        const hmacSigned = provenance.signGatewayResponse(Object.assign({ response }, GW_BASE), { secret: GW_KEY, kid: 'gw-1' });
        assert.strictEqual(hmacSigned.source, 'gateway');
        assert.strictEqual(hmacSigned.responseSha256, provenance.responseDigest(response));
        assert.strictEqual(hmacSigned.attestation.alg, 'hmac-sha256');
        assert.strictEqual(provenance.verifyAttestation(hmacSigned, { key: GW_KEY, kid: 'gw-1' }), true, 'HMAC gateway helper did not verify');
        assert.strictEqual(provenance.verifyAttestation(Object.assign({}, hmacSigned, { modelVersion: 'tampered' }), { key: GW_KEY, kid: 'gw-1' }), false, 'tampered gateway row still verified');

        process.env.VANT_MODEL_GATEWAY_KEY = GW_KEY;
        process.env.VANT_MODEL_GATEWAY_KID = 'gw-1';
        assert.strictEqual(provenance.normalize(hmacSigned).attested, true, 'HMAC gateway helper row did not normalize attested');
        process.env.VANT_MODEL_GATEWAY_REQUIRED = '1';
        assert.strictEqual(provenance.normalize(hmacSigned).attested, true, 'strict policy refused signed response-bound HMAC row');
        process.env.VANT_MODEL_GATEWAY_REQUIRED = '0';
        delete process.env.VANT_MODEL_GATEWAY_KEY;
        delete process.env.VANT_MODEL_GATEWAY_KID;

        const edSigned = provenance.signGatewayResponse(Object.assign({ response }, GW_BASE), { privateKey: ED_KEYS['ed-1'].privateKey, kid: 'ed-1' });
        assert.strictEqual(edSigned.attestation.alg, 'ed25519');
        process.env.VANT_MODEL_GATEWAY_PUBLIC_KEYS = JSON.stringify({ 'ed-1': edRawPublicB64(ED_KEYS['ed-1']) });
        process.env.VANT_MODEL_GATEWAY_KID = 'ed-1';
        assert.strictEqual(provenance.verifyAttestation(edSigned), true, 'Ed25519 gateway helper did not verify');
        process.env.VANT_MODEL_GATEWAY_REQUIRED = '1';
        assert.strictEqual(provenance.normalize(edSigned).attested, true, 'strict policy refused signed response-bound gateway row');
        process.env.VANT_MODEL_GATEWAY_REQUIRED = '0';

        expectInvalid(() => provenance.signGatewayResponse(Object.assign({ response }, GW_BASE), {}), 'gateway missing signing material');
        expectInvalid(() => provenance.signGatewayResponse(Object.assign({ response }, GW_BASE), { secret: GW_KEY, privateKey: ED_KEYS['ed-1'].privateKey }), 'gateway both signing materials');
        expectInvalid(() => provenance.signGatewayResponse(Object.assign({ response }, GW_BASE), { secret: '' }), 'gateway empty secret');
        expectInvalid(() => provenance.signGatewayResponse(Object.assign({ response }, GW_BASE), { privateKey: ED_KEYS['ed-1'].publicKey }), 'gateway public key as private key');
        expectInvalid(() => provenance.signGatewayResponse({ provider: 'p', model: 'm' }, { secret: GW_KEY }), 'gateway missing response binding');
    } finally {
        restoreModelEnv(snap);
    }
});

pin('G26 vant model sign emits verified JSON rows and refuses bad args/files/keys cleanly', () => {
    const snap = snapshotModelEnv();
    const tmp = fs.mkdtempSync(path.join(ROOT, '.tmp-1193-sign-'));
    try {
        clearEnv();
        const responseBytes = Buffer.from('cli signed response bytes');
        const responseFile = path.join(tmp, 'response.txt');
        fs.writeFileSync(responseFile, responseBytes);
        const keyFile = path.join(tmp, 'provider-key.pem');
        fs.writeFileSync(keyFile, PROV_KEYS['prov-1'].privateKey.export({ format: 'pem', type: 'pkcs8' }));
        const secretFile = path.join(tmp, 'gateway-secret.txt');
        fs.writeFileSync(secretFile, GW_KEY + '\n');
        const baseArgs = ['--json', '--response-file', responseFile, '--provider', 'provider-cli-vendor', '--model', 'provider-model', '--model-version', '2026-06-01', '--prompt-template-id', 'vant.decision.v1'];

        const r = cliSign(baseArgs.concat(['--key-file', keyFile, '--kid', 'prov-1']));
        assert.strictEqual(r.status, 0, 'model sign exited ' + r.status + ': ' + r.stderr + r.stdout);
        assert(!/PRIVATE KEY/.test(r.stdout), 'stdout leaked key material');
        assert(!/PRIVATE KEY/.test(r.stderr), 'stderr leaked key material');
        const row = JSON.parse(r.stdout);
        assert.strictEqual(row.source, 'provider');
        assert.strictEqual(row.provider, 'provider-cli-vendor');
        assert.strictEqual(row.model, 'provider-model');
        assert.strictEqual(row.responseSha256, provenance.responseDigest(responseBytes));
        assert.strictEqual(row.attestation.alg, 'ed25519');
        assert.strictEqual(row.attestation.kid, 'prov-1');
        assert.strictEqual(provenance.verifyAttestation(row, { providerPublicKey: edRawPublicB64(PROV_KEYS['prov-1']), providerKid: 'prov-1' }), true, 'CLI provider row did not verify');

        const rg = cliSign(['--source', 'gateway', '--response-file', responseFile, '--provider', 'gateway-cli-vendor', '--model', 'gateway-model', '--secret-file', secretFile, '--kid', 'gw-1']);
        assert.strictEqual(rg.status, 0, 'gateway sign exited ' + rg.status + ': ' + rg.stderr);
        assert(!/gateway-test-key/.test(rg.stdout + rg.stderr), 'secret leaked in output');
        const grow = JSON.parse(rg.stdout);
        assert.strictEqual(grow.source, 'gateway');
        assert.strictEqual(grow.attestation.alg, 'hmac-sha256');
        assert.strictEqual(provenance.verifyAttestation(grow, { key: GW_KEY, kid: 'gw-1' }), true, 'CLI gateway HMAC row did not verify');

        const rge = cliSign(['--source', 'gateway', '--response-file', responseFile, '--provider', 'gateway-cli-vendor', '--model', 'gateway-model', '--key-file', keyFile, '--kid', 'prov-1']);
        assert.strictEqual(rge.status, 0, 'gateway Ed25519 sign exited ' + rge.status + ': ' + rge.stderr);
        const gerow = JSON.parse(rge.stdout);
        assert.strictEqual(gerow.attestation.alg, 'ed25519');
        assert.strictEqual(provenance.verifyAttestation(gerow, { publicKey: edRawPublicB64(PROV_KEYS['prov-1']), kid: 'prov-1' }), true, 'CLI gateway Ed25519 row did not verify');

        process.env.VANT_MODEL_GATEWAY_KEY = GW_KEY;
        process.env.VANT_MODEL_GATEWAY_REQUIRED = '1';
        assert.strictEqual(provenance.normalize(grow).attested, true, 'strict policy refused CLI gateway row');
        process.env.VANT_MODEL_GATEWAY_REQUIRED = '0';

        const unknown = cliSign(baseArgs.concat(['--key-file', keyFile, '--bogus', 'x']));
        assert.strictEqual(unknown.status, 2, 'unknown flag exited ' + unknown.status);
        assert(/Unknown option/.test(unknown.stderr), 'unknown flag message missing: ' + unknown.stderr);
        const missing = cliSign(['--provider', 'p']);
        assert.strictEqual(missing.status, 2, 'missing args exited ' + missing.status);
        const providerSecret = cliSign(baseArgs.concat(['--secret-file', secretFile]));
        assert.strictEqual(providerSecret.status, 2, 'provider with secret-file exited ' + providerSecret.status);
        const gatewayNoKey = cliSign(['--source', 'gateway'].concat(baseArgs));
        assert.strictEqual(gatewayNoKey.status, 2, 'gateway without key exited ' + gatewayNoKey.status);
        const gatewayBoth = cliSign(['--source', 'gateway'].concat(baseArgs, ['--key-file', keyFile, '--secret-file', secretFile]));
        assert.strictEqual(gatewayBoth.status, 2, 'gateway with both materials exited ' + gatewayBoth.status);
        const badSource = cliSign(['--source', 'other'].concat(baseArgs, ['--key-file', keyFile]));
        assert.strictEqual(badSource.status, 2, 'bad source exited ' + badSource.status);
        const missingKey = cliSign(baseArgs.concat(['--key-file', path.join(tmp, 'missing.pem')]));
        assert.strictEqual(missingKey.status, 2, 'missing key file exited ' + missingKey.status);
        const missingResponse = cliSign(['--response-file', path.join(tmp, 'missing.txt'), '--provider', 'p', '--model', 'm', '--key-file', keyFile]);
        assert.strictEqual(missingResponse.status, 2, 'missing response file exited ' + missingResponse.status);
        const junkKey = path.join(tmp, 'junk.pem');
        fs.writeFileSync(junkKey, 'not a key');
        const refused = cliSign(baseArgs.concat(['--key-file', junkKey]));
        assert.strictEqual(refused.status, 1, 'malformed key exited ' + refused.status);
        assert(/E_MODEL_PROVENANCE_INVALID/.test(refused.stderr), 'malformed key refusal is not typed: ' + refused.stderr);
        const emptySecretFile = path.join(tmp, 'empty-secret.txt');
        fs.writeFileSync(emptySecretFile, '\n');
        const emptySecret = cliSign(['--source', 'gateway', '--response-file', responseFile, '--provider', 'gateway-cli-vendor', '--model', 'gateway-model', '--secret-file', emptySecretFile]);
        assert.strictEqual(emptySecret.status, 2, 'empty secret file exited ' + emptySecret.status);
    } finally {
        restoreModelEnv(snap);
        try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (e) { /* best effort */ }
    }
});

pin('G14 template and model changes append drift rows naming both identities', () => {
    const before = entries().length;
    audit.log('agent:decision', {
        subject: 'gateway template upgrade',
        provenance: makeGateway({ modelVersion: '2026-01-15', promptTemplateId: 'vant.decision.v2' })
    });
    let list = entries();
    assert.strictEqual(list.length, before + 2, 'template drift should add drift + decision rows, got ' + (list.length - before));
    let drift = list[list.length - 2];
    assert.strictEqual(drift.action, 'model:drift', 'row before decision is ' + drift.action);
    assert.strictEqual(drift.data.previousPromptTemplateId, 'vant.decision.v1');
    assert.strictEqual(drift.data.currentPromptTemplateId, 'vant.decision.v2');
    assert.strictEqual(drift.data.previousVersion, '2026-01-15');
    assert.strictEqual(drift.data.currentVersion, '2026-01-15');
    assert.strictEqual(drift.data.attested, true, 'template drift row lost the attested marker: ' + JSON.stringify(drift.data));
    let store = JSON.parse(fs.readFileSync(pinsPath(), 'utf8'));
    assert.strictEqual(store.pins[GW_PROVIDER].promptTemplateId, 'vant.decision.v2', 'pin template did not move');

    const beforeModel = entries().length;
    audit.log('agent:decision', {
        subject: 'gateway model rename',
        provenance: makeGateway({ model: 'gateway-model-2', modelVersion: '2026-01-15', promptTemplateId: 'vant.decision.v2' })
    });
    list = entries();
    assert.strictEqual(list.length, beforeModel + 2, 'model rename drift should add drift + decision rows, got ' + (list.length - beforeModel));
    drift = list[list.length - 2];
    assert.strictEqual(drift.action, 'model:drift', 'row before decision is ' + drift.action);
    assert.strictEqual(drift.data.previousModel, 'gateway-model');
    assert.strictEqual(drift.data.currentModel, 'gateway-model-2');
    assert.strictEqual(drift.data.previousPromptTemplateId, 'vant.decision.v2');
    assert.strictEqual(drift.data.currentPromptTemplateId, 'vant.decision.v2');
    store = JSON.parse(fs.readFileSync(pinsPath(), 'utf8'));
    assert.strictEqual(store.pins[GW_PROVIDER].model, 'gateway-model-2', 'pin model did not move');
});

async function runExportPin() {
    const outName = '.tmp-1136-bundle-' + Date.now().toString(36);
    const tmp = path.join(ROOT, outName);
    const cwd = process.cwd();
    try {
        process.chdir(ROOT);
        const exportBundle = require(path.join(ROOT, 'lib', 'export-bundle'));
        const out = await exportBundle.exportBundle({ out: outName, includeHorcrux: false });
        assert.strictEqual(out.ok, true, 'export refused: ' + JSON.stringify(out).slice(0, 300));
        const pj = JSON.parse(fs.readFileSync(path.join(tmp, 'provenance.json'), 'utf8'));
        assert(pj.note.indexOf('self-attestation') !== -1, 'bundle note lost the self-attestation limit: ' + pj.note);
        assert(pj.note.indexOf('gateway') !== -1, 'bundle note does not state the gateway limit: ' + pj.note);
        assert(pj.note.indexOf('responseSha256') !== -1, 'bundle note does not state the response binding: ' + pj.note);
        const pin = pj.pins && pj.pins[GW_PROVIDER];
        assert(pin && pin.attested === true && pin.attestation && pin.attestation.kid === 'gw-1' && pin.attestation.signature,
            'bundle pin lost the verified attestation: ' + JSON.stringify(pin));
        const edPin = pj.pins && pj.pins['gateway-ed-pin-vendor'];
        assert(edPin && edPin.attested === true && edPin.attestation && edPin.attestation.alg === 'ed25519' && edPin.attestation.kid === 'ed-1',
            'bundle pin lost the Ed25519 attestation: ' + JSON.stringify(edPin));
        const drift = pj.drift.filter((d) => d.provider === GW_PROVIDER).pop();
        assert(drift && drift.attested === true && drift.attestation && drift.attestation.kid === 'gw-1',
            'bundle drift lost the attested marker: ' + JSON.stringify(drift));
        assert(pj.note.indexOf('provider') !== -1, 'bundle note does not state the provider attestation limit: ' + pj.note);
        const providerPin = pj.pins && pj.pins['provider-ed-pin-vendor'];
        assert(providerPin && providerPin.source === 'provider' && providerPin.attested === true
            && providerPin.attestation && providerPin.attestation.alg === 'ed25519' && providerPin.attestation.kid === 'prov-1',
            'bundle pin lost the verified provider attestation: ' + JSON.stringify(providerPin));
        assert(!Object.prototype.hasOwnProperty.call(providerPin, 'responseSha256'),
            'bundle pin leaked the per-row responseSha256 into provider pin identity');
        const verified = exportBundle.verifyBundle({ dir: outName });
        assert.strictEqual(verified.ok, true, 'bundle verify failed: ' + JSON.stringify(verified).slice(0, 200));
    } finally {
        try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (e) { /* best effort */ }
        process.chdir(cwd);
    }
}

(async () => {
    try {
        await runExportPin();
        results.passed++;
        console.log('  \u2713 G10 the export bundle stays honest and carries the verified gateway pin');
    } catch (e) {
        results.failed++;
        console.log('  \u2717 G10 the export bundle stays honest and carries the verified gateway pin: ' + ((e && e.message) || e));
    }
    console.log('\n' + results.passed + ' passed, ' + results.failed + ' failed');
    restoreEnv();
    process.exit(results.failed ? 1 : 0);
})();
