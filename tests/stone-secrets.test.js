'use strict';

/**
 * A stone is a memory, not a keyring (vant#792 requirement 5).
 *
 * The seal-time scan has two jobs and both are pinned here: refuse a live
 * credential before it is encrypted into a stone, and never refuse prose. The
 * calibration pins matter as much as the refusal: a scanner that cries on a PEM
 * header constant or on `token: your-token-here` trains everyone to pass the
 * override, and an override that is always used is not a gate.
 */

require('./scratch-brain').scratchBrain('rb-stone-secrets');

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const secrets = require('../lib/stone-secrets');
const transform = require('../lib/transform');

const results = [];
function test(name, fn) {
    try {
        fn();
        results.push({ name, ok: true });
    } catch (e) {
        results.push({ name, ok: false, error: e && e.message });
    }
}

const GHP = 'ghp_' + 'A'.repeat(36);
const GHP_PAT = 'github_pat_' + 'B'.repeat(40);

test('P1 a live GitHub token is a refuse-class finding, redacted', () => {
    const found = secrets.scanText('my token: ' + GHP);
    assert.strictEqual(found.length, 1, 'one finding');
    assert.strictEqual(found[0].kind, 'github-token');
    assert.ok(!found[0].sample.includes('A'.repeat(20)), 'the sample must not echo the secret');
});

test('P2 github_pat_ form is caught too', () => {
    assert.strictEqual(secrets.scanText('x ' + GHP_PAT).length, 1);
});

test('P3 a private key BLOCK is a finding, a PEM header CONSTANT is not', () => {
    const block = '-----BEGIN RSA PRIVATE KEY-----\n' + 'MIIEowIBAAKCAQEA'.repeat(5) + '\n';
    assert.strictEqual(secrets.scanText(block).length, 1, 'a block with a base64 body');
    // lib/agent-keys.js holds this string as a constant; it is not a key.
    assert.strictEqual(secrets.scanText("const HEADER = '-----BEGIN PRIVATE KEY-----';").length, 0);
});

test('P4 placeholders and prose about tokens are not leaks', () => {
    for (const line of [
        'set the token to your-github-token-here',
        'api_key: example-key-value-1234567890',
        'the scanner looks for ghp_ prefixed strings',
        'password = "changeme-please-1234"'
    ]) {
        assert.strictEqual(secrets.scanText(line).length, 0, 'false positive on: ' + line);
    }
});

test('P5 the payload walk names the record that carries the credential', () => {
    const payload = {
        brainStorage: { brains: { b: { files: [{ content: 'clean' }, { content: 'x ' + GHP }] } } }
    };
    const scan = secrets.scanPayload(payload);
    assert.strictEqual(scan.count, 1);
    assert.strictEqual(scan.findings[0].path, 'brainStorage.brains.b.files[1].content');
});

test('P6 a cycle in the payload does not hang or crash the scan', () => {
    const a = { content: 'clean' };
    a.self = a;
    const scan = secrets.scanPayload(a);
    assert.strictEqual(scan.count, 0);
});

test('P7 _sealGuard refuses a credential with the typed code', () => {
    const payload = { brainStorage: { brains: { b: { files: [{ content: GHP }] } } } };
    assert.throws(() => transform._sealGuard(payload, {}), (e) => {
        assert.strictEqual(e.code, 'HORCRUX_SECRET_DETECTED');
        assert.ok(/not a keyring/.test(e.message), 'the refusal states the rule');
        return true;
    });
});

test('P8 allowSecrets is the deliberate override, and it says so', () => {
    const payload = { brainStorage: { brains: { b: { files: [{ content: GHP }] } } } };
    const verdict = transform._sealGuard(payload, { allowSecrets: true });
    assert.strictEqual(verdict.allowed, true);
    assert.strictEqual(verdict.overridden, true);
    assert.strictEqual(verdict.count, 1);
});

test('P9 a clean payload passes the guard untouched', () => {
    const payload = { brainStorage: { brains: { b: { files: [{ content: 'a memory' }] } } } };
    const verdict = transform._sealGuard(payload, {});
    assert.strictEqual(verdict.allowed, true);
    assert.strictEqual(verdict.count, 0);
    assert.ok(!verdict.overridden);
});

(async () => {
    // The two end-to-end pins are async: they drive the real toHorcrux path.
    const scratch = require('./scratch-brain').scratchBrain('rb-stone-secrets-e2e');
    const dir = path.join('models', 'private', scratch);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'leak.md'), 'token ' + GHP + '\n');
    const out = '.rb-secret-e2e.json';
    try {
        await transform.toHorcrux(out, { password: 'pw', brains: [scratch], trustedOutputPath: true });
        results.push({ name: 'P10 end-to-end: a brain holding a token cannot be sealed into a stone', ok: false, error: 'the mint did not refuse' });
    } catch (e) {
        const ok = e && e.code === 'HORCRUX_SECRET_DETECTED' && !fs.existsSync(out);
        results.push({
            name: 'P10 end-to-end: a brain holding a token cannot be sealed into a stone',
            ok: Boolean(ok),
            error: ok ? null : 'wrong refusal: ' + (e && e.code)
        });
    }
    try {
        await transform.toHorcrux(out, { password: 'pw', brains: [scratch], allowSecrets: true, trustedOutputPath: true });
        const minted = fs.existsSync(out);
        results.push({ name: 'P11 allowSecrets mints the stone end-to-end', ok: minted, error: minted ? null : 'no stone written' });
    } catch (e) {
        results.push({ name: 'P11 allowSecrets mints the stone end-to-end', ok: false, error: e && e.message });
    }
    for (const f of [out, path.join(dir, 'leak.md')]) {
        try { fs.unlinkSync(f); } catch (_e) { /* already gone */ }
    }

    const failed = results.filter((r) => !r.ok);
    for (const r of results) console.log((r.ok ? '  \u2713 ' : '  \u2717 ') + r.name + (r.ok ? '' : ' \u2014 ' + r.error));
    console.log('\n=== stone secret pins: ' + (results.length - failed.length) + ' passed, ' + failed.length + ' failed ===');
    process.exit(failed.length ? 1 : 0);
})();
