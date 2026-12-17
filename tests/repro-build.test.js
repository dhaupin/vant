#!/usr/bin/env node
/**
 * Reproducible-build pins (vant#542).
 *
 * THE GAP: provenance proves who built an artifact; reproducibility proves
 * what was built. Nothing measured the second, so a consumer could only trust
 * the builder. `scripts/repro-build.js` now packs the same commit twice in two
 * clean trees and compares the SHA-256.
 *
 * WHAT IS DISCRIMINATING AND WHAT IS NOT, stated honestly:
 *   R1 runs the real mechanism (two packs of this tree). It fails if the script
 *      breaks or if the tree stops being deterministic - it is a mechanism pin,
 *      not a mutation test.
 *   R2/R3 are the guards that keep a ref from becoming a shell accident and
 *      keep a bad ref from printing a stack trace.
 *   R4 is the honesty pin: the Docker image is named as OUT of scope, so no
 *      reader can think this covers it.
 *
 * Run: node tests/repro-build.test.js
 */

'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const REPRO = require(path.join(ROOT, 'scripts', 'repro-build.js'));
const SCRIPT = path.join(ROOT, 'scripts', 'repro-build.js');

let passed = 0;
let failed = 0;

function pin(name, fn) {
    try {
        fn();
        passed += 1;
        console.log('  \u2713 ' + name);
    } catch (e) {
        failed += 1;
        console.log('  \u2717 ' + name + ': ' + String((e && e.message) || e).split('\n')[0]);
    }
}

pin('R1 two clean packs of this tree are byte-identical (the real mechanism)', () => {
    const run = spawnSync(process.execPath, [SCRIPT, '--json'], { cwd: ROOT, encoding: 'utf8', timeout: 240000 });
    assert.strictEqual(run.status, 0, 'repro-build exited ' + run.status + ': ' + (run.stderr || run.stdout).slice(0, 400));
    const row = JSON.parse(run.stdout);
    assert.strictEqual(row.ok, true, JSON.stringify(row));
    assert.strictEqual(row.digests.length, 2);
    assert.strictEqual(row.digests[0], row.digests[1]);
    assert.ok(/^[0-9a-f]{64}$/.test(row.digests[0]), 'the digest is not a sha256: ' + row.digests[0]);
    assert.ok(row.node && row.npm, 'the row does not record the toolchain it measured with');
});

pin('R2 a ref that could become a shell accident is refused', () => {
    for (const bad of ['HEAD; rm -rf /', 'a$(id)', 'a`b`', 'a|b', '..', '', 'a b']) {
        assert.strictEqual(REPRO.safeRef(bad), false, 'accepted ' + JSON.stringify(bad));
    }
    for (const good of ['HEAD', 'v0.8.6', '7eef2e2450c65003ded998ef828b3fc6b2fc4b36', 'agent/ci']) {
        assert.strictEqual(REPRO.safeRef(good), true, 'refused ' + good);
    }
});

pin('R3 an unknown ref exits 2 with a name, not a stack trace', () => {
    const run = spawnSync(process.execPath, [SCRIPT, '--ref', 'no-such-ref-xyz'], { cwd: ROOT, encoding: 'utf8', timeout: 240000 });
    assert.strictEqual(run.status, 2, 'status ' + run.status + ' :: ' + (run.stderr || '').slice(0, 200));
    assert.ok(/repro-build:/.test(run.stderr), run.stderr);
    assert.ok(!/\n\s+at /.test(run.stderr), 'the failure printed a stack trace');
});

pin('R4 the Docker image is stated as OUT of scope (no false coverage claim)', () => {
    const src = fs.readFileSync(SCRIPT, 'utf8');
    assert.ok(/Docker image/.test(src) && /does not pretend/.test(src), 'the script must name the Docker gap');
});

pin('R5 the CI lane runs it, so a nondeterministic tree fails the build', () => {
    const wf = fs.readFileSync(path.join(ROOT, '.github', 'workflows', 'test.yml'), 'utf8');
    assert.ok(/^\s+repro:/m.test(wf), 'test.yml has no repro job');
    const job = wf.slice(wf.indexOf('\n  repro:'));
    assert.ok(/node scripts\/repro-build\.js/.test(job.slice(0, job.indexOf('\n  sla-report:'))), 'the repro job does not run the script');
});

pin('R6 the release publishes the expected digest beside the tarball', () => {
    const wf = fs.readFileSync(path.join(ROOT, '.github', 'workflows', 'release.yml'), 'utf8');
    assert.ok(/node scripts\/repro-build\.js --json/.test(wf), 'the release job does not run the repro check');
    assert.ok(/\.repro\.sha256/.test(wf), 'the release does not publish the expected digest');
});

console.log('=== reproducible build: ' + passed + ' passed, ' + failed + ' failed ===');
process.exit(failed ? 1 : 0);
