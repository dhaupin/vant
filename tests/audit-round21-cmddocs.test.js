#!/usr/bin/env node
/**
 * Audit round 21 pins - the documented command surface tells the truth.
 *
 * Run from the repo root with VANT_BRAIN unset:
 *   node tests/audit-round21-cmddocs.test.js
 *
 *   R21-D1  `vant embed <unknown>` was a "failed operation" (rc 1) where the
 *           house contract made every other bin answer a usage error (rc 2).
 *   R21-D2  `vant secret set` printed "<type>: set" for a value that died with
 *           the process (the store is `_cache`, not disk). It now refuses and
 *           names the routes that DO persist (CONTROL: keeps a later edit from
 *           quietly restoring the lie).
 *   R21-D3  two docs still sold `vant secret set` as durable; neither may do
 *           that again.
 */

'use strict';

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const BIN = path.join(ROOT, 'bin');

const SCRATCH_BRAIN = require('./scratch-brain').scratchBrain(
    'ag-r21-cmddocs-' + Date.now().toString(36)
);

let passed = 0, failed = 0;
const failures = [];

function check(name, fn) {
    try {
        fn();
        passed++;
        console.log('  \u2713 ' + name);
    } catch (e) {
        failed++;
        failures.push(name + ': ' + (e && e.message ? e.message : e));
        console.log('  \u2717 ' + name + ': ' + (e && e.message ? e.message.split('\n')[0] : e));
    }
}

function assert(cond, msg) { if (!cond) throw new Error(msg); }

/** Every child gets a deadline (tests/child-bounds.test.js). */
function run(bin, argv) {
    return spawnSync(process.execPath, [path.join(BIN, bin), ...argv], {
        cwd: ROOT,
        encoding: 'utf8',
        timeout: 30_000,
        killSignal: 'SIGKILL',
        env: Object.assign({}, process.env, {
            VANT_BRAIN: SCRATCH_BRAIN,
            VANT_GATE_QUIET: '1'
        })
    });
}

check('R21-D1 an unknown embed verb is a usage error (rc 2)', () => {
    const r = run('embed.js', ['definitely-not-an-embed-verb']);
    assert(r.status === 2, 'rc was ' + r.status + ' (want 2); out=' + String(r.stdout || '').slice(0, 120));
    assert(/unknown embed verb/i.test(String(r.stderr || '') + String(r.stdout || '')),
        'the refusal did not name the unknown verb: ' + String(r.stderr || '').slice(0, 120));
});

check('R21-D2 secret set refuses and names a durable route (CONTROL)', () => {
    const r = run('secret.js', ['set', 'github', 'ghp_r21_pin_value']);
    const out = String(r.stdout || '') + String(r.stderr || '');
    assert(r.status === 1, 'rc was ' + r.status + ' (want 1); out=' + out.slice(0, 200));
    assert(/cannot persist/i.test(out), 'no persistence refusal in the output: ' + out.slice(0, 200));
    assert(/GITHUB_TOKEN|ENV_KEY|vant config set/.test(out),
        'the refusal did not name a route that persists: ' + out.slice(0, 240));
    assert(!/^github: set$/m.test(out), 'the old false success line is back: ' + out.slice(0, 200));
});

check('R21-D3 the docs describe the real secret surface', () => {
    const cli = fs.readFileSync(path.join(ROOT, 'docs', 'reference', 'cli.md'), 'utf8');
    const sec = fs.readFileSync(path.join(ROOT, 'docs', 'security', 'index.md'), 'utf8');
    assert(/vant secret set <type> <val>[^\n]*refuses/i.test(cli),
        'cli.md still lists `secret set` without the refusal');
    assert(/per-process/i.test(cli), 'cli.md does not say the store is per-process');
    // A prose mention of the verb is fine (the page explains why it refuses);
    // an executable line presenting it as the way to set a secret is not.
    assert(!/^vant secret set/m.test(sec),
        'security/index.md still shows `vant secret set` as a runnable way to store a secret');
    assert(/export GITHUB_TOKEN/.test(sec),
        'security/index.md lost the durable-route example');
});

console.log('\n' + passed + ' passed, ' + failed + ' failed');
if (failed) {
    console.log('\nFailures:');
    for (const f of failures) console.log('  - ' + f);
}
process.exit(failed ? 1 : 0);
