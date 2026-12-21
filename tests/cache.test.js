#!/usr/bin/env node
/**
 * Cache Module Unit Tests
 */

const path = require('path');
const ROOT = path.resolve(__dirname, '..');

const results = { passed: 0, failed: 0, skipped: 0, tests: [] };
const _asyncTests = [];

function test(name, fn) {
    try {
        const result = fn();
        if (result === true || (result && result.success)) {
            results.passed++;
            console.log(`  ✓ ${name}`);
        } else {
            results.failed++;
            console.log(`  ✗ ${name}: ${result.error || 'assertion failed'}`);
        }
    } catch (e) {
        results.failed++;
        console.log(`  ✗ ${name}: ${e.message}`);
    }
}

async function asyncTest(name, fn) {
    _asyncTests.push({ name, fn });
}

console.log('\n💨 CACHE MODULE TESTS\n');

// ============================================
// LOAD
// ============================================
// 0.8.6 T13b: legacy module-singleton API tests removed.
// The singleton + 25+ proxy exports are gone; canonical usage is
// `const { Cache } = require('./cache'); new Cache()`. See the
// "0.8.6 CACHE CLASS" block below for the new tests.
// ============================================

// Stack tests (T13b — instances, not module singleton)
test('Cache instance has getStackCacheStats function', () => {
    const { Cache } = require(path.join(ROOT, 'lib', 'cache'));
    const c = new Cache();
    return { success: typeof c.getStackCacheStats === 'function' };
});

test('getStackCacheStats returns object with source stack', () => {
    const { Cache } = require(path.join(ROOT, 'lib', 'cache'));
    const c = new Cache();
    const result = c.getStackCacheStats();
    return { success: result && result.source === 'stack' };
});

// ==================== 0.8.6 CACHE CLASS ====================

test('cache module exposes Cache class', () => {
    const cache = require(path.join(ROOT, 'lib', 'cache'));
    return { success: typeof cache.Cache === 'function' };
});

test('new Cache() returns an instance', () => {
    const { Cache } = require(path.join(ROOT, 'lib', 'cache'));
    const c = new Cache();
    return { success: c instanceof Cache };
});

test('new Cache() accepts options', () => {
    const { Cache } = require(path.join(ROOT, 'lib', 'cache'));
    const c = new Cache({ maxSize: 50, defaultTTL: 5000, enableCompression: false });
    const cfg = c.configure();
    return {
        success: cfg.maxSize === 50 && cfg.defaultTTL === 5000 && cfg.enableCompression === false
    };
});

asyncTest('new Cache() instance has isolated state', async () => {
    const { Cache } = require(path.join(ROOT, 'lib', 'cache'));
    const a = new Cache();
    const b = new Cache();
    await a.set('shared', 'A');
    await b.set('shared', 'B');
    return {
        success: a.get('shared') === 'A' && b.get('shared') === 'B' && a.size() === 1 && b.size() === 1
    };
});

asyncTest('instance clear does not affect other instances', async () => {
    const { Cache } = require(path.join(ROOT, 'lib', 'cache'));
    const a = new Cache();
    const b = new Cache();
    await a.set('k', 'v');
    await b.set('k', 'v');
    a.clear();
    return { success: a.size() === 0 && b.size() === 1 && b.get('k') === 'v' };
});

test('instance has pipeline getter', () => {
    const { Cache } = require(path.join(ROOT, 'lib', 'cache'));
    const c = new Cache();
    // lazy loaded; may be null in test env without pipeline but should not throw
    return { success: 'pipeline' in c };
});

test('instance has Secured variants', () => {
    const { Cache } = require(path.join(ROOT, 'lib', 'cache'));
    const c = new Cache();
    return {
        success: typeof c.setSecured === 'function'
            && typeof c.getSecured === 'function'
            && typeof c.removeSecured === 'function'
            && typeof c.clearSecured === 'function'
    };
});

asyncTest('instance supports compression and decompression', async () => {
    const { Cache } = require(path.join(ROOT, 'lib', 'cache'));
    const c = new Cache();
    const data = 'hello world '.repeat(100);
    const compressed = c.compress(data);
    const decompressed = c.decompress(compressed);
    return { success: decompressed.toString() === data && compressed.length < data.length };
});

test('instance has its own buffer pool', () => {
    const { Cache } = require(path.join(ROOT, 'lib', 'cache'));
    const a = new Cache();
    const b = new Cache();
    a.createPool('test', { size: 4, bufferSize: 1024 });
    const bufA = a.acquire('test');
    const bufB = b.acquire('test');  // b doesn't have a 'test' pool, gets auto-created
    return { success: bufA !== null && bufB !== null && bufA !== bufB };
});

// 0.8.6 T13b: the module-level `defaultCache` singleton is gone.
// Two instances are now fully isolated (proves there's no shared state).
asyncTest('two Cache instances are fully isolated (no module singleton)', async () => {
    const { Cache } = require(path.join(ROOT, 'lib', 'cache'));
    const a = new Cache();
    const b = new Cache();
    await a.set('iso-key', 'in-a');
    await b.set('iso-key', 'in-b');
    return {
        success: a.get('iso-key') === 'in-a'
            && b.get('iso-key') === 'in-b'
            && a.get('isolation-foo') === undefined
            && b.get('isolation-foo') === undefined
    };
});

// (perf/leak) _set() pushed the key onto _accessOrder on EVERY write, so a
// re-set key left a duplicate behind: the brain cache (re-set on every
// fresh load) grew without bound and remove()/expiry indexOf scans became
// O(write history).
asyncTest('re-setting an existing key does not grow the eviction order', async () => {
    const { Cache } = require(path.join(ROOT, 'lib', 'cache'));
    const c = new Cache({ maxSize: 100 });
    for (let i = 0; i < 500; i++) await c.set('k' + (i % 5), 'v' + i);
    return { success: c.size() === 5 && c._recency.size === 5 && c.get('k4') === 'v499',
        error: 'size=' + c.size() + ' order=' + c._recency.size };
});

// (vant#809) The order is RECENCY: a re-set is a use, so the key it displaces
// is the least recently used one (`b`), not the key just written (`a`). The
// anti-duplicate property the old pin existed for is unchanged and is pinned
// above: one slot per key, however often it is written.
asyncTest('a re-set key counts as a use and maxSize holds', async () => {
    const { Cache } = require(path.join(ROOT, 'lib', 'cache'));
    const c = new Cache({ maxSize: 3 });
    for (const k of ['a', 'b', 'c']) await c.set(k, k);
    await c.set('a', 'a2');                       // a use: a moves to the end
    await c.set('d', 'd');                        // evicts the least recent: b
    const afterD = ['a', 'b', 'c', 'd'].filter((k) => c.has(k)).join('');
    for (const k of ['e', 'f', 'g', 'h']) await c.set(k, k);
    return { success: afterD === 'acd' && c.size() === 3 && ['f', 'g', 'h'].every((k) => c.has(k)),
        error: 'afterD=' + afterD + ' size=' + c.size() + ' keys=' + [...c._cache.keys()].join('') };
});

// get() tested truthiness instead of presence: a cached 0 / false / ''
// read back as a miss (undefined) while has() said the key was there.
asyncTest('falsy cached values are hits, not misses', async () => {
    const { Cache } = require(path.join(ROOT, 'lib', 'cache'));
    const c = new Cache();
    await c.set('zero', 0);
    await c.set('no', false);
    await c.set('empty', '');
    const got = [c.get('zero'), c.get('no'), c.get('empty')];
    const ok = got[0] === 0 && got[1] === false && got[2] === '' && c.get('absent') === undefined;
    return { success: ok, error: 'got ' + JSON.stringify(got) };
});

// ============================================
// SUMMARY (synchronous tests above; async tests below)
// ============================================

async function _printResults() {
    for (const { name, fn } of _asyncTests) {
        try {
            const result = await fn();
            if (result === true || (result && result.success)) {
                results.passed++;
                console.log(`  ✓ ${name}`);
            } else {
                results.failed++;
                console.log(`  ✗ ${name}: ${result.error || 'assertion failed'}`);
            }
        } catch (e) {
            results.failed++;
            console.log(`  ✗ ${name}: ${e.message}`);
        }
    }
    console.log('\n--- RESULTS ---\n');
    console.log(`  Passed:  ${results.passed}`);
    console.log(`  Failed:  ${results.failed}`);
    console.log(`  Total:   ${results.passed + results.failed}`);

    process.exit(results.failed > 0 ? 1 : 0);
}

_printResults();
