#!/usr/bin/env node
/**
 * T1203-VANT-P6HD8 — fresh-install strict posture defaults and doctor rows.
 *
 * A fresh `vant init` already mints a distinct audit-head key, so it writes
 * the strict policy that key makes safe: VANT_AUDIT_HEAD_REQUIRE_DEDICATED=1.
 * VANT_GATE_STRICT and VANT_MODEL_GATEWAY_REQUIRED are default strict at
 * runtime when unset (latest wave v13), so init does not need to write them:
 * it leaves them unset, legacy installs keep their posture on a rerun, and
 * explicit operator values are never overwritten. VANT_MEMORY_REQUIRE_EXPECT_REV
 * stays opt-in while doctor reports every strict row.
 *
 *   P1 fresh init writes the strict audit-head line once, 0600, with distinct keys
 *   P2 rerun is idempotent (no duplicate lines, no rotation)
 *   P3 an explicit 0 in .env is preserved (exported/explicit posture wins)
 *   P4 a legacy tree keeps its posture (no strict lines on plain rerun)
 *   P5 an existing shared audit-head key skips strict audit-head writes
 *   P6 doctor --security reports the strict rows from the fresh tree
 *
 * Run: node tests/known-gap-posture-defaults.test.js
 */

'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const INIT = path.join(ROOT, 'bin', 'init.js');
const VANT = path.join(ROOT, 'bin', 'vant.js');

let passed = 0;
let failed = 0;
function check(name, fn) {
    try {
        fn();
        passed += 1;
        console.log('  ✓ ' + name);
    } catch (e) {
        failed += 1;
        console.log('  ✗ ' + name + ': ' + ((e && e.message) || e));
    }
}

const ENV_KEYS = [
    'VANT_TOKEN_SECRET', 'VANT_STORAGE_KEY', 'VANT_AUDIT_HEAD_SECRET', 'VANT_STORAGE_ENCRYPT',
    'VANT_AUDIT_HEAD_REQUIRE_DEDICATED', 'VANT_GATE_STRICT', 'VANT_MEMORY_REQUIRE_EXPECT_REV',
    'VANT_MODEL_GATEWAY_REQUIRED', 'VANT_BRAIN', 'VANT_BRAIN_SOURCE',
    'VANT_AUDIT_ANCHOR_DIR', 'VANT_AUDIT_ANCHOR_SINKS'
];

function cleanEnv(extra = {}) {
    const env = { ...process.env };
    for (const k of ENV_KEYS) delete env[k];
    env.VANT_GATE_QUIET = '1';
    return Object.assign(env, extra);
}

function runInit(cwd, home, extraEnv = {}, args = ['--yes']) {
    const r = spawnSync(process.execPath, [INIT, ...args], {
        cwd,
        env: cleanEnv({ HOME: home, ...extraEnv }),
        encoding: 'utf8',
        timeout: 120000
    });
    r.out = (r.stdout || '') + (r.stderr || '');
    return r;
}

function envText(cwd) {
    return fs.readFileSync(path.join(cwd, '.env'), 'utf8');
}

function envMap(cwd) {
    const out = {};
    for (const line of envText(cwd).split('\n')) {
        const m = /^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/.exec(line);
        if (m) out[m[1]] = m[2];
    }
    return out;
}

function countLine(cwd, key) {
    return (envText(cwd).match(new RegExp('^\\s*' + key + '\\s*=', 'gm')) || []).length;
}

function tmpPair(prefix) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    const cwd = path.join(root, 'cwd');
    const home = path.join(root, 'home');
    fs.mkdirSync(cwd);
    fs.mkdirSync(home);
    return { root, cwd, home };
}

function cleanup(pair) {
    try { fs.rmSync(pair.root, { recursive: true, force: true }); } catch (e) { /* best effort */ }
}

console.log('\n🛡️ FRESH-INSTALL STRICT POSTURE (T1203-VANT-P6HD8)\n');

check('P1 fresh init writes the strict audit-head line once, with distinct keys and mode 0600', () => {
    const p = tmpPair('vant-posture-fresh-');
    try {
        const r = runInit(p.cwd, p.home);
        assert.strictEqual(r.status, 0, 'init exited ' + r.status + ': ' + r.out.slice(-500));
        const env = envMap(p.cwd);
        const token = env.VANT_TOKEN_SECRET;
        const storage = env.VANT_STORAGE_KEY;
        const audit = env.VANT_AUDIT_HEAD_SECRET;
        assert.ok(/^[0-9a-f]{64}$/.test(token || ''), 'token key missing or not 32-byte hex');
        assert.ok(/^[0-9a-f]{64}$/.test(storage || ''), 'storage key missing or not 32-byte hex');
        assert.ok(/^[0-9a-f]{64}$/.test(audit || ''), 'audit-head key missing or not 32-byte hex');
        assert.notStrictEqual(token, storage);
        assert.notStrictEqual(token, audit);
        assert.notStrictEqual(storage, audit);
        assert.strictEqual(env.VANT_STORAGE_ENCRYPT, 'required');
        assert.strictEqual(env.VANT_AUDIT_HEAD_REQUIRE_DEDICATED, '1');
        assert.strictEqual(env.VANT_GATE_STRICT, undefined, 'init leaves the gate line unset (strict is the default)');
        assert.strictEqual(env.VANT_MEMORY_REQUIRE_EXPECT_REV, undefined, 'memory strict stays opt-in');
        assert.strictEqual(env.VANT_MODEL_GATEWAY_REQUIRED, undefined, 'init leaves the model gateway line unset (strict is the default)');
        for (const key of ['VANT_STORAGE_ENCRYPT', 'VANT_AUDIT_HEAD_REQUIRE_DEDICATED']) {
            assert.strictEqual(countLine(p.cwd, key), 1, key + ' was written more than once');
        }
        const mode = fs.statSync(path.join(p.cwd, '.env')).mode & 0o777;
        assert.strictEqual(mode, 0o600, '.env mode is ' + mode.toString(8));
        assert.ok(/VANT_AUDIT_HEAD_REQUIRE_DEDICATED=1 written/.test(r.out), 'summary did not say audit-head strict was written');
        assert.ok(!r.out.includes(token) && !r.out.includes(storage) && !r.out.includes(audit), 'init leaked a minted secret');
    } finally { cleanup(p); }
});

check('P2 rerun is idempotent (strict lines, keys and posture stay unchanged)', () => {
    const p = tmpPair('vant-posture-rerun-');
    try {
        const first = runInit(p.cwd, p.home);
        assert.strictEqual(first.status, 0, 'first init exited ' + first.status + ': ' + first.out.slice(-500));
        const before = envMap(p.cwd);
        const again = runInit(p.cwd, p.home);
        assert.strictEqual(again.status, 0, 'rerun exited ' + again.status + ': ' + again.out.slice(-500));
        const after = envMap(p.cwd);
        for (const key of ['VANT_TOKEN_SECRET', 'VANT_STORAGE_KEY', 'VANT_AUDIT_HEAD_SECRET',
            'VANT_STORAGE_ENCRYPT', 'VANT_AUDIT_HEAD_REQUIRE_DEDICATED']) {
            assert.strictEqual(after[key], before[key], 'rerun changed ' + key);
            if (key !== 'VANT_TOKEN_SECRET' && key !== 'VANT_STORAGE_KEY' && key !== 'VANT_AUDIT_HEAD_SECRET') {
                assert.strictEqual(countLine(p.cwd, key), 1, 'rerun duplicated ' + key);
            }
        }
        assert.ok(/VANT_AUDIT_HEAD_REQUIRE_DEDICATED already in \.env — kept/.test(again.out));
    } finally { cleanup(p); }
});

check('P3 explicit operator 0 values are preserved and not duplicated', () => {
    const p = tmpPair('vant-posture-explicit-');
    try {
        const token = 'a'.repeat(64);
        const storage = 'b'.repeat(64);
        const audit = 'c'.repeat(64);
        fs.writeFileSync(path.join(p.cwd, '.env'), [
            'VANT_TOKEN_SECRET=' + token,
            'VANT_STORAGE_KEY=' + storage,
            'VANT_AUDIT_HEAD_SECRET=' + audit,
            'VANT_STORAGE_ENCRYPT=required',
            'VANT_AUDIT_HEAD_REQUIRE_DEDICATED=0',
            'VANT_GATE_STRICT=0',
            ''
        ].join('\n'), { mode: 0o600 });
        const r = runInit(p.cwd, p.home);
        assert.strictEqual(r.status, 0, 'init exited ' + r.status + ': ' + r.out.slice(-500));
        const env = envMap(p.cwd);
        assert.strictEqual(env.VANT_AUDIT_HEAD_REQUIRE_DEDICATED, '0', 'explicit strict audit-head=0 was overwritten');
        assert.strictEqual(env.VANT_GATE_STRICT, '0', 'explicit gate-strict=0 was overwritten');
        assert.strictEqual(countLine(p.cwd, 'VANT_AUDIT_HEAD_REQUIRE_DEDICATED'), 1);
        assert.strictEqual(countLine(p.cwd, 'VANT_GATE_STRICT'), 1);
        assert.strictEqual(env.VANT_TOKEN_SECRET, token);
        assert.strictEqual(env.VANT_STORAGE_KEY, storage);
        assert.strictEqual(env.VANT_AUDIT_HEAD_SECRET, audit);
        assert.ok(/VANT_AUDIT_HEAD_REQUIRE_DEDICATED already in \.env — kept/.test(r.out));
    } finally { cleanup(p); }
});

check('P4 legacy tree plain rerun keeps its posture (no strict lines added)', () => {
    const p = tmpPair('vant-posture-legacy-');
    try {
        const brain = path.join(p.cwd, 'models', 'private', 'legacy-brain');
        fs.mkdirSync(brain, { recursive: true });
        fs.writeFileSync(path.join(brain, 'identity.md'), '# Existing legacy brain\n');
        const r = runInit(p.cwd, p.home);
        assert.strictEqual(r.status, 0, 'legacy init exited ' + r.status + ': ' + r.out.slice(-500));
        const env = envMap(p.cwd);
        assert.strictEqual(env.VANT_AUDIT_HEAD_REQUIRE_DEDICATED, undefined, 'legacy rerun enabled strict audit-head');
        assert.strictEqual(env.VANT_GATE_STRICT, undefined, 'legacy rerun wrote a gate strict line');
        assert.strictEqual(env.VANT_STORAGE_ENCRYPT, undefined, 'legacy rerun enabled encryption');
        assert.ok(/vant init --encrypt-existing/.test(r.out), 'legacy rerun did not name the migration flag');
    } finally { cleanup(p); }
});

check('P5 a shared audit-head key skips strict audit-head writing and warns', () => {
    const p = tmpPair('vant-posture-shared-');
    try {
        const token = 'd'.repeat(64);
        const storage = 'e'.repeat(64);
        fs.writeFileSync(path.join(p.cwd, '.env'), [
            'VANT_TOKEN_SECRET=' + token,
            'VANT_STORAGE_KEY=' + storage,
            'VANT_AUDIT_HEAD_SECRET=' + token,
            ''
        ].join('\n'), { mode: 0o600 });
        const r = runInit(p.cwd, p.home);
        assert.strictEqual(r.status, 0, 'init exited ' + r.status + ': ' + r.out.slice(-500));
        const env = envMap(p.cwd);
        assert.strictEqual(env.VANT_AUDIT_HEAD_REQUIRE_DEDICATED, undefined,
            'strict audit-head was written while the audit-head key equals the token secret');
        assert.strictEqual(env.VANT_GATE_STRICT, undefined, 'init leaves the gate line unset (strict is the default)');
        assert.ok(/VANT_AUDIT_HEAD_REQUIRE_DEDICATED left unset/.test(r.out), 'missing warning about skipped strict audit-head');
        assert.ok(/equals VANT_TOKEN_SECRET/.test(r.out), 'missing shared-key key-separation warning');
    } finally { cleanup(p); }
});

check('P6 doctor --security reports strict rows from the fresh init tree', () => {
    const p = tmpPair('vant-posture-doctor-');
    try {
        const first = runInit(p.cwd, p.home);
        assert.strictEqual(first.status, 0, 'init exited ' + first.status + ': ' + first.out.slice(-500));
        const r = spawnSync(process.execPath, [VANT, 'doctor', '--security', '--json'], {
            cwd: p.cwd,
            env: cleanEnv({ HOME: p.home }),
            encoding: 'utf8',
            timeout: 120000
        });
        const text = r.stdout || '';
        const start = text.indexOf('{');
        const end = text.lastIndexOf('}');
        assert.ok(start >= 0 && end > start, 'doctor emitted no JSON: ' + text.slice(0, 200) + (r.stderr || '').slice(0, 200));
        const report = JSON.parse(text.slice(start, end + 1));
        const byId = (id) => report.rows.find((x) => x.id === id);
        assert.ok(byId('audit-head-strict'), 'audit-head-strict row missing');
        assert.ok(byId('gate-strict'), 'gate-strict row missing');
        assert.ok(byId('memory-strict'), 'memory-strict row missing');
        assert.ok(byId('model-gateway'), 'model-gateway row missing');
        assert.strictEqual(byId('audit-head-strict').status, 'ok', JSON.stringify(byId('audit-head-strict')));
        assert.strictEqual(byId('gate-strict').status, 'ok', JSON.stringify(byId('gate-strict')));
        assert.strictEqual(byId('memory-strict').status, 'warn', JSON.stringify(byId('memory-strict')));
        assert.strictEqual(byId('model-gateway').status, 'ok', JSON.stringify(byId('model-gateway')));
        assert.strictEqual(report.total, 17);
    } finally { cleanup(p); }
});

console.log(`\n=== known-gap-posture-defaults: ${passed} passed, ${failed} failed ===\n`);
process.exit(failed > 0 ? 1 : 0);
