#!/usr/bin/env node
/**
 * Pins for T1146-VANT-QA8VE - stream gate gaps.
 *
 *   G1  create/deleteStream/lease/release go through the real gate: sandbox
 *       canWrite/canDelete denials refuse typed, and a traversal stream name
 *       refuses VALIDATION_FAILED before any map or disk mutation.
 *   G2  sync read paths validate the stream name and enforce canRead; a
 *       denied read answers sandbox_denied with capability canRead.
 *   G3  the escrow quota check is real: a seeded low quota lets the first
 *       enqueue pass, the consumer increments and saves the persisted count,
 *       and the second enqueue refuses ESCROW_LIMIT with no checkQuota mock.
 *   G4  stream_delete does not collide with escrow's default 'delete'
 *       approval family, so deleteStream keeps working without a new approval.
 *
 * Residual: stream rows carry no owner/tenant column, so cross-tenant read
 * scoping needs a persistent owner model (follow-up).
 *
 * Run: node tests/known-gap-stream-gates.test.js
 */

'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const SCRATCH = 'stream-gates-' + process.pid.toString(36);
require('./scratch-brain').scratchBrain(SCRATCH);
process.env.VANT_GATE_QUIET = '1';

const stream = require(path.join(ROOT, 'lib', 'stream'));
const escrow = require(path.join(ROOT, 'lib', 'escrow'));
const sandbox = require(path.join(ROOT, 'lib', 'sandbox'));

let passed = 0, failed = 0;
const failures = [];
async function check(name, fn) {
    try {
        await fn();
        passed++;
        console.log('  \u2713 ' + name);
    } catch (e) {
        failed++;
        const text = name + ': ' + ((e && e.message) || e);
        failures.push(text);
        console.log('  \u2717 ' + text.split('\n')[0]);
    }
}

function refusal(r, code, label) {
    assert.ok(r && typeof r === 'object', label + ': no result object');
    assert.strictEqual(r.code, code, label + ': code ' + JSON.stringify(r.code) + ' in ' + JSON.stringify(r).slice(0, 240));
    assert.ok(r.error, label + ': no error text');
}

function seedQuota(storeKey, limit) {
    const rawPath = typeof escrow.storePath === 'function' ? escrow.storePath() : null;
    assert.ok(rawPath, 'escrow.storePath() is unavailable');
    const file = path.isAbsolute(rawPath) ? rawPath : path.join(ROOT, rawPath);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    let doc = { budgets: {}, holds: {}, approvals: {}, quotas: {} };
    try {
        const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
        if (parsed && typeof parsed === 'object') {
            doc = Object.assign({}, doc, parsed);
            doc.quotas = Object.assign({}, parsed.quotas || {});
        }
    } catch (_e) { /* fresh store */ }
    doc.quotas[storeKey] = { count: 0, limit, windowStart: Date.now() };
    fs.writeFileSync(file, JSON.stringify(doc, null, 2));
    return file;
}

(async () => {
    console.log('\n=== stream gates (T1146-VANT-QA8VE) ===\n');

    await check('G1 traversal names refuse before create/delete/load mutate anything', async () => {
        const bad = '../k9-stream-escape';
        refusal(await stream.create(bad), 'VALIDATION_FAILED', 'create traversal');
        refusal(await stream.deleteStream(bad), 'VALIDATION_FAILED', 'delete traversal');
        refusal(await stream.load(bad), 'VALIDATION_FAILED', 'load traversal');
        refusal(stream.info(bad), 'VALIDATION_FAILED', 'info traversal');
        refusal(stream.peek(bad), 'VALIDATION_FAILED', 'peek traversal');
        refusal(stream.list(bad), 'VALIDATION_FAILED', 'list traversal');
        const listed = stream.list();
        assert.ok(Array.isArray(listed), 'CONTROL: list() stopped returning an array: ' + JSON.stringify(listed).slice(0, 160));
        assert.ok(!listed.includes(bad), 'the traversal name reached the queue map');
    });

    await check('G2 a seeded low quota is really consumed and persisted (no mock)', async () => {
        const name = 'k9-quota-real';
        const key = name + ':enqueue';
        const file = seedQuota(key, 1);
        const first = await stream.enqueue(name, { task: 'one' });
        assert.ok(first && first.id && !first.error, 'first enqueue refused under a fresh quota: ' + JSON.stringify(first).slice(0, 240));
        const second = await stream.enqueue(name, { task: 'two' });
        refusal(second, 'ESCROW_LIMIT', 'second enqueue over quota');
        assert.strictEqual(second.error, 'quota_exceeded', 'quota refusal error changed: ' + JSON.stringify(second));
        assert.strictEqual(second.limit, 1, 'quota refusal lost its limit: ' + JSON.stringify(second));
        const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
        const row = saved && saved.quotas && saved.quotas[key];
        assert.ok(row && row.count === 1, 'the accepted enqueue did not save quota usage 1: ' + JSON.stringify(row));
    });

    await check('G3 deleteStream avoids the escrow delete approval family and removes a created stream', async () => {
        const created = await stream.create('k9-delete-plain');
        assert.strictEqual(created.created, true, 'create refused: ' + JSON.stringify(created));
        const gone = await stream.deleteStream('k9-delete-plain');
        assert.strictEqual(gone.deleted, true, 'delete did not complete: ' + JSON.stringify(gone).slice(0, 240));
    });

    await check('G4 sandbox denials block create/delete/lease/release and read paths', async () => {
        const created = await stream.create('k9-gate-target');
        assert.strictEqual(created.created, true, 'setup create refused: ' + JSON.stringify(created));
        const enq = await stream.enqueue('k9-gate-target', { task: 'x' });
        assert.ok(enq && enq.id, 'setup enqueue refused: ' + JSON.stringify(enq));
        const workId = enq.id;

        sandbox.defaultSandbox.setCapabilities({ canRead: true, canWrite: false, canDelete: false });
        refusal(await stream.create('k9-denied-create'), 'CAPABILITY_NOT_ALLOWED', 'create with canWrite:false');
        const c = await stream.create('k9-denied-create');
        assert.strictEqual(c.capability, 'canWrite', 'create denial capability: ' + JSON.stringify(c));
        refusal(await stream.deleteStream('k9-gate-target'), 'CAPABILITY_NOT_ALLOWED', 'delete with canDelete:false');
        const d = await stream.deleteStream('k9-gate-target');
        assert.strictEqual(d.capability, 'canDelete', 'delete denial capability: ' + JSON.stringify(d));
        refusal(await stream.lease(workId, 'agent-a', 1000), 'CAPABILITY_NOT_ALLOWED', 'lease with canWrite:false');
        refusal(await stream.release(workId), 'CAPABILITY_NOT_ALLOWED', 'release with canWrite:false');

        sandbox.defaultSandbox.setCapabilities({ canRead: false, canWrite: true, canDelete: true });
        refusal(stream.list(), 'CAPABILITY_NOT_ALLOWED', 'list with canRead:false');
        refusal(stream.info('k9-gate-target'), 'CAPABILITY_NOT_ALLOWED', 'info with canRead:false');
        refusal(stream.peek('k9-gate-target'), 'CAPABILITY_NOT_ALLOWED', 'peek with canRead:false');
        refusal(stream.stats(), 'CAPABILITY_NOT_ALLOWED', 'stats with canRead:false');
        const info = stream.info('k9-gate-target');
        assert.strictEqual(info.capability, 'canRead', 'read denial capability: ' + JSON.stringify(info));

        sandbox.defaultSandbox.setCapabilities({ canRead: true, canWrite: true, canDelete: false });
        refusal(await stream.deleteStream('k9-gate-target'), 'CAPABILITY_NOT_ALLOWED', 'delete still denied without canDelete');
        const okCreate = await stream.create('k9-allowed-create');
        assert.strictEqual(okCreate.created, true, 'CONTROL: create with canWrite:true refused: ' + JSON.stringify(okCreate));

        sandbox.defaultSandbox.setCapabilities({ canRead: true, canWrite: true, canDelete: true });
        const leased = await stream.lease(workId, 'agent-a', 5000);
        assert.ok(leased && leased.workId === workId && leased.agentId === 'agent-a', 'lease shape: ' + JSON.stringify(leased));
        const released = await stream.release(workId);
        assert.ok(released && released.agentId === 'agent-a', 'release did not return the lease: ' + JSON.stringify(released));
        const gone = await stream.deleteStream('k9-gate-target');
        assert.strictEqual(gone.deleted, true, 'CONTROL: delete with canDelete:true refused: ' + JSON.stringify(gone).slice(0, 200));
        const readBack = stream.list();
        assert.ok(Array.isArray(readBack), 'CONTROL: list() with canRead:true refused: ' + JSON.stringify(readBack).slice(0, 160));
    });

    console.log('\n=== stream gates: ' + passed + ' passed, ' + failed + ' failed ===\n');
    if (failed) {
        for (const f of failures) console.log('  - ' + f);
    }
    process.exit(failed ? 1 : 0);
})().catch((e) => {
    console.error('FATAL ' + (e && (e.stack || e.message)));
    process.exit(1);
});
