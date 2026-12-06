#!/usr/bin/env node
// Hermetic: this suite owns its brain; the operator's active brain is never touched.
require('./scratch-brain').scratchBrain('rb-settlement-r50');

/**
 * Audit round 50 — settlement's verdicts (lib/settlement.js)
 *
 * The house bug class for this round: a denied or unverifiable write read as
 * success. Four findings, each with a pin that FAILS against the pre-fix file:
 *
 *   F1  the owner acked a claim whose persist was refused
 *       (_persist() was fire-and-forget and `accepted:true` went out anyway)
 *   F2  the idempotent replay check ran AFTER the listing/scope/price gates,
 *       so a replay of an accepted invoice was refused once the listing was
 *       removed/repriced and the partner unwound a settlement the owner has
 *   F3  the unwind swallowed every refusal (`catch {}`), so a failed refund
 *       looked exactly like a completed one
 *   F4  an acceptance with no record object resolved {settled:true} and
 *       released the hold — the debit stood with no evidence it was owed
 *
 * Controls (must hold both pre- and post-fix): the happy path still settles,
 * a replay with different content is never acked, and a stranger's replay is
 * never acked.
 *
 * Harness: the twin in-process bus pattern from tests/settlement.test.js
 * (stubbed bus.send; crew-bus's own HMAC/version gates are pinned elsewhere).
 *
 * Run: node tests/audit-round50-settlement.test.js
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
const stateStore = require(path.join(ROOT, 'lib', 'state-store'));

const SECRET = 'r50-settlement-secret';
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

/** Capture (and do not deliver) what the owner node sends back. */
async function captureOwnerSends(fn) {
    const sent = [];
    const original = ownerBus.send;
    ownerBus.send = async (node, type, payload) => { sent.push({ node, type, payload }); return { ok: true, handlers: 1 }; };
    try {
        await fn();
        await wait(150); // let the async handler finish its persist + reply
    } finally {
        ownerBus.send = original;
    }
    return sent;
}

async function main() {
    console.log('\n\ud83e\uddfe AUDIT ROUND 50 — SETTLEMENT VERDICTS\n');

    ownerBus.configure({ name: 'nova-crew', port: 41, secret: SECRET, agentId: 'nova-lead' });
    partnerBus.configure({ name: 'buffy-labs', port: 42, secret: SECRET, agentId: 'buffy-lead' });
    ownerBus.registerNode({ name: 'buffy-labs', url: 'http://127.0.0.1:42', secret: SECRET });
    ownerBus.registerNode({ name: 'evil-crew', url: 'http://127.0.0.1:43', secret: SECRET });
    partnerBus.registerNode({ name: 'nova-crew', url: 'http://127.0.0.1:41', secret: SECRET });
    settlement.install(ownerBus);
    settlement.install(partnerBus);
    stubDeliver(ownerBus, partnerBus);
    stubDeliver(partnerBus, ownerBus);

    registry.clearState();
    registry.register({ id: 'nova-lead', name: 'nova-crew', host: '127.0.0.1', port: 41 });
    registry.register({ id: 'buffy-lead', name: 'buffy-labs', host: '127.0.0.1', port: 42 });
    registry.register({ id: 'crew_buffy-labs', name: 'buffy-labs', host: '127.0.0.1', port: 42, metadata: { kind: 'crew-node' } });

    const listing = await market.list('knowledge', {
        title: 'r50 settlement pin', summary: 'round-50 verdict pins',
        seller: 'nova-lead', price: 12
    }, { agentId: 'nova-lead', consentGiven: true });
    assert(!listing.error, 'listing failed: ' + JSON.stringify(listing));
    partnerEscrow().setBudgetLimit('buffy-lead', 1000);

    const makeInv = (price) => settlement.makeInvoice({
        listingId: listing.id, price, buyer: 'buffy-lead', seller: 'nova-lead', topic: 'r50'
    });

    // ---------------------------------------------------------------- F1
    await test('F1: an owner persist refusal is a REFUSAL — the partner is refunded, not told "accepted"', async () => {
        const realPersist = stateStore.persistMergedResult;
        stateStore.persistMergedResult = async () => ({ ok: false, reason: 'locked', detail: 'pin: lock held' });
        const before = partnerEscrow().getBudget('buffy-lead').spent;
        const inv = makeInv(12);
        let r;
        try {
            r = await settlement.sendInvoice(partnerBus, 'nova-crew', inv);
        } finally {
            stateStore.persistMergedResult = realPersist;
        }
        assert(r.settled === false, 'refused persist still answered settled: ' + JSON.stringify(r));
        assert(r.code === 'E_PERSIST', 'refusal did not name the persist gate: ' + JSON.stringify(r));
        assert(partnerEscrow().getBudget('buffy-lead').spent === before,
            'partner debit was not refunded after the owner refused to record the claim');
        assert(partnerEscrow().checkHold('settlement:' + inv.settlementId).held === false,
            'hold was not released after the refusal');
        const claim = settlement.get(inv.settlementId);
        assert(claim && claim.recordPersisted === false,
            'the memory-only claim is not flagged as unpersisted: ' + JSON.stringify(claim));

        // A later replay retries the write and only acks once it lands.
        const sent = await captureOwnerSends(() => {
            ownerBus._state.dispatchers.get('settle.request')({
                from: 'buffy-labs', type: 'settle.request', payload: { invoice: inv }
            });
        });
        const ack = sent.find((m) => m.type === 'settle.record');
        assert(ack && ack.payload.accepted === true, 'replay after recovery did not re-ack: ' + JSON.stringify(sent));
        assert(settlement.get(inv.settlementId).recordPersisted === undefined,
            'the unpersisted flag was not cleared once the write landed');
    });

    // ---------------------------------------------------------------- F2
    await test('F2: a replay of an accepted invoice is re-acked even after its listing is gone', async () => {
        const inv = makeInv(12);
        const first = await settlement.sendInvoice(partnerBus, 'nova-crew', inv);
        assert(first.settled === true, 'setup settle failed: ' + JSON.stringify(first));
        const spentAfter = partnerEscrow().getBudget('buffy-lead').spent;

        const realGet = market.get;
        market.get = () => null; // the listing was removed after the claim
        let sent;
        try {
            sent = await captureOwnerSends(() => {
                ownerBus._state.dispatchers.get('settle.request')({
                    from: 'buffy-labs', type: 'settle.request', payload: { invoice: inv }
                });
            });
        } finally {
            market.get = realGet;
        }
        const reply = sent.find((m) => m.type === 'settle.record');
        assert(reply, 'replay produced no reply: ' + JSON.stringify(sent));
        assert(reply.payload.accepted === true,
            'a replay of a recorded claim was refused (' + reply.payload.code + ') — the partner would unwind a settled trade');
        assert(settlement.list().filter((s) => s.id === inv.settlementId).length === 1, 'replay double-recorded the claim');
        assert(partnerEscrow().getBudget('buffy-lead').spent === spentAfter, 'replay moved partner money');
    });

    // ---------------------------------------------------------------- F3
    await test('F3: a failed unwind is reported, not swallowed', async () => {
        const realCreate = escrowMod.create;
        const ledger = new escrowMod.Escrow();
        escrowMod.create = () => ({
            canSpend: (...a) => ledger.canSpend(...a),
            recordSpend: (...a) => ledger.recordSpend(...a),
            hold: (...a) => ledger.hold(...a),
            refund: () => ({ refunded: false, persisted: false, reason: 'state_write_failed' }),
            release: () => ({ released: false, reason: 'state_write_failed' })
        });
        const realGet = market.get;
        market.get = () => null; // refusal path: the partner must unwind
        const inv = makeInv(7);
        let r;
        try {
            r = await settlement.sendInvoice(partnerBus, 'nova-crew', inv);
        } finally {
            market.get = realGet;
            escrowMod.create = realCreate;
            // Undo the deliberately failed unwind so later pins start clean.
            ledger.refund('buffy-lead', 7);
            ledger.release('settlement:' + inv.settlementId);
        }
        assert(r.settled === false && r.code === 'E_NO_LISTING', 'refusal path did not run: ' + JSON.stringify(r));
        assert(r.unwound && typeof r.unwound === 'object', 'the unwind verdict is missing: ' + JSON.stringify(r));
        assert(r.unwound.refunded === false && r.unwound.complete === false,
            'a refused refund was reported as a completed unwind: ' + JSON.stringify(r.unwound));
        assert(r.unwound.errors.some((e) => e.step === 'refund'), 'the refused refund is not named: ' + JSON.stringify(r.unwound));
    });

    // ---------------------------------------------------------------- F4
    await test('F4: an acceptance with no record is unverifiable — the debit is unwound', async () => {
        const inv = makeInv(9);
        const before = partnerEscrow().getBudget('buffy-lead').spent;
        const realSend = partnerBus.send;
        partnerBus.send = async (node, type, payload) => {
            if (type === 'settle.request') {
                const h = partnerBus._state.dispatchers.get('settle.record');
                h({ from: 'nova-crew', type: 'settle.record', payload: { settlementId: payload.invoice.settlementId, accepted: true } });
                return { ok: true, handlers: 1 };
            }
            return realSend(node, type, payload);
        };
        let r;
        try {
            r = await settlement.sendInvoice(partnerBus, 'nova-crew', inv);
        } finally {
            partnerBus.send = realSend;
        }
        assert(r.settled === false && r.reason === 'acceptance_without_record',
            'an ack with no record resolved as settled: ' + JSON.stringify(r));
        assert(r.code === 'E_NO_RECORD', 'the unverifiable acceptance is unnamed: ' + JSON.stringify(r));
        assert(partnerEscrow().getBudget('buffy-lead').spent === before,
            'the debit survived an unverifiable acceptance');
        assert(partnerEscrow().checkHold('settlement:' + inv.settlementId).held === false, 'hold was not released');
    });

    // ------------------------------------------------------------- controls
    await test('control: the happy path still settles, records, mirrors and releases', async () => {
        const inv = makeInv(12);
        const r = await settlement.sendInvoice(partnerBus, 'nova-crew', inv);
        assert(r.settled === true, 'happy path not settled: ' + JSON.stringify(r));
        assert(r.record && r.record.id === inv.settlementId, 'record missing/mismatched');
        assert(r.recordPersisted === true, 'accepted record was not persisted: ' + JSON.stringify(r));
        assert(r.holdReleased === true, 'hold was not released: ' + JSON.stringify(r));
        assert(settlement.get(inv.settlementId).price === 12, 'claim not in the local ledger');
    });

    await test('control: a replay with different content is never acked', async () => {
        const inv = makeInv(12);
        const first = await settlement.sendInvoice(partnerBus, 'nova-crew', inv);
        assert(first.settled === true, 'setup settle failed');
        const sent = await captureOwnerSends(() => {
            ownerBus._state.dispatchers.get('settle.request')({
                from: 'buffy-labs', type: 'settle.request', payload: { invoice: { ...inv, price: 5 } }
            });
        });
        assert(!sent.some((m) => m.type === 'settle.record' && m.payload.accepted === true),
            'a different-content replay was acked: ' + JSON.stringify(sent));
    });

    await test('control: a stranger (registered, but not the claim\'s sender) is never acked', async () => {
        const inv = makeInv(12);
        const first = await settlement.sendInvoice(partnerBus, 'nova-crew', inv);
        assert(first.settled === true, 'setup settle failed');
        const sent = await captureOwnerSends(() => {
            ownerBus._state.dispatchers.get('settle.request')({
                from: 'evil-crew', type: 'settle.request', payload: { invoice: inv }
            });
        });
        assert(!sent.some((m) => m.type === 'settle.record' && m.payload.accepted === true),
            'another node was acked another sender\'s claim: ' + JSON.stringify(sent));
    });

    console.log(`\n${results.passed} passed, ${results.failed} failed`);
    process.exit(results.failed > 0 ? 1 : 0);
}

main().catch((e) => {
    console.error('fatal:', e && (e.stack || e.message));
    process.exit(1);
});
