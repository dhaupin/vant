#!/usr/bin/env node
/**
 * Release coverage: does every identified change in the release range have a
 * CHANGELOG entry?
 *
 * The release notes are only as true as the changelog under them, and until
 * this gate landed nothing checked that a merged change was written up. The
 * gate reads `v<last tag>..HEAD`, keeps the non-merge commits that touch a
 * packaged tree, and asks whether the commit's identity (its task key, or the
 * PR number a squash merge appends) appears in CHANGELOG.md.
 *
 *   R1  an identified shipped commit with no entry FAILS and names the commit
 *   R2  the same commit with its identity in the changelog PASSES
 *   R3  a keyless shipped commit is not graded (it is covered through its round)
 *   R4  a commit that touches only tests/ is not graded (not user-facing)
 *   R5  a frozen baseline entry that is now covered is STALE and FAILS
 *   R6  an unresolvable range refuses with the fetch that fixes it (exit 2)
 *   R7  the real tree passes
 *
 * The fixtures copy the shipped script into a throwaway repo, so what runs is
 * the script that ships, not a re-implementation of it.
 *
 * Run: node tests/release-coverage.test.js
 */

'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const ROOT = path.resolve(__dirname, '..');

const SCRIPT = path.join(ROOT, 'scripts', 'release-coverage.js');
let passed = 0;
let failed = 0;

function pin(name, fn) {
    try {
        fn();
        passed += 1;
        console.log(`  ✓ ${name}`);
    } catch (e) {
        failed += 1;
        console.log(`  ✗ ${name}: ${e.message}`);
    }
}

function sh(cwd, cmd, args) {
    const r = spawnSync(cmd, args, { cwd, encoding: 'utf8', timeout: 60000 });
    if (r.status !== 0) throw new Error(`${cmd} ${args.join(' ')} failed: ${r.stderr || r.stdout}`);
    return r.stdout;
}

function makeRepo(commits, changelog) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rcov-'));
    fs.mkdirSync(path.join(dir, 'scripts'), { recursive: true });
    fs.copyFileSync(SCRIPT, path.join(dir, 'scripts', 'release-coverage.js'));
    fs.writeFileSync(path.join(dir, 'CHANGELOG.md'), changelog || '# Changelog\n\n## [0.8.6]\n\n- nothing yet\n');
    sh(dir, 'git', ['init', '-q']);
    sh(dir, 'git', ['config', 'user.email', 't@example.com']);
    sh(dir, 'git', ['config', 'user.name', 't']);
    sh(dir, 'git', ['add', '-A']);
    sh(dir, 'git', ['commit', '-q', '-m', 'chore: seed']);
    sh(dir, 'git', ['tag', 'v0.8.4']);
    for (const c of commits) {
        const file = path.join(dir, c.file);
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, `${c.subject}\n`);
        sh(dir, 'git', ['add', '-A']);
        sh(dir, 'git', ['commit', '-q', '-m', c.subject]);
    }
    return dir;
}

function run(dir, args) {
    const r = spawnSync(process.execPath, [path.join(dir, 'scripts', 'release-coverage.js'), ...(args || [])], {
        cwd: dir,
        encoding: 'utf8',
        timeout: 60000,
    });
    return { status: r.status, out: `${r.stdout}${r.stderr}` };
}

console.log('release-coverage pins:');

pin('R1 an identified shipped commit with no entry fails and names it', () => {
    const dir = makeRepo([{ file: 'lib/x.js', subject: 'fix: something real (#901)' }]);
    const r = run(dir);
    assert.strictEqual(r.status, 1, `expected exit 1, got ${r.status}: ${r.out}`);
    assert.match(r.out, /#901/);
    assert.match(r.out, /no CHANGELOG entry/);
});

pin('R2 the same commit passes once the changelog names it', () => {
    const dir = makeRepo(
        [{ file: 'lib/x.js', subject: 'fix: something real (#901)' }],
        '# Changelog\n\n## [0.8.6]\n\n### Round 1: something real (#901)\n'
    );
    const r = run(dir);
    assert.strictEqual(r.status, 0, `expected exit 0, got ${r.status}: ${r.out}`);
    assert.match(r.out, /PASS/);
});

pin('R2b a task key (or its base) counts as the identity', () => {
    const dir = makeRepo(
        [{ file: 'bin/x.js', subject: 'fix: a keyed change (T1234-VANT-ABCDE)' }],
        '# Changelog\n\n## [0.8.6]\n\n### Round 1: a keyed change (T1234)\n'
    );
    const r = run(dir);
    assert.strictEqual(r.status, 0, `expected exit 0, got ${r.status}: ${r.out}`);
});

pin('R3 a keyless shipped commit is not graded', () => {
    const dir = makeRepo([{ file: 'lib/y.js', subject: 'agent-buffy: wave 3 residuals' }]);
    const r = run(dir);
    assert.strictEqual(r.status, 0, `expected exit 0, got ${r.status}: ${r.out}`);
    assert.match(r.out, /0 graded|PASS/);
});

pin('R4 a commit that touches only tests is not graded', () => {
    const dir = makeRepo([{ file: 'tests/z.test.js', subject: 'test: a pin for something (#902)' }]);
    const r = run(dir);
    assert.strictEqual(r.status, 0, `expected exit 0, got ${r.status}: ${r.out}`);
});

pin('R5 a frozen entry that is now covered is stale and fails', () => {
    const dir = makeRepo(
        [{ file: 'lib/x.js', subject: 'fix: something real (#901)' }],
        '# Changelog\n\n## [0.8.6]\n\n### Round 1: something real (#901)\n'
    );
    const sha = sh(dir, 'git', ['rev-parse', 'HEAD']).trim();
    fs.writeFileSync(
        path.join(dir, 'scripts', 'release-coverage-baseline.json'),
        JSON.stringify({ from: 'v0.8.4', frozenAt: '2026-01-01', frozenBy: 'test', unnamed: [sha] }, null, 2)
    );
    const r = run(dir);
    assert.strictEqual(r.status, 1, `expected exit 1, got ${r.status}: ${r.out}`);
    assert.match(r.out, /no longer need an exemption/);
});

pin('R6 an unresolvable range refuses with the fetch that fixes it', () => {
    const dir = makeRepo([]);
    const r = run(dir, ['--from', 'v9.9.9']);
    assert.strictEqual(r.status, 2, `expected exit 2, got ${r.status}: ${r.out}`);
    assert.match(r.out, /fetch --unshallow|--deepen/);
});

pin('R7 the real tree passes', () => {
    const r = spawnSync(process.execPath, [SCRIPT], { cwd: ROOT, encoding: 'utf8', timeout: 120000 });
    const out = `${r.stdout}${r.stderr}`;
    assert.strictEqual(r.status, 0, `the real tree failed: ${out}`);
    assert.match(out, /RELEASE COVERAGE: PASS/);
});

console.log(`\n=== release-coverage pins: ${passed} passed, ${failed} failed ===`);
process.exitCode = failed ? 1 : 0;
