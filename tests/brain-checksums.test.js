#!/usr/bin/env node
/**
 * Brain checksums pins (vant#594).
 *
 * The claim the issue makes: silent corruption reads as content. These pins
 * build a real tree, corrupt one file's bytes, and prove the manifest names it
 * with both digests. Nothing here touches a real brain: every fixture lives in
 * a `mkdtemp` directory and is removed at the end.
 *
 *   P1-P3   the walk: deterministic order, schema, skip rules (with the
 *           manifest never listing itself)
 *   P4-P8   the five answers: ok, changed, missing (not extra), extra, unchecked
 *   P9      the repair path is explicit: rewrite the manifest, and the new
 *           bytes are accepted (there is no auto-repair)
 *   P10-P11 the manifest digest is content-only, and no absolute path leaks in
 *   P12     this checkout's shipped brain verifies against a manifest computed
 *           from itself, with a real row count
 *   P13     the CLI: 0 on match, 1 on divergence, and --json parses
 *   P14     a manifest for another schema is refused, not half-read
 */

'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const bc = require(path.join(ROOT, 'lib', 'brain-checksums'));
const { sha256 } = require(path.join(ROOT, 'lib', 'hash'));

let passed = 0, failed = 0;
function pin(name, fn) {
    try { fn(); passed++; console.log('  \u2713 ' + name); }
    catch (e) { failed++; console.log('  \u2717 ' + name + ': ' + String((e && e.message) || e).split('\n')[0]); }
}

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'vant-brain-checksums-'));
function tree(name) {
    const dir = path.join(TMP, name);
    fs.mkdirSync(dir, { recursive: true });
    return dir;
}
function write(dir, rel, text) {
    const abs = path.join(dir, rel.split('/').join(path.sep));
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, text);
    return abs;
}
function cli(args, opts = {}) {
    try {
        const out = execFileSync(process.execPath, [path.join(ROOT, 'scripts', 'brain-checksums.js')].concat(args), {
            cwd: opts.cwd || ROOT, encoding: 'utf8', timeout: 30000, stdio: ['ignore', 'pipe', 'pipe']
        });
        return { code: 0, out: String(out) };
    } catch (e) {
        return { code: typeof e.status === 'number' ? e.status : 1, out: String(e.stdout || '') + String(e.stderr || '') };
    }
}

const A = tree('alpha');
write(A, 'creed.md', '# creed\nhold the line\n');
write(A, 'lessons/one.md', 'first lesson\n');
write(A, 'brain.json', JSON.stringify({ name: 'alpha', items: [1, 2, 3] }));
write(A, '.vant-scratch', 'scratch marker\n');
write(A, '.locks/state.lock', 'lock\n');
write(A, 'node_modules/dep/index.js', 'module.exports = 1;\n');
write(A, '.hidden/secret.md', 'dot directory\n');
write(A, 'nested/.cache/blob.bin', 'dot file\n');

// ---------------------------------------------------------------- the walk ---
pin('P1 compute() is deterministic: two runs over one tree are byte-identical', () => {
    const first = bc.compute(A);
    const second = bc.compute(A);
    assert.deepStrictEqual(first.files, second.files);
    assert.strictEqual(bc.manifestDigest(first), bc.manifestDigest(second));
});

pin('P2 rows are sorted by relpath and carry the schema, sha256 and byte count', () => {
    const m = bc.compute(A);
    assert.strictEqual(m.schema, 'vant.brain-checksums/1');
    const rels = m.files.map((r) => r.relpath);
    assert.deepStrictEqual(rels, rels.slice().sort());
    assert.deepStrictEqual(rels, ['brain.json', 'creed.md', 'lessons/one.md']);
    for (const row of m.files) {
        assert.match(row.sha256, /^[0-9a-f]{64}$/);
        assert.strictEqual(row.bytes, fs.statSync(path.join(A, row.relpath)).size);
    }
    assert.strictEqual(m.files[1].sha256, sha256('# creed\nhold the line\n'));
});

pin('P3 the skip rule drops locks, node_modules, dot-dirs and dot-files, and never lists the manifest', () => {
    const rels = bc.compute(A).files.map((r) => r.relpath);
    for (const gone of ['.locks/state.lock', 'node_modules/dep/index.js', '.hidden/secret.md', 'nested/.cache/blob.bin', '.vant-scratch']) {
        assert.ok(!rels.includes(gone), 'listed a skipped path: ' + gone);
    }
    bc.writeManifest(A);
    assert.ok(fs.existsSync(bc.manifestPath(A)), 'writeManifest did not write');
    const after = bc.compute(A).files.map((r) => r.relpath);
    assert.ok(!after.includes(bc.MANIFEST_NAME), 'the manifest listed itself');
    assert.deepStrictEqual(after, rels, 'writing the manifest changed the file list');
});

// ---------------------------------------------------------- the five answers ---
pin('P4 verify() on an untouched tree answers ok with zero counts', () => {
    const manifest = bc.compute(A);
    const r = bc.verify(A, manifest);
    assert.strictEqual(r.ok, true, JSON.stringify(r.counts));
    assert.deepStrictEqual(r.counts, { rows: 3, missing: 0, changed: 0, extra: 0, unchecked: 0 });
});

pin('P5 a corrupted file is CHANGED, named with both digests (the issue\'s claim)', () => {
    const B = tree('corrupt');
    write(B, 'creed.md', '# creed\nhold the line\n');
    write(B, 'lessons/one.md', 'first lesson\n');
    const manifest = bc.compute(B);
    const before = manifest.files.find((r) => r.relpath === 'lessons/one.md').sha256;
    // Flip one byte. This is what a torn write or a bad sector looks like: the
    // file still parses, so nothing downstream would notice.
    fs.writeFileSync(path.join(B, 'lessons/one.md'), 'first lessoN\n');
    const r = bc.verify(B, manifest);
    assert.strictEqual(r.ok, false);
    assert.deepStrictEqual(r.changed.map((c) => c.relpath), ['lessons/one.md']);
    assert.strictEqual(r.changed[0].expected, before);
    assert.strictEqual(r.changed[0].actual, sha256('first lessoN\n'));
    assert.notStrictEqual(r.changed[0].expected, r.changed[0].actual);
});

pin('P6 a file the manifest holds and the disk does not is MISSING, not extra', () => {
    const manifest = bc.compute(A);
    fs.unlinkSync(path.join(A, 'lessons', 'one.md'));
    const r = bc.verify(A, manifest);
    assert.deepStrictEqual(r.missing, ['lessons/one.md']);
    assert.deepStrictEqual(r.extra, [], 'a deleted file was reported as extra');
    assert.strictEqual(r.ok, false);
    write(A, 'lessons/one.md', 'first lesson\n'); // restore for the pins below
});

pin('P7 a file the manifest never saw is EXTRA', () => {
    const manifest = bc.compute(A);
    write(A, 'lessons/two.md', 'a lesson nobody hashed\n');
    const r = bc.verify(A, manifest);
    assert.deepStrictEqual(r.extra, ['lessons/two.md']);
    assert.deepStrictEqual(r.missing, []);
    fs.unlinkSync(path.join(A, 'lessons', 'two.md'));
});

pin('P8 a path that is no longer a regular file is UNCHECKED, named with the reason', () => {
    const C = tree('unchecked');
    write(C, 'item.md', 'content\n');
    const manifest = bc.compute(C);
    fs.unlinkSync(path.join(C, 'item.md'));
    fs.mkdirSync(path.join(C, 'item.md'));
    const r = bc.verify(C, manifest);
    assert.strictEqual(r.ok, false);
    assert.deepStrictEqual(r.unchecked.map((u) => u.relpath), ['item.md']);
    assert.match(r.unchecked[0].reason, /not a regular file/);
    assert.deepStrictEqual(r.missing, [], 'an unreadable path was also counted missing');
});

// ------------------------------------------------------------- the repair ---
pin('P9 the repair path is explicit: rewrite the manifest and the new bytes are accepted', () => {
    const D = tree('repair');
    write(D, 'note.md', 'old bytes\n');
    bc.writeManifest(D);
    const first = bc.readManifest(bc.manifestPath(D));
    fs.writeFileSync(path.join(D, 'note.md'), 'new bytes, on purpose\n');
    assert.strictEqual(bc.verify(D, first).ok, false, 'the edit was not detected at all');
    const second = bc.writeManifest(D);
    assert.notStrictEqual(bc.manifestDigest(second.manifest), bc.manifestDigest(first),
        'the rewrite produced the same manifest digest');
    assert.strictEqual(bc.verify(D, bc.readManifest(bc.manifestPath(D))).ok, true);
});

// ------------------------------------------------- the manifest is portable ---
pin('P10 two trees with the same content have the same manifest digest; one byte of difference changes it', () => {
    const E = tree('same-a');
    const F = tree('same-b');
    for (const dir of [E, F]) {
        write(dir, 'creed.md', 'same\n');
        write(dir, 'sub/x.md', 'same too\n');
    }
    assert.strictEqual(bc.manifestDigest(bc.compute(E)), bc.manifestDigest(bc.compute(F)));
    fs.writeFileSync(path.join(F, 'sub', 'x.md'), 'same too!\n');
    assert.notStrictEqual(bc.manifestDigest(bc.compute(E)), bc.manifestDigest(bc.compute(F)));
});

pin('P11 the manifest carries no absolute path, so it can move with a backup', () => {
    const manifest = bc.compute(A);
    const text = JSON.stringify(manifest);
    assert.ok(text.indexOf(TMP) === -1, 'the manifest leaked the fixture path');
    assert.ok(text.indexOf(os.tmpdir()) === -1, 'the manifest leaked the temp root');
});

// --------------------------------------------------------- this checkout ---
pin('P12 the shipped brain verifies against a manifest computed from itself', () => {
    const shipped = path.join(ROOT, 'models', 'public', 'vant');
    assert.ok(fs.existsSync(shipped), 'models/public/vant is missing');
    const manifest = bc.compute(shipped);
    assert.ok(manifest.files.length > 20, 'the walk read too little: ' + manifest.files.length + ' files');
    const r = bc.verify(shipped, manifest);
    assert.strictEqual(r.ok, true, JSON.stringify(r.counts));
    console.log('      shipped brain: ' + manifest.files.length + ' files, ' +
        manifest.skippedDirs.length + ' skipped dirs, digest ' + bc.manifestDigest(manifest).slice(0, 12));
});

// ------------------------------------------------------------------ the CLI ---
pin('P13 the CLI answers 0 on a match and 1 on a divergence, and --json parses', () => {
    const G = tree('cli');
    write(G, 'a.md', 'one\n');
    const wrote = cli(['write', G]);
    assert.strictEqual(wrote.code, 0, wrote.out);
    const clean = cli(['verify', G]);
    assert.strictEqual(clean.code, 0, clean.out);
    assert.match(clean.out, /BRAIN CHECKSUMS MATCH/);
    fs.writeFileSync(path.join(G, 'a.md'), 'two\n');
    const dirty = cli(['verify', G, '--json']);
    assert.strictEqual(dirty.code, 1, dirty.out);
    const report = JSON.parse(dirty.out);
    assert.strictEqual(report.ok, false);
    assert.deepStrictEqual(report.changed.map((c) => c.relpath), ['a.md']);
    assert.strictEqual(report.counts.changed, 1);
    const skip = cli(['skip', '--json']);
    assert.strictEqual(skip.code, 0, skip.out);
    assert.ok(JSON.parse(skip.out).dirs.some((d) => d.name === '.locks'));
});

pin('P14 a manifest for another schema is refused, not half-read', () => {
    const H = tree('schema');
    write(H, 'a.md', 'x\n');
    const p = path.join(H, 'bad.json');
    fs.writeFileSync(p, JSON.stringify({ schema: 'something/else', files: [] }));
    assert.throws(() => bc.readManifest(p), (e) => e.code === 'E_BRAIN_MANIFEST_INVALID');
    fs.writeFileSync(p, 'not json at all');
    assert.throws(() => bc.readManifest(p), (e) => e.code === 'E_BRAIN_MANIFEST_INVALID');
    assert.throws(() => bc.verify(H, { schema: 'other/1', files: [] }), (e) => e.code === 'E_BRAIN_MANIFEST_INVALID');
});

try { fs.rmSync(TMP, { recursive: true, force: true }); } catch (e) { /* best effort */ }

console.log('\n=== brain checksums: ' + passed + ' passed, ' + failed + ' failed ===');
process.exitCode = failed ? 1 : 0;
