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
const fs = require('fs');
const path = require('path');

const { scratchBrain, reapScratchBrain } = require('./scratch-brain');
const { spawnCollect } = require('./_child');

// Points VANT_BRAIN at a throwaway brain (created, not just named) and arms the
// exit reap. Nothing here may ever write the operator's brain.
const SCRATCH = scratchBrain('br-resolver-' + Date.now().toString(36));
// A second throwaway: the tree a legacy MODEL_PATH escape points at. Never a
// real brain — the horcrux pins below make a child WRITE an anchor ledger.
const OTHER = scratchBrain('br-resolver-alt-' + Date.now().toString(36));
// scratchBrain() points VANT_BRAIN at the brain it just minted; the second
// mint would otherwise leave the suite pinned to OTHER. SCRATCH is the pin.
process.env.VANT_BRAIN = SCRATCH;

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

    // -------------------------------------------------------- horcrux surface
    // `vant horcrux anchor`/`verify` used a private
    // `MODEL_PATH || VANT_BRAIN_PATH || getBrainPath()` list, so under an
    // ambient VANT_BRAIN pin a legacy escape won and the anchor landed in a
    // tree no read ever consults. The pins below drive the REAL bin as a child
    // (cwd = repo root) and grade where the ledger landed, not its stdout.
    const REPO_ROOT = path.resolve(__dirname, '..');
    const HORCRUX_BIN = path.join(REPO_ROOT, 'bin', 'horcrux.js');
    const ledger = (name) => path.join(REPO_ROOT, 'models', 'private', name, '.brain-anchor.jsonl');
    const childEnv = (extra) => {
        const env = Object.assign({}, process.env, extra);
        // Determinism: the escape under test is MODEL_PATH, never a leftover.
        delete env.VANT_BRAIN_PATH;
        delete env.VANT_STORAGE_PATH;
        return env;
    };

    await test('horcrux anchor lands in the PINNED brain when MODEL_PATH disagrees', async () => {
        const out = await spawnCollect(process.execPath, [HORCRUX_BIN, 'anchor', 'resolver pin'], {
            cwd: REPO_ROOT,
            env: childEnv({ VANT_BRAIN: SCRATCH, MODEL_PATH: path.join('models', 'private', OTHER) }),
            timeoutMs: 30000,
            label: 'horcrux anchor'
        });
        assert.ok(fs.existsSync(ledger(SCRATCH)),
            'no anchor ledger in the pinned brain (' + ledger(SCRATCH) + ') — the anchor went elsewhere');
        assert.strictEqual(fs.existsSync(ledger(OTHER)), false,
            'the anchor landed in MODEL_PATH\'s tree (' + ledger(OTHER) + ') while VANT_BRAIN=' + SCRATCH);
        assert.ok(/CONFLICT: MODEL_PATH/.test(out.stderr || ''),
            'the disagreement was not reported on stderr: ' + JSON.stringify((out.stderr || '').slice(0, 300)));
    });

    await test('CONTROL horcrux anchor still honours an UNPINNED legacy escape', async () => {
        const env = childEnv({ MODEL_PATH: path.join('models', 'private', OTHER) });
        delete env.VANT_BRAIN;
        await spawnCollect(process.execPath, [HORCRUX_BIN, 'anchor', 'legacy escape'], {
            cwd: REPO_ROOT,
            env,
            timeoutMs: 30000,
            label: 'horcrux anchor (unpinned)'
        });
        assert.ok(fs.existsSync(ledger(OTHER)),
            'an unpinned MODEL_PATH escape stopped working — old scripts would anchor the pinned brain instead');
    });

    await test('horcrux create resolves its default brain from the pin, not the frozen pointer', () => {
        // bin/horcrux.js create() derives models/public/<brain>/boot/ from this.
        const { resolveBrainName } = require('../lib/brain-path-cli');
        const pointer = require('../lib/brain').getCurrentBrain ? require('../lib/brain').getCurrentBrain() : null;
        assert.notStrictEqual(pointer, SCRATCH,
            'the module-load pointer followed the pin — re-check why bin/horcrux.js create still needs the resolver');
        assert.strictEqual(resolveBrainName(), SCRATCH,
            'create would mint its stone under ' + JSON.stringify(resolveBrainName()) + ' while VANT_BRAIN=' + SCRATCH);
    });

    // ------------------------------------------------------------------ report
    console.log('\n' + passed + ' passed, ' + failed + ' failed');
    console.log('   scratch brain ' + SCRATCH + ' reaped on exit\n');

    reapScratchBrain(SCRATCH);
    reapScratchBrain(OTHER);
    process.exit(failed === 0 ? 0 : 1);
})().catch((e) => {
    console.error('fatal: ' + ((e && e.stack) || e));
    reapScratchBrain(SCRATCH);
    reapScratchBrain(OTHER);
    process.exit(1);
});
