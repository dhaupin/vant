#!/usr/bin/env node
/**
 * (vant#826) `qos_canProceed` answered a different question than it asked.
 *
 * The tool advertised "Check rate limit" with a `key` and a `limit`, and its
 * handler was:
 *
 *     return { allowed: _qos.canProceed(key, limit) };
 *
 * `_qos` is the MODULE, and the module's `canProceed()` takes no arguments: it
 * answers the protection-layer CONCURRENCY gate (`_activeCount < 3`). So every
 * call - any key, any limit, any process state - answered `{allowed:true}`,
 * and a client gating its work on "the rate limit" was gated on nothing. The
 * `limit` was never read by anything.
 *
 * The fix is not "wire a shared limiter" (there is none to wire: each door owns
 * its own - the MCP door's fixed window, the dashboard edge's rateGate, a QoS
 * instance a caller builds). It is to answer what IS process-wide and to say
 * where the rest lives:
 *
 *     { allowed, key, limit, concurrency: {active, max, allowed},
 *       policy: {maxPerMinute, maxPerHour, windowMs}, note }
 *
 * DISCRIMINATION: T1, T2 and T3 fail against the pre-fix handler (it answered
 * `{allowed:true}` with no concurrency block, no policy and no note). T4 and T5
 * are controls: the schema still declares `key`/`limit`, so a client that
 * passes `limit` (as the old schema advertised) is not refused
 * `E_TOOL_ARGUMENT_UNKNOWN`, and `key` is still required.
 */
'use strict';

const assert = require('assert');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
require('./scratch-brain').scratchBrain('qos-canproceed-' + process.pid);

const mcp = require(path.join(ROOT, 'lib', 'mcp'));
const qos = require(path.join(ROOT, 'lib', 'qos'));

let passed = 0;
let failed = 0;
async function pin(name, fn) {
    try {
        await fn();
        passed++;
        console.log('  \u2713 ' + name);
    } catch (e) {
        failed++;
        console.log('  \u2717 ' + name + ': ' + String((e && e.message) || e).split('\n')[0]);
    }
}

(async () => {
    await pin('T1 the answer carries the REAL concurrency slot, and follows it', async () => {
        const before = await mcp.execute('qos_canProceed', { key: 't1' });
        assert.ok(before.concurrency, 'no concurrency block: ' + JSON.stringify(before));
        assert.strictEqual(before.concurrency.max, qos.MAX_CONCURRENT);
        // A full slot set must flip the verdict - a constant true cannot. Patch
        // the gate rather than counting: the tool's own call takes and releases a
        // slot, so a fill-then-call race is not a fact about the code.
        const orig = qos.canProceed;
        try {
            qos.canProceed = () => false;
            const full = await mcp.execute('qos_canProceed', { key: 't1' });
            assert.strictEqual(full.concurrency.allowed, false, 'a closed gate still answered allowed: ' + JSON.stringify(full));
            assert.strictEqual(full.allowed, false, 'the top-level verdict ignored the concurrency slot');
        } finally {
            qos.canProceed = orig;
        }
        const after = await mcp.execute('qos_canProceed', { key: 't1' });
        assert.strictEqual(after.concurrency.allowed, true, 'a reopened gate did not read as allowed');
    });

    await pin('T2 the policy in force is reported (not an empty object)', async () => {
        const r = await mcp.execute('qos_canProceed', { key: 't2' });
        assert.ok(r.policy && typeof r.policy === 'object', 'no policy block');
        assert.ok(Number.isFinite(r.policy.maxPerMinute), 'maxPerMinute is not a number: ' + JSON.stringify(r.policy));
        assert.ok(Number.isFinite(r.policy.maxPerHour), 'maxPerHour is not a number: ' + JSON.stringify(r.policy));
        assert.strictEqual(r.policy.maxPerMinute, new qos.QoS().getRateLimiterStatus().config.maxPerMinute);
    });

    await pin('T3 the answer says where the per-client windows live', async () => {
        const r = await mcp.execute('qos_canProceed', { key: 't3' });
        assert.ok(typeof r.note === 'string' && /limiter|door/i.test(r.note),
            'no note naming the owner of the per-client windows: ' + JSON.stringify(r.note));
    });

    await pin('T4 control: a caller passing the advertised limit is not refused', async () => {
        const r = await mcp.execute('qos_canProceed', { key: 't4', limit: 5 });
        assert.notStrictEqual(r.code, 'E_TOOL_ARGUMENT_UNKNOWN', JSON.stringify(r));
        assert.strictEqual(r.limit, 5, 'the echoed limit is not the one the caller sent');
    });

    await pin('T5 control: key stays required (the schema was not widened)', async () => {
        const r = await mcp.execute('qos_canProceed', {});
        assert.strictEqual(r.error, 'MCP_INPUT_INVALID', 'a missing key was accepted: ' + JSON.stringify(r));
    });

    console.log('\n=== qos_canProceed truth: ' + passed + ' passed, ' + failed + ' failed ===');
    process.exit(failed === 0 && passed > 0 ? 0 : 1);
})();
