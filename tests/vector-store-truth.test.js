#!/usr/bin/env node
/**
 * The vector store's two truths: a connector is the answer, and a score is a
 * number the caller can trust - or a named refusal.
 *
 * THE FINDINGS (vector lane, 2026-12-04; all four measured on this tree):
 *
 *   1. `searchAsync()` never consulted the connector while `addAsync()`
 *      forwarded the write. A connector-backed store therefore answered `[]`
 *      for documents it had just successfully written - a silent absence where
 *      the truth was "the corpus lives in the connector".
 *   2. The sync `search()` forwarded unconditionally, so an async connector
 *      (pinecone's `add`/`search` are async) returned a Promise through a sync
 *      API - `hits.length` was `undefined` - and pinecone's `{ results, error }`
 *      shape meant a REMOTE FAILURE arrived as an empty result set.
 *   3. `_textToEmbedding` fell back to the 128-wide hash on ANY embed failure,
 *      including a pipeline denial, while the store's documents were embedded
 *      at the active provider's width (384). Every score then read 0: a
 *      refusal arriving as "nothing is relevant". A store is one embedding
 *      space, and a second width is a shape error now.
 *   4. The class carried NO capability gate, so an explicitly configured
 *      `canWrite:false` sandbox was bypassed by `add()` and `canRead:false` by
 *      `search()` - every other storage tier refuses those.
 *
 * WHAT THIS SUITE GRADES:
 *   V1 the connector is consulted by searchAsync (addAsync's write is visible);
 *   V2 an async connector through the SYNC surface refuses by name;
 *   V3 the passthrough shape: `{ results }` normalizes, `{ error }` raises,
 *      anything else refuses (a raw body never becomes "hits");
 *   V4 a second embedding width refuses at the write, and a query in the wrong
 *      width refuses at the search, instead of scoring 0 across the board;
 *   V5 a broken embedder refuses against an established store (the silent
 *      hash downgrade), and control V5c: a FRESH store still falls back;
 *   V6 the capability gate: write under `canWrite:false`, read under
 *      `canRead:false`;
 *   V7 controls: a clean store ranks by score, topK still works, and the
 *      round-13 contract holds (a per-document width mismatch still scores 0,
 *      never throws).
 *
 * DISCRIMINATION: reverting `lib/storage/vector.js` flips V1, V2, V3, V4, V5,
 * V6; V7 and V5c hold both ways on purpose (the anti-over-tightening controls).
 * Measured with `git checkout -- lib/storage/vector.js` and restored from a cp
 * backup - never `git stash` (it is shared across worktrees).
 *
 * Run: node tests/vector-store-truth.test.js
 */

'use strict';

const path = require('path');
const assert = require('assert');

const ROOT = path.resolve(__dirname, '..');
const { VectorStorage } = require(path.join(ROOT, 'lib', 'storage', 'vector'));
const embed = require(path.join(ROOT, 'lib', 'embed'));
const sandbox = require(path.join(ROOT, 'lib', 'sandbox'));

const results = { passed: 0, failed: 0 };

async function pin(name, fn) {
    try {
        await fn();
        results.passed++;
        console.log('  ✓ ' + name);
    } catch (e) {
        results.failed++;
        console.log('  ✗ ' + name + ': ' + e.message);
    }
}

const code = (e) => (e && e.code) || (e && e.message) || String(e);
const HITS = [{ id: 'remote-doc', text: 'remote text', metadata: { remote: true }, score: 0.87 }];

(async () => {
    console.log('\n=== vector-store-truth ===\n');

    // ---- V1: the connector IS the answer for an async search --------------
    await pin('V1 searchAsync reads the connector (a forwarded write is searchable)', async () => {
        const calls = [];
        const connector = {
            async addAsync(id) { calls.push('add:' + id); return true; },
            async search() { calls.push('search'); return HITS; },
        };
        const v = new VectorStorage({ connector });
        await v.addAsync('remote-doc', 'hello world', {});
        const hits = await v.searchAsync('hello world');
        assert.deepStrictEqual(calls, ['add:remote-doc', 'search'],
            'the store consulted ' + JSON.stringify(calls) + ' - the connector was not searched');
        assert.strictEqual(hits.length, 1, 'connector hit list was dropped (answered ' + hits.length + ')');
        assert.strictEqual(hits[0].id, 'remote-doc');
    });

    // ---- V2: a sync surface must not hand back a thenable -----------------
    await pin('V2 sync search on an async connector refuses instead of returning a Promise', async () => {
        const v = new VectorStorage({ connector: { async search() { return HITS; } } });
        let threw = null;
        try { v.search('anything'); } catch (e) { threw = e; }
        assert.ok(threw, 'sync search returned a thenable as if it were a hit list');
        assert.match(String(code(threw)), /STORAGE_FORMAT_INVALID|searchAsync/,
            'the refusal must name the shape and the async surface: ' + code(threw));
    });

    // ---- V3: the passthrough shape ---------------------------------------
    await pin('V3 a remote error is raised, and a raw body never becomes hits', async () => {
        const wrapped = new VectorStorage({ connector: { async search() { return { results: HITS }; } } });
        const hits = await wrapped.searchAsync('q');
        assert.strictEqual(hits.length, 1, 'pinecone\'s { results } shape was not normalized');

        const failed = new VectorStorage({ connector: { async search() { return { results: [], error: 'index unreachable' }; } } });
        let threw = null;
        try { await failed.searchAsync('q'); } catch (e) { threw = e; }
        assert.ok(threw, 'a remote failure answered as an empty result set - the absence class');
        assert.strictEqual(code(threw), 'STORAGE_ERROR');
        assert.match(String(threw.message), /index unreachable/, 'the remote reason must ride the refusal');

        const junk = new VectorStorage({ connector: { async search() { return { hits: [] }; } } });
        let junkErr = null;
        try { await junk.searchAsync('q'); } catch (e) { junkErr = e; }
        assert.ok(junkErr, 'an unrecognized body was handed back as hits');
        assert.strictEqual(code(junkErr), 'STORAGE_FORMAT_INVALID');
    });

    // ---- V4: one store, one embedding space ------------------------------
    await pin('V4 a second embedding width refuses instead of scoring every document 0', async () => {
        const v = new VectorStorage();
        v.add('legacy-doc', 'alpha beta');           // 128-wide hash
        assert.strictEqual(v._data.get('legacy-doc').vector.length, 128, 'control: the sync path is the 128-wide hash');

        // The same store, now asked in the active provider's width (384).
        let searchErr = null;
        try { await v.searchAsync('alpha beta'); } catch (e) { searchErr = e; }
        assert.ok(searchErr, 'the mixed-width search came back with score 0 rows instead of refusing');
        assert.strictEqual(code(searchErr), 'STORAGE_FORMAT_INVALID');

        // ...and a write in the other width is refused at the door.
        const v2 = new VectorStorage();
        await v2.addAsync('semantic-doc', 'gamma delta');  // active provider width
        let writeErr = null;
        try { v2.add('legacy-doc', 'gamma delta'); } catch (e) { writeErr = e; }
        assert.ok(writeErr, 'a 128-wide document entered a store that lives at another width');
        assert.match(String(writeErr.message), /wide store|fresh store/, 'the refusal must carry its remedy');
    });

    // ---- V5: a denial is not a different embedding space -----------------
    await pin('V5 a broken embedder refuses against an established store', async () => {
        const v = new VectorStorage();
        await v.addAsync('semantic-doc', 'gamma delta');
        const original = embed.getProvider();
        try {
            embed.setProvider('openai');   // no key in a test process: generate() throws
            let threw = null;
            try { await v.searchAsync('gamma delta'); } catch (e) { threw = e; }
            assert.ok(threw, 'the silent 128-wide hash downgrade scored a 384-wide store 0 instead of refusing');
            assert.match(String(code(threw)), /EMBED_PROVIDER_INVALID|STORAGE_FORMAT_INVALID/);
        } finally {
            embed.setProvider(typeof original === 'string' ? original : 'hash');
        }
    });

    await pin('V5c (control) a FRESH store still falls back to the hash', async () => {
        const v = new VectorStorage();
        const original = embed.getProvider();
        try {
            embed.setProvider('openai');
            const ok = await v.addAsync('fresh-doc', 'epsilon zeta');
            assert.strictEqual(ok, true, 'a store with no established width lost its legacy fallback');
            assert.strictEqual(v._data.get('fresh-doc').vector.length, 128, 'the fallback is the 128-wide hash');
        } finally {
            embed.setProvider(typeof original === 'string' ? original : 'hash');
        }
    });

    // ---- V6: the capability gate every other storage tier has ------------
    await pin('V6 an explicit canWrite:false / canRead:false sandbox is enforced', async () => {
        sandbox.defaultSandbox.setCapabilities({ canRead: true, canWrite: false });
        try {
            const v = new VectorStorage();
            let writeErr = null;
            try { v.add('x', 'blocked write'); } catch (e) { writeErr = e; }
            assert.ok(writeErr, 'add() wrote under canWrite:false');
            assert.strictEqual(code(writeErr), 'STORAGE_WRITE_DENIED');
        } finally {
            sandbox.defaultSandbox.setCapabilities({ canRead: true, canWrite: true });
        }

        sandbox.defaultSandbox.setCapabilities({ canRead: false, canWrite: false });
        try {
            const v = new VectorStorage();
            let readErr = null;
            try { v.search('x'); } catch (e) { readErr = e; }
            assert.ok(readErr, 'search() answered under canRead:false');
            assert.strictEqual(code(readErr), 'STORAGE_READ_DENIED');
        } finally {
            sandbox.defaultSandbox.setCapabilities({ canRead: true, canWrite: true });
        }
    });

    // ---- V7: the controls - nothing over-tightened -----------------------
    await pin('V7 (control) a clean store ranks by score, honours topK, and keeps the round-13 zero', async () => {
        const v = new VectorStorage();
        v.add('a', 'alpha alpha alpha');
        v.add('b', 'beta beta');
        v.add('c', 'gamma');
        // Internal bookkeeping, asserted only when the fix is present: this pin
        // is a CONTROL and must hold against the reverted file too.
        if (v._spaceDimension !== undefined) {
            assert.strictEqual(v._spaceDimension, 128, 'control: the store registered its width from the write');
        }
        const hits = v.search('alpha', { topK: 2 });
        assert.strictEqual(hits.length, 2, 'topK stopped limiting');
        assert.ok(hits[0].score > hits[1].score, 'ranking lost its order');
        assert.strictEqual(v.search('alpha', { topK: 0 }).length, 0, 'an explicit topK 0 must return no rows');

        // round 13's contract: a PER-DOCUMENT width mismatch is 0, never a throw
        // (a store may legitimately hold documents from an older embedder).
        const seeded = new VectorStorage();
        seeded._data.set('doc', { text: 'doc', metadata: {}, vector: [1, 0, 0, 0] });
        const mixed = seeded.search('anything');
        assert.strictEqual(mixed.length, 1);
        assert.strictEqual(mixed[0].score, 0, 'a per-document mismatch must score 0, not refuse');
    });

    console.log('\n--- RESULTS ---');
    console.log(`  Passed:  ${results.passed}`);
    console.log(`  Failed:  ${results.failed}`);
    console.log(`  Total:   ${results.passed + results.failed}\n`);
    process.exit(results.failed > 0 ? 1 : 0);
})();
