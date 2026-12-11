#!/usr/bin/env node
/**
 * Delegation attenuation pins (issue #583 — the deputy problem).
 *
 * Run from the repo root with VANT_BRAIN unset:
 *   node tests/delegation-attenuation.test.js
 *
 * THE DEFECT this pins: capability checks were per-process, so a read-only
 * agent could hand a write task to a broader peer and the work ran with the
 * PEER's rights. Nothing recorded who asked. Delegation now carries an
 * attenuated set (parent ∩ request, never a union, never a default), the actor
 * is gated against it, and the chain rides the audit row.
 *
 * DISCRIMINATION (see the header of each group):
 *   Group A/B flip when `delegation.attenuate` is stubbed to the union/identity
 *   function (the pre-fix behaviour). Group C flips when `delegation.authorize`
 *   is stubbed to always allow (a wall that never refuses). Group D is the
 *   chain surface: it fails pre-fix because no agent carried a parent-verified
 *   chain at all. Every assertion that holds in BOTH trees is labelled CONTROL.
 */

'use strict';

const path = require('path');

// Mint + point VANT_BRAIN at a throwaway brain (reaped on exit).
require('./scratch-brain').scratchBrain('delegation-' + Date.now().toString(36));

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

const delegation = require(lib('delegation'));
const agents = require(lib('agents'));
const internal = require(lib('agents/internal'));
const audit = require(lib('audit'));

(async () => {
    console.log('\n\ud83e\udd1d DELEGATION ATTENUATION (#583)\n');

    // ---------------- Group A: the intersection law (pure) ----------------
    await check('A1 attenuate(ROOT, request) grants only what was requested', () => {
        eq(delegation.attenuate(delegation.ROOT, ['canRead']), ['canRead']);
    });

    await check('A2 attenuate(parent, request) is the INTERSECTION, never the union', () => {
        eq(delegation.attenuate(['canRead', 'canWrite'], ['canWrite', 'canExecute']), ['canWrite']);
    });

    await check('A3 no request inherits the parent set exactly (never widens)', () => {
        eq(delegation.attenuate(['canRead'], null), ['canRead']);
        eq(delegation.attenuate(['canRead'], undefined), ['canRead']);
    });

    await check('A4 a ROOT parent with no request stays ROOT (the operator posture)', () => {
        eq(delegation.attenuate(delegation.ROOT, null), null);
    });

    await check('A5 an explicit empty request means NO capabilities, not a default', () => {
        eq(delegation.attenuate(['canRead', 'canWrite'], []), []);
        eq(delegation.allows([], 'canRead'), false);
    });

    await check('A6 a non-array capability set is refused typed (caller bug, not a default)', () => {
        let code = null;
        try { delegation.normalizeCaps('canRead'); } catch (e) { code = e.code; }
        assert(code === 'E_DELEGATION_INPUT_INVALID', 'expected E_DELEGATION_INPUT_INVALID, got ' + code);
    });

    // ---------------- Group B: spawn attenuation ----------------
    const parent = agents.spawn({ name: 'del-p-' + Date.now().toString(36), capabilities: ['canRead', 'canWrite'] });
    assert(!parent.error, 'parent spawn refused: ' + JSON.stringify(parent));
    eq(parent.capabilities, ['canRead', 'canWrite'], 'parent capabilities');

    await check('B1 a child receives parent ∩ request (no over-grant at mint time)', () => {
        const child = agents.spawn({
            name: 'del-c-' + Date.now().toString(36),
            parent: parent.id,
            capabilities: ['canWrite', 'canExecute']
        });
        assert(!child.error, 'child spawn refused: ' + JSON.stringify(child));
        eq(child.capabilities, ['canWrite'], 'child capabilities');
    });

    await check('B2 a child asking for more than the parent holds gets NO escalation', () => {
        const child = agents.spawn({
            name: 'del-c2-' + Date.now().toString(36),
            parent: parent.id,
            capabilities: ['canExecute', 'canDeploy']
        });
        assert(!child.error, 'child spawn refused: ' + JSON.stringify(child));
        eq(child.capabilities, [], 'a disjoint request must attenuate to the empty set');
    });

    await check('B3 an explicit grant with an unverifiable parent is REFUSED, not trusted', () => {
        const before = internal._agents.size;
        const r = agents.spawn({ name: 'del-ghost-' + Date.now().toString(36), parent: 'agent_ghost_583', capabilities: ['canWrite'] });
        assert(r.error, 'expected a refusal, got ' + JSON.stringify(r));
        assert(r.code === 'E_DELEGATION_PARENT_UNKNOWN', 'expected E_DELEGATION_PARENT_UNKNOWN, got ' + r.code);
        eq(internal._agents.size, before, 'a refused grant must not mint an agent');
    });

    await check('B4 CONTROL: no request inherits the parent set (unattenuated crews unchanged)', () => {
        const child = agents.spawn({ name: 'del-c3-' + Date.now().toString(36), parent: parent.id });
        assert(!child.error, 'child spawn refused: ' + JSON.stringify(child));
        eq(child.capabilities, ['canRead', 'canWrite'], 'inherited capabilities');
    });

    // ---------------- Group C: the deputy wall ----------------
    const readOnly = agents.spawn({
        name: 'del-ro-' + Date.now().toString(36),
        capabilities: ['canRead', 'canExecute']
    });
    assert(!readOnly.error, 'actor spawn refused: ' + JSON.stringify(readOnly));
    const helper = agents.spawn({ name: 'del-h-' + Date.now().toString(36), mcp: true });
    assert(!helper.error, 'helper spawn refused: ' + JSON.stringify(helper));

    await check('C1 a read-only actor cannot get a write task done by a broader helper', async () => {
        internal.setCurrentAgentId(readOnly.id);
        try {
            const res = await agents.delegate(helper.id, { operation: 'brainSave' });
            assert(res.error, 'the escalation was accepted: ' + JSON.stringify(res));
            assert(res.code === 'E_DELEGATE_CAPABILITY', 'expected E_DELEGATE_CAPABILITY, got ' + res.code);
            assert(res.capability === 'canWrite', 'refusal must name the capability: ' + res.capability);
            assert(res.actor === readOnly.id, 'refusal must name the actor: ' + res.actor);
        } finally { internal.setCurrentAgentId('default'); }
    });

    await check('C2 CONTROL: the same actor MAY delegate a task inside its set', async () => {
        internal.setCurrentAgentId(readOnly.id);
        try {
            const res = await agents.delegate(helper.id, {
                capability: 'canRead',
                mcp: { tool: 'event_sink_stats', args: {} }
            });
            assert(!res.error, 'an allowed delegation was refused: ' + JSON.stringify(res));
            assert(Array.isArray(res.chain) && res.chain[0] === readOnly.id, 'chain missing: ' + JSON.stringify(res.chain));
        } finally { internal.setCurrentAgentId('default'); }
    });

    await check('C3 CONTROL: ROOT (the operator) still delegates a write task (no install change)', () => {
        const v = delegation.authorize('default', 'canWrite');
        assert(v.allowed === true, 'an operator-classed actor was narrowed: ' + JSON.stringify(v));
    });

    await check('C4 an explicitly empty capability set denies every capability task', async () => {
        const none = agents.spawn({ name: 'del-none-' + Date.now().toString(36), capabilities: [] });
        assert(!none.error, 'spawn refused: ' + JSON.stringify(none));
        internal.setCurrentAgentId(none.id);
        try {
            const res = await agents.delegate(helper.id, { capability: 'canRead', mcp: { tool: 'event_sink_stats', args: {} } });
            assert(res.code === 'E_DELEGATE_CAPABILITY', 'empty set must deny, got ' + JSON.stringify(res));
        } finally { internal.setCurrentAgentId('default'); }
    });

    await check('C5 the async queue is the same wall (a queued escalation is refused)', async () => {
        internal.setCurrentAgentId(readOnly.id);
        try {
            const res = await agents.delegateAsync(helper.id, { operation: 'brainSave' });
            assert(res.error, 'queued escalation accepted: ' + JSON.stringify(res));
            assert(res.code === 'E_DELEGATE_CAPABILITY', 'expected E_DELEGATE_CAPABILITY, got ' + res.code);
        } finally { internal.setCurrentAgentId('default'); }
    });

    // ---------------- Group D: the chain + the audit row ----------------
    await check('D1 chainFor names the actor first, then its delegator', () => {
        const child = internal._agents.get([...internal._agents.keys()].find((id) => {
            const a = internal._agents.get(id);
            return a && a.name && a.name.startsWith('del-c-');
        }));
        assert(child, 'attenuated child not found in the registry');
        const c = delegation.chainFor(child.id);
        eq(c.chain, [child.id, parent.id], 'chain');
        eq(c.label, child.id + ' <- ' + parent.id, 'label');
    });

    await check('D2 a cyclic registry cannot hang the walk (bounded, cycle-safe)', () => {
        const fake = new Map([
            ['a', { id: 'a', parent: 'b' }],
            ['b', { id: 'b', parent: 'a' }]
        ]);
        const c = delegation.chainFor('a', (id) => fake.get(id) || null);
        assert(c.chain.length <= delegation.MAX_CHAIN, 'chain unbounded: ' + c.chain.length);
        assert(new Set(c.chain).size === c.chain.length, 'cycle repeated an id: ' + c.chain.join(','));
    });

    await check('D3 a granted delegation lands an audit row that names the chain', () => {
        const entries = (audit.getLedger() || {}).entries || [];
        const row = entries.filter((e) => e.action === 'delegation:granted').pop();
        assert(row, 'no delegation:granted row in the audit ledger');
        assert(row.data && row.data.actor === readOnly.id, 'row actor: ' + JSON.stringify(row.data));
        assert(row.data.chain && row.data.chain.indexOf(readOnly.id) === 0,
            'row chain must start at the actor: ' + row.data.chain);
        assert(row.data.capability === 'canRead', 'row capability: ' + row.data.capability);
    });

    // ---------------- Group E: the shipped door (the wave-8 gap) ----------------
    // The library wall was proven in round 77 and not enforced in any shipped
    // path. `agent_spawn` is the door now: it refuses a set with no delegator,
    // attenuates the one it is given, and records both verdicts.
    const mcp = require(lib('mcp'));
    const stamp = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 6);

    await check('E1 the MCP door refuses a capability set with no named delegator', async () => {
        const before = internal._agents.size;
        const res = await mcp.execute('agent_spawn', { name: 'door-bare-' + stamp(), capabilities: ['canWrite'] });
        assert(res.error, 'the door minted a deputy with no delegator: ' + JSON.stringify(res));
        assert(res.code === 'E_DELEGATION_PARENT_UNKNOWN', 'expected E_DELEGATION_PARENT_UNKNOWN, got ' + res.code);
        eq(internal._agents.size, before, 'a refused door call must not mint an agent');
    });

    await check('E2 the door attenuates parent ∩ request (enforced, not just proven)', async () => {
        const res = await mcp.execute('agent_spawn', {
            name: 'door-child-' + stamp(),
            parent: parent.id,
            capabilities: ['canWrite', 'canExecute']
        });
        assert(res.id, 'the door refused an attenuable grant: ' + JSON.stringify(res));
        eq(res.capabilities, ['canWrite'], 'door child capabilities');
        assert(delegation.chainFor(res.id).chain[0] === res.id, 'the minted child must lead its own chain');
    });

    await check('E3 the door refuses a set against an unknown parent', async () => {
        const res = await mcp.execute('agent_spawn', {
            name: 'door-ghost-' + stamp(),
            parent: 'agent_ghost_583e',
            capabilities: ['canRead']
        });
        assert(res.error, 'expected a refusal, got ' + JSON.stringify(res));
        assert(res.code === 'E_DELEGATION_PARENT_UNKNOWN', 'expected E_DELEGATION_PARENT_UNKNOWN, got ' + res.code);
    });

    await check('E4 CONTROL: a door mint with no capability set is unchanged (operator path)', async () => {
        const res = await mcp.execute('agent_spawn', { name: 'door-plain-' + stamp() });
        assert(res.id, 'an ordinary spawn was refused: ' + JSON.stringify(res));
        eq(res.capabilities, null, 'no parent and no request stays ROOT');
    });

    await check('E5 the spawn verbs derive canSpawn, not the generic execute power', () => {
        eq(delegation.capabilityFor({ mcp: { tool: 'agent_spawn' } }), 'canSpawn');
        eq(delegation.capabilityFor({ mcp: { tool: 'work_assign' } }), 'canSpawn');
        eq(delegation.capabilityFor({ mcp: { tool: 'agent_terminate' } }), 'canSpawn');
    });

    await check('E6 a granted door mint lands an audit row that names the chain', () => {
        const entries = (audit.getLedger() || {}).entries || [];
        const row = entries.filter((e) => e.action === 'delegation:granted' && e.data && e.data.door === 'mcp:agent_spawn').pop();
        assert(row, 'no delegation:granted row from the MCP door');
        assert(row.data.parent === parent.id, 'row parent: ' + JSON.stringify(row.data));
        assert(row.data.chain && row.data.chain.indexOf(row.data.child) === 0,
            'row chain must start at the child: ' + row.data.chain);
    });

    console.log('\n' + (failed === 0 ? '\u2705' : '\u274c') + ' ' + passed + ' passed, ' + failed + ' failed\n');
    if (failed) {
        for (const f of failures) console.log('  - ' + f);
        process.exit(1);
    }
    process.exit(0);
})().catch((e) => {
    console.error('harness error: ' + (e && e.stack ? e.stack : e));
    process.exit(1);
});
