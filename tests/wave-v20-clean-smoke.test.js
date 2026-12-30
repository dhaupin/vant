#!/usr/bin/env node
/**
 * Wave v20 clean-install smoke pin (T1238-VANT-XZ9ET).
 *
 * Walks a real new-user path in an isolated scratch project with a clean env:
 *   init (fresh encryption) -> start -> remember -> onboard read -> learn ->
 *   doctor -> health -> second start -> backup create -> change data ->
 *   backup restore -> remember/onboard read -> doctor -> health.
 *
 * Pins the fixes:
 *   S1  fresh init encrypts at rest and seals config.json
 *   S2  init/start/remember/onboard read/learn/backup are quiet by default
 *       (no repeated [INFO] [BRAIN PIPELINE] OK lines)
 *   S3  backup create is quiet and emits one creation receipt, with sealed
 *       brain records in the artifact
 *   S4  backup restore is complete, preserves the old remembered state and
 *       learned document, and unseals sealed records before writing (no
 *       double-sealed files)
 *   S5  restore does not create an empty escrow ledger or corrupt audit
 *       evidence, re-anchors the restored brain so integrity verifies, and
 *       doctor/health pass afterwards
 *   S6  health unseals an encrypted escrow ledger and reads its budget rows
 *
 * Run: VANT_GATE_STRICT=0 VANT_GATE_QUIET=1 node tests/wave-v20-clean-smoke.test.js
 */

'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const TMP_ROOT = path.join(ROOT, 'tmp');
fs.mkdirSync(TMP_ROOT, { recursive: true });
const SCRATCH = fs.mkdtempSync(path.join(TMP_ROOT, 'wave-v20-clean-smoke-'));
process.once('exit', () => {
    try { fs.rmSync(SCRATCH, { recursive: true, force: true }); } catch (e) { /* best effort */ }
});

let passed = 0;
let failed = 0;
const failures = [];

function check(name, fn) {
    try {
        fn();
        passed++;
        console.log('  \u2713 ' + name);
    } catch (e) {
        failed++;
        const msg = name + ': ' + ((e && e.message) || e);
        failures.push(msg);
        console.log('  \u2717 ' + msg.split('\n')[0]);
    }
}

function cleanEnv() {
    return {
        PATH: process.env.PATH || '/usr/bin:/bin',
        HOME: SCRATCH,
        TMPDIR: SCRATCH,
        TMP: SCRATCH,
        TEMP: SCRATCH,
        VANT_NODE_PARITY: 'off'
    };
}

function run(args) {
    const r = spawnSync(process.execPath, [path.join(ROOT, 'bin', 'vant.js'), ...args], {
        cwd: SCRATCH,
        encoding: 'utf8',
        timeout: 90000,
        killSignal: 'SIGKILL',
        stdio: ['ignore', 'pipe', 'pipe'],
        env: cleanEnv()
    });
    return {
        args,
        code: r.status,
        signal: r.signal,
        timedOut: !!(r.error && r.error.code === 'ETIMEDOUT'),
        stdout: String(r.stdout || ''),
        stderr: String(r.stderr || ''),
        out: String(r.stdout || '') + String(r.stderr || '')
    };
}

function envMap() {
    const text = fs.readFileSync(path.join(SCRATCH, '.env'), 'utf8');
    const out = {};
    for (const line of text.split(/\r?\n/)) {
        const m = /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/.exec(line.trim());
        if (m) out[m[1]] = m[2];
    }
    return out;
}

function tail(r) {
    return (r.stderr || r.stdout || '').slice(-500);
}

function assertOk(r, label) {
    assert.strictEqual(r.signal, null, label + ' killed by ' + r.signal + ': ' + tail(r));
    assert.strictEqual(r.code, 0, label + ' exit ' + r.code + ': ' + tail(r));
    assert.ok(!r.timedOut, label + ' timed out');
}

console.log('\nT1238-VANT-XZ9ET wave v20 clean-install smoke pins\n');

const steps = {};
steps.init = run(['init']);
steps.start1 = run(['start']);
steps.remember = run(['remember', 'smoke-key', 'smoke value one']);
steps.recall = run(['remember', 'smoke-key']);
steps.readIdentity = run(['onboard', 'read', 'identity.md']);
steps.learn = run(['learn', 'smoke/lesson', 'smoke lesson body']);
steps.readLesson = run(['onboard', 'read', 'smoke/lesson.md']);
steps.doctor = run(['doctor']);
steps.health = run(['health']);
steps.start2 = run(['start']);
steps.backupCreate = run(['backup', 'create', 'json']);
const backupMatch = /Backup created: (\S+)/.exec(steps.backupCreate.stdout || '');
const backupRel = backupMatch ? backupMatch[1] : null;
steps.rememberChange = run(['remember', 'smoke-key', 'changed value two']);
steps.learnChange = run(['learn', 'smoke/lesson', 'changed lesson body']);
steps.backupRestore = backupRel ? run(['backup', 'restore', backupRel]) : { code: -1, out: '', stdout: '', stderr: '' };
steps.recallAfter = run(['remember', 'smoke-key']);
steps.readLessonAfter = run(['onboard', 'read', 'smoke/lesson.md']);
steps.doctorAfter = run(['doctor']);
steps.healthAfter = run(['health']);

check('S1 fresh init encrypts at rest and seals config.json', () => {
    assertOk(steps.init, 'init');
    const env = envMap();
    assert.strictEqual(env.VANT_STORAGE_ENCRYPT, 'required', 'init did not write required at-rest encryption');
    assert.ok(/^[0-9a-f]{64}$/.test(env.VANT_STORAGE_KEY || ''), 'init did not mint a 64-hex storage key');
    const cfg = path.join(SCRATCH, 'models', 'private', 'vant', 'config.json');
    assert.ok(fs.existsSync(cfg), 'init did not write config.json');
    assert.ok(fs.readFileSync(cfg, 'utf8').startsWith('vant-enc:v1:'), 'fresh init left config.json plaintext');
    assert.ok(/VANT_STORAGE_ENCRYPT=required/.test(steps.init.out), 'init summary did not state encryption is required');
});

check('S2 smoke commands stay quiet and the core flow works', () => {
    for (const key of ['start1', 'remember', 'recall', 'readIdentity', 'learn', 'readLesson', 'start2']) {
        assertOk(steps[key], key);
        assert.ok(!/\[INFO\] \[BRAIN PIPELINE\] OK/.test(steps[key].out),
            key + ' still prints pipeline INFO noise: ' + steps[key].out.slice(0, 240));
    }
    assert.ok(/Seeded starter brain/.test(steps.start1.out), 'first start did not seed the starter brain');
    assert.ok(/Ready!/.test(steps.start1.out), 'first start did not reach Ready');
    assert.ok(/Ready!/.test(steps.start2.out), 'second start did not reach Ready');
    assert.ok(/Remembered: smoke-key/.test(steps.remember.stdout), 'remember printed no receipt');
    assert.ok(/smoke value one/.test(steps.recall.stdout), 'remember recall lost the value');
    assert.ok(/NAME: vant/.test(steps.readIdentity.stdout), 'onboard read identity did not show decrypted content');
    assert.ok(!/vant-enc:v1:/.test(steps.readIdentity.out), 'onboard read printed raw ciphertext for identity.md');
    assert.ok(/Learned: smoke\/lesson/.test(steps.learn.stdout), 'learn printed no receipt');
    assert.ok(/smoke lesson body/.test(steps.readLesson.stdout), 'onboard read lesson did not show decrypted content');
    assert.ok(!/vant-enc:v1:/.test(steps.readLesson.out), 'onboard read printed raw ciphertext for a learned document');
});

check('S3 doctor, health and a second start succeed before backup', () => {
    assertOk(steps.doctor, 'doctor');
    assert.ok(/fail=0/.test(steps.doctor.out), 'doctor reported a failure: ' + steps.doctor.out.slice(0, 300));
    assert.ok(/unknown=0/.test(steps.doctor.out), 'doctor could not measure a check: ' + steps.doctor.out.slice(0, 300));
    assert.ok(/brain-at-rest \[high\] brain files are sealed/.test(steps.doctor.out), 'doctor did not confirm sealed brain files');
    assertOk(steps.health, 'health');
    assert.ok(!/Health: FAIL/.test(steps.health.out), 'health failed before backup: ' + steps.health.out.slice(-300));
    assert.ok(/Audit trail:[\s\S]*audit trail readable/.test(steps.health.out), 'health did not read the sealed audit trail');
});

check('S4 backup create is quiet, single-receipt and carries sealed records', () => {
    assertOk(steps.backupCreate, 'backup create');
    assert.ok(backupRel, 'backup create printed no artifact path: ' + steps.backupCreate.out.slice(-300));
    assert.ok(!/\[INFO\] \[BRAIN PIPELINE\] OK/.test(steps.backupCreate.out),
        'backup create still prints pipeline INFO noise: ' + steps.backupCreate.out.slice(0, 240));
    assert.ok(!/\[BACKUP\] Created:/.test(steps.backupCreate.out),
        'backup create printed a duplicate creation line: ' + steps.backupCreate.out.slice(0, 240));
    const artifact = path.join(SCRATCH, backupRel);
    assert.ok(fs.existsSync(artifact), 'backup artifact missing at ' + artifact);
    const doc = JSON.parse(fs.readFileSync(artifact, 'utf8'));
    const records = doc.payload.brainStorage.brains.vant.files;
    const cfg = records.find((f) => f.path === 'config.json');
    assert.ok(cfg && cfg.content.startsWith('vant-enc:v1:'), 'backup did not keep config.json sealed');
    const state = records.find((f) => f.path === 'state/smoke-key.json.md');
    assert.ok(state && state.content.startsWith('vant-enc:v1:'), 'backup did not keep the memory state row sealed');
});

check('S5 restore is complete and old data survives (no double-seal)', () => {
    assertOk(steps.backupRestore, 'backup restore');
    assert.ok(!/\[INFO\] \[BRAIN PIPELINE\] OK/.test(steps.backupRestore.out),
        'backup restore still prints pipeline INFO noise: ' + steps.backupRestore.out.slice(0, 240));
    assert.ok(/verdict: complete/.test(steps.backupRestore.out), 'restore was not complete: ' + tail(steps.backupRestore));
    const landed = /brain files: (\d+)\/(\d+) landed/.exec(steps.backupRestore.out);
    assert.ok(landed, 'restore printed no brain file count');
    assert.strictEqual(landed[1], landed[2], 'restore did not land every brain file: ' + landed[0]);
    assertOk(steps.recallAfter, 'remember after restore');
    assert.ok(/smoke value one/.test(steps.recallAfter.stdout), 'restored state row lost its old value: ' + steps.recallAfter.stdout);
    assertOk(steps.readLessonAfter, 'onboard read lesson after restore');
    assert.ok(/smoke lesson body/.test(steps.readLessonAfter.stdout), 'restored learned document lost its old body: ' + steps.readLessonAfter.stdout);
    assert.ok(!/vant-enc:v1:/.test(steps.readLessonAfter.out), 'restored learned document is double-sealed ciphertext');
    assert.ok(!/changed lesson body/.test(steps.readLessonAfter.stdout), 'restore did not roll back the changed document');

    const key = envMap().VANT_STORAGE_KEY;
    const shared = require('../lib/storage/shared');
    for (const rel of ['identity.md', 'smoke/lesson.md', 'state/smoke-key.json.md', '.audit.json', 'config.json']) {
        const p = path.join(SCRATCH, 'models', 'private', 'vant', rel);
        assert.ok(fs.existsSync(p), 'restored file missing: ' + rel);
        const raw = fs.readFileSync(p, 'utf8');
        assert.ok(raw.startsWith('vant-enc:v1:'), rel + ' is not sealed at rest after restore');
        const plain = shared.unsealBrainContent(raw, key);
        assert.ok(!plain.startsWith('vant-enc:v1:'), rel + ' is double-sealed after restore');
    }
});

check('S6 restore leaves health and doctor clean (no empty escrow, corrupt audit, or divergence)', () => {
    assertOk(steps.doctorAfter, 'doctor after restore');
    assert.ok(/fail=0/.test(steps.doctorAfter.out), 'doctor failed after restore: ' + steps.doctorAfter.out.slice(0, 300));
    assert.ok(/unknown=0/.test(steps.doctorAfter.out), 'doctor could not measure a check after restore: ' + steps.doctorAfter.out.slice(0, 300));
    assert.ok(!/orphans not measured/.test(steps.doctorAfter.out), 'doctor orphan scan could not read the restored state: ' + steps.doctorAfter.out.slice(-300));
    assert.ok(/\u2713 operator-grant \[high\] persisted with scopes/.test(steps.doctorAfter.out),
        'restore left the operator grant unreadable: ' + steps.doctorAfter.out.slice(0, 500));
    assertOk(steps.healthAfter, 'health after restore');
    assert.ok(!/Health: FAIL/.test(steps.healthAfter.out), 'health failed after restore: ' + steps.healthAfter.out.slice(-300));
    assert.ok(/verified against last anchor/.test(steps.healthAfter.out), 'restored brain was not re-anchored: ' + steps.healthAfter.out.slice(-400));
    assert.ok(/Escrow ledger:[\s\S]*no escrow ledger yet/.test(steps.healthAfter.out), 'restore created an empty escrow ledger');
    const corrupt = fs.readdirSync(path.join(SCRATCH, 'models', 'private', 'vant'))
        .filter((f) => f.startsWith('.audit.json.corrupt-'));
    assert.deepStrictEqual(corrupt, [], 'restore created audit corruption evidence: ' + JSON.stringify(corrupt));
    assert.ok(!fs.existsSync(path.join(SCRATCH, 'models', 'private', 'vant', 'orgchart', 'escrow.json')),
        'restore created orgchart/escrow.json from an empty snapshot');
});

check('S7 health unseals an encrypted escrow ledger and reads its budget rows', () => {
    const key = envMap().VANT_STORAGE_KEY;
    const shared = require('../lib/storage/shared');
    const store = path.join(SCRATCH, 'models', 'private', 'vant', 'orgchart', 'escrow.json');
    fs.mkdirSync(path.dirname(store), { recursive: true });
    fs.writeFileSync(store, shared.sealBrainContent(JSON.stringify({
        budgets: { smoke: { limit: 10, spent: 1 } },
        holds: {}, approvals: {}, quotas: {}
    }), key));
    const h = run(['health']);
    assertOk(h, 'health with sealed escrow ledger');
    assert.ok(!/Health: FAIL/.test(h.out), 'health failed on a valid sealed escrow ledger: ' + h.out.slice(-300));
    assert.ok(/1 budget row\(s\) well-formed/.test(h.out), 'health did not read the sealed escrow ledger: ' + h.out.slice(-400));
    assert.ok(!/could not be opened/.test(h.out), 'health reported it could not open the sealed escrow ledger');
    const d = run(['doctor']);
    assertOk(d, 'doctor with sealed escrow ledger');
    assert.ok(/fail=0/.test(d.out) && /unknown=0/.test(d.out), 'doctor failed on a valid sealed escrow ledger: ' + d.out.slice(-400));
    assert.ok(!/orphans not measured/.test(d.out), 'doctor orphan scan called the sealed escrow ledger unreadable: ' + d.out.slice(-400));
    assert.ok(!/Unexpected token/.test(d.out), 'doctor leaked a raw JSON parse error for the sealed escrow ledger');
});

console.log('\n=== T1238-VANT-XZ9ET wave v20 clean-install smoke: ' + passed + ' passed, ' + failed + ' failed ===\n');
if (failed) {
    for (const f of failures) console.log('  - ' + f);
}
process.exit(failed ? 1 : 0);
