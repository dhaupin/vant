#!/usr/bin/env node
/**
 * Security pins for the Synmergia leisure seam (T1175-VANT-PJAWY).
 *
 * S1  seedWants refuses a non-array with a typed error instead of iterating
 *     characters or throwing a raw TypeError;
 * S2  pursueOne refuses worlds missing observe/act/nodes, survives an observe
 *     failure, and accepts null options;
 * S3  a world act that cannot be marked pursued is not reported as a completed
 *     want, while a recorded want records its receipt;
 * S4  a world whose nodes() throws returns a refusal instead of an unhandled
 *     rejection.
 */

'use strict';

const assert = require('assert');

require('./scratch-brain').scratchBrain(
    'pinsyn' + Date.now().toString(36)
);

const play = require('../lib/adapters/synmergia-leisure');
const leisure = require('../lib/leisure');

let passed = 0;
let failed = 0;
const failures = [];

async function test(name, fn) {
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

function fakeWorld(overrides = {}) {
    return Object.assign({
        observe: async () => ({ ok: true, frame: 1 }),
        nodes: async () => [{ id: 'world:item_1', actions: ['use'], disabled: false }],
        act: async () => ({ ok: true }),
    }, overrides);
}

(async () => {
    console.log('\nSynmergia leisure seam security pins (T1175-VANT-PJAWY)\n');

    await test('S1 seedWants refuses non-arrays with a typed error', async () => {
        for (const bad of ['not-a-list', null, 42, {}]) {
            let err = null;
            try { play.seedWants(bad); } catch (e) { err = e; }
            assert(err, 'seedWants accepted ' + JSON.stringify(bad));
            assert.strictEqual(err.code, 'VAF_INPUT_INVALID', 'wrong code: ' + err.code);
        }
        const n = play.seedWants(['  ', 42, null, 'greet someone']);
        assert.ok(n >= 1, 'valid want was not recorded');
    });

    await test('S2 pursueOne refuses incomplete worlds and bad options safely', async () => {
        const noWorld = await play.pursueOne(null);
        assert.strictEqual(noWorld.ok, false);
        const noNodes = await play.pursueOne({ observe() {}, act() {} });
        assert.strictEqual(noNodes.ok, false);
        assert.match(noNodes.reason, /nodes/);
        const failedObserve = await play.pursueOne(fakeWorld({
            observe: async () => { throw new Error('door down'); }
        }), null);
        assert.strictEqual(failedObserve.ok, false);
        assert.match(failedObserve.reason, /door down/);
        const deniedObserve = await play.pursueOne(fakeWorld({
            observe: async () => ({ ok: false, reason: 'no access' })
        }), null);
        assert.strictEqual(deniedObserve.ok, false);
        assert.match(deniedObserve.reason, /no access/);
    });

    await test('S3 a want not on the ledger is not reported as a completed pursuit', async () => {
        play.seedWants(['greet someone']);
        const badWant = await play.pursueOne(fakeWorld(), { want: 'a want that was never recorded' });
        assert.strictEqual(badWant.ok, false, 'unrecorded want reported success: ' + JSON.stringify(badWant));
        assert.match(badWant.reason, /not marked pursued/);
        assert.ok(badWant.act, 'the act result should stay visible in the refusal');

        const good = await play.pursueOne(fakeWorld(), { want: 'greet someone' });
        assert.strictEqual(good.ok, true, 'recorded want failed: ' + JSON.stringify(good));
        assert.strictEqual(good.want, 'greet someone');
        assert.match(good.learned, /for want: greet someone/);

        const suggested = await play.pursueOne(fakeWorld());
        assert.strictEqual(suggested.ok, true, 'suggested want failed: ' + JSON.stringify(suggested));
        const after = leisure.wantsToDo().find((w) => w.want === 'greet someone');
        assert(after && after.pursuedCount >= 1, 'want was not marked pursued');
    });

    await test('S4 a throwing nodes() returns a refusal, not an unhandled rejection', async () => {
        const out = await play.pursueOne(fakeWorld({
            nodes: async () => { throw new Error('nodes exploded'); }
        }), { want: 'greet someone' });
        assert.strictEqual(out.ok, false);
        assert.ok(/nothing to do here|nodes/.test(out.reason), 'unexpected reason: ' + out.reason);
    });

    console.log('\n' + passed + ' passed, ' + failed + ' failed');
    if (failed) {
        console.log('\nFailures:');
        for (const f of failures) console.log('  - ' + f);
    }
    process.exit(failed ? 1 : 0);
})().catch((e) => {
    console.log('\n\u2717 suite crashed :: ' + (e && e.stack || e));
    process.exit(1);
});
