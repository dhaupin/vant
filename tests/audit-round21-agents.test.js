#!/usr/bin/env node
/**
 * Audit round 21 pins - a delegation's result is graded, not assumed.
 *
 * Run from the repo root with VANT_BRAIN unset:
 *   node tests/audit-round21-agents.test.js
 *
 *   R21-A1  a delegation whose operation RETURNS {error} is reported as
 *           failed, emits agent:failed, and records NO positive trust
 *   R21-A2  ...and it is never acked as agent:completed
 *   R21-A3  a successful delegation still completes and still gains trust
 *           (CONTROL: the fix must not over-tighten the normal path)
 *   R21-A4  the agent leaves 'working' on the failure path too
 *
 * THE DEFECT: lib/agents/work.js ran the work item through
 * `lib/vant.js act()` (or an MCP tool) and then unconditionally set
 * state:'idle', emitted agent:completed and recorded a POSITIVE trust row.
 * Both executions answer a typed `{error, code}` WITHOUT throwing, so a
 * refused delegation was indistinguishable from completed work: measured,
 * `brain_read` with a missing required param scored +0.02 and emitted
 * agent:completed. The thrown path was already honest; the returned path
 * never looked at the value.
 */

'use strict';

const path = require('path');

// Mint + point VANT_BRAIN at a throwaway brain (reaped on exit).
require('./scratch-brain').scratchBrain('ag-r21-work-' + Date.now().toString(36));

const ROOT = path.resolve(__dirname, '..');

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

// Session-only capabilities (the operator-CLI posture bin/market.js uses):
// spawn is gated on canSpawn, and a stock sandbox stub answers false.
require(path.join(ROOT, 'lib', 'sandbox')).defaultSandbox.setCapabilities({
    canRead: true, canWrite: true, canSpawn: true, canExecute: true
});

const agents = require(path.join(ROOT, 'lib', 'agents'));
const trust = require(path.join(ROOT, 'lib', 'trust'));
const event = require(path.join(ROOT, 'lib', 'event'));

/** Subscribe to the agent lifecycle bus the module actually emits on. */
function listen(names) {
    const seen = [];
    const bus = (typeof event.on === 'function') ? event : (event.defaultEvent || null);
    const off = [];
    for (const name of names) {
        if (bus && typeof bus.on === 'function') {
            const fn = (data) => seen.push({ name, data });
            bus.on(name, fn);
            off.push([name, fn]);
        }
    }
    return { seen, stop: () => { for (const [name, fn] of off) { try { bus.off(name, fn); } catch (e) { /* noop */ } } } };
}

// A deterministic RETURNED refusal: brain_read without its required `name`
// fails MCP schema validation, so mcp.execute answers an error object
// (it does not throw). The scratch brain has no such file either, so the
// success CONTROL uses a paramless, side-effect-free tool instead.
const FAILING_TASK = { mcp: { tool: 'brain_read', args: {} } };
const OK_TASK = { mcp: { tool: 'event_sink_stats', args: {} } };

(async () => {
    const spawned = agents.spawn({ name: 'r21-' + Date.now().toString(36), role: 'pin', mcp: true });
    assert(!spawned.error, 'spawn refused: ' + JSON.stringify(spawned));
    const id = spawned.id;

    try {
        await check('R21-A1 a returned refusal is graded as a failure, with no trust gain', async () => {
            const before = trust.getScore(id);
            const res = await agents.delegate(id, FAILING_TASK);
            const after = trust.getScore(id);

            assert(res && typeof res.error === 'string' && res.error.length > 0,
                'no named refusal on the returned error: ' + JSON.stringify(res));
            assert(after === before,
                'a refused delegation moved trust: ' + before + ' -> ' + after +
                ' (the receipt a failure must not mint)');
        });

        await check('R21-A2 a refused delegation never emits agent:completed', async () => {
            const bus = listen(['agent:completed', 'agent:failed']);
            try {
                const res = await agents.delegate(id, FAILING_TASK);
                assert(!!res.error, 'the refusal did not surface: ' + JSON.stringify(res));
            } finally {
                bus.stop();
            }
            const completed = bus.seen.filter((e) => e.name === 'agent:completed');
            const errored = bus.seen.filter((e) => e.name === 'agent:failed');
            assert(completed.length === 0,
                'agent:completed was emitted for refused work: ' + JSON.stringify(completed[0] && completed[0].data));
            assert(errored.length === 1,
                'agent:failed was not emitted exactly once: ' + JSON.stringify(bus.seen.map((e) => e.name)));
        });

        await check('R21-A3 CONTROL: a successful delegation still completes and still gains trust', async () => {
            const before = trust.getScore(id);
            const bus = listen(['agent:completed', 'agent:failed']);
            let res;
            try {
                res = await agents.delegate(id, OK_TASK);
            } finally {
                bus.stop();
            }
            const after = trust.getScore(id);
            assert(!res.error, 'a healthy delegation was refused: ' + JSON.stringify(res));
            assert(after > before,
                'the successful path stopped recording trust: ' + before + ' -> ' + after);
            const completed = bus.seen.filter((e) => e.name === 'agent:completed');
            assert(completed.length === 1,
                'agent:completed missing on the success path: ' + JSON.stringify(bus.seen.map((e) => e.name)));
        });

        await check('R21-A4 the agent is idle (not stranded) after a refused delegation', async () => {
            await agents.delegate(id, FAILING_TASK);
            const current = agents.get(id);
            assert(current && current.state === 'idle',
                'state after a refusal: ' + JSON.stringify(current && current.state));
        });
    } finally {
        try { agents.kill(id); } catch (e) { /* best effort */ }
    }

    console.log('\n' + passed + ' passed, ' + failed + ' failed');
    if (failed) {
        console.log('\nFailures:');
        for (const f of failures) console.log('  - ' + f);
    }
    process.exit(failed ? 1 : 0);
})().catch((e) => {
    console.error('FATAL ' + (e && e.stack || e));
    process.exit(1);
});
