#!/usr/bin/env node
/**
 * Audit round 51 pins — the status code that disagreed with the verdict, and
 * the wall clock that looked like a rollback.
 *
 * Run from the repo root with VANT_BRAIN unset:
 *   node tests/audit-round51-cli.test.js
 *
 * THE DEFECTS (measured pre-fix):
 *   C1  `vant stream push` printed `{"persisted": false, ...}` and exited 0.
 *       A script, a `&&` chain, or an agent reading only the status code saw a
 *       durable enqueue that never reached disk. Exit must equal the printed
 *       verdict: 1 for "enqueued but not durable", 2 for usage.
 *   C2  `_capOp` answered NETWORK_TIMEOUT but cannot cancel the op: a timed-out
 *       commit/push can still land AFTER sync reported failure. The error and
 *       every result row built from it now say `timedOut:true` and
 *       `mayStillLand:true`; the aggregate result says it too.
 *
 * Pins:
 *   R51-C1  a storable push exits 0 and reports persisted:true (control)
 *   R51-C2  a push the store cannot hold exits 1 and names the reason/code
 *   R51-C3  a usage error still exits 2 (control)
 *   R51-C4  deleting a stream that never existed exits 1 (control)
 *   R51-C5  _capOp's refusal carries timedOut/mayStillLand on the error
 *   R51-C6  a timed-out provider push is a failure row that says it may land
 *   R51-C7  an ordinary provider error claims nothing about landing (control)
 */

'use strict';

const assert = require('assert');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const SCRATCH_BRAIN = require('./scratch-brain').scratchBrain(
    'r51cli' + Date.now().toString(36)
);
const { runBin } = require('./_child');

const STREAM_BIN = path.join(ROOT, 'bin', 'stream.js');
const sync = require(path.join(ROOT, 'lib', 'sync'));

function childEnv() {
    return Object.assign({}, process.env, {
        VANT_BRAIN: SCRATCH_BRAIN,
        VANT_ALLOW_SCRATCH_BRAIN: '1',
        VANT_BRAIN_QUIET: '1',
        VANT_GATE_QUIET: '1'
    });
}

let passed = 0, failed = 0;
const failures = [];

async function check(name, fn) {
    try {
        await fn();
        passed++;
        console.log('  \u2713 ' + name);
    } catch (e) {
        failed++;
        failures.push({ name, error: e });
        console.log('  \u2717 ' + name + ': ' + e.message);
    }
}

function jsonOf(stdout) {
    // The CLI prints one pretty JSON object; take from the first brace.
    const start = stdout.indexOf('{');
    assert.ok(start >= 0, 'no JSON object in stdout: ' + JSON.stringify(stdout));
    return JSON.parse(stdout.slice(start));
}

(async () => {
    console.log('\n\u2593 round 51 \u2014 CLI exit truth + sync timeout verdicts\n');

    await check('R51-C1 (control) a storable push exits 0 and reports persisted:true', async () => {
        const out = await runBin(STREAM_BIN, ['push', 'ctl-' + Date.now().toString(36), 'hello round 51'], {
            env: childEnv(), timeoutMs: 60000, label: 'stream push control'
        });
        const r = jsonOf(out);
        assert.strictEqual(r.persisted, true, 'a small enqueue must be durable: ' + JSON.stringify(r));
        assert.strictEqual(r.status, 'pending', JSON.stringify(r));
        assert.ok(/^w_/.test(String(r.id || '')), 'the work id must be returned: ' + JSON.stringify(r));
    });

    await check('R51-C2 a push the store cannot hold exits 1 and names the reason', async () => {
        // One row larger than a shard (STREAM_SHARD_LIMIT 90000) can never be
        // stored; lib/stream.js reports it per row as item_too_large.
        const huge = 'x'.repeat(95000);
        let err = null;
        try {
            await runBin(STREAM_BIN, ['push', 'big-' + Date.now().toString(36), huge], {
                env: childEnv(), timeoutMs: 60000, label: 'stream push oversize'
            });
        } catch (e) { err = e; }
        assert.ok(err, 'an enqueue that could not be persisted must not exit 0');
        assert.strictEqual(err.code, 1, 'expected exit 1, got ' + err.code + ': ' + (err.stdout || ''));
        assert.ok(/"persisted": false/.test(err.stdout || ''),
            'the printed verdict must say persisted:false: ' + String(err.stdout || '').slice(0, 300));
        assert.ok(/E_STREAM_ITEM_TOO_LARGE|item_too_large/.test(err.stderr || ''),
            'the status must name the reason: ' + err.stderr);
    });

    await check('R51-C3 (control) a usage error still exits 2', async () => {
        let err = null;
        try {
            await runBin(STREAM_BIN, ['push', 'no-data-here'], { env: childEnv(), timeoutMs: 30000, label: 'stream usage' });
        } catch (e) { err = e; }
        assert.ok(err, 'push without data must not exit 0');
        assert.strictEqual(err.code, 2, 'expected usage exit 2, got ' + err.code);
    });

    await check('R51-C4 (control) deleting a stream that never existed exits 1', async () => {
        let err = null;
        try {
            await runBin(STREAM_BIN, ['delete', 'ghost-' + Date.now().toString(36)], {
                env: childEnv(), timeoutMs: 30000, label: 'stream delete ghost'
            });
        } catch (e) { err = e; }
        assert.ok(err, 'deleting a missing stream must not exit 0');
        assert.strictEqual(err.code, 1, 'expected exit 1, got ' + err.code);
        assert.ok(/not found/i.test(err.stderr || ''), 'the refusal must be named: ' + err.stderr);
    });

    await check('R51-C5 _capOp\u2019s refusal carries timedOut / mayStillLand', async () => {
        let err = null;
        try {
            await sync._capOp(new Promise(() => { /* never resolves */ }), 30, 'probe-op');
        } catch (e) { err = e; }
        assert.ok(err, '_capOp must refuse a hung op');
        assert.strictEqual(err.code, 'NETWORK_TIMEOUT', 'coded refusal: ' + err.code);
        assert.strictEqual(err.timedOut, true, 'the error must say it timed out');
        assert.strictEqual(err.mayStillLand, true, 'the error must not imply a cancel');
        assert.strictEqual(err.details && err.details.timedOut, true, 'details must carry the verdict');
        assert.strictEqual(sync._timeoutVerdict(err).mayStillLand, true, 'the row helper must agree');
    });

    await check('R51-C6 a timed-out provider push is a failure row that says it may land', async () => {
        const fake = {
            getType() { return 'hang-push'; },
            isConfigured() { return true; },
            async commit() { /* lands nothing */ },
            push() { return new Promise(() => { /* never resolves */ }); }
        };
        sync._setTestProvider('hang-push', fake);
        try {
            const out = await sync.pushAll({ providers: [fake], opTimeoutMs: 40 });
            assert.strictEqual(out.success, false, 'a timed-out push is still a failure: ' + JSON.stringify(out));
            const row = out.results['hang-push'];
            assert.ok(row, 'the provider row must exist: ' + JSON.stringify(out));
            assert.strictEqual(row.timedOut, true, 'row must say timedOut: ' + JSON.stringify(row));
            assert.strictEqual(row.mayStillLand, true, 'row must say mayStillLand: ' + JSON.stringify(row));
            assert.strictEqual(row.code, 'NETWORK_TIMEOUT', 'row keeps the code: ' + JSON.stringify(row));
            assert.strictEqual(out.timedOut, true, 'the aggregate result must say timedOut: ' + JSON.stringify(out));
            assert.strictEqual(out.mayStillLand, true, 'the aggregate result must say mayStillLand');
            assert.ok(Array.isArray(out.errors) && out.errors.some(e => e.timedOut === true),
                'the error list must carry the timeout verdict: ' + JSON.stringify(out.errors));
        } finally {
            sync._clearTestProviders();
        }
    });

    await check('R51-C7 (control) an ordinary provider error claims nothing about landing', async () => {
        const fake = {
            getType() { return 'boom-push'; },
            isConfigured() { return true; },
            async commit() { throw new Error('commit refused'); },
            async push() { /* never reached */ }
        };
        sync._setTestProvider('boom-push', fake);
        try {
            const out = await sync.pushAll({ providers: [fake], opTimeoutMs: 2000 });
            assert.strictEqual(out.success, false, JSON.stringify(out));
            const row = out.results['boom-push'];
            assert.strictEqual(row.timedOut, undefined, 'an ordinary error is not a timeout: ' + JSON.stringify(row));
            assert.strictEqual(row.mayStillLand, undefined, 'an ordinary error says nothing about landing');
            assert.strictEqual(out.timedOut, undefined, 'the aggregate stays clean: ' + JSON.stringify(out));
            assert.strictEqual(out.mayStillLand, undefined, 'the aggregate stays clean');
        } finally {
            sync._clearTestProviders();
        }
    });

    console.log('\n=== round 51 cli/sync verdicts: ' + passed + ' passed, ' + failed + ' failed ===');
    if (failed) {
        for (const f of failures) console.log('  FAILED: ' + f.name + ' \u2014 ' + (f.error && f.error.message));
        process.exit(1);
    }
    process.exit(0);
})().catch(e => {
    console.error('SUITE ERROR: ' + (e && e.stack ? e.stack : String(e)));
    process.exit(1);
});
