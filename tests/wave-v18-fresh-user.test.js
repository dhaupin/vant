#!/usr/bin/env node
/**
 * T1232-VANT-173X3: fresh-user onboarding flow pins.
 *
 * Walks a brand-new user in an isolated scratch folder inside the workspace:
 * init -> onboard -> start -> first memory write/read -> read the brain back.
 *
 * Pins the user-visible fixes from the walkthrough:
 *   F1  init (no TTY) writes config.ini/.env and points later optional setup
 *       at `vant setup`, not a rerun of `vant init` that keeps config.ini.
 *   F2  bare `vant onboard` on a fresh tree shows FRESH install state and
 *       next steps, not `Version: unknown` / `Status: unknown`.
 *   F3  `vant onboard files` on a fresh tree names the seed step.
 *   F4  `vant start` seeds the starter brain, says files are sealed at rest,
 *       and points the token half at .env (never at `vant setup`, which sets no
 *       secret).
 *   F5  bare `vant onboard` after start shows CURRENT + 4 files; `onboard
 *       read identity.md` prints one heading and the decrypted content.
 *   F6  `vant remember <key> <value>` then `vant remember <key>` round-trips
 *       across separate processes.
 *   F7  `vant health` and a second `vant start` succeed after the first memory
 *       write sealed .audit.json at rest (health unseals read-only).
 */

'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const TMP_ROOT = path.join(ROOT, 'tmp');
fs.mkdirSync(TMP_ROOT, { recursive: true });
const SCRATCH = fs.mkdtempSync(path.join(TMP_ROOT, 'wave-v18-fresh-'));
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
        failures.push(name + ': ' + (e && e.message ? e.message : e));
        console.log('  \u2717 ' + name + ': ' + (e && e.message ? e.message.split('\n')[0] : e));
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

const steps = {};

console.log('\nT1232-VANT-173X3 wave v18 fresh-user onboarding pins\n');

// Run the walk once; checks below grade each user-visible step.
steps.init = run(['init']);
steps.onboardFresh = run(['onboard']);
steps.filesFresh = run(['onboard', 'files']);
steps.start = run(['start']);
steps.onboard = run(['onboard']);
steps.read = run(['onboard', 'read', 'identity.md']);
steps.write = run(['remember', 'first-note', 'hello from a new user']);
steps.recall = run(['remember', 'first-note']);
steps.health = run(['health']);
steps.restart = run(['start']);

check('F1 init in a fresh folder succeeds and points later setup at vant setup', () => {
    const r = steps.init;
    assert.strictEqual(r.code, 0, 'init exit ' + r.code + ': ' + tail(r));
    assert.ok(fs.existsSync(path.join(SCRATCH, 'config.ini')), 'config.ini missing');
    assert.ok(fs.existsSync(path.join(SCRATCH, '.env')), '.env missing');
    assert.ok(/no terminal detected/i.test(r.out), 'init did not explain the non-TTY defaults');
    assert.ok(/vant setup/.test(r.out), 'init did not point optional setup at vant setup');
    assert.ok(!/Rerun `vant init`/.test(r.out), 'init still tells the user to rerun init, which keeps config.ini');
    assert.ok(/init summary/.test(r.out), 'init summary missing');
});

check('F2 bare onboard on a fresh tree shows install state and next steps', () => {
    const r = steps.onboardFresh;
    assert.strictEqual(r.code, 0, 'onboard exit ' + r.code + ': ' + tail(r));
    assert.ok(/Install state: FRESH/.test(r.stdout), 'fresh install state missing: ' + r.stdout.slice(0, 300));
    assert.ok(/Brain Files \(0\)/.test(r.stdout), 'zero brain file count missing');
    assert.ok(/Next steps:/.test(r.stdout), 'fresh onboard printed no next steps');
    assert.ok(/vant start/.test(r.stdout), 'next steps do not name vant start');
    assert.ok(!/Version: unknown/.test(r.stdout), 'fresh onboard still printed Version: unknown');
    assert.ok(!/Status: unknown/.test(r.stdout), 'fresh onboard still printed Status: unknown');
});

check('F3 onboard files on a fresh tree tells the user how to seed files', () => {
    const r = steps.filesFresh;
    assert.strictEqual(r.code, 0, 'onboard files exit ' + r.code + ': ' + tail(r));
    assert.ok(/none yet/.test(r.stdout) && /vant start/.test(r.stdout),
        'empty onboard files gave no seed hint: ' + r.stdout.slice(0, 200));
});

check('F4 start seeds the brain, reports sealed files, and points sync setup at setup', () => {
    const r = steps.start;
    assert.strictEqual(r.code, 0, 'start exit ' + r.code + ': ' + tail(r));
    for (const f of ['identity.md', 'goals.md', 'lessons.md', 'start.md']) {
        assert.ok(fs.existsSync(path.join(SCRATCH, 'models', 'private', 'vant', f)), 'missing seeded ' + f);
    }
    assert.ok(fs.existsSync(path.join(SCRATCH, 'models', 'state.json')), 'start did not record models/state.json');
    assert.ok(/Seeded starter brain: models\/private\/vant\//.test(r.stdout), 'seed line missing');
    assert.ok(/Files are sealed at rest/.test(r.stdout), 'fresh encrypted brain did not say it is sealed');
    assert.ok(/vant onboard read identity\.md/.test(r.stdout), 'start did not name the read command');
    assert.ok(/Ready!/.test(r.stdout), 'start did not reach Ready');
    assert.ok(/Remote sync is not configured/.test(r.stdout), 'sync readiness line missing');
    assert.ok(/in \.env/.test(r.stdout), 'sync advice does not name the .env mechanism');
    assert.ok(!/vant setup/.test(r.stdout), 'sync advice points at `vant setup`, which cannot set a secret');
    assert.ok(!/Run "vant init"/.test(r.stdout), 'sync advice still points at vant init');
});

check('F5 onboard after start shows CURRENT and read prints one heading plus content', () => {
    const onb = steps.onboard;
    assert.strictEqual(onb.code, 0, 'onboard exit ' + onb.code + ': ' + tail(onb));
    assert.ok(/Install state: CURRENT/.test(onb.stdout), 'current install state missing: ' + onb.stdout.slice(0, 300));
    assert.ok(/Brain Files \(4\)/.test(onb.stdout), 'expected 4 seeded files: ' + onb.stdout.slice(0, 300));
    assert.ok(!/Version: unknown/.test(onb.stdout), 'started onboard still printed Version: unknown');
    assert.ok(!/Status: unknown/.test(onb.stdout), 'started onboard still printed Status: unknown');

    const read = steps.read;
    assert.strictEqual(read.code, 0, 'onboard read exit ' + read.code + ': ' + tail(read));
    assert.ok(/NAME: vant/.test(read.stdout), 'identity content missing or unreadable');
    const headings = (read.stdout.match(/^# identity\.md$/gm) || []).length;
    assert.strictEqual(headings, 1, 'expected one identity heading, got ' + headings);
});

check('F6 first memory write and read round-trip across processes', () => {
    const w = steps.write;
    assert.strictEqual(w.code, 0, 'remember write exit ' + w.code + ': ' + tail(w));
    assert.ok(/Remembered: first-note/.test(w.stdout), 'write did not confirm storing the value');
    const r = steps.recall;
    assert.strictEqual(r.code, 0, 'remember read exit ' + r.code + ': ' + tail(r));
    assert.ok(/hello from a new user/.test(r.stdout), 'read did not return the written value');
});

check('F7 health and a second start succeed after the encrypted audit append', () => {
    const h = steps.health;
    assert.strictEqual(h.code, 0, 'health exit ' + h.code + ': ' + tail(h));
    assert.ok(/audit trail readable/.test(h.out), 'health did not report a readable sealed audit trail: ' + tail(h));
    assert.ok(!/audit trail unreadable/.test(h.out), 'health still calls the sealed audit trail unreadable');
    const s = steps.restart;
    assert.strictEqual(s.code, 0, 'second start exit ' + s.code + ': ' + tail(s));
    assert.ok(/Ready!/.test(s.stdout), 'second start did not reach Ready');
});

console.log(`\n=== T1232-VANT-173X3 fresh-user pins: ${passed} passed, ${failed} failed ===\n`);
process.exit(failed === 0 ? 0 : 1);
