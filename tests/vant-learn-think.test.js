#!/usr/bin/env node
/**
 * Pins for lib/vant.js learn() and think().
 *
 * L1 learn() wrote its brain content and cached it, then threw
 *    E_AUDIT_ACTION_INVALID because audit.log(action, data) was given an
 *    object as the action; learn:saved never fired.
 * L2 think() started islands.autoHydrate() without awaiting it, so the
 *    returned islands were a pending Promise instead of the hydrated list.
 * R1 remember() returned `{ success: true }` after a failed durable
 *    brain.write('memory', ...): the cache held the value, so the caller was
 *    told a save had landed that the next process could not read. It now
 *    answers `{ success: false, persisted: false, persistError }`, and R2 is
 *    the control that the happy path keeps its documented shape.
 */

'use strict';

const assert = require('assert');

const SCRATCH = require('./scratch-brain').scratchBrain('r-vant-lt-' + process.pid);
const vant = require('../lib/vant');
const event = require('../lib/event');
const islands = require('../lib/islands');
const search = require('../lib/search');

let passed = 0;
let failed = 0;

function pin(name, fn) {
    return Promise.resolve()
        .then(fn)
        .then(() => { passed++; console.log('  \u2713 ' + name); })
        .catch((e) => { failed++; console.log('  \u2717 ' + name + ': ' + (e && e.message ? e.message : e)); });
}

async function main() {
    console.log('\nVANT LEARN/THINK PINS (brain ' + SCRATCH + ')\n');

    await pin('L1 learn() resolves and emits learn:saved', async () => {
        const key = 'notes/r-vant-learn-' + process.pid;
        let saved = null;
        const onSaved = (data) => { saved = data; };
        event.on('learn:saved', onSaved);
        try {
            const result = await vant.learn(key, 'round-trip body');
            assert.strictEqual(result.success, true, 'learn() answered ' + JSON.stringify(result));
            assert.ok(saved, 'learn:saved was not emitted');
            assert.strictEqual(saved.key, key, 'learn:saved key mismatch: ' + JSON.stringify(saved));
        } finally {
            event.off('learn:saved', onSaved);
        }
    });

    await pin('L2 think() awaits autoHydrate before returning', async () => {
        const originals = {
            findTriggers: islands.findTriggers,
            autoHydrate: islands.autoHydrate,
            queryBrain: search.queryBrain,
        };
        let hydrateFinished = false;
        islands.findTriggers = () => ['identity'];
        islands.autoHydrate = async () => {
            await new Promise((resolve) => setTimeout(resolve, 40));
            hydrateFinished = true;
            return ['identity'];
        };
        search.queryBrain = async () => ({
            memories: [{ id: 'm1', title: 'memory one', content: 'body', rerankScore: 1 }],
            stats: { estimatedTokens: 5 },
        });
        try {
            const result = await vant.think('pin query', { verbose: true });
            assert.strictEqual(hydrateFinished, true, 'think() returned before autoHydrate finished');
            assert.deepStrictEqual(result.islands, ['identity'], 'think() lost the hydrated island names');
        } finally {
            islands.findTriggers = originals.findTriggers;
            islands.autoHydrate = originals.autoHydrate;
            search.queryBrain = originals.queryBrain;
        }
    });

    await pin('R1: a failed durable write is not reported as a save', async () => {
        const brain = require('../lib/brain');
        const origWrite = brain.write;
        brain.write = async () => { throw new Error('disk full (pin)'); };
        try {
            const out = await vant.remember('pin-remember-fail', 'value', { ttl: 60000 });
            assert.notStrictEqual(out.success, true,
                'remember() told the caller the write succeeded after brain.write threw: ' + JSON.stringify(out));
            assert.strictEqual(out.persisted, false, 'a failed write must report persisted:false');
            assert.ok(/disk full/.test(String(out.persistError || '')),
                'the refusal must name the failure; saw ' + JSON.stringify(out.persistError));
        } finally {
            brain.write = origWrite;
        }
    });

    await pin('R2: control — a landed write keeps the documented shape', async () => {
        const out = await vant.remember('pin-remember-ok', 'value', { ttl: 60000 });
        assert.strictEqual(out.success, true, 'the happy path must still succeed');
        assert.strictEqual(Object.prototype.hasOwnProperty.call(out, 'persisted'), false,
            'the happy path must not grow a persisted field (the lib/memory.js precedent)');
        const recalled = await vant.remember('pin-remember-ok');
        assert.strictEqual(recalled, 'value', 'a landed write must still recall');
    });

    console.log('\n' + passed + ' passed, ' + failed + ' failed\n');
    if (failed) process.exitCode = 1;
}

main().catch((e) => {
    console.error('harness error: ' + (e && e.stack || e));
    process.exitCode = 1;
});
