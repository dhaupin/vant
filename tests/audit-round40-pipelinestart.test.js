#!/usr/bin/env node
/**
 * Audit round 40 pins - a gated layer that fails to start must not be reported
 * as a running runtime.
 *
 * Measured before this round: `mcp.start({port})` throwing EADDRINUSE was
 * swallowed into a debug-only log, while `_startLayers` still answered
 * `{started:true, status:'running', layers:['mcp', …]}` — the door never
 * bound, and a supervisor could not tell. Every gated branch had the same
 * shape, and mcp/sudo/sandbox were listed BEFORE their init/start could fail.
 *
 *   R40-1  a stub `mcp.start` that throws EADDRINUSE never yields
 *          started:true / status:'running'   (pre-fix: both)
 *   R40-2  the failure is NAMED on the answer AND on the status surface, and
 *          the failed layer is not listed as started
 *   R40-3  CONTROL: a layer that starts normally still reports running and is
 *          listed
 *   R40-4  a layer whose gate is OFF is not a failure (the classification is
 *          "gated layer that failed", not "layer not enabled")
 */

'use strict';

const assert = require('assert');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const pipeline = require('../lib/pipeline');
const mcp = require('../lib/mcp');

const originalStart = mcp.start;
const originalStop = mcp.stop;

// Only the mcp gate on: every other layer is off, so this suite never loads or
// binds anything it does not mean to.
function cfgOnlyMcp() {
    return {
        getFlag: (key) => (key === 'mcp'),
        get: () => undefined
    };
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
        failures.push(name + ': ' + (e && e.message ? e.message : e));
        console.log('  \u2717 ' + name + ': ' + (e && e.message ? e.message.split('\n')[0] : e));
    } finally {
        mcp.start = originalStart;
        mcp.stop = originalStop;
        try { await pipeline.runtimeStop({ deadlineMs: 500 }); } catch (e) { /* best effort */ }
    }
}

(async () => {
    require('fs').mkdirSync(path.join(ROOT, 'tmp'), { recursive: true });

    await check('R40-1 a failed mcp.start is never started:true / running', async () => {
        mcp.start = async () => {
            const e = new Error('listen EADDRINUSE: address already in use :::3457');
            e.code = 'EADDRINUSE';
            throw e;
        };
        mcp.stop = async () => {};

        const r = await pipeline.initLayers({ config: cfgOnlyMcp() });
        assert.strictEqual(r.started, false,
            'a failed start answered started=' + JSON.stringify(r.started) +
            ' status=' + JSON.stringify(r.status));
        assert.notStrictEqual(r.status, 'running',
            'a failed start still claimed status running');
        assert.strictEqual(r.status, 'degraded',
            'the answer does not name the degraded status: ' + JSON.stringify(r.status));
    });

    await check('R40-2 the failure is named, and the failed layer is not listed', async () => {
        mcp.start = async () => {
            const e = new Error('listen EADDRINUSE: address already in use :::3457');
            e.code = 'EADDRINUSE';
            throw e;
        };
        mcp.stop = async () => {};

        const r = await pipeline.initLayers({ config: cfgOnlyMcp() });
        assert.ok(Array.isArray(r.failedLayers) && r.failedLayers.length === 1,
            'failedLayers is not a one-row list: ' + JSON.stringify(r.failedLayers));
        assert.strictEqual(r.failedLayers[0].name, 'mcp',
            'the wrong layer was named: ' + JSON.stringify(r.failedLayers));
        assert.ok(/EADDRINUSE/.test(String(r.failedLayers[0].error)),
            'the reason was not preserved: ' + JSON.stringify(r.failedLayers[0]));
        assert.strictEqual(r.failedLayers[0].code, 'EADDRINUSE',
            'the error code was dropped: ' + JSON.stringify(r.failedLayers[0]));
        assert.ok(!r.layers.includes('mcp'),
            'a layer that never bound is listed as started: ' + JSON.stringify(r.layers));

        // The status surface must agree with the answer - a supervisor reads
        // it, not the init return value.
        const st = pipeline.runtimeStatus();
        assert.notStrictEqual(st.status, 'running',
            'the status surface still says running after a failed start');
        assert.ok(Array.isArray(st.failedLayers) && st.failedLayers.length === 1 &&
            st.failedLayers[0].name === 'mcp',
            'the status surface lost the failure: ' + JSON.stringify(st.failedLayers));
    });

    await check('R40-3 CONTROL: a layer that starts normally reports running', async () => {
        mcp.start = async () => ({ port: 0 });
        mcp.stop = async () => {};

        const r = await pipeline.initLayers({ config: cfgOnlyMcp() });
        assert.strictEqual(r.started, true,
            'a healthy start answered ' + JSON.stringify(r));
        assert.strictEqual(r.status, 'running', 'status was ' + JSON.stringify(r.status));
        assert.ok(r.layers.includes('mcp'), 'the started layer is missing: ' + JSON.stringify(r.layers));
        assert.deepStrictEqual(r.failedLayers, [], 'a healthy start recorded a failure');
        assert.strictEqual(pipeline.runtimeStatus().status, 'running',
            'the status surface disagrees with the healthy answer');
    });

    await check('R40-4 a layer whose gate is OFF is not a failure', async () => {
        mcp.start = async () => { throw new Error('must not be called: the gate is off'); };
        mcp.stop = async () => {};

        const r = await pipeline.initLayers({
            config: { getFlag: () => false, get: () => undefined }
        });
        assert.strictEqual(r.started, true,
            'all-gates-off start was marked failed: ' + JSON.stringify(r));
        assert.deepStrictEqual(r.failedLayers, [],
            'a disabled gate was recorded as a failure: ' + JSON.stringify(r.failedLayers));
        assert.deepStrictEqual(r.layers, [], 'a disabled gate loaded anyway: ' + JSON.stringify(r.layers));
    });

    console.log('\n' + passed + ' passed, ' + failed + ' failed');
    if (failed) {
        console.log('\nFailures:');
        for (const f of failures) console.log('  - ' + f);
    }
    process.exit(failed ? 1 : 0);
})();
