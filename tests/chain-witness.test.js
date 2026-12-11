#!/usr/bin/env node
/**
 * Chain witness pins (vant#547).
 *
 * Round 3 found the MCP security chain (`pipeline.run -> vaf -> qos -> escrow`)
 * was DEAD CODE: `_executeWithSecurity` was orphaned, every door call bypassed
 * it, and the chain ran ZERO times per tool call. Nothing noticed - the tools
 * worked, nothing errored, and no audit row was written. The re-wire is only
 * kept in place by a test that calls the chain directly, not by a property of
 * the live dispatch path.
 *
 * The pins, in order:
 *
 *   W1  pipeline.witness() exists and answers the documented snapshot shape
 *   W2  a successful run advances the witness by exactly 1 (the chain ran)
 *   W3  a REFUSED run still advances it by 1: a refusal is the chain running,
 *       a zero delta is a bypass - the two must never be confused
 *   W4  the by-mode buckets are bounded (no unbounded map keyed by caller)
 *   W5  health carries the row, and a process that took no call says 0/0 (ok),
 *       never a green light claimed for calls that did not happen
 *   W6  a call IN FLIGHT is not graded as a bypass: a tool handler that reads
 *       the report (`vant_health` does) must not fail the tree it reports on
 *   W7  a READ tool through the real door succeeds and the witness moved
 *   W8  a WRITE tool through the real door succeeds - the control that stops a
 *       fix from refusing honest calls (both directions, not just the refusal)
 *   W9  DISCRIMINATING: a dispatch that bypasses pipeline.run is REFUSED with
 *       CHAIN_WITNESS_FAILED (pipeline.run stubbed to invoke the handler
 *       directly - the exact shape of the round-3 regression)
 *   W10 the control for W9: with the real chain restored, the same tool passes
 *   W11 DISCRIMINATING: after the bypass, the health row is a FAIL that names
 *       the count - the operator surface, not just the error
 *   W12 the counters and the verdict grade pure arithmetic (ok / fail / null)
 *
 * W1-W4, W5 (first half), W7-W8, W10 and W12 are controls or shape guards and
 * say so; W9 and W11 fail on the pre-fix tree (W9: a call that bypassed the
 * chain returns normally; W11: no chain-witness row exists at all).
 */
'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const witness = require(path.join(ROOT, 'lib', 'chain-witness.js'));
const pipeline = require(path.join(ROOT, 'lib', 'pipeline.js'));
const mcp = require(path.join(ROOT, 'lib', 'mcp.js'));
const healthReport = require(path.join(ROOT, 'lib', 'health-report.js'));

let passed = 0, failed = 0;
async function pin(name, fn) {
    try {
        await fn();
        passed++;
        console.log('  \u2713 ' + name);
    } catch (e) {
        failed++;
        console.log('  \u2717 ' + name + ': ' + String((e && e.message) || e).split('\n')[0]);
    }
}
async function codeOf(fn) {
    try { await fn(); return null; } catch (e) { return e && e.code; }
}
function rowFor(report, id) {
    return (report.checks || []).find((c) => c && c.id === id) || null;
}

// A throwaway brain root: the health row must not read the operator's tree.
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'vant-witness-'));

const KNOWN_MODES = new Set(['public', 'private', 'remote', 'dual', 'stack', 'chain', 'other']);

(async () => {
    console.log('\n\uD83D\uDD17 CHAIN WITNESS PINS (vant#547)\n');

    await pin('W1 pipeline.witness() answers the documented snapshot (shape guard)', () => {
        assert.strictEqual(typeof pipeline.witness, 'function', 'pipeline.witness is not exported');
        const s = pipeline.witness();
        for (const key of ['chains', 'toolCalls', 'settledCalls', 'chainedCalls', 'writeCalls', 'inFlight', 'unwitnessed']) {
            assert.strictEqual(typeof s[key], 'number', 'witness().' + key + ' is not a number');
            assert.ok(Number.isInteger(s[key]) && s[key] >= 0, 'witness().' + key + ' is not a counter');
        }
        assert.ok(s.chainsByMode && typeof s.chainsByMode === 'object', 'witness().chainsByMode missing');
    });

    await pin('W2 a successful run advances the witness by exactly 1', async () => {
        const before = pipeline.witness().chains;
        // (the ctx shape every real caller uses: VAF reads `name` on the
        // string lane, and a bare object is a typed VAF refusal by design)
        const value = await pipeline.run(
            { operation: 'w59:w2', name: 'w59-witness' },
            async () => 'handler-ran',
            { mode: pipeline.PUBLIC }
        );
        assert.strictEqual(value, 'handler-ran', 'the handler value did not come back');
        assert.strictEqual(pipeline.witness().chains - before, 1,
            'one pipeline.run must advance the witness exactly once');
    });

    await pin('W3 a REFUSED run still counts (a refusal is not a bypass)', async () => {
        const before = pipeline.witness().chains;
        await assert.rejects(
            pipeline.run({ operation: 'w59:w3', name: 'w59-witness' },
                async () => { throw new Error('handler refused'); },
                { mode: pipeline.PUBLIC }),
            /handler refused/
        );
        assert.strictEqual(pipeline.witness().chains - before, 1,
            'a chain that ran and refused must still advance the witness');
    });

    await pin('W4 by-mode buckets are bounded (shape guard)', () => {
        const modes = Object.keys(pipeline.witness().chainsByMode);
        assert.ok(modes.length > 0, 'no mode was ever recorded');
        for (const m of modes) {
            assert.ok(KNOWN_MODES.has(m), 'unbounded witness bucket key: ' + m);
        }
    });

    await pin('W5 health carries the row and a fresh process says 0/0 (control)', () => {
        const report = healthReport.collect({ brainPath: TMP });
        const row = rowFor(report, 'chain-witness');
        assert.ok(row, 'the deep report has no chain-witness row at all');
        assert.strictEqual(row.status, 'ok', 'no call taken yet must not be a failure: ' + row.detail);
        assert.ok(/0\/0/.test(row.detail), 'a 0/0 row must say 0/0, got: ' + row.detail);
        assert.strictEqual(row.data.exact, null, 'exact must be null when nothing was witnessed');
    });

    await pin('W6 a call IN FLIGHT is not graded as a bypass (control)', () => {
        const base = witness.snapshot();
        witness.toolCalled('read');
        // The handler runs INSIDE the chain; its own report must not accuse it.
        const mid = witness.verdict();
        assert.strictEqual(mid.status, 'ok',
            'a dispatch that is still running must not be graded: ' + mid.detail);
        assert.strictEqual(mid.exact, null, 'an in-flight-only window is 0/0, not 1:1');
        assert.strictEqual(mid.stats.inFlight, base.inFlight + 1, 'inFlight was not tracked');
        witness.toolSettled(1);
        const after = witness.verdict();
        assert.strictEqual(after.status, 'ok', 'the settled call should be 1:1: ' + after.detail);
        assert.strictEqual(after.exact, true, 'a settled, witnessed call must grade exact');
    });

    // Two test tools through the REAL door: one read-classified, one write.
    let readRuns = 0, writeRuns = 0;
    mcp.addMethod('r59b_witness_read', { handler: async () => { readRuns++; return { ok: true, tool: 'read' }; } });
    mcp.addMethod('r59b_witness_write', { handler: async () => { writeRuns++; return { ok: true, tool: 'write' }; } });

    await pin('W7 a READ tool through the real door rides the chain', async () => {
        assert.strictEqual(mcp._isMcpWriteMethod('r59b_witness_read'), false,
            'fixture reader was classified WRITE - the fixture is wrong, not the code');
        const beforeChains = pipeline.witness().chains;
        const beforeChained = pipeline.witness().chainedCalls;
        const out = await mcp.execute('r59b_witness_read', {});
        assert.deepStrictEqual(out, { ok: true, tool: 'read' }, 'the reader did not return its value');
        assert.strictEqual(readRuns, 1, 'the handler did not run');
        assert.strictEqual(pipeline.witness().chains - beforeChains, 1, 'the reader bypassed the chain');
        assert.strictEqual(pipeline.witness().chainedCalls - beforeChained, 1,
            'the reader was not recorded as witnessed');
    });

    await pin('W8 a WRITE tool through the real door rides the chain (control)', async () => {
        assert.strictEqual(mcp._isMcpWriteMethod('r59b_witness_write'), true,
            'fixture writer was classified READ - the fixture is wrong, not the code');
        const beforeChains = pipeline.witness().chains;
        const out = await mcp.execute('r59b_witness_write', {});
        assert.deepStrictEqual(out, { ok: true, tool: 'write' }, 'the writer did not return its value');
        assert.strictEqual(writeRuns, 1, 'the handler did not run');
        assert.strictEqual(pipeline.witness().chains - beforeChains, 1, 'the writer bypassed the chain');
        assert.ok(pipeline.witness().writeCalls > 0, 'no write call was counted');
    });

    await pin('W9 DISCRIMINATING: a dispatch that bypasses pipeline.run is REFUSED', async () => {
        const realRun = pipeline.run;
        const chainsBefore = pipeline.witness().chains;
        // The exact round-3 shape: the door calls the handler with no chain.
        pipeline.run = async (_ctx, operation) => await operation();
        try {
            const code = await codeOf(() => mcp.execute('r59b_witness_write', {}));
            assert.strictEqual(code, 'CHAIN_WITNESS_FAILED',
                'a bypassed chain must refuse with CHAIN_WITNESS_FAILED, got ' + code);
            assert.strictEqual(pipeline.witness().chains - chainsBefore, 0,
                'the stub did not actually bypass the chain - the pin is not discriminating');
            assert.strictEqual(writeRuns, 2,
                'the handler must have run (this is a spy, not an exemption): the refusal comes AFTER the call');
        } finally {
            pipeline.run = realRun;
        }
    });

    await pin('W10 the control for W9: the restored chain passes the same tool', async () => {
        const out = await mcp.execute('r59b_witness_write', {});
        assert.deepStrictEqual(out, { ok: true, tool: 'write' }, 'the restored chain refused an honest call');
    });

    await pin('W11 DISCRIMINATING: health fails (not 1:1) once a call bypassed the chain', () => {
        const report = healthReport.collect({ brainPath: TMP });
        const row = rowFor(report, 'chain-witness');
        assert.ok(row, 'the deep report has no chain-witness row at all');
        assert.strictEqual(row.status, 'fail', 'a bypassed call must fail the health row, got ' + row.status);
        assert.ok(/did not enter pipeline.run/.test(row.detail), 'the row must name the bypass: ' + row.detail);
        assert.strictEqual(row.data.exact, false, 'exact must be false when calls went unwitnessed');
        assert.ok(row.data.unwitnessed >= 1, 'the row must carry the unwitnessed count');
    });

    await pin('W12 counters and verdict grade pure arithmetic', () => {
        const base = witness.snapshot();
        witness.toolCalled('read');
        witness.toolCalled('write');
        witness.toolSettled(1);
        const s = witness.snapshot();
        assert.strictEqual(s.toolCalls - base.toolCalls, 2, 'toolCalled did not count both calls');
        assert.strictEqual(s.settledCalls - base.settledCalls, 1, 'toolSettled did not count the return');
        assert.strictEqual(s.chainedCalls - base.chainedCalls, 1, 'toolSettled did not count the delta');
        assert.strictEqual(s.unwitnessed, Math.max(0, s.settledCalls - s.chainedCalls),
            'unwitnessed must be derived, never stored separately');
        // A delta of 0 is the bypass; a delta of 2 is an honest nested run.
        witness.toolSettled(0);
        assert.strictEqual(witness.verdict().status, 'fail', 'delta 0 must never count as witnessed');
        const s2 = witness.snapshot();
        assert.strictEqual(s2.chainedCalls, s.chainedCalls, 'a zero delta must not advance chainedCalls');
        assert.strictEqual(s2.inFlight, base.inFlight, 'settling must drain the in-flight count');
    });

    fs.rmSync(TMP, { recursive: true, force: true });

    console.log('\n=== chain-witness pins: ' + passed + ' passed, ' + failed + ' failed ===');
    process.exitCode = failed ? 1 : 0;
})();
