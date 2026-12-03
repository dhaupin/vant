#!/usr/bin/env node
/**
 * Round 14 - the CLI where every verdict said success.
 *
 * `bin/islands-boot.js` reported every outcome as a success and never awaited
 * anything it called:
 *
 *   $ vant islands-boot --list
 *   [Islands] Error: Cannot convert undefined or null to object     (exit 0)
 *   $ vant islands-boot --create identity
 *   [Islands] Created: Island already exists: identity              (exit 0)
 *   $ vant islands-boot --delete totally-bogus
 *   [Islands] Deleted: Island not found: totally-bogus              (exit 0)
 *   $ vant islands-boot --island identity
 *   [Islands] Error: toHydrate.join is not a function               (exit 0)
 *
 * Root causes, one per shape:
 *   - getManifest()/autoHydrate()/hydrate() are ASYNC; called sync they hand
 *     back a Promise, so `.islands` and `.join` threw raw TypeErrors and every
 *     island logged "hydrated" (a pending Promise is truthy).
 *   - enable/disable/create/delete printed the ERROR text behind a success
 *     label and exited 0.
 *   - the top-level catch logged and left exit 0.
 *
 * Run: node tests/islands-boot-verdicts.test.js
 */

const { spawnSync } = require('child_process');
const path = require('path');
const ROOT = path.resolve(__dirname, '..');
const CLI = path.join(ROOT, 'bin', 'islands-boot.js');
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

const run = (...args) => {
    const r = spawnSync(process.execPath, [CLI, ...args], {
        cwd: ROOT, encoding: 'utf8', timeout: 60000, input: '',
        env: { ...process.env, VANT_GATE_QUIET: '1' }
    });
    return { status: r.status, text: (r.stdout || '') + (r.stderr || '') };
};

console.log('\n🏝️  THE CLI WHERE EVERY VERDICT SAID SUCCESS\n');

test('--list prints a real registry (getManifest is async)', () => {
    const r = run('--list');
    if (/Cannot convert undefined or null to object/.test(r.text)) return bad('raw TypeError from a Promise');
    if (r.status !== 0) return bad('exit ' + r.status);
    return /islands total/.test(r.text) ? ok() : bad('no registry total');
});

test('--create of an existing island refuses with a failure status', () => {
    const r = run('--create', 'identity');
    if (r.status === 0) return bad('exited 0 for a refusal: ' + r.text.split('\n').pop());
    return /Not created/.test(r.text) ? ok() : bad('refusal not named: ' + r.text.split('\n').pop());
});

test('--delete of a missing island refuses with a failure status', () => {
    const r = run('--delete', 'totally-bogus-island');
    if (r.status === 0) return bad('exited 0 for a refusal');
    return /Not deleted/.test(r.text) ? ok() : bad('refusal not named');
});

test('--enable of a missing island refuses with a failure status', () => {
    const r = run('--enable', 'totally-bogus-island');
    if (r.status === 0) return bad('exited 0 for a refusal');
    return /Not enabled/.test(r.text) ? ok() : bad('refusal not named');
});

test('--disable of a missing island refuses with a failure status', () => {
    const r = run('--disable', 'totally-bogus-island');
    if (r.status === 0) return bad('exited 0 for a refusal');
    return /Not disabled/.test(r.text) ? ok() : bad('refusal not named');
});

test('--island of a missing island refuses (hydrate resolves content, not files)', () => {
    const r = run('--island', 'totally-bogus-island');
    if (/is not a function/.test(r.text)) return bad('raw TypeError on the hydrate path');
    if (r.status === 0) return bad('exited 0 for a failed hydrate');
    return /Hydrate failed/.test(r.text) ? ok() : bad('refusal not named');
});

test('control: --enable of a real island succeeds', () => {
    const r = run('--enable', 'identity');
    if (r.status !== 0) return bad('exit ' + r.status + ': ' + r.text.split('\n').pop());
    return /Enabled: identity/.test(r.text) ? ok() : bad('success verdict missing');
});

test('control: the default boot path completes without a raw error', () => {
    const r = run();
    if (r.status !== 0) return bad('exit ' + r.status);
    if (/is not a function|Cannot convert/.test(r.text)) return bad('raw TypeError');
    return /Componentized Brain Ready/.test(r.text) ? ok() : bad('no ready banner');
});

console.log('\n--- RESULTS ---');
console.log(`  Passed:  ${results.passed}`);
console.log(`  Failed:  ${results.failed}`);
console.log(`  Total:   ${results.passed + results.failed}\n`);
process.exit(results.failed > 0 ? 1 : 0);
