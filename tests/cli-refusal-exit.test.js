#!/usr/bin/env node
/**
 * Round 25 - the refusal that exited 0.
 *
 * Ten operator doors answer an unknown verb with "Unknown action: <x>" and a
 * pointer to --help. Two of them (`registry`, `backup`) exit 2. The other eight
 * printed the refusal and fell off the end of the file, so the process exited 0:
 * a script that typed the verb wrong read SUCCESS. Same family as the round-9
 * verdict surfaces - the word is refused, the exit code says fine.
 *
 * `vant bump` had the same shape with no verb at all: a bare call printed
 * "(no changes made - an explicit bump type is required)" and exited 0.
 *
 * The convention already existed in this repo (exit 2); this pins it across
 * every door so a new one cannot answer success while refusing.
 *
 * Pins:
 *   1. an unknown WORD on each door exits 2 and still prints the refusal;
 *   2. an unknown FLAG exits 2 on every operator door, including node-registry
 *      (T1246-VANT-9Y099: leading-dash flags now refuse with usage/next step);
 *   3. a bare `vant bump` refuses with exit 2;
 *   4. controls - the documented verbs still exit 0.
 *
 * Run: node tests/cli-refusal-exit.test.js
 */

'use strict';

const path = require('path');
const { spawnSync } = require('child_process');
const ROOT = path.resolve(__dirname, '..');
require('./scratch-brain').scratchBrain('cli-refusal-' + process.pid);

const results = { passed: 0, failed: 0 };

function test(name, fn) {
    try {
        const r = fn();
        if (r === true || (r && r.success)) {
            results.passed++;
            console.log(`  ✓ ${name}`);
        } else {
            results.failed++;
            console.log(`  ✗ ${name}: ${r.error}`);
        }
    } catch (e) {
        results.failed++;
        console.log(`  ✗ ${name}: ${e.message.split('\n')[0]}`);
    }
}

function run(bin, argv) {
    const r = spawnSync(process.execPath, [path.join(ROOT, 'bin', bin), ...argv], {
        cwd: ROOT,
        encoding: 'utf8',
        timeout: 30000,
        input: '',
        env: { ...process.env, VANT_GATE_QUIET: '1', VANT_TEST: '1' },
    });
    return { code: r.status, out: (r.stdout || '') + (r.stderr || '') };
}

// ------------------------------------------------- 1. an unknown word exits 2

const DOORS = ['brain-registry', 'branch', 'consciousness', 'memory', 'recursion', 'webhooks', 'zen', 'node-registry', 'registry', 'backup'];

for (const door of DOORS) {
    test(`vant ${door} <unknown word> refuses with exit 2 and says so`, () => {
        const r = run(door + '.js', ['frobnicate']);
        if (r.code !== 2) return { success: false, error: `exit ${r.code} for an unknown verb` };
        return /Unknown action: frobnicate/.test(r.out)
            ? true
            : { success: false, error: `the refusal message did not arrive: ${r.out.trim().slice(0, 80)}` };
    });
}

// ------------------------------------------- 2. an unknown flag exits 2 too

for (const door of DOORS) {
    test(`vant ${door} <unknown flag> refuses with exit 2`, () => {
        const r = run(door + '.js', ['--definitely-not-a-flag']);
        if (r.code !== 2) return { success: false, error: `exit ${r.code} for an unknown flag` };
        return /(?:Unknown action|Unknown option): --definitely-not-a-flag/.test(r.out)
            ? true
            : { success: false, error: `unexpected output: ${r.out.trim().slice(0, 80)}` };
    });
}

test('node-registry: a leading-dash unknown flag refuses with exit 2, usage and a next step', () => {
    const r = run('node-registry.js', ['--definitely-not-a-flag']);
    if (r.code !== 2) return { success: false, error: `exit ${r.code}; unknown flags must exit 2` };
    return /Unknown option: --definitely-not-a-flag/.test(r.out) && /Usage:/.test(r.out) && /--help/.test(r.out)
        ? true
        : { success: false, error: 'no option/usage/next-step output: ' + r.out.trim().slice(0, 120) };
});

// --------------------------------------------------- 3. the bare bump refusal

test('vant bump with no type refuses with exit 2', () => {
    const r = run('bump.js', []);
    if (r.code !== 2) return { success: false, error: `exit ${r.code} for a bare bump` };
    return /explicit bump type is required/.test(r.out)
        ? true
        : { success: false, error: `the refusal message did not arrive: ${r.out.trim().slice(0, 80)}` };
});

// ------------------------------------------------------------- 4. controls

const CONTROLS = [
    ['brain-registry.js', ['list']],
    ['branch.js', ['list']],
    ['consciousness.js', ['status']],
    ['memory.js', ['--help']],
    ['recursion.js', ['--help']],
    ['webhooks.js', ['list']],
    ['zen.js', ['ls']],
    ['node-registry.js', ['list']],
    ['registry.js', ['--help']],
    ['backup.js', ['--help']],
    ['bump.js', ['minor']],
];

for (const [bin, argv] of CONTROLS) {
    test(`control: vant ${bin.replace('.js', '')} ${argv.join(' ')} still exits 0`, () => {
        const r = run(bin, argv);
        return r.code === 0 ? true : { success: false, error: `exit ${r.code}: ${r.out.trim().slice(0, 100)}` };
    });
}

console.log('\n--- RESULTS ---');
console.log(`  Passed:  ${results.passed}`);
console.log(`  Failed:  ${results.failed}`);
console.log(`  Total:   ${results.passed + results.failed}\n`);
process.exit(results.failed > 0 ? 1 : 0);
