#!/usr/bin/env node
/**
 * Vant Search CLI - Hybrid + Basic + RAG + Rerank
 */

const path = require('path');
const DIR = path.join(__dirname, '..');
// (#604) titles and snippets come from brain content, which agents write.
const term = require(path.join(DIR, 'lib', 'term'));
// (vant#624) The grade travels with the hit; the CLI must SHOW it.
const searchTrust = require(path.join(DIR, 'lib', 'search-trust'));

/** The one-line provenance tag printed beside a hit. */
function trustTag(hit) {
    const v = searchTrust.verdictFor(hit);
    return '[trust=' + v.trust + ' source=' + v.source + (v.authorises ? '' : ' \u00b7 not authority') + ']';
}

const args = process.argv.slice(2);
const action = args[0];

// Flags that consume the NEXT argument as their value (see the parse loop
// in run()). The --hybrid/--hyde forms collect "every non-flag word" as the
// query; without skipping these values, `--hybrid brain -l 3` searched
// for "brain 3" and `--hyde brain -t 500` for "brain 500".
const VALUE_FLAGS = new Set(['--mode', '-l', '--limit', '-t', '--max-tokens']);
// (round 45) Boolean flags take no value, so they can legitimately appear before
// the query: `vant search -r "auth"`. They used to become the QUERY itself
// (`=== Hybrid Search: -r ===`), because the action was whatever args[0] was.
const BOOLEAN_FLAGS = new Set(['-r', '--rerank', '--compact']);
// Flags that select an action instead of describing a search.
const ACTION_FLAGS = new Set(['--hybrid', '-H', '--hyde', '--stats']);
const KNOWN_FLAGS = new Set([...VALUE_FLAGS, ...BOOLEAN_FLAGS, ...ACTION_FLAGS, '-h', '--help']);

function queryWords(list) {
    const words = [];
    let literal = false;
    for (let i = 0; i < list.length; i++) {
        if (!literal && list[i] === '--') { literal = true; continue; }
        if (!literal && VALUE_FLAGS.has(list[i])) { i++; continue; }
        if (!literal && list[i].startsWith('-')) continue;
        words.push(list[i]);
    }
    return words;
}

function usage(msg) {
    console.error(msg);
    console.error('Usage: vant search "<query>" [--mode basic|rag|hybrid] [options]');
    process.exit(2);
}

async function run() {
    if (action === '-h' || action === '--help') {
        console.log(`
╔═══════════════════════════════════════╗
║        Vant Search CLI             ║
╚═══════════════════════════════════════╝

Usage:
  vant search <query>              # Default: keyword BM25 (same engine as --hybrid)
  vant search <query> --mode basic # LTC text match, snippet output
  vant search <query> --mode rag   # LTC text match + rehydrated context (no embeddings)
  vant search --hybrid <query>     # Keyword BM25 + the resolved vector lane
  vant search --hyde <query>       # HyDE transform (hypothetical-answer search)
  vant search --stats              # Corpus + index stats
  vant search <query> -r           # All modes support --rerank

Options:
  --mode basic|rag|hybrid  Search mode (basic/rag = LTC text match; hybrid = keyword
                           BM25, fused with the vector lane when vector.mode is set)
  -H, --hybrid             Shorthand for --mode hybrid
  -l, --limit <N>          Max results (default: rag.limitMax from config, 20)
  --compact                Accepted for compatibility; rehydration skipping is not wired yet
  -r, --rerank             Rerank results after search
  -t, --max-tokens <N>     Token budget for reranked output (default: rag.tokenLimit, 3000)
`);
        process.exit(0);
    }

    if (!action) {
        usage('`vant search` needs a query: vant search "<query>"');
    }

    // (round 44) `vant search --mode rag "auth"` puts the flag first, so the
    // action became the literal string "--mode" and the search answered
    // "=== Hybrid Search: --mode ===" with 0 results, saying nothing about the
    // usage mistake. Value flags belong after the query.
    if (VALUE_FLAGS.has(action)) {
        usage(`\`vant search\` takes the query first: vant search "<query>" ${action} …`);
    }

    // (round 45) A flag in the action slot must never be searched for. Unknown
    // flags are a usage error now instead of a query (`vant search --bogus x`
    // used to search for the literal "--bogus"). `--` is the explicit
    // "everything after this is the query" terminator.
    if (action.startsWith('-') && action !== '--' && !KNOWN_FLAGS.has(action)) {
        usage(`Unknown flag "${action}" (expected one of: --mode, --hybrid/-H, --hyde, --stats, --compact, -r/--rerank, -l/--limit, -t/--max-tokens)`);
    }
    // A boolean flag may precede the query; it selects an option, not an action.
    const flagsFirst = BOOLEAN_FLAGS.has(action);

    // Parse flags.
    // (pass 194) RAG tuning is LIVE: defaults come from config (VANT_RAG_*
    // env > brain config rag.* > lib/search.js defaults) instead of the
    // hardcoded 5/2000 — the settings.example.ini spec rows now actually
    // configure the CLI, and --limit is clamped to rag.limitMax.
    let ragSettings = null;
    try { ragSettings = require(path.join(DIR, 'lib', 'search')).getSettings(); } catch (e) { ragSettings = { ragLimitMax: 20, ragTokenLimit: 3000 }; }
    let mode = null;
    let limit = ragSettings.ragLimitMax;
    let query = action === '--' || flagsFirst ? '' : action;
    let compact = false;
    let rerank = false;
    let maxTokens = null; // unset → compress() honors ragTokenLimit

    // Flags are parsed from the request, not from "everything after the query",
    // so a leading boolean flag still counts (`-r` in position 0 is rerank, not
    // part of the query). A value flag without a value is a usage error: it used
    // to be skipped silently, leaving the default in place.
    function positiveIntValue(value, flag) {
        if (!/^[0-9]+$/.test(String(value)) || !Number.isSafeInteger(Number(value)) || Number(value) <= 0) {
            usage(`${flag} must be a positive whole number (got ${JSON.stringify(value)})`);
        }
        return Number(value);
    }

    for (let i = flagsFirst || action === '--' ? 0 : 1; i < args.length; i++) {
        const arg = args[i];
        if (arg === '--') break; // literal query follows (handled by queryWords)
        // Round 45 checked only the action slot. An unknown flag after the
        // query or a leading boolean flag (`hello --bogus`, `-r --bogus hello`)
        // was still ignored and the search ran as if the typo was not there.
        if (arg.startsWith('-') && !KNOWN_FLAGS.has(arg)) {
            usage(`Unknown flag "${arg}" (expected one of: --mode, --hybrid/-H, --hyde, --stats, --compact, -r/--rerank, -l/--limit, -t/--max-tokens)`);
        }
        if (ACTION_FLAGS.has(arg)) {
            if (arg === '--hybrid' || arg === '-H') {
                mode = 'hybrid';
            } else {
                usage(`\`${arg}\` must be the first argument: vant search ${arg} ...`);
            }
        } else if (VALUE_FLAGS.has(arg)) {
            const value = args[i + 1];
            if (value === undefined || value === '' || (value.startsWith('-') && !/^-\d+$/.test(value))) {
                usage(`${arg} requires a value (e.g. ${arg} ${arg === '--mode' ? 'rag' : '3'})`);
            }
            if (arg === '--mode') {
                mode = value;
            } else if (arg === '-l' || arg === '--limit') {
                const n = positiveIntValue(value, arg === '-l' ? '--limit' : arg);
                limit = Math.max(1, Math.min(ragSettings.ragLimitMax, n));
            } else {
                maxTokens = positiveIntValue(value, '--max-tokens');
            }
            i++;
        } else if (arg === '--compact') {
            compact = true;
        } else if (arg === '-r' || arg === '--rerank') {
            rerank = true;
        }
    }

    if (flagsFirst || action === '--') {
        query = queryWords(args).join(' ');
        if (!query) {
            usage(`\`vant search\` needs a query: vant search "<query>" ${flagsFirst ? action : ''}`.trim());
        }
    }

    // (round 44) The help lists exactly basic|rag|hybrid. An unknown --mode used
    // to fall through to the default hybrid search, so `--mode semantic` silently
    // ran keyword search and said nothing about the mistake.
    if (mode !== null && !['basic', 'rag', 'hybrid'].includes(mode)) {
        console.error(`Unknown --mode "${mode}" (expected: basic, rag, hybrid)`);
        process.exit(2);
    }

    // Helper: apply rerank to results
    function applyRerank(memories, q, lim, tok) {
        const rerankLib = require(path.join(DIR, 'lib', 'search'));
        const ranked = rerankLib.rerank(memories, q, lim);
        const compressed = rerankLib.compress(ranked, tok);
        return compressed;
    }

    // Basic mode
    if (mode === 'basic') {
        const searchLib = require(path.join(DIR, 'lib', 'search'));
        const { results, context } = await searchLib.query(query, { limit: parseInt(limit) });
        
        if (rerank && results.length > 0) {
            const memories = results.map(r => ({
                id: r.id || r.title || 'unknown',
                title: r.title || r.id || 'unknown',
                content: r.content || r.summary || '',
                date: r.date || new Date().toISOString(),
                // (vant#624) The mapping must not drop the grade the search attached.
                type: r.type, source: r.source, trust: r.trust, tainted: r.tainted, provenance: r.provenance
            }));
            const compressed = applyRerank(memories, query, limit, maxTokens);
            
            console.log('\n[Basic + Rerank] Query:', query);
            console.log('Search Results:', results.length);
            console.log('Reranked:', compressed.length, 'memories');
            
            for (let i = 0; i < compressed.length; i++) {
                const r = compressed[i];
                console.log((i+1) + '.', term.output(r.title, { maxLength: 20 }), '[' + (r.rerankScore || 0).toFixed(1) + ']', trustTag(r));
            }
        } else {
            console.log('\n=== Basic Search: ' + query + ' ===');
            console.log('Results:', results.length);
            for (const r of results) {
                // corpus docs have content, not summary - print a content snippet
                const snippet = (r.content || r.summary || '').replace(/\s+/g, ' ').trim().substring(0, 60);
                console.log(' -', term.output(r.title), term.output(snippet), trustTag(r));
            }
        }
        process.exit(0);
    }

    // RAG mode
    if (mode === 'rag') {
        const searchLib = require(path.join(DIR, 'lib', 'search'));
        const { results, context } = await searchLib.query(query, { limit, compact });
        const settings = searchLib.getSettings();
        
        if (rerank && results.length > 0) {
            const memories = results.map(r => ({
                id: r.type || 'unknown',
                title: r.type?.substring(0, 20),
                content: r.content || r.summary || '',
                date: r.date || new Date().toISOString(),
                type: r.type, source: r.source, trust: r.trust, tainted: r.tainted, provenance: r.provenance
            }));
            const compressed = applyRerank(memories, query, limit, maxTokens);
            
            console.log('\n[RAG + Rerank] Query:', query);
            console.log('Search Results:', results.length);
            console.log('Reranked:', compressed.length, 'memories');
            console.log('Context:', context.length, 'bytes');
            
            for (let i = 0; i < compressed.length; i++) {
                const r = compressed[i];
                console.log((i+1) + '.', r.title?.substring(0, 20), '[' + (r.rerankScore || 0).toFixed(1) + ']', trustTag(r));
            }
        } else {
            console.log('\n=== RAG Search: ' + query + ' ===');
            console.log('Results:', results.length);
            console.log('Context:', context.length, 'bytes');
            
            for (let i = 0; i < results.length; i++) {
                const r = results[i];
                console.log((i+1) + '.', r.title?.substring(0, 25), trustTag(r));
            }
            
            console.log('Settings:', JSON.stringify(settings));
        }
        process.exit(0);
    }

    // Hybrid mode (explicit)
    if (mode === 'hybrid') {
        const searchLib = require(path.join(DIR, 'lib', 'search'));
        const results = await searchLib.hybrid(query);
        
        if (rerank && results.fused.length > 0) {
            const memories = results.fused.map(r => ({
                id: r.title || r.id,
                title: r.title || r.id,
                content: r.content || r.summary || '',
                date: r.date || new Date().toISOString(),
                type: r.type, source: r.source, trust: r.trust, tainted: r.tainted, provenance: r.provenance
            }));
            const compressed = applyRerank(memories, query, limit, maxTokens);
            
            console.log('\n[Hybrid + Rerank] Query:', query);
            console.log('Search Results:', results.fused.length);
            console.log('Reranked:', compressed.length, 'memories');
            
            for (let i = 0; i < compressed.length; i++) {
                const r = compressed[i];
                console.log((i+1) + '.', r.title?.substring(0, 20), '[' + (r.rerankScore || 0).toFixed(1) + ']', trustTag(r));
            }
        } else {
            console.log('\n=== Hybrid Search: ' + query + ' ===');
            // lib hybrid() returns { fused, reranked } - a BM25-ranked array
            // (no separate sparse/dense stages exist yet; don't invent them)
            console.log('Results:', results.fused.length);
            console.log('Fused:', results.fused.length);
            for (const r of results.fused.slice(0, 5)) {
                const title = r.title || r.id;
                console.log(' -', title?.substring(0, 10), r.bm25Score?.toFixed(3), trustTag(r));
            }
        }
        process.exit(0);
    }

    // Hybrid mode (default via --hybrid flag)
    if (action === '--hybrid' || action === '-H') {
        // Filter out flags from args, keep only the query words
        const queryArgs = queryWords(args.slice(1));
        query = queryArgs.join(' ');
        if (!query) usage('`vant search` needs a query: vant search --hybrid "<query>"');
    }

    // Stats
    if (action === '--stats') {
        const searchLib = require(path.join(DIR, 'lib', 'search'));
        const stats = await searchLib.getStats();
        console.log(JSON.stringify(stats, null, 2));
        process.exit(0);
    }

    // HyDE
    if (action === '--hyde') {
        // Extract query from remaining args (filter out other flags)
        const queryArgs = queryWords(args.slice(1));
        query = queryArgs.join(' ');
        if (!query) usage('`vant search` needs a query: vant search --hyde "<query>"');
        const searchLib = require(path.join(DIR, 'lib', 'search'));
        const result = await searchLib.hyde(query);
        const hydeDoc = result.hyde[0];
        console.log('\n=== HyDE: ' + query + ' ===\n');
        console.log('Hypothetical Answer:\n' + hydeDoc.content + '\n');
        console.log('Encrypted:', hydeDoc.encrypted ? 'yes' : 'no');
        process.exit(0);
    }

    // Default: hybrid search with optional rerank
    const searchLib = require(path.join(DIR, 'lib', 'search'));
    const results = await searchLib.hybrid(query);
    
    if (rerank && results.fused.length > 0) {
        const memories = results.fused.map(r => ({
            id: r.id,
            title: r.title || r.id,
            content: r.content || r.summary || '',
            date: r.date || new Date().toISOString(),
            type: r.type, source: r.source, trust: r.trust, tainted: r.tainted, provenance: r.provenance
        }));
        const compressed = applyRerank(memories, query, limit, maxTokens);
        
        console.log('\n[Hybrid + Rerank] Query:', query);
        console.log('Search Results:', results.fused.length);
        console.log('Reranked:', compressed.length, 'memories');
        
        for (let i = 0; i < compressed.length; i++) {
            const r = compressed[i];
            console.log((i+1) + '.', r.title?.substring(0, 20), '[' + (r.rerankScore || 0).toFixed(1) + ']', trustTag(r));
        }
    } else {
        console.log('\n=== Hybrid Search: ' + query + ' ===');
        console.log('Fused:', results.fused.length);
        for (const r of results.fused.slice(0, limit)) {
            const title = r.title || r.id;
            console.log(' -', title?.substring(0, 10), r.bm25Score?.toFixed(3), trustTag(r));
        }
    }
}

run().catch(e => {
    console.error('Error:', e.message);
    process.exit(1);
});
