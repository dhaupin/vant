#!/usr/bin/env node
/**
 * Restore-consumer pins (round 42)
 *
 * Round 41 taught lib/transform.js's restore() to answer a verdict
 * (complete|partial|failed|empty), `refused:[{brain,path,error}]` and
 * `brainFiles:{declared,landed,refused}` — because it used to answer
 * `restored:true` while every write was denied and no file landed.
 *
 * The CONSUMERS still trusted the old labels, so the fix was invisible where a
 * user sees it:
 *   - lib/boot.js's restoreFromHorcrux returned the literal `success: true`;
 *   - its _tryHorcruxRestore returned `restored: true` overwritten by
 *     result.restored — an EMPTY array is truthy, so a stone that landed
 *     nothing still set _bootState.horcruxRestored;
 *   - bin/boot.js printed every label and returned `success: true`;
 *   - bin/horcrux.js printed the labels only, and exited 0.
 *
 *   R42-1  a PARTIAL restore is not `success` from lib/boot and names the
 *          refused file (pre-fix success:true)              DISCRIMINATING
 *   R42-2  CONTROL: a complete restore still succeeds
 *   R42-3  `vant horcrux restore` over a partial restore exits 1, names the
 *          refused file, and never prints a completion line (pre-fix exit 0)
 *                                                             DISCRIMINATING
 *   R42-4  CONTROL: a complete restore exits 0 and says so
 *   R42-5  `bin/boot.js --image` over a partial restore exits 1 and says
 *          PARTIAL (pre-fix exit 0 + "Ghost in the Machine: ✓")
 *                                                             DISCRIMINATING
 *   R42-6  CONTROL: a complete boot still exits 0
 *   R42-7  CONTROL: round-40's boot truth holds — a process that never booted
 *          reports not-started layers, not fabricated `enabled:true`
 *
 * The CLIs run with a `-r` preload that replaces transform's fromHorcrux and
 * restore on the loaded module object, so no stone is decoded and no file is
 * written. Run: node tests/audit-round42-restoreconsumers.test.js
 */

'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'r42-consumers-'));
const STONE = path.join(TMP, 'stone.svg');
fs.writeFileSync(STONE, '<svg xmlns="http://www.w3.org/2000/svg"></svg>');

const PARTIAL = {
    restored: ['mode'],
    errors: [{ brainStorage: 'Write permission required' }],
    refused: [{ brain: 'vant', path: 'identity.md', error: 'Write permission required' }],
    brainFiles: { declared: 1, landed: 0, refused: 1 },
    verdict: 'partial',
    complete: false,
    partial: true
};
const COMPLETE = {
    restored: ['mode', 'state', 'currentBrain', 'brainStorage'],
    errors: [],
    refused: [],
    brainFiles: { declared: 2, landed: 2, refused: 0 },
    verdict: 'complete',
    complete: true,
    partial: false
};

const results = { passed: 0, failed: 0 };
const suite = [];
function define(name, fn) { suite.push({ name, fn }); }

// One preload: replace the two transform entry points the CLIs call. The
// verdict itself comes through the environment so a child is reproducible.
const PRELOAD = path.join(TMP, 'r42-preload.js');
fs.writeFileSync(PRELOAD, `
'use strict';
const t = require(process.env.R42_TRANSFORM);
t.fromHorcrux = async () => ({
    timestamp: 1700000000000,
    version: 'test',
    mode: { mode: 'test', stack: ['vant'] }
});
t.restore = async () => JSON.parse(process.env.R42_VERDICT);
`);

function runCli(binName, args, verdictObj) {
    return spawnSync(process.execPath, ['-r', PRELOAD, path.join(ROOT, 'bin', binName), ...args], {
        cwd: TMP,
        env: {
            ...process.env,
            R42_TRANSFORM: path.join(ROOT, 'lib', 'transform.js'),
            R42_VERDICT: JSON.stringify(verdictObj),
            VANT_BRAIN: ''
        },
        encoding: 'utf8',
        timeout: 60000
    });
}

// --- lib/boot.js: the in-process consumer -------------------------------
define('R42-1 lib/boot partial restore is not success and names the refused file', async () => {
    const transform = require('../lib/transform');
    const origFrom = transform.fromHorcrux;
    const origRestore = transform.restore;
    transform.fromHorcrux = async () => ({ timestamp: 1700000000000, version: 'test' });
    transform.restore = async () => JSON.parse(JSON.stringify(PARTIAL));
    try {
        const boot = require('../lib/boot');
        const r = await boot.restoreFromHorcrux('/tmp/does-not-matter.svg', {});
        assert.strictEqual(r.success, false, `success was ${r.success} (pre-fix: true)`);
        assert.strictEqual(r.verdict, 'partial');
        assert.strictEqual(r.complete, false);
        assert.strictEqual(r.partial, true);
        assert.deepStrictEqual(r.refused.map((x) => x.path), ['identity.md']);
        assert.strictEqual(r.brainFiles.refused, 1);
        return true;
    } finally {
        transform.fromHorcrux = origFrom;
        transform.restore = origRestore;
    }
});

define('R42-2 CONTROL: lib/boot complete restore still succeeds', async () => {
    const transform = require('../lib/transform');
    const origFrom = transform.fromHorcrux;
    const origRestore = transform.restore;
    transform.fromHorcrux = async () => ({ timestamp: 1700000000000, version: 'test' });
    transform.restore = async () => JSON.parse(JSON.stringify(COMPLETE));
    try {
        const boot = require('../lib/boot');
        const r = await boot.restoreFromHorcrux('/tmp/does-not-matter.svg', {});
        assert.strictEqual(r.success, true);
        assert.strictEqual(r.verdict, 'complete');
        assert.deepStrictEqual(r.refused, []);
        assert.strictEqual(r.restored.length, 4);
        return true;
    } finally {
        transform.fromHorcrux = origFrom;
        transform.restore = origRestore;
    }
});

// --- bin/horcrux.js restore: a verdict surface --------------------------
define('R42-3 horcrux restore over a partial exits 1 and names the refused file', () => {
    const r = runCli('horcrux.js', ['restore', STONE], PARTIAL);
    const out = `${r.stdout}\n${r.stderr}`;
    assert.strictEqual(r.status, 1, `exit ${r.status} (pre-fix: 0)\n${out}`);
    assert.match(out, /identity\.md/, out);
    assert.match(out, /PARTIAL/, out);
    assert.ok(!/Restore complete/.test(out), 'a partial restore printed the completion line');
    assert.ok(!/✅/.test(out), 'a partial restore printed a check mark');
    return true;
});

define('R42-4 CONTROL: horcrux restore complete exits 0 and says so', () => {
    const r = runCli('horcrux.js', ['restore', STONE], COMPLETE);
    const out = `${r.stdout}\n${r.stderr}`;
    assert.strictEqual(r.status, 0, `exit ${r.status}\n${out}`);
    assert.match(out, /Restore complete/, out);
    return true;
});

// --- bin/boot.js: the image-boot surface --------------------------------
define('R42-5 bin/boot over a partial exits 1 and says PARTIAL', () => {
    const r = runCli('boot.js', [`--image=${STONE}`], PARTIAL);
    const out = `${r.stdout}\n${r.stderr}`;
    assert.strictEqual(r.status, 1, `exit ${r.status} (pre-fix: 0)\n${out}`);
    assert.match(out, /Refused 1 brain file/, out);
    assert.match(out, /verdict: PARTIAL/i, out);
    assert.ok(!/Restore complete/.test(out), out);
    return true;
});

define('R42-6 CONTROL: bin/boot complete still exits 0', () => {
    const r = runCli('boot.js', [`--image=${STONE}`], COMPLETE);
    const out = `${r.stdout}\n${r.stderr}`;
    assert.strictEqual(r.status, 0, `exit ${r.status}\n${out}`);
    assert.match(out, /Restored systems:/, out);
    return true;
});

// --- CONTROL: round-40 boot truth still holds ---------------------------
define('R42-7 CONTROL: a process that never booted reports not-started layers', () => {
    const boot = require('../lib/boot');
    assert.strictEqual(boot.isInitialized(), false, 'this pin must run before any boot');
    const status = boot.getLayerStatus();
    for (const name of ['islands', 'lock', 'audit', 'sandbox', 'sudo']) {
        assert.ok(status[name], `missing row ${name}`);
        assert.strictEqual(status[name].enabled, false, `${name} fabricated enabled:true`);
        assert.strictEqual(status[name].status, 'not-started', `${name} claimed ${status[name].status}`);
        if (Object.prototype.hasOwnProperty.call(status[name], 'state')) {
            assert.strictEqual(status[name].state, null, `${name} reported a live state without booting`);
        }
    }
    return true;
});

(async () => {
    for (const { name, fn } of suite) {
        try {
            await fn();
            results.passed++;
            console.log(`  ✓ ${name}`);
        } catch (e) {
            results.failed++;
            console.log(`  ✗ ${name}: ${e.message}`);
        }
    }
    console.log('\n--- RESULTS ---');
    console.log(`  Passed:  ${results.passed}`);
    console.log(`  Failed:  ${results.failed}`);
    console.log(`  Total:   ${results.passed + results.failed}`);
    try { fs.rmSync(TMP, { recursive: true, force: true }); } catch (e) { /* ignore */ }
    process.exit(results.failed > 0 ? 1 : 0);
})();
