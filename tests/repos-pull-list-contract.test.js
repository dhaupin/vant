#!/usr/bin/env node
/**
 * repos.pull() verdict + list() path-shape contract (round 19).
 *
 * Run from the repo root with VANT_BRAIN unset:
 *   node tests/repos-pull-list-contract.test.js
 *
 *   P1  RemoteStorage.list() default is store-relative          (CONTROL)
 *   P2  RemoteStorage.list(..., {absolute:true}) is basePath/key
 *   P3  FileStorage.list() default is absolute                  (CONTROL)
 *   P4  pull() answers {pulled,skipped,failed}; no localPath is SKIPPED
 *   P5  pull() actually pulls a local checkout (git pull --ff-only)
 *   P6  pull() surfaces a git failure per repo instead of counting it pulled
 *   P7  register() refuses an empty name/url instead of storing {url:undefined}
 *
 * P1/P3 are labelled CONTROLs: they pin the documented DEFAULTS, which must
 * not change — they pass before and after. P2 and P4–P7 fail on the pre-fix
 * tree.
 */

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const SCRATCH = path.join(ROOT, 'tmp', 'agent-repos-contract');

let passed = 0, failed = 0;
const failures = [];

async function check(name, fn) {
    try {
        await fn();
        passed++;
        console.log('  \u2713 ' + name);
    } catch (e) {
        failed++;
        failures.push(name + ': ' + (e && e.message ? e.message : e));
        console.log('  \u2717 ' + name + ': ' + (e && e.message ? e.message.split('\n')[0] : e));
    }
}
function assert(cond, msg) { if (!cond) throw new Error(msg); }
function rmrf(p) { try { fs.rmSync(p, { recursive: true, force: true }); } catch (e) { /* absent */ } }
function fresh(name) { const d = path.join(SCRATCH, name); rmrf(d); fs.mkdirSync(d, { recursive: true }); return d; }

const GIT_ENV = Object.assign({}, process.env, {
    GIT_TERMINAL_PROMPT: '0',
    GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t',
    GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t',
    GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'commit.gpgsign', GIT_CONFIG_VALUE_0: 'false'
});
function git(args, cwd) {
    const r = spawnSync('git', args, { cwd, encoding: 'utf8', env: GIT_ENV, timeout: 60000 });
    if (r.status !== 0) throw new Error('git ' + args.join(' ') + ' failed: ' + String(r.stderr || r.stdout).slice(-300));
    return r;
}

/** Fake S3 client double: flat key space, prefix list(). */
function fakeClient(keys) {
    return {
        async list(dir) {
            return keys.filter(k => k.startsWith(dir || '')).map(k => ({ key: k }));
        },
        async get() { return null; },
        async put() { return true; },
        async stat() { return null; },
        async delete() { return false; }
    };
}

async function main() {
    console.log('\n\ud83e\uddf1 REPOS PULL + LIST CONTRACT PINS\n');
    fs.mkdirSync(SCRATCH, { recursive: true });

    const StorageRoot = require('../lib/storage');
    const { ReposStorage, RemoteStorage } = require('../lib/storage/remote');
    // (round 21) pull() reads storage.autoSync through lib/config — the same
    // resolver `vant config set` writes into. It used to read the
    // ConfigStorage face (a cwd-relative vant.config.js), so the documented
    // opt-in was unreachable and these pins stubbed a seam that no longer
    // gates. The opt-in switch changes; every assertion below is unchanged.
    const ConfigLib = require('../lib/config');

    // ---------------------------------------------------------------- P1/P2

    await check('P1 (CONTROL): RemoteStorage.list() answers store-relative keys', async () => {
        const store = new RemoteStorage({ bucket: 'b', accessKeyId: 'k', secretAccessKey: 's', client: fakeClient(['a/one.txt', 'b/two.txt']) });
        const out = await store.list('');
        assert(out.join(',') === 'a/one.txt,b/two.txt', 'unexpected default shape: ' + JSON.stringify(out));
    });

    await check('P2: RemoteStorage.list(..., {absolute:true}) prefixes basePath', async () => {
        const store = new RemoteStorage({ bucket: 'b', accessKeyId: 'k', secretAccessKey: 's', client: fakeClient(['a/one.txt', 'a/sub/two.txt']) });
        const rel = await store.list('a');
        const abs = await store.list('a', { absolute: true });
        assert(abs.length === rel.length, 'absolute list changed the SET: ' + JSON.stringify({ rel, abs }));
        for (let i = 0; i < abs.length; i++) {
            assert(abs[i] === store.basePath + '/' + rel[i], 'entry ' + i + ' is ' + abs[i] + ' (expected ' + store.basePath + '/' + rel[i] + ')');
        }
    });

    // ---------------------------------------------------------------- P3

    await check('P3 (CONTROL): FileStorage.list() default stays absolute', () => {
        const base = fresh('list-default');
        const store = new StorageRoot.FileStorage({ basePath: base });
        store.write('sub/a.txt', 'a');
        const out = store.list('sub/*');
        assert(out.length === 1, 'expected one entry, got ' + JSON.stringify(out));
        assert(path.isAbsolute(out[0]), 'FileStorage.list() stopped answering absolute paths: ' + out[0]);
        assert(out[0] === path.join(base, 'sub', 'a.txt'), 'unexpected absolute path: ' + out[0]);
    });

    // ---------------------------------------------------------------- P7

    await check('P7: register() refuses an empty name/url', () => {
        const repos = new ReposStorage({ reposDir: fresh('repos-empty') });
        assert(repos.register('', 'https://example.invalid/x.git') === false, 'empty name was accepted');
        assert(repos.register('demo', '') === false, 'empty url was accepted');
        assert(repos.list().length === 0, 'a refused registration was still stored: ' + JSON.stringify(repos.list()));
    });

    // ---------------------------------------------------------------- P4

    await check('P4: pull() answers a typed verdict and SKIPS a repo with no localPath', async () => {
        const dir = fresh('repos-skip');
        const repos = new ReposStorage({ reposDir: dir });
        const origGet = ConfigLib.get;
        ConfigLib.get = function (k, d, o) { return k === 'storage.autoSync' ? true : origGet.call(ConfigLib, k, d, o); };
        try {
            repos.register('remote-only', 'https://example.invalid/r.git');
            await repos.mount('remote-only');
            const out = await repos.pull();
            assert(out && typeof out === 'object' && !Array.isArray(out), 'pull() did not answer an object: ' + JSON.stringify(out));
            assert(Array.isArray(out.pulled) && Array.isArray(out.skipped) && Array.isArray(out.failed), 'verdict is missing a bucket: ' + JSON.stringify(out));
            assert(out.pulled.length === 0, 'a repo with no checkout was counted as pulled: ' + JSON.stringify(out.pulled));
            assert(out.skipped.length === 1 && out.skipped[0].repo === 'remote-only', 'the repo was not skipped: ' + JSON.stringify(out.skipped));
            assert(/no localPath/.test(out.skipped[0].reason), 'the skip reason does not say why: ' + out.skipped[0].reason);
        } finally { ConfigLib.get = origGet; }
    });

    // ---------------------------------------------------------------- P5

    await check('P5: pull() really pulls a registered local checkout', async () => {
        const dir = fresh('repos-pull');
        const origin = path.join(dir, 'work');
        fs.mkdirSync(origin, { recursive: true });
        git(['init', '-q'], origin);
        fs.writeFileSync(path.join(origin, 'file.txt'), 'v1\n');
        git(['add', '.'], origin);
        git(['commit', '-q', '-m', 'v1'], origin);
        const consumer = path.join(dir, 'consumer');
        git(['clone', '-q', origin, consumer], dir);
        // advance the origin AFTER the clone: only a real pull brings v2 over
        fs.writeFileSync(path.join(origin, 'file.txt'), 'v2\n');
        git(['commit', '-q', '-am', 'v2'], origin);

        const repos = new ReposStorage({ reposDir: fresh('repos-pull-registry') });
        const origGet = ConfigLib.get;
        ConfigLib.get = function (k, d, o) { return k === 'storage.autoSync' ? true : origGet.call(ConfigLib, k, d, o); };
        try {
            repos.register('consumer', origin, { localPath: consumer });
            await repos.mount('consumer');
            const out = await repos.pull();
            assert(out.failed.length === 0, 'the pull failed: ' + JSON.stringify(out.failed));
            assert(out.pulled.includes('consumer'), 'the repo was not counted as pulled: ' + JSON.stringify(out));
            assert(fs.readFileSync(path.join(consumer, 'file.txt'), 'utf8') === 'v2\n', 'the checkout was not actually updated');
        } finally { ConfigLib.get = origGet; }
    });

    // ---------------------------------------------------------------- P6

    await check('P6: pull() surfaces a git failure per repo', async () => {
        // OUTSIDE this repo on purpose: `git -C` discovers a repository
        // upward, so a scratch dir inside the vant tree would exercise the
        // parent-discovery guard rather than a plain non-checkout.
        const notGit = fs.mkdtempSync(path.join(require('os').tmpdir(), 'vant-not-a-repo-'));
        const repos = new ReposStorage({ reposDir: fresh('repos-fail-registry') });
        const origGet = ConfigLib.get;
        ConfigLib.get = function (k, d, o) { return k === 'storage.autoSync' ? true : origGet.call(ConfigLib, k, d, o); };
        try {
            repos.register('broken', 'x', { localPath: notGit });
            await repos.mount('broken');
            const out = await repos.pull();
            assert(out.pulled.length === 0, 'a failed pull was counted as pulled: ' + JSON.stringify(out.pulled));
            assert(out.failed.length === 1 && out.failed[0].repo === 'broken', 'the failure was not surfaced: ' + JSON.stringify(out));
            assert(typeof out.failed[0].error === 'string' && out.failed[0].error.length > 0, 'the failure carries no error text');
            assert(/not a git checkout/.test(out.failed[0].error), 'the refusal does not name the real problem: ' + out.failed[0].error);
        } finally {
            ConfigLib.get = origGet;
            rmrf(notGit);
        }
    });

    console.log('\n=== repos pull + list contract: ' + passed + ' passed, ' + failed + ' failed ===');
    if (failed) {
        for (const f of failures) console.log('  - ' + f);
        process.exit(1);
    }
}

main().catch(e => {
    console.error('repos/list contract pins crashed: ' + (e && e.stack ? e.stack : e));
    process.exit(1);
});
