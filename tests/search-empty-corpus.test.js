#!/usr/bin/env node
/**
 * search.semantic is KEY-HONEST on an empty corpus.
 *
 * The wall caught this the honest way: every sweep suite runs against its own
 * empty scratch brain, and embed-projection's "plain calls carry a null
 * projection" pin failed there while passing on a populated brain. The
 * empty-corpus early return answered `{ results: [], context: '' }` - no
 * `memories`, no `projection` key at all - so a consumer reading
 * `out.projection` saw `undefined` instead of the honest null, and a
 * dashboard map could not tell "no corpus" from "shape drift".
 *
 * Run: node tests/search-empty-corpus.test.js
 */

'use strict';
// FULL pin: this suite grades the EMPTY-corpus branch, so it needs both halves
// of the brain empty (VANT_PUBLIC_PIN is opt-in - install-level suites still
// read the OS template while a private brain is pinned).
process.env.VANT_PUBLIC_PIN = '1';
require('./scratch-brain').scratchBrain('search-empty-' + Date.now().toString(36));

const path = require('path');
const ROOT = path.resolve(__dirname, '..');

const results = { passed: 0, failed: 0 };
function test(name, ok, detail) {
    if (ok) { results.passed++; console.log(`  ✓ ${name}`); }
    else { results.failed++; console.log(`  ✗ ${name}${detail ? ': ' + detail : ''}`); }
}

const search = require(path.join(ROOT, 'lib', 'search'));

(async () => {
    console.log('\n🔎 SEMANTIC SEARCH — empty corpus stays key-honest\n');

    const plain = await search.semantic('identity', { limit: 3 });
    test('plain call on an empty corpus returns the full key set',
        ['context', 'memories', 'projection', 'results'].every((k) => Object.prototype.hasOwnProperty.call(plain, k)),
        JSON.stringify(Object.keys(plain)));
    test('plain call answers an honest null projection (never undefined)',
        plain.projection === null, 'projection: ' + String(plain.projection));
    test('empty corpus answers empty results and memories',
        Array.isArray(plain.results) && plain.results.length === 0 &&
        Array.isArray(plain.memories) && plain.memories.length === 0,
        JSON.stringify({ results: plain.results, memories: plain.memories }));

    const projected = await search.semantic('identity', { limit: 3, withProjection: true });
    test('withProjection on an empty corpus is the same honest shape',
        projected.projection === null && Array.isArray(projected.memories) &&
        projected.memories.length === 0 && projected.results.length === 0,
        JSON.stringify({ projection: projected.projection, keys: Object.keys(projected) }));

    console.log(`\n=== search empty corpus: ${results.passed} passed, ${results.failed} failed ===\n`);
    process.exit(results.failed ? 1 : 0);
})().catch((e) => { console.error('THREW: ' + (e && e.stack ? e.stack : e)); process.exit(1); });
