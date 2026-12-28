#!/usr/bin/env node
/**
 * Red-team pins (T1205-VANT-R4HMX): `vant config set` and `vant config egress`
 * must print a typed refusal, not crash on a missing theme helper.
 *
 * R1 - bin/config.js called `theme.status.err`, which does not exist in
 *      lib/theme.js (the helpers are ok/fail/warn/info). A typed refusal such
 *      as E_KEY_SEGMENT for `__proto__.x` or `a..b` therefore died as
 *      `TypeError: theme.status.err is not a function` with no operator
 *      message and exit 1. Both call sites now use `theme.status.fail`.
 *
 * Run: node tests/redteam-config-set-refusal.test.js
 */

'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const CONFIG_BIN = path.join(ROOT, 'bin', 'config.js');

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

function runConfig(args, cwd) {
    return spawnSync(process.execPath, [CONFIG_BIN, ...args], {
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

console.log('\n🛡️  RED-TEAM CONFIG SET REFUSAL PINS\n');

test('R1 config set refuses a prototype key with a typed message, not a crash', () => withTemp((cwd) => {
    const r = runConfig(['set', '__proto__.x', 'true'], cwd);
    const out = (r.stdout || '') + (r.stderr || '');
    assert(r.status === 1, `expected exit 1, got ${r.status}`);
    assert(!/is not a function/.test(out), `crashed with: ${out.trim()}`);
    assert(/Invalid config key segment/.test(out), `refusal text missing: ${out.trim()}`);
}));

test('R1 config set refuses a constructor key with a typed message, not a crash', () => withTemp((cwd) => {
    const r = runConfig(['set', 'constructor.x', 'true'], cwd);
    const out = (r.stdout || '') + (r.stderr || '');
    assert(r.status === 1, `expected exit 1, got ${r.status}`);
    assert(!/is not a function/.test(out), `crashed with: ${out.trim()}`);
    assert(/Invalid config key segment/.test(out), `refusal text missing: ${out.trim()}`);
}));

test('R1 config set refuses an empty key segment with a typed message, not a crash', () => withTemp((cwd) => {
    const r = runConfig(['set', 'a..b', '1'], cwd);
    const out = (r.stdout || '') + (r.stderr || '');
    assert(r.status === 1, `expected exit 1, got ${r.status}`);
    assert(!/is not a function/.test(out), `crashed with: ${out.trim()}`);
    assert(/Empty config key segment/.test(out), `refusal text missing: ${out.trim()}`);
}));

test('R1 control: a valid config set still persists and prints success', () => withTemp((cwd) => {
    const r = runConfig(['set', 'mcp.requireKey', 'true'], cwd);
    const out = (r.stdout || '') + (r.stderr || '');
    assert(r.status === 0, `expected exit 0, got ${r.status}: ${out.trim()}`);
    assert(/Set mcp\.requireKey true/.test(out), `missing success line: ${out.trim()}`);
}));

console.log(`\n=== redteam-config-set-refusal: ${results.passed} passed, ${results.failed} failed ===\n`);
process.exit(results.failed === 0 ? 0 : 1);
