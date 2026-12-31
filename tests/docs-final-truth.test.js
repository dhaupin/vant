#!/usr/bin/env node
/**
 * Final 0.8.6 docs/help/error truth pins (T1258-VANT-KCQ36).
 *
 * These pins cover the CLI and catalogue fixes from the final docs pass:
 *   - every CODES value has a plain EXPLANATIONS sentence and an errors.md row
 *   - `vant error explain/code` answers every code with a description and status
 *   - `vant succession status` works (it used to refuse its own subcommand)
 *   - `vant compress` accepts flags before or after the input
 *   - `vant bump --yes` refuses a missing package.json without a stack trace
 *   - `vant config get/set/list --help` prints usage
 *   - `vant health --help` and `vant snapshot --help` match their behavior
 *
 * Run: node tests/docs-final-truth.test.js
 */

'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const CWD = fs.mkdtempSync(path.join(os.tmpdir(), 'vant-docs-final-'));
const errors = require('../lib/error');

let passed = 0;
let failed = 0;

function test(name, fn) {
    try {
        fn();
        passed++;
        console.log('  ✓ ' + name);
    } catch (e) {
        failed++;
        console.log('  ✗ ' + name + ': ' + (e && e.message ? e.message : e));
    }
}

function cli(args, opts = {}) {
    const env = { ...process.env, VANT_GATE_QUIET: '1', VANT_GATE_STRICT: '0', ...(opts.env || {}) };
    delete env.VANT_BRAIN;
    const result = spawnSync(process.execPath, [path.join(ROOT, 'bin', 'vant.js'), ...args], {
        cwd: opts.cwd || CWD,
        env,
        encoding: 'utf8',
        timeout: 30000
    });
    if (result.error) throw result.error;
    return result;
}

console.log('\n▶ FINAL DOCS/HELP/ERROR TRUTH PINS\n');

test('every CODES value has a plain EXPLANATIONS row and an errors.md entry', () => {
    const values = Object.values(errors.CODES);
    assert.ok(values.length >= 170, 'expected 170+ codes, got ' + values.length);
    const md = fs.readFileSync(path.join(ROOT, 'docs', 'reference', 'errors.md'), 'utf8');
    const missingEx = values.filter((v) => !errors.EXPLANATIONS || !errors.EXPLANATIONS[v]
        || String(errors.EXPLANATIONS[v]).length < 20);
    const missingMd = values.filter((v) => !md.includes(v));
    assert.deepStrictEqual(missingEx, [], 'codes missing a plain explanation');
    assert.deepStrictEqual(missingMd, [], 'codes missing from docs/reference/errors.md');
});

test('error explain covers the streaming-upgrade code (no No description available)', () => {
    const r = cli(['error', 'explain', 'E_UPGRADE_NO_SURFACE']);
    assert.strictEqual(r.status, 0, r.stderr);
    assert.ok(/no streaming upgrade surface/i.test(r.stdout), 'description missing: ' + r.stdout);
    assert.ok(!/No description available/.test(r.stdout), 'explain fell back to no description');
});

test('error code prints the description and HTTP status', () => {
    const r = cli(['error', 'code', 'NOT_FOUND']);
    assert.strictEqual(r.status, 0, r.stderr);
    assert.ok(/Error info: NOT_FOUND/.test(r.stdout), 'missing code row');
    assert.ok(/Description: Resource not found\./.test(r.stdout), 'missing description');
    assert.ok(/HTTP status: 404/.test(r.stdout), 'missing status');
});

test('vant succession status prints the state instead of refusing the subcommand', () => {
    const r = cli(['succession', 'status']);
    assert.strictEqual(r.status, 0, r.stderr || r.stdout);
    assert.ok(/Brain Succession/.test(r.stdout), 'status output missing: ' + r.stdout.slice(0, 200));
});

test('vant compress accepts --adaptive before the input and refuses a missing input clearly', () => {
    const missing = cli(['compress', '--adaptive']);
    assert.strictEqual(missing.status, 2, 'missing input exit=' + missing.status);
    assert.ok(/missing input file/.test(missing.stderr + missing.stdout), 'unclear refusal: ' + (missing.stderr || missing.stdout));
    const file = path.join(CWD, 'sample.txt');
    fs.writeFileSync(file, 'hello world hello world\n');
    const ok = cli(['compress', '--adaptive', '--stats', 'sample.txt']);
    assert.strictEqual(ok.status, 0, ok.stderr || ok.stdout);
    assert.ok(/Entropy Statistics/.test(ok.stdout), 'stats output missing');
});

test('vant bump --yes outside a package root refuses clearly without a stack trace', () => {
    const r = cli(['bump', 'patch', '--yes']);
    assert.strictEqual(r.status, 1, 'expected exit 1, got ' + r.status);
    const out = r.stdout + r.stderr;
    assert.ok(/package\.json not found/.test(out), 'missing plain refusal: ' + out.slice(0, 200));
    assert.ok(!/node:fs|at Object\.|at Module\./.test(out), 'raw stack trace leaked');
});

test('vant config get/set/list --help prints usage', () => {
    for (const args of [['config', 'get', '--help'], ['config', 'set', '--help'], ['config', 'list', '--help']]) {
        const r = cli(args);
        assert.strictEqual(r.status, 0, args.join(' ') + ' exit=' + r.status + ' ' + r.stderr);
        assert.ok(/Usage: vant config/.test(r.stdout), args.join(' ') + ' lost usage: ' + r.stdout);
    }
});

test('health --help and snapshot --help match their behavior', () => {
    const health = cli(['health', '--help']);
    assert.strictEqual(health.status, 0, health.stderr);
    assert.ok(/Quarantine corrupt memory\/state rows/.test(health.stdout), 'health --sweep help is stale');

    const snapshot = cli(['snapshot', '--help']);
    assert.strictEqual(snapshot.status, 0, snapshot.stderr);
    assert.ok(/Writes <output>\.sha256/.test(snapshot.stdout), 'snapshot help lost its real side effect');
    assert.ok(!/manifest\.json and <file>\.sha256/.test(snapshot.stdout), 'snapshot help still claims the old side effects');
});

console.log('\n=== docs final truth pins: ' + passed + ' passed, ' + failed + ' failed ===\n');
try { fs.rmSync(CWD, { recursive: true, force: true }); } catch (e) { /* best effort */ }
process.exit(failed ? 1 : 0);
