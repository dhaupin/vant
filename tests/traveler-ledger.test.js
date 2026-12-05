#!/usr/bin/env node
'use strict';
/**
 * The traveler LEDGER read (the lineage view) — pins.
 *
 * Issue #463's read half needs rows with timestamps and stage names, and a
 * gap rendered AS a gap. The door already served ONE packet's stations; what
 * had no surface was the JOB's recorded landings, because the pin index
 * carries no job key: `t.tr` is the schema version and `id` moves by content
 * on every advance. `lib/traveler.lineage()` proves ancestry through the one
 * handle the append-only law guarantees — an earlier packet is a
 * byte-identical PREFIX of a later one — and reports what it cannot prove
 * instead of guessing.
 *
 * Run: node tests/traveler-ledger.test.js
 */
const assert = require('assert');
const path = require('path');
const fs = require('fs');

const ROOT = path.resolve(__dirname, '..');
require('./scratch-brain').scratchBrain('traveler-ledger-' + Date.now().toString(36));
require(path.join(ROOT, 'lib', 'sandbox')).defaultSandbox.setCapabilities({
    canRead: true, canWrite: true, canNetwork: true, canExec: true
});
const T = require(path.join(ROOT, 'lib', 'traveler'));
const { spawnCollect } = require('./_child');

let passed = 0, failed = 0;
async function pin(name, fn) {
    try {
        await fn();
        passed++;
        console.log('  \u2713 ' + name);
    } catch (e) {
        failed++;
        console.log('  \u2717 ' + name + ': ' + String(e.message).split('\n')[0]);
    }
}

(async () => {
    // A contiguous job: open -> station:press, both landed in this brain.
    const a1 = T.mint({ from: 'press-1', slots: { title: 'the ledger job' } });
    const a2 = T.advance(a1, { op: 'station:press', by: 'press-2' });
    T.persist(a1);
    T.persist(a2);

    await pin('L1: a contiguous lineage lists every landing in seq order, stage + station read from each verifiable body', () => {
        const L = T.lineage(a2);
        assert.strictEqual(L.empty, false);
        assert.strictEqual(L.id, a2.id);
        assert.deepStrictEqual(L.rows.map((r) => r.seq), [1, 2]);
        assert.deepStrictEqual(L.rows.map((r) => r.op), ['open', 'station:press']);
        assert.deepStrictEqual(L.rows.map((r) => r.by), ['press-1', 'press-2']);
        assert.deepStrictEqual(L.gaps, []);
        assert.strictEqual(L.unreadable, 0);
        assert.ok(L.rows.every((r) => r.ts > 0));
    });

    // A skipped landing: seq 1 and seq 3 landed here, seq 2 never did.
    const b1 = T.mint({ from: 'hall-1', slots: { title: 'the gapped job' } });
    const b2 = T.advance(b1, { op: 'station:cut', by: 'hall-2' });
    const b3 = T.advance(b2, { op: 'station:ship', by: 'hall-3' });
    T.persist(b1);
    T.persist(b3);

    await pin('L2: a seq that never landed is reported as a GAP, never smoothed over', () => {
        const L = T.lineage(b3);
        assert.deepStrictEqual(L.rows.map((r) => r.seq), [1, 3]);
        assert.deepStrictEqual(L.gaps, [2]);
        assert.strictEqual(L.maxSeq, 3);
    });

    await pin('L3: an id that is not in this brain is honestly empty (bodyMissing), never a fabricated lineage', () => {
        const L = T.lineage('deadbeef');
        assert.strictEqual(L.empty, true);
        assert.deepStrictEqual(L.rows, []);
        assert.strictEqual(L.bodyMissing, true);
    });

    await pin('L4: another job\'s packets are not counted as this lineage', () => {
        const L = T.lineage(a2);
        assert.deepStrictEqual(L.rows.map((r) => r.seq), [1, 2]);
        assert.deepStrictEqual(L.gaps, []);
    });

    await pin('L5: a body that no longer addresses is UNREADABLE, not attributed — its seq becomes a gap', () => {
        const bodyFile = path.join(path.dirname(T._ledgerPath()), 'travelers', b1.id + '.json');
        const bent = JSON.parse(fs.readFileSync(bodyFile, 'utf8'));
        bent.slots.title = 'edited after the fact';
        fs.writeFileSync(bodyFile, JSON.stringify(bent, null, 2));
        const L = T.lineage(b3);
        assert.deepStrictEqual(L.rows.map((r) => r.seq), [3]);
        assert.deepStrictEqual(L.gaps, [1, 2]);
        assert.ok(L.unreadable >= 1, 'the tampered body must be counted unreadable');
    });

    await pin('C1: `traveler ledger --json` serves the same rows through the CLI', async () => {
        const r = await spawnCollect(process.execPath, [path.join(ROOT, 'bin', 'traveler.js'), 'ledger', b3.id, '--json'], {
            label: 'traveler ledger',
            env: Object.assign({}, process.env),
            timeoutMs: 30000
        });
        assert.strictEqual(r.code, 0, r.stderr);
        const L = JSON.parse(r.stdout);
        assert.deepStrictEqual(L.rows.map((row) => row.seq), [3]);
        assert.deepStrictEqual(L.gaps, [1, 2]);
    });

    // ---- the DOOR (issue #463's read half) -------------------------------
    // The frame reaches the pod through exec(tool, args) only, so the lineage
    // must cross the MCP door. `traveler_status` is the existing surface; a
    // NEW tool would cost a census row and a second place to keep honest.
    const mcp = require(path.join(ROOT, 'lib', 'mcp'));

    await pin('D1: `traveler_status` given an id serves the job lineage, not just a row count', async () => {
        const r = await mcp.execute('traveler_status', { id: b3.id });
        assert.ok(r.lineage, 'no lineage field on an id-named status');
        assert.deepStrictEqual(r.lineage.rows.map((row) => row.seq), [3]);
        assert.deepStrictEqual(r.lineage.gaps, [1, 2]);
        assert.ok(r.lineage.unreadable >= 1, 'the tampered body stays counted, as in L5');
        assert.strictEqual(typeof r.ledgerRows, 'number', 'the pre-existing summary fields stay intact');
        assert.strictEqual(r.id, b3.id);
    });

    await pin('D2: a status that names no job is byte-compatible — no lineage key, no body reads', async () => {
        const r = await mcp.execute('traveler_status', {});
        assert.deepStrictEqual(Object.keys(r).sort(), ['id', 'ledgerRows', 'seen', 'seq', 'stations']);
    });

    await pin('D3: `lineage:true` with no id reads the latest job, and the ledger path never crosses the wire', async () => {
        const r = await mcp.execute('traveler_status', { lineage: true });
        assert.ok(r.lineage, 'no lineage field on an explicit request');
        assert.deepStrictEqual(r.lineage.gaps, [1, 2]);
        assert.ok(!('ledger' in r.lineage), 'the filesystem ledger path must not be exposed');
    });

    console.log('\n=== traveler-ledger: ' + passed + ' passed, ' + failed + ' failed ===');
    process.exit(failed ? 1 : 0);
})();
