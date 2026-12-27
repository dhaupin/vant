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
 *
 * Run: node tests/known-gap-model-provenance.test.js
 */

'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');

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

const ENV_KEYS = ['VANT_MODEL_GATEWAY_KEY', 'VANT_MODEL_GATEWAY_KID', 'VANT_MODEL_GATEWAY_KEYS', 'VANT_MODEL_GATEWAY_REQUIRED', 'VANT_MODEL_PROVIDER', 'VANT_MODEL', 'VANT_MODEL_VERSION', 'VANT_PROMPT_TEMPLATE_ID'];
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
function expectInvalid(fn, label) {
    let err = null;
    try { fn(); } catch (e) { err = e; }
    assert(err, label + ': was accepted');
    assert.strictEqual(err.code, 'E_MODEL_PROVENANCE_INVALID', label + ': wrong code ' + err.code);
    return err;
}

clearEnv();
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
        process.env.VANT_MODEL_GATEWAY_REQUIRED = '1';
        expectInvalid(() => provenance.normalize({ provider: 'anthropic', model: 'claude-sonnet-4-5', modelVersion: '2025-09-29' }), 'caller under strict policy');
        expectInvalid(() => provenance.normalize({ provider: 'anthropic', model: 'm', source: 'declared' }), 'declared under strict policy');
        expectInvalid(() => audit.log('agent:decision', { provenance: { provider: 'anthropic', model: 'm' } }), 'audit caller under strict policy');
        assert.strictEqual(entries().length, rowsBefore, 'strict refusal wrote audit rows');
        assert.strictEqual(fs.readFileSync(pinsPath(), 'utf8'), pinsBefore, 'strict refusal rewrote the pin store');
        const gw = makeGateway({ modelVersion: '2026-01-15' });
        assert.strictEqual(provenance.normalize(gw).attested, true, 'strict policy refused a valid gateway provenance');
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
        delete process.env.VANT_MODEL_GATEWAY_REQUIRED;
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
        delete process.env.VANT_MODEL_GATEWAY_REQUIRED;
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
        const drift = pj.drift.filter((d) => d.provider === GW_PROVIDER).pop();
        assert(drift && drift.attested === true && drift.attestation && drift.attestation.kid === 'gw-1',
            'bundle drift lost the attested marker: ' + JSON.stringify(drift));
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
