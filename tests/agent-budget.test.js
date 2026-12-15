#!/usr/bin/env node
/**
 * Per-agent runtime budget (vant#586, lane: agent-safety)
 *
 * THE GAP, measured on the pre-fix tree with the probe this suite replaces: a
 * fixture agent ran 300 delegations in 13.0 s — 300 accepted, 0 refused. The
 * three ceilings that DID exist bound other things: escrow bounds spend, qos
 * throttles the process, the recursion wall bounds re-entrancy. None of them
 * stops ONE agent looping on cheap calls, and the failure looks like normal
 * traffic until the queue depth or the bill says otherwise.
 *
 * THE RULE: every dispatch is charged against that agent's budget before the
 * work runs. A ceiling of 0 is "off"; an explicit per-agent limit may only
 * narrow. The refusal is returned, carries the numbers, and lands in the audit
 * ledger.
 *
 * DISCRIMINATION: B1, B5, B6 and B11 grade the ceiling itself and fail against
 * the pre-fix module (there is no budget state to exhaust, so every dispatch is
 * accepted). B4 fails pre-fix for the same reason (no refusal row exists to be
 * recorded). B7, B9, B10 and B12 are controls or shape guards: B7 must pass in
 * BOTH trees (a ceiling that also blocked healthy work would be the wrong fix),
 * B9's first half needs the refusal and its second half needs the reset, B10
 * needs two agents, and B12 grades the API shape.
 *
 * Run with VANT_BRAIN unset: node tests/agent-budget.test.js
 */

'use strict';

const path = require('path');

// Mint + point VANT_BRAIN at a throwaway brain (reaped on exit).
require('./scratch-brain').scratchBrain('agent-budget-' + Date.now().toString(36));
// Every check spawns its own agent (a budget is per agent), and the roster
// default is 10: raise the quota for this suite only, before config loads.
process.env.VANT_AGENTS_MAX = '50';
process.env.VANT_AGENTS_SPAWN_RATE = '50';

const ROOT = path.resolve(__dirname, '..');
const lib = (name) => path.join(ROOT, 'lib', name);

let passed = 0, failed = 0;
const failures = [];

function assert(cond, msg) { if (!cond) throw new Error(msg || 'assertion failed'); }
function eq(actual, expected, msg) {
    const a = JSON.stringify(actual), b = JSON.stringify(expected);
    if (a !== b) throw new Error((msg || 'value') + ': expected ' + b + ', got ' + a);
}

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

// Session-only capabilities: spawn is deny-by-default on a stock sandbox.
require(lib('sandbox')).defaultSandbox.setCapabilities({
    canRead: true, canWrite: true, canSpawn: true, canExecute: true
});

const agents = require(lib('agents'));

let seq = 0;
async function fresh() {
    const spawned = await agents.spawn({ name: 'B' + Date.now().toString(36) + (seq++), role: 'Asst' });
    const id = spawned && (spawned.id || spawned.agentId);
    assert(typeof id === 'string', 'spawn returned no id: ' + JSON.stringify(spawned));
    return id;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

(async () => {
    console.log('\n\u23f1  PER-AGENT RUNTIME BUDGET (#586)\n');

    // ------------------------------------------------------- the step ceiling ---
    await check('B1 maxSteps stops the loop at the ceiling with E_AGENT_BUDGET', async () => {
        const id = await fresh();
        const set = agents.budget.set(id, { maxSteps: 3 });
        eq(set.limits.maxSteps, 3, 'the ceiling was not set');
        const ok = [];
        for (let i = 0; i < 3; i++) ok.push(await agents.delegate(id, { operation: 'observe' }));
        eq(ok.filter((r) => r && !r.error).length, 3, 'the three allowed dispatches did not all run');
        const refused = await agents.delegate(id, { operation: 'observe' });
        eq(refused.code, 'E_AGENT_BUDGET', 'refusal code');
        eq(refused.limit, 'maxSteps', 'refusal limit');
        eq(refused.used, 3, 'refusal used');
        eq(refused.ceiling, 3, 'refusal ceiling');
        // (round 117) a step ceiling has no time window: no Retry-After hint
        eq(refused.retryAfterSeconds, undefined, 'a step ceiling named a retry time');
    });

    await check('B2 the refusal carries the remaining budget', async () => {
        const id = await fresh();
        agents.budget.set(id, { maxSteps: 1 });
        await agents.delegate(id, { operation: 'observe' });
        const refused = await agents.delegate(id, { operation: 'observe' });
        eq(refused.budget.remainingSteps, 0, 'remainingSteps');
        eq(refused.budget.steps, 1, 'steps');
        eq(refused.budget.limits.maxSteps, 1, 'limits.maxSteps');
    });

    await check('B3 the refusal is a partial result, not a throw that loses the agent', async () => {
        const id = await fresh();
        agents.budget.set(id, { maxSteps: 1 });
        await agents.delegate(id, { operation: 'observe' });
        const refused = await agents.delegate(id, { operation: 'observe' });
        eq(refused.partial, true, 'partial flag');
        const listed = agents.get(id);
        assert(listed, 'the agent vanished from the roster');
        assert(listed.state !== 'working', 'the refused agent was left in working: ' + listed.state);
    });

    await check('B4 the refusal lands in the audit ledger with the numbers', async () => {
        const id = await fresh();
        agents.budget.set(id, { maxSteps: 1 });
        await agents.delegate(id, { operation: 'observe' });
        const refused = await agents.delegate(id, { operation: 'observe' });
        assert(refused.audit && refused.audit.recorded === true,
            'the refusal was not recorded: ' + JSON.stringify(refused.audit));
        // `recorded` is also true for the granted row, so read the LEDGER: the
        // refusal must be its own action, with the ceiling on it.
        const rows = (require(lib('audit')).getLedger() || {}).entries || [];
        const row = rows.filter((r) => r && (r.action === 'agent:budget:refused' || r.event === 'agent:budget:refused')).pop();
        assert(row, 'no agent:budget:refused row in the ledger');
        const data = row.data || {};
        eq(data.limit, 'maxSteps', 'row limit');
        eq(data.used, 1, 'row used');
        eq(data.ceiling, 1, 'row ceiling');
    });

    // ----------------------------------------------------- the wall clock half ---
    await check('B5 maxWallMs stops an agent that keeps going past its time', async () => {
        const id = await fresh();
        agents.budget.set(id, { maxWallMs: 1 });
        await agents.delegate(id, { operation: 'observe' });
        await sleep(10);
        const refused = await agents.delegate(id, { operation: 'observe' });
        eq(refused.code, 'E_AGENT_BUDGET', 'refusal code');
        eq(refused.limit, 'maxWallMs', 'refusal limit');
    });

    // ----------------------------------------------------------- the rate half ---
    await check('B6 maxToolCallsPerMin stops a burst inside the window', async () => {
        const id = await fresh();
        const set = agents.budget.set(id, { maxToolCallsPerMin: 2 });
        eq(set.limits.maxToolCallsPerMin, 2, 'the rate ceiling was not set');
        await agents.delegate(id, { operation: 'observe' });
        await agents.delegate(id, { operation: 'observe' });
        const refused = await agents.delegate(id, { operation: 'observe' });
        eq(refused.code, 'E_AGENT_BUDGET', 'refusal code');
        eq(refused.limit, 'maxToolCallsPerMin', 'refusal limit');
        // (round 117) the minute window names the wait it knows (1..60s)
        eq(typeof refused.retryAfterSeconds, 'number', 'the minute window named no retry time');
        eq(refused.retryAfterSeconds >= 1 && refused.retryAfterSeconds <= 60, true,
            'retry hint out of the 60s window: ' + refused.retryAfterSeconds);
    });

    // ------------------------------------------------------------- the controls ---
    await check('B7 CONTROL: an agent under its ceiling finishes', async () => {
        const id = await fresh();
        agents.budget.set(id, { maxSteps: 5 });
        for (let i = 0; i < 3; i++) {
            const r = await agents.delegate(id, { operation: 'observe' });
            assert(!(r && r.error), 'a dispatch under the ceiling was refused: ' + JSON.stringify(r));
        }
        const b = agents.budget.get(id);
        eq(b.steps, 3, 'steps counted');
        eq(b.remainingSteps, 2, 'remainingSteps');
    });

    await check('B8 a per-agent budget may narrow, never widen', async () => {
        const id = await fresh();
        agents.budget.set(id, { maxSteps: 2 });
        const widen = agents.budget.set(id, { maxSteps: 50 });
        eq(widen.code, 'E_AGENT_BUDGET_WIDEN', 'a wider budget was allowed');
        eq(agents.budget.get(id).limits.maxSteps, 2, 'the widening attempt changed the ceiling');
        const narrow = agents.budget.set(id, { maxSteps: 1 });
        eq(narrow.limits.maxSteps, 1, 'narrowing was refused');
    });

    await check('B9 reset clears the usage, and the same agent runs again', async () => {
        const id = await fresh();
        agents.budget.set(id, { maxSteps: 1 });
        await agents.delegate(id, { operation: 'observe' });
        eq((await agents.delegate(id, { operation: 'observe' })).code, 'E_AGENT_BUDGET', 'not stopped first');
        agents.budget.reset(id);
        const after = await agents.delegate(id, { operation: 'observe' });
        assert(!(after && after.error), 'the reset agent was still refused: ' + JSON.stringify(after));
        eq(agents.budget.get(id).steps, 1, 'steps after reset');
    });

    await check('B10 CONTROL: one exhausted agent does not stop another', async () => {
        const a = await fresh();
        const b = await fresh();
        agents.budget.set(a, { maxSteps: 1 });
        await agents.delegate(a, { operation: 'observe' });
        eq((await agents.delegate(a, { operation: 'observe' })).code, 'E_AGENT_BUDGET', 'a was not stopped');
        const rb = await agents.delegate(b, { operation: 'observe' });
        assert(!(rb && rb.error), 'b was refused because a was exhausted');
    });

    await check('B11 the async queue is charged too', async () => {
        const id = await fresh();
        agents.budget.set(id, { maxSteps: 1 });
        const queued = await agents.delegateAsync(id, { operation: 'observe' });
        assert(!(queued && queued.error), 'the first queued task was refused: ' + JSON.stringify(queued));
        const refused = await agents.delegateAsync(id, { operation: 'observe' });
        eq(refused.code, 'E_AGENT_BUDGET', 'the queue bypassed the ceiling');
    });

    await check('B12 shape guards: defaults, a bad request, an unknown key', async () => {
        const d = agents.budget.defaults();
        for (const k of ['maxSteps', 'maxWallMs', 'maxToolCallsPerMin']) {
            assert(typeof d[k] === 'number' && d[k] >= 0, k + ' default is not a number: ' + d[k]);
        }
        eq(agents.budget.set('', { maxSteps: 1 }).code, 'E_AGENT_BUDGET_INPUT', 'empty agent id');
        eq(agents.budget.set('x', null).code, 'E_AGENT_BUDGET_INPUT', 'null limits');
        eq(agents.budget.set('x', { maxSteps: -5 }).code, 'E_AGENT_BUDGET_INPUT', 'negative limit');
        eq(agents.budget.set('x', { nope: 1 }).code, 'E_AGENT_BUDGET_INPUT', 'unknown key');
    });

    await check('B13 a killed agent takes its ceiling with it (the map is roster-bounded)', async () => {
        const id = await fresh();
        agents.budget.set(id, { maxSteps: 2 });
        eq(agents.budget.get(id).limits.maxSteps, 2, 'the ceiling was not installed');
        await agents.kill(id);
        // A killed id must answer the INSTALLED default, not the narrowed one:
        // the entry left with the agent, so the map grows with the roster.
        eq(agents.budget.get(id).limits.maxSteps, agents.budget.defaults().maxSteps,
            'the ceiling survived the kill, so the map grows with every spawn');
    });

    console.log('\n--- RESULTS ---\n');
    console.log('  Passed:  ' + passed);
    console.log('  Failed:  ' + failed);
    if (failed) for (const f of failures) console.log('    ' + f);
    process.exit(failed > 0 ? 1 : 0);
})();
