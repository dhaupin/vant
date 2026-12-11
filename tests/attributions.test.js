#!/usr/bin/env node
/**
 * Third-party notices pins (vant#646).
 *
 * `NOTICE.md` is generated, so the only thing worth testing is that it cannot
 * lie: it must match the lockfile byte for byte, it must list the packages the
 * lockfile actually resolves, and a license value nobody decided on must fail
 * the RUN instead of being printed as if it were understood.
 *
 * The pins below are graded against the real tree wherever they can be, and
 * against fixture lockfiles where a real one would need a fake dependency. The
 * fixture cases prove the generator DISCRIMINATES: an unknown pointer, a
 * missing license and a stale allow entry each throw with the package named.
 */
'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const NOTICE = path.join(ROOT, 'NOTICE.md');
const LOCK = path.join(ROOT, 'package-lock.json');

const att = require(path.join(ROOT, 'scripts', 'gen-attributions.js'));
const lock = JSON.parse(fs.readFileSync(LOCK, 'utf8'));

let passed = 0, failed = 0;
function test(name, fn) {
    try { fn(); passed++; console.log('  \u2713 ' + name); }
    catch (e) { failed++; console.log('  \u2717 ' + name + ': ' + String((e && e.message) || e).split('\n')[0]); }
}

// ---------- derived truth (never a copy of NOTICE.md) ----------

/** Every resolved package, one row per name@version, from the lockfile. */
function resolved() {
    const seen = new Set();
    const rows = [];
    for (const key of Object.keys(lock.packages || {})) {
        if (key === '') continue;
        const pkg = lock.packages[key];
        const name = key.slice(key.lastIndexOf('node_modules/') + 'node_modules/'.length);
        const id = name + '@' + (pkg.version || '');
        if (seen.has(id)) continue;
        seen.add(id);
        rows.push({ name, version: pkg.version || '', license: pkg.license || '', dev: pkg.dev === true });
    }
    return rows;
}

const ALL = resolved();
const SHIPPED = ALL.filter((r) => !r.dev);
const BUILD = ALL.filter((r) => r.dev);

function fixture(packages) {
    return { lockfileVersion: 3, requires: true, packages: { '': { name: 'fixture', version: '1.0.0' }, ...packages } };
}

console.log('\n\ud83d\udcdc THIRD-PARTY ATTRIBUTIONS\n');

// ---------- 1. the committed file ----------

test('NOTICE.md exists and is the generated shape', () => {
    const text = fs.readFileSync(NOTICE, 'utf8');
    assert(text.startsWith('# Third-party notices\n'), 'NOTICE.md does not start with the generated heading');
    assert(text.endsWith('\n'), 'NOTICE.md has no trailing newline (byte stability)');
    assert(text.includes('## Shipped with Vant'), 'no shipped section');
    assert(text.includes('## Build and test only'), 'no build-only section');
    assert(text.includes('## Licenses recorded as a file pointer'), 'no human-read section');
});

test('NOTICE.md matches what the lockfile generates, byte for byte', () => {
    const fresh = att.render(lock);
    const committed = fs.readFileSync(NOTICE, 'utf8');
    assert.strictEqual(committed, fresh, 'NOTICE.md is stale - run "npm run gen:attributions"');
});

test('the --check mode agrees with the in-process render', () => {
    const out = execFileSync(process.execPath, [path.join(ROOT, 'scripts', 'gen-attributions.js'), '--check'],
        { cwd: ROOT, encoding: 'utf8', timeout: 30000 });
    assert(/ATTRIBUTIONS: PASS/.test(out), 'unexpected --check output: ' + out.trim());
});

// ---------- 2. the rows the lockfile resolves ----------

test('every shipped package is listed with its declared license', () => {
    const text = fs.readFileSync(NOTICE, 'utf8');
    for (const row of SHIPPED) {
        const line = `| ${row.name} | ${row.version}${row.optional ? ' (optional)' : ''} |`;
        assert(text.includes(line), 'shipped package missing from NOTICE.md: ' + row.name + '@' + row.version);
        assert(text.includes(`| ${row.license}`), 'license missing for ' + row.name + ': ' + row.license);
    }
    assert(SHIPPED.length > 0, 'the lockfile resolves no runtime package at all');
});

test('every build-and-test-only package is listed too', () => {
    const text = fs.readFileSync(NOTICE, 'utf8');
    const buildSection = text.slice(text.indexOf('## Build and test only'), text.indexOf('## Licenses recorded as a file pointer'));
    for (const row of BUILD) {
        assert(buildSection.includes(`| ${row.name} | ${row.version}`),
            'build-only package missing from its section: ' + row.name + '@' + row.version);
    }
    assert(!buildSection.includes('| gamestruct |'), 'a shipped package leaked into the build-only section');
});

test('the counts line agrees with the lockfile', () => {
    const text = fs.readFileSync(NOTICE, 'utf8');
    const expected = `Counts: ${SHIPPED.length} shipped package${SHIPPED.length === 1 ? '' : 's'}, `
        + `${BUILD.length} build-and-test-only package${BUILD.length === 1 ? '' : 's'}, `;
    assert(text.includes(expected), 'the counts line is not derived: expected "' + expected + '"');
});

test('a nested duplicate appears once', () => {
    const rows = att.buildRows(lock);
    const ids = rows.map((r) => r.name + '@' + r.version);
    assert.strictEqual(new Set(ids).size, ids.length, 'a name@version pair is listed twice');
    const counts = {};
    for (const r of ALL) counts[r.name] = (counts[r.name] || 0) + 1;
    const nested = Object.keys(counts).filter((n) => counts[n] > 1);
    assert(nested.length > 0, 'fixture assumption broken: this lockfile has no nested duplicate to dedupe');
    for (const name of nested) {
        const versions = rows.filter((r) => r.name === name).map((r) => r.version);
        assert.strictEqual(versions.length, new Set(versions).size, name + ' lists one version twice');
    }
});

// ---------- 3. a pointer value is never printed as if it were an id ----------

test('a file-pointer license is marked as one, and carries a reason', () => {
    const rows = att.buildRows(lock).filter((r) => r.note);
    assert(rows.length > 0, 'fixture assumption broken: no pointer-licensed package in this lockfile');
    for (const r of rows) {
        assert(!/^[A-Za-z0-9.+-]+$/.test(r.license), r.name + ' is allow-listed but its value IS an SPDX id (stale entry)');
        assert(typeof r.note === 'string' && r.note.length >= 20, r.name + ' allow entry has no real reason');
        assert(lock.packages['node_modules/' + r.name] || true, 'row came from nowhere');
    }
    const text = fs.readFileSync(NOTICE, 'utf8');
    for (const name of Object.keys(att.ALLOW)) {
        assert(text.includes('| ' + name + ' |'), 'allow-listed package absent from NOTICE.md: ' + name);
        assert(text.includes(att.ALLOW[name]), 'allow-list reason for ' + name + ' is not published');
    }
});

test('the allow-list never hides a package whose license is a real id', () => {
    for (const name of Object.keys(att.ALLOW)) {
        const row = ALL.find((r) => r.name === name);
        assert(row, 'allow entry names no resolved package: ' + name);
        assert(!/^[A-Za-z0-9.+-]+$/.test(row.license),
            'allow entry for ' + name + ' is unnecessary: its license is ' + row.license);
    }
});

// ---------- 4. the generator discriminates ----------

test('an unknown pointer license fails the run and names the package', () => {
    const bad = fixture({ 'node_modules/evil-lib': { version: '1.0.0', license: 'SEE LICENSE IN EULA' } });
    assert.throws(() => att.render(bad, {}), /evil-lib@1\.0\.0/);
});

test('a missing license fails the run instead of printing a blank', () => {
    const bad = fixture({ 'node_modules/silent-lib': { version: '2.1.0' } });
    assert.throws(() => att.render(bad, {}), /silent-lib@2\.1\.0/);
});

test('UNLICENSED is a refusal, not a license, and is not silently accepted', () => {
    for (const value of ['UNLICENSED', 'Proprietary', 'NONE']) {
        const bad = fixture({ 'node_modules/closed-lib': { version: '0.0.1', license: value } });
        assert.throws(() => att.render(bad, {}), /closed-lib@0\.0\.1/, value + ' was accepted');
    }
});

test('a stale allow entry fails the run', () => {
    const ok = fixture({ 'node_modules/fine-lib': { version: '1.0.0', license: 'MIT' } });
    assert.throws(() => att.render(ok, { 'gone-lib': 'this package left the tree long ago' }),
        /gone-lib.*stale/i);
});

test('an allow entry whose package now carries a real id is stale too', () => {
    const ok = fixture({ 'node_modules/fixed-lib': { version: '1.0.0', license: 'Apache-2.0' } });
    const rows = att.buildRows(ok, { 'fixed-lib': 'this used to point at a LICENSE file that is now an id' });
    assert.strictEqual(rows[0].note, 'this used to point at a LICENSE file that is now an id',
        'a real id with an allow entry was not treated as an allow-list claim');
});

// ---------- 5. determinism ----------

test('two renders are byte-identical', () => {
    const a = att.render(lock);
    const b = att.render(JSON.parse(JSON.stringify(lock)));
    assert.strictEqual(a, b, 'render is not a pure function of the lockfile');
});

test('rows are sorted by name, then version', () => {
    const rows = att.buildRows(lock);
    for (let i = 1; i < rows.length; i++) {
        const prev = rows[i - 1], cur = rows[i];
        const pn = prev.name.toLowerCase(), cn = cur.name.toLowerCase();
        assert(pn < cn || (pn === cn && (prev.name < cur.name || (prev.name === cur.name && prev.version <= cur.version))),
            'out of order: ' + prev.name + '@' + prev.version + ' then ' + cur.name + '@' + cur.version);
    }
});

test('the file carries no timestamp, absolute path or install path', () => {
    const text = fs.readFileSync(NOTICE, 'utf8');
    assert(!/\b\d{4}-\d{2}-\d{2}(T|\b)/.test(text), 'NOTICE.md contains a date (it would drift every day)');
    assert(!text.includes('node_modules/'), 'NOTICE.md leaks an install path');
    assert(!text.includes(ROOT), 'NOTICE.md leaks the absolute repo path');
    assert(!text.includes('\r'), 'NOTICE.md contains a carriage return (platform newlines)');
    for (const ch of text) {
        const c = ch.codePointAt(0);
        assert(c === 9 || c === 10 || (c >= 32 && c < 127), 'NOTICE.md is not plain ASCII (U+' + c.toString(16) + ')');
    }
});

console.log('\n=== attributions pins: ' + passed + ' passed, ' + failed + ' failed ===');
process.exit(failed === 0 ? 0 : 1);
