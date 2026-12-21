#!/usr/bin/env node
/**
 * Cache eviction is LRU, not FIFO (vant#809)
 *
 * THE FINDING: `set()` appended to `_accessOrder` only on a key's FIRST write
 * and `_evictOne()` shifted from the front, so the eviction order was the order
 * of first insertion - FIFO wearing an LRU's name. `get()` never reordered. A
 * hot key served ten reads therefore lost to a cold key written later, under
 * exactly the load a cache exists to absorb, and the hit-rate metric hid it
 * because the misses were spread across keys.
 *
 * THE FIX: recency lives in a `Map` (insertion-ordered) that `_touch()`
 * re-inserts on every hit and every write. Eviction takes the first key the
 * iterator yields, i.e. the least recently used. O(1) per access, one slot per
 * key - the anti-duplicate property the old `if (isNew)` guard protected is a
 * property of a Map key, so it needs no guard.
 *
 * WHICH PINS DISCRIMINATE (measured against the pre-fix `lib/cache.js` in a
 * throwaway copy):
 *   - BEHAVIOURAL, fail pre-fix: L1 (the reported scenario), L4 (a re-set is a
 *     use), L6 (the byte ceiling obeys the same order).
 *   - BEHAVIOURAL CONTROLS, hold on both trees: L2 (`has()`/`size()` are not
 *     uses), L3 (a removed key leaves no slot), L7 (expiry frees the entry).
 *     Their job is to catch over-reach in the fix.
 *   - SHAPE GUARD: L8 asserts the recency structure itself (a Map, one slot per
 *     live key). It fails pre-fix with "not a Map", which is an ABSENCE, not a
 *     behaviour flip - it is here so the duplicate-slot bug cannot return, not
 *     as evidence that the fix works.
 *
 * Run: node tests/cache-lru.test.js
 */

'use strict';

const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const { Cache } = require(path.join(ROOT, 'lib', 'cache'));

let passed = 0, failed = 0;
function pin(name, fn) {
    try {
        const value = fn();
        if (value === true) {
            passed++;
            console.log('  \u2713 ' + name);
        } else {
            failed++;
            console.log('  \u2717 ' + name + ': ' + (value && value.error ? value.error : 'assertion failed'));
        }
    } catch (e) {
        failed++;
        console.log('  \u2717 ' + name + ': ' + String((e && e.message) || e).split('\n')[0]);
    }
}

function expect(condition, message) {
    return condition ? true : { error: message };
}

function sleep(ms) {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function kept(c, keys) {
    return keys.filter((k) => c.has(k)).join('');
}

try {
    // ---- L1 ---------------------------------------------------------------
    // The reported scenario, verbatim. `a` served ten reads and must survive;
    // `b` was written later and never read, so it is the one that leaves.
    pin('L1 a read key survives the write that evicts a colder one', () => {
        const c = new Cache({ maxSize: 2, enableCompression: false });
        c.set('a', 'A');
        c.set('b', 'B');
        for (let i = 0; i < 10; i++) c.get('a');
        c.set('c', 'C');
        return expect(c.has('a') && !c.has('b') && c.has('c') && c.get('a') === 'A',
            'kept=' + kept(c, ['a', 'b', 'c']) + ' (expected ac)');
    });

    // ---- L2 (control) -----------------------------------------------------
    // A presence check is a query, not a use. If `has()`/`size()` reordered,
    // a caller asking "is it there?" would silently change what leaves next.
    pin('L2 (control) has() and size() are not uses', () => {
        const c = new Cache({ maxSize: 2, enableCompression: false });
        c.set('a', 'A');
        c.set('b', 'B');
        c.has('a');
        c.size();
        c.set('c', 'C');
        return expect(!c.has('a') && c.has('b') && c.has('c'),
            'kept=' + kept(c, ['a', 'b', 'c']) + ' (expected bc)');
    });

    // ---- L3 (control) -----------------------------------------------------
    // A removed key leaves no slot behind: the next eviction takes the least
    // recent LIVE key, and a stale slot neither evicts nothing nor spins.
    pin('L3 (control) remove() frees the slot and eviction skips stale ones', () => {
        const c = new Cache({ maxSize: 2, enableCompression: false });
        c.set('a', 'A');
        c.set('b', 'B');
        c.remove('a');
        c.set('c', 'C');
        c.set('d', 'D');                       // evicts b, the least recent live key
        return expect(kept(c, ['b', 'c', 'd']) === 'cd' && c.size() === 2
            && c.bounds().evictions === 1,
            'kept=' + kept(c, ['b', 'c', 'd']) + ' size=' + c.size()
            + ' evictions=' + c.bounds().evictions);
    });

    // ---- L4 ---------------------------------------------------------------
    // A WRITE is a use. A write-through caller that refreshes a value must not
    // have its key become the next victim simply because it was written first.
    pin('L4 a re-set key is the most recent, not the oldest', () => {
        const c = new Cache({ maxSize: 2, enableCompression: false });
        c.set('a', 'A');
        c.set('b', 'B');
        c.set('a', 'A2');                      // a use: a moves to the end
        c.set('c', 'C');                       // evicts b
        return expect(c.has('a') && c.get('a') === 'A2' && !c.has('b'),
            'kept=' + kept(c, ['a', 'b', 'c']) + ' (expected ac)');
    });

    // ---- L5 (control) -----------------------------------------------------
    // Repeated writes over a small key set never grow the cache: the
    // duplicate-slot bug (an array of repeated keys) cannot come back.
    pin('L5 (control) repeated writes keep the cache at its key count', () => {
        const c = new Cache({ maxSize: 100, enableCompression: false });
        for (let i = 0; i < 500; i++) c.set('k' + (i % 5), 'v' + i);
        return expect(c.size() === 5 && c.get('k4') === 'v499'
            && c.bounds().evictions === 0,
            'size=' + c.size() + ' evictions=' + c.bounds().evictions);
    });

    // ---- L6 ---------------------------------------------------------------
    // The BYTE ceiling is an eviction too, and it obeys the same order.
    pin('L6 the byte ceiling evicts the least recently used key', () => {
        const c = new Cache({ maxSize: 1000, maxBytes: 3000, enableCompression: false });
        c.set('hot', 'x'.repeat(900));
        c.set('cold1', 'x'.repeat(900));
        c.set('cold2', 'x'.repeat(900));
        c.get('hot');                          // hot is now the most recent
        c.set('new', 'x'.repeat(900));         // over 3000 bytes: one key must go
        return expect(c.has('hot') && !c.has('cold1') && c.bounds().evictionsBy.bytes >= 1,
            'kept=' + kept(c, ['hot', 'cold1', 'cold2', 'new'])
            + ' by=' + JSON.stringify(c.bounds().evictionsBy));
    });

    // ---- L7 (control) -----------------------------------------------------
    // Expiry still frees the entry: an expired key must not linger and count
    // against the ceiling.
    pin('L7 (control) an expired entry frees its memory', () => {
        const c = new Cache({ maxSize: 10, enableCompression: false });
        c.set('gone', 'G', { ttl: 5 });
        c.set('stays', 'S');
        sleep(15);
        const read = c.get('gone');
        return expect(read === undefined && c.size() === 1 && c.has('stays'),
            'read=' + String(read) + ' size=' + c.size());
    });

    // ---- L8 (shape guard) -------------------------------------------------
    // The recency structure itself: a Map, one slot per live key, no duplicate
    // and no stale slot. Fails pre-fix by ABSENCE (`_recency` is undefined);
    // this is the guard against the duplicate-slot bug, not the LRU proof.
    pin('L8 (shape guard) one recency slot per live key', () => {
        const c = new Cache({ maxSize: 100, enableCompression: false });
        if (!(c._recency instanceof Map)) {
            return expect(false, 'the recency order is not a Map (got ' + typeof c._recency + ')');
        }
        for (let i = 0; i < 50; i++) c.set('k' + (i % 5), 'v' + i);
        c.get('k1');
        c.remove('k2');
        c.set('gone', 'G', { ttl: 5 });
        sleep(15);
        c.get('gone');
        const live = [...c._cache.keys()].sort().join(',');
        const slots = [...c._recency.keys()].sort().join(',');
        return expect(c._recency.size === c.size() && live === slots,
            'recency=' + slots + ' live=' + live);
    });
} catch (e) {
    failed++;
    console.log('  \u2717 SUITE ERROR: ' + ((e && e.stack) || e));
}

console.log(`\nPassed: ${passed}`);
console.log(`Failed: ${failed}`);
process.exit(failed > 0 ? 1 : 0);
