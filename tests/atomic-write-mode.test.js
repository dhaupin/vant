#!/usr/bin/env node
/**
 * Atomic-write mode pins (security #642 lane / the evidence-copy class).
 *
 * Five modules (`era`, `ledger`, `notices`, `scenario`, `trust`) preserved a
 * corrupt state file as `<target>.corrupt-<stamp>` with a bare
 * `fs.writeFileSync`, which the house rule forbids (a crash mid-write leaves a
 * half copy that then looks like evidence) - so they now go through
 * `primitives.atomicWriteFile`. Two of them asked for mode 0600, because a
 * corrupt state file or ledger can carry secrets.
 *
 * The helper opened its temp file with `'w'` (0666 & ~umask), so routing a
 * 0600 writer through it would have silently made the evidence copy
 * world-readable. `atomicWriteFile(path, content, { mode })` is the fix.
 *
 *   A1  an explicit mode is honoured on the final file (DISCRIMINATING)
 *   A2  the default is unchanged when no mode is asked for (CONTROL)
 *   A3  the content lands whole through the temp+rename path (CONTROL)
 *
 * Run: node tests/atomic-write-mode.test.js
 */

'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const { atomicWriteFile } = require(path.join(ROOT, 'lib', 'primitives.js'));

let passed = 0, failed = 0;
const failures = [];
function test(name, fn) {
    try {
        fn();
        passed++;
        console.log('  \u2713 ' + name);
    } catch (e) {
        failed++;
        failures.push(name + ': ' + (e && e.message ? e.message : e));
        console.log('  \u2717 ' + name + ': ' + (e && e.message ? e.message.split('\n')[0] : e));
    }
}

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vant-atomic-mode-'));
const modeOf = (p) => fs.statSync(p).mode & 0o777;

test('A1: an explicit 0600 mode is honoured on the final file', () => {
    const target = path.join(dir, 'secret.json.corrupt-2026-12-02');
    atomicWriteFile(target, '{"token":"redacted"}', { mode: 0o600 });
    assert.strictEqual(modeOf(target), 0o600,
        'the evidence copy landed ' + modeOf(target).toString(8) + ', expected 600 - a corrupt state file can carry secrets');
});

test('A2: no mode asked for leaves the default behaviour alone (CONTROL)', () => {
    const target = path.join(dir, 'plain.txt');
    atomicWriteFile(target, 'plain');
    const mode = modeOf(target);
    assert.ok((mode & 0o600) === 0o600, 'the owner cannot read a file it just wrote: ' + mode.toString(8));
});

test('A3: the content lands whole through the temp+rename path (CONTROL)', () => {
    const target = path.join(dir, 'whole.json');
    const body = JSON.stringify({ entries: Array.from({ length: 500 }, (_, i) => ({ i })) });
    atomicWriteFile(target, body);
    assert.strictEqual(fs.readFileSync(target, 'utf8'), body, 'the atomic write truncated its own body');
    const strays = fs.readdirSync(dir).filter((f) => f.endsWith('.tmp'));
    assert.deepStrictEqual(strays, [], 'a temp file was left behind: ' + JSON.stringify(strays));
});

try { fs.rmSync(dir, { recursive: true, force: true }); } catch (e) { /* tmp */ }

console.log('\n' + passed + ' passed, ' + failed + ' failed');
if (failed) {
    console.log('\nFailures:');
    for (const f of failures) console.log('  - ' + f);
}
process.exit(failed ? 1 : 0);
