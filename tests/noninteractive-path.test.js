#!/usr/bin/env node
/**
 * The non-interactive path is complete, and every refusal names a step that
 * works without a terminal (vant#902).
 *
 * MEASURED on a packed 0.8.6 install, following the documented path:
 *
 *   vant init --yes            -> exit 0, config.ini has "GITHUB_REPO=" (empty)
 *   (edit config.ini by hand)  -> the only way to fill it; nothing accepts it
 *   vant sync                  -> "REFUSED: detached HEAD - check out a branch"
 *                                 in a directory that is not a repository at all
 *
 * Three defects, one story:
 *   - `init --yes` wrote an EMPTY GITHUB_REPO and no flag could set it, so the
 *     documented non-interactive path ended in a hand edit.
 *   - `sync` told an npm install (not a git checkout) to "check out a branch",
 *     a step that cannot exist there, and let git's own "fatal: not a git
 *     repository" leak onto stderr beside it.
 *   - `sync`'s missing-config remedy said "Run `vant init`", which does not set
 *     the repo on an existing install - a loop, not a fix.
 *
 * WHAT THIS SUITE GRADES:
 *   N1  `init --yes --repo me/brain` writes GITHUB_REPO (fresh install)
 *   N2  the inline form `--repo=me/brain` does the same
 *   N3  `--repo` with no value refuses (exit 2) and names the expected shape
 *   N4  `--repo nope` refuses (exit 2) - an owner/name, not a bare word
 *   N5  on an existing config.ini `--repo` rewrites ONLY that line
 *   N6  `init` with a piped stdin still names the flag in its notice
 *   N7  `sync` with an empty repo names `vant init --repo` as the remedy
 *   N8  `sync` outside a git repository says so - not "detached HEAD" - and
 *       git's own stderr does not reach the user
 *   N9  `sync --push` outside a git repository refuses the same way, before
 *       `git add -A` runs
 *   N10 `setup` without a terminal names the complete one-command path
 *   N11 `start` on an unconfigured install names the same path
 *   N12 CONTROL: `init --yes` without `--repo` still writes an empty
 *       GITHUB_REPO and exits 0 - the flag is additive, not a rewrite
 *
 * Every pin fails against the pre-fix bins except N12, which is the control
 * (a fix that changed the no-flag behaviour would fail it).
 *
 * Run: node tests/noninteractive-path.test.js
 */

'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const BIN = path.join(ROOT, 'bin');
const SCRATCH = fs.mkdtempSync(path.join(os.tmpdir(), 'vant-noninteractive-'));
const KILL_MS = 60000;

const ENV = Object.assign({}, process.env, {
    VANT_GATE_STRICT: '0',
    VANT_GATE_QUIET: '1',
    VANT_BRAIN_QUIET: '1',
    VANT_NODE_PARITY: 'off'
});
delete ENV.VANT_BRAIN;

const results = { passed: 0, failed: 0 };
const failures = [];

function pin(name, fn) {
    try {
        fn();
        results.passed++;
        console.log('  \u2713 ' + name);
    } catch (e) {
        results.failed++;
        failures.push(name);
        console.log('  \u2717 ' + name + ': ' + String((e && e.message) || e).split('\n')[0]);
    }
}

let seq = 0;
function fixture(files = {}) {
    const dir = path.join(SCRATCH, 'run-' + (++seq));
    fs.mkdirSync(dir, { recursive: true });
    for (const [name, body] of Object.entries(files)) fs.writeFileSync(path.join(dir, name), body);
    return dir;
}

/** Run a real bin with a pipe that closes at once (like </dev/null). */
function run(bin, args, cwd, extraEnv = {}) {
    const r = spawnSync(process.execPath, [path.join(BIN, bin), ...(args || [])], {
        cwd,
        encoding: 'utf8',
        timeout: KILL_MS,
        killSignal: 'SIGKILL',
        input: '',
        env: Object.assign({}, ENV, extraEnv)
    });
    return { code: r.status, stdout: String(r.stdout || ''), stderr: String(r.stderr || ''), cwd };
}

const readIni = (dir) => fs.readFileSync(path.join(dir, 'config.ini'), 'utf8');
const repoLine = (dir) => (readIni(dir).match(/^GITHUB_REPO=(.*)$/m) || [])[1];

console.log('\n=== the non-interactive path, end to end ===\n');

pin('N1 init --yes --repo writes GITHUB_REPO on a fresh install', () => {
    const dir = fixture();
    const r = run('init.js', ['--yes', '--repo', 'me/brain'], dir);
    assert.strictEqual(r.code, 0, 'exit ' + r.code + ': ' + r.stderr.split('\n')[0]);
    assert.strictEqual(repoLine(dir), 'me/brain', 'GITHUB_REPO not written');
});

pin('N2 the inline --repo=owner/name form works too', () => {
    const dir = fixture();
    const r = run('init.js', ['--repo=me/brain'], dir);
    assert.strictEqual(r.code, 0, 'exit ' + r.code);
    assert.strictEqual(repoLine(dir), 'me/brain');
});

pin('N3 --repo with no value refuses with the expected shape', () => {
    const dir = fixture();
    const r = run('init.js', ['--repo'], dir);
    assert.strictEqual(r.code, 2, 'expected exit 2, got ' + r.code);
    assert.ok(/--repo <owner\/name>/.test(r.stderr), 'refusal does not name the shape: ' + r.stderr.split('\n')[0]);
    assert.ok(!fs.existsSync(path.join(dir, 'config.ini')), 'a refused run wrote config.ini');
});

pin('N4 a bare word is not a repo: --repo nope refuses', () => {
    const dir = fixture();
    const r = run('init.js', ['--repo', 'nope'], dir);
    assert.strictEqual(r.code, 2, 'expected exit 2, got ' + r.code);
    assert.ok(/expected <owner>\/<name>/.test(r.stderr), 'refusal does not name the shape: ' + r.stderr.split('\n')[0]);
    assert.ok(!fs.existsSync(path.join(dir, 'config.ini')), 'a refused run wrote config.ini');
});

pin('N5 an existing config.ini keeps everything but the repo line', () => {
    const before = '=== Vant CONFIG ===\nGITHUB_REPO=\nSTEGOFRAME_ROOM=REPLACE_ME\n';
    const dir = fixture({ 'config.ini': before });
    const r = run('init.js', ['--repo', 'other/brain'], dir);
    assert.strictEqual(r.code, 0, 'exit ' + r.code + ': ' + r.stderr.split('\n')[0]);
    const after = readIni(dir);
    assert.strictEqual(repoLine(dir), 'other/brain', 'repo line not updated');
    assert.ok(after.includes('STEGOFRAME_ROOM=REPLACE_ME'), 'a sibling line was rewritten:\n' + after);
    assert.ok(after.includes('=== Vant CONFIG ==='), 'the file header was lost');
});

pin('N6 a piped init names the flag that sets the repo', () => {
    const dir = fixture();
    const r = run('init.js', [], dir);
    assert.strictEqual(r.code, 0, 'exit ' + r.code);
    assert.ok(/vant init --repo/.test(r.stdout + r.stderr), 'the notice names no non-interactive repo step');
});

pin('N7 sync with an empty repo names a step that sets it', () => {
    const dir = fixture({ 'config.ini': 'GITHUB_REPO=\n' });
    const r = run('sync.js', [], dir, { GITHUB_TOKEN: 'ghp_dummy' });
    assert.strictEqual(r.code, 1, 'expected exit 1, got ' + r.code);
    const text = r.stdout + r.stderr;
    assert.ok(/missing GITHUB_REPO/.test(text), 'the missing half is not named');
    assert.ok(/vant init --repo you\/your-brain/.test(text), 'the remedy does not set the repo: ' + text.split('\n')[0]);
});

pin('N8 sync outside a git repository says so, not "detached HEAD"', () => {
    const dir = fixture({ 'config.ini': 'GITHUB_REPO=me/brain\n' });
    const r = run('sync.js', [], dir, { GITHUB_TOKEN: 'ghp_dummy' });
    assert.strictEqual(r.code, 1, 'expected exit 1, got ' + r.code);
    assert.ok(/REFUSED: not a git repository/.test(r.stdout), 'wrong diagnosis: ' + r.stdout.split('\n').slice(-1)[0]);
    assert.ok(!/detached HEAD/.test(r.stdout + r.stderr), 'a detached HEAD was reported for a non-repository');
    assert.ok(/vant export bundle/.test(r.stdout), 'no non-git remedy named');
    assert.ok(!/fatal: not a git repository/.test(r.stderr), "git's own stderr leaked: " + r.stderr.split('\n')[0]);
});

pin('N9 sync --push refuses before git add runs', () => {
    const dir = fixture({ 'config.ini': 'GITHUB_REPO=me/brain\n' });
    const r = run('sync.js', ['--push', 'msg'], dir, { GITHUB_TOKEN: 'ghp_dummy' });
    assert.strictEqual(r.code, 1, 'expected exit 1, got ' + r.code);
    assert.ok(/REFUSED: not a git repository/.test(r.stdout), 'push did not name the precondition: ' + r.stdout.split('\n').slice(-1)[0]);
    assert.ok(!/Push failed/.test(r.stdout), 'push ran git in a non-repository');
});

pin('N10 setup without a terminal names the complete one-command path', () => {
    const dir = fixture();
    const r = run('setup.js', [], dir);
    assert.strictEqual(r.code, 2, 'expected exit 2, got ' + r.code);
    assert.ok(/vant init --yes --repo you\/your-brain/.test(r.stderr), 'the remedy is not the complete path: ' + r.stderr.split('\n')[0]);
    assert.ok(!fs.existsSync(path.join(dir, 'config.ini')), 'a refused run wrote config.ini');
});

pin('N11 start on an unconfigured install names the same path', () => {
    const dir = fixture();
    const r = run('start.js', [], dir);
    const text = r.stdout + r.stderr;
    assert.ok(/not configured/.test(text), 'start did not report the sync posture');
    assert.ok(/vant init --repo you\/your-brain/.test(text), 'the advice names no non-interactive step: ' + text.split('\n').slice(-1)[0]);
});

pin('N12 CONTROL: init --yes alone still writes an empty repo', () => {
    const dir = fixture();
    const r = run('init.js', ['--yes'], dir);
    assert.strictEqual(r.code, 0, 'exit ' + r.code);
    assert.strictEqual(repoLine(dir), '', 'the no-flag path changed');
});

console.log('\n=== noninteractive path: ' + results.passed + ' passed, ' + results.failed + ' failed ===');
if (results.failed) console.log('failed: ' + failures.join(', '));
process.exit(results.failed === 0 && results.passed > 0 ? 0 : 1);
