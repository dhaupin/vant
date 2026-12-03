#!/usr/bin/env node
/**
 * WAL knob pins — the declared switch now switches something.
 *
 * `wal.enabled` / VANT_WAL_ENABLED was declared in the config registry
 * (fallback true, documented as "crash-safe writes") and read by NOTHING: the
 * real switch was an undocumented VANT_WAL=1. So `vant config get wal.enabled`
 * answered true while every store ran without a journal.
 *
 * Run: node tests/wal-knob.test.js
 */

'use strict';

const path = require('path');
const fs = require('fs');
const os = require('os');
const { execFileSync } = require('child_process');
const ROOT = path.resolve(__dirname, '..');

// This suite writes config + journals: own the brain.
const _SCRATCH_BRAIN = require('./scratch-brain').scratchBrain('wal-knob-' + process.pid);

const results = { passed: 0, failed: 0 };

function test(name, fn) {
    try {
        const r = fn();
        if (r === true || (r && r.success)) {
            results.passed++;
            console.log(`  ✓ ${name}`);
        } else {
            results.failed++;
            console.log(`  ✗ ${name}: ${(r && r.error) || 'assertion failed'}`);
        }
    } catch (e) {
        results.failed++;
        console.log(`  ✗ ${name}: ${e.message}`);
    }
}

const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

// One child per posture: env isolation without touching this process.
function walEnabledInChild(env) {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), 'wal-knob-'));
    try {
        const code = `
            const S = require(${JSON.stringify(path.join(ROOT, 'lib', 'storage'))});
            const s = new S.FileStorage({ basePath: ${JSON.stringify(base)} });
            process.stdout.write(String(s._wal.enabled));
        `;
        return execFileSync(process.execPath, ['-e', code], {
            encoding: 'utf8',
            env: { ...process.env, ...env },
            cwd: ROOT
        }).trim();
    } finally {
        fs.rmSync(base, { recursive: true, force: true });
    }
}

console.log('\n📓 WAL KNOB PINS\n');

test('the declared knob is the switch (VANT_WAL_ENABLED=true journals)', () => {
    const on = walEnabledInChild({ VANT_WAL_ENABLED: 'true', VANT_WAL: '' });
    return on === 'true' ? { success: true } : { success: false, error: 'wal.enabled=true -> ' + on };
});

test('VANT_WAL_ENABLED=false turns it off', () => {
    const off = walEnabledInChild({ VANT_WAL_ENABLED: 'false', VANT_WAL: '1' });
    return off === 'false' ? { success: true } : { success: false, error: 'wal.enabled=false -> ' + off };
});

test('unset keeps the store default (off) - no silent journaling', () => {
    const unset = walEnabledInChild({ VANT_WAL_ENABLED: '', VANT_WAL: '' });
    return unset === 'false' ? { success: true } : { success: false, error: 'unset -> ' + unset };
});

test('the legacy VANT_WAL=1 alias still works', () => {
    const alias = walEnabledInChild({ VANT_WAL_ENABLED: '', VANT_WAL: '1' });
    return alias === 'true' ? { success: true } : { success: false, error: 'alias -> ' + alias };
});

test('a per-store option beats the knob', () => {
    const Storage = require(path.join(ROOT, 'lib', 'storage'));
    const base = fs.mkdtempSync(path.join(os.tmpdir(), 'wal-opt-'));
    const prev = process.env.VANT_WAL_ENABLED;
    process.env.VANT_WAL_ENABLED = 'true';
    try {
        const s = new Storage.FileStorage({ basePath: base, wal: false });
        return s._wal.enabled === false ? { success: true } : { success: false, error: 'option false ignored' };
    } finally {
        if (prev === undefined) delete process.env.VANT_WAL_ENABLED; else process.env.VANT_WAL_ENABLED = prev;
        fs.rmSync(base, { recursive: true, force: true });
    }
});

test('the persisted knob reaches the store', () => {
    const config = require(path.join(ROOT, 'lib', 'config'));
    const Storage = require(path.join(ROOT, 'lib', 'storage'));
    const base = fs.mkdtempSync(path.join(os.tmpdir(), 'wal-cfg-'));
    const prevEnv = process.env.VANT_WAL_ENABLED;
    delete process.env.VANT_WAL_ENABLED;
    try {
        config.set('wal.enabled', true);
        const s = new Storage.FileStorage({ basePath: base });
        if (s._wal.enabled !== true) return { success: false, error: 'persisted true not honored' };
        config.set('wal.enabled', false);
        const off = new Storage.FileStorage({ basePath: base });
        return off._wal.enabled === false ? { success: true } : { success: false, error: 'persisted false not honored' };
    } finally {
        try { config.set('wal.enabled', null); } catch (e) { /* best effort */ }
        if (prevEnv !== undefined) process.env.VANT_WAL_ENABLED = prevEnv;
        fs.rmSync(base, { recursive: true, force: true });
    }
});

test('the knob is not re-entered while the config loads (the cycle that aborted node 22)', () => {
    // The knob reads the brain config; that reader builds a FileStorage of its
    // own, which asks the knob again. Pre-fix one boot re-entered the storage
    // module's `require('../config')` 968 times before the stack broke - and on
    // node 22 V8 died mid-unwind with "RegExpCompiler Allocation failed", which
    // is what made the CI shards red intermittently. One boot must stay
    // bounded, and the child must exit 0 (the abort is the CI symptom).
    const script = `
const Module = require('module');
const orig = Module.prototype.require;
let calls = 0;
Module.prototype.require = function (spec) {
    const r = orig.apply(this, arguments);
    if (spec === '../config' && /storage[\\/\\\\]file\\.js$/.test(this.filename || '')) calls++;
    return r;
};
const boot = require('./lib/boot');
boot.init({ taskId: 'wal-cycle-pin', scopes: ['read', 'write'], debug: false });
console.log('CONFIG_REQUIRES ' + calls);
`;
    let out = '';
    try {
        out = execFileSync(process.execPath, ['-e', script], {
            cwd: ROOT, encoding: 'utf8', timeout: 120000,
            env: { ...process.env, VANT_BRAIN: _SCRATCH_BRAIN, VANT_GATE_QUIET: '1' }
        });
    } catch (e) {
        return { success: false, error: 'boot failed (the abort): ' + String(e.message || '').split('\n')[0] };
    }
    const m = out.match(/CONFIG_REQUIRES (\d+)/);
    if (!m) return { success: false, error: 'no measurement: ' + out.slice(0, 120) };
    const calls = parseInt(m[1], 10);
    return calls <= 20 ? { success: true } : { success: false, error: calls + ' config requires in one boot (the cycle is back)' };
});

test('the getter is tri-state, not a boolean', () => {
    const config = require(path.join(ROOT, 'lib', 'config'));
    if (typeof config.walEnabled !== 'function') return { success: false, error: 'walEnabled is not exported' };
    const src = read('lib/config.js');
    const fn = src.slice(src.indexOf('function walEnabled'));
    if (!/return null;/.test(fn.slice(0, 900))) return { success: false, error: 'walEnabled cannot answer "unset"' };
    return { success: true };
});

test('the registry row no longer claims a default it does not apply', () => {
    const src = read('lib/config.js');
    if (/'VANT_WAL_ENABLED', key: 'wal\.enabled'[^}]*fallback: true/.test(src)) {
        return { success: false, error: 'row still says fallback: true' };
    }
    return { success: true };
});

console.log('\n--- RESULTS ---');
console.log(`  Passed:  ${results.passed}`);
console.log(`  Failed:  ${results.failed}`);
console.log(`  Total:   ${results.passed + results.failed}\n`);
process.exit(results.failed > 0 ? 1 : 0);
