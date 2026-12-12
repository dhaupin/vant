#!/usr/bin/env node
/**
 * A document is not a prompt (issue #709).
 *
 * THE FINDING. `VectorStorage.addBulk` -> `addAsync` -> `_textToEmbedding` ->
 * `embed.generate` runs `pipeline.run` with `mode: PUBLIC`, and that chain
 * includes VAF's caller-input content scan. So document text was screened as
 * if it were a prompt. Measured on this tree:
 *
 *   a markdown table   -> VAF_INPUT_INVALID "Content blocked: /\|/"
 *   a code fence       -> VAF_INPUT_INVALID "Content blocked: /`.*`/"
 *
 * On a FRESH store the refusal was worse than fatal: `_textToEmbedding` fell
 * back to the 128-wide hash, registered that width, and the documents landed
 * at a width the query path never uses. The store answered `[true,true]` and
 * could not be searched. Against an established 384-wide store the same
 * refusal aborted the batch and named no document.
 *
 * WHAT THIS SUITE GRADES:
 *   G1 a markdown table and a code fence land through addBulk at the store's
 *      one width (DISCRIMINATING: pre-fix they land 128-wide)
 *   G2 one refused document is named by id, the rest of the batch lands, and
 *      the refusal says the written rows are not rolled back (DISCRIMINATING:
 *      pre-fix the batch dies on a width message with no id in it)
 *   G3 a single addAsync of a refused document refuses and writes nothing
 *      (DISCRIMINATING: pre-fix it lands 128-wide)
 *   G4 CONTROL: the QUERY path keeps every caller-input scan, the document
 *      path asks for `blobContent` (the recorded seam, both ways)
 *   G5 CONTROL: a fresh store still falls back to the hash when the EMBEDDER
 *      is unavailable - a content refusal is not a missing provider
 *   G6 a TYPED refusal (E_CAPABILITY_DENIED) on the document path is rethrown
 *      and writes nothing (DISCRIMINATING: pre-fix it landed 128-wide, found in
 *      review of PR #714)
 *   G7 a batch refusal carries `written` and one `results` row per document
 *      (DISCRIMINATING: pre-fix both fields are undefined)
 *   G8 a refusal that ABORTS the batch carries what landed before it
 *      (DISCRIMINATING: pre-fix `written`/`results` are undefined), fix 2 of
 *      PR #714 by j-w-i, landed with credit
 *   G9 CONTROL, live: a real injection string is refused by `embed.generate`
 *      on the prompt path (not just by the options plumbing G4 reads) and a
 *      QUERY containing it is refused, while the same text lands as a
 *      document; measured on the 60-file docs corpus: 60/60 written
 *
 * Run: node tests/vector-document-gate.test.js
 */

'use strict';

const path = require('path');
const assert = require('assert');

const ROOT = path.resolve(__dirname, '..');
const { VectorStorage } = require(path.join(ROOT, 'lib', 'storage', 'vector'));
const embed = require(path.join(ROOT, 'lib', 'embed'));
const vaf = require(path.join(ROOT, 'lib', 'vaf'));
const errors = require(path.join(ROOT, 'lib', 'error'));

const results = { passed: 0, failed: 0 };

async function pin(name, fn) {
    try {
        await fn();
        results.passed++;
        console.log('  \u2713 ' + name);
    } catch (e) {
        results.failed++;
        console.log('  \u2717 ' + name + ': ' + e.message);
    }
}

const TABLE = '## Core Runtime\n\n| Module | Purpose |\n|--------|---------|\n| brain  | memory  |\n| search | ranking |\n';
const FENCE = 'Run the CLI:\n\n```bash\nvant search "a | b"\n```\n';
const WIDTH = 384;

function failedIds(err) {
    return Array.isArray(err && err.failed) ? err.failed.map((f) => f.id) : [];
}

function tooLong() {
    const cap = Number(vaf.CONFIG.MAX_STRING_LENGTH) || 100000;
    return 'word '.repeat(Math.ceil((cap + 500) / 5));
}

(async () => {
    console.log('\n=== vector-document-gate ===\n');

    await pin('G1 a markdown table and a code fence land through addBulk at one width', async () => {
        const store = new VectorStorage();
        const out = await store.addBulk([
            { id: 'table-doc', text: TABLE, metadata: { kind: 'table' } },
            { id: 'fence-doc', text: FENCE, metadata: { kind: 'fence' } }
        ]);
        assert.deepStrictEqual(out, [true, true], 'the batch did not report both documents written: ' + JSON.stringify(out));
        assert.strictEqual(store._data.size, 2, 'indexed ' + store._data.size + ' of 2 documents');
        const widths = Array.from(store._data.values()).map((d) => d.vector.length);
        assert.deepStrictEqual(widths, [WIDTH, WIDTH],
            'the documents did not embed at the store width (a 128-wide hash is the silent downgrade): ' + JSON.stringify(widths));
        const hits = await store.searchAsync('core runtime module');
        assert.ok(hits.some((h) => h.id === 'table-doc'),
            'a table document is stored but not searchable: ' + JSON.stringify(hits.map((h) => h.id)));
    });

    await pin('G2 a refused document is named by id and the rest of the batch lands', async () => {
        const store = new VectorStorage();
        let err = null;
        try {
            await store.addBulk([
                { id: 'ok-table', text: TABLE },
                { id: 'refused-huge', text: tooLong() },
                { id: 'ok-fence', text: FENCE }
            ]);
        } catch (e) { err = e; }
        assert.ok(err, 'a batch with one refused document answered success');
        assert.strictEqual(err.code, 'VAF_INPUT_INVALID', 'the refusal is not typed: ' + err.code);
        assert.match(String(err.message), /refused-huge/,
            'the refusal does not name the refused document: ' + err.message);
        assert.doesNotMatch(String(err.message), /ok-table|ok-fence/,
            'the refusal names a document that was written: ' + err.message);
        assert.match(String(err.message), /2 document\(s\) were written/,
            'the refusal does not report the written rows: ' + err.message);
        assert.deepStrictEqual(Array.from(store._data.keys()).sort(), ['ok-fence', 'ok-table'],
            'the rows after the refused document did not land: ' + Array.from(store._data.keys()).join(','));
    });

    await pin('G3 a single refused document refuses and writes nothing', async () => {
        const store = new VectorStorage();
        let err = null;
        try { await store.addAsync('refused-huge', tooLong()); } catch (e) { err = e; }
        assert.ok(err, 'a refused document was indexed anyway');
        assert.strictEqual(err.code, 'VAF_INPUT_INVALID', 'the refusal is not typed: ' + err.code);
        assert.strictEqual(store._data.size, 0, 'a refused document entered the store');
        assert.strictEqual(store._spaceDimension, null,
            'a refused document fixed the store width: ' + store._spaceDimension);
    });

    await pin('G4 (control) the query path keeps the caller scans, the document path uses blobContent', async () => {
        const seen = [];
        const real = embed.generate;
        embed.generate = async (text, options) => { seen.push({ document: !!options && options.blobContent === true }); return new Array(WIDTH).fill(0.1); };
        try {
            const store = new VectorStorage();
            await store.addAsync('doc', TABLE);
            await store.searchAsync('core runtime');
        } finally {
            embed.generate = real;
        }
        assert.deepStrictEqual(seen, [{ document: true }, { document: false }],
            'the seam is not one call each way: ' + JSON.stringify(seen));
    });

    await pin('G5 (control) an unavailable embedder still falls back on a fresh store', async () => {
        const store = new VectorStorage();
        const original = embed.getProvider();
        try {
            embed.setProvider('openai');   // no key in this process: generate() throws
            const ok = await store.addAsync('fresh-doc', 'epsilon zeta');
            assert.strictEqual(ok, true, 'a fresh store lost its hash fallback');
            assert.strictEqual(store._data.get('fresh-doc').vector.length, 128,
                'the fallback is the 128-wide hash');
        } finally {
            embed.setProvider(typeof original === 'string' ? original : 'hash');
        }
    });

    // (PR #714, fix 1) A refusal that CARRIES a code is not an outage. The first
    // version of the document gate rethrew only a VAF_ content refusal, so a
    // document refused by the security chain, escrow, the clock or the lock was
    // hashed 128-wide and stored. Measured before the fix: addBulk answered
    // `[true]`, size 1, width 128 for an E_CAPABILITY_DENIED document.
    await pin('G7 a batch refusal carries written and one row per document', async () => {
        const store = new VectorStorage();
        let err = null;
        try {
            await store.addBulk([
                { id: 'ok-table', text: TABLE },
                { id: 'refused-huge', text: tooLong() },
                { id: 'ok-fence', text: FENCE }
            ]);
        } catch (e) { err = e; }
        assert.ok(err, 'a batch with one refused document answered success');
        assert.strictEqual(err.written, 2,
            'err.written is ' + err.written + ' instead of 2 (a caller must not parse the message)');
        assert.ok(Array.isArray(err.results), 'err.results is not an array: ' + typeof err.results);
        assert.strictEqual(err.results.length, 3,
            'err.results has ' + err.results.length + ' rows for 3 documents');
        assert.deepStrictEqual(
            err.results.map((r) => (r === true ? 'written' : r.id + ':' + r.ok + ':' + r.code)),
            ['written', 'refused-huge:false:VAF_INPUT_INVALID', 'written'],
            'the per-document rows do not line up with the batch: ' + JSON.stringify(err.results));
        assert.deepStrictEqual(failedIds(err), ['refused-huge'],
            'err.failed does not name the refused document: ' + JSON.stringify(err.failed));
        assert.deepStrictEqual(Array.from(store._data.keys()).sort(), ['ok-fence', 'ok-table'],
            'the rows after the refused document did not land: ' + Array.from(store._data.keys()).join(','));
    });

    await pin('G8 an aborting typed refusal carries what landed before it', async () => {
        const original = embed.generate;
        embed.generate = async (text) => {
            if (String(text).includes('DENY')) {
                throw new errors.VantError('refused by the chain', { code: 'E_CAPABILITY_DENIED' });
            }
            return new Array(WIDTH).fill(0.1);
        };
        const store = new VectorStorage();
        let err = null;
        try {
            await store.addBulk([
                { id: 'first-ok', text: 'alpha' },
                { id: 'second-denied', text: 'DENY' },
                { id: 'third-never', text: 'gamma' }
            ]);
        } catch (e) { err = e; }
        finally { embed.generate = original; }
        assert.ok(err, 'a batch the chain refused answered success');
        assert.strictEqual(err.code, 'E_CAPABILITY_DENIED', 'the refusal was replaced by ' + (err && err.code));
        assert.strictEqual(err.written, 1, 'err.written is ' + err.written + ' instead of 1');
        assert.deepStrictEqual(err.results, [true],
            'err.results does not report the landed row: ' + JSON.stringify(err.results));
        assert.deepStrictEqual(Array.from(store._data.keys()), ['first-ok'],
            'the store holds: ' + Array.from(store._data.keys()).join(','));
    });

    await pin('G6 a TYPED chain refusal on the document path is rethrown, never hashed', async () => {
        const original = embed.generate;
        embed.generate = async () => {
            throw new errors.VantError('refused by the chain', { code: 'E_CAPABILITY_DENIED' });
        };
        const store = new VectorStorage();
        let err = null;
        try { await store.addBulk([{ id: 'denied-doc', text: TABLE }]); } catch (e) { err = e; }
        finally { embed.generate = original; }
        assert.ok(err, 'a document the chain refused was indexed anyway');
        assert.strictEqual(err.code, 'E_CAPABILITY_DENIED',
            'the refusal was replaced by ' + (err && err.code));
        assert.strictEqual(store._data.size, 0, 'a refused document entered the store');
        assert.strictEqual(store._spaceDimension, null,
            'a refused document fixed the store width at ' + store._spaceDimension);
    });

    // The control G4 cannot give: it reads the seam's OPTIONS, this reads the
    // FILTER. A live template-injection string must still be refused when the
    // text is caller input (a prompt or a query), and accepted as document
    // data - otherwise "documents skip the scan" would be a hole, not a fix.
    await pin('G9 (control) a live injection string refuses on the prompt path, lands as a document', async () => {
        const INJECTION = 'A doc example: {{constructor}} must never render here.';
        let promptErr = null;
        try { await embed.generate(INJECTION); } catch (e) { promptErr = e; }
        assert.ok(promptErr, 'the prompt path accepted a live template-injection string');
        assert.strictEqual(promptErr.code, 'VAF_INPUT_INVALID',
            'the prompt path refused with ' + (promptErr && promptErr.code) + ', not the VAF content code');

        const vec = await embed.generate(INJECTION, { blobContent: true });
        assert.strictEqual(vec.length, WIDTH,
            'the document gate embedded at ' + vec.length + ' wide instead of ' + WIDTH);

        const store = new VectorStorage();
        assert.strictEqual(await store.addAsync('injection-doc', INJECTION), true,
            'a document containing the injection text was not indexed');
        let queryErr = null;
        try { await store.searchAsync('{{constructor}}'); } catch (e) { queryErr = e; }
        assert.ok(queryErr && queryErr.code === 'VAF_INPUT_INVALID',
            'a QUERY carrying the injection text was accepted (caller input must keep every scan): '
            + (queryErr && queryErr.code));
    });

    console.log('\n' + results.passed + ' passed, ' + results.failed + ' failed');
    process.exit(results.failed ? 1 : 0);
})();
