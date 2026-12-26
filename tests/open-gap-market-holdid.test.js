#!/usr/bin/env node
'use strict';
// Hermetic: this suite owns its brain; the operator's active brain is never touched.
require('./scratch-brain').scratchBrain('rb-market-holdid');

/**
 * Market per-trade escrow hold ids (T1124-VANT-2M8XQ).
 *
 * The hold id used to be derived only from listing + buyer
 * (`skill:<listingId>:<buyerId>` / `trade:<listingId>:<buyerId>`), so two
 * concurrent buys by the same buyer on one listing shared one escrow hold:
 * the second hold overwrote the first, and settling/refuting one trade could
 * release or strand the other. The trade id is now minted before the hold and
 * the hold id is derived from it (`skill:<tradeId>` / `trade:<tradeId>`), then
 * stored in the trade row for settlement.
 *
 * Run: node tests/open-gap-market-holdid.test.js
 */

const assert = require('assert');
const marketMod = require('../lib/market');
const escrow = require('../lib/escrow');
const config = require('../lib/config');

require('../lib/sandbox').defaultSandbox.setCapabilities({
    canRead: true, canWrite: true, canTrade: true, canSpawn: true
});
config.set('market.skillsEnabled', true);

let passed = 0, failed = 0;
async function pin(name, fn) {
    try {
        await fn();
        passed++;
        console.log('  ✓ ' + name);
    } catch (e) {
        failed++;
        console.log('  ✗ ' + name + ': ' + (e && e.message ? e.message.split('\n')[0] : e));
    }
}

function freshEscrow() {
    return escrow.create ? escrow.create() : new escrow.Escrow();
}
function budget(agent, amount) {
    const esc = freshEscrow();
    if (esc.setBudget) esc.setBudget(agent, amount);
}
function holdHeld(holdId) {
    const esc = freshEscrow();
    return esc.checkHold(holdId);
}

async function main() {
    console.log('\n🛒 MARKET HOLD-ID UNIQUENESS (T1124-VANT-2M8XQ)\n');

    await pin('two concurrent same-buyer skill buys get distinct per-trade hold ids and settle independently', async () => {
        marketMod.clearState();
        budget('holdid-skill-buyer', 100);
        const listed = await marketMod.listSkill(
            { title: 'holdid-skill', description: 'pinned', payloadKind: 'text', price: 10 },
            { agentId: 'holdid-skill-seller', consentGiven: true }
        );
        assert(listed.listed === true, JSON.stringify(listed).slice(0, 160));
        const ctx = { agentId: 'holdid-skill-buyer', consentGiven: true };
        const [a, b] = await Promise.all([
            marketMod.buySkill(listed.listingId, 'holdid-skill-buyer', ctx),
            marketMod.buySkill(listed.listingId, 'holdid-skill-buyer', ctx)
        ]);
        assert(a.bought === true, 'first buy refused: ' + JSON.stringify(a).slice(0, 160));
        assert(b.bought === true, 'second buy refused: ' + JSON.stringify(b).slice(0, 160));
        assert.notStrictEqual(a.tradeId, b.tradeId, 'two buys shared a trade id');
        assert.notStrictEqual(a.escrowHold, b.escrowHold, 'two buys shared an escrow hold id');
        assert.strictEqual(a.escrowHold, 'skill:' + a.tradeId, 'skill hold id is not derived from the trade id');
        assert.strictEqual(b.escrowHold, 'skill:' + b.tradeId, 'skill hold id is not derived from the trade id');
        assert.strictEqual(marketMod.getTrade(a.tradeId).holdId, a.escrowHold, 'trade row lost its hold id');
        assert.strictEqual(marketMod.getTrade(b.tradeId).holdId, b.escrowHold, 'trade row lost its hold id');
        assert.strictEqual(holdHeld(a.escrowHold).held, true, 'first hold is not live');
        assert.strictEqual(holdHeld(b.escrowHold).held, true, 'second hold is not live');

        const deliveredA = await marketMod.deliverSkill(a.tradeId, 'good A', { agentId: 'holdid-skill-seller' });
        const deliveredB = await marketMod.deliverSkill(b.tradeId, 'good B', { agentId: 'holdid-skill-seller' });
        assert(deliveredA.delivered === true && deliveredB.delivered === true, 'delivery failed');
        const refutedA = await marketMod.settleSkill(a.tradeId, 'refute', { agentId: 'holdid-skill-buyer' });
        assert(refutedA.settled === true, JSON.stringify(refutedA).slice(0, 160));
        assert.strictEqual(holdHeld(a.escrowHold).held, false, 'refuted trade hold was not released');
        assert.strictEqual(holdHeld(b.escrowHold).held, true, 'refuting trade A released trade B hold');
        const confirmedB = await marketMod.settleSkill(b.tradeId, 'confirm', { agentId: 'holdid-skill-buyer' });
        assert(confirmedB.settled === true, JSON.stringify(confirmedB).slice(0, 160));
        assert.strictEqual(holdHeld(b.escrowHold).held, false, 'confirmed trade hold was not released');
    });

    await pin('two concurrent same-buyer generic trades get distinct per-trade hold ids', async () => {
        marketMod.clearState();
        budget('holdid-generic-buyer', 100);
        const listed = await marketMod.list(
            'service',
            { title: 'holdid-generic', price: 5, seller: 'holdid-generic-seller', supply: Infinity },
            { agentId: 'holdid-generic-seller', consentGiven: true }
        );
        const listingId = listed.id || listed.listingId || (listed.listing && listed.listing.id);
        assert(listingId, 'listing refused: ' + JSON.stringify(listed).slice(0, 160));
        const ctx = { agentId: 'holdid-generic-buyer', consentGiven: true };
        const [t1, t2] = await Promise.all([
            marketMod.trade(listingId, 'holdid-generic-buyer', ctx),
            marketMod.trade(listingId, 'holdid-generic-buyer', ctx)
        ]);
        assert(t1 && !t1.error, 'first generic trade refused: ' + JSON.stringify(t1).slice(0, 160));
        assert(t2 && !t2.error, 'second generic trade refused: ' + JSON.stringify(t2).slice(0, 160));
        assert.notStrictEqual(t1.id, t2.id, 'two generic trades shared a trade id');
        assert.notStrictEqual(t1.holdId, t2.holdId, 'two generic trades shared an escrow hold id');
        assert.strictEqual(t1.holdId, 'trade:' + t1.id, 'generic hold id is not derived from the trade id');
        assert.strictEqual(t2.holdId, 'trade:' + t2.id, 'generic hold id is not derived from the trade id');
        assert.strictEqual(marketMod.getTrade(t1.id).holdId, t1.holdId, 'generic trade row lost its hold id');
        assert.strictEqual(marketMod.getTrade(t2.id).holdId, t2.holdId, 'generic trade row lost its hold id');
        assert.strictEqual(t1.debit && t1.debit.amount, 5, 'first trade debit lost');
        assert.strictEqual(t2.debit && t2.debit.amount, 5, 'second trade debit lost');
        const esc = freshEscrow();
        assert.strictEqual(esc.checkHold(t1.holdId).held, false, 'first generic hold leaked');
        assert.strictEqual(esc.checkHold(t2.holdId).held, false, 'second generic hold leaked');
    });

    await pin('control: one skill buy still opens and closes its own hold', async () => {
        marketMod.clearState();
        budget('holdid-control-buyer', 50);
        const listed = await marketMod.listSkill(
            { title: 'holdid-control', payloadKind: 'text', price: 10 },
            { agentId: 'holdid-control-seller', consentGiven: true }
        );
        assert(listed.listed === true, JSON.stringify(listed).slice(0, 160));
        const bought = await marketMod.buySkill(listed.listingId, 'holdid-control-buyer', {
            agentId: 'holdid-control-buyer', consentGiven: true
        });
        assert(bought.bought === true, JSON.stringify(bought).slice(0, 160));
        assert.strictEqual(bought.escrowHold, 'skill:' + bought.tradeId, 'hold id is not per-trade');
        assert.strictEqual(holdHeld(bought.escrowHold).held, true, 'normal buy hold is not live');
        await marketMod.deliverSkill(bought.tradeId, 'control payload', { agentId: 'holdid-control-seller' });
        const settled = await marketMod.settleSkill(bought.tradeId, 'confirm', { agentId: 'holdid-control-buyer' });
        assert(settled.settled === true, JSON.stringify(settled).slice(0, 160));
        assert.strictEqual(holdHeld(bought.escrowHold).held, false, 'normal buy hold leaked');
    });

    console.log(`\n=== market hold-id uniqueness: ${passed} passed, ${failed} failed ===`);
    process.exit(failed ? 1 : 0);
}

main().catch((e) => {
    console.error('SUITE ERROR:', e && e.stack || e);
    process.exit(1);
});
