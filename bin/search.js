#!/usr/bin/env node
/**
 * Vant Search CLI - Hybrid + Basic + RAG + Rerank
 */

const path = require('path');
const DIR = path.join(__dirname, '..');

const args = process.argv.slice(2);
const action = args[0];

// Flags that consume the NEXT argument as their value (see the parse loop
// in run()). The --hybrid/--hyde forms collect "every non-flag word" as the
// query; without skipping these values, `--hybrid brain -l 3` searched
// for "brain 3" and `--hyde brain -t 500` for "brain 500".
const VALUE_FLAGS = new Set(['--mode', '-l', '--limit', '-t', '--max-tokens']);
function queryWords(list) {
    const words = [];
    for (let i = 0; i < list.length; i++) {
        if (VALUE_FLAGS.has(list[i])) { i++; continue; }
        if (list[i].startsWith('-')) continue;
        words.push(list[i]);
    }
    return words;
}

async function run() {
    if (!action || action === '-h' || action === '--help') {
        console.log(`
╔═══════════════════════════════════════╗
║        Vant Search CLI             ║
╚═══════════════════════════════════════╝

Usage:
  vant search <query>              # Default: hybrid search
  vant search <query> --mode basic # Text search
  vant search <query> --mode rag    # Semantic LTC
  vant search --hybrid <query>     # BM25+Vector RRF
  vant search --hyde <query>       # HyDE transform
  vant search --stats             # Index stats
  vant search <query> -r          # All modes support --rerank

Options:
  --mode basic|rag|hybrid  Search mode
  -l, --limit <N>         Max results (default: 5)
  --compact              Summaries only (skip full rehydration)
  -r, --rerank           Rerank results after search
  -t, --max-tokens <N>   Max tokens for rerank (default: 2000)
`);
        process.exit(0);
    }

    // Parse flags.
    // (pass 194) RAG tuning is LIVE: defaults come from config (VANT_RAG_*
    // env > brain config rag.* > lib/search.js defaults) instead of the
    // hardcoded 5/2000 — the settings.example.ini spec rows now actually
    // configure the CLI, and --limit is clamped to rag.limitMax.
    let ragSettings = null;
    try { ragSettings = require(path.join(DIR, 'lib', 'search')).getSettings(); } catch (e) { ragSettings = { ragLimitMax: 20, ragTokenLimit: 3000 }; }
    let mode = null;
    let limit = ragSettings.ragLimitMax;
    let query = action;
    let compact = false;
    let rerank = false;
    let maxTokens = null; // unset → compress() honors ragTokenLimit
    
    for (let i = 1; i < args.length; i++) {
        if (args[i] === '--mode' && args[i+1]) {
            mode = args[i+1];
            i++;
        } else if ((args[i] === '-l' || args[i] === '--limit') && args[i+1]) {
            limit = Math.max(1, Math.min(ragSettings.ragLimitMax, parseInt(args[i+1]) || ragSettings.ragLimitMax));
            i++;
        } else if (args[i] === '--compact') {
            compact = true;
        } else if (args[i] === '-r' || args[i] === '--rerank') {
            rerank = true;
        } else if ((args[i] === '-t' || args[i] === '--max-tokens') && args[i+1]) {
            maxTokens = parseInt(args[i+1]) || null; // explicit 0/nonsense → unset (config default)
            i++;
        }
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
                date: r.date || new Date().toISOString()
            }));
            const compressed = applyRerank(memories, query, limit, maxTokens);
            
            console.log('\n[Basic + Rerank] Query:', query);
            console.log('Search Results:', results.length);
            console.log('Reranked:', compressed.length, 'memories');
            
            for (let i = 0; i < compressed.length; i++) {
                const r = compressed[i];
                console.log((i+1) + '.', r.title?.substring(0, 20), '[' + (r.rerankScore || 0).toFixed(1) + ']');
            }
        } else {
            console.log('\n=== Basic Search: ' + query + ' ===');
            console.log('Results:', results.length);
            for (const r of results) {
                // corpus docs have content, not summary - print a content snippet
                const snippet = (r.content || r.summary || '').replace(/\s+/g, ' ').trim().substring(0, 60);
                console.log(' -', r.title, snippet);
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
                date: r.date || new Date().toISOString()
            }));
            const compressed = applyRerank(memories, query, limit, maxTokens);
            
            console.log('\n[RAG + Rerank] Query:', query);
            console.log('Search Results:', results.length);
            console.log('Reranked:', compressed.length, 'memories');
            console.log('Context:', context.length, 'bytes');
            
            for (let i = 0; i < compressed.length; i++) {
                const r = compressed[i];
                console.log((i+1) + '.', r.title?.substring(0, 20), '[' + (r.rerankScore || 0).toFixed(1) + ']');
            }
        } else {
            console.log('\n=== RAG Search: ' + query + ' ===');
            console.log('Results:', results.length);
            console.log('Context:', context.length, 'bytes');
            
            for (let i = 0; i < results.length; i++) {
                const r = results[i];
                console.log((i+1) + '.', r.title?.substring(0, 25));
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
                date: r.date || new Date().toISOString()
            }));
            const compressed = applyRerank(memories, query, limit, maxTokens);
            
            console.log('\n[Hybrid + Rerank] Query:', query);
            console.log('Search Results:', results.fused.length);
            console.log('Reranked:', compressed.length, 'memories');
            
            for (let i = 0; i < compressed.length; i++) {
                const r = compressed[i];
                console.log((i+1) + '.', r.title?.substring(0, 20), '[' + (r.rerankScore || 0).toFixed(1) + ']');
            }
        } else {
            console.log('\n=== Hybrid Search: ' + query + ' ===');
            // lib hybrid() returns { fused, reranked } - a BM25-ranked array
            // (no separate sparse/dense stages exist yet; don't invent them)
            console.log('Results:', results.fused.length);
            console.log('Fused:', results.fused.length);
            for (const r of results.fused.slice(0, 5)) {
                const title = r.title || r.id;
                console.log(' -', title?.substring(0, 10), r.bm25Score?.toFixed(3));
            }
        }
        process.exit(0);
    }

    // Hybrid mode (default via --hybrid flag)
    if (action === '--hybrid' || action === '-H') {
        // Filter out flags from args, keep only the query words
        const queryArgs = queryWords(args.slice(1));
        query = queryArgs.join(' ') || query;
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
        query = queryArgs.join(' ') || query;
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
            date: r.date || new Date().toISOString()
        }));
        const compressed = applyRerank(memories, query, limit, maxTokens);
        
        console.log('\n[Hybrid + Rerank] Query:', query);
        console.log('Search Results:', results.fused.length);
        console.log('Reranked:', compressed.length, 'memories');
        
        for (let i = 0; i < compressed.length; i++) {
            const r = compressed[i];
            console.log((i+1) + '.', r.title?.substring(0, 20), '[' + (r.rerankScore || 0).toFixed(1) + ']');
        }
    } else {
        console.log('\n=== Hybrid Search: ' + query + ' ===');
        console.log('Fused:', results.fused.length);
        for (const r of results.fused.slice(0, limit)) {
            const title = r.title || r.id;
            console.log(' -', title?.substring(0, 10), r.bm25Score?.toFixed(3));
        }
    }
}

run().catch(e => {
    console.error('Error:', e.message);
    process.exit(1);
});
