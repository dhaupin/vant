#!/usr/bin/env node
/**
 * The leak gate as a COMMIT gate (vant#544).
 *
 * `tests/scan-leaks.test.js` pins what the scanner finds. This file pins the
 * pre-commit half: that the hook exists, that it reads the STAGED blob (not the
 * working tree), that it refuses a private path and a planted token, that it
 * does not cry wolf on the repo's PEM-header constant, and that it stays fast
 * enough to sit in front of every commit.
 *
 * Every case builds a throwaway git repo in the OS temp dir; nothing here
 * touches the vant work tree.
 */
'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync, spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const SCANNER = path.join(ROOT, 'scripts', 'scan-leaks.js');
const HOOK = path.join(ROOT, '.githooks', 'pre-commit');

let passed = 0, failed = 0;
function test(name, fn) {
    try { fn(); passed++; console.log('  \u2713 ' + name); }
    catch (e) { failed++; console.log('  \u2717 ' + name + ': ' + e.message.split('\n')[0]); }
}

const dirs = [];
function sandbox() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leak-precommit-'));
    dirs.push(dir);
    execFileSync('git', ['init', '-q'], { timeout: 30000, cwd: dir });
    fs.mkdirSync(path.join(dir, 'models', 'private'), { recursive: true });
    fs.writeFileSync(path.join(dir, '.gitignore'), 'models/private/\n');
    fs.writeFileSync(path.join(dir, 'index.js'), 'module.exports = 1;\n');
    return dir;
}

/** Run the real hook, from inside the throwaway repo. */
function hook(dir) {
    const r = spawnSync('sh', [HOOK], { cwd: dir, encoding: 'utf8', timeout: 20000 });
    return { code: r.status, out: (r.stdout || '') + (r.stderr || '') };
}

/** Run the scanner's fast mode directly, for the JSON shape. */
function fast(dir) {
    const r = spawnSync(process.execPath, [SCANNER, '--fast', '--json', '--target', dir], {
        encoding: 'utf8', timeout: 20000
    });
    return { code: r.status, report: JSON.parse(r.stdout) };
}
const ids = (report) => report.findings.map((f) => f.id);

function stage(dir, rel, text) {
    const abs = path.join(dir, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, text);
    execFileSync('git', ['add', '-f', rel], { timeout: 30000, cwd: dir });
}

test('the hook is present, executable, and calls the fast mode', () => {
    assert.ok(fs.existsSync(HOOK), '.githooks/pre-commit is missing');
    const mode = fs.statSync(HOOK).mode;
    assert.ok(mode & 0o100, 'the hook is not executable (git will skip it silently)');
    const src = fs.readFileSync(HOOK, 'utf8');
    assert.ok(/scan-leaks\.js/.test(src), 'the hook does not call the scanner');
    assert.ok(/--fast/.test(src), 'the hook does not ask for fast mode');
});

test('a clean staged file passes', () => {
    const dir = sandbox();
    stage(dir, 'feature.js', 'module.exports = 2;\n');
    const r = hook(dir);
    assert.strictEqual(r.code, 0, 'a clean commit was refused: ' + r.out);
});

test('a staged models/private path is refused (the git add -f case)', () => {
    const dir = sandbox();
    execFileSync('git', ['add', '.gitignore'], { timeout: 30000, cwd: dir });
    stage(dir, 'models/private/identity.md', '# the brain\n');
    const r = hook(dir);
    assert.strictEqual(r.code, 1, 'the hook allowed a staged private path');
    assert.ok(/models\/private\/identity\.md/.test(r.out), 'the refusal does not name the path: ' + r.out);
    assert.ok(/tracked-private/.test(r.out), 'the refusal does not name the check: ' + r.out);
});

test('a planted token is refused', () => {
    const dir = sandbox();
    // Built, not written as one literal: the scanner must not have to excuse
    // this test file's own source.
    stage(dir, 'config.js', "const token = 'ghp_" + 'A'.repeat(36) + "';\n");
    const r = hook(dir);
    assert.strictEqual(r.code, 1, 'the hook allowed a planted token');
    assert.ok(/github-token/.test(r.out), 'the refusal does not name the pattern: ' + r.out);
});

test('the PEM header constant alone still passes (no false positive)', () => {
    const dir = sandbox();
    stage(dir, 'keys.js', "const H = '-----BEGIN PRIVATE KEY-----';\nmodule.exports = H;\n");
    const r = hook(dir);
    assert.strictEqual(r.code, 0, 'a header constant was refused: ' + r.out);
});

test('the hook grades the STAGED blob, not the working tree', () => {
    const dir = sandbox();
    stage(dir, 'leak.js', "const k = 'AKIA" + 'Q'.repeat(16) + "';\n");
    // Clean the working tree AFTER staging: the commit would still carry the key.
    fs.writeFileSync(path.join(dir, 'leak.js'), 'module.exports = 3;\n');
    const r = hook(dir);
    assert.strictEqual(r.code, 1, 'a staged key hidden by a clean work tree was allowed');
    assert.ok(/aws-access-key/.test(r.out), 'the refusal does not name the pattern: ' + r.out);
});

test('fast mode skips the checks that need history or a tree walk', () => {
    const dir = sandbox();
    stage(dir, 'feature.js', 'module.exports = 2;\n');
    const { code, report } = fast(dir);
    assert.strictEqual(code, 0);
    assert.ok(!ids(report).includes('history-private'), 'fast mode walked history');
    assert.ok(!ids(report).includes('ignore-coverage'), 'fast mode ran the tree-level ignore check');
    assert.ok(!ids(report).includes('brain-in-tree'), 'fast mode counted the brain');
});

test('a non-repo cwd fails closed instead of passing silently', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leak-precommit-norepo-'));
    dirs.push(dir);
    const r = hook(dir);
    assert.strictEqual(r.code, 1, 'the hook passed outside a git work tree');
});

test('the fast pass stays under the pre-commit budget', () => {
    const dir = sandbox();
    stage(dir, 'a.js', 'module.exports = 1;\n');
    stage(dir, 'b.js', 'module.exports = 2;\n');
    const t0 = Date.now();
    hook(dir);
    const ms = Date.now() - t0;
    assert.ok(ms < 2000, 'the hook took ' + ms + 'ms; a pre-commit gate must stay under 2s');
});

for (const d of dirs) {
    try { fs.rmSync(d, { recursive: true, force: true }); } catch (_e) { /* best effort */ }
}

console.log('\n=== leak pre-commit gate: ' + passed + ' passed, ' + failed + ' failed ===\n');
process.exit(failed ? 1 : 0);
