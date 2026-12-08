#!/usr/bin/env node
/**
 * Round 64 - `vant succession log` graded its own write permission.
 *
 * `bin/succession.js` `_checkWrite()` carried a private gate clone:
 *
 *   try {
 *       const sandbox = require('../lib/sandbox');
 *       if (!sandbox) return;
 *       if (ds._explicitlyConfigured !== true) return;
 *       if (!sandbox.canWrite()) throw new Error('Write capability required ...');
 *   } catch (e) {
 *       if (/capability/i.test(e.message)) throw e;
 *   }
 *
 * Three faults:
 *   1. The catch tested the MESSAGE of its own refusal, so every other failure
 *      (a sandbox module that failed to load, a partial export) was swallowed
 *      and the write proceeded - presence read as absence.
 *   2. The verdict was the STATIC `sandbox.canWrite()`, which ignores sudo task
 *      scopes and durable grants.
 *   3. The refusal was a bare `Error` with no code (round 63 made that a census
 *      failure for every other bin).
 *
 * The gate now owns the policy: an untouched default stub allows (first-run
 * posture), an explicitly locked-down host refuses typed, and an unloadable
 * sandbox refuses by name.
 *
 * Which pins are discriminating: T2, T3 and T4 fail on the pre-fix tree;
 * T1 and T5 are controls that must pass in BOTH trees.
 *
 * Run: node tests/audit-round64-successiongate.test.js
 */

const { spawnSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const ROOT = path.resolve(__dirname, '..');
const results = { passed: 0, failed: 0 };

function test(name, fn) {
    try {
        const r = fn();
        if (r === true || (r && r.success)) { results.passed++; console.log(`  \u2713 ${name}`); }
        else { results.failed++; console.log(`  \u2717 ${name}: ${(r && r.error) || 'assertion failed'}`); }
    } catch (e) { results.failed++; console.log(`  \u2717 ${name}: ${e.message}`); }
}
const ok = () => ({ success: true });
const bad = (m) => ({ success: false, error: m });

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'r64-succession-'));
const LOCK = path.join(TMP, 'lock-sandbox.cjs');
const BROKEN = path.join(TMP, 'broken-sandbox.cjs');

fs.writeFileSync(BROKEN,
    "const Module = require('module');\n" +
    'const orig = Module._load;\n' +
    'Module._load = function (request, parent, isMain) {\n' +
    "    if (/sandbox$/.test(request)) {\n" +
    // lib/gate.js counts only a LOAD failure as evidence the sandbox is
    // unusable (round 58: a TypeError from a sibling module mid-require-circle
    // must not deny). A SyntaxError is such a load failure; a bare Error with
    // a made-up code is not, and the gate correctly treats that as the
    // transient circle case.
    "        throw new SyntaxError('sandbox module failed to load (pin)');\n" +
    '    }\n' +
    '    return orig.apply(this, arguments);\n' +
    '};\n');

fs.writeFileSync(LOCK,
    'const sb = require(' + JSON.stringify(path.join(ROOT, 'lib', 'sandbox')) + ');\n' +
    'if (sb.defaultSandbox && sb.defaultSandbox.setCapabilities) {\n' +
    '    sb.defaultSandbox.setCapabilities({ canRead: true, canWrite: false });\n' +
    '}\n');

function run(args, { preload = null } = {}) {
    const argv = preload
        ? ['-r', preload, path.join(ROOT, 'bin', 'succession.js'), ...args]
        : [path.join(ROOT, 'bin', 'succession.js'), ...args];
    return spawnSync(process.execPath, argv, {
        cwd: TMP,
        encoding: 'utf8',
        timeout: 30000,
        env: {
            ...process.env,
            VANT_BRAIN: '',
            VANT_TMP_ROOT: path.join(TMP, 'tmp-space'),
            VANT_GATE_QUIET: '1',
            LANG: 'C'
        }
    });
}

const text = (r) => (r.stdout || '') + (r.stderr || '');

console.log('\n\ud83d\udd10 THE SUCCESSION GATE ASKS THE GATE\n');

test('a fresh install still logs a succession (CONTROL)', () => {
    const r = run(['log', 'v1.0.0', 'first']);
    if (r.status !== 0) return bad('exit ' + r.status + ': ' + text(r).slice(0, 400));
    if (!/Logged succession/.test(r.stdout || '')) return bad('no success line: ' + text(r).slice(0, 300));
    return ok();
});

test('an explicit canWrite:false refuses with a typed code (not a stack trace)', () => {
    const r = run(['log', 'v1.0.1', 'locked'], { preload: LOCK });
    const out = text(r);
    if (r.status === 0) return bad('exit 0 under an explicit denial: ' + out.slice(0, 300));
    if (!/refused \(CAPABILITY_NOT_ALLOWED\)/.test(r.stderr || '')) return bad('no typed refusal on stderr: ' + out.slice(0, 400));
    if (/Logged succession/.test(out)) return bad('logged despite the denial');
    return ok();
});

test('a sandbox module that fails to load REFUSES instead of allowing', () => {
    const r = run(['log', 'v1.0.2', 'broken'], { preload: BROKEN });
    const out = text(r);
    if (r.status === 0) return bad('exit 0 with an unloadable sandbox: ' + out.slice(0, 300));
    if (/Logged succession/.test(out)) return bad('logged with an unloadable sandbox');
    if (!/GATE_SANDBOX_UNAVAILABLE|CAPABILITY_NOT_ALLOWED/.test(r.stderr || '')) {
        return bad('the refusal named no code: ' + out.slice(0, 400));
    }
    return ok();
});

test('the unloadable-sandbox refusal names the load failure', () => {
    const r = run(['log', 'v1.0.3', 'broken2'], { preload: BROKEN });
    if (!/sandbox unavailable|failed to load/i.test(text(r))) {
        return bad('cause not reported: ' + text(r).slice(0, 400));
    }
    return ok();
});

test('help stays reachable under a locked sandbox (CONTROL)', () => {
    const r = run(['help'], { preload: LOCK });
    if (r.status !== 0) return bad('exit ' + r.status);
    if (!/Brain version and trust management/.test(r.stdout || '')) return bad('help text missing');
    return ok();
});

try { fs.rmSync(TMP, { recursive: true, force: true }); } catch (_e) { /* best effort */ }

console.log(`\n${results.passed} passed, ${results.failed} failed`);
process.exit(results.failed ? 1 : 0);
