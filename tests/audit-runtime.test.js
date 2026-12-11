#!/usr/bin/env node
/**
 * scripts/audit-runtime.js pins (vant#548).
 *
 * The scan exists because the tree's security properties are properties of a
 * few adapters (`lib/network.js`, `lib/shell.js`, the vm contexts), and a
 * module that requires `http` or `child_process` directly opts out of all of
 * them while looking reasonable in review. So the pins are:
 *
 *   1. the detector FIRES on all four require/import shapes, including the
 *      `node:` prefix and ESM `from`
 *   2. a mention in a comment is not a require
 *   3. a new module fails the CLI (exit 1) and this tree passes (exit 0)
 *   4. `fs` is measured and PRINTED, not gated - the split is stated, not implied
 *   5. vendored code is skipped (a copied body is pinned by hash elsewhere)
 *   6. every ledger row still matches a live require (a stale blessing fails)
 *   7. the one known gap is pinned by name, and it names the fix
 */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const SCANNER = path.join(ROOT, 'scripts', 'audit-runtime.js');
const { scan, scanText, staleRows, ALLOW } = require(SCANNER);

let passed = 0, failed = 0;
function test(name, fn) {
    try { fn(); passed++; console.log('  \u2713 ' + name); }
    catch (e) { failed++; console.log('  \u2717 ' + name + ': ' + String(e.message || e).split('\n')[0]); }
}

function tree(files) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'audit-runtime-'));
    for (const [rel, text] of Object.entries(files)) {
        const abs = path.join(dir, rel);
        fs.mkdirSync(path.dirname(abs), { recursive: true });
        fs.writeFileSync(abs, text);
    }
    return dir;
}
const cli = (dir) => spawnSync(process.execPath, [SCANNER, '--json', '--target', dir], { encoding: 'utf8', timeout: 30000 });
const rm = (dir) => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch (_e) { /* leave */ } };

console.log('\naudit-runtime pins (vant#548)\n');

// ---- the detector fires on every shape -------------------------------------
test('P1 require(\'child_process\') in a fixture module is a finding', () => {
    const { findings } = scan(tree({ 'lib/a.js': "const cp = require('child_process');\n" }));
    assert.strictEqual(findings.length, 1);
    assert.strictEqual(findings[0].file, 'lib/a.js');
    assert.strictEqual(findings[0].mod, 'child_process');
    assert.strictEqual(findings[0].line, 1);
});
test('P2 the node: prefix is the same module (require(\'node:http\'))', () => {
    const { findings } = scan(tree({ 'lib/b.js': "const http = require('node:http');\n" }));
    assert.deepStrictEqual(findings.map((f) => f.mod), ['http']);
});
test('P3 ESM `import x from \'dns\'` is caught too', () => {
    const { findings } = scan(tree({ 'lib/c.js': "import dns from 'dns';\n" }));
    assert.deepStrictEqual(findings.map((f) => f.mod), ['dns']);
});
test('P4 a bare `import(\'vm\')` is caught', () => {
    const { findings } = scan(tree({ 'lib/d.js': "const vm = await import('vm');\n" }));
    assert.deepStrictEqual(findings.map((f) => f.mod), ['vm']);
});
test('P5 a require mentioned in a comment or a string is NOT a finding', () => {
    const src = [
        "// the module used to require('child_process') here",
        "const note = \"require('child_process')\";",
        'module.exports = { note };',
        ''
    ].join('\n');
    const { findings } = scan(tree({ 'lib/e.js': src }));
    assert.deepStrictEqual(findings, []);
});
test('P6 the line number points at the require, not the file top', () => {
    const src = "'use strict';\n\nconst path = require('path');\nconst net = require('net');\n";
    const { findings } = scan(tree({ 'lib/f.js': src }));
    assert.strictEqual(findings[0].line, 4);
});

// ---- the fs split is stated, not implied -----------------------------------
test('P7 fs is measured in the census and is NOT a finding (the split is printed)', () => {
    const { findings, fsCensus } = scan(tree({ 'lib/g.js': "const fs = require('fs');\nfs.readFileSync('x');\n" }));
    assert.strictEqual(findings.length, 0, 'fs must not gate - a red gate for 80 files gets switched off');
    assert.strictEqual(fsCensus.files, 1);
    assert.ok(fsCensus.calls >= 1);
});
test('P8 vendored code is skipped: lib/vendor/*.js is not ours to change', () => {
    const { findings } = scan(tree({ 'lib/vendor/x.js': "const net = require('net');\n" }));
    assert.deepStrictEqual(findings, []);
});

// ---- the CLI ---------------------------------------------------------------
test('P9 the CLI exits 1 on a fixture and prints the finding as file:line', () => {
    const dir = tree({ 'lib/bad.js': "const cp = require('child_process');\n" });
    const out = cli(dir);
    try {
        assert.strictEqual(out.status, 1, 'stderr: ' + out.stderr);
        const json = JSON.parse(out.stdout);
        assert.strictEqual(json.findings[0].file, 'lib/bad.js');
    } finally { rm(dir); }
});

// ---- this tree -------------------------------------------------------------
test('P10 this tree has 0 findings (every gated require has a ledger row)', () => {
    const { findings } = scan(ROOT);
    assert.deepStrictEqual(findings.map((f) => `${f.file}:${f.mod}`), []);
});
test('P11 no ledger row is stale (a blessing that matches nothing fails)', () => {
    const { stale } = scan(ROOT);
    assert.deepStrictEqual(stale, []);
});
test('P12 the ledger is not silently permissive: 3 site classes are named', () => {
    const files = new Set(ALLOW.map((a) => a.file));
    for (const expected of ['lib/network.js', 'lib/shell.js', 'lib/server.js']) {
        assert.ok(files.has(expected), expected + ' must be a named row, not a directory exemption');
    }
    const gap = ALLOW.filter((a) => a.decision === 'gap');
    assert.strictEqual(gap.length, 1, 'one measured bypass is printed on every run');
    assert.strictEqual(gap[0].file, 'lib/context.js');
    assert.ok(/execFile/.test(gap[0].why), 'a gap row names the fix');
});
test('P13 the fs census is measured on this tree and printed (81 files, >400 call sites)', () => {
    const { fsCensus } = scan(ROOT);
    assert.ok(fsCensus.files >= 70, 'measured ' + fsCensus.files);
    assert.ok(fsCensus.calls >= 400, 'measured ' + fsCensus.calls + ' call sites');
    assert.ok(fsCensus.sample.length >= 3, 'the census names examples');
});
test('P14 staleRows is pure: a ledger row with no live require is stale', () => {
    const stale = staleRows(
        [{ file: 'lib/ghost.js', mods: 'net', decision: 'ok', why: 'x' }],
        [{ file: 'lib/other.js', mod: 'net' }]
    );
    assert.deepStrictEqual(stale, [{ file: 'lib/ghost.js', mods: 'net' }]);
});
test('P15 scanText is pure text -> records (no fs, usable on a string)', () => {
    const rec = scanText("const a = require('https');\n");
    assert.deepStrictEqual(rec.mods, [{ mod: 'https', line: 1 }]);
});

console.log(`\n=== audit-runtime pins: ${passed} passed, ${failed} failed ===\n`);
process.exit(failed ? 1 : 0);
