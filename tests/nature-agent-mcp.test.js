#!/usr/bin/env node
// Hermetic: this suite owns its brain; the operator's active brain is never touched.
require('./scratch-brain').scratchBrain('rb-nature-agent');

/**
 * Round 162: Nature MCP verbs + agent_get detail read.
 *
 * Pins:
 *   1. the 8 new tools are registered on the door
 *   2. nature reads return real module shapes
 *   3. nature_flick is a typed write with input validation
 *   4. leisure_autoPursue stays default OFF and returns its typed refusal
 *   5. agent_get returns capabilities, budget, and tracked lastSeen
 *   6. pause/resume move lastSeen
 *   7. the 3 new write/detail tools are admin-class for guests
 */

const path = require('path');
const ROOT = path.resolve(__dirname, '..');
const results = { passed: 0, failed: 0 };

function test(name, fn) {
    return Promise.resolve()
        .then(fn)
        .then(() => {
            results.passed++;
            console.log(`  ✓ ${name}`);
        })
        .catch((e) => {
            results.failed++;
            console.log(`  ✗ ${name}: ${e.message.split('\n')[0]}`);
        });
}
function assert(cond, msg) { if (!cond) throw new Error(msg || 'assertion failed'); }

require(path.join(ROOT, 'lib', 'sandbox')).defaultSandbox.setCapabilities({
    canRead: true, canWrite: true, canNetwork: true, canTrade: true, canSpawn: true
});

const mcp = require(path.join(ROOT, 'lib', 'mcp'));
const guests = require(path.join(ROOT, 'lib', 'guests'));
const agents = require(path.join(ROOT, 'lib', 'agents'));

const NEW_TOOLS = [
    'agent_get',
    'nature_status', 'nature_flick',
    'leisure_status', 'leisure_autoPursue',
    'tempo_status', 'tempo_receipts',
    'consciousness_status'
];

async function main() {
    console.log('\n🌿 NATURE + AGENT_GET MCP TESTS (Round 162)\n');

    await test('the 8 new tools are registered', async () => {
        const names = new Set(mcp.listTools().map(t => t.name));
        for (const t of NEW_TOOLS) assert(names.has(t), 'missing tool: ' + t);
    });

    await test('nature_status, leisure_status, tempo_status/receipts, consciousness_status return real shapes', async () => {
        const nature = await mcp.execute('nature_status', {});
        assert(typeof nature.momentum === 'number', 'nature momentum not a number: ' + JSON.stringify(nature));
        assert(typeof nature.threshold === 'number', 'nature threshold missing');
        assert(typeof nature.live === 'boolean', 'nature live flag missing');

        const leisure = await mcp.execute('leisure_status', {});
        assert(Array.isArray(leisure.wants), 'leisure wants not an array: ' + JSON.stringify(leisure));
        assert(typeof leisure.open === 'number', 'leisure open count missing');

        const tempo = await mcp.execute('tempo_status', {});
        assert(Array.isArray(tempo.budgets), 'tempo budgets not an array: ' + JSON.stringify(tempo));

        const receipts = await mcp.execute('tempo_receipts', { limit: 5 });
        assert(Array.isArray(receipts.receipts), 'tempo receipts not an array: ' + JSON.stringify(receipts));
        assert(receipts.receipts.length <= 5, 'tempo receipts ignored the limit');

        const consciousness = await mcp.execute('consciousness_status', {});
        assert(consciousness && typeof consciousness === 'object' && !consciousness.error,
            'consciousness_status errored: ' + JSON.stringify(consciousness));
    });

    await test('nature_flick validates input and updates the real flywheel', async () => {
        const bad = await mcp.execute('nature_flick', { amount: 0 });
        assert(bad && bad.error && bad.code === 'VAF_INPUT_INVALID', 'zero amount was not refused: ' + JSON.stringify(bad));

        const flicked = await mcp.execute('nature_flick', { amount: 5 });
        assert(flicked && flicked.ok === true, 'flick failed: ' + JSON.stringify(flicked));
        assert(flicked.flicked === 5, 'flick did not echo amount');
        assert(typeof flicked.momentum === 'number', 'flick did not return momentum');
        assert(typeof flicked.saved === 'boolean', 'flick did not report whether it saved');

        const after = await mcp.execute('nature_status', {});
        assert(typeof after.momentum === 'number', 'status after flick is not readable');
    });

    await test('leisure_autoPursue is default OFF and never flips config', async () => {
        const out = await mcp.execute('leisure_autoPursue', {});
        assert(out && out.ok === false, 'autoPursue should be OFF by default: ' + JSON.stringify(out));
        assert(/OFF/i.test(String(out.reason || '')), 'autoPursue refusal did not say OFF: ' + JSON.stringify(out));
        assert(out.configKey === 'leisure.autoPursue', 'autoPursue refusal did not name its config key');
    });

    await test('agent_get returns capabilities, budget, and lastSeen on a real agent', async () => {
        const spawned = agents.spawn({ name: 'Probe', role: 'builder', capabilities: ['canRead'] });
        assert(spawned && spawned.id, 'spawn failed: ' + JSON.stringify(spawned));
        const id = spawned.id;
        const detail = await mcp.execute('agent_get', { id });
        assert(detail && detail.agent && detail.agent.id === id, 'agent_get did not return the agent: ' + JSON.stringify(detail));
        assert(Array.isArray(detail.agent.capabilities) && detail.agent.capabilities.includes('canRead'),
            'capabilities missing/wrong: ' + JSON.stringify(detail.agent.capabilities));
        assert(detail.agent.budget && typeof detail.agent.budget === 'object',
            'budget missing: ' + JSON.stringify(detail.agent.budget));
        assert(typeof detail.agent.lastSeen === 'number' && detail.agent.lastSeen > 0,
            'lastSeen missing: ' + JSON.stringify(detail.agent.lastSeen));

        const missing = await mcp.execute('agent_get', { id: 'agent_does_not_exist' });
        assert(missing && missing.code === 'NOT_FOUND', 'missing agent did not return NOT_FOUND: ' + JSON.stringify(missing));

        // pause/resume advance the tracked lastSeen.
        const live = agents.get(id);
        live.lastSeen = 1000;
        await agents.pause(id);
        const paused = await mcp.execute('agent_get', { id });
        assert(paused.agent.lastSeen > 1000, 'pause did not advance lastSeen: ' + paused.agent.lastSeen);
        const pausedAt = paused.agent.lastSeen;
        live.lastSeen = 1000;
        await agents.resume(id);
        const resumed = await mcp.execute('agent_get', { id });
        assert(resumed.agent.lastSeen > 1000, 'resume did not advance lastSeen: ' + resumed.agent.lastSeen);
        assert(resumed.agent.state === 'idle', 'resume did not clear paused state');
        assert(pausedAt > 1000, 'pause timestamp was not real');

        agents.kill(id);
    });

    await test('guest authority refuses agent_get, nature_flick, and leisure_autoPursue', async () => {
        for (const tool of ['agent_get', 'nature_flick', 'leisure_autoPursue']) {
            const verdict = guests.authorize(tool, {
                isGuest: true,
                guest: { id: 'g-probe', role: 'human', tools: [tool] },
                caps: ['canRead', 'canWrite', 'canSpawn']
            });
            assert(verdict.allowed === false, `${tool} was allowed for a guest: ` + JSON.stringify(verdict));
            assert(verdict.reasonCode === 'E_GUEST_ADMIN', `${tool} reason code: ` + JSON.stringify(verdict));
            assert(/operator seat/.test(verdict.reason || ''), `${tool} reason does not name the operator seat: ` + JSON.stringify(verdict));
            assert(!/guest management is admin-only/.test(verdict.reason || ''), `${tool} still says guest management: ` + JSON.stringify(verdict));
        }
        for (const tool of ['nature_status', 'leisure_status', 'tempo_status', 'tempo_receipts', 'consciousness_status']) {
            const verdict = guests.authorize(tool, {
                isGuest: true,
                guest: { id: 'g-probe-read', role: 'human', tools: [tool] },
                caps: ['canRead']
            });
            assert(verdict.allowed === true, `${tool} read was refused for a read guest: ` + JSON.stringify(verdict));
        }
    });

    console.log(`\n${results.passed} passed, ${results.failed} failed\n`);
    process.exit(results.failed ? 1 : 0);
}

main().catch((e) => {
    console.error(e);
    process.exit(1);
});
