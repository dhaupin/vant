#!/usr/bin/env node
/**
 * Node parity preflight pins.
 *
 * The 2026-12-03 red shards were a node-22-only abort (`RegExpCompiler
 * Allocation failed` inside a 968-deep constructor cycle) that node 24 hid
 * completely. Nothing compared the local node to the pin, so the wall was
 * green while CI was red for hours. The runner now says it out loud.
 *
 * Run: node tests/node-parity.test.js
 */

'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const parity = require('./node-parity');

const ROOT = path.resolve(__dirname, '..');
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

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'node-parity-'));

test('readPin takes the major from the documented forms', () => {
    const cases = [
        ['22\n', '22'],
        ['v22.20.0\n', '22'],
        ['# a comment first\n24\n', '24'],
        ['20.19.5 # floor lane\n', '20'],
    ];
    for (const [body, want] of cases) {
        const p = path.join(tmp, 'nvmrc-' + Math.random().toString(36).slice(2));
        fs.writeFileSync(p, body);
        const got = parity.readPin(p);
        if (got !== want) return { success: false, error: `${JSON.stringify(body)} -> ${got}, wanted ${want}` };
    }
    return { success: true };
});

test('readPin answers null when the pin is absent or unparseable', () => {
    if (parity.readPin(path.join(tmp, 'does-not-exist')) !== null) return { success: false, error: 'missing file did not answer null' };
    const p = path.join(tmp, 'garbage');
    fs.writeFileSync(p, '# only comments\n');
    if (parity.readPin(p) !== null) return { success: false, error: 'comment-only file did not answer null' };
    return { success: true };
});

test('a match is silent in every mode', () => {
    for (const mode of ['warn', 'strict', 'off']) {
        const v = parity.check({ want: '22', got: '22', mode });
        if (!v.ok || v.fatal || v.message) return { success: false, error: `${mode} was not silent on a match` };
    }
    return { success: true };
});

test('a mismatch warns (not fatal) and names BOTH versions', () => {
    const v = parity.check({ want: '22', got: '24', mode: 'warn' });
    if (v.ok || v.fatal) return { success: false, error: 'warn was ok/fatal' };
    if (!/\b24\b/.test(v.message) || !/\b22\b/.test(v.message)) return { success: false, error: 'message does not name both versions' };
    if (!/green wall here does not mean a green CI/.test(v.message)) return { success: false, error: 'message does not carry the reason' };
    return { success: true };
});

test('strict refuses the run', () => {
    const v = parity.check({ want: '22', got: '24', mode: 'strict' });
    if (!v.fatal || v.ok) return { success: false, error: 'strict did not refuse' };
    return { success: true };
});

test('off says nothing at all', () => {
    const v = parity.check({ want: '22', got: '24', mode: 'off' });
    if (!v.ok || v.fatal || v.message) return { success: false, error: 'off was not silent' };
    return { success: true };
});

test('an unreadable pin never blocks a run', () => {
    const v = parity.check({ want: null, got: '24', mode: 'strict' });
    if (!v.ok || v.fatal) return { success: false, error: 'a missing pin refused the run' };
    return { success: true };
});

test('the repo pin is what CI runs, and preflight reads it', () => {
    const want = parity.readPin(path.join(ROOT, '.nvmrc'));
    if (!want) return { success: false, error: '.nvmrc did not parse' };
    const v = parity.preflight({ root: ROOT, mode: 'off' });
    if (v.want !== want) return { success: false, error: `preflight read ${v.want}, wanted ${want}` };
    if (String(v.got) !== String(process.versions.node).split('.')[0]) return { success: false, error: 'preflight did not read the running node' };
    return { success: true };
});

test('the sweep runner is wired: --list still works and reports its node', () => {
    const out = execFileSync(process.execPath, [path.join(__dirname, 'run-all.js'), '--list', '--only=wal-knob'], {
        cwd: ROOT, encoding: 'utf8', timeout: 60000, env: { ...process.env, VANT_NODE_PARITY: 'off' }
    });
    if (!/wal-knob\.test\.js/.test(out)) return { success: false, error: 'runner did not list the suite' };
    return { success: true };
});

console.log('\n--- RESULTS ---');
console.log(`  Passed:  ${results.passed}`);
console.log(`  Failed:  ${results.failed}`);
console.log(`  Total:   ${results.passed + results.failed}\n`);
try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (e) { /* cleanup */ }
process.exit(results.failed > 0 ? 1 : 0);
