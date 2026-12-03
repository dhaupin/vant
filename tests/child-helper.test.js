#!/usr/bin/env node
/**
 * Child-spawn helper pins.
 *
 * The 2026-12-03 red shards reported `child exit null` for hours; the signal
 * (`SIGABRT`) was in the child's `close` handler and the hand-rolled helpers
 * printed it only sometimes. The helper now always names code + signal and
 * always bounds the child, and the crossprocess family uses it rather than
 * six copies of the same function.
 *
 * Run: node tests/child-helper.test.js
 */

'use strict';

const fs = require('fs');
const path = require('path');
const { runNode, runBin, describeFailure } = require('./_child');

const ROOT = path.resolve(__dirname, '..');
const results = { passed: 0, failed: 0 };

async function test(name, fn) {
    try {
        const r = await fn();
        if (r === true || (r && r.success)) {
            results.passed++;
            console.log(`  ✓ ${name}`);
        } else {
            results.failed++;
            console.log(`  ✗ ${name}: ${(r && r.error) || 'assertion failed'}`);
        }
    } catch (e) {
        results.failed++;
        console.log(`  ✗ ${name}: ${e.message}`);
    }
}

(async () => {
    console.log('\n👶  CHILD-SPAWN HELPER TESTS\n');

    await test('a clean child resolves its stdout', async () => {
        const out = await runNode('console.log("MARKER-OK")');
        return /MARKER-OK/.test(out) ? true : { success: false, error: 'stdout lost: ' + out };
    });

    await test('a non-zero exit rejects naming the code and echoing stderr', async () => {
        try {
            await runNode('console.error("boom-detail"); process.exit(3)');
        } catch (e) {
            if (e.code !== 3) return { success: false, error: 'code was ' + e.code };
            if (!/exit 3/.test(e.message)) return { success: false, error: 'message does not name the code: ' + e.message };
            if (!/boom-detail/.test(e.message)) return { success: false, error: 'stderr not echoed: ' + e.message };
            return true;
        }
        return { success: false, error: 'a failing child resolved' };
    });

    await test('an ABORT names the signal (the 2026-12-03 symptom)', async () => {
        try {
            await runNode('process.kill(process.pid, "SIGABRT")');
        } catch (e) {
            if (e.signal !== 'SIGABRT') return { success: false, error: 'signal was ' + e.signal };
            if (!/signal SIGABRT/.test(e.message)) return { success: false, error: 'message hides the signal: ' + e.message };
            if (!/exit null/.test(e.message)) return { success: false, error: 'message does not show the null code: ' + e.message };
            return true;
        }
        return { success: false, error: 'an aborted child resolved' };
    });

    await test('a hung child is killed at its bound, and the message says so', async () => {
        const started = Date.now();
        try {
            await runNode('setInterval(() => {}, 1000)', { timeoutMs: 400 });
        } catch (e) {
            const took = Date.now() - started;
            if (!e.timedOut) return { success: false, error: 'not marked timed out' };
            if (!/exceeded its timeout/.test(e.message)) return { success: false, error: 'message hides the timeout: ' + e.message };
            if (took > 5000) return { success: false, error: 'took ' + took + 'ms to kill' };
            return true;
        }
        return { success: false, error: 'a hung child resolved' };
    });

    await test('the environment is passed through (VANT_BRAIN reaches the child)', async () => {
        const out = await runNode('console.log(process.env.VANT_BRAIN || "unset")', { env: { ...process.env, VANT_BRAIN: 'child-helper-pin' } });
        return /child-helper-pin/.test(out) ? true : { success: false, error: 'env lost: ' + out };
    });

    await test('runBin runs a script file with argv', async () => {
        const out = await runBin(path.join(__dirname, '..', 'bin', 'vant.js'), ['--version'], { cwd: ROOT, timeoutMs: 30000 });
        return /\d+\.\d+\.\d+/.test(out) ? true : { success: false, error: 'no version: ' + out.slice(0, 80) };
    });

    await test('the crossprocess family uses the helper, not hand-rolled copies', () => {
        const family = ['habitat', 'roster', 'state-store', 'teams', 'consensus-reap', 'market'];
        const offenders = family.filter((n) => {
            const src = fs.readFileSync(path.join(__dirname, `${n}-crossprocess.test.js`), 'utf8');
            return !/require\('\.\/_child'\)/.test(src) || /new Promise\(\(resolve, reject\) => \{\s*const r = spawn\(/.test(src);
        });
        return offenders.length === 0 ? true : { success: false, error: 'hand-rolled spawn still in: ' + offenders.join(', ') };
    });

    await test('describeFailure is total (no throw on odd inputs)', () => {
        for (const args of [[1, null, false, '', ''], [1, 'SIGKILL', true, 'out', ''], [null, 'SIGABRT', false, null, null]]) {
            const msg = describeFailure('child', ...args).message;
            if (typeof msg !== 'string' || !msg) return { success: false, error: 'empty message for ' + JSON.stringify(args) };
        }
        return true;
    });

    console.log('\n--- RESULTS ---');
    console.log(`  Passed:  ${results.passed}`);
    console.log(`  Failed:  ${results.failed}`);
    console.log(`  Total:   ${results.passed + results.failed}\n`);
    process.exit(results.failed > 0 ? 1 : 0);
})();
