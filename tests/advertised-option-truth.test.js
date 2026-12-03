#!/usr/bin/env node
/**
 * Round 5 — the options a tool advertises but never consults.
 *
 * Round 4 walked the CLI flag doors. This round walks the same shape one level
 * in: an MCP tool schema (or a lib option object) names a parameter that no
 * line of code reads, so the caller's request is accepted and silently dropped.
 *
 * - A1: `auth_require` advertises `permission` and destructured it as
 *       `_permission` — never read. Any valid token answered `allowed:true`
 *       whatever permission was asked for, so the tool named "require auth for
 *       operation" checked the operation not at all; and a guest (`vguest_`)
 *       token — the ONE credential class this tree grades per permission — was
 *       refused as an invalid token. Fixed: the handler asks
 *       `auth.checkPermission`, which ENFORCES for guest keys and answers
 *       `permissionEnforced:false` (with the documented note) for the
 *       shared-key era rather than implying a check that did not happen.
 * - A2: `cron_schedule` advertises `enabled`; the handler dropped it and
 *       `cron.schedule` hardcoded `enabled:true`, so `scheduleShell`/
 *       `scheduleJs` (which both pass `enabled` through) and every MCP caller
 *       got a live task when they asked for a paused one. Fixed: `enabled`
 *       is honoured at schedule time, and `enable()` now starts/stops the
 *       timer instead of only flipping a flag the clock never read.
 *
 * Run: node tests/advertised-option-truth.test.js
 */

const path = require('path');
const os = require('os');
const fs = require('fs');

const ROOT = path.resolve(__dirname, '..');
const SCRATCH = fs.mkdtempSync(path.join(os.tmpdir(), 'vant-opt-'));
process.env.VANT_TOKEN_SECRET = process.env.VANT_TOKEN_SECRET || 'round5-signing-key-32-bytes-long!!!';

const results = { passed: 0, failed: 0 };
const _async = [];

function test(name, fn) {
    if (fn && fn.constructor && fn.constructor.name === 'AsyncFunction') { _async.push([name, fn]); return; }
    try {
        const r = fn();
        if (r === true || (r && r.success)) { results.passed++; console.log(`  ✓ ${name}`); }
        else { results.failed++; console.log(`  ✗ ${name}: ${(r && r.error) || 'assertion failed'}`); }
    } catch (e) { results.failed++; console.log(`  ✗ ${name}: ${e.message}`); }
}

console.log('\n🎛  ADVERTISED-OPTION TRUTH\n');

// ---------- A1: auth_require grades the permission it advertises ----------

test('a guest token WITH canWrite passes a canWrite requirement, and says it was enforced', async () => {
    const guests = require('../lib/guests');
    const mcp = require('../lib/mcp');
    const { token } = guests.issue('opt-writer', { role: 'human' });
    const r = await mcp.execute('auth_require', { token, permission: 'canWrite' });
    if (!r || r.allowed !== true) return { success: false, error: 'a writer was refused: ' + JSON.stringify(r) };
    if (r.permissionEnforced !== true) return { success: false, error: 'the verdict did not report enforcement: ' + JSON.stringify(r) };
    return { success: true };
});

test('a guest token WITHOUT canWrite is refused a canWrite requirement', async () => {
    const guests = require('../lib/guests');
    const mcp = require('../lib/mcp');
    const { token } = guests.issue('opt-reader', { role: 'observer' });
    const r = await mcp.execute('auth_require', { token, permission: 'canWrite' });
    if (!r || r.allowed !== false) return { success: false, error: 'an observer passed a write check: ' + JSON.stringify(r) };
    if (r.permissionEnforced !== true) return { success: false, error: 'the refusal did not report enforcement: ' + JSON.stringify(r) };
    return { success: true };
});

test('a shared-key token answers permissionEnforced:false instead of implying a check', async () => {
    const auth = require('../lib/auth');
    const mcp = require('../lib/mcp');
    const token = new auth.Auth().generateToken('opt-shared', { role: 'admin' });
    const r = await mcp.execute('auth_require', { token, permission: 'admin' });
    if (!r || r.allowed !== true) return { success: false, error: 'a valid token was refused: ' + JSON.stringify(r) };
    if (r.permissionEnforced !== false) return { success: false, error: 'the shared-key verdict claimed enforcement: ' + JSON.stringify(r) };
    if (!r.note || !/not enforced|single-key/.test(r.note)) return { success: false, error: 'no honest note: ' + JSON.stringify(r) };
    return { success: true };
});

test('an invalid token is still refused', async () => {
    const mcp = require('../lib/mcp');
    const r = await mcp.execute('auth_require', { token: 'not-a-token', permission: 'canRead' });
    return r && r.allowed === false ? { success: true } : { success: false, error: JSON.stringify(r) };
});

// ---------- A2: cron honours `enabled` all the way to the clock ----------

test('cron.schedule({enabled:false}) stores a paused task', () => {
    const cron = require('../lib/cron');
    cron.schedule({ id: 'opt-paused', interval: 60000, handler: () => {}, enabled: false });
    const s = cron.status('opt-paused');
    cron.cancel('opt-paused');
    if (!s) return { success: false, error: 'no task record' };
    return s.enabled === false ? { success: true } : { success: false, error: 'scheduled enabled: ' + JSON.stringify(s) };
});

test('a wrapper that already passed enabled (scheduleCompute) stays paused', () => {
    const cron = require('../lib/cron');
    const r = cron.scheduleCompute('opt-compute', '1 + 1', { interval: 60000, enabled: false });
    const s = cron.status('opt-compute');
    cron.cancel('opt-compute');
    if (r && r.scheduled) return { success: false, error: 'a paused task registered a timer' };
    return s && s.enabled === false ? { success: true } : { success: false, error: JSON.stringify(s) };
});

test('enable(id,true) starts the clock and enable(id,false) stops it', () => {
    const cron = require('../lib/cron');
    let runs = 0;
    cron.schedule({ id: 'opt-clock', interval: 1000, handler: () => { runs++; }, enabled: false });
    const paused = cron.status('opt-clock');
    cron.enable('opt-clock', true);
    const running = cron.status('opt-clock');
    cron.enable('opt-clock', false);
    const stopped = cron.status('opt-clock');
    cron.cancel('opt-clock');
    if (paused.enabled !== false) return { success: false, error: 'did not start paused' };
    if (running.enabled !== true) return { success: false, error: 'enable(true) did not enable' };
    if (stopped.enabled !== false) return { success: false, error: 'enable(false) did not disable' };
    return { success: true };
});

test('cron_schedule threads the advertised enabled flag through the door', async () => {
    const cron = require('../lib/cron');
    const mcp = require('../lib/mcp');
    const r = await mcp.execute('cron_schedule', { id: 'opt-door', interval: 60000, enabled: false });
    const s = cron.status('opt-door');
    cron.cancel('opt-door');
    if (!r || r.id !== 'opt-door') return { success: false, error: 'the door did not schedule: ' + JSON.stringify(r) };
    return s && s.enabled === false ? { success: true } : { success: false, error: 'the door dropped enabled: ' + JSON.stringify(s) };
});

(async () => {
    for (const [name, fn] of _async) {
        try {
            const r = await fn();
            if (r === true || (r && r.success)) { results.passed++; console.log(`  ✓ ${name}`); }
            else { results.failed++; console.log(`  ✗ ${name}: ${(r && r.error) || 'assertion failed'}`); }
        } catch (e) { results.failed++; console.log(`  ✗ ${name}: ${e.message}`); }
    }
    try { fs.rmSync(SCRATCH, { recursive: true, force: true }); } catch (e) { /* best effort */ }
    console.log('\n--- RESULTS ---');
    console.log(`  Passed:  ${results.passed}`);
    console.log(`  Failed:  ${results.failed}`);
    console.log(`  Total:   ${results.passed + results.failed}\n`);
    process.exit(results.failed > 0 ? 1 : 0);
})();
