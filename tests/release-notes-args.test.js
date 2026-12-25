#!/usr/bin/env node
/**
 * release-notes argument truth (round 354, T1076-VANT-RM8C1)
 *
 * `scripts/release-notes.js` writes the release body. Every token it did not
 * recognise was dropped in silence, so `--fulll` (a typo) printed the CAPPED
 * extraction while the operator believed they had asked for the full one - a
 * release body silently missing content, exit 0. Measured pre-fix:
 *
 *   node scripts/release-notes.js --fulll   -> exit 0, capped body
 *
 * A1 is the refusal (fails pre-fix); A2-A5 are the documented surface, which
 * must keep working.
 *
 * Run: node tests/release-notes-args.test.js
 */

'use strict';

const assert = require('assert');
const path = require('path');
const os = require('os');
const fs = require('fs');
const { spawnCollect } = require('./_child');

const ROOT = path.resolve(__dirname, '..');
const SCRIPT = path.join(ROOT, 'scripts', 'release-notes.js');

let passed = 0, failed = 0;
const failures = [];
async function pin(name, fn) {
    try { await fn(); passed++; console.log('  \u2713 ' + name); }
    catch (e) { failed++; failures.push({ name, error: e }); console.log('  \u2717 ' + name + ': ' + e.message); }
}
// spawnCollect REJECTS on a non-zero exit, so a refusal is a caught error
// carrying .code - that is what the pins grade.
const run = async (argv, timeoutMs) => {
    try {
        const r = await spawnCollect(process.execPath, [SCRIPT, ...argv], { label: 'release-notes', timeoutMs });
        return { status: r.code, stdout: r.stdout, stderr: r.stderr };
    } catch (e) {
        return { status: e.code, stdout: e.stdout || '', stderr: e.stderr || '', signal: e.signal };
    }
};

(async () => {
    await pin('A1 an unrecognized argument refuses (exit 2) instead of printing a body that ignores it', async () => {
        const r = await run(['--fulll'], 60000);
        assert.strictEqual(r.status, 2, 'exit ' + r.status + ' for a typo (stdout ' + String(r.stdout).length + ' bytes)');
        assert.ok(/unknown argument/.test(r.stderr), 'the refusal does not name the argument: ' + r.stderr.slice(0, 120));
    });

    await pin('A2 --help prints the usage and exits 0', async () => {
        const r = await run(['--help'], 60000);
        assert.strictEqual(r.status, 0);
        assert.ok(/usage:/.test(r.stdout), 'no usage line: ' + r.stdout.slice(0, 120));
    });

    await pin('A3 --full still prints the complete extraction (control)', async () => {
        const r = await run(['--full'], 90000);
        assert.strictEqual(r.status, 0, r.stderr);
        assert.ok(String(r.stdout).length > 10000, 'the full extraction is only ' + String(r.stdout).length + ' bytes');
    });

    await pin('A4 a version positional still selects the cut (control)', async () => {
        const r = await run(['0.8.6'], 60000);
        assert.strictEqual(r.status, 0, r.stderr);
        assert.ok(String(r.stdout).length > 100, 'no body for 0.8.6');
    });

    await pin('A5 --full-out=<file> writes the file (control)', async () => {
        const out = path.join(os.tmpdir(), 'rn-args-' + process.pid + '.md');
        try {
            const r = await run(['--full-out=' + out], 90000);
            assert.strictEqual(r.status, 0, r.stderr);
            assert.ok(fs.existsSync(out) && fs.statSync(out).size > 10000, 'the file was not written');
        } finally {
            try { fs.unlinkSync(out); } catch (e) { /* already gone */ }
        }
    });

    await pin('A6 a prerelease positional selects an undated prerelease cut', async () => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rn-prerelease-'));
        const file = path.join(dir, 'CHANGELOG.md');
        fs.writeFileSync(file, [
            '# Changelog', '', '## [0.9.0-rc.1] - candidate', '', '- candidate bullet', '',
        ].join('\n'));
        try {
            const r = await run(['0.9.0-rc.1', '--full', '--changelog=' + file], 30000);
            assert.strictEqual(r.status, 0, r.stderr);
            assert.ok(/## \[0\.9\.0-rc\.1\]/.test(r.stdout), 'prerelease heading missing: ' + r.stdout.slice(0, 120));
            assert.ok(/candidate bullet/.test(r.stdout), 'prerelease body missing');
        } finally {
            fs.rmSync(dir, { recursive: true, force: true });
        }
    });

    console.log('\n=== release-notes args: ' + passed + ' passed, ' + failed + ' failed ===');
    if (failed) {
        for (const f of failures) console.log('  - ' + f.name + ': ' + (f.error && f.error.message));
        process.exit(1);
    }
})();
