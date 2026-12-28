#!/usr/bin/env node
/**
 * Wave v13 known-gap closure: model provenance is strict by default
 * (T1206-VANT-DYSFY).
 *
 * Vant calls no language model, so caller/declared provenance is
 * self-attestation. Unset VANT_MODEL_GATEWAY_REQUIRED now means strict: only
 * response-bound gateway or provider-signed attestations normalize and verify.
 * Explicit VANT_MODEL_GATEWAY_REQUIRED=0|false is the legacy opt-out that
 * accepts self-attested caller/declared rows and untied gateway attestations;
 * malformed values fail closed with E_MODEL_PROVENANCE_INVALID.
 *
 *   D1 unset is strict: caller/declared normalize, declared() and audit refuse
 *      typed, naming the env var, and write no row or pin
 *   D2 unset strict requires responseSha256 for gateway rows: untied normalize
 *      throws and verifyAttestation answers false; bound HMAC/Ed25519 pass
 *   D3 unset strict accepts a provider-signed Ed25519 response row and verifies
 *      it against the pinned provider key ring
 *   D4 explicit 0/false opts into legacy: caller/declared/declared() normalize,
 *      untied HMAC/Ed25519 gateway rows normalize and verify
 *   D5 explicit 1/true matches unset strict
 *   D6 malformed policy values fail closed typed on normalize/declared()/
 *      verifyAttestation, naming VANT_MODEL_GATEWAY_REQUIRED
 *   D7 verifyAttestation under unset strict refuses untied rows and accepts
 *      response-bound rows, including when the policy value is malformed
 *
 * Run: node tests/known-gap-model-default-strict.test.js
 */

'use strict';

const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
// This suite grades model provenance, not the standalone gate posture.
process.env.VANT_GATE_STRICT = '0';
const SCRATCH_BRAIN = require('./scratch-brain').scratchBrain('k1206strict' + Date.now().toString(36));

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

const ENV_KEYS = [
    'VANT_MODEL_GATEWAY_KEY', 'VANT_MODEL_GATEWAY_KID', 'VANT_MODEL_GATEWAY_KEYS',
    'VANT_MODEL_GATEWAY_PUBLIC_KEYS', 'VANT_MODEL_GATEWAY_REQUIRED',
    'VANT_MODEL_PROVIDER_PUBLIC_KEYS', 'VANT_MODEL_PROVIDER_KID',
    'VANT_MODEL_PROVIDER', 'VANT_MODEL', 'VANT_MODEL_VERSION', 'VANT_PROMPT_TEMPLATE_ID'
];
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

const GW_SECRET = 'default-strict-gateway-secret-1206';
const GW_BASE = {
    provider: 'default-strict-gateway-vendor',
    model: 'default-strict-model',
    modelVersion: '2026-12-28',
    promptTemplateId: 'vant.decision.v1'
};
const GW_KEYS = {
    'ed-1': crypto.generateKeyPairSync('ed25519'),
    'ed-2': crypto.generateKeyPairSync('ed25519')
};
const PROV_KEY = crypto.generateKeyPairSync('ed25519');

function rawPublic(keyPair) {
    const der = keyPair.publicKey.export({ format: 'der', type: 'spki' });
    return Buffer.from(der).subarray(-32).toString('base64');
}
function makeGateway(payload, opts = {}) {
    const fields = Object.assign({}, GW_BASE, payload);
    const bytes = provenance.attestationBytes(fields);
    const alg = opts.alg || 'hmac-sha256';
    let signature;
    if (alg === 'ed25519') {
        const keyPair = opts.keyPair || GW_KEYS['ed-2'];
        signature = crypto.sign(null, Buffer.from(bytes, 'utf8'), keyPair.privateKey).toString('base64');
    } else {
        signature = Encrypt.hmacSign(bytes, opts.key || GW_SECRET);
    }
    const att = { alg, signature, kid: opts.kid || (alg === 'ed25519' ? 'ed-2' : 'gw-1') };
    return Object.assign({}, fields, { source: 'gateway', attestation: att });
}

function brainDir() { return path.resolve(ROOT, 'models', 'private', SCRATCH_BRAIN); }
function pinsPath() { return path.join(brainDir(), 'state', 'model-pins.json'); }
function ledgerEntries() {
    const ledger = audit.getLedger();
    return (ledger && ledger.entries) || [];
}
function expectInvalid(fn, label, pattern) {
    let err = null;
    try { fn(); } catch (e) { err = e; }
    assert(err, label + ': was accepted');
    assert.strictEqual(err.code, 'E_MODEL_PROVENANCE_INVALID', label + ': wrong code ' + err.code);
    if (pattern) assert(pattern.test(err.message), label + ': message did not match ' + pattern + ': ' + err.message);
    return err;
}

console.log('\n=== model provenance strict default (T1206-VANT-DYSFY) ===\n');

pin('D1 unset is strict: caller/declared normalize, declared() and audit refuse typed and write nothing', () => {
    clearEnv();
    process.env.VANT_MODEL_GATEWAY_KEY = GW_SECRET;
    process.env.VANT_MODEL_GATEWAY_KID = 'gw-1';
    const rowsBefore = ledgerEntries().length;
    const pinsBefore = fs.existsSync(pinsPath()) ? fs.readFileSync(pinsPath(), 'utf8') : null;
    try {
        const callerErr = expectInvalid(
            () => provenance.normalize({ provider: 'anthropic', model: 'claude-sonnet-4-5' }),
            'caller under unset default', /VANT_MODEL_GATEWAY_REQUIRED/);
        assert(/self-attested/.test(callerErr.message), 'caller refusal did not say self-attested: ' + callerErr.message);
        expectInvalid(
            () => provenance.normalize({ provider: 'anthropic', model: 'claude-sonnet-4-5', source: 'declared' }),
            'declared under unset default', /VANT_MODEL_GATEWAY_REQUIRED/);
        process.env.VANT_MODEL_PROVIDER = 'anthropic';
        process.env.VANT_MODEL = 'claude-sonnet-4-5';
        process.env.VANT_MODEL_VERSION = '2025-09-29';
        expectInvalid(() => provenance.declared(), 'declared() under unset default', /VANT_MODEL_GATEWAY_REQUIRED/);
        expectInvalid(
            () => audit.log('agent:decision', { provenance: { provider: 'anthropic', model: 'm' } }),
            'audit caller under unset default', /VANT_MODEL_GATEWAY_REQUIRED/);
        assert.strictEqual(ledgerEntries().length, rowsBefore, 'strict refusal wrote audit rows');
        const pinsAfter = fs.existsSync(pinsPath()) ? fs.readFileSync(pinsPath(), 'utf8') : null;
        assert.strictEqual(pinsAfter, pinsBefore, 'strict refusal rewrote the pin store');
    } finally {
        clearEnv();
        process.env.VANT_MODEL_GATEWAY_KEY = GW_SECRET;
        process.env.VANT_MODEL_GATEWAY_KID = 'gw-1';
    }
});

pin('D2 unset strict requires responseSha256 for gateway rows; bound HMAC and Ed25519 pass', () => {
    clearEnv();
    process.env.VANT_MODEL_GATEWAY_KEY = GW_SECRET;
    process.env.VANT_MODEL_GATEWAY_KID = 'gw-1';
    try {
        const untied = makeGateway({ provider: 'gateway-untied-default' });
        const err = expectInvalid(() => provenance.normalize(untied), 'untied gateway under unset default', /responseSha256/);
        assert(/VANT_MODEL_GATEWAY_REQUIRED/.test(err.message), 'untied refusal did not name the env: ' + err.message);
        assert.strictEqual(provenance.verifyAttestation(untied), false, 'unset strict verified an untied gateway row');
        const digest = provenance.responseDigest('bound response 1206');
        const bound = makeGateway({ provider: 'gateway-bound-default', responseSha256: digest });
        const normalized = provenance.normalize(bound);
        assert.strictEqual(normalized.attested, true, 'bound gateway did not normalize attested');
        assert.strictEqual(normalized.responseSha256, digest, 'bound gateway lost responseSha256');
        assert.strictEqual(provenance.verifyAttestation(bound), true, 'bound HMAC gateway did not verify under unset strict');

        delete process.env.VANT_MODEL_GATEWAY_KEY;
        delete process.env.VANT_MODEL_GATEWAY_KID;
        process.env.VANT_MODEL_GATEWAY_PUBLIC_KEYS = JSON.stringify({ 'ed-2': rawPublic(GW_KEYS['ed-2']) });
        const edBound = makeGateway({ provider: 'gateway-ed-bound-default', responseSha256: digest }, { alg: 'ed25519', kid: 'ed-2' });
        const edNormalized = provenance.normalize(edBound);
        assert.strictEqual(edNormalized.attestation.alg, 'ed25519');
        assert.strictEqual(provenance.verifyAttestation(edBound), true, 'bound Ed25519 gateway did not verify under unset strict');
        const edUntied = makeGateway({ provider: 'gateway-ed-untied-default' }, { alg: 'ed25519', kid: 'ed-2' });
        expectInvalid(() => provenance.normalize(edUntied), 'untied Ed25519 gateway under unset default', /responseSha256/);
        assert.strictEqual(provenance.verifyAttestation(edUntied), false, 'unset strict verified untied Ed25519');
    } finally {
        clearEnv();
    }
});

pin('D3 unset strict accepts a provider-signed response attested with pinned provider keys', () => {
    clearEnv();
    const response = 'provider response bytes 1206';
    const row = provenance.signProviderResponse({
        response,
        provider: 'provider-default-strict',
        model: 'provider-model',
        modelVersion: '2026-12-28'
    }, { privateKey: PROV_KEY.privateKey, kid: 'prov-1' });
    process.env.VANT_MODEL_PROVIDER_PUBLIC_KEYS = JSON.stringify({ 'prov-1': rawPublic(PROV_KEY) });
    process.env.VANT_MODEL_PROVIDER_KID = 'prov-1';
    try {
        const out = provenance.normalize(row);
        assert.strictEqual(out.source, 'provider');
        assert.strictEqual(out.attested, true);
        assert.strictEqual(out.responseSha256, provenance.responseDigest(response));
        assert.strictEqual(provenance.verifyAttestation(row), true, 'provider row did not verify under unset strict');
        expectInvalid(() => provenance.normalize({ provider: 'anthropic', model: 'm', source: 'caller' }),
            'caller under unset strict with provider keys', /VANT_MODEL_GATEWAY_REQUIRED/);
    } finally {
        clearEnv();
    }
});

pin('D4 explicit 0/false opts into legacy self-attested and untied gateway provenance', () => {
    for (const raw of ['0', 'false', 'FALSE']) {
        clearEnv();
        process.env.VANT_MODEL_GATEWAY_REQUIRED = raw;
        process.env.VANT_MODEL_GATEWAY_KEY = GW_SECRET;
        process.env.VANT_MODEL_GATEWAY_KID = 'gw-1';
        try {
            assert.strictEqual(provenance.normalize({ provider: 'anthropic', model: 'm' }).source, 'caller',
                raw + ': caller provenance refused');
            assert.strictEqual(provenance.normalize({ provider: 'anthropic', model: 'm', source: 'declared' }).source, 'declared',
                raw + ': declared provenance refused');
            process.env.VANT_MODEL_PROVIDER = 'anthropic';
            process.env.VANT_MODEL = 'claude-sonnet-4-5';
            process.env.VANT_MODEL_VERSION = '2025-09-29';
            const declared = provenance.declared();
            assert(declared && declared.source === 'declared' && declared.modelVersion === '2025-09-29',
                raw + ': declared() did not return the legacy declaration');
            const untied = makeGateway({ provider: 'gateway-legacy-' + raw });
            assert.strictEqual(provenance.normalize(untied).attested, true, raw + ': untied gateway refused');
            assert.strictEqual(provenance.verifyAttestation(untied), true, raw + ': untied gateway did not verify');
            delete process.env.VANT_MODEL_GATEWAY_KEY;
            delete process.env.VANT_MODEL_GATEWAY_KID;
            process.env.VANT_MODEL_GATEWAY_PUBLIC_KEYS = JSON.stringify({ 'ed-2': rawPublic(GW_KEYS['ed-2']) });
            const edUntied = makeGateway({ provider: 'gateway-ed-legacy-' + raw }, { alg: 'ed25519', kid: 'ed-2' });
            assert.strictEqual(provenance.normalize(edUntied).attested, true, raw + ': untied Ed25519 refused');
            assert.strictEqual(provenance.verifyAttestation(edUntied), true, raw + ': untied Ed25519 did not verify');
        } finally {
            clearEnv();
        }
    }
});

pin('D5 explicit 1/true matches unset strict', () => {
    for (const raw of ['1', 'true', 'TRUE']) {
        clearEnv();
        process.env.VANT_MODEL_GATEWAY_REQUIRED = raw;
        process.env.VANT_MODEL_GATEWAY_KEY = GW_SECRET;
        process.env.VANT_MODEL_GATEWAY_KID = 'gw-1';
        try {
            expectInvalid(() => provenance.normalize({ provider: 'anthropic', model: 'm' }),
                raw + ': caller', /VANT_MODEL_GATEWAY_REQUIRED/);
            process.env.VANT_MODEL_PROVIDER = 'openai';
            process.env.VANT_MODEL = 'gpt-4o';
            expectInvalid(() => provenance.declared(), raw + ': declared()', /VANT_MODEL_GATEWAY_REQUIRED/);
            const untied = makeGateway({ provider: 'gateway-' + raw });
            expectInvalid(() => provenance.normalize(untied), raw + ': untied gateway', /responseSha256/);
            assert.strictEqual(provenance.verifyAttestation(untied), false, raw + ': untied gateway verified');
            const bound = makeGateway({
                provider: 'gateway-bound-' + raw,
                responseSha256: provenance.responseDigest('bound ' + raw)
            });
            assert.strictEqual(provenance.normalize(bound).attested, true, raw + ': bound gateway refused');
            assert.strictEqual(provenance.verifyAttestation(bound), true, raw + ': bound gateway did not verify');
        } finally {
            clearEnv();
        }
    }
});

pin('D6 malformed policy values fail closed typed naming VANT_MODEL_GATEWAY_REQUIRED', () => {
    for (const raw of ['', ' ', 'yes', 'on', '2', 'enabled']) {
        clearEnv();
        process.env.VANT_MODEL_GATEWAY_REQUIRED = raw;
        process.env.VANT_MODEL_GATEWAY_KEY = GW_SECRET;
        process.env.VANT_MODEL_GATEWAY_KID = 'gw-1';
        try {
            const bound = makeGateway({
                provider: 'gateway-malformed-' + raw,
                responseSha256: provenance.responseDigest('malformed ' + raw)
            });
            expectInvalid(() => provenance.normalize(bound), 'malformed policy ' + JSON.stringify(raw) + ': normalize',
                /VANT_MODEL_GATEWAY_REQUIRED/);
            process.env.VANT_MODEL_PROVIDER = 'openai';
            process.env.VANT_MODEL = 'gpt-4o';
            expectInvalid(() => provenance.declared(), 'malformed policy ' + JSON.stringify(raw) + ': declared()',
                /VANT_MODEL_GATEWAY_REQUIRED/);
            assert.strictEqual(provenance.verifyAttestation(bound), false,
                'malformed policy ' + JSON.stringify(raw) + ': verifyAttestation returned true');
        } finally {
            clearEnv();
        }
    }
});

pin('D7 verifyAttestation enforces the default policy on untied and response-bound rows', () => {
    clearEnv();
    process.env.VANT_MODEL_GATEWAY_KEY = GW_SECRET;
    process.env.VANT_MODEL_GATEWAY_KID = 'gw-1';
    try {
        const untied = makeGateway({ provider: 'gateway-verify-default' });
        assert.strictEqual(provenance.verifyAttestation(untied), false, 'unset default verified untied row');
        const bound = makeGateway({
            provider: 'gateway-verify-default',
            responseSha256: provenance.responseDigest('verify default')
        });
        assert.strictEqual(provenance.verifyAttestation(bound), true, 'unset default refused bound row');
        process.env.VANT_MODEL_GATEWAY_REQUIRED = '0';
        assert.strictEqual(provenance.verifyAttestation(untied), true, 'explicit opt-out refused untied row');
        assert.strictEqual(provenance.verifyAttestation(bound), true, 'explicit opt-out refused bound row');
        process.env.VANT_MODEL_GATEWAY_REQUIRED = 'not-a-bool';
        assert.strictEqual(provenance.verifyAttestation(bound), false, 'malformed policy verified a row');
    } finally {
        restoreEnv();
    }
});

console.log('\n' + results.passed + ' passed, ' + results.failed + ' failed');
process.exit(results.failed ? 1 : 0);
