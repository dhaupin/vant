#!/usr/bin/env node
/**
 * Audit round 33 pins - the memory STACK walk was a fiction.
 *
 * `findStack()` pushed each brain name (a no-op for a name already stacked) and
 * then tested `Array.isArray()` on `memory.find()`'s PROMISE, so it could never
 * return a hit; `getStackStats()` summed `s.neurons`, a key getStats() does not
 * return, so its total was always 0 and every row was the current brain's
 * numbers. Both swallowed per-brain failures.
 *
 *   R33-M1  a remembered fact IS found by findStack, tagged with its brain
 *   R33-M2  getStackStats counts the real semantic rows (not 0), and a
 *           multi-brain stack marks its process-wide rows shared:true
 *   R33-M3  a brain whose load fails is REPORTED (findStack().errors), not
 *           silently answered as empty
 *   R33-M4  CONTROL: findStack agrees with memory.find for the active brain
 */

'use strict';

const path = require('path');
const fs = require('fs');

const ROOT = path.resolve(__dirname, '..');
require('./scratch-brain').scratchBrain('r33mem' + Date.now().toString(36));
const OTHER = 'r33other-' + Date.now().toString(36);

let passed = 0, failed = 0;
const failures = [];

async function check(name, fn) {
    try {
        await fn();
        passed++;
        console.log('  \u2713 ' + name);
    } catch (e) {
        failed++;
        failures.push(name + ': ' + (e && e.message ? e.message : e));
        console.log('  \u2717 ' + name + ': ' + (e && e.message ? e.message.split('\n')[0] : e));
    }
}

function assert(cond, msg) { if (!cond) throw new Error(msg); }

(async () => {
    const memory = require('../lib/memory');
    const brain = require('../lib/brain');

    const MARK = 'r33 memory marker ' + Date.now().toString(36);
    // The brain this process reads and writes (a pinned process is not
    // necessarily brain.currentBrain()). Memory._getBrainName() is the same
    // resolver _load/_save use.
    const active = memory.memory._getBrainName() || brain.currentBrain() || 'default';

    // A second, real (empty) brain so the stack has two members.
    const otherDir = path.join(ROOT, 'models', 'private', OTHER);
    fs.mkdirSync(otherDir, { recursive: true });
    fs.writeFileSync(path.join(otherDir, '.vant-scratch'), 'round-33 pin\n');
    process.once('exit', () => {
        const { reapScratchBrain } = require('./scratch-brain');
        try { reapScratchBrain(OTHER); } catch (e) { /* reaped */ }
    });

    try {
        await memory.remember('fact', { text: MARK });

        await check('R33-M1 a remembered fact is found by findStack (per brain)', async () => {
            const hits = await memory.findStack(MARK);
            assert(Array.isArray(hits), 'findStack did not answer an array: ' + typeof hits);
            assert(hits.length >= 1,
                'findStack found nothing (pre-fix: Array.isArray(Promise) was never true)');
            assert(hits.some(h => JSON.stringify(h.data).includes(MARK)),
                'the hit does not carry the remembered text: ' + JSON.stringify(hits).slice(0, 200));
            assert(hits.some(h => h.brain === active),
                'the hit is not attributed to the active brain (' + active + '): ' +
                JSON.stringify(hits.map(h => h.brain)));
            assert(Array.isArray(hits.errors) && hits.errors.length === 0,
                'a clean stack reported errors: ' + JSON.stringify(hits.errors));
        });

        await check('R33-M2 getStackStats counts real rows and marks shared rows', async () => {
            const real = memory.getStats().semantic.total;
            const stats = memory.getStackStats();
            assert(stats.source === 'stack', 'source is not stack: ' + JSON.stringify(stats.source));
            assert(stats.brains.includes(active),
                'the walked stack omits the active brain (' + active + '): ' + JSON.stringify(stats.brains));
            assert(stats.totalNeurons >= 1,
                'totalNeurons is ' + stats.totalNeurons + ' with at least one remembered fact');
            assert(stats.totalNeurons === real,
                'totalNeurons (' + stats.totalNeurons + ') is not the real semantic count (' + real + ')');
            // The semantic store is one process-wide instance: a multi-brain
            // walk says so; a single-brain walk stays a plain row.
            const multi = stats.brains.length > 1;
            for (const name of stats.brains) {
                const row = stats.byBrain[name];
                assert(row, 'no row for ' + name);
                assert(row.loadError === null || row.loadError === undefined,
                    'row ' + name + ' carries an unexpected load error: ' + JSON.stringify(row.loadError));
                if (multi) {
                    assert(row.shared === true && typeof row.note === 'string' && /process-wide/.test(row.note),
                        'row ' + name + ' does not name the process-wide caveat: ' + JSON.stringify(row));
                } else {
                    assert(!row.shared, 'a single-brain row was labelled shared');
                }
            }
        });

        await check('R33-M3 a brain whose load fails is reported, not silently empty', async () => {
            brain.pushBrain(OTHER);
            const original = brain.load;
            brain.load = async (name, opts) => {
                if (opts && opts.brain === OTHER) {
                    const err = new Error('r33 synthetic load failure');
                    err.code = 'E_R33_LOAD';
                    throw err;
                }
                return original(name, opts);
            };
            try {
                const hits = await memory.findStack(MARK);
                assert(Array.isArray(hits.errors), 'findStack carries no errors surface');
                const reported = hits.errors.find(e => e.brain === OTHER);
                assert(reported, 'the failing brain was silently skipped: ' + JSON.stringify(hits.errors));
                assert(/synthetic load failure/.test(reported.error),
                    'the report does not carry the failure: ' + JSON.stringify(reported));
                assert(reported.code === 'E_R33_LOAD',
                    'the report lost the failure code: ' + JSON.stringify(reported));
                assert(hits.some(h => h.brain === active),
                    'the healthy brain stopped contributing when a sibling failed');
            } finally {
                brain.load = original;
                brain.removeBrain(OTHER);
            }
        });

        await check('R33-M4 CONTROL: findStack agrees with memory.find for the active brain', async () => {
            const direct = await memory.find(MARK);
            const stacked = await memory.findStack(MARK);
            const mine = stacked.filter(h => h.brain === active);
            assert(mine.length === direct.length,
                'findStack saw ' + mine.length + ' hit(s) for the active brain, memory.find saw ' + direct.length);
            const directText = direct.map(d => JSON.stringify(d.data)).sort().join('|');
            const stackText = mine.map(d => JSON.stringify(d.data)).sort().join('|');
            assert(directText === stackText,
                'the stacked hits differ from the direct hits:\n' + directText + '\n' + stackText);
        });
    } finally {
        try { brain.removeBrain(OTHER); } catch (e) { /* not stacked */ }
    }

    console.log('\n' + passed + ' passed, ' + failed + ' failed');
    if (failed) {
        console.log('\nFailures:');
        for (const f of failures) console.log('  - ' + f);
    }
    process.exit(failed ? 1 : 0);
})();
