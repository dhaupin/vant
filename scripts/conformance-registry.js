#!/usr/bin/env node
/**
 * ISO 9001 conformance registry (vant#567): a machine-readable map from a
 * quality clause to the artefact in THIS tree that does the work, the record a
 * reviewer reads, and the test that walks it.
 *
 *   node scripts/conformance-registry.js            # validate, then print the map
 *   node scripts/conformance-registry.js --check    # validate only; exit 1 on a problem
 *   node scripts/conformance-registry.js --json     # resolved rows as JSON
 *   node scripts/conformance-registry.js --registry <path>   # validate another file
 *
 * Why this exists
 *   The clause table lived in a test's comments and in AGENTS.md prose. Adding a
 *   clause meant editing the test; changing a mechanism meant hunting the map by
 *   hand. Here the map is data: lib/conformance/iso9001.json, with the JSON
 *   Schema that documents the contract beside it. This script reads the tree, so
 *   a dangling row is a red gate and not a footnote.
 *
 * The two-way binding
 *   A registry that only checks its own rows can drift from the test that is
 *   supposed to walk them. So the binding runs both ways: every row's test must
 *   declare `clause('<id>'`, and every `clause('<id>'` the test declares must
 *   have a row. Adding an assertion without a row fails, and adding a row
 *   without an assertion fails.
 *
 * What it refuses
 *   E_SCHEMA_VERSION      `schema` is not 1
 *   E_CLAUSE_ID           a clause id that is not shaped `4.4 / 8.5.1`
 *   E_CLAUSE_DUPLICATE    the same clause id twice
 *   E_CLAUSE_TITLE        no title
 *   E_MECHANISM_MISSING   a mechanism with no path, or a path that is not there
 *   E_MECHANISM_SYMBOL    a path that exists but does not hold the named string
 *   E_PATH_ESCAPE         a path that resolves outside the tree
 *   E_RECORD_MISSING      no `record`: a clause with no evidence record
 *   E_TEST_MISSING        a test path that does not exist
 *   E_TEST_UNBOUND        a row whose test never walks that clause
 *   E_TEST_ORPHAN         a clause the test walks that has no row
 *   E_ROW_KEY             a key outside the schema's set
 *   E_GAP_OVERLAP         a gap that names a mechanism, or a mapped id listed as a gap
 *   E_GAP_WHY             a gap with no reason
 *   E_REGISTRY_JSON       the file is missing or is not JSON (exit 2: unmeasurable)
 *
 * What it cannot do
 *   It proves a path exists, that a named string is in it, and that the test
 *   walks the clause. It does NOT prove the artefact satisfies the clause: that
 *   is a reviewer's decision, recorded in the row's `note`. ISO 9001 certifies an
 *   organization; this registry is a map, not a certificate.
 */

'use strict';

const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const REGISTRY_REL = 'lib/conformance/iso9001.json';
const SCHEMA_REL = 'lib/conformance/iso9001.schema.json';

// The schema's `required` list for one clause row. tests/conformance-registry.test.js
// reads the schema file and compares, so this list cannot drift from the contract.
const REQUIRED_ROW = ['clause', 'title', 'mechanism', 'record', 'test'];
const OPTIONAL_ROW = ['note'];
const REQUIRED_GAP = ['clause', 'title', 'why'];

const CLAUSE_RE = /^[0-9]{1,2}(\.[0-9]{1,2}){1,2}(\s*\/\s*[0-9]{1,2}(\.[0-9]{1,2}){1,2})?(\s+[a-z][a-z ]*)?$/;
// ISO/IEC 27001:2022 Annex A ids are `A.<n>.<n>`. The registry declares the
// prefix, so one validator serves both profiles and an id shape is data, not a
// second code path that can drift.
const ANNEX_A_RE = /^A\.[0-9]{1,2}\.[0-9]{1,2}(\s+[a-z][a-z ]*)?$/;
const TEST_PATH_RE = /^tests\/[a-z0-9-]+\.test\.js$/;

/** The id pattern a registry declares, or the ISO 9001 shape by default. */
function clauseReFor(registry) {
    return registry && registry.idPrefix === 'A.' ? ANNEX_A_RE : CLAUSE_RE;
}

const CODES = {
    VERSION: 'E_SCHEMA_VERSION',
    ID: 'E_CLAUSE_ID',
    DUPLICATE: 'E_CLAUSE_DUPLICATE',
    TITLE: 'E_CLAUSE_TITLE',
    MECHANISM: 'E_MECHANISM_MISSING',
    SYMBOL: 'E_MECHANISM_SYMBOL',
    ESCAPE: 'E_PATH_ESCAPE',
    RECORD: 'E_RECORD_MISSING',
    TEST: 'E_TEST_MISSING',
    UNBOUND: 'E_TEST_UNBOUND',
    ORPHAN: 'E_TEST_ORPHAN',
    KEY: 'E_ROW_KEY',
    OVERLAP: 'E_GAP_OVERLAP',
    WHY: 'E_GAP_WHY'
};

function problem(code, where, detail) {
    return { code, where, detail };
}

/** Clause ids the test declares, in source order: clause('<id>', …) */
function declaredClauses(file) {
    const src = fs.readFileSync(file, 'utf8');
    const re = /\bclause\(\s*'([^']+)'/g;
    const ids = [];
    let m;
    while ((m = re.exec(src))) ids.push(m[1]);
    return ids;
}

/**
 * Resolve one { path, contains } reference against the tree.
 * @returns {{ok: true, file: string}|{ok: false}}
 */
function resolveRef(ref, where, problems, root) {
    if (!ref || typeof ref.path !== 'string' || !ref.path) {
        problems.push(problem(CODES.MECHANISM, where, 'no path named'));
        return { ok: false };
    }
    const full = path.resolve(root, ref.path);
    const inside = full === root || full.startsWith(root + path.sep);
    if (!inside) {
        problems.push(problem(CODES.ESCAPE, where, `'${ref.path}' resolves outside the tree`));
        return { ok: false };
    }
    let src;
    try {
        src = fs.readFileSync(full, 'utf8');
    } catch (e) {
        problems.push(problem(CODES.MECHANISM, where, `'${ref.path}' not found`));
        return { ok: false };
    }
    if (typeof ref.contains === 'string' && ref.contains) {
        if (!src.includes(ref.contains)) {
            problems.push(problem(CODES.SYMBOL, where,
                `'${ref.path}' exists but does not contain '${ref.contains}'`));
            return { ok: false };
        }
    }
    return { ok: true, file: ref.path };
}

/**
 * Validate a parsed registry against the tree.
 * @param {object} registry parsed JSON
 * @param {{root?: string}} [options]
 * @returns {{ok: boolean, problems: object[], clauses: object[], gaps: object[], counts: object}}
 */
function validate(registry, options = {}) {
    const root = options.root || ROOT;
    const clauseRe = options.clauseRe || clauseReFor(registry);
    const problems = [];
    const clauses = [];
    const gaps = [];
    const counts = { clauses: 0, gaps: 0, bound: 0, unwalked: 0 };
    const standard = registry && typeof registry.standard === 'string' ? registry.standard : '';

    if (!registry || typeof registry !== 'object' || Array.isArray(registry)) {
        return {
            ok: false,
            problems: [problem(CODES.MECHANISM, 'registry', 'the registry is not an object')],
            clauses, gaps, counts
        };
    }
    if (registry.schema !== 1) {
        problems.push(problem(CODES.VERSION, 'registry', `unsupported schema '${registry.schema}'`));
    }
    if (!Array.isArray(registry.clauses)) {
        problems.push(problem(CODES.MECHANISM, 'registry', 'no clauses array'));
        return { ok: false, problems, clauses, gaps, counts };
    }

    const allowed = new Set(REQUIRED_ROW.concat(OPTIONAL_ROW));
    const seen = new Set();
    const testWalk = new Map();   // test path -> Set of ids it declares

    for (const [index, row] of registry.clauses.entries()) {
        const label = row && row.clause ? row.clause : `clauses[${index}]`;
        if (!row || typeof row !== 'object' || Array.isArray(row)) {
            problems.push(problem(CODES.MECHANISM, label, 'the row is not an object'));
            continue;
        }
        for (const key of Object.keys(row)) {
            if (!allowed.has(key)) {
                problems.push(problem(CODES.KEY, label, `'${key}' is not in the schema's row`));
            }
        }
        for (const key of REQUIRED_ROW) {
            if (!(key in row)) problems.push(problem(CODES.KEY, label, `the row has no '${key}'`));
        }
        if (typeof row.clause !== 'string' || !clauseRe.test(row.clause)) {
            problems.push(problem(CODES.ID, label, clauseRe === ANNEX_A_RE
                ? 'the id must look like A.5.15'
                : 'the id must look like 8.5.2, 4.4 / 8.5.1 or 8.5.2 retention'));
            continue;
        }
        if (seen.has(row.clause)) {
            problems.push(problem(CODES.DUPLICATE, label, 'the same clause id appears twice'));
            continue;
        }
        seen.add(row.clause);
        if (typeof row.title !== 'string' || row.title.trim().length < 8) {
            problems.push(problem(CODES.TITLE, label, 'no title'));
        }
        if (typeof row.record !== 'string' || row.record.trim().length < 10) {
            problems.push(problem(CODES.RECORD, label, 'no record named: a clause with no evidence is a claim'));
        }

        const mechanism = resolveRef(row.mechanism, label, problems, root);

        let testOk = false;
        if (typeof row.test !== 'string' || !TEST_PATH_RE.test(row.test)) {
            problems.push(problem(CODES.TEST, label, 'no test path shaped tests/<name>.test.js'));
        } else {
            const testFull = path.join(root, row.test);
            if (!fs.existsSync(testFull)) {
                problems.push(problem(CODES.TEST, label, `'${row.test}' not found`));
            } else {
                testOk = true;
                if (!testWalk.has(row.test)) testWalk.set(row.test, new Set(declaredClauses(testFull)));
                const ids = testWalk.get(row.test);
                if (!ids.has(row.clause)) {
                    problems.push(problem(CODES.UNBOUND, label,
                        `'${row.test}' walks no clause '${row.clause}' (no clause('${row.clause}' call)`));
                } else {
                    counts.bound++;
                }
            }
        }

        if (mechanism.ok) {
            clauses.push({
                clause: row.clause,
                title: row.title || '',
                mechanism: row.mechanism,
                record: row.record || '',
                test: row.test,
                note: typeof row.note === 'string' ? row.note : ''
            });
        }
        counts.clauses++;
        counts.unwalked += testOk ? 0 : 0;
    }

    // The binding's other half: a clause the test walks with no row is drift too.
    const mapped = new Set(registry.clauses.map((r) => r && r.clause));
    for (const [testPath, ids] of testWalk) {
        for (const id of ids) {
            if (!mapped.has(id)) {
                problems.push(problem(CODES.ORPHAN, id, `'${testPath}' walks '${id}', which has no row`));
                counts.unwalked++;
            }
        }
    }

    const gapIds = new Set();
    const allowedGap = new Set(REQUIRED_GAP);
    for (const [index, gap] of (Array.isArray(registry.gaps) ? registry.gaps : []).entries()) {
        const label = gap && gap.clause ? gap.clause : `gaps[${index}]`;
        if (!gap || typeof gap !== 'object' || Array.isArray(gap)) {
            problems.push(problem(CODES.WHY, label, 'the gap is not an object'));
            continue;
        }
        for (const key of Object.keys(gap)) {
            if (!allowedGap.has(key)) problems.push(problem(CODES.KEY, label, `'${key}' is not in the schema's gap`));
        }
        if (typeof gap.clause !== 'string' || !clauseRe.test(gap.clause)) {
            problems.push(problem(CODES.ID, label, clauseRe === ANNEX_A_RE ? 'the id must look like A.5.29' : 'the id must look like 9.2'));
            continue;
        }
        if (seen.has(gap.clause)) {
            problems.push(problem(CODES.OVERLAP, label, 'this clause is mapped AND listed as a gap'));
            continue;
        }
        if (gapIds.has(gap.clause)) {
            problems.push(problem(CODES.DUPLICATE, label, 'the same gap id appears twice'));
            continue;
        }
        gapIds.add(gap.clause);
        if (typeof gap.why !== 'string' || gap.why.trim().length < 10) {
            problems.push(problem(CODES.WHY, label, 'a gap must say why it has no mechanism'));
            continue;
        }
        if (gap.mechanism !== undefined) {
            problems.push(problem(CODES.OVERLAP, label, 'a gap must not name a mechanism: that makes it a clause'));
            continue;
        }
        gaps.push({ clause: gap.clause, title: gap.title || '', why: gap.why });
    }

    counts.clauses = clauses.length;
    counts.gaps = gaps.length;

    return { ok: problems.length === 0, problems, clauses, gaps, counts, standard };
}

function loadRegistry(file) {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
}

function render(result) {
    const lines = [];
    lines.push('# ' + (result.standard || 'ISO 9001') + ' conformance registry');
    lines.push('');
    lines.push('| clause | title | mechanism | record | test |');
    lines.push('|---|---|---|---|---|');
    for (const row of result.clauses) {
        const mech = row.mechanism.path + (row.mechanism.contains ? ` [contains "${row.mechanism.contains}"]` : '');
        lines.push(`| ${row.clause} | ${row.title} | ${mech} | ${row.record} | ${row.test} |`);
    }
    if (result.gaps.length) {
        lines.push('');
        lines.push('## Gaps, named');
        lines.push('');
        for (const gap of result.gaps) lines.push(`- ${gap.clause} ${gap.title}: ${gap.why}`);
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
        console.error(`CONFORMANCE REGISTRY: E_REGISTRY_JSON ${file}: ${e.message.split('\n')[0]}`);
        return 2;
    }

    const result = validate(registry, { root: ROOT });

    if (asJson) {
        console.log(JSON.stringify({
            ok: result.ok, counts: result.counts, problems: result.problems,
            clauses: result.clauses, gaps: result.gaps
        }, null, 2));
        return result.ok ? 0 : 1;
    }

    for (const p of result.problems) console.error(`${p.code} ${p.where}: ${p.detail}`);

    if (check) {
        if (result.ok) {
            console.log(`CONFORMANCE REGISTRY: ok (${result.counts.clauses} clauses mapped, ${result.counts.bound} walked by their test, ${result.counts.gaps} gaps named, 0 dangling)`);
            return 0;
        }
        console.error(`CONFORMANCE REGISTRY: ${result.problems.length} problem(s)`);
        return 1;
    }

    console.log(render(result));
    if (result.ok) {
        console.log(`\nCONFORMANCE REGISTRY: ${result.counts.clauses} clauses mapped, ${result.counts.gaps} gaps named, 0 dangling.`);
        console.log('A mapping is not a certificate: each row names an artefact a reviewer can read.');
        return 0;
    }
    console.error(`\nCONFORMANCE REGISTRY: ${result.problems.length} problem(s) - fix the rows above.`);
    return 1;
}

module.exports = {
    validate, loadRegistry, declaredClauses, render, main, clauseReFor,
    CODES, REQUIRED_ROW, OPTIONAL_ROW, REQUIRED_GAP, CLAUSE_RE, ANNEX_A_RE, TEST_PATH_RE,
    REGISTRY_REL, SCHEMA_REL
};

if (require.main === module) {
    process.exit(main(process.argv.slice(2)));
}
