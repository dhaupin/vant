#!/usr/bin/env node
/**
 * Docs frontmatter gate (pass 153, hardened with coreforge schema checks).
 *
 * docs/advanced/style.md requires every page to carry all 6 frontmatter
 * fields (version, permalink, layout, title, description, nav_order) — but
 * until now NOTHING enforced it, and pass 151 found 2 of 118 pages missing
 * `layout:` with a real consequence: docs/_config.yml has no `defaults`
 * block, so Jekyll renders a layout-less page as raw HTML with no site
 * chrome. Silent breakage, invisible to every regex gate until now.
 *
 * Checks every markdown page under docs/:
 *   - all 6 style.md-required fields present and non-empty
 *   - permalink is absolute-ish (starts with /) — the site links by it
 *   - nav_order is an integer
 *   - permalinks are unique after quote/slash normalization (two pages
 *     cannot quietly claim one URL; Jekyll picks by read order)
 *   - top-level frontmatter scalars parse as valid YAML scalars: parentheses
 *     and stray quotes cannot pass as a plain value
 *   - CRLF files are read as frontmatter too, not rejected as missing
 *
 * NOTE: the version field is PRESENCE-only. style.md defines it as
 * "version introduced", which legitimately differs from package.json
 * (e.g. "0.8.5" pages on a 0.8.6 package); equality would be a false
 * positive. Drift of the *current* version is caught in judgment reads.
 *
 * Exit 1 on any violation, evidence inline.
 *
 * `--json` (vant#558) answers the one machine shape from scripts/gate-json.js
 * (`docs-frontmatter`); without it the human output is byte-identical to
 * before (the human failure lines still go to STDERR).
 */
const fs = require('fs');
const path = require('path');
const YAML = require('yaml');
const gateJson = require('./gate-json');

const ROOT = path.resolve(__dirname, '..');
const DOCS = path.join(ROOT, 'docs');
const json = gateJson.wantsJson();

const REQUIRED = ['version', 'permalink', 'layout', 'title', 'description', 'nav_order'];

const problems = [];
let pages = 0;
const permalinks = new Map();
/** Record one violation: the human line and the JSON shape agree on the words. */
function problem(code, file, message) {
    problems.push(gateJson.finding(code, file, null, message));
}

// Is a frontmatter scalar valid YAML? Quoted and block scalars go through
// the same parser; an unquoted scalar must not carry a trailing comment.
function scalarProblem(raw) {
    const v = raw.trim();
    if (!v) return 'is empty';
    if (/^[|>]/.test(v)) return null; // block scalar
    if (!/^['"]/.test(v) && /\s#/.test(v)) {
        return 'is unquoted and contains " #", which YAML reads as a comment (quote it)';
    }
    try {
        const parsed = YAML.parse(v);
        if (parsed === null || parsed === undefined) return 'is empty';
        if (typeof parsed === 'object') return 'is not a plain YAML scalar; quote it';
        return null;
    } catch (e) {
        return `is not valid YAML (${String(e.message).split('\n')[0]}); quote it or fix the value`;
    }
}

(function walk(d) {
    for (const f of fs.readdirSync(d, { withFileTypes: true })) {
        const p = d + '/' + f.name;
        if (f.isDirectory() && !f.name.startsWith('_') && f.name !== 'node_modules') walk(p);
        else if (f.name.endsWith('.md')) {
            pages++;
            const rel = path.relative(ROOT, p);
            // A Windows checkout (or Notepad) writes CRLF; the frontmatter is
            // the same frontmatter, and `---\r` used to read as missing.
            const text = fs.readFileSync(p, 'utf8').replace(/\r\n/g, '\n');
            const fm = text.match(/^---\n([\s\S]*?)\n---/);
            if (!fm) { problem('missing-frontmatter', rel, 'no frontmatter block'); continue; }
            const block = fm[1];
            for (const field of REQUIRED) {
                const m = block.match(new RegExp(`^${field}:\\s*(.*\\S)`, 'm'));
                if (!m) { problem('missing-field', rel, `missing frontmatter field "${field}"`); continue; }
                const val = m[1].trim();
                if (!val || val === '""' || val === "''") {
                    problem('empty-field', rel, `frontmatter field "${field}" is empty`);
                    continue;
                }
                const unquoted = val.replace(/^['"]|['"]$/g, '');
                if (field === 'permalink' && !unquoted.startsWith('/')) {
                    problem('permalink-relative', rel, `permalink "${val}" should start with / (site links by it)`);
                }
                if (field === 'nav_order' && !/^-?\d+$/.test(unquoted)) {
                    problem('nav-order', rel, `nav_order "${val}" is not an integer`);
                }
            }
            const pm = block.match(/^permalink:\s*(.*\S)/m);
            if (pm) {
                const key = pm[1].trim().replace(/^['"]|['"]$/g, '').replace(/^\/+|\/+$/g, '');
                if (permalinks.has(key)) {
                    problem('duplicate-permalink', rel, `permalink "${pm[1].trim()}" is already served by ${permalinks.get(key)} - two pages cannot share one URL`);
                } else {
                    permalinks.set(key, rel);
                }
            }
            for (const line of block.split('\n')) {
                if (/^\s/.test(line)) continue; // nested value or continuation
                const mm = line.match(/^([A-Za-z_][\w-]*):\s*(.*\S)\s*$/);
                if (!mm) continue;
                const err = scalarProblem(mm[2]);
                if (err) problem('invalid-scalar', rel, `frontmatter field "${mm[1]}" ${err}`);
            }
        }
    }
})(DOCS);

if (json) {
    const answer = gateJson.report('docs-frontmatter', pages, problems);
    gateJson.emit(answer);
    process.exit(gateJson.exitCode(answer));
}
if (problems.length) {
    console.error(`FRONTMATTER: FAIL (${problems.length} issue${problems.length === 1 ? '' : 's'} in ${pages} pages)`);
    for (const p of problems) console.error('  ' + p.file + ': ' + p.message);
    process.exit(1);
}
console.log(`FRONTMATTER: PASS (${pages} pages, all ${REQUIRED.length} fields + format checks)`);
