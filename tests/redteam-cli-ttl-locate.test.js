#!/usr/bin/env node
/**
 * Red-team pins (T1206-VANT-K7M2Q): CLI argument and exit-code honesty.
 *
 * R2 - `vant learn k x --ttl abc` turned NaN into the default 7-day TTL and
 *      reported success; `--ttl 0` did the same; `--ttl -5` stored the document
 *      with TTL -5ms and no expiry refused recall. `--ttl` must be a positive
 *      whole number of milliseconds; any other value or a missing value exits
 *      2 before a write.
 * R3 - `vant locate <bad barcode>` and `vant locate <missing barcode>` printed
 *      an error object and exited 0, so scripts and `&&` chains read a failed
 *      lookup as success. Both now print the error on stderr and exit 1.
 *
 * Run: node tests/redteam-cli-ttl-locate.test.js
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
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vant-redteam-'));
    try {
        return fn(dir);
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
}

function assert(cond, msg) {
    if (!cond) throw new Error(msg);
}

console.log('\n🛡️  RED-TEAM CLI TTL / LOCATE PINS\n');

for (const bad of ['abc', '-5', '0', '1.5', '', '10ms']) {
    test(`R2 learn refuses --ttl ${JSON.stringify(bad)}`, () => withTemp((cwd) => {
        const r = runVant(['learn', 'rt-ttl', 'body', '--ttl', bad], cwd);
        const out = (r.stdout || '') + (r.stderr || '');
        assert(r.status === 2, `expected exit 2, got ${r.status}: ${out.trim()}`);
        assert(!/Learned:/.test(out), `stored despite bad ttl: ${out.trim()}`);
    }));
}

test('R2 learn refuses --ttl with no value', () => withTemp((cwd) => {
    const r = runVant(['learn', 'rt-ttl', 'body', '--ttl'], cwd);
    const out = (r.stdout || '') + (r.stderr || '');
    assert(r.status === 2, `expected exit 2, got ${r.status}: ${out.trim()}`);
    assert(!/Learned:/.test(out), `stored despite missing ttl value: ${out.trim()}`);
}));

test('R2 remember refuses --ttl -5', () => withTemp((cwd) => {
    const r = runVant(['remember', 'rt-ttl', 'body', '--ttl', '-5'], cwd);
    const out = (r.stdout || '') + (r.stderr || '');
    assert(r.status === 2, `expected exit 2, got ${r.status}: ${out.trim()}`);
    assert(!/Remembered:/.test(out), `stored despite bad ttl: ${out.trim()}`);
}));

test('R2 control: --ttl 60000 still stores and reports the TTL', () => withTemp((cwd) => {
    const r = runVant(['learn', 'rt-ttl-ok', 'body', '--ttl', '60000'], cwd);
    const out = (r.stdout || '') + (r.stderr || '');
    assert(r.status === 0, `expected exit 0, got ${r.status}: ${out.trim()}`);
    assert(/Learned: rt-ttl-ok/.test(out), `missing success line: ${out.trim()}`);
    assert(/TTL: 60000ms/.test(out), `missing TTL: ${out.trim()}`);
}));

test('R3 locate refuses a malformed barcode with exit 1', () => withTemp((cwd) => {
    const r = runVant(['locate', 'nope'], cwd);
    const out = (r.stdout || '') + (r.stderr || '');
    assert(r.status === 1, `expected exit 1, got ${r.status}: ${out.trim()}`);
    assert(/Invalid barcode/.test(out), `missing barcode error: ${out.trim()}`);
    assert(!/\{\s*error:/.test(out), `printed a raw error object: ${out.trim()}`);
}));

test('R3 locate exits 1 when the barcode is absent', () => withTemp((cwd) => {
    const r = runVant(['locate', '1-12345-67890-5'], cwd);
    const out = (r.stdout || '') + (r.stderr || '');
    assert(r.status === 1, `expected exit 1, got ${r.status}: ${out.trim()}`);
    assert(/not found/.test(out), `missing not-found error: ${out.trim()}`);
}));

test('R3 control: address then locate round-trips with exit 0', () => withTemp((cwd) => {
    const a = runVant(['address', '{"note":"rt"}'], cwd);
    const aout = (a.stdout || '') + (a.stderr || '');
    assert(a.status === 0, `address failed with ${a.status}: ${aout.trim()}`);
    const m = aout.match(/Addressed:\s*(\S+)/);
    assert(m, `no barcode printed: ${aout.trim()}`);
    const l = runVant(['locate', m[1]], cwd);
    const lout = (l.stdout || '') + (l.stderr || '');
    assert(l.status === 0, `locate failed with ${l.status}: ${lout.trim()}`);
    assert(/rt/.test(lout), `locate did not return the stored data: ${lout.trim()}`);
}));

console.log(`\n=== redteam-cli-ttl-locate: ${results.passed} passed, ${results.failed} failed ===\n`);
process.exit(results.failed === 0 ? 0 : 1);
