#!/usr/bin/env node
/**
 * Delegation ledger pins — a delegation can now END.
 *
 * The tracker listened for `agent:completed` / `agent:failed`; the delegation
 * runtime emitted neither (`agent:delegating` -> `agent:delegated` and nothing
 * else), so every delegation stayed 'active' forever and the active map only
 * grew. The same runtime also assigned `agent.state = 'idle'` after the
 * pipeline call, so a throwing task stranded the agent in 'working'.
 *
 * Run: node tests/delegation-ledger.test.js
 */

'use strict';

const path = require('path');
const fs = require('fs');
const ROOT = path.resolve(__dirname, '..');

// This suite spawns agents (which persist a roster): own the brain.
const _SCRATCH_BRAIN = require('./scratch-brain').scratchBrain('de-leg-' + process.pid);

process.env.VANT_GATE_QUIET = '1';

// Load the tracker BEFORE any delegation: it records from its load, so a
// late require would miss the events this suite is about.
require(path.join(ROOT, 'lib', 'transform'));

const results = { passed: 0, failed: 0 };
const _asyncTests = [];

function test(name, fn) {
    try {
        const result = fn();
        if (result === true || (result && result.success)) {
            results.passed++;
            console.log(`  ✓ ${name}`);
        } else {
            results.failed++;
            console.log(`  ✗ ${name}: ${(result && result.error) || 'assertion failed'}`);
        }
    } catch (e) {
        results.failed++;
        console.log(`  ✗ ${name}: ${e.message}`);
    }
}

function asyncTest(name, fn) { _asyncTests.push({ name, fn }); }

const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
const sandbox = () => require(path.join(ROOT, 'lib', 'sandbox'));
const bus = () => require(path.join(ROOT, 'lib', 'event'));
const agents = () => require(path.join(ROOT, 'lib', 'agents'));
const transform = () => require(path.join(ROOT, 'lib', 'transform'));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const CAPS = { canRead: true, canWrite: true, canSpawn: true, canNetwork: true };

async function ledger() {
    const t = transform();
    return { history: t.getDelegationHistory(), active: t.getActiveDelegations() };
}

console.log('\n🧾 DELEGATION LEDGER PINS\n');

// ============================================
// THE RUNTIME EMITS A TERMINAL EVENT
// ============================================

test('the delegation runtime emits both terminal types', () => {
    const src = read('lib/agents/work.js');
    if (!/['"]agent:completed['"]/.test(src)) return { success: false, error: 'never emits agent:completed' };
    if (!/['"]agent:failed['"]/.test(src)) return { success: false, error: 'never emits agent:failed' };
    return { success: true };
});

test('the agent leaves working on the failure path too', () => {
    const src = read('lib/agents/work.js');
    const catchAt = src.indexOf('failure = e;');
    const idleAt = src.indexOf("agent.state = 'idle';");
    if (catchAt < 0 || idleAt < 0) return { success: false, error: 'catch/idle not found' };
    if (idleAt < catchAt) return { success: false, error: 'idle still sits before the failure branch' };
    return { success: true };
});

test('a terminal event closes the entry it belongs to (same id)', () => {
    const src = read('lib/transform.js');
    if (!/_closeDelegation\(/.test(src)) return { success: false, error: 'no _closeDelegation' };
    const fn = src.slice(src.indexOf('function _closeDelegation'));
    if (!/\.\.\.\(open \|\|/.test(fn)) return { success: false, error: 'does not spread the open entry' };
    return { success: true };
});

// ============================================
// LIVE: SUCCESS CLOSES, FAILURE CLOSES
// ============================================

asyncTest('a successful delegation ends as completed and leaves nothing active', async () => {
    sandbox().defaultSandbox.setCapabilities(CAPS);
    const a = await agents().spawn({ name: 'LedgerOk', role: 'test' });
    if (!a || a.error) return { success: false, error: 'spawn: ' + JSON.stringify(a) };

    const seen = [];
    const onDone = (d) => seen.push('completed:' + d.task);
    bus().on('agent:completed', onDone);
    try {
        await agents().delegate(a.id, { operation: 'status' });
        await sleep(30);
        if (!seen.length) return { success: false, error: 'no agent:completed event' };
        const l = await ledger();
        if (l.active.length) return { success: false, error: 'active still holds ' + l.active.length };
        const done = l.history.filter((h) => h.status === 'completed');
        if (!done.length) return { success: false, error: 'history has no completed row; saw: ' + l.history.map((h) => h.task + '=' + h.status).join(',') };
        if (!done[0].completed) return { success: false, error: 'completed row has no timestamp' };
        return { success: true };
    } finally {
        bus().off('agent:completed', onDone);
    }
});

asyncTest('a refused delegation ends as failed, still throws, and frees the agent', async () => {
    sandbox().defaultSandbox.setCapabilities(CAPS);
    const a = await agents().spawn({ name: 'LedgerFail', role: 'test' });
    if (!a || a.error) return { success: false, error: 'spawn: ' + JSON.stringify(a) };

    // A write-mode task under a read-only sandbox: the pipeline refuses.
    sandbox().defaultSandbox.setCapabilities({ ...CAPS, canWrite: false });
    const seen = [];
    const onFail = (d) => seen.push(d);
    bus().on('agent:failed', onFail);
    let threw = null;
    try {
        try {
            await agents().delegate(a.id, { operation: 'act', options: { action: 'write' } });
        } catch (e) {
            threw = e;
        }
        await sleep(30);
        if (!threw) return { success: false, error: 'the failure no longer reaches the caller' };
        if (!seen.length) return { success: false, error: 'no agent:failed event' };
        if (!seen[0].error) return { success: false, error: 'agent:failed carries no error' };
        const state = (agents().get(a.id) || {}).state;
        if (state === 'working') return { success: false, error: 'agent stranded in working' };
        const l = await ledger();
        if (l.active.length) return { success: false, error: 'active still holds ' + l.active.length };
        if (!l.history.some((h) => h.status === 'failed')) return { success: false, error: 'history has no failed row' };
        return { success: true };
    } finally {
        bus().off('agent:failed', onFail);
        sandbox().defaultSandbox.setCapabilities(CAPS);
    }
});

asyncTest('repeated gathers do not double-wire the tracker', async () => {
    sandbox().defaultSandbox.setCapabilities(CAPS);
    await transform().gatherAgents();
    await transform().gatherAgents();
    const before = (await ledger()).history.length;
    bus().emit('agent:completed', { agentId: 'agent_dup', task: 'dup-task', result: 'ok', timestamp: Date.now() });
    await sleep(20);
    const added = (await ledger()).history.length - before;
    return added === 1 ? { success: true } : { success: false, error: 'one emit added ' + added + ' rows' };
});

asyncTest('a terminal event with no open entry is still recorded', async () => {
    sandbox().defaultSandbox.setCapabilities(CAPS);
    const before = (await ledger()).history.length;
    bus().emit('agent:completed', { agentId: 'agent_orphan', task: 'orphan-task', result: 'success', timestamp: Date.now() });
    await sleep(20);
    const l = await ledger();
    if (l.history.length <= before) return { success: false, error: 'nothing recorded' };
    if (!l.history.some((h) => h.task === 'orphan-task' && h.status === 'completed')) {
        return { success: false, error: 'orphan completion missing' };
    }
    return { success: true };
});

// ============================================
// RUN
// ============================================

(async () => {
    for (const { name, fn } of _asyncTests) {
        try {
            const r = await fn();
            if (r === true || (r && r.success)) {
                results.passed++;
                console.log(`  ✓ ${name}`);
            } else {
                results.failed++;
                console.log(`  ✗ ${name}: ${(r && r.error) || 'assertion failed'}`);
            }
        } catch (e) {
            results.failed++;
            console.log(`  ✗ ${name}: ${e.message}`);
        }
    }

    console.log('\n--- RESULTS ---');
    console.log(`  Passed:  ${results.passed}`);
    console.log(`  Failed:  ${results.failed}`);
    console.log(`  Total:   ${results.passed + results.failed}\n`);
    process.exit(results.failed > 0 ? 1 : 0);
})();
