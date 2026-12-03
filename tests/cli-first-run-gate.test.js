#!/usr/bin/env node
/**
 * Round 11 — the gate that refused the first run.
 *
 * Twelve bin CLIs carried an inline copy of the capability probe:
 *
 *   if (sandbox && !sandbox.canWrite()) throw new Error("Write required");
 *
 * `DEFAULT_CAPABILITIES.canWrite` is **false**, so on a default install every
 * one of them threw an UNCAUGHT error before doing anything:
 *
 *   $ vant audit --out report.md
 *   Error: Write required
 *       at _checkWrite (/…/bin/audit.js:31:99)
 *
 * `lib/gate.js` (and `bin/succession.js`, `bin/snapshot.js`) already encode
 * the right policy: an UNTOUCHED default sandbox is allow-with-warning, and
 * an explicitly configured one is enforced. The CLIs now route through
 * `gate.requireCapability`, so a fresh install works and a locked-down host
 * still refuses.
 *
 * Run: node tests/cli-first-run-gate.test.js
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

const OUT = 'audit-first-run-pin.md';
const run = (args, extraEnv = {}) => spawnSync(process.execPath, [path.join(ROOT, 'bin', 'audit.js'), ...args], {
    cwd: ROOT, encoding: 'utf8', timeout: 60000,
    env: { ...process.env, VANT_BRAIN: '', VANT_GATE_QUIET: '1', ...extraEnv }
});

console.log('\n🔓 THE FIRST RUN IS NOT A LOCKDOWN\n');

test('a fresh install can write (no more uncaught "Write required")', () => {
    const r = run(['--out', OUT]);
    const wrote = fs.existsSync(path.join(ROOT, OUT));
    try { fs.rmSync(path.join(ROOT, OUT), { force: true }); } catch (_e) { /* pin residue */ }
    if (r.status !== 0) return bad(`exit ${r.status}: ${(r.stderr || '').split('\n').slice(0, 3).join(' | ')}`);
    if (!wrote) return bad('the CLI reported success but wrote nothing');
    return ok();
});

test('an explicitly locked-down sandbox still refuses (and writes nothing)', () => {
    const preload = path.join(ROOT, 'tests', '.lock-sandbox-pin.cjs');
    fs.writeFileSync(preload,
        "const sb = require(" + JSON.stringify(path.join(ROOT, 'lib', 'sandbox')) + ");\n" +
        "if (sb.defaultSandbox && sb.defaultSandbox.setCapabilities) {\n" +
        "    sb.defaultSandbox.setCapabilities({ canRead: true, canWrite: false });\n" +
        "}\n");
    let r;
    try {
        r = spawnSync(process.execPath, ['-r', preload, path.join(ROOT, 'bin', 'audit.js'), '--out', OUT], {
            cwd: ROOT, encoding: 'utf8', timeout: 60000,
            env: { ...process.env, VANT_BRAIN: '', VANT_GATE_QUIET: '1' }
        });
    } finally {
        try { fs.rmSync(preload, { force: true }); } catch (_e) { /* pin residue */ }
    }
    const wrote = fs.existsSync(path.join(ROOT, OUT));
    try { fs.rmSync(path.join(ROOT, OUT), { force: true }); } catch (_e) { /* pin residue */ }
    if (r.status === 0) return bad('a locked sandbox was allowed to write');
    if (wrote) return bad('a locked sandbox still produced the file');
    const text = (r.stdout || '') + (r.stderr || '');
    return /not allowed|CAPABILITY/i.test(text) ? ok() : bad('refusal was not typed: ' + text.split('\n')[0]);
});

test('no bin CLI still probes the STATIC verdict (structural)', () => {
    const dir = path.join(ROOT, 'bin');
    const offenders = fs.readdirSync(dir).filter((f) => f.endsWith('.js')).filter((f) => {
        const src = fs.readFileSync(path.join(dir, f), 'utf8');
        return /!sandbox\.canWrite\(\)|!sandbox\.canRead\(\)/.test(src);
    });
    // succession.js and init.js implement the same policy inline with an
    // explicit `_explicitlyConfigured` guard, so they are not naive probes.
    const allowed = new Set(['succession.js', 'init.js']);
    const bad_ones = offenders.filter((f) => !allowed.has(f));
    return bad_ones.length ? bad('static-verdict probes remain: ' + bad_ones.join(', ')) : ok();
});

console.log('\n--- RESULTS ---');
console.log(`  Passed:  ${results.passed}`);
console.log(`  Failed:  ${results.failed}`);
console.log(`  Total:   ${results.passed + results.failed}\n`);
process.exit(results.failed > 0 ? 1 : 0);
