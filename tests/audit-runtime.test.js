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
 *   4. `fs` is a RATCHET: the census is printed and recorded, growth fails,
 *      a shrink passes, and a missing baseline disarms nothing
 *   5. vendored code is skipped (a copied body is pinned by hash elsewhere)
 *   6. every ledger row still matches a live require (a stale blessing fails)
 *   7. no known gap remains; the closed lib/context.js row names execFileSync
 */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const SCANNER = path.join(ROOT, 'scripts', 'audit-runtime.js');
const { scan, scanText, staleRows, fsRatchet, ALLOW, FS_BASELINE_PATH } = require(SCANNER);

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
test('P7 fs is measured in the census, not a per-file finding (a tree with no baseline keeps passing)', () => {
    const { findings, fsCensus, fsRatchet: ratchet } = scan(tree({ 'lib/g.js': "const fs = require('fs');\nfs.readFileSync('x');\n" }));
    assert.strictEqual(findings.length, 0, 'the present 98 files must keep passing');
    assert.strictEqual(fsCensus.files, 1);
    assert.ok(fsCensus.calls >= 1);
    assert.strictEqual(ratchet.baseline, null, 'a --target fixture without a baseline is not ratcheted');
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
test('P12 the ledger is not silently permissive: 3 site classes are named and no known gap remains', () => {
    const files = new Set(ALLOW.map((a) => a.file));
    for (const expected of ['lib/network.js', 'lib/shell.js', 'lib/server.js']) {
        assert.ok(files.has(expected), expected + ' must be a named row, not a directory exemption');
    }
    const gap = ALLOW.filter((a) => a.decision === 'gap');
    assert.strictEqual(gap.length, 0, 'the former context.js gap is fixed; a new gap must be reviewed by name');
    const contextRow = ALLOW.find((a) => a.file === 'lib/context.js' && a.mods === 'child_process');
    assert.ok(contextRow && contextRow.decision === 'ok', 'the closed context.js row is reviewed');
    assert.ok(/execFileSync/.test(contextRow.why), 'the closed row names the argv-only fix');
});
test('P13 the fs census is measured on this tree and printed', () => {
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

// ---- the fs ratchet --------------------------------------------------------
test('P16 a NEW file requiring fs fails the scan against a baseline of 0', () => {
    const dir = tree({ 'lib/growth.js': "const fs = require('fs');\nfs.readFileSync('x');\n" });
    const baseline = path.join(dir, 'baseline.json');
    fs.writeFileSync(baseline, JSON.stringify({ files: 0, calls: 0 }));
    try {
        const { fsRatchet: ratchet } = scan(dir, { baselinePath: baseline });
        assert.deepStrictEqual(ratchet.growth.map((g) => g.kind), ['files', 'calls']);
        const out = spawnSync(process.execPath, [SCANNER, '--json', '--target', dir, '--fs-baseline', baseline], { encoding: 'utf8', timeout: 30000 });
        assert.strictEqual(out.status, 1, 'a 99th fs file must fail: ' + out.stderr);
        assert.strictEqual(JSON.parse(out.stdout).fsRatchet.growth.length, 2);
    } finally { rm(dir); }
});
test('P17 this tree sits at or under its committed baseline (the ratchet is armed)', () => {
    const { fsCensus, fsRatchet: ratchet } = scan(ROOT);
    assert.ok(fsCensus.files >= 1);
    assert.strictEqual(ratchet.missing, false, 'the baseline file must be readable');
    assert.deepStrictEqual(ratchet.growth, [], 'the tree is above its own ceiling');
    assert.ok(fsRatchet(fsCensus, { files: fsCensus.files, calls: fsCensus.calls }).growth.length === 0);
});
test('P18 a shrink PASSES and a missing baseline is a refusal (not a silent pass)', () => {
    const census = { files: 3, calls: 9, sample: [] };
    assert.deepStrictEqual(fsRatchet(census, { files: 5, calls: 20 }).growth, []);
    assert.strictEqual(fsRatchet(census, { files: 5, calls: 20 }).missing, false);
    assert.strictEqual(fsRatchet(census, null).missing, true, 'a deleted baseline must fail the repo run');
    const out = spawnSync(process.execPath, [SCANNER, '--json', '--target', ROOT, '--fs-baseline', path.join(os.tmpdir(), 'no-such-baseline-548.json')], { encoding: 'utf8', timeout: 60000 });
    assert.strictEqual(out.status, 1, 'an unreadable baseline must exit 1');
    assert.strictEqual(JSON.parse(out.stdout).fsRatchet.missing, true);
});
test('P19 --stamp-fs refuses to raise the ceiling and writes a lower one', () => {
    const dir = tree({ 'lib/one.js': "const fs = require('fs');\nfs.readFileSync('x');\n" });
    const baseline = path.join(dir, 'baseline.json');
    try {
        fs.writeFileSync(baseline, JSON.stringify({ files: 0, calls: 0 }));
        const grew = spawnSync(process.execPath, [SCANNER, '--target', dir, '--fs-baseline', baseline, '--stamp-fs'], { encoding: 'utf8', timeout: 30000 });
        assert.strictEqual(grew.status, 1, 'stamp must refuse growth: ' + grew.stdout);
        assert.strictEqual(JSON.parse(fs.readFileSync(baseline, 'utf8')).files, 0, 'the refused stamp left the file alone');
        fs.writeFileSync(baseline, JSON.stringify({ files: 4, calls: 12 }));
        const shrank = spawnSync(process.execPath, [SCANNER, '--target', dir, '--fs-baseline', baseline, '--stamp-fs'], { encoding: 'utf8', timeout: 30000 });
        assert.strictEqual(shrank.status, 0, 'stamp must accept a lowering: ' + shrank.stdout);
        const next = JSON.parse(fs.readFileSync(baseline, 'utf8'));
        assert.strictEqual(next.files, 1);
        assert.ok(next.calls >= 1);
    } finally { rm(dir); }
});
test('P20 the committed baseline names the real census, not a stale number', () => {
    const { fsCensus } = scan(ROOT);
    const onDisk = JSON.parse(fs.readFileSync(FS_BASELINE_PATH, 'utf8'));
    assert.strictEqual(onDisk.files, fsCensus.files, 'baseline files drifted from the tree');
    assert.strictEqual(onDisk.calls, fsCensus.calls, 'baseline calls drifted from the tree (stamp a migration in its own commit)');
});

console.log(`\n=== audit-runtime pins: ${passed} passed, ${failed} failed ===\n`);
process.exit(failed ? 1 : 0);
