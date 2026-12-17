#!/usr/bin/env node
'use strict';
// Hermetic: this suite owns its brain; the operator's active brain is never touched.
require('./scratch-brain').scratchBrain('rb-audit-r20-market');

/**
 * Audit round 20 pins — the money lanes.
 *
 * Run from the repo root with VANT_BRAIN unset:
 *   node tests/audit-round20-market.test.js
 *
 *   R20-M1   a governance-REFUSED trade moved the seller's and the buyer's
 *            reputation before the verdict (measured: 20 refused trades moved
 *            the caller 0.5 -> 0.9 and the named victim 0.5 -> 0.3, flipping
 *            trust.can(victim,'trade') to false)
 *   R20-M1b  market.trade() had no self-trade guard: the seller could buy their
 *            own listing (a wash trade that manufactures settled sales)
 *   R20-M2   one escrow approval authorized TWO consumptions (read/delete in
 *            memory, write afterwards = two lock sections; two hydrated
 *            holders each burned the same row). The fix records the burn, so
 *            a reuse now answers the typed `spent` refusal (vant#564).
 *   R20-M3   the spend ledger recorded `spent > limit` (no affordability check
 *            at the debit moment; settleSkill('confirm') debited after the
 *            fact)
 *   R20-M4   two concurrent trades both passed the same `available >= cost`
 *            read and both debited, ending at {spent:20, limit:10}
 *   R20-C1   CONTROL: one trade inside the budget still settles and debits
 *            exactly once (a fix must not over-tighten the ordinary path)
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
    console.error('\nTIMEOUT: audit-round20-market exceeded 90s');
    process.exit(2);
}, 90000);
killer.unref();

async function main() {
    console.log('\n\ud83e\uddf1 AUDIT ROUND 20 PINS (money lanes)\n');

    require(path.join(ROOT, 'lib', 'sandbox')).defaultSandbox.setCapabilities({
        canRead: true, canWrite: true, canNetwork: true, canTrade: true, canSpawn: true
    });

    const market = require(path.join(ROOT, 'lib', 'market'));
    const escrowMod = require(path.join(ROOT, 'lib', 'escrow'));
    let trust = null;
    try { trust = require(path.join(ROOT, 'lib', 'trust')); } catch (e) { trust = null; }

    const CONSENT = (who) => ({ agentId: who, consentGiven: true });

    async function listFor(seller, price, supply) {
        const data = { title: 'r20 listing ' + seller + ' ' + String(price), summary: 'round 20 pin', seller, price };
        if (supply !== undefined) data.supply = supply;
        const listing = await market.list('knowledge', data, CONSENT(seller));
        assert(listing && !listing.error && listing.id, 'list failed: ' + JSON.stringify(listing));
        return listing;
    }

    const escrowInstance = (opts) => (opts ? new escrowMod.Escrow(opts) : new escrowMod.Escrow());

    // ---------------------------------------------------------------- R20-M1

    await check('R20-M1: a governance-refused trade moves NO reputation', async () => {
        if (!trust) throw new Error('trust module unavailable — pin cannot grade reputation');
        const seller = 'r20-m1-seller';
        const buyer = 'r20-m1-victim';
        const before = { seller: trust.getScore(seller), buyer: trust.getScore(buyer) };
        const listing = await listFor(seller, 5);
        // No consentGiven on purpose: governance refuses the trade.
        const refused = await market.trade(listing.id, buyer);
        assert(refused && refused.error, 'precondition: the trade was not refused: ' + JSON.stringify(refused));
        // (round 108) The consent gate is part of governance; its refusal now
        // names the missing flag (E_MARKET_CONSENT) rather than saying
        // "Governance: ...". Either wording is the governance verdict.
        assert(/governance|consent/i.test(refused.error), 'precondition: refusal is not the governance verdict: ' + refused.error);
        const after = { seller: trust.getScore(seller), buyer: trust.getScore(buyer) };
        assert(after.seller === before.seller,
            'the REFUSED trade still paid the seller reputation: ' + before.seller + ' -> ' + after.seller);
        assert(after.buyer === before.buyer,
            'the REFUSED trade still docked the buyer reputation: ' + before.buyer + ' -> ' + after.buyer);
    });

    // --------------------------------------------------------------- R20-M1b

    await check('R20-M1b: the seller cannot buy their own listing (wash trade refused)', async () => {
        const seller = 'r20-self-seller';
        const listing = await listFor(seller, 3);
        const self = await market.trade(listing.id, seller, CONSENT(seller));
        assert(self && self.code === 'E_MARKET_SELF_TRADE',
            'a self-trade was not refused with its own code: ' + JSON.stringify(self).slice(0, 240));
        const fresh = await market.get(listing.id);
        assert(fresh && fresh.trades === 0, 'the refused self-trade consumed the listing: ' + JSON.stringify(fresh && fresh.trades));
    });

    // ---------------------------------------------------------------- R20-M2

    await check('R20-M2: one approval authorizes exactly ONE consumption (two hydrated holders)', async () => {
        // Mint + grant on PERSISTED instances (an explicit save(), the shape
        // the door/traveler lane uses: one instance mints, a different one
        // consumes). Persisting here keeps this pin independent of the
        // mint-time persistence fix, so the pre-fix failure names the double
        // burn itself rather than a lost row.
        const e0 = escrowInstance({ approvalRequired: ['escrow-release:*'] });
        const req = e0.requestApproval('escrow-release:r20-pin', 'round 20 single-use');
        assert(req && req.approvalId, 'mint failed: ' + JSON.stringify(req));
        e0.save();
        const granter = escrowInstance({ approvalRequired: ['escrow-release:*'] });
        const granted = granter.approve(req.approvalId, 'operator-a');
        assert(granted && granted.approved === true, 'approve failed: ' + JSON.stringify(granted));
        granter.save();

        // Two holders that hydrate BEFORE any burn: the pre-fix shape.
        const a = escrowInstance({ approvalRequired: ['escrow-release:*'] });
        const b = escrowInstance({ approvalRequired: ['escrow-release:*'] });
        const first = a.consumeApproval(req.approvalId, 'escrow-release:r20-pin');
        const second = b.consumeApproval(req.approvalId, 'escrow-release:r20-pin');
        assert(first && first.approved === true, 'the first consumption was refused: ' + JSON.stringify(first));
        assert(second && second.approved === false,
            'ONE approval authorized TWO consumptions: ' + JSON.stringify(second));
        // (vant#564) The refusal is typed: a burned id answers `spent` with
        // E_APPROVAL_SPENT (the burn is now recorded, so the why is named), not
        // the older bare `not_found`. The single-use law is the refusal itself.
        assert(second.reason === 'spent' && second.code === 'E_APPROVAL_SPENT',
            'the second consumption did not answer the typed spent refusal: ' + JSON.stringify(second));

        // CONTROL half: a third, freshly hydrated holder is refused too.
        const c = escrowInstance({ approvalRequired: ['escrow-release:*'] });
        const third = c.consumeApproval(req.approvalId, 'escrow-release:r20-pin');
        assert(third && third.approved === false && (third.reason === 'spent' || third.reason === 'not_found'),
            'the burned approval resurrected from disk: ' + JSON.stringify(third));
    });

    // ---------------------------------------------------------------- R20-M3

    await check('R20-M3: the spend ledger never records spent > limit', async () => {
        const who = 'r20-m3-buyer';
        const seed = escrowInstance({ defaultBudget: 10 });
        seed.setBudget(who, 10);
        const first = escrowInstance({ defaultBudget: 10 }).recordSpend(who, 10);
        assert(first && first.recorded === true, 'the funded spend was refused: ' + JSON.stringify(first));
        const over = escrowInstance({ defaultBudget: 10 }).recordSpend(who, 5);
        assert(over && over.recorded === false,
            'an over-budget debit was recorded: ' + JSON.stringify(over));
        assert(over.code === 'E_BUDGET_EXCEEDED', 'the over-budget refusal lost its code: ' + JSON.stringify(over));
        const row = escrowInstance().getBudget(who);
        assert(row.spent === 10 && row.spent <= row.limit,
            'the ledger holds an impossible row: ' + JSON.stringify(row));
    });

    // ---------------------------------------------------------------- R20-M4

    await check('R20-M4: two concurrent trades cannot both spend the same credit', async () => {
        const buyer = 'r20-m4-buyer';
        escrowInstance({ defaultBudget: 10 }).setBudget(buyer, 10);
        const l1 = await listFor('r20-m4-seller', 10, Infinity);
        const l2 = await listFor('r20-m4-seller', 10, Infinity);
        const [t1, t2] = await Promise.all([
            market.trade(l1.id, buyer, CONSENT(buyer)),
            market.trade(l2.id, buyer, CONSENT(buyer))
        ]);
        const settled = [t1, t2].filter((t) => t && !t.error).length;
        assert(settled === 1,
            'both concurrent trades settled against one limit: ' + JSON.stringify([t1, t2]).slice(0, 320));
        const row = escrowInstance().getBudget(buyer);
        assert(row.spent === 10, 'the ledger spent more than the one trade it settled: ' + JSON.stringify(row));
        assert(row.spent <= row.limit, 'spent exceeded limit: ' + JSON.stringify(row));
    });

    // ---------------------------------------------------------------- R20-C1

    await check('R20-C1 CONTROL: one in-budget trade still settles and debits exactly once', async () => {
        const buyer = 'r20-c1-buyer';
        escrowInstance({ defaultBudget: 10 }).setBudget(buyer, 10);
        const listing = await listFor('r20-c1-seller', 4);
        const trade = await market.trade(listing.id, buyer, CONSENT(buyer));
        assert(trade && !trade.error, 'the ordinary trade was refused: ' + JSON.stringify(trade).slice(0, 240));
        assert(trade.debit && trade.debit.amount === 4, 'the debit did not land: ' + JSON.stringify(trade.debit));
        const row = escrowInstance().getBudget(buyer);
        assert(row.spent === 4, 'the debit was applied more than once: ' + JSON.stringify(row));
    });

    console.log('\n--- RESULTS ---');
    console.log('  Passed:  ' + passed);
    console.log('  Failed:  ' + failures.length);
    if (failures.length) {
        for (const f of failures) console.log('   ! ' + f);
    }
    process.exit(failures.length > 0 ? 1 : 0);
}

main().catch((e) => {
    console.error('SUITE CRASH: ' + (e && e.stack ? e.stack : e));
    process.exit(2);
});
