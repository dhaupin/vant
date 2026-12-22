#!/usr/bin/env node
/**
 * (round 345, T1067-VANT-K3PFY) EVERY `vant#NNN` IN THE TREE RESOLVES.
 *
 * Fifteen references in the 816-830 range named issues that were never created,
 * and 815 was free when it was cited and later taken by an unrelated issue - so
 * the pointer resolved to the WRONG record. A comment that cites a decision is
 * worth nothing if the citation is a guess. (This header avoids the `vant#`
 * form on purpose: the gate scans this file too, and a phantom spelled out in
 * prose would be a finding about the pin itself.)
 *
 * PINS:
 *   R1 the live tree passes offline: every reference is in labs/issue-refs.json
 *   R2 (DISCRIMINATING) a made-up number in a fixture tree FAILS, and the
 *      finding names the file - a gate that cannot fail is documentation
 *   R3 a STALE baseline entry fails (the list cannot rot into a graveyard)
 *   R4 the baseline is not empty and is sorted (a truncated file would
 *      otherwise pass R1 by making every reference "unknown")
 *
 * Run: node tests/issue-refs.test.js
 */

'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const SCRIPT = path.join(ROOT, 'scripts', 'check-issue-refs.js');
// Built at runtime so this file does not itself cite a number that cannot exist.
const PHANTOM = String(900000 + (process.pid % 1000));
const STALE = 800000 + (process.pid % 1000);
// A number the committed baseline really holds, so the fixtures cite nothing odd.
const REAL = JSON.parse(fs.readFileSync(path.join(ROOT, 'labs', 'issue-refs.json'), 'utf8')).refs[0];

let passed = 0, failed = 0;
const failures = [];
function test(name, fn) {
    try {
        fn();
        passed++;
        console.log('  \u2713 ' + name);
    } catch (e) {
        failed++;
        const msg = name + ': ' + ((e && e.message) || e);
        failures.push(msg);
        console.log('  \u2717 ' + msg.split('\n')[0]);
    }
}

/** A throwaway copy of the script + a fixture tree, so the live tree is never touched. */
function fixtureTree(files, baselineRefs) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vant-issue-refs-'));
    fs.mkdirSync(path.join(dir, 'scripts'));
    fs.mkdirSync(path.join(dir, 'labs'));
    fs.mkdirSync(path.join(dir, 'lib'));
    fs.copyFileSync(SCRIPT, path.join(dir, 'scripts', 'check-issue-refs.js'));
    for (const [rel, content] of Object.entries(files)) {
        fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
        fs.writeFileSync(path.join(dir, rel), content);
    }
    fs.writeFileSync(path.join(dir, 'labs', 'issue-refs.json'), JSON.stringify({ refs: baselineRefs }, null, 2));
    return dir;
}

function run(dir) {
    const r = spawnSync(process.execPath, [path.join(dir, 'scripts', 'check-issue-refs.js')], {
        cwd: dir, encoding: 'utf8', timeout: 60000, killSignal: 'SIGKILL'
    });
    return { status: r.status, out: String(r.stdout || '') + String(r.stderr || '') };
}

console.log('\n=== every vant#NNN in the tree resolves (round 345) ===\n');

test('R1: the live tree passes - every reference is in the committed baseline', () => {
    const r = spawnSync(process.execPath, [SCRIPT], { cwd: ROOT, encoding: 'utf8', timeout: 60000, killSignal: 'SIGKILL' });
    const out = String(r.stdout || '') + String(r.stderr || '');
    assert.strictEqual(r.status, 0, 'the gate is red on the live tree: ' + out.slice(-500));
    assert.ok(/ISSUE REFS: PASS/.test(out), 'no PASS line: ' + out.slice(-300));
});

test('R2: a made-up number fails, and the finding names the file', () => {
    const dir = fixtureTree(
        { 'lib/x.js': '// (vant#' + PHANTOM + ') a guess\n' },
        [REAL]
    );
    const r = run(dir);
    assert.strictEqual(r.status, 1, 'a phantom reference passed: ' + r.out.slice(-300));
    assert.ok(new RegExp('vant#' + PHANTOM).test(r.out), 'the finding does not name the number: ' + r.out.slice(-300));
    assert.ok(/lib\/x\.js/.test(r.out), 'the finding does not name the file: ' + r.out.slice(-300));
});

test('R3: a stale baseline entry fails (the list cannot rot)', () => {
    const dir = fixtureTree(
        { 'lib/x.js': '// (vant#' + REAL + ') real\n' },
        [REAL, STALE]
    );
    const r = run(dir);
    assert.strictEqual(r.status, 1, 'a stale baseline entry passed: ' + r.out.slice(-300));
    assert.ok(/STALE/.test(r.out), 'no STALE finding: ' + r.out.slice(-300));
});

test('R4: the committed baseline is non-empty, numeric and sorted', () => {
    const raw = JSON.parse(fs.readFileSync(path.join(ROOT, 'labs', 'issue-refs.json'), 'utf8'));
    assert.ok(Array.isArray(raw.refs) && raw.refs.length > 100, 'baseline looks truncated: ' + (raw.refs || []).length);
    for (const n of raw.refs) assert.strictEqual(typeof n, 'number', 'non-numeric baseline entry: ' + n);
    const sorted = [...raw.refs].sort((a, b) => a - b);
    assert.deepStrictEqual(raw.refs, sorted, 'baseline is not sorted (a hand edit?)');
});

console.log('\n' + passed + ' passed, ' + failed + ' failed');
if (failed) {
    console.log('\nFailures:');
    for (const f of failures) console.log('  - ' + f);
}
process.exitCode = failed ? 1 : 0;
