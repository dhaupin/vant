#!/usr/bin/env node
/**
 * Red-team stack pins (T1221-VANT-X01W2): many CLI passes in one file.
 *
 * A. Memory document/geometry doors took flags as data:
 *    `memory learn k --bogus` stored the flag as content, `memory learn
 *    --bogus k v` shifted key/text, `memory address --bogus` stored the flag,
 *    and `memory list --bogus` ignored the typo. Top-level `vant learn k` with
 *    no content stored an empty document and printed success; `vant learn k
 *    --bogus` and `vant remember k --bogus` stored `--bogus`; `vant address
 *    --bogus` stored the flag; its help promised `--ttl`, which it never read.
 * B. Search checked flags only in the action slot: `search hello --bogus` and
 *    `search -r --bogus hello` ran as if the typo was absent, `--limit abc` /
 *    `--max-tokens abc` / `0` silently used defaults, and `--hyde` after the
 *    query was ignored.
 * C. Compress parsed numbers with parseInt/parseFloat and accepted NaN, `0`
 *    and missing option values; unknown flags after the input were ignored.
 * D. Rerank ignored unknown flags after the query, accepted `-k` / `-t` with
 *    no value as the default, and rejected options placed before the query.
 * E. Prune silently defaulted on `--stale-days=abc` / `--interval=abc`, and
 *    accepted `--stale-days=-5` (everything stale) and ignored unknown flags.
 * F. Geometry joined flags into stored data (`geometry store k --bogus`,
 *    `geometry address --bogus`, `geometry barcode --bogus`); metrics accepted
 *    non-numeric `inc` values as 1, took `5abc` as 5 for gauge/observe, and
 *    ignored unknown flags on every subcommand.
 *
 * Run: node tests/redteam-cli-stack.test.js
 */

'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const VANT_BIN = path.join(ROOT, 'bin', 'vant.js');
const BRAIN = 'redteam-stack-' + process.pid;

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

function withTemp(fn) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vant-stack-'));
    const brainDir = path.join(dir, 'models', 'private', BRAIN);
    fs.mkdirSync(brainDir, { recursive: true });
    fs.writeFileSync(path.join(brainDir, 'identity.md'), '# identity\nstack probe\n');
    fs.writeFileSync(path.join(dir, 'in.txt'), 'hello world\n');
    const env = { ...process.env, VANT_GATE_QUIET: '1', VANT_BRAIN_QUIET: '1', VANT_BRAIN: BRAIN };
    for (const k of ['MODEL_PATH', 'VANT_BRAIN_PATH', 'VANT_STORAGE_PATH']) delete env[k];
    try {
        return fn(dir, env);
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
}

function runVant(args, cwd, env) {
    return spawnSync(process.execPath, [VANT_BIN, ...args], {
        cwd, env, encoding: 'utf8', timeout: 60000,
    });
}

function both(r) { return (r.stdout || '') + (r.stderr || ''); }
function assert(cond, msg) { if (!cond) throw new Error(msg); }

function expectRefusal(r, pattern, label) {
    assert(r.status === 2, `${label}: expected exit 2, got ${r.status}: ${both(r).trim().slice(0, 200)}`);
    assert(pattern.test(both(r)), `${label}: missing ${pattern}: ${both(r).trim().slice(0, 200)}`);
}

console.log('\n🛡️  RED-TEAM CLI STACK PINS\n');

// ---------- A. Memory document, geometry and list doors ----------

test('A1 memory learn refuses a flag as content and writes nothing', () => withTemp((cwd, env) => {
    const r = runVant(['memory', 'learn', 'k', '--bogus'], cwd, env);
    expectRefusal(r, /Unknown option: --bogus/, 'memory learn flag content');
    assert(!/Learned:/.test(r.stdout || ''), 'printed Learned despite refusal');
    const q = runVant(['memory', 'query', 'k'], cwd, env);
    assert(!/--bogus/.test(q.stdout || ''), 'flag reached storage: ' + both(q).trim());
}));

test('A2 memory learn refuses a flag in the key slot and does not shift data', () => withTemp((cwd, env) => {
    const r = runVant(['memory', 'learn', '--bogus', 'k', 'v'], cwd, env);
    expectRefusal(r, /Unknown option: --bogus/, 'memory learn flag key');
    assert(!/Learned:/.test(r.stdout || ''), 'printed Learned despite refusal');
    const q = runVant(['memory', 'query', 'k'], cwd, env);
    assert(!/k v/.test(q.stdout || ''), 'wrote shifted data: ' + both(q).trim());
}));

test('A3 memory learn refuses empty content', () => withTemp((cwd, env) => {
    const r = runVant(['memory', 'learn', 'k', '   '], cwd, env);
    expectRefusal(r, /Usage: vant memory learn <key> <content>/, 'memory learn empty');
    assert(!/Learned:/.test(r.stdout || ''), 'printed Learned with empty content');
}));

test('A4 memory address refuses a flag instead of storing it', () => withTemp((cwd, env) => {
    const r = runVant(['memory', 'address', '--bogus'], cwd, env);
    expectRefusal(r, /Unknown option: --bogus/, 'memory address flag');
    assert(!/Addressed:/.test(r.stdout || ''), 'printed Addressed despite refusal');
}));

test('A5 memory list refuses unexpected arguments', () => withTemp((cwd, env) => {
    const r = runVant(['memory', 'list', '--bogus'], cwd, env);
    expectRefusal(r, /Unknown option: --bogus/, 'memory list flag');
    assert(!/\"semantic\"/.test(r.stdout || ''), 'printed stats despite refusal');
}));

test('A6 vant learn needs content and refuses a flag as content', () => withTemp((cwd, env) => {
    const empty = runVant(['learn', 'k'], cwd, env);
    expectRefusal(empty, /needs document content/, 'top learn empty');
    assert(!/Learned:/.test(empty.stdout || ''), 'empty learn printed Learned');
    const flag = runVant(['learn', 'k', '--bogus'], cwd, env);
    expectRefusal(flag, /Unknown option: --bogus/, 'top learn flag');
    assert(!/Learned:/.test(flag.stdout || ''), 'flag learn printed Learned');
}));

test('A7 vant learn and remember refuse a flag in the key slot', () => withTemp((cwd, env) => {
    const l = runVant(['learn', '--bogus', 'k', 'v'], cwd, env);
    expectRefusal(l, /Unknown option: --bogus/, 'top learn flag key');
    const m = runVant(['remember', '--bogus', 'k', 'v'], cwd, env);
    expectRefusal(m, /Unknown option: --bogus/, 'top remember flag key');
}));

test('A8 vant remember refuses a flag as the stored value', () => withTemp((cwd, env) => {
    const r = runVant(['remember', 'k', '--bogus'], cwd, env);
    expectRefusal(r, /Unknown option: --bogus/, 'top remember flag');
    assert(!/Remembered:/.test(r.stdout || ''), 'printed Remembered despite refusal');
}));

test('A9 vant address refuses a flag and its fake --ttl option', () => withTemp((cwd, env) => {
    const flag = runVant(['address', '--bogus'], cwd, env);
    expectRefusal(flag, /Unknown option: --bogus/, 'top address flag');
    const ttl = runVant(['address', '{\"a\":1}', '--ttl', '1000'], cwd, env);
    expectRefusal(ttl, /Unknown option: --ttl/, 'top address ttl');
    assert(!/Addressed:/.test(both(flag) + both(ttl)), 'printed Addressed despite refusal');
}));

test('A10 vant locate refuses a flag instead of searching for it', () => withTemp((cwd, env) => {
    const r = runVant(['locate', '--bogus'], cwd, env);
    expectRefusal(r, /Unknown option: --bogus/, 'top locate flag');
}));

test('A11 controls: memory learn, vant learn/remember, address/locate still work', () => withTemp((cwd, env) => {
    const ml = runVant(['memory', 'learn', 'doc1', 'body one'], cwd, env);
    assert(ml.status === 0 && /Learned: doc1/.test(ml.stdout || ''), 'memory learn control failed: ' + both(ml).trim().slice(0, 200));
    const tl = runVant(['learn', 'doc2', 'body two'], cwd, env);
    assert(tl.status === 0 && /Learned: doc2/.test(tl.stdout || ''), 'top learn control failed: ' + both(tl).trim().slice(0, 200));
    const q = runVant(['memory', 'query', 'doc2'], cwd, env);
    assert(q.status === 0 && /body two/.test(q.stdout || ''), 'learned document not readable: ' + both(q).trim().slice(0, 200));
    const tr = runVant(['remember', 'st1', 'val one'], cwd, env);
    assert(tr.status === 0 && /Remembered: st1/.test(tr.stdout || ''), 'top remember control failed: ' + both(tr).trim().slice(0, 200));
    const rec = runVant(['memory', 'recall', 'st1'], cwd, env);
    assert(rec.status === 0 && /val one/.test(rec.stdout || ''), 'remembered state not readable: ' + both(rec).trim().slice(0, 200));
    const addr = runVant(['address', '{\"note\":\"stack\"}'], cwd, env);
    assert(addr.status === 0, 'address control failed: ' + both(addr).trim().slice(0, 200));
    const code = (both(addr).match(/Addressed:\s*(\S+)/) || [])[1];
    assert(code, 'address control printed no barcode: ' + both(addr).trim().slice(0, 200));
    const loc = runVant(['locate', code], cwd, env);
    assert(loc.status === 0 && /stack/.test(loc.stdout || ''), 'locate control failed: ' + both(loc).trim().slice(0, 200));
}));

// ---------- B. Search option parsing ----------

for (const [label, argv] of [
    ['bad limit', ['search', 'hello', '-l', 'abc']],
    ['zero limit', ['search', 'hello', '--limit', '0']],
    ['bad max-tokens', ['search', 'hello', '-t', 'abc']],
    ['zero max-tokens', ['search', 'hello', '--max-tokens', '0']],
]) {
    test(`B1 search refuses ${label}`, () => withTemp((cwd, env) => {
        const r = runVant(argv, cwd, env);
        expectRefusal(r, /must be a positive whole number/, 'search ' + label);
        assert(!/Search:/.test(r.stdout || ''), 'ran search despite bad number: ' + both(r).trim().slice(0, 200));
    }));
}

test('B2 search refuses an unknown flag after the query', () => withTemp((cwd, env) => {
    const r = runVant(['search', 'hello', '--bogus'], cwd, env);
    expectRefusal(r, /Unknown flag \"--bogus\"/, 'search trailing flag');
    assert(!/Search:/.test(r.stdout || ''), 'ran search despite unknown flag');
}));

test('B3 search refuses an unknown flag after a leading boolean flag', () => withTemp((cwd, env) => {
    const r = runVant(['search', '-r', '--bogus', 'hello'], cwd, env);
    expectRefusal(r, /Unknown flag \"--bogus\"/, 'search bool then flag');
    assert(!/Search:/.test(r.stdout || ''), 'ran search despite unknown flag');
}));

test('B4 search refuses --hyde / --stats placed after the query', () => withTemp((cwd, env) => {
    const h = runVant(['search', 'hello', '--hyde'], cwd, env);
    expectRefusal(h, /`--hyde` must be the first argument/, 'search trailing hyde');
    const s = runVant(['search', 'hello', '--stats'], cwd, env);
    expectRefusal(s, /`--stats` must be the first argument/, 'search trailing stats');
}));

test('B5 controls: search accepts valid flags after query and before query', () => withTemp((cwd, env) => {
    const a = runVant(['search', 'hello', '-l', '3', '-t', '500'], cwd, env);
    assert(a.status === 0 && /Search: hello/.test(a.stdout || ''), 'valid search failed: ' + both(a).trim().slice(0, 200));
    const b = runVant(['search', '--hybrid', 'hello', '-l', '3'], cwd, env);
    assert(b.status === 0 && /Search: hello/.test(b.stdout || ''), 'flags-first hybrid search failed: ' + both(b).trim().slice(0, 200));
    const c = runVant(['search', 'hello', '--hybrid'], cwd, env);
    assert(c.status === 0 && /Search: hello/.test(c.stdout || ''), 'trailing --hybrid failed: ' + both(c).trim().slice(0, 200));
}));

// ---------- C. Compress numeric and flag parsing ----------

for (const [label, argv, pat] of [
    ['window abc', ['compress', 'in.txt', '--window', 'abc'], /--window must be a positive whole number/],
    ['window 0', ['compress', 'in.txt', '-w', '0'], /--window must be a positive whole number/],
    ['threshold abc', ['compress', 'in.txt', '--threshold', 'abc'], /--threshold must be a number between 0 and 1/],
    ['threshold 2', ['compress', 'in.txt', '-t', '2'], /--threshold must be a number between 0 and 1/],
    ['threshold -0.1', ['compress', 'in.txt', '-t', '-0.1'], /--threshold must be a number between 0 and 1/],
    ['sensitivity abc', ['compress', 'in.txt', '--adaptive', '-k', 'abc'], /--sensitivity must be a positive number/],
    ['sensitivity 0', ['compress', 'in.txt', '--adaptive', '--sensitivity', '0'], /--sensitivity must be a positive number/],
    ['unknown flag', ['compress', 'in.txt', '--bogus'], /unknown option \"--bogus\"/],
]) {
    test(`C1 compress refuses ${label}`, () => withTemp((cwd, env) => {
        const r = runVant(argv, cwd, env);
        expectRefusal(r, pat, 'compress ' + label);
        assert(!/\[Entropy\] Created|\[Entropy\] Compressing|\[Entropy\] Adaptive mode/.test(r.stdout || ''),
            'ran compress despite bad input: ' + both(r).trim().slice(0, 200));
    }));
}

for (const flag of ['-w', '--window', '-t', '--threshold', '-o', '--output', '-k', '--sensitivity']) {
    test(`C2 compress refuses ${flag} with no value`, () => withTemp((cwd, env) => {
        const r = runVant(['compress', 'in.txt', flag], cwd, env);
        expectRefusal(r, new RegExp(flag + ' requires a value'), 'compress missing ' + flag);
        assert(!/\[Entropy\] Created|\[Entropy\] Compressing/.test(r.stdout || ''), 'ran compress with missing value');
    }));
}

test('C3 controls: compress stats and a valid compress still work', () => withTemp((cwd, env) => {
    const s = runVant(['compress', 'in.txt', '--stats'], cwd, env);
    assert(s.status === 0 && /Entropy Statistics/.test(s.stdout || ''), 'compress --stats control failed: ' + both(s).trim().slice(0, 200));
    const c = runVant(['compress', 'in.txt', '--window', '4', '--threshold', '0.5', '--output', 'latent'], cwd, env);
    assert(c.status === 0 && /\[Entropy\] Created/.test(c.stdout || ''), 'compress control failed: ' + both(c).trim().slice(0, 200));
}));

// ---------- D. Rerank flags, values and option order ----------

test('D1 rerank refuses an unknown flag after the query', () => withTemp((cwd, env) => {
    const r = runVant(['rerank', 'hello', '--bogus'], cwd, env);
    expectRefusal(r, /Unknown option: --bogus/, 'rerank unknown flag');
    assert(!/\[Rerank\]|\[Refine\]|\[Compress\]/.test(r.stdout || ''), 'ran rerank despite unknown flag');
}));

for (const [label, argv] of [
    ['top-k no value', ['rerank', 'hello', '-k']],
    ['max-tokens no value', ['rerank', 'hello', '-t']],
    ['refine top-k no value', ['rerank', 'refine', 'hello', '--top-k']],
    ['compress max-tokens no value', ['rerank', 'compress', '-t']],
]) {
    test(`D2 rerank refuses ${label}`, () => withTemp((cwd, env) => {
        const r = runVant(argv, cwd, env);
        expectRefusal(r, /requires a value/, 'rerank ' + label);
        assert(!/\[Rerank\]|\[Refine\]|\[Compress\]/.test(r.stdout || ''), 'ran rerank with missing value');
    }));
}

test('D3 rerank accepts options before the query and still works', () => withTemp((cwd, env) => {
    const r = runVant(['rerank', '--top-k', '10', 'hello'], cwd, env);
    assert(r.status === 0, 'options-first rerank failed: ' + both(r).trim().slice(0, 200));
    assert(!/Missing query/.test(both(r)), 'options-first rerank treated as missing query');
}));

test('D4 controls: missing query exit 1 and compress with valid -t', () => withTemp((cwd, env) => {
    const m = runVant(['rerank'], cwd, env);
    assert(m.status === 1 && /Missing query/.test(both(m)), 'missing query contract changed: ' + both(m).trim().slice(0, 200));
    const c = runVant(['rerank', 'compress', '-t', '50'], cwd, env);
    assert(c.status === 0, 'rerank compress control failed: ' + both(c).trim().slice(0, 200));
}));

// ---------- E. Prune numeric and flag parsing ----------

for (const [label, argv] of [
    ['stale-days abc', ['prune', '--list', '--stale-days=abc']],
    ['stale-days negative', ['prune', '--list', '--stale-days=-5']],
    ['stale-days empty', ['prune', '--list', '--stale-days=']],
    ['interval abc', ['prune', '--list', '--interval=abc']],
    ['interval zero', ['prune', '--list', '--interval=0']],
    ['interval negative', ['prune', '--list', '--interval=-5']],
]) {
    test(`E1 prune refuses ${label}`, () => withTemp((cwd, env) => {
        const r = runVant(argv, cwd, env);
        expectRefusal(r, /\[Prune\] --(stale-days|interval) must be/, 'prune ' + label);
        assert(!/Prunable files|\[Prune\] Results/.test(r.stdout || ''), 'ran prune despite bad number');
    }));
}

test('E2 prune refuses an unknown flag', () => withTemp((cwd, env) => {
    const r = runVant(['prune', '--list', '--bogus'], cwd, env);
    expectRefusal(r, /\[Prune\] Unknown option: --bogus/, 'prune unknown flag');
    assert(!/Prunable files|\[Prune\] Results/.test(r.stdout || ''), 'ran prune despite unknown flag');
}));

test('E3 controls: prune --list and --dry-run with valid values still work', () => withTemp((cwd, env) => {
    const l = runVant(['prune', '--list', '--stale-days=0'], cwd, env);
    assert(l.status === 0 && /\[Prune\]/.test(l.stdout || ''), 'prune --list control failed: ' + both(l).trim().slice(0, 200));
    const d = runVant(['prune', '--dry-run', '--force', '--stale-days=1'], cwd, env);
    assert(d.status === 0 && /DRY RUN/.test(d.stdout || ''), 'prune dry-run control failed: ' + both(d).trim().slice(0, 200));
}));

// ---------- F. Geometry and metrics doors ----------

test('F1 geometry store refuses a flag as content and writes nothing', () => withTemp((cwd, env) => {
    const r = runVant(['geometry', 'store', 'k', '--bogus'], cwd, env);
    expectRefusal(r, /Unknown option: --bogus/, 'geometry store flag');
    assert(!/Stored:/.test(r.stdout || ''), 'geometry store printed Stored despite refusal');
    const q = runVant(['geometry', 'retrieve', 'k'], cwd, env);
    assert(!/--bogus/.test(q.stdout || ''), 'geometry flag reached storage: ' + both(q).trim());
}));

test('F2 geometry address and barcode refuse flags', () => withTemp((cwd, env) => {
    const a = runVant(['geometry', 'address', '--bogus'], cwd, env);
    expectRefusal(a, /Unknown option: --bogus/, 'geometry address flag');
    assert(!/Addressed:/.test(a.stdout || ''), 'geometry address printed Addressed');
    const b = runVant(['geometry', 'barcode', '--bogus'], cwd, env);
    expectRefusal(b, /Unknown option: --bogus/, 'geometry barcode flag');
    assert(!/\d+-\d+/.test(b.stdout || ''), 'geometry barcode printed a barcode');
    const s = runVant(['geometry', 'stats', '--bogus'], cwd, env);
    expectRefusal(s, /Unknown option: --bogus/, 'geometry stats flag');
}));

test('F3 controls: geometry store/retrieve, address/locate and barcode work', () => withTemp((cwd, env) => {
    const st = runVant(['geometry', 'store', 'k', 'hello', 'world'], cwd, env);
    assert(st.status === 0 && /Stored: k/.test(st.stdout || ''), 'geometry store control failed: ' + both(st).trim().slice(0, 200));
    const q = runVant(['geometry', 'retrieve', 'k'], cwd, env);
    assert(q.status === 0 && /hello world/.test(q.stdout || ''), 'geometry retrieve control failed: ' + both(q).trim().slice(0, 200));
    const ad = runVant(['geometry', 'address', '{"note":"geo"}'], cwd, env);
    assert(ad.status === 0, 'geometry address control failed: ' + both(ad).trim().slice(0, 200));
    const code = (both(ad).match(/Addressed:\s*(\S+)/) || [])[1];
    assert(code, 'geometry address printed no barcode: ' + both(ad).trim().slice(0, 200));
    const loc = runVant(['geometry', 'locate', code], cwd, env);
    assert(loc.status === 0 && /geo/.test(loc.stdout || ''), 'geometry locate control failed: ' + both(loc).trim().slice(0, 200));
    const bc = runVant(['geometry', 'barcode', 'hello world'], cwd, env);
    assert(bc.status === 0 && /\d+-\d+/.test(bc.stdout || ''), 'geometry barcode control failed: ' + both(bc).trim().slice(0, 200));
}));

test('F4 metrics inc refuses a non-numeric by value instead of adding 1', () => withTemp((cwd, env) => {
    const r = runVant(['metrics', 'inc', 'counter', 'abc'], cwd, env);
    expectRefusal(r, /--by must be a finite number/, 'metrics inc abc');
    assert(!/Incremented:/.test(r.stdout || ''), 'metrics inc ran despite bad by');
}));

test('F5 metrics gauge/observe refuse a numeric prefix like 5abc', () => withTemp((cwd, env) => {
    const g = runVant(['metrics', 'gauge', 'temp', '5abc'], cwd, env);
    expectRefusal(g, /Usage: vant metrics gauge/, 'metrics gauge 5abc');
    assert(!/Set gauge:/.test(g.stdout || ''), 'metrics gauge ran despite bad value');
    const o = runVant(['metrics', 'observe', 'hist', '10ms'], cwd, env);
    expectRefusal(o, /Usage: vant metrics observe/, 'metrics observe 10ms');
    assert(!/Observed:/.test(o.stdout || ''), 'metrics observe ran despite bad value');
}));

test('F6 metrics refuses unknown flags on every subcommand', () => withTemp((cwd, env) => {
    const reset = runVant(['metrics', 'reset', '--bogus'], cwd, env);
    expectRefusal(reset, /Unknown option: --bogus/, 'metrics reset flag');
    assert(!/Metrics cleared/.test(reset.stdout || ''), 'metrics reset ran despite unknown flag');
    const get = runVant(['metrics', 'get', 'x', '--bogus'], cwd, env);
    expectRefusal(get, /Unknown option: --bogus/, 'metrics get flag');
}));

test('F7 controls: metrics inc/gauge/observe with numbers still work', () => withTemp((cwd, env) => {
    const i = runVant(['metrics', 'inc', 'counter', '2'], cwd, env);
    assert(i.status === 0 && /Incremented: counter/.test(i.stdout || ''), 'metrics inc control failed: ' + both(i).trim().slice(0, 200));
    const g = runVant(['metrics', 'gauge', 'temp', '1.5'], cwd, env);
    assert(g.status === 0 && /Set gauge: temp = 1\.5/.test(g.stdout || ''), 'metrics gauge control failed: ' + both(g).trim().slice(0, 200));
    const o = runVant(['metrics', 'observe', 'hist', '7'], cwd, env);
    assert(o.status === 0 && /Observed: hist = 7/.test(o.stdout || ''), 'metrics observe control failed: ' + both(o).trim().slice(0, 200));
}));

console.log(`\n=== redteam-cli-stack: ${results.passed} passed, ${results.failed} failed ===\n`);
process.exit(results.failed ? 1 : 0);
