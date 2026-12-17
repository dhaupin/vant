#!/usr/bin/env node
/**
 * (round 120) RETURNED REFUSALS KEEP THEIR CODE - the queue, gate, storage,
 * cron and sync paths.
 *
 * Triage of `return { error: ... }` sites in lib/ found three families:
 * degraded successes (`{ data, error }` when a sub-step failed), probe/state
 * reports (`{ state: 'unreadable', error }`), and REAL refusals whose caller
 * had no code to map to a status. This suite pins the real refusals fixed in
 * lib/stream.js, lib/gate.js, lib/storage/brain.js, lib/cron.js and
 * lib/sync.js against the ONE status table (`errors.httpStatusFor`) and the
 * returned-refusal classifier (`statusForResult`). Every error text stays
 * byte-identical; only `code` (and a known `retryAfterSeconds`) was added.
 *
 * PINS:
 *   Q1  stream enqueue with an explicit canWrite:false sandbox ->
 *       error 'sandbox_denied', code CAPABILITY_NOT_ALLOWED (403); the
 *       restored sandbox allows again (CONTROL).
 *   Q2  stream gate validation refusal -> code VALIDATION_FAILED (400).
 *   Q3  stream gate rate refusal -> code RATE_LIMIT_EXCEEDED (429) with the
 *       limiter's retryAfterSeconds hint when the seam gives one.
 *   Q4  stream gate escrow quota refusal -> code ESCROW_LIMIT (429, rule
 *       3600) and retryAfterSeconds from checkQuota.
 *   Q5  stream complete/fail of an unknown work id -> code NOT_FOUND (404).
 *   Q6  stream create twice -> code CONFLICT (409); deleteStream of a
 *       missing stream -> code NOT_FOUND (404).
 *   Q7  gate.checkCapability when sandbox.can() throws -> code
 *       GATE_SANDBOX_UNAVAILABLE (table 500) with the message kept; a plain
 *       explicit deny still answers { allowed: false } with no code (CONTROL).
 *   Q8  BrainStorage read/write with an explicit deny -> STORAGE_READ_DENIED
 *       / STORAGE_WRITE_DENIED (403).
 *   Q9  cron.run and cron.grant for a job not in this process -> NOT_FOUND.
 *   Q10 sync pullAny/pushAll with no configured provider -> CONFIG_MISSING
 *       (table 500) and the error text kept; rebase of an unknown provider ->
 *       NOT_FOUND (404), unconfigured provider -> CONFIG_MISSING; pushPublic
 *       with no configured provider -> CONFIG_MISSING.
 *
 * Run: node tests/returned-refusal-carry-queue.test.js
 */

'use strict';

require('./scratch-brain').scratchBrain('r120-queue');

process.env.VANT_GATE_QUIET = '1';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const sandbox = require(path.join(ROOT, 'lib', 'sandbox'));
const ALLOW = { canRead: true, canWrite: true, canNetwork: true, canTrade: true, canSpawn: true };
sandbox.defaultSandbox.setCapabilities(ALLOW);

const errors = require(path.join(ROOT, 'lib', 'error'));
const { statusForResult } = require(path.join(ROOT, 'lib', 'status-result'));
const stream = require(path.join(ROOT, 'lib', 'stream'));
const gate = require(path.join(ROOT, 'lib', 'gate'));
const vaf = require(path.join(ROOT, 'lib', 'vaf'));
const qos = require(path.join(ROOT, 'lib', 'qos'));
const escrow = require(path.join(ROOT, 'lib', 'escrow'));
const cron = require(path.join(ROOT, 'lib', 'cron'));
const sync = require(path.join(ROOT, 'lib', 'sync'));
const { BrainStorage } = require(path.join(ROOT, 'lib', 'storage'));

let passed = 0, failed = 0;
const failures = [];
async function test(name, fn) {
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

/** A refusal must carry a code, and the code must answer the expected status. */
function assertRefusal(r, code, status, label) {
    assert.ok(r && typeof r === 'object', label + ': no result object');
    assert.strictEqual(r.code, code, label + ': code is ' + JSON.stringify(r.code) + ' in ' + JSON.stringify(r).slice(0, 220));
    assert.strictEqual(errors.httpStatusFor({ code: r.code }), status, label + ': table disagrees for ' + code);
    const verdict = statusForResult(r);
    assert.strictEqual(verdict.refusal, true, label + ': not read as a refusal: ' + JSON.stringify(verdict));
    assert.strictEqual(verdict.status, status, label + ': statusForResult status ' + verdict.status);
}

async function main() {
    // ------------------------------------------------------------ stream gate
    await test('Q1 stream enqueue is denied typed under canWrite:false, then allowed when restored', async () => {
        sandbox.defaultSandbox.setCapabilities(Object.assign({}, ALLOW, { canWrite: false }));
        try {
            const r = await stream.enqueue('r120-s1', { task: 'denied' });
            assert.strictEqual(r.error, 'sandbox_denied', 'error text changed: ' + JSON.stringify(r));
            assert.strictEqual(r.capability, 'canWrite', 'capability lost: ' + JSON.stringify(r));
            assertRefusal(r, 'CAPABILITY_NOT_ALLOWED', 403, 'stream.enqueue sandbox');
            assert.strictEqual(statusForResult(r).code, 'CAPABILITY_NOT_ALLOWED');
        } finally {
            sandbox.defaultSandbox.setCapabilities(ALLOW);
        }
        const ok = await stream.enqueue('r120-s1', { task: 'allowed' });
        assert.ok(ok && ok.id && !ok.error, 'CONTROL: restored sandbox did not allow: ' + JSON.stringify(ok));
    });

    await test('Q2 stream gate validation refusal carries VALIDATION_FAILED (400)', async () => {
        const had = Object.prototype.hasOwnProperty.call(vaf, 'validate');
        const prev = vaf.validate;
        vaf.validate = async () => ({ valid: false, reason: 'r120 bad input' });
        try {
            const r = await stream.enqueue('r120-s2', { task: 'x' });
            assert.strictEqual(r.error, 'r120 bad input', 'error text changed: ' + JSON.stringify(r));
            assertRefusal(r, 'VALIDATION_FAILED', 400, 'stream validation');
        } finally {
            if (had) vaf.validate = prev; else delete vaf.validate;
        }
    });

    await test('Q3 stream gate rate refusal carries RATE_LIMIT_EXCEEDED and the seam hint', async () => {
        const had = Object.prototype.hasOwnProperty.call(qos, 'check');
        const prev = qos.check;
        qos.check = async () => ({ allowed: false, retryAfter: 7, retryAfterSeconds: 58 });
        try {
            const r = await stream.enqueue('r120-s3', { task: 'x' });
            assert.strictEqual(r.error, 'rate_limited', 'error text changed: ' + JSON.stringify(r));
            assert.strictEqual(r.retryAfter, 7, 'retryAfter field lost: ' + JSON.stringify(r));
            assert.strictEqual(r.retryAfterSeconds, 58, 'hint not carried: ' + JSON.stringify(r));
            assertRefusal(r, 'RATE_LIMIT_EXCEEDED', 429, 'stream rate');
            assert.strictEqual(statusForResult(r).retryAfterSeconds, 58);
        } finally {
            qos.check = prev;
            if (!had) delete qos.check;
        }
    });

    await test('Q4 stream gate quota refusal carries ESCROW_LIMIT (429) and checkQuota retryAfterSeconds', async () => {
        const hadN = Object.prototype.hasOwnProperty.call(escrow, 'needsApproval');
        const prevN = escrow.needsApproval;
        const prevQ = escrow.checkQuota;
        escrow.needsApproval = () => false;
        escrow.checkQuota = () => ({ allowed: false, limit: 3, retryAfterSeconds: 3600 });
        try {
            const r = await stream.enqueue('r120-s4', { task: 'x' });
            assert.strictEqual(r.error, 'quota_exceeded', 'error text changed: ' + JSON.stringify(r));
            assert.strictEqual(r.limit, 3, 'limit field lost: ' + JSON.stringify(r));
            assert.strictEqual(r.retryAfterSeconds, 3600, 'hint not carried: ' + JSON.stringify(r));
            assertRefusal(r, 'ESCROW_LIMIT', 429, 'stream quota');
            assert.strictEqual(errors.retryAfterFor({ code: 'ESCROW_LIMIT' }), 3600, 'table rule drifted');
            assert.strictEqual(statusForResult(r).retryAfterSeconds, 3600);
        } finally {
            if (hadN) escrow.needsApproval = prevN; else delete escrow.needsApproval;
            escrow.checkQuota = prevQ;
        }
    });

    // --------------------------------------------------------- stream results
    await test('Q5 stream complete and fail of an unknown work id carry NOT_FOUND (404)', async () => {
        const c = await stream.complete('w_r120_missing', { ok: true });
        assert.strictEqual(c.error, 'Work not found: w_r120_missing', 'complete error text changed: ' + JSON.stringify(c));
        assertRefusal(c, 'NOT_FOUND', 404, 'stream.complete missing');
        const f = await stream.fail('w_r120_missing', 'boom');
        assert.strictEqual(f.error, 'Work not found: w_r120_missing', 'fail error text changed: ' + JSON.stringify(f));
        assertRefusal(f, 'NOT_FOUND', 404, 'stream.fail missing');
    });

    await test('Q6 stream create duplicate is CONFLICT (409) and delete of a missing stream is NOT_FOUND', async () => {
        const first = await stream.create('r120-dup');
        assert.ok(first && first.created === true, 'first create failed: ' + JSON.stringify(first));
        const dup = await stream.create('r120-dup');
        assert.strictEqual(dup.error, 'Stream exists: r120-dup', 'error text changed: ' + JSON.stringify(dup));
        assertRefusal(dup, 'CONFLICT', 409, 'stream.create duplicate');
        const gone = await stream.deleteStream('r120-never-created');
        assert.strictEqual(gone.error, 'Stream not found: r120-never-created', 'error text changed: ' + JSON.stringify(gone));
        assertRefusal(gone, 'NOT_FOUND', 404, 'stream.deleteStream missing');
    });

    // -------------------------------------------------------------------- gate
    await test('Q7 gate.checkCapability names a broken sandbox; a plain deny keeps no code', () => {
        const boom = gate.checkCapability('canWrite', {
            scope: 'r120-pin',
            sandbox: { _explicitlyConfigured: true, can() { throw new Error('sandbox boom'); } }
        });
        assert.strictEqual(boom.allowed, false);
        assert.strictEqual(boom.error, 'sandbox boom', 'message lost');
        assert.strictEqual(boom.code, 'GATE_SANDBOX_UNAVAILABLE');
        assert.strictEqual(errors.httpStatusFor({ code: boom.code }), 500);
        const deny = gate.checkCapability('canWrite', {
            scope: 'r120-pin',
            sandbox: { _explicitlyConfigured: true, can() { return false; } }
        });
        assert.deepStrictEqual(deny, { allowed: false }, 'CONTROL: plain deny shape changed');
    });

    // ----------------------------------------------------------------- storage
    await test('Q8 BrainStorage read/write capability refusals carry STORAGE_READ_DENIED / STORAGE_WRITE_DENIED (403)', () => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vant-r120-'));
        try {
            const store = new BrainStorage({ basePath: dir });
            sandbox.defaultSandbox.setCapabilities(Object.assign({}, ALLOW, { canRead: false }));
            const got = store.get('notes', 'key');
            assert.strictEqual(got.error, 'Sandbox: capability not allowed - canRead is false', 'read error text changed: ' + JSON.stringify(got));
            assertRefusal(got, 'STORAGE_READ_DENIED', 403, 'BrainStorage.get');
            sandbox.defaultSandbox.setCapabilities(Object.assign({}, ALLOW, { canWrite: false }));
            const put = store.write('notes', 'key', 'value');
            assert.strictEqual(put.error, 'Sandbox: capability not allowed - canWrite is false', 'write error text changed: ' + JSON.stringify(put));
            assertRefusal(put, 'STORAGE_WRITE_DENIED', 403, 'BrainStorage.write');
        } finally {
            sandbox.defaultSandbox.setCapabilities(ALLOW);
            try { fs.rmSync(dir, { recursive: true, force: true }); } catch (e) { /* absent */ }
        }
    });

    // -------------------------------------------------------------------- cron
    await test('Q9 cron.run and cron.grant for a missing job carry NOT_FOUND (404)', async () => {
        const r = await cron.run('r120-no-such-job');
        assert.strictEqual(r.error, 'Task not found or disabled', 'run error text changed: ' + JSON.stringify(r));
        assertRefusal(r, 'NOT_FOUND', 404, 'cron.run missing');
        const g = cron.grant('r120-no-such-job');
        assert.strictEqual(g.id, 'r120-no-such-job');
        assert.strictEqual(g.error, 'Task not found in this process: r120-no-such-job', 'grant error text changed: ' + JSON.stringify(g));
        assertRefusal(g, 'NOT_FOUND', 404, 'cron.grant missing');
    });

    // -------------------------------------------------------------------- sync
    await test('Q10 sync no-provider and provider refusals carry their table codes', async () => {
        sync._clearTestProviders();
        sync._setTestProvider('__r120_none__', {
            getType: () => '__r120_none__',
            isConfigured: () => false
        });
        try {
            const pulled = await sync.pullAny({});
            assert.strictEqual(pulled.error, 'No providers configured', 'pull error text changed: ' + JSON.stringify(pulled));
            assertRefusal(pulled, 'CONFIG_MISSING', 500, 'sync.pullAny no providers');
            const pushed = await sync.pushAll({ commitMessage: 'r120 pin' });
            assert.strictEqual(pushed.error, 'No providers configured', 'push error text changed: ' + JSON.stringify(pushed));
            assertRefusal(pushed, 'CONFIG_MISSING', 500, 'sync.pushAll no providers');
            const unknown = await sync.rebase('r120-no-such-provider');
            assert.strictEqual(unknown.error, 'Provider r120-no-such-provider not found', 'rebase not-found text changed: ' + JSON.stringify(unknown));
            assertRefusal(unknown, 'NOT_FOUND', 404, 'sync.rebase unknown provider');
            const unconfigured = await sync.rebase('__r120_none__');
            assert.strictEqual(unconfigured.error, 'Provider __r120_none__ not configured', 'rebase unconfigured text changed: ' + JSON.stringify(unconfigured));
            assertRefusal(unconfigured, 'CONFIG_MISSING', 500, 'sync.rebase unconfigured provider');
            sync.setPrivacy('r120-repo', 'public');
            const selected = await sync.pushPublic();
            assert.strictEqual(selected.success, false, 'pushPublic claimed success: ' + JSON.stringify(selected));
            assert.ok(/repo is a configured sync provider/.test(selected.error || ''), 'pushPublic error text changed: ' + JSON.stringify(selected));
            assertRefusal(selected, 'CONFIG_MISSING', 500, 'sync.pushPublic no configured provider');
        } finally {
            sync._clearTestProviders();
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
