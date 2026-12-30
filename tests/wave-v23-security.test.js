#!/usr/bin/env node
/**
 * Wave v23 at-rest security pins (T1251-VANT-ZHT2A).
 *
 * Real crypto and real files in scratch dirs:
 *
 *   S1  encryption envelope: random salt/nonce, AAD marker, tamper and wrong
 *       key refuse typed, no plaintext or key material in errors, sealed brain
 *       codec refuses plaintext under requireSealed and missing keys.
 *   S2  key posture: required mode refuses missing keys and malformed posture
 *       fails closed.
 *   S3  storage.atomicWrite removes its temp on a full-disk write failure,
 *       sweeps stale debris and keeps a secret file at 0600 across writes.
 *   S4  streamed backup JSON writer is 0600, sweeps stale stream temps and
 *       cleans its temp on write failure.
 *   S5  backup.create writes a 0600 artifact, leaves no temp, and logs,
 *       errors and receipts carry no brain content or password.
 *   S6  exportBundle refuses symlink out dirs / ancestors (no write outside
 *       the working tree), creates 0700 dir / 0600 files and still verifies.
 *   S7  restore-verify materialises plaintext brain bytes only at 0600.
 *   S8  exportBundle's encrypted horcrux is 0600 and contains no plaintext
 *       sentinel from the brain.
 *   S9  atomicWriteFile refuses a chmod-000 target with guidance, preserves
 *       0600 across a rewrite, and leaves no temp.
 *   S10 direct toHorcrux output is 0600 and leaks no password or plaintext
 *       sentinel (SVG encrypted form).
 *
 * Run: VANT_GATE_STRICT=0 VANT_GATE_QUIET=1 node tests/wave-v23-security.test.js
 */

'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'vant-v23-sec-'));
process.once('exit', () => {
    try { fs.rmSync(TMP, { recursive: true, force: true }); } catch (e) { /* best effort */ }
});

let passed = 0;
let failed = 0;
const failures = [];

async function check(name, fn) {
    try {
        await fn();
        passed++;
        console.log('  \u2713 ' + name);
    } catch (e) {
        failed++;
        const msg = name + ': ' + ((e && e.message) || e);
        failures.push(msg);
        console.log('  \u2717 ' + msg.split('\n')[0]);
    }
}

function cleanEnv(extra = {}) {
    const env = Object.assign({}, process.env, {
        VANT_GATE_STRICT: '0',
        VANT_GATE_QUIET: '1'
    }, extra);
    delete env.VANT_BRAIN;
    delete env.VANT_BRAIN_PASSWORD;
    delete env.VANT_STORAGE_KEY;
    delete env.VANT_STORAGE_ENCRYPT;
    delete env.VANT_TOKEN_SECRET;
    return env;
}

function runNode(code, cwd, env = {}) {
    return spawnSync(process.execPath, ['-e', code], {
        cwd,
        env: cleanEnv(env),
        encoding: 'utf8',
        timeout: 120000,
        killSignal: 'SIGKILL'
    });
}

function modeOf(p) {
    return fs.statSync(p).mode & 0o777;
}

function subdir(name) {
    const dir = path.join(TMP, name);
    fs.mkdirSync(dir, { recursive: true });
    return dir;
}

console.log('\nT1251-VANT-ZHT2A wave v23 at-rest security pins\n');

(async () => {
    await check('S1 encryption envelope is authenticated and refuses tamper/wrong key without leaking secrets', () => {
        const Encrypt = require(path.join(ROOT, 'lib', 'encrypt'));
        const shared = require(path.join(ROOT, 'lib', 'storage', 'shared'));
        const plain = 'T1251-PLAINTEXT-SENTINEL';
        const key = 'T1251-KEY-SENTINEL-0123456789';
        const c1 = Encrypt.encrypt(plain, key);
        const c2 = Encrypt.encrypt(plain, key);
        assert.notStrictEqual(c1, c2, 'two encryptions reused salt/nonce');
        assert.ok(!c1.includes(plain), 'ciphertext contains plaintext');
        assert.ok(!c1.includes(key), 'ciphertext contains key');
        assert.ok(c1.startsWith('vant-kdf-v2$scrypt$16384$8$1$'), 'unexpected KDF envelope: ' + c1.slice(0, 40));
        assert.ok(c1.includes('$aad-v1:'), 'field-0 AAD marker missing');
        assert.ok(c1.includes('aes-256-gcm'), 'cipher id missing');
        assert.strictEqual(Encrypt.decrypt(c1, key), plain);

        const tampered = c1.slice(0, -1) + (c1.endsWith('0') ? '1' : '0');
        let bad = null;
        try { Encrypt.decrypt(tampered, key); } catch (e) { bad = e; }
        assert.ok(bad && bad.code === 'E_DECRYPT_FAILED', 'tampered ciphertext did not refuse: ' + (bad && bad.code));
        assert.ok(!String(bad.message).includes(key) && !String(bad.message).includes(plain),
            'tamper error leaked key or plaintext: ' + bad.message);

        let wrong = null;
        try { Encrypt.decrypt(c1, 'T1251-WRONG-KEY-SENTINEL'); } catch (e) { wrong = e; }
        assert.ok(wrong && wrong.code === 'E_DECRYPT_FAILED', 'wrong key did not refuse: ' + (wrong && wrong.code));
        assert.ok(!String(wrong.message).includes('T1251-WRONG-KEY-SENTINEL') && !String(wrong.message).includes(plain),
            'wrong-key error leaked key or plaintext: ' + wrong.message);

        let downgrade = null;
        try { Encrypt.decrypt(c1.replace('$aad-v1', '$aad-v2'), key); } catch (e) { downgrade = e; }
        assert.ok(downgrade && downgrade.code === 'E_DECRYPT_FORMAT', 'unknown AAD marker fell back: ' + (downgrade && downgrade.code));

        const sealed = shared.sealBrainContent(plain, key);
        assert.ok(sealed.startsWith('vant-enc:v1:'), 'brain seal prefix missing');
        assert.ok(!sealed.includes(plain) && !sealed.includes(key), 'sealed brain leaked plaintext/key');
        assert.strictEqual(shared.unsealBrainContent(sealed, key), plain);
        let wrongSeal = null;
        try { shared.unsealBrainContent(sealed, 'T1251-WRONG-SEAL-KEY'); } catch (e) { wrongSeal = e; }
        assert.ok(wrongSeal && wrongSeal.code === 'STORAGE_DECRYPT_FAILED', 'wrong seal key code: ' + (wrongSeal && wrongSeal.code));
        assert.ok(!String(wrongSeal.message).includes('T1251-WRONG-SEAL-KEY'), 'seal error leaked key');

        assert.throws(() => shared.unsealBrainContent(plain, key, { requireSealed: true, path: 'models/private/vant/note.md' }),
            (e) => e.code === 'STORAGE_BRAIN_PLAINTEXT_MIGRATION_REQUIRED' && /migrateAtRest/.test(e.message));
        assert.throws(() => shared.sealBrainContent(plain, ''),
            (e) => e.code === 'STORAGE_ENCRYPT_KEY_REQUIRED');
    });

    await check('S2 encryption posture fails closed on missing key and malformed mode', () => {
        const shared = require(path.join(ROOT, 'lib', 'storage', 'shared'));
        const saved = { enc: process.env.VANT_STORAGE_ENCRYPT, key: process.env.VANT_STORAGE_KEY };
        try {
            delete process.env.VANT_STORAGE_KEY;
            process.env.VANT_STORAGE_ENCRYPT = 'required';
            assert.throws(() => shared.assertStorageEncryptionReady(),
                (e) => e.code === 'STORAGE_ENCRYPT_KEY_REQUIRED');
            process.env.VANT_STORAGE_ENCRYPT = 'sometimes';
            assert.throws(() => shared.assertStorageEncryptConfig(), (e) => e.code === 'CONFIG_INVALID');
            const mode = shared.storageEncryptMode('sometimes');
            assert.strictEqual(mode.enabled, true);
            assert.strictEqual(mode.required, true);
        } finally {
            if (saved.enc === undefined) delete process.env.VANT_STORAGE_ENCRYPT; else process.env.VANT_STORAGE_ENCRYPT = saved.enc;
            if (saved.key === undefined) delete process.env.VANT_STORAGE_KEY; else process.env.VANT_STORAGE_KEY = saved.key;
        }
    });

    await check('S3 storage.atomicWrite removes temp debris on disk-full failure and preserves 0600', () => {
        const sandbox = require(path.join(ROOT, 'lib', 'sandbox'));
        sandbox.defaultSandbox.setCapabilities({ canRead: true, canWrite: true });
        const shared = require(path.join(ROOT, 'lib', 'storage', 'shared'));
        const dir = subdir('atomic');
        const target = path.join(dir, 'secret.json');
        const origWrite = fs.writeFileSync;
        fs.writeFileSync = function (p, data, opts) {
            if (String(p).startsWith(target + '.')) {
                origWrite.call(fs, p, 'partial-secret', opts);
                throw Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' });
            }
            return origWrite.call(fs, p, data, opts);
        };
        let threw = false;
        try {
            shared.atomicWrite(target, '{"token":"T1251-ATOMIC-SECRET"}', { mode: 0o600 });
        } catch (e) {
            threw = /ENOSPC/.test(e.message);
        } finally {
            fs.writeFileSync = origWrite;
        }
        assert.ok(threw, 'disk-full write did not throw ENOSPC');
        assert.strictEqual(fs.existsSync(target), false, 'target existed after failed write');
        assert.deepStrictEqual(fs.readdirSync(dir), [], 'temp file stranded after write failure: ' + fs.readdirSync(dir).join(', '));

        // Stale debris for the same target is swept on the next write.
        const stale = target + '.00000000-0000-4000-8000-000000000000';
        origWrite.call(fs, stale, 'old-secret', { mode: 0o600 });
        const old = new Date(Date.now() - 180000);
        fs.utimesSync(stale, old, old);
        shared.atomicWrite(target, '{"token":"T1251-ATOMIC-SECRET"}', { mode: 0o600 });
        assert.strictEqual(fs.existsSync(stale), false, 'stale atomic temp was not swept');
        assert.strictEqual(modeOf(target), 0o600, 'secret target mode is ' + modeOf(target).toString(8));
        shared.atomicWrite(target, '{"token":"T1251-ATOMIC-SECRET-2"}');
        assert.strictEqual(modeOf(target), 0o600, 'ordinary rewrite downgraded secret mode to ' + modeOf(target).toString(8));
    });

    await check('S4 streamed backup JSON writer is private, sweeps stale temps and cleans failure temps', () => {
        const backup = require(path.join(ROOT, 'lib', 'backup'));
        const dir = subdir('stream');
        const target = path.join(dir, 'artifact.json');
        const stale = path.join(dir, '.artifact.json.999999.1.deadbeef.tmp');
        fs.writeFileSync(stale, 'old', { mode: 0o600 });
        const old = new Date(Date.now() - 180000);
        fs.utimesSync(stale, old, old);

        backup._writeJsonStreamAtomic(target, { ok: true, token: 'T1251-STREAM' });
        assert.strictEqual(fs.existsSync(stale), false, 'stale stream temp was not swept');
        assert.strictEqual(modeOf(target), 0o600, 'streamed artifact mode is ' + modeOf(target).toString(8));
        assert.deepStrictEqual(JSON.parse(fs.readFileSync(target, 'utf8')), { ok: true, token: 'T1251-STREAM' });

        const fail = path.join(dir, 'fail.json');
        const origWriteSync = fs.writeSync;
        fs.writeSync = function () {
            throw Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' });
        };
        let threw = false;
        try {
            backup._writeJsonStreamAtomic(fail, { big: 'x'.repeat(100000) });
        } catch (e) {
            threw = /ENOSPC/.test(e.message);
        } finally {
            fs.writeSync = origWriteSync;
        }
        assert.ok(threw, 'stream write failure did not throw ENOSPC');
        assert.strictEqual(fs.existsSync(fail), false, 'failed stream target exists');
        assert.deepStrictEqual(fs.readdirSync(dir).filter((f) => f.startsWith('.fail.json.')), [],
            'failed stream write stranded a temp');
    });

    await check('S5 backup.create writes 0600 and leaks no brain secret or password into logs/receipts', () => {
        const dir = subdir('backup');
        fs.mkdirSync(path.join(dir, 'models', 'private', 'vant'), { recursive: true });
        fs.writeFileSync(path.join(dir, 'models', 'state.json'),
            JSON.stringify({ currentBrain: 'vant', stack: ['vant'], mode: 'dual' }));
        const brainSentinel = 'T1251-BRAIN-SECRET-SENTINEL';
        const passwordSentinel = 'T1251-PASSWORD-SENTINEL';
        fs.writeFileSync(path.join(dir, 'models', 'private', 'vant', 'identity.md'),
            '# Identity\n\nAPI_TOKEN=' + brainSentinel + '\n');
        const script = `
            const backup = require(${JSON.stringify(path.join(ROOT, 'lib', 'backup'))});
            (async () => {
                const r = await backup.create({ type: 'json', outputPath: 'models/backup/sec.json', password: ${JSON.stringify(passwordSentinel)} });
                console.log('RESULT=' + JSON.stringify({ ok: !!r, path: r.path, size: r.size }));
            })().catch((e) => { console.error(e.stack || e); process.exit(1); });
        `;
        const r = runNode(script, dir);
        assert.strictEqual(r.status, 0, 'backup child failed: ' + String(r.stderr || r.stdout).slice(-500));
        assert.ok(/RESULT=/.test(r.stdout), 'backup child printed no result');
        const artifact = path.join(dir, 'models', 'backup', 'sec.json');
        assert.ok(fs.existsSync(artifact), 'backup artifact missing');
        assert.strictEqual(modeOf(artifact), 0o600, 'backup artifact mode is ' + modeOf(artifact).toString(8));
        const backupDir = path.dirname(artifact);
        assert.deepStrictEqual(fs.readdirSync(backupDir).filter((f) => f.endsWith('.tmp')), [], 'backup temp residue left');
        const artifactText = fs.readFileSync(artifact, 'utf8');
        assert.ok(!artifactText.includes(passwordSentinel), 'password was stored in the backup artifact');

        const receiptPath = path.join(dir, 'models', 'backup-receipts.json');
        const receiptText = fs.existsSync(receiptPath) ? fs.readFileSync(receiptPath, 'utf8') : '';
        const allOut = String(r.stdout || '') + '\n' + String(r.stderr || '');
        for (const [label, text] of [['stdout/stderr', allOut], ['receipt', receiptText], ['artifact', artifactText]]) {
            assert.ok(!text.includes(passwordSentinel), 'password leaked into ' + label);
        }
        for (const [label, text] of [['stdout/stderr', allOut], ['receipt', receiptText]]) {
            assert.ok(!text.includes(brainSentinel), 'brain content leaked into ' + label);
        }
    });

    await check('S6 exportBundle refuses symlink escape, then writes private modes and verifies', () => {
        const dir = subdir('export');
        const outside = subdir('export-outside');
        fs.symlinkSync(outside, path.join(dir, 'escape'));
        fs.symlinkSync(outside, path.join(dir, 'linkedparent'));
        const script = `
            const eb = require(${JSON.stringify(path.join(ROOT, 'lib', 'export-bundle'))});
            require(${JSON.stringify(path.join(ROOT, 'lib', 'sandbox'))}).defaultSandbox.setCapabilities({ canRead: true, canWrite: true });
            (async () => {
                const a = await eb.exportBundle({ out: 'escape', includeHorcrux: false });
                const b = await eb.exportBundle({ out: 'linkedparent/bundle', includeHorcrux: false });
                const c = await eb.exportBundle({ out: 'bundle', includeHorcrux: false, label: 'sec' });
                const v = c.ok ? eb.verifyBundle({ dir: 'bundle' }) : null;
                console.log('EXPORT=' + JSON.stringify({ a, b, c: { ok: c.ok, code: c.code || null }, v: v && { ok: v.ok, code: v.code || null } }));
            })().catch((e) => { console.error(e.stack || e); process.exit(1); });
        `;
        const r = runNode(script, dir);
        assert.strictEqual(r.status, 0, 'export child failed: ' + String(r.stderr || r.stdout).slice(-500));
        const m = /EXPORT=(\{.*\})/.exec(r.stdout || '');
        assert.ok(m, 'export child printed no result: ' + String(r.stdout || '').slice(-300));
        const data = JSON.parse(m[1]);
        assert.strictEqual(data.a.ok, false, 'symlink out dir was accepted');
        assert.strictEqual(data.a.code, 'E_BUNDLE_OUT', 'symlink refusal code: ' + data.a.code);
        assert.strictEqual(data.b.ok, false, 'symlink ancestor was accepted');
        assert.strictEqual(data.b.code, 'E_BUNDLE_OUT', 'symlink ancestor refusal code: ' + data.b.code);
        assert.deepStrictEqual(fs.readdirSync(outside), [], 'export wrote outside the working tree through a symlink');
        assert.strictEqual(data.c.ok, true, 'normal export refused: ' + JSON.stringify(data.c));
        assert.strictEqual(data.v && data.v.ok, true, 'exported bundle did not verify: ' + JSON.stringify(data.v));
        const bundleDir = path.join(dir, 'bundle');
        assert.strictEqual(modeOf(bundleDir), 0o700, 'bundle dir mode is ' + modeOf(bundleDir).toString(8));
        for (const name of fs.readdirSync(bundleDir)) {
            assert.strictEqual(modeOf(path.join(bundleDir, name)), 0o600,
                'bundle file ' + name + ' mode is ' + modeOf(path.join(bundleDir, name)).toString(8));
        }
    });

    await check('S7 restore-verify materialises plaintext backup bytes only at 0600', async () => {
        const dir = subdir('restore-verify');
        const artifact = path.join(dir, 'artifact.json');
        const content = '# identity\n\nT1251-RESTORE-SENTINEL\n';
        fs.writeFileSync(artifact, JSON.stringify({
            timestamp: Date.now(),
            version: '0.8.6',
            type: 'vant-horcrux',
            backupType: 'json',
            payload: {
                brainStorage: {
                    brains: {
                        vant: {
                            type: 'private',
                            files: [{ path: 'identity.md', content, size: content.length, type: 'md' }],
                            count: 1
                        }
                    }
                }
            }
        }));
        const rv = require(path.join(ROOT, 'lib', 'restore-verify'));
        const mat = path.join(dir, 'mat');
        const v = await rv.verifyArtifact(artifact, { tempRoot: mat, keepTemp: true });
        assert.strictEqual(v.ok, true, 'restore-verify refused fixture: ' + JSON.stringify(v.failures));
        const landed = path.join(mat, 'models', 'private', 'vant', 'identity.md');
        assert.ok(fs.existsSync(landed), 'materialised file missing');
        assert.strictEqual(modeOf(landed), 0o600, 'materialised plaintext mode is ' + modeOf(landed).toString(8));
        assert.strictEqual(fs.readFileSync(landed, 'utf8'), content);
    });

    await check('S8 exportBundle horcrux is 0600 and carries no plaintext brain sentinel', async () => {
        const dir = subdir('export-horcrux');
        const sentinel = 'T1251-EXPORT-BRAIN-SENTINEL';
        fs.mkdirSync(path.join(dir, 'models', 'private', 'vant'), { recursive: true });
        fs.writeFileSync(path.join(dir, 'models', 'state.json'),
            JSON.stringify({ currentBrain: 'vant', stack: ['vant'], mode: 'dual' }));
        fs.writeFileSync(path.join(dir, 'models', 'private', 'vant', 'identity.md'),
            '# Identity\n\nSECRET=' + sentinel + '\n');
        const script = `
            const eb = require(${JSON.stringify(path.join(ROOT, 'lib', 'export-bundle'))});
            require(${JSON.stringify(path.join(ROOT, 'lib', 'sandbox'))}).defaultSandbox.setCapabilities({ canRead: true, canWrite: true });
            (async () => {
                const r = await eb.exportBundle({ out: 'bundle', includeHorcrux: true, horcruxPassword: 'T1251-EXPORT-PW' });
                console.log('EXPORT=' + JSON.stringify({ ok: r.ok, code: r.code || null, error: r.ok ? null : r.error }));
            })().catch((e) => { console.error(e.stack || e); process.exit(1); });
        `;
        const r = runNode(script, dir);
        assert.strictEqual(r.status, 0, 'horcrux export child failed: ' + String(r.stderr || r.stdout).slice(-500));
        const m = /EXPORT=(\{.*\})/.exec(r.stdout || '');
        assert.ok(m, 'horcrux export child printed no result');
        const data = JSON.parse(m[1]);
        assert.strictEqual(data.ok, true, 'horcrux export refused: ' + JSON.stringify(data));
        const horcrux = path.join(dir, 'bundle', 'horcrux.svg');
        assert.ok(fs.existsSync(horcrux), 'horcrux.svg missing');
        assert.strictEqual(modeOf(horcrux), 0o600, 'horcrux mode is ' + modeOf(horcrux).toString(8));
        const text = fs.readFileSync(horcrux, 'utf8');
        assert.ok(!text.includes(sentinel), 'horcrux.svg contains plaintext brain sentinel');
        assert.ok(!String(r.stdout || '').includes('T1251-EXPORT-PW') && !String(r.stderr || '').includes('T1251-EXPORT-PW'),
            'export output leaked the horcrux password');
    });

    await check('S9 atomicWriteFile preserves 0600 and refuses a chmod-000 target with guidance', () => {
        const primitives = require(path.join(ROOT, 'lib', 'primitives'));
        const dir = subdir('prim-mode');
        const target = path.join(dir, 'secret.txt');
        fs.writeFileSync(target, 'OLD', { mode: 0o600 });
        primitives.atomicWriteFile(target, 'NEW');
        assert.strictEqual(modeOf(target), 0o600, 'rewrite downgraded 0600 to ' + modeOf(target).toString(8));
        assert.strictEqual(fs.readFileSync(target, 'utf8'), 'NEW');
        assert.deepStrictEqual(fs.readdirSync(dir), ['secret.txt'], 'atomicWriteFile left temp debris');
        const beforeChmod = fs.readFileSync(target, 'utf8');
        fs.chmodSync(target, 0o000);
        let refused = null;
        try { primitives.atomicWriteFile(target, 'LOST'); } catch (e) { refused = e; }
        try {
            assert.ok(refused, 'chmod-000 target was replaced');
            assert.ok(/What to do:/i.test(refused.message) && /chmod u\+rw/i.test(refused.message),
                'no chmod action in refusal: ' + refused.message);
        } finally {
            fs.chmodSync(target, 0o600);
        }
        assert.strictEqual(fs.readFileSync(target, 'utf8'), beforeChmod, 'old bytes changed after refused write');
        primitives.atomicWriteFile(target, 'RECOVERED');
        assert.strictEqual(fs.readFileSync(target, 'utf8'), 'RECOVERED');
        assert.strictEqual(modeOf(target), 0o600, 'recovered mode is ' + modeOf(target).toString(8));
    });

    await check('S10 direct toHorcrux SVG is 0600 and leaks no password or plaintext sentinel', async () => {
        const dir = subdir('direct-horcrux');
        const sentinel = 'T1251-DIRECT-BRAIN-SENTINEL';
        const password = 'T1251-DIRECT-HORCRUX-PW';
        fs.mkdirSync(path.join(dir, 'models', 'private', 'vant'), { recursive: true });
        fs.writeFileSync(path.join(dir, 'models', 'state.json'),
            JSON.stringify({ currentBrain: 'vant', stack: ['vant'], mode: 'dual' }));
        fs.writeFileSync(path.join(dir, 'models', 'private', 'vant', 'identity.md'),
            '# Identity\n\nSECRET=' + sentinel + '\n');
        const script = `
            const transform = require(${JSON.stringify(path.join(ROOT, 'lib', 'transform'))});
            require(${JSON.stringify(path.join(ROOT, 'lib', 'sandbox'))}).defaultSandbox.setCapabilities({ canRead: true, canWrite: true });
            (async () => {
                const r = await transform.toHorcrux('stone.svg', { password: ${JSON.stringify(password)}, allowSecrets: true, templateStyle: 'backup' });
                console.log('HORCRUX=' + JSON.stringify({ embedded: r.embedded, format: r.format }));
            })().catch((e) => { console.error(e.stack || e); process.exit(1); });
        `;
        const r = runNode(script, dir);
        assert.strictEqual(r.status, 0, 'direct horcrux child failed: ' + String(r.stderr || r.stdout).slice(-500));
        const m = /HORCRUX=(\{.*\})/.exec(r.stdout || '');
        assert.ok(m, 'direct horcrux child printed no result');
        const data = JSON.parse(m[1]);
        assert.strictEqual(data.embedded, true, 'expected embedded SVG horcrux: ' + JSON.stringify(data));
        const stone = path.join(dir, 'stone.svg');
        assert.ok(fs.existsSync(stone), 'stone.svg missing');
        assert.strictEqual(modeOf(stone), 0o600, 'direct horcrux mode is ' + modeOf(stone).toString(8));
        const raw = fs.readFileSync(stone, 'utf8');
        assert.ok(!raw.includes(sentinel), 'direct horcrux SVG contains plaintext brain sentinel');
        assert.ok(!String(r.stdout || '').includes(password) && !String(r.stderr || '').includes(password),
            'direct horcrux output leaked the password');
    });

    console.log('\n=== T1251-VANT-ZHT2A wave v23 security: ' + passed + ' passed, ' + failed + ' failed ===\n');
    if (failed) {
        for (const f of failures) console.log('  - ' + f);
        process.exit(1);
    }
})().catch((e) => {
    console.error('SUITE ERROR: ' + (e && e.stack ? e.stack : e));
    process.exit(1);
});
