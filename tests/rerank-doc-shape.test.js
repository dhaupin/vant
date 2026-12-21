#!/usr/bin/env node
/**
 * A string document is not an object (T1054).
 *
 * Round 184 normalized the MCP door's `vant_rerank` `docs` argument, so the
 * dashboard's one-document-per-line textarea worked. The LAYER BELOW the door
 * was not normalized, and `rerank`/`compress`/`refine` are on `lib/search.js`'s
 * public exports list. Measured on the pre-fix tree:
 *
 *   search.rerank(['hello world'], 'hello')
 *     -> [{0:'h',1:'e',...,10:'d', rerankScore:0}]      (spread + zero score)
 *   search.compress(['hello world'], 1000)
 *     -> [{source:'unknown',trust:...}]                  (the TEXT is GONE:
 *                                                         annotate() answers {}
 *                                                         for a non-object)
 *   search.refine(['hello world'], 'hello')
 *     -> the rerank garbage, compressed
 *
 * So a second caller (a CLI, a skill, an in-process crew) got an empty-looking
 * document back and no error. The fix normalizes at the one place every caller
 * passes through; an object row is returned untouched, because compress's row
 * identity is part of its contract.
 *
 * S1-S5 fail against the pre-fix module (S2 is the worst of them: content lost).
 * S6 is the control that object rows keep their identity and their fields.
 * S7 guards the door half round 184 fixed, so this change cannot regress it.
 */
const assert = require('assert');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
process.env.VANT_BRAIN = process.env.VANT_BRAIN || 'rr-doc-shape';
const search = require(path.join(ROOT, 'lib', 'search'));

let passed = 0, failed = 0;
function pin(name, fn) {
    try { fn(); passed++; console.log('  ✓ ' + name); }
    catch (e) { failed++; console.log('  ✗ ' + name + ': ' + e.message); }
}

const NUMERIC_KEY = /^\d+$/;
const numericKeys = (row) => Object.keys(row || {}).filter((k) => NUMERIC_KEY.test(k));

pin('S1 rerank scores a string document instead of spreading it', () => {
    const out = search.rerank(['hello world', 'other doc'], 'hello');
    assert.strictEqual(out.length, 2);
    assert.strictEqual(out[0].content, 'hello world', 'the row did not carry its text');
    assert.deepStrictEqual(numericKeys(out[0]), [], 'the string was spread into characters');
    assert.ok(out[0].rerankScore > 0, 'the matching document scored zero: ' + out[0].rerankScore);
    assert.strictEqual(out[1].rerankScore, 0, 'the non-matching document scored');
});

pin('S2 compress keeps the text of a string document (pre-fix: the row came back empty)', () => {
    const out = search.compress(['hello world'], 1000);
    assert.strictEqual(out.length, 1);
    assert.strictEqual(out[0].content, 'hello world', 'the document text was dropped');
    assert.deepStrictEqual(numericKeys(out[0]), []);
});

pin('S3 refine (rerank + compress) keeps the text and the score', () => {
    const out = search.refine(['hello world', 'unrelated'], 'hello').memories;
    assert.strictEqual(out.length, 2);
    assert.strictEqual(out[0].content, 'hello world');
    assert.ok(out[0].rerankScore > 0, 'refine lost the score');
    assert.deepStrictEqual(numericKeys(out[0]), []);
});

pin('S4 a non-string, non-object row becomes a content row rather than throwing', () => {
    const out = search.rerank([42, null, undefined], '42');
    assert.strictEqual(out.length, 3);
    assert.strictEqual(out[0].content, '42');
    assert.strictEqual(out[1].content, '');
    assert.strictEqual(out[2].content, '');
});

pin('S5 every answer path normalizes: no row carries a numeric key', () => {
    const rows = []
        .concat(search.rerank(['alpha beta'], 'alpha'))
        .concat(search.compress(['alpha beta'], 1000))
        .concat(search.refine(['alpha beta'], 'alpha').memories);
    const stray = rows.filter((r) => numericKeys(r).length > 0);
    assert.deepStrictEqual(stray, [], 'a string was spread into numeric keys again');
});

pin('S6 an object row keeps its identity and its fields (compress contract)', () => {
    const row = { content: 'hello world', title: 'greeting', tags: ['hi'], date: '2026-12-01' };
    const ranked = search.rerank([row], 'hello');
    assert.strictEqual(ranked[0].title, 'greeting', 'rerank dropped a field');
    assert.strictEqual(ranked[0].date, '2026-12-01');
    assert.ok(ranked[0].rerankScore > 0);
    const graded = search.compress([{ content: 'hello', trust: 'own', source: 'own' }], 1000);
    assert.strictEqual(graded[0].trust, 'own', 'an already-graded row was re-graded');
});

async function main() {
    try {
        const mcp = require(path.join(ROOT, 'lib', 'mcp'));
        const res = await mcp.call('vant_rerank', { query: 'hello', docs: ['hello world'] });
        const rows = (res && (res.results || (res.result && res.result.results))) || [];
        assert.ok(rows.length === 1, 'the door answered no rows: ' + JSON.stringify(res).slice(0, 160));
        assert.strictEqual(rows[0].content, 'hello world');
        assert.deepStrictEqual(numericKeys(rows[0]), []);
        passed++; console.log('  ✓ S7 the MCP door still normalizes its docs argument (round 184 holds)');
    } catch (e) {
        failed++; console.log('  ✗ S7 the MCP door still normalizes its docs argument: ' + e.message);
    }
    console.log('\n=== rerank document shape pins: ' + passed + ' passed, ' + failed + ' failed ===');
    process.exitCode = failed ? 1 : 0;
}

main();
