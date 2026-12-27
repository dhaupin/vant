#!/usr/bin/env node
/**
 * Pins for T1162-VANT-RXX3J - same stream name across tenants in one brain.
 *
 *   N1 the first tenant keeps the legacy top-level file; a foreign tenant's
 *      direct enqueue on an unclaimed existing name still refuses RLS_DENIED;
 *   N2 explicit create lets a second tenant own the same name in its own
 *      scoped file; list/info/stats/leases stay per tenant and disk rows stay
 *      separate;
 *   N3 a fresh process loads each tenant's own same-name queue, keeps a third
 *      tenant refused, and lets the scoped owner continue enqueueing;
 *   N4 a sharded manifest and its parts for a colliding tenant stay under the
 *      tenant's scoped key while the top-level owner is untouched;
 *   N5 deleteStream removes only the owning tenant's manifest and shards; the
 *      other tenant's same-name stream survives on disk and after reload.
 *
 * Run: node tests/known-gap-stream-tenant-names.test.js
 */

'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const SCRATCH = 'stream-tenant-' + process.pid.toString(36);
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

function readJson(name) {
    return JSON.parse(fs.readFileSync(path.join(STREAM_DIR, name), 'utf8'));
}

function queueFiles() {
    if (!fs.existsSync(STREAM_DIR)) return [];
    return fs.readdirSync(STREAM_DIR)
        .filter(f => f.endsWith('.md') && !f.includes('.part-'))
        .sort();
}

function docForTenant(tenant) {
    for (const file of queueFiles()) {
        const doc = readJson(file);
        const scope = Array.isArray(doc) ? (doc[0] && doc[0].scope) : doc.scope;
        if (scope && scope.tenant === tenant) return { file, doc };
    }
    return null;
}

function child(code) {
    const stdout = execFileSync(process.execPath, ['-e', code], {
        cwd: ROOT,
        env: {
            ...process.env,
            VANT_BRAIN: SCRATCH,
            VANT_BRAIN_QUIET: '1',
            VANT_GATE_QUIET: '1'
        },
        encoding: 'utf8',
        timeout: 60000
    });
    const line = String(stdout).split('\n').find(l => l.startsWith('TENANTCHILD:'));
    assert.ok(line, 'child printed no verdict: ' + String(stdout).slice(-300));
    return JSON.parse(line.slice('TENANTCHILD:'.length));
}

const CHILD_PRELUDE = `
    const stream = require('./lib/stream');
    const mcp = require('./lib/mcp');
    const asTenant = (workspace, fn) => mcp._requestAls.run({
        verifiedCtx: { workspace, userId: 'user@' + workspace, roles: ['editor'] },
        token: null,
        guest: null
    }, fn);
    const out = {};
`;

(async () => {
    console.log('\n=== stream tenant same-name persistence (T1162-VANT-RXX3J) ===\n');
    fs.rmSync(STREAM_DIR, { recursive: true, force: true });

    let secondId = null;

    await check('N1 first tenant keeps the top-level file and an unclaimed foreign enqueue refuses', async () => {
        await asTenant('tenant-a', async () => {
            const c = await stream.create('shared-jobs');
            assert.strictEqual(c.created, true, 'tenant A create refused: ' + JSON.stringify(c));
            const enq = await stream.enqueue('shared-jobs', { owner: 'A' });
            assert.ok(enq && enq.id && enq.persisted === true, 'tenant A enqueue failed: ' + JSON.stringify(enq));
        });
        assert.ok(fs.existsSync(path.join(STREAM_DIR, 'shared-jobs.md')), 'first tenant did not keep legacy top-level path');
        const top = readJson('shared-jobs.md');
        assert.strictEqual(top.length, 1);
        assert.deepStrictEqual(top[0].scope, { tenant: 'tenant-a', brain: SCRATCH });

        await asTenant('tenant-b', async () => {
            const refused = await stream.enqueue('shared-jobs', { owner: 'B' });
            refusal(refused, 'direct foreign enqueue without create');
            refusal(stream.list('shared-jobs'), 'foreign list');
            refusal(await stream.load('shared-jobs'), 'foreign load');
        });
        const topAfter = readJson('shared-jobs.md');
        assert.strictEqual(topAfter.length, 1, 'refused foreign enqueue changed tenant A rows');
        assert.deepStrictEqual(topAfter[0].scope, { tenant: 'tenant-a', brain: SCRATCH });
    });

    await check('N2 explicit create gives tenant B its own scoped file and isolated views', async () => {
        await asTenant('tenant-b', async () => {
            const c = await stream.create('shared-jobs');
            assert.strictEqual(c.created, true, 'tenant B create same name refused: ' + JSON.stringify(c));
            const enq = await stream.enqueue('shared-jobs', { owner: 'B' });
            assert.ok(enq && enq.id && enq.persisted === true, 'tenant B enqueue failed: ' + JSON.stringify(enq));
            secondId = enq.id;
            const rows = stream.list('shared-jobs');
            assert.strictEqual(rows.length, 1, 'tenant B list mixed rows: ' + JSON.stringify(rows).slice(0, 200));
            assert.strictEqual(rows[0].task.owner, 'B');
            assert.deepStrictEqual(rows[0].scope, { tenant: 'tenant-b', brain: SCRATCH });
            assert.strictEqual(stream.info('shared-jobs').total, 1);
            assert.strictEqual(stream.stats().streams['shared-jobs'].total, 1);
        });
        await asTenant('tenant-a', async () => {
            const rows = stream.list('shared-jobs');
            assert.strictEqual(rows.length, 1, 'tenant A list mixed rows: ' + JSON.stringify(rows).slice(0, 200));
            assert.strictEqual(rows[0].task.owner, 'A');
            assert.strictEqual(stream.stats().streams['shared-jobs'].total, 1);
            refusal(await stream.lease(secondId, 'agent-a', 5000), 'tenant A lease of tenant B work');
        });

        const top = readJson('shared-jobs.md');
        assert.strictEqual(top.length, 1, 'tenant B write changed top-level tenant A file');
        assert.strictEqual(top[0].task.owner, 'A');
        const scoped = docForTenant('tenant-b');
        assert.ok(scoped, 'tenant B has no persisted queue document');
        assert.notStrictEqual(scoped.file, 'shared-jobs.md', 'tenant B reused the top-level file');
        assert.ok(/^t\.[0-9a-f]{16}\.s\.shared-jobs\.md$/.test(scoped.file),
            'tenant-scoped file is not in the scoped namespace: ' + scoped.file);
        assert.ok(Array.isArray(scoped.doc) && scoped.doc.length === 1);
        assert.strictEqual(scoped.doc[0].task.owner, 'B');
        assert.deepStrictEqual(scoped.doc[0].scope, { tenant: 'tenant-b', brain: SCRATCH });
    });

    await check('N3 fresh process loads each tenant same-name queue and keeps a third tenant refused', async () => {
        const out = child(CHILD_PRELUDE + `
            (async () => {
                out.a = await asTenant('tenant-a', async () => {
                    const loaded = await stream.load('shared-jobs');
                    return { loaded, owners: stream.list('shared-jobs').map(w => w.task && w.task.owner) };
                });
                out.b = await asTenant('tenant-b', async () => {
                    const loaded = await stream.load('shared-jobs');
                    const before = stream.list('shared-jobs').map(w => w.task && w.task.owner);
                    const enq = await stream.enqueue('shared-jobs', { owner: 'B2' });
                    return { loaded, before, enq, after: stream.list('shared-jobs').map(w => w.task && w.task.owner) };
                });
                out.c = await asTenant('tenant-c', async () => {
                    const loaded = await stream.load('shared-jobs');
                    const enq = await stream.enqueue('shared-jobs', { owner: 'C' });
                    return { loaded, enq };
                });
                out.aAfter = await asTenant('tenant-a', async () => stream.list('shared-jobs').map(w => w.task && w.task.owner));
                console.log('TENANTCHILD:' + JSON.stringify(out));
            })().catch(e => { console.error(e && e.stack || e); process.exit(1); });
        `);
        assert.strictEqual(out.a.loaded.loaded, true, 'tenant A fresh load failed: ' + JSON.stringify(out.a));
        assert.deepStrictEqual(out.a.owners, ['A']);
        assert.strictEqual(out.b.loaded.loaded, true, 'tenant B fresh load failed: ' + JSON.stringify(out.b));
        assert.deepStrictEqual(out.b.before, ['B']);
        assert.ok(out.b.enq && out.b.enq.persisted === true, 'tenant B fresh enqueue failed: ' + JSON.stringify(out.b.enq));
        assert.deepStrictEqual(out.b.after, ['B', 'B2']);
        refusal(out.c.loaded, 'third tenant fresh load');
        refusal(out.c.enq, 'third tenant fresh enqueue');
        assert.deepStrictEqual(out.aAfter, ['A'], 'tenant B fresh write leaked into tenant A');
        assert.strictEqual(readJson('shared-jobs.md').length, 1, 'top-level tenant A file changed');
    });

    await check('N4 colliding tenant sharded manifest and parts stay scoped; owner top-level stays intact', async () => {
        let topId = null;
        await asTenant('tenant-x', async () => {
            const enq = await stream.enqueue('shard-jobs', { owner: 'X' });
            assert.ok(enq && enq.persisted === true, 'tenant X enqueue failed: ' + JSON.stringify(enq));
            topId = enq.id;
        });
        let manifestFile = null;
        let manifest = null;
        for (let i = 0; i < 20; i++) {
            const r = await asTenant('tenant-y', async () => {
                if (i === 0) {
                    const c = await stream.create('shard-jobs');
                    assert.strictEqual(c.created, true, 'tenant Y create failed: ' + JSON.stringify(c));
                }
                return stream.enqueue('shard-jobs', { owner: 'Y', i, body: 'y'.repeat(5200) });
            });
            assert.ok(r && r.persisted === true, 'tenant Y enqueue ' + i + ' failed: ' + JSON.stringify(r).slice(0, 240));
        }
        const top = readJson('shard-jobs.md');
        assert.ok(Array.isArray(top) && top.length === 1, 'top-level shard-jobs was overwritten: ' + JSON.stringify(top).slice(0, 160));
        assert.strictEqual(top[0].id, topId);
        const scoped = docForTenant('tenant-y');
        assert.ok(scoped && scoped.file !== 'shard-jobs.md', 'tenant Y did not persist to a scoped file');
        manifestFile = scoped.file;
        manifest = scoped.doc;
        assert.ok(manifest && manifest.vantStream === 1, 'tenant Y did not shard: ' + JSON.stringify(manifest).slice(0, 160));
        assert.ok(manifest.parts >= 2, 'expected sharded manifest, got parts=' + manifest.parts);
        assert.deepStrictEqual(manifest.scope, { tenant: 'tenant-y', brain: SCRATCH });
        const base = manifestFile.replace(/\.md$/, '');
        const parts = fs.readdirSync(STREAM_DIR).filter(f => f.startsWith(base + '.part-'));
        assert.ok(parts.length >= 2, 'scoped parts missing: ' + JSON.stringify(fs.readdirSync(STREAM_DIR)));
        assert.strictEqual(fs.readdirSync(STREAM_DIR).filter(f => f.startsWith('shard-jobs.part-')).length, 0,
            'colliding tenant wrote top-level parts');

        const out = child(CHILD_PRELUDE + `
            (async () => {
                out.x = await asTenant('tenant-x', async () => {
                    const loaded = await stream.load('shard-jobs');
                    return { loaded, rows: stream.list('shard-jobs').length };
                });
                out.y = await asTenant('tenant-y', async () => {
                    const loaded = await stream.load('shard-jobs');
                    const rows = stream.list('shard-jobs');
                    return {
                        loaded, rows: rows.length,
                        owners: [...new Set(rows.map(w => w.task && w.task.owner))],
                        first: rows[0] && rows[0].task && rows[0].task.i,
                        last: rows[rows.length - 1] && rows[rows.length - 1].task && rows[rows.length - 1].task.i
                    };
                });
                out.z = await asTenant('tenant-z', async () => await stream.load('shard-jobs'));
                console.log('TENANTCHILD:' + JSON.stringify(out));
            })().catch(e => { console.error(e && e.stack || e); process.exit(1); });
        `);
        assert.strictEqual(out.x.loaded.loaded, true, 'tenant X sharded reload failed: ' + JSON.stringify(out.x));
        assert.strictEqual(out.x.rows, 1);
        assert.strictEqual(out.y.loaded.loaded, true, 'tenant Y sharded reload failed: ' + JSON.stringify(out.y.loaded));
        assert.strictEqual(out.y.loaded.complete, true, 'tenant Y sharded reload incomplete: ' + JSON.stringify(out.y.loaded));
        assert.strictEqual(out.y.rows, 20);
        assert.deepStrictEqual(out.y.owners, ['Y']);
        assert.strictEqual(out.y.first, 0);
        assert.strictEqual(out.y.last, 19);
        refusal(out.z, 'tenant Z sharded load');
    });

    await check('N5 deleteStream removes only the scoped owner manifest and shards', async () => {
        const manifestBefore = docForTenant('tenant-y');
        assert.ok(manifestBefore && manifestBefore.doc && manifestBefore.doc.vantStream === 1, 'sharded tenant Y manifest missing');
        const base = manifestBefore.file.replace(/\.md$/, '');
        const partsBefore = fs.readdirSync(STREAM_DIR).filter(f => f.startsWith(base + '.part-')).length;
        assert.ok(partsBefore >= 2);

        const del = await asTenant('tenant-y', async () => stream.deleteStream('shard-jobs'));
        assert.strictEqual(del.deleted, true, 'tenant Y delete failed: ' + JSON.stringify(del));
        assert.strictEqual(del.persistedRemoved, true, 'tenant Y manifest not removed');
        assert.strictEqual(del.partsRemoved, partsBefore, 'tenant Y parts removed mismatch: ' + JSON.stringify(del));
        assert.strictEqual(del.partsRemovedComplete, true);
        assert.ok(!fs.existsSync(path.join(STREAM_DIR, manifestBefore.file)), 'tenant Y manifest still exists');
        assert.strictEqual(fs.readdirSync(STREAM_DIR).filter(f => f.startsWith(base + '.part-')).length, 0,
            'tenant Y shards still exist');

        const top = readJson('shard-jobs.md');
        assert.ok(Array.isArray(top) && top.length === 1 && top[0].scope.tenant === 'tenant-x',
            'tenant Y delete touched tenant X top-level row: ' + JSON.stringify(top).slice(0, 160));
        await asTenant('tenant-x', async () => {
            const rows = stream.list('shard-jobs');
            assert.strictEqual(rows.length, 1, 'tenant X in-memory rows changed');
        });
        const out = child(CHILD_PRELUDE + `
            (async () => {
                out.x = await asTenant('tenant-x', async () => {
                    const loaded = await stream.load('shard-jobs');
                    return { loaded, rows: stream.list('shard-jobs').length };
                });
                out.y = await asTenant('tenant-y', async () => await stream.load('shard-jobs'));
                console.log('TENANTCHILD:' + JSON.stringify(out));
            })().catch(e => { console.error(e && e.stack || e); process.exit(1); });
        `);
        assert.strictEqual(out.x.loaded.loaded, true, 'tenant X top-level stream did not survive: ' + JSON.stringify(out.x));
        assert.strictEqual(out.x.rows, 1);
        refusal(out.y, 'tenant Y deleted stream load');
    });

    await check('N6 reserved tenant-scoped legacy names cannot alias or pre-claim another tenant', async () => {
        const crypto = require('crypto');
        const tagA = crypto.createHash('sha256').update('tenant-a').digest('hex').slice(0, 16);
        const tagB = crypto.createHash('sha256').update('tenant-b').digest('hex').slice(0, 16);

        await asTenant('tenant-a', async () => {
            const c = await stream.create('alias-target');
            assert.strictEqual(c.created, true, 'tenant A alias-target create failed: ' + JSON.stringify(c));
            const enq = await stream.enqueue('alias-target', { owner: 'alias' });
            assert.ok(enq && enq.persisted === true, 'tenant A alias-target enqueue failed: ' + JSON.stringify(enq));
        });
        const topPath = path.join(STREAM_DIR, 'alias-target.md');
        const topBefore = fs.readFileSync(topPath, 'utf8');
        const reservedOwn = 't.' + tagA + '.s.alias-target';
        await asTenant('tenant-a', async () => {
            refusal(await stream.create(reservedOwn), 'same-tenant reserved create', 'VALIDATION_FAILED');
            refusal(await stream.enqueue(reservedOwn, { owner: 'evil' }), 'same-tenant reserved enqueue', 'VALIDATION_FAILED');
            refusal(stream.list(reservedOwn), 'same-tenant reserved list', 'VALIDATION_FAILED');
            refusal(await stream.load(reservedOwn), 'same-tenant reserved load', 'VALIDATION_FAILED');
        });
        assert.ok(!fs.existsSync(path.join(STREAM_DIR, reservedOwn + '.md')), 'reserved legacy create wrote a file');
        assert.strictEqual(fs.readFileSync(topPath, 'utf8'), topBefore, 'reserved legacy attempt changed alias-target');
        await asTenant('tenant-a', async () => {
            const rows = stream.list('alias-target');
            assert.strictEqual(rows.length, 1, 'alias-target rows changed: ' + JSON.stringify(rows).slice(0, 200));
            assert.strictEqual(rows[0].task.owner, 'alias');
        });

        await asTenant('tenant-x', async () => {
            const c = await stream.create('block-jobs');
            assert.strictEqual(c.created, true, 'tenant X block-jobs create failed: ' + JSON.stringify(c));
            const enq = await stream.enqueue('block-jobs', { owner: 'X' });
            assert.ok(enq && enq.persisted === true, 'tenant X block-jobs enqueue failed: ' + JSON.stringify(enq));
        });
        const reservedForB = 't.' + tagB + '.s.block-jobs';
        await asTenant('tenant-c', async () => {
            refusal(await stream.create(reservedForB), 'cross-tenant pre-claim create', 'VALIDATION_FAILED');
            refusal(await stream.enqueue(reservedForB, { owner: 'C' }), 'cross-tenant pre-claim enqueue', 'VALIDATION_FAILED');
        });
        assert.ok(!fs.existsSync(path.join(STREAM_DIR, reservedForB + '.md')), 'cross-tenant pre-claim wrote a file');
        await asTenant('tenant-b', async () => {
            const c = await stream.create('block-jobs');
            assert.strictEqual(c.created, true, 'tenant B create after pre-claim attempt failed: ' + JSON.stringify(c));
            const enq = await stream.enqueue('block-jobs', { owner: 'B' });
            assert.ok(enq && enq.persisted === true, 'tenant B enqueue after pre-claim attempt failed: ' + JSON.stringify(enq));
            const rows = stream.list('block-jobs');
            assert.strictEqual(rows.length, 1);
            assert.strictEqual(rows[0].task.owner, 'B');
        });
        assert.ok(fs.existsSync(path.join(STREAM_DIR, reservedForB + '.md')), 'victim scoped file missing');
        const scopedDoc = readJson(reservedForB + '.md');
        assert.strictEqual(scopedDoc.length, 1);
        assert.strictEqual(scopedDoc[0].task.owner, 'B');
        const top = readJson('block-jobs.md');
        assert.strictEqual(top.length, 1);
        assert.strictEqual(top[0].task.owner, 'X');
    });

    await check('N7 non-queue stream documents fail closed and are never overwritten', async () => {
        fs.mkdirSync(STREAM_DIR, { recursive: true });
        const notePath = path.join(STREAM_DIR, 'notes.md');
        const note = 'FOREIGN MARKDOWN NOTE\n';
        fs.writeFileSync(notePath, note);
        await asTenant('tenant-a', async () => {
            refusal(await stream.enqueue('notes', { owner: 'A' }), 'non-queue markdown enqueue');
            refusal(await stream.create('notes'), 'non-queue markdown create');
            const loaded = await stream.load('notes');
            assert.strictEqual(loaded.loaded, false, 'non-queue load did not refuse: ' + JSON.stringify(loaded));
            assert.strictEqual(loaded.reason, 'not_a_queue', 'non-queue load reason: ' + JSON.stringify(loaded));
        });
        assert.strictEqual(fs.readFileSync(notePath, 'utf8'), note, 'non-queue markdown was modified or overwritten');

        const note2Path = path.join(STREAM_DIR, 'meta-note.md');
        const note2 = JSON.stringify({ note: 'not a queue' });
        fs.writeFileSync(note2Path, note2);
        await asTenant('tenant-a', async () => {
            refusal(await stream.enqueue('meta-note', { owner: 'A' }), 'non-queue JSON enqueue');
            const loaded = await stream.load('meta-note');
            assert.strictEqual(loaded.loaded, false, 'non-queue JSON load did not refuse: ' + JSON.stringify(loaded));
            assert.strictEqual(loaded.reason, 'not_a_queue', 'non-queue JSON load reason: ' + JSON.stringify(loaded));
        });
        assert.strictEqual(fs.readFileSync(note2Path, 'utf8'), note2, 'non-queue JSON was overwritten');
    });

    console.log('\n=== stream tenant same-name: ' + passed + ' passed, ' + failed + ' failed ===\n');
    if (failed) {
        for (const f of failures) console.log('  - ' + f);
    }
    process.exit(failed ? 1 : 0);
})().catch((e) => {
    console.error('FATAL ' + (e && (e.stack || e.message)));
    process.exit(1);
});
