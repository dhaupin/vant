#!/usr/bin/env node
/**
 * (round 121) PENDING APPROVAL AND TRAVELER STEP CARRY A TABLE ROW.
 *
 * Two real refusals had no honest row in the status table:
 *   - stream gate `escrow_pending` (an approval is required before the call
 *     may complete) — now `E_ESCROW_PENDING` (409, no Retry-After rule: the
 *     wait is a human approval, not a timed window);
 *   - the traveler landing refusal `E_TRAVELER_STEP` (shape errors, max-step
 *     ceiling, append-only rewrite, missing sandbox write) — now a 400 row,
 *     the same class as `E_TRAVELER_ADDRESS`. The MCP brain_write traveler
 *     catch carries `e.code` when the store throws one, else
 *     `E_TRAVELER_STEP` (it used to fall back to STORAGE_ERROR while the text
 *     kept the prefix).
 *
 * PINS:
 *   P1  the table: E_ESCROW_PENDING 409, E_TRAVELER_STEP 400, no retry rule
 *   P2  stream.complete with an unapproved approval -> escrow_pending +
 *       E_ESCROW_PENDING (409), approvalId kept, statusForResult 409
 *   P3  CONTROL: once the approval is granted the gate passes (the unknown
 *       work then answers NOT_FOUND, never escrow_pending)
 *   P4  mcp brain_write traveler slot, persist throws a plain error -> code
 *       E_TRAVELER_STEP (400), text keeps the prefix
 *   P5  mcp brain_write traveler slot, persist throws a coded error -> the
 *       thrown code is carried, not replaced
 *
 * Run: node tests/returned-refusal-carry-pending.test.js
 */

'use strict';

require('./scratch-brain').scratchBrain('r121-pending-carry');

process.env.VANT_GATE_QUIET = '1';

const assert = require('assert');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const errors = require(path.join(ROOT, 'lib', 'error'));
const { statusForResult } = require(path.join(ROOT, 'lib', 'status-result'));
const stream = require(path.join(ROOT, 'lib', 'stream'));
const escrow = require(path.join(ROOT, 'lib', 'escrow'));
const traveler = require(path.join(ROOT, 'lib', 'traveler'));
const mcp = require(path.join(ROOT, 'lib', 'mcp'));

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

function assertCoded(result, code, status, textPart) {
    assert.ok(result && typeof result === 'object', 'no result object');
    assert.strictEqual(result.code, code, 'code: ' + JSON.stringify(result));
    assert.strictEqual(errors.httpStatusFor({ code }), status, 'table status for ' + code);
    assert.strictEqual(statusForResult(result).status, status, 'statusForResult for ' + code);
    if (textPart) assert.ok(String(result.error || '').includes(textPart),
        'error text changed: ' + JSON.stringify(result.error));
}

async function main() {
    console.log('\n=== returned refusal carry (pending approval + traveler step): pins ===\n');

    await test('P1: the status table maps E_ESCROW_PENDING 409 and E_TRAVELER_STEP 400, no retry rule', () => {
        assert.strictEqual(errors.httpStatusFor({ code: 'E_ESCROW_PENDING' }), 409);
        assert.strictEqual(errors.httpStatusFor({ code: 'E_TRAVELER_STEP' }), 400);
        assert.strictEqual(errors.retryAfterFor({ code: 'E_ESCROW_PENDING' }), null,
            'a pending approval is not a timed wait: no Retry-After rule');
        assert.strictEqual(errors.retryAfterFor({ code: 'E_TRAVELER_STEP' }), null);
        assert.ok(!Object.prototype.hasOwnProperty.call(errors.RETRY_AFTER_RULES || {}, 'E_ESCROW_PENDING'),
            'E_ESCROW_PENDING must not be in RETRY_AFTER_RULES (409 rows do not take a header)');
    });

    await test('P2: stream.complete without a required approval carries E_ESCROW_PENDING (409) and an approvalId', async () => {
        // Drive the REAL approval lane: the instance method needsApproval is
        // the operator knob (the old pin patched escrow.needsApproval /
        // approveOperation module exports that never existed).
        const proto = escrow.Escrow.prototype;
        const realNeeds = proto.needsApproval;
        proto.needsApproval = function (op) { return op === 'complete' || op === 'fail'; };
        try {
            const r = await stream.complete('w_r121_pending', { ok: true });
            assert.strictEqual(r.error, 'escrow_pending', 'error text changed: ' + JSON.stringify(r));
            assert.ok(typeof r.approvalId === 'string' && r.approvalId.length > 0,
                'approvalId missing: ' + JSON.stringify(r));
            assertCoded(r, 'E_ESCROW_PENDING', 409, 'escrow_pending');
        } finally {
            proto.needsApproval = realNeeds;
        }
    });

    await test('P3: CONTROL: once the real approval is granted the gate passes (unknown work -> NOT_FOUND)', async () => {
        const proto = escrow.Escrow.prototype;
        const realNeeds = proto.needsApproval;
        proto.needsApproval = function (op) { return op === 'complete' || op === 'fail'; };
        try {
            const pending = await stream.complete('w_r121_pending2', { ok: true });
            assert.strictEqual(pending.code, 'E_ESCROW_PENDING', 'did not start pending: ' + JSON.stringify(pending));
            assert.ok(pending.approvalId, 'pending carries no approvalId');
            const signed = escrow.approve(pending.approvalId, 'r121-pin');
            assert.strictEqual(signed.approved, true, 'approve failed: ' + JSON.stringify(signed));
            const r = await stream.complete('w_r121_none', { ok: true }, { approvalId: pending.approvalId });
            assert.strictEqual(r.error, 'Work not found: w_r121_none', 'expected the post-gate NOT_FOUND: ' + JSON.stringify(r));
            assertCoded(r, 'NOT_FOUND', 404, 'Work not found');
            // Single-use burn: replaying the same approval refuses pending again.
            const replay = await stream.complete('w_r121_none', { ok: true }, { approvalId: pending.approvalId });
            assertCoded(replay, 'E_ESCROW_PENDING', 409, 'escrow_pending');
        } finally {
            proto.needsApproval = realNeeds;
        }
    });

    await test('P4: brain_write traveler slot catch carries E_TRAVELER_STEP (400) when the store throws no code', async () => {
        const packet = traveler.mint({ from: 'station-a', slots: { title: 'r121-pin' }, now: 1700000000000 });
        const name = 'traveler-' + packet.id + '-tr1.json';
        const prevPersist = traveler.persist;
        traveler.persist = async () => { throw new Error('append store locked'); };
        try {
            const tool = mcp.methods.get('brain_write');
            assert.ok(tool && typeof tool.handler === 'function', 'brain_write tool missing');
            const r = await tool.handler({ name, content: JSON.stringify(packet) });
            assert.strictEqual(r.code, 'E_TRAVELER_STEP', 'code: ' + JSON.stringify(r));
            assert.ok(String(r.error || '').startsWith('E_TRAVELER_STEP: '),
                'text must keep the prefix: ' + JSON.stringify(r.error));
            assert.ok(String(r.error || '').includes('append store locked'),
                'detail lost: ' + JSON.stringify(r.error));
            assertCoded(r, 'E_TRAVELER_STEP', 400, 'E_TRAVELER_STEP:');
        } finally {
            traveler.persist = prevPersist;
        }
    });

    await test('P5: brain_write traveler slot catch carries the thrown code, not a fallback', async () => {
        const packet = traveler.mint({ from: 'station-a', slots: { title: 'r121-pin-2' }, now: 1700000000000 });
        const name = 'traveler-' + packet.id + '-tr1.json';
        const prevPersist = traveler.persist;
        traveler.persist = async () => {
            const e = new Error('append store refused');
            e.code = 'E_TRAVELER_ADDRESS';
            throw e;
        };
        try {
            const tool = mcp.methods.get('brain_write');
            const r = await tool.handler({ name, content: JSON.stringify(packet) });
            assert.strictEqual(r.code, 'E_TRAVELER_ADDRESS', 'carried code: ' + JSON.stringify(r));
            assertCoded(r, 'E_TRAVELER_ADDRESS', 400, 'E_TRAVELER_ADDRESS:');
        } finally {
            traveler.persist = prevPersist;
        }
    });

    console.log('\n' + passed + ' passed, ' + failed + ' failed');
    if (failed) {
        console.log('\nFailures:');
        for (const f of failures) console.log('  - ' + f);
        process.exit(1);
    }
}

main().catch((e) => {
    console.error('FATAL ' + (e && (e.stack || e.message)));
    process.exit(1);
});
