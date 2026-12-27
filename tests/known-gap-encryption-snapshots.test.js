#!/usr/bin/env node
/**
 * Known-gaps encryption residual pins (T1165-VANT-B63H0).
 *
 * Covers the migration/doctor gaps that wave v5 left behind:
 *   S1 pre-encryption FileStorage snapshots are sealed by brain.migrateAtRest()
 *      and restoreSnapshot() works under encryption; a second run is idempotent
 *   S2 legacy plaintext WAL records and blob shadows are scrubbed to sealed
 *      bytes (or removed when orphaned) without leaking plaintext markers
 *   S3 an unparseable WAL line that cannot be proven sealed makes the
 *      migration report ok:false with a named error
 *   S4 doctor-security samples state.json, the prune receipt and snapshot
 *      manifests/text data, fails on each plaintext file, and skips absent ones
 *   S5 models-root snapshots are sealed by migrateAtRest({ root, modelsRoot })
 *
 * Run: node tests/known-gap-encryption-snapshots.test.js
 */

'use strict';

const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const Storage = require(path.join(ROOT, 'lib', 'storage.js'));
const brain = require(path.join(ROOT, 'lib', 'brain.js'));
const doctor = require(path.join(ROOT, 'lib', 'doctor-security.js'));
const shared = require(path.join(ROOT, 'lib', 'storage', 'shared.js'));
const { BRAIN_SEAL_PREFIX } = shared;

const KEY = 'known-gap-encryption-snapshots-key';
const results = { passed: 0, failed: 0 };

function pin(name, fn) {
    try {
        fn();
        results.passed++;
        console.log('  \u2713 ' + name);
    } catch (e) {
        results.failed++;
        console.log('  \u2717 ' + name + ': ' + String((e && e.message) || e).split('\n')[0]);
    }
}
function setEnv(on, key = KEY) {
    if (on) {
        process.env.VANT_STORAGE_ENCRYPT = '1';
        process.env.VANT_STORAGE_KEY = key;
    } else {
        delete process.env.VANT_STORAGE_ENCRYPT;
        delete process.env.VANT_STORAGE_KEY;
    }
}
function tmpDir(prefix) {
    return fs.mkdtempSync(path.join(os.tmpdir(), 'vant-enc-snap-' + prefix + '-'));
}
function cleanup(dir) {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch (e) { /* best effort */ }
}
function walkFiles(dir, out = []) {
    if (!fs.existsSync(dir)) return out;
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, ent.name);
        if (ent.isDirectory()) walkFiles(full, out);
        else if (ent.isFile()) out.push(full);
    }
    return out;
}
function allText(dir) {
    return walkFiles(dir).map((f) => fs.readFileSync(f, 'utf8')).join('\n');
}

console.log('\n=== known-gap encryption snapshots/WAL/doctor (T1165-VANT-B63H0) ===\n');

pin('S1 pre-encryption snapshots are sealed and restoreSnapshot() works under encryption', () => {
    setEnv(false);
    const root = tmpDir('s1');
    const brainDir = path.join(root, 'models', 'private', 'vant');
    fs.mkdirSync(path.join(brainDir, 'lessons'), { recursive: true });
    try {
        fs.writeFileSync(path.join(brainDir, 'identity.md'), '# identity\nSNAP-LIVE-SECRET-101\n');
        fs.writeFileSync(path.join(brainDir, 'lessons', 'one.md'), 'SNAP-LESSON-SECRET-102\n');
        const plainStore = new Storage.FileStorage({ basePath: brainDir, wal: false });
        const snap = plainStore.snapshot('before-encryption');
        const snapData = path.join(brainDir, '.snapshots', snap.id, 'data', 'identity.md');
        const snapManifest = path.join(brainDir, '.snapshots', snap.id, 'manifest.json');
        assert.ok(fs.readFileSync(snapData, 'utf8').includes('SNAP-LIVE-SECRET-101'), 'fixture snapshot was not plaintext');

        setEnv(true);
        const report = brain.migrateAtRest({ root: brainDir });
        assert.strictEqual(report.ok, true, 'migration reported errors: ' + JSON.stringify(report.errors));
        assert.strictEqual(report.sealed, 5, 'expected live tree (2) + snapshot data (2) + manifest (1) sealed: ' + JSON.stringify(report));
        assert.ok(fs.readFileSync(snapData, 'utf8').startsWith(BRAIN_SEAL_PREFIX), 'snapshot data stayed plaintext');
        assert.ok(fs.readFileSync(snapManifest, 'utf8').startsWith(BRAIN_SEAL_PREFIX), 'snapshot manifest stayed plaintext');
        const raw = allText(path.join(brainDir, '.snapshots'));
        assert.ok(!raw.includes('SNAP-LIVE-SECRET-101'), 'snapshot data leaks plaintext');
        assert.ok(!raw.includes('SNAP-LESSON-SECRET-102'), 'snapshot lesson leaks plaintext');

        const sealedStore = new Storage.FileStorage({ basePath: brainDir, encrypt: true, encryptKey: KEY, wal: false });
        const listed = sealedStore.listSnapshots();
        assert.ok(listed.some((entry) => entry.id === snap.id), 'sealed snapshot is not listable');
        const restored = sealedStore.restoreSnapshot(snap.id);
        assert.strictEqual(restored.restored, 2, 'restore did not restore both snapshot files: ' + JSON.stringify(restored));
        assert.ok(fs.readFileSync(path.join(brainDir, 'identity.md'), 'utf8').startsWith(BRAIN_SEAL_PREFIX), 'restored live file is plaintext');

        const second = brain.migrateAtRest({ root: brainDir });
        assert.strictEqual(second.ok, true, 'second migration reported errors: ' + JSON.stringify(second.errors));
        assert.strictEqual(second.sealed, 0, 'a sealed snapshot file was sealed again');
        assert.strictEqual(second.alreadySealed, 5, 'second migration did not verify all five sealed files');
    } finally {
        setEnv(false);
        cleanup(root);
    }
});

pin('S2 legacy plaintext WAL records and blobs are scrubbed or removed', () => {
    setEnv(true);
    const root = tmpDir('s2');
    const walDir = path.join(root, '.wal');
    const blobsDir = path.join(walDir, 'blobs');
    fs.mkdirSync(blobsDir, { recursive: true });
    try {
        const inlineSecret = 'WAL-INLINE-SECRET-4421';
        const blobSecret = 'WAL-BLOB-SECRET-7732';
        const orphanSecret = 'ORPHAN-PLAINTEXT-SECRET-9911';
        const oldDigest = crypto.createHash('sha256').update(blobSecret).digest('hex');
        const orphanDigest = crypto.createHash('sha256').update(orphanSecret).digest('hex');
        fs.writeFileSync(path.join(blobsDir, oldDigest), blobSecret);
        fs.writeFileSync(path.join(blobsDir, orphanDigest), orphanSecret);
        fs.writeFileSync(path.join(walDir, 'wal.log'), [
            JSON.stringify({ seq: 1, op: 'write', file: 'identity.md', ts: Date.now(), inline: inlineSecret }),
            JSON.stringify({ seq: 2, op: 'write', file: 'big.md', ts: Date.now(), blob: oldDigest }),
            JSON.stringify({ seq: 2, done: true, file: 'big.md', ts: Date.now() }),
            ''
        ].join('\n'));
        fs.writeFileSync(path.join(root, 'identity.md'), 'WAL-TARGET-PLAINTEXT-3311\n');

        const report = brain.migrateAtRest({ root });
        assert.strictEqual(report.ok, true, 'migration reported errors: ' + JSON.stringify(report.errors));
        assert.strictEqual(report.walScrubbed, 2, 'expected two legacy WAL records scrubbed: ' + JSON.stringify(report));
        assert.ok(report.walBlobsRemoved >= 1, 'expected orphan/old plaintext blobs removed: ' + JSON.stringify(report));
        assert.ok(!fs.existsSync(path.join(blobsDir, oldDigest)), 'the old plaintext blob still exists');
        assert.ok(!fs.existsSync(path.join(blobsDir, orphanDigest)), 'the orphan plaintext blob still exists');

        const text = allText(root);
        for (const marker of [inlineSecret, blobSecret, orphanSecret, 'WAL-TARGET-PLAINTEXT-3311']) {
            assert.ok(!text.includes(marker), 'plaintext marker leaked after migration: ' + marker);
        }
        const lines = fs.readFileSync(path.join(walDir, 'wal.log'), 'utf8').split('\n').filter(Boolean);
        const scrubbed = lines.map((line) => JSON.parse(line)).filter((rec) => rec.inline !== undefined || rec.blob !== undefined);
        assert.ok(scrubbed.length >= 2, 'scrubbed payload records disappeared');
        for (const rec of scrubbed) {
            assert.strictEqual(rec.sealed, true, 'WAL payload record is not marked sealed');
            if (rec.inline !== undefined) {
                assert.ok(rec.inline.startsWith(BRAIN_SEAL_PREFIX), 'WAL inline payload is not sealed');
                shared.unsealBrainContent(rec.inline, KEY);
            }
            if (rec.blob !== undefined) {
                const blobRaw = fs.readFileSync(path.join(blobsDir, rec.blob), 'utf8');
                assert.ok(blobRaw.startsWith(BRAIN_SEAL_PREFIX), 'WAL blob payload is not sealed');
                shared.unsealBrainContent(blobRaw, KEY);
            }
        }

        const second = brain.migrateAtRest({ root });
        assert.strictEqual(second.ok, true, 'second migration reported errors: ' + JSON.stringify(second.errors));
        assert.strictEqual(second.walScrubbed, 0, 'a sealed WAL record was scrubbed again');
    } finally {
        setEnv(false);
        cleanup(root);
    }
});

pin('S3 unparseable plaintext WAL leftovers fail the migration instead of reporting ok', () => {
    setEnv(true);
    const root = tmpDir('s3');
    const walDir = path.join(root, '.wal');
    fs.mkdirSync(walDir, { recursive: true });
    try {
        const marker = 'UNPARSEABLE-WAL-SECRET-8822';
        fs.writeFileSync(path.join(walDir, 'wal.log'), '{"seq":1,"inline":"' + marker + '"\n');
        const report = brain.migrateAtRest({ root });
        assert.strictEqual(report.ok, false, 'migration reported ok with an unparseable plaintext WAL');
        assert.ok(report.errors.some((line) => /wal\.log/.test(line)), 'error does not name wal.log: ' + JSON.stringify(report.errors));
    } finally {
        setEnv(false);
        cleanup(root);
    }
});

pin('S4 doctor samples state.json, prune receipt and snapshots; absent files are skipped', () => {
    setEnv(true);
    const root = tmpDir('s4');
    const models = path.join(root, 'models');
    const brainDir = path.join(models, 'private', 'vant');
    const auditDir = path.join(models, 'audit-rotate');
    const snapDir = path.join(models, '.snapshots', 'snap1');
    fs.mkdirSync(brainDir, { recursive: true });
    fs.mkdirSync(auditDir, { recursive: true });
    fs.mkdirSync(path.join(snapDir, 'data'), { recursive: true });
    try {
        const sealed = (text) => shared.sealBrainContent(text, KEY);
        const statePath = path.join(models, 'state.json');
        const receiptPath = path.join(auditDir, '.audit-pruned.json');
        const manifestPath = path.join(snapDir, 'manifest.json');
        const snapDataPath = path.join(snapDir, 'data', 'identity.md');
        fs.writeFileSync(path.join(brainDir, 'identity.md'), sealed('# identity\n'));
        fs.writeFileSync(statePath, '{"stack":["vant"]}');
        fs.writeFileSync(receiptPath, sealed('{"records":[]}'));
        fs.writeFileSync(manifestPath, sealed('{"files":[]}'));
        fs.writeFileSync(snapDataPath, sealed('sealed snapshot data'));

        let facts = doctor.collect({ cwd: root });
        let row = doctor.evaluate(facts).find((r) => r.id === 'brain-at-rest');
        assert.strictEqual(facts.brainEncryption.sealed, false, 'doctor missed plaintext state.json');
        assert.ok(/models\/state\.json/.test(facts.brainEncryption.plaintext || ''), 'doctor did not name state.json: ' + JSON.stringify(facts.brainEncryption));
        assert.strictEqual(row.status, 'fail', 'doctor row did not fail for plaintext state.json');

        fs.writeFileSync(statePath, sealed('{"stack":["vant"]}'));
        fs.writeFileSync(receiptPath, '{"records":[]}');
        facts = doctor.collect({ cwd: root });
        assert.ok(/audit-rotate\/\.audit-pruned\.json/.test(facts.brainEncryption.plaintext || ''), 'doctor did not name the prune receipt: ' + JSON.stringify(facts.brainEncryption));

        fs.writeFileSync(receiptPath, sealed('{"records":[]}'));
        fs.writeFileSync(manifestPath, '{"files":[]}');
        facts = doctor.collect({ cwd: root });
        assert.ok(/\.snapshots\/snap1\/manifest\.json/.test(facts.brainEncryption.plaintext || ''), 'doctor did not name the snapshot manifest: ' + JSON.stringify(facts.brainEncryption));

        fs.writeFileSync(manifestPath, sealed('{"files":[]}'));
        facts = doctor.collect({ cwd: root });
        row = doctor.evaluate(facts).find((r) => r.id === 'brain-at-rest');
        assert.strictEqual(facts.brainEncryption.sealed, true, 'all-sealed fixture did not read sealed: ' + JSON.stringify(facts.brainEncryption));
        assert.strictEqual(row.status, 'ok', 'all-sealed fixture did not pass: ' + JSON.stringify(row));

        const emptyRoot = tmpDir('s4-empty');
        fs.mkdirSync(path.join(emptyRoot, 'models'), { recursive: true });
        try {
            facts = doctor.collect({ cwd: emptyRoot });
            row = doctor.evaluate(facts).find((r) => r.id === 'brain-at-rest');
            assert.strictEqual(facts.brainEncryption.sealed, null, 'absent files were graded instead of skipped');
            assert.strictEqual(row.status, 'warn', 'no-file install should warn, not fail: ' + JSON.stringify(row));
        } finally { cleanup(emptyRoot); }
    } finally {
        setEnv(false);
        cleanup(root);
    }
});

pin('S5 migrateAtRest({ root, modelsRoot }) seals models-root snapshots and WAL', () => {
    setEnv(true);
    const root = tmpDir('s5');
    const models = path.join(root, 'models');
    const brainDir = path.join(models, 'private', 'vant');
    const snapDir = path.join(models, '.snapshots', 'mroot');
    fs.mkdirSync(brainDir, { recursive: true });
    fs.mkdirSync(path.join(snapDir, 'data'), { recursive: true });
    try {
        fs.writeFileSync(path.join(brainDir, 'identity.md'), 'MODELS-SNAP-LIVE-5511\n');
        fs.writeFileSync(path.join(snapDir, 'manifest.json'), '{"files":[{"path":"private/vant/identity.md"}]}');
        fs.writeFileSync(path.join(snapDir, 'data', 'identity.md'), 'MODELS-SNAP-SECRET-5512\n');
        const report = brain.migrateAtRest({ root: brainDir, modelsRoot: models });
        assert.strictEqual(report.ok, true, 'migration reported errors: ' + JSON.stringify(report.errors));
        assert.ok(fs.readFileSync(path.join(snapDir, 'manifest.json'), 'utf8').startsWith(BRAIN_SEAL_PREFIX), 'models-root snapshot manifest stayed plaintext');
        assert.ok(fs.readFileSync(path.join(snapDir, 'data', 'identity.md'), 'utf8').startsWith(BRAIN_SEAL_PREFIX), 'models-root snapshot data stayed plaintext');
        assert.ok(!allText(snapDir).includes('MODELS-SNAP-SECRET-5512'), 'models-root snapshot leaks plaintext');
    } finally {
        setEnv(false);
        cleanup(root);
    }
});

setEnv(false);
console.log('\n' + results.passed + ' passed, ' + results.failed + ' failed\n');
process.exit(results.failed ? 1 : 0);
