#!/usr/bin/env node
/**
 * Release cache pins (vant#675) - a PR must not be able to write the dependency
 * tree a release build restores.
 *
 * THE GAP: no gate read the cache surfaces at all. `actions/cache` with
 * `path: node_modules` is the shape where a pull request populates an entry and
 * a later run executes it inside the build that produces the artifact. Nothing
 * here said which workflows cache, what they cache, or whether a release lane
 * was among them.
 *
 * THE FIX UNDER TEST: `scripts/release-cache-audit.js` reads every
 * `.github/workflows/*.yml` and refuses four shapes (node_modules cache,
 * any cache in a release-class workflow, a key built from PR-controlled
 * context, a bare `npm install` in a release lane), while printing a census of
 * every cache directive with file:line.
 *
 * MEASURED ON THIS TREE (the honest state, not the wished-for one): 6
 * workflows, 2 release-class (`release.yml`, `docker.yml`), 0 `actions/cache`
 * steps, 11 setup-node `cache: npm` directives (all in `test.yml`, i.e. the npm
 * DOWNLOAD directory keyed by lockfile hash, never `node_modules`), and 0 cache
 * directives in either release lane.
 *
 * DISCRIMINATION, stated honestly: the module is new, so every pin fails on the
 * pre-fix tree with a missing contract. The behavioural half is the fixtures:
 * C2, C3, C4, C6, C7 and C8 each go green only while its rule is in the audit.
 * Verified by removing one rule at a time from a copy of the gate in /tmp:
 * without `node-modules-cache` C2 passes, without `release-cache` C3 and C4
 * pass, without `pr-controlled-key` C6 and C7 pass, without `release-install`
 * C8 passes. C1, C5 and C9 are the controls: a cache that is not
 * `node_modules`, on a lane that is not release-class, stays allowed, which is
 * what stops a "refuse every cache" fix from passing.
 *
 * Run: node tests/release-cache.test.js
 */

'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const GATE = path.join(ROOT, 'scripts', 'release-cache-audit.js');
const auditLib = require(GATE);

let passed = 0;
let failed = 0;
function test(name, fn) {
    try {
        fn();
        passed++;
        console.log('  ✓ ' + name);
    } catch (e) {
        failed++;
        console.log('  ✗ ' + name + ': ' + e.message);
    }
}

console.log('\n🧊 RELEASE CACHE PINS (#675)\n');

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'vant-release-cache-'));

/** Write one workflow into its own tree and audit that tree. */
function tree(caseName, files) {
    const root = path.join(TMP, caseName);
    const dir = path.join(root, '.github', 'workflows');
    fs.mkdirSync(dir, { recursive: true });
    for (const [name, text] of Object.entries(files)) fs.writeFileSync(path.join(dir, name), text);
    return auditLib.audit(root);
}

const SETUP_NODE = '      - uses: actions/setup-node@8fccf151e3ba8038c300f83b40c8fd1e94f9c5ce # v7.2.0\n';

const CLEAN_CI = [
    'name: ci',
    'on: [push]',
    'jobs:',
    '  ci:',
    '    runs-on: ubuntu-latest',
    '    steps:',
    '      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1',
    SETUP_NODE.trimEnd(),
    '        with:',
    "          node-version: '22'",
    '          cache: npm',
    '      - run: npm ci',
    ''
].join('\n');

try {
    // ---------------------------------------------------------------- C1 ---
    // CONTROL: a setup-node npm cache on a CI lane is the house pattern. It
    // caches the package-manager download directory, not a dependency tree.
    test('C1 CONTROL: a CI lane may cache the npm download directory', () => {
        const r = tree('c1', { 'ci.yml': CLEAN_CI });
        assert.strictEqual(r.ok, true, 'a CI lane with setup-node cache: npm must pass: ' + JSON.stringify(r.findings));
        assert.strictEqual(r.counts.setupNodeCaches, 1, 'the census must count the setup-node cache');
        assert.strictEqual(r.workflows[0].setupNodeCaches[0].value, 'npm');
    });

    // ---------------------------------------------------------------- C2 ---
    // The shape the issue names: a node_modules cache. Measured pre-fix: no
    // gate anywhere read it, so this passed silently.
    test('C2 a node_modules cache is REFUSED and named by line', () => {
        const r = tree('c2', {
            'ci.yml': [
                'name: ci',
                'on: [push]',
                'jobs:',
                '  ci:',
                '    steps:',
                '      - uses: actions/cache@0000000000000000000000000000000000000000 # v4',
                '        with:',
                '          path: node_modules',
                '          key: deps-${{ hashFiles(\'package-lock.json\') }}',
                '      - run: npm ci',
                ''
            ].join('\n')
        });
        const f = r.findings.filter((x) => x.rule === 'node-modules-cache');
        assert.strictEqual(r.ok, false, 'a node_modules cache must fail the audit');
        assert.strictEqual(f.length, 1, 'expected one node-modules-cache finding, got ' + JSON.stringify(r.findings));
        assert.strictEqual(f[0].file, 'ci.yml');
        assert.strictEqual(f[0].line, 6, 'the finding must name the actions/cache line');
        assert.strictEqual(r.counts.nodeModulesCaches, 1);
    });

    // ---------------------------------------------------------------- C3 ---
    // A release-class lane must restore nothing at all, even a cache that
    // looks harmless (the npm download directory).
    test('C3 a release-class workflow may not declare an actions/cache step', () => {
        const r = tree('c3', {
            'release.yml': [
                'name: release',
                'on: [push]',
                'jobs:',
                '  publish:',
                '    steps:',
                '      - uses: actions/cache@0000000000000000000000000000000000000000 # v4',
                '        with:',
                '          path: ~/.npm',
                '          key: npm-${{ hashFiles(\'package-lock.json\') }}',
                '      - run: npm ci',
                ''
            ].join('\n')
        });
        const f = r.findings.filter((x) => x.rule === 'release-cache');
        assert.strictEqual(r.ok, false, 'a cache in a release-class workflow must fail');
        assert.strictEqual(f.length, 1, 'expected one release-cache finding, got ' + JSON.stringify(r.findings));
        assert.strictEqual(f[0].line, 6);
        assert.strictEqual(r.workflows[0].class, 'release');
    });

    // ---------------------------------------------------------------- C4 ---
    // The setup-node half of the same rule: `cache:` restores the download
    // directory, and a release build starts from a fresh install.
    test('C4 a release-class setup-node cache directive is REFUSED', () => {
        const r = tree('c4', {
            'release.yml': [
                'name: release',
                'on: [push]',
                'jobs:',
                '  publish:',
                '    steps:',
                SETUP_NODE.trimEnd(),
                '        with:',
                "          node-version: '22'",
                '          cache: npm',
                '      - run: npm ci',
                ''
            ].join('\n')
        });
        const f = r.findings.filter((x) => x.rule === 'release-cache');
        assert.strictEqual(r.ok, false, 'a release-class setup-node cache must fail');
        assert.strictEqual(f.length, 1, 'expected one release-cache finding, got ' + JSON.stringify(r.findings));
        assert.strictEqual(f[0].line, 9, 'the finding must name the cache: line');
    });

    // ---------------------------------------------------------------- C5 ---
    // CONTROL: a cache that is not a dependency tree, on a CI lane, is fine.
    test('C5 CONTROL: a non-node_modules cache on a CI lane is allowed', () => {
        const r = tree('c5', {
            'ci.yml': [
                'name: ci',
                'on: [push]',
                'jobs:',
                '  ci:',
                '    steps:',
                '      - uses: actions/cache@0000000000000000000000000000000000000000 # v4',
                '        with:',
                '          path: ~/.cargo/registry',
                '          key: cargo-${{ hashFiles(\'Cargo.lock\') }}',
                '      - run: npm ci',
                ''
            ].join('\n')
        });
        assert.strictEqual(r.ok, true, 'a non-dependency cache must pass: ' + JSON.stringify(r.findings));
        assert.strictEqual(r.counts.cacheSteps, 1);
    });

    // ---------------------------------------------------------------- C6 ---
    // A key the PR chooses is a key a PR can pre-fill.
    test('C6 a cache key built from github.head_ref is REFUSED', () => {
        const r = tree('c6', {
            'ci.yml': [
                'name: ci',
                'on: [push]',
                'jobs:',
                '  ci:',
                '    steps:',
                '      - uses: actions/cache@0000000000000000000000000000000000000000 # v4',
                '        with:',
                '          path: ~/.npm',
                '          key: npm-${{ github.head_ref }}',
                ''
            ].join('\n')
        });
        const f = r.findings.filter((x) => x.rule === 'pr-controlled-key');
        assert.strictEqual(r.ok, false, 'a PR-controlled key must fail');
        assert.strictEqual(f.length, 1, 'expected one pr-controlled-key finding, got ' + JSON.stringify(r.findings));
        assert.strictEqual(f[0].line, 9);
    });

    // ---------------------------------------------------------------- C7 ---
    // restore-keys is the same input by another name.
    test('C7 a restore-keys entry naming refs/pull is REFUSED', () => {
        const r = tree('c7', {
            'ci.yml': [
                'name: ci',
                'on: [push]',
                'jobs:',
                '  ci:',
                '    steps:',
                '      - uses: actions/cache@0000000000000000000000000000000000000000 # v4',
                '        with:',
                '          path: ~/.npm',
                '          key: npm-${{ hashFiles(\'package-lock.json\') }}',
                '          restore-keys: |',
                '            npm-refs/pull/',
                ''
            ].join('\n')
        });
        const f = r.findings.filter((x) => x.rule === 'pr-controlled-key');
        assert.ok(f.length >= 1, 'expected a pr-controlled-key finding, got ' + JSON.stringify(r.findings));
        assert.ok(f.every((x) => x.file === 'ci.yml'));
    });

    // ---------------------------------------------------------------- C8 ---
    // `npm install` reuses whatever node_modules is present; `npm ci` deletes
    // it. A release build must not inherit a tree. A global install is not
    // this rule (release.yml installs npm itself).
    test('C8 a bare npm install in a release lane is REFUSED, a global install is not', () => {
        const bad = tree('c8a', {
            'release.yml': [
                'name: release',
                'on: [push]',
                'jobs:',
                '  publish:',
                '    steps:',
                '      - run: npm install --no-fund',
                ''
            ].join('\n')
        });
        assert.strictEqual(bad.ok, false, 'a bare npm install in a release lane must fail');
        assert.strictEqual(bad.findings.filter((x) => x.rule === 'release-install').length, 1, JSON.stringify(bad.findings));

        const good = tree('c8b', {
            'release.yml': [
                'name: release',
                'on: [push]',
                'jobs:',
                '  publish:',
                '    steps:',
                '      - run: npm install -g npm@^11',
                '      - run: npm ci',
                ''
            ].join('\n')
        });
        assert.strictEqual(good.ok, true, 'a global install and npm ci must pass: ' + JSON.stringify(good.findings));
    });

    // ---------------------------------------------------------------- C9 ---
    // The real tree, measured. These are the numbers the issue asks for.
    test('C9 this tree: 0 node_modules caches, 11 setup-node caches, 0 in either release lane', () => {
        const r = auditLib.audit(ROOT);
        assert.strictEqual(r.ok, true, 'the real tree must pass the gate: ' + JSON.stringify(r.findings));
        // 7, up from 6: dependabot-automerge.yml (vant#696) is the new lane.
        assert.strictEqual(r.counts.workflows, 7, 'workflow count changed: ' + r.counts.workflows);
        assert.strictEqual(r.counts.releaseClassWorkflows, 2, 'release-class count changed: ' + r.counts.releaseClassWorkflows);
        assert.strictEqual(r.counts.cacheSteps, 0, 'an actions/cache step appeared: ' + r.counts.cacheSteps);
        assert.strictEqual(r.counts.nodeModulesCaches, 0, 'a node_modules cache appeared');
        assert.strictEqual(r.counts.setupNodeCaches, 11, 'setup-node cache count changed: ' + r.counts.setupNodeCaches);
        assert.strictEqual(r.counts.releaseClassCaches, 0, 'a release lane gained a cache');
        const release = r.workflows.find((w) => w.file === 'release.yml');
        assert.ok(release && release.class === 'release', 'release.yml must classify as release-class');
        assert.strictEqual(release.cacheSteps.length, 0, 'release.yml must declare no cache step');
        assert.strictEqual(release.setupNodeCaches.length, 0, 'release.yml must declare no setup-node cache');
    });

    // --------------------------------------------------------------- C10 ---
    // The release lane's install is `npm ci` (a fresh tree), and the only
    // `npm install` in it is the global npm floor. Shape guard on the file.
    test('C10 release.yml installs with npm ci and its only npm install is the global floor', () => {
        const text = fs.readFileSync(path.join(ROOT, '.github', 'workflows', 'release.yml'), 'utf8');
        const installs = text.split('\n').filter((l) => !/^\s*#/.test(l) && /npm\s+install/.test(l));
        assert.deepStrictEqual(installs.map((l) => l.trim()), ['run: npm install -g npm@^11'],
            'release.yml must keep one global install and no bare npm install, got ' + JSON.stringify(installs));
        const ciRuns = text.split('\n').filter((l) => !/^\s*#/.test(l) && /npm\s+ci\b/.test(l));
        assert.strictEqual(ciRuns.length, 1, 'release.yml must run npm ci exactly once, got ' + ciRuns.length);
        assert.ok(/npm ci --no-fund --no-audit/.test(ciRuns[0]), 'unexpected npm ci command: ' + ciRuns[0].trim());
    });

    // --------------------------------------------------------------- C11 ---
    // The CLI contract: 0 clean, 1 a finding (named on stdout), 2 usage.
    test('C11 the CLI exits 0 on a clean tree, 1 naming a finding, 2 with no workflows', () => {
        const clean = spawnSync(process.execPath, [GATE, '--root', ROOT], { encoding: 'utf8', timeout: 60000 });
        assert.strictEqual(clean.status, 0, clean.stdout + clean.stderr);
        assert.ok(/RELEASE CACHE AUDIT: PASS/.test(clean.stdout), clean.stdout);

        const dirtyRoot = path.join(TMP, 'c11-dirty');
        fs.mkdirSync(path.join(dirtyRoot, '.github', 'workflows'), { recursive: true });
        fs.writeFileSync(path.join(dirtyRoot, '.github', 'workflows', 'ci.yml'), [
            'name: ci',
            'jobs:',
            '  ci:',
            '    steps:',
            '      - uses: actions/cache@0000000000000000000000000000000000000000 # v4',
            '        with:',
            '          path: node_modules',
            '          key: deps',
            ''
        ].join('\n'));
        const dirty = spawnSync(process.execPath, [GATE, '--root', dirtyRoot], { encoding: 'utf8', timeout: 60000 });
        assert.strictEqual(dirty.status, 1, 'a violation must exit 1: ' + dirty.stdout + dirty.stderr);
        assert.ok(/node-modules-cache ci\.yml:5/.test(dirty.stdout), 'the CLI must name the rule and file:line: ' + dirty.stdout);

        const empty = path.join(TMP, 'c11-empty');
        fs.mkdirSync(empty, { recursive: true });
        const gone = spawnSync(process.execPath, [GATE, '--root', empty], { encoding: 'utf8', timeout: 60000 });
        assert.strictEqual(gone.status, 2, 'an unreadable workflows dir must exit 2: ' + gone.stdout + gone.stderr);
        assert.ok(/cannot read/.test(gone.stderr), gone.stderr);
    });
} finally {
    try { fs.rmSync(TMP, { recursive: true, force: true }); } catch (e) { /* tmp cleanup is best effort */ }
}

console.log('\n=== release cache pins: ' + passed + ' passed, ' + failed + ' failed ===');
process.exit(failed > 0 ? 1 : 0);
