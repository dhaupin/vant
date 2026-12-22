#!/usr/bin/env node
/**
 * Audit round 40 pins - `vant start` must not say Ready! over a failed step.
 *
 * Measured pre-fix: a FAIL health check still printed
 *   [Start] Health: WARNINGS
 *   [Start] Ready!
 * and the process exited 0, so `vant start && deploy` proceeded on a broken
 * install. `--help` was ignored entirely and ran the full startup.
 *
 * The verdict is defined by the children's exit codes, so the pins drive the
 * real CLI with VANT_START_HEALTH_BIN / VANT_START_SYNC_BIN pointed at tiny
 * scripts (the round-40 test seam in bin/start.js). Every child is bounded.
 *
 *   R40-S1  failing health → exit 1, prints "Not ready", never "Ready!"
 *   R40-S2  healthy run → exit 0 and "Ready!"
 *   R40-S3  --sync: health OK + sync FAILED → exit 1, no "Ready!"
 *   R40-S4  --sync: both OK → exit 0 and "Ready!"
 *   R40-S5  --help exits 0 without running a step
 */

'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const START = path.join(ROOT, 'bin', 'start.js');
const TIMEOUT = 60000;

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vant-r40start-'));
process.once('exit', () => {
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (e) { /* best effort */ }
});

function child(name, code) {
    const p = path.join(tmp, name);
    fs.writeFileSync(p, 'process.exit(' + Number(code) + ');\n');
    return p;
}

const HEALTH_OK = child('health-ok.js', 0);
const HEALTH_FAIL = child('health-fail.js', 1);
const SYNC_OK = child('sync-ok.js', 0);
const SYNC_FAIL = child('sync-fail.js', 1);

function runStart(argv, env) {
    const r = spawnSync(process.execPath, [START].concat(argv), {
        cwd: tmp,
        encoding: 'utf8',
        timeout: TIMEOUT,
        killSignal: 'SIGKILL',
        env: Object.assign({}, process.env, {
            VANT_BRAIN: '',
            VANT_SEED: 'off',
            VANT_START_HEALTH_BIN: HEALTH_OK,
            VANT_START_SYNC_BIN: SYNC_OK
        }, env || {})
    });
    return {
        status: r.status,
        signal: r.signal,
        out: String(r.stdout || '') + String(r.stderr || '')
    };
}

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

check('R40-S1 failing health: exit 1, "Not ready", never "Ready!"', () => {
    const r = runStart(['--no-migrate', '--no-seed'], { VANT_START_HEALTH_BIN: HEALTH_FAIL });
    assert.strictEqual(r.signal, null, 'child killed by ' + r.signal);
    // (T1064) the verdict LINE is health's own (round 74: `[Start] Health: <verdict>`),
    // so this grades the property - a line that is not OK - rather than the
    // pre-round-74 word WARNINGS. The child prints nothing, so start falls back
    // to `FAILED (exit 1)`, which is the same verdict the old wording carried.
    assert.ok(/\[Start\] Health: (?!OK\b)\S/.test(r.out), 'health verdict not reported: ' + r.out.slice(-400));
    assert.ok(/\[Start\] Not ready:/.test(r.out), 'no degraded line: ' + r.out.slice(-400));
    assert.ok(!/\[Start\] Ready!/.test(r.out), 'printed Ready! over a failed health check: ' + r.out.slice(-400));
    assert.strictEqual(r.status, 1, 'exited ' + r.status + ', expected 1');
});

check('R40-S2 healthy run: exit 0 and "Ready!"', () => {
    const r = runStart(['--no-migrate', '--no-seed'], {});
    assert.strictEqual(r.status, 0, 'exited ' + r.status + ': ' + r.out.slice(-300));
    assert.ok(/\[Start\] Health: OK/.test(r.out), 'health OK not reported');
    assert.ok(/\[Start\] Ready!/.test(r.out), 'no Ready! on a clean run');
    assert.ok(!/\[Start\] Not ready:/.test(r.out), 'a clean run reported Not ready');
});

check('R40-S3 --sync with a failed sync: exit 1 and no "Ready!"', () => {
    const r = runStart(['--no-migrate', '--no-seed', '--sync'], { VANT_START_SYNC_BIN: SYNC_FAIL });
    assert.ok(/\[Start\] Sync: FAILED/.test(r.out), 'sync verdict not reported: ' + r.out.slice(-400));
    // (T1064) the verdict vocabulary is lowercase since round 74 (`ok|warn|fail`),
    // so `health=OK` was a stale literal; grade "health is not the failing step,
    // sync is" case-insensitively.
    assert.ok(/\[Start\] Not ready: health=(?!FAILED)\w+, sync=FAILED/i.test(r.out),
        'the degraded line does not name both steps: ' + r.out.slice(-400));
    assert.ok(!/\[Start\] Ready!/.test(r.out), 'printed Ready! after a failed sync');
    assert.strictEqual(r.status, 1, 'exited ' + r.status + ', expected 1');
});

check('R40-S4 --sync with both steps OK: exit 0 and "Ready!"', () => {
    const r = runStart(['--no-migrate', '--no-seed', '--sync'], {});
    assert.strictEqual(r.status, 0, 'exited ' + r.status + ': ' + r.out.slice(-300));
    assert.ok(/\[Start\] Sync: OK/.test(r.out), 'sync OK not reported');
    assert.ok(/\[Start\] Ready!/.test(r.out), 'no Ready! when both steps were clean');
});

check('R40-S5 --help exits 0 and runs no step', () => {
    const r = runStart(['--help'], { VANT_START_HEALTH_BIN: HEALTH_FAIL });
    assert.strictEqual(r.status, 0, '--help exited ' + r.status);
    assert.ok(/Usage: vant start/.test(r.out), 'no usage block: ' + r.out.slice(0, 300));
    assert.ok(!/Running health check/.test(r.out), '--help ran the startup: ' + r.out.slice(-300));
    assert.ok(!/\[Start\] Ready!/.test(r.out), '--help printed Ready!');
});

console.log('\n' + passed + ' passed, ' + failed + ' failed');
if (failed) {
    console.log('\nFailures:');
    for (const f of failures) console.log('  - ' + f);
}
process.exit(failed ? 1 : 0);
