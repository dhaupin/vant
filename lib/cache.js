const errors = require('./error');
/**
 * Vant Cache (v0.8.6)
 * Unified in-memory cache, compression, and buffer pool
 * WITH EVENT EMISSIONS - cache operations emit for reactivity
 *
 * MERGED: memoize.js + cache.js + compression.js + pool.js
 *
 * Usage (class-only surface — the 0.8.6 cache refactor removed the
 * module-level defaultCache singleton; there is NO cache.set/get on
 * the module exports):
 *   const { Cache } = require('./cache');
 *   const cache = new Cache({ maxSize: 50, defaultTTL: 30000 });
 *   cache.set('key', value, { ttl: 60000 });
 *   const value = cache.get('key');
 *   const compressed = cache.compress(data);
 *
 * Callers construct their own instance; two Cache instances never
 * share state.
 *
 * BOUNDS (vant#619): two ceilings, whichever trips first. maxSize (entries)
 * and maxBytes (stored size). A set() that would cross either one evicts the
 * least recently used entries until both accept the new value, and a value that can never
 * fit under maxBytes is refused. `bounds()` reports the current bytes, the
 * ceilings, the peak and the eviction counters. `stats()` keeps its old
 * shape: it answers the hit/miss census, not the memory ceiling.
 */

require('path');
const zlib = require('zlib');

// (vant#619) THE DEFAULTS. 32 MiB of stored values and 64 buffer pools are
// generous for the callers in lib/ (brain, network, tmp, vant) and small
// enough that a runaway producer hits a wall instead of the OOM killer.
const DEFAULT_MAX_BYTES = 32 * 1024 * 1024;
const DEFAULT_MAX_POOLS = 64;

// (vant#619) One value may not use the whole cache, or a single set() would
// evict every other entry to make room. Was a bare local in _set(); it is a
// module constant now so docs/operations/bounds.md can name the same number.
const MAX_VALUE_SIZE = 10 * 1024 * 1024;

// (round-25) THE COMPRESSION MARKER. A compressed body is stored as a PREFIXED
// string instead of bare base64, because get() used to GUESS from the
// alphabet: any payload that happened to be all base64 characters (an
// already-gzipped buffer, a digest, a signature) was gunzipped on the way
// out, so the caller got back bytes it never stored - the round-21
// "bytes the caller never stored" class. The marker rides WITH the value, so
// there is no side index to drift, eviction/expiry/remove/clear need no
// extra bookkeeping, and a flushed entry re-set later still decompresses.
const GZ_PREFIX = '\u0000gz:';


// ==================== EVENT SYSTEM ====================
let _eventModule = null;
function _emit(event, data) {
    if (!_eventModule) {
        try { _eventModule = require('./event'); } catch (e) { return; }
    }
    if (_eventModule && _eventModule.emit) {
        _eventModule.emit(event, data);
    }
}

// Auto-chain through sandbox for capability + RLS
function _getSandbox() {
    let s = null;
    try { s = require('./sandbox'); } catch (e) {}
    return s;
}

// ==================== RLS / CAPABILITY CHECKS (pass 90 rewrite) ====================
// The previous bodies called sandbox.check(ctx, op, res) / sandbox.can(ctx,
// op, res) — NEITHER exists on the sandbox module (module-level can(cap)
// takes ONE capability name). The ctx object landed in the capability slot,
// can() returned false, and every userCtx'd get() threw EFORBIDDEN (the
// mis-bind was live); _checkWrite was never called at all.
//
// Doctrine this pass (explicit-ctx convention):
//   - explicit userCtx -> inline RLS enforcement via rls.assertSync
//     (habitat default policy: reads public, writes admin-only)
//   - anonymous internal callers -> allowed (memoize()/brain internals run
//     hot through here; capability floors are enforced at context-creation
//     layers, and the audit-sink style check that existed here could only
//     mis-fire, as shown above)
function _checkWrite(userCtx, resource) {
    if (!userCtx) return;
    const s = _getSandbox();
    if (s && s.rls && s.rls.assertSync) {
        s.rls.assertSync(userCtx, resource, 'write');
    }
}

function _checkRead(userCtx, resource) {
    if (!userCtx) return;
    const s = _getSandbox();
    if (s && s.rls && s.rls.assertSync) {
        s.rls.assertSync(userCtx, resource, 'read');
    }
}

// ==================== CACHE CLASS ====================
class Cache {
    constructor(options = {}) {
        this._cache = new Map();
        this._timestamps = new Map();
        // (vant#809) RECENCY, not insertion order. A Map iterates in insertion
        // order and `_touch()` re-inserts, so the first key the iterator
        // yields is the least RECENTLY USED one - which is what an LRU
        // eviction must take. The old array was appended to on the first write
        // only, so it was FIFO: a hot key served ten reads still lost to a
        // cold key written later, under exactly the load a cache exists for.
        // A Map also keeps the anti-duplicate invariant the array needed a
        // guard for: one key, one slot, however often it is written.
        this._recency = new Map();
        // (round-25) real hit accounting for stats().hitRate (it was
        // hardcoded 0 while `vant cache stats` advertised the real surface).
        this._hits = 0;
        this._misses = 0;
        // (vant#619) stored size per key, and the running total. The entry
        // count was the only ceiling, so 1000 values of 1 MB (the per-value
        // ceiling is 10) held 10 GB with every counter saying "full, fine".
        this._sizes = new Map();
        this._bytes = 0;
        this._peakBytes = 0;
        this._evictions = 0;
        this._evictedBytes = 0;
        this._evictionsBy = { size: 0, bytes: 0 };
        this._pools = new Map();
        this._poolEvictions = 0;
        this._brainCaches = {};
        this._config = {
            // (T1022) `??` throughout this block: a zero ceiling is a
            // DECISION (cache nothing, never pool, expire at once), and `||`
            // turned each one back into the permissive default. The same rule
            // the maxBytes/maxPools lines already carried.
            maxSize: options.maxSize ?? 1000,
            // (vant#619) `??`, not `||`: an explicit 0 is a value. A zero byte
            // ceiling refuses every write (fail-closed) and a zero pool cap
            // means no pooling, and neither may quietly become the default.
            maxBytes: options.maxBytes ?? DEFAULT_MAX_BYTES,
            maxPools: options.maxPools ?? DEFAULT_MAX_POOLS,
            defaultTTL: options.defaultTTL ?? 3600000,
            enableCompression: options.enableCompression !== undefined ? options.enableCompression : true
        };
        this._pipeline = null;
    }

    get pipeline() {
        if (!this._pipeline) {
            try { this._pipeline = require('./pipeline'); } catch (e) {}
        }
        return this._pipeline;
    }

    configure(options = {}) {
        if (options.maxSize !== undefined) this._config.maxSize = options.maxSize;
        if (options.maxBytes !== undefined) this._config.maxBytes = options.maxBytes;
        if (options.maxPools !== undefined) this._config.maxPools = options.maxPools;
        if (options.defaultTTL !== undefined) this._config.defaultTTL = options.defaultTTL;
        if (options.enableCompression !== undefined) this._config.enableCompression = options.enableCompression;
        // A smaller ceiling is enforced at once: a caller that tightens the
        // bound to survive a low-memory lane must not keep the old bytes until
        // the next write. The same rule applies to the buffer-pool ceiling.
        if (options.maxPools !== undefined) this._prunePools();
        this._trimToCeilings();
        return this._config;
    }

    /**
     * Set cache entry
     *
     * (round-25) SYNCHRONOUS. This used to return a promise from
     * `_withLock`, but `_set` has no await between the evict and the store,
     * so the mutex serialised nothing the event loop did not already
     * serialise - while hiding the write behind a promise most callers never
     * awaited. The module's OWN documented pattern
     * (`cache.set(...); cache.get(...)`) therefore always MISSED (measured:
     * `set('k','hello'); get('k')` -> undefined). Awaiting the returned value
     * still works (a non-thenable resolves to itself), so `await cache.set()`
     * and lib/tmp.js's promise-aware caller are unaffected.
     */
    set(key, value, options = {}) {
        return this._set(key, value, options);
    }

    _set(key, value, options = {}) {
        // A per-set ttl of 0 means "do not keep this one" - `||` made it the
        // default lifetime instead.
        const ttl = options.ttl ?? this._config.defaultTTL;

        // SECURITY: Validate key
        if (!key || typeof key !== 'string' || key.length > 256) {
            throw new errors.VantError('EINVAL: invalid cache key', { code: errors.CODES.CONFIG_INVALID });
        }

        // SECURITY: RLS gate (pass 90 — the get() gate existed but set() had
        // no write gate at all; explicit contexts now enforce inline)
        if (options.userCtx) {
            _checkWrite(options.userCtx, '_cache:set:' + key);
        }

        // SECURITY: Prevent memory exhaustion - max value size (10MB).
        // Values with no JSON form (undefined, function, symbol, BigInt,
        // circular graph) refuse typed instead of throwing a raw TypeError.
        let valueSize;
        if (typeof value === 'string') {
            valueSize = value.length;
        } else {
            let serialized;
            try {
                serialized = JSON.stringify(value);
            } catch (e) {
                throw new errors.VantError(
                    'Refusing to store a cache value that cannot be JSON-serialized: ' + e.message,
                    { code: errors.CODES.VAF_INPUT_INVALID, retryable: false }
                );
            }
            if (typeof serialized !== 'string') {
                throw new errors.VantError(
                    'Refusing to store a cache value with no JSON form (' + typeof value + ')',
                    { code: errors.CODES.VAF_INPUT_INVALID, retryable: false }
                );
            }
            valueSize = serialized.length;
        }
        if (valueSize > MAX_VALUE_SIZE) {
            throw new errors.VantError('EFBIG: cache value too large (max 10MB)', { code: errors.CODES.INPUT_VALIDATION_FAILED });
        }

        // Optional compression before storing large values
        let storedValue = value;
        if (this._config.enableCompression && options.compress !== false && typeof value === 'string' && value.length > 1024) {
            storedValue = GZ_PREFIX + zlib.gzipSync(Buffer.from(value)).toString('base64');
        }

        const isNew = !this._cache.has(key);
        const previousBytes = isNew ? 0 : (this._sizes.get(key) || 0);
        // What actually sits in memory: the compressed string when compression
        // applied, so the ceiling grades the bytes that are resident, not the
        // bytes the caller handed over.
        const storedBytes = typeof storedValue === 'string' ? storedValue.length : valueSize;

        // (vant#619) A value that cannot fit under the byte ceiling is REFUSED.
        // Storing it would break the ceiling, or evict every other entry to
        // make room for one value and still be over it.
        if (storedBytes > this._config.maxBytes) {
            throw new errors.VantError('EFBIG: cache value exceeds maxBytes (' + storedBytes + ' > ' + this._config.maxBytes + ')',
                { code: errors.CODES.INPUT_VALIDATION_FAILED });
        }

        // (vant#619) THE TWO CEILINGS. A re-set frees its own slot first, so
        // only the byte total can refuse it. Eviction is least-recently-used
        // first (vant#809), and a re-set key is a use, so it moves to the end.
        while (this._overCeiling(isNew, previousBytes, storedBytes)) {
            const reason = (this._cache.size + (isNew ? 1 : 0)) > this._config.maxSize ? 'size' : 'bytes';
            if (!this._evictOne(reason, key)) break;
        }

        // (T1022) A ceiling that cannot admit the new entry refuses it.
        // `maxSize: 0` means "cache nothing", and the eviction loop above
        // cannot empty a cache that is already empty, so the old code inserted
        // the entry anyway - one value resident in a cache that was asked to
        // hold none, until the next write evicted it.
        if (isNew && this._cache.size + 1 > this._config.maxSize) {
            this._evictions++;
            this._evictionsBy.size++;
            _emit('cache:refused', { key, reason: 'size', maxSize: this._config.maxSize });
            return { key, stored: false, reason: 'size' };
        }

        this._cache.set(key, storedValue);
        this._timestamps.set(key, Date.now() + ttl);
        this._sizes.set(key, storedBytes);
        this._bytes = Math.max(0, this._bytes - previousBytes + storedBytes);
        if (this._bytes > this._peakBytes) this._peakBytes = this._bytes;
        // A re-set moves the key to the most-recent end: a write is a use.
        // `_touch()` is one Map re-insert, so the slot count never grows (the
        // duplicate-slot bug the old `if (isNew)` guard fixed) and no read or
        // write pays an O(n) scan.
        this._touch(key);

        _emit('cache:set', { key, size: storedValue?.length || 0, compressed: storedValue !== value });

        return { key, compressed: storedValue !== value };
    }

    /**
     * Get cache entry
     */
    get(key, options = {}) {
        if (options.userCtx) {
            _checkRead(options.userCtx, '_cache:get:' + key);
        }
        const now = Date.now();
        const expiry = this._timestamps.get(key);

        // Check expiry. `>=`, not `>`: an entry stored with ttl 0 expires AT
        // once, and `now > now` is false in the same millisecond - so a
        // "do not keep this one" write stayed readable for the rest of the tick
        // (T1022, the same off-by-a-comparison the session store had).
        if (expiry !== undefined && now >= expiry) {
            this._forget(key);

            this._misses++;
            _emit('cache:expired', { key });

            return undefined;
        }

        // Presence, not truthiness: a cached 0 / false / '' / null is a hit.
        if (!this._cache.has(key)) {
            this._misses++;
            _emit('cache:miss', { key });
            return undefined;
        }
        const value = this._cache.get(key);

        this._timestamps.set(key, now + (expiry - now));
        // (vant#809) A HIT IS THE USE. `has()`/`size()` deliberately do not
        // touch: a presence check that reorders eviction changes what gets
        // evicted, which is a query deciding a policy.
        this._touch(key);

        // A hit is a hit even when the body has to be inflated: the old shape
        // emitted `cache:hit` only AFTER the decompress early-return, so every
        // compressed hit was invisible to listeners and to stats.
        this._hits++;
        _emit('cache:hit', { key });

        if (options.decompress !== false && typeof value === 'string' && value.startsWith(GZ_PREFIX)) {
            try {
                return zlib.gunzipSync(Buffer.from(value.slice(GZ_PREFIX.length), 'base64')).toString();
            } catch (e) {
                return value;
            }
        }

        return value;
    }

    /**
     * Delete cache entry
     */
    remove(key) {
        const { removed: deleted } = this._forget(key);

        if (deleted) {
            _emit('cache:removed', { key });
        }

        return deleted;
    }

    /**
     * Clear cache
     */
    clear() {
        const cleared = this._cache.size;
        this._cache.clear();
        this._timestamps.clear();
        this._sizes.clear();
        this._recency.clear();
        this._bytes = 0;

        _emit('cache:cleared', { count: cleared });
    }

    /**
     * Flush cache to persistent storage
     * (For DUALITY: temp → persist bridge)
     */
    flush(_options = {}) {
        const entries = [];
        for (const [key, value] of this._cache) {
            entries.push({ key, value, timestamp: this._timestamps.get(key) });
        }

        _emit('cache:flushing', { count: entries.length });

        this._cache.clear();
        this._timestamps.clear();
        this._sizes.clear();
        this._recency.clear();
        this._bytes = 0;

        _emit('cache:flushed', { count: entries.length, entries: entries.map(e => e.key) });

        return entries;
    }

    has(key) { return this._cache.has(key); }
    size() { return this._cache.size; }

    /**
     * (vant#809) Mark `key` as the most recently used. One `Map.delete` +
     * `Map.set` is O(1) and keeps ONE slot per key, so a hot read costs no
     * scan (an `indexOf` + `splice` on the old array was O(n) per hit).
     */
    _touch(key) {
        this._recency.delete(key);
        this._recency.set(key, true);
    }

    // (vant#619) Drop one key and its accounting, recency included: order is
    // nobody else's job now, so no caller has to remember to clean a slot.
    _forget(key) {
        const size = this._sizes.get(key) || 0;
        const removed = this._cache.delete(key);
        this._timestamps.delete(key);
        this._sizes.delete(key);
        this._recency.delete(key);
        if (removed) this._bytes = Math.max(0, this._bytes - size);
        return { removed, size };
    }

    /**
     * Evict the LEAST RECENTLY USED entry that is not the key being written.
     * Returns false when nothing else can go, which is the loop's only exit: a
     * cache that cannot free a slot must not spin.
     */
    _evictOne(reason, excludedKey) {
        for (const candidate of this._recency.keys()) {
            if (candidate === excludedKey) continue;
            if (!this._cache.has(candidate)) {
                // A stale slot frees no memory and is not an eviction.
                this._recency.delete(candidate);
                this._timestamps.delete(candidate);
                this._sizes.delete(candidate);
                continue;
            }
            this._recency.delete(candidate);
            const { size } = this._forget(candidate);
            this._evictions++;
            this._evictedBytes += size;
            if (Object.prototype.hasOwnProperty.call(this._evictionsBy, reason)) this._evictionsBy[reason]++;
            _emit('cache:evicted', { key: candidate, bytes: size, reason });
            return true;
        }
        return false;
    }

    _overCeiling(isNew, previousBytes, storedBytes) {
        const entries = this._cache.size + (isNew ? 1 : 0);
        const bytes = this._bytes - previousBytes + storedBytes;
        return entries > this._config.maxSize || bytes > this._config.maxBytes;
    }

    /** Enforce both ceilings without a pending write (configure, reports). */
    _trimToCeilings() {
        while (this._cache.size > this._config.maxSize || this._bytes > this._config.maxBytes) {
            const reason = this._cache.size > this._config.maxSize ? 'size' : 'bytes';
            if (!this._evictOne(reason, null)) break;
        }
    }

    stats() {
        const total = this._hits + this._misses;
        return {
            size: this._cache.size,
            maxSize: this._config.maxSize,
            defaultTTL: this._config.defaultTTL,
            hits: this._hits,
            misses: this._misses,
            hitRate: total === 0 ? 0 : Number((this._hits / total).toFixed(4))
        };
    }

    /**
     * (vant#619) THE MEMORY METRIC. stats() answers the hit/miss census and
     * keeps its exact old shape (tests/audit-round27-statshonest.test.js pins
     * those six keys). This is the ceiling report: what is resident, what the
     * limits are, the peak, and how many entries left by eviction, split by
     * the ceiling that pushed them out. A caller monitors bytes/maxBytes here
     * instead of waiting for the process to die.
     */
    bounds() {
        const pct = (value, limit) => (limit > 0 ? Number((value / limit).toFixed(4)) : 0);
        return {
            entries: this._cache.size,
            maxSize: this._config.maxSize,
            sizeUtilization: pct(this._cache.size, this._config.maxSize),
            bytes: this._bytes,
            maxBytes: this._config.maxBytes,
            bytesUtilization: pct(this._bytes, this._config.maxBytes),
            peakBytes: this._peakBytes,
            evictions: this._evictions,
            evictedBytes: this._evictedBytes,
            evictionsBy: Object.assign({}, this._evictionsBy),
            pools: this._pools.size,
            maxPools: this._config.maxPools,
            poolEvictions: this._poolEvictions
        };
    }

    // ==================== COMPRESSION ====================
    compress(data, algorithm = 'gzip') {
        let buf;
        if (Buffer.isBuffer(data)) {
            buf = data;
        } else if (typeof data === 'string') {
            buf = Buffer.from(data, 'utf8');
        } else {
            buf = Buffer.from(JSON.stringify(data));
        }
        return algorithm === 'gzip' ? zlib.gzipSync(buf) : zlib.deflateSync(buf);
    }

    decompress(data, algorithm = 'gzip') {
        return algorithm === 'gzip' ? zlib.gunzipSync(data) : zlib.inflateSync(data);
    }

    // ==================== BUFFER POOL ====================
    /** Enforce the pool-count ceiling (oldest pools leave first). A zero or
     *  negative ceiling means no pooling at all; configure() calls this after
     *  lowering maxPools so existing pools do not linger. */
    _prunePools() {
        const cap = this._config.maxPools > 0 ? this._config.maxPools : 0;
        while (this._pools.size > cap) {
            const next = this._pools.keys().next();
            if (next.done) break;
            this._pools.delete(next.value);
            this._poolEvictions++;
        }
    }

    createPool(name, options = {}) {
        const size = options.size || 16;
        const bufferSize = options.bufferSize || 4096;
        const pool = {
            name,
            size,
            bufferSize,
            available: [],
            inUse: 0
        };
        // A zero ceiling means no pooling (vant#619): do not insert a pool
        // just to have the eviction loop drop everything except it.
        if (this._config.maxPools <= 0) return null;
        this._pools.set(name, pool);
        // (vant#619) acquire() auto-creates a pool for any name, so the pool
        // MAP was unbounded even though each pool is capped. Oldest names go
        // first; a dropped pool is re-created empty on the next acquire().
        this._prunePools();
        return pool;
    }

    acquire(name) {
        let pool = this._pools.get(name);
        if (!pool) pool = this.createPool(name);
        if (!pool) return null;
        if (pool.available.length > 0) {
            const buf = pool.available.pop();
            pool.inUse++;
            return buf;
        }
        if (pool.inUse < pool.size * 2) {
            pool.inUse++;
            return Buffer.allocUnsafe(pool.bufferSize);
        }
        return null;
    }

    release(name, buffer) {
        const pool = this._pools.get(name);
        if (!pool) return false;
        pool.inUse = Math.max(0, pool.inUse - 1);
        if (pool.available.length < pool.size) {
            pool.available.push(buffer);
        }
        return true;
    }

    // ==================== PIPELINE-BACKED VARIANTS ====================
    async setSecured(key, value, options = {}) {
        const pipeline = this.pipeline;
        if (!pipeline) return this.set(key, value, options);
        return pipeline.run(
            { name: 'cache.set', operation: 'write', input: key, key },
            async () => this.set(key, value, options),
            { mode: pipeline.PRIVATE }
        );
    }

    async getSecured(key, options = {}) {
        const pipeline = this.pipeline;
        if (!pipeline) return this.get(key, options);
        return pipeline.run(
            { name: 'cache.get', operation: 'read', input: key, key },
            async () => this.get(key, options),
            { mode: pipeline.PUBLIC }
        );
    }

    async removeSecured(key) {
        const pipeline = this.pipeline;
        if (!pipeline) return this.remove(key);
        return pipeline.run(
            { name: 'cache.remove', operation: 'delete', input: key, key },
            async () => this.remove(key),
            { mode: pipeline.PRIVATE }
        );
    }

    async clearSecured() {
        const pipeline = this.pipeline;
        if (!pipeline) return this.clear();
        return pipeline.run(
            { name: 'cache.clear', operation: 'delete', input: 'cache:all' },
            async () => this.clear(),
            { mode: pipeline.PRIVATE }
        );
    }

    // ==================== MULTIBRAIN SUPPORT ====================
    getBrainCache(key) {
        const brain = require('./brain');
        const brainName = brain.getCurrentBrain();
        const brainCache = this._brainCaches[brainName] || {};
        return brainCache[key];
    }

    setBrainCache(key, value) {
        const brain = require('./brain');
        const brainName = brain.getCurrentBrain();
        if (!this._brainCaches[brainName]) {
            this._brainCaches[brainName] = {};
        }
        this._brainCaches[brainName][key] = value;
        return true;
    }

    clearBrainCache() {
        const brain = require('./brain');
        const brainName = brain.getCurrentBrain();
        this._brainCaches[brainName] = {};
        return true;
    }

    getStackCacheStats() {
        const brain = require('./brain');
        const stack = brain.getStack();
        const results = {
            source: 'stack',
            brains: stack,
            byBrain: {}
        };
        // (round-27) The old loop pushed and popped each brain to "measure" it,
        // but there is ONE cache instance per process: stats() reads _cache,
        // _hits and _misses, none of which depend on the active brain, and the
        // per-brain store (_brainCaches) is not what stats() reports. So every
        // row was the same counters repeated under each name - drawn as a
        // per-brain measurement. There is no per-brain cache store to invent;
        // say what this is instead. `shared` appears only for a real stack, so
        // the single-brain answer is unchanged, byte for byte.
        const stats = this.stats();
        const shared = stack.length > 1;
        if (shared) {
            results.note = 'the cache is one process-wide instance: every brain in the stack sees '
                + 'the same counters, not a per-brain measurement';
        }
        for (const brainName of stack) {
            results.byBrain[brainName] = shared
                ? Object.assign({ shared: true }, stats)
                : Object.assign({}, stats);
        }
        return results;
    }

    // Framework interface
    getLayerStatus() {
        return { name: 'Cache', type: 'unified-cache', version: require('./version'), enabled: true };
    }
    isOperationAllowed() { return { allowed: true }; }
    getStatus() { return { enabled: true, size: this._cache.size, maxSize: this._config.maxSize }; }
}

// ==================== EXPORTS ====================
// 0.8.6 T13b: the module-level `defaultCache` singleton and the
// 30+ method aliases that proxied to it are removed. Every consumer in
// lib/ now instantiates its own `new Cache()` (brain, network, tmp,
// vant). Canonical usage:
//   const { Cache } = require('./cache');
//   const cache = new Cache();
module.exports = {
    Cache,
    DEFAULT_MAX_BYTES,
    DEFAULT_MAX_POOLS,
    MAX_VALUE_SIZE
};
