#!/usr/bin/env node
// Hermetic: this suite owns its brain; the operator's active brain is never touched.
require('./scratch-brain').scratchBrain('rb-settlement-r54');

/**
 * Audit round 54 — settlement's PARTNER-side replay (lib/settlement.js)
 *
 * Round 50 fixed the owner's re-ack after the listing gates; the partner half
 * of the idempotency promise was still broken:
 *
 *   R54-1  two identical sendInvoice() calls for one settlementId debited the
 *          buyer twice (measured spent 12 -> 24) while the owner held ONE claim
 *   R54-2  two CONCURRENT sends for one settlementId raced the same way
 *
 * Controls (must hold both pre- and post-fix): two DIFFERENT settlementIds
 * still debit twice, and a settlement that timed out (and was unwound) can be
 * retried with the same id — a failed attempt must not be remembered as paid.
 *
 * Harness: the twin in-process bus pattern from tests/audit-round50-settlement.test.js.
 *
 * Run: node tests/audit-round54-settreplay.test.js
 */

const path = require('path');
const fs = require('fs');

const ROOT = path.resolve(__dirname, '..');
const { brainPath } = require('./brain-path');
const results = { passed: 0, failed: 0 };

function test(name, fn) {
    return Promise.resolve()
        .then(fn)
        .then(() => {
            results.passed++;
            console.log(`  \u2713 ${name}`);
        })
        .catch((e) => {
            results.failed++;
            console.log(`  \u2717 ${name}: ${e.message.split('\n')[0]}`);
        });
}

function assert(cond, msg) { if (!cond) throw new Error(msg || 'assertion failed'); }
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

require(path.join(ROOT, 'lib', 'sandbox')).defaultSandbox.setCapabilities({
    canRead: true, canWrite: true, canNetwork: true, canTrade: true, canSpawn: true
});

// Clean brain state BEFORE requiring modules (load-on-init races rm).
fs.rmSync(brainPath('state'), { recursive: true, force: true });
fs.rmSync(brainPath('orgchart'), { recursive: true, force: true });

const crewBusMod = require(path.join(ROOT, 'lib', 'crew-bus'));
const settlement = require(path.join(ROOT, 'lib', 'settlement'));
const market = require(path.join(ROOT, 'lib', 'market'));
const escrowMod = require(path.join(ROOT, 'lib', 'escrow'));
const registry = require(path.join(ROOT, 'lib', 'node-registry'));

const SECRET = 'r54-settlement-secret';
const ownerBus = crewBusMod.createBus();
const partnerBus = crewBusMod.createBus();
const partnerEscrow = () => new escrowMod.Escrow();

function stubDeliver(sourceBus, targetBus) {
    const targetName = targetBus.status().name;
    sourceBus.send = async (nodeName, type, payload) => {
        if (nodeName !== targetName) throw new Error('Unknown crew node: ' + nodeName);
        const env = { event: 'crew.' + type, from: sourceBus.status().name, type, payload, ts: Date.now(), nonce: Math.random() };
        const handler = targetBus._state.dispatchers.get(type);
        if (handler) handler(env);
        return { ok: true, handlers: handler ? 1 : 0 };
    };
}

async function main() {
    console.log('\n\ud83e\uddfe AUDIT ROUND 54 — SETTLEMENT PARTNER REPLAY\n');

    ownerBus.configure({ name: 'nova-crew', port: 51, secret: SECRET, agentId: 'nova-lead' });
    partnerBus.configure({ name: 'buffy-labs', port: 52, secret: SECRET, agentId: 'buffy-lead' });
    ownerBus.registerNode({ name: 'buffy-labs', url: 'http://127.0.0.1:52', secret: SECRET });
    partnerBus.registerNode({ name: 'nova-crew', url: 'http://127.0.0.1:51', secret: SECRET });
    settlement.install(ownerBus);
    settlement.install(partnerBus);
    stubDeliver(ownerBus, partnerBus);
    stubDeliver(partnerBus, ownerBus);

    registry.clearState();
    registry.register({ id: 'nova-lead', name: 'nova-crew', host: '127.0.0.1', port: 51 });
    registry.register({ id: 'buffy-lead', name: 'buffy-labs', host: '127.0.0.1', port: 52 });

    const listing = await market.list('knowledge', {
        title: 'r54 settlement replay', summary: 'round-54 replay pins',
        seller: 'nova-lead', price: 12
    }, { agentId: 'nova-lead', consentGiven: true });
    assert(!listing.error, 'listing failed: ' + JSON.stringify(listing));
    partnerEscrow().setBudgetLimit('buffy-lead', 1000);

    const spent = () => partnerEscrow().getBudget('buffy-lead').spent;
    const makeInv = () => settlement.makeInvoice({
        listingId: listing.id, price: 12, buyer: 'buffy-lead', seller: 'nova-lead', topic: 'r54'
    });

    // ---------------------------------------------------------------- R54-1
    await test('R54-1: a replay of a settled settlementId never debits the buyer twice', async () => {
        const inv = makeInv();
        const first = await settlement.sendInvoice(partnerBus, 'nova-crew', inv);
        assert(first.settled === true, 'setup settle failed: ' + JSON.stringify(first));
        const afterFirst = spent();
        assert(afterFirst === 12, 'the first settle did not debit exactly once: ' + afterFirst);

        const second = await settlement.sendInvoice(partnerBus, 'nova-crew', inv);
        assert(spent() === afterFirst,
            'the replay debited the buyer again: spent ' + afterFirst + ' -> ' + spent());
        assert(second.duplicate === true, 'the replay did not name itself a duplicate: ' + JSON.stringify(second));
        assert(second.settled === true, 'the replay did not return the recorded outcome: ' + JSON.stringify(second));
        assert(second.record && second.record.id === inv.settlementId, 'the replay did not carry the record');
        assert(settlement.list().filter((s) => s.id === inv.settlementId).length === 1,
            'the replay created a second claim');
    });

    // ---------------------------------------------------------------- R54-2
    await test('R54-2: two concurrent sends for one settlementId debit once and share the outcome', async () => {
        const inv = makeInv();
        const before = spent();
        const [a, b] = await Promise.all([
            settlement.sendInvoice(partnerBus, 'nova-crew', inv),
            settlement.sendInvoice(partnerBus, 'nova-crew', inv)
        ]);
        assert(spent() === before + 12,
            'the concurrent pair debited ' + (spent() - before) + ' instead of 12');
        assert(a.settled === true && b.settled === true, 'one of the concurrent sends did not settle: ' +
            JSON.stringify([a, b]));
        assert([a, b].filter((r) => r.duplicate === true).length === 1,
            'exactly one of the pair must be the duplicate: ' + JSON.stringify([a.duplicate, b.duplicate]));
        assert(settlement.list().filter((s) => s.id === inv.settlementId).length === 1,
            'the concurrent pair created two claims');
    });

    // ---------------------------------------------------------------- control
    await test('CONTROL: two different settlementIds still debit twice', async () => {
        const before = spent();
        const one = makeInv();
        const two = makeInv();
        assert(one.settlementId !== two.settlementId, 'fixture reused an id');
        const r1 = await settlement.sendInvoice(partnerBus, 'nova-crew', one);
        const r2 = await settlement.sendInvoice(partnerBus, 'nova-crew', two);
        assert(r1.settled === true && r2.settled === true, 'a distinct settlement failed: ' + JSON.stringify([r1, r2]));
        assert(!r1.duplicate && !r2.duplicate, 'a distinct settlement was mislabelled a duplicate');
        assert(spent() === before + 24, 'two distinct settlements did not debit 24: ' + (spent() - before));
    });

    // ---------------------------------------------------------------- control
    await test('CONTROL: a timed-out settlement can be retried with the same id', async () => {
        const inv = makeInv();
        const before = spent();
        // Make the wire leg go nowhere: the send succeeds but no reply arrives.
        const realSend = partnerBus.send;
        partnerBus.send = async () => ({ ok: true, handlers: 0 });
        let timedOut;
        try {
            timedOut = await settlement.sendInvoice(partnerBus, 'nova-crew', inv, { timeoutMs: 30 });
        } finally {
            partnerBus.send = realSend;
        }
        await wait(50);
        assert(timedOut.settled === false && timedOut.reason === 'timeout',
            'the pin did not produce a timeout: ' + JSON.stringify(timedOut));
        assert(spent() === before, 'the timed-out settlement was not unwound: spent ' + (spent() - before));

        const retried = await settlement.sendInvoice(partnerBus, 'nova-crew', inv);
        assert(retried.settled === true && retried.duplicate !== true,
            'a failed settlement id was remembered as paid: ' + JSON.stringify(retried));
        assert(spent() === before + 12, 'the retry did not debit exactly once: ' + (spent() - before));
    });

    console.log('\n' + results.passed + ' passed, ' + results.failed + ' failed');
    process.exit(results.failed ? 1 : 0);
}

main().catch((e) => {
    console.error('suite crashed:', e && e.stack || e);
    process.exit(1);
});
