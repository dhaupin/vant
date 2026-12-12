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
// ==================== DOCUMENT REFUSALS (issue #709) ====================

/** The pipeline's content/length refusals carry a `VAF_` code. They say the
 *  TEXT was refused, so the document is the thing to report. Any other embed
 *  failure is an unavailable embedder, which keeps the fresh-store hash
 *  fallback (the vector-store-truth control V5c). */
function _isContentRefusal(e) {
    const code = e && typeof e.code === 'string' ? e.code : '';
    if (code.indexOf('VAF_') === 0) return true;
    return /Pipeline VAF blocked/.test(String((e && e.message) || ''));
}

/** A refusal that CARRIES a code: the security chain, escrow, the clock, the
 *  lock, or the pipeline itself. It said no, so it is an answer, not an
 *  outage. An absent embedder answers EMBED_PROVIDER_INVALID and an untyped
 *  crash carries no code; those two keep the fresh-store hash fallback (the
 *  vector-store-truth V5c control). */
function _isTypedRefusal(e) {
    const code = e && typeof e.code === 'string' ? e.code : '';
    if (!code) return false;
    const codes = (_.errors && _.errors.CODES) || {};
    return code !== (codes.EMBED_PROVIDER_INVALID || 'EMBED_PROVIDER_INVALID');
}

/** A refusal the batch may report by id: a content refusal, or the store's own
 *  typed shape refusals (a width mismatch, a bad document). A raw crash is
 *  rethrown, because a batch must not swallow a fault as a refusal. */
function _isNamedDocumentRefusal(e) {
    if (_isContentRefusal(e)) return true;
    const codes = (_.errors && _.errors.CODES) || {};
    return !!(e && e.code === codes.STORAGE_FORMAT_INVALID);
}

// ==================== THE CONNECTOR BOUNDARY (vector lane, 2026-12-04) ====================
//
// A connector-backed VectorStorage is a REMOTE store: its answer is the answer.
// Three ways that boundary used to lie, all measured on this tree:
//
//   1. `searchAsync()` never consulted the connector. `addAsync()` forwarded the
//      write, so the document landed remotely and the semantic search then read
//      the LOCAL map (always empty) and answered `[]` - a silent "nothing is
//      relevant" for a store full of documents.
//   2. The sync `search()` forwarded to the connector UNCONDITIONALLY, so an
//      async connector (pinecone's `add`/`search` are both async) handed a
//      Promise back through a sync API: `hits.length` read `undefined`. Worse,
//      pinecone answers `{ results, error }` - a remote FAILURE arrived as an
//      empty result set, which is the house's oldest class wearing a new hat.
//   3. Nothing validated the passthrough shape, so a raw response body became
//      the "hits".
//
// One helper now owns the boundary in both directions and both sync/async halves.

/** Normalize a connector's answer to a hit array, or refuse typed.
 *  Accepts a bare array or `{ results: [...] }` (the pinecone shape); a
 *  `{ error }` answer is a REMOTE FAILURE and must never read as an empty
 *  corpus; anything else is a shape violation named by what arrived. */
function _connectorHits(out, label) {
    const bad = (msg) => {
        throw new (_.errors.VantError || Error)('vector.' + label + ': ' + msg, {
            code: (_.errors.CODES && _.errors.CODES.STORAGE_FORMAT_INVALID) || 'STORAGE_FORMAT_INVALID',
            retryable: false
        });
    };
    if (out && typeof out.then === 'function') {
        bad('the connector answered asynchronously through the SYNC surface - use searchAsync()');
    }
    if (Array.isArray(out)) return out;
    if (out && typeof out === 'object') {
        if (out.error) {
            throw new (_.errors.VantError || Error)('vector.' + label + ': the connector reported an error: ' + String(out.error), {
                code: (_.errors.CODES && _.errors.CODES.STORAGE_ERROR) || 'STORAGE_ERROR',
                retryable: true
            });
        }
        if (Array.isArray(out.results)) return out.results;
    }
    bad('the connector answered ' + (out === null ? 'null' : typeof out) + ' instead of a hit array or { results }');
}

class VectorStorage {
    constructor(options = {}) {
        this.connector = options.connector || null;
        this.connectorConfig = options;
        this._data = new Map(); // Local fallback
        this.version = STORAGE_VERSION;
        this._embedder = options.embedder || null;
        // The WIDTH of this store's vectors, once one is known. A store is one
        // embedding space: two widths cannot be ranked against each other (the
        // cosine answers 0, so a mixed store looks like "nothing is relevant").
        // Set by the first vector in, asserted on every later one.
        this._spaceDimension = null;
    }

    /** Register/assert the store's embedding width. A mismatch is a shape error
     *  the caller must hear: ranking it would answer 0 for every document. */
    _assertSpace(vec, where, options = {}) {
        if (!Array.isArray(vec) || vec.length === 0) {
            throw new (_.errors.VantError || Error)('vector.' + where + ': the embedder produced no vector', {
                code: (_.errors.CODES && _.errors.CODES.STORAGE_FORMAT_INVALID) || 'STORAGE_FORMAT_INVALID',
                retryable: false
            });
        }
        if (this._spaceDimension === null) {
            // Only a WRITE fixes a store's space; a query that happens to be the
            // first vector seen must not decide it (an empty store searched once
            // with the legacy hash would otherwise refuse every later embed).
            if (options.register) this._spaceDimension = vec.length;
            return vec;
        }
        if (vec.length !== this._spaceDimension) {
            throw new (_.errors.VantError || Error)(
                'vector.' + where + ': a ' + vec.length + '-wide vector cannot enter a ' + this._spaceDimension + '-wide store - '
                + 'ranked against the existing documents it would score 0 and read as "no relevance". '
                + 'Remedy: use one embedder for the store (setEmbedder) or a fresh store for the other space.',
                { code: (_.errors.CODES && _.errors.CODES.STORAGE_FORMAT_INVALID) || 'STORAGE_FORMAT_INVALID', retryable: false }
            );
        }
        return vec;
    }

    /** Search through the connector, in whichever shape the caller's surface
     *  promises. `allowAsync` is the CALLEE's surface (searchAsync vs search). */
    _connectorSearch(query, options, allowAsync) {
        const c = this.connector;
        const fn = allowAsync ? (c.searchAsync || c.search) : c.search;
        if (typeof fn !== 'function') {
            throw new (_.errors.VantError || Error)(
                'vector.' + (allowAsync ? 'searchAsync' : 'search') + ': the attached connector cannot search - '
                + 'answering [] would claim an empty corpus for a store that may hold documents',
                { code: (_.errors.CODES && _.errors.CODES.NOT_IMPLEMENTED) || 'NOT_IMPLEMENTED', retryable: false }
            );
        }
        const out = fn.call(c, query, options);
        if (allowAsync) return Promise.resolve(out).then((rows) => _connectorHits(rows, 'searchAsync'));
        return _connectorHits(out, 'search');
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

    // Get embedding from text (uses embed module).
    //
    // (issue #709) A DOCUMENT is not a prompt. The embed path runs
    // pipeline.run -> vaf, and vaf's caller-input content scan fired on the
    // pipe of a markdown table and on a code fence, so a store could not index
    // the docs it exists for. `options.document` asks for the library-internal
    // `blobContent` gate (the seam lib/search.js already uses): the length gate
    // stays, the caller-input pattern scans do not apply. A QUERY keeps every
    // scan, because a query IS caller input.
    async _textToEmbedding(text, options = {}) {
        if (this._embedder === 'legacy') {
            // Old hash fallback (an EXPLICIT choice, never a silent downgrade)
            return this._hashToVector(text);
        }
        const isDocument = !!(options && options.document === true);

        // New: use embed module (TF-IDF by default, swap to transformers if installed)
        try {
            return await embed.generate(text, isDocument ? { blobContent: true } : {});
        } catch (e) {
            // A refused DOCUMENT is the document's fault, not a missing
            // embedder: name it here and let addBulk report which id it was.
            // Re-embedding it in the other width is the silent downgrade the
            // vector lane already removed (a store is one embedding space).
            //
            // (PR #714 measured the rest of this) A TYPED refusal is an answer,
            // not an outage. Before this line, a document refused by the
            // SECURITY CHAIN (E_CAPABILITY_DENIED) or by escrow, the clock or
            // the lock was hashed 128-wide and stored, and a fresh store
            // answered `[true]`. Rethrow it so the caller names the document.
            if (isDocument && (_isContentRefusal(e) || _isTypedRefusal(e))) throw e;
            // (vector lane) The old code fell back to the 128-wide hash on ANY
            // embed failure - including a pipeline DENIAL - while the store's
            // documents were embedded at the active provider's width (384 for
            // hash). Every score then came back 0: a refusal arriving as
            // "nothing is relevant", which is the class this repo refuses.
            // The fallback is still the right answer for a store that has no
            // width yet (a fresh store, or an all-legacy one); it is never the
            // right answer for a store already living in another space.
            const fallback = this._hashToVector(text);
            if (this._spaceDimension !== null && fallback.length !== this._spaceDimension) {
                throw new (_.errors.VantError || Error)(
                    'vector: the embedder failed (' + ((e && e.message) || e) + ') and the hash fallback is '
                    + fallback.length + '-wide against this store\'s ' + this._spaceDimension + '-wide vectors - '
                    + 'refusing instead of scoring every document 0. Remedy: restore the embedder, or start a fresh '
                    + 'store with setEmbedder(\'legacy\') if hash-only vectors are what you want.',
                    { code: (e && e.code) || (_.errors.CODES && _.errors.CODES.STORAGE_FORMAT_INVALID) || 'STORAGE_FORMAT_INVALID', retryable: false }
                );
            }
            return fallback;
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
        _._checkWriteSafe();
        if (this.connector) {
            // (round-22) the SYNC half of the same law: a connector-backed
            // store never writes locally. A connector with only `addAsync`
            // used to fall through here and land the document in the local
            // map, invisible to the connector-backed read.
            if (typeof this.connector.add !== 'function') {
                const name = this.connector.name || (this.connector.constructor && this.connector.constructor.name) || 'connector';
                throw new (_.errors.VantError || Error)(
                    'vector.add: connector ' + name + ' exposes no sync write (add) - use addAsync(); a local write would be invisible to a connector-backed search',
                    { code: 'E_VECTOR_ADD_UNSUPPORTED', retryable: false });
            }
            const out = this.connector.add(id, text, metadata);
            if (out && typeof out.then === 'function') {
                throw new (_.errors.VantError || Error)('vector.add: the connector writes asynchronously through the SYNC surface - use addAsync()', {
                    code: (_.errors.CODES && _.errors.CODES.STORAGE_FORMAT_INVALID) || 'STORAGE_FORMAT_INVALID', retryable: false
                });
            }
            return this._connectorWrite(out, 'add');
        }

        // Legacy hash fallback
        const vector = this._assertSpace(this._hashToVector(text), 'add', { register: true });
        this._data.set(id, {
            text,
            metadata,
            vector
        });
        return true;
    }

    /** The connector-WRITE boundary. `_connectorHits` owns the read half; a
     *  remote failure must never read as a successful add either. Accepts any
     *  non-error answer (connectors answer true / an object / nothing), names a
     *  `{ error }` answer as the remote failure it is, and never answers
     *  `undefined` for a write that happened. */
    _connectorWrite(out, where) {
        if (out && typeof out === 'object' && !Array.isArray(out) && out.error) {
            throw new (_.errors.VantError || Error)('vector.' + where + ': the connector reported an error: ' + String(out.error), {
                code: (_.errors.CODES && _.errors.CODES.STORAGE_ERROR) || 'STORAGE_ERROR',
                retryable: true
            });
        }
        // (round 60) The same answer without a reason - `{ ok: false }` or
        // `{ success: false }` - used to be RETURNED as the result, so a
        // single write refused by the backend read as a completed add with a
        // curious field on it. A refusal without a reason is still a refusal.
        if (out && typeof out === 'object' && !Array.isArray(out)
            && (out.ok === false || out.success === false)) {
            throw new (_.errors.VantError || Error)('vector.' + where + ': the connector refused the write ('
                + (out.ok === false ? 'ok: false' : 'success: false')
                + ') and gave no reason - the document was NOT reported as written', {
                code: (_.errors.CODES && _.errors.CODES.STORAGE_ERROR) || 'STORAGE_ERROR',
                retryable: true
            });
        }
        return out === undefined ? true : out;
    }

    /** One row of a connector batch answer: the reason it is not a written
     *  document, or null when the row carries no failure marker. `null` and
     *  `undefined` rows are UNREPORTED, never success; a bare `false` is a
     *  refusal by itself. A plain value (true, a number, an id string, an
     *  object with no marker) asserts nothing and is accepted. */
    _batchRowFailure(row) {
        if (row === null || row === undefined) return 'no result reported';
        if (row === false) return 'false';
        if (typeof row !== 'object') return null;
        if (Array.isArray(row)) return null;
        if (row.error) return String(row.error);
        if (row.ok === false) return 'ok: false';
        if (row.success === false) return 'success: false';
        return null;
    }

    /** The connector-BATCH boundary (issue #708 made delegation live; round 60
     *  makes its answer honest). A batch is N writes reported row by row, so
     *  the answer is graded as N rows, not as one value:
     *
     *    - an array must report ONE row per document. A shorter array is a
     *      partial write and a longer one is not this batch's answer; either
     *      way the store cannot answer success for a row nobody reported.
     *    - a row that marks a failure (an `error`, `ok: false`,
     *      `success: false`, `false`, `null`) makes the batch a refusal that
     *      NAMES the failed ids and the first reason. The rows that did land
     *      are NOT rolled back, and the message says so.
     *    - a non-array answer keeps the single-write contract: `{ error }` and
     *      `{ ok: false }` refuse, a bare ack passes, and `undefined` (a
     *      connector that answers nothing) stays `true`.
     *    - `null` is refused: it is not an ack, it is the absence of one.
     *
     * A connector's own batch reply stays untouched when it is honest - the
     * array is returned verbatim so a caller can read its per-row payload. */
    _connectorBatch(out, docs, where) {
        const refuse = (msg, code) => {
            throw new (_.errors.VantError || Error)('vector.' + where + ': ' + msg, {
                code: code || (_.errors.CODES && _.errors.CODES.STORAGE_ERROR) || 'STORAGE_ERROR',
                retryable: true
            });
        };
        if (out === null) {
            refuse('the connector answered null - that is the absence of an answer, not evidence the batch landed',
                (_.errors.CODES && _.errors.CODES.STORAGE_FORMAT_INVALID) || 'STORAGE_FORMAT_INVALID');
        }
        if (out && typeof out === 'object' && !Array.isArray(out) && out.error) {
            // Same reason string the single-write boundary uses, so one message
            // shape covers add / addAsync / addBulk / delete.
            refuse('the connector reported an error: ' + String(out.error));
        }
        if (out && typeof out === 'object' && !Array.isArray(out)
            && (out.ok === false || out.success === false)) {
            refuse('the connector refused the batch (' + (out.ok === false ? 'ok: false' : 'success: false')
                + ') and gave no reason - no document is reported as written');
        }
        if (!Array.isArray(out)) return this._connectorWrite(out, where);

        if (out.length !== docs.length) {
            refuse('the connector reported ' + out.length + ' result(s) for ' + docs.length
                + ' document(s) - a batch write cannot answer success for rows it never reported'
                + (out.length < docs.length && docs[out.length] && docs[out.length].id !== undefined
                    ? ' (first unreported: ' + String(docs[out.length].id) + ')' : ''));
        }
        const failed = [];
        for (let i = 0; i < out.length; i++) {
            const reason = this._batchRowFailure(out[i]);
            if (reason) failed.push({ id: docs[i] && docs[i].id !== undefined ? String(docs[i].id) : '#' + i, reason });
        }
        if (failed.length) {
            const ids = failed.slice(0, 5).map((f) => f.id).join(', ');
            refuse(failed.length + ' of ' + docs.length + ' document(s) were not written (id(s): ' + ids
                + (failed.length > 5 ? ', ...' : '') + '; first reason: ' + failed[0].reason
                + ') - rows that did land are NOT rolled back, so retry the reported ids only');
        }
        return out;
    }

    /** A rejected connector promise, named. A VantError passes through with its
     *  own code (a typed refusal is already the truth); anything else - a raw
     *  Error, a string, an object - becomes STORAGE_ERROR carrying the original
     *  detail and as `cause`, so a caller never sees an unlabelled crash from a
     *  write path. */
    _connectorRejection(e, where) {
        const VE = _.errors && _.errors.VantError;
        if (VE && e instanceof VE) return e;
        if (!VE && e && e.name === 'VantError') return e;
        const detail = e && e.message ? e.message : String(e);
        const err = new (VE || Error)('vector.' + where + ': the connector rejected the batch: ' + detail, {
            code: (_.errors.CODES && _.errors.CODES.STORAGE_ERROR) || 'STORAGE_ERROR',
            retryable: true
        });
        if (err && typeof err === 'object') err.cause = e;
        return err;
    }

    /** Validate the batch the caller handed in, before any connector sees it.
     *  A non-iterable, a null entry or a document with no id used to surface as
     *  a raw TypeError from destructuring (or as a silent pass-through to a
     *  connector that did its own thing). Every refusal here is typed input
     *  garbage, not a storage failure. */
    _asBatch(docs) {
        const refuse = (msg) => {
            throw new (_.errors.VantError || Error)('vector.addBulk: ' + msg, {
                code: (_.errors.CODES && _.errors.CODES.VAF_INPUT_INVALID) || 'VAF_INPUT_INVALID',
                retryable: false
            });
        };
        if (docs === null || docs === undefined) refuse('docs must be an array of { id, text, metadata }');
        if (!Array.isArray(docs)) {
            if (typeof docs[Symbol.iterator] !== 'function') {
                refuse('docs must be an array (got ' + typeof docs + ') - a batch write needs a document list');
            }
            docs = Array.from(docs);
        }
        for (let i = 0; i < docs.length; i++) {
            const d = docs[i];
            if (!d || typeof d !== 'object') {
                refuse('document #' + i + ' is not an object (got ' + (d === null ? 'null' : typeof d) + ')');
            }
            if (d.id === undefined || d.id === null) {
                refuse('document #' + i + ' has no id - a write that cannot be named cannot be reported back');
            }
        }
        return docs;
    }

    /**
     * Add document with semantic embedding (async, recommended)
     */
    async addAsync(id, text, metadata = {}) {
        _._checkWriteSafe();
        if (this.connector) {
            // (round-22) THE WRITE MUST LAND WHERE THE READ GOES. A connector
            // without `addAsync` used to fall through to the LOCAL map while
            // searchAsync answers from the CONNECTOR: measured on pinecone
            // (which has only `async add`), the document was written locally
            // and a remote-backed store then answered "nothing is relevant" -
            // round 13's split brain, reopened on the async surface, with
            // addAsync answering true. Forward through whichever write the
            // backend actually has (an async `add` is fine HERE - this surface
            // awaits), and refuse BY NAME when it has none at all: writing
            // locally would still be invisible to the read half.
            const c = this.connector;
            const name = c.name || (c.constructor && c.constructor.name) || 'connector';
            if (typeof c.addAsync === 'function') {
                return this._connectorWrite(await c.addAsync(id, text, metadata), 'addAsync');
            }
            if (typeof c.add === 'function') {
                const out = c.add(id, text, metadata);
                return this._connectorWrite(out && typeof out.then === 'function' ? await out : out, 'addAsync');
            }
            throw new (_.errors.VantError || Error)(
                'vector.addAsync: connector ' + name + ' exposes no write (neither addAsync nor add) - '
                + 'the document was NOT indexed; a local write would be invisible to searchAsync, which reads through the connector',
                { code: 'E_VECTOR_ADD_UNSUPPORTED', retryable: false });
        }

        // Compute embedding. `document: true` picks the document gate, so a
        // markdown table or a code fence is text to index, not a prompt.
        const vector = this._assertSpace(await this._textToEmbedding(text, { document: true }), 'addAsync', { register: true });

        this._data.set(id, {
            text,
            metadata,
            vector
        });

        return true;
    }

    /**
     * Batch add with embeddings.
     *
     * (issue #708) A connector-backed store is a REMOTE store, so a batch write
     * belongs to the backend that owns it. The loop below always called
     * addAsync per document, which meant a connector's own `addBulk` could
     * never run: one batch became N round-trips (measured against a sidecar:
     * 918 chunks in 19.9 s, while the connector's batch took 287 ms) or N
     * snapshot saves. Delegation is opt-in per connector - one that declares
     * `addBulk` owns its batch semantics; one that does not keeps the
     * per-document path, which forwards each write to that same backend.
     *
     * The write-safety check runs ONCE, BEFORE delegation, so a locked sandbox
     * refuses the batch instead of letting a connector start writing, and the
     * connector's answer goes through the same write boundary as add/addAsync
     * (a `{ error }` answer is a remote failure, never a success).
     */
    async addBulk(docs) {
        _._checkWriteSafe();
        const batch = this._asBatch(docs);
        if (this.connector && typeof this.connector.addBulk === 'function') {
            let out;
            try {
                out = await this.connector.addBulk(batch);
            } catch (e) {
                throw this._connectorRejection(e, 'addBulk');
            }
            return this._connectorBatch(out, batch, 'addBulk');
        }

        // (issue #709) ONE refused document must not make the whole batch
        // fatal in silence. Every document is attempted, so the rows after a
        // refused one still land, and the answer names what was refused and
        // what was written. This is the same shape `_connectorBatch` uses for
        // a remote batch: a refusal that lists ids, never a partial success.
        const results = [];
        const failed = [];
        let written = 0;

        for (const { id, text, metadata } of batch) {
            try {
                results.push(await this.addAsync(id, text, metadata));
                written++;
            } catch (e) {
                if (!_isNamedDocumentRefusal(e)) {
                    // (PR #714, fix 2, j-w-i) A refusal that aborts the batch
                    // still reports what landed before it, as data.
                    if (e && typeof e === 'object') {
                        e.written = written;
                        e.results = results;
                    }
                    throw e;
                }
                const reason = (e && e.message) || String(e);
                failed.push({
                    id: String(id),
                    reason,
                    code: (e && e.code) || null
                });
                // One row per input document: `true` for a written row, a
                // refused row named in place. This only ever rides the thrown
                // error; a successful batch still answers a plain `true` list.
                results.push({ id: String(id), ok: false, error: reason, code: (e && e.code) || null });
            }
        }

        if (failed.length) {
            const ids = failed.slice(0, 5).map((f) => f.id).join(', ');
            const err = new (_.errors.VantError || Error)('vector.addBulk: ' + failed.length + ' of '
                + batch.length + ' document(s) were not written (id(s): ' + ids
                + (failed.length > 5 ? ', ...' : '') + '; first reason: ' + failed[0].reason + '). '
                + (written > 0
                    ? written + ' document(s) were written and are searchable; a landed row is NOT rolled back, so retry the refused id(s) only.'
                    : 'No document was written.'),
                { code: failed[0].code || (_.errors.CODES && _.errors.CODES.VAF_INPUT_INVALID) || 'VAF_INPUT_INVALID', retryable: false });
            // (PR #714, fix 2, j-w-i) The refusal carries the count and the
            // per-document rows so a caller never parses the prose message.
            err.written = written;
            err.results = results;
            err.failed = failed;
            throw err;
        }

        return results;
    }

    search(query, options = {}) {
        const topK = _topK(options);
        _._checkReadSafe();

        if (this.connector) {
            return this._connectorSearch(query, options, false);
        }

        // Legacy hash fallback
        const queryVec = this._assertSpace(this._hashToVector(query), 'search');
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
        _._checkReadSafe();

        // A connector-backed store answers from the connector: the local map is
        // not the truth there (addAsync forwarded the write, so it is empty).
        if (this.connector) {
            return this._connectorSearch(query, options, true);
        }

        // Compute query embedding
        const queryVec = this._assertSpace(await this._textToEmbedding(query), 'searchAsync');

        const results = [];

        for (const [id, doc] of this._data) {
            const score = this._cosineSimilarity(queryVec, doc.vector);
            results.push({ id, text: doc.text, metadata: doc.metadata, score });
        }

        results.sort((a, b) => b.score - a.score);
        return results.slice(0, topK);
    }

    delete(id) {
        _._checkWriteSafe();
        if (this.connector) {
            // (round 39) A connector-backed store is a REMOTE store, in BOTH
            // directions. A connector with no `delete` used to fall through to
            // `this._data.delete(id)` and answer `false` - a LOCAL miss standing
            // in for "the remote row may still exist", which is round 22's add
            // split brain wearing the delete hat. And a `{ error }` answer from
            // a real delete was returned as if it were a result, so a failed
            // remote removal read as a success. One law for every direction:
            // refuse BY NAME when the backend cannot do it, and let the write
            // boundary name a remote failure.
            const c = this.connector;
            const name = c.name || (c.constructor && c.constructor.name) || 'connector';
            if (typeof c.delete !== 'function') {
                throw new (_.errors.VantError || Error)(
                    'vector.delete: connector ' + name + ' exposes no delete - the REMOTE row may still exist; '
                    + 'a local delete cannot remove it',
                    { code: 'E_VECTOR_DELETE_UNSUPPORTED', retryable: false });
            }
            const out = c.delete(id);
            if (out && typeof out.then === 'function') {
                throw new (_.errors.VantError || Error)('vector.delete: the connector deletes asynchronously through the SYNC surface - await the connector directly or use an async store', {
                    code: (_.errors.CODES && _.errors.CODES.STORAGE_FORMAT_INVALID) || 'STORAGE_FORMAT_INVALID', retryable: false
                });
            }
            return this._connectorWrite(out, 'delete');
        }
        return this._data.delete(id);
    }

    connect(connector) {
        this.connector = connector;
    }
}


module.exports = { VectorStorage: VectorStorage };
