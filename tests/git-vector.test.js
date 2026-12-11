'use strict';
/**
 * git-vector.test.js - the GIT mode of the vector lane.
 *
 * The property under test is not "search works" (the reader has its own tests
 * upstream). It is: a write appends a small delta and leaves the committed base
 * byte-identical, so a vector store can live in git next to the brain. The
 * tests that grade a guard rather than behaviour say so in their name.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { MyceliumSnapshot } = require('../lib/vendor/mycelium/mycelium-snapshot');
const { gitVector } = require('../lib/connectors/git-vector');
const { chunkMarkdown, gitVector: gitVectorAdapter } = require('../lib/adapters/git-vector');
const { VectorStorage } = require('../lib/storage/vector');

const DIM = 64;

const sha = (file) => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
const vector = (seed) => Float32Array.from({ length: DIM }, (_, i) => Math.sin(seed * 1.7 + i * 0.37));
// A deterministic bag-of-characters embedder: similar text lands on similar
// vectors, so a search hit is a real hit (a 1-D sum would rank at random).
const embed = (text) => {
    const out = new Float32Array(DIM);
    const value = String(text).toLowerCase();
    for (let i = 0; i < value.length; i += 1) out[value.charCodeAt(i) % DIM] += 1;
    return out;
};

async function refuses(fn, code) {
    await assert.rejects(fn, (error) => {
        assert.equal(error.code, code, `expected ${code}, got ${error.code}: ${error.message}`);
        return true;
    });
}

function throwsCode(fn, code) {
    assert.throws(fn, (error) => {
        assert.equal(error.code, code, `expected ${code}, got ${error.code}: ${error.message}`);
        return true;
    });
}

function workspace() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vant-git-vector-'));
    return dir;
}

function makeBase(dir, { name = 'store.mycs3', count = 5, offset = 0 } = {}) {
    const records = Array.from({ length: count }, (_, i) => ({
        key: `doc-${offset + i}`,
        vector: vector(offset + i + 1),
        payload: { text: `document ${offset + i}`, metadata: { index: offset + i } }
    }));
    const snapshot = MyceliumSnapshot.create(DIM, records);
    const file = path.join(dir, name);
    snapshot.save(file);
    return file;
}

test('connect() reports the git lane without a server', async () => {
    const dir = workspace();
    const file = makeBase(dir);
    const connector = gitVector({ path: file });
    const health = await connector.connect();
    assert.equal(health.connected, true);
    assert.equal(health.mode, 'git');
    assert.equal(health.count, 5);
    assert.equal(health.dim, DIM);
    assert.equal(health.checksum, 'sha256');
    assert.equal(health.delta_records, 0);
    assert.equal(health.base_sha256, sha(file));
});

test('two writes leave the committed base byte-identical', async () => {
    const dir = workspace();
    const file = makeBase(dir);
    const before = sha(file);
    const connector = gitVector({ path: file, write: true, embed });
    await connector.connect();
    await connector.addAsync('doc-bravo', 'bravo');
    await connector.addAsync('doc-charlie', 'charlie');
    assert.equal(sha(file), before, 'the base must not change on an append');
    assert.ok(fs.existsSync(`${file}.delta`), 'the delta sidecar must hold the writes');
    assert.ok(fs.statSync(`${file}.delta`).size > 0);
    const health = connector.status();
    assert.equal(health.count, 7);
    assert.equal(health.delta_records, 2);
    const hits = await connector.searchAsync('bravo', { topK: 1 });
    assert.equal(hits[0].id, 'doc-bravo');
});

test('sync search needs a prior connect() and then answers', async () => {
    const dir = workspace();
    const file = makeBase(dir);
    const connector = gitVector({ path: file });
    throwsCode(() => connector.search('anything'), 'E_GIT_VECTOR_NOT_CONNECTED');
    await connector.connect();
    const hits = connector.search(vector(1), { topK: 2 });
    assert.equal(hits.length, 2);
    assert.equal(typeof hits[0].score, 'number');
});

test('a read-only connector refuses every write by name', async () => {
    const dir = workspace();
    const file = makeBase(dir);
    const before = sha(file);
    const connector = gitVector({ path: file, embed });
    await connector.connect();
    await refuses(() => connector.addAsync('nope', 'nope'), 'E_GIT_VECTOR_READ_ONLY');
    throwsCode(() => connector.delete('doc-0'), 'E_GIT_VECTOR_READ_ONLY');
    assert.equal(sha(file), before);
});

test('a zero-byte delta sidecar reads as no records (vendored patch, mycelium#50)', async () => {
    const dir = workspace();
    const file = makeBase(dir);
    fs.writeFileSync(`${file}.delta`, Buffer.alloc(0));
    const connector = gitVector({ path: file });
    const health = await connector.connect();
    assert.equal(health.connected, true);
    assert.equal(health.count, 5);
    assert.equal(health.delta_records, 0);
});

test('a base that moved under the writer refuses the write', async () => {
    const dir = workspace();
    const file = makeBase(dir);
    const connector = gitVector({ path: file, write: true, embed });
    await connector.connect();
    const moved = makeBase(dir, { name: 'other.mycs3', count: 6, offset: 30 });
    fs.copyFileSync(moved, file);
    const bytes = sha(file);
    await refuses(() => connector.addAsync('late', 'late'), 'E_GIT_VECTOR_BASE_MOVED');
    assert.equal(sha(file), bytes, 'the refused write must not touch the new base');
});

test('compact() folds the delta, drops the sidecar and keeps the fit', async () => {
    const dir = workspace();
    const file = makeBase(dir);
    const connector = gitVector({ path: file, write: true, embed });
    await connector.connect();
    const fit = JSON.stringify(connector.snapshot.manifest.base_center);
    await connector.addAsync('doc-delta', 'delta');
    const before = sha(file);
    const result = connector.compact();
    assert.equal(result.base_unchanged, false);
    assert.notEqual(sha(file), before);
    assert.equal(fs.existsSync(`${file}.delta`), false, 'compaction removes the sidecar');
    assert.equal(result.count, 6);
    assert.equal(JSON.stringify(connector.snapshot.manifest.base_center), fit, 'the fit must not be refitted');
});

test('delete appends a tombstone instead of rewriting the base', async () => {
    const dir = workspace();
    const file = makeBase(dir);
    const before = sha(file);
    const connector = gitVector({ path: file, write: true, embed });
    await connector.connect();
    const answer = connector.delete('doc-2');
    assert.equal(answer.ok, true);
    assert.equal(sha(file), before);
    assert.equal(connector.status().count, 4);
    const hits = await connector.searchAsync(vector(3), { topK: 5 });
    assert.equal(hits.some((hit) => hit.id === 'doc-2'), false);
    const missing = await connector.deleteAsync('does-not-exist');
    assert.equal(missing.ok, false);
});

test('VectorStorage treats the git connector like any other backend', async () => {
    const dir = workspace();
    const file = makeBase(dir);
    const before = sha(file);
    const connector = gitVector({ path: file, write: true, embed });
    const store = new VectorStorage({ connector });
    await store.addAsync('doc-zulu', 'zulu');
    store.add('doc-yankee', 'yankee');
    const hits = await store.searchAsync('zulu', { topK: 1 });
    assert.equal(hits[0].id, 'doc-zulu');
    const syncHits = store.search('yankee', { topK: 1 });
    assert.equal(syncHits[0].id, 'doc-yankee');
    const removed = store.delete('doc-yankee');
    assert.equal(removed.ok, true);
    assert.equal(sha(file), before, 'the whole VectorStorage path stays append-only');
});

test('the adapter chunks markdown and indexes in one delta', async () => {
    const dir = workspace();
    const file = makeBase(dir);
    const before = sha(file);
    const adapter = gitVectorAdapter({ path: file, embed, write: true });
    const chunks = chunkMarkdown('docs/identity.md', '# Identity\n\nwho am i\n\n## Goals\n\nship it\n');
    assert.deepEqual(chunks.map((chunk) => chunk.id), ['docs/identity.md#000', 'docs/identity.md#001']);
    const result = await adapter.index([
        { file: 'docs/identity.md', text: '# Identity\n\nwho am i\n\n## Goals\n\nship it\n' }
    ]);
    assert.equal(result.indexed, 2);
    assert.equal(sha(file), before);
    const hits = await adapter.search('who am i', { topK: 1 });
    assert.equal(hits[0].id, 'docs/identity.md#000');
});

test('guard: a changed fit during an append-only write is refused', async () => {
    const dir = workspace();
    const file = makeBase(dir);
    const connector = gitVector({ path: file, write: true, embed });
    await connector.connect();
    connector._assertFitUnchanged('test');
    connector.snapshot.manifest.base_scale[0] = connector.snapshot.manifest.base_scale[0] + 1;
    throwsCode(() => connector._assertFitUnchanged('test'), 'E_GIT_VECTOR_REFIT');
});
