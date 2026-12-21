#!/usr/bin/env node
/**
 * A token that starts with `-` is a FLAG, never a value (T1050).
 *
 * Every bin that read `args[1]` as a positional accepted `--anything` as one,
 * so a typo became a durable write with garbage in it. Measured on a fixture
 * install before the fix (a sweep over every verb each bin's usage block
 * names):
 *
 *   vant registry register --x   ->  ✅ Registered: --x
 *   vant theme set --x           ->  {"--x":true} persisted
 *   vant succession log --x      ->  Logged succession: Update to --x
 *   vant habitat init --x        ->  ✓ Workspace created: --x
 *   vant leisure want --x        ->  🪷 Want held: --x
 *   vant consensus propose --x   ->  Proposed: --x
 *   vant citations add --x       ->  Added citation #1 [Source: --x]
 *   vant metrics inc --x         ->  Incremented: --x
 *   ... 58 runs in total
 *
 * F1 is BEHAVIOURAL (the real bins, spawned in a symlinked fixture whose cwd is
 * the data root). F2 is the structural half: the bins must ask the shared
 * helper, so the rule lives in one place and a new positional cannot quietly
 * reintroduce the shape. The read-only doors (a search query, a cache key, a
 * ping URL) legitimately accept any string and are NOT in the list - a value
 * that looks like a flag is only a defect where it lands in a record.
 *
 * child-bounds: bounded — every spawn carries a numeric timeout.
 */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const FLAG = '--not-a-real-flag';
let passed = 0, failed = 0;
function pin(name, fn) {
    try { fn(); passed++; console.log('  ✓ ' + name); }
    catch (e) { failed++; console.log('  ✗ ' + name + ': ' + e.message); }
}

// bin -> a verb that takes a required positional and WRITES it somewhere
const WRITE_DOORS = {
    'registry.js': 'register',
    'theme.js': 'set',
    'succession.js': 'log',
    'habitat.js': 'init',
    'leisure.js': 'want',
    'consensus.js': 'propose',
    'citations.js': 'add',
    'escrow.js': 'hold',
    'stream.js': 'create',
    'metrics.js': 'inc',
    'memory.js': 'state',
    'msg.js': 'join',
};

function fixture() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vant-flagval-'));
    for (const link of ['bin', 'lib', 'package.json', 'config.example.ini', 'index.js', 'NOTICE.md']) {
        const src = path.join(ROOT, link);
        if (fs.existsSync(src)) fs.symlinkSync(src, path.join(dir, link));
    }
    return dir;
}

pin('F1 no write door accepts a flag as its value', () => {
    const dir = fixture();
    const offenders = [];
    try {
        for (const [bin, verb] of Object.entries(WRITE_DOORS)) {
            const r = spawnSync(process.execPath,
                ['--preserve-symlinks', '--preserve-symlinks-main', path.join(dir, 'bin', bin), verb, FLAG],
                { cwd: dir, timeout: 60000, encoding: 'utf8',
                  env: { ...process.env, VANT_BRAIN: '', VANT_GATE_QUIET: '1' } });
            const out = String(r.stdout || '') + String(r.stderr || '');
            // The flag must never reach the record: either the door refuses
            // (usage, non-zero) or it does not echo the token back as a value.
            if (r.status === 0 && out.includes(FLAG)) offenders.push(bin + ' ' + verb + ' -> ' + out.trim().split('\n')[0].slice(0, 60));
        }
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
    assert.deepStrictEqual(offenders, [], 'these doors stored the flag as a value:\n  ' + offenders.join('\n  '));
});

pin('F2 every patched door asks the shared helper', () => {
    const missing = Object.keys(WRITE_DOORS)
        .filter((bin) => !/require\('\.\.\/lib\/cli-args'\)/.test(fs.readFileSync(path.join(ROOT, 'bin', bin), 'utf8')));
    assert.deepStrictEqual(missing, [], 'these bins parse positionals by index again: ' + missing.join(', '));
});

pin('F3 the helper classifies flags and values', () => {
    const a = require('../lib/cli-args');
    assert.deepStrictEqual(a.positionals(['add', '--json', 'ref', '-x', '--k=v', 'second']),
        ['add', 'ref', 'second'], 'positionals kept a flag');
    assert.strictEqual(a.at(['add', '--json', 'ref'], 1), 'ref');
    assert.strictEqual(a.flagValue(['--body', 'text'], '--body'), 'text');
    assert.strictEqual(a.flagValue(['--body=text'], '--body'), 'text');
    assert.strictEqual(a.flagValue(['--body', '--other'], '--body', 'fallback'), 'fallback',
        'a flag was taken as another flag\'s value');
    assert.strictEqual(a.isFlag('-'), false, 'a lone dash is stdin, not a flag');
});

pin('F4 a value that merely contains dashes still works', () => {
    const a = require('../lib/cli-args');
    assert.strictEqual(a.at(['add', 'feat-x-1'], 1), 'feat-x-1');
    assert.strictEqual(a.at(['log', 'v0.8.6'], 1), 'v0.8.6');
});

console.log('\n=== cli flag-not-value pins: ' + passed + ' passed, ' + failed + ' failed ===');
process.exitCode = failed ? 1 : 0;
