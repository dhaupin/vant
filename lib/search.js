/**
 * Search (v0.8.6)
 * AI-first brain search pipe
 * WITH EVENT EMISSIONS - search operations emit for reactivity
 *
 * Main pipeline: query → rerank → hydrate → ready for agent
 * All search modes: basic, hybrid, hyde, rag
 *
 * Security: Goes through brain pipeline for full security:
 * - sandbox: capability checks
 * - vaf: input validation
 * - qos: rate limiting
 * - escrow: operation approval
 */

const fs = require('fs');
const path = require('path');
const vaf = require('./vaf');
const brain = require('./brain');
const { QoS } = require('./qos');
const errors = require('./error');
const guard = require('./recursion');  // Unified recursion guard

// Import unified pipeline
const pipeline = require('./pipeline');

// ==================== BRAIN PIPELINE ====================
let _brain = null;
function _getBrain() {
    if (!_brain) {
        try { _brain = require('./brain'); } catch (e) {}
    }
    return _brain;
}

/**
 * Execute through unified pipeline for search operations
 * @private
 */
/**
 * Push a stack brain, resolving WHERE it lives. (2026-12-04)
 * brain.pushBrain(name) defaults to the PRIVATE root, so a brain shipped in
 * models/public answered "Brain not found" to every caller in this file.
 * @returns {boolean} true when this call added it (so the caller must pop)
 */
function _pushStackBrain(name) {
    const before = brain.getStack().length;
    try {
        brain.pushBrain(name);
    } catch (e) {
        if (!e || e.code !== errors.CODES.BRAIN_NOT_FOUND) throw e;
        brain.pushBrain(name, 'public');
    }
    return brain.getStack().length > before;
}

async function _pipelineRun(query, options, operation) {
    // (2026-12-04) The pipeline validates the query too, but its refusal can
    // LOSE A RACE with its own resolution (measured: search.hybrid('') resolved
    // normally while the same run's VAF refusal surfaced as an unhandled
    // rejection that killed the host process). Refusing at the seam makes every
    // search entry answer one typed refusal, deterministically, before any of
    // the pipeline runs - and an empty query is not answerable by definition.
    vaf.check(query, { type: 'string', maxLength: 500 });
    if (!String(query).trim()) {
        throw new errors.VantError('search query must not be empty',
            { code: errors.CODES.VAF_INPUT_INVALID, retryable: false });
    }

    const ctx = {
        input: query,
        query,
        options,
        operation: 'search:query',
        timestamp: Date.now()
    };

    return await pipeline.run(ctx, operation, { mode: pipeline.PUBLIC });
}

// ==================== EVENT SYSTEM ====================
let _event = null;
function _emit(event, data) {
    if (!_event) {
        try { _event = require('./event'); } catch (e) { return; }
    }
    if (_event && _event.emit) {
        _event.emit(event, data);
    }
}

// Use brain router for path
function _getBrainPath() {
    return brain.getBrainPath();
}

function _checkRead() {
    // (r10) Routed through the shared gate.js helper. The old inline
    // probe called sandbox.canRead() (the STATIC verdict) and swallowed its
    // own refusal in `catch (e) {}` (the throw lived INSIDE the try), so
    // an explicitly configured canRead:false sandbox was never enforced.
    // gate.js consults sandbox.can(), allows the untouched stub with one
    // advisory, and enforces once configured.
    const verdict = require('./gate').checkCapability('canRead', { scope: 'search' });
    if (!verdict.allowed) {
        throw new errors.VantError('Read permission required for search operations', { code: errors.CODES.STORAGE_READ_DENIED, retryable: false });
    }
}

// Wrap file read operations (gate + direct fs)
function _readFile(filePath) {
    _checkRead();
    return fs.readFileSync(filePath, 'utf8');
}

function _exists(filePath) {
    _checkRead();
    return fs.existsSync(filePath);
}

// (_stat/_readDir removed — dead since inception, zero callers; R-6-adjacent cleanup)

const qos = new QoS();


// Lowercased doc.content, memoised per doc object. brain.loadCorpus()
// hands back the SAME cached doc objects on every query, and lowercasing the
// whole corpus per query dominated keyword scoring. The entry is reused only
// while doc.content is still the very string it was computed from; any other
// value (mutated doc, non-object) is lowercased afresh, exactly as before.
const _lowerContent = new WeakMap();
function _lowerDocContent(doc) {
    const src = doc.content || '';
    if (doc === null || typeof doc !== 'object') return src.toLowerCase();
    const hit = _lowerContent.get(doc);
    if (hit !== undefined && hit.src === src) return hit.lower;
    const lower = src.toLowerCase();
    _lowerContent.set(doc, { src, lower });
    return lower;
}

// ==================== BM25 (Keyword Search) ====================
class BM25Inner {
    constructor(k1 = 1.5, b = 0.75) {
        this.k1 = k1;
        this.b = b;
    }
    scoreOne(doc, query) {
        const text = _lowerDocContent(doc);
        const terms = query.toLowerCase().split(/\s+/);
        let s = 0;
        terms.forEach(term => {
            if (!term) return;
            // (pass 246, issue #199) TF counting MUST NOT compile the raw
            // guest term as a RegExp: an unbalanced metachar threw
            // SyntaxError out of guest search and a valid backtracking
            // shape stalled the event loop. String.split counts exactly
            // what match(g) counts (non-overlapping hits, identical
            // scores) with zero attacker-controlled regex compilation.
            const tf = text.split(term).length - 1;
            if (tf > 0) s += tf;
        });
        return s;
    }
}

// ==================== RRF (Reciprocal Rank Fusion) ====================
function _rrf(rankLists, k = 60) {
    if (!rankLists || rankLists.length === 0) return [];
    const scores = {};
    rankLists.forEach(list => {
        if (!Array.isArray(list)) return;
        list.forEach((item, i) => {
            const id = item.id || JSON.stringify(item);
            scores[id] = (scores[id] || 0) + 1 / (k + i + 1);
        });
    });
    return Object.entries(scores)
        .sort((a, b) => b[1] - a[1])
        .map(([id, score]) => ({ id, rrfScore: score }));
}

// ==================== RERANK (CORE SCORING) ====================
class RerankInner {
    /**
     * Score + sort memories by query relevance
     */
    rerank(memories, query, topK = 10) {
        if (!memories || memories.length === 0) return [];
        // (2026-12-04) `query.toLowerCase()` on a non-string was a raw TypeError
        // out of a public export (every other refusal in lib/ is a VantError).
        if (typeof query !== 'string') {
            throw new errors.VantError('rerank requires a string query',
                { code: errors.CODES.VAF_INPUT_INVALID, retryable: false });
        }
        const q = query.toLowerCase();

        const scored = memories.map(mem => {
            let score = 0;
            const content = (mem.content || '').toLowerCase();
            const title = (mem.title || '').toLowerCase();
            const tags = Array.isArray(mem.tags) ? mem.tags.join(' ') : (mem.tags || '').toLowerCase();

            if (content.includes(q) || title.includes(q)) score += 0.5;
            const words = q.split(/\s+/).filter(w => w.length > 2);
            score += words.filter(w => content.includes(w) || title.includes(w)).length / (words.length || 1) * 0.3;
            score += words.filter(w => tags.includes(w)).length * 0.2;
            if (mem.date) {
                // (2026-12-04) An unparseable date made `days` NaN, so the recency
                // term was NaN and the document's rerankScore was NaN - and sort
                // compares NaN as 0, which left that document FIRST regardless of
                // its relevance (measured: a NaN-scored 1-term hit above a 0.8
                // hit). A date we cannot read contributes nothing instead.
                const at = new Date(mem.date).getTime();
                if (Number.isFinite(at)) {
                    const days = (Date.now() - at) / (1000 * 60 * 60 * 24);
                    score += Math.max(0, 1 - days / 365) * 0.1;
                }
            }
            // Belt and braces: a score the sort cannot compare is not a score.
            return { ...mem, rerankScore: Number.isFinite(score) ? score : 0 };
        });

        return scored.sort((a, b) => b.rerankScore - a.rerankScore).slice(0, topK);
    }

    compress(memories, maxTokens) {
        if (!memories) return [];
        // (pass 194) default maxTokens now honors the rag tuning settings
        // (ragTokenLimit) instead of a hardcoded 2000; callers passing an
        // explicit token budget (bin/search.js -t) still win.
        if (maxTokens === undefined || maxTokens === null) {
            maxTokens = getSettings().ragTokenLimit;
        }
        let tokens = 0;
        const result = [];
        for (const mem of memories) {
            const est = (mem.content?.length || 0) / 4;
            if (tokens + est > maxTokens) break;
            tokens += est;
            result.push(mem);
        }
        return result;
    }

    stripFluff(text) {
        if (!text) return '';
        return text.replace(/\[\[.*?\]\(.*?\)/g, '').replace(/[*_~`]/g, '').trim();
    }

    refine(memories, query, options = {}) {
        const { topK = 10, maxTokens = 2000 } = options;
        const ranked = this.rerank(memories, query, topK);
        const compressed = this.compress(ranked, maxTokens);

        // EVENT: pipeline:executed
        _emit('pipeline:executed', { query, input: memories.length, output: compressed.length, timestamp: Date.now() });

        return {
            memories: compressed,
            stats: {
                input: memories.length,
                output: compressed.length,
                estimatedTokens: compressed.reduce((a, m) => a + (m.content?.length || 0) / 4, 0)
            }
        };
    }
}

/**
 * Hybrid search - BM25 + vector RRF
 */
class HybridInner {
    constructor() {
        this.corpus = null;
    }
    async loadCorpus() {
        if (!this.corpus) this.corpus = await brain.loadCorpus();
        return this.corpus;
    }
    async search(query, options = {}) {
        // Recursion guard: prevent infinite search loops
        const depthCheck = guard.check('search');
        if (!depthCheck.allowed) {
            throw new errors.VantError('Search recursion depth exceeded', { code: 'E_SEARCH_DEPTH', depth: depthCheck.depth, retryable: false });
        }

        // Every exit after the check releases the guard (finally). The
        // vaf refusal (empty / >500-char query), the empty-query return and
        // a corpus-load throw all used to leak one depth slot, so ten bad
        // queries left 'search' pinned at max depth and every later hybrid
        // search in the process failed "Search recursion depth exceeded".
        try {
            // Rate limit check
            try {
                await qos.check('search');
            } catch (e) {
                throw new errors.VantError('Rate limited', { code: errors.CODES.RATE_LIMIT_EXCEEDED, retryable: true });
            }

            // Validate input
            vaf.check(query, { type: 'string', maxLength: 500 });

            // Basic text search
            const { maxResults = 10 } = options;
            if (!query) return [];

            // BM25 keyword scoring
            const bm25 = new BM25Inner();
            const corpus = await this.loadCorpus();

            const scored = corpus.map(doc => ({
                ...doc,
                bm25Score: bm25.scoreOne(doc, query)
            })).filter(d => d.bm25Score > 0);

            scored.sort((a, b) => b.bm25Score - a.bm25Score);
            return scored.slice(0, maxResults);
        } finally {
            // Release recursion guard
            guard.release('search');
        }
    }
}

/**
 * HyDE (Hypothetical Document Embeddings)
 * Uses encryption for hypothetical doc embedding
 */
class HydeInner {
    constructor() {
        this.Encrypt = require('./encrypt');
    }
    async search(query) {
        if (!query) return [];

        // Generate hypothetical "perfect" answer
        const hypo = this.generateHypoDoc(query);

        // Encrypt the hypothetical doc for embedding (optional)
        const key = 'hyde-' + query.slice(0, 8);
        const stored = this.Encrypt.encrypt(hypo, key);

        return [{
            id: 'hyde',
            title: query,
            content: hypo,
            encrypted: stored,
            hyde: true
        }];
    }
    generateHypoDoc(query) {
        // Generate a hypothetical perfect answer structure
        return `Answer about ${query}: ` +
            `Key insight: ${query.split(' ').slice(0, 3).join(' ')}. ` +
            `Related: ${query}. Done.`;
    }
}

// ==================== CORE SEARCH FUNCTIONS ====================

/**
 * Get LTC (Long-Term Context) content
 */
async function getLTC() {
    // SECURITY: read via the documented dual-mode path - brain.read() checks
    // the current brain root first, then falls back to the public root.
    // brain.load() resolves stack brain dirs only and misses start.md when a
    // private brain exists but the template file lives in public.
    const item = await brain.read('start');
    if (item && item.content) return item.content;
    // start.md is optional (seeder creates it; older brains may not have it).
    // Fall back to the corpus head so queryBrain can still serve results.
    const corpus = await brain.loadCorpus();
    if (!corpus.length) return null;
    return corpus.slice(0, 3).map(d => d.content || '').join('\n\n');
}

/**
 * Fresh get LTC (bypass cache)
 */
async function freshLTC() {
    return getLTC();
}

/**
 * Query brain - main entry point (wrapped with pipeline)
 */
async function queryBrain(query, options = {}) {
    // Run through pipeline for security
    return await _pipelineRun(query, options, async () => {
        // (pass 194) results bounds: the rag.limitMax config clamps the
        // caller's limit (bin/search.js's --limit default was 5, MCP tools
        // pass up to 20; nobody may exceed the configured ceiling)
        const config = require('./config');
        const limitMax = config.ragLimitMax();
        const limit = Math.max(1, Math.min(limitMax, options.limit || options.topK || 10));
        const ltc = await getLTC();
        if (!ltc) {
            _emit('search:empty', { query, mode: options.mode || 'basic' });
            // Shape contract: keep `results` present even when empty - CLI and
            // MCP callers destructure it (see bin/search.js basic/rag modes).
            return { memories: [], results: [], context: '', total: 0, truncated: false };
        }

        const corpus = await loadCorpus();
        const q = query.toLowerCase();

        const matched = corpus.filter(doc => {
            const content = _lowerDocContent(doc);
            const title = (doc.title || '').toLowerCase();
            return content.includes(q) || title.includes(q);
        });
        const hits = matched.slice(0, limit);
        // (2026-12-04) The slice was silent: a caller given 5 of 200 matches had no
        // way to tell the difference from a corpus holding exactly 5, so a
        // truncated answer read as a complete one. Both numbers travel now; the
        // ORDER is deliberately untouched (ranking is a separate decision).
        const total = matched.length;
        const truncated = total > hits.length;

        const context = [ltc, ...hits.map(h => h.content)].join('\n\n');

        // EVENT: results:found
        _emit('results:found', { query, count: hits.length, mode: options.mode || 'basic', timestamp: Date.now() });

        // Return both for compat
        return {
            memories: hits,
            results: hits,
            context,
            total,
            truncated
        };
    });
}

/**
 * Reconstruct context from fragments.
 * (pass 194) The rehydrated context is now BOUNDED: it stops appending
 * fragments once the total would exceed rag.rehydrateMaxSize (the former
 * spec-only settings.example.ini row, now live via config). A single
 * fragment larger than the cap is still returned whole when it is the
 * ONLY content (truncating zero results would be worse); the cap applies
 * to fragment ADDITIONS beyond the first.
 */
async function hydrate(fragments) {
    if (!fragments || fragments.length === 0) return '';
    const config = require('./config');
    const maxSize = config.ragRehydrateMaxSize();
    const parts = [];
    let total = 0;
    for (const f of fragments) {
        let content = f.content || f;
        if (typeof content !== 'string') continue;
        // Hard bound: rehydrateMaxSize caps the OUTPUT, not the fill rate.
        // The first fragment is truncated to the remaining headroom too —
        // "BOUNDED" cannot have a first-fragment-sized hole. An oversized
        // first fragment still yields usable (truncated) content.
        const remaining = maxSize - total;
        if (content.length > remaining) content = content.slice(0, remaining);
        if (content.length === 0 && parts.length > 0) break;
        parts.push(content);
        total += content.length;
    }
    return parts.join('\n\n');
}

/**
 * Get search summary
 */
function getSummary() {
    return {
        name: 'Search',
        type: 'brain-search',
        version: '0.8.6',
        enabled: true,
        modes: ['basic', 'hybrid', 'hyde', 'rag'],
        currentCommit: getCurrentCommit(),
        exports: ['queryBrain', 'rerank', 'compress', 'refine', 'getLTC', 'hydrate']
    };
}

/**
 * Get current git commit
 */
function getCurrentCommit() {
    // (pass 24) anchor: .git of the INSTALL tree, not the caller's cwd.
    const gitDir = path.join(require('./anchor').getRepoRoot(), '.git');
    if (!_exists(gitDir)) return null;
    const headFile = path.join(gitDir, 'HEAD');
    if (!_exists(headFile)) return null;
    const head = _readFile(headFile, 'utf8').trim();
    if (head.startsWith('ref: ')) {
        const refFile = path.join(gitDir, head.slice(5));
        if (_exists(refFile)) return _readFile(refFile, 'utf8').trim().slice(0, 7);
    }
    return head.slice(0, 7);
}

/**
 * Get search settings.
 * (pass 194) LIVE configuration now: reads the RAG tuning keys through
 * lib/config.js (env VANT_RAG_* > brain config rag.* > defaults) instead
 * of returning literals. The previously spec-only
 * REHYDRATE_MAX_SIZE/RAG_LIMIT_MAX/COMPRESSION_THRESHOLD keys are accepted
 * as bare-name env aliases by the config getters. ragTokenLimit stays a
 * compression default honored by RerankInner.compress when a caller passes
 * no explicit maxTokens.
 */
function getSettings() {
    const config = require('./config');
    return {
        compressionThreshold: config.ragCompressionThreshold(),
        rehydrateMaxSize: config.ragRehydrateMaxSize(),
        ragLimitMax: config.ragLimitMax(),
        ragTokenLimit: 3000
    };
}

/**
 * Load brain files as searchable corpus
 * Uses brain router for dual brain loading
 */
function loadCorpus() {
    // Use brain router - returns dual corpus
    return brain.loadCorpus();
}

/**
 * MULTIBRAIN: Load corpus from ALL brains in stack
 * Uses brain router for full stack loading
 * @param {Object} options - Options: stack (bool) - if true, load from all stack brains
 */
async function loadCorpusEx(options = {}) {
    if (options.stack) {
        // Load from all brains in stack
        return brain.loadStackCorpus();
    }
    // Default: use existing brain.loadCorpus (current + public)
    return brain.loadCorpus();
}

/**
 * Semantic search using embeddings
 * NEW: Uses embed.js for semantic similarity
 * @param {string} query - Search query
 * @param {Object} options - Options: limit, stack (bool) - if true, search all stack brains
 */
async function semanticSearch(query, options = {}) {
    // Run through pipeline for security
    return await _pipelineRun(query, options, async () => {
        // (pass 194) same rag.limitMax clamp as queryBrain
        const config = require('./config');
        const limitMax = config.ragLimitMax();
        const limit = Math.max(1, Math.min(limitMax, options.limit || options.topK || 10));
        const embedMod = require('./embed');

        // (P4, prd-web.md 4 #18) withProjection: the pod also returns a REAL
        // embedding-space 2D projection for the dashboard's semantic map —
        // built from the SAME vectors the scoring just computed (each hit's
        // retained doc vector + the query vector as the map's anchor
        // point). Payload is bounded by `limit` (rag.limitMax), never by
        // the corpus size.
        const withProjection = !!options.withProjection;
        const seed = Number.isInteger(options.projectionSeed) ? options.projectionSeed : 9;

        // Get query embedding
        const queryVec = await embedMod.generate(query);

        // MULTIBRAIN: Load corpus from all brains if stack option is true
        let corpus;
        if (options.stack) {
            corpus = await brain.loadStackCorpus();
        } else {
            corpus = await brain.loadCorpus();
        }

        // KEY-HONEST on an empty corpus: the same four keys a populated call
        // answers, with an honest null projection - a consumer must be able to
        // tell "no corpus" from "shape drift" (the sweep's empty scratch
        // brains caught this shape gap).
        if (!corpus || corpus.length === 0) return { results: [], memories: [], context: '', projection: null };

        // Score each document by semantic similarity; withProjection retains
        // each scored entry's REAL vector (identity-keyed, so the limit-
        // sliced hits join their vectors WITHOUT re-embedding).
        // (P4 repair) Corpus docs get a DOCUMENTED embed window cap: a >100k
        // brain file (CHANGELOG-class docs) fed VERBATIM through the input
        // pipeline made every semantic call answer the pipeline's typed
        // length block - the scorer is the data feeder, so it caps at the
        // seam instead of pushing unbounded corpus text through generate.
        // Scoring runs over the first RAG_SEMANTIC_EMBED_CAP chars per doc.
        const RAG_SEMANTIC_EMBED_CAP = 20000;
        const scored = [];
        const vecByEntry = new Map();
        for (const doc of corpus) {
            const docText = String(doc.content || doc.title || '');
            // (P4 RAG seam) blobContent: owner-owned doc content rides the
            // length gate ONLY (vaf.js); the query embed below stays FULLY
            // scan-gated - it IS caller input.
            const docVec = await embedMod.generate(
                docText.length > RAG_SEMANTIC_EMBED_CAP ? docText.slice(0, RAG_SEMANTIC_EMBED_CAP) : docText,
                { blobContent: true }
            );
            const score = embedMod.cosineSimilarity(queryVec, docVec);
            const entry = { ...doc, score };
            if (withProjection) vecByEntry.set(entry, docVec);
            scored.push(entry);
        }

        // Sort and limit
        scored.sort((a, b) => b.score - a.score);
        const hits = scored.slice(0, limit);

        const context = hits.map(h => h.content || h.title || '').join('\n\n');

        if (!withProjection || hits.length === 0) {
            return { results: hits, memories: hits, context, projection: null };
        }

        let projection = null;
            try {
                const hitVecs = hits.map(h => vecByEntry.get(h));
                // (ci fix, pass 243d) typed error, not a raw throw: the
                // raw-throw regression gate (tests/backbone-wiring.test.js)
                // holds lib/ to VantError-only — and the catch below
                // already degrades this to an honest null projection + an
                // audible event, so typing changes nothing downstream.
                if (hitVecs.some(v => !v)) throw new errors.VantError('retained vector missing for a sliced hit', { code: errors.CODES.UNKNOWN });
                const proj = embedMod.project2d([queryVec, ...hitVecs], seed);
            let providerName = null;
            try { const pi = embedMod.getProviderInfo(); providerName = pi && typeof pi.name === 'string' ? pi.name : null; } catch (e) { /* provider label optional */ }
            projection = {
                dims: proj.dims,
                seed,
                // CONSUMPTION CONTRACT: point 0 is the QUERY anchor;
                // points[i + 1] pairs BY INDEX with results[i].
                points: proj.points,
                anchorPointIndex: 0,
                hitPointOffset: 1,
                provider: providerName,
                embeddedDim: Array.isArray(queryVec) ? queryVec.length : null
            };
        } catch (e) {
            // a projection failure must never kill the SEARCH: honest null
            // (the map falls back to its rank view) + an audible event
            try { _emit('search:projection:failed', { query: String(query).slice(0, 80), reason: e.message }); } catch (e2) { /* bus gone */ }
            projection = null;
        }

        return {
            results: hits,
            memories: hits,
            context,
            projection
        };
    });
}

// ==================== EXPORTS ====================
module.exports = {
    Search: class {
        constructor() {
            this._startTime = Date.now();
            this.Hybrid = HybridInner;
            this.Hyde = HydeInner;
            this.Rerank = RerankInner;
        }
        getLayerStatus() {
            return { name: 'Search', type: 'search', version: require('./version'), enabled: true };
        }
        isOperationAllowed() {
            return { allowed: true, layer: 'Search' };
        }
        getStatus() {
            return { enabled: true };
        }
    },

    Rerank: RerankInner,
    Hybrid: HybridInner,
    Hyde: HydeInner,
    BM25: BM25Inner,  // (pass 246) exported for the issue-#199 regression suite

    queryBrain,
    semantic: semanticSearch,  // NEW: embedding-powered search
    query: queryBrain,
    // (round-21) `search:` and `indexDocument:` were each listed TWICE in this
    // object literal; a later key silently wins in JS, so the earlier pair was
    // dead code - the same class as the duplicate `brain_load` registration
    // round 20 removed. One key, one definition. The deleted pair was
    // byte-identical to the surviving one, so no behaviour changed; `query`
    // stays as the second alias for the same function.
    search: queryBrain,
    indexDocument: (doc) => ({ indexed: doc }),  // alias for MCP compat
    getLTC,
    freshLTC,
    getSettings,
    loadCorpus,
    loadCorpusEx,  // MULTIBRAIN: Load corpus from all stack brains
    loadStackCorpus: brain.loadStackCorpus,  // Direct access to stack corpus
    hydrate,
    rerank: (m, q, k) => new RerankInner().rerank(m, q, k),
    compress: (m, k) => new RerankInner().compress(m, k),
    refine: (m, q, o) => new RerankInner().refine(m, q, o),
    stripFluff: (t) => new RerankInner().stripFluff(t),
    hybrid: async (query, options = {}) => {
        // Run through pipeline
        return await _pipelineRun(query, options, async () => {
            const results = await new HybridInner().search(query, options);
            // (2026-12-04) Shape parity: queryBrain answers { memories, results,
            // context } and this answered { fused, reranked } only, so an MCP
            // client listing `results` from every search tool got undefined from
            // vant_search_hybrid. The named key stays for the CLI.
            return {
                results,
                memories: results,
                context: results.map(r => r.content || r.title || '').join('\n\n'),
                fused: results,
                reranked: results
            };
        });
    },

    hyde: async (query, options = {}) => {
        // Run through pipeline
        return await _pipelineRun(query, options, async () => {
            const results = await new HydeInner().search(query, options);
            // Same parity note as hybrid: vant_search_hyde answered { hyde }
            // alone while its siblings answered `results`.
            return {
                results,
                memories: results,
                context: results.map(r => r.content || r.title || '').join('\n\n'),
                hyde: results
            };
        });
    },

    multiQuery: (query) => [query, query + " best practices", query + " tutorial"],
    getIndex: () => ({ enabled: true }),
    getSummary,
    getCurrentCommit,
    getStats: async () => {
        // Use brain.loadStackCorpus() directly to get accurate count
        const brain = require('./brain');
        const corpus = await brain.loadStackCorpus();
        return {
            corpus: corpus.length,
            files: corpus.length,
            mode: 'bm25'
        };
    },
    getLayerStatus: () => ({ name: 'Search', type: 'search', version: require('./version'), enabled: true }),
    isOperationAllowed: () => ({ allowed: true, layer: 'Search' }),
    getStatus: () => ({ enabled: true }),

    // ==================== MULTIBRAIN STACK SUPPORT ====================

    /**
     * Get search stats from all brains in the stack
     * @returns {Object} Combined stats
     */
    getStackSearchStats() {
        const stack = brain.getStack();
        const results = {
            source: 'stack',
            brains: stack,
            byBrain: {}
        };

        for (const brainName of stack) {
            let pushed = false;
            try {
                pushed = _pushStackBrain(brainName);
                // (2026-12-04) This read `new HybridInner().corpus`, which is null
                // until search() has loaded it - so EVERY brain reported
                // `corpus: 0` however much it held, and the error path for a
                // brain in models/public said "Brain not found" (pushBrain
                // defaults to the private root). A stats surface that answers 0
                // for a full corpus is a lie, not a default.
                const docs = brain.loadCorpus({ sync: true });
                if (!Array.isArray(docs)) {
                    results.byBrain[brainName] = { corpus: null, files: null, error: 'corpus unavailable' };
                } else {
                    results.byBrain[brainName] = {
                        corpus: docs.length,
                        files: docs.length
                    };
                }
            } catch (e) {
                results.byBrain[brainName] = { corpus: null, files: null, error: e.message };
            } finally {
                if (pushed) brain.removeBrain();
            }
        }

        return results;
    },

    /**
     * Search across all brains in the stack
     * @param {string} query - Search query
     * @returns {Array} Combined results
     */
    async stackSearch(query) {
        const stack = brain.getStack();
        const results = [];

        for (const brainName of stack) {
            let pushed = false;
            try {
                pushed = _pushStackBrain(brainName);
                // (2026-12-04) `Array.isArray(hits)` was never true: queryBrain
                // answers { memories, results, context }, so this loop pushed
                // nothing and stackSearch answered [] for every query - a search
                // over the whole stack that silently searched nothing.
                const answer = await queryBrain(query);
                const hits = Array.isArray(answer)
                    ? answer
                    : (answer && Array.isArray(answer.results) ? answer.results : []);
                hits.forEach(h => results.push({ ...h, brain: brainName }));
            } catch (e) {
                // A brain that cannot be searched contributes nothing; the
                // sibling entry points report why (see getStackSearchStats).
            } finally {
                if (pushed) brain.removeBrain();
            }
        }

        return results;
    },

    /**
     * Load brain files as searchable corpus
     */
    async loadCorpus() {
        if (!this.corpus) this.corpus = await brain.loadCorpus();
        return this.corpus;
    }
};
