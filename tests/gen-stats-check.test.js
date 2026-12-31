#!/usr/bin/env node
/**
 * The home page's numbers are CHECKABLE, not just generated once.
 *
 * `web/home/scripts/gen-stats.mjs` bakes cli/mcp/lib/docs/tests counts into a
 * committed feed, and `npm run build:home` runs it BEFORE it builds - so the
 * numbers a reader sees are computed from the tree they ship with. The check
 * is a CONTRACT check, not an equality check (vant#933): a stale count is
 * REPORTED with the one command that refreshes it, a wrong shape or a wrong
 * `version` still fails, and `--strict` restores exact equality.
 *
 *   S1  `--check` passes on the committed feed, says so, and writes nothing
 *   S2  a stale count is an advisory (exit 0) that NAMES the key and the command
 *   S2b `--strict` refuses the same stale count (the exact check still exists)
 *   S2c a wrong `version` fails (release truth is not advisory)
 *   S2d a malformed feed (missing key, wrong type) fails
 *   S3  a missing feed fails loudly (it is not "no drift")
 *   S4  the committed feed is in the canonical shape the writer emits
 *   S5  `lint:home` — which CI runs — is what invokes the check
 *   S6  `build:home` regenerates the feed before it builds, so adding a suite
 *       needs no restamp for a reader to see the true number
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
const { spawnSync } = require('child_process');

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

    // A stale COUNT is what every branch used to have to restamp by hand.
    const staleCopy = (mutate) => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vant-stats-'));
        const copy = path.join(dir, 'stats.json');
        const committed = JSON.parse(fs.readFileSync(FEED, 'utf8'));
        fs.writeFileSync(copy, JSON.stringify(mutate(committed), null, 2) + '\n');
        return { copy, dir };
    };
    // spawnSync, not runBin: the advisory is on STDERR of a SUCCESSFUL run, and
    // runBin hands back stdout only (it rejects on a non-zero exit).
    const runCheck = (args) => {
        const r = spawnSync(process.execPath, [SCRIPT, ...args], { cwd: ROOT, encoding: 'utf8', timeout: 120000 });
        return { code: r.status, out: r.stdout || '', err: r.stderr || '' };
    };

    await test('S2: a stale count is an advisory that names the key and the command', async () => {
        const { copy, dir } = staleCopy((c) => ({ ...c, testSuites: c.testSuites + 1 }));
        let r;
        try {
            r = runCheck(['--check', copy]);
        } finally {
            fs.rmSync(dir, { recursive: true, force: true });
        }
        assert.strictEqual(r.code, 0, 'a stale count must not fail the gate any more (that is the treadmill): ' + r.err);
        assert.match(r.err, /testSuites/, 'the advisory must name the drifted key: ' + r.err);
        assert.match(r.err, /gen-stats\.mjs/, 'the advisory must name the command that refreshes it: ' + r.err);
        assert.match(r.out, /STATS: advisory/);
    });

    await test('S2b: --strict refuses the same stale count', async () => {
        const { copy, dir } = staleCopy((c) => ({ ...c, testSuites: c.testSuites + 1 }));
        let r;
        try {
            r = runCheck(['--check', copy, '--strict']);
        } finally {
            fs.rmSync(dir, { recursive: true, force: true });
        }
        assert.strictEqual(r.code, 1, 'the exact-equality check must still exist for a lane that wants it');
        assert.match(r.err, /DRIFT/);
        assert.match(r.err, /testSuites/);
    });

    await test('S2c: a wrong version fails (release truth is not advisory)', async () => {
        const { copy, dir } = staleCopy((c) => ({ ...c, version: '0.0.0-nope' }));
        let r;
        try {
            r = runCheck(['--check', copy]);
        } finally {
            fs.rmSync(dir, { recursive: true, force: true });
        }
        assert.strictEqual(r.code, 1, 'a feed naming a version this tree does not ship must fail');
        assert.match(r.err, /version/);
        assert.match(r.err, /DRIFT/);
    });

    await test('S2d: a malformed feed fails and names the key', async () => {
        const missing = staleCopy((c) => { const o = { ...c }; delete o.docPages; return o; });
        let r1;
        try {
            r1 = runCheck(['--check', missing.copy]);
        } finally {
            fs.rmSync(missing.dir, { recursive: true, force: true });
        }
        assert.strictEqual(r1.code, 1, 'a feed missing a key must fail: ' + r1.out);
        assert.match(r1.err, /docPages/);
        const typed = staleCopy((c) => ({ ...c, cli: String(c.cli) }));
        let r2;
        try {
            r2 = runCheck(['--check', typed.copy]);
        } finally {
            fs.rmSync(typed.dir, { recursive: true, force: true });
        }
        assert.strictEqual(r2.code, 1, 'a feed whose count is a string must fail');
        assert.match(r2.err, /cli/);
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

    await test('S6: build:home regenerates the feed before it builds', () => {
        const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
        const build = pkg.scripts['build:home'] || '';
        const gen = build.indexOf('gen-stats.mjs');
        const bake = build.indexOf('prestruct build');
        assert(gen !== -1, 'build:home must regenerate the feed - that is why a stale copy is only an advisory');
        assert(bake !== -1 && gen < bake, 'the feed must be generated BEFORE the build reads it: ' + build);
    });

    console.log(`\n  ${passed} passed, ${failed} failed\n`);
    process.exit(failed > 0 ? 1 : 0);
})();
