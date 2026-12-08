#!/usr/bin/env node
/**
 * Audit round 60 - lane "vector-batch": a batch write must not answer success
 * for documents the connector never reported writing.
 *
 * Run from the repo root with VANT_BRAIN unset:
 *   node tests/audit-round60-vectorbatch.test.js
 *
 * CONTEXT: issue #708 made `VectorStorage.addBulk` delegate to a connector's
 * own `addBulk`. The answer then went through `_connectorWrite`, which only
 * named an answer carrying `error`, and treated an array as an opaque success.
 * Measured pre-fix on this tree:
 *
 *   rows-with-a-failure -> RESOLVED [{ok:true},{ok:false,error:'quota'}]
 *   short-array        -> RESOLVED 2 rows for 3 documents
 *   null-answer        -> RESOLVED null
 *   ok-false           -> RESOLVED {ok:false}
 *   single addAsync    -> RESOLVED {ok:false}   (the single path agreed with
 *                                               the batch only in being wrong)
 *
 *   V1  a failed row in the batch array refuses and names the id + reason
 *   V2  an unreported row (null) refuses
 *   V3  a short array (fewer rows than documents) refuses, naming counts
 *   V4  a long array (more rows than documents) refuses
 *   V5  a null answer refuses (STORAGE_FORMAT_INVALID)
 *   V6  an `{ ok: false }` batch answer refuses even with no reason field
 *   V7  a rejected batch promise becomes a named STORAGE_ERROR with a cause
 *   V8  a single `{ ok: false }` write refuses (single/batch asymmetry closed)
 *   V9  bad input (non-iterable, null entry, no id) refuses typed VAF_INPUT_INVALID
 *   V10 an honest array is returned verbatim, in one connector call (CONTROL)
 *   V11 an `undefined` answer stays `true` - the documented single-write ack (CONTROL)
 *   V12 a connector with no addBulk keeps the per-document fallback (CONTROL)
 *   V13 a generator of documents is accepted (was: handed to the connector raw)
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
    { id: 'd1', text: 'alpha' },
    { id: 'd2', text: 'beta' },
    { id: 'd3', text: 'gamma' }
];

function batchConnector(fn, opts = {}) {
    const calls = { batch: 0, single: 0 };
    const c = { name: 'fake-remote', search: () => ({ results: [] }) };
    c.addBulk = async (docs) => { calls.batch++; return fn(docs); };
    if (opts.single) c.add = () => { calls.single++; return true; };
    c._calls = calls;
    return c;
}

async function expectRefusal(store, re, code) {
    let err = null;
    try { await store.addBulk(DOCS); } catch (e) { err = e; }
    assert(err, 'the batch answered success');
    if (code) assert(err.code === code, 'expected ' + code + ', got ' + (err.code || '(none)') + ': ' + err.message);
    if (re) assert(re.test(err.message), 'the refusal does not name the problem: ' + err.message);
    return err;
}

(async () => {
    await check('V1 a failed row refuses and names the id and reason', async () => {
        const store = new VectorStorage({
            connector: batchConnector(() => [{ ok: true }, { ok: false, error: 'quota exceeded' }, { ok: true }])
        });
        const err = await expectRefusal(store, /not written|quota exceeded/, 'STORAGE_ERROR');
        assert(/d2/.test(err.message), 'the failed document id is not named: ' + err.message);
        assert(/quota exceeded/.test(err.message), 'the connector reason is not named: ' + err.message);
        assert(/1 of 3/.test(err.message), 'the failure count is not named: ' + err.message);
    });

    await check('V2 an unreported row (null) refuses', async () => {
        const store = new VectorStorage({ connector: batchConnector(() => [true, null, true]) });
        const err = await expectRefusal(store, /not written/, 'STORAGE_ERROR');
        assert(/d2/.test(err.message), 'the unreported id is not named: ' + err.message);
    });

    await check('V3 a short array refuses and names the counts', async () => {
        const store = new VectorStorage({ connector: batchConnector(() => [{ ok: true }, { ok: true }]) });
        const err = await expectRefusal(store, /2 result\(s\) for 3 document\(s\)/, 'STORAGE_ERROR');
        assert(/d3/.test(err.message), 'the first unreported id is not named: ' + err.message);
    });

    await check('V4 a long array refuses', async () => {
        const store = new VectorStorage({ connector: batchConnector(() => [{ ok: true }, { ok: true }, { ok: true }, { ok: true }]) });
        await expectRefusal(store, /4 result\(s\) for 3 document\(s\)/, 'STORAGE_ERROR');
    });

    await check('V5 a null answer refuses as a format problem', async () => {
        const store = new VectorStorage({ connector: batchConnector(() => null) });
        await expectRefusal(store, /answered null/, 'STORAGE_FORMAT_INVALID');
    });

    await check('V6 an { ok: false } batch answer refuses', async () => {
        const store = new VectorStorage({ connector: batchConnector(() => ({ ok: false })) });
        await expectRefusal(store, /refused the batch \(ok: false\)/, 'STORAGE_ERROR');
    });

    await check('V7 a rejected batch promise becomes a named STORAGE_ERROR', async () => {
        const store = new VectorStorage({ connector: batchConnector(() => { throw new Error('socket hang up'); }) });
        const err = await expectRefusal(store, /connector rejected the batch: socket hang up/, 'STORAGE_ERROR');
        assert(err.cause && err.cause.message === 'socket hang up', 'the original error is not kept as cause');

        const store2 = new VectorStorage({ connector: batchConnector(() => Promise.reject('ECONNRESET')) });
        const err2 = await expectRefusal(store2, /ECONNRESET/, 'STORAGE_ERROR');
        assert(err2 && err2.cause === 'ECONNRESET', 'a non-Error rejection is not kept as cause');
    });

    await check('V8 a single { ok: false } write refuses', async () => {
        const store = new VectorStorage({
            connector: { name: 'fake-one', search: () => ({ results: [] }), add: () => ({ ok: false }) }
        });
        let err = null;
        try { await store.addAsync('x', 'y'); } catch (e) { err = e; }
        assert(err, 'a refused single write answered success: { ok: false }');
        assert(err.code === 'STORAGE_ERROR', 'wrong code: ' + (err.code || '(none)'));
        assert(/ok: false/.test(err.message), 'the refusal shape is not named: ' + err.message);
    });

    await check('V9 bad batch input refuses typed VAF_INPUT_INVALID', async () => {
        const store = new VectorStorage({ connector: batchConnector(() => ([{ ok: true }, { ok: true }, { ok: true }])) });
        for (const [label, bad] of [
            ['a plain object', { 0: DOCS[0] }],
            ['a string', 'docs'],
            ['a null entry', [DOCS[0], null, DOCS[2]]],
            ['a document with no id', [{ text: 'no id' }]]
        ]) {
            let err = null;
            try { await store.addBulk(bad); } catch (e) { err = e; }
            assert(err, label + ' was accepted');
            assert(err.code === 'VAF_INPUT_INVALID', label + ' refused with ' + (err.code || '(no code)'));
        }
        // and nothing was sent to the connector
        assert(store.connector._calls.batch === 0, 'the connector saw an invalid batch');
    });

    await check('V10 an honest array is returned verbatim in one call (CONTROL)', async () => {
        const answer = [{ id: 'd1', ok: true }, { id: 'd2', ok: true }, { id: 'd3', ok: true }];
        const c = batchConnector(() => answer, { single: true });
        const store = new VectorStorage({ connector: c });
        const out = await store.addBulk(DOCS);
        assert(out === answer, 'the connector answer was replaced: ' + JSON.stringify(out));
        assert(c._calls.batch === 1 && c._calls.single === 0,
            'calls were batch=' + c._calls.batch + ' single=' + c._calls.single);
    });

    await check('V11 an undefined answer stays true (CONTROL)', async () => {
        const store = new VectorStorage({ connector: batchConnector(() => undefined) });
        const out = await store.addBulk(DOCS);
        assert(out === true, 'the documented ack changed: ' + JSON.stringify(out));
    });

    await check('V12 a connector with no addBulk keeps the fallback (CONTROL)', async () => {
        const written = [];
        const c = { name: 'no-batch', search: () => ({ results: [] }), add: (id) => { written.push(id); return true; } };
        const store = new VectorStorage({ connector: c });
        const out = await store.addBulk(DOCS);
        assert(written.length === DOCS.length, 'the fallback wrote ' + written.length + ' of ' + DOCS.length);
        assert(Array.isArray(out) && out.length === DOCS.length, 'not one result per document');
    });

    await check('V13 a generator of documents is accepted', async () => {
        function* gen() { for (const d of DOCS) yield d; }
        const c = batchConnector((docs) => docs.map((d) => ({ id: d.id, ok: true })));
        const store = new VectorStorage({ connector: c });
        const out = await store.addBulk(gen());
        assert(Array.isArray(out) && out.length === DOCS.length, 'a generator batch did not land: ' + JSON.stringify(out));
    });

    console.log('\n' + passed + ' passed, ' + failed + ' failed');
    if (failed) {
        console.log('\nFailures:');
        for (const f of failures) console.log('  - ' + f);
    }
    process.exit(failed ? 1 : 0);
})();
