#!/usr/bin/env node
/**
 * Docs nav coverage gate.
 *
 * Every page under docs/ with a permalink must appear in docs/_data/nav.yml
 * exactly once, and every internal /vant URL in the nav must resolve to a
 * page. The manual nav is what readers use to find a page; a page missing
 * from it is invisible in the sidebar even when every link works.
 *
 * Exit 1 on any finding. `--json` answers the shared gate shape.
 */
'use strict';

const fs = require('fs');
const path = require('path');
const gateJson = require('./gate-json');

const ROOT = path.resolve(__dirname, '..');
const DOCS = path.join(ROOT, 'docs');
const NAV = path.join(DOCS, '_data', 'nav.yml');
const json = gateJson.wantsJson();

function walk(dir, out) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
            if (['_data', '_layouts', '_plugins', 'node_modules'].includes(entry.name)) continue;
            walk(full, out);
        } else if (entry.name.endsWith('.md')) {
            out.push(full);
        }
    }
    return out;
}

function norm(url) {
    const trimmed = String(url || '').trim().replace(/^\/+|\/+$/g, '');
    return trimmed ? '/' + trimmed : '/';
}

function pageUrl(permalink) {
    const p = norm(permalink);
    return p === '/' ? '/vant' : '/vant' + p;
}

function collectPages(files) {
    const pages = new Map();
    for (const file of files) {
        // CRLF frontmatter is still frontmatter (check-docs-frontmatter normalizes
        // it too). Without this, a CRLF page vanished from the map and its missing
        // nav entry went unreported.
        const text = fs.readFileSync(file, 'utf8').replace(/\r\n/g, '\n');
        const frontmatter = text.match(/^---\n([\s\S]*?)\n---/);
        if (!frontmatter) continue;
        const permalink = (frontmatter[1].match(/^permalink:\s*(.+)$/m) || [])[1];
        if (!permalink) continue;
        const url = norm(pageUrl(permalink.replace(/^['"]|['"]$/g, '').trim()));
        const title = (frontmatter[1].match(/^title:\s*(.+)$/m) || [])[1] || '';
        pages.set(url, { file, title: title.replace(/^['"]|['"]$/g, '').trim() });
    }
    return pages;
}

function analyze(docsDir, navFile) {
    const files = walk(docsDir, []).sort();
    const pages = collectPages(files);
    const findings = [];
    const note = (code, file, line, message) => {
        findings.push(gateJson.finding(code, path.relative(ROOT, file), line, message));
    };

    const navLines = fs.readFileSync(navFile, 'utf8').replace(/\r\n/g, '\n').split('\n');
    const navEntries = new Map();
    let internalLinks = 0;
    for (let i = 0; i < navLines.length; i++) {
        const m = navLines[i].match(/^\s*url:\s*(.+?)\s*$/);
        if (!m) continue;
        const target = m[1].trim().replace(/^['"]|['"]$/g, '').split(/[?#]/)[0];
        if (/^(https?:|mailto:)/.test(target)) continue;
        if (!target.startsWith('/vant')) continue;
        internalLinks++;
        const key = norm(target);
        if (!navEntries.has(key)) navEntries.set(key, []);
        navEntries.get(key).push(i + 1);
    }

    for (const [url, rows] of navEntries) {
        if (rows.length > 1) {
            note('duplicate-nav-url', navFile, rows[1], `nav lists ${url} ${rows.length} times (lines ${rows.join(', ')})`);
        }
        if (!pages.has(url)) {
            note('nav-url-missing-page', navFile, rows[0], `nav points to ${url}, but no docs page has that permalink`);
        }
    }

    for (const [url, page] of pages) {
        if (!navEntries.has(url)) {
            note('page-missing-from-nav', page.file, null, `page ${url} is not listed in docs/_data/nav.yml`);
        }
    }

    return { files, pages, findings, internalLinks, navEntries };
}

if (require.main === module) {
    const result = analyze(DOCS, NAV);
    if (json) {
        const answer = gateJson.report('docs-nav', result.pages.size, result.findings);
        gateJson.emit(answer);
        process.exit(gateJson.exitCode(answer));
    }

    if (result.findings.length === 0) {
        console.log(`DOCS NAV: PASS (${result.pages.size} pages, ${result.internalLinks} internal nav links)`);
        process.exit(0);
    }
    console.log(`DOCS NAV: FAIL (${result.findings.length} issue${result.findings.length === 1 ? '' : 's'})`);
    for (const finding of result.findings) {
        console.log(`  ${finding.file}${finding.line ? ':' + finding.line : ''} ${finding.message}`);
    }
    process.exit(1);
}

module.exports = { analyze, collectPages, norm, pageUrl };
