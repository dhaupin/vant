// Extracted verbatim from lib/storage.js (Wave D split — factory lib/storage.js re-exports). Requires flow through lib/storage/shared.js so the SECURITY PLUMBING stays single-source.
'use strict';
const _ = require('./shared');
const { embed, STORAGE_VERSION } = require('./shared');

// ==================== VECTOR STORAGE ====================

/**
 * (round 13) `options.topK || 5` was two defects in one expression: an
 * explicit 0 fell back to 5 (a caller asking for NO results got five), and a
 * NEGATIVE k reached `slice(0, k)` where it silently dropped the last row
 * instead of the tail. Absent still means 5; present must be a non-negative
 * finite number, and anything else is caller garbage that refuses typed
 * rather than becoming a plausible different answer.
 */
function _topK(options) {
    const raw = options ? options.topK : undefined;
    if (raw === undefined || raw === null) return 5;
    const n = typeof raw === 'number' ? raw : Number(raw);
    if (!Number.isFinite(n) || n < 0) {
        throw new (_.errors.VantError || Error)('vector.search: topK must be a non-negative number', {
            code: (_.errors.CODES && _.errors.CODES.VAF_INPUT_INVALID) || 'VAF_INPUT_INVALID',
            retryable: false
        });
    }
    return Math.floor(n);
}
class VectorStorage {
    constructor(options = {}) {
        this.connector = options.connector || null;
        this.connectorConfig = options;
        this._data = new Map(); // Local fallback
        this.version = STORAGE_VERSION;
        this._embedder = options.embedder || null;
    }

    /**
     * Set custom embedder
     */
    setEmbedder(name) {
        if (name && embed) {
            embed.setEmbedder(name);
            this._embedder = name;
        }
        return { embedder: this._embedder };
    }

    // Get embedding from text (uses embed module)
    async _textToEmbedding(text) {
        if (this._embedder === 'legacy') {
            // Old hash fallback
            return this._hashToVector(text);
        }

        // New: use embed module (TF-IDF by default, swap to transformers if installed)
        try {
            return await embed.generate(text);
        } catch (e) {
            // Fallback to legacy hash
            return this._hashToVector(text);
        }
    }

    // Hash text to simple vector (legacy fallback) — via lib/hash.js (Wave C)
    _hashToVector(text) {
        // lib/hash (this module sits in lib/storage/ since the Wave D split;
        // './hash' does not exist there, so every sync add()/search() threw).
        const hash = Buffer.from(require('../hash').sha256(text), 'hex');
        const vec = [];
        for (let i = 0; i < 128; i++) {
            vec.push(hash[i % hash.length] / 255);
        }
        return vec;
    }

    // Cosine similarity — TOTAL: any uncomparable pair answers 0, never NaN.
    _cosineSimilarity(a, b) {
        if (!Array.isArray(a) || !Array.isArray(b) || a.length === 0 || a.length !== b.length) return 0;
        // (round 13) A DIMENSION MISMATCH is a document-shape fact, not a math
        // accident. The old loop ran a.length times and read b[i] past its end,
        // so a document embedded under one embedder and queried under another
        // scored NaN — and NaN both sorts unpredictably and reaches the caller
        // as a "score" (the zero-vector guard below caught only one of the two
        // NaN sources). Two vectors of different width have no comparable
        // direction: 0, which ranks last instead of poisoning the sort.
        const n = a.length;
        let dot = 0, magA = 0, magB = 0;
        for (let i = 0; i < n; i++) {
            const x = a[i], y = b[i];
            if (!Number.isFinite(x) || !Number.isFinite(y)) return 0;
            dot += x * y;
            magA += x * x;
            magB += y * y;
        }
        const denom = Math.sqrt(magA) * Math.sqrt(magB);
        // A zero vector has no direction: 0/0 is NaN, which breaks the sort.
        return denom === 0 || !Number.isFinite(denom) ? 0 : dot / denom;
    }

    // Add document with embedding (legacy sync)
    add(id, text, metadata = {}) {
        if (this.connector && this.connector.add) {
            return this.connector.add(id, text, metadata);
        }

        // Legacy hash fallback
        this._data.set(id, {
            text,
            metadata,
            vector: this._hashToVector(text)
        });
        return true;
    }

    /**
     * Add document with semantic embedding (async, recommended)
     */
    async addAsync(id, text, metadata = {}) {
        if (this.connector && this.connector.addAsync) {
            return this.connector.addAsync(id, text, metadata);
        }

        // Compute embedding
        const vector = await this._textToEmbedding(text);

        this._data.set(id, {
            text,
            metadata,
            vector
        });

        return true;
    }

    /**
     * Batch add with embeddings
     */
    async addBulk(docs) {
        const results = [];

        for (const { id, text, metadata } of docs) {
            results.push(await this.addAsync(id, text, metadata));
        }

        return results;
    }

    search(query, options = {}) {
        const topK = _topK(options);

        if (this.connector && this.connector.search) {
            return this.connector.search(query, options);
        }

        // Legacy hash fallback
        const queryVec = this._hashToVector(query);
        const results = [];

        for (const [id, doc] of this._data) {
            const score = this._cosineSimilarity(queryVec, doc.vector);
            results.push({ id, text: doc.text, metadata: doc.metadata, score });
        }

        results.sort((a, b) => b.score - a.score);
        return results.slice(0, topK);
    }

    /**
     * Semantic search using embeddings (async, recommended)
     */
    async searchAsync(query, options = {}) {
        const topK = _topK(options);

        // Compute query embedding
        const queryVec = await this._textToEmbedding(query);

        const results = [];

        for (const [id, doc] of this._data) {
            const score = this._cosineSimilarity(queryVec, doc.vector);
            results.push({ id, text: doc.text, metadata: doc.metadata, score });
        }

        results.sort((a, b) => b.score - a.score);
        return results.slice(0, topK);
    }

    delete(id) {
        if (this.connector && this.connector.delete) {
            return this.connector.delete(id);
        }
        return this._data.delete(id);
    }

    connect(connector) {
        this.connector = connector;
    }
}


module.exports = { VectorStorage: VectorStorage };
