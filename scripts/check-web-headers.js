#!/usr/bin/env node
/**
 * web header parity check (vant#602).
 *
 * Every frontend under web/ that ships an index.html is a Pages project, so
 * each one needs the same minimum header set. Before this script the set was
 * real in one place only: web/dashboard/public/_headers. The home page and
 * the relay served their HTML shell with no CSP, no nosniff and no referrer
 * policy, and nothing would have noticed a new frontend shipping without one.
 *
 * What it grades, per frontend:
 *   - the /* block of public/_headers exists (that is the HTML rule)
 *   - X-Content-Type-Options: nosniff
 *   - X-Frame-Options: DENY or SAMEORIGIN
 *   - Referrer-Policy: one of the three safe values, never allow-all
 *   - Permissions-Policy present
 *   - Content-Security-Policy or ...-Report-Only with default-src and
 *     frame-ancestors (an enforcing policy is preferred, a report-only one is
 *     accepted because a first deploy may need to observe before it enforces)
 *   - every off-origin <script src> or stylesheet <link href> in index.html
 *     carries integrity=sha384-/sha512- and crossorigin
 *
 * It does not grade the Functions routes. Pages does not apply _headers to
 * them; their posture is set in code and pinned by their own tests.
 *
 * Extras are allowed on purpose: a stricter header is not drift. Only a
 * missing or weakened one is.
 *
 * Usage:
 *   node scripts/check-web-headers.js           human report
 *   node scripts/check-web-headers.js --check   exit 1 on drift (CI)
 *   node scripts/check-web-headers.js --json    machine report
 *   node scripts/check-web-headers.js --root <dir>   grade another tree
 */

'use strict';

const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const FRONTEND_DIRS = ['dashboard', 'home', 'relay'];

const SAFE_REFERRER = new Set([
    'no-referrer',
    'strict-origin',
    'strict-origin-when-cross-origin'
]);

const SAFE_FRAME = new Set(['DENY', 'SAMEORIGIN']);

/**
 * Parse a Cloudflare _headers file into a map of path-pattern -> header map.
 * Header names are lowercased so a case difference is not drift.
 */
function parseHeaders(text) {
    const blocks = Object.create(null);
    let current = null;
    for (const raw of String(text).split(/\r?\n/)) {
        if (!raw.trim() || raw.trim().startsWith('#')) continue;
        if (!/^\s/.test(raw)) {
            current = raw.trim();
            if (!Object.prototype.hasOwnProperty.call(blocks, current)) blocks[current] = Object.create(null);
            continue;
        }
        if (!current) continue;
        const trimmed = raw.trim();
        const idx = trimmed.indexOf(':');
        if (idx <= 0) continue;
        const name = trimmed.slice(0, idx).trim().toLowerCase();
        const value = trimmed.slice(idx + 1).trim();
        blocks[current][name] = blocks[current][name]
            ? blocks[current][name] + ', ' + value
            : value;
    }
    return blocks;
}

/** The header map that applies to the whole site: the /* rule. */
function htmlHeaders(blocks) {
    if (!blocks || !Object.prototype.hasOwnProperty.call(blocks, '/*')) return null;
    return { pattern: '/*', headers: blocks['/*'] };
}

/** Parse HTML tag attributes. Quoted and unquoted (valid HTML) values both count. */
function tagAttributes(tag) {
    const attrs = Object.create(null);
    const inner = String(tag)
        .replace(/^<\s*[a-z][a-z0-9-]*/i, '')
        .replace(/\/?>\s*$/, '');
    const re = /([^\s=<>"'/]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;
    let m;
    while ((m = re.exec(inner)) !== null) {
        const name = m[1].toLowerCase();
        if (Object.prototype.hasOwnProperty.call(attrs, name)) continue;
        attrs[name] = m[2] !== undefined ? m[2] : m[3] !== undefined ? m[3] : m[4] !== undefined ? m[4] : '';
    }
    return attrs;
}

/** Off-origin script and stylesheet tags in an HTML file, with their attributes. */
function offOriginTags(html) {
    const tags = [];
    const re = /<(script|link)\b[^>]*>/gi;
    let m;
    while ((m = re.exec(html))) {
        const kind = m[1].toLowerCase();
        const attrs = tagAttributes(m[0]);
        const url = kind === 'script' ? attrs.src : attrs.href;
        if (typeof url !== 'string' || url.length === 0) continue;
        if (!/^(https?:)?\/\//i.test(url)) continue;
        if (kind === 'link') {
            const rel = String(attrs.rel || '').toLowerCase().split(/\s+/).filter(Boolean);
            if (!rel.includes('stylesheet')) continue;
        }
        tags.push({
            kind,
            url,
            integrity: /^sha(?:384|512)-/i.test(String(attrs.integrity || '').trim()),
            crossorigin: Object.prototype.hasOwnProperty.call(attrs, 'crossorigin')
        });
    }
    return tags;
}

function gradeFrontend(root, name) {
    const dir = path.join(root, 'web', name);
    const findings = [];
    const facts = { frontend: name, htmlRule: null, headers: [], sriTags: 0 };

    if (!fs.existsSync(path.join(dir, 'index.html'))) {
        return { facts, findings: [], skipped: 'no index.html' };
    }

    const headersFile = path.join(dir, 'public', '_headers');
    if (!fs.existsSync(headersFile)) {
        findings.push({
            code: 'E_NO_HEADERS',
            detail: 'web/' + name + '/public/_headers is missing, so the HTML shell ships with no policy'
        });
        return { facts, findings, skipped: null };
    }

    const rule = htmlHeaders(parseHeaders(fs.readFileSync(headersFile, 'utf8')));
    if (!rule) {
        findings.push({
            code: 'E_NO_HTML_RULE',
            detail: '_headers has no /* rule, so no header applies to the HTML'
        });
        return { facts, findings, skipped: null };
    }
    facts.htmlRule = rule.pattern;
    facts.headers = Object.keys(rule.headers).sort();

    const h = rule.headers;

    if ((h['x-content-type-options'] || '').toLowerCase() !== 'nosniff') {
        findings.push({
            code: 'E_NOSNIFF',
            detail: 'X-Content-Type-Options must be nosniff, found ' +
                JSON.stringify(h['x-content-type-options'] || null)
        });
    }

    if (!SAFE_FRAME.has((h['x-frame-options'] || '').toUpperCase())) {
        findings.push({
            code: 'E_FRAME',
            detail: 'X-Frame-Options must be DENY or SAMEORIGIN, found ' +
                JSON.stringify(h['x-frame-options'] || null)
        });
    }

    const referrer = (h['referrer-policy'] || '').toLowerCase();
    if (!SAFE_REFERRER.has(referrer)) {
        findings.push({
            code: 'E_REFERRER',
            detail: 'Referrer-Policy must be one of ' + [...SAFE_REFERRER].join(', ') +
                ', found ' + JSON.stringify(h['referrer-policy'] || null)
        });
    }

    if (!h['permissions-policy']) {
        findings.push({
            code: 'E_PERMISSIONS',
            detail: 'Permissions-Policy is missing; an unset policy leaves the powerful features on'
        });
    }

    const csp = h['content-security-policy'] || h['content-security-policy-report-only'] || '';
    if (!csp) {
        findings.push({
            code: 'E_CSP',
            detail: 'neither Content-Security-Policy nor Content-Security-Policy-Report-Only is set'
        });
    } else {
        if (!/\bdefault-src\b/.test(csp)) {
            findings.push({ code: 'E_CSP_DEFAULT', detail: 'the CSP has no default-src' });
        }
        if (!/\bframe-ancestors\s+'none'|\bframe-ancestors\s+'self'/.test(csp)) {
            findings.push({
                code: 'E_CSP_FRAME',
                detail: "the CSP needs frame-ancestors 'none' or 'self'"
            });
        }
    }

    const tags = offOriginTags(fs.readFileSync(path.join(dir, 'index.html'), 'utf8'));
    facts.sriTags = tags.length;
    for (const tag of tags) {
        if (!tag.integrity || !tag.crossorigin) {
            findings.push({
                code: 'E_SRI',
                detail: 'off-origin ' + tag.kind + ' ' + tag.url +
                    ' has no integrity + crossorigin pair, so the shell trusts whatever the host serves'
            });
        }
    }

    return { facts, findings, skipped: null };
}

/** Every frontend that ships a shell: the named set plus any new web/<app> tree. */
function discoverFrontends(root) {
    const names = new Set(FRONTEND_DIRS);
    let entries = [];
    try {
        entries = fs.readdirSync(path.join(root, 'web'), { withFileTypes: true });
    } catch (_e) {
        entries = [];
    }
    for (const entry of entries) {
        if (!entry.isDirectory() || names.has(entry.name)) continue;
        const dir = path.join(root, 'web', entry.name);
        if (fs.existsSync(path.join(dir, 'index.html')) || fs.existsSync(path.join(dir, 'public', '_headers'))) {
            names.add(entry.name);
        }
    }
    return [...names].sort((a, b) => a.localeCompare(b));
}

function run(opts) {
    const root = opts.root || ROOT;
    const report = { root, frontends: [], findings: 0 };
    for (const name of discoverFrontends(root)) {
        const res = gradeFrontend(root, name);
        report.frontends.push(res);
        report.findings += res.findings.length;
    }
    return report;
}

function main() {
    const args = process.argv.slice(2);
    const json = args.includes('--json');
    const check = args.includes('--check');
    const rootIdx = args.indexOf('--root');
    const root = rootIdx >= 0 ? path.resolve(args[rootIdx + 1] || '') : ROOT;

    if (rootIdx >= 0 && (!args[rootIdx + 1] || !fs.existsSync(root))) {
        console.error('web-headers: --root needs an existing directory');
        process.exit(2);
    }

    let report;
    try {
        report = run({ root });
    } catch (err) {
        console.error('web-headers: cannot read the tree: ' + err.message);
        process.exit(2);
    }

    if (json) {
        process.stdout.write(JSON.stringify(report, null, 2) + '\n');
    } else {
        for (const f of report.frontends) {
            if (f.skipped) {
                console.log('skip  ' + f.facts.frontend + ' (' + f.skipped + ')');
                continue;
            }
            const mark = f.findings.length ? 'FAIL' : 'ok  ';
            console.log(mark + '  ' + f.facts.frontend.padEnd(10) +
                ' rule=' + String(f.facts.htmlRule).padEnd(4) +
                ' headers=' + f.facts.headers.length +
                ' off-origin=' + f.facts.sriTags +
                (f.findings.length ? '  findings=' + f.findings.length : ''));
            for (const finding of f.findings) {
                console.log('        ' + finding.code + ': ' + finding.detail);
            }
        }
    }

    if (report.findings > 0) {
        if (!json) console.error('\nweb header parity: ' + report.findings + ' finding(s)');
        process.exit(1);
    }
    if (!json) console.log('\nweb header parity: ok (' + report.frontends.length + ' frontends, 0 findings)');
    if (check) process.exit(0);
    process.exit(0);
}

if (require.main === module) main();

module.exports = { parseHeaders, htmlHeaders, tagAttributes, offOriginTags, gradeFrontend, discoverFrontends, run, FRONTEND_DIRS };
