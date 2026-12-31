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
const searchTrust = require('./search-trust');  // provenance grades (vant#624)

// Import unified pipeline
const pipeline = require('./pipeline');

// ==================== SHARED BOUNDS (round 39) ====================

/**
 * Bound an assembled context string, reporting when it was cut.
 * The caller (queryBrain / semanticSearch) joins arbitrary corpus text; a
 * silent slice made a shortened answer read as a complete one (round 33's
 * class, applied to search's own answers).
 */
function _boundedContext(parts, maxSize) {
    const full = parts.filter(p => typeof p === 'string').join('\n\n');
    if (!Number.isFinite(maxSize) || maxSize <= 0 || full.length <= maxSize) {
        return { context: full, truncated: false, bytes: Buffer.byteLength(full) };
    }
    return { context: full.slice(0, maxSize), truncated: true, bytes: Buffer.byteLength(full) };
}

/**
 * A bounded per-process embedding cache. Semantic search used to re-embed the
 * whole corpus on EVERY query (measured: 51 embeds for 50 docs, twice for two
 * identical queries) - with a real provider that is one API call per document
 * per search. Keyed by content hash (the vector depends only on the text), a
 * simple LRU with a hard cap so a huge corpus cannot grow without bound.
 */
const _EMBED_CACHE_MAX = 500;
const _embedCache = new Map();
function _embedCacheKey(text) {
    return require('crypto').createHash('sha256').update(String(text), 'utf8').digest('hex');
}
async function _embedCached(embedMod, text, opts) {
    const key = _embedCacheKey(text);
    if (_embedCache.has(key)) {
        const hit = _embedCache.get(key);
        _embedCache.delete(key); // refresh LRU order
        _embedCache.set(key, hit);
        return hit;
    }
    const vec = await embedMod.generate(text, opts);
    if (Array.isArray(vec) && vec.length > 0) {
        _embedCache.set(key, vec);
        while (_embedCache.size > _EMBED_CACHE_MAX) {
            _embedCache.delete(_embedCache.keys().next().value);
        }
    }
    return vec;
}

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
// (_pushStackBrain removed in round 41: it was the hollow-stack shape itself —
// pushBrain is a no-op for a name already on the stack, so a caller looping the
// stack never switched anything. getStackSearchStats switches with
// brain.withActiveBrain and stackSearch reads brain.loadStackCorpus instead.)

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
    const gate = require('./gate');
    const verdict = gate.checkCapability('canRead', { scope: 'search' });
    if (!verdict.allowed) {
        throw new errors.VantError('Read permission required for search operations' + gate.refusalDetail(verdict), { code: errors.CODES.STORAGE_READ_DENIED, retryable: false });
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

// ==================== TRUST WEIGHTING (vant#624) ====================
// Every hit leaves this module carrying {source, trust, tainted, provenance},
// and every assembled context labels each block. The grade comes from the
// doc's recorded provenance only (see lib/search-trust.js); an unknown origin
// degrades to QUOTED EVIDENCE, never to trusted.
//
// IN PLACE, and the same array back: two house pins hold hit identity
// (`hyde.results === hyde.hyde`, `hybrid.results === hybrid.fused`, and the
// corpus-lowercasing memo suite finds its mutated doc in the results by
// reference). The grade is idempotent, so grading a cached doc again cannot
// disagree with itself.
function _annotateHits(hits) {
    if (!Array.isArray(hits)) return [];
    for (const h of hits) {
        if (h && typeof h === 'object') searchTrust.annotate(h, { inPlace: true });
    }
    return hits;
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
// (vant#712) WIRED. `search.hybrid` passes [bm25Rank, laneRank] whenever a
// non-local vector mode answers, and names the fusion in its payload. The
// tie-break is the id, so the same two rankings always fuse to the same order
// - rank order is data here, not the order two writers happened to append.
function _rrf(rankLists, k = 60) {
    if (!rankLists || rankLists.length === 0) return [];
    const scores = {};
    rankLists.forEach(list => {
        if (!Array.isArray(list)) return;
        list.forEach((item, i) => {
            const id = item && (item.id !== undefined ? item.id : JSON.stringify(item));
            if (id === undefined || id === null || id === '') return;
            scores[id] = (scores[id] || 0) + 1 / (k + i + 1);
        });
    });
    return Object.entries(scores)
        .sort((a, b) => (b[1] - a[1]) || (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
        .map(([id, score]) => ({ id, rrfScore: score }));
}

// ==================== VECTOR LANE (git and vector are equal) ====================

/**
 * The ONE join rule between a brain corpus document and a lane chunk.
 *
 * A corpus doc is `{ id: 'geometry/coordinates' }` (brain-relative name, no
 * extension). An adapter chunk is `'<file>#<nnn>'`: lib/adapters/git-vector.js
 * keys `<file>#<nnn>`, and the mycelium adapter keys `<relative-path>#<n>`. The
 * caller indexes with the corpus id as `file`, so both sides meet here.
 * A chunk from a path-shaped id (`models/public/vant/x.md#0`) also lands on
 * `x`, so an index built from a directory joins the same way.
 */
function corpusKey(value) {
    let key = String(value === undefined || value === null ? '' : value).split('#')[0];
    key = key.replace(/\\/g, '/');
    key = key.replace(/^.*\/models\/(?:public|private)\/[^/]+\//, '');
    key = key.replace(/^\.?\//, '');
    key = key.replace(/\.(md|mdx|txt)$/i, '');
    return key;
}

function _laneFailure(error) {
    return {
        ok: false,
        error: (error && error.message) || String(error),
        code: (error && error.code) || null
    };
}

/**
 * Ask the resolved lane for its ranking, or answer null for `local`.
 *
 * The lane is built per query and closed after it: a `git pull` between two
 * queries must be visible, and a sidecar flush must not be the thing that
 * makes the next query correct. A lane that cannot answer does NOT fail the
 * search - it answers `{ ok: false, error }` and BM25 still ranks - but the
 * caller must say so in the payload ("degraded"), never call it hybrid.
 */
async function _laneHits(query, options) {
    const modes = require('./vector-modes');
    const resolved = modes.resolve();
    if (resolved.mode === 'local') return null;
    const config = require('./config');
    const embedMod = require('./embed');
    let lane = null;
    try {
        lane = modes.create({
            path: options.vectorPath || config.vectorPath(),
            url: options.vectorUrl || config.vectorUrl(),
            token: options.vectorToken,
            write: false,
            embed: (text) => embedMod.generate(text)
        });
        const health = await lane.connector.connect();
        if (!health || health.connected === false) {
            return {
                mode: resolved.mode,
                source: resolved.source,
                ok: false,
                error: (health && health.error) || 'the lane did not connect',
                code: (health && health.code) || null,
                hits: []
            };
        }
        const topK = Math.max(10, Number(options.vectorTopK) || 0);
        const hits = await lane.connector.searchAsync(query, { topK });
        return {
            mode: resolved.mode,
            source: resolved.source,
            ok: true,
            hits: Array.isArray(hits) ? hits : []
        };
    } catch (error) {
        return { mode: resolved.mode, source: resolved.source, ..._laneFailure(error), hits: [] };
    } finally {
        if (lane && lane.connector) {
            try { await lane.connector.close(); } catch (e) { /* a close that fails cannot un-answer a search */ }
        }
    }
}

/**
 * Fuse the BM25 ranking with the lane ranking, one row per document.
 *
 * A document's best-scoring chunk represents it on the lane side (a doc split
 * into ten chunks must not fill the top ten by itself). A lane hit with no
 * corpus document is still returned - the lane may index files this brain does
 * not hold - and is labelled `matched: 'vector'`.
 */
function _fuseWithLane(corpus, bm25Ranked, lane) {
    const docs = new Map();
    for (const doc of corpus) {
        const key = corpusKey(doc.id !== undefined ? doc.id : doc.title);
        if (key && !docs.has(key)) docs.set(key, doc);
    }
    const hitByKey = new Map();
    for (const hit of lane.hits) {
        const key = corpusKey(hit && hit.id);
        if (!key) continue;
        const seen = hitByKey.get(key);
        if (!seen || Number(hit.score) > Number(seen.score)) hitByKey.set(key, hit);
    }
    const bm25List = bm25Ranked
        .map(doc => ({ id: corpusKey(doc.id !== undefined ? doc.id : doc.title) }))
        .filter(row => row.id && docs.has(row.id));
    const vectorList = [...hitByKey.keys()].map(id => ({ id }));
    const fused = _rrf([bm25List, vectorList]);

    const rows = [];
    const joined = new Set();
    for (const entry of fused) {
        const doc = docs.get(entry.id);
        const hit = hitByKey.get(entry.id);
        if (doc) {
            joined.add(entry.id);
            rows.push({
                ...doc,
                score: entry.rrfScore,
                rrfScore: entry.rrfScore,
                vectorScore: hit ? hit.score : null,
                matched: hit ? 'both' : 'bm25'
            });
        } else if (hit) {
            rows.push({
                id: hit.id,
                title: (hit.metadata && hit.metadata.title) || hit.id,
                content: hit.text || '',
                metadata: hit.metadata || {},
                score: entry.rrfScore,
                rrfScore: entry.rrfScore,
                vectorScore: hit.score,
                matched: 'vector',
                source: 'vector'
            });
        }
    }
    return { rows, joined: joined.size };
}

/**
 * A document row is an OBJECT. A caller may hand a plain string instead (a
 * dashboard textarea sends one document per line, a CLI reads a file, a model
 * answers in prose), and two things then go wrong silently:
 *   - `{ ...mem }` spreads the string into numeric-key characters, so the row
 *     comes back as `{0:'h',1:'e',...}` with a zero score; and
 *   - `searchTrust.annotate()` answers `{}` for a non-object, so the row comes
 *     back as a valid-looking EMPTY document - the text is gone.
 * The MCP door normalizes its own `docs` argument (round 184), but this module's
 * exports are public (`rerank`/`compress`/`refine` are on the exports list), so
 * the layer below the door needs the same rule. Normalize at the one place
 * every caller passes through; an object row is returned untouched (compress's
 * row identity is part of its contract).
 */
function normalizeDocRow(doc) {
    if (typeof doc === 'string') return { content: doc };
    if (doc && typeof doc === 'object' && !Array.isArray(doc)) return doc;
    if (doc === undefined || doc === null) return { content: '' };
    return { content: String(doc) };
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

        const scored = memories.map((raw) => {
            const mem = normalizeDocRow(raw);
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
            // (vant#624) Every reranked row carries a provenance grade. This
            // export is callable directly with raw memories, so grading only
            // the corpus path would leave a second unlabelled answer path.
            return searchTrust.annotate({ ...mem, rerankScore: Number.isFinite(score) ? score : 0 });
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
        const budget = Number.isFinite(Number(maxTokens)) ? Math.max(0, Number(maxTokens)) : 0;
        let tokens = 0;
        const result = [];
        let dropped = 0;
        for (const input of memories) {
            // A string row would be answered `{}` by annotate() (the text would
            // vanish), so every row is normalized before grading.
            const raw = normalizeDocRow(input);
            // (vant#624) A row that arrived ungraded is graded here (a copy;
            // the corpus cache is never mutated). A row already graded keeps
            // its identity, so compress() is not a second grading authority.
            const mem = raw.trust === undefined ? searchTrust.annotate(raw) : raw;
            const content = typeof mem.content === 'string' ? mem.content : '';
            const est = content.length / 4;
            if (tokens + est <= budget) {
                tokens += est;
                result.push(mem);
                continue;
            }
            // (round 39) `break` here meant ONE oversized top hit answered NO
            // RESULTS - and the smaller hits behind it were dropped too, so a
            // query that matched answered "nothing found" (measured:
            // compress([20000 chars, 'small'], 2000) -> []). Truncate the hit
            // to the remaining budget instead (hydrate()'s rule) and keep rank
            // order; anything that still cannot fit is COUNTED, never silent.
            const remainingChars = Math.floor(Math.max(0, budget - tokens) * 4);
            if (remainingChars > 0) {
                const kept = content.slice(0, remainingChars);
                result.push({
                    ...mem,
                    content: kept,
                    truncated: true,
                    originalBytes: Buffer.byteLength(content),
                    keptChars: kept.length
                });
                tokens = budget;
            } else {
                dropped++;
            }
        }
        // Array properties travel with the return value so `refine()`'s stats
        // and the CLI can tell a cut answer from a short one.
        result.dropped = dropped;
        result.truncated = dropped > 0 || result.some(m => m && m.truncated === true);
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
 * BM25 keyword ranking.
 *
 * (round 39) HONESTY: this class scores with BM25 only - `search.hybrid` fuses
 * its ranking with the resolved vector lane (vant#712), and this class never
 * claims the lane itself. On `local` the export still says `mode: 'bm25'`,
 * `fusion: 'none'`, because a label change is not a feature.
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
 * Split a query into lowercase terms for keyword matching.
 * (round 51) A query is a set of terms, not a phrase: the old filter required
 * the WHOLE lowercased query to appear contiguously, so `version roothash`
 * answered 0 against a document holding both words while `version` answered
 * its hits. Keyword mode filters per term; ordering stays corpus order.
 */
function _queryTerms(query) {
    return String(query).toLowerCase().split(/\s+/).filter(Boolean);
}

/** True when the document matches ANY query term (title or content). */
function _matchesAnyTerm(contentLower, titleLower, terms) {
    for (const term of terms) {
        if (contentLower.includes(term) || titleLower.includes(term)) return true;
    }
    return false;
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
        // (round 51) The empty-corpus branch reads the CORPUS, not the LTC.
        // getLTC answers null when there is nothing to search, but it also
        // answers '' when the corpus exists and its first documents have no
        // body text - and `if (!ltc)` treated both as "nothing to search",
        // answering an empty result set for a brain that DID have a match
        // (measured: corpus 1, results 0). LTC is optional context.
        const corpus = await loadCorpus();
        if (!corpus || corpus.length === 0) {
            _emit('search:empty', { query, mode: options.mode || 'basic' });
            // Shape contract: keep `results` present even when empty - CLI and
            // MCP callers destructure it (see bin/search.js basic/rag modes).
            // `reason`/`code`/`corpus` say WHY it is empty: an unseeded brain is
            // not the same answer as a search that found nothing.
            return {
                memories: [], results: [], context: '', total: 0, truncated: false,
                corpus: 0, reason: 'no_corpus', code: 'E_SEARCH_NO_CORPUS'
            };
        }
        const ltc = (await getLTC()) || '';
        const terms = _queryTerms(query);

        const matched = corpus.filter(doc => {
            const content = _lowerDocContent(doc);
            const title = (doc.title || '').toLowerCase();
            return _matchesAnyTerm(content, title, terms);
        });
        const hits = _annotateHits(matched.slice(0, limit));
        // (2026-12-04) The slice was silent: a caller given 5 of 200 matches had no
        // way to tell the difference from a corpus holding exactly 5, so a
        // truncated answer read as a complete one. Both numbers travel now; the
        // ORDER is deliberately untouched (ranking is a separate decision).
        const total = matched.length;
        const truncated = total > hits.length;

        // (round 39) BOUNDED, and honest about it: this join was unbounded
        // (measured 200 083 chars for 10 x 20 000-char hits) with no flag, so
        // an agent could not tell a shortened context from a complete one.
        // The LTC is a generated summary, not a hit, so it is not labelled;
        // every hit block carries its own provenance header.
        const bounded = _boundedContext(
            [ltc, ...searchTrust.blocks(hits)],
            config.ragRehydrateMaxSize()
        );
        const context = bounded.context;

        // EVENT: results:found
        _emit('results:found', { query, count: hits.length, mode: options.mode || 'basic', timestamp: Date.now() });

        // Return both for compat
        return {
            memories: hits,
            results: hits,
            context,
            contextTruncated: bounded.truncated,
            contextBytes: bounded.bytes,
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
 *
 * (vant#624) EVERY fragment is labelled, because this is the assembler: a
 * context that joins a quoted web page beside an operator lesson with no
 * header turns both into the agent's own voice. An object fragment is graded
 * from its recorded provenance; a bare string recorded none, so it is QUOTED
 * EVIDENCE - never unlabelled authority. The label is part of the bounded
 * budget, so a labelled answer cannot be longer than the old cap.
 */
async function hydrate(fragments) {
    if (!fragments || fragments.length === 0) return '';
    const config = require('./config');
    const maxSize = config.ragRehydrateMaxSize();
    const parts = [];
    let total = 0;
    for (const f of fragments) {
        const isObject = f !== null && typeof f === 'object';
        let content = isObject
            ? (typeof f.content === 'string' ? f.content : (typeof f.title === 'string' ? f.title : ''))
            : f;
        if (typeof content !== 'string') continue;
        // (vant#624) The label is part of the answer: a fragment with no
        // recorded origin must read as quoted evidence.
        const label = searchTrust.labelLine(isObject ? f : {}) + '\n';
        // Hard bound: rehydrateMaxSize caps the OUTPUT, not the fill rate.
        // The first fragment is truncated to the remaining headroom too —
        // "BOUNDED" cannot have a first-fragment-sized hole. An oversized
        // first fragment still yields usable (truncated, labelled) content.
        const remaining = maxSize - total - label.length;
        if (content.length > remaining) content = content.slice(0, Math.max(0, remaining));
        if (content.length === 0 && parts.length > 0) break;
        parts.push(label + content);
        total += label.length + content.length;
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

        // Get query embedding (cached: an identical query reuses its vector).
        // (round 39) A provider failure here used to escape as a raw Error with
        // code undefined; the query is caller input, so it earns a typed
        // refusal that says what could not be embedded.
        let queryVec;
        try {
            queryVec = await _embedCached(embedMod, query);
        } catch (e) {
            throw new errors.VantError(
                'semantic search could not embed the query: ' + ((e && e.message) || e),
                { code: errors.CODES.UNKNOWN, retryable: true });
        }
        if (!Array.isArray(queryVec) || queryVec.length === 0) {
            throw new errors.VantError('semantic search could not embed the query',
                { code: errors.CODES.UNKNOWN, retryable: true });
        }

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
        // (round 54) The comment below always said a consumer must be able to
        // tell "no corpus" from "shape drift", but the shape itself carried
        // no reason/corpus/total - so an unseeded brain was byte-identical to a
        // genuine zero-hit search. Say it.
        if (!corpus || corpus.length === 0) {
            return {
                results: [], memories: [], context: '', projection: null,
                total: 0, truncated: false, embedFailures: 0,
                corpus: 0, reason: 'no_corpus', code: 'E_SEARCH_NO_CORPUS'
            };
        }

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
        let embedFailures = 0;
        for (const doc of corpus) {
            const docText = String(doc.content || doc.title || '');
            // (P4 RAG seam) blobContent: owner-owned doc content rides the
            // length gate ONLY (vaf.js); the query embed below stays FULLY
            // scan-gated - it IS caller input.
            // (round 39) ONE bad document used to reject the WHOLE query with
            // a raw provider Error (`code: undefined`) - a transient embed
            // failure lost every other result. A document that cannot be
            // embedded is skipped and COUNTED; the query only fails typed when
            // NOTHING could be embedded.
            let docVec;
            try {
                docVec = await _embedCached(
                    embedMod,
                    docText.length > RAG_SEMANTIC_EMBED_CAP ? docText.slice(0, RAG_SEMANTIC_EMBED_CAP) : docText,
                    { blobContent: true }
                );
            } catch (e) {
                embedFailures++;
                continue;
            }
            if (!Array.isArray(docVec) || docVec.length === 0) {
                embedFailures++;
                continue;
            }
            const score = embedMod.cosineSimilarity(queryVec, docVec);
            // (vant#624) Graded at creation: the retained vector joins by
            // identity after the limit slice (vecByEntry keys this object).
            const entry = searchTrust.annotate({ ...doc, score });
            if (withProjection) vecByEntry.set(entry, docVec);
            scored.push(entry);
        }

        if (scored.length === 0) {
            throw new errors.VantError(
                'semantic search could not embed any document' +
                (embedFailures ? ' (' + embedFailures + ' document(s) failed)' : ''),
                { code: errors.CODES.UNKNOWN, retryable: true });
        }

        // Sort and limit
        scored.sort((a, b) => b.score - a.score);
        const hits = scored.slice(0, limit);
        const semanticBounded = _boundedContext(
            searchTrust.blocks(hits),
            config.ragRehydrateMaxSize()
        );
        const context = semanticBounded.context;
        const semanticMeta = {
            total: scored.length,
            truncated: scored.length > hits.length,
            // (round 54) parity with queryBrain: the served corpus size travels
            // with every answer, so "0 hits from 0 docs" and "0 hits from 200
            // docs" are distinguishable.
            corpus: corpus.length,
            embedFailures,
            contextTruncated: semanticBounded.truncated,
            contextBytes: semanticBounded.bytes
        };

        if (!withProjection || hits.length === 0) {
            return Object.assign({ results: hits, memories: hits, context, projection: null }, semanticMeta);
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

        return Object.assign({
            results: hits,
            memories: hits,
            context,
            projection
        }, semanticMeta);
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
    // (vant#624) An index write from an untrusted surface is QUARANTINED with a
    // typed verdict instead of entering the live index - the write that would
    // poison retrieval has to be audible. Anything above `tainted` (including
    // `unknown`, where nothing was recorded) indexes as before, and the return
    // shape stays the documented `{indexed: doc}` so a caller that never heard
    // of trust keeps working; the grade is read at query time.
    indexDocument: (doc) => {
        const verdict = searchTrust.indexVerdict(doc);
        if (!verdict.indexed) {
            try {
                _emit('search:index-quarantined', {
                    code: verdict.code, trust: verdict.trust, source: verdict.source
                });
            } catch (e) { /* bus gone: the verdict is the answer */ }
            return verdict;
        }
        return { indexed: doc };
    },  // alias for MCP compat
    getLTC,
    freshLTC,
    getSettings,
    loadCorpus,
    loadCorpusEx,  // MULTIBRAIN: Load corpus from all stack brains
    loadStackCorpus: brain.loadStackCorpus,  // Direct access to stack corpus
    hydrate,
    trust: searchTrust,  // provenance grades (vant#624)
    rerank: (m, q, k) => new RerankInner().rerank(m, q, k),
    compress: (m, k) => new RerankInner().compress(m, k),
    refine: (m, q, o) => new RerankInner().refine(m, q, o),
    stripFluff: (t) => new RerankInner().stripFluff(t),
    hybrid: async (query, options = {}) => {
        // Run through pipeline
        return await _pipelineRun(query, options, async () => {
            // (round 54) An empty corpus answered the same wrapper as a genuine
            // zero-hit search (total:0, no reason, no corpus). One instance, so
            // the corpus is loaded once (HybridInner caches it).
            const inner = new HybridInner();
            const corpus = await inner.loadCorpus();
            const corpusSize = Array.isArray(corpus) ? corpus.length : 0;
            const maxResults = Math.max(
                1,
                Number(options.maxResults || options.topK || options.limit) || 10
            );

            // (vant#712) `git` and `vector` are equal modes, so retrieval asks
            // the resolved lane for its ranking. `local` answers null here and
            // nothing about the historical path changes.
            const lane = await _laneHits(query, options);
            let results;
            let mode = 'bm25';
            let fusionLabel = 'none';
            let joined = 0;
            if (lane && lane.ok && lane.hits.length > 0 && corpusSize > 0) {
                // A wider keyword pool, so fusion sees a real ranking and not
                // just the rows that would have survived anyway.
                const keyword = await inner.search(query, {
                    ...options,
                    maxResults: Math.max(maxResults, 50)
                });
                const fused = _fuseWithLane(corpus, keyword, lane);
                results = fused.rows.slice(0, maxResults);
                joined = fused.joined;
                mode = 'hybrid';
                fusionLabel = 'rrf';
            } else {
                results = await inner.search(query, { ...options, maxResults });
            }

            results = _annotateHits(results);
            const bounded = _boundedContext(
                searchTrust.blocks(results),
                require('./config').ragRehydrateMaxSize()
            );
            return {
                results,
                memories: results,
                context: bounded.context,
                contextTruncated: bounded.truncated,
                // The labels describe what RAN: 'hybrid'/'rrf' only when a lane
                // ranking was fused, 'bm25'/'none' otherwise. `fused`/`reranked`
                // stay for CLI compat only.
                mode,
                fusion: fusionLabel,
                vector: lane
                    ? {
                        mode: lane.mode,
                        source: lane.source,
                        ok: lane.ok,
                        hits: lane.hits.length,
                        joined,
                        degraded: !lane.ok,
                        ...(lane.error ? { error: lane.error } : {}),
                        ...(lane.code ? { code: lane.code } : {})
                    }
                    : null,
                fused: results,
                reranked: results,
                total: results.length,
                truncated: false,
                corpus: corpusSize,
                ...(corpusSize === 0 ? { reason: 'no_corpus', code: 'E_SEARCH_NO_CORPUS' } : {})
            };
        });
    },

    hyde: async (query, options = {}) => {
        // Run through pipeline
        return await _pipelineRun(query, options, async () => {
            let results = await new HydeInner().search(query, options);
            // Same parity note as hybrid: vant_search_hyde answered { hyde }
            // alone while its siblings answered `results`.
            // (round 54) ...and it answered a FABRICATED document with no label
            // saying so, plus no corpus/reason: `generated` now counts the rows
            // this mode synthesised (they are not brain memories), and an empty
            // corpus is named instead of looking like a real hit.
            const corpus = await brain.loadCorpus();
            const corpusSize = Array.isArray(corpus) ? corpus.length : 0;
            const generatedCount = results.filter(r => r && r.hyde).length;
            // (vant#624) A synthesised row is labelled GENERATED and can never
            // authorise an action; it is not a memory and says so in context.
            // Same array, same reference: `results === hyde` is a house pin.
            results = _annotateHits(results);
            return {
                results,
                memories: results,
                context: searchTrust.blocks(results).join('\n\n'),
                hyde: results,
                mode: 'hyde',
                // `total` counts CORPUS hits (hyde synthesises its rows, so a
                // generated row is never a hit); `generated` names the rest.
                total: results.length - generatedCount,
                truncated: false,
                corpus: corpusSize,
                generated: generatedCount,
                ...(corpusSize === 0 ? { reason: 'no_corpus', code: 'E_SEARCH_NO_CORPUS' } : {})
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
            try {
                // (round 39) `_pushStackBrain` was the hollow-stack shape: push
                // is a NO-OP for a name already on the stack, so every row read
                // the CURRENT brain's corpus (fixed in stream/cron/consensus/
                // onboard/memory in rounds 26b-33). withActiveBrain switches for
                // real and a synchronous loadCorpus is what it supports.
                // loadCorpus's cache is keyed by MODE, not by brain, so a second
                // brain's read would answer the FIRST brain's cached corpus and
                // the rows would agree for the wrong reason. Drop the cache
                // inside the switch; a stats call may pay a rebuild per brain.
                const docs = brain.withActiveBrain(brainName, () => {
                    if (typeof brain.invalidateCorpusCache === 'function') brain.invalidateCorpusCache();
                    return brain.loadCorpus({ sync: true });
                });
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
            }
        }

        return results;
    },

    /**
     * Search across all brains in the stack
     *
     * (round 56) The ARRAY return is the contract every caller already uses
     * (`Array.isArray`, `.map`, `.length`), so it stays the return value; the
     * verdict rides on it as a NON-ENUMERABLE `verdict` property, exactly the
     * way queryBrain/hybrid/hyde/semantic answer theirs. Without it a caller
     * of the stack door could not tell an unindexed stack from a genuine
     * zero-hit search - the same absence-read-as-corruption class rounds
     * 51/54 closed on the other four doors. JSON.stringify, deep-equal and
     * every array consumer see the array alone.
     *
     * @param {string} query - Search query
     * @param {Object} [options] - { limit } per-brain cap (rag.limitMax clamps it)
     * @returns {Array} Combined results, each labeled with its own brain;
     *   `results.verdict` is `{brains, corpus, total, truncated, reason?, code?}`
     */
    async stackSearch(query, options = {}) {
        // (round 41) `_pushStackBrain` was the fifth hollow-stack copy (round 39
        // fixed the stats sibling): pushBrain is a NO-OP for a name ALREADY on
        // the stack, and every stack brain already is — so the active brain
        // never changed and every "per-brain" pass searched (and mislabeled)
        // the first brain's corpus. A stack search needs no switch at all:
        // loadStackCorpus hands back every brain's documents each tagged with
        // its own `brain`/`source`, so attribution is a property of the hit
        // rather than of the loop counter. It also reads each brain's directory
        // itself, so the per-brain corpus-cache dance getStackSearchStats needs
        // is not required here.
        return await _pipelineRun(query, options, async () => {
            const corpus = await brain.loadStackCorpus();
            const docs = Array.isArray(corpus) ? corpus : [];
            const config = require('./config');
            const limitMax = config.ragLimitMax();
            const perBrain = Math.max(1, Math.min(limitMax, options.limit || options.topK || 10));
            // (round 51) Same term rule as queryBrain: every term counts, and a
            // multi-word query is not a contiguous-phrase requirement.
            const terms = _queryTerms(query);

            // Bucket in stack order so the combined answer is deterministic and
            // a brain keeps its previous per-brain cap (queryBrain's default).
            const buckets = new Map();
            for (const name of brain.getStack()) buckets.set(name, []);

            for (const doc of docs) {
                const content = _lowerDocContent(doc);
                const title = (doc.title || '').toLowerCase();
                if (!_matchesAnyTerm(content, title, terms)) continue;
                const brainName = doc.brain || doc.source || 'unknown';
                if (!buckets.has(brainName)) buckets.set(brainName, []);
                const bucket = buckets.get(brainName);
                if (bucket.length >= perBrain) continue;
                bucket.push({ ...doc, brain: brainName });
            }

            const results = [];
            for (const hits of buckets.values()) results.push(...hits);
            // The verdict describes the SEARCH, so it must not be confused with
            // a hit: non-enumerable, frozen, and identical in shape to the
            // other doors' answer (corpus/reason/code). An empty stack or an
            // empty corpus is no_corpus; a populated corpus with no hit is a
            // genuine zero-hit answer and carries no reason.
            const stack = brain.getStack();
            const verdict = {
                brains: Array.isArray(stack) ? stack.length : 0,
                corpus: docs.length,
                total: results.length,
                truncated: false,
                reason: docs.length === 0 ? 'no_corpus' : undefined,
                code: docs.length === 0 ? (errors.CODES && errors.CODES.SEARCH_NO_CORPUS) || 'E_SEARCH_NO_CORPUS' : undefined
            };
            Object.defineProperty(results, 'verdict', {
                value: Object.freeze(verdict), enumerable: false, configurable: false, writable: false
            });
            return results;
        });
    },

    /**
     * Load brain files as searchable corpus
     */
    async loadCorpus() {
        if (!this.corpus) this.corpus = await brain.loadCorpus();
        return this.corpus;
    }
};
