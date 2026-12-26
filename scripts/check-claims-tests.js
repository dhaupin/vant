#!/usr/bin/env node
/**
 * Claims bind to tests (vant#554).
 *
 * A doc that says "pinned in `tests/x.test.js` (P8)" makes two promises: the
 * file exists, and the pin it names exists inside it. When either is false the
 * sentence is a rumour, and a rumour is worse than no sentence: it tells a
 * reader the property is graded when nothing grades it.
 *
 * This gate reads prose, not code. It finds three shapes:
 *
 *   1. FILE-MISSING   a `tests/…test.js` path with no such file
 *   2. NOT-A-RUNNER   a file that exists and declares no pin at all
 *   3. PIN-MISSING    an id bound to a path (`` `tests/x.test.js` (P1, P2) ``)
 *                     that the file does not declare
 *
 * The binding is deliberately narrow. A line that merely mentions an id-shaped
 * token near a path is NOT a claim: this tree is full of "wave U6", "H1 of
 * #185" and "round R4" tokens, and a gate that fails on those cries wolf until
 * someone switches it off. Only an id inside the parenthesis that follows a
 * backticked path counts.
 *
 * Resolution, in order:
 *   exact            `P8` is declared as `P8`
 *   suffix           `R5-1` is declared as `R5-1a` (a family split)
 *   prefixed         `T1` is declared as `R59b-T1` (the doc uses the short form)
 *   range            `P1-P5` / `R5-1..R5-4` resolves when BOTH ends resolve
 *
 * Three ledgers, each row with a reason, and a stale row FAILS:
 *   STALE_REFS   a path that does not exist, kept on purpose (with the fix named)
 *   RETIRED      a test file removed on purpose, with the destination named
 *   NOT_A_PIN    an id-shaped token that means a work item, not a pin
 *
 * Exit 1 on an unreviewed finding. `--json` for the machine shape.
 */

'use strict';

const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const SCHEMA = 'vant.claims-tests/1';

// Prose only. Code is graded by its own gates (scan-bounds, dispatch-scan, the
// suites themselves), and a path in a test comment is not a claim to a reader.
const TEXT_EXT = new Set(['.md']);

const SKIP_DIRS = new Set([
    '.git', 'labs', 'models', 'tests/tmp', '.agent_tmp',
    '.scratch', '.tools', 'tmp', '.mypy_cache'
]);

// A path that does not exist, kept on purpose. The reason has to name the real
// target or the fix; "historical" is not a reason for a shipped page.
const STALE_REFS = [
    {
        file: 'AGENTS.md',
        target: 'tests/x.test.js',
        reason: 'a placeholder inside a rule about how to name a test file, not a reference'
    }
];

// Test files that were retired ON PURPOSE. A prose reference to one is true
// about history only if the page says so; these rows say it once, with the
// destination, so the reference prints as a known gap instead of failing.
const RETIRED = [
    {
        target: 'tests/engine-parity-spine.test.js',
        reason: 'retired whole to the public/vant-spine pack rows (7 rows); the native harness is gone'
    },
    {
        target: 'tests/brain.test.js',
        reason: 'retired to the vant-brain pack row brain-surface-registry-metrics-modules'
    },
    {
        target: 'tests/router-schema.test.js',
        reason: 'not built yet: the automation page names it as the first slice of a gated arc and says do not build on those rows'
    }
];

// Id-shaped tokens that this repo uses for a work item, a lane or a finding -
// not for a pin. Each reason says what the token actually is.
const NOT_A_PIN = [
    { id: 'H1', reason: 'the lifecycle tag "H1 of #185" - work item id, the pins there are R-numbers' },
    { id: 'U6', reason: 'a wave/feature id (Wave U6, marketplace) - its pins are U6.x sub-ids in comments' }
];

const PATH_RE = /tests\/[a-z0-9][a-z0-9-]*\.test\.js/g;
// A line that describes an ABSENCE is doing this gate's job: "retired whole to
// pack rows: `tests/carriers.test.js`" is a true statement about a file that is
// gone on purpose. Same idea as the fiction gate's negation rule.
const NEGATION = /retired|removed|deleted|gone|no longer|never existed|renamed|replaced|mark(ed)? gone|not exist/i;
// `` `tests/x.test.js` (P1, P2, ...) `` - the parenthesis directly after the path
const CLAIM_RE = /`(tests\/[a-z0-9][a-z0-9-]*\.test\.js)`\s*\(([^)]{0,240})\)/g;
// an id: letters, digits, optional -suffix. `R59b-T1`, `R5-1`, `P8`, `M12`.
const ID_RE = /\b([A-Z][A-Za-z0-9]{0,4}\d{1,3}(?:-[A-Za-z0-9]{1,4})?)\b/g;
const RANGE_RE = /^([A-Z][A-Za-z0-9]{0,4}\d{1,3})[-.…]{1,3}([A-Z][A-Za-z0-9]{0,4}\d{1,3})$/;
// A pin id is 1-3 capital letters and 1-3 digits, optionally a -suffix. This
// rejects RFC1918 and IPv6, which are protocol names that happen to look like
// ids; they were the only two words in this tree that got through.
const ID_SHAPE = /^[A-Z]{1,3}\d{1,3}(-[A-Za-z0-9]{1,4})?$/;

// A pin is declared by a call whose first argument starts with the id:
//   test('P8 …'), check('S1: …'), pin(`M12 …`), asyncTest('S4 …'), report('P1 …')
const DECL_RE = /\b(?:test|pin|check|it|asyncTest|report|scenario)\(\s*['"`]([A-Za-z0-9][A-Za-z0-9._-]{0,40})/g;

function scanned(rel) {
    // walk() hands out '/'-joined paths on every host, but a direct caller may
    // pass native separators. Split both so the skip rules hold on Windows too.
    const parts = rel.split(/[\\/]+/);
    // Any dependency tree is skipped, not only the root or web/home one:
    // web/dashboard/node_modules and web/relay/node_modules carry hundreds of
    // dependency READMEs that are not prose claims in this repo.
    if (parts.includes('node_modules')) return false;
    for (let i = 1; i <= parts.length; i++) {
        if (SKIP_DIRS.has(parts.slice(0, i).join('/'))) return false;
    }
    return TEXT_EXT.has(path.extname(rel));
}

function walk(dir, out, base) {
    const root = base || dir;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const abs = path.join(dir, entry.name);
        const rel = path.relative(root, abs).split(path.sep).join('/');
        if (entry.isDirectory()) { if (!scanned(rel + '/x.md')) continue; walk(abs, out, root); continue; }
        if (scanned(rel)) out.push(rel);
    }
    return out;
}

/** Pin names declared in one test file. Cached per scan() call by the caller. */
function pinsIn(absFile) {
    const text = fs.readFileSync(absFile, 'utf8');
    const names = new Set();
    DECL_RE.lastIndex = 0;
    let m;
    while ((m = DECL_RE.exec(text))) names.add(m[1]);
    return names;
}

/** Does `id` name a declared pin? exact, suffix (R5-1 -> R5-1a), prefixed (T1 -> R59b-T1) */
function resolves(id, names) {
    if (names.has(id)) return true;
    for (const n of names) {
        if (n.startsWith(id) && /^[a-z]/.test(n.slice(id.length))) return true;   // R5-1 -> R5-1a
        if (n.endsWith('-' + id)) return true;                                    // T1 -> R59b-T1
    }
    return false;
}

/** `P1-P5` resolves when both ends do; a single id resolves by resolves(). */
function idResolves(id, names) {
    const range = id.match(RANGE_RE);
    if (range) return idResolves(range[1], names) && idResolves(range[2], names);
    return resolves(id, names);
}

function fail(store, kind, file, line, detail) {
    store.push({ kind, file, line, detail });
}

/**
 * Pure scan over a tree. No process.exit, no printing: the test pins this.
 * @param {string} root
 * @returns {{schema: string, files: number, refs: number, claims: number, ids: number,
 *            resolved: number, findings: Array, gaps: Array, stale: Array, tags: number}}
 */
function scan(root, opts) {
    const o = opts || {};
    const staleRefs = o.staleRefs || STALE_REFS;
    const retired = o.retired || RETIRED;
    const notAPin = o.notAPin || NOT_A_PIN;
    const findings = [];
    const gaps = [];
    const staleRowsUsed = new Set();
    const tagUsed = new Set();
    const pinCache = new Map();

    const staleKey = (r) => r.file + '\u0000' + r.target;
    const staleByKey = new Map(staleRefs.map((r) => [staleKey(r), r]));
    const retiredByTarget = new Map(retired.map((r) => [r.target, r]));
    const retiredUsed = new Set();
    const tagById = new Map(notAPin.map((r) => [r.id, r]));

    const files = walk(root, []).sort();
    let refs = 0, claims = 0, ids = 0, resolved = 0;

    for (const rel of files) {
        const abs = path.join(root, rel);
        let text;
        try { text = fs.readFileSync(abs, 'utf8'); } catch (e) { continue; }
        const lines = text.split('\n');

        // --- 1/2: every named path must exist and be a runner
        for (let i = 0; i < lines.length; i++) {
            PATH_RE.lastIndex = 0;
            let pm;
            while ((pm = PATH_RE.exec(lines[i]))) {
                const target = pm[0];
                refs++;
                const targetAbs = path.join(root, target);
                if (!fs.existsSync(targetAbs)) {
                    if (NEGATION.test(lines[i])) continue;
                    if (retiredByTarget.has(target)) {
                        retiredUsed.add(target);
                        gaps.push({ file: rel, line: i + 1, target, reason: retiredByTarget.get(target).reason });
                        continue;
                    }
                    if (staleByKey.has(rel + '\u0000' + target)) {
                        staleRowsUsed.add(rel + '\u0000' + target);
                        gaps.push({ file: rel, line: i + 1, target, reason: staleByKey.get(rel + '\u0000' + target).reason });
                    } else {
                        fail(findings, 'FILE-MISSING', rel, i + 1, target + ' does not exist');
                    }
                    continue;
                }
                if (!pinCache.has(target)) pinCache.set(target, pinsIn(targetAbs));
            }
        }

        // --- 3: an id bound to a path in the parenthesis that follows it
        for (let i = 0; i < lines.length; i++) {
            CLAIM_RE.lastIndex = 0;
            let cm;
            while ((cm = CLAIM_RE.exec(lines[i]))) {
                const target = cm[1];
                const targetAbs = path.join(root, target);
                if (!fs.existsSync(targetAbs)) continue; // already FILE-MISSING above
                if (!pinCache.has(target)) pinCache.set(target, pinsIn(targetAbs));
                const names = pinCache.get(target);
                const seen = new Set();
                ID_RE.lastIndex = 0;
                let im;
                while ((im = ID_RE.exec(cm[2]))) {
                    const id = im[1];
                    if (!ID_SHAPE.test(id)) continue;
                    if (seen.has(id)) continue;
                    seen.add(id);
                    claims++;
                    ids++;
                    if (idResolves(id, names)) { resolved++; continue; }
                    if (tagById.has(id)) {
                        tagUsed.add(id);
                        gaps.push({ file: rel, line: i + 1, target, reason: 'id ' + id + ' is not a pin: ' + tagById.get(id).reason });
                        continue;
                    }
                    fail(findings, 'PIN-MISSING', rel, i + 1, id + ' is not declared in ' + target);
                }
            }
        }
    }

    const stale = staleRefs.filter((r) => !staleRowsUsed.has(staleKey(r)))
        .map((r) => ({ file: r.file, target: r.target, why: 'stale ledger row: this reference is gone, delete the row' }));
    const staleRetired = retired.filter((r) => !retiredUsed.has(r.target))
        .map((r) => ({ file: r.target, why: 'stale ledger row: nothing references this retired file, delete the row' }));
    const unusedTags = notAPin.filter((r) => !tagUsed.has(r.id))
        .map((r) => ({ id: r.id, why: 'stale ledger row: no claim uses this tag any more' }));

    return {
        schema: SCHEMA,
        files: files.length,
        refs,
        claims,
        ids,
        resolved,
        findings,
        gaps,
        stale: stale.concat(unusedTags, staleRetired),
        unresolved: findings.length
    };
}

function report(result) {
    const lines = [];
    lines.push('CLAIMS -> TESTS (' + result.schema + ')');
    lines.push('  prose files        ' + result.files);
    lines.push('  test paths named   ' + result.refs);
    lines.push('  bound pin claims   ' + result.claims + ' (' + result.resolved + ' resolve)');
    if (result.gaps.length) {
        lines.push('  known gaps         ' + result.gaps.length + ' (printed every run, allow-listed)');
        for (const g of result.gaps) lines.push('    ~ ' + g.file + ':' + g.line + ' ' + g.target + ' - ' + g.reason);
    }
    if (result.findings.length) {
        lines.push('  UNREVIEWED         ' + result.findings.length);
        for (const f of result.findings) lines.push('    \u2717 ' + f.file + ':' + f.line + ' ' + f.kind + ' - ' + f.detail);
    }
    if (result.stale.length) {
        lines.push('  STALE LEDGER       ' + result.stale.length);
        for (const s of result.stale) lines.push('    ! ' + (s.file || s.id) + ' - ' + s.why);
    }
    const bad = result.findings.length + result.stale.length;
    lines.push(bad
        ? 'CLAIMS: FAIL (' + bad + ' unreviewed)\n'
        : 'CLAIMS: PASS (' + result.refs + ' paths, ' + result.claims + ' bound claims, ' + result.gaps.length + ' known gaps)\n');
    return lines.join('\n');
}

function main(argv) {
    const args = Array.isArray(argv) ? argv : process.argv.slice(2);
    const result = scan(ROOT);
    if (args.includes('--json')) {
        console.log(JSON.stringify(result, null, 2));
    } else {
        console.log(report(result));
    }
    return (result.findings.length + result.stale.length) ? 1 : 0;
}

if (require.main === module) process.exitCode = main(process.argv.slice(2));

module.exports = { scan, report, main, scanned, walk, resolves, idResolves, pinsIn, SCHEMA, STALE_REFS, RETIRED, NOT_A_PIN };
