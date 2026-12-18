#!/usr/bin/env node
/**
 * (round 186m) THE WALL'S CHECKOUT DEPTH.
 *
 * `tests/history-paths.test.js` grades git history against a frozen baseline of
 * private paths. A depth-1 clone cannot see that history, so the suite answers
 * `E_BASELINE_STALE: 49 baseline path(s) are no longer in history` on a tree
 * whose history is intact. The message even names the two readings ("the
 * history was rewritten" or "the source is incomplete"), and the shallow clone
 * is the second one.
 *
 * THE GAP: three jobs run the full wall (`node tests/run-all.js`) and only one
 * of them checked out full history. `sweep` sets `fetch-depth: 0` for the
 * red-team log gate (vant#695); `floor` and `ceiling-wall` cloned shallow, so
 * both lanes reported the false baseline finding on every main push since the
 * history suite joined the wall. Measured on main `d58bc3c0`: `floor (2)`,
 * `floor (5)`, `floor (6)` red with that line, and `ceiling-wall (2)` red the
 * same way on `bd404f96`.
 *
 * THE RULE: a job that runs `tests/run-all.js` checks out full history. The
 * census reads the job blocks out of `.github/workflows/test.yml` with no YAML
 * dependency, and refuses to be vacuous: it must find every known wall job.
 *
 * DISCRIMINATION, stated honestly:
 *   W1 is the live pin: the real workflow must carry `fetch-depth: 0` on every
 *       wall job. It fails on the pre-fix tree (`floor`, `ceiling-wall`).
 *   W2 is the census fixture: a shallow wall job IS reported, so a census that
 *       always answers "fine" cannot pass.
 *   W3 is the CONTROL: a full-history wall job produces no finding.
 *   W4 refuses a vacuous census: a workflow with no wall job at all is a
 *       finding too, not a silent pass.
 *
 * Run: node tests/wall-checkout-depth.test.js
 */

'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const WORKFLOW = path.join(ROOT, '.github', 'workflows', 'test.yml');

let passed = 0, failed = 0;
const failures = [];
function test(name, fn) {
    try {
        fn();
        passed++;
        console.log('  \u2713 ' + name);
    } catch (e) {
        failed++;
        const msg = name + ': ' + ((e && e.message) || e);
        failures.push(msg);
        console.log('  \u2717 ' + msg.split('\n')[0]);
    }
}

/**
 * Job blocks from a workflow, keyed by name. A job is a 2-space key under the
 * top-level `jobs:` key; everything until the next 2-space key belongs to it.
 */
function jobBlocks(yaml) {
    const blocks = new Map();
    let inJobs = false;
    let current = null;
    for (const line of yaml.split('\n')) {
        if (/^jobs:\s*$/.test(line)) { inJobs = true; continue; }
        if (inJobs && /^[a-z]/.test(line)) { inJobs = false; current = null; continue; }
        if (!inJobs) continue;
        const m = /^ {2}([a-z][a-z0-9-]*):\s*$/.exec(line);
        if (m) {
            current = m[1];
            blocks.set(current, []);
            continue;
        }
        if (current) blocks.get(current).push(line);
    }
    return blocks;
}

/** Jobs that run the full wall. */
function wallJobs(yaml) {
    const out = new Map();
    for (const [name, lines] of jobBlocks(yaml)) {
        if (lines.some((l) => /^\s*(-\s+)?run:\s*node tests\/run-all\.js/.test(l))) out.set(name, lines.join('\n'));
    }
    return out;
}

/** Findings: wall jobs that clone shallow. An empty wall list is a finding. */
function census(yaml) {
    const jobs = wallJobs(yaml);
    const findings = [];
    if (!jobs.size) findings.push('no job runs tests/run-all.js: the census grades nothing');
    for (const [name, text] of jobs) {
        if (!/fetch-depth:\s*0\b/.test(text)) findings.push(`${name}: runs the wall without fetch-depth: 0`);
    }
    return { jobs: [...jobs.keys()], findings };
}

const LIVE = fs.readFileSync(WORKFLOW, 'utf8');

test('W1: every wall job in .github/workflows/test.yml checks out full history', () => {
    const { findings } = census(LIVE);
    assert.deepStrictEqual(findings, [], findings.join('; '));
});

test('W2: the census reports a shallow wall job (a fixture)', () => {
    const yaml = [
        'name: fixture',
        'jobs:',
        '  wall:',
        '    runs-on: ubuntu-latest',
        '    steps:',
        '      - uses: actions/checkout@v7',
        '      - name: Wall',
        '        run: node tests/run-all.js --shard=1/6',
        '  other:',
        '    runs-on: ubuntu-latest',
        '    steps:',
        '      - name: Nothing to do with the wall',
        '        run: node tests/ci.js',
        ''
    ].join('\n');
    const { jobs, findings } = census(yaml);
    assert.deepStrictEqual(jobs, ['wall']);
    assert.strictEqual(findings.length, 1);
    assert.match(findings[0], /^wall: runs the wall without fetch-depth: 0$/);
});

test('W3: the control - a full-history wall job produces no finding', () => {
    const yaml = [
        'jobs:',
        '  wall:',
        '    steps:',
        '      - uses: actions/checkout@v7',
        '        with:',
        '          fetch-depth: 0',
        '      - run: node tests/run-all.js --shard=2/6',
        ''
    ].join('\n');
    assert.deepStrictEqual(census(yaml).findings, []);
});

test('W4: a workflow with no wall job is a finding, not a silent pass', () => {
    const yaml = ['jobs:', '  lint:', '    steps:', '      - run: npm run lint', ''].join('\n');
    const { findings } = census(yaml);
    assert.strictEqual(findings.length, 1);
    assert.match(findings[0], /no job runs tests\/run-all\.js/);
});

test('W5: the live census finds the three named wall jobs (not a vacuous pass)', () => {
    const { jobs } = census(LIVE);
    for (const name of ['sweep', 'floor', 'ceiling-wall']) {
        assert.ok(jobs.includes(name), `${name} is not recognised as a wall job (found: ${jobs.join(', ')})`);
    }
});

console.log(`\n=== wall checkout depth: ${passed} passed, ${failed} failed ===\n`);
if (failed) {
    console.log('Failures:');
    for (const f of failures) console.log('  - ' + f);
}
process.exit(failed ? 1 : 0);
