#!/usr/bin/env node
/**
 * Audit round 25 pins - the cache that hid its write, guessed at its bytes,
 * and reported a hit rate it never measured.
 *
 * Run from the repo root with VANT_BRAIN unset:
 *   node tests/audit-round25-cache.test.js
 *
 *   R25-C1  `set()` returned a promise while `get()` was synchronous, so the
 *           module's own documented `set(); get()` pattern always missed.
 *   R25-C2  `get()` decided "is this gzip?" from the base64 alphabet, so a
 *           payload that merely LOOKED like base64 came back as different
 *           bytes (measured: the decompressed inner text).
 *   R25-C3  CONTROL: a genuine compression round-trip still works, and a
 *           value that starts with the marker but is not base64 comes back
 *           verbatim (never thrown, never mangled).
 *   R25-C4  `stats().hitRate` was hardcoded 0 (and a compressed hit returned
 *           before the hit event was emitted, so it counted as nothing).
 *   R25-C5  CONTROL: TTL expiry and FIFO eviction are unchanged.
 */

'use strict';

const path = require('path');
const zlib = require('zlib');

const ROOT = path.resolve(__dirname, '..');
const { Cache } = require(path.join(ROOT, 'lib', 'cache'));

let passed = 0, failed = 0;
const failures = [];

async function check(name, fn) {
    try {
        await fn();
        passed++;
        console.log('  \u2713 ' + name);
    } catch (e) {
        failed++;
        failures.push(name + ': ' + (e && e.message ? e.message : e));
        console.log('  \u2717 ' + name + ': ' + (e && e.message ? e.message.split('\n')[0] : e));
    }
}

function assert(cond, msg) { if (!cond) throw new Error(msg); }
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

(async () => {
    await check('R25-C1 set() is visible to the next get() without an await', async () => {
        const c = new Cache({ enableCompression: false });
        c.set('k1', 'hello');           // NOT awaited - the documented pattern
        assert(c.get('k1') === 'hello', 'the write was not visible: ' + JSON.stringify(c.get('k1')));
        // awaiting the same call still works (a non-thenable resolves to itself)
        const ret = await c.set('k2', 'world');
        assert(ret && ret.key === 'k2', 'set() no longer returns {key, compressed}: ' + JSON.stringify(ret));
        assert(c.get('k2') === 'world', 'the awaited write was not visible');
    });

    await check('R25-C2 a base64-looking payload comes back byte-identical', async () => {
        const c = new Cache();
        const payload = zlib.gzipSync(Buffer.from('TOP SECRET INNER PAYLOAD')).toString('base64');
        // awaited so this pin isolates the ALPHABET GUESS, not C1's async set
        await c.set('already-gzipped', payload, { compress: false });
        const got = c.get('already-gzipped');
        assert(got === payload, 'get() returned different bytes: ' + JSON.stringify(String(got).slice(0, 40)));
        assert(got !== 'TOP SECRET INNER PAYLOAD', 'get() gunzipped a value the caller never asked to compress');
    });

    await check('R25-C3 a genuinely compressed value still round-trips', async () => {
        const c = new Cache();
        const big = 'vant '.repeat(400); // > 1024 chars, compression enabled
        const ret = await c.set('big', big);
        assert(ret && ret.compressed === true, 'the value was not compressed at all: ' + JSON.stringify(ret));
        assert(c.get('big') === big, 'the compressed value did not round-trip');
        // a stored value that starts with the marker but is not valid base64
        // must come back untouched, never throw
        await c.set('fake-marker', '\u0000gz:not-base64!!', { compress: false });
        assert(c.get('fake-marker') === '\u0000gz:not-base64!!', 'a corrupt marker was not returned verbatim');
    });

    await check('R25-C4 hitRate reflects real hits and misses', async () => {
        const c = new Cache({ enableCompression: false });
        await c.set('a', 1);
        c.get('a');            // hit
        c.get('a');            // hit
        c.get('nope');         // miss
        const s = c.stats();
        assert(s.hits === 2 && s.misses === 1, 'counters are wrong: ' + JSON.stringify(s));
        assert(s.hitRate === 0.6667, 'hitRate is ' + s.hitRate + ', expected 0.6667');
        // a compressed hit is still a hit (it used to return before the emit)
        const d = new Cache();
        await d.set('big', 'x'.repeat(2000));
        d.get('big');
        assert(d.stats().hits === 1, 'a compressed hit was not counted: ' + JSON.stringify(d.stats()));
        // a fresh cache answers 0, never NaN
        const fresh = new Cache().stats();
        assert(fresh.hitRate === 0 && Number.isFinite(fresh.hitRate), 'empty hitRate: ' + fresh.hitRate);
    });

    await check('R25-C5 CONTROL: TTL expiry and eviction are unchanged', async () => {
        // awaited on purpose: this control grades TTL/eviction, so it must
        // hold on the pre-fix tree too (where set() is a promise).
        const c = new Cache({ maxSize: 2, enableCompression: false, defaultTTL: 20 });
        await c.set('short', 'v', { ttl: 20 });
        await wait(40);
        assert(c.get('short') === undefined, 'an expired entry was still served');
        assert(c.size() === 0, 'the expired entry was not reclaimed: ' + c.size());

        const e = new Cache({ maxSize: 2, enableCompression: false });
        await e.set('one', 1);
        await e.set('two', 2);
        await e.set('three', 3);
        assert(e.size() === 2, 'maxSize was not enforced: ' + e.size());
        assert(e.get('one') === undefined, 'FIFO did not evict the oldest key');
        assert(e.get('three') === 3, 'the newest key was lost');
    });

    console.log('\n' + passed + ' passed, ' + failed + ' failed');
    if (failed) {
        console.log('\nFailures:');
        for (const f of failures) console.log('  - ' + f);
    }
    process.exit(failed ? 1 : 0);
})();
