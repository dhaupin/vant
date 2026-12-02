#!/usr/bin/env node
/**
 * prune.kernelWitnessRetire() settles the async prune it gates.
 *
 * The kernel 'retire' verb calls prune(), which is async, so the gate
 * handed back a pending promise. kernelWitnessRetire() reported
 * { ok: true, removed: <census ids> } immediately -- before anything was
 * deleted -- and when prune() rejected (no userCtx) the rejection was never
 * handled: a false "removed" claim plus an unhandledRejection.
 *
 * Run: node tests/prune-retire-settle.test.js
 */
'use strict';

const SCRATCH = require('./scratch-brain').scratchBrain('rb-prune-retire');
const fs = require('fs');
const path = require('path');
const ROOT = path.resolve(__dirname, '..');

const results = { passed: 0, failed: 0 };
const unhandled = [];
process.on('unhandledRejection', (e) => { unhandled.push(String(e && e.message || e)); });

async function test(name, fn) {
    try {
        const r = await fn();
        if (r && r.success) { results.passed++; console.log(`  ✓ ${name}`); }
        else { results.failed++; console.log(`  ✗ ${name}: ${(r && r.error) || 'assertion failed'}`); }
    } catch (e) {
        results.failed++;
        console.log(`  ✗ ${name}: ${e.message}`);
    }
}

const learnDir = path.join(ROOT, 'models', 'private', SCRATCH, 'v1', 'learnings');
fs.mkdirSync(learnDir, { recursive: true });
const fluff = path.join(learnDir, 'tiny.md');

(async () => {
    console.log('\nPRUNE RETIRE SETTLE TESTS\n');
    const prune = require(path.join(ROOT, 'lib', 'prune'));

    await test('retire without userCtx reports the refusal, not a removal', async () => {
        fs.writeFileSync(fluff, 'x');
        const r = await prune.kernelWitnessRetire({ dryRun: false });
        await new Promise((res) => setImmediate(res));
        const ok = r && r.ok === false && fs.existsSync(fluff) && unhandled.length === 0;
        return { success: ok, error: JSON.stringify(r) + ' unhandled=' + JSON.stringify(unhandled) };
    });

    await test('retire with userCtx resolves after prune actually removed the file', async () => {
        fs.writeFileSync(fluff, 'x');
        const r = await prune.kernelWitnessRetire({ dryRun: false, userCtx: { agentId: 'rb-test' } });
        const ok = r && r.ok === true && r.stats && r.stats.fluffRemoved === 1 && !fs.existsSync(fluff);
        return { success: ok, error: JSON.stringify(r) };
    });

    console.log(`\n  Passed: ${results.passed}  Failed: ${results.failed}\n`);
    process.exit(results.failed > 0 ? 1 : 0);
})();
