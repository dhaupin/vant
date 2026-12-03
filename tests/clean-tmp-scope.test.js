#!/usr/bin/env node
/**
 * The OS temp dir is shared with every other process on the host.
 *
 * `vant clean` used to sweep it whole: `cleanTmp()` unlinked EVERY regular
 * file in `os.tmpdir()`, so a cleanup aimed at vant's own scratch files
 * deleted another application's lock file, an editor's swap file, or a
 * neighbouring job's log. The code even carried the note "the bare '/tmp'
 * sweep is aggressive (shared OS dir) and is a candidate for removal".
 *
 * The sweep is now scoped to entries this project owns (`vant-` prefix) and
 * only once they are older than the retention window, because a fresh vant-
 * file may belong to a live vant process. Project-local `.agent_tmp/` and
 * `tmp/` keep their full sweep - those directories belong to the tree.
 *
 * Each case drives the REAL `bin/clean.js` as a child with TMPDIR and cwd
 * pointed at a throwaway tree, so the shipped logic runs and the host's own
 * temp dir is never in reach.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const BIN = path.join(ROOT, 'bin', 'clean.js');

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
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vant-clean-scope-'));
    const osTmp = path.join(root, 'ostmp');
    fs.mkdirSync(osTmp);
    fs.mkdirSync(path.join(root, 'tmp'));
    trees.push(root);
    return { root, osTmp };
}

function run(sb, args = ['tmp']) {
    return spawnSync(process.execPath, [BIN, ...args], {
        cwd: sb.root,
        env: { ...process.env, TMPDIR: sb.osTmp, VANT_GATE_QUIET: '1' },
        encoding: 'utf8',
        timeout: 60000
    });
}

function age(file, hours) {
    const seconds = (Date.now() - hours * 3600 * 1000) / 1000;
    fs.utimesSync(file, seconds, seconds);
}

console.log('clean tmp scope');

test('a file the project does not own survives the sweep', () => {
    const sb = sandbox();
    const decoy = path.join(sb.osTmp, 'other-app.lock');
    fs.writeFileSync(decoy, 'x');
    age(decoy, 72);
    const r = run(sb);
    if (r.status !== 0) return `exit ${r.status}: ${r.stderr.slice(0, 200)}`;
    if (!fs.existsSync(decoy)) return 'the decoy was deleted - the OS temp dir is not ours to sweep';
    return true;
});

test('a stale vant- file in the OS temp dir is removed', () => {
    const sb = sandbox();
    const stale = path.join(sb.osTmp, 'vant-horcrux-1.svg');
    fs.writeFileSync(stale, 'x');
    age(stale, 48);
    const r = run(sb);
    if (r.status !== 0) return `exit ${r.status}: ${r.stderr.slice(0, 200)}`;
    if (fs.existsSync(stale)) return 'a stale vant-owned temp file was left behind';
    return true;
});

test('a fresh vant- file is left alone (it may belong to a live process)', () => {
    const sb = sandbox();
    const live = path.join(sb.osTmp, 'vant-rust-eval-1.json');
    fs.writeFileSync(live, 'x');
    const r = run(sb);
    if (r.status !== 0) return `exit ${r.status}: ${r.stderr.slice(0, 200)}`;
    if (!fs.existsSync(live)) return 'a vant-owned file younger than the retention window was deleted';
    return true;
});

test('a vant- directory is not removed', () => {
    const sb = sandbox();
    const dir = path.join(sb.osTmp, 'vant-events');
    fs.mkdirSync(dir);
    age(dir, 72);
    const r = run(sb);
    if (r.status !== 0) return `exit ${r.status}: ${r.stderr.slice(0, 200)}`;
    if (!fs.existsSync(dir)) return 'a directory was removed by the tmp sweep';
    return true;
});

test('the project-local tmp/ still sweeps whole', () => {
    const sb = sandbox();
    const scratch = path.join(sb.root, 'tmp', 'scratch.txt');
    fs.writeFileSync(scratch, 'x');
    const r = run(sb);
    if (r.status !== 0) return `exit ${r.status}: ${r.stderr.slice(0, 200)}`;
    if (fs.existsSync(scratch)) return 'the project-local tmp/ was not swept';
    return true;
});

// The pre-fix sweep hardcoded the literal '/tmp', so it never looked at
// os.tmpdir() at all (TMPDIR was ignored, and on Windows the path does not
// exist). That is why the decoy pin above cannot discriminate on its own: a
// sandboxed TMPDIR was never in the old code's reach, and pointing this test
// at the real /tmp to prove it would be the very deletion it is guarding
// against. The shape is pinned here instead.
test('the OS sweep resolves os.tmpdir() and filters by the vant- prefix', () => {
    const src = fs.readFileSync(BIN, 'utf8');
    const start = src.indexOf('async function cleanTmp()');
    const body = src.slice(start, src.indexOf('\n}', src.indexOf('const osTmp', start)));
    if (!/os\.tmpdir\(\)/.test(body)) return 'the OS sweep does not resolve os.tmpdir()';
    if (/['"]\/tmp['"]/.test(body)) return "the OS sweep still names the literal '/tmp'";
    if (!/startsWith\('vant-'\)/.test(body)) return 'the OS sweep does not filter by the vant- prefix';
    if (!/mtimeMs/.test(body)) return 'the OS sweep has no retention window';
    return true;
});

test('--dry-run removes nothing', () => {
    const sb = sandbox();
    const decoy = path.join(sb.osTmp, 'other-app.lock');
    const stale = path.join(sb.osTmp, 'vant-stale.json');
    const scratch = path.join(sb.root, 'tmp', 'scratch.txt');
    for (const f of [decoy, stale, scratch]) fs.writeFileSync(f, 'x');
    age(decoy, 72);
    age(stale, 48);
    const r = run(sb, ['tmp', '--dry-run']);
    if (r.status !== 0) return `exit ${r.status}: ${r.stderr.slice(0, 200)}`;
    const left = [decoy, stale, scratch].filter(f => fs.existsSync(f));
    if (left.length !== 3) return `dry-run deleted ${3 - left.length} file(s)`;
    return true;
});

for (const t of trees) {
    try { fs.rmSync(t, { recursive: true, force: true }); } catch (e) { /* best effort */ }
}

console.log('');
console.log(`${results.passed} passed, ${results.failed} failed`);
process.exit(results.failed === 0 ? 0 : 1);
