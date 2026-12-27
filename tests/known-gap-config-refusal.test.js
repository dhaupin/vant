#!/usr/bin/env node
/**
 * Known-gaps pin: config accessors must not swallow an encryption-on storage
 * refusal and report an unreadable auth-keyed install as OPEN.
 *
 *   C1  under encryption-on, plaintext brain config makes resolveAuthKey(),
 *       mcpApiKey() and mcpRequireKey() throw the typed migration refusal
 *   C2  Auth.validateApiKey() propagates that refusal instead of admitting the
 *       request through the "no key configured" dev posture
 *   C3  control: a sealed brain config is readable by the same accessors
 *   C4  control: an absent config still reads as absent under encryption-on
 *   C5  control: encryption-off plaintext config keeps its persisted values
 *
 * Run: node tests/known-gap-config-refusal.test.js
 */

'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const CODE = 'STORAGE_BRAIN_PLAINTEXT_MIGRATION_REQUIRED';
const KEY = 'known-gap-config-refusal-key';
const SECRET = 'persisted-test-secret';

let passed = 0;
let failed = 0;
function pin(name, fn) {
    try {
        fn();
        passed++;
        console.log('  \u2713 ' + name);
    } catch (e) {
        failed++;
        console.log('  \u2717 ' + name + ': ' + String((e && e.message) || e).split('\n')[0]);
    }
}

function tmpDir(tag) {
    return fs.mkdtempSync(path.join(os.tmpdir(), 'vant-config-refusal-' + tag + '-'));
}
function cleanup(dir) {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch (e) { /* best effort */ }
}
function baseEnv(encrypt) {
    const env = Object.assign({}, process.env, { VANT_GATE_QUIET: '1' });
    delete env.VANT_AUTH_KEY;
    delete env.VANT_API_KEY;
    delete env.VANT_MCP_API_KEY;
    delete env.VANT_MCP_REQUIRE_KEY;
    delete env.VANT_BRAIN;
    delete env.VANT_KEYCHAIN;
    delete env.VANT_STORAGE_ENCRYPT;
    delete env.VANT_STORAGE_KEY;
    if (encrypt) {
        env.VANT_STORAGE_ENCRYPT = '1';
        env.VANT_STORAGE_KEY = KEY;
    }
    return env;
}
function runChild(cwd, env, body) {
    const script = `
        const out = {};
        const config = require(${JSON.stringify(path.join(ROOT, 'lib', 'config.js'))});
        const attempt = (fn) => {
            try { return { ok: true, value: fn() }; }
            catch (e) { return { ok: false, code: e && e.code, message: e && e.message }; }
        };
        (async () => { ${body} })().then((res) => {
            process.stdout.write('CR:' + JSON.stringify(res));
        }).catch((e) => {
            process.stdout.write('CR:' + JSON.stringify({ crashed: true, message: e && e.message }));
        });
    `;
    const r = spawnSync(process.execPath, ['-e', script], {
        cwd, encoding: 'utf8', timeout: 30000, killSignal: 'SIGKILL', env
    });
    assert.strictEqual(r.signal, null, 'child killed by ' + r.signal);
    assert.strictEqual(r.status, 0, 'child exited ' + r.status + ': ' + r.stderr + ' / ' + r.stdout);
    const line = String(r.stdout || '').split('\n').find((l) => l.startsWith('CR:'));
    assert.ok(line, 'child printed no result: ' + r.stdout + ' / ' + r.stderr);
    return JSON.parse(line.slice(3));
}
function writePlainConfig(cwd) {
    const dir = path.join(cwd, 'models', 'private', 'vant');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({
        mcp: { apiKey: SECRET, requireKey: 'true' }
    }));
    return dir;
}

console.log('\n=== known-gap config refusal pins ===\n');

pin('C1 encryption-on plaintext config makes the auth accessors throw typed', () => {
    const cwd = tmpDir('c1');
    try {
        writePlainConfig(cwd);
        const out = runChild(cwd, baseEnv(true), `
            return {
                direct: attempt(() => config.loadBrainConfig('vant')),
                authKey: attempt(() => config.resolveAuthKey()),
                mcpApiKey: attempt(() => config.mcpApiKey()),
                mcpRequireKey: attempt(() => config.mcpRequireKey())
            };
        `);
        assert.strictEqual(out.crashed, undefined, 'child crashed: ' + out.message);
        for (const name of ['direct', 'authKey', 'mcpApiKey', 'mcpRequireKey']) {
            assert.strictEqual(out[name] && out[name].ok, false, name + ' did not refuse: ' + JSON.stringify(out[name]));
            assert.strictEqual(out[name].code, CODE, name + ' wrong code: ' + JSON.stringify(out[name]));
            assert.ok(/migrateAtRest/.test(String(out[name].message)), name + ' refusal does not name migrateAtRest: ' + out[name].message);
        }
    } finally { cleanup(cwd); }
});

pin('C2 Auth.validateApiKey propagates the refusal instead of admitting OPEN', () => {
    const cwd = tmpDir('c2');
    try {
        writePlainConfig(cwd);
        const out = runChild(cwd, baseEnv(true), `
            const { Auth } = require(${JSON.stringify(path.join(ROOT, 'lib', 'auth.js'))});
            return attempt(() => new Auth({ apiKeyRequired: true }).validateApiKey('wrong'));
        `);
        assert.strictEqual(out.crashed, undefined, 'child crashed: ' + out.message);
        assert.strictEqual(out.ok, false, 'validateApiKey admitted on an unreadable config: ' + JSON.stringify(out));
        assert.strictEqual(out.code, CODE, 'wrong refusal code: ' + JSON.stringify(out));
    } finally { cleanup(cwd); }
});

pin('C3 control: sealed brain config is readable by the auth accessors', () => {
    const cwd = tmpDir('c3');
    try {
        writePlainConfig(cwd);
        const setupEnv = baseEnv(true);
        const setupScript = `
            const Storage = require(${JSON.stringify(path.join(ROOT, 'lib', 'storage.js'))});
            const path = require('path');
            const fs = require('fs');
            const models = path.resolve('models');
            const rel = 'private/vant/config.json';
            const store = new Storage.FileStorage({ basePath: models });
            store.write(rel, fs.readFileSync(path.join(models, rel), 'utf8'));
            process.stdout.write('sealed');
        `;
        const sealed = spawnSync(process.execPath, ['-e', setupScript], {
            cwd, encoding: 'utf8', timeout: 30000, killSignal: 'SIGKILL', env: setupEnv
        });
        assert.strictEqual(sealed.status, 0, 'seal setup failed: ' + sealed.stderr);
        const out = runChild(cwd, baseEnv(true), `
            return {
                authKey: attempt(() => config.resolveAuthKey()),
                mcpApiKey: attempt(() => config.mcpApiKey()),
                mcpRequireKey: attempt(() => config.mcpRequireKey())
            };
        `);
        assert.strictEqual(out.crashed, undefined, 'child crashed: ' + out.message);
        assert.strictEqual(out.authKey.ok, true, 'sealed resolveAuthKey refused: ' + JSON.stringify(out.authKey));
        assert.strictEqual(out.authKey.value, SECRET);
        assert.strictEqual(out.mcpApiKey.ok, true, 'sealed mcpApiKey refused: ' + JSON.stringify(out.mcpApiKey));
        assert.strictEqual(out.mcpApiKey.value, SECRET);
        assert.strictEqual(out.mcpRequireKey.ok, true, 'sealed mcpRequireKey refused: ' + JSON.stringify(out.mcpRequireKey));
        assert.strictEqual(out.mcpRequireKey.value, 'true');
    } finally { cleanup(cwd); }
});

pin('C4 control: an absent config still reads as absent under encryption-on', () => {
    const cwd = tmpDir('c4');
    try {
        const out = runChild(cwd, baseEnv(true), `
            return {
                authKey: attempt(() => config.resolveAuthKey()),
                mcpApiKey: attempt(() => config.mcpApiKey()),
                mcpRequireKey: attempt(() => config.mcpRequireKey())
            };
        `);
        assert.strictEqual(out.crashed, undefined, 'child crashed: ' + out.message);
        assert.strictEqual(out.authKey.ok, true, 'absent resolveAuthKey refused: ' + JSON.stringify(out.authKey));
        assert.strictEqual(out.authKey.value, null);
        assert.strictEqual(out.mcpApiKey.ok, true, 'absent mcpApiKey refused: ' + JSON.stringify(out.mcpApiKey));
        assert.strictEqual(out.mcpApiKey.value, null);
        assert.strictEqual(out.mcpRequireKey.ok, true, 'absent mcpRequireKey refused: ' + JSON.stringify(out.mcpRequireKey));
        assert.strictEqual(out.mcpRequireKey.value, 'false');
    } finally { cleanup(cwd); }
});

pin('C5 control: encryption-off plaintext config keeps its persisted values', () => {
    const cwd = tmpDir('c5');
    try {
        writePlainConfig(cwd);
        const out = runChild(cwd, baseEnv(false), `
            return {
                authKey: attempt(() => config.resolveAuthKey()),
                mcpApiKey: attempt(() => config.mcpApiKey()),
                mcpRequireKey: attempt(() => config.mcpRequireKey())
            };
        `);
        assert.strictEqual(out.crashed, undefined, 'child crashed: ' + out.message);
        assert.strictEqual(out.authKey.ok, true, 'plaintext resolveAuthKey refused: ' + JSON.stringify(out.authKey));
        assert.strictEqual(out.authKey.value, SECRET);
        assert.strictEqual(out.mcpApiKey.ok, true, 'plaintext mcpApiKey refused: ' + JSON.stringify(out.mcpApiKey));
        assert.strictEqual(out.mcpApiKey.value, SECRET);
        assert.strictEqual(out.mcpRequireKey.ok, true, 'plaintext mcpRequireKey refused: ' + JSON.stringify(out.mcpRequireKey));
        assert.strictEqual(out.mcpRequireKey.value, 'true');
    } finally { cleanup(cwd); }
});

console.log('\n' + passed + ' passed, ' + failed + ' failed\n');
process.exit(failed ? 1 : 0);
