#!/usr/bin/env node
/**
 * install-graph — the cheap half of `scripts/install-smoke.js`.
 *
 * `package.json` `files` decides what ships. A file that a bin or lib requires
 * but the allowlist omits is invisible in-tree (the checkout has it) and fatal
 * in an install (the tarball does not). Two such requires were found dead in
 * the tree when this pin was written: `bin/qc.js` asked for `./lib/state-store`
 * (that is `bin/lib/...`) and `lib/storage/file.js` asked for `./sudo` (that is
 * `lib/storage/sudo.js`). Both sat inside `try { } catch { }`, so they failed
 * silently forever.
 *
 * This suite does NOT pack a tarball or install anything: it asks npm for the
 * file list (`npm pack --dry-run --json`, ~1s, writes no artifact) and checks
 * the runtime require graph against it.
 *
 *   G1  every relative require in a shipped runtime file resolves INSIDE the
 *       shipped set (the class above)
 *   G2  every bare require is a declared dependency or a documented optional
 *   G3  every `bin` target exists in the shipped set
 *   G4  nothing forbidden is packed (private brains, .env, node_modules, tgz)
 *   G5  the scanner ignores requires inside comments and template help text
 *       (a control: a regex flags `bin/agora.js`'s help line and would report
 *       a defect that cannot happen)
 *   G6  the allowlist still ships the runtime roots it claims to
 *
 * Run: node tests/install-graph.test.js
 */

'use strict';

const assert = require('assert');
const path = require('path');
const ROOT = path.resolve(__dirname, '..');

const { graphReport, scanRequires, KNOWN_ABSENT_REQUIRES } = require(path.join(ROOT, 'scripts', 'install-smoke.js'));

let passed = 0;
let failed = 0;
function test(name, fn) {
    try {
        fn();
        passed++;
        console.log('  ✓ ' + name);
    } catch (e) {
        failed++;
        console.log('  ✗ ' + name + ': ' + e.message);
    }
}

console.log('install-graph (the shipped set must satisfy the require graph)');
const g = graphReport();
console.log(`  scanned ${g.calls} requires across ${g.runtimeFiles} runtime files; ${g.packed.entryCount} packed entries`);

test('G1: every relative require resolves inside the shipped set', () => {
    assert.deepStrictEqual(
        g.missing.map((m) => `${m.from} -> ${m.spec}`),
        [],
        'a shipped file requires a file the package does not contain (and it is not a documented known-absent gap): ' +
        g.missing.map((m) => `${m.from} requires ${m.spec} (resolved ${m.tried}, not packed)`).join(' | ')
    );
});

test('G2: every bare require is a declared dependency or a documented optional', () => {
    assert.deepStrictEqual(
        g.undeclared.map((u) => `${u.from} -> ${u.spec}`),
        [],
        'a shipped file requires a package with no dependency row (absent in an install): ' +
        g.undeclared.map((u) => `${u.top} from ${u.from}`).join(', ')
    );
});

test('G3: every bin target is in the shipped set', () => {
    assert.deepStrictEqual(g.binMissing, [], 'package.json points a bin at a file the package does not ship');
});

test('G4: nothing forbidden is packed', () => {
    assert.deepStrictEqual(g.forbidden, [], 'the tarball carries a path it must not: ' + g.forbidden.slice(0, 5).join(', '));
});

test('G5: requires inside comments and template help text are not counted (control)', () => {
    const src = [
        "// require('./nope-from-comment')",
        "/* require('./nope-from-block') */",
        "const help = `run: require('./nope-from-help')`;",
        "const real = require('./real');",
    ].join('\n');
    assert.deepStrictEqual(scanRequires(src), ['./real'], 'the scanner must see code, not prose');
});

test('G7: every documented known-absent require is still absent (the allowlist cannot rot)', () => {
    const fs = require('fs');
    const stale = [];
    for (const [from, entries] of Object.entries(KNOWN_ABSENT_REQUIRES)) {
        for (const spec of Object.keys(entries)) {
            const resolved = path.posix.normalize(path.posix.join(path.posix.dirname(from), spec)) + '.js';
            if (fs.existsSync(path.join(ROOT, resolved))) stale.push(spec + ' now exists — drop it from KNOWN_ABSENT_REQUIRES');
        }
    }
    assert.deepStrictEqual(stale, [], stale.join(' | '));
});

test('G6: the allowlist ships the runtime roots', () => {
    for (const rel of ['index.js', 'bin/vant.js', 'lib/brain.js', 'web/dashboard/package.json', 'web/relay/package.json', 'web/kit/contracts/relay-contract.js', 'packs/public/vant-brain/pack.json', 'models/public/vant/identity.md', 'config.example.ini', '.env.example']) {
        assert(g.shipped.has(rel), 'package.json files no longer ships ' + rel);
    }
});

console.log(`\n  ${passed} passed, ${failed} failed`);
process.exit(failed > 0 ? 1 : 0);
