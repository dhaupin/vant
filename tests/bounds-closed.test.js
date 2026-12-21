#!/usr/bin/env node
/**
 * (vant#816) The bounds census, closed: three tables that only ever grew, and
 * the last call with no deadline.
 *
 * `scripts/scan-bounds.js` named these on every run since round 74, and
 * `scripts/scan-deadlines.js` named the fourth. Each is a container keyed by a
 * value the outside world chooses, so the growth is driven by traffic rather
 * than by the roster:
 *
 *   lib/vaf.js failedAttempts      one row per SOURCE ADDRESS, never released
 *   lib/sudo.js _grants            one empty Map per task that ever escalated
 *   lib/branch.js execFileSync     no deadline: a locked index hangs the loop
 *
 * What each fix keeps:
 *   - the vaf counter is released when the block is applied (the block now
 *     carries the penalty), an aged row is swept on insert, and the table has
 *     a hard ceiling of 20,000 rows, dropped oldest-first;
 *   - a sudo grant row is dropped when it holds no scopes, on every path that
 *     removes one (lazy expiry, revoke, a failed revalidation) and when its
 *     task is deleted;
 *   - the git CLI fallback carries `timeout: 15000` (a caller may override it:
 *     the options spread is last).
 *
 * DISCRIMINATION (measured on the pre-fix modules): B2, B3 and B4 fail there -
 * the counter row survived the block, the table grew past its ceiling, and the
 * expired grant row stayed. B2c/B4c are the controls that prove the fix did not
 * over-reach (an under-threshold counter and a LIVE grant are still tracked).
 *
 * Run: node tests/bounds-closed.test.js
 */

'use strict';

const assert = require('assert');
const path = require('path');
const fs = require('fs');
const ROOT = path.resolve(__dirname, '..');
require('./scratch-brain').scratchBrain('rb-bounds-closed');

const vaf = require(path.join(ROOT, 'lib', 'vaf.js'));
const sudo = require(path.join(ROOT, 'lib', 'sudo.js'));
const branch = require(path.join(ROOT, 'lib', 'branch.js'));

let passed = 0;
let failed = 0;
async function pin(name, fn) {
    try {
        await fn();
        passed++;
        console.log('  ✓ ' + name);
    } catch (e) {
        failed++;
        console.log('  ✗ ' + name + ': ' + e.message);
    }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

(async () => {
    console.log('\n🧱 BOUNDS CLOSED (vant#816)\n');

    await pin('B1 the deadline scan reports no gap at all', async () => {
        const { scan, staleAllowEntries } = require(path.join(ROOT, 'scripts', 'scan-deadlines.js'));
        const { findings, reviewed } = scan(ROOT, ['lib']);
        assert.strictEqual(findings.length, 0, 'unreviewed: ' + findings.map((f) => f.file).join(','));
        const gaps = reviewed.filter((r) => r.decision === 'gap');
        assert.deepStrictEqual(gaps.map((g) => g.file), [], 'gaps left: ' + gaps.map((g) => g.file).join(','));
        assert.strictEqual(staleAllowEntries(reviewed).length, 0, 'a stale row survived');
    });

    await pin('B2 a blocked address releases its counter row', async () => {
        const ip = '198.51.100.7';
        for (let i = 0; i < 6; i++) vaf.recordFailedAttempt(ip, 'pin');
        // The table is process state, but the BLOCK LIST is persisted at the
        // repo root and may hold rows from an earlier run - so assert on this
        // address, not on a total.
        const st = vaf.getStatus().state;
        assert.strictEqual(st.failedAttempts, 0, 'the counter row survived the block: ' + st.failedAttempts);
        assert.strictEqual(vaf.isBlocked(ip).blocked, true, 'the block itself did not land');
    });

    await pin('B2c (control) an under-threshold address is still counted', async () => {
        const before = vaf.getStatus().state.failedAttempts;
        for (let i = 0; i < 5; i++) vaf.recordFailedAttempt('198.51.100.8', 'pin');
        const after = vaf.getStatus().state.failedAttempts;
        assert.strictEqual(after, before + 1, 'five failures were not tracked as one row');
    });

    await pin('B3 the counter table stays under its ceiling', async () => {
        // 20,000 distinct addresses is the cap; a flood past it drops
        // oldest-first instead of growing without bound.
        for (let i = 0; i < 20050; i++) vaf.recordFailedAttempt('10.0.' + Math.floor(i / 250) + '.' + (i % 250), 'pin');
        const n = vaf.getStatus().state.failedAttempts;
        assert.ok(n <= 20000, 'the counter table grew past its ceiling: ' + n);
    });

    await pin('B4 an expired grant row is released', async () => {
        sudo.createTask('pin-expiring', []);
        const r = await sudo.escalate('pin-expiring', 'write', { taskId: 'pin-expiring', service: 'trust', ttl: 5 });
        assert.ok(r && r.granted, 'the TTL grant did not land: ' + JSON.stringify(r));
        assert.strictEqual(sudo.grantStats().tasks, 1, 'the grant row was not created');
        await sleep(15);
        assert.strictEqual(sudo.can('pin-expiring', 'write'), false, 'an expired grant still answered yes');
        assert.strictEqual(sudo.grantStats().tasks, 0, 'the empty grant row survived expiry');
        sudo.deleteTask('pin-expiring');
    });

    await pin('B4c (control) a live grant is still tracked', async () => {
        sudo.createTask('pin-live', []);
        const r = await sudo.escalate('pin-live', 'write', { taskId: 'pin-live', service: 'trust', ttl: 60000 });
        assert.ok(r && r.granted, 'the TTL grant did not land');
        const stats = sudo.grantStats();
        assert.strictEqual(stats.tasks, 1, 'a live grant row went missing: ' + JSON.stringify(stats));
        assert.strictEqual(stats.scopes, 1, 'a live scope went missing: ' + JSON.stringify(stats));
        assert.strictEqual(sudo.can('pin-live', 'write'), true, 'a live grant was refused');
        sudo.deleteTask('pin-live');
        assert.strictEqual(sudo.grantStats().tasks, 0, 'deleting the task left its grant row');
    });

    await pin('B5 the git CLI fallback carries a deadline', async () => {
        const src = fs.readFileSync(path.join(ROOT, 'lib', 'branch.js'), 'utf8');
        const block = src.slice(src.indexOf("execFileSync('git'"), src.indexOf("execFileSync('git'") + 400);
        assert.ok(/timeout:\s*\d+/.test(block), 'execFileSync carries no timeout: ' + block.slice(0, 160));
        // and the runner still works
        const out = branch._git ? branch._git(['rev-parse', '--is-inside-work-tree']) : 'skip';
        assert.ok(out === 'skip' || String(out).trim() === 'true', 'the git runner stopped working: ' + out);
    });

    await pin('V1 200 failed attempts cost less than one old write', async () => {
        // Pre-fix: each attempt re-read and rewrote the whole .audit.log
        // (measured 12ms, growing with the file) - so 200 attempts took ~2.4s
        // and a flood was quadratic. Coalesced, the same 200 attempts are
        // buffer pushes plus ONE flush.
        vaf.flushAudit();
        const t = Date.now();
        for (let i = 0; i < 200; i++) vaf.recordFailedAttempt('203.0.113.' + (100 + i), 'pin');
        const ms = Date.now() - t;
        assert.ok(ms < 100, '200 attempts took ' + ms + 'ms - the per-row rewrite is back');
    });

    await pin('V2 the buffer flushes itself when it fills', async () => {
        // 200 rows is the buffer ceiling; reaching it flushes, so nothing is
        // left pending afterwards.
        assert.strictEqual(vaf.flushAudit().flushed, 0, 'rows were still pending after a full buffer');
    });

    await pin('V3 a block flushes its own context to the file', async () => {
        // The property is durability, not an empty buffer: a flush's own write
        // can generate one further diagnostic row, so the assertion reads the
        // FILE for the block's row rather than counting pending rows.
        const log = path.join(ROOT, '.audit.log');
        vaf.flushAudit();
        for (let i = 0; i < 6; i++) vaf.recordFailedAttempt('203.0.113.250', 'pin');
        const text = fs.existsSync(log) ? fs.readFileSync(log, 'utf8') : '';
        const rows = text.trim().split('\n').filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
        const blockRow = rows.filter((r) => r.action === 'FAILED_ATTEMPT' && r.blocked === true).pop();
        assert.ok(blockRow, 'the block row never reached the file (it was still buffered)');
        assert.ok(blockRow.count > 5, 'the block row lost its count: ' + JSON.stringify(blockRow));
    });

    console.log(`\n=== bounds closed: ${passed} passed, ${failed} failed ===\n`);
    process.exit(failed > 0 ? 1 : 0);
})();
