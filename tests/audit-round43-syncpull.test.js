#!/usr/bin/env node
/**
 * Round 43 — `vant sync --pull` must not be the thing that discards work.
 *
 * Measured before the fix (bin/sync.js:205-208): the pull was
 * `git reset --hard origin/<branch>` on EVERY branch, guarded only for
 * main/master. On a feature branch `work` with one local commit it printed
 * "[Sync] Pulled work successfully", exited 0, and the local commit (and its
 * tracked file) were gone. There was no comparison, no backup and no refusal.
 *
 * Every case runs the real CLI against a throwaway bare "origin" under the
 * system temp dir, so no real remote, no network and no repo state is touched.
 */

'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const CLI = path.join(ROOT, 'bin', 'sync.js');
const TIMEOUT_MS = 60000;

const results = [];
function test(name, fn) {
    try {
        fn();
        results.push({ ok: true, name });
    } catch (e) {
        results.push({ ok: false, name, error: e });
    }
}

function sh(cwd, argv) {
    const r = spawnSync('git', argv, {
        cwd,
        encoding: 'utf8',
        timeout: TIMEOUT_MS,
        env: {
            ...process.env,
            GIT_TERMINAL_PROMPT: '0',
            GIT_AUTHOR_NAME: 'r43', GIT_AUTHOR_EMAIL: 'r43@example.invalid',
            GIT_COMMITTER_NAME: 'r43', GIT_COMMITTER_EMAIL: 'r43@example.invalid',
        },
    });
    if (r.status !== 0) {
        throw new Error(`git ${argv.join(' ')} failed (${r.status}): ${(r.stderr || '').trim()}`);
    }
    return String(r.stdout || '');
}

// config.ini lives OUTSIDE the work tree: an untracked file inside it would
// make every case look like a dirty tree (which is itself one of the pins).
function runCliArgs(cwd, argv, configPath) {
    const r = spawnSync(process.execPath, [CLI, ...argv], {
        cwd,
        encoding: 'utf8',
        timeout: TIMEOUT_MS,
        env: {
            ...process.env,
            GITHUB_TOKEN: 'fake-token-for-tests',
            CONFIG_PATH: configPath,
            GIT_TERMINAL_PROMPT: '0',
            VANT_BRAIN: '',
        },
    });
    return { code: r.status, out: `${r.stdout || ''}${r.stderr || ''}` };
}

function runCli(fixture) {
    return runCliArgs(fixture.work, ['--pull'], fixture.config);
}

/**
 * A bare origin + a seed clone + a work clone, all inside one temp dir.
 * `work` is on branch `work` tracking origin/work.
 */
function makeFixture(label) {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), `r43pull-${label}-`));
    const origin = path.join(base, 'origin.git');
    const seed = path.join(base, 'seed');
    const work = path.join(base, 'work');

    sh(base, ['init', '--bare', '-b', 'main', origin]);
    sh(base, ['init', '-b', 'main', seed]);
    sh(seed, ['remote', 'add', 'origin', origin]);
    fs.writeFileSync(path.join(seed, 'README.md'), '# seed\n');
    sh(seed, ['add', '-A']);
    sh(seed, ['commit', '-m', 'seed commit']);
    sh(seed, ['push', '-u', 'origin', 'main']);

    // A feature branch on the remote, so origin/work exists.
    sh(seed, ['checkout', '-b', 'work']);
    fs.writeFileSync(path.join(seed, 'feature.txt'), 'feature base\n');
    sh(seed, ['add', '-A']);
    sh(seed, ['commit', '-m', 'feature base']);
    sh(seed, ['push', '-u', 'origin', 'work']);

    sh(base, ['clone', origin, 'work']);
    sh(work, ['checkout', 'work']);
    const config = path.join(base, 'config.ini');
    fs.writeFileSync(config, 'GITHUB_REPO=example/brain\n');

    return { base, origin, seed, work, config };
}

function cleanup(base) {
    try { fs.rmSync(base, { recursive: true, force: true }); } catch (e) { /* best effort */ }
}

function logOneline(cwd) {
    return sh(cwd, ['log', '--oneline', '-n', '5']);
}

// R43-P1 (DISCRIMINATING): a local-only commit on a feature branch survives a pull.
test('a local commit on a feature branch is refused, not destroyed', () => {
    const f = makeFixture('local');
    try {
        fs.writeFileSync(path.join(f.work, 'mine.txt'), 'work I need\n');
        sh(f.work, ['add', '-A']);
        sh(f.work, ['commit', '-m', 'local commit I need']);
        const localHead = sh(f.work, ['rev-parse', 'HEAD']).trim();

        const r = runCli(f);

        assert.strictEqual(r.code, 1, `expected refusal exit 1, got ${r.code}: ${r.out}`);
        assert.ok(/REFUSED/.test(r.out), `refusal not named: ${r.out}`);
        assert.ok(/local commit\(s\) are not on origin\/work/.test(r.out),
            `refusal should name the local commits: ${r.out}`);
        assert.ok(/--reset/.test(r.out), `refusal should name the way out: ${r.out}`);
        assert.strictEqual(sh(f.work, ['rev-parse', 'HEAD']).trim(), localHead,
            'the local commit was discarded by a pull');
        assert.ok(fs.existsSync(path.join(f.work, 'mine.txt')),
            'the local commit\'s file is gone: pull reset the branch');
        assert.ok(logOneline(f.work).includes('local commit I need'));
    } finally { cleanup(f.base); }
});

// R43-P2 (DISCRIMINATING): a dirty tree refuses instead of resetting.
test('a dirty working tree is refused, not reset', () => {
    const f = makeFixture('dirty');
    try {
        const readme = path.join(f.work, 'README.md');
        fs.writeFileSync(readme, '# seed\n\nunpublished edit\n');
        const dirtyBefore = fs.readFileSync(readme, 'utf8');

        const r = runCli(f);

        assert.strictEqual(r.code, 1, `expected refusal exit 1, got ${r.code}: ${r.out}`);
        assert.ok(/uncommitted path\(s\)/.test(r.out), `dirty refusal not named: ${r.out}`);
        assert.strictEqual(fs.readFileSync(readme, 'utf8'), dirtyBefore,
            'a pull discarded an uncommitted edit');
    } finally { cleanup(f.base); }
});

// R43-P3 (CONTROL): a clean branch behind its remote still fast-forwards.
test('a clean fast-forward still pulls and exits 0', () => {
    const f = makeFixture('ff');
    try {
        fs.writeFileSync(path.join(f.seed, 'next.txt'), 'remote move\n');
        sh(f.seed, ['add', '-A']);
        sh(f.seed, ['commit', '-m', 'remote move']);
        sh(f.seed, ['push', 'origin', 'work']);

        const r = runCli(f);

        assert.strictEqual(r.code, 0, `expected success, got ${r.code}: ${r.out}`);
        assert.ok(/Pulled work successfully/.test(r.out), `success not printed: ${r.out}`);
        assert.ok(fs.existsSync(path.join(f.work, 'next.txt')), 'fast-forward did not bring the commit');
    } finally { cleanup(f.base); }
});

// R43-P4 (CONTROL): the protected-branch guard still refuses.
test('protected branch still requires --branch', () => {
    const f = makeFixture('protected');
    try {
        sh(f.work, ['checkout', 'main']);
        const r = runCli(f);
        assert.strictEqual(r.code, 1, `expected refusal exit 1, got ${r.code}: ${r.out}`);
        assert.ok(/protected branch/.test(r.out), `protected refusal not named: ${r.out}`);
    } finally { cleanup(f.base); }
});

// R43-P5: the documented destructive path still exists, but only when named.
test('--reset is the explicit way to discard local commits', () => {
    const f = makeFixture('reset');
    try {
        fs.writeFileSync(path.join(f.work, 'mine.txt'), 'work I need\n');
        sh(f.work, ['add', '-A']);
        sh(f.work, ['commit', '-m', 'local commit I will discard']);

        const r = runCliArgs(f.work, ['--pull', '--reset'], f.config);

        assert.strictEqual(r.code, 0, `expected --reset success, got ${r.code}: ${r.out}`);
        assert.ok(/discarding 1 local commit/.test(r.out), `--reset did not name what it discarded: ${r.out}`);
        assert.ok(!logOneline(f.work).includes('local commit I will discard'),
            '--reset did not take the remote');
    } finally { cleanup(f.base); }
});

let failed = 0;
for (const r of results) {
    if (r.ok) {
        console.log(`  ✓ ${r.name}`);
    } else {
        failed++;
        console.log(`  ✗ ${r.name}`);
        console.log(`    ${(r.error && r.error.message || r.error || '').split('\n').join('\n    ')}`);
    }
}
console.log(`\n  ${results.length - failed} passed, ${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
