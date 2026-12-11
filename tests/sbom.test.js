#!/usr/bin/env node
/**
 * SBOM pins (vant#538).
 *
 * The document is an artifact other tools consume, so the pins grade the
 * artifact, not the intention: the required CycloneDX fields exist, every purl
 * is one a feed can match, the graph closes over the components it names, the
 * two runs byte-match, and the counting rule (lock entries = components +
 * folded duplicates + problems) is arithmetic anyone can re-run.
 *
 *   S1  the real tree emits a CycloneDX 1.5 document with its required fields
 *   S2  every component carries bom-ref === purl, a type, a name, a version
 *       and a licenses array
 *   S3  a scoped name is percent-encoded (`pkg:npm/%40babel/core@…`), so the
 *       '@' after pkg:npm/ is never mistaken for the version separator
 *   S4  two CLI runs on this tree are byte-identical (no clock, no map order)
 *   S5  no `timestamp` anywhere: a clock in a compared artifact is drift
 *   S6  the serial is derived from the content: a version bump changes it
 *   S7  lock entries === components + folded nested duplicates + problems
 *   S8  the root component's edges name the four shipped dependencies
 *   S9  a nested duplicate resolves to the copy Node would pick, not to the
 *       top-level one (the graph is resolution-order aware)
 *   S10 a lock entry with no version is a typed refusal (exit 1), named
 *   S11 a licence pointer becomes NOASSERTION, counted, and does NOT fail
 *   S12 the installed-tree check reads node_modules and says what it found
 *   S13 `--out` writes the file and `--check` passes on it
 *   S14 `--check` fails on drift and names the first differing line
 *   S15 `--check` fails when the committed copy is missing
 *   S16 every graph edge points at a component the document contains
 *
 * Run: node tests/sbom.test.js
 */

'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const SCRIPT = path.join(ROOT, 'scripts', 'sbom.js');
const sbom = require(SCRIPT);

let passed = 0;
let failed = 0;
function pin(name, fn) {
    try {
        fn();
        passed++;
        console.log('  ✓ ' + name);
    } catch (e) {
        failed++;
        console.log('  ✗ ' + name + ': ' + String((e && e.message) || e).split('\n')[0]);
    }
}

function run(args, opts = {}) {
    try {
        const out = execFileSync(process.execPath, [SCRIPT].concat(args), {
            cwd: ROOT,
            encoding: 'utf8',
            timeout: 60000,
            env: Object.assign({}, process.env, { VANT_BRAIN: '' }, opts.env || {})
        });
        return { code: 0, out };
    } catch (e) {
        return { code: typeof e.status === 'number' ? e.status : 1, out: String(e.stdout || ''), err: String(e.stderr || '') };
    }
}

const realLock = JSON.parse(fs.readFileSync(path.join(ROOT, 'package-lock.json'), 'utf8'));
const real = sbom.build(realLock, { root: ROOT });
const realText = sbom.render(real);

console.log('\nSBOM pins (vant#538)\n');

// ---------------------------------------------------------------- real tree ---

pin('S1 the real tree emits a CycloneDX 1.5 document with its required fields', () => {
    const d = real.bom;
    assert.strictEqual(d.bomFormat, 'CycloneDX');
    assert.strictEqual(d.specVersion, '1.5');
    assert.match(d.serialNumber, /^urn:uuid:[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    assert.strictEqual(d.version, 1);
    assert.ok(d.metadata && d.metadata.component && d.metadata.component.purl, 'metadata.component.purl is missing');
    assert.ok(Array.isArray(d.components) && d.components.length > 100, 'too few components: ' + d.components.length);
    assert.ok(Array.isArray(d.dependencies) && d.dependencies.length > 100, 'too few dependency rows: ' + d.dependencies.length);
});

pin('S2 every component carries bom-ref === purl, a type, a name, a version and a licenses array', () => {
    const bad = real.bom.components.filter((c) => !c['bom-ref'] || c['bom-ref'] !== c.purl || c.type !== 'library'
        || !c.name || !c.version || !Array.isArray(c.licenses) || !c.licenses.length);
    assert.deepStrictEqual(bad.map((c) => c.name), [], 'components missing a required field');
});

pin('S3 a scoped name is percent-encoded in its purl', () => {
    assert.strictEqual(sbom.purlOf('@babel/core', '7.1.0'), 'pkg:npm/%40babel/core@7.1.0');
    assert.strictEqual(sbom.purlOf('yaml', '2.9.1'), 'pkg:npm/yaml@2.9.1');
    const scoped = real.bom.components.filter((c) => c.purl.indexOf('pkg:npm/@') === 0);
    assert.deepStrictEqual(scoped.map((c) => c.purl), [], 'a purl carries a bare @ after pkg:npm/');
    const one = real.bom.components.find((c) => c.purl.indexOf('pkg:npm/%40babel/') === 0);
    assert.ok(one, 'no scoped @babel component was found to grade');
    assert.ok(one.group === '@babel' && one.name === 'code-frame', 'a scoped component keeps its group and bare name');
});

pin('S4 two CLI runs on this tree are byte-identical', () => {
    const a = run(['--json']);
    const b = run(['--json']);
    assert.strictEqual(a.code, 0, 'the first run exited ' + a.code + ': ' + (a.err || '').slice(0, 300));
    assert.strictEqual(b.code, 0, 'the second run exited ' + b.code);
    assert.strictEqual(a.out, b.out, 'the two runs differ');
    assert.strictEqual(a.out, realText, 'the CLI output differs from the in-process render');
});

pin('S5 no timestamp anywhere in the document', () => {
    assert.strictEqual(realText.indexOf('timestamp'), -1, 'a clock reached the artifact');
    assert.strictEqual(realText.indexOf('generatedAt'), -1, 'a clock reached the artifact');
});

pin('S6 the serial is derived from the content, not the clock', () => {
    const same = sbom.build(realLock, { root: ROOT });
    assert.strictEqual(same.bom.serialNumber, real.bom.serialNumber, 'an identical tree produced a different serial');
    const bumped = JSON.parse(JSON.stringify(realLock));
    const firstKey = Object.keys(bumped.packages).find((k) => k !== '');
    bumped.packages[firstKey].version = String(bumped.packages[firstKey].version) + '-pinned';
    const changed = sbom.build(bumped, { root: ROOT });
    assert.notStrictEqual(changed.bom.serialNumber, real.bom.serialNumber, 'a changed version kept the same serial');
});

pin('S7 lock entries === components + folded nested duplicates + problems', () => {
    const counts = new Map();
    for (const key of Object.keys(realLock.packages)) {
        if (key === '') continue;
        const pkg = realLock.packages[key] || {};
        const name = sbom.keyParts(key).name;
        const id = name + '@' + (pkg.version || '');
        counts.set(id, (counts.get(id) || 0) + 1);
    }
    const folded = [...counts.values()].reduce((n, c) => n + (c - 1), 0);
    assert.strictEqual(real.stats.folded, folded, 'the folded-duplicate count is not the duplicate count');
    assert.strictEqual(real.stats.components + real.stats.folded + real.problems.length, real.stats.lockEntries,
        'the arithmetic does not close: components + folded + problems !== lock entries');
    assert.ok(real.stats.components > 0 && real.stats.lockEntries > 0, 'the counts are empty');
});

pin('S8 the root component depends on the four shipped dependencies', () => {
    const rootRow = real.bom.dependencies.find((d) => d.ref === real.bom.metadata.component.purl);
    assert.ok(rootRow, 'no dependency row for the root component');
    const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
    for (const name of Object.keys(pkg.dependencies)) {
        const version = realLock.packages['node_modules/' + name].version;
        assert.ok(rootRow.dependsOn.indexOf(sbom.purlOf(name, version)) !== -1,
            'the root does not depend on ' + name + '@' + version + ': ' + JSON.stringify(rootRow.dependsOn));
    }
});

pin('S16 every graph edge points at a component the document contains', () => {
    const refs = new Set(real.bom.components.map((c) => c['bom-ref']));
    refs.add(real.bom.metadata.component.purl);
    const dangling = [];
    for (const row of real.bom.dependencies) {
        if (!refs.has(row.ref)) dangling.push('row ' + row.ref);
        for (const dep of row.dependsOn) if (!refs.has(dep)) dangling.push(row.ref + ' -> ' + dep);
    }
    assert.deepStrictEqual(dangling, [], 'edges to refs the document does not describe');
});

// ------------------------------------------------------------------ fixture ---

function fixture(packages, opts = {}) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sbom-'));
    const lock = { name: 'fixture-app', version: '1.0.0', lockfileVersion: 3, packages: Object.assign({ '': { name: 'fixture-app', version: '1.0.0', dependencies: opts.rootDeps || {} } }, packages) };
    fs.writeFileSync(path.join(dir, 'package-lock.json'), JSON.stringify(lock, null, 2));
    if (opts.dirs) {
        for (const rel of opts.dirs) fs.mkdirSync(path.join(dir, rel), { recursive: true });
    }
    return { dir, lock };
}

pin('S9 a nested duplicate resolves to the copy Node would pick', () => {
    const { dir, lock } = fixture({
        'node_modules/a': { version: '1.0.0', license: 'MIT', dependencies: { b: '^2.0.0' } },
        'node_modules/a/node_modules/b': { version: '2.0.0', license: 'MIT' },
        'node_modules/b': { version: '1.0.0', license: 'MIT' }
    }, { rootDeps: { a: '^1.0.0', b: '^1.0.0' } });
    const r = sbom.build(lock, { root: dir, readDir: () => true });
    const rootRow = r.bom.dependencies.find((d) => d.ref === 'pkg:npm/fixture-app@1.0.0');
    const aRow = r.bom.dependencies.find((d) => d.ref === 'pkg:npm/a@1.0.0');
    assert.deepStrictEqual(rootRow.dependsOn.sort(), ['pkg:npm/a@1.0.0', 'pkg:npm/b@1.0.0']);
    assert.deepStrictEqual(aRow.dependsOn, ['pkg:npm/b@2.0.0'], 'a resolved b to the top-level copy');
    const folded = r.bom.components.filter((c) => c.name === 'b');
    assert.strictEqual(folded.length, 2, 'both b versions must stay as separate component identities');
    fs.rmSync(dir, { recursive: true, force: true });
});

pin('S10 a lock entry with no version is a typed refusal (exit 1) and is named', () => {
    const { dir, lock } = fixture({ 'node_modules/nover': { license: 'MIT' } });
    const r = sbom.build(lock, { root: dir, readDir: () => false });
    assert.strictEqual(r.problems.length, 1, 'the unidentifiable package was not reported');
    assert.strictEqual(r.problems[0].key, 'node_modules/nover');
    const out = run(['--root', dir]);
    assert.strictEqual(out.code, 1, 'the CLI exited ' + out.code + ' instead of 1');
    assert.ok(out.out.indexOf('nover') !== -1, 'the refusal did not name the package: ' + out.out.slice(-300));
    fs.rmSync(dir, { recursive: true, force: true });
});

pin('S11 a licence pointer becomes NOASSERTION, is counted, and does not fail', () => {
    const { dir, lock } = fixture({
        'node_modules/pointer': { version: '1.0.0', license: 'SEE LICENSE IN LICENSE' },
        'node_modules/plain': { version: '1.0.0', license: 'ISC' }
    });
    const r = sbom.build(lock, { root: dir, readDir: () => false });
    const p = r.bom.components.find((c) => c.name === 'pointer');
    assert.deepStrictEqual(p.licenses, [{ license: { name: 'NOASSERTION' } }]);
    assert.strictEqual(r.stats.noassertion, 1, 'the NOASSERTION count is not 1');
    const q = r.bom.components.find((c) => c.name === 'plain');
    assert.deepStrictEqual(q.licenses, [{ license: { id: 'ISC' } }]);
    const out = run(['--root', dir]);
    assert.strictEqual(out.code, 0, 'a licence gap must not be a refusal (exit ' + out.code + ')');
    assert.ok(out.out.indexOf('NOASSERTION licenses (1') !== -1, 'the count was not printed: ' + out.out.slice(-300));
    fs.rmSync(dir, { recursive: true, force: true });
});

pin('S12 the installed-tree check reads node_modules and reports what it found', () => {
    const { dir, lock } = fixture({
        'node_modules/present': { version: '1.0.0', license: 'MIT' },
        'node_modules/absent': { version: '1.0.0', license: 'MIT' }
    }, { dirs: ['node_modules/present'] });
    const r = sbom.build(lock, { root: dir });
    assert.strictEqual(r.stats.installed, 1, 'installed count is ' + r.stats.installed + ', not 1');
    const present = r.bom.components.find((c) => c.name === 'present');
    const absent = r.bom.components.find((c) => c.name === 'absent');
    assert.deepStrictEqual(present.properties.find((x) => x.name === 'vant:installed'), { name: 'vant:installed', value: 'true' });
    assert.deepStrictEqual(absent.properties.find((x) => x.name === 'vant:installed'), { name: 'vant:installed', value: 'false' });
    fs.rmSync(dir, { recursive: true, force: true });
});

pin('S13 --out writes the file and --check passes on it', () => {
    const { dir } = fixture({ 'node_modules/x': { version: '1.0.0', license: 'MIT' } });
    const out = path.join(dir, 'sbom', 'fixture.cdx.json');
    const w = run(['--root', dir, '--out', out]);
    assert.strictEqual(w.code, 0, 'the write failed: ' + (w.err || w.out).slice(0, 300));
    assert.ok(fs.existsSync(out), 'nothing was written');
    const c = run(['--root', dir, '--check', '--out', out]);
    assert.strictEqual(c.code, 0, '--check failed on a fresh copy: ' + (c.err || c.out).slice(0, 300));
    assert.ok(/SBOM: PASS/.test(c.out), 'no pass line: ' + c.out.slice(0, 200));
    fs.rmSync(dir, { recursive: true, force: true });
});

pin('S14 --check fails on drift and names the first differing line', () => {
    const { dir } = fixture({ 'node_modules/x': { version: '1.0.0', license: 'MIT' } });
    const out = path.join(dir, 'fixture.cdx.json');
    run(['--root', dir, '--out', out]);
    const doc = JSON.parse(fs.readFileSync(out, 'utf8'));
    doc.components[0].version = '9.9.9';
    fs.writeFileSync(out, JSON.stringify(doc, null, 2) + '\n');
    const c = run(['--root', dir, '--check', '--out', out]);
    assert.strictEqual(c.code, 1, 'a drifted copy passed (exit ' + c.code + ')');
    assert.ok(/is STALE \(first drift at line \d+\)/.test(c.err), 'the drift was not named: ' + c.err.slice(0, 300));
    fs.rmSync(dir, { recursive: true, force: true });
});

pin('S15 --check fails when the committed copy is missing', () => {
    const { dir } = fixture({ 'node_modules/x': { version: '1.0.0', license: 'MIT' } });
    const c = run(['--root', dir, '--check', '--out', path.join(dir, 'absent.cdx.json')]);
    assert.strictEqual(c.code, 1, 'a missing copy passed (exit ' + c.code + ')');
    assert.ok(/is missing/.test(c.err), 'the message does not say it is missing: ' + c.err.slice(0, 300));
    fs.rmSync(dir, { recursive: true, force: true });
});

console.log('\n=== SBOM pins: ' + passed + ' passed, ' + failed + ' failed ===\n');
process.exitCode = failed ? 1 : 0;
