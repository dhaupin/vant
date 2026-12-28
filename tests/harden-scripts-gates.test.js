#!/usr/bin/env node
/**
 * Scripts gate hardening pins (T1102-VANT-T3VR0).
 *
 * Measured gaps in the repo gates, each pinned against the old behavior:
 *
 *   WH1  web headers: check-web-headers.js looped a hardcoded three-name list,
 *        so a new web/<app> shell shipped unreviewed. Discovery now includes
 *        every web/<dir> with index.html or public/_headers.
 *   WH2  web headers: a `/index.html`-only _headers file was accepted as the
 *        HTML rule; it does not cover `/` (the shell route). Only `/*` counts.
 *   WH3  web headers: off-origin tag scanning required quoted src/href and an
 *        exact rel="stylesheet"; unquoted HTML attributes and rel token lists
 *        (rel="preload stylesheet") bypassed the SRI check.
 *   WH4  web headers: parseHeaders used plain objects, so a `__proto__` block
 *        wrote header names onto Object.prototype.
 *   PP1  package posture: `./models`, `./web` and `lib\..\models` bypassed the
 *        forbidden-file and frontend checks because entries were matched raw.
 *   DC1  docs certification: renamed/missing section headings made all three
 *        sweeps return PASS (0 problems); empty tables and empty habitat
 *        sections did too. A claimed param named `constructor` passed because
 *        schema.properties was dereferenced through the prototype chain.
 *   DN1  docs nav: CRLF frontmatter made collectPages skip a page, so a page
 *        missing from docs/_data/nav.yml went unreported.
 *   CP1  changelog parity: the check re-ran the parser in place, rewriting the
 *        committed generated JSON and restoring it (mtime/ctime churn, and a
 *        killed or concurrent gate could leave stale bytes). It now parses in
 *        a throwaway tree and keeps the committed file untouched.
 *
 * Run: node tests/harden-scripts-gates.test.js
 */

'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const webHeaders = require(path.join(ROOT, 'scripts', 'check-web-headers.js'));
const packagePosture = require(path.join(ROOT, 'scripts', 'check-package-posture.js'));
const certification = require(path.join(ROOT, 'scripts', 'check-docs-certification.js'));
const docsNav = require(path.join(ROOT, 'scripts', 'check-docs-nav.js'));
const CHANGELOG_JSON = path.join(ROOT, 'web', 'home', 'src', 'generated', 'changelog.json');

let passed = 0;
let failed = 0;
const failures = [];
const tmpDirs = [];

function tmp(prefix) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    tmpDirs.push(dir);
    return dir;
}

function test(name, fn) {
    try {
        fn();
        passed++;
        console.log('  ok  ' + name);
    } catch (err) {
        failed++;
        failures.push(name + ': ' + (err && err.message ? err.message : String(err)));
        console.log('  FAIL ' + name + ' - ' + (err && err.message ? err.message : String(err)));
    }
}

const GOOD_HEADERS = `/*
  X-Frame-Options: DENY
  X-Content-Type-Options: nosniff
  Referrer-Policy: strict-origin-when-cross-origin
  Permissions-Policy: camera=(), microphone=()
  Content-Security-Policy: default-src 'self'; frame-ancestors 'none'
`;
const HTML = '<!doctype html><html><body><div id="root"></div></body></html>';

function headerFixture(frontends) {
    const root = tmp('harden-hdr-');
    for (const [name, spec] of Object.entries(frontends)) {
        const dir = path.join(root, 'web', name);
        fs.mkdirSync(path.join(dir, 'public'), { recursive: true });
        if (spec.html !== null) fs.writeFileSync(path.join(dir, 'index.html'), spec.html || HTML);
        if (spec.headers !== null) fs.writeFileSync(path.join(dir, 'public', '_headers'), spec.headers || GOOD_HEADERS);
    }
    return root;
}

function headerCodes(root) {
    const report = webHeaders.run({ root });
    const out = [];
    for (const f of report.frontends) for (const finding of f.findings) out.push(finding.code);
    return { report, codes: out };
}

console.log('scripts gate hardening');

test('WH1 a new web/<app> shell is discovered and graded, not skipped by a fixed list', () => {
    const root = headerFixture({ newapp: { headers: null } });
    const { report, codes } = headerCodes(root);
    assert.ok(codes.includes('E_NO_HEADERS'), 'newapp was ignored: ' + codes.join(','));
    assert.ok(report.frontends.some((f) => f.facts.frontend === 'newapp' && !f.skipped), 'newapp missing from report');
});

test('WH2 an /index.html-only _headers file does not count as the /* HTML rule', () => {
    const root = headerFixture({ dashboard: { headers: GOOD_HEADERS.replace(/^\/\*/, '/index.html') } });
    const { codes } = headerCodes(root);
    assert.ok(codes.includes('E_NO_HTML_RULE'), 'index.html-only policy passed: ' + codes.join(','));
    assert.strictEqual(webHeaders.htmlHeaders(webHeaders.parseHeaders('/index.html\n  X-Frame-Options: DENY\n')), null);
    assert.strictEqual(webHeaders.htmlHeaders(webHeaders.parseHeaders(GOOD_HEADERS)).pattern, '/*');
});

test('WH3 unquoted attributes and rel token lists cannot bypass the SRI gate', () => {
    const unquoted = headerFixture({
        dashboard: { html: '<html><head><script src=https://cdn.example.test/x.js></script></head></html>' }
    });
    assert.ok(headerCodes(unquoted).codes.includes('E_SRI'), 'unquoted src bypassed SRI');

    const relTokens = headerFixture({
        dashboard: { html: '<html><head><link rel="preload stylesheet" href="https://cdn.example.test/x.css"></head></html>' }
    });
    assert.ok(headerCodes(relTokens).codes.includes('E_SRI'), 'rel token list bypassed SRI');

    const ok = headerFixture({
        dashboard: {
            html: '<html><head><script src=https://cdn.example.test/x.js integrity=sha384-abc crossorigin></script></head></html>'
        }
    });
    assert.deepStrictEqual(headerCodes(ok).codes, [], 'unquoted SRI pair was refused');
});

test('WH4 a __proto__ block in _headers cannot pollute Object.prototype', () => {
    const before = Object.prototype.hasOwnProperty.call(Object.prototype, 'x-frame-options');
    const parsed = webHeaders.parseHeaders('__proto__\n  x-frame-options: DENY\n');
    try {
        assert.strictEqual(Object.getPrototypeOf(parsed), null, 'blocks map is not null-prototype');
        assert.strictEqual(Object.getPrototypeOf(parsed['__proto__']), null, 'block map is not null-prototype');
        assert.strictEqual(Object.prototype.hasOwnProperty.call(Object.prototype, 'x-frame-options'), before,
            'parseHeaders polluted Object.prototype');
    } finally {
        if (!before) delete Object.prototype['x-frame-options'];
    }
});

test('PP1 package posture normalizes ./ and backslash file entries before matching', () => {
    const codes = (files) => packagePosture.checkPkg({ files }).findings.map((f) => f.code);
    assert.ok(codes(['./models']).includes('PACK_SHIP_BRAIN'), './models shipped the brain');
    assert.ok(codes(['lib\\..\\models']).includes('PACK_SHIP_BRAIN'), 'lib\\..\\models shipped the brain');
    assert.ok(codes(['./models/private/']).includes('PACK_SHIP_BRAIN'), './models/private/ shipped the brain');
    assert.ok(codes(['./web']).includes('PACK_SHIP_WEB'), './web shipped frontend source');
    assert.ok(codes(['./web/home']).includes('PACK_SHIP_WEB'), './web/home shipped frontend source');
    assert.strictEqual(packagePosture.checkPkg({ files: ['./lib/', 'index.js'] }).ok, true,
        'normalized control entry was refused');
    assert.strictEqual(packagePosture.checkPkg({ files: ['./models/public/'] }).ok, true,
        'normalized public template was refused');
    assert.strictEqual(packagePosture.checkPkg({ files: ['./web/dashboard/'] }).ok, true,
        'normalized allowed web app was refused');
});

test('DC1 missing or empty A-Z / Habitat sections fail instead of passing empty', () => {
    const emptyMap = new Map();
    assert.ok(certification.sweepAZRequired('no headings', emptyMap).some((p) => /^MISSING-SECTION/.test(p)));
    assert.ok(certification.sweepAZProps('no headings', emptyMap).some((p) => /^MISSING-SECTION/.test(p)));
    assert.ok(certification.sweepHabitat('no headings', emptyMap).some((p) => /^MISSING-SECTION/.test(p)));

    const headerOnly = '## Domains A-Z param tables\n| Tool | Params |\n|---|---|\n';
    assert.ok(certification.sweepAZRequired(headerOnly, emptyMap).some((p) => /^NO-TOOL-ROWS/.test(p)));
    assert.ok(certification.sweepAZProps(headerOnly, emptyMap).some((p) => /^NO-TOOL-ROWS/.test(p)));

    const noSubsections = '## Habitat Tools\nNo subsections here.\n';
    assert.ok(certification.sweepHabitat(noSubsections, emptyMap).some((p) => /^NO-HABITAT-SECTIONS/.test(p)));
});

test('DC2 a claimed param named constructor fails against schema.properties', () => {
    const doc = '## Domains A-Z param tables\n| Tool | Params |\n|---|---|\n| toolA | constructor |\n';
    const reg = new Map([['toolA', { inputSchema: { properties: { foo: {} } } }]]);
    assert.ok(certification.sweepAZProps(doc, reg).some((p) => /^FICTION-PARAM toolA: doc claims 'constructor'/.test(p)));

    const good = '## Domains A-Z param tables\n| Tool | Params |\n|---|---|\n| toolA | foo, required: foo |\n';
    const goodReg = new Map([['toolA', { inputSchema: { properties: { foo: {} }, required: ['foo'] } }]]);
    assert.deepStrictEqual(certification.sweepAZRequired(good, goodReg), []);
    assert.deepStrictEqual(certification.sweepAZProps(good, goodReg), []);
});

test('DN1 CRLF frontmatter pages are collected and checked against nav.yml', () => {
    const crlf = '---\r\nversion: 0.8.6\r\npermalink: /crlf\r\nlayout: page\r\ntitle: T\r\ndescription: D\r\nnav_order: 1\r\n---\r\n# T\r\n';
    const lf = '---\nversion: 0.8.6\npermalink: /crlf\nlayout: page\ntitle: T\ndescription: D\nnav_order: 1\n---\n# T\n';
    for (const [text, expectFinding] of [[crlf, true], [lf, false]]) {
        const docsDir = tmp('harden-nav-');
        fs.mkdirSync(path.join(docsDir, '_data'), { recursive: true });
        fs.writeFileSync(path.join(docsDir, 'page.md'), text);
        const navFile = path.join(docsDir, '_data', 'nav.yml');
        fs.writeFileSync(navFile, 'nav:\n  - title: Page\n    url: /vant/crlf\n');
        if (expectFinding) fs.writeFileSync(navFile, 'nav:\n  - title: Other\n    url: https://example.test/\n');
        const result = docsNav.analyze(docsDir, navFile);
        const missing = result.findings.filter((f) => f.code === 'page-missing-from-nav');
        assert.strictEqual(missing.length, expectFinding ? 1 : 0,
            (expectFinding ? 'CRLF' : 'LF control') + ' findings: ' + JSON.stringify(result.findings));
        if (expectFinding) assert.ok(result.pages.has('/vant/crlf'), 'CRLF page was not collected');
    }
});

test('CP1 changelog parity parses in a temp tree and never rewrites the committed JSON', () => {
    const before = fs.statSync(CHANGELOG_JSON, { bigint: true });
    const out = execFileSync(process.execPath, [path.join(ROOT, 'scripts', 'check-changelog-parity.js')], {
        cwd: ROOT,
        encoding: 'utf8',
        timeout: 30000
    });
    const after = fs.statSync(CHANGELOG_JSON, { bigint: true });
    assert.match(out, /CHANGELOG PARITY: PASS/);
    assert.strictEqual(after.mtimeNs, before.mtimeNs, 'gate rewrote the committed generated file (mtime changed)');
    assert.strictEqual(after.ctimeNs, before.ctimeNs, 'gate rewrote the committed generated file (ctime changed)');
});

test('RP1 repro-build child calls carry deadlines and a failing npm probe cannot throw', () => {
    const cp = require('child_process');
    const savedSpawn = cp.spawnSync;
    const rbPath = path.join(ROOT, 'scripts', 'repro-build.js');
    delete require.cache[require.resolve(rbPath)];
    try {
        const calls = [];
        cp.spawnSync = (cmd, args, opts) => {
            calls.push({ cmd, args, opts: opts || {} });
            if (cmd === 'npm' && args[0] === '--version') return { status: 0, stdout: '11.0.0\n', stderr: '' };
            return { status: 0, stdout: Buffer.from(''), stderr: '' };
        };
        const rb = require(rbPath);
        rb.exportTree('HEAD', tmp('harden-repro-'));
        assert.ok(calls.length >= 2, 'exportTree did not spawn git and tar');
        for (const call of calls) {
            assert.ok(Number(call.opts.timeout) > 0, call.cmd + ' call has no deadline: ' + JSON.stringify(call.opts));
        }
        assert.strictEqual(rb.probeNpmVersion(), '11.0.0');
        cp.spawnSync = () => ({ status: null, error: new Error('ENOENT npm'), stdout: null, stderr: null });
        delete require.cache[require.resolve(rbPath)];
        const rbErr = require(rbPath);
        assert.strictEqual(rbErr.probeNpmVersion(), 'unknown');
    } finally {
        cp.spawnSync = savedSpawn;
        delete require.cache[require.resolve(rbPath)];
    }
});

test('AP1 audit-packs-gate gives packstruct a deadline and treats a signal as failure', () => {
    const cp = require('child_process');
    const savedSpawn = cp.spawnSync;
    const savedExit = process.exit;
    const savedError = console.error;
    const gatePath = path.join(ROOT, 'scripts', 'audit-packs-gate.js');
    delete require.cache[require.resolve(gatePath)];
    let captured = null;
    let exitCode = null;
    try {
        cp.spawnSync = (_cmd, _args, opts) => {
            captured = opts || {};
            return { status: 2, stdout: '', stderr: '', error: null, signal: null };
        };
        console.error = () => {};
        process.exit = (code) => { exitCode = code; throw new Error('__gate_exit__'); };
        const gate = require(gatePath);
        assert.strictEqual(typeof gate.main, 'function', 'audit-packs-gate does not export main');
        let exited = false;
        try {
            gate.main();
        } catch (e) {
            if (!/__gate_exit__/.test(String(e && e.message))) throw e;
            exited = true;
        }
        assert.ok(exited && exitCode === 1, 'usage-error status did not exit 1');
        assert.ok(captured && Number(captured.timeout) > 0, 'packstruct npx call has no deadline: ' + JSON.stringify(captured));
    } finally {
        cp.spawnSync = savedSpawn;
        process.exit = savedExit;
        console.error = savedError;
        delete require.cache[require.resolve(gatePath)];
    }
});

for (const dir of tmpDirs) {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch (_e) { /* best effort */ }
}

console.log('\nRESULTS: ' + passed + ' passed, ' + failed + ' failed');
if (failed) {
    for (const f of failures) console.log('  - ' + f);
    process.exit(1);
}
