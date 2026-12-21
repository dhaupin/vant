#!/usr/bin/env node
/**
 * scripts/scan-bounds.js pins.
 *
 * The scan exists because vant#619's class is a collection that grows with
 * traffic and never evicts: it passes every test, it is invisible in a short
 * run, and it shows up as memory after a day. So the pins are:
 *
 *   1. a module-level Map written per call with no cap is a FINDING
 *   2. every bound mechanism is recognised: a size cap, a delete/clear, a Weak
 *      container, a fixed key, and a registration function
 *   3. honest shapes are not flagged: a container nothing writes, and an
 *      instance field (its object's lifetime is the bound, not this scan's job)
 *   4. the CLI fails a fixture and passes this tree
 *   5. every ledger row still matches a live collection (a stale blessing fails)
 *   6. the known gaps are pinned by name, and each names the cap it needs
 */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const SCANNER = path.join(ROOT, 'scripts', 'scan-bounds.js');
const { scan, scanText, staleAllowEntries, ALLOW } = require(SCANNER);

let passed = 0, failed = 0;
function test(name, fn) {
    try { fn(); passed++; console.log('  \u2713 ' + name); }
    catch (e) { failed++; console.log('  \u2717 ' + name + ': ' + String(e.message || e).split('\n')[0]); }
}

function tree(files) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'scan-bounds-'));
    for (const [rel, text] of Object.entries(files)) {
        const abs = path.join(dir, rel);
        fs.mkdirSync(path.dirname(abs), { recursive: true });
        fs.writeFileSync(abs, text);
    }
    return dir;
}
const cli = (dir) => spawnSync(process.execPath, [SCANNER, '--json', '--target', dir, '--dir', '.'], { encoding: 'utf8', timeout: 30000 });
const rm = (dir) => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch (_e) { /* leave */ } };
const only = (records) => records.filter((r) => !r.verdict);

console.log('\n=== bounds scan pins ===\n');

// ---------- 1. the issue's class is a finding ----------
test('a module-level Map written per call with no cap is a finding', () => {
    const recs = scanText([
        "'use strict';",
        'const _cache = new Map();',
        'function remember(key, value) {',
        '    _cache.set(key, value);',
        '    return value;',
        '}',
        'module.exports = { remember };'
    ].join('\n'));
    const open = only(recs);
    assert.strictEqual(open.length, 1, 'expected one unbounded record, got ' + JSON.stringify(open));
    assert.strictEqual(open[0].name, '_cache');
    assert.deepStrictEqual(open[0].functions, ['remember']);
});

test('an array appended per event with no trim is a finding too', () => {
    const open = only(scanText([
        'const history = [];',
        'function note(event) {',
        '    history.push(event);',
        '}'
    ].join('\n')));
    assert.strictEqual(open.length, 1);
    assert.strictEqual(open[0].name, 'history');
});

// ---------- 2. every bound mechanism counts ----------
test('a size cap proves the bound (the line is the evidence)', () => {
    const recs = scanText([
        'const _cache = new Map();',
        'const MAX = 100;',
        'function remember(k, v) {',
        '    if (_cache.size >= MAX) _cache.delete([..._cache.keys()][0]);',
        '    _cache.set(k, v);',
        '}'
    ].join('\n'));
    assert.strictEqual(recs.length, 1);
    assert.strictEqual(recs[0].verdict, 'bounded');
    assert.match(recs[0].evidence, /^line \d+$/);
});

test('a bare delete/clear elsewhere proves the bound', () => {
    const recs = scanText([
        'const seen = new Set();',
        'function add(id) { seen.add(id); }',
        'function forget(id) { seen.delete(id); }'
    ].join('\n'));
    assert.strictEqual(recs[0].verdict, 'bounded');
});

test('a Math.min cap beside it proves the bound', () => {
    const recs = scanText([
        'const queue = [];',
        'function push(item) {',
        '    queue.push(item);',
        '    queue.length = Math.min(queue.length, 50);',
        '}'
    ].join('\n'));
    assert.strictEqual(recs[0].verdict, 'bounded');
});

test('a Weak container is bounded by the collector', () => {
    const recs = scanText([
        'const _memo = new WeakMap();',
        'function memo(o, v) { _memo.set(o, v); }'
    ].join('\n'));
    assert.strictEqual(recs[0].verdict, 'weak');
});

test('a fixed key domain proves the bound (literals and CONSTs)', () => {
    const recs = scanText([
        'const _byKind = new Map();',
        'function note(kind, v) { _byKind.set(kind, v); }'
    ].join('\n'));
    // `kind` is a parameter: not fixed. The literal form is:
    const literal = scanText([
        'const _buckets = new Map();',
        'function note(v) {',
        "    _buckets.set('org:create', v);",
        "    _buckets.set('dept:create', v);",
        '}'
    ].join('\n'));
    assert.strictEqual(recs[0].verdict, null, 'a parameter key was treated as fixed');
    assert.strictEqual(literal[0].verdict, 'fixed-key');
});

test('a registration function proves the bound', () => {
    const recs = scanText([
        'const _methods = new Map();',
        'function registerMethod(name, fn) { _methods.set(name, fn); }'
    ].join('\n'));
    assert.strictEqual(recs[0].verdict, 'register');
    assert.match(recs[0].evidence, /registerMethod/);
});

// ---------- 3. honest shapes are not flagged ----------
test('a container nothing writes is not reported at all', () => {
    assert.strictEqual(scanText('const _spare = new Map();\nmodule.exports = {};').length, 0);
});

test('an instance field is out of scope (its object owns the lifetime)', () => {
    const recs = scanText([
        'class Cache {',
        '    constructor() {',
        '        this._rows = new Map();',
        '    }',
        '    put(k, v) { this._rows.set(k, v); }',
        '}'
    ].join('\n'));
    assert.strictEqual(recs.length, 0);
});

test('a read is not a write', () => {
    assert.strictEqual(scanText([
        'const _rows = new Map();',
        'function look(k) { return _rows.get(k); }'
    ].join('\n')).length, 0);
});

// ---------- 4. the CLI fails a fixture and passes this tree ----------
test('the CLI exits 1 on a fixture with an unbounded collection', () => {
    const dir = tree({
        'lib/leak.js': 'const _seen = new Set();\nfunction note(id) { _seen.add(id); }\nmodule.exports = { note };\n'
    });
    try {
        const r = cli(dir);
        assert.strictEqual(r.status, 1, 'expected exit 1, got ' + r.status + ': ' + r.stderr);
        const out = JSON.parse(r.stdout);
        assert.strictEqual(out.findings.length, 1);
        assert.strictEqual(out.findings[0].name, '_seen');
    } finally { rm(dir); }
});

test('the CLI exits 0 on a fixture where every collection is bounded', () => {
    const dir = tree({
        'lib/ok.js': [
            'const _cap = new Map();',
            'const MAX = 10;',
            'function put(k, v) {',
            '    if (_cap.size >= MAX) return false;',
            '    _cap.set(k, v);',
            '    return true;',
            '}',
            'module.exports = { put };'
        ].join('\n')
    });
    try {
        const r = cli(dir);
        assert.strictEqual(r.status, 0, 'expected exit 0, got ' + r.status + ': ' + r.stderr);
        assert.strictEqual(JSON.parse(r.stdout).findings.length, 0);
    } finally { rm(dir); }
});

// ---------- 5. this tree passes, and the ledger is live ----------
const real = scan();
test('this tree has no unreviewed unbounded collection', () => {
    assert.strictEqual(real.findings.length, 0,
        'unreviewed: ' + real.findings.map((f) => f.file + ':' + f.line + ' ' + f.name).join(', '));
});
test('every ledger row matches a live collection (no stale blessing)', () => {
    assert.strictEqual(staleAllowEntries(real.allowed).length, 0,
        'stale: ' + staleAllowEntries(real.allowed).map((a) => a.file + ' ' + a.name).join(', '));
});
test('the scan proves more bounds than it blesses', () => {
    assert.ok(real.bounded.length > real.allowed.length,
        'proved ' + real.bounded.length + ' vs reviewed ' + real.allowed.length);
});
test('the CLI exits 0 on this tree', () => {
    const r = spawnSync(process.execPath, [SCANNER, '--json'], { cwd: ROOT, encoding: 'utf8', timeout: 60000 });
    assert.strictEqual(r.status, 0, 'scan exited ' + r.status);
    const out = JSON.parse(r.stdout);
    assert.strictEqual(out.stale.length, 0);
});

// ---------- 6. the known gaps are pinned, with their cap ----------
test('the known gaps are pinned by name (a fix must delete its row)', () => {
    // 2 -> 0 (vant#823): the encrypt tracker REFUSES a new pinned-salt pair past
    // 4096 rather than evicting one (an evicted counter reads as 0 and reuses a
    // nonce), and the kernel journal is a WINDOW over a continuous sequence
    // (`_baseSeq` + `census().dropped`) rather than a renumbering compaction.
    // Pinned by tests/bounds-last-two.test.js B1-B6.
    const expected = [].sort();
    // 9 -> 7 (vant#816): lib/vaf.js failedAttempts now releases its row on a
    // block and holds a 20,000 ceiling, and lib/sudo.js _grants drops a row
    // that holds no scopes. Pinned by tests/bounds-closed.test.js B2-B4.
    //
    // 7 -> 2 (vant#818): the evolution record and the delegation history are
    // rings that count what they drop, the spend-rate table releases an id
    // whose window has aged out and holds a 5,000-agent ceiling, and the
    // consensus audit fallback keeps its last 500 rows. Pinned by D1-D4.
    // The two that remain are NOT deferred out of convenience: the encrypt
    // nonce counter must not forget (a forgotten count is a reused nonce), and
    // the kernel journal IS the chain - its cap belongs in a compaction it
    // does not have.
    const got = ALLOW.filter((a) => a.decision === 'gap').map((a) => a.file + ' ' + a.name).sort();
    assert.deepStrictEqual(got, expected);
});

test('every gap row names a cap, a sweep or a trim (not just "known")', () => {
    for (const row of ALLOW.filter((a) => a.decision === 'gap')) {
        assert.match(row.why, /cap|sweep|trim|prune|keep the last|compact/i,
            row.file + ' ' + row.name + ' names no cap: ' + row.why);
    }
});

test('every reviewed row carries a reason of real length', () => {
    for (const row of ALLOW) {
        assert.ok(row.why && row.why.trim().length >= 20, row.file + ' ' + row.name + ' has no reason');
    }
});

test('no ledger row blesses a Weak container it cannot see (the rule keeps them)', () => {
    const weakNames = real.bounded.filter((b) => b.verdict === 'weak').map((b) => b.file + ' ' + b.name);
    for (const name of weakNames) {
        assert.ok(!ALLOW.some((a) => a.file + ' ' + a.name === name),
            name + ' is a Weak container but has a ledger row: delete the row, the rule proves it');
    }
});

console.log('\n=== bounds scan: ' + passed + ' passed, ' + failed + ' failed ===\n');
process.exit(failed === 0 ? 0 : 1);
