#!/usr/bin/env node
/**
 * (round 118) A RETURNED REFUSAL KEEPS ITS CODE AND ITS RETRY HINT.
 *
 * Two paths turned a gate verdict into a bare `{ error }` and dropped what
 * the gate gave them:
 *   - `lib/msg.js` `post()`: the escrow quota refusal had no code (and no
 *     `retryAfterSeconds`, though `escrow.checkQuota` names the window reset).
 *   - `lib/market.js` `list()` / `bid()`: `gate.checkRateLimit` returns
 *     `{ code: 'RATE_LIMIT_EXCEEDED', retryAfterMs }`; the refusal carried
 *     neither. `lib/trust.js` `record()` had the same shape.
 * The capability refusal in market/trust also dropped the gate's code.
 *
 * PINS:
 *   C1  msg.post escrow quota refusal -> code ESCROW_LIMIT (status 429, rule
 *       3600) + retryAfterSeconds from checkQuota.
 *   C2  market.list rate refusal (11th call, limit 10) -> code
 *       RATE_LIMIT_EXCEEDED + retryAfterSeconds in 1..60s from retryAfterMs.
 *   C3  market.bid rate refusal (6th call, limit 5) -> same shape.
 *   C4  trust.record rate refusal (21st call, limit 20) -> same shape.
 *   C5  capability denial in market.list and trust.record -> code
 *       CAPABILITY_NOT_ALLOWED (403), error text unchanged; the restored
 *       sandbox allows again (CONTROL).
 *
 * Run: node tests/refusal-code-carry.test.js
 */

'use strict';

require('./scratch-brain').scratchBrain('r118-refusal-carry');

process.env.VANT_GATE_QUIET = '1';

const assert = require('assert');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const sandbox = require(path.join(ROOT, 'lib', 'sandbox'));
// Explicitly configured (allowed) sandbox, so gate.checkCapability enforces
// and allows; C5 flips canWrite off, then back on.
const ALLOW = { canRead: true, canWrite: true, canNetwork: true, canTrade: true, canSpawn: true };
sandbox.defaultSandbox.setCapabilities(ALLOW);

const errors = require(path.join(ROOT, 'lib', 'error'));
const escrow = require(path.join(ROOT, 'lib', 'escrow'));
new escrow.Escrow().setBudgetLimit('request', 100000);
const market = require(path.join(ROOT, 'lib', 'market'));
const trust = require(path.join(ROOT, 'lib', 'trust'));
const msg = require(path.join(ROOT, 'lib', 'msg'));

let passed = 0, failed = 0;
const failures = [];
async function test(name, fn) {
    try {
        await fn();
        passed++;
        console.log('  \u2713 ' + name);
    } catch (e) {
        failed++;
        const msgText = name + ': ' + ((e && e.message) || e);
        failures.push(msgText);
        console.log('  \u2717 ' + msgText.split('\n')[0]);
    }
}

/** A rate refusal's code and hint must agree with the status + Retry-After tables. */
function assertRateRefusal(r, label) {
    assert.strictEqual(r.error, 'Rate limit exceeded', label + ' error text changed: ' + JSON.stringify(r));
    assert.strictEqual(r.code, 'RATE_LIMIT_EXCEEDED', label + ' code: ' + JSON.stringify(r.code));
    assert.ok(Number.isFinite(r.retryAfterSeconds) && r.retryAfterSeconds >= 1 && r.retryAfterSeconds <= 60,
        label + ' retryAfterSeconds: ' + JSON.stringify(r.retryAfterSeconds));
    const e = new errors.VantError('pin', { code: r.code, details: { retryAfterSeconds: r.retryAfterSeconds } });
    assert.strictEqual(errors.httpStatusFor(e), 429, label + ' code is not 429 in the status table');
    assert.strictEqual(errors.retryAfterFor(e), r.retryAfterSeconds, label + ' hint is not what the door answers');
    assert.strictEqual(errors.RETRY_AFTER_RULES[r.code], 'limiter', label + ' rule is not the limiter rule');
}

async function main() {
    console.log('\n\ud83e\uddfe REFUSAL CODE + RETRY HINT CARRY (round 118)\n');

    await test('C1: msg.post escrow quota refusal carries ESCROW_LIMIT and the quota retry hint', () => {
        const realCheckQuota = escrow.checkQuota;
        escrow.checkQuota = () => ({ allowed: false, used: 2, limit: 2, retryAfterSeconds: 1234 });
        try {
            const r = msg.post('r118-msg-conv-' + Date.now(), 'hello');
            assert.ok(/Escrow quota exceeded/.test(String(r && r.error)), 'not the quota refusal: ' + JSON.stringify(r));
            assert.strictEqual(r.code, 'ESCROW_LIMIT', 'code dropped: ' + JSON.stringify(r));
            assert.strictEqual(r.retryAfterSeconds, 1234, 'retry hint dropped: ' + JSON.stringify(r));
            const e = new errors.VantError('pin', { code: r.code });
            assert.strictEqual(errors.httpStatusFor(e), 429, 'ESCROW_LIMIT is not 429');
            assert.strictEqual(errors.RETRY_AFTER_RULES[r.code], 3600, 'ESCROW_LIMIT is not on the quota window rule');
        } finally {
            escrow.checkQuota = realCheckQuota;
        }
    });

    await test('C2: market.list rate refusal carries RATE_LIMIT_EXCEEDED and the gate wait', async () => {
        const agentId = 'r118-list-' + Date.now();
        let last = null;
        for (let i = 0; i < 11; i++) {
            last = await market.list('knowledge', { title: 'r118 listing ' + i }, { agentId, consentGiven: true });
        }
        assertRateRefusal(last, 'market.list');
    });

    await test('C3: market.bid rate refusal carries RATE_LIMIT_EXCEEDED and the gate wait', async () => {
        const agentId = 'r118-bid-' + Date.now();
        let last = null;
        for (let i = 0; i < 6; i++) {
            last = await market.bid('r118 bid title ' + i, { summary: 'x' }, { agentId, consentGiven: true });
        }
        assertRateRefusal(last, 'market.bid');
    });

    await test('C4: trust.record rate refusal carries RATE_LIMIT_EXCEEDED and the gate wait', () => {
        const agentId = 'r118-trust-' + Date.now();
        let last = null;
        for (let i = 0; i < 21; i++) {
            last = trust.record('r118-entity-' + i, 'help', { positive: true }, { agentId });
        }
        assertRateRefusal(last, 'trust.record');
    });

    await test('C5: a capability denial in market.list and trust.record carries CAPABILITY_NOT_ALLOWED (403)', async () => {
        sandbox.defaultSandbox.setCapabilities({ ...ALLOW, canWrite: false });
        try {
            const m = await market.list('knowledge', { title: 'r118 denied' },
                { agentId: 'r118-cap-m-' + Date.now(), consentGiven: true });
            assert.strictEqual(m.error, 'Capability denied', 'market.list text changed: ' + JSON.stringify(m));
            assert.strictEqual(m.code, 'CAPABILITY_NOT_ALLOWED', 'market.list code dropped: ' + JSON.stringify(m));
            assert.strictEqual(errors.httpStatusFor(new errors.VantError('pin', { code: m.code })), 403,
                'CAPABILITY_NOT_ALLOWED is not 403');

            const t = trust.record('r118-cap-t-' + Date.now(), 'help', { positive: true },
                { agentId: 'r118-cap-t-agent-' + Date.now() });
            assert.strictEqual(t.error, 'Capability denied', 'trust.record text changed: ' + JSON.stringify(t));
            assert.strictEqual(t.code, 'CAPABILITY_NOT_ALLOWED', 'trust.record code dropped: ' + JSON.stringify(t));
        } finally {
            sandbox.defaultSandbox.setCapabilities(ALLOW);
        }
        // CONTROL: with the sandbox allowed again, the next call is not a capability refusal.
        const ok = await market.list('knowledge', { title: 'r118 allowed again' },
            { agentId: 'r118-cap-ok-' + Date.now(), consentGiven: true });
        assert.notStrictEqual(ok.error, 'Capability denied', 'the restored sandbox was still denied: ' + JSON.stringify(ok));
    });

    console.log(`\n=== refusal code carry: ${passed} passed, ${failed} failed ===\n`);
    if (failed) {
        console.log('Failures:');
        for (const f of failures) console.log('  - ' + f);
    }
    process.exit(failed ? 1 : 0);
}

main().catch((e) => {
    console.error('Test harness error:', e);
    process.exit(1);
});
