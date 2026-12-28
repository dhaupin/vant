#!/usr/bin/env node
/**
 * Known-gap pin: the audit head MAC gets its own key (T1185-VANT-C0RPB).
 *
 * ADR 0007 named one shared pair left: VANT_TOKEN_SECRET signed bearer tokens
 * AND keyed the audit head / offsite anchor MAC, so a token-secret leak could
 * forge the anchor that detects a ledger cut. The dedicated key is
 * VANT_AUDIT_HEAD_SECRET; legacy installs without it keep the token fallback,
 * reported as shared, and a present but malformed value fails closed.
 *
 *   H1  dedicated key signs and verifies the local head (keySource audit-head)
 *   H2  rotating VANT_TOKEN_SECRET does not invalidate a dedicated-key anchor
 *   H3  the wrong audit key fails closed; no fallback to a matching token key
 *   H4  legacy token-only install still verifies and reports sharedKey:true
 *   H5  malformed/short explicit audit key refuses to write and reads forged
 *   H6  offsite anchor uses the dedicated key; wrong key / edit fails closed
 *   H7  lib/keys reads audit-head from env and refuses shared material
 *   H8  fresh and legacy `vant init` mint a distinct 32-byte audit-head key
 *   H9  doctor fails keyInvalid, warns sharedKey, and accepts dedicated-key ok
 *
 * Run: node tests/known-gap-audit-head-secret.test.js
 */

'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const INIT = path.join(ROOT, 'bin', 'init.js');
const scratchBrain = require('./scratch-brain').scratchBrain('kgaudit' + Date.now().toString(36));
process.env.VANT_BRAIN = scratchBrain;

const audit = require(path.join(ROOT, 'lib', 'audit'));
const anchor = require(path.join(ROOT, 'lib', 'audit-anchor'));
const encrypt = require(path.join(ROOT, 'lib', 'encrypt'));
const keys = require(path.join(ROOT, 'lib', 'keys'));
const doctor = require(path.join(ROOT, 'lib', 'doctor-security'));

const TOKEN_A = 'token-secret-audit-head-test-0123456789';
const TOKEN_B = 'token-secret-audit-head-test-rotated-987654';
const AUDIT_A = 'audit-head-secret-test-0123456789abcdef';
const AUDIT_B = 'audit-head-secret-test-rotated-abcdef0123';

let passed = 0;
let failed = 0;
function pin(name, fn) {
    try {
        fn();
        passed++;
        console.log('  ✓ ' + name);
    } catch (e) {
        failed++;
        console.log('  ✗ ' + name + ': ' + String((e && e.message) || e).split('\n')[0]);
    }
}

function brainDir() { return path.join(ROOT, 'models', 'private', scratchBrain); }
function ledgerPath() { return path.join(brainDir(), '.audit.json'); }
function headPath() { return path.join(brainDir(), '.audit-head.json'); }

function setEnv(name, value) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
}

function reset(opts = {}) {
    try { fs.rmSync(brainDir(), { recursive: true, force: true }); } catch (e) { /* best effort */ }
    fs.mkdirSync(brainDir(), { recursive: true });
    setEnv('VANT_TOKEN_SECRET', opts.token);
    setEnv('VANT_AUDIT_HEAD_SECRET', opts.audit);
    setEnv('VANT_AUDIT_ANCHOR_DIR', opts.anchorDir);
    setEnv('VANT_AUDIT_ANCHOR_SINKS', undefined);
    setEnv('VANT_AUDIT_ANCHOR_MAX_BYTES', undefined);
}

function tmpDir(prefix) {
    return fs.mkdtempSync(path.join(os.tmpdir(), 'vant-kg-audit-' + prefix + '-'));
}
function cleanupDir(dir) {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch (e) { /* best effort */ }
}

function cleanInitEnv(overrides = {}) {
    const env = Object.assign({}, process.env, { VANT_GATE_QUIET: '1' });
    for (const name of [
        'VANT_BRAIN', 'VANT_BRAIN_SOURCE', 'VANT_TOKEN_SECRET', 'VANT_STORAGE_KEY',
        'VANT_AUDIT_HEAD_SECRET', 'VANT_STORAGE_ENCRYPT', 'VANT_AUDIT_ANCHOR_DIR',
        'VANT_AUDIT_ANCHOR_SINKS', 'VANT_LOG_LEVEL'
    ]) delete env[name];
    return Object.assign(env, overrides);
}
function runInit(cwd, env) {
    return spawnSync(process.execPath, [INIT, '--yes'], {
        cwd,
        env,
        encoding: 'utf8',
        timeout: 120000,
        killSignal: 'SIGKILL'
    });
}
function parseEnvFile(cwd) {
    const out = {};
    const text = fs.readFileSync(path.join(cwd, '.env'), 'utf8');
    for (const line of text.split(/\r?\n/)) {
        const m = /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/.exec(line.trim());
        if (m) out[m[1]] = m[2];
    }
    return out;
}

const ORIGINAL = {
    token: process.env.VANT_TOKEN_SECRET,
    audit: process.env.VANT_AUDIT_HEAD_SECRET,
    anchorDir: process.env.VANT_AUDIT_ANCHOR_DIR,
    anchorSinks: process.env.VANT_AUDIT_ANCHOR_SINKS,
    anchorMax: process.env.VANT_AUDIT_ANCHOR_MAX_BYTES
};
const ANCHOR_DIR = tmpDir('offsite');
process.once('exit', () => {
    setEnv('VANT_TOKEN_SECRET', ORIGINAL.token);
    setEnv('VANT_AUDIT_HEAD_SECRET', ORIGINAL.audit);
    setEnv('VANT_AUDIT_ANCHOR_DIR', ORIGINAL.anchorDir);
    setEnv('VANT_AUDIT_ANCHOR_SINKS', ORIGINAL.anchorSinks);
    setEnv('VANT_AUDIT_ANCHOR_MAX_BYTES', ORIGINAL.anchorMax);
    try { fs.rmSync(brainDir(), { recursive: true, force: true }); } catch (e) { /* best effort */ }
    cleanupDir(ANCHOR_DIR);
});

console.log('\n=== audit-head key separation (T1185-VANT-C0RPB) ===\n');

pin('H1 dedicated key signs and verifies the local head', () => {
    reset({ token: TOKEN_A, audit: AUDIT_A });
    audit.log('kg.audit.head', { step: 1 });
    audit.log('kg.audit.head', { step: 2 });
    const h = audit.readHead();
    assert(h && h.present === true, 'no head written: ' + JSON.stringify(h));
    assert.strictEqual(h.seq, 2, 'head seq: ' + h.seq);
    assert.strictEqual(h.verified, true, 'dedicated-key head did not verify: ' + JSON.stringify(h));
    assert.strictEqual(h.keySource, 'audit-head');
    assert.strictEqual(h.sharedKey, false);
    assert.strictEqual(audit.verify().valid, true, 'trail did not verify');
});

pin('H2 rotating the token secret does not break a dedicated-key anchor', () => {
    reset({ token: TOKEN_A, audit: AUDIT_A });
    audit.log('kg.audit.rotate', { i: 1 });
    assert.strictEqual(audit.readHead().verified, true, 'precondition: not signed');
    process.env.VANT_TOKEN_SECRET = TOKEN_B;
    const h = audit.readHead();
    assert.strictEqual(h.verified, true, 'token rotation invalidated the dedicated-key anchor: ' + JSON.stringify(h));
    assert.strictEqual(h.keySource, 'audit-head');
    assert.strictEqual(audit.verify().valid, true, 'trail stopped verifying after token rotation');
});

pin('H3 a wrong audit key fails closed and does not fall back to the matching token key', () => {
    reset({ token: TOKEN_A, audit: AUDIT_A });
    audit.log('kg.audit.wrongkey', { i: 1 });
    // Make the token secret equal to the audit key so a naive fallback would verify.
    process.env.VANT_TOKEN_SECRET = AUDIT_A;
    process.env.VANT_AUDIT_HEAD_SECRET = AUDIT_B;
    const h = audit.readHead();
    assert.strictEqual(h.verified, false, 'anchor verified with the wrong audit key: ' + JSON.stringify(h));
    assert.strictEqual(audit.verify().anchorForged, true, 'verify did not name the forged anchor');
});

pin('H4 legacy token-only install still verifies and reports the shared fallback', () => {
    reset({ token: TOKEN_A, audit: undefined });
    audit.log('kg.audit.legacy', { i: 1 });
    audit.log('kg.audit.legacy', { i: 2 });
    const h = audit.readHead();
    assert.strictEqual(h.verified, true, 'legacy token-only anchor did not verify: ' + JSON.stringify(h));
    assert.strictEqual(h.keySource, 'token');
    assert.strictEqual(h.sharedKey, true);
    assert.strictEqual(audit.verify().valid, true);
    // Control: a different token secret does not verify a legacy anchor.
    process.env.VANT_TOKEN_SECRET = TOKEN_B;
    assert.strictEqual(audit.readHead().verified, false, 'legacy anchor verified under a different token secret');
});

pin('H5 malformed or short explicit audit key refuses to write and reads forged', () => {
    reset({ token: TOKEN_A, audit: AUDIT_A });
    audit.log('kg.audit.good', { i: 1 });
    assert.strictEqual(audit.readHead().verified, true, 'precondition: good anchor did not verify');
    const goodRaw = fs.readFileSync(headPath(), 'utf8');

    // Read side: a malformed explicit key fails closed, never falls back.
    process.env.VANT_AUDIT_HEAD_SECRET = 'too-short';
    const h = audit.readHead();
    assert.strictEqual(h.verified, false, 'short audit key read as verified');
    assert.strictEqual(h.keyInvalid, true, 'short audit key not reported invalid: ' + JSON.stringify(h));
    assert.ok(/at least 16 characters/.test(h.keyError || ''), 'keyError did not state the floor: ' + h.keyError);
    assert.ok(!JSON.stringify(h).includes('too-short'), 'readHead echoed the malformed key');
    const v = audit.verify();
    assert.strictEqual(v.valid, false, 'verify passed with a malformed explicit audit key');
    assert.strictEqual(v.anchorForged, true);

    // Write side: refuse BEFORE the ledger moves, unlike a silent fallback.
    reset({ token: TOKEN_A, audit: 'too-short' });
    let code = null;
    try { audit.log('kg.audit.refused', { i: 1 }); } catch (e) { code = e && e.code; }
    assert.strictEqual(code, 'ENCRYPT_KEY_INVALID', 'malformed audit key did not fail closed: ' + code);
    assert.strictEqual(fs.existsSync(ledgerPath()), false, 'ledger was written despite the refused anchor key');
    assert.strictEqual(fs.existsSync(headPath()), false, 'anchor was written despite the refused anchor key');

    // Empty explicit value is also malformed.
    process.env.VANT_AUDIT_HEAD_SECRET = '';
    assert.strictEqual(keys.resolveAuditHeadSecret(process.env).invalid, true, 'empty audit key was not invalid');
    assert.strictEqual(keys.resolveAuditHeadSecret({ VANT_TOKEN_SECRET: TOKEN_A, VANT_AUDIT_HEAD_SECRET: '' }).secret, null,
        'empty audit key silently fell back to the token secret');
    assert.ok(goodRaw.length > 0);
});

pin('H6 offsite anchor uses the dedicated key; token rotation keeps it valid; an edit fails', () => {
    cleanupDir(ANCHOR_DIR);
    fs.mkdirSync(ANCHOR_DIR, { recursive: true });
    reset({ token: TOKEN_A, audit: AUDIT_A, anchorDir: ANCHOR_DIR });
    audit.log('kg.audit.offsite', { i: 1 });
    audit.log('kg.audit.offsite', { i: 2 });
    const file = path.join(ANCHOR_DIR, 'audit-anchor.jsonl');
    const lines = fs.readFileSync(file, 'utf8').trim().split('\n');
    assert.strictEqual(lines.length, 2, 'expected two offsite records, got ' + lines.length);
    const rec = JSON.parse(lines[lines.length - 1]);
    const payload = { version: rec.version, seq: rec.seq, hash: rec.hash, count: rec.count, at: rec.at };
    const body = JSON.stringify(payload);
    assert.strictEqual(encrypt.hmacVerify(body, AUDIT_A, rec.mac), true, 'offsite record is not MACed by the audit-head key');
    assert.strictEqual(encrypt.hmacVerify(body, TOKEN_A, rec.mac), false, 'offsite record still verifies with the token secret');

    process.env.VANT_TOKEN_SECRET = TOKEN_B;
    assert.strictEqual(anchor.latest().verified, true, 'token rotation invalidated the offsite anchor');
    assert.strictEqual(anchor.latest().sharedKey, false);
    assert.strictEqual(audit.verify().valid, true, 'trail with offsite anchor did not verify');

    // Half a valid prefix: edit the hash field without the key.
    rec.hash = '0'.repeat(64);
    lines[lines.length - 1] = JSON.stringify(rec);
    fs.writeFileSync(file, lines.join('\n') + '\n');
    assert.strictEqual(anchor.latest().verified, false, 'edited offsite record still verified');
    assert.strictEqual(audit.verify().offsiteForged, true, 'verify did not flag the edited offsite record');

    // Malformed explicit key refuses publication and leaves the sink untouched.
    const before = fs.readFileSync(file, 'utf8');
    process.env.VANT_AUDIT_HEAD_SECRET = 'short';
    let code = null;
    try { anchor.publish({ seq: 3, hash: 'x', count: 3, at: new Date().toISOString() }, { brainPath: brainDir() }); }
    catch (e) { code = e && e.code; }
    assert.strictEqual(code, 'ENCRYPT_KEY_INVALID', 'malformed audit key did not refuse publish: ' + code);
    assert.strictEqual(fs.readFileSync(file, 'utf8'), before, 'publish changed the offsite file with a malformed key');

    // Legacy fallback offsite record verifies with its token secret and is labelled shared.
    cleanupDir(ANCHOR_DIR);
    fs.mkdirSync(ANCHOR_DIR, { recursive: true });
    reset({ token: TOKEN_A, audit: undefined, anchorDir: ANCHOR_DIR });
    audit.log('kg.audit.offsite.legacy', { i: 1 });
    const legacyHead = anchor.latest();
    assert.strictEqual(legacyHead.verified, true, 'legacy offsite anchor did not verify: ' + JSON.stringify(legacyHead));
    assert.strictEqual(legacyHead.keySource, 'token');
    assert.strictEqual(legacyHead.sharedKey, true);
});

pin('H7 lib/keys reads audit-head from env and refuses shared material', () => {
    const distinct = keys.fromEnv({ VANT_TOKEN_SECRET: TOKEN_A, VANT_STORAGE_KEY: 'storage-secret-0123456789abcdef', VANT_AUDIT_HEAD_SECRET: AUDIT_A });
    assert.strictEqual(distinct.length, 3, 'fromEnv did not read all three env keys: ' + distinct.length);
    assert.deepStrictEqual(distinct.map((r) => r.purpose).sort(), ['audit-head', 'storage', 'token']);
    assert.strictEqual(keys.assertSeparated(distinct).ok, true, 'distinct keys were refused');

    const tokenAudit = keys.fromEnv({ VANT_TOKEN_SECRET: TOKEN_A, VANT_AUDIT_HEAD_SECRET: TOKEN_A });
    const verdict = keys.audit(tokenAudit);
    assert.strictEqual(verdict.ok, false, 'token = audit-head was allowed');
    assert.ok(verdict.collisions.some((c) => c.purposes.includes('token') && c.purposes.includes('audit-head')),
        'collision did not name token and audit-head: ' + JSON.stringify(verdict.collisions));
    assert.throws(() => keys.assertSeparated(tokenAudit), (e) => e.code === 'ENCRYPT_KEY_INVALID'
        && /audit-head/.test(e.message) && !e.message.includes(TOKEN_A) && !JSON.stringify(e.details || {}).includes(TOKEN_A),
        'shared token/audit-head key was not refused typed without leaking material');

    const storageAudit = keys.fromEnv({ VANT_STORAGE_KEY: 'x'.repeat(32), VANT_AUDIT_HEAD_SECRET: 'x'.repeat(32) });
    assert.strictEqual(keys.audit(storageAudit).ok, false, 'storage = audit-head was allowed');

    assert.strictEqual(keys.resolveAuditHeadSecret({ VANT_TOKEN_SECRET: TOKEN_A }).secret, TOKEN_A);
    assert.strictEqual(keys.resolveAuditHeadSecret({ VANT_TOKEN_SECRET: TOKEN_A }).shared, true);
    const dedicated = keys.resolveAuditHeadSecret({ VANT_TOKEN_SECRET: TOKEN_A, VANT_AUDIT_HEAD_SECRET: AUDIT_A });
    assert.strictEqual(dedicated.secret, AUDIT_A);
    assert.strictEqual(dedicated.source, 'audit-head');
    assert.strictEqual(dedicated.shared, false);
    assert.strictEqual(dedicated.invalid, false);
    const bad = keys.resolveAuditHeadSecret({ VANT_TOKEN_SECRET: TOKEN_A, VANT_AUDIT_HEAD_SECRET: 'short' });
    assert.strictEqual(bad.secret, null, 'short explicit audit key returned a secret');
    assert.strictEqual(bad.invalid, true);
    assert.strictEqual(bad.shared, false, 'short explicit audit key was labelled a shared fallback');
    assert.ok(!JSON.stringify(bad).includes('short'), 'resolution result echoed the malformed key');
});

pin('H8 fresh and legacy init mint a distinct 32-byte audit-head key idempotently', () => {
    // Fresh install.
    const fresh = tmpDir('fresh');
    try {
        const first = runInit(fresh, cleanInitEnv());
        assert.strictEqual(first.status, 0, 'fresh init exited ' + first.status + ': ' + String(first.stdout || '').slice(-400));
        const env = parseEnvFile(fresh);
        for (const name of ['VANT_TOKEN_SECRET', 'VANT_STORAGE_KEY', 'VANT_AUDIT_HEAD_SECRET']) {
            assert.ok(/^[0-9a-f]{64}$/.test(env[name] || ''), name + ' missing or not 32-byte hex');
        }
        const distinct = new Set([env.VANT_TOKEN_SECRET, env.VANT_STORAGE_KEY, env.VANT_AUDIT_HEAD_SECRET]);
        assert.strictEqual(distinct.size, 3, 'init minted a repeated key value');
        assert.strictEqual(fs.statSync(path.join(fresh, '.env')).mode & 0o777, 0o600, '.env mode is not 0600');
        assert.ok(/VANT_AUDIT_HEAD_SECRET minted/.test(first.stdout || ''), 'summary did not say the audit-head key was minted');
        for (const value of distinct) {
            assert.ok(!String(first.stdout || '').includes(value), 'init stdout leaked a minted key');
        }
        const again = runInit(fresh, cleanInitEnv());
        assert.strictEqual(again.status, 0, 'fresh rerun exited ' + again.status + ': ' + String(again.stdout || '').slice(-400));
        const after = parseEnvFile(fresh);
        assert.strictEqual(after.VANT_AUDIT_HEAD_SECRET, env.VANT_AUDIT_HEAD_SECRET, 'rerun rotated the audit-head key');
        assert.ok(/VANT_AUDIT_HEAD_SECRET already in \.env/.test(again.stdout || ''), 'rerun did not say the audit-head key was kept');
    } finally { cleanupDir(fresh); }

    // Legacy install: existing plaintext brain + .env with token/storage but no audit-head line.
    const legacy = tmpDir('legacy');
    try {
        fs.mkdirSync(path.join(legacy, 'models', 'private', 'vant'), { recursive: true });
        fs.writeFileSync(path.join(legacy, 'models', 'private', 'vant', 'identity.md'), 'NAME: legacy\n');
        fs.writeFileSync(path.join(legacy, '.env'),
            'VANT_TOKEN_SECRET=' + 'a'.repeat(64) + '\n' +
            'VANT_STORAGE_KEY=' + 'b'.repeat(64) + '\n', { mode: 0o600 });
        const r = runInit(legacy, cleanInitEnv());
        assert.strictEqual(r.status, 0, 'legacy init exited ' + r.status + ': ' + String(r.stdout || '').slice(-500));
        const env = parseEnvFile(legacy);
        assert.strictEqual(env.VANT_TOKEN_SECRET, 'a'.repeat(64), 'legacy init rotated the token key');
        assert.strictEqual(env.VANT_STORAGE_KEY, 'b'.repeat(64), 'legacy init rotated the storage key');
        assert.ok(/^[0-9a-f]{64}$/.test(env.VANT_AUDIT_HEAD_SECRET || ''), 'legacy init did not mint the audit-head key');
        assert.notStrictEqual(env.VANT_AUDIT_HEAD_SECRET, env.VANT_TOKEN_SECRET, 'legacy audit-head key equals token key');
        assert.notStrictEqual(env.VANT_AUDIT_HEAD_SECRET, env.VANT_STORAGE_KEY, 'legacy audit-head key equals storage key');
        assert.ok(!Object.prototype.hasOwnProperty.call(env, 'VANT_STORAGE_ENCRYPT'),
            'legacy init wrote VANT_STORAGE_ENCRYPT for an existing plaintext tree');
    } finally { cleanupDir(legacy); }
});

pin('H9 doctor fails invalid key, warns on the legacy shared fallback, and accepts the dedicated key', () => {
    const row = (anchorFacts) => doctor.evaluate({ anchor: anchorFacts }).find((r) => r.id === 'audit-anchor');
    const dedicated = row({ present: true, seq: 9, verified: true, keySource: 'audit-head', sharedKey: false });
    assert.strictEqual(dedicated.status, 'ok', 'dedicated-key anchor not ok: ' + JSON.stringify(dedicated));
    assert.ok(/dedicated audit-head key/.test(dedicated.detail), 'ok row did not name the dedicated key: ' + dedicated.detail);
    const shared = row({ present: true, seq: 9, verified: true, keySource: 'token', sharedKey: true });
    assert.strictEqual(shared.status, 'warn', 'legacy shared fallback did not warn: ' + JSON.stringify(shared));
    assert.ok(/VANT_AUDIT_HEAD_SECRET/.test(shared.remedy), 'shared warning remedy did not name the new key: ' + shared.remedy);
    const invalid = row({ present: true, seq: 9, verified: false, keySource: 'audit-head', keyInvalid: true, keyError: 'VANT_AUDIT_HEAD_SECRET must be a non-empty string of at least 16 characters' });
    assert.strictEqual(invalid.status, 'fail', 'invalid audit key did not fail: ' + JSON.stringify(invalid));
    assert.ok(/VANT_AUDIT_HEAD_SECRET is invalid/.test(invalid.detail), 'invalid detail: ' + invalid.detail);
    const control = row({ present: true, seq: 9, verified: true });
    assert.strictEqual(control.status, 'ok', 'fixture without key metadata changed from ok: ' + JSON.stringify(control));
});

console.log('\n' + passed + ' passed, ' + failed + ' failed\n');
process.exit(failed ? 1 : 0);
