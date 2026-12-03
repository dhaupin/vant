#!/usr/bin/env node
/**
 * PR queue pins (scripts/pr-queue.js).
 *
 * The tool exists because two agent sessions on one base turned each other's
 * PRs dirty and one re-did already-merged work. These pins grade the ordering
 * and the overlap logic on fixtures — the part that decides what an agent does
 * next — and then grade the LIVE queue once, read-only.
 *
 * Run: node tests/pr-queue.test.js
 */

'use strict';

const assert = require('assert');
const path = require('path');
const queue = require('../scripts/pr-queue');

const results = { passed: 0, failed: 0 };

function test(name, fn) {
    try {
        const r = fn();
        if (r && r.skipped) {
            results.passed++;
            console.log(`  ✓ ${name} (skipped: ${r.skipped})`);
        } else if (r === true || (r && r.success)) {
            results.passed++;
            console.log(`  ✓ ${name}`);
        } else {
            results.failed++;
            console.log(`  ✗ ${name}: ${(r && r.error) || 'assertion failed'}`);
        }
    } catch (e) {
        results.failed++;
        console.log(`  ✗ ${name}: ${e.message}`);
    }
}

const ok = { status: 'completed', conclusion: 'success' };
const bad = { status: 'completed', conclusion: 'failure' };
const waiting = { status: 'in_progress', conclusion: null };

const pr = (n, state, checks, extra = {}) => ({
    number: n, title: `pr ${n}`, head: `b${n}`, draft: false,
    mergeable_state: state, updated_at: `2026-12-03T0${n}:00:00Z`,
    files: [`f${n}.js`], checks, ...extra,
});

test('the check rollup vetoes a clean tree when a check failed', () => {
    const v = queue.classify(pr(1, 'clean', [ok, bad]));
    return v === queue.RED ? true : { success: false, error: 'got ' + v };
});

test('a clean tree with a pending check is RUNNING, not ready', () => {
    const v = queue.classify(pr(1, 'clean', [ok, waiting]));
    return v === queue.RUNNING ? true : { success: false, error: 'got ' + v };
});

test('dirty and behind mean rebase; unknown means we do not know yet', () => {
    const cases = [['dirty', queue.NEEDS_REBASE], ['behind', queue.NEEDS_REBASE], [null, queue.RUNNING]];
    for (const [state, want] of cases) {
        const got = queue.classify(pr(1, state, [ok]));
        if (got !== want) return { success: false, error: `${state} -> ${got}, wanted ${want}` };
    }
    return true;
});

test('a draft is a draft whatever its checks say', () => {
    const v = queue.classify(pr(1, 'clean', [ok], { draft: true }));
    return v === queue.DRAFT ? true : { success: false, error: 'got ' + v };
});

test('the order puts ready first and drafts last', () => {
    const list = [pr(1, 'clean', [ok], { draft: true }), pr(2, 'clean', [ok]), pr(3, 'dirty', [ok]), pr(4, 'clean', [bad])];
    const got = queue.orderQueue(list).map((p) => p.number);
    if (got[0] !== 2) return { success: false, error: 'ready was not first: ' + got };
    if (got[3] !== 1) return { success: false, error: 'draft was not last: ' + got };
    return true;
});

test('within a rank the oldest goes first (deterministic)', () => {
    const a = pr(9, 'clean', [ok], { updated_at: '2026-12-03T01:00:00Z' });
    const b = pr(2, 'clean', [ok], { updated_at: '2026-12-03T05:00:00Z' });
    const got = queue.orderQueue([b, a]).map((p) => p.number);
    return got[0] === 9 ? true : { success: false, error: 'order was ' + got };
});

test('the overlap map names the shared files, and silence when there are none', () => {
    const x = pr(1, 'clean', [ok], { files: ['AGENTS.md', 'CHANGELOG.md', 'bin/a.js'] });
    const y = pr(2, 'dirty', [ok], { files: ['CHANGELOG.md', 'bin/b.js'] });
    const z = pr(3, 'clean', [ok], { files: ['only/z.js'] });
    const pairs = queue.overlapMap([x, y, z]);
    if (pairs.length !== 1) return { success: false, error: 'expected one pair, got ' + JSON.stringify(pairs) };
    if (pairs[0].a !== 1 || pairs[0].b !== 2) return { success: false, error: 'wrong pair ' + JSON.stringify(pairs[0]) };
    if (pairs[0].files.length !== 1 || pairs[0].files[0] !== 'CHANGELOG.md') return { success: false, error: 'wrong files ' + JSON.stringify(pairs[0].files) };
    return true;
});

test('the plan says what to DO, not just what state a PR is in', () => {
    const steps = queue.plan([pr(1, 'clean', [ok]), pr(2, 'dirty', [ok])]);
    if (steps[0].action !== 'merge now') return { success: false, error: 'ready action: ' + steps[0].action };
    if (!/rebase/.test(steps[1].action)) return { success: false, error: 'dirty action: ' + steps[1].action };
    return true;
});

test('gh gets a GH_TOKEN when the shell only carries GITHUB_TOKEN', () => {
    const bridged = queue.ghEnv({ GITHUB_TOKEN: 'ghs_from_the_shell' });
    assert.strictEqual(bridged.GH_TOKEN, 'ghs_from_the_shell', 'a GITHUB_TOKEN-only shell left gh unauthenticated');
    const explicit = queue.ghEnv({ GH_TOKEN: 'ghp_explicit', GITHUB_TOKEN: 'ghs_other' });
    assert.strictEqual(explicit.GH_TOKEN, 'ghp_explicit', 'an explicit GH_TOKEN must win');
    const bare = queue.ghEnv({ PATH: '/usr/bin' });
    assert.ok(!('GH_TOKEN' in bare) && !('GITHUB_TOKEN' in bare), 'ghEnv must not invent a token');
    const source = { GITHUB_TOKEN: 'ghs_x' };
    queue.ghEnv(source);
    assert.strictEqual(source.GH_TOKEN, undefined, 'ghEnv must not mutate the caller env');
    return true;
});

test('render names the base, every PR, and the overlap warning', () => {
    const text = queue.render([pr(1, 'clean', [ok], { files: ['AGENTS.md'] }), pr(2, 'dirty', [ok], { files: ['AGENTS.md'] })], { base: 'axolotl' });
    if (!/PR QUEUE -> axolotl/.test(text)) return { success: false, error: 'no base line' };
    if (!/#1/.test(text) || !/#2/.test(text)) return { success: false, error: 'a PR is missing' };
    if (!/OVERLAP/.test(text)) return { success: false, error: 'overlap not reported' };
    return true;
});

test('the live queue reads (read-only) when the API is reachable', () => {
    let out;
    try {
        out = require('child_process').execFileSync(process.execPath, [path.join(__dirname, '..', 'scripts', 'pr-queue.js'), '--json'], {
            encoding: 'utf8', timeout: 120000, cwd: path.join(__dirname, '..'),
        });
    } catch (e) {
        // exit 1 = nothing mergeable; that is a verdict, not a failure.
        out = (e && e.stdout) || '';
        const why = String((e && e.stderr) || e.message || '');
        // No credentials (a CI shard without GH_TOKEN, or no gh at all): the
        // tool answered 3 and said why. The offline pins above already grade
        // the logic; this one is the live wiring, so it SKIPS here.
        if (!out && /GH_TOKEN|gh: |not found|ENOENT|could not read the queue/.test(why)) {
            return { success: true, skipped: 'no API credentials here' };
        }
        if (!out) return { success: false, error: 'no output: ' + why };
    }
    const data = JSON.parse(out);
    if (!data.base) return { success: false, error: 'no base in the payload' };
    if (!Array.isArray(data.plan)) return { success: false, error: 'no plan' };
    for (const step of data.plan) {
        if (!Object.values(queue).includes(step.state)) return { success: false, error: 'unknown state ' + step.state };
    }
    return true;
});

console.log('\n--- RESULTS ---');
console.log(`  Passed:  ${results.passed}`);
console.log(`  Failed:  ${results.failed}`);
console.log(`  Total:   ${results.passed + results.failed}\n`);
process.exit(results.failed > 0 ? 1 : 0);
