#!/usr/bin/env node
/**
 * Round 13 - the argument the CLI dropped, and the refusal that exited 0.
 *
 * (a) `bin/watch.js` parsed `process.argv.slice(3)`. The dispatcher spawns
 *     `[script, ...argv.slice(3)]`, so a child's first USER argument is
 *     argv[2] - parsing from argv[3] dropped it:
 *
 *       $ vant watch --interval 999
 *       Watching for changes every 60 seconds...
 *
 *     `--daemon` was dropped the same way, so a daemon never wrote its pid
 *     file. `bin/summary.js` fixed exactly this in pass 93 ("--json was parsed
 *     from argv.slice(3), so a plain `vant summary --json` never entered JSON
 *     mode"); watch kept the bug. Both shapes are accepted now.
 *
 * (b) A process that ends with an UNHANDLED REJECTION exited 0 - the global
 *     handler in lib/vant.js logged `[WARN] Unhandled Rejection` and left the
 *     status alone. Measured: `vant boot` under a locked sandbox printed
 *     "ECAP: write not allowed" and exited 0. A benign peer death (EPIPE /
 *     ECONNRESET) is a network fact, not a failure, and keeps its status.
 *
 * Run: node tests/cli-arg-shapes.test.js
 */

const { spawnSync } = require('child_process');
const fs = require('fs');
const path = require('path');
const ROOT = path.resolve(__dirname, '..');
const results = { passed: 0, failed: 0 };

function test(name, fn) {
    try {
        const r = fn();
        if (r === true || (r && r.success)) { results.passed++; console.log(`  ✓ ${name}`); }
        else { results.failed++; console.log(`  ✗ ${name}: ${(r && r.error) || 'assertion failed'}`); }
    } catch (e) { results.failed++; console.log(`  ✗ ${name}: ${e.message}`); }
}
const ok = () => ({ success: true });
const bad = (m) => ({ success: false, error: m });

const banner = (argv, timeout = 8000) => {
    const r = spawnSync(process.execPath, argv, {
        cwd: ROOT, encoding: 'utf8', timeout, input: '',
        env: { ...process.env, VANT_BRAIN: '', VANT_GATE_QUIET: '1' }
    });
    const text = (r.stdout || '') + (r.stderr || '');
    const m = text.match(/Watching for changes every (\d+) seconds/);
    return { interval: m ? Number(m[1]) : null, text };
};

console.log('\n🧭 THE ARGUMENT THE CLI DROPPED\n');

test('direct invocation honours --interval (was silently dropped)', () => {
    const r = banner([path.join(ROOT, 'bin', 'watch.js'), '--interval', '999']);
    if (r.interval === null) return bad('no banner: ' + r.text.split('\n')[0]);
    return r.interval === 999 ? ok() : bad(`ran at ${r.interval}s, not 999s`);
});

test('the subcommand shape still works (control)', () => {
    const r = banner([path.join(ROOT, 'bin', 'watch.js'), 'watch', '--interval', '777']);
    return r.interval === 777 ? ok() : bad(`ran at ${r.interval}s, not 777s`);
});

test('the dispatcher shape works (`vant watch --interval N`)', () => {
    const r = banner([path.join(ROOT, 'bin', 'vant.js'), 'watch', '--interval', '555'], 15000);
    return r.interval === 555 ? ok() : bad(`ran at ${r.interval}s, not 555s`);
});

test('an unhandled rejection ends the process with a failure status', () => {
    const r = spawnSync(process.execPath, ['-e',
        "require(" + JSON.stringify(path.join(ROOT, 'lib', 'vant')) + "); Promise.reject(new Error('boom-pin'));"
    ], { cwd: ROOT, encoding: 'utf8', timeout: 30000, env: { ...process.env, VANT_BRAIN: '', VANT_GATE_QUIET: '1' } });
    if (r.status === 0) return bad('a rejected process exited 0');
    return r.status === 1 ? ok() : bad('exit ' + r.status);
});

test('a benign peer death keeps its status (control)', () => {
    const r = spawnSync(process.execPath, ['-e',
        "require(" + JSON.stringify(path.join(ROOT, 'lib', 'vant')) + "); const e = new Error('peer gone'); e.code = 'EPIPE'; Promise.reject(e);"
    ], { cwd: ROOT, encoding: 'utf8', timeout: 30000, env: { ...process.env, VANT_BRAIN: '', VANT_GATE_QUIET: '1' } });
    return r.status === 0 ? ok() : bad('an EPIPE rejection set exit ' + r.status);
});

console.log('\n--- RESULTS ---');
console.log(`  Passed:  ${results.passed}`);
console.log(`  Failed:  ${results.failed}`);
console.log(`  Total:   ${results.passed + results.failed}\n`);
process.exit(results.failed > 0 ? 1 : 0);
