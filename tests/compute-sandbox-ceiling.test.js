#!/usr/bin/env node
/**
 * Compute sandbox ceiling and audit trail (lib/connectors/node.js, vant#588)
 *
 * The issue's law: a `vm` timeout bounds wall clock only. An allocation bomb
 * still killed the process, and nothing recorded what ran or on whose
 * authority. Every execution now runs in a worker thread with
 * `resourceLimits` and a hard kill, and files one audit row
 * `{ codeHash, principal, durationMs, exit }` - never the code itself.
 *
 *   P1  behavioural - legit code runs through the worker and its console
 *                     output comes back (the shape callers rely on)
 *   P2  behavioural - the round-4 escape is still refused on the new path
 *                     (null-prototype context, codeGeneration off)
 *   P3  behavioural - the audit row carries the code HASH, the principal, the
 *                     duration and the exit - and NOT the source
 *   P4  behavioural - an allocation bomb is KILLED at the ceiling in a child
 *                     process: the child survives with exit 'ceiling' (pre-fix
 *                     the heap grew until the process died)
 *   P5  behavioural - a tight loop is stopped by the deadline
 *   P6  shape guard - the ceilings are configurable and a bad value falls back
 *
 * Run: node tests/compute-sandbox-ceiling.test.js
 */

'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
require('./scratch-brain').scratchBrain('compute-ceiling-' + Date.now().toString(36));

require(path.join(ROOT, 'lib', 'sandbox')).defaultSandbox.setCapabilities({ canRead: true, canWrite: true });
const connector = require(path.join(ROOT, 'lib', 'connectors', 'node.js'));
const audit = require(path.join(ROOT, 'lib', 'audit'));
const hash = require(path.join(ROOT, 'lib', 'hash'));

let passed = 0;
let failed = 0;
function check(name, ok, err) {
    if (ok) { passed++; console.log(`  ✓ ${name}`); }
    else { failed++; console.log(`  ✗ ${name}: ${err === undefined ? 'assertion failed' : err}`); }
}
function rows(action) {
    const ledger = audit.getLedger();
    const entries = (ledger && Array.isArray(ledger.entries)) ? ledger.entries : [];
    return entries.filter((e) => e && e.action === action);
}

async function main() {
    console.log('\n🧱 COMPUTE SANDBOX CEILING (vant#588)\n');

    // ---- P1: legit code through the worker -------------------------------
    const legitCode = 'console.log(2 + 2)';
    const legit = await connector.eval(legitCode);
    check('P1 legit code runs through the worker', legit.success === true && legit.stdout === '4', JSON.stringify(legit));
    check('P1 the result reports the exit verdict', legit.exit === 'ok', legit.exit);

    // ---- P2: the round-4 escape is still closed --------------------------
    const escape = await connector.eval(
        "this.constructor.constructor('return process')().getBuiltinModule('child_process').execSync('id').toString()"
    );
    check('P2 host-realm escape is refused on the bounded path', escape.success === false, JSON.stringify(escape).slice(0, 160));

    // ---- P3: the audit row ------------------------------------------------
    const found = rows('compute:node:exec');
    check('P3 an audit row was filed per execution', found.length >= 2, found.length);
    const wanted = hash.sha256(legitCode);
    const row = found.filter((r) => (r.data || r).codeHash === wanted).pop() || {};
    const data = row.data || row;
    check('P3 the row carries the sha256 of the source', data.codeHash === wanted, `${data.codeHash} vs ${wanted}`);
    check('P3 the row carries principal, duration and exit',
        typeof data.principal === 'string' && Number(data.durationMs) >= 0 && data.exit === 'ok',
        JSON.stringify(data).slice(0, 160));
    check('P3 the row does NOT carry the source bytes',
        !Object.prototype.hasOwnProperty.call(data, 'code') &&
        !JSON.stringify(data).includes('console.log(2 + 2)'),
        JSON.stringify(data).slice(0, 160));

    // ---- P4: an allocation bomb dies at the ceiling, in a child ---------
    const childScript = `
        const c = require(${JSON.stringify(path.join(ROOT, 'lib', 'connectors', 'node.js'))});
        (async () => {
            const r = await c.eval('const a=[];for(;;)a.push(new Array(1e5).fill(1));', { memoryMb: 16, timeout: 20000 });
            process.stdout.write(JSON.stringify({ success: r.success, exit: r.exit, killed: !!r.killed }));
        })();
    `;
    const child = spawnSync(process.execPath, ['-e', childScript], {
        cwd: ROOT,
        env: { ...process.env, VANT_SANDBOX_MEMORY_MB: '16' },
        encoding: 'utf8',
        timeout: 60000
    });
    let childOut = null;
    try { childOut = JSON.parse(String(child.stdout || '').trim().split('\n').pop()); } catch (e) { childOut = null; }
    check('P4 the child process survives the allocation bomb', child.status === 0, `status ${child.status}: ${String(child.stderr).slice(-200)}`);
    check('P4 the bomb is reported killed at the ceiling',
        childOut && childOut.success === false && childOut.exit === 'ceiling',
        JSON.stringify(childOut));

    // ---- P5: a tight loop is stopped by the deadline --------------------
    const loop = await connector.eval('while (true) {}', { timeout: 300 });
    check('P5 a tight loop is stopped', loop.success === false && (loop.exit === 'timeout' || loop.exit === 'error'), JSON.stringify(loop).slice(0, 160));

    // ---- P6: ceilings are configurable, bad values fall back ------------
    const tight = await connector.eval('console.log(1 + 1)', { memoryMb: 8, timeout: 1000 });
    const bogus = await connector._runBounded('1 + 1', { memoryMb: 'nope', timeout: -5 });
    check('P6 a tight ceiling still runs small code', tight.success === true && tight.stdout === '2', JSON.stringify(tight).slice(0, 160));
    check('P6 a bad ceiling falls back to the default',
        bogus.success === true && bogus.memoryLimitMb === 96, JSON.stringify(bogus).slice(0, 160));

    console.log(`\n=== compute sandbox ceiling (vant#588): ${passed} passed, ${failed} failed ===`);
    process.exit(failed === 0 ? 0 : 1);
}

main().catch((e) => {
    console.error('suite crashed:', e && e.stack || e);
    process.exit(1);
});
