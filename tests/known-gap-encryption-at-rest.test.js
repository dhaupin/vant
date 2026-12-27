#!/usr/bin/env node
/**
 * Known-gaps pin: encryption at rest fails CLOSED when it is explicitly on
 * (T1134-VANT-P8YQX, docs/security/known-gaps.md "Encryption at rest is opt-in").
 *
 * Requiring encryption for a stock install is a breaking product decision, so
 * this suite pins the safe half: VANT_STORAGE_ENCRYPT=1 (or encrypt:true) must
 * never silently serve or write plaintext in the brain tree. The default
 * posture (encryption unset) keeps reading plaintext exactly as before.
 *
 *   E1  control: encryption off reads plaintext brain files (BrainStorage + FileStorage)
 *   E2  BrainStorage refuses a plaintext brain file typed (STORAGE_BRAIN_PLAINTEXT_MIGRATION_REQUIRED)
 *   E3  FileStorage refuses plaintext in a brain tree (models root or brain-rooted store),
 *       while state.json and non-sealable files keep the mixed-store rule
 *   E4  sealed files stay cross-compatible between BrainStorage and FileStorage
 *   E5  brain.migrateAtRest() seals the tree and then both readers open it
 *   E6  `vant start` seed with encryption on writes sealed starter files
 *   E7  control: the same seed with encryption off still writes plaintext
 *   E8  encryption on without a key skips the seed loudly and writes no plaintext file
 *
 * Run: node tests/known-gap-encryption-at-rest.test.js
 */

'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const Storage = require(path.join(ROOT, 'lib', 'storage.js'));
const brain = require(path.join(ROOT, 'lib', 'brain.js'));
const { BRAIN_SEAL_PREFIX } = require(path.join(ROOT, 'lib', 'storage', 'shared.js'));

const CODE = 'STORAGE_BRAIN_PLAINTEXT_MIGRATION_REQUIRED';
const KEY = 'known-gap-encryption-at-rest-key';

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
function tmpDir(prefix) {
    return fs.mkdtempSync(path.join(os.tmpdir(), 'vant-enc-gap-' + prefix + '-'));
}
function cleanup(dir) {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch (e) { /* best effort */ }
}
function brainModels(prefix) {
    const root = tmpDir(prefix);
    const models = path.join(root, 'models');
    const brainDir = path.join(models, 'private', 'vant');
    fs.mkdirSync(path.join(brainDir, 'lessons'), { recursive: true });
    return { root, models, brainDir };
}
function isMigrationRefusal(e) {
    return e && e.code === CODE && /migrateAtRest/.test(String(e.message || ''));
}

console.log('\n=== known-gap encryption-at-rest (T1134-VANT-P8YQX) ===\n');

pin('E1 control: encryption off reads plaintext brain files', () => {
    setEnv(false);
    const { root, models, brainDir } = brainModels('e1');
    try {
        fs.writeFileSync(path.join(brainDir, 'identity.md'), '# identity\nplaintext\n');
        fs.writeFileSync(path.join(brainDir, 'lessons', 'one.md'), 'lesson one\n');
        const fileStore = new Storage.FileStorage({ basePath: models });
        assert.strictEqual(fileStore.read('private/vant/identity.md'), '# identity\nplaintext\n');
        const brainStore = new Storage.BrainStorage({ basePath: brainDir });
        assert.strictEqual(brainStore.get('lessons', 'one.md'), 'lesson one\n');
    } finally { cleanup(root); }
});

pin('E2 BrainStorage refuses a plaintext brain file under encryption on', () => {
    setEnv(true);
    const { root, brainDir } = brainModels('e2');
    try {
        fs.writeFileSync(path.join(brainDir, 'lessons', 'one.md'), 'plaintext lesson\n');
        const store = new Storage.BrainStorage({ basePath: brainDir });
        assert.throws(() => store.get('lessons', 'one.md'), isMigrationRefusal,
            'plaintext brain read did not refuse with ' + CODE);
        assert.throws(() => store.query('plaintext'), isMigrationRefusal,
            'query() served plaintext under encryption-on');
    } finally { cleanup(root); }
});

pin('E3 FileStorage refuses plaintext in a brain tree, other stores keep mixed reads', () => {
    setEnv(true);
    const { root, models, brainDir } = brainModels('e3');
    try {
        fs.writeFileSync(path.join(brainDir, 'identity.md'), 'plaintext identity\n');
        fs.writeFileSync(path.join(models, 'state.json'), '{"stack":["vant"]}');
        fs.writeFileSync(path.join(brainDir, 'pixel.png'), 'not-a-sealable-text-file');
        const modelsStore = new Storage.FileStorage({ basePath: models });
        assert.throws(() => modelsStore.read('private/vant/identity.md'), isMigrationRefusal,
            'models-rooted FileStorage served plaintext brain content');
        const brainRooted = new Storage.FileStorage({ basePath: brainDir });
        assert.throws(() => brainRooted.read('identity.md'), isMigrationRefusal,
            'brain-rooted FileStorage served plaintext brain content');
        // Controls: state.json at the models root is outside the brain tree and
        // keeps the documented mixed-store read; a non-sealable binary copy
        // (which migrateAtRest skips) must not become a dead-end refusal.
        assert.strictEqual(modelsStore.read('state.json'), '{"stack":["vant"]}');
        assert.strictEqual(modelsStore.read('private/vant/pixel.png'), 'not-a-sealable-text-file');
    } finally { cleanup(root); }
});

pin('E4 sealed files stay cross-compatible between BrainStorage and FileStorage', () => {
    setEnv(true);
    const { root, models, brainDir } = brainModels('e4');
    try {
        const brainStore = new Storage.BrainStorage({ basePath: brainDir });
        assert.strictEqual(brainStore.write('lessons', 'one', 'sealed lesson\n'), true);
        const onDisk = fs.readFileSync(path.join(brainDir, 'lessons', 'one.md'), 'utf8');
        assert.ok(onDisk.startsWith(BRAIN_SEAL_PREFIX), 'BrainStorage write did not seal the file');
        const fileStore = new Storage.FileStorage({ basePath: models });
        assert.strictEqual(fileStore.read('private/vant/lessons/one.md'), 'sealed lesson\n');
        brainStore.write('lessons', 'two', 'second lesson\n');
        assert.strictEqual(fileStore.read('private/vant/lessons/two.md'), 'second lesson\n');
        assert.strictEqual(brainStore.get('lessons', 'one.md'), 'sealed lesson\n');
    } finally { cleanup(root); }
});

pin('E5 migrateAtRest seals a plaintext tree, then both readers open it', () => {
    setEnv(true);
    const { root, models, brainDir } = brainModels('e5');
    try {
        fs.writeFileSync(path.join(brainDir, 'identity.md'), '# identity\nmigrate me\n');
        fs.writeFileSync(path.join(brainDir, 'lessons', 'one.md'), 'migrate this lesson\n');
        const fileStore = new Storage.FileStorage({ basePath: models });
        assert.throws(() => fileStore.read('private/vant/identity.md'), isMigrationRefusal);
        const report = brain.migrateAtRest({ root: brainDir });
        assert.strictEqual(report.ok, true, 'migration reported errors: ' + JSON.stringify(report.errors));
        assert.strictEqual(report.sealed, 2, 'expected two sealed files: ' + JSON.stringify(report));
        assert.strictEqual(fileStore.read('private/vant/identity.md'), '# identity\nmigrate me\n');
        const brainStore = new Storage.BrainStorage({ basePath: brainDir });
        assert.strictEqual(brainStore.get('lessons', 'one.md'), 'migrate this lesson\n');
    } finally { cleanup(root); }
});

// The child halves of E6-E8 drive the real `vant start` with the round-40
// health stub, so the seed path is graded end to end without a real health run.
const START = path.join(ROOT, 'bin', 'start.js');
function runSeed(envOverrides, extraArgs = []) {
    const cwd = tmpDir('seed');
    const stubDir = tmpDir('stub');
    const healthStub = path.join(stubDir, 'health-ok.js');
    fs.writeFileSync(healthStub, 'process.exit(0);\n');
    const env = Object.assign({}, process.env, {
        VANT_BRAIN: '',
        VANT_START_HEALTH_BIN: healthStub,
        VANT_START_SYNC_BIN: path.join(stubDir, 'sync-ok.js'),
        VANT_GATE_QUIET: '1'
    });
    fs.writeFileSync(env.VANT_START_SYNC_BIN, 'process.exit(0);\n');
    delete env.VANT_STORAGE_ENCRYPT;
    delete env.VANT_STORAGE_KEY;
    Object.assign(env, envOverrides || {});
    const r = spawnSync(process.execPath, [START, '--no-migrate', '--seed-starter', '--brain-name', 'encseed'].concat(extraArgs), {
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

pin('E6 vant start seed with encryption on writes sealed starter files', () => {
    const r = runSeed({ VANT_STORAGE_ENCRYPT: '1', VANT_STORAGE_KEY: KEY });
    try {
        assert.strictEqual(r.signal, null, 'start child killed by ' + r.signal);
        assert.strictEqual(r.status, 0, 'start exited ' + r.status + ': ' + r.out.slice(-300));
        assert.ok(/Seeded starter brain/.test(r.out), 'seed did not run: ' + r.out.slice(-300));
        const brainDir = path.join(r.cwd, 'models', 'private', 'encseed');
        for (const f of ['identity.md', 'goals.md', 'start.md', 'lessons.md']) {
            const raw = fs.readFileSync(path.join(brainDir, f), 'utf8');
            assert.ok(raw.startsWith(BRAIN_SEAL_PREFIX), f + ' was seeded in PLAINTEXT under encryption on');
        }
        const identityRaw = fs.readFileSync(path.join(brainDir, 'identity.md'), 'utf8');
        assert.ok(!identityRaw.includes('NAME: encseed'), 'the sealed seed file leaks the plaintext identity');
        const store = new Storage.FileStorage({ basePath: path.join(r.cwd, 'models'), encrypt: true, encryptKey: KEY });
        const identity = store.read('private/encseed/identity.md');
        assert.ok(identity && identity.includes('NAME: encseed'), 'the sealed identity did not open back to its content');
    } finally { cleanup(r.cwd); }
});

pin('E7 control: same seed with encryption off still writes plaintext', () => {
    const r = runSeed({});
    try {
        assert.strictEqual(r.signal, null, 'start child killed by ' + r.signal);
        assert.strictEqual(r.status, 0, 'start exited ' + r.status + ': ' + r.out.slice(-300));
        const identityPath = path.join(r.cwd, 'models', 'private', 'encseed', 'identity.md');
        const raw = fs.readFileSync(identityPath, 'utf8');
        assert.ok(!raw.startsWith(BRAIN_SEAL_PREFIX), 'plaintext posture changed: seed is sealed with encryption off');
        assert.ok(raw.includes('NAME: encseed'), 'plaintext seed lost its content');
    } finally { cleanup(r.cwd); }
});

pin('E8 seed with encryption on and no key skips loudly and writes no plaintext', () => {
    const r = runSeed({ VANT_STORAGE_ENCRYPT: '1' });
    try {
        assert.strictEqual(r.signal, null, 'start child killed by ' + r.signal);
        const identityPath = path.join(r.cwd, 'models', 'private', 'encseed', 'identity.md');
        assert.ok(!fs.existsSync(identityPath), 'seed wrote identity.md in plaintext with no key');
        assert.ok(/Starter brain seed skipped/.test(r.out), 'no skip receipt: ' + r.out.slice(-300));
        assert.ok(/no key|VANT_STORAGE_KEY/i.test(r.out), 'the skip receipt did not name the missing key: ' + r.out.slice(-300));
    } finally { cleanup(r.cwd); }
});

setEnv(false);
console.log('\n' + results.passed + ' passed, ' + results.failed + ' failed\n');
process.exit(results.failed ? 1 : 0);
