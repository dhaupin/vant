#!/usr/bin/env node
/**
 * Issue #708 pins - a batch write to a connector-backed vector store must use
 * the connector's own batch.
 *
 * Run from the repo root with VANT_BRAIN unset:
 *   node tests/vector-addbulk-delegation.test.js
 *
 * THE DEFECT: `VectorStorage.addBulk()` looped `await this.addAsync(...)` for
 * every document and never looked for a connector-level `addBulk`, so a
 * connector's batch path could not run. Measured on a Mycelium sidecar over
 * 918 chunks: 19.9 s through addBulk vs 287 ms through the connector's batch.
 *
 *   B1  a connector with addBulk is called ONCE, with the whole batch
 *   B2  the per-document writes are NOT called when the batch ran (the 69x path)
 *   B3  the connector's answer is returned, not replaced by an array of trues
 *   B4  a connector with NO addBulk keeps the per-document fallback (CONTROL)
 *   B5  a store with no connector still indexes every document locally (CONTROL)
 *   B6  a locked sandbox refuses the batch BEFORE the connector writes (CONTROL)
 *   B7  a delegated {error} answer is a remote failure, never a success
 */

'use strict';

const path = require('path');
const ROOT = path.resolve(__dirname, '..');
const { VectorStorage } = require(path.join(ROOT, 'lib', 'storage', 'vector'));

let passed = 0, failed = 0;
const failures = [];

async function check(name, fn) {
    try {
        await fn();
        passed++;
        console.log('  \u2713 ' + name);
    } catch (e) {
        failed++;
        failures.push(name + ': ' + (e && e.message ? e.message : e));
        console.log('  \u2717 ' + name + ': ' + (e && e.message ? e.message.split('\n')[0] : e));
    }
}

function assert(cond, msg) { if (!cond) throw new Error(msg); }

const DOCS = [
    { id: 'd1', text: 'alpha', metadata: { source: 'a' } },
    { id: 'd2', text: 'beta', metadata: { source: 'b' } },
    { id: 'd3', text: 'gamma', metadata: { source: 'c' } }
];

/** A connector that records which write path the store chose. */
function remote(opts = {}) {
    const calls = { batch: [], single: 0 };
    const c = {
        name: 'fake-remote',
        search: () => ({ results: [] })
    };
    if (opts.addBulk) {
        c.addBulk = async (docs) => { calls.batch.push(docs); return opts.addBulk(docs); };
    }
    c.add = (id) => { calls.single++; return true; };
    c._calls = calls;
    return c;
}

(async () => {
    await check('B1 a connector addBulk receives the whole batch in one call', async () => {
        const c = remote({ addBulk: (docs) => docs.map((d) => ({ id: d.id, ok: true })) });
        const store = new VectorStorage({ connector: c });
        await store.addBulk(DOCS);
        assert(c._calls.batch.length === 1,
            'the connector batch was called ' + c._calls.batch.length + ' times, expected 1');
        assert(JSON.stringify(c._calls.batch[0]) === JSON.stringify(DOCS),
            'the connector received a different batch: ' + JSON.stringify(c._calls.batch[0]));
    });

    await check('B2 the per-document writes are not used when the batch ran', async () => {
        const c = remote({ addBulk: (docs) => docs.map((d) => ({ id: d.id, ok: true })) });
        const store = new VectorStorage({ connector: c });
        await store.addBulk(DOCS);
        assert(c._calls.single === 0,
            'the per-document write path ran ' + c._calls.single + ' time(s) - one batch became N round-trips');
    });

    await check('B3 the connector batch answer is returned as-is', async () => {
        const answer = DOCS.map((d) => ({ id: d.id, upserted: 1 }));
        const c = remote({ addBulk: () => answer });
        const store = new VectorStorage({ connector: c });
        const out = await store.addBulk(DOCS);
        assert(Array.isArray(out) && out.length === answer.length && out[0].upserted === 1,
            'the connector answer was not returned: ' + JSON.stringify(out));
    });

    await check('B4 a connector without addBulk keeps the per-document fallback (CONTROL)', async () => {
        const c = remote({});
        const store = new VectorStorage({ connector: c });
        const out = await store.addBulk(DOCS);
        assert(c._calls.single === DOCS.length,
            'the fallback wrote ' + c._calls.single + ' document(s), expected ' + DOCS.length);
        assert(Array.isArray(out) && out.length === DOCS.length,
            'the fallback did not answer one result per document: ' + JSON.stringify(out));
    });

    await check('B5 a store with no connector still indexes every document (CONTROL)', async () => {
        const store = new VectorStorage({});
        const out = await store.addBulk(DOCS);
        assert(Array.isArray(out) && out.length === DOCS.length, 'not one result per document');
        assert(store._data.size === DOCS.length, 'indexed ' + store._data.size + ' of ' + DOCS.length);
        const hits = await store.searchAsync('alpha');
        assert(hits.some((h) => h.id === 'd1'), 'a local document is not searchable');
    });

    await check('B6 a locked sandbox refuses the batch before the connector writes', async () => {
        const sandbox = require(path.join(ROOT, 'lib', 'sandbox')).defaultSandbox;
        assert(sandbox && typeof sandbox.setScopes === 'function', 'sandbox unavailable');
        // (round 62) This called setScopes() with a CAPABILITY OBJECT, which
        // corrupted the scope list. A lock is setCapabilities().
        const wasFlag = sandbox._explicitlyConfigured;
        const wasCaps = { ...sandbox.capabilities };
        sandbox.setCapabilities({ canRead: true, canWrite: false });
        try {
            const c = remote({ addBulk: () => ({ ok: true }) });
            const store = new VectorStorage({ connector: c });
            let err = null;
            try { await store.addBulk(DOCS); } catch (e) { err = e; }
            assert(err, 'a locked sandbox let the batch through');
            assert(/STORAGE_WRITE_DENIED/.test(String(err.code || err.message)),
                'the refusal is not named: ' + (err.code || err.message));
            assert(c._calls.batch.length === 0,
                'the connector wrote ' + c._calls.batch.length + ' batch(es) under a write deny');
        } finally {
            sandbox.capabilities = wasCaps;
            sandbox._explicitlyConfigured = wasFlag;
        }
    });

    await check('B7 a delegated {error} answer is a remote failure, not a success', async () => {
        const c = remote({ addBulk: () => ({ error: 'index is read-only' }) });
        const store = new VectorStorage({ connector: c });
        let err = null;
        try { await store.addBulk(DOCS); } catch (e) { err = e; }
        assert(err, 'a remote batch failure answered success');
        assert(/connector reported an error/.test(err.message), 'the failure is not named: ' + err.message);
        assert(/index is read-only/.test(err.message), 'the connector reason was dropped: ' + err.message);
    });

    console.log('\n' + passed + ' passed, ' + failed + ' failed');
    if (failed) {
        console.log('\nFailures:');
        for (const f of failures) console.log('  - ' + f);
    }
    process.exit(failed ? 1 : 0);
})();
