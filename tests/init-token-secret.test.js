#!/usr/bin/env node
/**
 * (#442) `vant init` mints the token signing key, once.
 *
 * Without VANT_TOKEN_SECRET every install runs on an EPHEMERAL in-memory
 * signing key: tokens die on restart (MCP HTTP door, guests, habitat tokens)
 * and the only notice is a warning at first use. init already owns the file
 * secrets live in, so it mints one - idempotently, 0600, and without touching
 * an existing value.
 *
 *   S1  a fresh init leaves a 32-byte VANT_TOKEN_SECRET in .env, mode 0600
 *   S2  a rerun does NOT rotate it (live tokens stay valid)
 *   S3  a token minted before a restart still verifies after one
 *   S4  a different key does NOT verify it (the positive is not a tautology)
 *
 * Run: node tests/init-token-secret.test.js
 */

'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const INIT = path.join(ROOT, 'bin', 'init.js');
const Encrypt = require(path.join(ROOT, 'lib', 'encrypt'));

let passed = 0;
let failed = 0;
function test(name, fn) {
    try {
        fn();
        passed++;
        console.log('  ✓ ' + name);
    } catch (e) {
        failed++;
        console.log('  ✗ ' + name + ': ' + e.message);
    }
}

console.log('\n🔑 INIT TOKEN SECRET (#442)\n');

const RUN = fs.mkdtempSync(path.join(os.tmpdir(), 'vant-init-secret-'));
const HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'vant-init-home-'));

function runInit() {
    const env = { ...process.env, HOME, VANT_GATE_QUIET: '1' };
    // The suite is about a FRESH install in this directory: no ambient pin,
    // no inherited secret.
    delete env.VANT_BRAIN;
    delete env.VANT_BRAIN_SOURCE;
    delete env.VANT_TOKEN_SECRET;
    return spawnSync(process.execPath, [INIT, '--yes'], {
        cwd: RUN,
        env,
        encoding: 'utf8',
        timeout: 120000
    });
}

function envValue(key) {
    const env = fs.readFileSync(path.join(RUN, '.env'), 'utf8');
    const m = new RegExp('^' + key + '=([^\\s#]+)$', 'm').exec(env);
    return m ? m[1] : null;
}
function secretFromEnvFile() {
    return envValue('VANT_TOKEN_SECRET');
}

const first = runInit();

test('S1 a fresh init writes a 32-byte VANT_TOKEN_SECRET into .env, mode 0600', () => {
    assert.strictEqual(first.status, 0, 'init exited ' + first.status + ': ' + (first.stdout || '').slice(-400) + (first.stderr || '').slice(-300));
    const envPath = path.join(RUN, '.env');
    assert.ok(fs.existsSync(envPath), '.env was not written');
    const secret = secretFromEnvFile();
    assert.ok(secret, 'no VANT_TOKEN_SECRET line in .env');
    assert.strictEqual(secret.length, 64, 'expected 32 bytes hex (64 chars), got ' + secret.length);
    assert.ok(/^[0-9a-f]{64}$/.test(secret), 'secret is not hex: ' + secret.slice(0, 8) + '…');
    const mode = fs.statSync(envPath).mode & 0o777;
    assert.strictEqual(mode, 0o600, '.env mode is ' + mode.toString(8) + ', expected 600');
    assert.ok(/VANT_TOKEN_SECRET minted/.test(first.stdout), 'the summary did not say the key was minted');
    const storageKey = envValue('VANT_STORAGE_KEY');
    assert.ok(storageKey, 'no VANT_STORAGE_KEY line in .env');
    assert.ok(/^[0-9a-f]{64}$/.test(storageKey), 'storage key is not 32 bytes hex');
    assert.notStrictEqual(storageKey, secret, 'storage key must differ from the token signing key');
    const auditKey = envValue('VANT_AUDIT_HEAD_SECRET');
    assert.ok(auditKey, 'no VANT_AUDIT_HEAD_SECRET line in .env');
    assert.ok(/^[0-9a-f]{64}$/.test(auditKey), 'audit-head key is not 32 bytes hex');
    assert.notStrictEqual(auditKey, secret, 'audit-head key must differ from the token signing key');
    assert.notStrictEqual(auditKey, storageKey, 'audit-head key must differ from the storage key');
    assert.strictEqual(envValue('VANT_STORAGE_ENCRYPT'), 'required', 'fresh init must set VANT_STORAGE_ENCRYPT=required');
    assert.ok(/VANT_AUDIT_HEAD_SECRET minted/.test(first.stdout), 'the summary did not say the audit-head key was minted');
    assert.ok(!first.stdout.includes(secret) && !first.stdout.includes(storageKey) && !first.stdout.includes(auditKey), 'init leaked a minted secret to stdout');
});

const secret = secretFromEnvFile();

test('S2 a rerun keeps the existing values (tokens, sealed data and anchors stay valid)', () => {
    const storage = envValue('VANT_STORAGE_KEY');
    const auditKey = envValue('VANT_AUDIT_HEAD_SECRET');
    const again = runInit();
    assert.strictEqual(again.status, 0, 'rerun exited ' + again.status + ': ' + (again.stdout || '').slice(-400));
    assert.strictEqual(secretFromEnvFile(), secret, 'init rotated the signing key on a rerun');
    assert.strictEqual(envValue('VANT_STORAGE_KEY'), storage, 'init rotated the storage key on a rerun');
    assert.strictEqual(envValue('VANT_AUDIT_HEAD_SECRET'), auditKey, 'init rotated the audit-head key on a rerun');
    assert.strictEqual(envValue('VANT_STORAGE_ENCRYPT'), 'required', 'rerun changed VANT_STORAGE_ENCRYPT');
    assert.ok(/VANT_TOKEN_SECRET already in \.env/.test(again.stdout), 'the rerun did not say the token key was kept');
    assert.ok(/VANT_STORAGE_KEY already in \.env/.test(again.stdout), 'the rerun did not say the storage key was kept');
    assert.ok(/VANT_AUDIT_HEAD_SECRET already in \.env/.test(again.stdout), 'the rerun did not say the audit-head key was kept');
    assert.ok(!again.stdout.includes(secret) && !again.stdout.includes(storage) && !again.stdout.includes(auditKey), 'rerun leaked a secret to stdout');
});

test('S3 a token minted before a restart verifies in a child with the same key', () => {
    const token = Encrypt.signToken({ sub: 'agent-pin', role: 'tester' }, secret, 60000);
    const r = spawnSync(process.execPath, ['-e',
        "const E=require(process.argv[1]);const p=E.verifyToken(process.argv[2], process.env.VANT_TOKEN_SECRET);" +
        "process.stdout.write(JSON.stringify(p))",
        path.join(ROOT, 'lib', 'encrypt'), token
    ], { cwd: RUN, env: { ...process.env, VANT_TOKEN_SECRET: secret }, encoding: 'utf8', timeout: 30000 });
    assert.strictEqual(r.status, 0, 'child failed: ' + (r.stderr || '').slice(0, 300));
    const claims = JSON.parse(r.stdout || 'null');
    assert.ok(claims && claims.sub === 'agent-pin', 'the token did not verify across processes: ' + r.stdout);
});

test('S4 a different key does NOT verify it (the positive is not a tautology)', () => {
    const token = Encrypt.signToken({ sub: 'agent-pin' }, secret, 60000);
    const other = require('crypto').randomBytes(32).toString('hex');
    const r = spawnSync(process.execPath, ['-e',
        "const E=require(process.argv[1]);const p=E.verifyToken(process.argv[2], process.env.VANT_TOKEN_SECRET);" +
        "process.stdout.write(JSON.stringify(p))",
        path.join(ROOT, 'lib', 'encrypt'), token
    ], { cwd: RUN, env: { ...process.env, VANT_TOKEN_SECRET: other }, encoding: 'utf8', timeout: 30000 });
    assert.strictEqual(r.status, 0, 'child failed: ' + (r.stderr || '').slice(0, 300));
    assert.strictEqual(r.stdout, 'null', 'a token verified under the WRONG key: ' + r.stdout);
});

test('S5 the ephemeral-token warning names `vant init` and what to export, not `vant encrypt key`', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vant-auth-warn-'));
    try {
        const env = { ...process.env, HOME: dir, VANT_GATE_QUIET: '1' };
        for (const k of ['VANT_TOKEN_SECRET', 'VANT_BRAIN', 'VANT_BRAIN_PATH', 'MODEL_PATH',
            'VANT_STORAGE_PATH', 'VANT_STORAGE_KEY', 'VANT_STORAGE_ENCRYPT', 'VANT_AUDIT_HEAD_SECRET']) {
            delete env[k];
        }
        const r = spawnSync(process.execPath, ['-e',
            "const { Auth } = require(process.argv[1]); new Auth();",
            path.join(ROOT, 'lib', 'auth')
        ], { cwd: dir, env, encoding: 'utf8', timeout: 60000 });
        const out = (r.stdout || '') + (r.stderr || '');
        assert.ok(/No VANT_TOKEN_SECRET configured/.test(out),
            'no ephemeral-token warning was emitted: ' + out.slice(0, 300));
        assert.ok(/vant init/.test(out), 'warning does not name `vant init`: ' + out);
        assert.ok(/export VANT_TOKEN_SECRET=/.test(out),
            'warning does not say what to export: ' + out);
        assert.ok(/openssl rand -hex 32/.test(out),
            'warning gives no command to make a 32-byte key: ' + out);
        assert.ok(!/vant encrypt key/.test(out),
            'warning still points at `vant encrypt key`: ' + out);
        assert.ok(!/ENCRYPT_KEY=/.test(out),
            'warning confuses VANT_TOKEN_SECRET with ENCRYPT_KEY: ' + out);
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

try { fs.rmSync(RUN, { recursive: true, force: true }); } catch (e) { /* best effort */ }
try { fs.rmSync(HOME, { recursive: true, force: true }); } catch (e) { /* best effort */ }

console.log(`\n=== init-token-secret: ${passed} passed, ${failed} failed ===\n`);
process.exit(failed > 0 ? 1 : 0);
