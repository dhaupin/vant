#!/usr/bin/env node
/**
 * Round 10 — an unknown subcommand is a USAGE error, not a success.
 *
 * Seven dispatchers printed their help and fell out of the switch, so
 * `vant <cmd> typo` exited **0**. `bin/era.js` and `bin/export.js` already
 * answered `process.exit(2)` for usage (the documented convention: 0 ok,
 * 1 typed lib error, 2 usage) — the rest had drifted, which makes a
 * scripted `vant config typo && deploy` proceed on a command that never ran.
 *
 * The pins drive the REAL CLI as a child process, so the exit code is the
 * subject, not an internal boolean.
 *
 * Run: node tests/cli-unknown-subcommand.test.js
 */

const { spawnSync } = require('child_process');
const path = require('path');
const ROOT = path.resolve(__dirname, '..');
const BIN = path.join(ROOT, 'bin', 'vant.js');
const results = { passed: 0, failed: 0 };

function test(name, fn) {
    try {
        const r = fn();
        if (r === true || (r && r.success)) { results.passed++; console.log(`  ✓ ${name}`); }
        else { results.failed++; console.log(`  ✗ ${name}: ${(r && r.error) || 'assertion failed'}`); }
    } catch (e) { results.failed++; console.log(`  ✗ ${name}: ${e.message}`); }
}
const run = (...args) => spawnSync(process.execPath, [BIN, ...args], {
    cwd: ROOT, encoding: 'utf8', timeout: 60000,
    env: { ...process.env, VANT_BRAIN: '', VANT_GATE_QUIET: '1' }
});

console.log('\n🚪 AN UNKNOWN SUBCOMMAND IS A USAGE ERROR\n');

for (const cmd of ['config', 'islands', 'teams', 'stego', 'backup', 'prune', 'traveler']) {
    test(`vant ${cmd} <unknown> exits 2`, () => {
        const r = run(cmd, 'zzz-not-a-subcommand');
        return r.status === 2 ? { success: true } : { success: false, error: `exit ${r.status} (want 2)` };
    });
}

test('`vant islands --status` is REAL (it used to print help and exit 0)', () => {
    const r = run('islands', '--status');
    if (r.status !== 0) return { success: false, error: `exit ${r.status}` };
    return /Islands: \d+ available/.test(r.stdout) ? { success: true } : { success: false, error: 'no status line: ' + r.stdout.slice(0, 80) };
});

test('`vant snapshot <positional>` refuses instead of taking a snapshot', () => {
    const r = run('snapshot', 'zzz-not-an-option');
    if (r.status !== 2) return { success: false, error: `exit ${r.status} (want 2)` };
    return /Unknown argument/.test(r.stderr) ? { success: true } : { success: false, error: 'no refusal message' };
});

test('control: `vant snapshot --help` still exits 0', () => {
    const r = run('snapshot', '--help');
    return r.status === 0 ? { success: true } : { success: false, error: `exit ${r.status}` };
});

test('control: bare `vant config` (help) still exits 0', () => {
    const r = run('config');
    return r.status === 0 ? { success: true } : { success: false, error: `exit ${r.status}` };
});

test('control: a real subcommand still exits 0', () => {
    const r = run('config', 'list');
    return r.status === 0 ? { success: true } : { success: false, error: `exit ${r.status}: ${r.stderr.slice(0, 120)}` };
});

test('control: `brain <unknown>` already refused (the pattern we copied)', () => {
    const r = run('brain', 'zzz-not-a-subcommand');
    return r.status !== 0 ? { success: true } : { success: false, error: 'brain exited 0' };
});

console.log('\n--- RESULTS ---');
console.log(`  Passed:  ${results.passed}`);
console.log(`  Failed:  ${results.failed}`);
console.log(`  Total:   ${results.passed + results.failed}\n`);
process.exit(results.failed > 0 ? 1 : 0);
