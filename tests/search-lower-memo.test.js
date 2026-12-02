#!/usr/bin/env node
/**
 * perf(search): keyword scoring lowercases each corpus doc ONCE.
 *
 * queryBrain() lowercased the full content of every corpus doc on every
 * query, although brain.loadCorpus() hands back the same cached doc objects
 * each time. The lowercased text is now memoised per doc object and reused
 * only while doc.content is the very string it was computed from.
 *
 * Pins: (1) a repeat query lowercases no doc content again (base: every
 * doc, every query); (2) results are unchanged; (3) a doc whose content
 * changes in place is re-lowercased, so the next query sees the new text.
 *
 * Run: node tests/search-lower-memo.test.js
 */

'use strict';
process.env.VANT_PUBLIC_PIN = '1';
const SCRATCH = require('./scratch-brain').scratchBrain('search-lower-' + Date.now().toString(36));

const fs = require('fs');
const path = require('path');
const ROOT = path.resolve(__dirname, '..');

const results = { passed: 0, failed: 0 };
function test(name, ok, detail) {
    if (ok) { results.passed++; console.log(`  ✓ ${name}`); }
    else { results.failed++; console.log(`  ✗ ${name}${detail ? ': ' + detail : ''}`); }
}

const dir = path.join(ROOT, 'models', 'private', SCRATCH);
fs.mkdirSync(dir, { recursive: true });
fs.writeFileSync(path.join(dir, 'start.md'), '# Start\n\nEntry point.\n');
for (let i = 0; i < 6; i++) {
    const body = (i % 2 ? 'The Ledger Journal keeps receipts. ' : 'Plain prose only. ').repeat(80);
    fs.writeFileSync(path.join(dir, `memo-note-${i}.md`), `# Note ${i}\n\n${body}\n`);
}

const brain = require(path.join(ROOT, 'lib', 'brain'));
const search = require(path.join(ROOT, 'lib', 'search'));

// count toLowerCase calls on long strings (doc bodies; queries/titles are short)
const origLower = String.prototype.toLowerCase;
let bigLowers = 0;
function countLowers(on) {
    // eslint-disable-next-line no-extend-native
    String.prototype.toLowerCase = on
        ? function () { if (this.length > 1000) bigLowers++; return origLower.call(this); }
        : origLower;
}

(async () => {
    console.log('\n🔎 SEARCH — corpus lowercasing is memoised per doc\n');
    const names = (r) => r.results.map((d) => d.name || d.title || '').sort().join(',');

    const first = await search.queryBrain('ledger journal');
    test('query finds the matching notes (case-insensitive)',
        first.results.length === 3, `hits=${first.results.length}`);

    bigLowers = 0;
    countLowers(true);
    let second;
    try { second = await search.queryBrain('ledger journal'); } finally { countLowers(false); }
    test('repeat query lowercases no doc body again', bigLowers === 0, `long toLowerCase calls=${bigLowers}`);
    test('repeat query returns the same results', names(second) === names(first) && second.context === first.context);

    // mutate a cached doc in place: the memo must not serve stale text
    const corpus = await brain.loadCorpus();
    const plain = corpus.find((d) => /Plain prose only/.test(d.content || ''));
    plain.content = plain.content + '\nNow mentions the LEDGER JOURNAL too.\n';
    const third = await search.queryBrain('ledger journal');
    test('a doc whose content changed is re-lowercased (new hit appears)',
        third.results.length === 4 && third.results.includes(plain), `hits=${third.results.length}`);

    console.log(`\n=== search lower memo: ${results.passed} passed, ${results.failed} failed ===\n`);
    process.exit(results.failed ? 1 : 0);
})().catch((e) => { console.error('THREW: ' + (e && e.stack ? e.stack : e)); process.exit(1); });
