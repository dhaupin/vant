#!/usr/bin/env node
/**
 * Pins for T1154-VANT-W5RVW - stream tenant/owner scoping.
 *
 *   S1  a row enqueued under a verified MCP tenant carries explicit tenant +
 *       brain scope in memory and in the persisted JSON document;
 *   S2  another tenant cannot list, read, poll, load, mutate, lease or delete
 *       that stream; aggregate stats hide it; caller options cannot spoof scope;
 *   S3  each tenant keeps its own same-scope streams and the owner tenant still
 *       completes/leases its own work;
 *   S4  legacy rows with no scope stay readable in the default workspace, get
 *       stamped with the default scope on write, and named tenants refuse them;
 *   S5  mixed or invalid persisted scopes fail closed for every tenant.
 *
 * Run: node tests/known-gap-stream-scoping.test.js
 */

'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const SCRATCH = 'stream-scope-' + process.pid.toString(36);
require('./scratch-brain').scratchBrain(SCRATCH);
process.env.VANT_GATE_QUIET = '1';

const stream = require(path.join(ROOT, 'lib', 'stream'));
const mcp = require(path.join(ROOT, 'lib', 'mcp'));
const STREAM_DIR = path.join(ROOT, 'models', 'private', SCRATCH, 'stream');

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

function asTenant(workspace, fn) {
    return mcp._requestAls.run({
        verifiedCtx: { workspace, userId: 'user@' + workspace, roles: ['editor'] },
        token: null,
        guest: null
    }, fn);
}

function refusal(r, label, code = 'RLS_DENIED') {
    assert.ok(r && typeof r === 'object', label + ': no result object');
    assert.strictEqual(r.code, code, label + ': code ' + JSON.stringify(r.code) + ' in ' + JSON.stringify(r).slice(0, 240));
    assert.ok(r.error, label + ': no error text');
}

function readDisk(name) {
    const raw = fs.readFileSync(path.join(STREAM_DIR, name + '.md'), 'utf8');
    return JSON.parse(raw);
}

(async () => {
    console.log('\n=== stream tenant/brain scoping (T1154-VANT-W5RVW) ===\n');
    fs.rmSync(STREAM_DIR, { recursive: true, force: true });

    let enqA = null;

    await check('S1 tenant A row records tenant + brain scope in memory and on disk', async () => {
        await asTenant('tenant-a', async () => {
            enqA = await stream.enqueue('jobs-scope', { task: { secret: 'A' } });
            assert.ok(enqA && enqA.id && !enqA.error, 'enqueue refused: ' + JSON.stringify(enqA));
            assert.strictEqual(enqA.persisted, true, 'first enqueue not durable: ' + JSON.stringify(enqA));
            const rows = stream.list('jobs-scope');
            assert.strictEqual(rows.length, 1, 'tenant A list lost its row: ' + JSON.stringify(rows).slice(0, 200));
            assert.deepStrictEqual(rows[0].scope, { tenant: 'tenant-a', brain: SCRATCH });
        });
        const doc = readDisk('jobs-scope');
        assert.ok(Array.isArray(doc) && doc.length === 1, 'persisted stream is not a one-row array');
        assert.deepStrictEqual(doc[0].scope, { tenant: 'tenant-a', brain: SCRATCH });
    });

    await check('S2 tenant B is refused on every read/write path and aggregate list/stats hide A', async () => {
        await asTenant('tenant-b', async () => {
            assert.ok(!stream.list().includes('jobs-scope'), 'list() leaked tenant A stream name');
            refusal(stream.list('jobs-scope'), 'list foreign');
            refusal(stream.info('jobs-scope'), 'info foreign');
            refusal(stream.peek('jobs-scope'), 'peek foreign');
            refusal(await stream.poll('jobs-scope'), 'poll foreign');
            refusal(await stream.load('jobs-scope'), 'load foreign');
            refusal(await stream.deleteStream('jobs-scope'), 'delete foreign');
            refusal(await stream.complete(enqA.id, { ok: true }), 'complete foreign');
            refusal(await stream.fail(enqA.id, 'x'), 'fail foreign');
            refusal(await stream.lease(enqA.id, 'agent-b', 1000), 'lease foreign');
            refusal(await stream.release(enqA.id), 'release foreign');
            const stats = stream.stats();
            assert.ok(!Object.prototype.hasOwnProperty.call(stats.streams, 'jobs-scope'), 'stats leaked tenant A stream');
            const loaded = await stream.load('jobs-scope');
            assert.strictEqual(loaded.loaded, false, 'foreign load did not answer loaded:false');
        });
        const doc = readDisk('jobs-scope');
        assert.strictEqual(doc.length, 1, 'tenant B mutated tenant A disk rows');
        assert.deepStrictEqual(doc[0].scope, { tenant: 'tenant-a', brain: SCRATCH });
    });

    await check('S3 each tenant keeps its own streams and tenant A still owns its row', async () => {
        let enqB = null;
        await asTenant('tenant-b', async () => {
            enqB = await stream.enqueue('tenant-b-jobs', { task: { secret: 'B' } });
            assert.ok(enqB && enqB.id && !enqB.error, 'tenant B enqueue refused: ' + JSON.stringify(enqB));
            const names = stream.list();
            assert.ok(names.includes('tenant-b-jobs'), 'tenant B lost its own stream');
            assert.ok(!names.includes('jobs-scope'), 'tenant B saw tenant A stream');
            assert.strictEqual(stream.info('tenant-b-jobs').total, 1);
        });
        await asTenant('tenant-a', async () => {
            assert.ok(!stream.list().includes('tenant-b-jobs'), 'tenant A saw tenant B stream');
            const rows = stream.list('jobs-scope');
            assert.strictEqual(rows.length, 1, 'tenant A lost its row');
            assert.strictEqual(rows[0].status, 'pending', 'foreign attempt changed tenant A row status');
            const item = await stream.poll('jobs-scope');
            assert.ok(item && item.id === enqA.id, 'tenant A poll lost its work: ' + JSON.stringify(item));
            const leased = await stream.lease(enqA.id, 'agent-a', 5000);
            assert.strictEqual(leased.agentId, 'agent-a');
            assert.strictEqual(stream.checkLease(enqA.id).agentId, 'agent-a');
            const rel = await stream.release(enqA.id);
            assert.strictEqual(rel.agentId, 'agent-a');
            const done = await stream.complete(enqA.id, { ok: true });
            assert.strictEqual(done.status, 'completed', 'tenant A complete refused: ' + JSON.stringify(done));
            assert.strictEqual(stream.list('jobs-scope', { status: 'completed' }).length, 1);
        });
        const docA = readDisk('jobs-scope');
        assert.strictEqual(docA.length, 1);
        assert.strictEqual(docA[0].status, 'completed');
        assert.deepStrictEqual(docA[0].scope, { tenant: 'tenant-a', brain: SCRATCH });
        const docB = readDisk('tenant-b-jobs');
        assert.deepStrictEqual(docB[0].scope, { tenant: 'tenant-b', brain: SCRATCH });
    });

    await check('S4 caller options cannot spoof tenant/owner scope', async () => {
        await asTenant('tenant-a', async () => {
            const c = await stream.create('spoofed-name', {
                tenant: 'tenant-b', owner: 'evil', scope: { tenant: 'tenant-b', brain: 'other-brain' }
            });
            assert.strictEqual(c.created, true, 'tenant A create with tampered options refused: ' + JSON.stringify(c));
        });
        await asTenant('tenant-b', async () => {
            refusal(stream.list('spoofed-name'), 'spoofed list foreign');
            refusal(await stream.load('spoofed-name'), 'spoofed load foreign');
        });
        await asTenant('tenant-a', async () => {
            const enq = await stream.enqueue('spoofed-name', { task: 'still-a' });
            assert.ok(enq && enq.persisted === true, 'tenant A spoofed-name enqueue failed: ' + JSON.stringify(enq));
            assert.strictEqual(stream.list('spoofed-name')[0].scope.tenant, 'tenant-a');
            const del = await stream.deleteStream('spoofed-name');
            assert.strictEqual(del.deleted, true, 'tenant A delete failed: ' + JSON.stringify(del));
        });
    });

    await check('S5 legacy unscoped rows stay readable in the default tenant and stamp on write', async () => {
        fs.mkdirSync(STREAM_DIR, { recursive: true });
        const legacyPath = path.join(STREAM_DIR, 'legacy-default.md');
        fs.writeFileSync(legacyPath, JSON.stringify([{
            id: 'w_legacy_default', stream: 'legacy-default', task: { legacy: true },
            status: 'pending', created: Date.now(), started: null, completed: null, result: null
        }]));
        await asTenant('tenant-b', async () => {
            const r = await stream.load('legacy-default');
            assert.strictEqual(r.loaded, false, 'named tenant loaded a legacy unscoped row');
            refusal(r, 'legacy named load');
        });
        const loaded = await stream.load('legacy-default');
        assert.strictEqual(loaded.loaded, true, 'default tenant could not load legacy row: ' + JSON.stringify(loaded));
        assert.strictEqual(loaded.legacyRows, 1, 'legacy row count not reported: ' + JSON.stringify(loaded));
        const rows = stream.list('legacy-default');
        assert.strictEqual(rows.length, 1);
        assert.deepStrictEqual(rows[0].scope, { tenant: 'default', brain: SCRATCH });
        const added = await stream.enqueue('legacy-default', { task: { fresh: true } });
        assert.ok(added && added.persisted === true, 'default tenant enqueue failed: ' + JSON.stringify(added));
        const doc = readDisk('legacy-default');
        assert.strictEqual(doc.length, 2, 'legacy merge lost a row');
        assert.ok(doc.every(r => r.scope && r.scope.tenant === 'default' && r.scope.brain === SCRATCH),
            'legacy row was not stamped on write: ' + JSON.stringify(doc.map(r => r.scope)));
    });

    await check('S6 mixed or invalid persisted scopes fail closed for every tenant', async () => {
        fs.writeFileSync(path.join(STREAM_DIR, 'mixed-scope.md'), JSON.stringify([
            { id: 'w_mixed_1', stream: 'mixed-scope', task: { a: 1 }, status: 'pending', scope: { tenant: 'tenant-a', brain: SCRATCH } },
            { id: 'w_mixed_2', stream: 'mixed-scope', task: { a: 2 }, status: 'pending' }
        ]));
        await asTenant('tenant-a', async () => {
            refusal(await stream.load('mixed-scope'), 'mixed tenant-a load');
        });
        refusal(await stream.load('mixed-scope'), 'mixed default load');
        fs.writeFileSync(path.join(STREAM_DIR, 'bad-scope.md'), JSON.stringify([
            { id: 'w_bad_1', stream: 'bad-scope', task: { a: 1 }, status: 'pending', scope: { tenant: 'tenant-a' } }
        ]));
        await asTenant('tenant-a', async () => {
            refusal(await stream.load('bad-scope'), 'bad-scope tenant-a load');
        });
    });

    await check('S7 a fresh process loads for the owning tenant and refuses another tenant on disk', async () => {
        const code = `
            const stream = require('./lib/stream');
            const mcp = require('./lib/mcp');
            (async () => {
                const out = {};
                out.owner = await mcp._requestAls.run({ verifiedCtx: { workspace: 'tenant-a', userId: 'u-a' } }, async () => {
                    const loaded = await stream.load('jobs-scope');
                    return { loaded, count: stream.list('jobs-scope').length };
                });
                out.other = await mcp._requestAls.run({ verifiedCtx: { workspace: 'tenant-b', userId: 'u-b' } }, async () => {
                    const loaded = await stream.load('jobs-scope');
                    const enq = await stream.enqueue('jobs-scope', { task: 'intruder' });
                    return { loaded, enq };
                });
                console.log('SCOPECHILD:' + JSON.stringify(out));
            })().catch((e) => { console.error(e && e.stack || e); process.exit(1); });
        `;
        const stdout = execFileSync(process.execPath, ['-e', code], {
            cwd: ROOT,
            env: { ...process.env, VANT_BRAIN: SCRATCH, VANT_BRAIN_QUIET: '1', VANT_GATE_QUIET: '1' },
            encoding: 'utf8', timeout: 60000
        });
        const line = String(stdout).split('\n').find((l) => l.startsWith('SCOPECHILD:'));
        assert.ok(line, 'child printed no verdict: ' + String(stdout).slice(-300));
        const out = JSON.parse(line.slice('SCOPECHILD:'.length));
        assert.strictEqual(out.owner.loaded.loaded, true, 'owner tenant could not load persisted stream: ' + JSON.stringify(out.owner));
        assert.strictEqual(out.owner.count, 1, 'owner load returned wrong row count');
        assert.strictEqual(out.other.loaded.code, 'RLS_DENIED', 'foreign load on fresh disk was not refused: ' + JSON.stringify(out.other.loaded));
        assert.strictEqual(out.other.enq.code, 'RLS_DENIED', 'foreign enqueue on fresh disk was not refused: ' + JSON.stringify(out.other.enq));
        const doc = readDisk('jobs-scope');
        assert.strictEqual(doc.length, 1, 'foreign child enqueue changed tenant A disk rows');
        assert.deepStrictEqual(doc[0].scope, { tenant: 'tenant-a', brain: SCRATCH });
    });

    console.log('\n=== stream scoping: ' + passed + ' passed, ' + failed + ' failed ===\n');
    if (failed) {
        for (const f of failures) console.log('  - ' + f);
    }
    process.exit(failed ? 1 : 0);
})().catch((e) => {
    console.error('FATAL ' + (e && (e.stack || e.message)));
    process.exit(1);
});
