#!/usr/bin/env node
/**
 * Round 12 - the gate that was never called.
 *
 * Nine bin CLIs declared a capability gate and never invoked it:
 *
 *   build-test, health, load, node, setup, stego   -> neither _checkRead nor
 *                                                    _checkWrite was called
 *   boot, watch                                    -> read was called, the
 *                                                    write gate (defined) was not
 *
 * A defined-but-uncalled gate is worse than no gate: the source reads like
 * enforcement while every path runs unguarded. The fix calls the gate where
 * the work happens (and drops the ones whose file has no such path, e.g.
 * sync, whose lib/sync gates internally).
 *
 * Pins:
 *   1. structural - no bin file defines a gate it never calls;
 *   2. behavioural - each previously-ungated CLI refuses under an explicitly
 *      locked sandbox (real child process, real exit code);
 *   3. control - a fresh sandbox still runs them (the round-11 law: the gate
 *      must not brick the first run).
 *
 * Run: node tests/cli-dead-gate.test.js
 */

const { spawnSync } = require('child_process');
const fs = require('fs');
const path = require('path');
const ROOT = path.resolve(__dirname, '..');
const BIN = path.join(ROOT, 'bin');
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

const PRELOAD = path.join(ROOT, 'tests', '.lock-all-pin.cjs');
fs.writeFileSync(PRELOAD,
    "const sb = require(" + JSON.stringify(path.join(ROOT, 'lib', 'sandbox')) + ");\n" +
    "if (sb.defaultSandbox && sb.defaultSandbox.setCapabilities) {\n" +
    "    sb.defaultSandbox.setCapabilities({ canRead: false, canWrite: false });\n" +
    "}\n");

const runCli = (file, locked, brain = '') => spawnSync(process.execPath, [...(locked ? ['-r', PRELOAD] : []), path.join(BIN, file)], {
    cwd: ROOT, encoding: 'utf8', timeout: 20000, input: '',
    env: { ...process.env, VANT_BRAIN: brain, VANT_GATE_QUIET: '1' }
});

// Every CLI whose gate was dead before round 12. boot/watch already refused
// via their (called) READ gate under a full lock, so the structural pin is
// what discriminates for them; the other six had no gate at all.
const WIRED = ['build-test.js', 'health.js', 'load.js', 'node.js', 'setup.js', 'stego.js', 'boot.js', 'watch.js'];

console.log('\n🚪 THE GATE THAT WAS NEVER CALLED\n');

test('no bin CLI defines a capability gate it never calls', () => {
    const dead = [];
    for (const f of fs.readdirSync(BIN).filter((n) => n.endsWith('.js'))) {
        const src = fs.readFileSync(path.join(BIN, f), 'utf8');
        for (const gate of ['_checkRead', '_checkWrite']) {
            const defined = new RegExp('function ' + gate + '\\s*\\(').test(src);
            if (!defined) continue;
            // A call may pass a label (`_checkWrite('carrier plate define')`) as
            // well as nothing (`_checkRead()`); the pin asks only whether the
            // gate is CALLED, so any argument list counts. Matching `()` alone
            // reported carrier.js's wired gate as dead (sweep 6).
            const called = new RegExp('(^|[^\\w.])' + gate + '\\s*\\(', 'm').test(
                src.replace(new RegExp('function ' + gate + '\\s*\\([^)]*\\)[^\\n]*', 'g'), ''));
            if (!called) dead.push(`${f}:${gate}`);
        }
    }
    return dead.length ? bad('defined but never called: ' + dead.join(', ')) : ok();
});

for (const file of WIRED) {
    test(`${file}: a locked sandbox refuses before doing the work`, () => {
        const r = runCli(file, true);
        if (r.error && r.error.code === 'ETIMEDOUT') return bad('timed out - the gate runs too late (after the interactive/blocking work)');
        if (r.status === 0) return bad('exited 0 under a locked sandbox');
        const text = (r.stdout || '') + (r.stderr || '');
        return /ECAP|not allowed|CAPABILITY/.test(text) ? ok() : bad('refusal was not typed: ' + text.split('\n')[0]);
    });
}

// The control owns its brain. `build-test` and `health` exit 1 for reasons
// that have nothing to do with the capability gate (a diverged integrity
// anchor, a brain with no public half), so grading them against the operator's
// brain graded the operator's brain, not the gate. A seeded two-sided scratch
// brain makes exit 0 a property of the gate.
const SCRATCH = require('./scratch-brain').scratchBrain('cdg-' + process.pid.toString(36));
const TEMPLATE_ID = path.join(ROOT, 'models', 'public', 'vant', 'identity.md');
for (const side of ['private', 'public']) {
    const dir = path.join(ROOT, 'models', side, SCRATCH);
    fs.mkdirSync(dir, { recursive: true });
    fs.copyFileSync(TEMPLATE_ID, path.join(dir, 'identity.md'));
}

test('control: a fresh sandbox still runs the read-only CLIs', () => {
    for (const file of ['build-test.js', 'health.js', 'load.js']) {
        const r = runCli(file, false, SCRATCH);
        if (r.status !== 0) return bad(`${file} exited ${r.status} on a fresh sandbox: ${(r.stderr || '').split('\n')[0]}`);
    }
    return ok();
});

try { fs.rmSync(PRELOAD, { force: true }); } catch (_e) { /* pin residue */ }

console.log('\n--- RESULTS ---');
console.log(`  Passed:  ${results.passed}`);
console.log(`  Failed:  ${results.failed}`);
console.log(`  Total:   ${results.passed + results.failed}\n`);
process.exit(results.failed > 0 ? 1 : 0);
