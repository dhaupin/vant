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
        // (round 82) The row is for `target`, so the expected count must be read
        // with THAT brain active. The old line read the AMBIENT brain's corpus
        // and only matched while the first stack brain happened to be current:
        // the stale corpus cache (vant#623) made those two agree, so this pin
        // passed for the bug's reason. A multi-brain stack now fails honestly.
        let expected = 0;
        try {
            const corpus = brain.withActiveBrain(target, () => brain.loadCorpus({ sync: true }));
            expected = Array.isArray(corpus) ? corpus.length : 0;
        } catch (e) {
            expected = -1;
        }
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

    // ------------------------------------------------------------------ S8 ---
    // The stack corpus is dual-mode PER FILE. A private brain dir that exists
    // but holds no documents (every install that has only ever been STARTED:
    // models/private/<brain>/ carries config.json, state/, stream/ and no
    // docs) used to hide the public brain completely - resolveBrainPath stops
    // at the first existing directory - so stackSearch answered "0 results"
    // for a corpus queryBrain read five hits from. Measured on a seeded tree
    // (this is the S2 failure CI reported from sweep shard 5).
    //
    // Graded in a CHILD process against a fixture install, so the pin does not
    // depend on whether THIS tree happens to have private docs: the fixture has
    // a private brain dir with state only and a public brain with one doc.
    {
        const fs = require('fs');
        const os = require('os');
        const { spawnSync } = require('child_process');
        const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vant-stackcorpus-'));
        fs.mkdirSync(path.join(root, 'models', 'private', 'vant', 'state'), { recursive: true });
        fs.mkdirSync(path.join(root, 'models', 'public', 'vant'), { recursive: true });
        fs.writeFileSync(path.join(root, 'models', 'state.json'),
            JSON.stringify({ stack: ['vant'], currentBrain: 'vant' }));
        fs.writeFileSync(path.join(root, 'models', 'public', 'vant', 'identity.md'),
            '# identity\n\nthe public brain of the fixture install\n');
        const probe = `
            const brain = require(${JSON.stringify(path.join(ROOT, 'lib', 'brain'))});
            brain.loadStackCorpus().then((docs) => {
                const names = (docs || []).map((d) => d.title + '|' + d.brain);
                console.log(JSON.stringify({ n: names.length, names }));
            }).catch((e) => { console.log(JSON.stringify({ error: e.message })); });
        `;
        const r = spawnSync(process.execPath, ['-e', probe], {
            cwd: root,
            env: { ...process.env, VANT_BRAIN: '', VANT_GATE_QUIET: '1' },
            encoding: 'utf8',
            timeout: 60000
        });
        let seen = { n: 0, names: [] };
        try { seen = JSON.parse(String(r.stdout || '{}').trim().split('\n').pop() || '{}'); } catch (_e) { /* reported below */ }
        try { fs.rmSync(root, { recursive: true, force: true }); } catch (_e) { /* best effort */ }
        report('S8 a private brain dir with no docs does not hide its public docs',
            seen.n >= 1 && (seen.names || []).includes('identity|vant'),
            JSON.stringify(seen) + (r.stderr ? ' stderr=' + String(r.stderr).slice(0, 200) : ''));
    }

    console.log(`\n=== search answer truth: ${results.passed} passed, ${results.failed} failed ===`);
    process.exit(results.failed ? 1 : 0);
})().catch((e) => {
    console.error('SUITE ERROR: ' + (e && e.stack || e));
    process.exit(1);
});
