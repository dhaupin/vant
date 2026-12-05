#!/usr/bin/env node
/**
 * Round 25 (fifth finding) - the write nobody could see: a stale read cache.
 *
 * `lib/brain.js` caches every successful load in `_brainCache` for 60s, but:
 *   1. `brain.write()` never invalidated the entry it replaced, so the NEXT
 *      load of the same key returned the PRE-write content; and
 *   2. the entry was keyed by the file name alone, so a dual-mode fallback hit
 *      (the stack or the public brain) was cached as if it were the active
 *      brain's own content - another brain's rows served to this one.
 *
 * Measured consequence (memory, the flag carrier): a cold `Memory` instance
 * read the stale cached list, appended its own row, and saved - destroying the
 * row the previous instance had just written, while `remember()` answered
 * `{remembered: true}`. `tests/memory.test.js` "a fresh Memory loads the
 * persisted history instead of overwriting it" was the visible receipt.
 *
 * Run: node tests/brain-cache-write-invalidation.test.js
 */

'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const ROOT = path.resolve(__dirname, '..');
require('./scratch-brain').scratchBrain('cache-inv-' + process.pid);

const brain = require(path.join(ROOT, 'lib', 'brain'));
const { Memory } = require(path.join(ROOT, 'lib', 'memory'));

const results = { passed: 0, failed: 0 };
const tests = [];
function test(name, fn) { tests.push({ name, fn }); }

// ---------------------------------------------------------------- 1. the law
test('a write invalidates the cached copy of the key it replaced', async () => {
    await brain.write('cacheprobe', 'inv-1', 'v1');
    const first = await brain.load('cacheprobe/inv-1'); // populates the cache
    assert.strictEqual(first.content, 'v1', 'setup: the first load must read v1');
    await brain.write('cacheprobe', 'inv-1', 'v2');
    const second = await brain.load('cacheprobe/inv-1');
    assert.strictEqual(second.content, 'v2',
        'the load after the write returned the PRE-write content (stale cache)');
});

test('a write to a specific brain invalidates that key too', async () => {
    const alt = 'cache-inv-alt-' + process.pid;
    await brain.write('cacheprobe', 'inv-2', 'a1', { brain: alt });
    const first = await brain.load('cacheprobe/inv-2', { brain: alt });
    assert.strictEqual(first.content, 'a1', 'setup: the first load must read a1');
    await brain.write('cacheprobe', 'inv-2', 'a2', { brain: alt });
    const second = await brain.load('cacheprobe/inv-2', { brain: alt });
    assert.strictEqual(second.content, 'a2', 'the options.brain write left a stale entry');
    try { fs.rmSync(path.join(brain.getBrainPath('private'), '..', alt), { recursive: true, force: true }); } catch (e) { /* residue */ }
});

// ------------------------------------------------------- 2. the cache key
test('the cache entry is qualified by the brain, not the bare file name', async () => {
    await brain.write('cacheprobe', 'key-1', 'row');
    await brain.load('cacheprobe/key-1');
    const entries = brain.getCacheStats().entries.map((e) => e.name);
    const hit = entries.find((n) => n.endsWith('cacheprobe/key-1'));
    assert.ok(hit, 'no cache entry for the key at all');
    assert.notStrictEqual(hit, 'cacheprobe/key-1',
        'the entry is keyed by the bare name - another brain can read this brain\'s rows');
    assert.ok(hit.includes(brain.currentBrain()),
        'the entry does not name the active brain: ' + hit);
});

// ------------------------------------------- 3. controls: the cache still works
test('control: two loads with no write between them still share one cache entry', async () => {
    await brain.write('cacheprobe', 'ctl-1', 'stable');
    const a = await brain.load('cacheprobe/ctl-1');
    const before = brain.getCacheStats().size;
    const b = await brain.load('cacheprobe/ctl-1');
    const after = brain.getCacheStats().size;
    assert.strictEqual(a.content, 'stable');
    assert.strictEqual(b.content, 'stable');
    assert.strictEqual(after, before, 'the second load added an entry - the cache stopped serving');
});

test('control: disabling the cache still bypasses it entirely', async () => {
    brain.setCache(false);
    try {
        const sizeBefore = brain.getCacheStats().size;
        await brain.write('cacheprobe', 'off-1', 'one');
        await brain.load('cacheprobe/off-1');
        await brain.write('cacheprobe', 'off-1', 'two');
        const r = await brain.load('cacheprobe/off-1');
        assert.strictEqual(r.content, 'two');
        assert.strictEqual(brain.getCacheStats().size, sizeBefore,
            'setCache(false) still wrote a cache entry');
    } finally {
        brain.setCache(true);
    }
});

// ------------------------------------- 4. the end-to-end receipt (data loss)
test('a cold Memory instance preserves the row the previous instance wrote', async () => {
    // Seed the file DIRECTLY: a brain.write here would (post-fix) invalidate the
    // cache and hide the very staleness this pin measures.
    const dir = path.join(brain.getBrainPath(), 'memory');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'experiences.md'), JSON.stringify({
        experiences: [{ type: 'seed-row', data: { n: 0 }, timestamp: Date.now(), vector: [0, 0, 0] }],
    }, null, 2));

    const first = new Memory();
    await first.remember('cold-a-' + process.pid, { n: 1 });
    const second = new Memory(); // a cold instance = the next process
    await second.remember('cold-b-' + process.pid, { n: 2 });

    const rows = JSON.parse(fs.readFileSync(path.join(dir, 'experiences.md'), 'utf8')).experiences.map((e) => e.type);
    assert.ok(rows.includes('cold-a-' + process.pid),
        'the first cold write was destroyed by the second instance: ' + JSON.stringify(rows));
    assert.ok(rows.includes('cold-b-' + process.pid), 'the second row never landed: ' + JSON.stringify(rows));
});

(async () => {
    for (const t of tests) {
        try {
            await t.fn();
            results.passed++;
            console.log(`  ✓ ${t.name}`);
        } catch (e) {
            results.failed++;
            console.log(`  ✗ ${t.name}: ${e.message.split('\n')[0]}`);
        }
    }
    console.log('\n--- RESULTS ---');
    console.log(`  Passed:  ${results.passed}`);
    console.log(`  Failed:  ${results.failed}`);
    console.log(`  Total:   ${results.passed + results.failed}\n`);
    process.exit(results.failed > 0 ? 1 : 0);
})();
