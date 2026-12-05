#!/usr/bin/env node
/**
 * DELETED-CWD TRUTH (lib/primitives.js, lib/lock.js; 2026-12-05)
 *
 * CI's `crashtest (2)` and `crashtest (4)` jobs were CANCELLED at the 15-minute
 * job cap on two runs in a row while every other job passed. It was not a slow
 * shard: the run root chdirs into its sandbox and removes that sandbox in a
 * `finally`, and afterwards the webhook replay ledger's exit hook flushed a
 * RELATIVE path - `mkdirSync('models/private/vant/orgchart', { recursive: true })`.
 * Measured here before the fix: that call returned nothing, ever, at 100% CPU,
 * with no error and no exit (killed at the test's deadline).
 *
 * The engine fact, measured on Node 24:
 *
 *   - `fs.mkdirSync(rel, { recursive: true })` with a REMOVED working directory
 *     retries the walk-up forever (the cwd probe answers ENOENT on every pass).
 *   - `fs.mkdirSync(abs, { recursive: true })` with a removed working directory
 *     answers ENOENT at once - an absolute path never consults the cwd.
 *   - `path.resolve(rel)` throws ENOENT at once, which is the seam this fix
 *     uses: resolve first, so the spin becomes the named refusal below.
 *
 *   D1  atomicWriteFile('models/...') in a deleted cwd spun instead of
 *       refusing; it now throws `working directory unavailable` immediately.
 *   D2  (control) an ABSOLUTE path still writes with the cwd gone - the fix
 *       refuses only what cannot be placed.
 *   D3  lock.acquire('rel/sub/lock.json') spun the same way (a ONE-segment
 *       relative path does not walk up, so it already answered honestly - the
 *       two-segment shape is the one that hung); it now answers
 *       {ok:false, reason:'unavailable'} immediately.
 *   D4  (control) a relative write in a LIVE cwd still lands, atomically.
 *
 * D1 and D3 fail on the reverted lib/primitives.js and lib/lock.js (the child is
 * killed at the deadline and prints nothing); D2 and D4 hold on both trees.
 */

'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const PRIMITIVES = path.join(ROOT, 'lib', 'primitives.js');
const LOCK = path.join(ROOT, 'lib', 'lock.js');

const DEADLINE_MS = 5000;

const results = { passed: 0, failed: 0 };
function report(name, ok, err) {
    if (ok) {
        results.passed++;
        console.log('  ✓ ' + name);
    } else {
        results.failed++;
        console.log('  ✗ ' + name + ': ' + (err === undefined ? 'assertion failed' : err));
    }
}
async function test(name, fn) {
    try {
        const r = await fn();
        if (r === true) return report(name, true);
        report(name, false, typeof r === 'string' ? r : JSON.stringify(r));
    } catch (e) {
        report(name, false, 'threw: ' + (e && e.message));
    }
}

/**
 * Run `body` in a child whose working directory was created and then removed -
 * the exact state the run root leaves behind. The child gets a hard deadline
 * and SIGKILL: the subject of D1/D3 is a call that never returns, so a polite
 * timeout would leave a spinning child unreaped.
 */
function inDeletedCwd(body) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vant-dcwd-'));
    const script = [
        "'use strict';",
        "const fs = require('fs');",
        "const os = require('os');",
        "const path = require('path');",
        `process.chdir(${JSON.stringify(dir)});`,
        `fs.rmdirSync(${JSON.stringify(dir)});`,
        "const emit = (o) => process.stdout.write('RESULT<<' + JSON.stringify(o) + '>>END');",
        "const started = Date.now();",
        body,
        "process.stdout.write('ELAPSED<<' + (Date.now() - started) + '>>END');",
    ].join('\n');
    const t0 = Date.now();
    const r = spawnSync(process.execPath, ['-e', script], {
        cwd: ROOT,
        encoding: 'utf8',
        timeout: DEADLINE_MS,
        killSignal: 'SIGKILL',
        env: { ...process.env, VANT_BRAIN: '' },
    });
    const out = String(r.stdout || '') + String(r.stderr || '');
    const m = /RESULT<<([\s\S]*?)>>END/.exec(out);
    let parsed = null;
    if (m) { try { parsed = JSON.parse(m[1]); } catch (e) { parsed = null; } }
    const e = /ELAPSED<<(\d+)>>END/.exec(out);
    return {
        killed: r.signal === 'SIGKILL' || (r.error && r.error.code === 'ETIMEDOUT'),
        status: r.status,
        signal: r.signal,
        result: parsed,
        elapsedMs: e ? Number(e[1]) : null,
        wallMs: Date.now() - t0,
        out: out.slice(0, 400),
    };
}

console.log('\n🗂️  DELETED-CWD TRUTH (lib/primitives.js, lib/lock.js)\n');

(async () => {
    // ------------------------------------------------------------------ D1 ---
    // A relative atomic write in a removed cwd: spin -> named refusal.
    await test('D1 atomicWriteFile refuses a relative path when the cwd is gone', async () => {
        const r = inDeletedCwd([
            `const { atomicWriteFile } = require(${JSON.stringify(PRIMITIVES)});`,
            "try {",
            "    atomicWriteFile('models/private/probe/x.json', '{}');",
            "    emit({ threw: null, wrote: fs.existsSync('models/private/probe/x.json') });",
            "} catch (e) { emit({ threw: e.message }); }",
        ].join('\n'));
        if (r.killed) return `child never returned (killed at ${DEADLINE_MS}ms, signal ${r.signal}) - the pre-fix spin: ${r.out.trim()}`;
        if (!r.result) return `child printed no result (status ${r.status}): ${r.out.trim()}`;
        if (r.result.threw === null) return `it wrote instead of refusing: ${JSON.stringify(r.result)}`;
        if (!/working directory unavailable/.test(r.result.threw)) return `refusal does not name the cause: ${r.result.threw}`;
        if (r.elapsedMs === null || r.elapsedMs > 2000) return `refused but not promptly: ${r.elapsedMs}ms`;
        return true;
    });

    // ------------------------------------------------------------------ D2 ---
    // Control: an ABSOLUTE path does not need the cwd, so it still writes.
    await test('D2 (control) an absolute write still lands with the cwd gone', async () => {
        const target = path.join(os.tmpdir(), `vant-dcwd-abs-${process.pid}.json`);
        const r = inDeletedCwd([
            `const { atomicWriteFile } = require(${JSON.stringify(PRIMITIVES)});`,
            `const target = ${JSON.stringify(target)};`,
            "try {",
            "    atomicWriteFile(target, '{\"ok\":true}');",
            "    emit({ threw: null, body: fs.readFileSync(target, 'utf8') });",
            "} catch (e) { emit({ threw: e.message }); }",
        ].join('\n'));
        try { fs.rmSync(target, { force: true }); } catch { /* absent */ }
        if (r.killed) return `child never returned (killed at ${DEADLINE_MS}ms)`;
        if (!r.result) return `child printed no result: ${r.out.trim()}`;
        if (r.result.threw) return `absolute write refused: ${r.result.threw}`;
        if (r.result.body !== '{"ok":true}') return `wrong body: ${JSON.stringify(r.result.body)}`;
        return true;
    });

    // ------------------------------------------------------------------ D3 ---
    // The lock's directory creation had the same relative-path spin.
    await test('D3 lock acquire answers unavailable when the cwd is gone', async () => {
        const r = inDeletedCwd([
            `const lock = require(${JSON.stringify(LOCK)});`,
            "let out;",
            "try { out = lock.acquire('rel/sub/lock.json', { waitMs: 0 }); } catch (e) { out = { threw: e.message }; }",
            "emit({ out });",
        ].join('\n'));
        if (r.killed) return `child never returned (killed at ${DEADLINE_MS}ms, signal ${r.signal}) - the pre-fix spin: ${r.out.trim()}`;
        if (!r.result) return `child printed no result (status ${r.status}): ${r.out.trim()}`;
        const out = r.result.out || {};
        if (out.threw) return `it threw instead of answering a refusal: ${out.threw}`;
        if (out.ok !== false) return `it did not refuse: ${JSON.stringify(out)}`;
        if (out.reason !== 'unavailable') return `refusal does not name the cause: ${JSON.stringify(out)}`;
        if (r.elapsedMs === null || r.elapsedMs > 2000) return `refused but not promptly: ${r.elapsedMs}ms`;
        return true;
    });

    // ------------------------------------------------------------------ D4 ---
    // Control: the ordinary case is untouched - relative path, live cwd.
    await test('D4 (control) a relative write in a live cwd still lands atomically', async () => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vant-dcwd-live-'));
        try {
            const { atomicWriteFile } = require(PRIMITIVES);
            atomicWriteFile(path.join(dir, 'nested', 'x.json'), '{"live":true}');
            const live = fs.readFileSync(path.join(dir, 'nested', 'x.json'), 'utf8');
            if (live !== '{"live":true}') return `wrong body: ${live}`;
            const leftovers = fs.readdirSync(path.join(dir, 'nested')).filter((f) => f.endsWith('.tmp'));
            if (leftovers.length) return `temp files left behind: ${leftovers.join(',')}`;
            return true;
        } finally {
            try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* throwaway */ }
        }
    });

    const ok = results.failed === 0;
    console.log(`\nRESULT: ${ok ? 'PASS' : 'FAIL'} (${results.passed} passed, ${results.failed} failed)\n`);
    process.exit(ok ? 0 : 1);
})();
