#!/usr/bin/env node
/**
 * T1262-VANT-77FKP final 0.8.6 docs cleanup pins.
 *
 * P1 subcommand help: `vant <command> <verb> --help` answers that command's
 *    help with exit 0 instead of a sub-verb error or a surprise write.
 * P2 bad input: `vant security audit`/`report` refuse extra arguments with
 *    exit 2 and print usage (they used to ignore them and exit 0).
 * P3 /bridges contract: every bridges route is documented in
 *    docs/openapi.yaml on the api and server faces, and rest-api.md states
 *    the encoded-write escrow rule (`%73end` is charged like `send`).
 * P4 module error codes: every E_BUNDLE* code from lib/export-bundle.js and
 *    every E_HORCRUX_SHARD* code from lib/horcrux-census.js is named in
 *    docs/reference/errors.md or docs/security/horcrux.md.
 * P5 encrypted JSON stones: docs and help say every non-.svg stone is encrypted
 *    (AES-256-GCM) and do not claim plaintext JSON or an ignored password.
 *
 * Run: node tests/docs-final-cleanup.test.js
 */

'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const VANT = path.join(ROOT, 'bin', 'vant.js');

let passed = 0;
let failed = 0;
function check(name, fn) {
    try {
        fn();
        passed++;
        console.log('  \u2713 ' + name);
    } catch (e) {
        failed++;
        console.log('  \u2717 ' + name + ': ' + String((e && e.message) || e).split('\n').slice(0, 12).join('\n    '));
    }
}

function runVant(args) {
    return spawnSync(process.execPath, [VANT, ...args], {
        cwd: ROOT,
        encoding: 'utf8',
        timeout: 20000
    });
}

// The bins whose sub-verb `--help` used to return exit 2 or ignore help.
const HELP_BINS = [
    'agora', 'canvas', 'citations', 'compute', 'connector', 'context', 'embed',
    'event', 'framework', 'genesis', 'geometry', 'habitat', 'legal', 'market',
    'model', 'nature', 'network', 'nodes', 'notices', 'remote', 'rls', 'rules',
    'sandbox', 'schema', 'security', 'shell', 'sudo', 'system', 'tempo', 'theme',
    'trust', 'vaf'
];

const HELP_CASES = [
    ['memory', 'clear'],
    ['consensus', 'legacy'],
    ['geometry', 'store'],
    ['network', 'status'],
    ['msg', 'send'],
    ['storage', 'snapshot'],
    ['tools', 'enable'],
    ['lock', 'acquire'],
    ['brain', 'current'],
    ['security', 'audit'],
    ['compute', 'list'],
    ['canvas', 'spiral']
];

check('P1 every sampled sub-verb --help exits 0 and prints usage', () => {
    const broken = [];
    for (const [cmd, sub] of HELP_CASES) {
        const r = runVant([cmd, sub, '--help']);
        const out = String(r.stdout || '') + String(r.stderr || '');
        if (r.status !== 0 || !/usage/i.test(out)) {
            broken.push(`${cmd} ${sub} --help -> rc=${r.status} out=${JSON.stringify(out.slice(0, 120))}`);
        }
    }
    assert.deepStrictEqual(broken, [], 'sub-verb help failures:\n  ' + broken.join('\n  '));
});

check('P1b every previously failing bin answers sub-verb --help with help text', () => {
    const broken = [];
    for (const cmd of HELP_BINS) {
        const r = runVant([cmd, 'help-probe', '--help']);
        const out = String(r.stdout || '') + String(r.stderr || '');
        if (r.status !== 0 || !/usage|commands:|options:|vant /i.test(out)) {
            broken.push(`${cmd} help-probe --help -> rc=${r.status} out=${JSON.stringify(out.slice(0, 100))}`);
        }
    }
    assert.deepStrictEqual(broken, [], 'sub-verb help failures:\n  ' + broken.join('\n  '));
});

check('P2 security audit/report refuse extra arguments with exit 2 and usage', () => {
    const broken = [];
    for (const args of [['security', 'audit', '--bogus'], ['security', 'report', 'extra'], ['security', 'summary', 'extra']]) {
        const r = runVant(args);
        const err = String(r.stderr || '');
        if (r.status !== 2 || !/usage/i.test(err)) {
            broken.push(`${args.join(' ')} -> rc=${r.status} stderr=${JSON.stringify(err.slice(0, 120))}`);
        }
    }
    assert.deepStrictEqual(broken, [], 'bad-input failures:\n  ' + broken.join('\n  '));
});

check('P3 openapi documents every bridges route on the api and server faces', () => {
    const openapi = fs.readFileSync(path.join(ROOT, 'docs', 'openapi.yaml'), 'utf8');
    const paths = [
        '/bridges',
        '/bridges/capabilities',
        '/bridges/{lane}',
        '/bridges/{lane}/read',
        '/bridges/{lane}/send',
        '/bridges/{lane}/start'
    ];
    const missing = [];
    for (const p of paths) {
        const marker = '\n  ' + p + ':\n';
        const idx = openapi.indexOf(marker);
        if (idx === -1) { missing.push(`${p} (undocumented)`); continue; }
        const rest = openapi.slice(idx + marker.length, idx + marker.length + 160);
        if (!/^ {4}x-face:\s*api,\s*server\s*$/m.test(rest)) {
            missing.push(`${p} (x-face is not "api, server")`);
        }
    }
    assert.deepStrictEqual(missing, [], 'bridges spec gaps: ' + missing.join('; '));
    const restApi = fs.readFileSync(path.join(ROOT, 'docs', 'reference', 'rest-api.md'), 'utf8');
    assert.ok(restApi.includes('%73end') && /decodes the action segment/.test(restApi),
        'rest-api.md does not state the encoded-write escrow rule');
});

check('P4 every module error code from export/horcrux is documented', () => {
    const corpus = fs.readFileSync(path.join(ROOT, 'docs', 'reference', 'errors.md'), 'utf8')
        + '\n' + fs.readFileSync(path.join(ROOT, 'docs', 'security', 'horcrux.md'), 'utf8');
    const codes = new Set();
    for (const rel of ['lib/export-bundle.js', 'lib/horcrux-census.js']) {
        const src = fs.readFileSync(path.join(ROOT, rel), 'utf8');
        for (const m of src.matchAll(/'(E_(?:BUNDLE|HORCRUX_SHARD)[A-Z_]*)'/g)) codes.add(m[1]);
    }
    assert.ok(codes.size >= 15, 'expected 15+ module codes, found ' + codes.size);
    const missing = [...codes].filter((c) => !corpus.includes(c)).sort();
    assert.deepStrictEqual(missing, [], 'module codes missing from docs: ' + missing.join(', '));
});

check('P5 horcrux docs and help describe non-svg JSON stones as encrypted', () => {
    const doc = fs.readFileSync(path.join(ROOT, 'docs', 'memory', 'horcrux.md'), 'utf8');
    const top = runVant(['horcrux', '--help']);
    const create = spawnSync(process.execPath, [path.join(ROOT, 'bin', 'horcrux.js'), 'create', '--help'], {
        cwd: ROOT,
        encoding: 'utf8',
        timeout: 20000
    });
    const help = String(top.stdout || '') + String(top.stderr || '') + '\n'
        + String(create.stdout || '') + String(create.stderr || '');
    const corpus = doc + '\n' + help;
    assert.ok(top.status === 0 && create.status === 0, 'horcrux help must exit 0');
    assert.ok(!/plaintext JSON fallback|writes plaintext JSON|ignores the password|JSON carrier needs no password/i.test(corpus),
        'docs or help still promises plaintext JSON or an ignored password');
    assert.ok(/AES-256-GCM/.test(doc) && /encrypted JSON stone/i.test(help),
        'docs and help must name the encrypted JSON stone');
    assert.ok(/Legacy plaintext JSON stones/.test(doc) && /Legacy plaintext JSON/.test(help),
        'docs and help must keep the legacy plaintext read note');
});

console.log('\n=== docs final cleanup: ' + passed + ' passed, ' + failed + ' failed ===\n');
process.exit(failed ? 1 : 0);
