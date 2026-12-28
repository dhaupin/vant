#!/usr/bin/env node
/**
 * Red-team pins (T1216-VANT-4QZ8N): CLI argument guards for memory and rerank.
 *
 * M1 - `vant memory state k --bogus` stored the literal `--bogus` as the value,
 *      `state --bogus k v` shifted key/value, and `state k` printed success with
 *      no value. Refuse flags and require a value before any write.
 * M2 - `vant memory clear --bogus` ran despite an unknown option.
 *      A destructive verb refuses arguments and keeps the data.
 * R1 - `vant rerank -k abc` and `-t abc` produced NaN and empty results;
 *      `vant rerank refine` with no query (or a flag in the query spot) printed
 *      blank results with exit 0. Bad options and missing query exit 2.
 *
 * Run: node tests/redteam-cli-arg-guard.test.js
 */

'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const VANT_BIN = path.join(ROOT, 'bin', 'vant.js');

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

const CHILD_ENV = (() => {
    const env = { ...process.env, VANT_GATE_QUIET: '1', VANT_BRAIN_QUIET: '1' };
    for (const k of ['VANT_BRAIN', 'MODEL_PATH', 'VANT_BRAIN_PATH', 'VANT_STORAGE_PATH']) delete env[k];
    return env;
})();

function runVant(args, cwd) {
    return spawnSync(process.execPath, [VANT_BIN, ...args], {
        cwd, env: CHILD_ENV, encoding: 'utf8', timeout: 60000,
    });
}

function withTemp(fn) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vant-argguard-'));
    try {
        return fn(dir);
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
}

function assert(cond, msg) {
    if (!cond) throw new Error(msg);
}

function both(r) { return (r.stdout || '') + (r.stderr || ''); }

console.log('\n🛡️  RED-TEAM CLI ARGUMENT GUARD PINS\n');

test('M1 memory state refuses a flag instead of storing it as the value', () => withTemp((cwd) => {
    const r = runVant(['memory', 'state', 'k', '--bogus'], cwd);
    assert(r.status === 2, `expected exit 2, got ${r.status}: ${both(r).trim()}`);
    assert(/Unknown option: --bogus/.test(r.stderr || ''), 'missing unknown option line: ' + both(r).trim());
    assert(!/Stored:/.test(r.stdout || ''), 'printed Stored despite refusal');
    const q = runVant(['memory', 'recall', 'k'], cwd);
    assert(/\(not found\)/.test(q.stdout || ''), 'flag reached storage: ' + both(q).trim());
}));

test('M1 memory state refuses a missing value', () => withTemp((cwd) => {
    const r = runVant(['memory', 'state', 'k'], cwd);
    assert(r.status === 2, `expected exit 2, got ${r.status}: ${both(r).trim()}`);
    assert(/Usage: vant memory state <key> <value>/.test(r.stderr || ''), 'missing usage: ' + both(r).trim());
    assert(!/Stored:/.test(r.stdout || ''), 'printed Stored with no value');
}));

test('M1 memory state refuses a flag before the key and writes nothing', () => withTemp((cwd) => {
    const r = runVant(['memory', 'state', '--bogus', 'k', 'v'], cwd);
    assert(r.status === 2, `expected exit 2, got ${r.status}: ${both(r).trim()}`);
    assert(!/Stored:/.test(r.stdout || ''), 'printed Stored despite refusal');
    const q = runVant(['memory', 'recall', 'k'], cwd);
    assert(/\(not found\)/.test(q.stdout || ''), 'wrote shifted data: ' + both(q).trim());
}));

test('M1 memory state refuses --ttl with a useful hint', () => withTemp((cwd) => {
    const r = runVant(['memory', 'state', 'k', 'v', '--ttl', '1000'], cwd);
    assert(r.status === 2, `expected exit 2, got ${r.status}: ${both(r).trim()}`);
    assert(/no --ttl flag/.test(r.stderr || ''), 'missing --ttl hint: ' + both(r).trim());
    assert(/vant remember <key> <value> --ttl <ms>/.test(r.stderr || ''), 'missing remember hint: ' + both(r).trim());
    const q = runVant(['memory', 'recall', 'k'], cwd);
    assert(/\(not found\)/.test(q.stdout || ''), 'wrote despite bad flag: ' + both(q).trim());
}));

test('M1 control: memory state still stores a multi-word value', () => withTemp((cwd) => {
    const r = runVant(['memory', 'state', 'k', 'hello', 'world'], cwd);
    assert(r.status === 0, `expected exit 0, got ${r.status}: ${both(r).trim()}`);
    assert(/Stored: k/.test(r.stdout || ''), 'missing Stored line: ' + both(r).trim());
    const q = runVant(['memory', 'recall', 'k'], cwd);
    assert(/hello world/.test(q.stdout || ''), 'value did not round-trip: ' + both(q).trim());
}));

test('M2 memory clear refuses unknown options and keeps the data', () => withTemp((cwd) => {
    const seed = runVant(['memory', 'state', 'keep', 'safe'], cwd);
    assert(seed.status === 0, 'seed failed: ' + both(seed).trim());
    const r = runVant(['memory', 'clear', '--bogus'], cwd);
    assert(r.status === 2, `expected exit 2, got ${r.status}: ${both(r).trim()}`);
    assert(/Usage: vant memory clear/.test(r.stderr || ''), 'missing usage: ' + both(r).trim());
    assert(!/Cleared/.test(r.stdout || ''), 'printed Cleared despite refusal');
    const q = runVant(['memory', 'recall', 'keep'], cwd);
    assert(/safe/.test(q.stdout || ''), 'clear wiped data despite refusal: ' + both(q).trim());
}));

test('M2 control: memory clear with no options still runs', () => withTemp((cwd) => {
    runVant(['memory', 'state', 'keep', 'safe'], cwd);
    const r = runVant(['memory', 'clear'], cwd);
    assert(r.status === 0, `expected exit 0, got ${r.status}: ${both(r).trim()}`);
    assert(/Cleared/.test(r.stdout || ''), 'missing Cleared line: ' + both(r).trim());
}));

for (const [label, argv] of [
    ['top-k abc', ['rerank', 'hello', '-k', 'abc']],
    ['max-tokens abc', ['rerank', 'hello', '-t', 'abc']],
    ['compress max-tokens abc', ['rerank', 'compress', '-t', 'abc']],
    ['compress max-tokens 0', ['rerank', 'compress', '-t', '0']],
]) {
    test(`R1 rerank refuses ${label}`, () => withTemp((cwd) => {
        const r = runVant(argv, cwd);
        assert(r.status === 2, `expected exit 2, got ${r.status}: ${both(r).trim()}`);
        assert(/must be a positive whole number/.test(r.stderr || ''), 'missing option error: ' + both(r).trim());
        assert(!/NaN/.test(both(r)), 'printed NaN: ' + both(r).trim());
        assert(!/\[Rerank\]|\[Compress\]/.test(r.stdout || ''), 'ran despite bad option: ' + both(r).trim());
    }));
}

test('R1 rerank refine refuses a missing query', () => withTemp((cwd) => {
    const r = runVant(['rerank', 'refine'], cwd);
    assert(r.status === 2, `expected exit 2, got ${r.status}: ${both(r).trim()}`);
    assert(/Missing query/.test(r.stderr || ''), 'missing query error: ' + both(r).trim());
    assert(!/\[Refine\]/.test(r.stdout || ''), 'ran with no query');
}));

test('R1 rerank refine does not treat a flag as the query', () => withTemp((cwd) => {
    const r = runVant(['rerank', 'refine', '--top-k', '10'], cwd);
    assert(r.status === 2, `expected exit 2, got ${r.status}: ${both(r).trim()}`);
    assert(/Missing query/.test(r.stderr || ''), 'missing query error: ' + both(r).trim());
    assert(!/Results for: --top-k/.test(r.stdout || ''), 'used flag as query: ' + both(r).trim());
}));

test('R1 control: rerank refine works with options before/after the query', () => withTemp((cwd) => {
    const a = runVant(['rerank', 'refine', 'hello', '-k', '10'], cwd);
    assert(a.status === 0, `expected exit 0, got ${a.status}: ${both(a).trim()}`);
    assert(/Results for: hello/.test(a.stdout || ''), 'missing results for hello: ' + both(a).trim());
    const b = runVant(['rerank', 'refine', '-k', '10', 'hello'], cwd);
    assert(b.status === 0, `expected exit 0, got ${b.status}: ${both(b).trim()}`);
    assert(/Results for: hello/.test(b.stdout || ''), 'flag value became the query: ' + both(b).trim());
}));

console.log(`\n=== redteam-cli-arg-guard: ${results.passed} passed, ${results.failed} failed ===\n`);
process.exit(results.failed ? 1 : 0);
