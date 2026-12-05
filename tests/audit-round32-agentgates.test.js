#!/usr/bin/env node
/**
 * Audit round 32 pins - the last three static sandbox verdicts in the agent
 * and recursion paths.
 *
 * Two were decisions, one was an accident:
 *
 *   R32-A1  agents.spawn() on an untouched install REFUSES with
 *           CAPABILITY_NOT_ALLOWED **and** a way forward. This is a POSTURE
 *           (canSpawn is deny-by-default by design; a crew is a privilege),
 *           so the pin is the honest refusal, not a fail-open.
 *   R32-A2  an explicitly configured deny still refuses, typed, with no roster
 *           row written.
 *   R32-A3  CONTROL: an enabled sandbox spawns and kills.
 *   R32-R1  recursion.checkAsync() on an untouched install ALLOWS. Pre-fix it
 *           read the static canRecurse (false on the stub) and denied EVERY
 *           operation while the sync check() allowed — against the module's
 *           own "recursion is safe with guard" contract.
 *   R32-R2  an explicitly configured canRecurse:false still refuses.
 *   R32-R3  CONTROL: an enabled sandbox allows the async chain.
 *   R32-D1  the agents read gate still refuses an explicit canRead:false typed
 *           (now through the shared gate, same verdict).
 */

'use strict';

const assert = require('assert');

const { scratchBrain } = require('./scratch-brain');
scratchBrain('r32gates-' + Date.now().toString(36));

const sandbox = require('../lib/sandbox');
const sb = sandbox.defaultSandbox;
const agents = require('../lib/agents');
const internal = require('../lib/agents/internal');
const recursion = require('../lib/recursion');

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

(async () => {
    // ---- stock install ---------------------------------------------------
    await check('R32-A1 stock spawn refuses typed, and names the way forward', () => {
        assert.strictEqual(sb._explicitlyConfigured, false,
            'setup: the default sandbox must be untouched for the stock arms');
        const r = agents.spawn({ name: 'r32-stock' });
        assert.ok(r && r.error, 'stock spawn did not refuse: ' + JSON.stringify(r));
        assert.strictEqual(r.code, 'CAPABILITY_NOT_ALLOWED',
            'refused with ' + JSON.stringify(r.code) + ' and no typed code');
        assert.ok(/canSpawn/.test(r.error), 'the refusal does not name canSpawn: ' + r.error);
        assert.ok(/org grant|setCapabilities/.test(r.error),
            'the refusal names no way to enable it: ' + r.error);
        assert.strictEqual(internal._agents.size, 0, 'a refused spawn still rostered an agent');
    });

    await check('R32-R1 stock checkAsync ALLOWS (recursion is safe with the guard)', async () => {
        const r = await recursion.checkAsync('r32-stock-op');
        assert.strictEqual(r.allowed, true,
            'a stock install denied every async recursion check: ' + JSON.stringify(r));
        assert.strictEqual(r.error, undefined, 'allowed with an error: ' + JSON.stringify(r));
    });

    await check('R32-D1 stock agent read is allowed', () => {
        internal._checkRead({ userId: 'r32-pin' }, '_agents:list');
    });

    // ---- explicit deny: spawn + recursion --------------------------------
    // Read stays ON: spawn loads config, and a read-deny would (correctly)
    // refuse that first, which would grade the wrong gate. The read-denial arm
    // is its own section below.
    sb.setCapabilities({ canRead: true, canWrite: true, canSpawn: false, canRecurse: false });

    await check('R32-A2 an explicit deny refuses spawn typed, no side effect', () => {
        const before = internal._agents.size;
        const r = agents.spawn({ name: 'r32-denied' });
        assert.ok(r && r.error, 'explicit canSpawn:false still allowed spawn: ' + JSON.stringify(r));
        assert.strictEqual(r.code, 'CAPABILITY_NOT_ALLOWED',
            'refused with ' + JSON.stringify(r.code));
        assert.strictEqual(internal._agents.size, before,
            'a denied spawn wrote a roster row');
    });

    await check('R32-R2 an explicit deny still refuses the async chain', async () => {
        const r = await recursion.checkAsync('r32-denied-op');
        assert.strictEqual(r.allowed, false, 'explicit canRecurse:false allowed: ' + JSON.stringify(r));
        assert.ok(/canRecurse/.test(String(r.error)),
            'the refusal does not name canRecurse: ' + JSON.stringify(r));
    });

    await check('R32-D2 an explicit canRead:false refuses an agent read typed', () => {
        sb.setCapabilities({ canRead: false });
        let threw = null;
        try { internal._checkRead({ userId: 'r32-pin' }, '_agents:list'); } catch (e) { threw = e; }
        assert.ok(threw, 'explicit canRead:false allowed an agents read');
        assert.strictEqual(threw.code, 'CAPABILITY_NOT_ALLOWED',
            'refused with ' + JSON.stringify(threw.code));
    });

    // ---- enabled control -------------------------------------------------
    sb.setCapabilities({ canRead: true, canWrite: true, canSpawn: true, canRecurse: true });

    await check('R32-A3 CONTROL: an enabled sandbox spawns and kills', async () => {
        const r = agents.spawn({ name: 'r32-allowed', role: 'Tester' });
        assert.ok(r && r.id, 'enabled spawn failed: ' + JSON.stringify(r).slice(0, 200));
        try {
            const k = await agents.kill(r.id);
            assert.ok(!(k && k.error), 'kill failed: ' + JSON.stringify(k));
        } finally {
            if (internal._agents.has(r.id)) internal._agents.delete(r.id);
        }
    });

    await check('R32-R3 CONTROL: an enabled sandbox allows the async chain', async () => {
        const r = await recursion.checkAsync('r32-enabled-op');
        assert.strictEqual(r.allowed, true, 'enabled recursion denied: ' + JSON.stringify(r));
    });

    console.log('\n' + passed + ' passed, ' + failed + ' failed');
    if (failed) {
        console.log('\nFailures:');
        for (const f of failures) console.log('  - ' + f);
    }
    process.exit(failed ? 1 : 0);
})();
