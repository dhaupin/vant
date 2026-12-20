/**
 * [vant-vendor] Vendored from dhaupin/mycelium @ 2584986
 * (integrations/vant/lib/connectors/mycelium.js). See
 * lib/vendor/mycelium/VENDOR.json for the hashes and the re-vendor remedy.
 *
 * Local patches, all marked `[vant-vendor]` below: `create` as an alias of the
 * upstream `mycelium(config)` factory, and connect() accepting contract 2 only.
 *
 * Mycelium connector for Vant's VectorStorage.
 *
 * Drop this file into Vant's `lib/connectors/` and attach it as the connector:
 *
 *   const { VectorStorage } = require('../storage/vector');
 *   const { MyceliumConnector } = require('./mycelium');
 *   const store = new VectorStorage({
 *     connector: new MyceliumConnector({ embed, url: 'http://127.0.0.1:8765' })
 *   });
 *
 * The connector is async by design. VectorStorage's sync add/search/delete
 * surfaces refuse it explicitly instead of silently falling back to local data.
 */
/**
 * Mycelium connector for Vant's VectorStorage.
 *
 * Drop this file into Vant's `lib/connectors/` and attach it as the connector:
 *
 *   const { VectorStorage } = require('../storage/vector');
 *   const { MyceliumConnector } = require('./mycelium');
 *   const store = new VectorStorage({
 *     connector: new MyceliumConnector({ embed, url: 'http://127.0.0.1:8765' })
 *   });
 *
 * The connector is async by design. VectorStorage's sync add/search/delete
 * surfaces refuse it explicitly instead of silently falling back to local data.
 */

class MyceliumError extends Error {
    constructor(message, code = 'MYCELIUM_ERROR', retryable = false) {
        super(message);
        this.name = 'MyceliumError';
        this.code = code;
        this.retryable = retryable;
    }
}

class MyceliumConnector {
    constructor(config = {}) {
        this.type = 'mycelium';
        this.url = String(
            config.url || process.env.MYCELIUM_URL || 'http://127.0.0.1:8765'
        ).replace(/\/+$/, '');
        this.token = config.token || process.env.MYCELIUM_SIDECAR_TOKEN || null;
        this.collection =
            config.collection || process.env.MYCELIUM_COLLECTION || null;
        this.embed = config.embed || null;
        this.dim = config.dim || null;
        this.timeoutMs =
            Number.isFinite(config.timeoutMs) && config.timeoutMs > 0
                ? config.timeoutMs
                : 15000;
    }

    getType() {
        return this.type;
    }

    async _request(method, path, body) {
        const headers = { 'Content-Type': 'application/json' };
        if (this.token) headers['X-Mycelium-Token'] = this.token;
        const options = { method, headers };
        let payload = body;
        if (
            payload &&
            method !== 'GET' &&
            this.collection &&
            payload.collection === undefined
        ) {
            payload = { ...payload, collection: this.collection };
        }
        if (payload !== undefined) options.body = JSON.stringify(payload);
        if (typeof AbortSignal !== 'undefined' && AbortSignal.timeout) {
            options.signal = AbortSignal.timeout(this.timeoutMs);
        }

        let response;
        try {
            response = await fetch(this.url + path, options);
        } catch (error) {
            throw new MyceliumError(
                `mycelium sidecar unreachable at ${this.url}: ${error.message}`,
                'MYCELIUM_UNREACHABLE',
                true
            );
        }
        const text = await response.text();
        let parsed = null;
        if (text) {
            try {
                parsed = JSON.parse(text);
            } catch (error) {
                throw new MyceliumError(
                    `mycelium sidecar returned non-JSON: ${text.slice(0, 160)}`,
                    'MYCELIUM_BAD_RESPONSE',
                    false
                );
            }
        }
        if (!response.ok) {
            const detail = parsed && parsed.error ? parsed.error : `HTTP ${response.status}`;
            let code = parsed && parsed.code;
            if (!code) {
                if (response.status === 401 || response.status === 403) {
                    code = 'MYCELIUM_BAD_TOKEN';
                } else if (response.status === 413) {
                    code = 'MYCELIUM_BODY_TOO_LARGE';
                } else {
                    code = 'MYCELIUM_HTTP_ERROR';
                }
            }
            throw new MyceliumError(
                `mycelium sidecar refused ${method} ${path}: ${detail}`,
                code,
                response.status >= 500
            );
        }
        if (parsed && parsed.ok === false) {
            throw new MyceliumError(
                `mycelium sidecar refused ${method} ${path}: ${parsed.error || 'unknown error'}`,
                'MYCELIUM_REFUSED',
                false
            );
        }
        return parsed;
    }

    async connect() {
        try {
            const health = await this._request('GET', '/health');
            if (!health || health.ok !== true || health.service !== 'mycelium') {
                return {
                    connected: false,
                    error: 'the endpoint did not identify as a mycelium sidecar'
                };
            }
            // [vant-vendor] patch 2 (vant#711) - contract 2 only.
            // Upstream accepted 1 or 2. Contract 1 is the older wire: it has no
            // `/get-many`, no `/compare-and-set`, no `/write-batch`, and no
            // per-item `collection` field. A connector that accepts it turns a
            // missing route into a 404 at the moment a caller first needs it,
            // instead of a refusal at connect() that names the version. Vant's
            // lane promises those routes, so it pins the version this tree was
            // tested against.
            if (Number(health.contract) !== MyceliumConnector.SUPPORTED_CONTRACT) {
                throw new MyceliumError(
                    `mycelium sidecar contract ${health.contract} is not supported ` +
                        `(expected ${MyceliumConnector.SUPPORTED_CONTRACT}) - the wire is pinned; ` +
                        're-vendor the reader deliberately to accept a newer contract',
                    'E_MYCELIUM_CONTRACT_UNSUPPORTED',
                    false
                );
            }
            if (health.store && health.store !== 'open') {
                throw new MyceliumError(
                    `mycelium store is ${health.store}`,
                    'MYCELIUM_STORE_NOT_OPEN',
                    true
                );
            }
            if (this.collection && Array.isArray(health.collections)) {
                const current = health.collections.find(
                    (item) => item.name === this.collection
                );
                if (current && current.dim) this.dim = current.dim;
            } else if (health.dim) {
                this.dim = health.dim;
            }
            return { connected: true, ...health };
        } catch (error) {
            return {
                connected: false,
                error: error.message,
                code: error.code || 'MYCELIUM_CONNECT_ERROR',
                hint:
                    'Start the Python sidecar: python3 ' +
                    'integrations/vant/srv/mycelium-sidecar/main.py --path data/index.npz --dim <dim>'
            };
        }
    }

    async _vectorFor(text, metadata = {}, options = {}) {
        const supplied = (metadata && metadata.vector) || options.vector;
        if (supplied) return supplied;
        if (typeof this.embed !== 'function') {
            throw new MyceliumError(
                'mycelium connector needs config.embed(text) or metadata.vector',
                'MYCELIUM_NO_EMBEDDER',
                false
            );
        }
        const vector = await this.embed(text);
        if (!Array.isArray(vector) || vector.length === 0) {
            throw new MyceliumError(
                'the embedder produced no vector',
                'MYCELIUM_BAD_VECTOR',
                false
            );
        }
        if (this.dim && vector.length !== this.dim) {
            throw new MyceliumError(
                `embedder produced ${vector.length}D but the sidecar holds ${this.dim}D`,
                'MYCELIUM_DIM_MISMATCH',
                false
            );
        }
        return vector;
    }

    async addAsync(id, text, metadata = {}) {
        const vector = await this._vectorFor(text, metadata, {});
        const result = await this._request('POST', '/index', {
            items: [{ id: String(id), vector, text, metadata }]
        });
        return { success: true, ok: true, id: String(id), count: result.count };
    }

    add() {
        throw new MyceliumError(
            'vector.add: the Mycelium connector writes asynchronously - use addAsync()',
            'MYCELIUM_ASYNC_ONLY',
            false
        );
    }

    async addBulk(docs) {
        const items = [];
        for (const doc of docs) {
            const vector = await this._vectorFor(doc.text, doc.metadata || {}, {});
            items.push({
                id: String(doc.id),
                vector,
                text: doc.text,
                metadata: doc.metadata || {}
            });
        }
        if (items.length === 0) return { success: true, ok: true, indexed: 0 };
        const result = await this._request('POST', '/index', { items });
        return { success: true, ok: true, indexed: result.indexed, count: result.count };
    }

    async putAsync(item) {
        const vector =
            item.vector ||
            (await this._vectorFor(item.text || '', item.metadata || {}, {}));
        return this._request('POST', '/put', {
            ...item,
            id: String(item.id),
            vector
        });
    }

    async writeBatchAsync(ops) {
        if (!Array.isArray(ops)) {
            throw new MyceliumError(
                'writeBatchAsync needs an array of operations',
                'MYCELIUM_BAD_OPS',
                false
            );
        }
        const prepared = [];
        for (const operation of ops) {
            if (operation.op === 'put' && !operation.vector) {
                prepared.push({
                    ...operation,
                    id: String(operation.id),
                    vector: await this._vectorFor(
                        operation.text || '',
                        operation.metadata || {},
                        {}
                    )
                });
            } else {
                prepared.push({
                    ...operation,
                    id: String(operation.id)
                });
            }
        }
        return this._request('POST', '/write-batch', { ops: prepared });
    }

    async compareAndSetAsync(item) {
        const vector =
            item.vector ||
            (await this._vectorFor(item.text || '', item.metadata || {}, {}));
        return this._request('POST', '/compare-and-set', {
            ...item,
            id: String(item.id),
            vector
        });
    }

    async updateAsync(item) {
        return this._request('POST', '/update', {
            ...item,
            id: String(item.id)
        });
    }

    async deletePrefixAsync(prefix) {
        return this._request('POST', '/delete-prefix', {
            prefix: String(prefix)
        });
    }

    async searchAsync(query, options = {}) {
        const topK = options.topK === undefined ? 5 : Number(options.topK);
        if (!Number.isFinite(topK) || topK < 0) {
            throw new MyceliumError(
                'vector.searchAsync: topK must be a non-negative number',
                'MYCELIUM_BAD_TOP_K',
                false
            );
        }
        if (topK === 0) return [];
        const vector = await this._vectorFor(query, {}, options);
        const body = { vector, top_k: Math.floor(topK) };
        for (const field of [
            'where',
            'prefix',
            'after',
            'before',
            'explain'
        ]) {
            if (options[field] !== undefined) body[field] = options[field];
        }
        const result = await this._request('POST', '/search', body);
        if (options.explain) return result;
        return Array.isArray(result.results) ? result.results : [];
    }

    search() {
        throw new MyceliumError(
            'vector.search: the Mycelium connector searches asynchronously - use searchAsync()',
            'MYCELIUM_ASYNC_ONLY',
            false
        );
    }

    async getAsync(id) {
        return this._request('POST', '/get', { id: String(id) });
    }

    async getManyAsync(ids) {
        if (!Array.isArray(ids)) {
            throw new MyceliumError(
                'getManyAsync needs an array of ids',
                'MYCELIUM_BAD_IDS',
                false
            );
        }
        return this._request('POST', '/get-many', {
            ids: ids.map((id) => String(id))
        });
    }

    async scanAsync(options = {}) {
        return this._request('POST', '/scan', options);
    }

    async countAsync(options = {}) {
        const result = await this._request('POST', '/count', options);
        return result.count;
    }

    async deleteAsync(id) {
        const result = await this._request('POST', '/delete', { id: String(id) });
        return Boolean(result.deleted);
    }

    async deleteManyAsync(ids) {
        if (!Array.isArray(ids)) {
            throw new MyceliumError(
                'deleteManyAsync needs an array of ids',
                'MYCELIUM_BAD_IDS',
                false
            );
        }
        return this._request('POST', '/delete-many', {
            ids: ids.map((id) => String(id))
        });
    }

    async deleteWhereAsync(options = {}) {
        return this._request('POST', '/delete-where', options);
    }

    async deleteRangeAsync(start, end) {
        return this._request('POST', '/delete-range', { start, end });
    }

    delete() {
        throw new MyceliumError(
            'vector.delete: the Mycelium connector deletes asynchronously - use deleteAsync()',
            'MYCELIUM_ASYNC_ONLY',
            false
        );
    }

    async healthAsync() {
        return this._request('GET', '/health');
    }

    async verifyAsync(options = {}) {
        return this._request('POST', '/verify', options);
    }

    async backupAsync(destination, options = {}) {
        if (typeof destination !== 'string' || !destination) {
            throw new MyceliumError(
                'backupAsync needs a destination path',
                'MYCELIUM_BAD_PATH',
                false
            );
        }
        return this._request('POST', '/backup', {
            ...options,
            path: destination
        });
    }

    async callAsync(functionName, args = {}) {
        if (typeof functionName !== 'string' || !functionName) {
            throw new MyceliumError(
                'callAsync needs a function name',
                'MYCELIUM_BAD_FUNCTION',
                false
            );
        }
        if (!args || typeof args !== 'object' || Array.isArray(args)) {
            throw new MyceliumError(
                'callAsync args must be an object',
                'MYCELIUM_BAD_ARGUMENT',
                false
            );
        }
        return this._request('POST', '/call', { function: functionName, args });
    }

    async flushAsync() {
        return this._request('POST', '/flush', {});
    }

    async close() {
        return this.flushAsync();
    }

    async stop() {
        return this._request('POST', '/stop', {});
    }
}

function mycelium(config = {}) {
    return new MyceliumConnector(config);
}

// [vant-vendor] patch 1 - the resolver contract.
// lib/vector-modes.js builds every lane through `create(config)`; upstream
// exports the same factory under the name `mycelium`. One alias, no behaviour
// change.
const create = mycelium;

// (vant#710) The ONE wire version this vendored connector accepts. Exported so
// `vant doctor` prints the same number connect() enforces, never a copy.
MyceliumConnector.SUPPORTED_CONTRACT = 2;

module.exports = { MyceliumConnector, MyceliumError, mycelium, create };
