#!/usr/bin/env node
/**
 * Audit round 30 pins - act() serializes with a serializer, not the lease.
 *
 *   R30-A1  two concurrent act() bodies never overlap. Pre-fix they did
 *           (A:enter -> B:enter -> A:exit -> B:exit): the lease is keyed on
 *           the agent identity, so the second call merely refreshed it.
 *   R30-A2  a throwing body does not poison the queue - the next act() runs.
 *   R30-A3  the LEASE still answers authorization: while a DIFFERENT agent
 *           holds it, act() answers LOCKED (and works again once released).
 *   R30-A4  CONTROL: a single act() call's verdict and value are unchanged.
 */

'use strict';

const assert = require('assert');

const { scratchBrain } = require('./scratch-brain');
scratchBrain('r30vant-' + Date.now().toString(36));

const vant = require('../lib/vant');
const brainLock = require('../lib/brain-lock');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function main() {
    const results = [];

    // ---- R30-A1: no overlap ----------------------------------------------
    const events = [];
    const body = (name) => async () => {
        events.push(name + ':enter');
        await sleep(60);
        events.push(name + ':exit');
        return name;
    };
    const [a, b] = await Promise.all([
        vant.act(body('A')),
        vant.act(body('B'))
    ]);
    assert.strictEqual(a.success, true, 'A1: act A did not succeed: ' + JSON.stringify(a));
    assert.strictEqual(b.success, true, 'A1: act B did not succeed: ' + JSON.stringify(b));
    const shape = events.join(',');
    const nested =
        shape === 'A:enter,A:exit,B:enter,B:exit' ||
        shape === 'B:enter,B:exit,A:enter,A:exit';
    assert.ok(nested, 'A1: act() bodies overlapped: ' + shape);
    results.push('R30-A1 ok (strict nesting: ' + shape + ')');

    // ---- R30-A2: a throwing body releases the serializer ------------------
    const boom = await vant.act(() => { throw new Error('r30-boom'); });
    assert.strictEqual(boom.code, 'ERROR', 'A2: a throwing op was not reported: ' + JSON.stringify(boom));
    const after = await vant.act(async () => 'after-boom');
    assert.strictEqual(after.success, true, 'A2: the serializer was poisoned: ' + JSON.stringify(after));
    assert.strictEqual(after.result, 'after-boom', 'A2: the next body did not run');
    results.push('R30-A2 ok (a throw is a receipt, not a queue leak)');

    // ---- R30-A3: the lease is still authorization -------------------------
    const PEER = 'r30-peer-' + Date.now().toString(36);
    const peerToken = await brainLock.acquireBrainLock(PEER, 30000);
    assert.ok(peerToken, 'A3 setup: the peer could not take the lease');
    let whileHeld;
    try {
        whileHeld = await vant.act(async () => 'should-not-run');
    } finally {
        await brainLock.releaseBrainLock(PEER, peerToken);
    }
    assert.strictEqual(whileHeld.code, 'LOCKED',
        'A3: act() ignored another agent\'s lease: ' + JSON.stringify(whileHeld));
    const freed = await vant.act(async () => 'free');
    assert.strictEqual(freed.success, true, 'A3: act() stayed locked after release: ' + JSON.stringify(freed));
    results.push('R30-A3 ok (LOCKED while a peer holds the lease, free after release)');

    // ---- R30-A4: CONTROL --------------------------------------------------
    const one = await vant.act(async () => ({ answer: 42 }));
    assert.strictEqual(one.success, true, 'A4: single act failed: ' + JSON.stringify(one));
    assert.deepStrictEqual(one.result, { answer: 42 }, 'A4: the result shape changed: ' + JSON.stringify(one.result));
    assert.ok(Number.isFinite(one.duration), 'A4: duration is not a number: ' + JSON.stringify(one));
    assert.ok(Object.prototype.hasOwnProperty.call(one, 'success') &&
        Object.prototype.hasOwnProperty.call(one, 'result'),
        'A4: the public verdict keys changed: ' + Object.keys(one).join(','));
    results.push('R30-A4 ok (single-call verdict unchanged)');

    for (const line of results) console.log(line);
    console.log(`\n${results.length}/4 round-30 act pins passed`);
}

main().catch((e) => {
    console.error('R30-VANT FAIL:', e && e.message);
    process.exitCode = 1;
});
