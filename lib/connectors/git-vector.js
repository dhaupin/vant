'use strict';
/**
 * Git Vector Connector - the GIT mode of Vant's vector lane.
 *
 * The store is one committed `MYCS3` snapshot plus a `MYCD3` delta sidecar,
 * read by the vendored Node reader (`lib/vendor/mycelium/`). No Python, no
 * sidecar, no daemon: a fresh `git clone` is a working vector store.
 *
 * It speaks the SAME `{ connector }` contract as the sidecar/remote lanes, so
 * `new VectorStorage({ connector })` treats both modes alike:
 *
 *   connect() / health()          -> { connected, mode, count, dim, ... }
 *   search(query, { topK })       -> hit rows (sync, needs connect() first)
 *   searchAsync(query, { topK })  -> same rows, awaits connect() for you
 *   add / addAsync / addBulk      -> append-only delta writes
 *   delete / deleteAsync / deleteBulk -> tombstones in the same delta
 *   compact()                     -> explicit full rewrite (the only one)
 *   close()                       -> no flush needed; appends are durable
 *
 * THE PROPERTY THIS CONNECTOR EXISTS FOR: a write does not touch the base
 * file. Two added documents leave the committed bytes byte-identical and grow
 * `<path>.delta` by a few hundred bytes, so a git diff stays small. The base is
 * rewritten only by an explicit `compact()`.
 *
 * THE FORMAT IS PINNED (vant#710): `formatOf()` recognises the versions this
 * LANE carries (MYCS1/2/3, MYCD1/2/3) and refuses a newer container with
 * `E_MYCELIUM_FORMAT_UNSUPPORTED`. Since the re-vendor at 2584986 the reader
 * does know MYCS4's layout, so the refusal is no longer "a reader that cannot
 * parse it" - it is the lane's contract: this lane writes MYCS3 and journals
 * MYCD3, so a MYCS4 base has no delta story here. Enabling it is a deliberate
 * follow-up with a real MYCS4 fixture, never a silent fallthrough.
 *
 * Writes also refuse to run against a base that moved under them: if a sibling
 * writer compacted the file since `connect()`, the in-memory codec fit is stale
 * and encoding against it would write codes the base cannot decode. That is a
 * typed refusal (`E_GIT_VECTOR_BASE_MOVED`), never a silent re-encode.
 */

const fs = require('fs');
const path = require('path');

const errors = require('../error');
const hash = require('../hash');
const { MyceliumSnapshot } = require('../vendor/mycelium/mycelium-snapshot');

const CODES = errors.CODES || {};
const CODE = {
    NOT_CONNECTED: 'E_GIT_VECTOR_NOT_CONNECTED',
    READ_ONLY: 'E_GIT_VECTOR_READ_ONLY',
    BASE_MOVED: 'E_GIT_VECTOR_BASE_MOVED',
    REFIT: 'E_GIT_VECTOR_REFIT',
    NO_EMBEDDER: CODES.CONFIG_MISSING || 'CONFIG_MISSING',
    BAD_CONFIG: CODES.CONFIG_INVALID || 'CONFIG_INVALID',
    FORMAT_UNSUPPORTED: 'E_MYCELIUM_FORMAT_UNSUPPORTED',
    BAD_FILE: CODES.STORAGE_FORMAT_INVALID || 'STORAGE_FORMAT_INVALID',
    IO: CODES.STORAGE_ERROR || 'STORAGE_ERROR'
};

/** The container versions this vendored reader understands (VENDOR.json). */
const SNAPSHOT_MAGICS = Object.freeze(['MYCS1', 'MYCS2', 'MYCS3']);
const DELTA_MAGICS = Object.freeze(['MYCD1', 'MYCD2', 'MYCD3']);

function _magicOf(file) {
    const fd = fs.openSync(file, 'r');
    try {
        const buf = Buffer.alloc(6);
        const read = fs.readSync(fd, buf, 0, 6, 0);
        return buf.subarray(0, read).toString('binary');
    } finally {
        fs.closeSync(fd);
    }
}

/**
 * The mycelium container version in `file`, or null when the bytes are not a
 * mycelium container at all (the reader's own refusal covers that case).
 *
 * Throws `E_MYCELIUM_FORMAT_UNSUPPORTED` for a NEWER version: a recognised
 * `MYCS`/`MYCD` prefix with a version this reader was not vendored for. That
 * is a deliberate bump, not corruption (vant#710).
 */
function formatOf(file) {
    const magic = _magicOf(file);
    const body = magic.slice(0, 4);
    const version = magic.slice(4, 5);
    if (body !== 'MYCS' && body !== 'MYCD') return null;
    const known = body === 'MYCS' ? SNAPSHOT_MAGICS : DELTA_MAGICS;
    const name = body + version;
    if (known.includes(name)) return name;
    throw new errors.VantError(
        `${name} is not a format this vendored mycelium reader supports (${known.join('/')}) - `
        + 're-vendor from lib/vendor/mycelium/VENDOR.json and re-run the format tests',
        { code: CODE.FORMAT_UNSUPPORTED, retryable: false, details: { file, magic: name } }
    );
}

function refuse(message, code) {
    throw new errors.VantError(message, { code, retryable: false });
}

function fail(message, code, cause) {
    const error = new errors.VantError(message, { code, retryable: false });
    if (cause) error.cause = cause;
    throw error;
}

function topKOf(options = {}) {
    const raw = options.topK !== undefined ? options.topK : options.top_k;
    if (raw === undefined || raw === null) return 5;
    const value = Number(raw);
    if (!Number.isFinite(value) || value < 0) {
        refuse(`git-vector: topK must be a non-negative number, got ${String(raw)}`, CODE.BAD_CONFIG);
    }
    return Math.floor(value);
}

function isVector(value) {
    return Array.isArray(value) || value instanceof Float32Array;
}

/** The fit identity of a manifest. Two stores with different fits cannot share
 *  a delta: each code is only meaningful against the fit that produced it. */
function fitOf(manifest) {
    const m = manifest || {};
    return JSON.stringify({
        dim: m.dim,
        codec: m.codec,
        base_bits: m.base_bits,
        residual_bits: m.residual_bits,
        code_nbytes: m.code_nbytes,
        base_center: m.base_center,
        base_scale: m.base_scale,
        center: m.center,
        scale: m.scale
    });
}

class GitVectorConnector {
    /**
     * @param {object} config
     *   path     - the committed `MYCS3` snapshot (required)
     *   write    - allow writes (default false: a read-only view)
     *   embed    - `(text) => vector` (sync or async)
     *   embedder - object with `generate(text)` (alternative to `embed`)
     */
    constructor(config = {}) {
        this.config = config;
        this.type = 'git-vector';
        this.name = 'git-vector';
        this.path = config.path ? path.resolve(config.path) : null;
        this.write = config.write === true;
        this.embed = typeof config.embed === 'function' ? config.embed : null;
        this.embedder = config.embedder || null;
        this.snapshot = null;
        this._fit = null;
        this._baseStat = null;
        this._deltaBytes = 0;
    }

    getType() {
        return this.type;
    }

    get deltaPath() {
        return this.path ? `${this.path}.delta` : null;
    }

    /** Base bytes on disk, as a content address. Used by tests and `status()`.
     *  Routes through lib/hash - the one sha256 surface (hash-canon gate). */
    baseSha256() {
        if (!this.path || !fs.existsSync(this.path)) return null;
        return hash.sha256(fs.readFileSync(this.path));
    }

    async connect() {
        if (!this.path) {
            refuse('git-vector: config.path (the committed MYCS3 snapshot) is required', CODE.BAD_CONFIG);
        }
        if (!fs.existsSync(this.path)) {
            refuse(
                `git-vector: no snapshot at ${this.path} - commit one, or build it with the adapter before connecting`,
                CODE.BAD_FILE
            );
        }
        // (vant#710) A newer container is refused BY NAME before the reader
        // sees it. Without this gate a MYCS4 file fell through the reader's
        // generic "not a readable snapshot" and read as corruption, not as a
        // version this binary was never vendored for.
        try {
            formatOf(this.path);
            if (fs.existsSync(this.deltaPath)) formatOf(this.deltaPath);
        } catch (error) {
            if (error && error.code === CODE.FORMAT_UNSUPPORTED) throw error;
            fail(`git-vector: ${this.path} could not be read as a mycelium container: ${error.message}`, CODE.BAD_FILE, error);
        }
        let snapshot;
        try {
            snapshot = await MyceliumSnapshot.load(this.path);
        } catch (error) {
            fail(`git-vector: ${this.path} is not a readable MYCS3 snapshot: ${error.message}`, CODE.BAD_FILE, error);
        }
        this.snapshot = snapshot;
        this._fit = fitOf(snapshot.manifest);
        this._baseStat = this._statBase();
        this._deltaBytes = this._statDelta().size;
        return this.health();
    }

    /** The probe a caller and `vant doctor` read. No reload, no write. */
    health() {
        if (!this.snapshot) {
            return {
                connected: false,
                mode: 'git',
                path: this.path,
                error: 'not connected (call connect())'
            };
        }
        const delta = this._statDelta();
        return {
            connected: true,
            mode: 'git',
            path: this.path,
            count: this.snapshot.count,
            dim: this.snapshot.dim,
            codec: this.snapshot.codec,
            checksum: this.snapshot.checksum || null,
            delta_path: this.deltaPath,
            delta_records: this.snapshot.delta_records || 0,
            delta_bytes: delta.size,
            base_bytes: this._statBase().size,
            write: this.write,
            base_sha256: this.baseSha256(),
            // (T1007-VANT-SNHZA) A receipt beside the snapshot binds the MEASUREMENT to
            // these bytes: artifact hash, space and reader commit. A missing
            // receipt is `present:false`; a receipt that disagrees refuses.
            receipt: this._receiptVerdict()
        };
    }

    /** The lane receipt beside this snapshot, verified against what we loaded. */
    _receiptVerdict() {
        try {
            const laneReceipt = require('../lane-receipt');
            return laneReceipt.verifyFor(this.path, {
                space: { dim: this.snapshot.dim, count: this.snapshot.count, codec: this.snapshot.codec }
            });
        } catch (e) {
            return { ok: false, present: true, code: 'E_RECEIPT_IO', reason: e.message };
        }
    }

    async _ensure() {
        if (!this.snapshot) await this.connect();
        return this.snapshot;
    }

    _statBase() {
        const stat = fs.statSync(this.path);
        return { size: stat.size, mtimeMs: stat.mtimeMs };
    }

    _statDelta() {
        const file = this.deltaPath;
        if (!file || !fs.existsSync(file)) return { size: 0, exists: false };
        return { size: fs.statSync(file).size, exists: true };
    }

    /** Pre-write guard: the base must still be the one we loaded. A base that
     *  was compacted under us carries a different fit, and a delta encoded
     *  against the OLD fit would decode to wrong vectors against the new one. */
    _assertBaseUnmoved(where) {
        const now = this._statBase();
        if (!this._baseStat) {
            this._baseStat = now;
            return;
        }
        if (now.size !== this._baseStat.size || now.mtimeMs !== this._baseStat.mtimeMs) {
            refuse(
                `git-vector.${where}: the base snapshot changed on disk since connect() ` +
                    `(${this._baseStat.size} B -> ${now.size} B). Re-connect before writing: a delta ` +
                    'must be encoded against the fit of the base it will be read with.',
                CODE.BASE_MOVED
            );
        }
    }

    /** Post-condition on every append-only operation: the fit did not move.
     *  A refit re-encodes the whole corpus, which is exactly what this mode
     *  promises not to do behind a caller's back. */
    _assertFitUnchanged(where) {
        const after = fitOf(this.snapshot && this.snapshot.manifest);
        if (this._fit !== after) {
            refuse(
                `git-vector.${where}: the codec fit changed during an append-only write. ` +
                    'That re-encodes every stored vector; run compact() deliberately instead.',
                CODE.REFIT
            );
        }
    }

    _assertWritable(where) {
        if (!this.write) {
            refuse(
                `git-vector.${where}: this connector is read-only. Construct it with { write: true } ` +
                    'to append to the delta sidecar.',
                CODE.READ_ONLY
            );
        }
    }

    _vectorFromMetadata(metadata) {
        if (metadata && isVector(metadata.vector)) return Float32Array.from(metadata.vector);
        return null;
    }

    _stripVector(metadata) {
        if (!metadata || !Object.prototype.hasOwnProperty.call(metadata, 'vector')) return metadata || {};
        const copy = { ...metadata };
        delete copy.vector;
        return copy;
    }

    _embedSync(text) {
        const vector = this._vectorFromMetadata({ vector: isVector(text) ? text : null });
        if (vector) return vector;
        if (!this.embed && !(this.embedder && typeof this.embedder.generate === 'function')) {
            refuse(
                'git-vector: this connector has no embedder. Pass config.embed(text) or config.embedder, ' +
                    'or send a vector instead of text.',
                CODE.NO_EMBEDDER
            );
        }
        const out = this.embed ? this.embed(text) : this.embedder.generate(text);
        if (out && typeof out.then === 'function') {
            refuse(
                'git-vector: the embedder answers asynchronously through the SYNC surface - use addAsync()/searchAsync()',
                CODE.BAD_CONFIG
            );
        }
        return Float32Array.from(out);
    }

    async _embedAsync(text) {
        const vector = this._vectorFromMetadata({ vector: isVector(text) ? text : null });
        if (vector) return vector;
        if (!this.embed && !(this.embedder && typeof this.embedder.generate === 'function')) {
            refuse(
                'git-vector: this connector has no embedder. Pass config.embed(text) or config.embedder, ' +
                    'or send a vector instead of text.',
                CODE.NO_EMBEDDER
            );
        }
        const out = this.embed ? await this.embed(text) : await this.embedder.generate(text);
        return Float32Array.from(out);
    }

    _hits(query, options) {
        const snapshot = this.snapshot;
        if (!snapshot) {
            refuse('git-vector: call connect() (or searchAsync) before the sync search()', CODE.NOT_CONNECTED);
        }
        if (topKOf(options) === 0) return [];
        const vector = isVector(query) ? Float32Array.from(query) : this._embedSync(query);
        try {
            return snapshot.search(vector, topKOf(options));
        } catch (error) {
            fail(`git-vector.search: ${error.message}`, CODE.BAD_FILE, error);
        }
    }

    /** Sync read. Needs a prior `connect()`; an async embedder refuses by name. */
    search(query, options = {}) {
        return this._hits(query, options);
    }

    async searchAsync(query, options = {}) {
        await this._ensure();
        if (topKOf(options) === 0) return [];
        const vector = isVector(query) ? Float32Array.from(query) : await this._embedAsync(query);
        try {
            return this.snapshot.search(vector, topKOf(options));
        } catch (error) {
            fail(`git-vector.searchAsync: ${error.message}`, CODE.BAD_FILE, error);
        }
    }

    /** One append, shared by every write surface. `items` are
     *  `{ id, vector, text?, metadata? }` ready to encode. */
    _append(items, where) {
        this._assertWritable(where);
        if (!this.snapshot) {
            refuse(`git-vector.${where}: call connect() before writing`, CODE.NOT_CONNECTED);
        }
        this._assertBaseUnmoved(where);
        const result = this.snapshot.append(this.path, items, { auto_compact: false });
        this._assertFitUnchanged(where);
        this._baseStat = this._statBase();
        this._deltaBytes = this._statDelta().size;
        return result;
    }

    add(id, text, metadata = {}) {
        const clean = this._stripVector(metadata);
        const vector = this._vectorFromMetadata(metadata) || this._embedSync(text);
        const result = this._append([{ id, vector, text, metadata: clean }], 'add');
        return { ok: true, id, mode: result.mode, delta_bytes: this._deltaBytes, count: result.count };
    }

    async addAsync(id, text, metadata = {}) {
        await this._ensure();
        const clean = this._stripVector(metadata);
        const vector = this._vectorFromMetadata(metadata) || (await this._embedAsync(text));
        const result = this._append([{ id, vector, text, metadata: clean }], 'addAsync');
        return { ok: true, id, mode: result.mode, delta_bytes: this._deltaBytes, count: result.count };
    }

    async addBulk(documents) {
        await this._ensure();
        if (!Array.isArray(documents)) {
            refuse('git-vector.addBulk: documents must be an array', CODE.BAD_CONFIG);
        }
        if (documents.length === 0) return [];
        const items = [];
        for (const document of documents) {
            if (!document || typeof document.id !== 'string' || !document.id) {
                refuse('git-vector.addBulk: every document needs a string id', CODE.BAD_CONFIG);
            }
            const clean = this._stripVector(document.metadata || {});
            const vector =
                this._vectorFromMetadata(document.metadata) ||
                (await this._embedAsync(document.text === undefined ? '' : document.text));
            items.push({ id: document.id, vector, text: document.text, metadata: clean });
        }
        const result = this._append(items, 'addBulk');
        return items.map((item) => ({ ok: true, id: item.id, mode: result.mode, count: result.count }));
    }

    _tombstones(ids, where) {
        this._assertWritable(where);
        if (!this.snapshot) {
            refuse(`git-vector.${where}: call connect() before deleting`, CODE.NOT_CONNECTED);
        }
        this._assertBaseUnmoved(where);
        const existing = new Set(this.snapshot.keys);
        const known = ids.filter((id) => existing.has(id));
        const unknown = ids.filter((id) => !existing.has(id));
        const result = known.length ? this.snapshot.deleteBulk(this.path, known, { auto_compact: false }) : { removed: 0, count: this.snapshot.count };
        this._assertFitUnchanged(where);
        this._baseStat = this._statBase();
        this._deltaBytes = this._statDelta().size;
        return { result, known, unknown };
    }

    delete(id) {
        const { result, known } = this._tombstones([id], 'delete');
        if (!known.length) return { ok: false, success: false, id, error: 'not found', code: 'NOT_FOUND' };
        return { ok: true, id, mode: result.mode, count: result.count };
    }

    async deleteAsync(id) {
        await this._ensure();
        const { result, known } = this._tombstones([id], 'deleteAsync');
        if (!known.length) return { ok: false, success: false, id, error: 'not found', code: 'NOT_FOUND' };
        return { ok: true, id, mode: result.mode, count: result.count };
    }

    async deleteBulk(ids) {
        await this._ensure();
        if (!Array.isArray(ids)) refuse('git-vector.deleteBulk: ids must be an array', CODE.BAD_CONFIG);
        if (ids.length === 0) return [];
        const { result, known, unknown } = this._tombstones(ids, 'deleteBulk');
        return [
            ...known.map((id) => ({ ok: true, id, mode: result.mode, count: result.count })),
            ...unknown.map((id) => ({ ok: false, success: false, id, error: 'not found' }))
        ];
    }

    /** The ONE full rewrite. Folds the delta into the base and drops the
     *  sidecar, so call it deliberately (a release, a merge resolution). */
    compact() {
        this._assertWritable('compact');
        if (!this.snapshot) {
            refuse('git-vector.compact: call connect() before compacting', CODE.NOT_CONNECTED);
        }
        const before = this.baseSha256();
        const fitBefore = this._fit;
        let result;
        try {
            result = this.snapshot.save(this.path);
        } catch (error) {
            fail(`git-vector.compact: ${error.message}`, CODE.IO, error);
        }
        // compact() may legitimately keep the fit (it does: the writer encodes
        // against the loaded manifest). A CHANGED fit here is a refit, and the
        // caller hears it by name instead of finding different codes later.
        this._fit = fitOf(this.snapshot.manifest);
        if (fitBefore !== this._fit) {
            refuse(
                'git-vector.compact: the codec fit changed while compacting. The base was rewritten ' +
                    'with a different quantizer; re-check recall before committing it.',
                CODE.REFIT
            );
        }
        this._baseStat = this._statBase();
        this._deltaBytes = 0;
        return {
            ...result,
            base_sha256_before: before,
            base_sha256_after: this.baseSha256(),
            base_unchanged: before === this.baseSha256()
        };
    }

    status() {
        return this.health();
    }

    close() {
        return { ok: true };
    }
}

function gitVector(config = {}) {
    return new GitVectorConnector(config);
}

// `create` is the factory name lib/vector-modes.js prefers; the class is
// exported too, so either registration path works.
module.exports = {
    GitVectorConnector,
    gitVector,
    create: gitVector,
    formatOf,
    SUPPORTED_FORMATS: { snapshot: SNAPSHOT_MAGICS, delta: DELTA_MAGICS }
};
