#!/usr/bin/env node
/**
 * Audit round 40 pins — a reaped scratch brain must not stay on the stack.
 *
 * The suite helper removed the throwaway DIRECTORY but left its name in
 * models/state.json's stack. Every later stack walk then reported a phantom
 * brain: getStack() listed reaped names, boot.getStackBootConfigs() answered
 * {error:'Brain not found'} rows, and stack suites picked the dead name as the
 * "first" brain (tests/search-answer-truth was red for exactly that). The
 * reaper now prunes the entry it caused, through lib/brain's own removeBrain()
 * — and only for a name it minted (or a dir carrying the .vant-scratch
 * marker), never a brain it did not create.
 *
 *   R40-S1  mint → push → reap: the stack no longer lists it — DISCRIMINATING
 *   R40-S2  SAFETY: a brain the helper never minted is not pruned even when its
 *           directory is reaped — DISCRIMINATING
 *   R40-S3  reaping twice is a no-op (no stack change, no error) — CONTROL
 *   R40-S4  CONTROL: a minted scratch keeps its entry until it is reaped
 */

'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const stamp = Date.now().toString(36);
const { scratchBrain, reapScratchBrain } = require('./scratch-brain');
const brain = require('../lib/brain');

let passed = 0, failed = 0;
const failures = [];

function check(name, fn) {
    try {
        fn();
        passed++;
        console.log('  \u2713 ' + name);
    } catch (e) {
        failed++;
        failures.push(name + ': ' + (e && e.message ? e.message : e));
        console.log('  \u2717 ' + name + ': ' + (e && e.message ? e.message.split('\n')[0] : e));
    }
}

function dir(side, name) { return path.join(ROOT, 'models', side, name); }
function mintManual(name, marker) {
    const d = dir('private', name);
    fs.mkdirSync(d, { recursive: true });
    if (marker) fs.writeFileSync(path.join(d, '.vant-scratch'), 'round-40 pin\n');
    fs.writeFileSync(path.join(d, '.guests.json'), '{}');
}
function forceOffStack(name) {
    // Test hygiene only: the pre-fix run leaks the entry (that is the defect),
    // so clean it through the module's own API before/after the arms — in a
    // child that can AWAIT the flush, since this process may exit mid-save.
    try { if (brain.getStack().includes(name)) brain.removeBrain(name); } catch (e) { /* best effort */ }
    try {
        const script = [
            'const brain = require(' + JSON.stringify(path.join(ROOT, 'lib', 'brain')) + ');',
            'if (brain.getStack().includes(' + JSON.stringify(name) + ')) brain.removeBrain(' + JSON.stringify(name) + ');',
            'Promise.resolve(brain.flushStateSave && brain.flushStateSave()).then(() => process.exit(0)).catch(() => process.exit(0));'
        ].join('\n');
        const env = Object.assign({}, process.env);
        delete env.VANT_BRAIN;
        require('child_process').spawnSync(process.execPath, ['-e', script], {
            cwd: ROOT, env, encoding: 'utf8', timeout: 20000, killSignal: 'SIGKILL'
        });
    } catch (e) { /* best effort */ }
}
function onStack(name) { return brain.getStack().includes(name); }
// The disk answer (what every later suite's process will see), read fresh.
function onDiskStack() {
    const script = 'const b = require(' + JSON.stringify(path.join(ROOT, 'lib', 'brain')) +
        '); process.stdout.write(JSON.stringify(b.getStack()));';
    const env = Object.assign({}, process.env);
    delete env.VANT_BRAIN;
    const r = require('child_process').spawnSync(process.execPath, ['-e', script], {
        cwd: ROOT, env, encoding: 'utf8', timeout: 20000, killSignal: 'SIGKILL'
    });
    try { return JSON.parse(String(r.stdout || '').trim()); } catch (e) { return null; }
}

const MINTED = 'r40-stack-' + stamp;
const KEEPER = 'r40-keeper-' + stamp;

try {
    forceOffStack(MINTED);
    forceOffStack(KEEPER);

    check('R40-S4 CONTROL: a minted scratch keeps its stack entry until reaped', () => {
        scratchBrain(MINTED);
        brain.pushBrain(MINTED);
        assert.ok(onStack(MINTED), 'the fixture never landed on the stack');
    });

    check('R40-S1 mint -> push -> reap removes the stack entry', () => {
        assert.ok(onStack(MINTED), 'precondition: the scratch is not on the stack');
        const removed = reapScratchBrain(MINTED);
        assert.ok(removed.includes('private/' + MINTED),
            'the reap did not report its own directory: ' + JSON.stringify(removed));
        assert.ok(!fs.existsSync(dir('private', MINTED)), 'the directory survived the reap');
        assert.ok(!onStack(MINTED),
            'a reaped scratch brain stayed on the stack: ' + JSON.stringify(brain.getStack()));
        const disk = onDiskStack();
        assert.ok(Array.isArray(disk), 'the disk stack could not be read: ' + JSON.stringify(disk));
        assert.ok(!disk.includes(MINTED),
            'the prune did not reach models/state.json (the next suite still sees it): ' +
            JSON.stringify(disk));
    });

    check('R40-S3 reaping twice is a no-op', () => {
        const again = reapScratchBrain(MINTED);
        assert.deepStrictEqual(again, [], 'the second reap removed something: ' + JSON.stringify(again));
        assert.ok(!onStack(MINTED), 'the second reap re-added the entry');
    });

    check('R40-S2 SAFETY: a brain the helper never minted is not pruned', () => {
        // No scratchBrain(), no marker: a brain-shaped directory this helper
        // has no claim on, pushed onto the stack the way a real install would.
        mintManual(KEEPER, false);
        brain.pushBrain(KEEPER);
        assert.ok(onStack(KEEPER), 'precondition: the keeper is not on the stack');
        reapScratchBrain(KEEPER);
        assert.ok(onStack(KEEPER),
            'the reaper removed a brain it never minted from the stack: ' +
            JSON.stringify(brain.getStack()));
    });
} finally {
    forceOffStack(MINTED);
    forceOffStack(KEEPER);
    try { fs.rmSync(dir('private', KEEPER), { recursive: true, force: true }); } catch (e) { /* gone */ }
    try { reapScratchBrain(MINTED); } catch (e) { /* gone */ }
}

console.log('\n' + passed + ' passed, ' + failed + ' failed');
if (failed) {
    console.log('\nFailures:');
    for (const f of failures) console.log('  - ' + f);
}
process.exit(failed ? 1 : 0);
