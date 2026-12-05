#!/usr/bin/env node
/**
 * The CLI usage-exit law (AGENTS.md, round 10: "an exit code is a verdict
 * surface").
 *
 * The law: a USAGE refusal (missing required argument, unknown verb or
 * option, an invalid enumeration value) exits 2, so `vant cache get && next`
 * never runs on a typo. `-h`/`--help`/`help` is a successful request and
 * exits 0. A RUNTIME failure (not found, failed write, denied verdict) keeps
 * exit 1 — it is not a usage error and must not be swept with the rest.
 *
 * The split survived because the rule was written down but only 17 bins
 * honoured it while ~200 usage sites exited 1. The sweep fixed the sites; the
 * scan below is what keeps the class closed (a shape pin, not a count).
 *
 *   U1 the class scan   — no `Usage:` / `usage()` / unknown-verb refusal is
 *                         followed by `process.exit(1)` (runtime-condition
 *                         blocks are exempt and named).
 *   U2 missing argument — `vant cache get` exits 2.
 *   U3 unknown verb     — `vant cache frobnicate` exits 2.
 *   U4 invalid value    — `vant habitat can delete …` exits 2.
 *   U5 help (CONTROL)   — `vant cache --help` exits 0.
 *   U6 runtime (CONTROL)— an unknown agent id still exits 1.
 *
 * Run: node tests/cli-usage-exit.test.js
 */

'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const BIN = path.join(ROOT, 'bin', 'vant.js');
const BIN_DIR = path.join(ROOT, 'bin');

let passed = 0;
let failed = 0;
function test(name, fn) {
    try {
        fn();
        passed++;
        console.log('  ✓ ' + name);
    } catch (e) {
        failed++;
        console.log('  ✗ ' + name + ': ' + e.message);
    }
}

function run(argv, opts = {}) {
    const env = { ...process.env, VANT_GATE_QUIET: '1' };
    delete env.VANT_BRAIN;
    delete env.VANT_BRAIN_SOURCE;
    return spawnSync(process.execPath, [BIN, ...argv], {
        cwd: opts.cwd || ROOT,
        env,
        encoding: 'utf8',
        timeout: 30000
    });
}

console.log('\n⚖️  CLI USAGE-EXIT LAW (usage=2, help=0, runtime=1)\n');

// ---- U1: the class scan ----------------------------------------------------

const USAGE_SHAPE = [
    /console\.(?:error|log)\(\s*[`'"](?:Usage|usage):/,
    /\busage\(\)\s*;/,
    /Unknown (?:subcommand|action|verb|option)\b/i,
];
// A block that names a runtime condition is a runtime failure that happens to
// print usage text (e.g. "Input image not found" + the command shape).
const RUNTIME_TELL = /not found|Not found|Not registered|not registered|failed/i;

test('U1 no usage refusal exits 1 (the split cannot reopen)', () => {
    const offenders = [];
    for (const f of fs.readdirSync(BIN_DIR).filter((n) => n.endsWith('.js')).sort()) {
        const lines = fs.readFileSync(path.join(BIN_DIR, f), 'utf8').split('\n');
        lines.forEach((ln, i) => {
            if (!/process\.exit\(1\)/.test(ln)) return;
            const window = lines.slice(Math.max(0, i - 3), i + 1).join(' ');
            if (RUNTIME_TELL.test(window)) return;
            if (USAGE_SHAPE.some((re) => re.test(window))) {
                offenders.push(f + ':' + (i + 1));
            }
        });
    }
    assert.deepStrictEqual(offenders, [],
        'usage refusals still exiting 1: ' + offenders.join(', '));
});

// ---- U2/U3: argument and verb refusals ------------------------------------

test('U2 a missing required argument exits 2', () => {
    const r = run(['cache', 'get']);
    assert.strictEqual(r.status, 2, 'expected exit 2, got ' + r.status);
    assert(/Usage: vant cache get/.test(r.stdout + r.stderr), 'expected the usage line');
});

test('U3 an unknown verb exits 2', () => {
    const r = run(['cache', 'frobnicate']);
    assert.strictEqual(r.status, 2, 'expected exit 2, got ' + r.status);
});

test('U4 an invalid mode word is a usage error, not a verdict', () => {
    const r = run(['habitat', 'can', 'delete', '_brain:identity', 'nobody']);
    assert.strictEqual(r.status, 2, 'expected exit 2, got ' + r.status);
    assert(!/\bALLOWED\b/.test(r.stdout), 'must not answer a verdict for a bad mode');
});

// ---- U5/U6: the two controls ----------------------------------------------

test('U5 CONTROL --help exits 0 (help is a successful request)', () => {
    const r = run(['cache', '--help']);
    assert.strictEqual(r.status, 0, 'expected exit 0, got ' + r.status);
});

test('U6 CONTROL a runtime failure still exits 1 (not swept)', () => {
    const r = run(['agents', 'info', 'nobody-here']);
    assert.strictEqual(r.status, 1, 'expected exit 1, got ' + r.status);
});

console.log('\n  === cli-usage-exit: ' + passed + ' passed, ' + failed + ' failed ===\n');
process.exit(failed === 0 ? 0 : 1);
