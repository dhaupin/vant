#!/usr/bin/env node
'use strict';
// Hermetic: this suite owns its brain; the operator's active brain is never touched.
require('./scratch-brain').scratchBrain('r55-marketmoney');

/**
 * Market money truth: the DURABLE write is awaited (lib/market.js, round 55)
 *
 * `stateStore.persistMerged` is async. `_persistChecked()` called it, caught a
 * synchronous throw, and answered `{ok:true}` - so a REFUSED write that resolved
 * `false` was never observed and the money path reported a settlement over a
 * ledger that did not contain it. The round-20 fault pins inject a synchronous
 * throw, which is why they passed; this suite injects the real shape (an async
 * refusal) and grades the answer.
 *
 *   P1  buy with an async-refused write: no trade, hold released, typed code
 *   P2  settle confirm with an async-refused write: no debit, typed code
 *   P3  no unhandled rejection from the awaited write
 *   P4  control: a landed write still settles (holds both ways)
 *
 * Run: node tests/audit-round55-marketmoney.test.js
 */

const assert = require('assert');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const marketMod = require(path.join(ROOT, 'lib', 'market'));
const escrow = require(path.join(ROOT, 'lib', 'escrow'));
const config = require(path.join(ROOT, 'lib', 'config'));
const stateStore = require(path.join(ROOT, 'lib', 'state-store'));
require(path.join(ROOT, 'lib', 'sandbox')).defaultSandbox.setCapabilities({
    canRead: true, canWrite: true, canTrade: true, canSpawn: true
});
config.set('market.skillsEnabled', true);

let passed = 0, failed = 0;
const unhandled = [];
process.on('unhandledRejection', (e) => {
    unhandled.push((e && e.message) || String(e));
});

function pin(name, okFlag, detail) {
    if (okFlag) { passed++; console.log('  \u2713 ' + name); }
    else { failed++; console.log('  \u2717 ' + name + ': ' + detail); }
}
async function run(name, fn) {
    try {
        await fn();
        pin(name, true);
    } catch (e) {
        pin(name, false, (e && e.message ? e.message : String(e)).split('\n')[0]);
    }
}

function budget(agent, amount) {
    const esc = escrow.create ? escrow.create() : new escrow.Escrow();
    if (esc.setBudget) esc.setBudget(agent, amount);
    return esc;
}
function canSpend(agent, probe) {
    const esc = escrow.create ? escrow.create() : new escrow.Escrow();
    return esc.canSpend(agent, probe);
}
async function delivered(price, buyer, tag) {
    budget(buyer, 200);
    const listed = await marketMod.listSkill(
        { title: tag, payloadKind: 'text', price },
        { agentId: tag + '-seller', consentGiven: true }
    );
    assert(listed && listed.listingId, 'listing refused: ' + JSON.stringify(listed));
    const bought = await marketMod.buySkill(listed.listingId, buyer, { agentId: buyer, consentGiven: true });
    assert(bought && bought.bought === true, 'buy refused: ' + JSON.stringify(bought));
    const deliveredRow = await marketMod.deliverSkill(bought.tradeId, 'the deliverable', { agentId: tag + '-seller' });
    assert(deliveredRow && deliveredRow.delivered !== false, 'delivery refused: ' + JSON.stringify(deliveredRow));
    return { listingId: listed.listingId, tradeId: bought.tradeId, holdId: bought.escrowHold };
}
/** Replace a collaborator with an ASYNC refusal and always put it back. */
async function asyncRefusal(body) {
    const real = stateStore.persistMerged;
    stateStore.persistMerged = () => Promise.resolve(false);
    try {
        return await body();
    } finally {
        stateStore.persistMerged = real;
    }
}

async function main() {
    console.log('\n\ud83d\udcb0 ROUND 55 MARKET MONEY: the durable write is awaited\n');

    // ------------------------------------------------------------------ P1
    await run('P1 a buy whose write resolves false is refused and its hold released', async () => {
        marketMod.clearState();
        budget('p1-buyer', 100);
        const listed = await marketMod.listSkill(
            { title: 'p1-skill', payloadKind: 'text', price: 60 },
            { agentId: 'p1-seller', consentGiven: true }
        );
        assert(listed && listed.listingId, 'listing refused: ' + JSON.stringify(listed));
        const out = await asyncRefusal(() => marketMod.buySkill(
            listed.listingId, 'p1-buyer', { agentId: 'p1-buyer', consentGiven: true }
        ));
        assert(out && out.bought !== true, 'a buy over a refused write reported a purchase: ' + JSON.stringify(out));
        assert.strictEqual(out.code, 'E_MARKET_PERSIST', 'expected E_MARKET_PERSIST, got ' + JSON.stringify(out));
        const headroom = canSpend('p1-buyer', 60);
        assert.strictEqual(headroom.allowed, true, 'the escrow hold was left standing: ' + JSON.stringify(headroom));
        assert(!marketMod.getTrade(out.tradeId || ''), 'a trade row survived a refused write');
    });

    // ------------------------------------------------------------------ P2
    await run('P2 a confirm whose write resolves false moves no money and is typed', async () => {
        marketMod.clearState();
        const t = await delivered(25, 'p2-buyer', 'p2-skill');
        const out = await asyncRefusal(() => marketMod.settleSkill(t.tradeId, 'confirm', { agentId: 'p2-buyer' }));
        assert(out && out.settled !== true, 'an unrecorded settlement read as settled: ' + JSON.stringify(out));
        assert(/^E_/.test(String(out.code)), 'no typed code: ' + JSON.stringify(out));
        assert.strictEqual(out.debitApplied, false, 'debitApplied should be false: ' + JSON.stringify(out));
        const headroom = canSpend('p2-buyer', 199);
        assert.strictEqual(headroom.allowed, true, 'A DEBIT LANDED over a refused write: ' + JSON.stringify(headroom));
        const row = marketMod.getTrade(t.tradeId);
        assert(row && row.skillState !== 'settled', 'the trade row was marked settled: ' + JSON.stringify(row && row.skillState));
    });

    // ------------------------------------------------------------------ P3
    await run('P3 the awaited refusal leaves no unhandled rejection behind', async () => {
        await new Promise((r) => setTimeout(r, 50));
        assert.strictEqual(unhandled.length, 0, 'unhandled rejection(s): ' + JSON.stringify(unhandled));
    });

    // ------------------------------------------------------------------ P4
    await run('P4 control: a landed write still settles exactly once', async () => {
        marketMod.clearState();
        const t = await delivered(30, 'p4-buyer', 'p4-skill');
        const first = await marketMod.settleSkill(t.tradeId, 'confirm', { agentId: 'p4-buyer' });
        assert.strictEqual(first.settled, true, 'a clean confirm refused: ' + JSON.stringify(first));
        const headroom = canSpend('p4-buyer', 170);
        assert.strictEqual(headroom.allowed, true, 'more than one debit landed: ' + JSON.stringify(headroom));
        const again = await marketMod.settleSkill(t.tradeId, 'confirm', { agentId: 'p4-buyer' });
        assert.strictEqual(again.code, 'E_SKILL_ALREADY_SETTLED', 'a replay was not refused: ' + JSON.stringify(again));
    });

    console.log(`\n=== round 55 market money: ${passed} passed, ${failed} failed ===`);
    process.exit(failed ? 1 : 0);
}

main().catch((e) => {
    console.error('SUITE ERROR:', e && e.stack || e);
    process.exit(1);
});
