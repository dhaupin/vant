#!/usr/bin/env node
/**
 * Webhook bulkhead wiring pins (0.8.6).
 *
 * docs/operations/bulkheads.md said "not wired yet" for every surface. The
 * `webhooks` surface is wired now: both outbound senders run through
 * lib/bulkhead.js, so a saturated surface refuses with a typed shed before any
 * socket is opened.
 *
 *   W1  a saturated webhooks surface sheds send() typed (E_SHED, retryable, 429)
 *   W2  the shed names the surface, the cap and the depth
 *   W3  sendWebhook reports the same shed as a typed result, not a delivery lie
 *   W4  after the queue drains the surface serves again (no leaked slot)
 *
 * W1 fails if lib/webhooks.js calls network.fetch directly: the saturated call
 * would then reach the network and answer a network error, not E_SHED.
 *
 * Run: node tests/bulkhead-wiring.test.js
 */

'use strict';

// A direct `node tests/bulkhead-wiring.test.js` must behave like the sweep. The runner
// mints a scratch brain and sets VANT_GATE_STRICT=0 for every child; a bare
// run got neither, so the shed fixture configures a sandbox without every capability, which strict denies first
// and the default-deny gate refused before a pin could grade anything.
// Requiring this helper pins the brain AND the posture in one line.
const SCRATCH_BRAIN = require('./scratch-brain').scratchBrain('ag-bulkhead-wiring-' + process.pid);

const bulkheads = require('../lib/bulkhead');
const webhooks = require('../lib/webhooks');

let pass = 0;
let fail = 0;

function test(name, fn) {
    return Promise.resolve()
        .then(fn)
        .then((result) => {
            if (result === true) { pass++; console.log('  \u2713 ' + name); return; }
            fail++; console.log('  \u2717 ' + name + ' :: ' + (result || 'failed'));
        })
        .catch((e) => { fail++; console.log('  \u2717 ' + name + ' :: ' + (e && e.message || e)); });
}

function saturate() {
    const spec = bulkheads.SURFACES.webhooks;
    const blockers = [];
    for (let i = 0; i < spec.concurrency + spec.queue; i++) {
        blockers.push(bulkheads.run('webhooks', () => new Promise((resolve) => setTimeout(resolve, 250))));
    }
    return blockers;
}

async function shedOf(fn) {
    try {
        await fn();
        return null;
    } catch (e) {
        return e;
    }
}

async function main() {
    console.log('\n\ud83e\uddf1 WEBHOOK BULKHEAD WIRING PINS\n');

    await test('W1 a saturated webhooks surface sheds send() typed', async () => {
        const blockers = saturate();
        const e = await shedOf(() => webhooks.send('https://example.invalid/w1', { ping: 1 }));
        await Promise.all(blockers);
        if (!e) return 'send() answered instead of shedding';
        return e.code === bulkheads.SHED_CODE || 'code=' + e.code;
    });

    await test('W2 the shed names the surface, the cap and the depth', async () => {
        const blockers = saturate();
        const e = await shedOf(() => webhooks.send('https://example.invalid/w2', { ping: 1 }));
        await Promise.all(blockers);
        if (!e) return 'no shed';
        const d = e.details || {};
        return (d.surface === 'webhooks' && d.queueCap === bulkheads.SURFACES.webhooks.queue && d.depth === d.queueCap)
            || JSON.stringify({ surface: d.surface, queueCap: d.queueCap, depth: d.depth });
    });

    await test('W3 sendWebhook reports the shed as a typed result', async () => {
        const blockers = saturate();
        const result = await webhooks.sendWebhook('https://example.invalid/w3', 'POST', {}, { ping: 1 });
        await Promise.all(blockers);
        return (result && result.ok === false && result.code === bulkheads.SHED_CODE)
            || JSON.stringify(result);
    });

    await test('W4 after the queue drains the surface serves again', async () => {
        const before = bulkheads.counts().webhooks;
        const e = await shedOf(() => webhooks.send('http://127.0.0.1:9/w4', { ping: 1 }));
        const after = bulkheads.counts().webhooks;
        if (e && e.code === bulkheads.SHED_CODE) return 'still shedding after drain';
        if (after.running !== 0) return 'running=' + after.running;
        return after.admitted > before.admitted || 'admitted did not move';
    });

    console.log('\n--- RESULTS ---');
    console.log('  Passed:  ' + pass);
    console.log('  Failed:  ' + fail);
    process.exit(fail > 0 ? 1 : 0);
}

main();
