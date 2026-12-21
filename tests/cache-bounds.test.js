#!/usr/bin/env node
/**
 * Cache bounds pins (vant#619)
 *
 * THE FINDING: `Cache` had ONE ceiling, the entry count (`maxSize`, default
 * 1000). Nothing measured the size of what it held, and nothing counted an
 * eviction. The per-value limit is 10 MB, so a cache could hold 1000 entries
 * of 10 MB (10 GB of strings) with `size === 1000`, `stats().hitRate` healthy
 * and no counter anywhere saying that entries were leaving. `stats()` answered
 * the hit/miss census only, so an operator had no metric to watch.
 *
 * THE FIX: two ceilings (entries and stored bytes), eviction until both accept
 * a new value, a typed refusal for a value that can never fit, and a `bounds()`
 * report with the resident bytes, the peak and the eviction counters.
 *
 * WHAT FAILS BEFORE THE FIX (measured on the pre-fix tree):
 *   - B1 200 x 1000-char inserts with `maxBytes: 50000` -> size 200, i.e. 200000
 *        chars resident under a 50000 ceiling (there was no byte ceiling).
 *   - B2 no eviction was counted anywhere (`bounds` did not exist).
 *   - B3 a 2000-char value with `maxBytes: 1000` was stored, not refused.
 *   - B4 nothing reported resident bytes, so `remove`/expiry/`clear` could not
 *        be checked against a total.
 *   - B5 a 20000-char value against `maxBytes: 5000` was admitted with no
 *        accounting of the compressed form that actually sits in memory.
 *   - B6 `configure({ maxBytes })` was not a knob at all.
 *   - B7 100 distinct pool names left 100 pools (acquire() creates on demand).
 *
 * B8 and B9 are CONTROLS: the entry ceiling with its recency order, and the
 * 10 MB per-value refusal, both pass on the pre-fix tree too. (B8's ORDER
 * expectation moved in vant#809: the cache is LRU now, so a re-set key is a
 * use and the key it displaces is the least recently used, not the oldest
 * first write. The ceiling itself did not move.)
 *
 * Run: node tests/cache-bounds.test.js
 */

const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const { Cache } = require(path.join(ROOT, 'lib', 'cache'));

const results = { passed: 0, failed: 0 };

function check(name, fn) {
    try {
        const value = fn();
        if (value === true) {
            results.passed++;
            console.log(`  \u2713 ${name}`);
        } else {
            results.failed++;
            console.log(`  \u2717 ${name}: ${value && value.error ? value.error : 'assertion failed'}`);
        }
    } catch (e) {
        results.failed++;
        console.log(`  \u2717 ${name}: ${e.message}`);
    }
}

function expect(condition, message) {
    if (!condition) return { error: message };
    return true;
}

function fail(fn) {
    try { fn(); } catch (e) { return e; }
    return null;
}

// A real 15 ms sleep without blocking the event loop forever: the expiry pin
// needs the wall clock to move, and this suite is synchronous.
function sleep(ms) {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

console.log('\n\ud83e\uddff CACHE BOUNDS (vant#619)\n');

// ---------------------------------------------------------------- B1 ---
// The ceiling that did not exist: stored bytes.
check('B1 a byte ceiling holds the cache even when the entry count is free', () => {
    const c = new Cache({ maxSize: 1000, maxBytes: 50000, enableCompression: false });
    for (let i = 0; i < 200; i++) c.set('k' + i, 'x'.repeat(1000));
    const b = c.bounds();
    return expect(b.bytes <= 50000 && b.entries <= 50,
        'bytes=' + b.bytes + ' entries=' + b.entries + ' (ceiling 50000 over 1000-char values)');
});

// ---------------------------------------------------------------- B2 ---
// The metric that did not exist: evictions, split by the ceiling that caused
// them, with the least recently used keys gone and the newest present.
check('B2 evictions are counted, attributed, and take the least recently used keys first', () => {
    const c = new Cache({ maxSize: 1000, maxBytes: 50000, enableCompression: false });
    for (let i = 0; i < 200; i++) c.set('k' + i, 'x'.repeat(1000));
    const b = c.bounds();
    return expect(
        b.evictions === 150 && b.evictedBytes === 150000 && b.evictionsBy.bytes === 150
            && !c.has('k0') && c.has('k199') && b.peakBytes === 50000,
        JSON.stringify(b) + ' oldest kept=' + c.has('k0') + ' newest kept=' + c.has('k199'));
});

// ---------------------------------------------------------------- B3 ---
// A value that can never fit is refused by name, and the cache is untouched.
check('B3 a value above the byte ceiling is refused with EFBIG and changes nothing', () => {
    const c = new Cache({ maxBytes: 1000, enableCompression: false });
    c.set('small', 'y'.repeat(500));
    const before = c.bounds();
    const err = fail(() => c.set('huge', 'z'.repeat(2000)));
    const after = c.bounds();
    return expect(err && /EFBIG/.test(err.message) && /maxBytes/.test(err.message)
        && after.bytes === before.bytes && after.entries === 1 && c.get('huge') === undefined,
        'err=' + (err && err.message) + ' before=' + JSON.stringify(before) + ' after=' + JSON.stringify(after));
});

// ---------------------------------------------------------------- B4 ---
// Resident bytes are real accounting: remove, expiry and clear all give back
// exactly what they freed, and the peak is not reset by them.
check('B4 remove, expiry and clear return the resident bytes to zero', () => {
    const c = new Cache({ enableCompression: false });
    c.set('a', 'a'.repeat(100));
    c.set('b', 'b'.repeat(100));
    c.set('c', 'c'.repeat(100));
    if (c.bounds().bytes !== 300) return { error: 'three 100-char values reported ' + c.bounds().bytes };
    c.remove('b');
    if (c.bounds().bytes !== 200) return { error: 'remove left ' + c.bounds().bytes };
    c.set('t', 't'.repeat(100), { ttl: 5 });
    if (c.bounds().bytes !== 300) return { error: 'the expiring value was not counted: ' + c.bounds().bytes };
    sleep(20);
    if (c.get('t') !== undefined) return { error: 'the entry did not expire' };
    if (c.bounds().bytes !== 200) return { error: 'expiry left ' + c.bounds().bytes + ' bytes' };
    const peak = c.bounds().peakBytes;
    c.clear();
    return expect(c.bounds().bytes === 0 && c.bounds().peakBytes === peak && peak === 300,
        'clear left ' + c.bounds().bytes + ' bytes, peak=' + c.bounds().peakBytes);
});

// ---------------------------------------------------------------- B5 ---
// The ceiling grades the stored form, not the input. 20000 repetitive chars
// gzip to a few hundred, and the cache must see the small number.
check('B5 compression counts the stored bytes, so a small compressed value fits a small ceiling', () => {
    const c = new Cache({ maxBytes: 5000 });
    const original = 'v'.repeat(20000);
    c.set('big', original);
    const b = c.bounds();
    const got = c.get('big');
    return expect(b.bytes > 0 && b.bytes < 1000 && b.entries === 1 && got === original,
        'bytes=' + b.bytes + ' entries=' + b.entries + ' roundtrip=' + (got === original));
});

// ---------------------------------------------------------------- B6 ---
// configure({ maxBytes }) is a real knob and a tighter ceiling is enforced at
// once, not at the next write.
check('B6 a tighter maxBytes evicts immediately and reports the new ceiling', () => {
    const c = new Cache({ maxBytes: 100000, enableCompression: false });
    for (let i = 0; i < 10; i++) c.set('k' + i, 'x'.repeat(5000));
    const before = c.bounds();
    c.configure({ maxBytes: 20000 });
    const after = c.bounds();
    return expect(before.bytes === 50000 && after.maxBytes === 20000 && after.bytes <= 20000
        && after.evictions === 6 && after.peakBytes === 50000,
        'before=' + JSON.stringify(before) + ' after=' + JSON.stringify(after));
});

// ---------------------------------------------------------------- B7 ---
// The pool map was unbounded: acquire() creates a pool for any name.
check('B7 the pool map is capped even though acquire() creates pools on demand', () => {
    const c = new Cache({ maxPools: 64 });
    for (let i = 0; i < 100; i++) {
        c.createPool('pool-' + i, { size: 1, bufferSize: 16 });
        c.acquire('pool-' + i);
    }
    const b = c.bounds();
    return expect(b.pools === 64 && b.poolEvictions === 36,
        'pools=' + b.pools + ' poolEvictions=' + b.poolEvictions);
});

// ---------------------------------------------------------------- B8 ---
// CONTROL: the entry ceiling did not move, and the newest keys are always
// present. The ORDER is recency now (vant#809): `set('a', 'a2')` is a use, so
// the key it displaces is `b`, the least recently used, not `a`.
check('B8 CONTROL the entry ceiling and the recency order hold', () => {
    const c = new Cache({ maxSize: 3, maxBytes: 1024 * 1024, enableCompression: false });
    for (const k of ['a', 'b', 'c']) c.set(k, k);
    c.set('a', 'a2');
    c.set('d', 'd');
    const afterD = ['a', 'b', 'c', 'd'].filter((k) => c.has(k)).join('');
    for (const k of ['e', 'f', 'g', 'h']) c.set(k, k);
    const newest = ['f', 'g', 'h'].every((k) => c.has(k));
    return expect(afterD === 'acd' && c.size() === 3 && newest,
        'afterD=' + afterD + ' size=' + c.size() + ' newest=' + newest);
});

// ---------------------------------------------------------------- B9 ---
// CONTROL: the 10 MB per-value refusal still happens, and it still fires
// before the byte ceiling would.
check('B9 CONTROL the 10 MB per-value refusal is unchanged', () => {
    const c = new Cache();
    const err = fail(() => c.set('huge', 'x'.repeat(10 * 1024 * 1024 + 1)));
    return expect(err && /EFBIG/.test(err.message) && /10MB/.test(err.message) && c.size() === 0,
        'err=' + (err && err.message) + ' size=' + c.size());
});

console.log(`\nPassed: ${results.passed}`);
console.log(`Failed: ${results.failed}`);
process.exit(results.failed > 0 ? 1 : 0);
