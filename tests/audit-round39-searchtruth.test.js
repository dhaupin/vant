#!/usr/bin/env node
/**
 * Audit round 39 pins - search tells the truth about what it did and what it cut.
 *
 * Run from the repo root with VANT_BRAIN unset:
 *   node tests/audit-round39-searchtruth.test.js
 *
 *   S1  compress() used `break` on the first hit that did not fit, so ONE long
 *       top hit answered NO RESULTS and the smaller hits behind it vanished
 *       (measured: compress([20000 chars,'small'], 2000) -> []). The hit is
 *       truncated to the remaining budget and flagged now; anything still
 *       dropped is counted.
 *   S2  queryBrain joined every hit into `context` unbounded with no flag
 *       (measured 200 083 chars for 10x20k). It is bounded to rag.rehydrateMaxSize
 *       and says contextTruncated/contextBytes.
 *   S3  hybrid() advertised BM25+Vector RRF, returned fused/reranked, and called
 *       embed zero times. It reports mode:'bm25', fusion:'none' now.
 *   S4  semantic re-embedded the WHOLE corpus per query and one bad document
 *       killed the query with a raw provider Error. A bounded embed cache makes
 *       an identical query free, a bad document is skipped+counted, and the
 *       query only refuses typed when NOTHING could be embedded.
 *   S5  getStackSearchStats used the hollow pushBrain shape, so every row
 *       reported the CURRENT brain's corpus.
 *   S6  CONTROL: a normal query's result shape/order is unchanged.
 */

'use strict';

const path = require('path');
const fs = require('fs');

const ROOT = path.resolve(__dirname, '..');
const { scratchBrain, reapScratchBrain } = require('./scratch-brain');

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

(async () => {
    const search = require('../lib/search');
    const brain = require('../lib/brain');
    const embed = require('../lib/embed');
    const config = require('../lib/config');

    // A scratch brain so the brain router has a real root; the reads below are
    // stubbed, so nothing is written into it.
    const SCRATCH = scratchBrain('r39search' + Date.now().toString(36));

    const orig = {
        read: brain.read,
        loadCorpus: brain.loadCorpus,
        getStack: brain.getStack,
        gen: embed.generate,
        cos: embed.cosineSimilarity
    };
    const restore = () => {
        brain.read = orig.read;
        brain.loadCorpus = orig.loadCorpus;
        brain.getStack = orig.getStack;
        embed.generate = orig.gen;
        embed.cosineSimilarity = orig.cos;
    };

    // ---- S1 ---------------------------------------------------------------
    await check('S1 compress keeps an oversized top hit (truncated) instead of answering nothing', async () => {
        const big = { id: 'big', content: 'x'.repeat(20000), title: 'big' };
        const small = { id: 'small', content: 'small' };
        const out = search.compress([big, small], 2000);
        assert(Array.isArray(out) && out.length >= 1,
            'compress answered no results for a matching corpus');
        assert(out[0] && out[0].id === 'big', 'the top hit was dropped instead of truncated');
        assert(out[0].truncated === true, 'the clipped hit was not flagged');
        assert(out[0].originalBytes === 20000,
            'originalBytes is wrong: ' + out[0].originalBytes);
        assert(out[0].keptChars === 8000,
            'the kept window is not the remaining budget: ' + out[0].keptChars);
        assert(out.dropped === 1, 'the hit that could not fit was not counted: ' + out.dropped);
        assert(out.truncated === true, 'the array does not report that it was cut');

        const both = search.compress([{ id: 'b', content: 'y'.repeat(400) }, { id: 's', content: 'small' }], 2000);
        assert(both.length === 2 && both.dropped === 0 && !both[0].truncated,
            'a corpus that fits was altered: ' + JSON.stringify(both.map(x => x.id)) + ' dropped=' + both.dropped);
    });

    // ---- S2 ---------------------------------------------------------------
    await check('S2 queryBrain bounds its context and says it was cut', async () => {
        const docs = Array.from({ length: 10 }, (_, i) => ({
            id: 'd' + i, name: 'd' + i + '.md',
            content: 'z'.repeat(20000) + ' needle'
        }));
        brain.read = async () => ({ content: 'LTC', format: 'md' });
        brain.loadCorpus = async () => docs;
        const ans = await search.queryBrain('needle', { limit: 10 });
        const max = config.ragRehydrateMaxSize();
        assert(ans.results.length === 10, 'the query did not return every hit: ' + ans.results.length);
        assert(typeof ans.context === 'string', 'context is missing');
        assert(ans.context.length <= max,
            'context is unbounded: ' + ans.context.length + ' > ' + max);
        assert(ans.contextTruncated === true, 'a shortened context was not flagged');
        assert(Number.isFinite(ans.contextBytes) && ans.contextBytes > ans.context.length,
            'contextBytes does not name the original size: ' + ans.contextBytes);
    });

    // ---- S3 ---------------------------------------------------------------
    await check('S3 hybrid reports keyword-only search honestly (and calls embed zero times)', async () => {
        brain.loadCorpus = async () => ([
            { id: 'h1', name: 'h1.md', content: 'needle in the haystack' },
            { id: 'h2', name: 'h2.md', content: 'nothing here' }
        ]);
        let embedCalls = 0;
        embed.generate = async () => { embedCalls++; return [1, 0, 0]; };
        let hybrid;
        try {
            hybrid = await search.hybrid('needle');
        } finally {
            embed.generate = orig.gen;
        }
        assert(embedCalls === 0, 'hybrid called embed ' + embedCalls + ' time(s)');
        assert(hybrid.mode === 'bm25', 'hybrid does not name its real mode: ' + hybrid.mode);
        assert(hybrid.fusion === 'none', 'hybrid claims a fusion that did not run: ' + hybrid.fusion);
        assert(Array.isArray(hybrid.results) && hybrid.results.length === 1,
            'hybrid results changed: ' + JSON.stringify((hybrid.results || []).map(r => r.id)));
    });

    // ---- S4 ---------------------------------------------------------------
    await check('S4 semantic: a bad document does not kill the query, and a repeat query re-embeds nothing', async () => {
        brain.loadCorpus = async () => ([
            { id: 'a', content: 'alpha document' },
            { id: 'b', content: 'beta document' },
            { id: 'bad', content: 'boom document' }
        ]);
        let calls = 0;
        embed.generate = async (text) => {
            calls++;
            if (String(text).includes('boom')) throw new Error('provider down');
            const len = String(text).length;
            return [len, 1, 0];
        };
        embed.cosineSimilarity = (a, b) => {
            const dot = (a[0] * b[0]) + (a[1] * b[1]) + (a[2] * b[2]);
            const na = Math.hypot(a[0], a[1], a[2]) || 1;
            const nb = Math.hypot(b[0], b[1], b[2]) || 1;
            return dot / (na * nb);
        };
        const r1 = await search.semantic('alpha doc');
        const firstCalls = calls;
        assert(r1.results.length >= 1,
            'the whole query was lost because one document failed to embed');
        assert(r1.embedFailures === 1,
            'the failed document was not counted: ' + r1.embedFailures);
        assert(typeof r1.total === 'number' && typeof r1.truncated === 'boolean',
            'semantic answer lacks total/truncated: ' + JSON.stringify({ total: r1.total, truncated: r1.truncated }));
        assert(firstCalls <= 5, 'the first query embedded more than the corpus+query: ' + firstCalls);

        const r2 = await search.semantic('alpha doc');
        const secondCalls = calls - firstCalls;
        // The one document whose embed FAILS is retried (a transient failure
        // must not be cached); everything else - the query and both healthy
        // documents - must come from the cache.
        assert(secondCalls <= 1,
            'an identical query re-embedded ' + secondCalls + ' time(s) (no cache)');
        assert(r2.results.length === r1.results.length,
            'the cached answer differs from the first: ' + r2.results.length + ' vs ' + r1.results.length);
        embed.cosineSimilarity = orig.cos;
    });

    await check('S4b semantic refuses TYPED when nothing can be embedded', async () => {
        brain.loadCorpus = async () => ([{ id: 'x', content: 'boom one' }, { id: 'y', content: 'boom two' }]);
        embed.generate = async () => { throw new Error('provider down'); };
        let err = null;
        try { await search.semantic('boom query'); } catch (e) { err = e; }
        assert(err, 'semantic resolved with nothing embedded');
        assert(err.code === 'UNKNOWN' || /^E_/.test(String(err.code)),
            'the refusal is untyped: code=' + err.code + ' message=' + err.message);
        assert(/could not embed/i.test(err.message), 'the refusal does not say what failed: ' + err.message);
        embed.generate = orig.gen;
    });

    // ---- S5 ---------------------------------------------------------------
    await check('S5 stack search stats are per brain, not the current brain repeated', async () => {
        const OTHER = 'r39other' + Date.now().toString(36);
        const aFiles = 1, bFiles = 3;
        const mint = (name, count) => {
            const dir = path.join(ROOT, 'models', 'private', name);
            fs.mkdirSync(dir, { recursive: true });
            fs.writeFileSync(path.join(dir, '.vant-scratch'), 'round-39 pin\n');
            for (let i = 0; i < count; i++) {
                fs.writeFileSync(path.join(dir, 'doc' + i + '.md'), '# doc ' + i + '\nbody ' + name + '\n');
            }
            process.once('exit', () => { try { reapScratchBrain(name); } catch (e) { /* best effort */ } });
        };
        mint(SCRATCH, aFiles);
        mint(OTHER, bFiles);
        // S4 stubbed these; stats must read the REAL per-brain corpus.
        brain.loadCorpus = orig.loadCorpus;
        brain.read = orig.read;
        brain.getStack = () => [SCRATCH, OTHER];
        const stats = search.getStackSearchStats();
        const a = stats.byBrain[SCRATCH];
        const b = stats.byBrain[OTHER];
        assert(a && b, 'stats are missing a row: ' + JSON.stringify(stats.byBrain));
        assert(!a.error && !b.error, 'a scratch brain failed to resolve: ' + JSON.stringify({ a, b }));
        // loadCorpus merges the public template, so the ABSOLUTE count includes
        // it; what matters is that each row is measured from its own directory.
        assert(Number.isFinite(a.corpus) && Number.isFinite(b.corpus),
            'corpus counts are not numbers: ' + JSON.stringify({ a, b }));
        assert(b.corpus - a.corpus === bFiles - aFiles,
            'the rows do not differ by the private file difference: A=' + a.corpus +
            ' B=' + b.corpus + ' (expected a difference of ' + (bFiles - aFiles) + ')');
        assert(a.corpus !== b.corpus,
            'both brains report the same corpus (' + a.corpus + ') - the hollow-stack shape');
    });

    // ---- S6 ---------------------------------------------------------------
    await check('S6 CONTROL: a normal query keeps its result shape and ordering', async () => {
        brain.read = async () => ({ content: 'LTC', format: 'md' });
        brain.loadCorpus = async () => ([
            { id: 'first', name: 'first.md', content: 'needle needle needle' },
            { id: 'second', name: 'second.md', content: 'a single needle' },
            { id: 'none', name: 'none.md', content: 'unrelated' }
        ]);
        const ans = await search.queryBrain('needle', { limit: 5 });
        assert(Array.isArray(ans.results) && ans.results.length === 2,
            'the match set changed: ' + JSON.stringify((ans.results || []).map(r => r.id)));
        assert(ans.results[0].id === 'first', 'the corpus order changed: ' + ans.results[0].id);
        assert(ans.total === 2 && ans.truncated === false,
            'total/truncated changed: ' + JSON.stringify({ total: ans.total, truncated: ans.truncated }));
        assert(ans.contextTruncated === false, 'a small context was reported as cut');
        assert(typeof ans.context === 'string' && ans.context.includes('needle'),
            'the context lost the hit content');
    });

    restore();
    try { reapScratchBrain(SCRATCH); } catch (e) { /* best effort */ }

    console.log('\n' + passed + ' passed, ' + failed + ' failed');
    if (failed) {
        console.log('\nFailures:');
        for (const f of failures) console.log('  - ' + f);
    }
    process.exit(failed ? 1 : 0);
})();
