#!/usr/bin/env node
/**
 * Round 419 pin: a backup artifact on an at-rest encrypted install must not
 * hold module state in clear.
 *
 * Proved on axolotl 47071976: `vant backup create json` and `vant backup
 * create incremental` wrote msg / teams / consensus markers in plaintext on a
 * fresh encrypted install, because lib/transform.js gather() returns live
 * module state and lib/backup.js wrapped it as-is. Docs promise sealed records.
 *
 * Each pin runs the real CLI in a scratch directory (a fresh encrypted
 * install), so the whole chain is exercised: init, module writes, backup,
 * validate, restore.
 *
 * Run: node tests/redteam-backup-seal.test.js
 */

'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const VANT = path.join(ROOT, 'bin', 'vant.js');
const PREFIX = 'vant-enc:v1:';

let passed = 0;
let failed = 0;

function check(name, fn) {
    try {
        fn();
        passed++;
        console.log('  \u2713 ' + name);
    } catch (e) {
        failed++;
        console.log('  \u2717 ' + name + ': ' + (e && e.message ? e.message : e));
    }
}
function assert(cond, msg) { if (!cond) throw new Error(msg); }

function run(cwd, args, env) {
    const r = spawnSync(process.execPath, [VANT, ...args], {
        cwd,
        encoding: 'utf8',
        timeout: 120000,
        env: { ...process.env, VANT_GATE_QUIET: '1', VANT_BRAIN_QUIET: '1', ...(env || {}) }
    });
    return { code: r.status, out: (r.stdout || '') + (r.stderr || '') };
}

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vant-rt419-'));
const MSG = 'RT419_SECRET_MSG_7Q2';
const TEAM = 'RT419_SECRET_TEAM_8W3';

console.log('\n\ud83d\udd10 BACKUP ARTIFACT SEAL (round 419)\n');

let jsonFile = '';
let deltaFile = '';

check('B0: fresh encrypted install accepts the writes', () => {
    const init = run(dir, ['init', '--yes']);
    assert(init.code === 0, 'init failed: ' + init.out.slice(-300));
    assert(fs.readFileSync(path.join(dir, '.env'), 'utf8').includes('VANT_STORAGE_KEY'),
        'init did not mint a storage key');
    const m = run(dir, ['msg', 'send', 'bob', MSG]);
    assert(m.code === 0, 'msg send failed: ' + m.out.slice(-200));
    const t = run(dir, ['teams', 'create', TEAM]);
    assert(t.code === 0, 'teams create failed: ' + t.out.slice(-200));
});

check('B1: JSON backup and incremental delta carry no plaintext module state', () => {
    const j = run(dir, ['backup', 'create', 'json']);
    assert(j.code === 0, 'json backup failed: ' + j.out.slice(-300));
    const d = run(dir, ['backup', 'create', 'incremental']);
    assert(d.code === 0, 'incremental backup failed: ' + d.out.slice(-300));
    const bdir = path.join(dir, 'models', 'backup');
    const names = fs.readdirSync(bdir);
    jsonFile = path.join(bdir, names.find((n) => /^backup-json-.*\.json$/.test(n)) || '');
    deltaFile = path.join(bdir, names.find((n) => /\.delta\.json$/.test(n)) || '');
    assert(jsonFile && fs.existsSync(jsonFile), 'no json artifact: ' + JSON.stringify(names));
    assert(deltaFile && fs.existsSync(deltaFile), 'no delta artifact: ' + JSON.stringify(names));

    for (const file of [jsonFile, deltaFile]) {
        const raw = fs.readFileSync(file, 'utf8');
        assert(!raw.includes(MSG), path.basename(file) + ' leaks the message marker');
        assert(!raw.includes(TEAM), path.basename(file) + ' leaks the team marker');
    }
    const env = JSON.parse(fs.readFileSync(jsonFile, 'utf8'));
    assert(env.payload && typeof env.payload === 'object', 'json payload is not an object');
    const sealedSections = Object.entries(env.payload)
        .filter(([name]) => name !== 'brainStorage')
        .filter(([, value]) => typeof value === 'string' && value.startsWith(PREFIX));
    assert(sealedSections.length > 1,
        'json payload sections are not sealed (got ' + sealedSections.length + ' sealed of ' +
        Object.keys(env.payload).length + ')');
    for (const [, value] of Object.entries(env.payload)) {
        if (typeof value === 'string') assert(value.startsWith(PREFIX), 'a payload section holds plain text');
    }
    // brainStorage keeps its own per-record seals and must not be stringified again.
    assert(env.payload.brainStorage && typeof env.payload.brainStorage === 'object',
        'brainStorage was sealed as a whole section');
    const pkg = JSON.parse(fs.readFileSync(deltaFile, 'utf8'));
    assert(pkg.restorable === false, 'delta lost its non-restorable shape');
    assert(typeof pkg.delta === 'string' && pkg.delta.startsWith(PREFIX),
        'delta body is not a sealed vant-enc string (got ' + typeof pkg.delta + ')');
});

check('B2: validate and restore still open the sealed payload with the same key', () => {
    const v = run(dir, ['backup', 'validate', jsonFile]);
    assert(/Validation: PASS/.test(v.out), 'validate did not pass: ' + v.out.slice(-300));
    // Drop the live msg state, then restore the artifact: the messages must
    // come back from the unsealed payload.
    fs.rmSync(path.join(dir, 'models', 'private', 'vant', 'state', 'msg-conversations.json'), { force: true });
    const r = run(dir, ['backup', 'restore', jsonFile]);
    assert(/verdict: complete/.test(r.out), 'restore verdict was not complete: ' + r.out.slice(-400));
    assert(r.code === 0, 'restore exited ' + r.code);
    const read = run(dir, ['msg', 'list']);
    assert(/Messages: 1/.test(read.out), 'msg did not come back after restore: ' + read.out.slice(-300));
    const raw = JSON.parse(fs.readFileSync(jsonFile, 'utf8'));
    const resealed = Object.entries(raw.payload || {})
        .some(([name, value]) => name !== 'brainStorage' && typeof value === 'string' && value.startsWith(PREFIX));
    assert(resealed, 'restore rewrote the artifact sections in plaintext');
});

check('B3: a wrong storage key cannot open the sealed artifact', () => {
    // .env sets the real key; an explicit env value wins over the file.
    const bad = run(dir, ['backup', 'validate', jsonFile], { VANT_STORAGE_KEY: 'wrong-key-wrong-key-wrong-key-wrong-key' });
    assert(!/Validation: PASS/.test(bad.out), 'a wrong key validated the artifact: ' + bad.out.slice(-200));
    const badRestore = run(dir, ['backup', 'restore', jsonFile], { VANT_STORAGE_KEY: 'wrong-key-wrong-key-wrong-key-wrong-key' });
    assert(badRestore.code !== 0 || !/verdict: complete/.test(badRestore.out),
        'a wrong key restored the artifact: ' + badRestore.out.slice(-200));
});

try { fs.rmSync(dir, { recursive: true, force: true }); } catch (e) { /* best effort */ }

console.log('\n' + passed + ' passed, ' + failed + ' failed\n');
process.exit(failed ? 1 : 0);
