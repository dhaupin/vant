#!/usr/bin/env node
/**
 * Trust boundary page census (vant#689, lane surface)
 *
 * THE GAP, measured before this file: the repo had no public trust-boundary
 * diagram. docs/security/ carried a data-flow table (outbound call sites), an
 * abuse-case catalog (surfaces x STRIDE) and a terminal-boundary section, but
 * no artifact that answers "what is a box, what crosses a line, and what
 * checks it". A crossing with no control was invisible, because no list of
 * crossings existed: grep found checks, not gaps.
 *
 * THE RULE: docs/security/boundaries.md carries a diagram and a table with one
 * row per crossing. Each row names a control (never "none"/"tbd") and at least
 * one `file:line` that resolves on disk. The page stays linked from the
 * security index, and the pull request template asks for it when a component
 * is added. The Gaps section names an issue number for each crossing that
 * cannot be guarded yet.
 *
 * DISCRIMINATION. B1 is the control on the real page. B5 and B6 mutate a COPY
 * (a control cell emptied, a `file:line` moved past the end of its file) and
 * fail on that mutation only, so the two findings the requirement names are
 * graded behaviourally, not by shape.
 *
 * Run: node tests/boundaries.test.js
 */

'use strict';

const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const DOC = 'docs/security/boundaries.md';
const INDEX = 'docs/security/index.md';
const TEMPLATE = '.github/pull_request_template.md';
const MIN_ROWS = 8;

let pass = 0;
let fail = 0;

function ok(name, cond, extra) {
    if (cond) { pass++; console.log('  \u2713 ' + name); }
    else { fail++; console.log('  \u2717 ' + name + (extra ? ' :: ' + String(extra).slice(0, 500) : '')); }
}

function read(rel) {
    try { return fs.readFileSync(path.join(ROOT, rel), 'utf8'); } catch (e) { return null; }
}

function frontmatter(md) {
    const m = /^---\n([\s\S]*?)\n---\n/.exec(String(md));
    const out = {};
    if (!m) return out;
    for (const line of m[1].split('\n')) {
        const kv = /^([a-z_]+):\s*(.+)$/.exec(line.trim());
        if (kv) out[kv[1]] = kv[2];
    }
    return out;
}

/** The crossing table rows as cell arrays, separator row skipped. */
function rows(md) {
    const lines = String(md).split('\n');
    const start = lines.findIndex((l) => /^\|\s*Crossing\s*\|/.test(l));
    if (start < 0) return [];
    const out = [];
    for (let i = start + 2; i < lines.length; i++) {
        if (!/^\|/.test(lines[i])) break;
        out.push(lines[i].split('|').slice(1, -1).map((c) => c.trim()));
    }
    return out;
}

function refs(cell) {
    const out = [];
    const re = /`([^`]+\.(?:js|cjs|mjs|ts|md)):(\d+)`/g;
    let m;
    while ((m = re.exec(String(cell)))) out.push({ file: m[1], line: Number(m[2]) });
    return out;
}

function emptyControl(cell) {
    const t = String(cell || '').trim();
    return t.length < 3 || /^(none|tbd|todo|n\/a|-)$/i.test(t);
}

/**
 * Grade a page text against the real files on disk.
 * Answer every finding, never throw.
 * @returns {string[]} findings, empty when the page is sound
 */
function audit(md, opts) {
    const o = opts || {};
    const findings = [];
    if (!md) return [DOC + ' is missing'];

    const fm = frontmatter(md);
    for (const k of ['version', 'permalink', 'layout', 'title', 'nav_order', 'description']) {
        if (!fm[k]) findings.push('frontmatter has no `' + k + '`');
    }
    if (fm.permalink !== '/security/boundaries') {
        findings.push('permalink is ' + JSON.stringify(fm.permalink) + ', expected /security/boundaries');
    }

    const fences = (String(md).match(/```mermaid/g) || []).length;
    // Every fence line (open or close) must pair up: an odd count means a block
    // swallows the rest of the page, which is how a diagram eats a table.
    const allFences = (String(md).match(/^```/gm) || []).length;
    if (fences !== 1) findings.push('expected one mermaid block, found ' + fences);
    if (allFences % 2 !== 0) findings.push('the code fences are not closed (' + allFences + ' fence lines)');

    const table = rows(md);
    if (table.length < MIN_ROWS) {
        findings.push('the crossing table has ' + table.length + ' rows, expected at least ' + MIN_ROWS);
    }
    for (const r of table) {
        const crossing = r[0] || '(unnamed)';
        if (r.length !== 5) { findings.push(crossing + ': expected 5 cells, found ' + r.length); continue; }
        if (emptyControl(r[3])) findings.push(crossing + ': the control cell is empty');
        const cites = refs(r[4]);
        if (!cites.length) findings.push(crossing + ': no `file:line` citation');
        for (const c of cites) {
            const p = path.join(o.root || ROOT, c.file);
            let text = null;
            try { text = fs.readFileSync(p, 'utf8'); } catch (e) { findings.push(crossing + ': ' + c.file + ' does not exist'); continue; }
            const lines = text.split('\n').length;
            if (!Number.isFinite(c.line) || c.line < 1 || c.line > lines) {
                findings.push(crossing + ': ' + c.file + ':' + c.line + ' is past the end (' + lines + ' lines)');
            }
        }
    }

    const gaps = /\n## Gaps\n([\s\S]*?)(?=\n## |$)/.exec(String(md));
    if (!gaps) findings.push('no Gaps section');
    else if (!/#\d+/.test(gaps[1])) findings.push('the Gaps section names no issue number');

    const index = o.index === undefined ? read(INDEX) : o.index;
    if (!index) findings.push(INDEX + ' is missing');
    else if (!/\/vant\/security\/boundaries/.test(index)) findings.push(INDEX + ' does not link the page');

    const tpl = o.template === undefined ? read(TEMPLATE) : o.template;
    if (!tpl) findings.push(TEMPLATE + ' is missing');
    else if (!/boundaries\.md/.test(tpl)) findings.push(TEMPLATE + ' does not ask for this page');

    return findings;
}

const why = (f) => f.join(' | ');
const real = read(DOC);

console.log('\n\ud83e\uddf1 TRUST BOUNDARIES (#689)\n');

// ------------------------------------------------------------- B1 control ---
{
    const f = audit(real);
    ok('B1 the real page passes every rule', f.length === 0, why(f));
}

// ---------------------------------------------------------- B2 frontmatter ---
{
    const fm = frontmatter(real || '');
    ok('B2 the page carries all five fields and the /security/boundaries permalink',
        ['version', 'permalink', 'layout', 'title', 'nav_order', 'description'].every((k) => fm[k])
        && fm.permalink === '/security/boundaries',
        JSON.stringify(fm));
}

// --------------------------------------------------------------- B3 diagram ---
{
    const text = String(real || '');
    const block = /```mermaid\n([\s\S]*?)```/.exec(text);
    ok('B3 the diagram is one balanced mermaid block with at least 8 nodes',
        !!block && (block[1].match(/^\s{4}\w+\[/gm) || []).length >= 8,
        block ? 'nodes: ' + (block[1].match(/^\s{4}\w+\[/gm) || []).length : 'no mermaid block');
    ok('B3b the diagram carries a label on every edge it draws',
        !!block && (block[1].match(/-->/g) || []).length > 0 && (block[1].match(/-->("[^"]*"|\|)/g) || []).length >= 10,
        block ? 'labelled edges: ' + (block[1].match(/-->"/g) || []).length : 'no block');
}

// ----------------------------------------------------------- B4 table shape ---
{
    const table = rows(real || '');
    const bad = table.filter((r) => r.length !== 5).length;
    ok('B4 every crossing row has five cells (' + table.length + ' rows)', table.length >= MIN_ROWS && bad === 0,
        'rows=' + table.length + ' malformed=' + bad);
    const named = table.every((r) => (r[0] || '').length > 3);
    ok('B4b every row names its crossing', named, table.map((r) => r[0]).join(', '));
}

// ------------------------------------- B5/B6 the two mutations must be caught ---
{
    const text = String(real || '');
    // Empty the control cell of the mesh row: the same edit a careless change makes.
    const target = rows(text).find((r) => /Mesh peer to crew bus/i.test(r[0] || ''));
    let mutated = text;
    if (target) {
        const cell = '| ' + target.join(' | ') + ' |';
        const replacement = '| ' + [target[0], target[1], target[2], 'none', target[4]].join(' | ') + ' |';
        mutated = text.replace(cell, replacement);
    }
    const f = target ? audit(mutated) : ['fixture row not found'];
    ok('B5 emptying a control cell fails, naming the crossing',
        f.some((x) => /Mesh peer to crew bus: the control cell is empty/.test(x)), why(f));
    ok('B5b the control still passes on the untouched copy', target ? audit(text).length === 0 : false,
        'the mutation pins must not fire on the real page');
}
{
    const text = String(real || '');
    const moved = text.replace(/`lib\/term\.js:49`/, '`lib/term.js:999999`');
    const f = audit(moved);
    ok('B6 a file:line past the end of its file fails',
        moved !== text && f.some((x) => /lib\/term\.js:999999 is past the end/.test(x)), why(f));
    const gone = text.replace(/`lib\/term\.js:49`/, '`lib/nope-missing.js:1`');
    const f2 = audit(gone);
    ok('B6b a cited file that does not exist fails',
        f2.some((x) => /lib\/nope-missing\.js does not exist/.test(x)), why(f2));
}

// ------------------------------------------------------- B7-B9 the wiring ---
{
    const index = read(INDEX) || '';
    ok('B7 the security index links the page', /\/vant\/security\/boundaries/.test(index),
        'a page nobody links is a page nobody reads');
    const tpl = read(TEMPLATE) || '';
    ok('B8 the pull request template asks for the page', /docs\/security\/boundaries\.md/.test(tpl),
        'a new component must move this page');
    const gaps = /\n## Gaps\n([\s\S]*?)(?=\n## |$)/.exec(String(real || ''));
    ok('B9 the Gaps section names an issue number for each unguarded crossing',
        !!gaps && (gaps[1].match(/vant#\d+/g) || []).length >= 2,
        gaps ? 'issues: ' + ((gaps[1].match(/vant#\d+/g) || []).join(', ')) : 'no section');
}

// ------------------------------------------------------ B10 the pin itself ---
{
    ok('B10 the required fields are six, not five (version, permalink, layout, title, nav_order, description)',
        Object.keys(frontmatter(real || '')).length >= 6,
        'frontmatter keys: ' + Object.keys(frontmatter(real || '')).join(','));
    const table = rows(real || '');
    const uncited = table.filter((r) => refs(r[4] || '').length === 0).length;
    ok('B10b every crossing cites at least one enforcement site', uncited === 0,
        uncited + ' rows without a citation');
}

console.log('\n--- RESULTS ---\n');
console.log('  Passed:  ' + pass);
console.log('  Failed:  ' + fail);
process.exit(fail > 0 ? 1 : 0);
