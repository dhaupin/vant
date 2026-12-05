#!/usr/bin/env node
'use strict';
// Hermetic: this suite owns its brain; the operator's active brain is never touched.
require('./scratch-brain').scratchBrain('rb-audit-r22-settle');

/**
 * Audit round 22 pins — the SKILL settlement refusals (round-20 money fixes,
 * graded through the productized skill surface rather than the classic one).
 *
 * Run from the repo root with VANT_BRAIN unset:
 *   node tests/audit-round22-settle.test.js
 *
 *   R22-S1  a seller cannot buy their own skill listing, and the refusal lands
 *           BEFORE any reservation or escrow hold (the scarce unit is still
 *           sellable to a real buyer afterwards)
 *   R22-S2  `skill-settle confirm` with an exhausted budget refuses with
 *           E_BUDGET_EXCEEDED, leaves the trade delivered with no debit, and
 *           never records spent > limit; the still-live hold can then be
 *           honestly refuted
 *   R22-S3  a refute releases the hold with NO debit and never moves the
 *           seller's reputation UP (the honest no-positive path)
 *   R22-S4  CONTROL: an ordinary in-budget buy → deliver → confirm still
 *           settles, debits exactly once, and moves reputation once
 *
 * Codes asserted here were read from lib/market.js / lib/escrow.js, not
 * guessed: buySkill answers E_SKILL_SELF_BUY (the skill surface's own guard;
 * E_MARKET_SELF_TRADE is the classic market.trade() guard), and settleSkill
 * forwards the debit refusal's own code.
 */

const path = require('path');
const ROOT = path.resolve(__dirname, '..');

let passed = 0;
const failures = [];

async function check(name, fn) {
    try {
        await fn();
        passed++;
        console.log('  \u2713 ' + name);
    } catch (e) {
        failures.push(name + ': ' + (e && e.message ? e.message : e));
        console.log('  \u2717 ' + name + ': ' + (e && e.message ? e.message.split('\n')[0] : e));
    }
}

function assert(cond, msg) { if (!cond) throw new Error(msg || 'assertion failed'); }

const killer = setTimeout(() => {
    console.error('\nTIMEOUT: audit-round22-settle exceeded 90s');
    process.exit(2);
}, 90000);
killer.unref();

async function main() {
    console.log('\n\ud83e\uddf1 AUDIT ROUND 22 PINS (skill settlement refusals)\n');

    require(path.join(ROOT, 'lib', 'sandbox')).defaultSandbox.setCapabilities({
        canRead: true, canWrite: true, canTrade: true, canSpawn: true
    });

    const market = require(path.join(ROOT, 'lib', 'market'));
    const escrowMod = require(path.join(ROOT, 'lib', 'escrow'));
    const trust = require(path.join(ROOT, 'lib', 'trust'));
    const config = require(path.join(ROOT, 'lib', 'config'));

    config.set('market.skillsEnabled', true);

    const escrow = () => (escrowMod.create ? escrowMod.create() : new escrowMod.Escrow());
    const setBudget = (who, limit) => { const e = escrow(); if (e.setBudget) e.setBudget(who, limit); return e; };
    const CONSENT = (who) => ({ agentId: who, consentGiven: true });

    async function listSkillFor(seller, price, supply) {
        const data = { title: 'r22 skill ' + seller + ' ' + String(price), payloadKind: 'text', price };
        if (supply !== undefined) data.supply = supply;
        const listed = await market.listSkill(data, CONSENT(seller));
        assert(listed && listed.listed === true,
            'listSkill failed: ' + JSON.stringify(listed).slice(0, 200));
        return listed;
    }

    // ---------------------------------------------------------------- R22-S1

    await check('R22-S1: the seller cannot buy their own skill listing (before any hold)', async () => {
        market.clearState();
        const seller = 'r22-s1-seller';
        setBudget(seller, 20);
        // A SCARCE unit: if the refused self-buy had reserved anything, the
        // real buyer's purchase below would answer E_SKILL_SOLD_OUT.
        const listed = await listSkillFor(seller, 3, 1);

        const self = await market.buySkill(listed.listingId, seller, CONSENT(seller));
        assert(self && self.code === 'E_SKILL_SELF_BUY',
            'a self-buy was not refused with the skill surface\'s own code: ' +
            JSON.stringify(self).slice(0, 240));
        assert(!self.tradeId, 'the refused self-buy minted a trade row: ' + JSON.stringify(self).slice(0, 200));

        // The unit is untouched: a different buyer takes it.
        const buyer = 'r22-s1-buyer';
        setBudget(buyer, 20);
        const bought = await market.buySkill(listed.listingId, buyer, CONSENT(buyer));
        assert(bought && bought.bought === true,
            'the refused self-buy consumed the scarce unit: ' + JSON.stringify(bought).slice(0, 240));
    });

    // ---------------------------------------------------------------- R22-S2

    await check('R22-S2: confirm against an exhausted budget refuses and never records spent > limit', async () => {
        market.clearState();
        const price = 10;
        const buyer = 'r22-s2-buyer';
        const seller = 'r22-s2-seller';
        setBudget(buyer, price);
        const listed = await listSkillFor(seller, price);

        // BUY: a hold, no money moved (the round-20 hold contract).
        const bought = await market.buySkill(listed.listingId, buyer, CONSENT(buyer));
        assert(bought && bought.bought === true, 'buy failed: ' + JSON.stringify(bought).slice(0, 200));
        const held = escrow().getBudget(buyer);
        assert(held.spent === 0, 'buy debited before delivery: ' + JSON.stringify(held));

        // Spend the whole headroom elsewhere while the hold is open: a hold
        // reserves nothing, so the later confirm is what meets the wall.
        const elsewhere = escrow().recordSpend(buyer, price);
        assert(elsewhere && elsewhere.recorded === true,
            'the parallel spend was refused (pin setup is wrong): ' + JSON.stringify(elsewhere));

        await market.deliverSkill(bought.tradeId, 'the deliverable', CONSENT(seller));
        const settled = await market.settleSkill(bought.tradeId, 'confirm', CONSENT(buyer));

        assert(settled && settled.settled !== true,
            'confirm SETTLED against an exhausted budget: ' + JSON.stringify(settled).slice(0, 240));
        assert(settled.code === 'E_BUDGET_EXCEEDED',
            'the debit refusal lost its code: ' + JSON.stringify(settled).slice(0, 240));

        const row = escrow().getBudget(buyer);
        assert(row.spent === price && row.spent <= row.limit,
            'the ledger recorded an impossible row: ' + JSON.stringify(row));

        const trade = market.getTrade(bought.tradeId);
        assert(trade && trade.skillState === 'delivered',
            'the refused confirm terminalised the trade: ' + JSON.stringify(trade && trade.skillState));
        assert(!trade.debit, 'the refused confirm recorded a debit: ' + JSON.stringify(trade.debit));

        // The hold is still live, so the honest exit remains open.
        const refuted = await market.settleSkill(bought.tradeId, 'refute', CONSENT(buyer));
        assert(refuted && refuted.settled === true,
            'a still-live hold could not be refuted after a refused confirm: ' + JSON.stringify(refuted).slice(0, 240));
        assert(!market.getTrade(bought.tradeId).debit, 'the refute debited after refusing to confirm');
    });

    // ---------------------------------------------------------------- R22-S3

    await check('R22-S3: a refute releases the hold with no debit and never a positive record', async () => {
        market.clearState();
        const price = 6;
        const seller = 'r22-s3-seller';
        const buyer = 'r22-s3-buyer';
        setBudget(buyer, 20);
        const before = trust.getScore(seller);

        const listed = await listSkillFor(seller, price, 1);
        const bought = await market.buySkill(listed.listingId, buyer, CONSENT(buyer));
        assert(bought && bought.bought === true, 'buy failed: ' + JSON.stringify(bought).slice(0, 200));
        await market.deliverSkill(bought.tradeId, 'not what was promised', CONSENT(seller));

        const refuted = await market.settleSkill(bought.tradeId, 'refute', CONSENT(buyer));
        assert(refuted && refuted.settled === true, 'refute refused: ' + JSON.stringify(refuted).slice(0, 240));
        assert(!market.getTrade(bought.tradeId).debit, 'the refute DEBITED the buyer');

        // The hold is gone: the buyer's full headroom is spendable again.
        const row = escrow().getBudget(buyer);
        assert(row.spent === 0, 'the refute left a debit behind: ' + JSON.stringify(row));
        const rich = escrow().canSpend(buyer, 20);
        assert(rich && rich.allowed === true, 'the refute did not release the hold: ' + JSON.stringify(rich));

        // Reputation may fall (the negative feed) but must never rise here.
        const after = trust.getScore(seller);
        assert(typeof after === 'number' && after <= before,
            'a refuted sale RAISED the seller reputation: ' + before + ' -> ' + after);

        // Supply restored: the single unit is buyable again.
        const second = 'r22-s3-buyer-2';
        setBudget(second, 20);
        const again = await market.buySkill(listed.listingId, second, CONSENT(second));
        assert(again && again.bought === true, 'the refute did not restore the scarce unit: ' + JSON.stringify(again).slice(0, 200));
    });

    // ---------------------------------------------------------------- R22-S4

    await check('R22-S4 CONTROL: an in-budget confirm still settles and debits exactly once', async () => {
        market.clearState();
        const price = 4;
        const seller = 'r22-s4-seller';
        const buyer = 'r22-s4-buyer';
        setBudget(buyer, 10);
        const before = trust.getScore(seller);
        const listed = await listSkillFor(seller, price);

        const bought = await market.buySkill(listed.listingId, buyer, CONSENT(buyer));
        assert(bought && bought.bought === true, 'buy failed: ' + JSON.stringify(bought).slice(0, 200));
        await market.deliverSkill(bought.tradeId, 'the deliverable', CONSENT(seller));

        const settled = await market.settleSkill(bought.tradeId, 'confirm', CONSENT(buyer));
        assert(settled && settled.settled === true,
            'an ordinary in-budget confirm was refused: ' + JSON.stringify(settled).slice(0, 240));
        const trade = market.getTrade(bought.tradeId);
        assert(trade && trade.debit && trade.debit.amount === price,
            'the trade row does not carry the debit: ' + JSON.stringify(trade && trade.debit));

        const row = escrow().getBudget(buyer);
        assert(row.spent === price, 'the debit landed more than once: ' + JSON.stringify(row));

        const after = trust.getScore(seller);
        assert(typeof after === 'number' && after > before,
            'the confirmed sale did not move the seller reputation up once: ' + before + ' -> ' + after);

        // Double settlement stays refused (the money path's one-shot law).
        const again = await market.settleSkill(bought.tradeId, 'confirm', CONSENT(buyer));
        assert(again && again.code === 'E_SKILL_ALREADY_SETTLED',
            'a second confirm was not refused: ' + JSON.stringify(again).slice(0, 200));
    });

    market.clearState();
    config.set('market.skillsEnabled', false);

    console.log('\n--- RESULTS ---');
    console.log('  Passed:  ' + passed);
    console.log('  Failed:  ' + failures.length);
    if (failures.length) for (const f of failures) console.log('   ! ' + f);
    process.exit(failures.length > 0 ? 1 : 0);
}

main().catch((e) => {
    console.error('SUITE CRASH: ' + (e && e.stack ? e.stack : e));
    process.exit(2);
});
