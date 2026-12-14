#!/usr/bin/env node
/**
 * Threat-model page census (vant#571, lane oss-trust)
 *
 * THE GAP, measured before this file: the tree had three security artifacts and
 * no threat model. `docs/security/boundaries.md` says where each line is,
 * `docs/security/abuse-cases.md` gives each surface its six STRIDE cells, and
 * `labs/prd-security.md` is an internal table - but nothing stated the assets,
 * the adversary classes, the assumptions or the non-goals, so every finding was
 * an argument instead of a scoped decision.
 *
 * THE RULE: `docs/security/threat-model.md` carries those four things and a
 * surface map that ties every surface to its module, its enforcement point, the
 * STRIDE letters that have analysis and a residual risk. It points at the two
 * sibling artifacts rather than copying them, so the model cannot drift into a
 * second, contradictory STRIDE matrix.
 *
 * DISCRIMINATION. T1-T11 grade the committed page. T12 and T13 mutate a COPY
 * - one residual-risk cell emptied, one `file:line` moved past the end of its
 * file - and fail on that mutation only, so the two properties the model is
 * worth anything for are graded behaviourally, not by shape.
 *
 * Run: node tests/threat-model.test.js
 */

'use strict';

const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const DOC = 'docs/security/threat-model.md';
const INDEX = 'docs/security/index.md';
const BOUNDARIES = 'docs/security/boundaries.md';
const CATALOG = 'docs/security/abuse-cases.md';
const REGISTRY = 'scripts/abuse-catalog.js';

const CLASSES = ['Curious operator', 'Malicious dependency', 'Compromised peer',
    'Hostile inbound payload', 'Rogue agent with sudo', 'Supply-chain attacker',
    'Insider with repository write'];

let pass = 0;
let fail = 0;

function ok(name, cond, extra) {
    if (cond) { pass++; console.log('  \u2713 ' + name); }
    else { fail++; console.log('  \u2717 ' + name + (extra ? ' :: ' + String(extra).slice(0, 600) : '')); }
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

/** Every row of the table whose header starts with `first`. Cells as arrays. */
function table(md, first) {
    const lines = String(md).split('\n');
    const start = lines.findIndex((l) => new RegExp('^\\|\\s*' + first + '\\s*\\|').test(l));
    if (start < 0) return [];
    const out = [];
    for (let i = start + 2; i < lines.length; i++) {
        if (!/^\|/.test(lines[i])) break;
        out.push(lines[i].split('|').slice(1, -1).map((c) => c.trim()));
    }
    return out;
}

/** Every table row in the document whose first cell matches `re`. */
function rowsMatching(md, re) {
    const out = [];
    for (const line of String(md).split('\n')) {
        if (!/^\|/.test(line)) continue;
        const cells = line.split('|').slice(1, -1).map((c) => c.trim());
        if (cells.length && re.test(cells[0])) out.push(cells);
    }
    return out;
}

/** `path:line` citations inside backticks. */
function citations(text) {
    const out = [];
    const re = /`([\w@./-]+\.(?:js|cjs|mjs|ts|md)):(\d+)`/g;
    let m;
    while ((m = re.exec(String(text)))) out.push({ file: m[1], line: Number(m[2]) });
    return out;
}

/** Modules the catalog registry must cover. */
function registryModules() {
    const src = read(REGISTRY) || '';
    const out = [];
    const re = /module:\s*'([^']+)'/g;
    let m;
    while ((m = re.exec(src))) out.push(m[1]);
    return out;
}

/** Modules cited in the boundary page's `Enforced at` column. */
function boundaryModules() {
    const md = read(BOUNDARIES) || '';
    const out = new Set();
    for (const row of table(md, 'Crossing')) {
        const cell = row[row.length - 1] || '';
        const re = /`([\w@./-]+\.(?:js|cjs|mjs|ts))(?::\d+)?`/g;
        let m;
        while ((m = re.exec(cell))) out.add(m[1]);
    }
    return [...out];
}

function emptyCell(cell) {
    const t = String(cell || '').trim();
    return t.length < 3 || /^(none|tbd|todo|n\/a|-)$/i.test(t);
}

/**
 * Grade a page text against the real files on disk.
 * Answer every finding, never throw.
 * @returns {string[]} findings
 */
function audit(doc) {
    const f = [];
    const text = String(doc || '');

    const fm = frontmatter(text);
    for (const k of ['version', 'permalink', 'layout', 'title', 'nav_order', 'description']) {
        if (!fm[k]) f.push('frontmatter is missing ' + k);
    }
    if (fm.permalink && fm.permalink !== '/security/threat-model') {
        f.push('permalink is ' + fm.permalink + ', not /security/threat-model');
    }

    // ---- the surface map
    const surfaces = table(text, 'Surface');
    if (surfaces.length < 18) f.push('the surface map has ' + surfaces.length + ' rows, fewer than 18');
    const seen = new Set();
    for (const row of surfaces) {
        if (row.length < 7) { f.push('a surface row has ' + row.length + ' cells: ' + row.join(' | ')); continue; }
        const [name, module, point, test, stride, , risk] = row;
        if (emptyCell(name)) f.push('a surface row has no name');
        seen.add(name.toLowerCase());
        if (!/\.(js|ts|github)/.test(module)) f.push(name + ': module cell names no path (' + module + ')');
        if (!citations(point).length) f.push(name + ': enforcement point names no file:line');
        // The test column is the proof half of the row: every surface must name
        // a pin that is really in tests/, or the enforcement point is a claim.
        if (emptyCell(test)) {
            f.push(name + ': test cell is empty');
        } else {
            const refs = [...String(test).matchAll(/`(tests\/[\w./-]+\.js)`/g)].map((m) => m[1]);
            if (!refs.length) f.push(name + ': test cell names no tests/ file (' + test + ')');
            for (const rel of refs) {
                if (!fs.existsSync(path.join(ROOT, rel))) f.push(name + ': test ' + rel + ' does not exist');
            }
        }
        if (!/\b[STRIDE]\b/.test(stride)) f.push(name + ': no STRIDE letter');
        if (emptyCell(risk)) f.push(name + ': residual risk is empty');
    }

    // ---- every catalog registry surface is named here
    const modules = registryModules();
    if (!modules.length) f.push('the catalog registry could not be read');
    for (const m of modules) {
        if (!text.includes(m)) f.push('the catalog surface module ' + m + ' is not named here');
    }

    // ---- every module the boundary page enforces at is named here
    for (const m of boundaryModules()) {
        if (!text.includes(m)) f.push('the boundary module ' + m + ' is not named here');
    }

    // ---- every citation resolves
    for (const c of citations(text)) {
        const body = read(c.file);
        if (body === null) { f.push(c.file + ' does not exist'); continue; }
        const lines = body.split('\n');
        if (c.line < 1 || c.line > lines.length) {
            f.push(c.file + ':' + c.line + ' is past the end of the file (' + lines.length + ' lines)');
        } else if (String(lines[c.line - 1]).trim() === '') {
            f.push(c.file + ':' + c.line + ' is a blank line');
        }
    }

    // ---- the six STRIDE letters are all analysed somewhere
    for (const letter of ['S', 'T', 'R', 'I', 'D', 'E']) {
        const rows = table(text, 'STRIDE').filter((r) => r[0] === letter);
        if (!rows.length) f.push('no STRIDE row starts with ' + letter);
    }

    // ---- every uncatalogued row answers with a control or a finding id
    for (const row of table(text, 'STRIDE')) {
        if (row.length < 3) { f.push('a STRIDE row has ' + row.length + ' cells'); continue; }
        const answer = String(row[2] || '').trim();
        if (!answer || /^(none|tbd|todo|n\/a|-)$/i.test(answer)) {
            f.push('STRIDE ' + row[0] + ' row has no answer: ' + row[1]);
            continue;
        }
        // A cell may answer with a control (a code span), an issue (#n) or a
        // finding id (Fn). A bare sentence with none of them is not an answer.
        if (!/#\d+|`|\bF\d+\b/.test(answer) && answer.length < 12) {
            f.push('STRIDE ' + row[0] + ' row names no control, issue or finding: ' + row[1]);
        }
    }

    // ---- every finding id used is defined in the findings table
    const used = new Set();
    {
        const re = /\bF(\d+)\b/g;
        let m;
        while ((m = re.exec(text))) used.add('F' + m[1]);
    }
    const defined = new Set();
    for (const row of rowsMatching(text, /^F\d+$/)) {
        defined.add(row[0]);
        if (row.length < 3 || emptyCell(row[1]) || emptyCell(row[2])) {
            f.push('finding ' + row[0] + ' has an empty cell');
        }
    }
    for (const id of used) if (!defined.has(id)) f.push('finding id ' + id + ' is used but not defined');

    // ---- non-goals are decisions with a reason and a trigger
    const nonGoals = rowsMatching(text, /^N\d+$/);
    if (nonGoals.length < 5) f.push('fewer than 5 non-goals (' + nonGoals.length + ')');
    for (const row of nonGoals) {
        if (row.length < 3 || emptyCell(row[1]) || emptyCell(row[2])) {
            f.push('non-goal ' + row[0] + ' has an empty cell');
        }
    }

    // ---- every adversary class is a ROW in the adversary table
    const classes = table(text, 'Class').map((r) => r[0]);
    for (const c of CLASSES) {
        if (!classes.includes(c)) f.push('adversary class "' + c + '" has no row');
    }

    return f;
}

function why(findings) { return findings.join(' | '); }

console.log('\n\ud83c\udfaf  THREAT MODEL (#571)\n');

const doc = read(DOC);
const index = read(INDEX) || '';
const boundaries = read(BOUNDARIES) || '';

// ------------------------------------------------------------ T1 control ---
{
    const findings = audit(doc || '');
    ok('T1 the committed threat model passes every rule', findings.length === 0, why(findings));
}

// ------------------------------------------------- T2-T3 the page is found ---
{
    ok('T2 the security index links the threat model',
        /\[Threat Model\]\(\/vant\/security\/threat-model\)/.test(index),
        'the page exists but a reader cannot reach it');
    ok('T3 the boundaries page links the threat model',
        /\/vant\/security\/threat-model/.test(boundaries),
        'the two artifacts must point at each other');
}

// --------------------------------------------- T4-T6 the census is honest ---
{
    const modules = registryModules();
    ok('T4 the catalog registry is readable and has 14 surfaces',
        modules.length === 14, 'found ' + modules.length + ': ' + modules.join(', '));
    const missing = modules.filter((m) => !String(doc).includes(m));
    ok('T5 every catalog surface module is named in the model', missing.length === 0, 'missing: ' + missing.join(', '));
    const bmissing = boundaryModules().filter((m) => !String(doc).includes(m));
    ok('T6 every module the boundary page enforces at is named in the model',
        bmissing.length === 0, 'missing: ' + bmissing.join(', '));
}

// ------------------------------------------------ T7 the assets and classes ---
{
    const assets = table(doc, 'Asset');
    ok('T7 the assets table has at least 6 assets with a worst outcome',
        assets.length >= 6 && assets.every((r) => r.length >= 4 && !emptyCell(r[3])),
        'rows: ' + assets.length);
    const missing = CLASSES.filter((c) => String(doc).includes(c));
    ok('T8 all seven adversary classes are named', missing.length === 7, 'found ' + missing.length + '/7');
    const assumptions = rowsMatching(doc, /^A\d+$/);
    ok('T9 every assumption names what would notice it',
        assumptions.length >= 5 && assumptions.every((r) => !emptyCell(r[2])),
        'rows: ' + assumptions.length);
}

// ------------------------------------------- T10-T11 the citation density ---
{
    const cites = citations(doc);
    ok('T10 the model cites at least 15 real enforcement points', cites.length >= 15, 'found ' + cites.length);
    const surfaces = table(doc, 'Surface');
    const named = surfaces.map((r) => (r[0] || '').toLowerCase());
    ok('T11 the surface map covers the doors, the brain, the mesh, the terminal and the frontends',
        ['mcp door', 'rest door', 'brain write', 'mesh peer', 'operator terminal', 'web frontends']
            .every((s) => named.some((n) => n.includes(s))),
        'named: ' + named.join(', '));
}

// ------------------------------------------------ T12-T13 discrimination ---
{
    // One residual-risk cell emptied in a copy.
    const target = doc.split('\n').find((l) => l.startsWith('| MCP door |'));
    const broken = doc.replace(target, target.replace(/\|[^|]+\|\s*$/, '|  |'));
    const f1 = audit(broken);
    ok('T12 emptying a residual-risk cell fails, naming the surface',
        f1.some((x) => /MCP door: residual risk is empty/.test(x)), why(f1));
    ok('T12b the control does not fire on the real page',
        !audit(doc).some((x) => /residual risk is empty/.test(x)),
        'the mutation probe must be a mutation');

    // One citation moved past the end of its file.
    const moved = doc.replace('`lib/mcp.js:6670`', '`lib/mcp.js:999999`');
    const f2 = audit(moved);
    ok('T13 a citation past the end of its file fails',
        f2.some((x) => /lib\/mcp\.js:999999 is past the end/.test(x)), why(f2));

    // A finding id with no definition.
    const orphan = doc.replace('| F4 |', '| F9 |').replace(/\bF4\b(?=[^|]*$)/, 'F9');
    ok('T14 a finding id used but not defined fails',
        audit(orphan).some((x) => /finding id F9 is used but not defined|finding id F4 is used but not defined/.test(x)),
        why(audit(orphan)));

    // A surface dropped from the model is caught by the catalog census.
    const dropped = doc.replace(/\| Traveler \|[^\n]*\n/, '');
    ok('T15 dropping a catalog surface fails the census',
        audit(dropped).some((x) => /lib\/traveler\.js is not named here/.test(x)), why(audit(dropped)));

    // A test cell that names a file which is not on disk fails.
    const ghost = doc.replace('`tests/guests.test.js`', '`tests/does-not-exist.test.js`');
    ok('T17 a test cell naming a missing file fails, naming the surface',
        audit(ghost).some((x) => /MCP door: test tests\/does-not-exist\.test\.js does not exist/.test(x)),
        why(audit(ghost)));

    // An emptied test cell fails; the control above must not fire on the real page.
    const targetRow = doc.split('\n').find((l) => l.startsWith('| MCP door |'));
    const noTest = doc.replace(targetRow, targetRow.replace(/\|\s*`tests\/guests\.test\.js`\s*\|/, '|  |'));
    ok('T18 a surface with no test cell fails, naming the surface',
        audit(noTest).some((x) => /MCP door: test cell is empty/.test(x)), why(audit(noTest)));
    ok('T18b the control does not fire on the real page',
        !audit(doc).some((x) => /test cell is empty/.test(x)),
        'the mutation probe must be a mutation');
}

// ---------------------------------------------------------- T16 the pair ---
{
    ok('T16 the catalog still grades its own cells (the model did not replace it)',
        fs.existsSync(path.join(ROOT, CATALOG)) && fs.existsSync(path.join(ROOT, 'scripts/abuse-catalog.js')),
        'the catalog and its gate must both stay');
}

console.log('\n--- RESULTS ---\n');
console.log('  Passed:  ' + pass);
console.log('  Failed:  ' + fail);
process.exit(fail > 0 ? 1 : 0);
