#!/usr/bin/env node
/**
 * CLI flag truthfulness pins - a documented flag that no line of code reads.
 *
 * Four operator doors promised a flag they never read. All four failed SAFE
 * (they refused or printed usage), so nothing was corrupted - but a documented
 * surface that does not work is the same defect class as a knob with no reader:
 * the doc is the contract, and the contract was false.
 *
 *   1. `vant bump` documented `-p/--patch|-m/--minor|-M/--major`, but only a
 *      POSITIONAL type was parsed, so every documented flag form answered
 *      "an explicit bump type is required".
 *   2. `vant rate` documented `-s/--status`, but `cmd = args[0]` sent `-s`
 *      to the usage branch.
 *   3. `vant carrier encode <lane> [--out frame]` documented `--out`, and the
 *      flag was read nowhere: no file was ever written.
 *   4. `bin/branch-manager.js` carried `const opts = process.argv.slice(3)`,
 *      assigned and never read (dead declaration, no flag consumed).
 *
 * Run: node tests/cli-flag-truth.test.js
 */

'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
require('./scratch-brain').scratchBrain('cli-flags-' + process.pid);

const results = { passed: 0, failed: 0 };

function test(name, fn) {
    try {
        const r = fn();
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

function run(bin, args, opts = {}) {
    const r = spawnSync(process.execPath, [path.join(ROOT, 'bin', bin), ...args], {
        cwd: opts.cwd || ROOT,
        encoding: 'utf8',
        timeout: 90000,
        input: opts.input,
        env: { ...process.env, VANT_GATE_QUIET: '1', ...(opts.env || {}) }
    });
    return { code: r.status, out: `${r.stdout || ''}${r.stderr || ''}`, stdout: r.stdout || '' };
}

const tmpdir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'vant-flags-'));

console.log('\n🚩 CLI FLAG TRUTHFULNESS PINS\n');

// ---------------------------------------------------------------- 1. bump ---

for (const [flag, type] of [['--major', 'major'], ['-m', 'minor'], ['-p', 'patch']]) {
    test(`vant bump ${flag} names the ${type} type`, () => {
        const r = run('bump.js', [flag]);
        if (!/Would bump version \(/.test(r.out)) {
            return { success: false, error: `the documented flag was not read: ${JSON.stringify(r.out.trim().split('\n')[0])}` };
        }
        return new RegExp(`Would bump version \\(${type}\\)`).test(r.out)
            ? { success: true }
            : { success: false, error: `${flag} resolved to the wrong type: ${r.out.trim()}` };
    });
}

test('the positional form still works, and a bare call still refuses', () => {
    const positional = run('bump.js', ['minor']);
    if (!/Would bump version \(minor\)/.test(positional.out)) return { success: false, error: 'positional form regressed' };
    const bare = run('bump.js', []);
    if (!/explicit bump type is required/.test(bare.out)) return { success: false, error: 'a bare bump no longer refuses' };
    const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
    return /^\d+\.\d+\.\d+$/.test(pkg.version) ? { success: true } : { success: false, error: `package.json version is ${pkg.version}` };
});

// ---------------------------------------------------------------- 2. rate ---

for (const flag of ['-s', '--status']) {
    test(`vant rate ${flag} reads the status, not the usage`, () => {
        const r = run('rate.js', [flag]);
        if (/Usage: vant rate/.test(r.out)) return { success: false, error: `${flag} still falls through to usage` };
        return /Rate Limit Status/.test(r.out) ? { success: true } : { success: false, error: `unexpected output: ${r.out.trim().slice(0, 120)}` };
    });
}

test('the bare and reset forms are unchanged', () => {
    const bare = run('rate.js', []);
    if (!/Rate Limit Status/.test(bare.out)) return { success: false, error: 'bare rate no longer prints status' };
    const reset = run('rate.js', ['reset', 'flag-truth-client']);
    return /Rate limit reset for: flag-truth-client/.test(reset.out)
        ? { success: true }
        : { success: false, error: `reset regressed: ${reset.out.trim().slice(0, 120)}` };
});

// ------------------------------------------------------------- 3. carrier ---

function mintPacket() {
    const T = require('../lib/traveler');
    return JSON.stringify(T.mint({ slots: { body: 'flag-truth' }, now: 1700000000000 }));
}

test('vant carrier encode --out writes the artifact and keeps stdout JSON', () => {
    const dir = tmpdir();
    const dest = path.join(dir, 'artifact.svg');
    const r = run('carrier.js', ['encode', 'svg', '--out', dest], { input: mintPacket() });
    if (!fs.existsSync(dest)) return { success: false, error: '--out wrote nothing (the documented flag is still dead)' };
    const artifact = fs.readFileSync(dest, 'utf8');
    if (!/^<svg/.test(artifact)) return { success: false, error: `artifact is not the lane's svg: ${artifact.slice(0, 40)}` };
    try { JSON.parse(r.stdout); } catch (e) { return { success: false, error: 'stdout stopped being the JSON envelope' }; }
    fs.rmSync(dir, { recursive: true, force: true });
    return { success: true };
});

test('--out without a path refuses, and decode refuses --out', () => {
    const noPath = run('carrier.js', ['encode', 'svg', '--out'], { input: mintPacket() });
    if (noPath.code === 0) return { success: false, error: 'a pathless --out exited 0' };
    if (!/usage: vant carrier encode <lane> --out <path>/.test(noPath.out)) return { success: false, error: `unexpected refusal: ${noPath.out.trim().slice(0, 120)}` };
    const decode = run('carrier.js', ['decode', 'svg', '--out', '/tmp/should-not-exist.svg'], { input: '"<svg/>"' });
    if (decode.code === 0) return { success: false, error: 'decode accepted --out' };
    return fs.existsSync('/tmp/should-not-exist.svg')
        ? { success: false, error: 'decode wrote a file' }
        : { success: true };
});

test('a plain encode still writes nothing', () => {
    const before = fs.readdirSync(os.tmpdir()).length;
    const r = run('carrier.js', ['encode', 'svg'], { input: mintPacket() });
    if (r.code !== 0) return { success: false, error: `plain encode failed: ${r.out.trim().slice(0, 120)}` };
    return fs.readdirSync(os.tmpdir()).length === before ? { success: true } : { success: false, error: 'a plain encode left files behind' };
});

// ------------------------------------------------- 4. the dead-declaration class ---

test('no bin/ file declares an argv slice it never reads', () => {
    const dead = [];
    for (const f of fs.readdirSync(path.join(ROOT, 'bin')).filter((x) => x.endsWith('.js'))) {
        const src = fs.readFileSync(path.join(ROOT, 'bin', f), 'utf8');
        for (const m of src.matchAll(/const\s+([A-Za-z_$][\w$]*)\s*=\s*process\.argv\.slice\([^)]*\)/g)) {
            const name = m[1];
            const rest = src.slice(m.index + m[0].length);
            if (!new RegExp(`\\b${name}\\b`).test(rest)) dead.push(`bin/${f}: ${name}`);
        }
    }
    return dead.length === 0 ? { success: true } : { success: false, error: 'unread argv slices: ' + dead.join(', ') };
});

console.log('\n--- RESULTS ---');
console.log(`  Passed:  ${results.passed}`);
console.log(`  Failed:  ${results.failed}`);
console.log(`  Total:   ${results.passed + results.failed}\n`);
process.exit(results.failed > 0 ? 1 : 0);
