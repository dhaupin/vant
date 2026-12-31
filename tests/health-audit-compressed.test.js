#!/usr/bin/env node
/**
 * T1268-VANT-0Q0XN: health must open BOTH transparent layers of a brain file.
 *
 * The store applies two layers in a fixed order (compress THEN encrypt), so a
 * reader has to strip them in reverse. Health unsealed the `vant-enc:v1:` layer
 * and handed the result straight to JSON.parse, which is the gzipped payload
 * whenever the file crossed the store's compressAbove. The audit ledger
 * compresses above 4096 bytes (compressWhenEncrypted: true), so on an encrypted
 * install `vant health` called a HEALTHY trail corrupt from roughly the tenth
 * entry on, and told the operator "every later audit write refuses until it is
 * repaired" - which was false, while `vant doctor` verified the same rows
 * through the store.
 *
 * Every pin below drives the real entry points in a throwaway install: `init`,
 * `start`, the audit writer, then `vant health` and `vant doctor` as children.
 *
 * Discrimination (measured by reverting lib/health-report.js alone):
 *   G1  fixture shape - holds both ways, it PROVES the fixture is in the
 *       defect's shape (sealed AND compressed) rather than merely large
 *   G2  health exits 0 and reads the rows            - FAILS pre-fix
 *   G3  health and doctor name the same row count    - FAILS pre-fix
 *   G4  health reports the compressed layer          - FAILS pre-fix
 *   G5  a gzip-only ledger reads (no seal)           - FAILS pre-fix
 *   G6  a corrupt ledger still fails (over-reach)    - holds both ways
 *
 * Run from the repo root: node tests/health-audit-compressed.test.js
 */

'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const { spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const TMP_ROOT = path.join(ROOT, 'tmp');
fs.mkdirSync(TMP_ROOT, { recursive: true });
const FIXTURE = fs.mkdtempSync(path.join(TMP_ROOT, 'health-gz-'));
process.once('exit', () => {
    try { fs.rmSync(FIXTURE, { recursive: true, force: true }); } catch (e) { /* best effort */ }
});

// The audit store's compressAbove is 4096, so 30 rows of this shape clear it
// with room to spare and stay under the memory deep-parse limit.
const ENTRIES = 30;

let passed = 0;
let failed = 0;
const failures = [];

function pin(name, fn) {
    try {
        fn();
        passed += 1;
        console.log('  \u2713 ' + name);
    } catch (e) {
        failed += 1;
        const msg = String((e && e.message) || e).split('\n')[0];
        failures.push(name + ': ' + msg);
        console.log('  \u2717 ' + name + ': ' + msg);
    }
}

/** A child gets a clean env: the sweep exports VANT_BRAIN, and a pinned brain
 *  name would answer "this brain was named" for a fixture tree that has no
 *  such brain (the crashtest-packs law). */
function cleanEnv(extra) {
    const env = {
        PATH: process.env.PATH || '/usr/bin:/bin',
        HOME: FIXTURE,
        TMPDIR: FIXTURE,
        TMP: FIXTURE,
        TEMP: FIXTURE,
        VANT_NODE_PARITY: 'off',
        VANT_BRAIN: '',
        VANT_BRAIN_QUIET: '1'
    };
    return Object.assign(env, extra || {});
}

function run(args, extraEnv) {
    const r = spawnSync(process.execPath, [path.join(ROOT, 'bin', 'vant.js'), ...args], {
        cwd: FIXTURE,
        encoding: 'utf8',
        timeout: 120000,
        killSignal: 'SIGKILL',
        stdio: ['ignore', 'pipe', 'pipe'],
        env: cleanEnv(extraEnv)
    });
    return {
        code: r.status,
        signal: r.signal,
        timedOut: !!(r.error && r.error.code === 'ETIMEDOUT'),
        stdout: String(r.stdout || ''),
        stderr: String(r.stderr || ''),
        out: String(r.stdout || '') + String(r.stderr || '')
    };
}

function tail(r) {
    return (r.stderr || r.stdout || '').slice(-400);
}

/** Read the KEY=VALUE pairs `vant init` minted, so the in-process audit writer
 *  seals exactly like the CLI does (the CLI loads .env; a bare require does
 *  not). */
function readEnvFile(file) {
    const out = {};
    for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
        const m = /^\s*([A-Za-z0-9_]+)\s*=\s*(.*)$/.exec(line);
        if (m) out[m[1]] = m[2].trim().replace(/^["']|["']$/g, '');
    }
    return out;
}

const LEDGER = path.join(FIXTURE, 'models', 'private', 'vant', '.audit.json');
const steps = {};

console.log('\nT1268-VANT-0Q0XN health opens a sealed AND compressed audit trail\n');

// --- the install ---------------------------------------------------------
steps.init = run(['init']);
if (steps.init.code !== 0) {
    console.log('  \u2717 setup: vant init failed: ' + tail(steps.init));
    process.exit(1);
}
steps.start = run(['start', '--no-seed']);
if (steps.start.code !== 0) {
    console.log('  \u2717 setup: vant start failed: ' + tail(steps.start));
    process.exit(1);
}

const dotenv = readEnvFile(path.join(FIXTURE, '.env'));
assert.ok(dotenv.VANT_STORAGE_KEY, 'init did not mint VANT_STORAGE_KEY - the fixture cannot be encrypted');
assert.strictEqual(String(dotenv.VANT_STORAGE_ENCRYPT || '').toLowerCase(), 'required',
    'init did not ask for encryption=required, so the fixture would not carry the seal');

// One child, the real writer: the audit ledger is rewritten in full per append,
// so 30 CLI invocations would cost 30 process spawns for the same rows.
const seedScript = [
    'const audit = require(' + JSON.stringify(path.join(ROOT, 'lib', 'audit.js')) + ');',
    'for (let i = 1; i <= ' + ENTRIES + '; i++) audit.log("remember", { key: "kk" + i, value: "vv" + i });',
    'process.stdout.write("SEEDED " + audit.getLedger().entries.length);'
].join('\n');
steps.seed = spawnSync(process.execPath, ['-e', seedScript], {
    cwd: FIXTURE,
    encoding: 'utf8',
    timeout: 120000,
    killSignal: 'SIGKILL',
    stdio: ['ignore', 'pipe', 'pipe'],
    env: cleanEnv({
        // A bare `require('./lib/audit')` is a library-path write, which the
        // gate default denies for untouched standalone use (tests/scratch-brain
        // documents the same opt-out). The CLI children keep their own posture.
        VANT_GATE_STRICT: '0',
        VANT_STORAGE_KEY: dotenv.VANT_STORAGE_KEY,
        VANT_STORAGE_ENCRYPT: dotenv.VANT_STORAGE_ENCRYPT,
        VANT_AUDIT_HEAD_SECRET: dotenv.VANT_AUDIT_HEAD_SECRET,
        VANT_TOKEN_SECRET: dotenv.VANT_TOKEN_SECRET
    })
});
if (steps.seed.status !== 0) {
    console.log('  \u2717 setup: audit seed failed: ' + String(steps.seed.stderr || '').slice(-500));
    process.exit(1);
}

steps.health = run(['health']);
steps.healthJson = run(['health', '--json']);
steps.doctor = run(['doctor']);

// --- pins ----------------------------------------------------------------

pin('G1 the fixture ledger carries BOTH layers (sealed, and gz inside it)', () => {
    const onDisk = fs.readFileSync(LEDGER, 'utf8');
    assert.ok(onDisk.startsWith('vant-enc:v1:'),
        'ledger is not sealed at rest, so this fixture cannot prove the gz half: ' + onDisk.slice(0, 40));
    const shared = require(path.join(ROOT, 'lib', 'storage', 'shared.js'));
    const inner = shared.unsealBrainContent(onDisk, dotenv.VANT_STORAGE_KEY);
    assert.ok(inner.startsWith('vant-gz:v1:'),
        'ledger was not gzipped inside the seal (payload starts ' + JSON.stringify(inner.slice(0, 24)) + ')');
    const plain = zlib.gunzipSync(Buffer.from(inner.slice('vant-gz:v1:'.length), 'base64')).toString('utf8');
    const parsed = JSON.parse(plain);
    assert.ok(parsed.entries.length >= ENTRIES,
        'expected at least ' + ENTRIES + ' rows, found ' + parsed.entries.length);
    assert.ok(plain.length > 4096,
        'plaintext is only ' + plain.length + ' bytes, under the 4096 compressAbove this pin needs');
});

pin('G2 vant health exits 0 and reads the compressed, sealed trail', () => {
    assert.strictEqual(steps.health.code, 0,
        'health exit ' + steps.health.code + ' on a healthy install: ' + tail(steps.health));
    assert.ok(/audit trail readable/.test(steps.health.out),
        'health did not report a readable audit trail: ' + tail(steps.health));
    assert.ok(!/audit trail unreadable/.test(steps.health.out),
        'health still calls the sealed+compressed trail unreadable');
    assert.ok(!/every later audit write refuses/.test(steps.health.out),
        'health still warns that later audit writes will refuse');
});

pin('G3 health and doctor agree on the same trail (same row count)', () => {
    const h = /audit trail readable \((\d+) entries/.exec(steps.health.out);
    assert.ok(h, 'health printed no entry count: ' + tail(steps.health));
    assert.strictEqual(steps.doctor.code, 0, 'doctor exit ' + steps.doctor.code + ': ' + tail(steps.doctor));
    const d = /audit-chain[^\n]*verified (\d+) hashed rows/.exec(steps.doctor.out);
    assert.ok(d, 'doctor verified no audit chain: ' + tail(steps.doctor));
    assert.strictEqual(Number(h[1]), Number(d[1]),
        'health says ' + h[1] + ' entries while doctor verified ' + d[1] + ' rows on the same ledger');
    assert.ok(Number(d[1]) >= ENTRIES, 'doctor verified only ' + d[1] + ' rows');
});

pin('G4 the health report names the compressed layer it opened', () => {
    const raw = steps.healthJson.stdout.trim();
    assert.ok(raw, 'health --json printed nothing: ' + tail(steps.healthJson));
    let report = null;
    try {
        report = JSON.parse(raw);
    } catch (e) {
        assert.fail('health --json is not JSON: ' + raw.slice(0, 200));
    }
    const row = (report.checks || []).find((c) => c.id === 'audit-ledger');
    assert.ok(row, 'no audit-ledger row in the report');
    assert.strictEqual(row.status, 'ok', 'audit-ledger row is ' + row.status + ': ' + row.detail);
    assert.strictEqual(row.data.sealed, true, 'report does not mark the ledger sealed');
    assert.strictEqual(row.data.compressed, true, 'report does not mark the compressed layer');
    assert.ok(row.data.entries >= ENTRIES, 'report counted only ' + row.data.entries + ' entries');
});

pin('G5 a gzip-only ledger (compression without a seal) also reads', () => {
    // VANT_STORAGE_COMPRESS_ABOVE compresses a PLAINTEXT store too, so the gz
    // layer has to be handled on its own - not as a side effect of unsealing.
    const brain = path.join(FIXTURE, 'plain', 'models', 'private', 'vant');
    fs.mkdirSync(brain, { recursive: true });
    const rows = { entries: [] };
    for (let i = 1; i <= 12; i++) rows.entries.push({ seq: i, action: 'plain:' + i, at: '2026-01-01T00:00:00.000Z' });
    const json = JSON.stringify(rows);
    const gz = 'vant-gz:v1:' + zlib.gzipSync(Buffer.from(json, 'utf8')).toString('base64');
    fs.writeFileSync(path.join(brain, '.audit.json'), gz);

    const report = require(path.join(ROOT, 'lib', 'health-report.js')).collect({ brainPath: brain });
    const row = (report.checks || []).find((c) => c.id === 'audit-ledger');
    assert.ok(row, 'no audit-ledger row for the gzip-only fixture');
    assert.strictEqual(row.status, 'ok', 'gzip-only ledger graded ' + row.status + ': ' + row.detail);
    assert.strictEqual(row.data.entries, 12, 'expected 12 entries, got ' + row.data.entries);
    assert.strictEqual(row.data.sealed, undefined, 'a plaintext gz file must not be reported sealed');
    assert.strictEqual(row.data.compressed, true, 'a plaintext gz file must be reported compressed');
});

pin('G6 a corrupt ledger still fails (opening layers did not swallow the parse)', () => {
    const brain = path.join(FIXTURE, 'corrupt', 'models', 'private', 'vant');
    fs.mkdirSync(brain, { recursive: true });
    // A file that opens cleanly through no layer and is not JSON: the verdict
    // must stay a FAIL, or the fix would have turned damage into a pass.
    fs.writeFileSync(path.join(brain, '.audit.json'), '{ this is not json');
    const report = require(path.join(ROOT, 'lib', 'health-report.js')).collect({ brainPath: brain });
    const row = (report.checks || []).find((c) => c.id === 'audit-ledger');
    assert.ok(row, 'no audit-ledger row for the corrupt fixture');
    assert.strictEqual(row.status, 'fail', 'corrupt ledger graded ' + row.status + ': ' + row.detail);
    assert.ok(/unreadable/.test(row.detail), 'corrupt verdict does not say unreadable: ' + row.detail);
});

console.log('\n=== T1268-VANT-0Q0XN health/compressed-audit pins: ' + passed + ' passed, ' + failed + ' failed ===\n');
if (failed) console.log('Failures:\n  ' + failures.join('\n  ') + '\n');
process.exit(failed === 0 ? 0 : 1);
