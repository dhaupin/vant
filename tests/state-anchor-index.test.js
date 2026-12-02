#!/usr/bin/env node
/**
 * StateAnchor.lastFor — incremental tail index (perf)
 *
 * state-store's lastAnchorFor() runs on every tree-tier persist (trust,
 * market, consensus). It used to re-read and re-parse the WHOLE append-only
 * .state-anchor.jsonl per call, so each persist cost O(ledger) and the
 * ledger grows forever. lastFor() parses only the bytes appended since its
 * last call. These pins hold it to the exact answer of the full scan
 * (chain().filter(carrier).pop()) through every way the file can change.
 *
 * Run: node tests/state-anchor-index.test.js
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const assert = require('assert');

const ROOT = path.resolve(__dirname, '..');
const { StateAnchor } = require(path.join(ROOT, 'lib', 'state', 'anchor'));

const DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'vant-anchor-index-'));
const FILE = path.join(DIR, '.state-anchor.jsonl');
const H = (c) => c.repeat(64);
const CARRIERS = ['state/trust.json', 'state/market.json', 'state/none.json'];

const results = { passed: 0, failed: 0 };
function test(name, fn) {
    try {
        fn();
        results.passed++;
        console.log(`  ✓ ${name}`);
    } catch (e) {
        results.failed++;
        console.log(`  ✗ ${name}: ${e.message}`);
    }
}

function fullScan(a, carrier) {
    const entries = a.chain().filter(e => e.carrier === carrier);
    if (entries.length === 0) return { state: 'ABSENT' };
    return { state: 'PRESENT', entry: entries[entries.length - 1] };
}
function agrees(a) {
    for (const c of CARRIERS) assert.deepStrictEqual(a.lastFor(c), fullScan(a, c), 'carrier ' + c);
}

console.log('\n⚓ STATE ANCHOR INDEX TESTS\n');

test('absent ledger reads ABSENT', () => {
    const a = new StateAnchor(FILE);
    assert.deepStrictEqual(a.lastFor('state/trust.json'), { state: 'ABSENT' });
});

test('own appends and a peer process append are both seen', () => {
    const a = new StateAnchor(FILE);
    a.anchor(H('1'), 'persist:trust', 'state/trust.json');
    a.anchor(H('2'), 'persist:market', 'state/market.json');
    agrees(a);
    // a second instance stands in for another process appending
    new StateAnchor(FILE).anchor(H('3'), 'persist:trust', 'state/trust.json');
    assert.strictEqual(a.lastFor('state/trust.json').entry.root_hash, H('3'));
    agrees(a);
});

test('unterminated tail line counts, and is re-read once it is extended', () => {
    const a = new StateAnchor(FILE);
    a.lastFor('state/trust.json');
    fs.appendFileSync(FILE, JSON.stringify({ root_hash: H('4'), carrier: 'state/trust.json' }));
    agrees(a);
    assert.strictEqual(a.lastFor('state/trust.json').entry.root_hash, H('4'));
    // the torn row glued to the next append parses as garbage: both skipped
    fs.appendFileSync(FILE, JSON.stringify({ root_hash: H('5'), carrier: 'state/trust.json' }) + '\n');
    agrees(a);
    assert.strictEqual(a.lastFor('state/trust.json').entry.root_hash, H('3'));
});

test('shrink, a same-size rewrite of the last row and inode replacement rebuild the index', () => {
    const a = new StateAnchor(FILE);
    a.anchor(H('6'), 'c', 'state/market.json');
    agrees(a);
    const raw = fs.readFileSync(FILE, 'utf8');
    fs.writeFileSync(FILE, raw.slice(0, raw.indexOf('\n') + 1));             // shrink
    agrees(a);
    fs.writeFileSync(FILE, fs.readFileSync(FILE, 'utf8').replace(H('1'), H('7'))); // same size, last row rewritten
    agrees(a);
    assert.strictEqual(a.lastFor('state/trust.json').entry.root_hash, H('7'));
    fs.writeFileSync(FILE + '.next', JSON.stringify({ root_hash: H('8'), carrier: 'state/market.json' }) + '\n');
    fs.renameSync(FILE + '.next', FILE);                                     // new inode
    agrees(a);
    assert.strictEqual(a.lastFor('state/market.json').entry.root_hash, H('8'));
});

test('a null row keeps the full scan\'s TypeError', () => {
    const a = new StateAnchor(FILE);
    fs.appendFileSync(FILE, 'null\n');
    assert.throws(() => fullScan(a, 'state/trust.json'), TypeError);
    assert.throws(() => a.lastFor('state/trust.json'), TypeError);
});

test('returned entries are fresh objects', () => {
    fs.rmSync(FILE, { force: true });
    const a = new StateAnchor(FILE);
    a.anchor(H('9'), 'c', 'state/trust.json');
    a.lastFor('state/trust.json').entry.root_hash = 'mutated';
    assert.strictEqual(a.lastFor('state/trust.json').entry.root_hash, H('9'));
});

test('a ledger that grows does not re-parse old rows (perf)', () => {
    fs.rmSync(FILE, { force: true });
    const rows = [];
    for (let i = 0; i < 20000; i++) {
        rows.push(JSON.stringify({ root_hash: H('a'), timestamp: i, cause: 'persist:trust', carrier: 'state/trust.json' }));
    }
    fs.writeFileSync(FILE, rows.join('\n') + '\n');
    const a = new StateAnchor(FILE);
    a.lastFor('state/trust.json'); // one-time index build
    let parsed = 0;
    const realParse = JSON.parse;
    JSON.parse = function (...args) { parsed++; return realParse.apply(this, args); };
    try {
        for (let i = 0; i < 50; i++) {
            a.anchor(H('b'), 'persist:trust', 'state/trust.json');
            a.lastFor('state/trust.json');
        }
    } finally {
        JSON.parse = realParse;
    }
    assert.ok(parsed <= 200, 'expected O(appended) parses, got ' + parsed);
    agrees(a);
});

fs.rmSync(DIR, { recursive: true, force: true });
console.log(`\n${results.passed} passed, ${results.failed} failed`);
process.exit(results.failed > 0 ? 1 : 0);
