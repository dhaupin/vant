#!/usr/bin/env node
/**
 * Known-gaps pin: the required-key boot posture (T1177-VANT-97TZ6).
 *
 * The known-gaps row "Encryption at rest is opt-in" names a required key at
 * boot as the closure. Requiring encryption for every stock install is a
 * breaking product decision, so this suite pins the opt-in strict half:
 * VANT_STORAGE_ENCRYPT=required enables encryption AND refuses boot/start/init
 * with STORAGE_ENCRYPT_KEY_REQUIRED when VANT_STORAGE_KEY is missing or empty,
 * before any state can be written. VANT_STORAGE_ENCRYPT=1 keeps its legacy
 * lazy posture and the default stays plaintext.
 *
 *   R1  mode parsing: required/1/true/off/unset, invalid fails closed
 *   R2  boot-door helper: required missing/empty key throws typed; '1' is lazy
 *   R3  stores under required: key seals; missing key refuses read/write typed
 *   R4  boot.init() under required missing key rejects typed and writes nothing
 *   R5  vant.init() under required missing key rejects typed and writes nothing
 *   R6  boot.init() under required with a key still boots
 *   R7  `vant start` under required missing/empty key exits 1 and writes nothing
 *   R8  `vant start` under required with a key seeds sealed files and exits 0
 *   R9  doctor collect/evaluate reports required missing key as a fail
 *   R10 invalid posture value fails closed with CONFIG_INVALID
 *
 * Run: node tests/known-gap-encryption-required.test.js
 */

'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const KEY = 'known-gap-encryption-required-key';
const CODE = 'STORAGE_ENCRYPT_KEY_REQUIRED';
const SHARED = path.join(ROOT, 'lib', 'storage', 'shared.js');
const BOOT = path.join(ROOT, 'lib', 'boot.js');
const VANT = path.join(ROOT, 'lib', 'vant.js');
const DOCTOR = path.join(ROOT, 'lib', 'doctor-security.js');
const START = path.join(ROOT, 'bin', 'start.js');

const results = { passed: 0, failed: 0 };
function pin(name, fn) {
    try {
        fn();
        results.passed++;
        console.log('  \u2713 ' + name);
    } catch (e) {
        results.failed++;
        console.log('  \u2717 ' + name + ': ' + String((e && e.message) || e).split('\n')[0]);
    }
}
async function pinAsync(name, fn) {
    try {
        await fn();
        results.passed++;
        console.log('  \u2713 ' + name);
    } catch (e) {
        results.failed++;
        console.log('  \u2717 ' + name + ': ' + String((e && e.message) || e).split('\n')[0]);
    }
}

function tmpDir(prefix) {
    return fs.mkdtempSync(path.join(os.tmpdir(), 'vant-enc-req-' + prefix + '-'));
}
function cleanup(dir) {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch (e) { /* best effort */ }
}
function filesUnder(dir) {
    if (!fs.existsSync(dir)) return [];
    return fs.readdirSync(dir, { recursive: true })
        .map(String)
        .filter((f) => !f.endsWith('.log') && !f.startsWith('out.'))
        .filter((f) => fs.statSync(path.join(dir, f)).isFile());
}
function childEnv(overrides = {}) {
    const env = Object.assign({}, process.env, {
        VANT_BRAIN: '',
        VANT_GATE_QUIET: '1'
    });
    delete env.VANT_STORAGE_ENCRYPT;
    delete env.VANT_STORAGE_KEY;
    Object.assign(env, overrides);
    return env;
}
function runNode(cwd, script, envOverrides = {}) {
    const r = spawnSync(process.execPath, ['-e', script], {
        cwd,
        encoding: 'utf8',
        timeout: 60000,
        killSignal: 'SIGKILL',
        env: childEnv(envOverrides)
    });
    const out = String(r.stdout || '');
    const err = String(r.stderr || '');
    assert.strictEqual(r.signal, null, 'child killed by ' + r.signal + ': ' + err.slice(0, 300));
    assert.strictEqual(r.status, 0, 'child exited ' + r.status + ': ' + (err + out).slice(0, 700));
    const line = out.split('\n').find((l) => l.startsWith('RESULT '));
    assert.ok(line, 'child printed no RESULT line: ' + (out + err).slice(0, 500));
    return JSON.parse(line.slice('RESULT '.length));
}
function runStart(envOverrides = {}) {
    const cwd = tmpDir('start');
    const stubDir = tmpDir('stub');
    const healthStub = path.join(stubDir, 'health.js');
    const syncStub = path.join(stubDir, 'sync.js');
    fs.writeFileSync(healthStub, 'process.exit(0);\n');
    fs.writeFileSync(syncStub, 'process.exit(0);\n');
    const env = childEnv(Object.assign({
        VANT_START_HEALTH_BIN: healthStub,
        VANT_START_SYNC_BIN: syncStub
    }, envOverrides));
    const r = spawnSync(process.execPath, [START, '--no-migrate', '--seed-starter', '--brain-name', 'encseed'], {
        cwd,
        encoding: 'utf8',
        timeout: 60000,
        killSignal: 'SIGKILL',
        env
    });
    const out = String(r.stdout || '') + String(r.stderr || '');
    cleanup(stubDir);
    return { cwd, status: r.status, signal: r.signal, out };
}

(async () => {
    console.log('\n=== known-gap encryption required posture (T1177-VANT-97TZ6) ===\n');

    pin('R1 mode parsing: required/1/true/off/unset, invalid fails closed', () => {
        delete process.env.VANT_STORAGE_ENCRYPT;
        const shared = require(SHARED);
        assert.deepStrictEqual(shared.storageEncryptMode(), { enabled: false, required: false, invalid: false, value: '' });
        assert.strictEqual(shared.storageEncryptMode('0').enabled, false);
        assert.strictEqual(shared.storageEncryptMode('false').enabled, false);
        assert.strictEqual(shared.storageEncryptMode('1').required, false);
        assert.strictEqual(shared.storageEncryptMode('1').enabled, true);
        assert.strictEqual(shared.storageEncryptMode('true').enabled, true);
        assert.strictEqual(shared.storageEncryptMode('required').required, true);
        assert.strictEqual(shared.storageEncryptMode(' REQUIRED ').required, true);
        const bad = shared.storageEncryptMode('yes');
        assert.strictEqual(bad.enabled, true, 'malformed value must fail closed as encryption on');
        assert.strictEqual(bad.required, true, 'malformed value must fail closed as required');
        assert.strictEqual(bad.invalid, true);
        assert.throws(() => shared.assertStorageEncryptConfig('yes'),
            (e) => e.code === 'CONFIG_INVALID' && /VANT_STORAGE_ENCRYPT/.test(e.message),
            'malformed posture did not refuse with CONFIG_INVALID');
    });

    await pinAsync('R2 boot-door helper: required missing/empty key throws typed; 1 stays lazy', async () => {
        const shared = require(SHARED);
        for (const raw of [undefined, '', '   ']) {
            if (raw === undefined) delete process.env.VANT_STORAGE_KEY;
            else process.env.VANT_STORAGE_KEY = raw;
            assert.throws(() => shared.assertStorageEncryptionReady({ raw: 'required' }),
                (e) => e.code === CODE && /VANT_STORAGE_KEY/.test(e.message),
                'required with missing/empty key did not throw ' + CODE + ' for ' + JSON.stringify(raw));
        }
        process.env.VANT_STORAGE_KEY = KEY;
        const ok = shared.assertStorageEncryptionReady({ raw: 'required' });
        assert.strictEqual(ok.enabled, true);
        assert.strictEqual(ok.required, true);
        assert.strictEqual(ok.key, KEY);
        delete process.env.VANT_STORAGE_KEY;
        const lazy = shared.assertStorageEncryptionReady({ raw: '1' });
        assert.strictEqual(lazy.enabled, true, "'1' should still be enabled");
        assert.strictEqual(lazy.required, false);
        assert.strictEqual(lazy.key, null, "boot helper must not turn '1' missing key into a hard boot failure");
        assert.throws(() => shared.brainEncryptionConfig({ raw: '1' }),
            (e) => e.code === CODE,
            "brainEncryptionConfig('1') missing key changed");
        delete process.env.VANT_STORAGE_ENCRYPT;
    });

    pin('R3 stores under required: key seals; missing key refuses read/write typed', () => {
        const Storage = require(path.join(ROOT, 'lib', 'storage.js'));
        const root = tmpDir('stores');
        const models = path.join(root, 'models');
        fs.mkdirSync(path.join(models, 'private', 'vant'), { recursive: true });
        fs.writeFileSync(path.join(models, 'private', 'vant', 'identity.md'), 'plaintext identity\n');
        try {
            process.env.VANT_STORAGE_ENCRYPT = 'required';
            delete process.env.VANT_STORAGE_KEY;
            const missingFile = new Storage.FileStorage({ basePath: models });
            assert.throws(() => missingFile.read('private/vant/identity.md'),
                (e) => e.code === CODE, 'required FileStorage read without key did not refuse');
            assert.throws(() => missingFile.write('private/vant/new.md', 'x'),
                (e) => e.code === CODE, 'required FileStorage write without key did not refuse');
            assert.ok(!fs.existsSync(path.join(models, 'private', 'vant', 'new.md')),
                'required write without key left a file behind');
            assert.throws(() => new Storage.BrainStorage({ basePath: path.join(models, 'private', 'vant') }),
                (e) => e.code === CODE, 'required BrainStorage construction without key did not refuse');

            process.env.VANT_STORAGE_KEY = KEY;
            const sealed = new Storage.FileStorage({ basePath: models });
            assert.strictEqual(sealed.write('private/vant/sealed.md', 'sealed body\n'), true);
            assert.ok(fs.readFileSync(path.join(models, 'private', 'vant', 'sealed.md'), 'utf8')
                .startsWith('vant-enc:v1:'), 'required write was not sealed');
            assert.strictEqual(sealed.read('private/vant/sealed.md'), 'sealed body\n');
            const brainStore = new Storage.BrainStorage({ basePath: path.join(models, 'private', 'vant') });
            assert.strictEqual(brainStore.write('identity', 'identity.md', 'sealed brain\n'), true);
            assert.strictEqual(brainStore.get('identity', 'identity.md'), 'sealed brain\n');
        } finally {
            delete process.env.VANT_STORAGE_ENCRYPT;
            delete process.env.VANT_STORAGE_KEY;
            cleanup(root);
        }
    });

    await pinAsync('R4 boot.init() under required missing key rejects typed and writes nothing', async () => {
        const cwd = tmpDir('boot');
        try {
            const out = runNode(cwd, `
                const boot = require(${JSON.stringify(BOOT)});
                boot.init({ taskId: 'req-boot', scopes: ['read'] })
                    .then(() => { process.stdout.write('RESULT ' + JSON.stringify({ ok: true }) + '\\n'); })
                    .catch((e) => { process.stdout.write('RESULT ' + JSON.stringify({ ok: false, code: e.code, message: e.message }) + '\\n'); });
            `, { VANT_STORAGE_ENCRYPT: 'required' });
            assert.strictEqual(out.ok, false, 'boot.init() accepted required with no key');
            assert.strictEqual(out.code, CODE, 'boot.init refusal code: ' + JSON.stringify(out));
            assert.ok(/VANT_STORAGE_KEY/.test(out.message), 'refusal did not name VANT_STORAGE_KEY: ' + out.message);
            assert.deepStrictEqual(filesUnder(cwd), [], 'boot.init wrote state before refusing: ' + filesUnder(cwd).join(', '));
        } finally { cleanup(cwd); }
    });

    await pinAsync('R5 vant.init() under required missing key rejects typed and writes nothing', async () => {
        const cwd = tmpDir('vant');
        try {
            const out = runNode(cwd, `
                const vant = require(${JSON.stringify(VANT)});
                vant.init({ name: 'X', id: 'req-vant' })
                    .then(() => { process.stdout.write('RESULT ' + JSON.stringify({ ok: true }) + '\\n'); })
                    .catch((e) => { process.stdout.write('RESULT ' + JSON.stringify({ ok: false, code: e.code, message: e.message }) + '\\n'); });
            `, { VANT_STORAGE_ENCRYPT: 'required' });
            assert.strictEqual(out.ok, false, 'vant.init() accepted required with no key');
            assert.strictEqual(out.code, CODE, 'vant.init refusal code: ' + JSON.stringify(out));
            assert.ok(/VANT_STORAGE_KEY/.test(out.message), 'refusal did not name VANT_STORAGE_KEY: ' + out.message);
            assert.deepStrictEqual(filesUnder(cwd), [], 'vant.init wrote state before refusing: ' + filesUnder(cwd).join(', '));
        } finally { cleanup(cwd); }
    });

    await pinAsync('R6 boot.init() under required with a key still boots', async () => {
        const cwd = tmpDir('bootok');
        try {
            const out = runNode(cwd, `
                const boot = require(${JSON.stringify(BOOT)});
                boot.init({ taskId: 'req-boot-ok', scopes: ['read'] })
                    .then(() => { process.stdout.write('RESULT ' + JSON.stringify({ ok: true }) + '\\n'); })
                    .catch((e) => { process.stdout.write('RESULT ' + JSON.stringify({ ok: false, code: e.code, message: e.message }) + '\\n'); });
            `, { VANT_STORAGE_ENCRYPT: 'required', VANT_STORAGE_KEY: KEY });
            assert.strictEqual(out.ok, true, 'boot.init() failed with required + key: ' + JSON.stringify(out));
        } finally { cleanup(cwd); }
    });

    pin('R7 vant start under required missing/empty key exits 1 and writes nothing', () => {
        for (const extra of [{}, { VANT_STORAGE_KEY: '' }, { VANT_STORAGE_KEY: '   ' }]) {
            const r = runStart(Object.assign({ VANT_STORAGE_ENCRYPT: 'required' }, extra));
            try {
                assert.strictEqual(r.signal, null, 'start killed by ' + r.signal);
                assert.strictEqual(r.status, 1, 'start did not exit 1 for missing key: ' + r.out.slice(-300));
                assert.ok(new RegExp(CODE).test(r.out), 'start did not name ' + CODE + ': ' + r.out.slice(-300));
                assert.ok(/VANT_STORAGE_KEY/.test(r.out), 'start refusal did not name VANT_STORAGE_KEY: ' + r.out.slice(-300));
                assert.deepStrictEqual(filesUnder(r.cwd), [], 'start wrote files before refusing: ' + filesUnder(r.cwd).join(', '));
            } finally { cleanup(r.cwd); }
        }
    });

    pin('R8 vant start under required with a key seeds sealed files and exits 0', () => {
        const r = runStart({ VANT_STORAGE_ENCRYPT: 'required', VANT_STORAGE_KEY: KEY });
        try {
            assert.strictEqual(r.signal, null, 'start killed by ' + r.signal);
            assert.strictEqual(r.status, 0, 'start exited ' + r.status + ': ' + r.out.slice(-400));
            assert.ok(/Seeded starter brain/.test(r.out), 'seed did not run: ' + r.out.slice(-300));
            const brainDir = path.join(r.cwd, 'models', 'private', 'encseed');
            for (const f of ['identity.md', 'goals.md', 'start.md', 'lessons.md']) {
                const raw = fs.readFileSync(path.join(brainDir, f), 'utf8');
                assert.ok(raw.startsWith('vant-enc:v1:'), f + ' was seeded in PLAINTEXT under required encryption');
            }
            const stateRaw = fs.readFileSync(path.join(r.cwd, 'models', 'state.json'), 'utf8');
            assert.ok(stateRaw.startsWith('vant-enc:v1:'), 'state.json was written in PLAINTEXT under required encryption');
        } finally { cleanup(r.cwd); }
    });

    pin('R9 doctor collect/evaluate reports required missing key as a fail', () => {
        const doctor = require(DOCTOR);
        const cwd = tmpDir('doctor');
        try {
            const out = runNode(cwd, `
                const d = require(${JSON.stringify(DOCTOR)});
                const facts = d.collect({ cwd: process.cwd() });
                const row = d.evaluate(facts).find((r) => r.id === 'brain-at-rest');
                process.stdout.write('RESULT ' + JSON.stringify({
                    brainEncryption: facts.brainEncryption,
                    row
                }) + '\\n');
            `, { VANT_STORAGE_ENCRYPT: 'required' });
            assert.strictEqual(out.brainEncryption.enabled, true);
            assert.strictEqual(out.brainEncryption.required, true);
            assert.strictEqual(out.brainEncryption.keyPresent, false);
            assert.strictEqual(out.row.status, 'fail', 'doctor did not fail required missing key: ' + JSON.stringify(out.row));
            assert.ok(new RegExp(CODE).test(out.row.detail), 'doctor detail did not name ' + CODE + ': ' + out.row.detail);
            const healthy = doctor.evaluate({ brainEncryption: { enabled: true, required: true, keyPresent: true, sealed: true } })
                .find((r) => r.id === 'brain-at-rest');
            assert.strictEqual(healthy.status, 'ok');
        } finally { cleanup(cwd); }
    });

    pin('R10 invalid posture value fails closed with CONFIG_INVALID', () => {
        const r = runStart({ VANT_STORAGE_ENCRYPT: 'yes', VANT_STORAGE_KEY: KEY });
        try {
            assert.strictEqual(r.status, 1, 'start accepted invalid VANT_STORAGE_ENCRYPT: ' + r.out.slice(-300));
            assert.ok(/CONFIG_INVALID/.test(r.out), 'start did not name CONFIG_INVALID: ' + r.out.slice(-300));
            assert.ok(/VANT_STORAGE_ENCRYPT/.test(r.out), 'start did not name the invalid env: ' + r.out.slice(-300));
            assert.deepStrictEqual(filesUnder(r.cwd), [], 'start wrote files under invalid posture: ' + filesUnder(r.cwd).join(', '));
        } finally { cleanup(r.cwd); }
    });

    delete process.env.VANT_STORAGE_ENCRYPT;
    delete process.env.VANT_STORAGE_KEY;
    console.log('\n' + results.passed + ' passed, ' + results.failed + ' failed\n');
    process.exit(results.failed ? 1 : 0);
})();
