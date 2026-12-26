/**
 * S3 Connector (0.8.6) — own S3-API client
 * (prd-storage.md "Remote connectors" — the last open prd-storage item)
 * NOTE: this is the S3-API OBJECT-STORAGE connector (S3/R2/MinIO/B2).
 * lib/remote.js is the GIT providers registry — different "remote".
 * Cloudflare R2 needs no separate connector: use provider: 'r2'.
 *
 * ONE implementation for every S3-compatible provider: AWS S3, Cloudflare R2,
 * MinIO, Backblaze B2 all speak the S3 REST API, so the only per-provider
 * variance is the endpoint shape + signing region. No SDK dependency: SigV4
 * is ~40 lines with node:crypto, transport is global fetch (Node >= 18).
 *
 *   const client = require('./connectors/s3').createClient({ provider: 'r2', bucket: 'vant',
 *       accessKeyId: '...', secretAccessKey: '...' });
 *   await client.put('brains/vant/identity.md', '# hello');
 *   const body = await client.get('brains/vant/identity.md'); // string | null
 *   const keys = await client.list('brains/');                 // [{key,size,...}]
 *   await client.delete('brains/vant/identity.md');
 *   await client.stat('brains/vant/identity.md');              // obj | null
 *   const h = await client.headBucket();                       // {ok, status}
 *
 * SECURITY NOTES
 * - Credentials never appear in error messages, logs, or thrown Error text —
 *   errors carry only provider status + a request-id.
 * - Keys are remote-store keys (paths inside the bucket prefix), validated
 *   by _safeKey() BEFORE they touch a URL: no traversal, no protocol junk.
 * - No response body is executed/eval'd anywhere; remote content is data.
 * - fetch does not follow cross-origin redirects with auth re-sending; the
 *   signer only ever targets the configured endpoint (mode 'same-origin').
 */

'use strict';

const crypto = require('crypto');
// (pass 169) Backbone wiring: coded errors — raw throws → VantError.
const errors = require('../error');

// ==================== PROVIDER PRESETS ====================
// One client, four providers. endpoint: {url} template gets
// {bucket} + {region} substitution; url style mirrors how each provider's
// S3 API is addressed. All four use SigV4 with service 's3'.
const PROVIDERS = {
    s3: {
        label: 'Amazon S3',
        endpoint: 'https://{bucket}.s3.{region}.amazonaws.com',
        region: 'us-east-1',
        forcePathStyle: false
    },
    r2: {
        label: 'Cloudflare R2',
        // R2 S3 API: account-scoped host, path-style bucket.
        // Account id is passed as the `region` field (documented quirk).
        endpoint: 'https://{region}.r2.cloudflarestorage.com/{bucket}',
        region: 'auto',
        forcePathStyle: true
    },
    minio: {
        label: 'MinIO (self-hosted)',
        endpoint: 'http://localhost:9000/{bucket}',
        region: 'us-east-1',
        forcePathStyle: true
    },
    b2: {
        label: 'Backblaze B2 (S3 API)',
        endpoint: 'https://{region}.backblazeb2.com/{bucket}',
        region: null, // required: B2 S3 endpoint region (e.g. us-west-004)
        forcePathStyle: true
    }
};

// Remote keys are bucket-relative path-ish segments. Tight charset (PRD
// standard #5): alnum start, then alnum + . _ - / (no spaces, no '..' seq,
// no leading slash). Validated BEFORE any URL interpolation.
const KEY_RE = /^[a-zA-Z0-9][a-zA-Z0-9._/-]*$/;

function _safeKey(key) {
    if (typeof key !== 'string' || key.length === 0 || key.length > 1024) {
        throw new errors.VantError('EREMOTE: invalid remote key (empty/too long)', { code: errors.CODES.VAF_INPUT_INVALID });
    }
    if (!KEY_RE.test(key)) {
        throw new errors.VantError('EREMOTE: invalid remote key charset', { code: errors.CODES.VAF_INPUT_INVALID });
    }
    const parts = key.split('/');
    for (const p of parts) {
        if (p === '.' || p === '..') {
            throw new errors.VantError('EREMOTE: remote key traversal blocked', { code: errors.CODES.SECURITY_PATH_TRAVERSAL });
        }
    }
    return key.replace(/\/+$/, '');
}

function _resolveEndpoint(provider, bucket, region) {
    const preset = PROVIDERS[provider];
    const r = region || preset.region;
    if (!r) {
        throw new errors.VantError('EREMOTE: ' + provider + ' requires a region/endpoint id', { code: errors.CODES.CONFIG_MISSING });
    }
    const url = preset.endpoint
        .replace(/\{bucket\}/g, encodeURIComponent(bucket))
        .replace(/\{region\}/g, encodeURIComponent(r));
    return { url, region: r };
}

// ==================== SIGV4 ====================
function _sha256hex(data) {
    return require('../../lib/hash').sha256(data); // (Wave C)
}

function _hmac(key, data) {
    return crypto.createHmac('sha256', key).update(data).digest();
}

function _amzDate(d) {
    return d.toISOString().replace(/[:-]|\.\d{3}/g, ''); // YYYYMMDDTHHMMSSZ
}

/**
 * Sign an S3 request with AWS Signature V4 (unsigned payload variant —
 * the TLS channel carries the body; every S3-compatible provider accepts
 * x-amz-content-sha256: UNSIGNED-PAYLOAD).
 * Returns headers; NEVER includes credentials in any error path.
 */
function _sign(method, urlStr, headers, body, creds, region, date) {
    const url = new URL(urlStr);
    const amzDate = _amzDate(date);
    const dateStamp = amzDate.slice(0, 8);

    headers = { ...headers };
    headers['x-amz-date'] = amzDate;
    headers['x-amz-content-sha256'] = 'UNSIGNED-PAYLOAD';
    headers['host'] = url.host;

    // Canonical query: sorted, uri-encoded
    const params = [...url.searchParams.entries()].map(([k, v]) => [
        encodeURIComponent(k).replace(/[!'()*]/g, c => '%' + c.charCodeAt(0).toString(16).toUpperCase()),
        encodeURIComponent(v).replace(/[!'()*]/g, c => '%' + c.charCodeAt(0).toString(16).toUpperCase())
    ]).sort((a, b) => (a[0] < b[0] ? -1 : 1));

    const canonicalUri = url.pathname.replace(/[!'()*]/g,
        c => '%' + c.charCodeAt(0).toString(16).toUpperCase());

    const signedHeaderNames = Object.keys(headers).map(h => h.toLowerCase()).sort();
    const signedHeaders = signedHeaderNames.join(';');
    const canonicalHeaders = signedHeaderNames
        .map(h => h + ':' + String(headers[h]).trim() + '\n').join('');

    const canonicalRequest = [
        method.toUpperCase(),
        canonicalUri,
        params.map(p => p[0] + '=' + p[1]).join('&'),
        canonicalHeaders,
        signedHeaders,
        'UNSIGNED-PAYLOAD'
    ].join('\n');

    const scope = [dateStamp, region, 's3', 'aws4_request'].join('/');
    const stringToSign = [
        'AWS4-HMAC-SHA256',
        amzDate,
        scope,
        _sha256hex(canonicalRequest)
    ].join('\n');

    const kDate = _hmac('AWS4' + creds.secretAccessKey, dateStamp);
    const kRegion = _hmac(kDate, region);
    const kService = _hmac(kRegion, 's3');
    const kSigning = _hmac(kService, 'aws4_request');
    const signature = crypto.createHmac('sha256', kSigning).update(stringToSign).digest('hex');

    headers['authorization'] = 'AWS4-HMAC-SHA256 Credential=' + creds.accessKeyId +
        '/' + scope + ', SignedHeaders=' + signedHeaders + ', Signature=' + signature;
    return headers;
}

// ==================== CLIENT ====================
/**
 * Create an S3-compatible client.
 * @param {object} options
 *   provider       's3' | 'r2' | 'minio' | 'b2' (default 's3')
 *   bucket         required
 *   accessKeyId    required
 *   secretAccessKey required
 *   region         per-provider (see presets; required for 'b2')
 *   endpoint       full URL override (self-hosted MinIO/other S3 API)
 *   prefix         key prefix applied to every op (default '')
 *   timeoutMs      per-request timeout (default 15000), active through body reads
 *   maxBodyBytes   response body cap (default 32 MiB), enforced while reading
 */
function createClient(options = {}) {
    const provider = options.provider || 's3';
    const preset = PROVIDERS[provider];
    if (!preset) {
        throw new errors.VantError('EREMOTE: unknown provider "' + provider + '" (known: ' +
            Object.keys(PROVIDERS).join(', ') + ')', { code: errors.CODES.CONFIG_INVALID });
    }
    const bucket = options.bucket;
    if (!bucket || typeof bucket !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(bucket)) {
        throw new errors.VantError('EREMOTE: invalid bucket name', { code: errors.CODES.VAF_INPUT_INVALID });
    }
    const accessKeyId = options.accessKeyId;
    const secretAccessKey = options.secretAccessKey;
    if (!accessKeyId || !secretAccessKey) {
        throw new errors.VantError('EREMOTE: missing accessKeyId / secretAccessKey', { code: errors.CODES.CONFIG_MISSING });
    }
    if (options.sessionToken && typeof options.sessionToken !== 'string') {
        throw new errors.VantError('EREMOTE: invalid sessionToken', { code: errors.CODES.VAF_INPUT_INVALID });
    }

    let base;
    if (options.endpoint) {
        if (!/^https?:\/\//i.test(options.endpoint)) {
            throw new errors.VantError('EREMOTE: endpoint must be an http(s) URL', { code: errors.CODES.VAF_INPUT_INVALID });
        }
        base = options.endpoint.replace(/\/+$/, '') + '/' + encodeURIComponent(bucket);
    } else {
        base = _resolveEndpoint(provider, bucket, options.region).url;
    }
    const region = options.region || preset.region || 'us-east-1';
    const prefix = options.prefix ? _safeKey(options.prefix) + '/' : '';
    const timeoutMs = Number.isFinite(options.timeoutMs) ? options.timeoutMs : 15000;
    const maxBodyBytes = Number.isFinite(options.maxBodyBytes) && options.maxBodyBytes > 0
        ? options.maxBodyBytes : 32 * 1024 * 1024;

    /** Keep the request timer/signal tied to body consumption and cap the
     * bytes read. _request used to clear the timer at response headers, so a
     * stalled GET body could hang forever and an unbounded body had no cap. */
    function _boundedResponse(res, ctrl, timer) {
        if (!res.body) {
            clearTimeout(timer);
            return res;
        }
        const reader = res.body.getReader();
        let total = 0;
        let settled = false;
        const settle = () => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
        };
        const stream = new ReadableStream({
            async pull(controller) {
                try {
                    const { done, value } = await reader.read();
                    if (done) {
                        settle();
                        controller.close();
                        return;
                    }
                    if (!value || value.byteLength === 0) return;
                    total += value.byteLength;
                    if (total > maxBodyBytes) {
                        settle();
                        try { await reader.cancel(); } catch (e) { /* already closed */ }
                        controller.error(new errors.VantError(
                            'EREMOTE: response body exceeds ' + maxBodyBytes + ' bytes',
                            { code: errors.CODES.API_RESPONSE_ERROR }));
                        return;
                    }
                    controller.enqueue(value);
                } catch (e) {
                    settle();
                    if (ctrl.signal.aborted) {
                        controller.error(new errors.VantError('EREMOTE: read failed (timeout)',
                            { code: errors.CODES.NETWORK_TIMEOUT, retryable: true }));
                    } else {
                        controller.error(new errors.VantError('EREMOTE: read failed (network)',
                            { code: errors.CODES.REMOTE_CONN_FAILED, retryable: true }));
                    }
                }
            },
            cancel(reason) {
                settle();
                return reader.cancel(reason).catch(() => {});
            }
        });
        return new Response(stream, { status: res.status, statusText: res.statusText, headers: res.headers });
    }

    // key === null addresses the BUCKET ROOT (ListObjects); every other
    // key is an object key, validated before it touches the URL.
    //
    // (round 67) `allowMissing` is the ONE thing that separates "the object is
    // not there" from "the bucket is not there". A 404 used to be normalized
    // for EVERY method, so a PUT into a missing bucket (S3 answers NoSuchBucket
    // with 404) resolved `put()` as TRUE - a refused write reported as landed -
    // and a bucket-root GET (list) answered `[]` - a refused read reported as
    // an empty corpus. Only a read of one KEY and a delete of one KEY may read
    // 404 as absence.
    async function _request(method, key, { query, body, headers, allowMissing = false } = {}) {
        const k = key === null ? '/' : _safeKey(key);
        const url = base + (key === null ? '/' : '/' + k.split('/').map(encodeURIComponent).join('/')) +
            (query ? '?' + new URLSearchParams(query).toString() : '');

        const h = { ...headers };
        if (body !== undefined) {
            h['content-length'] = String(Buffer.byteLength(body));
        }
        if (options.sessionToken) {
            h['x-amz-security-token'] = options.sessionToken;
        }
        const signed = _sign(method, url, h, body,
            { accessKeyId, secretAccessKey }, region, new Date());

        const ctrl = new AbortController();
        const timer = setTimeout(() => ctrl.abort(), timeoutMs);
        let res;
        try {
            res = await fetch(url, {
                method,
                headers: signed,
                body: body !== undefined ? body : undefined,
                signal: ctrl.signal,
                redirect: 'error'
            });
        } catch (e) {
            clearTimeout(timer);
            const reason = e && e.name === 'AbortError' ? 'timeout' : 'network';
            throw new errors.VantError('EREMOTE: ' + method + ' failed (' + reason + ')',
                { code: reason === 'timeout' ? errors.CODES.NETWORK_TIMEOUT : errors.CODES.REMOTE_CONN_FAILED, retryable: true });
        }

        const discardBody = () => {
            clearTimeout(timer);
            try {
                if (res.body) res.body.cancel().catch(() => {});
            } catch (e) { /* body already closed */ }
        };

        if (res.status === 404) {
            if (allowMissing) {
                discardBody();
                return null; // the KEY is absent (get/stat/delete)
            }
            discardBody();
            throw new errors.VantError('EREMOTE: ' + method + ' ' + k + ' -> HTTP 404 (no such bucket/key for this method)',
                { code: errors.CODES.API_RESPONSE_ERROR, statusCode: 404 });
        }
        if (res.status === 403) {
            discardBody();
            throw new errors.VantError('EREMOTE: access denied (check credentials/bucket policy)', { code: errors.CODES.CAPABILITY_DENIED, statusCode: 403 });
        }
        if (res.status === 401) {
            discardBody();
            throw new errors.VantError('EREMOTE: unauthorized (bad credentials)', { code: errors.CODES.GITHUB_AUTH, statusCode: 401 });
        }
        if (res.status >= 400) {
            let rid = '';
            try { rid = res.headers.get('x-amz-request-id') || ''; } catch (e) { /* ignore */ }
            discardBody();
            throw new errors.VantError('EREMOTE: ' + method + ' ' + k + ' -> HTTP ' + res.status +
                (rid ? ' (' + rid + ')' : ''), { code: errors.CODES.API_RESPONSE_ERROR, statusCode: res.status });
        }
        // Only GET carries a body any caller reads. HEAD/PUT/DELETE answers are
        // empty or ignored: release the timer and the socket body now.
        if (method === 'HEAD' || method === 'PUT' || method === 'DELETE') {
            discardBody();
            return res;
        }
        return _boundedResponse(res, ctrl, timer);
    }

    return {
        provider,
        bucket,
        prefix,

        /** PUT an object (string or Buffer). opts.contentType sets Content-Type. */
        async put(key, content, opts = {}) {
            const body = Buffer.isBuffer(content) ? content : Buffer.from(String(content), 'utf8');
            const headers = opts.contentType ? { 'content-type': String(opts.contentType) } : {};
            // A write never reads 404 as "nothing to do": no such bucket is a
            // refusal, and put() must not answer true for it.
            await _request('PUT', key, { body, headers, allowMissing: false });
            // (pass 169) External-I/O audit: writes land in the ledger
            // (key only — never body/credential material).
            try { require('../audit').log('s3:put', { provider, bucket, key }); } catch (e) { /* audit never blocks I/O */ }
            return true;
        },

        /** GET an object as utf8 string, or null when missing. */
        async get(key) {
            const res = await _request('GET', key, { allowMissing: true });
            if (!res) return null;
            return res.text();
        },

        /** GET as Buffer (binary-safe), or null when missing. */
        async getBuffer(key) {
            const res = await _request('GET', key, { allowMissing: true });
            if (!res) return null;
            return Buffer.from(await res.arrayBuffer());
        },

        /** HEAD an object → {key,size,etag,lastModified} | null. */
        async stat(key) {
            const res = await _request('HEAD', key, { allowMissing: true });
            if (!res) return null;
            return {
                key,
                size: Number(res.headers.get('content-length') || 0),
                etag: res.headers.get('etag') || null,
                lastModified: res.headers.get('last-modified') || null
            };
        },

        /**
         * List keys under (prefix + sub). Flat (Delimiter=/) by default —
         * matches FileStorage.list's shallow semantics. Returns
         * [{key,size,etag}] (no keys, null on 404-shaped empties).
         */
        async list(sub) {
            const q = {};
            if (sub) q['list-type'] = '2';
            const p = prefix + (sub ? _safeKey(sub) : '');
            q['prefix'] = p;
            if (sub) q['delimiter'] = '/';
            // ListObjects is a BUCKET-root GET: the old 'x' key sent
            // GET <bucket>/x?prefix=... - a GetObject on a key named "x"
            // (404 -> [] on every real S3/R2/MinIO; an object that really
            // was named "x" got parsed as a listing).
            // A listing is a bucket-root READ: 404 is NoSuchBucket, not an
            // empty bucket, and a 200 that is not a ListBucketResult (a proxy
            // page, an empty body) is not "no keys".
            const res = await _request('GET', null, { query: q, allowMissing: false });
            const xml = String(await res.text());
            if (!/<ListBucketResult[\s>]/.test(xml)) {
                throw new errors.VantError('EREMOTE: list answered 200 without a ListBucketResult body',
                    { code: errors.CODES.API_RESPONSE_ERROR, statusCode: 200 });
            }
            return _parseListXml(xml, p);
        },

        /** DELETE an object. True=deleted, false=missing. */
        async delete(key) {
            const res = await _request('DELETE', key, { allowMissing: true });
            try { require('../audit').log('s3:delete', { provider, bucket, key }); } catch (e) { /* audit never blocks I/O */ }
            return res !== null; // 404 → false, 204 → true
        },

        /** Verify the bucket is reachable + creds accepted (HEAD bucket). */
        async headBucket() {
            const url = base + '/?x-check=1';
            const signed = _sign('HEAD', url, {}, undefined,
                { accessKeyId, secretAccessKey }, region, new Date());
            const ctrl = new AbortController();
            const timer = setTimeout(() => ctrl.abort(), timeoutMs);
            try {
                const res = await fetch(url, {
                    method: 'HEAD', headers: signed,
                    signal: ctrl.signal, redirect: 'error'
                });
                if (res.status === 200) return { ok: true, status: 200, provider };
                if (res.status === 404) return { ok: false, status: 404, provider, error: 'bucket not found' };
                if (res.status === 403) return { ok: false, status: 403, provider, error: 'access denied' };
                if (res.status === 401) return { ok: false, status: 401, provider, error: 'unauthorized' };
                return { ok: false, status: res.status, provider, error: 'HTTP ' + res.status };
            } catch (e) {
                const reason = e && e.name === 'AbortError' ? 'timeout' : 'network';
                return { ok: false, status: 0, provider, error: reason };
            } finally {
                clearTimeout(timer);
            }
        },

        /** Small self-test: put/get/delete round-trip on a probe key. */
        async test() {
            const probe = 'vant-connectivity-probe-' + Date.now();
            try {
                await this.put(probe, 'vant-probe');
                const got = await this.get(probe);
                if (got !== 'vant-probe') {
                    return { ok: false, error: 'probe round-trip mismatch' };
                }
                return { ok: true };
            } catch (e) {
                return { ok: false, error: e.message };
            } finally {
                try { await this.delete(probe); } catch (e) { /* best effort */ }
            }
        }
    };
}

/**
 * Parse a ListObjectsV2 XML body into [{key, size?, etag?}]. Shared by the
 * client's list() and the Cloudflare connector delegation (DI for tests).
 * p = the request prefix — the marker object equal to the prefix is skipped.
 */
function _parseListXml(xml, p) {
    // Walk each <Contents>/<CommonPrefixes> ELEMENT on its own. The old
    // single regex matched any <Key>|<Prefix> and then lazily scanned
    // FORWARD for <Size>/<ETag>, so the response's top-level <Prefix>
    // (always present in ListObjectsV2, before the first <Contents>)
    // swallowed the first object's Key - every listing dropped its first
    // entry - and a CommonPrefix borrowed the next object's Size/ETag.
    const out = [];
    const block = /<(Contents|CommonPrefixes)>([\s\S]*?)<\/\1>/g;
    const field = (body, tag) => {
        const f = new RegExp('<' + tag + '>([^<]*)</' + tag + '>').exec(body);
        return f ? f[1] : undefined;
    };
    let m;
    while ((m = block.exec(String(xml))) !== null) {
        const raw = field(m[2], m[1] === 'Contents' ? 'Key' : 'Prefix');
        if (raw === undefined) continue;
        let k;
        try { k = decodeURIComponent(raw); } catch (e) { k = raw; }
        if (!k || k === p) continue;
        const item = { key: k };
        if (m[1] === 'Contents') {
            const size = field(m[2], 'Size');
            const etag = field(m[2], 'ETag');
            if (size !== undefined && /^\d+$/.test(size)) item.size = Number(size);
            if (etag !== undefined) item.etag = etag;
        }
        out.push(item);
    }
    return out;
}

// ==================== REMOTE TRANSPORT ADOPTION (Wave F) ====================
// The SigV4 client rides the shared RemoteTransport ceremony: auth() is the
// ONE credential door (options are captured in the closure, never instance
// fields — redaction by construction), and the classify/retry policy is
// inherited from lib/remote-transport (the git-injection security template
// generalized). createClient still exists unchanged for direct users.
const { RemoteTransport, refLike: _rtRefLike, secretLike: _rtSecretLike } = require('../remote-transport');
class S3Transport extends RemoteTransport {
    // Wire shape matches createClient's options contract; captured in the
    // closure so secretAccessKey never becomes an instance field.
    constructor(opts = {}) {
        super({ name: 's3', retryPolicy: opts.retryPolicy });
        const _accessKeyId = opts.accessKeyId;
        const _secretAccessKey = opts.secretAccessKey;
        this._opts = {
            provider: opts.provider,
            bucket: opts.bucket,
            region: opts.region,
            endpoint: opts.endpoint,
            prefix: opts.prefix,
            sessionToken: opts.sessionToken,
            timeoutMs: opts.timeoutMs
        };
        this._keys = () => ({ accessKeyId: _accessKeyId, secretAccessKey: _secretAccessKey });
    }

    auth() {
        // The one door: returns the SigV4 credential pair (scoped to this
        // closure), or null if not configured — callers check.
        const k = this._keys();
        if (!k.accessKeyId || !k.secretAccessKey) return null;
        return { accessKeyId: k.accessKeyId, secretAccessKey: k.secretAccessKey, sessionToken: this._opts.sessionToken || null };
    }

    async push(ref, payload, requestOpts) {
        // The shared ceremony wraps SigV4 pushes: same classify/retry, one
        // credential door, validators pre-applied (fail-closed before wire).
        const bucketRef = _rtRefLike(ref, 's3 key prefix');
        _rtSecretLike(payload ? String(payload.__lencheck || payload.length || 'x') : '', 'empty payload');
        return this._run(async (token) => {
            const client = createClient({ ...this._opts, ...token });
            const body = typeof payload === 'string' ? payload : JSON.stringify(payload);
            await client.put(bucketRef, body, requestOpts);
            return { ok: true, ref: bucketRef, bytes: Buffer.byteLength(body) };
        });
    }

    async pull(ref, requestOpts) {
        const bucketRef = _rtRefLike(ref, 's3 key prefix');
        return this._run(async (token) => {
            const client = createClient({ ...this._opts, ...token });
            const content = await client.get(bucketRef, requestOpts);
            return { ok: content !== null, ref: bucketRef, content };
        });
    }

    async verify(localDigest, key) {
        // Honest verification: compare the REMOTE object's digest as we can
        // compute it (ETag proxy is NOT proof for multipart uploads) — so a
        // remote we cannot digest-verify reports FALSE, never blessed.
        try {
            this._verifyCount++; // honesty counter from the base class
            const client = createClient(this._opts);
                        await client.stat(key);
            // Without server-side sha256 we cannot assert integrity — say so.
            return false;
        } catch (e) { return false; }
    }
}

// ==================== EXPORTS ====================
module.exports = {
    PROVIDERS,
    createClient,
    // (Wave F) the RemoteTransport adopter
    S3Transport,
    // exposed for tests (S3-API correctness relies on exact canonical bytes)
    _sign,
    _safeKey,
    _resolveEndpoint,
    _parseListXml
};
