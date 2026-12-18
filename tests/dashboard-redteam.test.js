#!/usr/bin/env node
/**
 * Dashboard red-team census pins (Round 186f).
 *
 * The census is only worth a gate if its checks can FAIL, so most of these
 * pins feed a hostile fixture to the same check code the census runs and
 * assert it answers `open`. The last block pins the fixed tree: every raw
 * fetch on the sign-in / settings lane carries the shared timeout signal.
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const SCRIPT = path.join(ROOT, 'scripts', 'dashboard-issues.js');
const REPORT = path.join(ROOT, 'labs', 'issues', 'dashboard.json');

let pass = 0;
let fail = 0;
function t(name, fn) {
    try { fn(); console.log('  ✓ ' + name); pass++; }
    catch (e) { console.log('  ✗ ' + name + ' — ' + e.message); fail++; }
}

const census = require('../scripts/dashboard-issues.js');
const redteam = census._redteamChecks;
assert.ok(typeof redteam === 'function', 'the census exports its check code for fixtures');

const REDTEAM_CHECKS = ['html-injection', 'blank-rel', 'storage-namespace', 'event-source-url',
    'fetch-signal', 'query-param-trust', 'secret-client', 'token-log', 'cookie-flags',
    'cors-star', 'destructive-confirm', 'error-leak', 'sanitizer-wired'];

t('R1 every check answers open on a hostile source', () => {
    const hostile = [
        '<div dangerouslySetInnerHTML={{ __html: user.html }} />',
        '<a href="https://x.example" target="_blank">x</a>',
        'localStorage.setItem("token", t);',
        'const es = new EventSource(userUrl);',
        'fetch("/api/thing").then(r => r.json());',
        'const p = new URLSearchParams(location.search).get("p");',
        'const key = import.meta.env.VITE_OPENAI_SECRET;',
        'console.log("bearer", token);',
        'headers: { "Set-Cookie": `sid=${id}` }',
        'headers: { "Access-Control-Allow-Origin": "*" }',
        'exec("agents_kill", { id });',
        'render(<pre>{err.stack}</pre>);'
    ].join('\n');
    const rows = redteam(hostile);
    for (const check of REDTEAM_CHECKS.filter((c) => c !== 'sanitizer-wired')) {
        assert.strictEqual(rows[check].verdict, 'open', check + ' did not fire: ' + rows[check].verdict);
    }
});

t('R2 every check passes on the disciplined form of the same code', () => {
    const clean = [
        '<div dangerouslySetInnerHTML={{ __html: renderMarkdown(custom.md) }} />',
        '<a href="https://x.example" rel="noopener noreferrer" target="_blank">x</a>',
        'localStorage.setItem("bolete-theme", theme);',
        'const es = new EventSource("/api/mcp/events");',
        'fetch("/api/thing", { signal: timeoutSignal() }).then(r => r.json());',
        'const p = PROPERTIES.includes(candidate) ? candidate : "local";',
        'console.log("probe answered");',
        'headers: { "Set-Cookie": `sid=${id}; HttpOnly; Secure; SameSite=Strict` }',
        'headers: { "Access-Control-Allow-Origin": origin }',
        'exec("agents_list", {});',
        'render(<pre>{plainWording(err)}</pre>);'
    ].join('\n');
    const rows = redteam(clean);
    const open = Object.entries(rows).filter(([, r]) => r.verdict === 'open').map(([k]) => k);
    assert.deepStrictEqual(open, [], 'clean code reported open: ' + open.join(', '));
});

t('R3 an HTML sink fed by the sanitized server lane is justified, not open', () => {
    const src = '<div dangerouslySetInnerHTML={{ __html: custom.html }} />';
    assert.strictEqual(redteam(src)['html-injection'].verdict, 'open');
    assert.strictEqual(redteam(src, { serverSanitizes: true })['html-injection'].verdict, 'justified');
    const server = 'export function sanitizeOwnedHtml(d){return d}\nreturn { ok: true, content: { html: html, md } };';
    assert.strictEqual(redteam(server)['sanitizer-wired'].verdict, 'open');
    const wired = 'export function sanitizeOwnedHtml(d){return d}\nreturn { ok: true, content: { html: sanitizeOwnedHtml(html), md } };';
    assert.strictEqual(redteam(wired)['sanitizer-wired'].verdict, 'pass');
});

t('R4 a cookie built by a helper is graded where the helper lives', () => {
    const caller = 'headers: { "Set-Cookie": cookieFor(property) }';
    const weak = () => 'function cookieFor(p){ return "x; Path=/" }';
    const strong = () => 'function cookieFor(p: string): string { return "x; HttpOnly; Secure; SameSite=Strict" }';
    assert.strictEqual(redteam(caller, { helperSource: weak })['cookie-flags'].verdict, 'open');
    assert.strictEqual(redteam(caller, { helperSource: strong })['cookie-flags'].verdict, 'pass');
});

t('R5 a forwarded options object is justified only when a signal is threaded', () => {
    assert.strictEqual(redteam('fetch(url, init)')['fetch-signal'].verdict, 'open');
    assert.strictEqual(redteam('fetch(url, init)\ninit.signal = timeoutSignal();')['fetch-signal'].verdict, 'pass');
});

t('R6 the live census carries all 13 red-team rows for every team', () => {
    execFileSync(process.execPath, [SCRIPT], { cwd: ROOT, stdio: 'pipe', timeout: 120000 });
    const report = JSON.parse(fs.readFileSync(REPORT, 'utf8'));
    const teams = new Set(report.issues.map((i) => i.id.split(':')[0]));
    assert.ok(teams.size >= 60, 'expected modules + edge teams, got ' + teams.size);
    for (const team of teams) {
        const mine = report.issues.filter((i) => i.id.startsWith(team + ':')).map((i) => i.check);
        for (const check of REDTEAM_CHECKS) assert.ok(mine.includes(check), team + ' missing ' + check);
    }
});

t('R7 the live tree has no open red-team finding', () => {
    const report = JSON.parse(fs.readFileSync(REPORT, 'utf8'));
    const open = report.issues.filter((i) => i.verdict === 'open' && REDTEAM_CHECKS.includes(i.check));
    assert.deepStrictEqual(open.map((i) => i.id + ' (' + i.evidence + ')'), []);
});

t('R8 every sign-in and settings fetch still carries the shared signal', () => {
    const sites = [
        ['web/dashboard/src/frame/AuthGate.tsx', 5],
        ['web/dashboard/src/frame/Lander.tsx', 1],
        ['web/dashboard/src/frame/Frame.tsx', 1],
        ['web/dashboard/src/lib/dashboard-settings.ts', 2],
        ['web/dashboard/src/frame/sign-out.ts', 1],
        ['web/dashboard/src/modules/settings/index.tsx', 4],
        ['web/dashboard/src/api.ts', 1]
    ];
    for (const [rel, atLeast] of sites) {
        const src = fs.readFileSync(path.join(ROOT, rel), 'utf8');
        const bounded = (src.match(/signal:\s*timeoutSignal\(/g) || []).length;
        assert.ok(bounded >= atLeast, rel + ' carries ' + bounded + ' signal(s), expected >= ' + atLeast);
    }
    // Round 191 moved the Audit inbox fetch into the shared typed client;
    // the module must keep using it and never call raw fetch again.
    const auditSrc = fs.readFileSync(path.join(ROOT, 'web/dashboard/src/modules/audit/index.tsx'), 'utf8');
    assert.match(auditSrc, /\bappAudit\(/, 'audit module no longer calls the bounded appAudit client');
    assert.ok(!/\bfetch\(/.test(auditSrc), 'audit module makes a raw fetch again');
});

console.log('=== dashboard red-team census: ' + pass + ' passed, ' + fail + ' failed ===');
process.exit(fail ? 1 : 0);
