#!/usr/bin/env node
/**
 * Known-gaps pin: encryption-on boot fresh-child ordering (T1164-VANT-72KVE).
 *
 * brain.js and storage/shared.js are mutually dependent. Before this pin,
 * shared.js captured a partial `brain` export at module load. With a
 * state.json present and VANT_STORAGE_ENCRYPT=1, MODELS_PATH() threw
 * "brain.getBrainPath is not a function" during boot, and loading shared.js
 * first hit a raw TypeError instead of the typed plaintext migration refusal.
 *
 *   B1 boot-first, sealed state.json: boot completes, active brain resolves,
 *      and shared.brain exposes the live brain module.
 *   B2 boot-first, plaintext state.json: typed migration refusal with remedy,
 *      no raw TypeError, boot/resolve still complete.
 *   B3 storage/shared-first, sealed state.json: both modules load and resolve
 *      the active brain; shared.brain and path helpers are live.
 *   B4 storage/shared-first, plaintext state.json: typed migration refusal,
 *      migration-error helper callable, no raw TypeError.
 *   B5 control: encryption off boots the custom brain from plaintext state.
 *
 * Run: node tests/known-gap-encryption-boot.test.js
 */

'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const SHARED = path.join(ROOT, 'lib', 'storage', 'shared.js');
const BRAIN = path.join(ROOT, 'lib', 'brain.js');
const BOOT = path.join(ROOT, 'lib', 'boot.js');
const shared = require(SHARED);

const CODE = 'STORAGE_BRAIN_PLAINTEXT_MIGRATION_REQUIRED';
const KEY = 'known-gap-encryption-boot-key';
const POINTER = { stack: ['vant', 'alpha'], currentBrain: 'alpha', neurons: { keep: 1 } };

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

function makeRoot(stateText) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vant-enc-boot-'));
    fs.mkdirSync(path.join(root, 'models', 'private', 'vant', 'lessons'), { recursive: true });
    fs.mkdirSync(path.join(root, 'models', 'private', 'alpha', 'lessons'), { recursive: true });
    if (stateText !== null) {
        fs.writeFileSync(path.join(root, 'models', 'state.json'), stateText);
    }
    return root;
}
function cleanup(dir) {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch (e) { /* best effort */ }
}
function runChild(root, script, encryptionOn) {
    const env = Object.assign({}, process.env, {
        VANT_BRAIN: '',
        VANT_GATE_QUIET: '1'
    });
    if (encryptionOn) {
        env.VANT_STORAGE_ENCRYPT = '1';
        env.VANT_STORAGE_KEY = KEY;
    } else {
        delete env.VANT_STORAGE_ENCRYPT;
        delete env.VANT_STORAGE_KEY;
    }
    const r = spawnSync(process.execPath, ['-e', script], {
        cwd: root, encoding: 'utf8', timeout: 30000, killSignal: 'SIGKILL', env
    });
    const out = String(r.stdout || '');
    const err = String(r.stderr || '');
    assert.strictEqual(r.signal, null, 'child killed by ' + r.signal + ': ' + err.slice(0, 300));
    assert.strictEqual(r.status, 0, 'child exited ' + r.status + ': ' + err.slice(0, 600));
    assert.ok(!/TypeError/.test(err), 'raw TypeError escaped: ' + err.slice(0, 600));
    assert.ok(!/getBrainPath is not a function/.test(err), 'partial brain export escaped: ' + err.slice(0, 600));
    return { out, err, json: out.trim() ? JSON.parse(out) : null };
}
function bootScript() {
    return 'const boot=require(' + JSON.stringify(BOOT) + ');'
        + 'const brain=require(' + JSON.stringify(BRAIN) + ');'
        + 'const shared=require(' + JSON.stringify(SHARED) + ');'
        + 'process.stdout.write(JSON.stringify({'
        + 'bootInit:typeof boot.init,current:brain.currentBrain(),stack:brain.getStack(),'
        + 'sharedBrain:typeof shared.brain.getBrainPath,models:shared.MODELS_PATH(),'
        + 'publicPath:shared.PUBLIC_PATH()'
        + '}));';
}
function storageFirstScript() {
    return 'const shared=require(' + JSON.stringify(SHARED) + ');'
        + 'const brain=require(' + JSON.stringify(BRAIN) + ');'
        + 'process.stdout.write(JSON.stringify({'
        + 'brainFn:typeof shared.brain.getBrainPath,models:shared.MODELS_PATH(),'
        + 'publicPath:shared.PUBLIC_PATH(),current:brain.currentBrain(),stack:brain.getStack(),'
        + 'helperCode:shared.brainPlaintextMigrationError("/tmp/x").code'
        + '}));';
}

const sealedPointer = shared.sealBrainContent(JSON.stringify(POINTER), KEY);
const plaintextPointer = JSON.stringify(POINTER);

console.log('\n=== known-gap encryption boot ordering (T1164-VANT-72KVE) ===\n');

pin('B1 boot-first boots sealed state.json and exposes live shared.brain', () => {
    const root = makeRoot(sealedPointer);
    try {
        const { json, err } = runChild(root, bootScript(), true);
        assert.strictEqual(json.bootInit, 'function', 'boot.init missing');
        assert.strictEqual(json.current, 'alpha', 'sealed pointer did not resolve currentBrain: ' + JSON.stringify(json));
        assert.deepStrictEqual(json.stack, ['vant', 'alpha'], 'sealed pointer lost stack: ' + JSON.stringify(json));
        assert.strictEqual(json.sharedBrain, 'function', 'shared.brain did not expose getBrainPath: ' + JSON.stringify(json));
        assert.ok(/private[\\/]alpha$/.test(json.models), 'MODELS_PATH did not resolve alpha: ' + json.models);
        assert.ok(/^models[\\/]public(?:[\\/].*)?$/.test(json.publicPath), 'PUBLIC_PATH did not resolve: ' + json.publicPath);
        assert.ok(!/migrateAtRest/.test(err), 'sealed boot reported a migration refusal: ' + err.slice(0, 400));
    } finally { cleanup(root); }
});

pin('B2 boot-first refuses plaintext state.json typed without raw TypeError', () => {
    const root = makeRoot(plaintextPointer);
    try {
        const { json, err } = runChild(root, bootScript(), true);
        assert.strictEqual(json.bootInit, 'function', 'boot did not finish after refusal');
        assert.strictEqual(json.current, 'vant', 'plaintext pointer was parsed despite refusal: ' + JSON.stringify(json));
        assert.ok(/Plaintext at-rest file/.test(err), 'no typed plaintext refusal in stderr: ' + err.slice(0, 500));
        assert.ok(/migrateAtRest/.test(err), 'refusal did not name migrateAtRest remedy: ' + err.slice(0, 500));
        assert.strictEqual(json.sharedBrain, 'function', 'shared.brain stayed partial after refusal');
        assert.ok(/private[\\/]vant$/.test(json.models), 'MODELS_PATH did not resolve after refusal: ' + json.models);
    } finally { cleanup(root); }
});

pin('B3 storage/shared-first boots sealed state.json and resolves live modules', () => {
    const root = makeRoot(sealedPointer);
    try {
        const { json, err } = runChild(root, storageFirstScript(), true);
        assert.strictEqual(json.brainFn, 'function', 'shared.brain getter did not resolve live brain: ' + JSON.stringify(json));
        assert.strictEqual(json.current, 'alpha', 'sealed pointer did not resolve currentBrain: ' + JSON.stringify(json));
        assert.deepStrictEqual(json.stack, ['vant', 'alpha'], 'sealed pointer lost stack: ' + JSON.stringify(json));
        assert.ok(/private[\\/]alpha$/.test(json.models), 'MODELS_PATH did not resolve alpha: ' + json.models);
        assert.ok(/^models[\\/]public(?:[\\/].*)?$/.test(json.publicPath), 'PUBLIC_PATH did not resolve: ' + json.publicPath);
        assert.strictEqual(json.helperCode, CODE, 'migration helper code changed: ' + json.helperCode);
        assert.ok(!/migrateAtRest/.test(err), 'sealed storage-first boot reported a migration refusal: ' + err.slice(0, 400));
    } finally { cleanup(root); }
});

pin('B4 storage/shared-first refuses plaintext state.json typed with helper callable', () => {
    const root = makeRoot(plaintextPointer);
    try {
        const { json, err } = runChild(root, storageFirstScript(), true);
        assert.strictEqual(json.brainFn, 'function', 'shared.brain getter did not resolve live brain: ' + JSON.stringify(json));
        assert.strictEqual(json.helperCode, CODE, 'brainPlaintextMigrationError was not callable: ' + JSON.stringify(json));
        assert.strictEqual(json.current, 'vant', 'plaintext pointer was parsed despite refusal: ' + JSON.stringify(json));
        assert.ok(/Plaintext at-rest file/.test(err), 'no typed plaintext refusal in stderr: ' + err.slice(0, 500));
        assert.ok(/migrateAtRest/.test(err), 'refusal did not name migrateAtRest remedy: ' + err.slice(0, 500));
        assert.ok(/private[\\/]vant$/.test(json.models), 'MODELS_PATH did not resolve after refusal: ' + json.models);
    } finally { cleanup(root); }
});

pin('B5 control: encryption off boots the custom brain from plaintext state', () => {
    const root = makeRoot(plaintextPointer);
    try {
        const { json, err } = runChild(root, bootScript(), false);
        assert.strictEqual(json.current, 'alpha', 'plaintext control lost currentBrain: ' + JSON.stringify(json));
        assert.deepStrictEqual(json.stack, ['vant', 'alpha'], 'plaintext control lost stack: ' + JSON.stringify(json));
        assert.ok(/private[\\/]alpha$/.test(json.models), 'control MODELS_PATH did not resolve alpha: ' + json.models);
        assert.ok(!/migrateAtRest/.test(err), 'encryption-off control reported migration refusal: ' + err.slice(0, 400));
    } finally { cleanup(root); }
});

console.log('\n' + results.passed + ' passed, ' + results.failed + ' failed\n');
process.exit(results.failed ? 1 : 0);
