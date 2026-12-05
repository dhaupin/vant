#!/usr/bin/env node
/**
 * Audit round 31 pins - a path resolver must not require READ PERMISSION.
 *
 * `brain.getPublicPath()` probes existence through `_bfsHas` -> FileStorage.has,
 * and `lib/onboard.js` calls it at MODULE LOAD. With `canRead:false` configured,
 * that probe threw STORAGE_READ_DENIED out of `require('./lib/onboard')` itself:
 * no caller could catch it, and onboard's own typed gate never answered. The
 * probe now treats a refusal as "cannot prove it exists" (an absent path), while
 * content reads still fail closed.
 *
 *   R31-P1  `require('./lib/onboard')` succeeds under canRead:false and the
 *           child reaches its own code (pre-fix: uncaught STORAGE_READ_DENIED)
 *   R31-P2  getBrainFiles() then refuses TYPED (CAPABILITY_NOT_ALLOWED), which
 *           is the pin tests/audit-round10 R10-13 expects
 *   R31-P3  getPublicPath() answers a non-empty path under the deny
 *   R31-P4  CONTROL: on an untouched sandbox the same child loads, resolves a
 *           path and reads files normally
 */

'use strict';

const assert = require('assert');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const CHILD_TIMEOUT_MS = 60000;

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

function runChild(deny) {
    const script = `
        const ROOT = ${JSON.stringify(ROOT)};
        if (${deny ? 'true' : 'false'}) {
            const sb = require(ROOT + '/lib/sandbox');
            sb.defaultSandbox.setCapabilities({ canRead: false });
        }
        let onboard = null;
        let loadErr = null;
        try { onboard = require(ROOT + '/lib/onboard'); }
        catch (e) { loadErr = (e && e.code) || (e && e.message) || 'unknown'; }
        if (loadErr) {
            console.log(JSON.stringify({ phase: 'require-failed', loadErr }));
            process.exit(0);
        }
        const brain = require(ROOT + '/lib/brain');
        let publicPath = null;
        let pathErr = null;
        try { publicPath = brain.getPublicPath(); }
        catch (e) { pathErr = (e && e.code) || (e && e.message) || 'unknown'; }
        (async () => {
            let code = null;
            let files = null;
            try {
                const out = await onboard.getBrainFiles();
                files = Array.isArray(out) ? out.length : null;
            } catch (e) { code = (e && e.code) || (e && e.message) || 'unknown'; }
            console.log(JSON.stringify({ phase: 'done', publicPath, pathErr, code, files }));
        })();
    `;
    const r = spawnSync(process.execPath, ['-e', script], {
        cwd: ROOT,
        encoding: 'utf8',
        timeout: CHILD_TIMEOUT_MS,
        killSignal: 'SIGKILL',
        env: Object.assign({}, process.env, { VANT_BRAIN: '' })
    });
    const line = String(r.stdout || '').trim().split('\n').filter(Boolean).pop() || '';
    let out = null;
    try { out = JSON.parse(line); } catch (e) { out = null; }
    return { status: r.status, signal: r.signal, out, stdout: r.stdout, stderr: r.stderr };
}

const denied = runChild(true);
const stock = runChild(false);

check('R31-P1 a read-deny does not crash the require of lib/onboard', () => {
    assert.strictEqual(denied.signal, null,
        'the child was killed by ' + denied.signal + ': ' +
        String(denied.stderr || '').split('\n').slice(0, 3).join(' | '));
    assert.strictEqual(denied.status, 0,
        'the child exited ' + denied.status + ': ' +
        String(denied.stderr || '').split('\n').slice(0, 3).join(' | '));
    assert.ok(denied.out, 'the child printed no verdict: ' + JSON.stringify(String(denied.stdout).slice(0, 300)));
    assert.notStrictEqual(denied.out.phase, 'require-failed',
        'requiring lib/onboard still threw: ' + denied.out && denied.out.loadErr);
});

check('R31-P2 onboard.getBrainFiles then refuses TYPED under the deny', () => {
    assert.ok(denied.out && denied.out.phase === 'done',
        'the child never reached the call: ' + JSON.stringify(denied.out));
    assert.strictEqual(denied.out.code, 'CAPABILITY_NOT_ALLOWED',
        'getBrainFiles answered ' + JSON.stringify(denied.out.code) +
        ', expected the module gate\'s CAPABILITY_NOT_ALLOWED');
});

check('R31-P3 getPublicPath answers a path under the deny', () => {
    assert.ok(denied.out && typeof denied.out.publicPath === 'string' && denied.out.publicPath.length > 0,
        'getPublicPath answered ' + JSON.stringify(denied.out && denied.out.publicPath) +
        ' (err=' + JSON.stringify(denied.out && denied.out.pathErr) + ')');
});

check('R31-P4 CONTROL: the untouched sandbox loads, resolves and reads', () => {
    assert.strictEqual(stock.signal, null, 'the control child was killed by ' + stock.signal);
    assert.strictEqual(stock.status, 0, 'the control child exited ' + stock.status);
    assert.ok(stock.out && stock.out.phase === 'done', 'control verdict: ' + JSON.stringify(stock.out));
    assert.strictEqual(stock.out.code, null,
        'the control was refused: ' + JSON.stringify(stock.out.code));
    assert.ok(Number.isInteger(stock.out.files) && stock.out.files >= 0,
        'the control read no files: ' + JSON.stringify(stock.out));
    assert.ok(typeof stock.out.publicPath === 'string' && stock.out.publicPath.length > 0,
        'the control resolved no public path');
});

console.log('\n' + passed + ' passed, ' + failed + ' failed');
if (failed) {
    console.log('\nFailures:');
    for (const f of failures) console.log('  - ' + f);
}
process.exit(failed ? 1 : 0);
