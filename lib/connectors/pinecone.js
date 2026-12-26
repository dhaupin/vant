/**
 * Vector Connector Interface
 * Base class for external vector databases (Pinecone, Qdrant, Weaviate)
 *
 * Usage:
 *   const { PineconeConnector } = require('./pinecone');
 *   const connector = new PineconeConnector({ apiKey: process.env.PINECONE_API_KEY });
 *
 * Environment:
 *   PINECONE_API_KEY - Your Pinecone API key
 *   PINECONE_ENV    - Environment (e.g., 'us-west1-gcp')
 *   PINECONE_INDEX  - Index name
 */const errors = require('../error');
// (connector query truth) response-shape validation for the API bodies.
const wire = require('./wire');

// (connectors body walk) A Pinecone host is `https://<environment>.pinecone.io`.
// The environment is a LABEL, but it arrives from config / PINECONE_ENV and the
// old code pasted it straight into the HOST: `PINECONE_ENV=evil.example.com/`
// built `https://evil.example.com/.pinecone.io`, so every request - and the
// Api-Key header with it - left for an arbitrary host. That is a credential
// exfiltration door, and the SSRF wall never saw it because the URL was the
// caller's own trusted string. Charset-metered, a label can never contain the
// `.` `/` `@` or `:` that moves a host (the shape _safeKey gives an S3 key).
const HOST_LABEL_RE = /^[a-z0-9][a-z0-9-]*$/i;
// The index rides a PATH segment (`/indexes/<index>`), so a value carrying
// `?`, `#` or a `..` segment addresses another API surface while the Api-Key
// rides along on the same host.
const PATH_SEGMENT_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/;

function _safeLabel(value, what) {
    if (typeof value !== 'string' || value.length === 0 || value.length > 128 || !HOST_LABEL_RE.test(value)) {
        throw new errors.VantError('Pinecone ' + what + ' must be a plain host label (a-z, 0-9, -)', { code: errors.CODES.CONFIG_INVALID });
    }
    return value;
}

function _safeSegment(value, what) {
    if (typeof value !== 'string' || value.length === 0 || value.length > 256
        || !PATH_SEGMENT_RE.test(value) || value.includes('..')) {
        throw new errors.VantError('Pinecone ' + what + ' must be a path segment (a-z, 0-9, . _ -)', { code: errors.CODES.CONFIG_INVALID });
    }
    return value;
}

class VectorConnector {
    constructor(config = {}) {
        this.config = config;
        this.type = 'vector';
    }


    getType() {
        return this.type;
    }

    async connect() {
        throw new errors.VantError('VectorConnector.connect not implemented', { code: errors.CODES.NOT_IMPLEMENTED });
    }

    async add(id, text, _metadata = {}) {
        throw new errors.VantError('VectorConnector.add not implemented', { code: errors.CODES.NOT_IMPLEMENTED });
    }

    async search(query, _options = {}) {
        throw new errors.VantError('VectorConnector.search not implemented', { code: errors.CODES.NOT_IMPLEMENTED });
    }

    async delete(_id) {
        throw new errors.VantError('VectorConnector.delete not implemented', { code: errors.CODES.NOT_IMPLEMENTED });
    }

    async close() {
        throw new errors.VantError('VectorConnector.close not implemented', { code: errors.CODES.NOT_IMPLEMENTED });
    }
}

/**
 * Pinecone Connector
 * Full integration with Pinecone REST API
 * @param {object} config - { apiKey, environment, index, namespace }
 */
class PineconeConnector extends VectorConnector {
    constructor(config = {}) {
        super(config);
        this.type = 'pinecone';
        // Fail at construction when a value WAS provided: a bad label is a
        // configuration error, not something to discover at the first write.
        this.environment = config.environment
            ? _safeLabel(config.environment, 'environment')
            : process.env.PINECONE_ENV;
        this.index = config.index
            ? _safeSegment(config.index, 'index')
            : (process.env.PINECONE_INDEX || 'default');
        this.namespace = config.namespace || null;
        this._client = null;
    }

    _getClient() {
        if (this._client) return this._client;

        const apiKey = this.config.apiKey || process.env.PINECONE_API_KEY;
        if (!apiKey) {
            throw new errors.VantError('PINECONE_API_KEY is required', { code: errors.CODES.CONFIG_MISSING });
        }
        if (!this.environment) {
            throw new errors.VantError('PINECONE_ENV (the index environment label) is required', { code: errors.CODES.CONFIG_MISSING });
        }
        // Re-validated here, not only in the constructor: the environment may
        // have arrived from the ENV after construction. The host is derived from
        // a metered label, so it can only ever be `*.pinecone.io` - which is why
        // this connector can keep the plain fetch below (the SSRF wall's job is
        // done at the hostname) instead of routing through lib/network.fetch.
        const environment = _safeLabel(this.environment, 'environment');
        // Pinned back onto the instance so every caller's `/indexes/${this.index}`
        // path interpolation carries the METERED value (see PATH_SEGMENT_RE).
        this.index = _safeSegment(this.index, 'index');

        const baseUrl = `https://${environment}.pinecone.io`;
        // (connector query truth) Two facts this wire used to drop:
        //   1. a 200 whose body carries `{ error: ... }` (Pinecone answers its
        //      API-level refusals that way) returned normally, so search()
        //      mapped a missing `matches` to `[]` - a refused query stored as
        //      "zero hits", indistinguishable from an empty corpus;
        //   2. a 200 whose body is not JSON was `res.json().catch(() => null)`,
        //      i.e. null, which then read as an empty answer too.
        // Both are refusals now, and the socket is bounded: the bare global
        // fetch had NO deadline, so a hung Pinecone hung the caller.
        const timeoutMs = Number.isFinite(this.config.timeoutMs) && this.config.timeoutMs > 0
            ? this.config.timeoutMs
            : 15000;
        this._client = {
            apiKey,
            baseUrl,
            timeoutMs,
            async _request(method, path, body = null) {
                const headers = {
                    'Api-Key': apiKey,
                    'Content-Type': 'application/json'
                };
                // Refuse redirects: the Api-Key header rides every request, and a
                // 3xx to another origin would replay it unless fetch is told no.
                const opts = { method, headers, redirect: 'manual' };
                if (body) opts.body = JSON.stringify(body);
                // AbortSignal.timeout exists on node 18+; guarded so a stripped
                // runtime still sends the request rather than throwing here.
                if (typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function') {
                    opts.signal = AbortSignal.timeout(timeoutMs);
                }

                const res = await fetch(`${baseUrl}${path}`, opts);
                if (res.type === 'opaqueredirect' || (typeof res.status === 'number' && res.status >= 300 && res.status < 400)) {
                    throw new errors.VantError(`Pinecone API answered a redirect (${res.status}); refusing to follow it with the Api-Key header`, { code: errors.CODES.API_RESPONSE_ERROR, statusCode: res.status });
                }
                if (!res.ok) {
                    const err = await res.text();
                    throw new errors.VantError(`Pinecone API error: ${res.status} - ${err}`, { code: errors.CODES.API_RESPONSE_ERROR, statusCode: res.status });
                }
                const text = typeof res.text === 'function' ? await res.text() : '';
                if (!text) return null; // 204 / empty body: no payload, not a failure
                let parsed;
                try {
                    parsed = JSON.parse(text);
                } catch (e) {
                    throw new errors.VantError('Pinecone answered 200 with a body that is not JSON: ' + String(text).slice(0, 120), { code: errors.CODES.API_RESPONSE_ERROR, statusCode: res.status });
                }
                // An API-level refusal rides a 200. Name it here, once, so no
                // caller can read the missing payload as an empty answer.
                if (parsed && typeof parsed === 'object' && parsed.error) {
                    const detail = typeof parsed.error === 'string' ? parsed.error : (parsed.error.message || JSON.stringify(parsed.error));
                    throw new errors.VantError('Pinecone refused the request: ' + String(detail).slice(0, 300), { code: errors.CODES.API_RESPONSE_ERROR, statusCode: res.status });
                }
                return parsed;
            }
        };
        return this._client;
    }

    async connect() {
        const apiKey = this.config.apiKey || process.env.PINECONE_API_KEY;
        if (!apiKey) {
            return {
                connected: false,
                error: 'PINECONE_API_KEY Required',
                hint: 'Set PINECONE_API_KEY env var or pass { apiKey: "..." } in config'
            };
        }

        try {
            // Test connection by fetching index info
            const client = this._getClient();
            await client._request('GET', `/indexes/${this.index}`);
            return {
                connected: true,
                environment: this.environment,
                index: this.index
            };
        } catch (err) {
            return {
                connected: false,
                error: err.message,
                hint: `Check that index "${this.index}" exists in "${this.environment}"`
            };
        }
    }

    async add(id, text, metadata = {}) {
        const client = this._getClient();

        // Embed text using config embedding function or placeholder
        let vector = metadata.vector;
        if (!vector && this.config.embed) {
            vector = await this.config.embed(text);
        }
        if (!vector) {
            return { success: false, ok: false, error: 'No vector provided and no embed function configured' };
        }

        const record = {
            id: String(id),
            values: vector,
            metadata: { text, ...metadata }
        };

        if (this.namespace) record.namespace = this.namespace;

        try {
            await client._request('POST', `/vectors/upsert`, {
                vectors: [record],
                namespace: this.namespace
            });
            return { success: true, ok: true, id };
        } catch (err) {
            return { success: false, ok: false, error: err.message };
        }
    }

    async search(query, options = {}) {
        const client = this._getClient();
        const topK = options.topK || 10;

        // Get query vector
        let vector = options.vector;
        if (!vector && this.config.embed) {
            vector = await this.config.embed(query);
        }
        if (!vector) {
            return { ok: false, results: null, error: 'No query vector provided and no embed function configured' };
        }

        try {
            const response = await client._request('POST', `/query`, {
                vector,
                topK,
                namespace: this.namespace,
                includeMetadata: true,
                includeValues: options.includeValues || false
            });
            // A query answer is `{ matches: [...] }`. Missing matches and an
            // empty match list look the same to `(x || [])`, so an answer that
            // is not that shape is a refusal: "no results" must mean the
            // service said so, not that the body was unreadable.
            const body = wire.jsonBody(response, 'Pinecone query');
            if (body.matches !== undefined && !Array.isArray(body.matches)) {
                throw new errors.VantError('Pinecone query answered a non-array matches field (' + typeof body.matches + ')', { code: errors.CODES.API_RESPONSE_ERROR });
            }

            const results = (body.matches || []).map(match => ({
                id: match.id,
                score: match.score,
                text: match.metadata?.text,
                metadata: match.metadata
            }));

            return { ok: true, results };
        } catch (err) {
            // `results: null` (not []) and `ok: false`: a caller can tell a
            // failed query from an empty corpus without parsing the message.
            return { ok: false, results: null, error: err.message };
        }
    }

    async delete(id) {
        const client = this._getClient();

        try {
            await client._request('POST', `/vectors/delete`, {
                ids: [String(id)],
                namespace: this.namespace
            });
            return { success: true, ok: true };
        } catch (err) {
            return { success: false, ok: false, error: err.message };
        }
    }

    async close() {
        this._client = null;
        return { closed: true };
    }
}

module.exports = {
    VectorConnector,
    PineconeConnector
};