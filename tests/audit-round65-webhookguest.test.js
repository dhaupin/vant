#!/usr/bin/env node
/**
 * Round 65 - a remote refusal read as a delivery, and a guest policy that
 * widened when its own field was malformed.
 *
 * Webhooks (`lib/webhooks.js`):
 *   `send()` answered `!!data` and `sendWebhook()` hardcoded
 *   `{ ok: true, status: 200 }`, so a RESOLVED non-2xx answer
 *   (`{ ok:false, status:503 }` from any transport, or a Response-like object)
 *   read as a delivered webhook. A fetch that resolves is not a delivery; the
 *   answer carries the remote's status and now grades it.
 *
 * Guests (`lib/guests.js`):
 *   - `authorize()` called `verified.caps.includes(...)` with no guard, so a
 *     record without a capabilities array THREW out of the door gate. A gate
 *     that throws cannot say no; a missing caps value is no capabilities.
 *   - a `tools` allowlist that was not an array (a string, an object) was
 *     ignored, which WIDENED the guest back to its whole role. Malformed
 *     policy refuses typed.
 *   - `capResponse()` answered `truncated:false` for a value JSON.stringify
 *     could not measure (a circular structure, a throwing toJSON), so the one
 *     exfiltration bound the door has was skipped for that answer.
 *
 * Which pins are discriminating: T1, T2, T3, T5, T7 and T8 fail on the pre-fix
 * tree. T4, T6, T9 and T10 are CONTROLS and must pass in BOTH trees.
 *
 * Run: node tests/audit-round65-webhookguest.test.js
 */

const assert = require('assert');
const path = require('path');
const ROOT = path.resolve(__dirname, '..');

process.env.VANT_GATE_QUIET = '1';

const results = { passed: 0, failed: 0 };
function test(name, fn) {
    try {
        const r = fn();
        if (r && typeof r.then === 'function') throw new Error('async pin - use asyncTest');
        results.passed++;
        console.log(`  \u2713 ${name}`);
    } catch (e) {
        results.failed++;
        console.log(`  \u2717 ${name}: ${e.message}`);
    }
}
const asyncTests = [];
function asyncTest(name, fn) { asyncTests.push({ name, fn }); }

const guests = require(path.join(ROOT, 'lib', 'guests'));
const netPath = require.resolve(path.join(ROOT, 'lib', 'network'));
const network = require(netPath);
const webhooks = require(path.join(ROOT, 'lib', 'webhooks'));

const GUEST = { isGuest: true, guest: { id: 'g-r65', role: 'human' }, caps: ['canRead', 'canWrite'] };
const withFetch = async (impl, fn) => {
    const saved = network.fetch;
    network.fetch = impl;
    try { return await fn(); } finally { network.fetch = saved; }
};

asyncTest('R65-L3-T1 a resolved 503 is not a delivery (sendWebhook)', async () => {
    const r = await withFetch(async () => ({ ok: false, status: 503, body: 'down' }),
        () => webhooks.sendWebhook('https://example.invalid/r65', 'POST', {}, {}));
    assert.strictEqual(r.ok, false, 'a resolved 503 reported ok:true: ' + JSON.stringify(r));
    assert.strictEqual(r.status, 503, 'the remote status was not reported: ' + JSON.stringify(r));
});

asyncTest('R65-L3-T2 the remote status is reported, not hardcoded 200', async () => {
    const r = await withFetch(async () => ({ status: 201, body: {} }),
        () => webhooks.sendWebhook('https://example.invalid/r65', 'POST', {}, {}));
    assert.strictEqual(r.ok, true, 'a 201 was not a delivery: ' + JSON.stringify(r));
    assert.strictEqual(r.status, 201, 'a 201 was reported as ' + r.status);
});

asyncTest('R65-L3-T3 send() answers false for a resolved 503', async () => {
    const r = await withFetch(async () => ({ ok: false, status: 503 }),
        () => webhooks.send('https://example.invalid/r65', {}));
    assert.strictEqual(r, false, 'a resolved 503 read as delivered');
});

asyncTest('R65-L3-T4 CONTROL: a resolved 2xx is still a delivery', async () => {
    const a = await withFetch(async () => ({ status: 200, body: {} }),
        () => webhooks.sendWebhook('https://example.invalid/r65', 'POST', {}, {}));
    assert.deepStrictEqual({ ok: a.ok, status: a.status }, { ok: true, status: 200 });
    const b = await withFetch(async () => ({ status: 204 }), () => webhooks.send('https://example.invalid/r65', {}));
    assert.strictEqual(b, true, 'a 204 was not a delivery');
});

test('R65-L3-T5 an unmeasurable answer cannot skip the response cap', () => {
    const circular = { a: 1 };
    circular.self = circular;
    const capped = guests.capResponse(circular, GUEST);
    assert.strictEqual(capped.truncated, true, 'a circular answer passed as under the cap');
    assert.strictEqual(capped.value.code, 'E_GUEST_RESPONSE_UNMEASURABLE');
});

test('R65-L3-T6 CONTROL: an answer under the cap is returned unchanged', () => {
    const value = { ok: true, rows: [1, 2, 3] };
    const capped = guests.capResponse(value, GUEST);
    assert.strictEqual(capped.truncated, false);
    assert.strictEqual(capped.value, value, 'the value was copied or replaced');
});

test('R65-L3-T7 authorize is total: a record without caps refuses, never throws', () => {
    const verdict = guests.authorize('msg_send', { isGuest: true, guest: { id: 'g-nocaps', role: 'human' } });
    assert.strictEqual(verdict.allowed, false, 'a guest with no capabilities was allowed a write');
    assert.strictEqual(verdict.reasonCode, 'E_GUEST_CAP');
});

test('R65-L3-T8 a malformed tool allowlist refuses instead of widening', () => {
    const verdict = guests.authorize('agent_list', {
        isGuest: true,
        guest: { id: 'g-badtools', role: 'human', tools: 'agent_list' },
        caps: ['canRead', 'canWrite']
    });
    assert.strictEqual(verdict.allowed, false, 'a string allowlist was ignored and the role allowed the tool');
    assert.strictEqual(verdict.reasonCode, 'E_GUEST_POLICY');
});

test('R65-L3-T9 CONTROL: a valid capabilities array still grants its class', () => {
    const verdict = guests.authorize('msg_send', GUEST);
    assert.strictEqual(verdict.allowed, true, 'a canWrite guest was denied msg_send');
});

test('R65-L3-T10 CONTROL: a valid allowlist still narrows', () => {
    const denied = guests.authorize('msg_send', {
        isGuest: true, guest: { id: 'g-tools', role: 'human', tools: ['agent_list'] }, caps: ['canRead', 'canWrite']
    });
    assert.strictEqual(denied.allowed, false);
    assert.strictEqual(denied.reasonCode, 'E_GUEST_POLICY');
    const allowed = guests.authorize('agent_list', {
        isGuest: true, guest: { id: 'g-tools2', role: 'human', tools: ['agent_list'] }, caps: ['canRead', 'canWrite']
    });
    assert.strictEqual(allowed.allowed, true);
});

(async () => {
    for (const t of asyncTests) {
        try { await t.fn(); results.passed++; console.log(`  \u2713 ${t.name}`); }
        catch (e) { results.failed++; console.log(`  \u2717 ${t.name}: ${e.message}`); }
    }
    console.log(`\n${results.passed} passed, ${results.failed} failed`);
    process.exit(results.failed ? 1 : 0);
})();
