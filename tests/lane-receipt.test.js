#!/usr/bin/env node
/**
 * Lane-receipt pins (T1007-VANT-SNHZA).
 *
 * A measurement must stay attached to the bytes it measured. mycelium's
 * `lane-receipt@1` carries a snapshot's conformance evidence with the
 * snapshot; vant had `health()` (what it loaded) and no record of what was
 * ever MEASURED. A receipt binds artifact hash, space, reader commit and
 * evidence, and refuses by name when any of them stops describing the file.
 *
 *   L1  a receipt verifies against the snapshot it was built for
 *   L2  tampered bytes are refused E_RECEIPT_ARTIFACT_CHANGED
 *       (DISCRIMINATING: a "read and trust" receipt cannot see this)
 *   L3  a declared recall its own hits/probes do not support is refused
 *   L4  a different space (dim/count/codec) is refused E_RECEIPT_SPACE_CHANGED
 *   L5  a different reader commit is refused E_RECEIPT_READER_CHANGED
 *   L6  a missing receipt is present:false and OK (control: absence is not a lie)
 *   L7  the git lane surfaces the verdict on health().receipt
 *   L8  a wrong format is refused E_RECEIPT_FORMAT
 *
 * Run: node tests/lane-receipt.test.js
 */

'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const { MyceliumSnapshot } = require(path.join(ROOT, 'lib', 'vendor', 'mycelium', 'mycelium-snapshot'));
const laneReceipt = require(path.join(ROOT, 'lib', 'lane-receipt'));
const { gitVector } = require(path.join(ROOT, 'lib', 'connectors', 'git-vector'));

let pass = 0, fail = 0;
const failures = [];
function ok(name, cond, detail) {
    if (cond) { pass++; console.log('  \u2713 ' + name); }
    else { fail++; failures.push(name); console.log('  \u2717 ' + name + (detail ? ' :: ' + String(detail).slice(0, 300) : '')); }
}

const DIM = 8;
const vector = (seed) => Array.from({ length: DIM }, (_, i) => Math.cos(seed + i) + 0.1 * i);

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'vant-lane-receipt-'));

function makeBase({ name = 'store.mycs3', count = 4, offset = 0 } = {}) {
    const records = Array.from({ length: count }, (_, i) => ({
        key: `doc-${offset + i}`,
        vector: vector(offset + i + 1),
        payload: { text: `document ${offset + i}` }
    }));
    const file = path.join(TMP, name);
    MyceliumSnapshot.create(DIM, records).save(file);
    return file;
}

console.log('\n\ud83e\uddfe LANE RECEIPTS (T1007)\n');

(async () => {
    const file = makeBase();
    const loaded = await MyceliumSnapshot.load(file);
    const space = { dim: loaded.dim, count: loaded.count, codec: loaded.codec };

    const receipt = laneReceipt.build({
        lane: 'git',
        file,
        space,
        evidence: { probes: 20, hits: 19, measuredAt: '2026-12-02T00:00:00.000Z' }
    });
    ok('L0 a receipt is built and its recall is derived, not declared',
        receipt.format === laneReceipt.FORMAT && receipt.evidence.recall === 0.95 &&
        receipt.artifact.bytes === fs.statSync(file).size,
        JSON.stringify(receipt.evidence));

    const good = laneReceipt.verify(receipt, { file, space });
    ok('L1 the receipt verifies against the snapshot it was built for',
        good.ok === true && good.code === null, JSON.stringify(good));

    // L2: the claim is about BYTES. Rewrite the file; the receipt must notice.
    const bytes = fs.readFileSync(file);
    const tampered = Buffer.from(bytes);
    tampered[tampered.length - 1] = tampered[tampered.length - 1] ^ 0xff;
    fs.writeFileSync(file, tampered);
    const changed = laneReceipt.verify(receipt, { file, space });
    ok('L2 tampered bytes are refused E_RECEIPT_ARTIFACT_CHANGED',
        changed.ok === false && changed.code === 'E_RECEIPT_ARTIFACT_CHANGED', JSON.stringify(changed));
    fs.writeFileSync(file, bytes);

    // L3: a recall its own numbers do not support.
    const inflated = JSON.parse(JSON.stringify(receipt));
    inflated.evidence.recall = 0.99;
    const unsound = laneReceipt.verify(inflated, { file, space });
    ok('L3 a declared recall its own hits/probes do not support is refused',
        unsound.ok === false && unsound.code === 'E_RECEIPT_EVIDENCE_UNSOUND', JSON.stringify(unsound));

    // L4: a different space.
    const respaced = laneReceipt.verify(receipt, { file, space: { ...space, dim: space.dim + 1 } });
    ok('L4 a different dim is refused E_RECEIPT_SPACE_CHANGED',
        respaced.ok === false && respaced.code === 'E_RECEIPT_SPACE_CHANGED', JSON.stringify(respaced));

    // L5: a different reader.
    const reread = laneReceipt.verify(receipt, { file, space, reader: { commit: 'deadbeef'.repeat(5) } });
    ok('L5 a different reader commit is refused E_RECEIPT_READER_CHANGED',
        reread.ok === false && reread.code === 'E_RECEIPT_READER_CHANGED', JSON.stringify(reread));

    // L6: absence is not a failure.
    const bare = path.join(TMP, 'bare.mycs3');
    MyceliumSnapshot.create(DIM, [{ key: 'a', vector: vector(1), payload: { text: 'a' } }]).save(bare);
    const missing = laneReceipt.verifyFor(bare, { space: { dim: DIM, count: 1 } });
    ok('L6 a missing receipt is present:false and OK (control)',
        missing.present === false && missing.ok === true, JSON.stringify(missing));

    // L7: the git lane surfaces the verdict.
    laneReceipt.write(receipt, file);
    const connector = gitVector({ path: file, write: false });
    const health = await connector.connect();
    ok('L7 the git lane reports the receipt on health()',
        health.receipt && health.receipt.present === true && health.receipt.ok === true,
        JSON.stringify(health.receipt));
    // A DIFFERENT but perfectly valid snapshot at the same path: the reader is
    // happy, so only the receipt can tell the operator their claim is stale.
    MyceliumSnapshot.create(DIM, Array.from({ length: 4 }, (_, i) => ({
        key: `other-${i}`, vector: vector(i + 100), payload: { text: `other ${i}` }
    }))).save(file);
    const stale = await gitVector({ path: file, write: false }).connect();
    ok('L7b a stale receipt beside a valid snapshot is reported, not swallowed',
        stale.receipt && stale.receipt.ok === false && stale.receipt.code === 'E_RECEIPT_ARTIFACT_CHANGED',
        JSON.stringify(stale.receipt));
    fs.writeFileSync(file, bytes);

    // L8: a foreign document is refused by format.
    const foreign = laneReceipt.verify({ format: 'lane-receipt@9' }, { file, space });
    ok('L8 a wrong format is refused E_RECEIPT_FORMAT',
        foreign.ok === false && foreign.code === 'E_RECEIPT_FORMAT', JSON.stringify(foreign));

    try { fs.rmSync(TMP, { recursive: true, force: true }); } catch (e) { /* temp */ }
    console.log(`\nRESULTS: ${pass} passed, ${fail} failed`);
    if (fail > 0) {
        console.error('failed: ' + failures.join(', '));
        process.exit(1);
    }
})().catch((e) => {
    console.error('FATAL: ' + (e && e.stack ? e.stack : e));
    process.exit(1);
});
