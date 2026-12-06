/**
 * Round 54 — the search doors say why an answer is empty.
 *
 * CONTEXT
 *   Round 51 gave `queryBrain` an explicit no-corpus verdict (reason/code/
 *   corpus) and pinned it. The truth sweep then reported a "remaining gap" on
 *   `queryBrain` — measured on a brain whose corpus was NOT empty (Vant's dual
 *   read always includes the public template), so that report was stale.
 *
 *   The real gap was next door, in the same file:
 *     S1  `hybrid()` on an empty corpus answered the same wrapper as a genuine
 *         zero-hit search: total 0, no corpus count, no reason.
 *     S2  `hyde()` answered a FABRICATED document with no label saying it was
 *         generated, no corpus count, no reason — an unseeded brain looked like
 *         a hit.
 *     S3  `semantic()` returned an empty shape with no reason/corpus/total, its
 *         own comment claiming a consumer could tell "no corpus" from shape
 *         drift while the shape carried nothing to tell them apart.
 *
 *   All three are additive verdicts; no existing key changes meaning.
 *
 * PINS
 *   Against the reverted lib/search.js (verified with a
 *   `git show HEAD:lib/search.js` copy-swap) five fail: S1, S2, S3 and also
 *   P5/P6, which assert the NEW `corpus` count on populated paths. P1 (the
 *   already-honest queryBrain door), P4 (a genuine zero-hit search has no
 *   reason), S1b (the round-39 hybrid labels) and S2b (hyde results===hyde,
 *   one generated document) hold both ways and are the controls against
 *   over-refusing.
 *
 * Run: node tests/audit-round54-querybrain.test.js
 */

'use strict';

// Both sides of the brain are scratch: this suite grades the corpus it writes.
process.env.VANT_PUBLIC_PIN = '1';
const SCRATCH = require('./scratch-brain').scratchBrain('search-r54-' + Date.now().toString(36));

const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const dir = path.join(ROOT, 'models', 'private', SCRATCH);
fs.mkdirSync(dir, { recursive: true });

require(path.join(ROOT, 'lib', 'sandbox')).defaultSandbox.setCapabilities({
    canRead: true, canWrite: true, canNetwork: true
});

const brain = require(path.join(ROOT, 'lib', 'brain'));
const search = require(path.join(ROOT, 'lib', 'search'));

function resetCache() {
    if (typeof brain.invalidateCorpusCache === 'function') brain.invalidateCorpusCache();
}

const results = { passed: 0, failed: 0 };
function test(name, ok, detail) {
    if (ok) { results.passed++; console.log(`  \u2713 ${name}`); }
    else { results.failed++; console.log(`  \u2717 ${name}${detail ? ': ' + detail : ''}`); }
}

(async () => {
    console.log('\n\ud83d\udd0e SEARCH \u2014 every empty answer says why (round 54)\n');

    // ---------------------------------------------------------------- empty ---
    resetCache();

    const qb = await search.queryBrain('anything');
    test('P1 control: queryBrain already names an empty corpus',
        qb.reason === 'no_corpus' && qb.code === 'E_SEARCH_NO_CORPUS' && qb.corpus === 0 && qb.total === 0,
        JSON.stringify(qb));

    const hyb = await search.hybrid('anything', { limit: 3 });
    test('S1 hybrid names an empty corpus instead of looking like zero hits',
        hyb.reason === 'no_corpus' && hyb.code === 'E_SEARCH_NO_CORPUS' && hyb.corpus === 0 && hyb.total === 0,
        JSON.stringify({ keys: Object.keys(hyb || {}), reason: hyb.reason, corpus: hyb.corpus }));
    test('S1b hybrid keeps its round-39 labels and shape on the empty path',
        hyb.mode === 'bm25' && hyb.fusion === 'none' && Array.isArray(hyb.results) && Array.isArray(hyb.fused),
        JSON.stringify({ mode: hyb.mode, fusion: hyb.fusion }));

    const hd = await search.hyde('anything', { limit: 3 });
    test('S2 hyde names an empty corpus and labels its fabricated row',
        hd.reason === 'no_corpus' && hd.code === 'E_SEARCH_NO_CORPUS' && hd.corpus === 0 &&
        hd.generated === 1 && hd.total === 0,
        JSON.stringify({ reason: hd.reason, corpus: hd.corpus, generated: hd.generated, total: hd.total }));
    test('S2b control: hyde keeps results===hyde and the one generated document',
        Array.isArray(hd.hyde) && hd.hyde.length === 1 && hd.results === hd.hyde,
        JSON.stringify({ hyde: hd.hyde && hd.hyde.length, same: hd.results === hd.hyde }));

    const sem = await search.semantic('anything', { limit: 3 });
    test('S3 semantic names an empty corpus instead of a bare empty shape',
        sem.reason === 'no_corpus' && sem.code === 'E_SEARCH_NO_CORPUS' && sem.corpus === 0 &&
        sem.total === 0 && sem.truncated === false && sem.embedFailures === 0,
        JSON.stringify({ keys: Object.keys(sem || {}), reason: sem.reason, corpus: sem.corpus }));

    // -------------------------------------------------------------- populated ---
    fs.writeFileSync(path.join(dir, 'orchards.md'),
        '# orchards\n\nthe apple ripens slowly. a zebra walks past later.\n');
    resetCache();

    const miss = await search.queryBrain('quokka-nonexistentterm');
    test('P4 control: a genuine zero-hit search carries no no_corpus reason',
        miss.total === 0 && !miss.reason && Array.isArray(miss.results),
        JSON.stringify({ total: miss.total, reason: miss.reason }));

    const hybMiss = await search.hybrid('quokka-nonexistentterm', { limit: 3 });
    test('P5 control: hybrid on a real corpus answers zero hits without a reason',
        hybMiss.total === 0 && !hybMiss.reason && hybMiss.corpus >= 1,
        JSON.stringify({ total: hybMiss.total, reason: hybMiss.reason, corpus: hybMiss.corpus }));

    const hybHit = await search.hybrid('apple zebra', { limit: 3 });
    test('P5b control: hybrid still finds real multi-term hits',
        (hybHit.results || []).some(h => h.id === 'orchards') && hybHit.total >= 1 && !hybHit.reason,
        JSON.stringify({ ids: (hybHit.results || []).map(h => h.id), total: hybHit.total }));

    const hdHit = await search.hyde('apple', { limit: 3 });
    test('P6 control: hyde on a real corpus is not refused',
        !hdHit.reason && hdHit.corpus >= 1 && hdHit.generated === 1 && hdHit.total === 0,
        JSON.stringify({ reason: hdHit.reason, corpus: hdHit.corpus, generated: hdHit.generated, total: hdHit.total }));

    console.log(`\n=== round 54 search: ${results.passed} passed, ${results.failed} failed ===\n`);
    process.exit(results.failed ? 1 : 0);
})().catch((e) => {
    console.error('THREW: ' + (e && e.stack ? e.stack : e));
    process.exit(1);
});
