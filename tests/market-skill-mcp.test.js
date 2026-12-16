#!/usr/bin/env node
// Hermetic: this suite owns its brain; the operator's active brain is never touched.
require('./scratch-brain').scratchBrain('rb-market-skill');

/**
 * Round 163: C2 skill market MCP surface.
 *
 * Pins the 7 skill market tools through the real door (mcp.execute):
 *   1. registration
 *   2. default-OFF gate reads and typed E_SKILLS_DISABLED refusals
 *   3. gate set on/off and refusal while off
 *   4. list + consent refusal + status snapshot
 *   5. buy -> deliver -> settle confirm and refute paths, typed refusals
 *   6. sweep shape
 *   7. refusal codes stay visible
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

const SKILL_TOOLS = [
    'market_skill_list',
    'market_skill_buy',
    'market_skill_deliver',
    'market_skill_settle',
    'market_skill_status',
    'market_skill_sweep',
    'market_skill_gate'
];

const SELLER = 'seller-1';
const BUYER = 'buyer-1';

async function main() {
    console.log('\n🛠  SKILL MARKET MCP TESTS (Round 163)\n');

    await test('all 7 skill tools are registered', async () => {
        const names = new Set(mcp.listTools().map(t => t.name));
        for (const t of SKILL_TOOLS) assert(names.has(t), 'missing tool: ' + t);
    });

    await test('gate reads default OFF and every skill op refuses E_SKILLS_DISABLED', async () => {
        const gate = await mcp.execute('market_skill_gate', {});
        assert(gate && gate.key === 'market.skillsEnabled', 'gate key wrong: ' + JSON.stringify(gate));
        assert(gate.enabled === false, 'gate should default OFF: ' + JSON.stringify(gate));

        const calls = [
            ['market_skill_status', { listingId: 'listing_x' }],
            ['market_skill_list', { title: 'Gate probe', context: { agentId: SELLER, consentGiven: true } }],
            ['market_skill_buy', { listingId: 'listing_x', buyerId: BUYER }],
            ['market_skill_deliver', { tradeId: 'trade_x', payload: 'hi', agentId: SELLER }],
            ['market_skill_settle', { tradeId: 'trade_x', decision: 'confirm', agentId: BUYER }],
            ['market_skill_sweep', {}]
        ];
        for (const [tool, args] of calls) {
            const out = await mcp.execute(tool, args);
            assert(out && out.code === 'E_SKILLS_DISABLED', `${tool} did not refuse disabled: ` + JSON.stringify(out));
            assert(typeof out.error === 'string' && out.error.length > 0, `${tool} refusal missing error text`);
        }
    });

    await test('skill list is write-class and the skill gate is admin-class for reads and sets', async () => {
        const guests = require(path.join(ROOT, 'lib', 'guests'));
        assert(guests.classifyTool('market_skill_list') === 'write',
            'market_skill_list must be write-class for guests');
        assert(guests.classifyTool('market_skill_gate') === 'admin',
            'market_skill_gate must be admin-class at the guest door');
        const observer = {
            guest: { id: 'obs', role: 'observer', tools: ['market_skill_list', 'market_skill_gate'] },
            caps: ['canRead'],
            isGuest: true
        };
        const listAuth = guests.authorize('market_skill_list', observer);
        assert(listAuth && listAuth.allowed === false,
            'observer guest must not reach market_skill_list: ' + JSON.stringify(listAuth));
        const gateReadAuth = guests.authorize('market_skill_gate', observer);
        assert(gateReadAuth && gateReadAuth.allowed === false && gateReadAuth.reasonCode === 'E_GUEST_ADMIN',
            'observer guest must be refused the gate at the door: ' + JSON.stringify(gateReadAuth));

        const guestSet = await mcp._requestAls.run(
            { guest: { id: 'hum', role: 'human' } },
            async () => {
                try {
                    return await mcp.execute('market_skill_gate', { value: true });
                } catch (e) {
                    return { code: e.code, error: e.message };
                }
            }
        );
        assert(guestSet && guestSet.code === 'PERMISSION_DENIED' && /operator seat/.test(guestSet.error || ''),
            'guest gate set was not refused: ' + JSON.stringify(guestSet));
        const guestRead = await mcp._requestAls.run(
            { guest: { id: 'hum', role: 'human' } },
            async () => {
                try {
                    return await mcp.execute('market_skill_gate', {});
                } catch (e) {
                    return { code: e.code, error: e.message };
                }
            }
        );
        assert(guestRead && guestRead.code === 'PERMISSION_DENIED' && /operator seat/.test(guestRead.error || ''),
            'guest gate read was not refused by the handler guard: ' + JSON.stringify(guestRead));
        const stillOff = await mcp.execute('market_skill_gate', {});
        assert(stillOff && stillOff.enabled === false,
            'guest gate call changed state: ' + JSON.stringify(stillOff));
    });

    await test('gate set on/off reports state and refuses ops again when off', async () => {
        const on = await mcp.execute('market_skill_gate', { value: true });
        assert(on && on.enabled === true, 'gate did not report enabled true: ' + JSON.stringify(on));
        const readOn = await mcp.execute('market_skill_gate', {});
        assert(readOn.enabled === true, 'gate read did not reflect on: ' + JSON.stringify(readOn));

        const off = await mcp.execute('market_skill_gate', { value: false });
        assert(off && off.enabled === false, 'gate did not report enabled false: ' + JSON.stringify(off));
        const refused = await mcp.execute('market_skill_sweep', {});
        assert(refused && refused.code === 'E_SKILLS_DISABLED', 'skill op ran while gate off: ' + JSON.stringify(refused));
    });

    await test('list requires consent and status returns the listing snapshot', async () => {
        await mcp.execute('market_skill_gate', { value: true });
        const missingConsent = await mcp.execute('market_skill_list', {
            title: 'No consent probe',
            context: { agentId: SELLER }
        });
        assert(missingConsent && missingConsent.code === 'E_MARKET_CONSENT',
            'missing consent did not return E_MARKET_CONSENT: ' + JSON.stringify(missingConsent));
        const listed = await mcp.execute('market_skill_list', {
            title: 'Haiku helper',
            description: 'one small skill',
            payloadKind: 'text',
            price: 2,
            capabilityTag: 'writing',
            context: { agentId: SELLER, consentGiven: true }
        });
        assert(listed && listed.listed === true && listed.listingId, 'list failed: ' + JSON.stringify(listed));

        const status = await mcp.execute('market_skill_status', { listingId: listed.listingId });
        assert(status && status.listingId === listed.listingId, 'status wrong listing: ' + JSON.stringify(status));
        assert(status.title === 'Haiku helper', 'status title missing: ' + JSON.stringify(status));
        assert(status.price === 2, 'status price wrong: ' + JSON.stringify(status));
        assert(status.payloadKind === 'text', 'status payloadKind wrong: ' + JSON.stringify(status));
        assert(status.seller === SELLER, 'status seller wrong: ' + JSON.stringify(status));
        assert(status.settleContract === null, 'status contract should be null: ' + JSON.stringify(status));
    });

    const listedState = { listingId: null };

    await test('buy, self-buy refusal, deliver, and settle confirm with double-settle refusal', async () => {
        await mcp.execute('market_skill_gate', { value: true });
        const listed = await mcp.execute('market_skill_list', {
            title: 'Haiku confirm flow',
            payloadKind: 'text',
            price: 1,
            context: { agentId: SELLER, consentGiven: true }
        });
        assert(listed && listed.listingId, 'confirm listing failed: ' + JSON.stringify(listed));
        listedState.listingId = listed.listingId;

        const selfBuy = await mcp.execute('market_skill_buy', { listingId: listed.listingId, buyerId: SELLER });
        assert(selfBuy && selfBuy.code === 'E_SKILL_SELF_BUY', 'self-buy not refused: ' + JSON.stringify(selfBuy));

        const bought = await mcp.execute('market_skill_buy', { listingId: listed.listingId, buyerId: BUYER });
        assert(bought && bought.bought === true, 'buy failed: ' + JSON.stringify(bought));
        assert(bought.state === 'pending_delivery', 'buy state wrong: ' + JSON.stringify(bought));
        assert(typeof bought.tradeId === 'string' && bought.tradeId, 'buy tradeId missing');

        const buyerDeliver = await mcp.execute('market_skill_deliver', {
            tradeId: bought.tradeId,
            payload: 'buyer is not the seller',
            agentId: BUYER
        });
        assert(buyerDeliver && buyerDeliver.code === 'E_SKILL_NOT_SELLER',
            'buyer deliver not refused: ' + JSON.stringify(buyerDeliver));

        const delivered = await mcp.execute('market_skill_deliver', {
            tradeId: bought.tradeId,
            payload: 'Here is the text skill payload.',
            agentId: SELLER
        });
        assert(delivered && delivered.delivered === true, 'deliver failed: ' + JSON.stringify(delivered));
        assert(typeof delivered.payloadHash === 'string' && delivered.payloadHash.length === 64,
            'deliver payloadHash wrong: ' + JSON.stringify(delivered));

        const settled = await mcp.execute('market_skill_settle', {
            tradeId: bought.tradeId,
            decision: 'confirm',
            agentId: BUYER
        });
        assert(settled && settled.settled === true, 'settle confirm failed: ' + JSON.stringify(settled));
        assert(settled.decision === 'confirm', 'settle decision wrong: ' + JSON.stringify(settled));
        assert(settled.tradeId === bought.tradeId, 'settle tradeId wrong');

        const again = await mcp.execute('market_skill_settle', {
            tradeId: bought.tradeId,
            decision: 'confirm',
            agentId: BUYER
        });
        assert(again && again.code === 'E_SKILL_ALREADY_SETTLED',
            'double settle not refused: ' + JSON.stringify(again));
    });

    await test('refute path releases the hold without a confirm debit', async () => {
        await mcp.execute('market_skill_gate', { value: true });
        const listed = await mcp.execute('market_skill_list', {
            title: 'Haiku refute flow',
            payloadKind: 'code',
            price: 1,
            context: { agentId: SELLER, consentGiven: true }
        });
        assert(listed && listed.listingId, 'refute listing failed: ' + JSON.stringify(listed));
        const bought = await mcp.execute('market_skill_buy', { listingId: listed.listingId, buyerId: BUYER });
        assert(bought && bought.bought === true, 'refute buy failed: ' + JSON.stringify(bought));
        const delivered = await mcp.execute('market_skill_deliver', {
            tradeId: bought.tradeId,
            payload: 'function skill() { return 1; }',
            agentId: SELLER
        });
        assert(delivered && delivered.delivered === true, 'refute deliver failed: ' + JSON.stringify(delivered));
        const settled = await mcp.execute('market_skill_settle', {
            tradeId: bought.tradeId,
            decision: 'refute',
            agentId: BUYER
        });
        assert(settled && settled.settled === true, 'refute settle failed: ' + JSON.stringify(settled));
        assert(settled.decision === 'refute', 'refute decision wrong: ' + JSON.stringify(settled));
        assert(settled.holdReleased === true, 'refute did not release hold: ' + JSON.stringify(settled));
    });

    await test('sweep returns the typed sweep shape', async () => {
        await mcp.execute('market_skill_gate', { value: true });
        const sweep = await mcp.execute('market_skill_sweep', {});
        assert(sweep && sweep.swept === true, 'sweep failed: ' + JSON.stringify(sweep));
        assert(typeof sweep.ttlMs === 'number' && sweep.ttlMs > 0, 'sweep ttlMs missing: ' + JSON.stringify(sweep));
        assert(typeof sweep.timedOut === 'number', 'sweep timedOut missing: ' + JSON.stringify(sweep));
        assert(Array.isArray(sweep.trades), 'sweep trades not an array: ' + JSON.stringify(sweep));
    });

    await test('refusals keep typed codes through the door', async () => {
        await mcp.execute('market_skill_gate', { value: true });
        const missing = await mcp.execute('market_skill_status', { listingId: 'listing_missing' });
        assert(missing && missing.code === 'E_SKILL_ABSENT', 'missing listing code wrong: ' + JSON.stringify(missing));
        const missingTrade = await mcp.execute('market_skill_settle', {
            tradeId: 'trade_missing',
            decision: 'confirm',
            agentId: BUYER
        });
        assert(missingTrade && missingTrade.code === 'E_SKILL_ABSENT',
            'missing trade code wrong: ' + JSON.stringify(missingTrade));
        const badDecision = await mcp.execute('market_skill_settle', {
            tradeId: 'trade_missing',
            decision: 'maybe',
            agentId: BUYER
        });
        assert(badDecision && badDecision.isError === true && badDecision.error === 'MCP_INPUT_INVALID',
            'bad decision schema code wrong: ' + JSON.stringify(badDecision));
    });

    // Always leave the gate off for later suites.
    await mcp.execute('market_skill_gate', { value: false });

    console.log(`\n${results.passed} passed, ${results.failed} failed\n`);
    process.exit(results.failed ? 1 : 0);
}

main().catch((e) => {
    console.error(e);
    process.exit(1);
});
