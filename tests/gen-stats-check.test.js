#!/usr/bin/env node
/**
 * The home page's numbers are CHECKABLE, not just generated once.
 *
 * `web/home/scripts/gen-stats.mjs` bakes cli/mcp/lib/docs/tests counts into a
 * committed feed. Every one of those drifts the moment a bin, tool, module, doc
 * page or suite lands, and nothing failed: the page kept claiming a number the
 * repo no longer had. `--check` recomputes and refuses on drift.
 *
 *   S1  `--check` passes on the committed feed, says so, and writes nothing
 *   S2  a perturbed copy fails and NAMES the drifted key
 *   S3  a missing feed fails loudly (it is not "no drift")
 *   S4  the committed feed is in the canonical shape the writer emits
 *   S5  `lint:home` — which CI runs — is what invokes the check
 *
 * Run: node tests/gen-stats-check.test.js
 */

'use strict';

const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const ROOT = path.resolve(__dirname, '..');
const { runBin } = require('./_child');

const SCRIPT = path.join(ROOT, 'web', 'home', 'scripts', 'gen-stats.mjs');
const FEED = path.join(ROOT, 'web', 'home', 'src', 'generated', 'stats.json');
const sha = () => crypto.createHash('sha256').update(fs.readFileSync(FEED)).digest('hex');

let passed = 0;
let failed = 0;
async function test(name, fn) {
    try {
        await fn();
        passed++;
        console.log('  ✓ ' + name);
    } catch (e) {
        failed++;
        console.log('  ✗ ' + name + ': ' + e.message);
    }
}

(async () => {
    console.log('\ngen-stats-check: the baked feed\n');

    await test('S1: --check passes on the committed feed and writes nothing', async () => {
        const before = sha();
        const out = await runBin(SCRIPT, ['--check'], { cwd: ROOT, timeoutMs: 120000 });
        assert.match(out, /STATS: up to date/, 'expected an up-to-date verdict, got: ' + out.trim().slice(-300));
        assert.strictEqual(sha(), before, '--check must not rewrite the feed');
    });

    await test('S2: a perturbed feed fails and names the drifted key', async () => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vant-stats-'));
        const copy = path.join(dir, 'stats.json');
        const committed = JSON.parse(fs.readFileSync(FEED, 'utf8'));
        fs.writeFileSync(copy, JSON.stringify({ ...committed, testSuites: committed.testSuites + 1 }, null, 2) + '\n');
        let err = null;
        try {
            await runBin(SCRIPT, ['--check', copy], { cwd: ROOT, timeoutMs: 120000 });
        } catch (e) {
            err = e;
        } finally {
            fs.rmSync(dir, { recursive: true, force: true });
        }
        assert(err, 'a drifted feed must exit non-zero');
        assert.match(err.stderr || '', /DRIFT/);
        assert.match(err.stderr || '', /testSuites/, 'the drift report must name the key: ' + (err.stderr || '').slice(-300));
    });

    await test('S3: a missing feed fails loudly instead of passing', async () => {
        let err = null;
        try {
            await runBin(SCRIPT, ['--check', path.join(os.tmpdir(), 'vant-no-such-stats.json')], { cwd: ROOT, timeoutMs: 120000 });
        } catch (e) {
            err = e;
        }
        assert(err, 'a missing feed must exit non-zero');
        assert.match(err.stderr || '', /cannot read/);
    });

    await test('S4: the committed feed is in the canonical writer shape', () => {
        const text = fs.readFileSync(FEED, 'utf8');
        const parsed = JSON.parse(text);
        assert.strictEqual(text, JSON.stringify(parsed, null, 2) + '\n',
            'the feed is not in the exact shape the writer emits (2-space JSON + trailing newline)');
        assert.strictEqual(parsed._generatedBy, 'web/home/scripts/gen-stats.mjs');
        assert.strictEqual(typeof parsed.version, 'string');
    });

    await test('S5: lint:home — a CI gate — runs the check', () => {
        const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
        assert(/gen-stats\.mjs --check/.test(pkg.scripts['lint:home'] || ''),
            'lint:home must run `gen-stats.mjs --check`, or the check has no gate behind it');
    });

    console.log(`\n  ${passed} passed, ${failed} failed\n`);
    process.exit(failed > 0 ? 1 : 0);
})();
