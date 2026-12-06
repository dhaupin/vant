#!/usr/bin/env node
/**
 * Round 43 — a restore is a VERDICT (bin/backup.js).
 *
 * lib/transform.restore has answered `verdict: complete|partial|failed|empty`
 * with `refused[]` and `brainFiles` since round 41, precisely because it used
 * to report success while every write was denied. `bin/backup.js restore`
 * ignored all of it: it printed 'Restored from: <file>' and exited like a
 * success whatever landed.
 *
 * Measured pre-fix (read scopes only, one brain file in the stone):
 *   [transform] REFUSED 1 of 1 files for vant (0 landed) — see result.refused
 *   Restored from: models/backup/r43.svg      <- no verdict, no refused list
 *   (exit 0 from the CLI's point of view; the bare 'Restored from' is the
 *    only line a script sees)
 *
 * Pins: a partial/refused restore never reads as clean and exits 1; a
 * complete restore still exits 0 with its file byte-identical; the help
 * documents the exit contract.
 *
 * Run: node tests/audit-round43-backupverdict.test.js
 */

'use strict';

const { spawnSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');

const results = { passed: 0, failed: 0, tests: [] };

function test(name, fn) {
    try {
        const r = fn();
        if (r === true || (r && r.success)) {
            results.passed++;
            results.tests.push({ name, status: 'passed' });
            console.log(`  ✓ ${name}`);
        } else {
            results.failed++;
            results.tests.push({ name, status: 'failed', error: (r && r.error) || 'assertion failed' });
            console.log(`  ✗ ${name}: ${(r && r.error) || 'assertion failed'}`);
        }
    } catch (e) {
        results.failed++;
        results.tests.push({ name, status: 'failed', error: e.message.split('\n')[0] });
        console.log(`  ✗ ${name}: ${e.message.split('\n')[0]}`);
    }
}

console.log('\n💾 ROUND 43 — BACKUP RESTORE VERDICT\n');

/**
 * Isolated repo copy (the round-24 backup suite's sandbox): a restore mutates
 * brain state, so it must never run against the live tree.
 */
function makeRepo() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vant-r43-backup-'));
    for (const entry of ['lib', 'bin', 'package.json']) {
        fs.cpSync(path.join(ROOT, entry), path.join(dir, entry), { recursive: true, dereference: true });
    }
    const nm = path.join(ROOT, 'node_modules');
    if (fs.existsSync(nm)) {
        try { fs.symlinkSync(nm, path.join(dir, 'node_modules'), 'dir'); } catch (e) { /* exists */ }
    }
    return dir;
}

function run(dir, args, options = {}) {
    const env = { ...process.env, ...(options.env || {}) };
    delete env.VANT_BRAIN;
    const argv = options.preload ? ['-r', options.preload, ...args] : args;
    const r = spawnSync('node', argv, {
        cwd: dir,
        encoding: 'utf8',
        timeout: 180000,
        env,
    });
    return {
        code: r.status === undefined ? -1 : r.status,
        signal: r.signal,
        stdout: r.stdout || '',
        stderr: r.stderr || '',
        all: (r.stdout || '') + (r.stderr || ''),
    };
}

const IDENTITY = '# identity.md\n\nNAME: R43 Backup Verdict\n';
const BRAIN_DIR = path.join('models', 'private', 'vant');
const STONE = 'models/backup/r43.svg';
const PW = 'r43-backup-pass';

/** Seed a real horcrux with one private brain file, then clear the brain. */
function seedStone(dir) {
    fs.mkdirSync(path.join(dir, BRAIN_DIR), { recursive: true });
    fs.writeFileSync(path.join(dir, BRAIN_DIR, 'identity.md'), IDENTITY);
    const made = run(dir, ['-e', `
(async () => {
    const backup = require('./lib/backup');
    const r = await backup.create({ type: 'horcrux', outputPath: '${STONE}', password: '${PW}' });
    if (!r || !r.path) throw new Error('create returned no path');
    if (!require('fs').existsSync(r.path)) throw new Error('stone missing on disk');
    console.log('SEEDED ' + r.size);
})().catch((e) => { console.error('SEED FAIL: ' + e.message); process.exit(1); });
`], { env: { VANT_BRAIN_PASSWORD: PW } });
    if (made.code !== 0) throw new Error('could not seed the stone: ' + made.stderr.trim().split('\n')[0]);
    fs.rmSync(path.join(dir, BRAIN_DIR), { recursive: true, force: true });
}

/** A preload that denies every write for the whole child process. */
function readScopePreload(dir) {
    const file = path.join(dir, 'preload-read.js');
    fs.writeFileSync(file, [
        "'use strict';",
        "const path = require('path');",
        "const sandbox = require(path.join(process.cwd(), 'lib', 'sandbox'));",
        "sandbox.setScopes(['read']);",
        '',
    ].join('\n'));
    return file;
}

/**
 * A preload that answers bin/backup.js's require('../lib/backup') with a fixed
 * verdict — the CLI's rendering is the subject here, so the module is stubbed
 * rather than reproducing every partial shape through the real transform.
 */
function verdictPreload(dir, verdict) {
    const file = path.join(dir, 'preload-verdict.js');
    const payload = JSON.stringify(verdict);
    fs.writeFileSync(file, [
        "'use strict';",
        "const Module = require('module');",
        'const load = Module._load;',
        'const PAYLOAD = ' + payload + ';',
        'Module._load = function (request, parent, isMain) {',
        "    if (parent && /[\\\\/]bin[\\\\/]backup\\.js$/.test(parent.filename) && /lib[\\\\/]backup(\\.js)?$/.test(request)) {",
        '        return { restore: async () => JSON.parse(JSON.stringify(PAYLOAD)) };',
        '    }',
        '    return load.call(this, request, parent, isMain);',
        '};',
        '',
    ].join('\n'));
    return file;
}

// ============================================
// REFUSED RESTORE (read scopes, real artifact)
// ============================================

test('R43-1 (discriminating) a read-scope restore never reads as clean and exits 1', () => {
    const dir = makeRepo();
    try {
        seedStone(dir);
        // vite: read scopes for this child only — every brain write is denied
        const preload = readScopePreload(dir);
        const r = run(dir, ['bin/backup.js', 'restore', STONE], {
            env: { VANT_BRAIN_PASSWORD: PW },
            preload: './' + path.basename(preload),
        });
        const problems = [];
        if (r.code === 0) problems.push('exited 0 over a restore where every brain file was refused');
        if (!/verdict:\s*partial/.test(r.stdout)) problems.push('no "verdict: partial" line');
        if (!/brain files:\s*0\/1 landed,\s*1 refused/.test(r.stdout)) problems.push('brain files count not reported');
        if (!/Refused 1 brain file\(s\)/.test(r.all)) problems.push('refused files not named');
        if (!/vant\/identity\.md/.test(r.all)) problems.push('the refused file is not named');
        if (/Restore complete|✅/.test(r.all)) problems.push('claims a complete restore');
        if (fs.existsSync(path.join(dir, BRAIN_DIR, 'identity.md'))) problems.push('a file landed despite read scopes');
        return problems.length ? { error: problems.join('; ') } : { success: true };
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test('R43-2 (discriminating) a partial restore names landed vs refused and exits 1', () => {
    const dir = makeRepo();
    try {
        const preload = verdictPreload(dir, {
            restored: ['mode'],
            errors: [{ file: 'vant/a.md', error: 'Write permission required' }],
            refused: [{ brain: 'vant', path: 'a.md', error: 'Write permission required' }],
            brainFiles: { declared: 2, landed: 1, refused: 1 },
            verdict: 'partial',
            complete: false,
            partial: true,
        });
        const r = run(dir, ['bin/backup.js', 'restore', 'models/backup/any.svg'], {
            preload: './' + path.basename(preload),
        });
        const problems = [];
        if (r.code === 0) problems.push('exited 0 on a partial verdict');
        if (!/verdict:\s*partial/.test(r.stdout)) problems.push('no verdict line');
        if (!/brain files:\s*1\/2 landed,\s*1 refused/.test(r.stdout)) problems.push('landed/refused split not printed');
        if (!/vant\/a\.md/.test(r.all)) problems.push('refused file not named');
        if (!/Partial restore/.test(r.all)) problems.push('no partial headline');
        if (/Restore complete|✅|✗/.test(r.all)) problems.push('misreports a partial as complete/failed');
        return problems.length ? { error: problems.join('; ') } : { success: true };
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

// ============================================
// FAILED RESTORE
// ============================================

test('R43-3 (discriminating) a failed restore says nothing landed and exits 1', () => {
    const dir = makeRepo();
    try {
        const preload = verdictPreload(dir, {
            restored: [],
            errors: [{ brainStorage: 'every write was denied' }],
            refused: [{ brain: 'vant', path: 'identity.md', error: 'Write permission required' }],
            brainFiles: { declared: 1, landed: 0, refused: 1 },
            verdict: 'failed',
            complete: false,
            partial: false,
        });
        const r = run(dir, ['bin/backup.js', 'restore', 'models/backup/any.svg'], {
            preload: './' + path.basename(preload),
        });
        const problems = [];
        if (r.code === 0) problems.push('exited 0 on a failed verdict');
        if (!/verdict:\s*failed/.test(r.stdout)) problems.push('no verdict line');
        if (!/restored:\s*\(nothing\)/.test(r.stdout)) problems.push('does not say nothing was restored');
        if (!/Restore failed/.test(r.all)) problems.push('no failure headline');
        if (/Restore complete|✅|Partial restore/.test(r.all)) problems.push('misreports a failure');
        return problems.length ? { error: problems.join('; ') } : { success: true };
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

// ============================================
// CONTROLS
// ============================================

test('R43-4 (control) a complete restore still exits 0 with its file byte-identical', () => {
    const dir = makeRepo();
    try {
        seedStone(dir);
        const r = run(dir, ['bin/backup.js', 'restore', STONE], { env: { VANT_BRAIN_PASSWORD: PW } });
        const problems = [];
        if (r.code !== 0) problems.push('a complete restore exited ' + r.code);
        if (!/verdict:\s*complete/.test(r.stdout)) problems.push('no complete verdict');
        if (!/brain files:\s*1\/1 landed/.test(r.stdout)) problems.push('landed count wrong');
        const landed = path.join(dir, BRAIN_DIR, 'identity.md');
        if (!fs.existsSync(landed)) problems.push('identity.md not on disk');
        else if (fs.readFileSync(landed, 'utf8') !== IDENTITY) problems.push('identity.md differs from the stone');
        return problems.length ? { error: problems.join('; ') } : { success: true };
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test('R43-5 (control) the help documents the exit contract', () => {
    const dir = makeRepo();
    try {
        const r = run(dir, ['bin/backup.js', '--help']);
        const problems = [];
        if (r.code !== 0) problems.push('--help exited ' + r.code);
        if (!/exit 0 only on a complete restore/i.test(r.stdout)) problems.push('help does not say a restore exits 0 only when complete');
        if (!/partial\/failed\/empty restore exits 1/i.test(r.stdout)) problems.push('help does not name the refusal exit');
        return problems.length ? { error: problems.join('; ') } : { success: true };
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

// ============================================
// SUMMARY
// ============================================

console.log(`\n=== Results: ${results.passed} passed, ${results.failed} failed ===\n`);
process.exit(results.failed > 0 ? 1 : 0);
