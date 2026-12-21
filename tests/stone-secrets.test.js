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
// (vant#830) async bodies are deferred and drained in order (a sync runner
// drops the rejection and reports SUCCESS)
const _queue = [];
async function _drain() {
    for (const [name, fn] of _queue) {
        try { await fn(); results.push({ name, ok: true }); }
        catch (e) { results.push({ name, ok: false, error: e && e.message }); }
    }
}
function test(name, fn) {
    if (fn && fn.constructor && fn.constructor.name === 'AsyncFunction') { _queue.push([name, fn]); return; }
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

test('P12 a placeholder word elsewhere on the line does not blind the scan', () => {
    // The exemption used to test the WHOLE line, so one sample URL in a comment
    // hid every secret beside it. It applies to the matched text now.
    const GHP = 'ghp_' + 'A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8';
    const blinded = [
        'const url = "https://api.example.com"; const token = "' + GHP + '";',
        '# your token goes here: ' + GHP,
        'see https://docs.example.org for the shape: ' + GHP,
        'dummy fixture, real token: ' + GHP
    ];
    for (const line of blinded) {
        assert.strictEqual(secrets.scanText(line).length, 1, 'blinded by a placeholder word: ' + line.slice(0, 40));
    }
    // and the exemption still works where it belongs: inside the value itself
    assert.strictEqual(secrets.scanText('token: your-token-here-0000000000').length, 0);
    assert.strictEqual(secrets.scanText('api_key = "example-key-value-1234567890"').length, 0);
});

test('P13 a one-line document is scanned for a PEM body too', () => {
    // The body window used to be "the next two LINES", so a single-line JSON
    // document (a brain file sealed as one line) hid an embedded key block.
    const oneLine = JSON.stringify({ content: '-----BEGIN RSA PRIVATE KEY-----' + 'MIIEowIBAAKCAQEA'.repeat(5) + '-----END RSA PRIVATE KEY-----' });
    assert.strictEqual(secrets.scanText(oneLine).length, 1);
});

test('P14 a scan that could not finish says so', () => {
    // Depth was capped at 24 and the skip was silent: a credential nested past
    // the bound was invisible to a scan that reported "clean".
    let deep = { content: 'x ' + 'ghp_' + 'A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8' };
    for (let i = 0; i < 70; i++) deep = { nest: deep };
    const scan = secrets.scanPayload(deep);
    assert.strictEqual(scan.truncated, true, 'truncation must be reported');
    assert.ok(scan.skippedDeep > 0);
});

test('P15 the seal guard refuses a payload the scan could not read', () => {
    const transform = require('../lib/transform');
    let deep = { content: 'clean' };
    for (let i = 0; i < 70; i++) deep = { nest: deep };
    assert.throws(() => transform._sealGuard(deep), (e) => e.code === 'HORCRUX_SCAN_INCOMPLETE', 'a truncated scan is not a clean scan');
    // the deliberate override still works
    const forced = transform._sealGuard(deep, { allowSecrets: true });
    assert.strictEqual(forced.allowed, true);
});

test('P16 a PEM block with ESCAPED newlines is still a key (one physical line)', () => {
    // An agent-keys.json stores the block as a JSON string: the base64 body
    // follows a literal backslash-n on the SAME line. The old body window
    // looked at the next two LINES, found nothing, and let a real private key
    // ride the stone.
    const line = JSON.stringify({ privateKey: '-----BEGIN PRIVATE KEY-----\nMC4CAQAwBQYDK2VwBCIEIFU7m908sDf0Mt/IN541O5ROWl8SxUBGx5NBalV1cSGl\n-----END PRIVATE KEY-----\n' });
    const found = secrets.scanText(line);
    assert.strictEqual(found.length, 1, 'one finding: ' + JSON.stringify(found));
    assert.strictEqual(found[0].kind, 'private-key-block');
});

test('P17 the private lanes declare the override, so a backup is still a backup', () => {
    // The scan got honest, so a full capture of a real install (which holds
    // agent keys) now refuses by default. A backup, a snapshot and an export
    // bundle ARE the install and land in private sinks: each names the
    // override rather than silently dropping the keys.
    const fs = require('fs');
    const path = require('path');
    const ROOT = path.resolve(__dirname, '..');
    const lanes = [
        ['lib/backup.js', /allowSecrets: true/g, 2],
        ['lib/export-bundle.js', /allowSecrets: true/g, 1],
        ['bin/snapshot.js', /allowSecrets: true/g, 1]
    ];
    for (const [rel, re, want] of lanes) {
        const src = fs.readFileSync(path.join(ROOT, rel), 'utf8');
        const hits = (src.match(re) || []).length;
        assert.strictEqual(hits, want, rel + ' must declare allowSecrets on every mint (' + hits + '/' + want + ')');
    }
});

test('P18 the no-path branch honours the override in BOTH call forms', async () => {
    // `toHorcrux(undefined, { allowSecrets: true })` meant the no-path branch
    // with opts, and `outputPath || {}` threw those opts away: the scan ran
    // without the override the caller declared.
    const a = await transform.toHorcrux({ allowSecrets: true });
    assert.strictEqual(typeof a, 'string', 'options-as-first-arg');
    const b = await transform.toHorcrux(undefined, { allowSecrets: true });
    assert.strictEqual(typeof b, 'string', '(undefined, opts)');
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

    await _drain();
    const failed = results.filter((r) => !r.ok);
    for (const r of results) console.log((r.ok ? '  \u2713 ' : '  \u2717 ') + r.name + (r.ok ? '' : ' \u2014 ' + r.error));
    console.log('\n=== stone secret pins: ' + (results.length - failed.length) + ' passed, ' + failed.length + ' failed ===');
    process.exit(failed.length ? 1 : 0);
})();
