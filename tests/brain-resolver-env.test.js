#!/usr/bin/env node
'use strict';

/**
 * BRAIN-RESOLVER ENV PINS (the split-brain class, finished where it is reachable).
 *
 * Two different "current brain" answers exist in this tree:
 *
 *   - the RESOLVER: `state-store.currentBrain()` / `brain.getBrainPath()` —
 *     VANT_BRAIN > models/state.json > default, read PER CALL, which is the
 *     order every child process a caller spawns inherits;
 *   - the POINTER: `brain.currentBrain()` / `brain.getCurrentBrain()` — frozen
 *     when brain.js loads, so a process pinned with `VANT_BRAIN=scratch` still
 *     answers with the operator's default brain.
 *
 * Using the pointer for a name that becomes a path, a lock file, an attribution
 * or a protocol answer is the split-brain bug. Each pin below drives a surface
 * that can run pinned and asserts it names THIS brain; the pre-fix tree reports
 * the default on every one of them.
 *
 * Two controls are labelled: they pass on both trees and exist so a reader can
 * tell the resolver's env-awareness (already correct) from the surfaces that
 * were not using it.
 *
 * Run: node tests/brain-resolver-env.test.js
 */

const assert = require('assert');
const path = require('path');

const { scratchBrain, reapScratchBrain } = require('./scratch-brain');

// Points VANT_BRAIN at a throwaway brain (created, not just named) and arms the
// exit reap. Nothing here may ever write the operator's brain.
const SCRATCH = scratchBrain('br-resolver-' + Date.now().toString(36));

let passed = 0;
let failed = 0;

async function test(name, fn) {
    try {
        await fn();
        passed++;
        console.log('  \u2713 ' + name);
    } catch (e) {
        failed++;
        console.log('  \u2717 ' + name + ' \u2014 ' + ((e && e.message) || e));
    }
}

function defaultBrainName() {
    // The pointer's answer: what the default (unpinned) brain is named.
    try {
        const b = require('../lib/brain');
        return b.getCurrentBrain ? b.getCurrentBrain() : null;
    } catch (e) {
        return null;
    }
}

(async () => {
    console.log('\n\u2593 BRAIN RESOLVER ENV PINS (VANT_BRAIN=' + SCRATCH + ')\n');

    const DEFAULT_NAME = defaultBrainName();
    assert.ok(DEFAULT_NAME, 'the default brain must have a name for the pins to mean anything');
    assert.notStrictEqual(DEFAULT_NAME, SCRATCH, 'the scratch brain must differ from the default');

    // ---------------------------------------------------------------- controls
    await test('CONTROL resolver: brain.getBrainPath() follows the pin (passes pre-fix too)', () => {
        const p = require('../lib/brain').getBrainPath();
        assert.strictEqual(path.basename(path.resolve(p)), SCRATCH,
            'getBrainPath() resolved ' + p + ', not the pinned brain');
    });

    await test('CONTROL resolver: state-store.currentBrain() follows the pin (passes pre-fix too)', () => {
        assert.strictEqual(require('../lib/state-store').currentBrain(), SCRATCH);
    });

    // ------------------------------------------------------------ moved surfaces
    await test('MCP brain_current reports the pinned brain, not the pointer', async () => {
        const mcp = require('../lib/mcp');
        const out = await mcp.execute('brain_current', {});
        assert.strictEqual(out && out.current, SCRATCH,
            'brain_current answered ' + JSON.stringify(out && out.current) +
            ' (default=' + DEFAULT_NAME + ') for a process pinned to ' + SCRATCH);
    });

    await test('MCP vant_get_memory labels its answer with the pinned brain', async () => {
        const carriers = require('../lib/carriers');
        // The plate store lives under the ACTIVE brain root, so this also proves
        // getBrainPath() and the label agree on which brain was read.
        carriers.plateDefine({
            id: 'br-resolver-probe',
            carries: 'full-object',
            frame: { prefix: 'BRP:' }
        });
        const mcp = require('../lib/mcp');
        const out = await mcp.execute('vant_get_memory', {
            category: 'state',
            filename: 'carrier-plates.json'
        });
        assert.ok(out && !out.error, 'vant_get_memory refused: ' + JSON.stringify(out));
        assert.strictEqual(out.brain, SCRATCH,
            'the read reported brain ' + JSON.stringify(out.brain) + ' while VANT_BRAIN=' + SCRATCH);
    });

    await test('carrier plate definition attributes the pinned brain', () => {
        const carriers = require('../lib/carriers');
        const plate = carriers.plateDefine({
            id: 'br-resolver-attrib',
            carries: 'full-object',
            frame: { prefix: 'BRA:' }
        });
        assert.strictEqual(plate.definedBy, SCRATCH,
            'definedBy was ' + JSON.stringify(plate.definedBy) + ', the operator default');
    });

    await test('brain-lock names its lock file after the pinned brain', () => {
        const lock = require('../lib/brain-lock');
        const state = lock.getBrainLock(null);
        assert.strictEqual(state.lockFile, '.lock-' + SCRATCH + '.json',
            'lock file is ' + JSON.stringify(state.lockFile) + ' — two processes on different brains ' +
            'would contend for that one file');
    });

    await test('backup scheduler targets the pinned brain', () => {
        const backup = require('../lib/backup');
        const scheduler = backup.getInstance({ quiet: true });
        const name = typeof scheduler._currentBrainName === 'function'
            ? scheduler._currentBrainName()
            : null;
        assert.strictEqual(name, SCRATCH,
            'the backup scheduler named ' + JSON.stringify(name) + ' while VANT_BRAIN=' + SCRATCH);
    }, );

    // ------------------------------------------------------------------ report
    console.log('\n' + passed + ' passed, ' + failed + ' failed');
    console.log('   scratch brain ' + SCRATCH + ' reaped on exit\n');

    reapScratchBrain(SCRATCH);
    process.exit(failed === 0 ? 0 : 1);
})().catch((e) => {
    console.error('fatal: ' + ((e && e.stack) || e));
    reapScratchBrain(SCRATCH);
    process.exit(1);
});
