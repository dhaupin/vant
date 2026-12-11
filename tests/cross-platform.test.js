#!/usr/bin/env node
/**
 * Cross-platform pins (vant#651) - CI runs on Linux, users do not.
 *
 * Two classes the issue names, both invisible on a case-sensitive CI runner:
 *
 *   1. PATH SEPARATORS. `path.join()` yields `\` on Windows and `/` on POSIX, so
 *      a path that is SPLIT or COMPARED on a literal `'/'` works here and breaks
 *      there. The rule is provenance, not punctuation: a `/` in a URL, in a
 *      state-TREE key (`/trust/...`) or in an operator message is fine; a `/`
 *      applied to a `path.*` result is the defect. A receiver that was
 *      normalised first (`replace(/\\/g, '/')`) is fine too - that IS the fix.
 *
 *   2. CASE COLLISIONS. Two tracked paths that differ only by case (`A.md` and
 *      `a.md`) cannot both be checked out on macOS or Windows, so a green
 *      case-sensitive CI run is a lie about those hosts. `git ls-files` is the
 *      source of truth for "tracked", and this tree currently has none.
 *
 * Two reviewed lists, both load-bearing:
 *   ALLOW - correct BY CONTRACT (the receiver cannot carry a backslash, or was
 *           normalised first). A row that matches nothing fails as STALE.
 *   DEBT  - a real defect found here and NOT fixed in this file (the file is in
 *           someone else's scope). Printed on every run, never blessed; the
 *           count is pinned so a new one cannot join silently.
 */
'use strict';

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const SCAN_DIRS = ['lib', 'bin', 'scripts', 'tests'];
const SKIP_DIRS = new Set(['node_modules', 'tmp', 'golden']);

let pass = 0, fail = 0;
function pin(name, cond, detail) {
    if (cond) { pass++; console.log('  ✓ ' + name); return; }
    fail++;
    console.log('  ✗ FAILED: ' + name + (detail ? ' — ' + detail : ''));
}

// ---------------------------------------------------------------------------
// The separator rule
// ---------------------------------------------------------------------------

// `path.<fn>(...)` followed on the SAME expression by a `/`-literal operation.
const SAME_EXPR = /path\.(?:join|resolve|relative|dirname|normalize)\s*\(.*\)\s*\.\s*(?:split|includes|startsWith|endsWith|indexOf)\s*\(\s*['"]\//;
const ASSIGN = /(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*path\.(?:join|resolve|relative|dirname|normalize)\s*\(/g;
const OPS = 'split|includes|startsWith|endsWith|indexOf';
// A normalisation on the same line is the FIX, not the defect.
const NORMALISED = /\.replace\(\s*\/\\\\\/g\s*,\s*['"]\/['"]\s*\)|\.replace\(\s*\/\\\/\/g\s*,\s*['"]\\\\['"]\s*\)/;
const COMMENT = /^\s*(\*|\/\/)/;

/**
 * Scan one file's source. Pure, so a pin can grade a fixture string.
 * @returns {{file: string, line: number, text: string, via: string}[]}
 */
function scanSource(rel, src) {
    const hits = [];
    const lines = src.split('\n');
    // Every name that receives a `path.*` result ANYWHERE in the file. This is a
    // heuristic and it says so: a name reused for a non-path value in another
    // scope is a false positive, and the reviewed lists are how that is settled.
    const names = new Set();
    lines.forEach((line) => {
        ASSIGN.lastIndex = 0;
        let m;
        while ((m = ASSIGN.exec(line)) !== null) names.add(m[1]);
    });
    lines.forEach((line, i) => {
        if (COMMENT.test(line)) return;
        if (NORMALISED.test(line)) return;
        if (SAME_EXPR.test(line)) {
            hits.push({ file: rel, line: i + 1, text: line.trim().slice(0, 160), via: 'path.*(...).<op>(\'/\')' });
            return;
        }
        for (const name of names) {
            const re = new RegExp('\\b' + name.replace(/\$/g, '\\$') + '\\s*\\.\\s*(?:' + OPS + ')\\s*\\(\\s*[\'"]\\/');
            if (re.test(line)) {
                hits.push({ file: rel, line: i + 1, text: line.trim().slice(0, 160), via: name + ' (from path.*)' });
                break;
            }
        }
    });
    return hits;
}

function jsFiles() {
    const out = [];
    const walk = (dir) => {
        for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
            const p = path.join(dir, e.name);
            const rel = path.relative(ROOT, p).split(path.sep).join('/');
            if (e.isDirectory()) {
                if (SKIP_DIRS.has(e.name)) continue;
                walk(p);
                continue;
            }
            if (/\.(js|cjs|mjs)$/.test(e.name)) out.push(rel);
        }
    };
    for (const d of SCAN_DIRS) {
        const abs = path.join(ROOT, d);
        if (fs.existsSync(abs)) walk(abs);
    }
    return out.sort();
}

// This file carries the fixture strings the pins feed to the scanner, exactly
// like `scripts/check-*` quote their own signatures. Without this the scanner
// catches its own test data (P1/P2/P14) and the suite can never be green.
const SELF = 'tests/cross-platform.test.js';

// Reviewed: correct BY CONTRACT. Keyed by file, with the reason a reviewer needs.
const ALLOW = new Map([
    ['lib/brain.js', "a brain-relative KEY, not an OS path: line 145 refuses any backslash, so '/' is the only separator it can carry"],
    ['lib/vaf.js', 'the receiver is POSIX-normalised before the compare (replace(/\\\\/g, "/"))'],
    ['scripts/crashtest-run.js', 'state TREE keys (/trust/...), not filesystem paths'],
    ['scripts/ship-from-download.cjs', 'a Termux/Android guard: /storage and /sdcard exist only on that POSIX host, and path.resolve there yields /-prefixed paths (inert elsewhere, which is correct)'],
]);

// Real defects found by this scan, NOT fixed here (another file is not mine to edit).
const DEBT = [
    { file: 'tests/audit-round14.test.js', why: "dir.includes('/models/models/') on a real fs path - on Windows the separator is \\; fix with dir.split(path.sep).join('/') or compare basenames" },
];

function review(hits) {
    const allowHit = new Set();
    const offenders = [];
    const debt = [];
    for (const h of hits) {
        if (h.file === SELF) continue;
        if (ALLOW.has(h.file)) { allowHit.add(h.file); continue; }
        const row = DEBT.find((d) => d.file === h.file);
        if (row) { debt.push(h); continue; }
        offenders.push(h);
    }
    return { allowHit, offenders, debt };
}

// ---------------------------------------------------------------------------
// The case-collision rule
// ---------------------------------------------------------------------------

/** Fold every tracked path to lower case and return the groups with >1 member. */
function caseCollisions(dir) {
    const out = execFileSync('git', ['ls-files', '-z'], { cwd: dir, encoding: 'utf8', timeout: 20000, maxBuffer: 8 << 20 });
    const files = out.split('\0').filter(Boolean);
    const byFold = new Map();
    for (const f of files) {
        const k = f.toLowerCase();
        if (!byFold.has(k)) byFold.set(k, []);
        byFold.get(k).push(f);
    }
    const groups = [];
    for (const [, members] of byFold) if (members.length > 1) groups.push(members);
    return { groups, total: files.length };
}

// A fixture runner that must be caught: a '/'-literal path comparison exists and
// run-all.js must NOT have one.
const RUNNER_OP = /\.(?:split|includes|startsWith|endsWith|indexOf)\s*\(\s*['"]\//;

// ---------------------------------------------------------------------------
// Pins
// ---------------------------------------------------------------------------

console.log('\n🌍 CROSS-PLATFORM PINS (separators + case)\n');

// ---- Rule 1 discrimination -------------------------------------------------
console.log('· rule 1: path separators');

pin('P1 a path.join(...) split on "/" is CAUGHT',
    scanSource('fixture.js', "const parts = path.join(a, b).split('/');").length === 1,
    'the same-expression rule missed it');

pin('P2 a variable from path.join, split later, is CAUGHT',
    scanSource('fixture.js', "const rel = path.join(root, name);\nconst tail = rel.split('/').pop();").length === 1,
    'the provenance rule missed it');

pin('P3 a NORMALISED receiver is NOT flagged (that is the fix)',
    scanSource('fixture.js', "const rel = path.join(root, name);\nconst tail = rel.replace(/\\\\/g, '/').split('/').pop();").length === 0,
    'the normalisation fix was flagged');

pin('P4 a URL / key split on "/" with no path provenance is NOT flagged',
    scanSource('fixture.js', "const [owner, repo] = String(this.repo).split('/');").length === 0,
    'a string split was flagged without provenance');

// ---- Rule 1 over the real tree ---------------------------------------------
const files = jsFiles();
const hits = files.flatMap((rel) => scanSource(rel, fs.readFileSync(path.join(ROOT, rel), 'utf8')));
const { allowHit, offenders, debt } = review(hits);

pin('P5 the scan walked the real tree (not an empty set)', files.length > 500, 'files scanned: ' + files.length);
pin('P6 no UNREVIEWED separator hit',
    offenders.length === 0,
    offenders.slice(0, 6).map((h) => `${h.file}:${h.line} ${h.via} :: ${h.text}`).join(' | '));
pin('P7 every ALLOW row matched a hit (no stale reason)',
    ALLOW.size === allowHit.size,
    'stale: ' + [...ALLOW.keys()].filter((k) => !allowHit.has(k)).join(', '));
pin('P8 the DEBT list is the known set and it is EMPTY of surprises',
    debt.length === DEBT.length,
    'debt hits ' + debt.length + ' vs rows ' + DEBT.length + ': ' + debt.map((h) => h.file + ':' + h.line).join(', '));

for (const h of debt) console.log('    ! DEBT ' + h.file + ':' + h.line + ' — ' + (DEBT.find((d) => d.file === h.file) || {}).why);
for (const [f, why] of ALLOW) console.log('    · allow ' + f + ' — ' + why);

// ---- Rule 2: case collisions -----------------------------------------------
console.log('· rule 2: case collisions');

const real = caseCollisions(ROOT);
pin('P9 no tracked path pair differs only by case', real.groups.length === 0,
    real.groups.map((g) => g.join(' <> ')).join(', '));
pin('P10 the collision scan read the real index', real.total > 1000, 'tracked files: ' + real.total);

const fixture = fs.mkdtempSync(path.join(require('os').tmpdir(), 'vant-case-'));
try {
    execFileSync('git', ['init', '-q'], { cwd: fixture, timeout: 20000 });
    fs.writeFileSync(path.join(fixture, 'A.md'), 'x');
    fs.writeFileSync(path.join(fixture, 'a.md'), 'x');
    fs.writeFileSync(path.join(fixture, 'b.md'), 'x');
    execFileSync('git', ['add', '-A'], { cwd: fixture, timeout: 20000 });
    const caught = caseCollisions(fixture);
    pin('P11 the detector FIRES on a fixture repo holding A.md and a.md',
        caught.groups.length === 1 && caught.groups[0].length === 2,
        'groups: ' + JSON.stringify(caught.groups));
    pin('P12 the detector does NOT fire on b.md (a pin that cannot fail is not a pin)',
        !caught.groups.some((g) => g.includes('b.md')),
        JSON.stringify(caught.groups));
} finally {
    fs.rmSync(fixture, { recursive: true, force: true });
}

// ---- Rule 3: the runner's own discipline -----------------------------------
console.log('· rule 3: the test runner');

const runner = fs.readFileSync(path.join(ROOT, 'tests', 'run-all.js'), 'utf8');
const runnerHits = runner.split('\n').filter((l) => !COMMENT.test(l) && RUNNER_OP.test(l));
pin('P13 tests/run-all.js compares no path with a "/"-literal', runnerHits.length === 0,
    runnerHits.slice(0, 3).join(' | '));
pin('P14 the runner check itself fires on a fixture line', RUNNER_OP.test("if (p.split('/')[0] === 'lib') x();"));

console.log('\n=== cross-platform pins: ' + pass + ' passed, ' + fail + ' failed ===');
if (fail) process.exit(1);
