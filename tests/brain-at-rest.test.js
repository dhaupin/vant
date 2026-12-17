#!/usr/bin/env node
/**
 * Brain encryption at rest (vant#591).
 *
 * BEFORE: `lib/storage/file.js` could seal a FileStorage with AES-256-GCM, but
 * the BRAIN writer (`lib/storage/brain.js`, the path `brain.write`/`brain.load`
 * use) wrote plaintext. A default install kept identity, lessons and memories
 * readable on disk, and a backup bucket held them in the clear.
 *
 * WHAT THIS SUITE GRADES:
 *   B1  a brain write with encryption on lands sealed, and reads back
 *   B2  the same file without the key is a typed refusal (not plaintext)
 *   B3  encryption on with no key refuses at construction
 *   B4  migration seals a plaintext tree and verifies every file
 *   B5  migration is idempotent (second run seals 0, verifies all)
 *   B6  a tampered sealed file fails verification (ok:false, named)
 *   B7  the doctor row reports the posture: off = warn, no key = fail,
 *       on + plaintext = fail, on + sealed = ok
 *
 * Run: node tests/brain-at-rest.test.js
 */

'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const Storage = require(path.join(ROOT, 'lib', 'storage.js'));
const brain = require(path.join(ROOT, 'lib', 'brain.js'));
const doctor = require(path.join(ROOT, 'lib', 'doctor-security.js'));
const { BRAIN_SEAL_PREFIX } = require(path.join(ROOT, 'lib', 'storage', 'shared.js'));

const KEY = 'brain-at-rest-test-key-591';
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
function setEnv(on, key = KEY) {
    if (on) {
        process.env.VANT_STORAGE_ENCRYPT = '1';
        process.env.VANT_STORAGE_KEY = key;
    } else {
        delete process.env.VANT_STORAGE_ENCRYPT;
        delete process.env.VANT_STORAGE_KEY;
    }
}
function tmpRoot(name) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vant-brain-at-rest-' + name + '-'));
    fs.mkdirSync(path.join(dir, 'vant'), { recursive: true });
    return dir;
}
function brainRow(facts) {
    return doctor.evaluate(facts).find((r) => r.id === 'brain-at-rest');
}

console.log('\n=== brain-at-rest (vant#591) ===\n');

// ---------------------------------------------------------------- B1/B2 ---
pin('B1 a brain write with encryption on is sealed on disk and reads back', () => {
    setEnv(true);
    const root = tmpRoot('b1');
    const store = new Storage.BrainStorage({ basePath: path.join(root, 'vant') });
    const text = '# identity\n\nSECRET-BRAIN-TEXT-591\n';
    assert.strictEqual(store.write('identity', 'identity.md', text), true);
    const file = path.join(root, 'vant', 'identity', 'identity.md');
    const raw = fs.readFileSync(file, 'utf8');
    assert.ok(raw.startsWith(BRAIN_SEAL_PREFIX), 'the file is not sealed: ' + raw.slice(0, 24));
    assert.ok(!raw.includes('SECRET-BRAIN-TEXT-591'), 'plaintext is still in the file');
    assert.strictEqual(store.get('identity', 'identity.md'), text, 'a sealed file did not read back');
});

pin('B2 the same file without the key is a typed refusal', () => {
    setEnv(true);
    const root = tmpRoot('b2');
    const store = new Storage.BrainStorage({ basePath: path.join(root, 'vant') });
    store.write('identity', 'identity.md', 'SECRET-BRAIN-TEXT-591');
    setEnv(false);
    const unlocked = new Storage.BrainStorage({ basePath: path.join(root, 'vant') });
    assert.throws(() => unlocked.get('identity', 'identity.md'),
        (e) => e.code === 'STORAGE_DECRYPT_KEY_REQUIRED',
        'a sealed brain file opened without a key, or answered the wrong code');
});

pin('B3 encryption on with no key refuses at construction (no silent plaintext)', () => {
    process.env.VANT_STORAGE_ENCRYPT = '1';
    delete process.env.VANT_STORAGE_KEY;
    assert.throws(() => new Storage.BrainStorage({ basePath: tmpRoot('b3') }),
        (e) => e.code === 'STORAGE_ENCRYPT_KEY_REQUIRED');
});

// ------------------------------------------------------------------- B4 ---
pin('B4 migration seals a plaintext tree and verifies every file', () => {
    setEnv(false);
    const root = tmpRoot('b4');
    const dir = path.join(root, 'vant');
    fs.mkdirSync(path.join(dir, 'identity'), { recursive: true });
    fs.mkdirSync(path.join(dir, 'lessons'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'identity', 'identity.md'), 'I am plaintext\n');
    fs.writeFileSync(path.join(dir, 'lessons', 'lessons.md'), '- learned a thing\n');
    setEnv(true);
    const report = brain.migrateAtRest({ root: dir });
    assert.strictEqual(report.ok, true, 'migration reported errors: ' + JSON.stringify(report.errors));
    assert.strictEqual(report.sealed, 2, 'expected 2 sealed files: ' + JSON.stringify(report));
    assert.strictEqual(report.verified, 2, 'sealed files were not verified');
    const file = path.join(dir, 'identity', 'identity.md');
    assert.ok(fs.readFileSync(file, 'utf8').startsWith(BRAIN_SEAL_PREFIX), 'identity.md is still plaintext');
});

pin('B5 migration is idempotent: a second run seals 0 and verifies all', () => {
    setEnv(true);
    const root = tmpRoot('b5');
    const dir = path.join(root, 'vant');
    fs.writeFileSync(path.join(dir, 'identity.md'), 'one plaintext file\n');
    const first = brain.migrateAtRest({ root: dir });
    assert.strictEqual(first.sealed, 1);
    const second = brain.migrateAtRest({ root: dir });
    assert.strictEqual(second.sealed, 0, 'a sealed file was sealed again (double encryption)');
    assert.strictEqual(second.alreadySealed, 1);
    assert.strictEqual(second.verified, 1);
    assert.strictEqual(second.ok, true, 'the verification pass failed: ' + JSON.stringify(second.errors));
});

pin('B6 a tampered sealed file fails verification and names the file', () => {
    setEnv(true);
    const root = tmpRoot('b6');
    const dir = path.join(root, 'vant');
    fs.writeFileSync(path.join(dir, 'notes.md'), 'tamper me\n');
    brain.migrateAtRest({ root: dir });
    const file = path.join(dir, 'notes.md');
    const sealed = fs.readFileSync(file, 'utf8');
    fs.writeFileSync(file, sealed.slice(0, -1) + (sealed.endsWith('0') ? '1' : '0'));
    const report = brain.migrateAtRest({ root: dir });
    assert.strictEqual(report.ok, false, 'a tampered file verified clean');
    assert.ok(report.errors.some((line) => line.includes('notes.md')), 'the failure does not name the file');
});

// ------------------------------------------------------------------- B7 ---
pin('B7 the doctor row reports the posture', () => {
    const off = brainRow({ brainEncryption: { enabled: false, keyPresent: false, sealed: null } });
    assert.strictEqual(off.status, 'warn', 'plaintext posture should warn');
    const noKey = brainRow({ brainEncryption: { enabled: true, keyPresent: false, sealed: null } });
    assert.strictEqual(noKey.status, 'fail', 'encryption without a key must fail');
    const partial = brainRow({ brainEncryption: { enabled: true, keyPresent: true, sealed: false } });
    assert.strictEqual(partial.status, 'fail', 'a plaintext file under encryption-on must fail');
    const good = brainRow({ brainEncryption: { enabled: true, keyPresent: true, sealed: true, sampled: 'models/private/vant/identity.md' } });
    assert.strictEqual(good.status, 'ok', 'a sealed brain should read ok');
});

setEnv(false);
console.log('\n' + results.passed + ' passed, ' + results.failed + ' failed\n');
process.exit(results.failed ? 1 : 0);
