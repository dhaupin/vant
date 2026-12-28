#!/usr/bin/env node
/**
 * Known-gaps pin: fresh installs encrypt at rest by default (T1182-VANT-1YS3F).
 *
 * The known-gaps row says a stock install stores the brain as plaintext because
 * no key is required at boot. For a fresh install `vant init` now mints a
 * distinct VANT_STORAGE_KEY, writes VANT_STORAGE_ENCRYPT=required, and the CLI
 * loads `.env` safely so the posture takes effect. Existing installs without
 * `.env` keep the documented plaintext default.
 *
 *   D1  fresh init writes distinct 64-hex token/storage keys + required (0600)
 *       and seals the initial config; rerun keeps both values
 *   D2  explicit VANT_STORAGE_ENCRYPT is preserved on rerun (not overwritten)
 *   D3  loader: simple KEY=VALUE + export/quotes, process.env wins, idempotent
 *   D4  loader safety: symlink, loose mode and malformed lines are skipped with
 *       non-secret warnings; no value appears in the return or warnings
 *   D5  bin/vant.js loads .env before the dispatched child sees the environment
 *   D6  fresh init + `vant start` enforces required and seals seed + state
 *   D7  required with missing key in .env still refuses start typed, no writes
 *   D8  malformed VANT_STORAGE_ENCRYPT in .env fails closed CONFIG_INVALID
 *   D9  legacy no-.env start and direct library storage stay plaintext
 *   D10 `vant init --encrypt-existing` seals an existing plaintext tree, mints
 *       distinct keys, writes required (0600) and round-trips under that key
 *   D11 rerunning --encrypt-existing is idempotent (keys kept, no double-seal)
 *   D12 explicit off/0/false/empty VANT_STORAGE_ENCRYPT refuses exit 1 and
 *       leaves .env, brain files and config.ini untouched
 *   D13 plain rerun keeps the legacy tree plaintext and points at the flag
 *
 * (T1190-VANT-7QBTD) The migration path closes the "existing plaintext tree
 * whose vant init rerun leaves the posture unset" residual.
 *
 * Run: node tests/known-gap-encryption-default.test.js
 */

'use strict';

// (T1205-VANT-Z1KKV) This suite pins legacy at-rest storage behavior and does
// not configure a sandbox; opt into the legacy gate posture explicitly.
process.env.VANT_GATE_STRICT = process.env.VANT_GATE_STRICT ?? '0';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const INIT = path.join(ROOT, 'bin', 'init.js');
const START = path.join(ROOT, 'bin', 'start.js');
const VANT = path.join(ROOT, 'bin', 'vant.js');
const PRIMITIVES = path.join(ROOT, 'lib', 'primitives.js');
const Storage = require(path.join(ROOT, 'lib', 'storage.js'));
const { BRAIN_SEAL_PREFIX, unsealBrainContent } = require(path.join(ROOT, 'lib', 'storage', 'shared.js'));
const CODE_REQUIRED = 'STORAGE_ENCRYPT_KEY_REQUIRED';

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
function tmpDir(prefix) {
    return fs.mkdtempSync(path.join(os.tmpdir(), 'vant-enc-default-' + prefix + '-'));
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
function cleanEnv(overrides = {}) {
    const env = Object.assign({}, process.env, {
        VANT_BRAIN: '',
        VANT_GATE_QUIET: '1'
    });
    for (const key of ['VANT_STORAGE_ENCRYPT', 'VANT_STORAGE_KEY', 'VANT_TOKEN_SECRET', 'VANT_LOG_LEVEL']) delete env[key];
    return Object.assign(env, overrides);
}
function runInit(cwd, envOverrides = {}, extraArgs = []) {
    const home = tmpDir('home');
    const r = spawnSync(process.execPath, [INIT, '--yes'].concat(extraArgs), {
        cwd,
        encoding: 'utf8',
        timeout: 120000,
        killSignal: 'SIGKILL',
        env: cleanEnv(Object.assign({ HOME: home }, envOverrides))
    });
    cleanup(home);
    return { status: r.status, signal: r.signal, out: String(r.stdout || '') + String(r.stderr || '') };
}
function makeLegacyTree(cwd) {
    const identity = path.join(cwd, 'models', 'private', 'vant', 'identity.md');
    const audit = path.join(cwd, 'models', 'audit-rotate', 'audit-1.json');
    fs.mkdirSync(path.dirname(identity), { recursive: true });
    fs.mkdirSync(path.dirname(audit), { recursive: true });
    const identityText = 'NAME: legacy\nPURPOSE: plaintext install\n';
    const auditText = '{"row":1,"action":"legacy"}\n';
    fs.writeFileSync(identity, identityText);
    fs.writeFileSync(audit, auditText);
    return { identity, identityText, audit, auditText };
}
function envMap(cwd) {
    const text = fs.readFileSync(path.join(cwd, '.env'), 'utf8');
    const out = {};
    for (const line of text.split(/\r?\n/)) {
        const m = /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/.exec(line.trim());
        if (m) out[m[1]] = m[2];
    }
    return out;
}
function makeStubs() {
    const dir = tmpDir('stub');
    const health = path.join(dir, 'health.js');
    const sync = path.join(dir, 'sync.js');
    fs.writeFileSync(health, 'process.exit(0);\n');
    fs.writeFileSync(sync, 'process.exit(0);\n');
    return { dir, health, sync };
}
function runStart(cwd, envOverrides = {}) {
    const stubs = makeStubs();
    const env = cleanEnv(Object.assign({
        VANT_START_HEALTH_BIN: stubs.health,
        VANT_START_SYNC_BIN: stubs.sync
    }, envOverrides));
    const r = spawnSync(process.execPath, [START, '--no-migrate', '--seed-starter', '--brain-name', 'encseed'], {
        cwd,
        encoding: 'utf8',
        timeout: 60000,
        killSignal: 'SIGKILL',
        env
    });
    cleanup(stubs.dir);
    return { status: r.status, signal: r.signal, out: String(r.stdout || '') + String(r.stderr || '') };
}
function runNode(cwd, script, envOverrides = {}) {
    const r = spawnSync(process.execPath, ['-e', script], {
        cwd,
        encoding: 'utf8',
        timeout: 60000,
        killSignal: 'SIGKILL',
        env: cleanEnv(envOverrides)
    });
    const out = String(r.stdout || '');
    const err = String(r.stderr || '');
    assert.strictEqual(r.signal, null, 'child killed by ' + r.signal + ': ' + err.slice(0, 300));
    assert.strictEqual(r.status, 0, 'child exited ' + r.status + ': ' + (err + out).slice(0, 700));
    const line = out.split('\n').find((l) => l.startsWith('RESULT '));
    assert.ok(line, 'child printed no RESULT line: ' + (out + err).slice(0, 500));
    return JSON.parse(line.slice('RESULT '.length));
}

console.log('\n=== known-gap encryption default for fresh installs (T1182-VANT-1YS3F) ===\n');

pin('D1 fresh init writes distinct keys + required, seals config, and rerun keeps both', () => {
    const cwd = tmpDir('fresh');
    try {
        const first = runInit(cwd);
        assert.strictEqual(first.signal, null, 'init killed by ' + first.signal);
        assert.strictEqual(first.status, 0, 'init exited ' + first.status + ': ' + first.out.slice(-500));
        const env = envMap(cwd);
        assert.ok(/^[0-9a-f]{64}$/.test(env.VANT_TOKEN_SECRET || ''), 'token key missing or not 64 hex');
        assert.ok(/^[0-9a-f]{64}$/.test(env.VANT_STORAGE_KEY || ''), 'storage key missing or not 64 hex');
        assert.notStrictEqual(env.VANT_STORAGE_KEY, env.VANT_TOKEN_SECRET, 'keys are equal');
        assert.ok(/^[0-9a-f]{64}$/.test(env.VANT_AUDIT_HEAD_SECRET || ''), 'audit-head key missing or not 64 hex');
        assert.notStrictEqual(env.VANT_AUDIT_HEAD_SECRET, env.VANT_TOKEN_SECRET, 'audit-head key equals token key');
        assert.notStrictEqual(env.VANT_AUDIT_HEAD_SECRET, env.VANT_STORAGE_KEY, 'audit-head key equals storage key');
        assert.strictEqual(env.VANT_STORAGE_ENCRYPT, 'required', 'required posture not written');
        assert.strictEqual(fs.statSync(path.join(cwd, '.env')).mode & 0o777, 0o600, '.env mode is not 0600');
        assert.ok(!first.out.includes(env.VANT_TOKEN_SECRET) && !first.out.includes(env.VANT_STORAGE_KEY)
            && !first.out.includes(env.VANT_AUDIT_HEAD_SECRET), 'init output leaked a key value');
        const cfg = path.join(cwd, 'models', 'private', 'vant', 'config.json');
        assert.ok(fs.existsSync(cfg), 'init did not write the brain config');
        assert.ok(fs.readFileSync(cfg, 'utf8').startsWith(BRAIN_SEAL_PREFIX), 'fresh init left config.json plaintext');
        const again = runInit(cwd);
        assert.strictEqual(again.status, 0, 'rerun exited ' + again.status + ': ' + again.out.slice(-400));
        const after = envMap(cwd);
        assert.strictEqual(after.VANT_TOKEN_SECRET, env.VANT_TOKEN_SECRET, 'rerun rotated token key');
        assert.strictEqual(after.VANT_STORAGE_KEY, env.VANT_STORAGE_KEY, 'rerun rotated storage key');
        assert.strictEqual(after.VANT_AUDIT_HEAD_SECRET, env.VANT_AUDIT_HEAD_SECRET, 'rerun rotated audit-head key');
        assert.strictEqual(after.VANT_STORAGE_ENCRYPT, 'required', 'rerun changed the posture');
    } finally { cleanup(cwd); }
});

pin('D2 rerun preserves an existing explicit VANT_STORAGE_ENCRYPT setting', () => {
    const cwd = tmpDir('preserve');
    try {
        fs.writeFileSync(path.join(cwd, '.env'),
            'VANT_TOKEN_SECRET=' + 'a'.repeat(64) + '\n' +
            'VANT_STORAGE_KEY=' + 'b'.repeat(64) + '\n' +
            'VANT_STORAGE_ENCRYPT=0\n', { mode: 0o600 });
        const r = runInit(cwd);
        assert.strictEqual(r.status, 0, 'init exited ' + r.status + ': ' + r.out.slice(-400));
        const env = envMap(cwd);
        assert.strictEqual(env.VANT_TOKEN_SECRET, 'a'.repeat(64), 'token key changed');
        assert.strictEqual(env.VANT_STORAGE_KEY, 'b'.repeat(64), 'storage key changed');
        assert.strictEqual(env.VANT_STORAGE_ENCRYPT, '0', 'explicit posture was overwritten');
        const count = (fs.readFileSync(path.join(cwd, '.env'), 'utf8').match(/^VANT_STORAGE_ENCRYPT=/gm) || []).length;
        assert.strictEqual(count, 1, 'duplicate VANT_STORAGE_ENCRYPT lines written');
    } finally { cleanup(cwd); }
});

pin('D3 loader parses simple pairs, existing env wins, and repeat load is idempotent', () => {
    const cwd = tmpDir('loader');
    try {
        fs.writeFileSync(path.join(cwd, '.env'),
            '# comment\n' +
            '\n' +
            'VANT_TEST_ALPHA=one\n' +
            'export VANT_TEST_BETA="two words"\n' +
            'VANT_TEST_GAMMA=\'three\'\n' +
            'VANT_TEST_EMPTY=\n' +
            'VANT_TEST_ALPHA=duplicate\n', { mode: 0o600 });
        const out = runNode(cwd, `
            const { loadEnvFile } = require(${JSON.stringify(PRIMITIVES)});
            const env = {};
            const warnings = [];
            const first = loadEnvFile({ cwd: process.cwd(), env, warn: (m) => warnings.push(m) });
            const second = loadEnvFile({ cwd: process.cwd(), env, warn: (m) => warnings.push(m) });
            const winner = loadEnvFile({ cwd: process.cwd(), env: { VANT_TEST_ALPHA: 'pre-set' }, warn: () => {} });
            process.stdout.write('RESULT ' + JSON.stringify({
                alpha: env.VANT_TEST_ALPHA, beta: env.VANT_TEST_BETA, gamma: env.VANT_TEST_GAMMA,
                emptySet: Object.prototype.hasOwnProperty.call(env, 'VANT_TEST_EMPTY'),
                first: { ok: first.ok, loaded: first.loaded, existing: first.existing },
                secondLoaded: second.loaded,
                winnerLoaded: winner.loaded, winnerExisting: winner.existing,
                warnings
            }) + '\\n');
        `);
        assert.strictEqual(out.alpha, 'one');
        assert.strictEqual(out.beta, 'two words');
        assert.strictEqual(out.gamma, 'three');
        assert.strictEqual(out.emptySet, false, 'empty value should be skipped');
        assert.deepStrictEqual(out.first.loaded, ['VANT_TEST_ALPHA', 'VANT_TEST_BETA', 'VANT_TEST_GAMMA']);
        assert.deepStrictEqual(out.secondLoaded, [], 'repeat load was not idempotent');
        assert.deepStrictEqual(out.winnerLoaded, ['VANT_TEST_BETA', 'VANT_TEST_GAMMA']);
        assert.deepStrictEqual(out.winnerExisting, ['VANT_TEST_ALPHA']);
        assert.deepStrictEqual(out.first.loaded, ['VANT_TEST_ALPHA', 'VANT_TEST_BETA', 'VANT_TEST_GAMMA']);
    } finally { cleanup(cwd); }
});

pin('D4 loader refuses symlink and loose files, skips malformed lines, never leaks values', () => {
    const cwd = tmpDir('safe');
    const other = tmpDir('target');
    try {
        const secret = 'SUPER_SECRET_VALUE_DO_NOT_PRINT';
        fs.writeFileSync(path.join(other, 'real-env'), 'VANT_TEST_SECRET=' + secret + '\n', { mode: 0o600 });
        fs.symlinkSync(path.join(other, 'real-env'), path.join(cwd, '.env'));
        let out = runNode(cwd, `
            const { loadEnvFile } = require(${JSON.stringify(PRIMITIVES)});
            const env = {}; const warnings = [];
            const r = loadEnvFile({ cwd: process.cwd(), env, warn: (m) => warnings.push(m) });
            process.stdout.write('RESULT ' + JSON.stringify({ r, env, warnings }) + '\\n');
        `);
        assert.strictEqual(out.env.VANT_TEST_SECRET, undefined, 'symlink .env was loaded');
        assert.strictEqual(out.r.reason, 'symlink');
        assert.ok(out.warnings.some((w) => /symlink/.test(w)));
        assert.ok(!JSON.stringify(out).includes(secret), 'symlink warning leaked the secret');

        fs.unlinkSync(path.join(cwd, '.env'));
        fs.writeFileSync(path.join(cwd, '.env'), 'VANT_TEST_SECRET=' + secret + '\n', { mode: 0o644 });
        out = runNode(cwd, `
            const { loadEnvFile } = require(${JSON.stringify(PRIMITIVES)});
            const env = {}; const warnings = [];
            const r = loadEnvFile({ cwd: process.cwd(), env, warn: (m) => warnings.push(m) });
            process.stdout.write('RESULT ' + JSON.stringify({ r, env, warnings }) + '\\n');
        `);
        assert.strictEqual(out.env.VANT_TEST_SECRET, undefined, 'loose-mode .env was loaded');
        assert.strictEqual(out.r.reason, 'mode');
        assert.ok(out.warnings.some((w) => /mode 644/.test(w) && /chmod 600/.test(w)));
        assert.ok(!JSON.stringify(out).includes(secret), 'mode warning leaked the secret');

        fs.chmodSync(path.join(cwd, '.env'), 0o600);
        fs.writeFileSync(path.join(cwd, '.env'),
            'VANT_TEST_SECRET=' + secret + '\n' +
            'NOT A VALID LINE\n' +
            'BAD KEY=' + secret + '\n' +
            'VANT_TEST_QUOTE="unterminated ' + secret + '\n', { mode: 0o600 });
        out = runNode(cwd, `
            const { loadEnvFile } = require(${JSON.stringify(PRIMITIVES)});
            const env = {}; const warnings = [];
            const r = loadEnvFile({ cwd: process.cwd(), env, warn: (m) => warnings.push(m) });
            process.stdout.write('RESULT ' + JSON.stringify({ r, env, warnings }) + '\\n');
        `);
        assert.strictEqual(out.env.VANT_TEST_SECRET, secret, 'valid line not loaded');
        assert.deepStrictEqual(out.r.skipped.map((s) => s.line), [2, 3, 4]);
        assert.ok(out.warnings.some((w) => /line 2/.test(w)) && out.warnings.some((w) => /line 3/.test(w))
            && out.warnings.some((w) => /line 4/.test(w)), 'malformed lines did not name line numbers');
        const visible = JSON.stringify({ r: out.r, warnings: out.warnings });
        assert.ok(!visible.includes(secret), 'loader return/warnings leaked the secret value');
    } finally {
        cleanup(cwd);
        cleanup(other);
    }
});

pin('D5 bin/vant.js loads .env before dispatching a command', () => {
    const cwd = tmpDir('dispatch');
    try {
        fs.writeFileSync(path.join(cwd, '.env'), 'VANT_LOG_LEVEL=debug\n', { mode: 0o600 });
        const r = spawnSync(process.execPath, [VANT, 'config', 'get', 'log.level'], {
            cwd,
            encoding: 'utf8',
            timeout: 60000,
            killSignal: 'SIGKILL',
            env: cleanEnv()
        });
        const out = String(r.stdout || '') + String(r.stderr || '');
        assert.strictEqual(r.status, 0, 'dispatched config get exited ' + r.status + ': ' + out.slice(-400));
        assert.ok(/log\.level=debug/.test(out), 'dispatched command did not see .env value: ' + out.slice(-400));
    } finally { cleanup(cwd); }
});

pin('D6 fresh init + vant start enforces required and seals seed + state', () => {
    const cwd = tmpDir('start');
    try {
        const init = runInit(cwd);
        assert.strictEqual(init.status, 0, 'init exited ' + init.status + ': ' + init.out.slice(-400));
        const env = envMap(cwd);
        const r = runStart(cwd);
        assert.strictEqual(r.signal, null, 'start killed by ' + r.signal);
        assert.strictEqual(r.status, 0, 'start exited ' + r.status + ': ' + r.out.slice(-500));
        assert.ok(/Seeded starter brain/.test(r.out), 'seed did not run: ' + r.out.slice(-300));
        const brainDir = path.join(cwd, 'models', 'private', 'encseed');
        for (const f of ['identity.md', 'goals.md', 'start.md', 'lessons.md']) {
            const raw = fs.readFileSync(path.join(brainDir, f), 'utf8');
            assert.ok(raw.startsWith(BRAIN_SEAL_PREFIX), f + ' was written plaintext under fresh required default');
        }
        const statePath = path.join(cwd, 'models', 'state.json');
        assert.ok(fs.existsSync(statePath), 'models/state.json was not written');
        assert.ok(fs.readFileSync(statePath, 'utf8').startsWith(BRAIN_SEAL_PREFIX), 'state.json was written plaintext');
        const store = new Storage.FileStorage({ basePath: path.join(cwd, 'models'), encrypt: true, encryptKey: env.VANT_STORAGE_KEY });
        const identity = store.read('private/encseed/identity.md');
        assert.ok(identity && identity.includes('NAME: encseed'), 'sealed identity did not decrypt with the init key');
    } finally { cleanup(cwd); }
});

pin('D7 required with missing key in .env refuses start typed and writes nothing', () => {
    const cwd = tmpDir('missing');
    try {
        fs.writeFileSync(path.join(cwd, '.env'), 'VANT_STORAGE_ENCRYPT=required\n', { mode: 0o600 });
        const r = runStart(cwd);
        assert.strictEqual(r.signal, null, 'start killed by ' + r.signal);
        assert.strictEqual(r.status, 1, 'start did not exit 1: ' + r.out.slice(-300));
        assert.ok(new RegExp(CODE_REQUIRED).test(r.out), 'start did not name ' + CODE_REQUIRED + ': ' + r.out.slice(-300));
        assert.ok(/VANT_STORAGE_KEY/.test(r.out), 'refusal did not name VANT_STORAGE_KEY');
        assert.deepStrictEqual(filesUnder(cwd).filter((f) => f !== '.env'), [],
            'start wrote files before refusing: ' + filesUnder(cwd).join(', '));
    } finally { cleanup(cwd); }
});

pin('D8 malformed VANT_STORAGE_ENCRYPT in .env fails closed CONFIG_INVALID', () => {
    const cwd = tmpDir('invalid');
    try {
        fs.writeFileSync(path.join(cwd, '.env'), 'VANT_STORAGE_ENCRYPT=yes\nVANT_STORAGE_KEY=' + 'c'.repeat(64) + '\n', { mode: 0o600 });
        const r = runStart(cwd);
        assert.strictEqual(r.status, 1, 'start accepted invalid .env posture: ' + r.out.slice(-300));
        assert.ok(/CONFIG_INVALID/.test(r.out), 'start did not name CONFIG_INVALID: ' + r.out.slice(-300));
        assert.ok(/VANT_STORAGE_ENCRYPT/.test(r.out), 'start did not name the invalid variable');
        assert.deepStrictEqual(filesUnder(cwd).filter((f) => f !== '.env'), [],
            'start wrote files under invalid posture: ' + filesUnder(cwd).join(', '));
    } finally { cleanup(cwd); }
});

pin('D9 legacy no-.env start and direct storage stay plaintext', () => {
    const cwd = tmpDir('legacy');
    const storeDir = tmpDir('store');
    try {
        const r = runStart(cwd);
        assert.strictEqual(r.signal, null, 'start killed by ' + r.signal);
        assert.strictEqual(r.status, 0, 'legacy start exited ' + r.status + ': ' + r.out.slice(-400));
        const identityPath = path.join(cwd, 'models', 'private', 'encseed', 'identity.md');
        const raw = fs.readFileSync(identityPath, 'utf8');
        assert.ok(!raw.startsWith(BRAIN_SEAL_PREFIX), 'no-.env install changed to sealed unexpectedly');
        assert.ok(raw.includes('NAME: encseed'), 'plaintext seed lost its content');

        const out = runNode(storeDir, `
            const Storage = require(${JSON.stringify(path.join(ROOT, 'lib', 'storage.js'))});
            const store = new Storage.FileStorage({ basePath: 'models' });
            store.write('legacy.md', 'plaintext body');
            process.stdout.write('RESULT ' + JSON.stringify({ text: store.read('legacy.md') }) + '\\n');
        `);
        assert.strictEqual(out.text, 'plaintext body');
        assert.strictEqual(fs.readFileSync(path.join(storeDir, 'models', 'legacy.md'), 'utf8'), 'plaintext body');
    } finally {
        cleanup(cwd);
        cleanup(storeDir);
    }
});

pin('D10 --encrypt-existing seals an existing plaintext tree and writes required plus distinct keys (0600)', () => {
    const cwd = tmpDir('migrate');
    try {
        const tree = makeLegacyTree(cwd);
        const r = runInit(cwd, {}, ['--encrypt-existing']);
        assert.strictEqual(r.signal, null, 'init killed by ' + r.signal);
        assert.strictEqual(r.status, 0, 'init exited ' + r.status + ': ' + r.out.slice(-600));
        const env = envMap(cwd);
        assert.ok(/^[0-9a-f]{64}$/.test(env.VANT_TOKEN_SECRET || ''), 'token key missing or not 64 hex');
        assert.ok(/^[0-9a-f]{64}$/.test(env.VANT_STORAGE_KEY || ''), 'storage key missing or not 64 hex');
        assert.ok(/^[0-9a-f]{64}$/.test(env.VANT_AUDIT_HEAD_SECRET || ''), 'audit-head key missing or not 64 hex');
        assert.notStrictEqual(env.VANT_STORAGE_KEY, env.VANT_TOKEN_SECRET, 'storage key equals token key');
        assert.notStrictEqual(env.VANT_AUDIT_HEAD_SECRET, env.VANT_TOKEN_SECRET, 'audit-head key equals token key');
        assert.notStrictEqual(env.VANT_AUDIT_HEAD_SECRET, env.VANT_STORAGE_KEY, 'audit-head key equals storage key');
        assert.strictEqual(env.VANT_STORAGE_ENCRYPT, 'required', 'required posture not written');
        assert.strictEqual(fs.statSync(path.join(cwd, '.env')).mode & 0o777, 0o600, '.env mode is not 0600');
        assert.ok(!r.out.includes(env.VANT_STORAGE_KEY) && !r.out.includes(env.VANT_TOKEN_SECRET)
            && !r.out.includes(env.VANT_AUDIT_HEAD_SECRET), 'init output leaked a key value');
        const sealedIdentity = fs.readFileSync(tree.identity, 'utf8');
        assert.ok(sealedIdentity.startsWith(BRAIN_SEAL_PREFIX), 'legacy brain file was not sealed');
        assert.strictEqual(unsealBrainContent(sealedIdentity, env.VANT_STORAGE_KEY), tree.identityText,
            'sealed legacy brain file did not round-trip under the minted key');
        const sealedAudit = fs.readFileSync(tree.audit, 'utf8');
        assert.ok(sealedAudit.startsWith(BRAIN_SEAL_PREFIX), 'legacy audit archive was not sealed');
        assert.strictEqual(unsealBrainContent(sealedAudit, env.VANT_STORAGE_KEY), tree.auditText,
            'sealed audit archive did not round-trip under the minted key');
        assert.ok(/existing install switched to encryption at rest/.test(r.out), 'summary did not say the posture switched');
        assert.ok(/existing tree sealed under encryption at rest/.test(r.out), 'summary did not report the migration');
    } finally { cleanup(cwd); }
});

pin('D11 --encrypt-existing rerun is idempotent: keys kept, no double-seal', () => {
    const cwd = tmpDir('migrate-again');
    try {
        const tree = makeLegacyTree(cwd);
        const first = runInit(cwd, {}, ['--encrypt-existing']);
        assert.strictEqual(first.status, 0, 'first init exited ' + first.status + ': ' + first.out.slice(-500));
        const before = envMap(cwd);
        const sealedBefore = fs.readFileSync(tree.identity, 'utf8');
        const again = runInit(cwd, {}, ['--encrypt-existing']);
        assert.strictEqual(again.signal, null, 'rerun killed by ' + again.signal);
        assert.strictEqual(again.status, 0, 'rerun exited ' + again.status + ': ' + again.out.slice(-500));
        const after = envMap(cwd);
        assert.strictEqual(after.VANT_STORAGE_KEY, before.VANT_STORAGE_KEY, 'rerun rotated the storage key');
        assert.strictEqual(after.VANT_TOKEN_SECRET, before.VANT_TOKEN_SECRET, 'rerun rotated the token key');
        assert.strictEqual(after.VANT_AUDIT_HEAD_SECRET, before.VANT_AUDIT_HEAD_SECRET, 'rerun rotated the audit-head key');
        assert.strictEqual(after.VANT_STORAGE_ENCRYPT, 'required', 'rerun changed the posture');
        const count = (fs.readFileSync(path.join(cwd, '.env'), 'utf8').match(/^VANT_STORAGE_ENCRYPT=/gm) || []).length;
        assert.strictEqual(count, 1, 'duplicate VANT_STORAGE_ENCRYPT lines written');
        const sealedAfter = fs.readFileSync(tree.identity, 'utf8');
        assert.strictEqual(sealedAfter, sealedBefore, 'rerun rewrote a sealed file');
        assert.strictEqual(unsealBrainContent(sealedAfter, after.VANT_STORAGE_KEY), tree.identityText);
        assert.ok(/sealed 0, already sealed [1-9]/.test(again.out), 'rerun did not report already-sealed files: ' + again.out.slice(-400));
        assert.ok(!again.out.includes(after.VANT_STORAGE_KEY), 'rerun leaked the key');
    } finally { cleanup(cwd); }
});

pin('D12 --encrypt-existing refuses explicit disabling posture with exit 1 and changes nothing', () => {
    for (const posture of ['off', '0', 'false', '']) {
        const cwd = tmpDir('migrate-refuse');
        try {
            const tree = makeLegacyTree(cwd);
            const envText = 'VANT_TOKEN_SECRET=' + 'a'.repeat(64) + '\nVANT_STORAGE_ENCRYPT=' + posture + '\n';
            fs.writeFileSync(path.join(cwd, '.env'), envText, { mode: 0o600 });
            const r = runInit(cwd, {}, ['--encrypt-existing']);
            assert.strictEqual(r.signal, null, 'init killed by ' + r.signal);
            assert.strictEqual(r.status, 1, 'posture ' + JSON.stringify(posture) + ' did not exit 1: ' + r.out.slice(-400));
            assert.ok(/refusing --encrypt-existing/.test(r.out), 'refusal not reported: ' + r.out.slice(-300));
            assert.ok(/VANT_STORAGE_ENCRYPT/.test(r.out), 'refusal did not name VANT_STORAGE_ENCRYPT');
            assert.strictEqual(fs.readFileSync(path.join(cwd, '.env'), 'utf8'), envText, '.env changed on refusal');
            assert.strictEqual(fs.readFileSync(tree.identity, 'utf8'), tree.identityText, 'brain file changed on refusal');
            assert.strictEqual(fs.readFileSync(tree.audit, 'utf8'), tree.auditText, 'audit archive changed on refusal');
            assert.ok(!fs.existsSync(path.join(cwd, 'config.ini')), 'config.ini was written before the refusal');
        } finally { cleanup(cwd); }
    }
});

pin('D13 plain rerun keeps a legacy tree plaintext and names --encrypt-existing', () => {
    const cwd = tmpDir('legacy-control');
    try {
        const tree = makeLegacyTree(cwd);
        const r = runInit(cwd);
        assert.strictEqual(r.signal, null, 'init killed by ' + r.signal);
        assert.strictEqual(r.status, 0, 'plain init exited ' + r.status + ': ' + r.out.slice(-500));
        const env = envMap(cwd);
        assert.ok(!Object.prototype.hasOwnProperty.call(env, 'VANT_STORAGE_ENCRYPT'), 'plain rerun wrote a posture');
        assert.strictEqual(fs.readFileSync(tree.identity, 'utf8'), tree.identityText, 'plain rerun sealed a legacy file');
        assert.ok(/vant init --encrypt-existing/.test(r.out), 'plain rerun did not point at the guided flag');
    } finally { cleanup(cwd); }
});

console.log('\n' + passed + ' passed, ' + failed + ' failed\n');
process.exit(failed ? 1 : 0);
