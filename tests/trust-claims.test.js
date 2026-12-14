#!/usr/bin/env node
/**
 * Trust page claims (vant#573)
 *
 * THE GAP: the docs site makes assurance claims that a reader cannot check.
 * docs/about/trust.md is the page where every claim carries either a command
 * that proves it or an issue number that names the gap. A page like that rots
 * silently: a test is renamed, a script moves, a link breaks, and the row keeps
 * reading as proof.
 *
 * THE RULE: a PROVEN row's proof must resolve on this tree (a `node <path>`
 * whose file exists, an `npm run <script>` whose script exists, or a file
 * path), a GAP row must name an issue, and every /vant/... link must resolve
 * to a real page permalink. The suite does not RUN the heavy proofs: it grades
 * that the thing a reader is told to run exists.
 *
 * DISCRIMINATION: T4 is the one that fails on a renamed test (the page cites a
 * path that is gone). T7 fails on a claim that names an assurance word and is
 * not PROVEN. T5-T9 are shape guards against an empty or malformed row; they
 * are stated as such in the header rather than claimed as behavioural.
 *
 * Run: node tests/trust-claims.test.js
 */

'use strict';

const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const PAGE_REL = 'docs/about/trust.md';

let pass = 0;
let fail = 0;
function ok(name, cond, extra) {
    if (cond) { pass++; console.log('  \u2713 ' + name); }
    else { fail++; console.log('  \u2717 ' + name + (extra ? ' :: ' + String(extra).slice(0, 400) : '')); }
}

const read = (rel) => {
    try { return fs.readFileSync(path.join(ROOT, rel), 'utf8'); } catch (e) { return null; }
};
const exists = (rel) => fs.existsSync(path.join(ROOT, rel));

/** The frontmatter fields this repo requires, plus the one this page must keep. */
function frontmatter(text) {
    const m = String(text || '').match(/^---\n([\s\S]*?)\n---/);
    const out = {};
    if (!m) return out;
    for (const line of m[1].split('\n')) {
        const kv = line.match(/^([a-z_]+):\s*(.*)$/);
        if (kv) out[kv[1]] = kv[2].trim();
    }
    return out;
}

/** The claims table: `| claim | mechanism | proof | verdict |`, header skipped. */
function rows(text) {
    const out = [];
    let inClaims = false;
    for (const line of String(text || '').split('\n')) {
        if (/^##\s+The claims\s*$/.test(line)) { inClaims = true; continue; }
        if (inClaims && /^##\s+/.test(line)) break;
        if (!inClaims || !/^\|/.test(line)) continue;
        const cells = line.split('|').slice(1, -1).map((c) => c.trim());
        if (!cells.length) continue;
        if (/^-+$/.test(cells[0]) || /claim/i.test(cells[0])) continue;
        out.push(cells);
    }
    return out;
}

const codeSpan = (cell) => {
    const m = String(cell || '').match(/`([^`]+)`/);
    return m ? m[1].trim() : null;
};

/** Does the proof a row cites resolve on this tree? Answers null on success. */
function proofProblem(proofCell, scripts) {
    const span = codeSpan(proofCell) || String(proofCell || '').trim();
    if (!span) return 'the proof cell is empty';
    const node = span.match(/^node\s+(\S+)/);
    if (node) return exists(node[1]) ? null : 'no such file: ' + node[1];
    const npm = span.match(/^npm run\s+(?:-s\s+)?(\S+)/);
    if (npm) return Object.prototype.hasOwnProperty.call(scripts, npm[1])
        ? null : 'no such npm script: ' + npm[1];
    if (/\.(?:js|mjs|cjs|yml|yaml|json|md)$/.test(span)) {
        return exists(span) ? null : 'no such file: ' + span;
    }
    return 'not a command or a file: ' + span;
}

/** Every permalink in the docs tree, as the URL the site serves it at. */
function permalinks() {
    const out = new Set();
    const walk = (dir) => {
        for (const ent of fs.readdirSync(path.join(ROOT, dir), { withFileTypes: true })) {
            if (ent.name === '_data' || ent.name === '_layouts' || ent.name === '_plugins' || ent.name === 'node_modules') continue;
            const rel = dir + '/' + ent.name;
            if (ent.isDirectory()) { walk(rel); continue; }
            if (!ent.name.endsWith('.md')) continue;
            const p = frontmatter(read(rel)).permalink;
            if (!p) continue;
            out.add(p === '/' ? '/vant/' : '/vant' + p);
        }
    };
    walk('docs');
    return out;
}

console.log('\n\ud83e\udd1d TRUST PAGE CLAIMS (vant#573)\n');

const page = read(PAGE_REL);

// ------------------------------------------------------------- T1 frontmatter ---
{
    const fm = frontmatter(page);
    const missing = ['version', 'permalink', 'layout', 'title', 'nav_order']
        .filter((k) => !fm[k]);
    ok('T1 the page carries every required frontmatter field', missing.length === 0, 'missing: ' + missing.join(', '));
    ok('T2 the permalink is /about/trust', fm.permalink === '/about/trust', fm.permalink);
}

// ------------------------------------------------------------------ T3 rows ---
const table = rows(page);
ok('T3 the claims table has at least twelve rows', table.length >= 12, 'rows: ' + table.length);

// --------------------------------------------------------- T4 PROVEN proofs ---
{
    const scripts = require(path.join(ROOT, 'package.json')).scripts || {};
    const proven = table.filter((r) => /^PROVEN$/.test(r[3] || ''));
    ok('T4 there is at least one PROVEN row', proven.length > 0, 'none');
    const broken = [];
    for (const r of proven) {
        const p = proofProblem(r[2], scripts);
        if (p) broken.push((r[0] || '').slice(0, 40) + ' -> ' + p);
    }
    ok('T5 every PROVEN proof resolves on this tree (a renamed test fails here)',
        broken.length === 0, broken.join(' | '));
}

// ------------------------------------------------------------- T6 GAP rows ---
{
    const gaps = table.filter((r) => /^GAP$/.test(r[3] || ''));
    ok('T6 there is at least one GAP row, so the page is not all claims', gaps.length > 0, 'none');
    const unnamed = gaps.filter((r) => !/#\d+/.test(r[2] || '') && !/#\d+/.test(r[0] || ''));
    ok('T7 every GAP row names an issue number', unnamed.length === 0,
        unnamed.map((r) => (r[0] || '').slice(0, 40)).join(' | '));
}

// -------------------------------------------------------------- T8 shape ---
{
    const bad = table.filter((r) => !/^PROVEN$|^GAP$/.test(r[3] || ''));
    ok('T8 every row verdict is PROVEN or GAP (no third verdict)', bad.length === 0,
        bad.map((r) => r[3]).join(', '));
    const incomplete = table.filter((r) => !r[0] || !r[1] || !r[2]);
    ok('T9 every row names a claim, a mechanism and a proof', incomplete.length === 0,
        'rows: ' + incomplete.length);
}

// ------------------------------------------------- T10 assurance words ---
{
    // Shape guard, not behavioural: an adjective that means "somebody checked
    // us" is only allowed on a row that carries a proof.
    const words = ['audited', 'certified', 'guaranteed', 'unhackable', 'impenetrable', 'trusted'];
    const bad = [];
    for (const r of table) {
        if (/^PROVEN$/.test(r[3] || '')) continue;
        for (const w of words) {
            if (new RegExp('\\b' + w + '\\b', 'i').test(r[0] || '')) {
                bad.push(w + ' in: ' + (r[0] || '').slice(0, 50));
            }
        }
    }
    ok('T10 no unproven row claims an assurance word', bad.length === 0, bad.join(' | '));
}

// ------------------------------------------------------ T11 links resolve ---
{
    const pages = permalinks();
    const links = Array.from(String(page || '').matchAll(/\(\s*(\/vant\/[^)\s]+)\s*\)/g)).map((m) => m[1]);
    const dead = links.filter((u) => !pages.has(u.replace(/\/$/, '')) && !pages.has(u));
    ok('T11 every /vant/ link on the page resolves to a real permalink',
        dead.length === 0 && links.length >= 3, dead.join(', ') || 'links: ' + links.length);
}

// --------------------------------------------------- T12 section + index ---
{
    ok('T12 the page states the rule and its own limits',
        /##\s+The rule/.test(page) && /##\s+What this page does not claim/.test(page),
        'the rule or the limits section is missing');
    const indexPath = 'docs/about/index.md';
    if (exists(indexPath)) {
        ok('T13 the section index links the page', /trust/.test(read(indexPath) || ''),
            indexPath + ' does not link /about/trust');
    } else {
        // Named skip, not a silent pass: the directory has no index page.
        ok('T13 no docs/about/index.md exists, so there is no index row to check (skipped by name)', true, '');
    }
}

console.log('\n--- RESULTS ---\n');
console.log('  Passed:  ' + pass);
console.log('  Failed:  ' + fail);
process.exit(fail > 0 ? 1 : 0);
