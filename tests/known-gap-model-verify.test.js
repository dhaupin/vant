#!/usr/bin/env node
/**
 * T1204-VANT-RPGEG — offline verification of signed model responses.
 *
 * Known-gap row 5 ("A model provenance is self-attested") is narrowed without
 * claiming an external gateway exists: a provider or gateway can already sign
 * a response-bound provenance row with `model-provenance.signProviderResponse`
 * / `signGatewayResponse` and `vant model sign`; this suite pins the operator
 * path that verifies that row offline:
 *
 *   V1  direct lib check: responseDigest() matches the signed row, and
 *       verifyAttestation() accepts provider Ed25519, gateway HMAC and gateway
 *       Ed25519 rows and rejects tampered rows
 *   V2  CLI provider verify with a rotated Ed25519 public-key ring verifies
 *       both kids and binds responseSha256 to the exact response bytes
 *   V3  CLI gateway HMAC verification works with a rotated secret ring and
 *       with gateway Ed25519 public keys
 *   V4  a tampered response file refuses with state response-mismatch (exit 1)
 *   V5  a tampered row model, signature, wrong source and wrong kid refuse
 *   V6  unknown/missing keys, wrong secret, malformed keyrings, malformed
 *       policy values and malformed attestation files refuse closed
 *   V7  a legacy unbound gateway row refuses in response mode even under the
 *       default policy, and strict VANT_MODEL_GATEWAY_REQUIRED=1 verifies a
 *       bound row and refuses an unbound or malformed-policy row
 *   V8  clear exits and output: 0 verified (JSON and text), 1 refused (pure
 *       JSON with --json), 2 usage/input for missing flags/files or unknown
 *       flags; no secret or private key material is printed
 *   V9  existing declaration-only `vant model verify --json` stays compatible
 *
 * Run: node tests/known-gap-model-verify.test.js
 */

'use strict';

const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
// This suite grades model provenance, not the standalone gate posture.
process.env.VANT_GATE_STRICT = '0';
const SCRATCH_BRAIN = require('./scratch-brain').scratchBrain('t1204verify' + Date.now().toString(36));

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

const PROV_KEYS = {
    'prov-1': crypto.generateKeyPairSync('ed25519'),
    'prov-2': crypto.generateKeyPairSync('ed25519')
};
const GW_ED_KEYS = {
    'ed-1': crypto.generateKeyPairSync('ed25519'),
    'ed-2': crypto.generateKeyPairSync('ed25519')
};
const GW_SECRET = 'offline-verify-secret-t1204';
const GW_SECOND_SECRET = 'offline-verify-second-secret-t1204';

function rawPublic(keyPair) {
    const der = keyPair.publicKey.export({ format: 'der', type: 'spki' });
    return Buffer.from(der).subarray(-32).toString('base64');
}
function publicPem(keyPair) {
    return keyPair.publicKey.export({ format: 'pem', type: 'spki' });
}
function privatePem(keyPair) {
    return keyPair.privateKey.export({ format: 'pem', type: 'pkcs8' });
}

function cliVerify(argv, env) {
    const childEnv = Object.assign({}, process.env, {
        VANT_BRAIN: SCRATCH_BRAIN,
        VANT_ALLOW_SCRATCH_BRAIN: '1',
        VANT_BRAIN_QUIET: '1'
    });
    for (const k of ENV_KEYS) delete childEnv[k];
    if (env) Object.assign(childEnv, env);
    const r = spawnSync(process.execPath, [path.join(ROOT, 'bin', 'vant.js'), 'model', 'verify'].concat(argv), {
        cwd: ROOT,
        env: childEnv,
        encoding: 'utf8',
        timeout: 60000,
        killSignal: 'SIGKILL'
    });
    return { status: r.status, stdout: r.stdout || '', stderr: r.stderr || '', error: r.error };
}
function cliJson(res, label) {
    try {
        return JSON.parse(res.stdout);
    } catch (e) {
        throw new Error(label + ': stdout is not JSON (' + e.message + '): ' + res.stdout.slice(0, 240));
    }
}
function expectRefusal(res, label, state) {
    assert.strictEqual(res.status, 1, label + ': expected exit 1, got ' + res.status + ' (' + res.stderr.slice(0, 200) + ')');
    const out = cliJson(res, label);
    assert.strictEqual(out.ok, false, label + ': refusal answered ok: ' + JSON.stringify(out));
    assert.strictEqual(out.state, state, label + ': wrong refusal state: ' + JSON.stringify(out));
    assert(typeof out.detail === 'string' && out.detail.length > 0, label + ': refusal lost detail');
    assert(!/offline-verify-secret|PRIVATE KEY/.test(res.stdout + res.stderr), label + ': refusal leaked key material');
    return out;
}

const tmp = fs.mkdtempSync(path.join(ROOT, '.tmp-1204-verify-'));
let responseFile = null;
let tamperedFile = null;
let providerFile = null;
let provider2File = null;
let gatewayHmacFile = null;
let gatewayEdFile = null;
let legacyUnboundFile = null;
let tamperedModelFile = null;
let tamperedSigFile = null;
let wrongSourceFile = null;
let badJsonFile = null;
let arrayJsonFile = null;

try {
    const responseBytes = Buffer.from('signed response bytes \u2014 caf\u00e9\nsecond line\n', 'utf8');
    responseFile = path.join(tmp, 'response.bin');
    fs.writeFileSync(responseFile, responseBytes);
    tamperedFile = path.join(tmp, 'response-tampered.bin');
    fs.writeFileSync(tamperedFile, Buffer.concat([responseBytes, Buffer.from('!')]));

    const providerBase = {
        response: responseBytes,
        provider: 'provider-offline-vendor',
        model: 'provider-model',
        modelVersion: '2026-03-01',
        promptTemplateId: 'vant.decision.v1'
    };
    const providerRow = provenance.signProviderResponse(providerBase, {
        privateKey: privatePem(PROV_KEYS['prov-1']),
        kid: 'prov-1'
    });
    const providerRow2 = provenance.signProviderResponse(providerBase, {
        privateKey: privatePem(PROV_KEYS['prov-2']),
        kid: 'prov-2'
    });
    const gatewayBase = {
        response: responseBytes,
        provider: 'gateway-offline-vendor',
        model: 'gateway-model',
        modelVersion: '2026-04-01',
        promptTemplateId: 'vant.decision.v1'
    };
    const gatewayHmacRow = provenance.signGatewayResponse(gatewayBase, {
        secret: GW_SECRET,
        kid: 'gw-1'
    });
    const gatewayEdRow = provenance.signGatewayResponse(gatewayBase, {
        privateKey: privatePem(GW_ED_KEYS['ed-2']),
        kid: 'ed-2'
    });
    const legacyFields = {
        provider: 'legacy-gateway-vendor',
        model: 'legacy-model',
        modelVersion: '2025-01-01'
    };
    const legacyBytes = provenance.attestationBytes(legacyFields);
    const legacyRow = Object.assign({}, legacyFields, {
        source: 'gateway',
        attestation: {
            alg: 'hmac-sha256',
            signature: Encrypt.hmacSign(legacyBytes, GW_SECRET),
            kid: 'gw-1'
        }
    });

    function writeRow(name, value) {
        const file = path.join(tmp, name);
        fs.writeFileSync(file, JSON.stringify(value, null, 2));
        return file;
    }
    providerFile = writeRow('provider-row.json', providerRow);
    provider2File = writeRow('provider-row-2.json', providerRow2);
    gatewayHmacFile = writeRow('gateway-hmac-row.json', gatewayHmacRow);
    gatewayEdFile = writeRow('gateway-ed-row.json', gatewayEdRow);
    legacyUnboundFile = writeRow('legacy-unbound-row.json', legacyRow);
    tamperedModelFile = writeRow('tampered-model-row.json', Object.assign({}, providerRow, { model: 'tampered-model' }));
    tamperedSigFile = writeRow('tampered-sig-row.json', Object.assign({}, providerRow, {
        attestation: Object.assign({}, providerRow.attestation, {
            signature: Buffer.from(providerRow.attestation.signature, 'base64').reverse().toString('base64')
        })
    }));
    wrongSourceFile = writeRow('wrong-source-row.json', Object.assign({}, providerRow, { source: 'caller' }));
    badJsonFile = path.join(tmp, 'bad.json');
    fs.writeFileSync(badJsonFile, '{not-json');
    arrayJsonFile = path.join(tmp, 'array.json');
    fs.writeFileSync(arrayJsonFile, '[]');

    const providerRing = JSON.stringify({
        'prov-1': rawPublic(PROV_KEYS['prov-1']),
        'prov-2': publicPem(PROV_KEYS['prov-2'])
    });
    const providerEnv1 = {
        VANT_MODEL_PROVIDER_PUBLIC_KEYS: providerRing,
        VANT_MODEL_PROVIDER_KID: 'prov-1'
    };
    const providerEnv2 = {
        VANT_MODEL_PROVIDER_PUBLIC_KEYS: providerRing,
        VANT_MODEL_PROVIDER_KID: 'prov-2'
    };
    const gatewayHmacEnv = {
        VANT_MODEL_GATEWAY_KEYS: JSON.stringify({ 'gw-1': GW_SECRET, 'gw-2': GW_SECOND_SECRET }),
        VANT_MODEL_GATEWAY_KID: 'gw-1'
    };
    const gatewayEdEnv = {
        VANT_MODEL_GATEWAY_PUBLIC_KEYS: JSON.stringify({
            'ed-1': rawPublic(GW_ED_KEYS['ed-1']),
            'ed-2': publicPem(GW_ED_KEYS['ed-2'])
        }),
        VANT_MODEL_GATEWAY_KID: 'ed-2'
    };

    console.log('\n=== known-gap offline model response verification (T1204-VANT-RPGEG) ===\n');

    pin('V1 direct primitives bind response digest and verify provider/gateway rows', () => {
        assert.strictEqual(provenance.responseDigest(responseBytes), providerRow.responseSha256,
            'responseDigest does not match the signed row');
        assert.notStrictEqual(provenance.responseDigest(Buffer.from('other')), providerRow.responseSha256);
        assert.strictEqual(provenance.verifyAttestation(providerRow, {
            providerPublicKeys: { 'prov-1': rawPublic(PROV_KEYS['prov-1']) },
            providerKid: 'prov-1'
        }), true, 'provider row did not verify');
        assert.strictEqual(provenance.verifyAttestation(gatewayHmacRow, { key: GW_SECRET, kid: 'gw-1' }), true,
            'gateway HMAC row did not verify');
        assert.strictEqual(provenance.verifyAttestation(gatewayEdRow, {
            publicKeys: { 'ed-2': publicPem(GW_ED_KEYS['ed-2']) },
            kid: 'ed-2'
        }), true, 'gateway Ed25519 row did not verify');
        assert.strictEqual(provenance.verifyAttestation(Object.assign({}, providerRow, { model: 'other' }), {
            providerPublicKeys: { 'prov-1': rawPublic(PROV_KEYS['prov-1']) },
            providerKid: 'prov-1'
        }), false, 'tampered provider row verified');
        assert.strictEqual(provenance.verifyAttestation(gatewayHmacRow, { key: GW_SECOND_SECRET, kid: 'gw-1' }), false,
            'wrong gateway secret verified');
    });

    pin('V2 CLI verifies provider Ed25519 rows against a rotated public-key ring', () => {
        for (const [label, file, env, kid] of [
            ['kid prov-1 raw key', providerFile, providerEnv1, 'prov-1'],
            ['kid prov-2 PEM key', provider2File, providerEnv2, 'prov-2']
        ]) {
            const res = cliVerify(['--response-file', responseFile, '--attestation-file', file, '--json'], env);
            assert.strictEqual(res.status, 0, label + ': exit ' + res.status + ' ' + res.stderr.slice(0, 200));
            const out = cliJson(res, label);
            assert.strictEqual(out.ok, true, label + ': not ok: ' + JSON.stringify(out));
            assert.strictEqual(out.mode, 'response-attestation');
            assert.strictEqual(out.state, 'verified');
            assert.strictEqual(out.source, 'provider');
            assert.strictEqual(out.provider, 'provider-offline-vendor');
            assert.strictEqual(out.model, 'provider-model');
            assert.strictEqual(out.modelVersion, '2026-03-01');
            assert.strictEqual(out.promptTemplateId, 'vant.decision.v1');
            assert.strictEqual(out.responseBound, true);
            assert.strictEqual(out.responseSha256, provenance.responseDigest(responseBytes));
            assert.strictEqual(out.responseDigest, out.responseSha256);
            assert.strictEqual(out.alg, 'ed25519');
            assert.strictEqual(out.kid, kid);
            assert.strictEqual(out.attestation.alg, 'ed25519');
            assert.strictEqual(out.attestation.kid, kid);
            assert(!/PRIVATE KEY|offline-verify-secret/.test(res.stdout + res.stderr), label + ': leaked key material');
        }
    });

    pin('V3 CLI verifies gateway HMAC ring rows, legacy secret rows and Ed25519 rows', () => {
        const hmac = cliVerify(['--response-file', responseFile, '--attestation-file', gatewayHmacFile, '--json'], gatewayHmacEnv);
        assert.strictEqual(hmac.status, 0, 'gateway HMAC ring: ' + hmac.stderr.slice(0, 200));
        const hout = cliJson(hmac, 'gateway HMAC ring');
        assert.strictEqual(hout.ok, true);
        assert.strictEqual(hout.state, 'verified');
        assert.strictEqual(hout.source, 'gateway');
        assert.strictEqual(hout.alg, 'hmac-sha256');
        assert.strictEqual(hout.kid, 'gw-1');
        assert.strictEqual(hout.responseBound, true);

        const legacyKey = cliVerify(['--response-file', responseFile, '--attestation-file', gatewayHmacFile, '--json'], {
            VANT_MODEL_GATEWAY_KEY: GW_SECRET,
            VANT_MODEL_GATEWAY_KID: 'gw-1'
        });
        assert.strictEqual(legacyKey.status, 0, 'gateway legacy key: ' + legacyKey.stderr.slice(0, 200));
        assert.strictEqual(cliJson(legacyKey, 'gateway legacy key').state, 'verified');
        assert(!/offline-verify-secret/.test(legacyKey.stdout + legacyKey.stderr), 'gateway secret leaked');

        const ed = cliVerify(['--response-file', responseFile, '--attestation-file', gatewayEdFile, '--json'], gatewayEdEnv);
        assert.strictEqual(ed.status, 0, 'gateway Ed25519: ' + ed.stderr.slice(0, 200));
        const eout = cliJson(ed, 'gateway Ed25519');
        assert.strictEqual(eout.ok, true);
        assert.strictEqual(eout.alg, 'ed25519');
        assert.strictEqual(eout.kid, 'ed-2');
        assert.strictEqual(eout.source, 'gateway');
        assert.strictEqual(eout.responseSha256, provenance.responseDigest(responseBytes));
    });

    pin('V4 a tampered response file refuses with response-mismatch', () => {
        const out = expectRefusal(
            cliVerify(['--response-file', tamperedFile, '--attestation-file', providerFile, '--json'], providerEnv1),
            'tampered response', 'response-mismatch'
        );
        assert(/does not match/.test(out.detail), 'mismatch detail is unclear: ' + out.detail);
        const gw = expectRefusal(
            cliVerify(['--response-file', tamperedFile, '--attestation-file', gatewayHmacFile, '--json'], gatewayHmacEnv),
            'tampered gateway response', 'response-mismatch'
        );
        assert(/does not match/.test(gw.detail), 'gateway mismatch detail is unclear: ' + gw.detail);
    });

    pin('V5 tampered row, wrong source, wrong kid and wrong pin refuse closed', () => {
        expectRefusal(cliVerify(['--response-file', responseFile, '--attestation-file', tamperedModelFile, '--json'], providerEnv1),
            'tampered model row', 'refused');
        expectRefusal(cliVerify(['--response-file', responseFile, '--attestation-file', tamperedSigFile, '--json'], providerEnv1),
            'tampered signature row', 'refused');
        expectRefusal(cliVerify(['--response-file', responseFile, '--attestation-file', wrongSourceFile, '--json'], providerEnv1),
            'wrong source row', 'refused');
        expectRefusal(cliVerify(['--response-file', responseFile, '--attestation-file', providerFile, '--json'], {
            VANT_MODEL_PROVIDER_PUBLIC_KEYS: providerRing,
            VANT_MODEL_PROVIDER_KID: 'prov-2'
        }), 'pinned provider kid mismatch', 'refused');
        expectRefusal(cliVerify(['--response-file', responseFile, '--attestation-file', providerFile, '--json'], {
            VANT_MODEL_PROVIDER_PUBLIC_KEYS: JSON.stringify({ 'prov-2': publicPem(PROV_KEYS['prov-2']) })
        }), 'unknown provider kid', 'refused');
        expectRefusal(cliVerify(['--response-file', responseFile, '--attestation-file', gatewayHmacFile, '--json'], {
            VANT_MODEL_GATEWAY_KEYS: JSON.stringify({ 'gw-1': GW_SECRET }),
            VANT_MODEL_GATEWAY_KID: 'gw-2'
        }), 'pinned gateway kid mismatch', 'refused');
        expectRefusal(cliVerify(['--response-file', responseFile, '--attestation-file', gatewayHmacFile, '--json'], {
            VANT_MODEL_GATEWAY_KEYS: JSON.stringify({ 'gw-2': GW_SECOND_SECRET })
        }), 'unknown gateway kid', 'refused');
    });

    pin('V6 unknown/missing keys, wrong secret, malformed keyrings and files refuse closed', () => {
        expectRefusal(cliVerify(['--response-file', responseFile, '--attestation-file', providerFile, '--json'], {}),
            'missing provider keys', 'refused');
        expectRefusal(cliVerify(['--response-file', responseFile, '--attestation-file', gatewayHmacFile, '--json'], {}),
            'missing gateway key', 'refused');
        expectRefusal(cliVerify(['--response-file', responseFile, '--attestation-file', gatewayHmacFile, '--json'], {
            VANT_MODEL_GATEWAY_KEY: GW_SECOND_SECRET,
            VANT_MODEL_GATEWAY_KID: 'gw-1'
        }), 'wrong gateway secret', 'refused');
        expectRefusal(cliVerify(['--response-file', responseFile, '--attestation-file', providerFile, '--json'], {
            VANT_MODEL_PROVIDER_PUBLIC_KEYS: '{not-json'
        }), 'malformed provider keyring', 'refused');
        expectRefusal(cliVerify(['--response-file', responseFile, '--attestation-file', gatewayEdFile, '--json'], {
            VANT_MODEL_GATEWAY_PUBLIC_KEYS: '[]'
        }), 'malformed gateway keyring', 'refused');
        expectRefusal(cliVerify(['--response-file', responseFile, '--attestation-file', providerFile, '--json'], Object.assign({}, providerEnv1, {
            VANT_MODEL_GATEWAY_REQUIRED: 'yes'
        })), 'malformed strict policy', 'refused');
        expectRefusal(cliVerify(['--response-file', responseFile, '--attestation-file', badJsonFile, '--json'], providerEnv1),
            'malformed JSON attestation file', 'invalid-attestation-file');
        expectRefusal(cliVerify(['--response-file', responseFile, '--attestation-file', arrayJsonFile, '--json'], providerEnv1),
            'array attestation file', 'invalid-attestation-file');
    });

    pin('V7 unbound legacy rows refuse in response mode, and strict policy verifies bound rows', () => {
        expectRefusal(cliVerify(['--response-file', responseFile, '--attestation-file', legacyUnboundFile, '--json'], Object.assign({}, gatewayHmacEnv, {
            VANT_MODEL_GATEWAY_REQUIRED: '0'
        })), 'unbound legacy opt-out policy', 'unbound');
        expectRefusal(cliVerify(['--response-file', responseFile, '--attestation-file', legacyUnboundFile, '--json'], Object.assign({}, gatewayHmacEnv, {
            VANT_MODEL_GATEWAY_REQUIRED: '1'
        })), 'unbound legacy strict policy', 'refused');

        const strictBound = cliVerify(['--response-file', responseFile, '--attestation-file', gatewayHmacFile, '--json'], Object.assign({}, gatewayHmacEnv, {
            VANT_MODEL_GATEWAY_REQUIRED: '1'
        }));
        assert.strictEqual(strictBound.status, 0, 'strict policy refused a bound row: ' + strictBound.stderr.slice(0, 200));
        assert.strictEqual(cliJson(strictBound, 'strict bound gateway').state, 'verified');

        const strictProvider = cliVerify(['--response-file', responseFile, '--attestation-file', providerFile, '--json'], Object.assign({}, providerEnv1, {
            VANT_MODEL_GATEWAY_REQUIRED: '1'
        }));
        assert.strictEqual(strictProvider.status, 0, 'strict policy refused a bound provider row');
        assert.strictEqual(cliJson(strictProvider, 'strict bound provider').state, 'verified');
    });

    pin('V8 clear exits, text/JSON output, usage errors and no secret leaks', () => {
        const text = cliVerify(['--response-file', responseFile, '--attestation-file', providerFile], providerEnv1);
        assert.strictEqual(text.status, 0, 'text output exited ' + text.status);
        assert(/VERIFIED/.test(text.stdout), 'text output missing VERIFIED: ' + text.stdout.slice(0, 200));
        assert(/provider-offline-vendor/.test(text.stdout), 'text output missing provider');
        assert(/sha256/.test(text.stdout), 'text output missing response digest');
        assert(!/PRIVATE KEY|offline-verify-secret/.test(text.stdout + text.stderr), 'text output leaked key material');

        const badJsonMode = cliVerify(['--response-file', responseFile, '--attestation-file', badJsonFile, '--json'], providerEnv1);
        assert.strictEqual(badJsonMode.status, 1);
        assert.doesNotThrow(() => JSON.parse(badJsonMode.stdout), 'JSON mode refusal was not pure JSON');

        const missingAtt = cliVerify(['--response-file', responseFile, '--json'], providerEnv1);
        assert.strictEqual(missingAtt.status, 2, 'missing --attestation-file should be usage exit 2');
        assert(/both --response-file and --attestation-file/.test(missingAtt.stderr), 'missing companion message unclear: ' + missingAtt.stderr);

        const missingResp = cliVerify(['--attestation-file', providerFile, '--json'], providerEnv1);
        assert.strictEqual(missingResp.status, 2, 'missing --response-file should be usage exit 2');

        const unknown = cliVerify(['--response-file', responseFile, '--attestation-file', providerFile, '--bogus', 'x'], providerEnv1);
        assert.strictEqual(unknown.status, 2, 'unknown flag should be usage exit 2');
        assert(/Unknown option/.test(unknown.stderr), 'unknown option message unclear: ' + unknown.stderr);

        const missingFile = cliVerify(['--response-file', path.join(tmp, 'missing.bin'), '--attestation-file', providerFile, '--json'], providerEnv1);
        assert.strictEqual(missingFile.status, 2, 'missing response file should be usage exit 2');
        assert(/Cannot read --response-file/.test(missingFile.stderr), 'missing response file message unclear: ' + missingFile.stderr);

        const missingRowFile = cliVerify(['--response-file', responseFile, '--attestation-file', path.join(tmp, 'missing.json'), '--json'], providerEnv1);
        assert.strictEqual(missingRowFile.status, 2, 'missing attestation file should be usage exit 2');
        assert(/Cannot read --attestation-file/.test(missingRowFile.stderr), 'missing attestation file message unclear: ' + missingRowFile.stderr);
    });

    pin('V9 declaration-only `vant model verify --json` stays compatible', () => {
        const res = cliVerify(['--json']);
        assert.strictEqual(res.status, 0, 'declared verify exited ' + res.status + ': ' + res.stderr.slice(0, 200));
        const out = cliJson(res, 'declared verify');
        assert.strictEqual(out.ok, true);
        assert.strictEqual(out.state, 'undeclared');
        assert(!Object.prototype.hasOwnProperty.call(out, 'mode'), 'declared verify grew an unrelated mode field');
    });
} catch (e) {
    results.failed++;
    console.log('  \u2717 test harness error: ' + ((e && e.message) || e));
} finally {
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (e) { /* best effort */ }
}

console.log('\n' + results.passed + ' passed, ' + results.failed + ' failed');
process.exit(results.failed ? 1 : 0);
