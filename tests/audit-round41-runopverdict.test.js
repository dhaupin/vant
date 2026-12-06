#!/usr/bin/env node
/**
 * Audit round 41 pins — `vant runop`'s exit status is the verdict it prints.
 *
 * Round 40 stopped a failed gated layer from being reported as a running
 * runtime, but the CLI still printed `{started:false, status:'degraded'}` and
 * exited 0, so `vant runop start && deploy` proceeded on a runtime whose door
 * never bound. Measured before this round, with a stubbed pipeline answering
 * degraded: exit 0 and no line naming the failed layer.
 *
 *   R41-1  a degraded start exits 1 and names the failed layer + reason
 *          (pre-fix: exit 0)                              DISCRIMINATING
 *   R41-2  CONTROL: a clean start still exits 0
 *   R41-3  CONTROL: --help exits 0 with usage
 *   R41-4  an unknown subcommand exits 2
 *   R41-5  `status` over a degraded runtime exits 1 and names the layer
 *          (pre-fix: exit 0, and the runtime state was not shown)
 *   R41-6  a stop whose mcp layer timed out / failed exits 1; a clean stop 0
 *
 * The pipeline is replaced through a `-r` preload that hooks Module._load on
 * the resolved path, so the CLI's own branches are measured without binding a
 * port or starting a real runtime. `start` on an already-running runtime stays
 * 0 (the caller's intent is satisfied) and is pinned too.
 */

'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const RUNOP = path.join(ROOT, 'bin', 'runop.js');
const PIPELINE = path.join(ROOT, 'lib', 'pipeline.js');

const TMP = path.join(ROOT, 'tmp');
try { fs.mkdirSync(TMP, { recursive: true }); } catch (e) { /* ignore */ }

// One preload, written once: it answers for lib/pipeline only.
const PRELOAD = path.join(TMP, 'r41-runop-preload.js');
fs.writeFileSync(PRELOAD, `
'use strict';
const Module = require('module');
const target = process.env.R41_PIPELINE;
let answers = {};
try { answers = JSON.parse(process.env.R41_ANSWERS || '{}'); } catch (e) { answers = {}; }
const fake = {
    initLayers: async () => answers.start,
    getStatus: () => answers.status || { name: 'Pipeline', version: '0.8.6', modes: [], handlers: {} },
    getRuntimeStatus: () => answers.runtime,
    runtimeStop: async () => answers.stop
};
const original = Module._load;
Module._load = function (request, parent, isMain) {
    let resolved = null;
    try { resolved = Module._resolveFilename(request, parent, isMain); } catch (e) { resolved = null; }
    if (resolved === target) return fake;
    return original.call(this, request, parent, isMain);
};
`, 'utf8');

function runRunop(argv, answers) {
    const env = Object.assign({}, process.env, {
        R41_PIPELINE: PIPELINE,
        R41_ANSWERS: JSON.stringify(answers || {})
    });
    delete env.VANT_BRAIN;
    // -r loads the stub before bin/runop.js requires the pipeline.
    const r = spawnSync(process.execPath, ['-r', PRELOAD, RUNOP].concat(argv), {
        cwd: ROOT, env, encoding: 'utf8', timeout: 30000
    });
    return {
        code: r.status,
        signal: r.signal,
        out: String(r.stdout || '') + String(r.stderr || ''),
        stdout: String(r.stdout || ''),
        stderr: String(r.stderr || '')
    };
}

const cleanStart = {
    started: true, status: 'running', gates: {}, layers: ['sudo', 'mcp'], failedLayers: []
};
const degradedStart = {
    started: false, status: 'degraded', gates: {},
    layers: ['sudo'],
    failedLayers: [{ name: 'mcp', error: 'listen EADDRINUSE :::3457', code: 'EADDRINUSE' }]
};
const runningStatus = { name: 'Pipeline', version: '0.8.6', modes: ['default'], handlers: {} };

let passed = 0, failed = 0;
const failures = [];

function check(name, fn) {
    try {
        fn();
        passed++;
        console.log('  \u2713 ' + name);
    } catch (e) {
        failed++;
        failures.push(name + ': ' + e.message);
        console.log('  \u2717 ' + name + ' — ' + e.message);
    }
}

console.log('round 41 — runop verdict = exit status');

check('R41-1 degraded start exits 1 and names the failed layer', () => {
    const r = runRunop(['start'], { start: degradedStart, runtime: { status: 'stopped', layers: ['sudo'], failedLayers: degradedStart.failedLayers } });
    assert.strictEqual(r.signal, null, 'child died by signal ' + r.signal + ': ' + r.out);
    assert.strictEqual(r.code, 1, 'a degraded start exited ' + r.code + ' (want 1). out=' + r.out);
    assert.ok(/mcp/.test(r.out), 'the failed layer is not named: ' + r.out);
    assert.ok(/EADDRINUSE/.test(r.out), 'the reason is not named: ' + r.out);
    assert.ok(!/started: true/.test(r.out), 'the printed answer still claims a start: ' + r.out);
});

check('R41-2 CONTROL: a clean start exits 0', () => {
    const r = runRunop(['start'], { start: cleanStart, runtime: { status: 'running', layers: ['sudo', 'mcp'], failedLayers: [] } });
    assert.strictEqual(r.code, 0, 'a clean start exited ' + r.code + ': ' + r.out);
    assert.ok(/started: true/.test(r.out), 'the clean answer is not printed: ' + r.out);
});

check('R41-2b an already-running runtime is not a refusal', () => {
    const r = runRunop(['start'], { start: { error: 'Already running', agentId: 'a1' } });
    assert.strictEqual(r.code, 0, 'idempotent start exited ' + r.code + ': ' + r.out);
    assert.ok(/Already running/.test(r.out), 'the idempotent case is not named: ' + r.out);
});

check('R41-3 CONTROL: --help exits 0 and prints usage', () => {
    const r = runRunop(['--help'], {});
    assert.strictEqual(r.code, 0, '--help exited ' + r.code + ': ' + r.out);
    assert.ok(/Usage:/.test(r.out), '--help printed no usage: ' + r.out);
    assert.ok(/Exit: 0/.test(r.out), 'the exit contract is not documented: ' + r.out);
});

check('R41-4 an unknown subcommand exits 2', () => {
    const r = runRunop(['bogus'], {});
    assert.strictEqual(r.code, 2, 'usage error exited ' + r.code + ': ' + r.out);
    assert.ok(/Usage: vant runop/.test(r.out), 'usage error printed no usage: ' + r.out);
});

check('R41-5 status over a degraded runtime exits 1 and names the layer', () => {
    const degraded = runRunop(['status'], {
        status: runningStatus,
        runtime: { status: 'stopped', layers: ['sudo'], failedLayers: degradedStart.failedLayers }
    });
    assert.strictEqual(degraded.code, 1, 'degraded status exited ' + degraded.code + ': ' + degraded.out);
    assert.ok(/mcp/.test(degraded.out), 'degraded status does not name the layer: ' + degraded.out);
    assert.ok(/Degraded/.test(degraded.out), 'degraded status does not say degraded: ' + degraded.out);

    const healthy = runRunop(['status'], {
        status: runningStatus,
        runtime: { status: 'running', layers: ['sudo', 'mcp'], failedLayers: [] }
    });
    assert.strictEqual(healthy.code, 0, 'healthy status exited ' + healthy.code + ': ' + healthy.out);
    assert.ok(/Status: running/.test(healthy.out), 'healthy status does not show the runtime state: ' + healthy.out);
});

check('R41-6 a stop that lost its mcp layer exits 1; a clean stop 0', () => {
    const bad = runRunop(['stop'], { stop: { stopped: true, mcp: 'timeout' } });
    assert.strictEqual(bad.code, 1, 'a timed-out stop exited ' + bad.code + ': ' + bad.out);
    assert.ok(/mcp/.test(bad.out), 'the incomplete stop is not named: ' + bad.out);

    const badFailed = runRunop(['stop'], { stop: { stopped: true, mcp: 'failed: boom' } });
    assert.strictEqual(badFailed.code, 1, 'a failed stop exited ' + badFailed.code + ': ' + badFailed.out);

    const clean = runRunop(['stop'], { stop: { stopped: true, mcp: 'stopped' } });
    assert.strictEqual(clean.code, 0, 'a clean stop exited ' + clean.code + ': ' + clean.out);

    const already = runRunop(['stop'], { stop: { alreadyStopped: true } });
    assert.strictEqual(already.code, 0, 'already-stopped exited ' + already.code + ': ' + already.out);
});

console.log('\n' + passed + ' passed, ' + failed + ' failed');
if (failed) {
    console.log('\nFailures:');
    for (const f of failures) console.log('  - ' + f);
}
process.exit(failed ? 1 : 0);
