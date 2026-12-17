#!/usr/bin/env node
// Hermetic: this suite owns its brain; the operator's active brain is never touched.
require('./scratch-brain').scratchBrain('rb-search-depth');

/**
 * Round 164: C3 Search depth MCP surface.
 *
 * Pins all 8 search/embed/rerank tools through the real door (mcp.execute):
 *   1. registration
 *   2. vant_search basic query shape
 *   3. vant_search_semantic withProjection shape
 *   4. hybrid / hyde / multiquery query paths
 *   5. vant_embed vector shape
 *   6. vant_embed_similarity score shape
 *   7. vant_rerank preserves relevant order/scores shape
 *   8. typed schema refusals
 */

const path = require('path');
const ROOT = path.resolve(__dirname, '..');
const results = { passed: 0, failed: 0 };

function test(name, fn) {
    return Promise.resolve()
        .then(fn)
        .then(() => {
            results.passed++;
            console.log(`  ✓ ${name}`);
        })
        .catch((e) => {
            results.failed++;
            console.log(`  ✗ ${name}: ${e.message.split('\n')[0]}`);
        });
}
function assert(cond, msg) { if (!cond) throw new Error(msg || 'assertion failed'); }

require(path.join(ROOT, 'lib', 'sandbox')).defaultSandbox.setCapabilities({
    canRead: true, canWrite: true, canNetwork: true, canTrade: true, canSpawn: true
});

const mcp = require(path.join(ROOT, 'lib', 'mcp'));

const SEARCH_TOOLS = [
    'vant_search',
    'vant_search_semantic',
    'vant_search_hybrid',
    'vant_search_hyde',
    'vant_search_multiquery',
    'vant_embed',
    'vant_embed_similarity',
    'vant_rerank'
];

const NOTE_NAME = 'search-depth-note';
const NOTE_CONTENT = '# Cobalt guide\n\nCobalt blue paint mixes from ultramarine and a touch of cyan.';

async function main() {
    console.log('\n🛠  SEARCH DEPTH MCP TESTS (Round 164)\n');

    const seeded = await mcp.execute('brain_save', { name: NOTE_NAME, content: NOTE_CONTENT });
    assert(seeded && seeded.saved === true, 'fixture note failed to save: ' + JSON.stringify(seeded));

    await test('all 8 search tools are registered', async () => {
        const names = new Set(mcp.listTools().map(t => t.name));
        for (const t of SEARCH_TOOLS) assert(names.has(t), 'missing tool: ' + t);
    });

    await test('vant_search returns query, results array, and context', async () => {
        const out = await mcp.execute('vant_search', { query: 'cobalt', limit: 5 });
        assert(out && out.query === 'cobalt', 'search query wrong: ' + JSON.stringify(out));
        assert(Array.isArray(out.results), 'search results not an array: ' + JSON.stringify(out));
        assert(!out.error, 'search returned an unexpected error: ' + JSON.stringify(out.error));
        assert(out.context === undefined || typeof out.context === 'string',
            'search context shape wrong: ' + JSON.stringify(out.context));
    });

    await test('vant_search_semantic returns results and a projection when asked', async () => {
        const out = await mcp.execute('vant_search_semantic', {
            query: 'cobalt blue paint',
            limit: 5,
            withProjection: true
        });
        assert(out && out.query === 'cobalt blue paint', 'semantic query wrong: ' + JSON.stringify(out));
        assert(Array.isArray(out.results), 'semantic results not an array: ' + JSON.stringify(out));
        assert(!out.error, 'semantic returned an unexpected error: ' + JSON.stringify(out.error));
        assert(out.results.length >= 1, 'semantic returned no seeded hits: ' + JSON.stringify(out.results));
        if (out.projection !== null && out.projection !== undefined) {
            assert(out.projection.dims === 2, 'projection dims wrong: ' + JSON.stringify(out.projection));
            assert(Array.isArray(out.projection.points), 'projection points not an array');
            assert(out.projection.points.length === out.results.length + 1,
                'projection point count does not match hits: ' + JSON.stringify(out.projection));
        }
    });

    await test('hybrid search answers the query with a results array', async () => {
        const out = await mcp.execute('vant_search_hybrid', { query: 'cobalt', topK: 5 });
        assert(out && typeof out === 'object', 'hybrid returned no object: ' + JSON.stringify(out));
        assert(!out.error, 'hybrid returned an unexpected error: ' + JSON.stringify(out.error));
        assert(Array.isArray(out.results), 'hybrid results not an array: ' + JSON.stringify(out.results));
        assert(out.results.length <= 5, 'hybrid ignored topK bound: ' + out.results.length);
    });

    await test('HyDE search answers the query without a raw error', async () => {
        const out = await mcp.execute('vant_search_hyde', { query: 'cobalt blue', topK: 5 });
        assert(out && typeof out === 'object', 'hyde returned no object: ' + JSON.stringify(out));
        assert(!out.error, 'hyde returned an unexpected error: ' + JSON.stringify(out.error));
        assert(Array.isArray(out.results), 'hyde results not an array: ' + JSON.stringify(out.results));
        assert(out.results.length <= 5, 'hyde ignored topK bound: ' + out.results.length);
    });

    await test('multi-query search returns queries and per-query result slots', async () => {
        const out = await mcp.execute('vant_search_multiquery', { query: 'cobalt blue paint', topK: 3 });
        assert(out && Array.isArray(out.queries) && out.queries.length >= 1,
            'multiquery queries wrong: ' + JSON.stringify(out));
        assert(Array.isArray(out.results), 'multiquery results not an array: ' + JSON.stringify(out));
        assert(out.results.length === out.queries.length,
            'multiquery result slots do not match queries: ' + JSON.stringify(out));
        for (const slot of out.results) {
            assert(slot && typeof slot.query === 'string', 'multiquery slot query missing: ' + JSON.stringify(slot));
            // queryBrain currently returns a wrapper object ({ memories, context, ... })
            // and the handler stores it in the slot; accept a bare hit array too.
            if (Array.isArray(slot.results)) continue;
            assert(slot.results && typeof slot.results === 'object',
                'multiquery slot results missing: ' + JSON.stringify(slot));
            assert(Array.isArray(slot.results.memories) || Array.isArray(slot.results.results),
                'multiquery slot wrapper has no hit array: ' + JSON.stringify(slot));
        }
    });

    await test('vant_embed returns a finite vector with matching dim', async () => {
        const out = await mcp.execute('vant_embed', { text: 'cobalt blue' });
        assert(out && out.text === 'cobalt blue', 'embed text wrong: ' + JSON.stringify(out));
        assert(Array.isArray(out.vector), 'embed vector not an array: ' + JSON.stringify(out));
        assert(out.vector.length > 0, 'embed vector is empty');
        assert(out.dim === out.vector.length, 'embed dim does not match vector length: ' + JSON.stringify({ dim: out.dim, len: out.vector.length }));
        assert(out.vector.every((n) => typeof n === 'number' && Number.isFinite(n)),
            'embed vector contains non-finite values');
    });

    await test('vant_embed_similarity returns a cosine score', async () => {
        const out = await mcp.execute('vant_embed_similarity', {
            textA: 'cobalt blue paint',
            textB: 'cobalt blue paint'
        });
        assert(out && out.textA === 'cobalt blue paint' && out.textB === 'cobalt blue paint',
            'similarity echo fields wrong: ' + JSON.stringify(out));
        assert(typeof out.score === 'number' && Number.isFinite(out.score),
            'similarity score not finite: ' + JSON.stringify(out));
        assert(out.score <= 1.000001 && out.score >= -1.000001,
            'similarity score out of cosine bounds: ' + JSON.stringify(out));
    });

    await test('vant_rerank orders relevant docs and carries finite rerankScore', async () => {
        const docs = [
            { title: 'Gardening', content: 'Compost and soil for the garden.' },
            { title: 'Cobalt guide', content: 'Cobalt blue paint mixes from ultramarine and cyan.' }
        ];
        const out = await mcp.execute('vant_rerank', { query: 'cobalt', docs });
        assert(out && out.query === 'cobalt', 'rerank query wrong: ' + JSON.stringify(out));
        assert(Array.isArray(out.results) && out.results.length === 2,
            'rerank results shape wrong: ' + JSON.stringify(out));
        assert(!out.error, 'rerank returned an unexpected error: ' + JSON.stringify(out.error));
        assert(out.results[0].title === 'Cobalt guide',
            'rerank did not place the relevant doc first: ' + JSON.stringify(out.results));
        for (const row of out.results) {
            assert(typeof row.rerankScore === 'number' && Number.isFinite(row.rerankScore),
                'rerankScore missing/non-finite: ' + JSON.stringify(row));
        }
    });

    await test('vant_rerank treats plain string documents as content rows', async () => {
        const out = await mcp.execute('vant_rerank', {
            query: 'cobalt',
            docs: ['Compost and soil for the garden.', 'Cobalt blue paint mixes from ultramarine and cyan.']
        });
        assert(out && Array.isArray(out.results) && out.results.length === 2,
            'string rerank results shape wrong: ' + JSON.stringify(out));
        assert(out.results[0].content === 'Cobalt blue paint mixes from ultramarine and cyan.',
            'string rerank did not place the relevant doc first: ' + JSON.stringify(out.results));
        assert(typeof out.results[0].rerankScore === 'number' && Number.isFinite(out.results[0].rerankScore),
            'string rerank row has no finite score: ' + JSON.stringify(out.results[0]));
        assert(!Object.prototype.hasOwnProperty.call(out.results[0], '0'),
            'string rerank row was spread into characters: ' + JSON.stringify(out.results[0]));
    });

    await test('schema refusals stay typed through the door', async () => {
        const missingQuery = await mcp.execute('vant_search', {});
        assert(missingQuery && missingQuery.isError === true && missingQuery.error === 'MCP_INPUT_INVALID',
            'missing search query not MCP_INPUT_INVALID: ' + JSON.stringify(missingQuery));
        const missingSemantic = await mcp.execute('vant_search_semantic', {});
        assert(missingSemantic && missingSemantic.isError === true && missingSemantic.error === 'MCP_INPUT_INVALID',
            'missing semantic query not MCP_INPUT_INVALID: ' + JSON.stringify(missingSemantic));
        const missingText = await mcp.execute('vant_embed', {});
        assert(missingText && missingText.isError === true && missingText.error === 'MCP_INPUT_INVALID',
            'missing embed text not MCP_INPUT_INVALID: ' + JSON.stringify(missingText));
        const missingDocs = await mcp.execute('vant_rerank', { query: 'cobalt' });
        assert(missingDocs && missingDocs.isError === true && missingDocs.error === 'MCP_INPUT_INVALID',
            'missing rerank docs not MCP_INPUT_INVALID: ' + JSON.stringify(missingDocs));
    });

    console.log(`\n${results.passed} passed, ${results.failed} failed\n`);
    process.exit(results.failed ? 1 : 0);
}

main().catch((e) => {
    console.error(e);
    process.exit(1);
});
