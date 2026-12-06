#!/usr/bin/env node
/**
 * SEARCH: a query is a set of terms, and an empty answer says why (round 51)
 *
 * Two measured defects in lib/search.js's DEFAULT keyword path:
 *
 *   S1/S2  queryBrain() built one lowercase string and required it contiguously
 *          (`content.includes(q)`), so `version roothash` answered 0 against a
 *          document containing both words, while `version` answered its hits.
 *          hybrid()'s BM25 already split terms; the documented default path did
 *          not. Same shape in stackSearch() (S3).
 *   S4/S5  the entry point gated on `getLTC()`, and `!ltc` is true for BOTH
 *          "no corpus" and "the first documents have no body text" - so a brain
 *          with a matching TITLE and an empty document body answered an empty
 *          result set that was indistinguishable from a genuine zero-hit search
 *          (measured: corpus 1, results 0). The corpus is now what decides, and
 *          an empty corpus answers an explicit reason/code.
 *
 * Pins S1/S3/S4/S5 fail on the reverted lib/search.js (verified with a
 * `git show HEAD:lib/search.js` copy-swap); S2/S6 are controls that must hold
 * both ways (single-term hits and their corpus ORDER are untouched).
 *
 * Run: node tests/audit-round51-search.test.js
 */

'use strict';
// Both sides of the brain are scratch: this suite grades the corpus it writes.
process.env.VANT_PUBLIC_PIN = '1';
const SCRATCH = require('./scratch-brain').scratchBrain('search-r51-' + Date.now().toString(36));

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const ROOT = path.resolve(__dirname, '..');

const results = { passed: 0, failed: 0 };
function test(name, ok, detail) {
    if (ok) { results.passed++; console.log(`  ✓ ${name}`); }
    else { results.failed++; console.log(`  ✗ ${name}${detail ? ': ' + detail : ''}`); }
}

const dir = path.join(ROOT, 'models', 'private', SCRATCH);
fs.mkdirSync(dir, { recursive: true });

// The two terms live in the same document but are NOT contiguous: everything
// the old phrase filter needed to answer 0.
fs.writeFileSync(path.join(dir, 'orchard.md'),
    '# orchard\n\nthe apple ripens slowly here.\n\n' + 'filler prose. '.repeat(40) + '\n\nand much later a zebra walks past.\n');
fs.writeFileSync(path.join(dir, 'plantation.md'), '# plantation\n\nbanana only.\n');

const brain = require(path.join(ROOT, 'lib', 'brain'));
const search = require(path.join(ROOT, 'lib', 'search'));

function resetCache() {
    if (typeof brain.invalidateCorpusCache === 'function') brain.invalidateCorpusCache();
}

(async () => {
    console.log('\n🔎 SEARCH — terms count, and emptiness is explained (round 51)\n');

    // ------------------------------------------------------------------ S1 ---
    // Both terms in one document, not adjacent: default keyword mode must find it.
    const multi = await search.queryBrain('apple zebra');
    const multiIds = (multi.results || []).map(h => h.id);
    test('S1 a multi-word query matches a document holding every term',
        multiIds.includes('orchard') && multi.total >= 1 && multi.truncated === false,
        JSON.stringify({ ids: multiIds, total: multi.total }));
    test('S1b a multi-word query does not invent hits for an absent term',
        !multiIds.includes('plantation'),
        JSON.stringify({ ids: multiIds }));

    // ------------------------------------------------------------------ S2 ---
    // CONTROL: single-term hits and their corpus order are untouched.
    const single = await search.queryBrain('apple');
    test('S2 single-term hits keep corpus order (control)',
        JSON.stringify((single.results || []).map(h => h.id)) === JSON.stringify(['orchard']),
        JSON.stringify({ ids: (single.results || []).map(h => h.id) }));

    // ------------------------------------------------------------------ S3 ---
    // The stack path carried the identical phrase filter. It walks the PERSISTED
    // stack, so it runs in a child whose cwd is a throwaway models/ tree (the
    // round-41 precedent) - never this repo's stack.
    const stackRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'vant-r51-search-'));
    fs.mkdirSync(path.join(stackRoot, 'models', 'private', 'orchard'), { recursive: true });
    fs.writeFileSync(path.join(stackRoot, 'models', 'private', 'orchard', 'orchard.md'),
        '# orchard\n\nthe apple ripens slowly here.\n\n' + 'filler prose. '.repeat(40) + '\n\nand much later a zebra walks past.\n');
    fs.writeFileSync(path.join(stackRoot, 'models', 'private', 'orchard', 'plantation.md'),
        '# plantation\n\nbanana only.\n');
    fs.writeFileSync(path.join(stackRoot, 'models', 'state.json'), JSON.stringify({
        stack: ['orchard'], currentBrain: 'orchard', currentBrainType: 'private'
    }));
    const child = spawnSync(process.execPath, ['-e', `
        const search = require(${JSON.stringify(path.join(ROOT, 'lib', 'search.js'))});
        (async () => {
            const multi = await search.stackSearch('apple zebra');
            const stack = await search.stackSearch('apple');
            const perBrain = await search.queryBrain('apple');
            console.log(JSON.stringify({
                multi: multi.map(h => h.id),
                stack: stack.map(h => h.id),
                perBrain: (perBrain.results || []).map(h => h.id)
            }));
        })().catch(e => console.log(JSON.stringify({ error: e.message })));
    `], {
        cwd: stackRoot,
        encoding: 'utf8',
        timeout: 90000,
        env: Object.assign({}, process.env, { VANT_BRAIN: '', VANT_GATE_QUIET: '1' })
    });
    const line = String(child.stdout || '').split('\n').filter(l => l.startsWith('{')).pop();
    let stackOut = null;
    try { stackOut = JSON.parse(line); } catch (e) { stackOut = null; }
    const bare = (ids) => (ids || []).map(id => String(id).replace(/\|[^|]+$/, ''));
    test('S3 stackSearch also counts every term',
        !!stackOut && Array.isArray(stackOut.multi) && bare(stackOut.multi).includes('orchard'),
        JSON.stringify({ out: stackOut, stderr: String(child.stderr || '').slice(-300) }));
    test('S3b single-brain stackSearch still agrees with queryBrain (control)',
        !!stackOut && JSON.stringify(bare(stackOut.stack)) === JSON.stringify(bare(stackOut.perBrain)),
        JSON.stringify({ out: stackOut }));
    fs.rmSync(stackRoot, { recursive: true, force: true });

    // ------------------------------------------------------------------ S5 ---
    // Corpus EXISTS, but its only document has no body text, so getLTC() is ''
    // (falsy). The title still matches: the old `if (!ltc)` answered nothing.
    fs.rmSync(path.join(dir, 'orchard.md'), { force: true });
    fs.rmSync(path.join(dir, 'plantation.md'), { force: true });
    fs.writeFileSync(path.join(dir, 'roothash.md'), '');
    resetCache();
    const titleOnly = await search.queryBrain('roothash');
    test('S5 an empty-body corpus is still searched (title hits count)',
        (titleOnly.results || []).some(h => h.id === 'roothash'),
        JSON.stringify({ results: (titleOnly.results || []).map(h => h.id), total: titleOnly.total }));

    // ------------------------------------------------------------------ S4 ---
    // Now really no corpus: the answer must SAY so, not look like a zero-hit search.
    fs.rmSync(path.join(dir, 'roothash.md'), { force: true });
    resetCache();
    const empty = await search.queryBrain('anything');
    test('S4 an empty corpus answers an explicit reason and code',
        empty.reason === 'no_corpus' && empty.code === 'E_SEARCH_NO_CORPUS' && empty.corpus === 0,
        JSON.stringify(empty));
    test('S4b the empty-corpus shape still carries every key callers destructure',
        ['memories', 'results', 'context', 'total', 'truncated'].every(k =>
            Object.prototype.hasOwnProperty.call(empty, k)) &&
        Array.isArray(empty.results) && empty.results.length === 0 && empty.total === 0,
        JSON.stringify(Object.keys(empty)));

    console.log(`\n=== round 51 search: ${results.passed} passed, ${results.failed} failed ===\n`);
    process.exit(results.failed ? 1 : 0);
})().catch((e) => {
    console.error('THREW: ' + (e && e.stack ? e.stack : e));
    process.exit(1);
});
