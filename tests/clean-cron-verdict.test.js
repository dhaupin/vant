#!/usr/bin/env node
/**
 * Round 25 (second finding) - `vant clean`'s cron door answered a question
 * nobody asked.
 *
 * `--setup-cron` and `--remove-cron` each carried their OWN name list, and the
 * lists had drifted: setup scheduled `daily-tmp-clean`, removal cancelled
 * `weekly-tmp-clean` - an id that never exists. So `vant clean --remove-cron`
 * printed `[REMOVE] weekly-tmp-clean` and `✓ Done` while the tmp job it was
 * asked to remove was still scheduled.
 *
 * Two more verdict lies sat in the same two blocks:
 *   - `cron.cancel(id)` answers a BOOLEAN (false = nothing scheduled) and does
 *     not throw for an absent id, so the `try/catch` was aimed at the wrong
 *     signal: a genuine error printed `[SKIP]` (as if already gone) and a no-op
 *     printed `[REMOVE]` (as if it worked).
 *   - a job that failed to schedule printed `[ERROR]` and then the block printed
 *     `✓ Done` and exited 0.
 *
 * Pins:
 *   1. setup and removal share ONE list (structure: no second literal name list);
 *   2. removal names the id setup creates (`daily-tmp-clean`, never `weekly-tmp-clean`);
 *   3. removal's verdict is the boolean - `[SKIP]` when nothing is scheduled,
 *      never `[REMOVE]` for a no-op;
 *   4. a schedule failure exits 1 and says how many failed (was: `✓ Done`, exit 0);
 *   5. control - a clean setup still exits 0 and names all four jobs.
 *
 * Run: node tests/clean-cron-verdict.test.js
 */

'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const ROOT = path.resolve(__dirname, '..');
require('./scratch-brain').scratchBrain('clean-cron-' + process.pid);

const results = { passed: 0, failed: 0 };

async function test(name, fn) {
    try {
        await fn();
        results.passed++;
        console.log(`  ✓ ${name}`);
    } catch (e) {
        results.failed++;
        console.log(`  ✗ ${name}: ${e.message.split('\n')[0]}`);
    }
}

function runClean(argv, script) {
    const r = script
        ? spawnSync(process.execPath, ['-e', script], { cwd: ROOT, encoding: 'utf8', timeout: 30000, input: '' })
        : spawnSync(process.execPath, [path.join(ROOT, 'bin', 'clean.js'), ...argv], {
            cwd: ROOT, encoding: 'utf8', timeout: 30000, input: '',
            env: { ...process.env, VANT_GATE_QUIET: '1' },
        });
    return { code: r.status, out: (r.stdout || '') + (r.stderr || '') };
}

const SETUP_JOBS = ['daily-prune', 'hourly-cache-clean', 'daily-log-clean', 'daily-tmp-clean'];

(async () => {
    await test('setup and removal share ONE job list', async () => {
        const raw = fs.readFileSync(path.join(ROOT, 'bin', 'clean.js'), 'utf8');
        const src = raw.replace(/^\s*\/\/.*$/gm, '');   // the history note may name the old id
        assert.strictEqual((src.match(/const CLEAN_CRON_JOBS\s*=/g) || []).length, 1,
            'expected exactly one CLEAN_CRON_JOBS declaration');
        assert.ok(!/weekly-tmp-clean/.test(src),
            'the removal list still names weekly-tmp-clean, an id nothing schedules');
        const literalLists = (src.match(/\[\s*'daily-prune'/g) || []).length;
        assert.strictEqual(literalLists, 0, 'a second literal name list survived');
    });

    await test('removal names the id setup creates', async () => {
        const r = runClean(['--remove-cron']);
        for (const job of SETUP_JOBS) {
            assert.ok(r.out.includes(job), `removal never names ${job}: ${r.out.trim()}`);
        }
        assert.ok(!/weekly-tmp-clean/.test(r.out), 'removal still names weekly-tmp-clean');
    });

    await test('removal verdict is the boolean: a no-op is [SKIP], never [REMOVE]', async () => {
        const r = runClean(['--remove-cron']);
        assert.ok(!/\[REMOVE\]/.test(r.out),
            `a fresh process has nothing scheduled, so nothing may report [REMOVE]: ${r.out.trim()}`);
        assert.strictEqual((r.out.match(/\[SKIP\]/g) || []).length, SETUP_JOBS.length,
            `expected ${SETUP_JOBS.length} [SKIP] lines: ${r.out.trim()}`);
        assert.strictEqual(r.code, 0, 'nothing to remove is not a failure');
    });

    await test('a job that fails to schedule exits 1 and says how many failed', async () => {
        const script = `
            const cron = require('./lib/cron');
            cron.schedule = () => { throw new Error('boom'); };
            process.argv = [process.execPath, 'bin/clean.js', '--setup-cron'];
            require('./bin/clean.js');
        `;
        const r = runClean(null, script);
        assert.strictEqual(r.code, 1, `exit ${r.code} after every job failed: ${r.out.trim().slice(0, 200)}`);
        assert.ok(/4 job\(s\) failed to schedule/.test(r.out), `no failure count: ${r.out.trim().slice(0, 200)}`);
        assert.ok(!/✓ Done/.test(r.out), 'a failed setup still printed ✓ Done');
    });

    await test('control: a clean setup exits 0 and names all four jobs', async () => {
        const r = runClean(['--setup-cron']);
        assert.strictEqual(r.code, 0, `exit ${r.code}: ${r.out.trim().slice(0, 200)}`);
        for (const job of SETUP_JOBS) assert.ok(r.out.includes('[ADD] ' + job), `missing [ADD] ${job}`);
        assert.ok(/✓ Done/.test(r.out), 'no success line');
    });

    console.log('\n--- RESULTS ---');
    console.log(`  Passed:  ${results.passed}`);
    console.log(`  Failed:  ${results.failed}`);
    console.log(`  Total:   ${results.passed + results.failed}\n`);
    process.exit(results.failed > 0 ? 1 : 0);
})();
