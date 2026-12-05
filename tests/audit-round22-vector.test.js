#!/usr/bin/env node
/**
 * Audit round 22 pins - the vector store's ASYNC WRITE must land where its
 * READ goes.
 *
 * Run from the repo root with VANT_BRAIN unset:
 *   node tests/audit-round22-vector.test.js
 *
 * THE DEFECT: `addAsync()` forwarded only to a connector exposing `addAsync`.
 * Pinecone exposes `async add` and no `addAsync`, so on a pinecone-backed
 * store the document fell through to the LOCAL map - while `searchAsync`
 * answers from the CONNECTOR. The write landed, `addAsync` returned true, and
 * the next search answered "nothing is relevant" (round 13's split brain,
 * reopened on the async surface).
 *
 *   V1  a sync-`add` connector is WRITTEN through addAsync (was: local map)
 *   V2  an async-`add` connector is awaited and written through
 *   V3  a connector with `addAsync` is called once and its answer returned (CONTROL)
 *   V4  a connector with NO write refuses by name and writes nothing locally
 *   V5  a connector answering {error} is a remote FAILURE, never a success
 *   V6  a store with no connector still indexes locally (CONTROL)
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

/** A connector whose read half reports exactly what its write half stored -
 *  the real remote contract (pinecone answers { results }). */
function remote(writeFn, opts = {}) {
    const written = [];
    const c = {
        name: opts.name || 'fake-remote',
        search: () => ({ results: written.map((id) => ({ id, text: 'remote', score: 1, metadata: {} })) })
    };
    if (writeFn) c.add = function (id, text, metadata) { written.push(id); return writeFn(id, text, metadata); };
    if (opts.addAsync) c.addAsync = function (id, text, metadata) { written.push(id); return opts.addAsync(id, text, metadata); };
    c._written = written;
    return c;
}

(async () => {
    await check('V1 a sync-add connector is written through addAsync', async () => {
        let calls = 0;
        const c = remote(() => { calls++; return true; });
        const store = new VectorStorage({ connector: c });
        await store.addAsync('d1', 'hello world');
        assert(calls === 1, 'the connector write was never called (calls=' + calls + ') - the document went to the local map');
        assert(c._written.includes('d1'), 'the connector never received the document id');
        const hits = await store.searchAsync('hello world');
        assert(hits.some(h => h.id === 'd1'), 'the read half cannot see the write: ' + JSON.stringify(hits));
    });

    await check('V2 an async-add connector is awaited through addAsync', async () => {
        let calls = 0;
        const c = remote(() => { calls++; return Promise.resolve({ ok: true }); });
        const store = new VectorStorage({ connector: c });
        const out = await store.addAsync('d2', 'gamma delta');
        assert(calls === 1, 'an async connector write was never called (calls=' + calls + ')');
        assert(out && out.ok === true, 'the connector answer was not returned: ' + JSON.stringify(out));
    });

    await check('V3 a connector with addAsync is called once and its answer returned (CONTROL)', async () => {
        let calls = 0;
        const c = remote(null, { addAsync: () => { calls++; return Promise.resolve('acked'); } });
        const store = new VectorStorage({ connector: c });
        const out = await store.addAsync('d3', 'epsilon zeta');
        assert(calls === 1, 'addAsync was called ' + calls + ' times, expected 1');
        assert(out === 'acked', 'the answer was not returned verbatim: ' + JSON.stringify(out));
    });

    await check('V4 a connector with no write refuses by name and writes nothing locally', async () => {
        const c = remote(null); // search only
        const store = new VectorStorage({ connector: c });
        let err = null;
        try { await store.addAsync('d4', 'eta theta'); } catch (e) { err = e; }
        assert(err, 'a write to a read-only connector answered success');
        assert(err.code === 'E_VECTOR_ADD_UNSUPPORTED' || /exposes no write/.test(err.message),
            'the refusal is not named: ' + (err.code || err.message));
        assert(store._data.size === 0,
            'a document was written to the local map where searchAsync will never look (' + store._data.size + ' row(s))');
    });

    await check('V5 a connector {error} answer is a remote failure, not a success', async () => {
        const c = remote(() => ({ error: 'quota exceeded' }));
        const store = new VectorStorage({ connector: c });
        let err = null;
        try { await store.addAsync('d5', 'iota kappa'); } catch (e) { err = e; }
        assert(err, 'a remote failure answered success');
        assert(/connector reported an error/.test(err.message), 'the failure is not named: ' + err.message);
        assert(/quota exceeded/.test(err.message), 'the connector\'s own reason was dropped: ' + err.message);
    });

    await check('V7 the sync add refuses a connector with only addAsync (no local phantom)', async () => {
        const written = [];
        const c = { name: 'async-only', addAsync: (id) => { written.push(id); return Promise.resolve(true); }, search: () => [] };
        const store = new VectorStorage({ connector: c });
        let err = null;
        try { store.add('d7', 'nu xi'); } catch (e) { err = e; }
        assert(err, 'the sync add answered success on a connector with no sync write');
        assert(err.code === 'E_VECTOR_ADD_UNSUPPORTED' || /use addAsync\(\)/.test(err.message),
            'the refusal is not named: ' + (err.code || err.message));
        assert(store._data.size === 0, 'a local phantom row was written (' + store._data.size + ')');
    });

    await check('V6 a store with no connector still indexes locally (CONTROL)', async () => {
        const store = new VectorStorage({});
        const ok = await store.addAsync('local-1', 'lambda mu');
        assert(ok === true, 'the local addAsync did not answer true: ' + JSON.stringify(ok));
        const hits = await store.searchAsync('lambda mu');
        assert(hits.some(h => h.id === 'local-1'), 'a local document is not searchable: ' + JSON.stringify(hits));
    });

    console.log('\n' + passed + ' passed, ' + failed + ' failed');
    if (failed) {
        console.log('\nFailures:');
        for (const f of failures) console.log('  - ' + f);
    }
    process.exit(failed ? 1 : 0);
})();
