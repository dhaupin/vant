#!/usr/bin/env node
/**
 * T1210-VANT-7V8JN pins: project-root anchoring for migrate/qc/horcrux and
 * fresh-brain horcrux drills.
 *
 *   M1  `vant migrate` in a scratch project previews and applies THAT project's
 *       legacy tree, not the package checkout's models/ tree.
 *   Q1  `vant qc` runs its child CLIs with the caller project as cwd; its
 *       round-trips land in the scratch brain.
 *   H1  `vant horcrux restore --help` prints usage, exits 0 and restores nothing.
 *   H2  `vant horcrux create` with no path writes under the caller project.
 *   H3  `vant horcrux refresh` with no path refreshes the caller project's boot
 *       stone in place, not the package checkout's stone.
 *   H4  `vant horcrux drill --brain <name>` passes on a fresh brain carrying
 *       empty `.locks`/`.wal` runtime directories and leaves no scratch brain.
 *
 * Every child runs in its own temp cwd. Run:
 *   node tests/wave-v14-migrate-qc-horcrux.test.js
 */

'use strict';

const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const BIN = path.join(ROOT, 'bin', 'vant.js');
const TMP_DIRS = [];

let passed = 0;
let failed = 0;

function ok(name) {
    passed++;
    console.log('  \u2713 ' + name);
}
function fail(name, detail) {
    failed++;
    console.log('  \u2717 ' + name + (detail ? ' \u2014 ' + detail : ''));
}
function check(name, fn) {
    try {
        const detail = fn();
        if (detail === false) fail(name, 'assertion failed');
        else ok(name);
    } catch (e) {
        fail(name, String((e && e.message) || e).split('\n')[0]);
    }
}
function assert(cond, msg) { if (!cond) throw new Error(msg || 'assertion failed'); }

function tempDir(prefix) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    TMP_DIRS.push(dir);
    return dir;
}
function write(dir, rel, body) {
    const abs = path.join(dir, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, body);
}
function cleanEnv(extra) {
    const env = Object.assign({}, process.env, {
        VANT_GATE_QUIET: '1',
        VANT_GATE_STRICT: '0'
    });
    for (const k of ['VANT_BRAIN', 'VANT_BRAIN_PATH', 'MODEL_PATH', 'VANT_STORAGE_PATH',
        'VANT_REPO_ROOT', 'VANT_BRAIN_PASSWORD', 'VANT_STORAGE_ENCRYPT', 'VANT_STORAGE_KEY',
        'VANT_TOKEN_SECRET', 'VANT_AUDIT_HEAD_SECRET']) {
        delete env[k];
    }
    return Object.assign(env, extra || {});
}
function run(cwd, args, extraEnv, timeoutMs) {
    const r = spawnSync(process.execPath, [BIN, ...args], {
        cwd,
        encoding: 'utf8',
        timeout: timeoutMs || 120000,
        env: cleanEnv(extraEnv)
    });
    return {
        code: r.status === null ? -1 : r.status,
        stdout: r.stdout || '',
        stderr: r.stderr || '',
        out: (r.stdout || '') + (r.stderr || '')
    };
}
function sha256File(file) {
    return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

process.on('exit', () => {
    for (const dir of TMP_DIRS) {
        try { fs.rmSync(dir, { recursive: true, force: true }); } catch (e) { /* best effort */ }
    }
});

console.log('\nT1210-VANT-7V8JN: migrate/qc/horcrux project-root pins\n');

check('M1 vant migrate previews and applies the caller project models tree', () => {
    const dir = tempDir('vant-t1210-migrate-');
    write(dir, 'models/public/identity.md', '# identity\n\nNAME: scratch\n');
    write(dir, 'models/public/lessons.md', '# lessons\n');
    write(dir, 'models/public/goals.md', '# goals\n');
    write(dir, 'models/state.json', JSON.stringify({ stack: ['vant'], currentBrain: 'vant', neurons: {} }));

    const preview = run(dir, ['migrate']);
    assert(preview.code === 0, 'preview exit ' + preview.code + ': ' + preview.out.slice(-240));
    assert(/legacy\.multibrain-import/.test(preview.out), 'preview did not plan the scratch legacy tree: ' + preview.out.slice(0, 240));
    assert(/models\/public\/identity\.md/.test(preview.out), 'preview did not name the scratch file: ' + preview.out.slice(0, 240));
    assert(!fs.existsSync(path.join(dir, 'models', 'private', '.layout-version.json')), 'preview wrote a marker');

    const apply = run(dir, ['migrate', '--apply', '--brain-name', 'scratchbrain']);
    assert(apply.code === 0, 'apply exit ' + apply.code + ': ' + apply.out.slice(-240));
    assert(fs.existsSync(path.join(dir, 'models', 'public', 'scratchbrain', 'identity.md')), 'apply did not import into the scratch brain');
    assert(fs.existsSync(path.join(dir, 'models', 'private', '.layout-version.json')), 'apply did not write the scratch marker');
    assert(/Layout at v3/.test(apply.out), 'apply did not report the scratch layout version: ' + apply.out.slice(-200));
});

check('Q1 vant qc runs child CLIs in the caller project', () => {
    const dir = tempDir('vant-t1210-qc-');
    write(dir, 'models/private/vant/identity.md', '# identity\n\nhello\n');
    write(dir, 'models/state.json', JSON.stringify({ stack: ['vant'], currentBrain: 'vant' }));
    const r = run(dir, ['qc', '--json'], {}, 150000);
    assert(r.code === 0, 'qc exit ' + r.code + ': ' + r.out.slice(-300));
    const start = r.stdout.indexOf('{');
    assert(start !== -1, 'qc --json printed no object: ' + r.out.slice(-200));
    const summary = JSON.parse(r.stdout.slice(start));
    assert(summary.ok === true && summary.failed === 0, 'qc failed: ' + JSON.stringify(summary.failures || summary));
    assert(fs.existsSync(path.join(dir, 'models', 'private', 'vant', '.audit.json')), 'qc round-trips did not land in the scratch brain');
    assert(fs.existsSync(path.join(dir, 'models', 'private', 'vant', '.brain-anchor.jsonl')), 'qc did not anchor the scratch brain');
});

check('H1 vant horcrux restore --help shows usage and restores nothing', () => {
    const dir = tempDir('vant-t1210-restore-help-');
    const r = run(dir, ['horcrux', 'restore', '--help']);
    assert(r.code === 0, 'restore --help exit ' + r.code + ': ' + r.out.slice(0, 200));
    assert(/vant horcrux restore \[path\] \[password\]/.test(r.out), 'restore --help printed no usage: ' + r.out.slice(0, 200));
    assert(!/Restoring from:/.test(r.out), 'restore --help attempted a restore: ' + r.out.slice(0, 200));
    assert(!fs.existsSync(path.join(dir, 'models')), 'restore --help created files under models/');
});

check('H2 vant horcrux create default path writes under the caller project', () => {
    const dir = tempDir('vant-t1210-create-');
    write(dir, 'models/private/vant/identity.md', '# identity\n\nhello\n');
    write(dir, 'models/state.json', JSON.stringify({ stack: ['vant'], currentBrain: 'vant' }));
    const r = run(dir, ['horcrux', 'create'], { VANT_BRAIN_PASSWORD: 'scratchpw' });
    assert(r.code === 0, 'create exit ' + r.code + ': ' + r.out.slice(-300));
    const stone = path.join(dir, 'models', 'public', 'vant', 'boot', 'vant-horcrux.svg');
    assert(fs.existsSync(stone), 'create did not write the cwd default stone: ' + r.out.slice(-240));
    assert(r.out.includes(path.resolve(stone)), 'create output does not name the cwd stone: ' + r.out.slice(-240));
});

check('H3 vant horcrux refresh refreshes the caller project boot stone in place', () => {
    const dir = tempDir('vant-t1210-refresh-');
    write(dir, 'models/private/vant/identity.md', '# identity\n\nhello\n');
    write(dir, 'models/public/vant/identity.md', '# public\n');
    write(dir, 'models/state.json', JSON.stringify({ stack: ['vant'], currentBrain: 'vant' }));
    const stone = path.join(dir, 'models', 'public', 'vant', 'boot', 'vant-p_refreshpw.svg');
    const made = run(dir, ['horcrux', 'create', stone, 'refreshpw', '--brains', 'vant']);
    assert(made.code === 0, 'setup create exit ' + made.code + ': ' + made.out.slice(-240));
    const packageStone = path.join(ROOT, 'models', 'public', 'vant', 'boot', 'axolotl-p_axolotl2026.svg');
    const packageBefore = fs.existsSync(packageStone) ? sha256File(packageStone) : null;
    const before = sha256File(stone);
    write(dir, 'models/private/vant/identity.md', '# identity\n\nchanged after create\n');

    const r = run(dir, ['horcrux', 'refresh'], { VANT_BRAIN_PASSWORD: 'refreshpw' });
    assert(r.code === 0, 'refresh exit ' + r.code + ': ' + r.out.slice(-300));
    assert(r.out.includes(path.resolve(stone)), 'refresh did not target the cwd boot stone: ' + r.out.slice(-240));
    assert(sha256File(stone) !== before, 'refresh left the scratch stone unchanged');
    if (packageBefore) assert(sha256File(packageStone) === packageBefore, 'refresh modified the package checkout stone');
});

check('H4 vant horcrux drill passes on a fresh brain with empty .locks/.wal dirs', () => {
    const dir = tempDir('vant-t1210-drill-');
    write(dir, 'models/private/brain/identity.md', '# identity\n\nfresh brain\n');
    fs.mkdirSync(path.join(dir, 'models', 'private', 'brain', '.locks'), { recursive: true });
    fs.mkdirSync(path.join(dir, 'models', 'private', 'brain', '.wal'), { recursive: true });
    write(dir, 'models/state.json', JSON.stringify({ stack: ['brain'], currentBrain: 'brain' }));

    const r = run(dir, ['horcrux', 'drill', '--brain', 'brain', '--json'], {}, 150000);
    assert(r.code === 0, 'drill exit ' + r.code + ': ' + r.out.slice(-400));
    const start = r.stdout.indexOf('{');
    assert(start !== -1, 'drill --json printed no receipt: ' + r.out.slice(-240));
    const receipt = JSON.parse(r.stdout.slice(start));
    assert(receipt.drill === 'pass', 'drill receipt was not pass: ' + JSON.stringify(receipt.failures || receipt));
    assert((receipt.steps || []).every((s) => s.ok), 'a drill step failed: ' + JSON.stringify(receipt.steps));
    assert(fs.existsSync(path.join(dir, 'models', 'private', 'brain', 'identity.md')), 'the source brain changed');
    assert(!fs.existsSync(path.join(dir, 'models', 'private', receipt.scratch.brain)), 'the drill left its scratch brain behind');
});

console.log('\n=== T1210-VANT-7V8JN: ' + passed + ' passed, ' + failed + ' failed ===');
process.exit(failed === 0 ? 0 : 1);
