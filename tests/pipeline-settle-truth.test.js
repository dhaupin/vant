#!/usr/bin/env node
/**
 * Pipeline settlement truth (lib/pipeline.js, 2026-12-05)
 *
 * One class: a run that settles twice, settles wrong, or never settles. Each
 * finding below was measured on the pre-fix module and its value is quoted in
 * the pin's own failure message, so a revert says what broke rather than "a
 * suite went red".
 *
 *   - `run(null, fn)` dereferenced `ctx.operation` inside the first emit:
 *     TypeError "Cannot read properties of null (reading 'operation')", code
 *     undefined. `run(ctx, 'nope')` died the same way at `await operation()`.
 *   - runChain's qos refund ran TWICE on a denial (once before the throw, once
 *     in the catch that rethrows), and the `cleanup` it hands the caller was not
 *     idempotent-safe although the header promises it is. qos.decrementActive()
 *     clamps at zero, so the visible damage is a PEER's slot: measured with one
 *     peer holding a slot, an RLS denial (and an escrow denial) took the count
 *     1 -> 0, i.e. a refusal widened the concurrency cap for the whole process.
 *   - a start that threw left the state machine claiming 'starting' (measured
 *     with a config whose get() throws: status after the rejected initLayers was
 *     'starting'), so runtimeRun answered "Not running" under a status that said
 *     otherwise.
 *   - runtimeStop awaited a layer's stop() with no deadline: an mcp.stop() that
 *     never settles left the promise unresolved forever with status 'stopping'
 *     (measured, probe window 2500ms).
 *   - runStack's `finally` called brain.removeBrain() bare. removeBrain
 *     PERSISTS the stack, so it can throw - and a throw from a finally replaces
 *     the return value, so every collected result was discarded and the caller
 *     saw 'persist refused' after the work had already run.
 *   - a refused run emitted 'pipeline:start' and then NOTHING: the bus (and any
 *     listener counting runs) heard a start that never ended.
 *
 * No child processes: every fault is injected at the real collaborator (qos,
 * rls, escrow, mcp, brain) and restored in a finally, so the pins grade this
 * module and not a mock of it.
 *
 * Run: node tests/pipeline-settle-truth.test.js
 */

const path = require('path');
const ROOT = path.resolve(__dirname, '..');
const pipeline = require(path.join(ROOT, 'lib', 'pipeline'));
const qos = require(path.join(ROOT, 'lib', 'qos'));
const rls = require(path.join(ROOT, 'lib', 'rls'));
const event = require(path.join(ROOT, 'lib', 'event'));

const GATE_PATH = require.resolve(path.join(ROOT, 'lib', 'gate.js'));
const ESCROW_PATH = require.resolve(path.join(ROOT, 'lib', 'escrow.js'));
const MCP_PATH = require.resolve(path.join(ROOT, 'lib', 'mcp.js'));
const BRAIN_PATH = require.resolve(path.join(ROOT, 'lib', 'brain.js'));

const results = { passed: 0, failed: 0 };
function report(name, ok, err) {
    if (ok) { results.passed++; console.log('  ✓ ' + name); }
    else { results.failed++; console.log('  ✗ ' + name + ': ' + err); }
}

/** Hold a slot the way a peer run would, and answer the count. */
function peerSlot() {
    qos.incrementActive();
    return { release: () => qos.decrementActive() };
}

/** Force step 0 of the chain to allow, whatever the ambient sandbox says. */
function allowCapability() {
    const gate = require(GATE_PATH);
    const original = gate.requireCapability;
    gate.requireCapability = () => true;
    return () => { gate.requireCapability = original; };
}

(async () => {
    console.log('\n🧩 PIPELINE SETTLEMENT TRUTH (lib/pipeline.js)\n');

    // ---------------------------------------------------------------- S1 ---
    // pre-fix: TypeError "Cannot read properties of null (reading 'operation')"
    try {
        await pipeline.run(null, async () => 'ok');
        report('S1 a null context is refused typed, not by a TypeError', false, 'run(null) resolved');
    } catch (e) {
        report('S1 a null context is refused typed, not by a TypeError',
            e && e.name === 'VantError' && e.code === 'INPUT_VALIDATION_FAILED' && /context object/.test(e.message),
            'got ' + (e && e.name) + ' code=' + (e && e.code) + ' message=' + (e && e.message));
    }

    // ---------------------------------------------------------------- S2 ---
    // pre-fix: TypeError "... operation is not a function" out of `await operation()`
    // (`name` and `value` are what the chain's vaf pass validates on a ctx
    // object - the shape real callers use, e.g. lib/cache.js. A ctx carrying
    // only `operation` is refused by vaf before the argument can be judged,
    // which would grade the wrong thing.)
    try {
        await pipeline.run({ name: 'pipeline.control', operation: 'control_read', value: 'a note body' }, 'not-a-function', { mode: 'public' });
        report('S2 a non-function operation is refused typed', false, 'run resolved');
    } catch (e) {
        report('S2 a non-function operation is refused typed',
            e && e.name === 'VantError' && e.code === 'INPUT_VALIDATION_FAILED' && /operation function/.test(e.message),
            'got ' + (e && e.name) + ' code=' + (e && e.code) + ' message=' + (e && e.message));
    }

    // ---------------------------------------------------------------- S3 ---
    // pre-fix: active 1 -> 0 (the peer's slot was refunded by the denial)
    {
        const restoreGate = allowCapability();
        const realWrite = rls.checkWrite;
        const realRead = rls.checkRead;
        const peer = peerSlot();
        try {
            rls.checkWrite = async () => false;
            rls.checkRead = async () => false;
            let code = null;
            try {
                await pipeline.runChain('write-thing', {
                    type: 'write', userCtx: { userId: 'user-1' }, category: 'note', key: 'k'
                });
            } catch (e) { code = e.code; }
            const active = qos.getActiveCount();
            report('S3 an RLS denial refunds exactly one slot (a peer keeps its own)',
                code === 'ESCROW_DENIED' && active === 1,
                'code=' + code + ' active=' + active + ' (peer holds 1; pre-fix 0)');
        } finally {
            rls.checkWrite = realWrite;
            rls.checkRead = realRead;
            peer.release();
            restoreGate();
        }
    }

    // ---------------------------------------------------------------- S4 ---
    // pre-fix: active 1 -> 0 on the escrow denial path
    {
        const restoreGate = allowCapability();
        const escrow = require(ESCROW_PATH);
        const realCreate = escrow.create;
        const realWrite = rls.checkWrite;
        const realRead = rls.checkRead;
        const peer = peerSlot();
        try {
            rls.checkWrite = async () => true;
            rls.checkRead = async () => true;
            escrow.create = () => ({ canWrite: async () => ({ allowed: false }) });
            let code = null;
            try {
                await pipeline.runChain('write-thing', {
                    type: 'write', userCtx: { userId: 'user-1' }, category: 'note', key: 'k'
                });
            } catch (e) { code = e.code; }
            const active = qos.getActiveCount();
            report('S4 an escrow denial refunds exactly one slot (a peer keeps its own)',
                code === 'ESCROW_DENIED' && active === 1,
                'code=' + code + ' active=' + active + ' (peer holds 1; pre-fix 0)');
        } finally {
            escrow.create = realCreate;
            rls.checkWrite = realWrite;
            rls.checkRead = realRead;
            peer.release();
            restoreGate();
        }
    }

    // ---------------------------------------------------------------- S5 ---
    // pre-fix: cleanup() twice took 2 -> 0 (the header promises idempotent-safe)
    {
        const restoreGate = allowCapability();
        const realWrite = rls.checkWrite;
        const realRead = rls.checkRead;
        try {
            rls.checkWrite = async () => true;
            rls.checkRead = async () => true;
            const peer = peerSlot();
            try {
                const { cleanup } = await pipeline.runChain('read-thing', {
                    type: 'read', category: 'note', key: 'k'
                });
                const acquired = qos.getActiveCount();
                cleanup();
                cleanup();
                const after = qos.getActiveCount();
                report('S5 the returned cleanup is idempotent-safe (two calls, one refund)',
                    acquired === 2 && after === 1,
                    'acquired=' + acquired + ' after two cleanups=' + after + ' (peer holds 1; pre-fix 0)');
            } finally {
                peer.release();
            }
        } finally {
            rls.checkWrite = realWrite;
            rls.checkRead = realRead;
            restoreGate();
        }
    }

    // ---------------------------------------------------------------- S6 ---
    // Must run before any successful start: pre-fix status was 'starting'.
    {
        let threw = null;
        try {
            await pipeline.initLayers({ config: { getFlag: () => null, get() { throw new Error('boom'); } } });
        } catch (e) { threw = e; }
        const status = pipeline.runtimeStatus().status;
        report('S6 a start that threw settles stopped, not starting',
            !!threw && status === 'stopped',
            'threw=' + (threw && threw.message) + ' status=' + status + ' (pre-fix: starting)');
    }

    // ---------------------------------------------------------------- S7 ---
    // pre-fix: runtimeStop never settled (probe window 2500ms) and status stayed
    // 'stopping'.
    {
        const mcp = require(MCP_PATH);
        const realStart = mcp.start;
        const realStop = mcp.stop;
        try {
            mcp.start = async () => ({ started: true });
            mcp.stop = () => new Promise(() => { /* a layer that never answers */ });
            await pipeline.initLayers({ config: { getFlag: () => null, get: () => undefined } });
            const started = Date.now();
            const race = await Promise.race([
                pipeline.runtimeStop({ deadlineMs: 300 }).then((r) => ({ settled: true, r })),
                new Promise((resolve) => setTimeout(() => resolve({ settled: false }), 3000))
            ]);
            const status = pipeline.runtimeStatus().status;
            report('S7 a stop whose layer never answers still settles, and names the layer',
                race.settled === true && race.r && race.r.mcp === 'timeout' && status === 'stopped',
                'settled=' + race.settled + ' result=' + JSON.stringify(race.r) +
                ' status=' + status + ' in ' + (Date.now() - started) + 'ms');
        } finally {
            mcp.start = realStart;
            mcp.stop = realStop;
        }
    }

    // ---------------------------------------------------------------- S8 ---
    // pre-fix: runStack rejected 'persist refused' and the collected results were
    // discarded.
    {
        const brain = require(BRAIN_PATH);
        const realGetStack = brain.getStack;
        const realPush = brain.pushBrain;
        const realRemove = brain.removeBrain;
        try {
            brain.getStack = () => ['pipeline-pin-brain'];
            brain.pushBrain = () => {};
            brain.removeBrain = () => { throw new Error('persist refused'); };
            let out = null;
            let threw = null;
            try {
                out = await pipeline.runStack({ operation: 'stack_probe_operation' }, async () => 'done');
            } catch (e) { threw = e; }
            report('S8 a stack pointer that could not be popped does not discard the results',
                !threw && Array.isArray(out) && out.length === 1 && out[0].brain === 'pipeline-pin-brain',
                'threw=' + (threw && threw.message) + ' out=' + JSON.stringify(out));
        } finally {
            brain.getStack = realGetStack;
            brain.pushBrain = realPush;
            brain.removeBrain = realRemove;
        }
    }

    // ---------------------------------------------------------------- S9 ---
    // pre-fix: the bus saw 'pipeline:start' and no settle at all (seen = []).
    {
        const seen = [];
        const listener = (data) => seen.push(data && data.code);
        event.on('pipeline:error', listener);
        try {
            let code = null;
            try {
                await pipeline.run({ operation: 'x' }, async () => 'never', { mode: 'public' });
            } catch (e) { code = e.code; }
            report('S9 a refused run says how it ended (pipeline:error names the code)',
                code === 'VAF_INPUT_INVALID' && seen.length === 1 && seen[0] === 'VAF_INPUT_INVALID',
                'rejected code=' + code + ' bus saw=' + JSON.stringify(seen));
        } finally {
            event.off('pipeline:error', listener);
        }
    }

    // ---------------------------------------------------------------- C1 ---
    // Control: holds on BOTH trees. A successful run returns the operation's
    // value, and a successful chain leaves no slot behind.
    {
        const restoreGate = allowCapability();
        const realWrite = rls.checkWrite;
        const realRead = rls.checkRead;
        const base = qos.getActiveCount();
        try {
            rls.checkWrite = async () => true;
            rls.checkRead = async () => true;
            const value = await pipeline.run(
                { name: 'pipeline.control', operation: 'control_read', value: 'a note body' },
                async () => ({ ok: true }),
                { mode: 'public' }
            );
            const { cleanup } = await pipeline.runChain('control_read', { type: 'read', category: 'note', key: 'k' });
            cleanup();
            report('C1 a successful run still returns its value and leaves no slot (control)',
                value && value.ok === true && qos.getActiveCount() === base,
                'value=' + JSON.stringify(value) + ' active=' + qos.getActiveCount() + ' base=' + base);
        } finally {
            rls.checkWrite = realWrite;
            rls.checkRead = realRead;
            restoreGate();
        }
    }

    console.log(`\n=== pipeline settlement truth: ${results.passed} passed, ${results.failed} failed ===`);
    process.exit(results.failed ? 1 : 0);
})().catch((e) => {
    console.error('suite crashed: ' + ((e && e.stack) || e));
    process.exit(1);
});
