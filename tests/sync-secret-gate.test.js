#!/usr/bin/env node
// Hermetic: every fixture is a throwaway git repo under the checkout; the
// operator's brain and repo are never touched.
require('./scratch-brain').scratchBrain('rb-sync-secret-gate');

/**
 * `vant sync` must never publish a secret, and its counts must be true
 * (measured 2026-12-31, user report on vant#902)
 *
 * Before this pass: a fresh `vant init` wrote no `.gitignore`, so
 * `vant sync --push` to an empty remote published 1273 files - `.env` with
 * VANT_TOKEN_SECRET, VANT_STORAGE_KEY and VANT_AUDIT_HEAD_SECRET among them,
 * plus node_modules/. And `push()` decided on `git status` alone, so a clean
 * tree with commits ahead of a diverged remote printed "No changes to push"
 * and exited 0 without pushing.
 *
 * Pins:
 *   S1  `init` writes a .gitignore and never clobbers an existing one
 *   S2  an ordinary push works and the remote holds no .env / node_modules
 *   S3  a push that would publish .env is REFUSED, names the file and the
 *       variable, and pushes nothing
 *   S4  `--status` reports the same finding and exits 1
 *   S5  a secret value copied into a brain note is refused by name
 *   S6  control: an ordinary note with no secret still pushes
 *   S7  a diverged push refuses with the counts (ahead/behind)
 *   S8  a clean tree with local commits ahead PUSHES them (the old
 *       "No changes to push" bug) - control: an up-to-date tree says so
 *   S9  `--status` shows ahead/behind
 *
 * Run: node tests/sync-secret-gate.test.js
 */

const path = require('path');
const fs = require('fs');
const { spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const VANT = path.join(ROOT, 'bin', 'vant.js');
const results = { passed: 0, failed: 0 };
const suite = [];
function define(name, fn) { suite.push({ name, fn }); }

async function runSuite() {
    for (const { name, fn } of suite) {
        try {
            const r = await fn();
            if (r === true) { results.passed++; console.log(`  ✓ ${name}`); }
            else { results.failed++; console.log(`  ✗ ${name}: ${r}`); }
        } catch (e) {
            results.failed++;
            console.log(`  ✗ ${name}: ${e.message}`);
        }
    }
    console.log(`\n  Passed:  ${results.passed}\n  Failed:  ${results.failed}\n  Total:   ${results.passed + results.failed}`);
    process.exit(results.failed > 0 ? 1 : 0);
}

const FIXTURES = [];
process.on('exit', () => {
    for (const dir of FIXTURES) {
        try { fs.rmSync(dir, { recursive: true, force: true }); } catch (e) { /* best effort */ }
    }
});

function sh(cwd, argv, env = {}) {
    const r = spawnSync(argv[0], argv.slice(1), {
        cwd, encoding: 'utf8', timeout: 60000,
        env: { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.com',
               GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.com', ...env }
    });
    return { code: r.status, out: (r.stdout || '') + (r.stderr || '') };
}

function vant(cwd, args, env = {}) {
    return sh(cwd, [process.execPath, VANT, ...args], {
        GITHUB_TOKEN: 'dummy-token',
        NODE_PATH: path.join(ROOT, 'node_modules'),
        ...env
    });
}

function git(cwd, args) {
    const r = sh(cwd, ['git', ...args]);
    if (r.code !== 0) throw new Error(`git ${args.join(' ')}: ${r.out}`);
    return r.out;
}

/** A repo-shaped install with a local bare remote: no network, no real remote. */
function fixture(name, { init = true } = {}) {
    const base = path.join(ROOT, '.sync-secret-' + name);
    fs.rmSync(base, { recursive: true, force: true });
    const dir = path.join(base, 'app');
    fs.mkdirSync(dir, { recursive: true });
    const remote = path.join(base, 'remote.git');
    git(base, ['init', '-q', '--bare', 'remote.git']);
    git(dir, ['init', '-q', '-b', 'main']);
    fs.writeFileSync(path.join(dir, 'config.ini'), 'GITHUB_REPO=someone/brain\n');
    if (init) {
        const r = vant(dir, ['init', '--yes'], { VANT_BRAIN: 'sync-secret-' + name });
        if (r.code !== 0) throw new Error('init failed: ' + r.out.slice(-400));
    }
    git(dir, ['remote', 'add', 'origin', remote]);
    FIXTURES.push(base);
    return { base, dir, remote, env: { VANT_BRAIN: 'sync-secret-' + name } };
}

function remoteFiles(remote) {
    const r = sh(path.dirname(remote), ['git', '--git-dir', remote, 'ls-tree', '-r', '--name-only', 'main']);
    return r.code === 0 ? r.out.split('\n').map(l => l.trim()).filter(Boolean) : [];
}
function remoteHead(remote) {
    const r = sh(path.dirname(remote), ['git', '--git-dir', remote, 'rev-parse', 'main']);
    return r.code === 0 ? r.out.trim() : null;
}
function localHead(dir) { return git(dir, ['rev-parse', 'HEAD']).trim(); }

define('S1 init writes a .gitignore and never clobbers an existing one', () => {
    const f = fixture('ignore', { init: false });
    fs.writeFileSync(path.join(f.dir, '.gitignore'), 'my-own-rule\n');
    const r = vant(f.dir, ['init', '--yes'], f.env);
    if (r.code !== 0) return `init exited ${r.code}: ${r.out.slice(-300)}`;
    const body = fs.readFileSync(path.join(f.dir, '.gitignore'), 'utf8');
    if (!/^my-own-rule$/m.test(body)) return 'init clobbered an existing .gitignore';
    for (const rule of ['.env', 'node_modules/']) {
        if (!body.split('\n').includes(rule)) return `missing rule ${rule}:\n${body}`;
    }
    if (!/\.gitignore updated - added \d+ rule/.test(r.out)) return 'init did not say what it added:\n' + r.out.slice(-400);
    // a second run is a no-op and says so
    const again = vant(f.dir, ['init', '--yes'], f.env);
    if (!/\.gitignore already keeps/.test(again.out)) return 'a second init did not report the file as already covering the rules';
    return true;
});

define('S2 an ordinary push works and the remote holds no .env or node_modules', () => {
    const f = fixture('ordinary');
    const r = vant(f.dir, ['sync', '--push', 'first'], f.env);
    if (r.code !== 0) return `push exited ${r.code}: ${r.out.slice(-400)}`;
    const files = remoteFiles(f.remote);
    if (files.length === 0) return 'nothing landed on the remote';
    if (files.some(p => path.basename(p) === '.env')) return 'the remote holds .env';
    if (files.some(p => p.startsWith('node_modules/'))) return 'the remote holds node_modules/';
    return true;
});

define('S3 a push that would publish .env is refused by name and pushes nothing', () => {
    const f = fixture('refuse-env');
    fs.rmSync(path.join(f.dir, '.gitignore'), { force: true });
    const before = remoteHead(f.remote);
    const r = vant(f.dir, ['sync', '--push', 'leak'], f.env);
    if (r.code !== 1) return `expected exit 1, got ${r.code}: ${r.out.slice(-300)}`;
    if (!/REFUSED: refusing to push a secret/.test(r.out)) return 'no refusal:\n' + r.out.slice(-400);
    if (!/\.env \(an \.env file carrying VANT_TOKEN_SECRET/.test(r.out)) return 'the refusal does not name .env and the variables:\n' + r.out.slice(-400);
    if (!/Fix: /.test(r.out)) return 'the refusal names no remedy';
    if (remoteHead(f.remote) !== before) return 'the remote moved despite the refusal';
    // nothing was committed locally either (an unborn branch has no log)
    const log = sh(f.dir, ['git', 'log', '--oneline']);
    if (/leak/.test(log.out)) return 'a commit was made before the refusal';
    return true;
});

define('S4 --status reports the same finding and exits 1', () => {
    const f = fixture('status');
    fs.rmSync(path.join(f.dir, '.gitignore'), { force: true });
    const r = vant(f.dir, ['sync', '--status'], f.env);
    if (r.code !== 1) return `expected exit 1, got ${r.code}`;
    if (!/this tree carries secrets that must not be pushed/.test(r.out)) return 'status did not report the secret:\n' + r.out.slice(-400);
    if (!/\.env/.test(r.out) || !/VANT_STORAGE_KEY/.test(r.out)) return 'status does not name the file and the variable';
    return true;
});

define('S5 a secret value copied into a brain note is refused by file and variable', () => {
    const f = fixture('note');
    const envText = fs.readFileSync(path.join(f.dir, '.env'), 'utf8');
    const m = envText.match(/^VANT_TOKEN_SECRET=(.+)$/m);
    if (!m) return 'init did not mint VANT_TOKEN_SECRET';
    const notes = path.join(f.dir, 'models', 'private', 'sync-secret-note');
    fs.mkdirSync(notes, { recursive: true });
    fs.writeFileSync(path.join(notes, 'note.md'), `token: ${m[1]}\n`);
    const r = vant(f.dir, ['sync', '--push', 'note'], f.env);
    if (r.code !== 1) return `expected exit 1, got ${r.code}: ${r.out.slice(-300)}`;
    if (!/note\.md contains the value of VANT_TOKEN_SECRET/.test(r.out)) return 'the refusal does not name the note and the variable:\n' + r.out.slice(-400);
    return true;
});

define('S6 control: an ordinary note with no secret still pushes', () => {
    const f = fixture('note-clean');
    const notes = path.join(f.dir, 'models', 'private', 'sync-secret-note-clean');
    fs.mkdirSync(notes, { recursive: true });
    fs.writeFileSync(path.join(notes, 'note.md'), 'a plain note about the day\n');
    const r = vant(f.dir, ['sync', '--push', 'note'], f.env);
    if (r.code !== 0) return `push exited ${r.code}: ${r.out.slice(-400)}`;
    if (!remoteFiles(f.remote).some(p => p.endsWith('note.md'))) return 'the note did not land on the remote';
    return true;
});

define('S7 a diverged push refuses with the counts', () => {
    const f = fixture('diverged');
    const first = vant(f.dir, ['sync', '--push', 'first'], f.env);
    if (first.code !== 0) return 'setup push failed: ' + first.out.slice(-300);
    // a peer moves the remote forward
    const peer = path.join(f.base, 'peer');
    sh(f.base, ['git', 'clone', '-q', f.remote, peer]);
    git(peer, ['checkout', '-q', '-B', 'main', 'origin/main']);
    fs.appendFileSync(path.join(peer, 'config.ini'), 'peer line\n');
    git(peer, ['add', '-A']);
    git(peer, ['commit', '-q', '-m', 'peer']);
    git(peer, ['push', '-q', 'origin', 'main']);
    // and we move local forward without pulling
    fs.appendFileSync(path.join(f.dir, 'config.ini'), 'local line\n');
    git(f.dir, ['add', '-A']);
    git(f.dir, ['commit', '-q', '-m', 'local']);
    const before = remoteHead(f.remote);
    const r = vant(f.dir, ['sync', '--push', 'diverged'], f.env);
    if (r.code !== 1) return `expected exit 1, got ${r.code}: ${r.out.slice(-300)}`;
    if (!/diverged from origin\/main \(1 ahead, 1 behind\)/.test(r.out)) return 'the refusal does not carry the counts:\n' + r.out.slice(-400);
    if (remoteHead(f.remote) !== before) return 'the remote moved on a diverged push';
    return true;
});

define('S8 a clean tree with local commits ahead pushes them', () => {
    const f = fixture('ahead');
    const first = vant(f.dir, ['sync', '--push', 'first'], f.env);
    if (first.code !== 0) return 'setup push failed: ' + first.out.slice(-300);
    const before = remoteHead(f.remote);
    // a commit made outside vant: the tree is CLEAN, only the history moved
    fs.appendFileSync(path.join(f.dir, 'config.ini'), 'hand-made change\n');
    git(f.dir, ['add', '-A']);
    git(f.dir, ['commit', '-q', '-m', 'hand made']);
    const handHead = localHead(f.dir);
    if (handHead === before) return 'fixture did not create a local commit';
    const r = vant(f.dir, ['sync', '--push', 'again'], f.env);
    if (r.code !== 0) return `push exited ${r.code}: ${r.out.slice(-300)}`;
    if (/No changes to push/.test(r.out)) return 'the old lie is back: "No changes to push" on a tree ahead of the remote';
    if (remoteHead(f.remote) !== handHead) return 'the local commit never reached the remote';
    // control: an up-to-date tree says so, honestly
    const up = vant(f.dir, ['sync', '--push', 'nothing'], f.env);
    if (up.code !== 0) return `an up-to-date push exited ${up.code}`;
    if (!/Already up to date with origin\/main \(0 ahead, 0 behind\)/.test(up.out)) return 'an up-to-date push does not say so:\n' + up.out.slice(-300);
    return true;
});

define('S9 --status shows ahead and behind', () => {
    const f = fixture('counts');
    const first = vant(f.dir, ['sync', '--push', 'first'], f.env);
    if (first.code !== 0) return 'setup push failed: ' + first.out.slice(-300);
    fs.appendFileSync(path.join(f.dir, 'config.ini'), 'local line\n');
    git(f.dir, ['add', '-A']);
    git(f.dir, ['commit', '-q', '-m', 'local']);
    const r = vant(f.dir, ['sync', '--status'], f.env);
    if (r.code !== 0) return `status exited ${r.code}: ${r.out.slice(-300)}`;
    if (!/\[Sync\] main: 1 ahead, 0 behind origin\/main/.test(r.out)) return 'status does not show the counts:\n' + r.out.slice(-400);
    return true;
});

console.log('\n🔐 SYNC SECRET GATE AND COUNTS\n');
runSuite();
