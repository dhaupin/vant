#!/usr/bin/env node
/**
 * Search ANSWER TRUTH gates (lib/search.js, 2026-12-04)
 *
 * The product's claim is that an answer is grounded. Every surface here could
 * answer a degraded one as though it were a confident one, and none of them
 * said so:
 *
 *   - getStackSearchStats() read `new HybridInner().corpus`, null until a search
 *     has loaded it, so EVERY brain reported `corpus: 0`; and because it called
 *     brain.pushBrain(name) (private root by default) a brain living in
 *     models/public reported "Brain not found" instead of its size.
 *   - stackSearch() tested `Array.isArray(hits)` on queryBrain's return, which is
 *     `{ memories, results, context }`, so it pushed nothing and answered [] for
 *     every query: a stack search that searched nothing.
 *   - queryBrain() sliced matches to `limit` with no total and no truncation
 *     flag, so 5-of-200 was indistinguishable from a corpus of exactly 5.
 *   - rerank() scored an unparseable `date` as NaN; sort compares NaN as 0, so
 *     that document stayed FIRST over a genuinely better hit.
 *   - `hybrid`/`hyde` answered `{ fused }` / `{ hyde }` while their siblings
 *     answered `results`, so an MCP client listing results got undefined.
 *   - rerank() on a non-string query threw a raw TypeError out of a public
 *     export (the house rule is VantError).
 *   - an empty or whitespace query reached the pipeline per entry point, where
 *     hyde() answered a fabricated document instead of refusing.
 *
 * Pins: one per finding (S1..S7), each proved to FAIL on the reverted
 * lib/search.js; S5c is the shape-parity control (the named `fused`/`hyde` keys
 * the CLI reads must survive). Every pin drives the real module against the
 * real corpus - nothing is mocked except S4's documents, which are the input
 * under test.
 *
 * Run: node tests/search-answer-truth.test.js
 */

const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const search = require(path.join(ROOT, 'lib', 'search'));
const brain = require(path.join(ROOT, 'lib', 'brain'));

const results = { passed: 0, failed: 0 };
function report(name, ok, err) {
    if (ok) { results.passed++; console.log(`  ✓ ${name}`); }
    else { results.failed++; console.log(`  ✗ ${name}: ${err === undefined ? 'assertion failed' : String(err).slice(0, 300)}`); }
}

function firstStackBrain() {
    const stack = brain.getStack();
    return Array.isArray(stack) && stack.length ? stack[0] : null;
}

console.log('\n🔎 SEARCH ANSWER TRUTH (lib/search.js)\n');

(async () => {
    const target = firstStackBrain();

    // ------------------------------------------------------------------ S1 ---
    // A stats surface that answers 0 for a full corpus is a lie, not a default.
    if (target) {
        const stats = search.getStackSearchStats();
        const row = stats && stats.byBrain ? stats.byBrain[target] : null;
        const corpus = brain.loadCorpus({ sync: true });
        const expected = Array.isArray(corpus) ? corpus.length : 0;
        report('S1 stack search stats count the corpus it can see',
            !!row && row.error === undefined && row.corpus === expected && row.corpus > 0,
            JSON.stringify(row) + ' expected ' + expected);
    } else {
        report('S1 stack search stats count the corpus it can see', false, 'no stack brain to measure');
    }

    // ------------------------------------------------------------------ S2 ---
    // stackSearch() must not answer [] while the corpus holds matching docs.
    if (target) {
        const perBrain = await search.queryBrain('vant', { limit: 5 });
        const stack = await search.stackSearch('vant');
        const perBrainHits = perBrain && Array.isArray(perBrain.results) ? perBrain.results.length : 0;
        report('S2 stackSearch answers the hits it searched for',
            perBrainHits > 0 && stack.length > 0,
            'perBrain=' + perBrainHits + ' stack=' + stack.length);
    } else {
        report('S2 stackSearch answers the hits it searched for', false, 'no stack brain to measure');
    }

    // ------------------------------------------------------------------ S3 ---
    // Truncation is a fact the caller needs: 1 of N is not "1 result".
    const sliced = await search.queryBrain('the', { limit: 1 });
    const total = sliced && sliced.total;
    const truncated = sliced && sliced.truncated;
    report('S3 a truncated answer says how many matched',
        typeof total === 'number' && total >= sliced.results.length
            && truncated === (total > sliced.results.length),
        JSON.stringify({ total, truncated, got: sliced && sliced.results && sliced.results.length }));

    // ------------------------------------------------------------------ S4 ---
    // An unparseable date must not make a document's score NaN (NaN sorts as 0
    // and leaves that document first, ahead of a better hit).
    const ranked = search.rerank([
        { id: 'broken-date', title: 'x', content: 'vant', date: 'not-a-date' },
        { id: 'strong', title: 'vant', content: 'vant vant vant', date: new Date().toISOString() }
    ], 'vant', 5);
    report('S4 an unparseable date does not outrank a stronger hit as NaN',
        ranked.length === 2
            && ranked.every(r => Number.isFinite(r.rerankScore))
            && ranked[0].id === 'strong',
        JSON.stringify(ranked.map(r => ({ id: r.id, s: r.rerankScore }))));

    // ------------------------------------------------------------------ S5 ---
    // Shape parity: the MCP tools list `results` from every search entry.
    const hybrid = await search.hybrid('vant', { maxResults: 3 });
    const hyde = await search.hyde('vant');
    report('S5 hybrid and hyde answer `results` like queryBrain does',
        !!hybrid && Array.isArray(hybrid.results) && hybrid.results === hybrid.fused
            && !!hyde && Array.isArray(hyde.results) && hyde.results === hyde.hyde
            && hybrid.results.length === hybrid.fused.length,
        JSON.stringify({ hybridKeys: hybrid && Object.keys(hybrid), hydeKeys: hyde && Object.keys(hyde) }));

    // S5c control: the named keys the CLI reads must survive the parity change.
    report('S5c the CLI keys (fused, hyde) are still present (control)',
        !!hybrid && Array.isArray(hybrid.fused) && !!hyde && Array.isArray(hyde.hyde) && hyde.hyde.length === 1,
        JSON.stringify({ fused: hybrid && Array.isArray(hybrid.fused), hyde: hyde && hyde.hyde && hyde.hyde.length }));

    // ------------------------------------------------------------------ S6 ---
    // A non-string query is a refusal, not a TypeError from a public export.
    let rerankErr = null;
    try { search.rerank([{ id: 'a', content: 'vant' }], undefined, 3); } catch (e) { rerankErr = e; }
    report('S6 rerank refuses a non-string query with a typed VantError',
        !!rerankErr && rerankErr.name === 'VantError' && rerankErr.code === 'VAF_INPUT_INVALID',
        rerankErr ? rerankErr.name + ':' + rerankErr.code + ' ' + rerankErr.message : 'no throw');

    // ------------------------------------------------------------------ S7 ---
    // An empty query is unanswerable at EVERY entry: refused, never answered
    // with a fabricated document, and never left to the pipeline's race.
    const settled = await Promise.allSettled([
        search.hyde('   '),
        search.hybrid('   '),
        search.queryBrain('   ')
    ]);
    const refusals = settled.map((s) => (s.status === 'rejected' ? (s.reason && s.reason.code) : 'RESOLVED'));
    report('S7 a whitespace query is refused at every entry point',
        refusals.every(c => typeof c === 'string' && c.startsWith('VAF_')),
        JSON.stringify(refusals));

    console.log(`\n=== search answer truth: ${results.passed} passed, ${results.failed} failed ===`);
    process.exit(results.failed ? 1 : 0);
})().catch((e) => {
    console.error('SUITE ERROR: ' + (e && e.stack || e));
    process.exit(1);
});
