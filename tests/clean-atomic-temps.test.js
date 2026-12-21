#!/usr/bin/env node
/**
 * The atomic-write crash residue nobody removed.
 *
 * `lib/primitives.atomicWriteFile` is temp + fsync + rename, and its own header
 * says a crash can leave the temp behind: `.<basename>.<uuid>.tmp` beside the
 * target. Nothing else ever removed one, so a killed `bin/docs-build.js` left
 * hidden temps in `docs/` forever - round 317 found three of them, and the only
 * reason they went away was a test that swept up after its own kill probe.
 *
 * `vant clean tmp` now sweeps them, matched on the primitive's own shape (a v4
 * uuid between the dots) and gated on the retention window, so:
 *   - a user's `.foo.tmp` is never touched (it is not the primitive's shape),
 *   - a temp a LIVE write is holding right now is never touched (too fresh),
 *   - `node_modules`, `.git`, `dist`, `.locks` are never walked,
 *   - the walk is depth-bounded.
 *
 * Each case copies bin/ + lib/ into a throwaway tree and drives the REAL
 * `bin/clean.js` there, so the sweep's own `__dirname/..` IS the fixture root and
 * the operator's checkout is never in reach.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const UUID = 'a1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d';
const UUID2 = 'ffffffff-1111-4222-8333-444455556666';

const results = { passed: 0, failed: 0 };
function test(name, fn) {
    try {
        const r = fn();
        if (r === true) { results.passed++; console.log(`  ✓ ${name}`); }
        else { results.failed++; console.log(`  ✗ ${name}: ${r || 'assertion failed'}`); }
    } catch (e) {
        results.failed++;
        console.log(`  ✗ ${name}: ${e.message}`);
    }
}

const trees = [];
function sandbox() {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vant-clean-atomic-'));
    for (const dir of ['bin', 'lib']) {
        fs.cpSync(path.join(ROOT, dir), path.join(root, dir), { recursive: true });
    }
    // lib/version.js reads ../package.json: without it the sandbox module cannot
    // load and the gate fails CLOSED (correctly), which would grade the fixture
    // instead of the sweep.
    fs.cpSync(path.join(ROOT, 'package.json'), path.join(root, 'package.json'));
    // models/public carries the template a boot reads; the sweep does not need it
    // but config load is happier with a models root present
    fs.mkdirSync(path.join(root, 'models', 'public'), { recursive: true });
    fs.symlinkSync(path.join(ROOT, 'node_modules'), path.join(root, 'node_modules'), 'dir');
    trees.push(root);
    return root;
}

function run(root, args = ['tmp']) {
    return spawnSync(process.execPath, [path.join(root, 'bin', 'clean.js'), ...args], {
        cwd: root,
        env: { ...process.env, VANT_GATE_QUIET: '1', VANT_BRAIN: '' },
        encoding: 'utf8',
        timeout: 90000
    });
}

function write(dir, name, ageHours = 0) {
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, name);
    fs.writeFileSync(file, 'partial');
    if (ageHours > 0) {
        const seconds = (Date.now() - ageHours * 3600 * 1000) / 1000;
        fs.utimesSync(file, seconds, seconds);
    }
    return file;
}

console.log('clean: atomic-write crash residue');

test('T1 a stale write temp under docs/ is removed', () => {
    const root = sandbox();
    const stale = write(path.join(root, 'docs', 'reference'), `.api-runtime.md.${UUID}.tmp`, 72);
    const r = run(root);
    if (r.status !== 0) return `exit ${r.status}: ${(r.stderr || '').slice(0, 200)}`;
    if (fs.existsSync(stale)) return 'a 3-day-old write temp survived the sweep';
    return true;
});

test('T2 a FRESH write temp is kept (a live write may hold it)', () => {
    const root = sandbox();
    const fresh = write(path.join(root, 'docs'), `.index.md.${UUID}.tmp`, 0);
    const r = run(root);
    if (r.status !== 0) return `exit ${r.status}: ${(r.stderr || '').slice(0, 200)}`;
    if (!fs.existsSync(fresh)) return 'a seconds-old temp was deleted - a live write can own that file';
    return true;
});

test('T3 a dotfile that is NOT the primitive shape is kept', () => {
    const root = sandbox();
    const mine = write(path.join(root, 'docs'), '.foo.tmp', 72);
    const env = write(root, '.env', 72);
    const r = run(root);
    if (r.status !== 0) return `exit ${r.status}: ${(r.stderr || '').slice(0, 200)}`;
    if (!fs.existsSync(mine)) return 'the sweep deleted a .tmp that is not an atomicWriteFile temp';
    if (!fs.existsSync(env)) return 'the sweep deleted .env';
    return true;
});

test('T4 --dry-run names the temp and removes nothing', () => {
    const root = sandbox();
    const stale = write(path.join(root, 'docs'), `.schema.md.${UUID2}.tmp`, 72);
    const r = run(root, ['tmp', '--dry-run']);
    if (r.status !== 0) return `exit ${r.status}: ${(r.stderr || '').slice(0, 200)}`;
    if (!fs.existsSync(stale)) return '--dry-run deleted the temp';
    if (!/Would remove stale write temp/.test(r.stdout)) return 'the dry run did not name the temp it would remove';
    return true;
});

test('T5 node_modules is never walked', () => {
    const root = sandbox();
    const dep = write(path.join(root, 'node_modules', 'some-pkg'), `.x.md.${UUID}.tmp`, 72);
    const r = run(root);
    if (r.status !== 0) return `exit ${r.status}: ${(r.stderr || '').slice(0, 200)}`;
    if (!fs.existsSync(dep)) return 'the sweep entered node_modules';
    return true;
});

test('T6 the walk is depth-bounded (a temp 8 levels down survives)', () => {
    const root = sandbox();
    const deep = write(path.join(root, ...Array(8).fill('deep')), `.x.md.${UUID}.tmp`, 72);
    const r = run(root);
    if (r.status !== 0) return `exit ${r.status}: ${(r.stderr || '').slice(0, 200)}`;
    if (!fs.existsSync(deep)) return 'the walk went past its depth bound';
    return true;
});

test('T7 the counts report what it did', () => {
    const root = sandbox();
    write(path.join(root, 'docs'), `.a.md.${UUID}.tmp`, 72);
    write(path.join(root, 'docs'), `.b.md.${UUID2}.tmp`, 72);
    const r = run(root);
    if (r.status !== 0) return `exit ${r.status}: ${(r.stderr || '').slice(0, 200)}`;
    const m = /Cleaned: (\d+)/.exec(r.stdout);
    if (!m) return 'no Cleaned count in the output';
    if (Number(m[1]) < 2) return `Cleaned reported ${m[1]} for two stale temps`;
    return true;
});

for (const t of trees) { try { fs.rmSync(t, { recursive: true, force: true }); } catch (e) { /* temp */ } }

console.log(`\n=== clean atomic residue: ${results.passed} passed, ${results.failed} failed ===\n`);
process.exit(results.failed ? 1 : 0);
