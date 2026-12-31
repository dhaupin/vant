#!/usr/bin/env node
/**
 * Narrow pin: the `vant init` cheat sheet sync line and the `vant sync --help`
 * precondition must agree, word for word, before the push.
 *
 * Run: node tests/sync-push-precondition.test.js
 */
'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const SCRATCH = fs.mkdtempSync(path.join(os.tmpdir(), 'vant-sync-precondition-'));
const ENV = Object.assign({}, process.env, {
    VANT_GATE_STRICT: '0',
    VANT_GATE_QUIET: '1',
    VANT_BRAIN_QUIET: '1',
    VANT_NODE_PARITY: 'off'
});
delete ENV.VANT_BRAIN;

function agreement(cheatSheetOutput, syncHelpOutput) {
    const helpMatch = /^\s*Before --push:\s*\n\s*([^\n]+)$/m.exec(syncHelpOutput);
    if (!helpMatch) return { ok: false, reason: 'sync --help has no Before --push precondition line' };
    const precondition = helpMatch[1].trim();
    const lines = cheatSheetOutput.split('\n');
    const idx = lines.findIndex((line) => /^\s*3\.\s*SLEEP\b/.test(line));
    if (idx === -1) return { ok: false, reason: 'cheat sheet has no 3. SLEEP line' };
    const stepLine = lines[idx].replace(/^\s*3\.\s*SLEEP\s+/, '').trim();
    const nextLine = (lines[idx + 1] || '').trim();
    const ok = stepLine === precondition &&
        /^Then:\s+vant sync --push\b/.test(nextLine) &&
        /\bgit init\b/.test(precondition) &&
        /\bremote\b/.test(precondition) &&
        /\bgit checkout\b/i.test(precondition);
    return {
        ok,
        precondition,
        stepLine,
        nextLine,
        reason: ok ? '' : 'cheat sheet sync line and sync --help precondition disagree'
    };
}

const helpRun = spawnSync(process.execPath, [path.join(ROOT, 'bin', 'vant.js'), 'sync', '--help'], {
    cwd: ROOT,
    encoding: 'utf8',
    timeout: 60000,
    env: ENV
});
const initRun = spawnSync(process.execPath, [path.join(ROOT, 'bin', 'init.js'), '--yes'], {
    cwd: SCRATCH,
    encoding: 'utf8',
    timeout: 90000,
    input: '',
    env: ENV
});
const realCheat = String(initRun.stdout || '');
const realHelp = String(helpRun.stdout || '');

let passed = 0;
let failed = 0;

function pin(name, fn) {
    try {
        fn();
        passed++;
        console.log('  ✓ ' + name);
    } catch (e) {
        failed++;
        console.log('  ✗ ' + name + ': ' + String((e && e.message) || e).split('\n')[0]);
    }
}

console.log('\nSYNC PUSH PRECONDITION COPY\n');

pin('the real cheat sheet sync line and sync --help precondition agree', () => {
    assert.strictEqual(helpRun.status, 0, 'sync --help exited ' + helpRun.status + ': ' + String(helpRun.stderr || '').slice(0, 200));
    assert.strictEqual(initRun.status, 0, 'init --yes exited ' + initRun.status + ': ' + String(initRun.stderr || '').slice(0, 200));
    const result = agreement(realCheat, realHelp);
    assert.ok(result.ok, result.reason + ': help=' + JSON.stringify(result.precondition) + ' cheat=' + JSON.stringify(result.stepLine));
    assert.ok(/Then:\s+vant sync --push "message"/.test(result.nextLine), 'push line missing after the precondition: ' + result.nextLine);
});

pin('negative control: missing git init in sync --help fails the agreement check', () => {
    const broken = realHelp.replace('run `git init` and add a remote', 'add a remote');
    const result = agreement(realCheat, broken);
    assert.strictEqual(result.ok, false, 'agreement passed with git init removed from sync --help');
});

pin('negative control: a changed cheat sheet sync line fails the agreement check', () => {
    const broken = realCheat.replace('First make a git checkout with a remote: run `git init` and add a remote.', 'First push, then make a git checkout.');
    const result = agreement(broken, realHelp);
    assert.strictEqual(result.ok, false, 'agreement passed with a changed cheat sheet sync line');
});

try {
    fs.rmSync(SCRATCH, { recursive: true, force: true });
} catch (e) { /* best-effort scratch cleanup */ }

console.log('\n' + passed + ' passed, ' + failed + ' failed');
process.exit(failed ? 1 : 0);
