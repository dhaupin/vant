#!/usr/bin/env node
/**
 * Abuse-case catalog gate (vant#691).
 *
 * `docs/security/abuse-cases.md` is a surface x STRIDE catalog. A catalog that
 * nothing checks drifts: a test is renamed, a surface is split, a cell is left
 * blank, and the document still reads complete. This script is the check.
 *
 * It fails on:
 *   - a surface in SURFACES with no `### <id>` section (nobody catalogued it),
 *   - a section id that is not in SURFACES (the registry and the catalog drifted),
 *   - a surface without all six STRIDE letters, or with a letter twice,
 *   - a row whose abuse case is empty,
 *   - a `test:` evidence path that does not exist,
 *   - a `gap:` evidence without an issue number and a reason,
 *   - a registered module path that does not exist.
 *
 * The registry below is the census. Adding a surface to the product means
 * adding it here AND giving it six cells; the gate makes the second half
 * mandatory.
 *
 * Usage:
 *   node scripts/abuse-catalog.js            # check the real catalog
 *   node scripts/abuse-catalog.js --json     # the verdict as data
 *   node scripts/abuse-catalog.js --file X   # check another file (fixtures)
 *
 * Exit: 0 clean, 1 findings, 2 the file could not be read.
 */

'use strict';

const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const DEFAULT_CATALOG = path.join(ROOT, 'docs', 'security', 'abuse-cases.md');

/** Every surface the catalog must cover, and the code path that owns it. */
const SURFACES = [
    { id: 'mcp-door', module: 'lib/mcp.js' },
    { id: 'rest-door', module: 'lib/server.js' },
    { id: 'webhooks', module: 'lib/webhooks.js' },
    { id: 'brain-write', module: 'lib/brain.js' },
    { id: 'traveler', module: 'lib/traveler.js' },
    { id: 'mesh-peer', module: 'lib/crew-bus.js' },
    { id: 'crypto', module: 'lib/encrypt.js' },
    { id: 'horcrux', module: 'lib/transform.js' },
    { id: 'search-context', module: 'lib/search.js' },
    { id: 'agent-exec', module: 'lib/connectors/node.js' },
    { id: 'ci-workflows', module: '.github/workflows' },
    { id: 'escrow-authority', module: 'lib/escrow.js' },
    { id: 'islands', module: 'lib/islands.js' },
    { id: 'secrets-config', module: 'lib/config.js' }
];

const LETTERS = ['S', 'T', 'R', 'I', 'D', 'E'];

const LETTER_NAMES = {
    S: 'Spoofing',
    T: 'Tampering',
    R: 'Repudiation',
    I: 'Information disclosure',
    D: 'Denial of service',
    E: 'Elevation of privilege'
};

/**
 * Parse the markdown into surface -> rows.
 * A row is a three-cell table line under a `### <surface>` heading.
 */
function parseCatalog(markdown) {
    const surfaces = new Map();
    let current = null;
    for (const raw of String(markdown || '').split(/\r?\n/)) {
        const line = raw.trim();
        const heading = line.match(/^###\s+(\S+)\s*$/);
        if (heading) {
            current = heading[1];
            if (!surfaces.has(current)) surfaces.set(current, []);
            continue;
        }
        if (/^##\s+/.test(line)) { current = null; continue; }
        if (!current || !line.startsWith('|')) continue;
        const cells = line.replace(/^\|/, '').replace(/\|$/, '').split('|').map((c) => c.trim());
        if (cells.length !== 3) continue;
        if (/^STRIDE$/i.test(cells[0])) continue;      // header
        if (/^-{2,}$/.test(cells[0].replace(/\s/g, ''))) continue; // separator
        surfaces.get(current).push({
            surface: current,
            letter: cells[0].toUpperCase(),
            abuse: cells[1],
            evidence: cells[2]
        });
    }
    return surfaces;
}

/** `test: tests/x.test.js` or `gap: #NNN - reason`. */
function parseEvidence(raw) {
    const text = String(raw || '').replace(/`/g, '').trim();
    let m = text.match(/^test:\s*(tests\/[A-Za-z0-9._\/-]+\.test\.js)$/);
    if (m) return { kind: 'test', path: m[1] };
    m = text.match(/^gap:\s*#(\d+)\s+-\s+(.{10,})$/);
    if (m) return { kind: 'gap', issue: Number(m[1]), reason: m[2].trim() };
    return { kind: 'invalid', raw: text };
}

/**
 * Check a catalog.
 *
 * @param {string} markdown
 * @param {{root?:string, checkModules?:boolean}} [opts]
 * @returns {{ok:boolean, problems:Array, stats:object, surfaces:string[]}}
 */
function validate(markdown, opts = {}) {
    const root = opts.root || ROOT;
    const checkModules = opts.checkModules !== false;
    const problems = [];
    const surfaces = parseCatalog(markdown);
    const stats = { surfaces: surfaces.size, rows: 0, tests: 0, gaps: 0, byLetter: {}, bySurface: {} };
    for (const letter of LETTERS) stats.byLetter[letter] = 0;

    const fail = (surface, letter, problem) => problems.push({ surface, letter, problem });

    if (checkModules) {
        for (const s of SURFACES) {
            if (!fs.existsSync(path.join(root, s.module))) {
                fail(s.id, '*', 'registered module is missing: ' + s.module);
            }
        }
    }
    for (const s of SURFACES) {
        if (!surfaces.has(s.id)) fail(s.id, '*', 'surface has no section in the catalog');
    }

    for (const [id, rows] of surfaces) {
        if (!SURFACES.some((s) => s.id === id)) {
            fail(id, '*', 'surface is not in the registry (scripts/abuse-catalog.js)');
        }
        stats.bySurface[id] = rows.length;
        for (const letter of LETTERS) {
            const count = rows.filter((r) => r.letter === letter).length;
            if (count === 0) fail(id, letter, 'no row for this STRIDE letter (' + LETTER_NAMES[letter] + ')');
            if (count > 1) fail(id, letter, 'more than one row for this STRIDE letter');
        }
        for (const row of rows) {
            stats.rows++;
            if (!LETTERS.includes(row.letter)) {
                fail(id, row.letter || '?', 'not a STRIDE letter (S, T, R, I, D, E)');
                continue;
            }
            stats.byLetter[row.letter]++;
            if (String(row.abuse).replace(/[`*_]/g, '').trim().length < 10) {
                fail(id, row.letter, 'abuse case is empty or too short');
            }
            const evidence = parseEvidence(row.evidence);
            if (evidence.kind === 'test') {
                stats.tests++;
                if (!fs.existsSync(path.join(root, evidence.path))) {
                    fail(id, row.letter, 'cited test does not exist: ' + evidence.path);
                }
            } else if (evidence.kind === 'gap') {
                stats.gaps++;
            } else {
                fail(id, row.letter,
                    'evidence must be `test: tests/x.test.js` or `gap: #NNN - reason`, got: '
                    + JSON.stringify(evidence.raw || ''));
            }
        }
    }

    return { ok: problems.length === 0, problems, stats, surfaces: Array.from(surfaces.keys()) };
}

function main(argv) {
    const args = argv.slice(2);
    const at = args.indexOf('--file');
    const file = at !== -1 && args[at + 1] ? path.resolve(args[at + 1]) : DEFAULT_CATALOG;
    const json = args.includes('--json');

    let text;
    try { text = fs.readFileSync(file, 'utf8'); }
    catch (e) {
        console.error('abuse-catalog: cannot read ' + file + ': ' + e.message);
        return 2;
    }
    const res = validate(text, { root: ROOT });

    if (json) {
        console.log(JSON.stringify({ file, ok: res.ok, problems: res.problems, stats: res.stats }, null, 2));
    } else if (res.ok) {
        console.log('abuse catalog: ' + res.stats.surfaces + ' surfaces, ' + res.stats.rows + ' rows ('
            + res.stats.tests + ' test-mapped, ' + res.stats.gaps + ' accepted gaps)');
        console.log('per STRIDE letter: ' + LETTERS.map((l) => l + ' ' + res.stats.byLetter[l]).join(', '));
    } else {
        console.log('abuse catalog: ' + res.problems.length + ' finding(s) in ' + file);
        for (const p of res.problems) console.log('  FAIL ' + p.surface + ' ' + p.letter + ': ' + p.problem);
    }
    return res.ok ? 0 : 1;
}

module.exports = { ROOT, DEFAULT_CATALOG, SURFACES, LETTERS, LETTER_NAMES, parseCatalog, parseEvidence, validate };

if (require.main === module) {
    process.exit(main(process.argv));
}
