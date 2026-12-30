#!/usr/bin/env node
/**
 * Wave v22 hunt pins (T1248-VANT-4AKC8).
 *
 * Four input-boundary bugs found in unowned library/script helpers:
 *
 *   H1  brain-checksums verify trusted a manifest relpath like `../outside.txt`
 *       and read/hashed a file outside the tree, reporting a clean match.
 *   H2  brain-checksums CLI consumed `--json` as the missing value of
 *       `--manifest` and wrote a manifest file named `--json` in the cwd;
 *       `skip` also silently ignored a tree/--manifest argument.
 *   H3  artifact-digest consumed `--json` as the missing value of `--out` and
 *       wrote a file named `--json`; extra positionals and wrong-command flags
 *       were silently ignored.
 *   H4  release-dir-verify threw an uncaught EISDIR when SHA256SUMS or notes.md
 *       was a directory, instead of answering findings / JSON with exit 1.
 *   H5  brain.saveFile left the corpus cache stale for the next loadCorpus()
 *       in the same process; a saved file must be visible immediately.
 *
 * Run: VANT_GATE_STRICT=0 VANT_GATE_QUIET=1 node tests/wave-v22-hunt.test.js
 */

'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'vant-v22-hunt-'));
process.once('exit', () => {
    try { fs.rmSync(TMP, { recursive: true, force: true }); } catch (e) { /* best effort */ }
});

let passed = 0;
let failed = 0;
const failures = [];

function check(name, fn) {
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

function run(script, args, cwd) {
    const r = spawnSync(process.execPath, [path.join(ROOT, script), ...args], {
        cwd,
        encoding: 'utf8',
        timeout: 60000,
        killSignal: 'SIGKILL'
    });
    return {
        code: r.status,
        signal: r.signal,
        stdout: String(r.stdout || ''),
        stderr: String(r.stderr || ''),
        out: String(r.stdout || '') + String(r.stderr || '')
    };
}

function subdir(name) {
    const dir = path.join(TMP, name);
    fs.mkdirSync(dir, { recursive: true });
    return dir;
}

console.log('\nT1248-VANT-4AKC8 wave v22 hunt pins\n');

check('H1 brain-checksums refuses a manifest relpath that escapes the tree', () => {
    const bc = require(path.join(ROOT, 'lib', 'brain-checksums'));
    const tree = subdir('h1-tree');
    fs.writeFileSync(path.join(tree, 'real.md'), 'inside\n');
    const outside = path.join(TMP, 'h1-outside.txt');
    fs.writeFileSync(outside, 'secret outside\n');
    const bytes = fs.readFileSync(outside);
    const sha = require(path.join(ROOT, 'lib', 'hash')).sha256(bytes);
    const bad = {
        schema: 'vant.brain-checksums/1',
        files: [{ relpath: '../h1-outside.txt', sha256: sha, bytes: bytes.length }]
    };

    let threw = null;
    try {
        bc.verify(tree, bad);
    } catch (e) {
        threw = e;
    }
    assert.ok(threw, 'verify accepted a ../ relpath and read outside the tree');
    assert.strictEqual(threw.code, 'E_BRAIN_MANIFEST_INVALID', 'wrong refusal code: ' + threw.code);

    const badFile = path.join(TMP, 'h1-manifest.json');
    fs.writeFileSync(badFile, JSON.stringify(bad));
    let readThrew = null;
    try {
        bc.readManifest(badFile);
    } catch (e) {
        readThrew = e;
    }
    assert.ok(readThrew && readThrew.code === 'E_BRAIN_MANIFEST_INVALID', 'readManifest accepted ../ relpath');

    const abs = Object.assign({}, bad, {
        files: [{ relpath: outside, sha256: sha, bytes: bytes.length }]
    });
    assert.throws(() => bc.verify(tree, abs), (e) => e && e.code === 'E_BRAIN_MANIFEST_INVALID',
        'verify accepted an absolute relpath');

    // Control: a genuine manifest still verifies clean.
    bc.writeManifest(tree);
    const good = bc.readManifest(bc.manifestPath(tree));
    const report = bc.verify(tree, good);
    assert.strictEqual(report.ok, true, 'legitimate manifest no longer verifies: ' + JSON.stringify(report.counts));
});

check('H2 brain-checksums refuses missing --manifest values and skip arguments before writing', () => {
    const tree = subdir('h2-tree');
    fs.writeFileSync(path.join(tree, 'a.md'), 'a\n');
    const cwd = subdir('h2-cwd');

    const missing = run('scripts/brain-checksums.js', ['write', tree, '--manifest'], cwd);
    assert.strictEqual(missing.code, 2, 'missing --manifest value exited ' + missing.code + ': ' + missing.out);
    assert.ok(/--manifest needs a file path/.test(missing.stderr), 'missing value not named: ' + missing.out);
    assert.ok(/Usage:/.test(missing.stderr), 'no usage next step: ' + missing.out);

    const flagAsValue = run('scripts/brain-checksums.js', ['write', tree, '--manifest', '--json'], cwd);
    assert.strictEqual(flagAsValue.code, 2, '--manifest consumed --json and exited ' + flagAsValue.code + ': ' + flagAsValue.out);
    assert.ok(/--manifest needs a file path/.test(flagAsValue.stderr), 'flag-as-value not named: ' + flagAsValue.out);
    assert.ok(!fs.existsSync(path.join(cwd, '--json')), 'refusal wrote a manifest file named --json');
    assert.ok(!fs.existsSync(path.join(tree, '.brain-checksums.json')), 'refusal wrote the default manifest');

    const skip = run('scripts/brain-checksums.js', ['skip', tree, '--manifest', 'x.json'], cwd);
    assert.strictEqual(skip.code, 2, 'skip with extra args exited ' + skip.code + ': ' + skip.out);
    assert.ok(/Usage:/.test(skip.stderr), 'skip refusal has no usage next step: ' + skip.out);
});

check('H3 artifact-digest refuses flag-as-value, extra positionals and wrong-command flags', () => {
    const art = subdir('h3-art');
    fs.writeFileSync(path.join(art, 'x.bin'), 'x');
    const cwd = subdir('h3-cwd');

    const outFlag = run('scripts/artifact-digest.js', ['manifest', art, '--out', '--json'], cwd);
    assert.strictEqual(outFlag.code, 2, '--out consumed --json and exited ' + outFlag.code + ': ' + outFlag.out);
    assert.ok(/--out needs a file path/.test(outFlag.stderr), 'missing --out value not named: ' + outFlag.out);
    assert.ok(!fs.existsSync(path.join(cwd, '--json')), 'refusal wrote a file named --json');

    const onlyFlag = run('scripts/artifact-digest.js', ['manifest', art, '--only', '--json'], cwd);
    assert.strictEqual(onlyFlag.code, 2, '--only consumed --json and exited ' + onlyFlag.code + ': ' + onlyFlag.out);
    assert.ok(/--only needs a relative path/.test(onlyFlag.stderr), 'missing --only value not named: ' + onlyFlag.out);

    const extra = run('scripts/artifact-digest.js', ['manifest', art, 'extra'], cwd);
    assert.strictEqual(extra.code, 2, 'manifest ignored an extra positional: ' + extra.out);

    const wrongFlag = run('scripts/artifact-digest.js', ['manifest', art, '--strict'], cwd);
    assert.strictEqual(wrongFlag.code, 2, 'manifest accepted verify-only --strict: ' + wrongFlag.out);

    const manifestPath = path.join(TMP, 'h3-manifest.sha256');
    fs.writeFileSync(manifestPath, '0'.repeat(64) + '  x.bin\n');
    const verifyExtra = run('scripts/artifact-digest.js', ['verify', art, manifestPath, 'extra'], cwd);
    assert.strictEqual(verifyExtra.code, 2, 'verify ignored an extra positional: ' + verifyExtra.out);
    const verifyOut = run('scripts/artifact-digest.js', ['verify', art, manifestPath, '--out', 'm.txt'], cwd);
    assert.strictEqual(verifyOut.code, 2, 'verify accepted manifest-only --out: ' + verifyOut.out);
});

check('H4 release-dir-verify reports unreadable sums/notes instead of crashing', () => {
    const rel = subdir('h4-release');
    fs.mkdirSync(path.join(rel, 'SHA256SUMS'));
    fs.mkdirSync(path.join(rel, 'notes.md'));

    const r = run('scripts/release-dir-verify.js', [rel, '--json', '--version', '0.8.6'], ROOT);
    assert.strictEqual(r.code, 1, 'expected exit 1 finding, got ' + r.code + ': ' + r.out.slice(0, 400));
    assert.ok(!/\n\s+at\s+/.test(r.out), 'unreadable inputs leaked a stack trace: ' + r.out.slice(0, 400));
    let parsed = null;
    try { parsed = JSON.parse(r.stdout); } catch (e) { parsed = null; }
    assert.ok(parsed && Array.isArray(parsed.findings), '--json did not return a finding document: ' + r.out.slice(0, 400));
    const codes = parsed.findings.map((f) => f.code);
    assert.ok(codes.includes('F_SUMS_UNREADABLE'), 'missing F_SUMS_UNREADABLE: ' + JSON.stringify(codes));
    assert.ok(codes.includes('F_NOTES_UNREADABLE'), 'missing F_NOTES_UNREADABLE: ' + JSON.stringify(codes));
});

check('H5 brain.saveFile invalidates the corpus cache for the next loadCorpus()', () => {
    const dir = subdir('h5-brain');
    fs.mkdirSync(path.join(dir, 'models', 'private', 'vant'), { recursive: true });
    fs.mkdirSync(path.join(dir, 'models', 'public', 'vant'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'models', 'state.json'),
        JSON.stringify({ currentBrain: 'vant', stack: ['vant'], mode: 'dual' }));
    fs.writeFileSync(path.join(dir, 'models', 'public', 'vant', 'note.md'), '# Note\n\nold text\n');

    const code = [
        'const path = require("path");',
        'const brain = require(' + JSON.stringify(path.join(ROOT, 'lib', 'brain')) + ');',
        '(async () => {',
        '  const before = await brain.loadCorpus();',
        '  const oldSeen = JSON.stringify(before).includes("old text");',
        '  const save = await brain.saveFile("models/public/vant/note.md", "# Note\\n\\nnew text\\n", { format: "md" });',
        '  const after = await brain.loadCorpus();',
        '  const newSeen = JSON.stringify(after).includes("new text");',
        '  console.log("H5=" + JSON.stringify({ save, oldSeen, newSeen }));',
        '})().catch((e) => { console.error(e.stack || e); process.exit(1); });'
    ].join('\n');
    const r = spawnSync(process.execPath, ['-e', code], {
        cwd: dir,
        env: Object.assign({}, process.env, { VANT_GATE_STRICT: '0', VANT_GATE_QUIET: '1' }),
        encoding: 'utf8',
        timeout: 30000,
        killSignal: 'SIGKILL'
    });
    assert.strictEqual(r.status, 0, 'H5 child failed: ' + String(r.stderr || '').slice(-400));
    const m = /H5=(\{.*\})/.exec(String(r.stdout || ''));
    assert.ok(m, 'H5 child printed no result: ' + String(r.stdout || '').slice(-300));
    const data = JSON.parse(m[1]);
    assert.strictEqual(data.oldSeen, true, 'fixture corpus did not contain the old file');
    assert.ok(!data.save || !data.save.error, 'saveFile refused: ' + JSON.stringify(data.save));
    assert.strictEqual(data.newSeen, true, 'loadCorpus returned the stale cached corpus after saveFile');
});

console.log('\n=== T1248-VANT-4AKC8 wave v22 hunt: ' + passed + ' passed, ' + failed + ' failed ===\n');
if (failed) {
    for (const f of failures) console.log('  - ' + f);
    process.exit(1);
}
