#!/usr/bin/env node
/**
 * Clause registry (vant#567): a machine-readable map from a control clause to
 * the artefact in THIS tree that does the work, and the artefact that proves it.
 *
 *   node scripts/clause-registry.js                      # validate + print the map
 *   node scripts/clause-registry.js --check              # validate only; exit 1 on a problem
 *   node scripts/clause-registry.js --json               # resolved rows as JSON
 *   node scripts/clause-registry.js --registry <path>    # validate another registry file
 *
 * Why this exists
 *   A compliance table written in prose rots silently: a renamed function or a
 *   deleted script leaves the row claiming evidence that no longer exists.
 *   Here every row names a path, optionally a string that must appear in that
 *   path, and an evidence artefact. The validator reads the tree, so a dangling
 *   row is a red gate and not a footnote.
 *
 * What it refuses
 *   E_CLAUSE_ID          the clause id is not shaped `A.<n>.<n>`
 *   E_CLAUSE_DUPLICATE   the same clause id twice
 *   E_CLAUSE_NO_MECHANISM a clause with no mechanism
 *   E_MECHANISM_MISSING  a mechanism path that does not exist
 *   E_MECHANISM_SYMBOL   a path that exists but does not hold the named string
 *   E_EVIDENCE_MISSING   an evidence path that does not exist
 *   E_PATH_ESCAPE        a path that resolves outside the tree
 *   E_GAP_OVERLAP        a clause id that appears both as a clause and as a gap
 *   E_REGISTRY_JSON      the file is missing or is not JSON (exit 2: unmeasurable)
 *
 * What it cannot do
 *   It proves a path exists and, when a string is named, that the string is in
 *   the file. It does NOT prove the artefact satisfies the clause: that is a
 *   reviewer's decision, recorded in the row's `note`. The registry is a map,
 *   not a certificate, and this script does not issue one.
 */

'use strict';

const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const REGISTRY_REL = 'labs/clause-registry.json';

const KINDS = new Set(['doc', 'code', 'script', 'test', 'workflow']);
const ID_RE = /^A\.\d{1,2}\.\d{1,2}$/;

const CODES = {
    ID: 'E_CLAUSE_ID',
    DUPLICATE: 'E_CLAUSE_DUPLICATE',
    NO_MECHANISM: 'E_CLAUSE_NO_MECHANISM',
    MISSING: 'E_MECHANISM_MISSING',
    SYMBOL: 'E_MECHANISM_SYMBOL',
    EVIDENCE: 'E_EVIDENCE_MISSING',
    ESCAPE: 'E_PATH_ESCAPE',
    GAP_OVERLAP: 'E_GAP_OVERLAP'
};

function problem(code, where, detail) {
    return { code, where, detail };
}

/**
 * Resolve one reference against the tree.
 * @returns {{ok: true, file: string}|{ok: false, problem: object}}
 */
function resolveRef(refObj, where, label, problems, root) {
    if (!refObj || typeof refObj.path !== 'string' || !refObj.path) {
        problems.push(problem(where === 'mechanism' ? CODES.NO_MECHANISM : CODES.EVIDENCE, label, 'no path named'));
        return null;
    }
    if (refObj.kind && !KINDS.has(refObj.kind)) {
        problems.push(problem(CODES.MISSING, label, `unknown kind '${refObj.kind}'`));
        return null;
    }
    const full = path.resolve(root, refObj.path);
    const inside = full === root || full.startsWith(root + path.sep);
    if (!inside) {
        problems.push(problem(CODES.ESCAPE, label, `'${refObj.path}' resolves outside the tree`));
        return null;
    }
    let src;
    try {
        src = fs.readFileSync(full, 'utf8');
    } catch (e) {
        problems.push(problem(where === 'mechanism' ? CODES.MISSING : CODES.EVIDENCE, label, `'${refObj.path}' not found`));
        return null;
    }
    if (typeof refObj.contains === 'string' && refObj.contains) {
        if (!src.includes(refObj.contains)) {
            problems.push(problem(CODES.SYMBOL, label,
                `'${refObj.path}' exists but does not contain '${refObj.contains}'`));
            return null;
        }
    }
    return { ok: true, file: refObj.path };
}

/**
 * Validate a parsed registry against the tree.
 * @param {object} registry parsed JSON
 * @param {{root?: string}} [options]
 * @returns {{ok: boolean, problems: object[], clauses: object[], gaps: object[], counts: object}}
 */
function validate(registry, options = {}) {
    const root = options.root || ROOT;
    const problems = [];
    const clauses = [];
    const gaps = [];

    if (!registry || typeof registry !== 'object' || Array.isArray(registry)) {
        return {
            ok: false,
            problems: [problem(CODES.MISSING, 'registry', 'the registry is not an object')],
            clauses, gaps, counts: { clauses: 0, gaps: 0, mapped: 0 }
        };
    }
    if (registry.schema !== 1) {
        problems.push(problem(CODES.MISSING, 'registry', `unsupported schema '${registry.schema}'`));
    }
    if (!Array.isArray(registry.clauses)) {
        problems.push(problem(CODES.MISSING, 'registry', 'no clauses array'));
        return { ok: false, problems, clauses, gaps, counts: { clauses: 0, gaps: 0, mapped: 0 } };
    }

    const seen = new Set();
    for (const [index, clause] of registry.clauses.entries()) {
        const label = clause && clause.id ? clause.id : `clauses[${index}]`;
        if (!clause || typeof clause.id !== 'string' || !ID_RE.test(clause.id)) {
            problems.push(problem(CODES.ID, label, 'the id must look like A.5.15'));
            continue;
        }
        if (seen.has(clause.id)) {
            problems.push(problem(CODES.DUPLICATE, label, 'the same clause id appears twice'));
            continue;
        }
        seen.add(clause.id);
        if (typeof clause.title !== 'string' || !clause.title.trim()) {
            problems.push(problem(CODES.NO_MECHANISM, label, 'no title'));
        }
        const mechanism = resolveRef(clause.mechanism, 'mechanism', label, problems, root);
        const evidence = resolveRef(clause.evidence, 'evidence', label, problems, root);
        if (mechanism && evidence) {
            clauses.push({
                id: clause.id,
                title: clause.title || '',
                mechanism: clause.mechanism,
                evidence: clause.evidence,
                note: typeof clause.note === 'string' ? clause.note : ''
            });
        }
    }

    const gapIds = new Set();
    for (const [index, gap] of (Array.isArray(registry.gaps) ? registry.gaps : []).entries()) {
        const label = gap && gap.id ? gap.id : `gaps[${index}]`;
        if (!gap || typeof gap.id !== 'string' || !ID_RE.test(gap.id)) {
            problems.push(problem(CODES.ID, label, 'the id must look like A.5.15'));
            continue;
        }
        if (seen.has(gap.id)) {
            problems.push(problem(CODES.GAP_OVERLAP, label, 'this clause is mapped AND listed as a gap'));
            continue;
        }
        if (gapIds.has(gap.id)) {
            problems.push(problem(CODES.DUPLICATE, label, 'the same gap id appears twice'));
            continue;
        }
        gapIds.add(gap.id);
        if (typeof gap.why !== 'string' || gap.why.trim().length < 10) {
            problems.push(problem(CODES.NO_MECHANISM, label, 'a gap must say why it has no mechanism'));
            continue;
        }
        if (gap.mechanism) {
            problems.push(problem(CODES.GAP_OVERLAP, label, 'a gap must not name a mechanism: that makes it a clause'));
            continue;
        }
        gaps.push({ id: gap.id, title: gap.title || '', why: gap.why });
    }

    return {
        ok: problems.length === 0,
        problems,
        clauses,
        gaps,
        counts: { clauses: clauses.length, gaps: gaps.length, mapped: clauses.length }
    };
}

function loadRegistry(file) {
    const text = fs.readFileSync(file, 'utf8');
    return JSON.parse(text);
}

function render(result) {
    const lines = [];
    lines.push('# Clause registry');
    lines.push('');
    lines.push('| clause | title | mechanism | evidence |');
    lines.push('|---|---|---|---|');
    for (const row of result.clauses) {
        const mech = row.mechanism.path + (row.mechanism.contains ? ` [contains "${row.mechanism.contains}"]` : '');
        lines.push(`| ${row.id} | ${row.title} | ${mech} | ${row.evidence.path} |`);
    }
    if (result.gaps.length) {
        lines.push('');
        lines.push('## Gaps, named');
        lines.push('');
        for (const gap of result.gaps) lines.push(`- ${gap.id} ${gap.title}: ${gap.why}`);
    }
    return lines.join('\n');
}

function main(argv) {
    const asJson = argv.includes('--json');
    const check = argv.includes('--check');
    const at = argv.indexOf('--registry');
    const file = at >= 0 && argv[at + 1] ? path.resolve(argv[at + 1]) : path.join(ROOT, REGISTRY_REL);

    let registry;
    try {
        registry = loadRegistry(file);
    } catch (e) {
        console.error(`CLAUSE REGISTRY: E_REGISTRY_JSON ${file}: ${e.message.split('\n')[0]}`);
        return 2;
    }

    const result = validate(registry, { root: ROOT });

    if (asJson) {
        console.log(JSON.stringify({ ok: result.ok, counts: result.counts, problems: result.problems, clauses: result.clauses, gaps: result.gaps }, null, 2));
        return result.ok ? 0 : 1;
    }

    for (const p of result.problems) console.error(`${p.code} ${p.where}: ${p.detail}`);

    if (check) {
        if (result.ok) {
            console.log(`CLAUSE REGISTRY: ok (${result.counts.clauses} clauses mapped, ${result.counts.gaps} gaps named, 0 dangling)`);
            return 0;
        }
        console.error(`CLAUSE REGISTRY: ${result.problems.length} problem(s)`);
        return 1;
    }

    console.log(render(result));
    if (result.ok) {
        console.log(`\nCLAUSE REGISTRY: ${result.counts.clauses} clauses mapped, ${result.counts.gaps} gaps named, 0 dangling.`);
        console.log('A mapping is not a certificate: each row names an artefact a reviewer can read.');
        return 0;
    }
    console.error(`\nCLAUSE REGISTRY: ${result.problems.length} problem(s) - fix the rows above.`);
    return 1;
}

module.exports = { validate, loadRegistry, render, main, CODES, KINDS, ID_RE, REGISTRY_REL };

if (require.main === module) {
    process.exit(main(process.argv.slice(2)));
}
