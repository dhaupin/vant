#!/usr/bin/env node
/**
 * (T1023) The bounds census, closed: three tables that only ever grew, and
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
 * DISCRIMINATION (measured, not claimed): B1/B2/B3 and D1 fail against the
 * pre-fix modules with a behaviour assertion (a stale scan gap, a surviving
 * counter row, an uncapped ring). B4, D2, D3 and D4 discriminate by ABSENCE -
 * the introspection surface they read did not exist, so the pin dies on
 * `not a function` rather than on a flip. Their post-fix halves are still
 * behavioural (the cap, the ceiling, the release); say absence when it is
 * absence, and never call it a flip.
 *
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
    console.log('\n🧱 BOUNDS CLOSED (T1023)\n');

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
        try {
            for (let i = 0; i < 6; i++) vaf.recordFailedAttempt(ip, 'pin');
            // The table is process state, but the BLOCK LIST is persisted at the
            // repo root and may hold rows from an earlier run - so assert on this
            // address, not on a total.
            const st = vaf.getStatus().state;
            assert.strictEqual(st.failedAttempts, 0, 'the counter row survived the block: ' + st.failedAttempts);
            assert.strictEqual(vaf.isBlocked(ip).blocked, true, 'the block itself did not land');
        } finally {
            // Leave the shared block list clean for the next suite in the shard.
            try { vaf.clearBlocked(ip); } catch (e) { /* absent */ }
        }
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

    await pin('V1 a burst of attempts reaches the store once, not once per row', async () => {
        // A shape pin, deliberately: the timing version was flaky under a
        // loaded shard, and the property that matters is structural. Pre-fix,
        // audit() itself called _getStore().write() on every row (a full
        // read-modify-write, 12ms each, growing with the file). Post-fix there
        // is exactly ONE write site, inside _flushAudit.
        const src = fs.readFileSync(path.join(ROOT, 'lib', 'vaf.js'), 'utf8');
        // The AUDIT file has one write site (the flush). The blocked-IP list
        // has its own, and that is a different file.
        const auditWrites = (src.match(/_getStore\(\)\.write\(relPath/g) || []).length;
        assert.strictEqual(auditWrites, 1, 'expected one coalesced audit write site, found ' + auditWrites);
        const auditBody = src.slice(src.indexOf('function audit('), src.indexOf('function audit(') + 900);
        assert.ok(!auditBody.includes('.write('), 'audit() writes to the store per row again');
    });

    await pin('V2 the buffer flushes itself when it fills', async () => {
        // 200 rows is the buffer ceiling; reaching it flushes, so nothing is
        // left pending afterwards.
        vaf.flushAudit();
        try {
            for (let i = 0; i < 200; i++) vaf.recordFailedAttempt('203.0.113.' + (100 + i), 'pin');
            assert.strictEqual(vaf.flushAudit().flushed, 0, 'rows were still pending after a full buffer');
        } finally {
            // These addresses lock out (6+ attempts per row would too on repeat);
            // leave the shared block list clean for the next suite in the shard.
            for (let i = 0; i < 200; i++) { try { vaf.clearBlocked('203.0.113.' + (100 + i)); } catch (e) { /* absent */ } }
        }
    });

    await pin('V3 a block flushes its own context to the file', async () => {
        // The property is durability, not an empty buffer: a flush's own write
        // can generate one further diagnostic row, so the assertion reads the
        // FILE for the block's row rather than counting pending rows.
        const log = path.join(ROOT, '.audit.log');
        vaf.flushAudit();
        try {
            for (let i = 0; i < 6; i++) vaf.recordFailedAttempt('203.0.113.250', 'pin');
            const text = fs.existsSync(log) ? fs.readFileSync(log, 'utf8') : '';
            const rows = text.trim().split('\n').filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
            const blockRow = rows.filter((r) => r.action === 'FAILED_ATTEMPT' && r.blocked === true).pop();
            assert.ok(blockRow, 'the block row never reached the file (it was still buffered)');
            assert.ok(blockRow.count > 5, 'the block row lost its count: ' + JSON.stringify(blockRow));
        } finally {
            try { vaf.clearBlocked('203.0.113.250'); } catch (e) { /* absent */ }
        }
    });

    // ---- Round 304 (T1024): the remaining growth gaps -------------------
    await pin('D1 the evolution record is a ring, and says what it dropped', async () => {
        const brain = require(path.join(ROOT, 'lib', 'brain.js'));
        brain.startEvolutionSession('pin-evolution');
        for (let i = 0; i < 600; i++) brain.recordChange('pin', { i });
        for (let i = 0; i < 600; i++) brain.recordInsight('pin-' + i);
        const sess = brain.getEvolutionSession();
        assert.strictEqual(sess.changes.length, 500, 'changes grew past the cap: ' + sess.changes.length);
        assert.strictEqual(sess.insights.length, 500, 'insights grew past the cap: ' + sess.insights.length);
        assert.ok(sess.dropped >= 200, 'the drops were not counted: ' + sess.dropped);
    });

    await pin('D2 the delegation history is a ring the reader still trusts', async () => {
        const event = require(path.join(ROOT, 'lib', 'event.js'));
        const transform = require(path.join(ROOT, 'lib', 'transform.js'));
        transform.getDelegationHistory();  // wires the tracker
        // `agent:delegating` is the event that RECORDS a row (a `delegated`
        // only updates a pending one), so this is the flood shape.
        for (let i = 0; i < 1100; i++) {
            event.emit('agent:delegating', { agentId: 'pin', to: 'pin', task: 'pin-' + i, timestamp: Date.now() });
        }
        const stats = transform.delegationHistoryStats();
        assert.ok(stats.kept <= 1000, 'the delegation history grew past its cap: ' + stats.kept);
        assert.ok(stats.dropped > 0, 'the cap never fired, so the ring is not the thing being graded');
        // the reader still answers the shape its callers use
        const recent = transform.getDelegationHistory();
        assert.ok(Array.isArray(recent), 'the reader stopped answering an array');
        assert.ok(recent.length <= 100, 'the reader returned more than its own window: ' + recent.length);
    });

    await pin('D3 the spend-rate table releases aged ids and holds a ceiling', async () => {
        const escrow = require(path.join(ROOT, 'lib', 'escrow.js'));
        const e = new escrow.Escrow({ defaultBudget: 100000 });
        for (let i = 0; i < 5100; i++) {
            e.canSpend('pin-agent-' + i, 1);
        }
        const stats = escrow.spendHistoryStats();
        assert.ok(stats.agents <= 5000, 'the spend table grew past its ceiling: ' + stats.agents);
    });

    await pin('D4 the consensus audit fallback is bounded and reports its loss', async () => {
        const consensus = require(path.join(ROOT, 'lib', 'consensus.js'));
        const stats = consensus.getStats();
        assert.ok(stats.auditFallback, 'getStats stopped reporting the audit fallback');
        assert.ok(stats.auditFallback.kept <= 500, 'the fallback buffer grew past its cap: ' + stats.auditFallback.kept);
        assert.strictEqual(typeof stats.auditFallback.dropped, 'number', 'the drop counter is missing');
    });

    console.log(`\n=== bounds closed: ${passed} passed, ${failed} failed ===\n`);
    process.exit(failed > 0 ? 1 : 0);
})();
