#!/usr/bin/env node
/**
 * Audit round 30 pins - the bundle verifier must see EVERYTHING in the dir.
 *
 * A recon lane measured: verifyBundle filtered its listing to `isFile()`, so a
 * DIRECTORY was invisible to the file-set check (neither extra nor hashed) and
 * `bundle/extra/evil.txt` rode a bundle that still verified `ok:true` — while
 * one loose file failed closed. And exportBundle({force:true}) answered a plain
 * `ok:true` over a foreign file that its own verifier then refused.
 *
 *   R30-B1  a NESTED extra (directory + file) makes verify fail typed
 *   R30-B2  a symlink in the bundle is refused, never followed
 *   R30-B3  force:true over a foreign file is honest (verifiable:false +
 *           foreign), and verify refuses the result
 *   R30-B4  CONTROL: a clean export verifies, and top-level tamper still fails
 *
 * Runs entirely in a throwaway cwd under the OS tmpdir: `out` is resolved
 * against process.cwd() and must sit inside it, so the repo tree is untouched.
 */

'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const SCRATCH = fs.mkdtempSync(path.join(os.tmpdir(), 'r30bundle-'));
const ORIGINAL_CWD = process.cwd();

let passed = 0, failed = 0;
const failures = [];

async function check(name, fn) {
    try {
        process.chdir(SCRATCH);
        await fn();
        passed++;
        console.log('  \u2713 ' + name);
    } catch (e) {
        failed++;
        failures.push(name + ': ' + (e && e.message ? e.message : e));
        console.log('  \u2717 ' + name + ': ' + (e && e.message ? String(e.message).split('\n')[0] : e));
    } finally {
        process.chdir(ORIGINAL_CWD);
    }
}

function assertTyped(res, code) {
    assert.strictEqual(res.ok, false, 'expected a refusal, got ' + JSON.stringify(res).slice(0, 200));
    assert.strictEqual(res.code, code, 'expected ' + code + ', got ' + res.code + ': ' + res.error);
}

(async () => {
    const bundleMod = require('../lib/export-bundle');

    await check('R30-B1 a NESTED extra is tamper (verify sees directories)', async () => {
        const out = 'b1';
        const exported = await bundleMod.exportBundle({ out, includeHorcrux: false });
        assert.strictEqual(exported.ok, true, 'export failed: ' + exported.error);

        const clean = bundleMod.verifyBundle({ dir: out });
        assert.strictEqual(clean.ok, true, 'a clean bundle failed verify: ' + clean.error);

        fs.mkdirSync(path.join(SCRATCH, out, 'extra', 'deeper'), { recursive: true });
        fs.writeFileSync(path.join(SCRATCH, out, 'extra', 'evil.txt'), 'smuggled\n');
        fs.writeFileSync(path.join(SCRATCH, out, 'extra', 'deeper', 'more.txt'), 'smuggled\n');

        const res = bundleMod.verifyBundle({ dir: out });
        assertTyped(res, 'E_BUNDLE_TAMPERED');
        assert.ok(/extra\/?/.test(res.error) || /non-file/.test(res.error),
            'the refusal does not name the directory: ' + res.error);
    });

    await check('R30-B2 a symlink is refused, never followed', async () => {
        const out = 'b2';
        const exported = await bundleMod.exportBundle({ out, includeHorcrux: false });
        assert.strictEqual(exported.ok, true, 'export failed: ' + exported.error);
        const outside = path.join(SCRATCH, 'outside-secret.txt');
        fs.writeFileSync(outside, 'not part of the bundle\n');
        fs.symlinkSync(outside, path.join(SCRATCH, out, 'link.txt'));

        const res = bundleMod.verifyBundle({ dir: out });
        assertTyped(res, 'E_BUNDLE_TAMPERED');
        assert.ok(/symlink/.test(res.error), 'the refusal does not name the symlink: ' + res.error);
    });

    await check('R30-B3 force:true over a foreign file is honest, and verify refuses it', async () => {
        const out = 'b3';
        fs.mkdirSync(path.join(SCRATCH, out), { recursive: true });
        fs.writeFileSync(path.join(SCRATCH, out, 'notes.txt'), 'operator file\n');

        const refused = await bundleMod.exportBundle({ out, includeHorcrux: false });
        assert.strictEqual(refused.ok, false, 'a foreign dir was exported without force');
        assert.strictEqual(refused.code, 'E_BUNDLE_OUT', 'refused with ' + refused.code);

        const forced = await bundleMod.exportBundle({ out, includeHorcrux: false, force: true });
        assert.strictEqual(forced.ok, true, 'force failed: ' + forced.error);
        assert.strictEqual(forced.verifiable, false,
            'force answered a plain success for a dir its verifier rejects: ' + JSON.stringify(forced).slice(0, 240));
        assert.ok(Array.isArray(forced.foreign) && forced.foreign.includes('notes.txt'),
            'the result does not name what verify will refuse: ' + JSON.stringify(forced.foreign));

        const res = bundleMod.verifyBundle({ dir: out });
        assertTyped(res, 'E_BUNDLE_TAMPERED');
        assert.ok(res.error.includes('notes.txt'), 'the refusal does not name the foreign file: ' + res.error);
    });

    await check('R30-B4 CONTROL: clean export verifies; top-level tamper still fails', async () => {
        const out = 'b4';
        const exported = await bundleMod.exportBundle({ out, includeHorcrux: false, label: 'r30' });
        assert.strictEqual(exported.ok, true, 'export failed: ' + exported.error);
        // A CLEAN dir must never be labelled unverifiable (true/absent are both
        // honest; only an explicit false is a bug), so this control holds on a
        // tree that predates the field as well.
        assert.notStrictEqual(exported.verifiable, false, 'a clean dir was labelled unverifiable');
        assert.ok(!exported.foreign || exported.foreign.length === 0,
            'a clean dir reported foreign entries: ' + JSON.stringify(exported.foreign));

        const clean = bundleMod.verifyBundle({ dir: out });
        assert.strictEqual(clean.ok, true, 'a clean bundle failed verify: ' + clean.error);
        assert.strictEqual(clean.digest, exported.digest, 'verify recomputed a different digest');

        // Byte tamper of an EXPECTED file: still the original mismatch refusal.
        const target = path.join(SCRATCH, out, 'citations.json');
        const body = JSON.parse(fs.readFileSync(target, 'utf8'));
        body.count = (body.count || 0) + 1;
        fs.writeFileSync(target, JSON.stringify(body, null, 2));
        const res = bundleMod.verifyBundle({ dir: out });
        assertTyped(res, 'E_BUNDLE_TAMPERED');
        assert.ok(/mismatch|digest drift|different chain/.test(res.error),
            'byte tamper refused for the wrong reason: ' + res.error);
    });

    try { fs.rmSync(SCRATCH, { recursive: true, force: true }); } catch (e) { /* best effort */ }

    console.log('\n' + passed + ' passed, ' + failed + ' failed');
    if (failed) {
        console.log('\nFailures:');
        for (const f of failures) console.log('  - ' + f);
    }
    process.exit(failed ? 1 : 0);
})();
