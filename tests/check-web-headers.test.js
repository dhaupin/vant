#!/usr/bin/env node
/**
 * Pins for scripts/check-web-headers.js (vant#602).
 *
 * Measured before the checker existed: of the three frontends that ship an
 * index.html, exactly one (web/dashboard) carried a public/_headers file. The
 * home page and the relay served their HTML shell with no CSP, no nosniff and
 * no referrer policy, and nothing graded it.
 *
 * Discrimination is stated, not claimed by a stash: the checker did not exist
 * before this change, so every pin fails pre-fix with MODULE_NOT_FOUND. That
 * is not a two-way control. What the pins DO prove is that each refusal is
 * reachable: every finding-shaped pin builds a fixture that lacks exactly one
 * thing and asserts the named code, so a checker that always passed would
 * fail them, and a checker that always failed would fail the controls.
 */

'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const checker = require('../scripts/check-web-headers.js');

const ROOT = path.join(__dirname, '..');
let passed = 0;
let failed = 0;
const failures = [];

function test(name, fn) {
    try {
        fn();
        passed++;
        console.log('  ok  ' + name);
    } catch (err) {
        failed++;
        failures.push(name + ': ' + err.message);
        console.log('  FAIL ' + name + ' - ' + err.message);
    }
}

const GOOD = `/*
  X-Frame-Options: DENY
  X-Content-Type-Options: nosniff
  Referrer-Policy: strict-origin-when-cross-origin
  Permissions-Policy: camera=(), microphone=()
  Content-Security-Policy: default-src 'self'; frame-ancestors 'none'
`;

const HTML = '<!doctype html><html><body><div id="root"></div></body></html>';
const HTML_SRI_OK = '<!doctype html><html><head>' +
    '<script src="https://cdn.example.test/x.js" integrity="sha384-abc" crossorigin="anonymous"></script>' +
    '</head><body></body></html>';
const HTML_SRI_MISSING = '<!doctype html><html><head>' +
    '<script src="https://cdn.example.test/x.js"></script>' +
    '</head><body></body></html>';

/** Build a throwaway web/ tree with one frontend per entry. */
function fixture(frontends) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'webhdr-'));
    for (const [name, spec] of Object.entries(frontends)) {
        const dir = path.join(root, 'web', name);
        fs.mkdirSync(path.join(dir, 'public'), { recursive: true });
        fs.writeFileSync(path.join(dir, 'index.html'), spec.html || HTML);
        if (spec.headers !== null) {
            fs.writeFileSync(path.join(dir, 'public', '_headers'), spec.headers || GOOD);
        }
    }
    return root;
}

function codes(report) {
    const out = [];
    for (const f of report.frontends) {
        for (const finding of f.findings) out.push(finding.code);
    }
    return out;
}

console.log('web header parity');

// W1: the real tree passes, and every frontend is graded (not skipped).
test('W1 the shipped tree passes for all three frontends', () => {
    const report = checker.run({ root: ROOT });
    assert.strictEqual(report.findings, 0, 'findings: ' + codes(report).join(','));
    const graded = report.frontends.filter((f) => !f.skipped);
    assert.strictEqual(graded.length, 3, 'graded ' + graded.length + ' frontends');
    for (const f of graded) assert.strictEqual(f.facts.htmlRule, '/*');
});

// W2: a frontend with no _headers at all is named, not ignored.
test('W2 a frontend with no _headers fails with E_NO_HEADERS', () => {
    const root = fixture({ dashboard: { headers: null } });
    const report = checker.run({ root });
    assert.ok(codes(report).includes('E_NO_HEADERS'), codes(report).join(','));
    assert.strictEqual(report.frontends[0].facts.htmlRule, null,
        'nothing was parsed, so no HTML rule was found');
});

// W2b: a directory with no index.html is not the shell, so it is skipped rather
// than failed. This is the control for W2: the same missing _headers passes when
// there is no HTML to serve.
test('W2b a frontend with no index.html is skipped, not failed', () => {
    const root = fixture({ dashboard: { headers: null } });
    fs.rmSync(path.join(root, 'web', 'dashboard', 'index.html'));
    const report = checker.run({ root });
    assert.deepStrictEqual(codes(report), []);
    assert.strictEqual(report.frontends[0].skipped, 'no index.html');
});

// W3: a _headers file with no HTML rule does not cover the shell.
test('W3 a _headers with only an /assets rule fails with E_NO_HTML_RULE', () => {
    const root = fixture({
        dashboard: { headers: '/assets/*\n  Cache-Control: public, max-age=60\n' }
    });
    const report = checker.run({ root });
    assert.ok(codes(report).includes('E_NO_HTML_RULE'), codes(report).join(','));
});

// W4: nosniff is graded by value, not by presence.
test('W4 a wrong nosniff value fails, the right one passes', () => {
    const bad = fixture({
        dashboard: { headers: GOOD.replace('nosniff', 'sniff') }
    });
    assert.ok(codes(checker.run({ root: bad })).includes('E_NOSNIFF'));

    const good = fixture({ dashboard: { headers: GOOD } });
    assert.deepStrictEqual(codes(checker.run({ root: good })), []);
});

// W5: framing is enforced by X-Frame-Options (a report-only CSP cannot).
test('W5 a missing or permissive X-Frame-Options fails with E_FRAME', () => {
    for (const value of ['ALLOWALL', 'ALLOW-FROM https://x.test', '']) {
        const headers = value
            ? GOOD.replace('X-Frame-Options: DENY', 'X-Frame-Options: ' + value)
            : GOOD.replace('  X-Frame-Options: DENY\n', '');
        const report = checker.run({ root: fixture({ dashboard: { headers } }) });
        assert.ok(codes(report).includes('E_FRAME'),
            'value ' + JSON.stringify(value) + ' -> ' + codes(report).join(','));
    }
});

// W6: the referrer policy must be one of the three safe values.
test('W6 an unsafe Referrer-Policy fails with E_REFERRER', () => {
    for (const value of ['unsafe-url', 'origin', '']) {
        const headers = value
            ? GOOD.replace('strict-origin-when-cross-origin', value)
            : GOOD.replace('  Referrer-Policy: strict-origin-when-cross-origin\n', '');
        const report = checker.run({ root: fixture({ dashboard: { headers } }) });
        assert.ok(codes(report).includes('E_REFERRER'),
            'value ' + JSON.stringify(value) + ' -> ' + codes(report).join(','));
    }
});

// W7: a CSP is required, and it must name default-src + frame-ancestors.
test('W7 a missing CSP, or one without frame-ancestors, fails', () => {
    const none = GOOD.replace(/ {2}Content-Security-Policy.*\n/, '');
    assert.ok(codes(checker.run({ root: fixture({ dashboard: { headers: none } }) }))
        .includes('E_CSP'));

    const noFrame = GOOD.replace("; frame-ancestors 'none'", '');
    assert.ok(codes(checker.run({ root: fixture({ dashboard: { headers: noFrame } }) }))
        .includes('E_CSP_FRAME'));

    const noDefault = GOOD.replace("default-src 'self'; ", '');
    assert.ok(codes(checker.run({ root: fixture({ dashboard: { headers: noDefault } }) }))
        .includes('E_CSP_DEFAULT'));
});

// W8: a report-only CSP is accepted (a first deploy may need to observe).
test('W8 Content-Security-Policy-Report-Only is accepted', () => {
    const headers = GOOD.replace('Content-Security-Policy:', 'Content-Security-Policy-Report-Only:');
    const report = checker.run({ root: fixture({ dashboard: { headers } }) });
    assert.deepStrictEqual(codes(report), []);
});

// W9: a stricter extra header is not drift.
test('W9 extra, stricter headers still pass', () => {
    const headers = GOOD +
        '  Strict-Transport-Security: max-age=31536000; includeSubDomains\n' +
        '  Cross-Origin-Opener-Policy: same-origin\n' +
        '  X-Permitted-Cross-Domain-Policies: none\n';
    const report = checker.run({ root: fixture({ dashboard: { headers } }) });
    assert.deepStrictEqual(codes(report), []);
    assert.ok(report.frontends[0].facts.headers.includes('strict-transport-security'));
});

// W10: off-origin scripts need an integrity + crossorigin pair.
test('W10 an off-origin script without SRI fails, one with it passes', () => {
    const bad = fixture({ dashboard: { html: HTML_SRI_MISSING } });
    assert.ok(codes(checker.run({ root: bad })).includes('E_SRI'));

    const good = fixture({ dashboard: { html: HTML_SRI_OK } });
    assert.deepStrictEqual(codes(checker.run({ root: good })), []);

    const sha256 = fixture({
        dashboard: {
            html: HTML_SRI_OK.replace('sha384-abc', 'sha256-abc')
        }
    });
    assert.ok(codes(checker.run({ root: sha256 })).includes('E_SRI'),
        'sha256 is not in the accepted set; the check wants sha384 or sha512');
});

// W11: a same-origin script is not an SRI finding (the bundle is ours).
test('W11 same-origin scripts need no integrity', () => {
    const html = '<!doctype html><html><head><script type="module" src="/src/main.jsx"></script>' +
        '<link rel="stylesheet" href="/x.css"></head><body></body></html>';
    const report = checker.run({ root: fixture({ dashboard: { html } }) });
    assert.deepStrictEqual(codes(report), []);
    assert.strictEqual(report.frontends[0].facts.sriTags, 0);
});

// W12: the parser is case-insensitive on the name and keeps duplicate values.
test('W12 header names are matched case-insensitively', () => {
    const headers = '/*\n  x-frame-options: deny\n  X-CONTENT-TYPE-OPTIONS: NOSNIFF\n' +
        '  referrer-policy: No-Referrer\n  permissions-policy: camera=()\n' +
        '  content-security-policy: default-src \'self\'; frame-ancestors \'self\'\n';
    const report = checker.run({ root: fixture({ dashboard: { headers } }) });
    assert.deepStrictEqual(codes(report), []);
});

// (vant#783) Deploy lanes are DECLARED, not assumed. The family publish
// matrix listed a container lane for these apps, but no app under web/ has
// ever shipped a Dockerfile: their runtime is Cloudflare Pages Functions
// (workerd), the repo ships no Wrangler config, and the pod's own image at the
// repo root is the only container. So the declaration is Pages-only, and this
// pin is what keeps it honest: add a container and the pin fails, which forces
// the README + the matrix to move with the artifact instead of drifting.
test('deploy lanes: every app declares Pages-only, and no app ships a Dockerfile', () => {
    const apps = fs.readdirSync(path.join(ROOT, 'web'), { withFileTypes: true })
        .filter((d) => d.isDirectory() && fs.existsSync(path.join(ROOT, 'web', d.name, 'package.json')))
        .map((d) => d.name)
        .sort();
    assert.deepStrictEqual(apps, ['dashboard', 'home', 'relay'], 'the app set moved: ' + apps.join(', '));
    for (const app of apps) {
        const readme = fs.readFileSync(path.join(ROOT, 'web', app, 'README.md'), 'utf8');
        assert.ok(/Deploy lanes/.test(readme), `web/${app}/README.md does not declare its deploy lanes`);
        assert.ok(/Cloudflare Pages/.test(readme) && /no container image/.test(readme),
            `web/${app}/README.md no longer says Pages-only / no container image`);
        assert.ok(!fs.existsSync(path.join(ROOT, 'web', app, 'Dockerfile')),
            `web/${app}/Dockerfile appeared - the deploy-lane decision must move with it (README + publish matrix)`);
    }
});

const tmpRoots = [];
for (const dir of fs.readdirSync(os.tmpdir())) {
    if (dir.startsWith('webhdr-')) tmpRoots.push(path.join(os.tmpdir(), dir));
}
for (const dir of tmpRoots) {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch (_) { /* best effort */ }
}

console.log('\nRESULTS: ' + passed + ' passed, ' + failed + ' failed');
if (failed) {
    for (const f of failures) console.log('  - ' + f);
    process.exit(1);
}
