#!/usr/bin/env node
/**
 * (round 120) RETURNED REFUSALS IN MARKET / TRUST / MSG / SETTLEMENT / MEMORY
 * KEEP THEIR STATUS-TABLE CODE.
 *
 * Round 118 fixed the gate-verdict drops. The next sweep (triage of every
 * `return { error: ... }` in lib/ with no `code`) found the business refusals
 * in these files still answered a bare `{ error }`:
 *   - market.list / bid / trade: VAF validation, governance, listing not
 *     found, insufficient budget, escrow hold, trust ledger unreadable,
 *     seller trust too low, sold out, cancelTrade (missing / not authorized /
 *     completed / no hold).
 *   - trust.record: validation, governance.
 *   - msg.post / msg.reply: conversation / message not found.
 *   - settlement._seedTapeClaim: required input.
 *   - memory._save: a refused persist verdict now names its `code`.
 *
 * PINS:
 *   M1  market.list validation -> VALIDATION_FAILED (400)
 *   M2  market.list governance -> PERMISSION_DENIED (403), text unchanged
 *   M3  market.bid validation + governance -> 400 / 403
 *   M4  market.trade validation -> 400; missing listing -> NOT_FOUND (404)
 *   M5  market.trade budget: plain -> BUDGET_INSUFFICIENT (429); workspace
 *       code from canSpend is carried (E_UNKNOWN_WORKSPACE 404)
 *   M6  market.trade hold: default -> E_HOLD_REFUSED (429); a hold's own code
 *       (E_ESCROW_LOCKED) is carried; error text still names the holder
 *   M7  market.trade trust: unreadable -> STORAGE_ERROR (500) / thrown code
 *       carried; seller trust too low -> PERMISSION_DENIED (403)
 *   M8  market.trade governance -> PERMISSION_DENIED (403)
 *   M9  market.trade sold out -> CONFLICT (409)
 *   M10 market.cancelTrade: missing -> NOT_FOUND; intruder ->
 *       PERMISSION_DENIED; completed -> CONFLICT
 *   M11 trust.record validation -> 400; governance -> 403
 *   M12 msg.post unknown conversation -> NOT_FOUND (404); msg.reply unknown
 *       conversation / unknown message -> NOT_FOUND
 *   M13 settlement._seedTapeClaim bad input -> VALIDATION_FAILED (400)
 *   M14 memory._save refused persist -> persisted:false with code
 *       MEMORY_PERSIST_FAILED (500); a thrown code is carried
 *   M15 CONTROL: a valid market.list + trade is not a refusal
 *
 * Run: node tests/returned-refusal-carry-market.test.js
 */

'use strict';

require('./scratch-brain').scratchBrain('r120-returned-refusal-market');

process.env.VANT_GATE_QUIET = '1';

const assert = require('assert');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const sandbox = require(path.join(ROOT, 'lib', 'sandbox'));
sandbox.defaultSandbox.setCapabilities({
    canRead: true, canWrite: true, canNetwork: true, canTrade: true, canSpawn: true
});

const errors = require(path.join(ROOT, 'lib', 'error'));
const statusResult = require(path.join(ROOT, 'lib', 'status-result'));
const escrow = require(path.join(ROOT, 'lib', 'escrow'));
new escrow.Escrow().setBudgetLimit('request', 100000);
const market = require(path.join(ROOT, 'lib', 'market'));
const trust = require(path.join(ROOT, 'lib', 'trust'));
const msg = require(path.join(ROOT, 'lib', 'msg'));
const settlement = require(path.join(ROOT, 'lib', 'settlement'));
const memoryMod = require(path.join(ROOT, 'lib', 'memory'));
const brain = require(path.join(ROOT, 'lib', 'brain'));
const vaf = require(path.join(ROOT, 'lib', 'vaf'));
const governance = require(path.join(ROOT, 'lib', 'governance'));

let passed = 0, failed = 0;
const failures = [];
async function test(name, fn) {
    try {
        await fn();
        passed++;
        console.log('  \u2713 ' + name);
    } catch (e) {
        failed++;
        const msgText = name + ': ' + ((e && e.stack) || e);
        failures.push(name + ': ' + ((e && e.message) || e));
        console.log('  \u2717 ' + msgText.split('\n')[0]);
    }
}

/** A fixed refusal's code must agree with the status table, the classifier and its text. */
function assertRefusal(r, want, status, textPart, label) {
    assert.ok(r && typeof r === 'object', label + ': not an object: ' + JSON.stringify(r));
    assert.strictEqual(r.code, want, label + ' code: ' + JSON.stringify(r));
    assert.strictEqual(errors.httpStatusFor({ code: r.code }), status,
        label + ' table status for ' + r.code + ' is ' + errors.httpStatusFor({ code: r.code }));
    const v = statusResult.statusForResult(r);
    assert.strictEqual(v.refusal, true, label + ' classifier did not read a refusal: ' + JSON.stringify(v));
    assert.strictEqual(v.status, status, label + ' classifier status: ' + JSON.stringify(v));
    assert.strictEqual(v.code, want, label + ' classifier code: ' + JSON.stringify(v));
    if (textPart) {
        assert.ok(String(r.error || '').includes(textPart),
            label + ' error text changed (missing "' + textPart + '"): ' + JSON.stringify(r));
    }
}

function budget(agent, amount) {
    const esc = new escrow.Escrow();
    if (typeof esc.setBudget === 'function') esc.setBudget(agent, amount);
    return esc;
}

function failVaf() {
    const real = vaf.validate;
    vaf.validate = () => ({ valid: false, error: 'pin-invalid' });
    return () => { vaf.validate = real; };
}

function stubIsAllowed(fn) {
    const real = governance.isAllowed;
    governance.isAllowed = fn;
    return () => { governance.isAllowed = real; };
}

function stubDecideSync(fn) {
    const real = governance.decideSync;
    governance.decideSync = fn;
    return () => { governance.decideSync = real; };
}

async function makeListing(tag, price = 1, extra = {}) {
    const seller = 'r120-seller-' + tag + '-' + Date.now();
    const l = await market.list('service', { title: 'r120 listing ' + tag + ' ' + Date.now(), price, seller, ...extra },
        { agentId: seller, consentGiven: true });
    assert.ok(l && l.id, 'setup listing failed: ' + JSON.stringify(l));
    return { listing: l, seller };
}

async function main() {
    console.log('\n\ud83c\udfea RETURNED REFUSAL CODE CARRY - MARKET/TRUST/MSG (round 120)\n');

    market.clearState();

    await test('M1: market.list validation refusal -> VALIDATION_FAILED (400)', async () => {
        const restore = failVaf();
        try {
            const r = await market.list('service', { title: 'm1' }, { agentId: 'm1-agent', consentGiven: true });
            assertRefusal(r, 'VALIDATION_FAILED', 400, 'Validation failed: pin-invalid', 'market.list validation');
        } finally { restore(); }
    });

    await test('M2: market.list governance refusal -> PERMISSION_DENIED (403)', async () => {
        const restore = stubIsAllowed(async () => false);
        try {
            const r = await market.list('service', { title: 'm2 ' + Date.now() }, { agentId: 'm2-agent', consentGiven: true });
            assertRefusal(r, 'PERMISSION_DENIED', 403, 'Governance: listing not allowed', 'market.list governance');
        } finally { restore(); }
    });

    await test('M3: market.bid validation (400) and governance (403) refusals', async () => {
        let restore = failVaf();
        try {
            const r = await market.bid('m3 bid', { summary: 'x' }, { agentId: 'm3-agent', consentGiven: true });
            assertRefusal(r, 'VALIDATION_FAILED', 400, 'Validation failed: pin-invalid', 'market.bid validation');
        } finally { restore(); }
        restore = stubIsAllowed(async () => false);
        try {
            const r = await market.bid('m3 bid ' + Date.now(), { summary: 'x' }, { agentId: 'm3-agent', consentGiven: true });
            assertRefusal(r, 'PERMISSION_DENIED', 403, 'Governance: bid not allowed', 'market.bid governance');
        } finally { restore(); }
    });

    await test('M4: market.trade validation (400) and missing listing (404)', async () => {
        let restore = failVaf();
        try {
            const r = await market.trade('any-listing', 'm4-buyer', { agentId: 'm4-buyer', consentGiven: true });
            assertRefusal(r, 'VALIDATION_FAILED', 400, 'Validation failed: pin-invalid', 'market.trade validation');
        } finally { restore(); }
        const r = await market.trade('r120-no-such-listing-' + Date.now(), 'm4-buyer', { agentId: 'm4-buyer', consentGiven: true });
        assertRefusal(r, 'NOT_FOUND', 404, 'Listing not found', 'market.trade missing listing');
    });

    await test('M5: market.trade budget refusal carries BUDGET_INSUFFICIENT or the canSpend code', async () => {
        const { listing } = await makeListing('m5', 5);
        const realCanSpend = escrow.canSpend;
        try {
            escrow.canSpend = () => ({ allowed: false, reason: 'budget_exceeded' });
            const r = await market.trade(listing.id, 'm5-buyer', { agentId: 'm5-buyer', consentGiven: true });
            assertRefusal(r, 'BUDGET_INSUFFICIENT', 429, 'Insufficient budget', 'market.trade budget plain');
            assert.strictEqual(errors.RETRY_AFTER_RULES[r.code], 60, 'BUDGET_INSUFFICIENT rule changed');

            escrow.canSpend = () => ({ allowed: false, reason: 'unknown_workspace', code: 'E_UNKNOWN_WORKSPACE' });
            const w = await market.trade(listing.id, 'm5-buyer', { agentId: 'm5-buyer', consentGiven: true });
            assertRefusal(w, 'E_UNKNOWN_WORKSPACE', 404, 'unknown_workspace', 'market.trade budget workspace code');
        } finally { escrow.canSpend = realCanSpend; }
    });

    await test('M6: market.trade hold refusal carries E_HOLD_REFUSED or the hold code, text names holder', async () => {
        const { listing } = await makeListing('m6', 1);
        budget('m6-buyer', 500);
        const realHold = escrow.hold;
        try {
            escrow.hold = () => ({ held: false, reason: 'held_by_other_agent', heldBy: 'other-agent' });
            const r = await market.trade(listing.id, 'm6-buyer', { agentId: 'm6-buyer', consentGiven: true });
            assertRefusal(r, 'E_HOLD_REFUSED', 429, 'held by other-agent', 'market.trade hold plain');

            escrow.hold = () => ({
                held: false, reason: 'lock_held',
                error: 'escrow store is locked by another process', code: 'E_ESCROW_LOCKED'
            });
            const c = await market.trade(listing.id, 'm6-buyer', { agentId: 'm6-buyer', consentGiven: true });
            assertRefusal(c, 'E_ESCROW_LOCKED', 500, 'escrow store is locked by another process', 'market.trade hold code');
        } finally { escrow.hold = realHold; }
    });

    await test('M7: market.trade trust ledger unreadable (500) and seller trust too low (403)', async () => {
        const { listing, seller } = await makeListing('m7', 0);
        budget('m7-buyer', 500);
        const realGetScore = trust.getScore;
        try {
            trust.getScore = () => { throw new Error('ledger locked'); };
            const u = await market.trade(listing.id, 'm7-buyer', { agentId: 'm7-buyer', consentGiven: true });
            assertRefusal(u, 'STORAGE_ERROR', 500, 'Trust ledger unreadable', 'market.trade trust unreadable');

            trust.getScore = () => { const e = new Error('denied'); e.code = 'RLS_DENIED'; throw e; };
            const d = await market.trade(listing.id, 'm7-buyer', { agentId: 'm7-buyer', consentGiven: true });
            assertRefusal(d, 'RLS_DENIED', 403, 'Trust ledger unreadable', 'market.trade trust thrown code');

            trust.getScore = () => 0.1;
            const low = await market.trade(listing.id, 'm7-buyer', { agentId: 'm7-buyer', consentGiven: true });
            assertRefusal(low, 'PERMISSION_DENIED', 403, 'Seller trust too low', 'market.trade seller trust');
        } finally { trust.getScore = realGetScore; }
        assert.ok(seller, 'seller id');
    });

    await test('M8: market.trade governance refusal -> PERMISSION_DENIED (403)', async () => {
        const { listing } = await makeListing('m8', 0);
        budget('m8-buyer', 500);
        const restore = stubIsAllowed(async () => false);
        try {
            const r = await market.trade(listing.id, 'm8-buyer', { agentId: 'm8-buyer', consentGiven: true });
            assertRefusal(r, 'PERMISSION_DENIED', 403, 'Governance: trade not allowed', 'market.trade governance');
        } finally { restore(); }
    });

    await test('M9: market.trade sold out -> CONFLICT (409)', async () => {
        const { listing } = await makeListing('m9', 1, { supply: 1 });
        budget('m9-buyer1', 500);
        budget('m9-buyer2', 500);
        const first = await market.trade(listing.id, 'm9-buyer1', { agentId: 'm9-buyer1', consentGiven: true });
        assert.ok(first && first.id, 'setup trade failed: ' + JSON.stringify(first));
        const second = await market.trade(listing.id, 'm9-buyer2', { agentId: 'm9-buyer2', consentGiven: true });
        assertRefusal(second, 'CONFLICT', 409, 'Listing sold out', 'market.trade sold out');
    });

    await test('M10: market.cancelTrade carries NOT_FOUND (404), PERMISSION_DENIED (403), CONFLICT (409)', async () => {
        const missing = market.cancelTrade('r120-no-such-trade-' + Date.now(), 'm10-any');
        assertRefusal(missing, 'NOT_FOUND', 404, 'Trade not found', 'cancelTrade missing');

        const { listing } = await makeListing('m10', 1);
        budget('m10-buyer', 500);
        const t = await market.trade(listing.id, 'm10-buyer', { agentId: 'm10-buyer', consentGiven: true });
        assert.ok(t && t.id, 'setup trade failed: ' + JSON.stringify(t));

        const intruder = market.cancelTrade(t.id, 'm10-intruder');
        assertRefusal(intruder, 'PERMISSION_DENIED', 403, 'Not authorized to cancel this trade', 'cancelTrade intruder');

        const done = market.cancelTrade(t.id, 'm10-buyer');
        assertRefusal(done, 'CONFLICT', 409, 'Trade already completed', 'cancelTrade completed');
    });

    await test('M11: trust.record validation (400) and governance (403) refusals', () => {
        const realValidate = vaf.validate;
        try {
            vaf.validate = () => ({ valid: false, error: 'pin-invalid' });
            const r = trust.record('r120-trust-entity-' + Date.now(), 'help', { positive: true }, { agentId: 'r120-trust-agent' });
            assertRefusal(r, 'VALIDATION_FAILED', 400, 'Validation failed: pin-invalid', 'trust.record validation');
        } finally { vaf.validate = realValidate; }
        const restore = stubDecideSync(() => ({ allowed: false }));
        try {
            const g = trust.record('r120-trust-entity-' + Date.now(), 'help', { positive: true }, { agentId: 'r120-trust-agent' });
            assertRefusal(g, 'PERMISSION_DENIED', 403, 'Governance: recording not allowed', 'trust.record governance');
        } finally { restore(); }
    });

    await test('M12: msg.post / msg.reply missing records -> NOT_FOUND (404)', () => {
        const id = 'r120-conv-' + Date.now();
        const post = msg.post(id, 'hello');
        assertRefusal(post, 'NOT_FOUND', 404, 'Conversation not found: ' + id, 'msg.post missing conversation');

        const replyConv = msg.reply('r120-no-conv-' + Date.now(), 'm1', 'hello');
        assertRefusal(replyConv, 'NOT_FOUND', 404, 'Conversation not found', 'msg.reply missing conversation');

        const created = msg.create({ id: id });
        assert.ok(created && (created.id === id || created.conversation), 'setup msg.create failed: ' + JSON.stringify(created));
        const replyMsg = msg.reply(id, 'r120-no-message-' + Date.now(), 'hello');
        assertRefusal(replyMsg, 'NOT_FOUND', 404, 'Message not found', 'msg.reply missing message');
    });

    await test('M13: settlement._seedTapeClaim bad input -> VALIDATION_FAILED (400)', () => {
        const r = settlement._seedTapeClaim({ listingId: '', price: 1 });
        assertRefusal(r, 'VALIDATION_FAILED', 400, 'listingId + finite price required', 'settlement seed validation');
    });

    await test('M14: memory._save refused persist -> persisted:false with code (500)', async () => {
        const mem = new memoryMod.Memory();
        const realWrite = brain.write;
        try {
            brain.write = async () => { throw new Error('disk refused'); };
            const r = await mem._save();
            assert.strictEqual(r.persisted, false, 'not a refused persist: ' + JSON.stringify(r));
            assert.strictEqual(r.error, 'MEMORY_PERSIST_FAILED', 'error code changed: ' + JSON.stringify(r));
            assert.strictEqual(r.code, 'MEMORY_PERSIST_FAILED', 'code missing: ' + JSON.stringify(r));
            assert.strictEqual(errors.httpStatusFor({ code: r.code }), 500, 'MEMORY_PERSIST_FAILED is not 500');
            const v = statusResult.statusForResult(r);
            assert.strictEqual(v.refusal, true, 'classifier did not read the refusal: ' + JSON.stringify(v));
            assert.strictEqual(v.status, 500, 'classifier status: ' + JSON.stringify(v));

            brain.write = async () => { const e = new Error('locked'); e.code = 'E_ESCROW_LOCKED'; throw e; };
            const c = await mem._save();
            assert.strictEqual(c.code, 'E_ESCROW_LOCKED', 'thrown code dropped: ' + JSON.stringify(c));
        } finally { brain.write = realWrite; }
    });

    await test('M15: CONTROL - a valid list and trade is not a refusal', async () => {
        const { listing, seller } = await makeListing('m15-ok', 1);
        const buyer = 'm15-buyer-' + Date.now();
        budget(buyer, 500);
        const l = await market.list('service', { title: 'm15 control ' + Date.now(), price: 1, seller },
            { agentId: seller, consentGiven: true });
        assert.ok(l && l.id && !l.code, 'control listing refused: ' + JSON.stringify(l));
        const t = await market.trade(listing.id, buyer, { agentId: buyer, consentGiven: true });
        assert.ok(t && t.id && !t.code, 'control trade refused: ' + JSON.stringify(t));
        assert.strictEqual(statusResult.statusForResult(t).refusal, false, 'classifier read the trade as a refusal');
    });

    console.log(`\n=== returned refusal carry (market/trust/msg): ${passed} passed, ${failed} failed ===\n`);
    if (failed) {
        console.log('Failures:');
        for (const f of failures) console.log('  - ' + f);
        process.exit(1);
    }
}

main().catch((e) => {
    console.error('suite crashed: ' + ((e && e.stack) || e));
    process.exit(1);
});
