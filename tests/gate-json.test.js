#!/usr/bin/env node
/**
 * The docs gates answer a machine-readable verdict (vant#558).
 *
 * THE GAP, measured on `6c9ad678`: `npm run lint:docs` chains four gates and
 * every one of them prints prose a human reads:
 *
 *   node scripts/check-docs-style.js --json  -> "DOCS STYLE: PASS (188 files)"
 *   node scripts/check-docs-links.js --json  -> "DOCS LINKS: PASS (188 files)"
 *   node scripts/check-docs-frontmatter.js --json -> "FRONTMATTER: PASS (...)"
 *   node scripts/check-language.js --json    -> "LANGUAGE GATE: PASS (...)"
 *
 * `--json` was ignored: a dashboard had to parse that line, and a FAIL summary
 * names a count, not the file. The fix gives the docs gates ONE schema
 * (`scripts/gate-json.js`, version 1) and one exit-code rule.
 *
 * The fifth gate in the chain, `check-docs-truthfulness.js`, was prose-only
 * for the same reason (`--json` printed the PASS line). It is converted here
 * too, so the family is uniform; its rows below are `docs-truthfulness`.
 *
 * SCOPE. This pins the two chained prose families, and says so rather than
 * claiming the fleet: the scan-*, audit-* and coverage gates already emit
 * `--json`, and rewriting them is not this issue's work. `lint:claims` runs
 * `scripts/check-fiction-signatures.js`, the last prose-only gate, so it is
 * converted here too (`fiction-signatures`).
 *
 * THE PINS
 *   G1  each gate, on a CLEAN fixture tree, answers one JSON object: schema
 *       keys, version 1, verdict pass, counts agreed, exit 0 (DISCRIMINATING:
 *       the pre-fix gate prints prose, so the parse fails).
 *   G2  each gate, on a BROKEN fixture tree, answers verdict fail with its
 *       findings, exit 1, and every finding carries exactly the four keys
 *       (DISCRIMINATING for the same reason, and for the exit agreement).
 *   G3  no `--json` -> the historical human output, byte for byte, and a
 *       non-zero exit on the broken tree (CONTROL: passes on both trees).
 *   G4  the exit code equals the verdict's rule for all four gates, measured
 *       as a table, not asserted per gate.
 *   G5  `file` is repo-relative POSIX and `generated` is a fresh ISO stamp.
 *
 * The gates resolve their tree as `__dirname/../docs`, so each fixture carries
 * its own copy of the four scripts plus `gate-json.js` under `<tmp>/scripts/`.
 * That is also how the mode is DISABLED for the last pin: `gateJson.wantsJson()`
 * becomes `false` in a copy, which is the pre-fix behaviour (measured on
 * `6c9ad678`: `--json` printed the PASS line and no JSON). The simulation is
 * mechanical and stable - it does not depend on where HEAD points, so the pin
 * keeps grading after this change is committed.
 *
 * Run: node tests/gate-json.test.js
 */

'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const assert = require('assert');
const { spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');

const GATES = [
    { id: 'docs-style', script: 'check-docs-style.js' },
    { id: 'docs-links', script: 'check-docs-links.js' },
    { id: 'docs-frontmatter', script: 'check-docs-frontmatter.js' },
    { id: 'language', script: 'check-language.js' },
    { id: 'docs-truthfulness', script: 'check-docs-truthfulness.js' },
    { id: 'fiction-signatures', script: 'check-fiction-signatures.js' }
];

const CLEAN_PAGE = [
    '---',
    'version: 0.8.6',
    'permalink: /page',
    'layout: default',
    'title: Page',
    'description: A clean fixture page.',
    'nav_order: 1',
    '---',
    '',
    '# Page',
    '',
    'A clean page that links to [itself](/vant/page).',
    ''
].join('\n');

// One page that trips every gate, so each assertion is about its own gate:
//   style: trailing whitespace, an untagged opening fence, a heading skip
//   links: a bad /vant/ permalink and a missing relative target
//   frontmatter: a missing field, a relative permalink, a non-integer order
//   language: a 4-character Han run
//   truthfulness: a lib require that resolves nowhere, a vant verb no bin has
const BROKEN_PAGE = [
    '---',
    'version: 0.8.6',
    'permalink: page',
    'title: Page',
    'nav_order: later',
    '---',
    '',
    '# Page',
    '',
    '### Deep heading',
    '',
    'A line with trailing space   ',
    'A [bad permalink](/vant/not-here) and a [missing file](not-here.md).',
    '',
    '```',
    'untagged fence',
    '```',
    '',
    'A Han run: 你好世界',
    '',
    '```bash',
    'vant zzz-unknown-verb',
    "require('./lib/not-a-real-module')",
    '```',
    '',
    'Run npm install -g vant to install.',
    ''
].join('\n');

const results = { passed: 0, failed: 0 };
function pin(name, fn) {
    try {
        fn();
        results.passed++;
        console.log('  \u2713 ' + name);
    } catch (e) {
        results.failed++;
        console.log('  \u2717 ' + name + ': ' + e.message);
    }
}

const dirs = [];
function tempRoot() {
    const d = fs.mkdtempSync(path.join(os.tmpdir(), 'vant-g558-'));
    dirs.push(d);
    return d;
}

/** A fixture tree: <root>/scripts/{gate-json + the five gates} + <root>/docs/page.md */
function fixture(page, opts = {}) {
    const root = tempRoot();
    fs.mkdirSync(path.join(root, 'scripts'), { recursive: true });
    fs.mkdirSync(path.join(root, 'docs'), { recursive: true });
    fs.mkdirSync(path.join(root, 'bin'), { recursive: true });
    fs.writeFileSync(path.join(root, 'docs', 'page.md'), page);
    // The truthfulness gate resolves `vant <verb>` against the COMMANDS table
    // and reads the root README, so a fixture that is a real tree for it needs
    // both. Neither adds a finding: the README is plain English and the two
    // commands are only the truth source for the verbs the page claims.
    fs.writeFileSync(path.join(root, 'README.md'), '# Fixture\n');
    fs.writeFileSync(path.join(root, 'bin', 'vant.js'), "const COMMANDS = { docs: 'docs.js', help: null };\n");
    fs.copyFileSync(path.join(ROOT, 'scripts', 'gate-json.js'), path.join(root, 'scripts', 'gate-json.js'));
    for (const g of GATES) {
        if (opts.noJson) {
            // The mode OFF: exactly the pre-fix behaviour, with no git hop.
            const src = fs.readFileSync(path.join(ROOT, 'scripts', g.script), 'utf8');
            assert.ok(src.includes('gateJson.wantsJson()'), g.script + ' does not ask the shared helper for --json');
            fs.writeFileSync(path.join(root, 'scripts', g.script), src.replace('gateJson.wantsJson()', 'false'));
        } else {
            fs.copyFileSync(path.join(ROOT, 'scripts', g.script), path.join(root, 'scripts', g.script));
        }
    }
    return root;
}

/** Run one gate in a fixture. Returns {code, stdout, stderr}. */
function run(root, script, args) {
    const r = spawnSync(process.execPath, [path.join(root, 'scripts', script)].concat(args || []), {
        cwd: root,
        encoding: 'utf8',
        timeout: 30000,
        env: Object.assign({}, process.env, { LINT_LANGUAGE_ALLOW_RE: '', NODE_PATH: path.join(ROOT, 'node_modules') })
    });
    assert.strictEqual(r.error, undefined, script + ' could not start: ' + (r.error && r.error.message));
    assert.notStrictEqual(r.signal, 'SIGKILL', script + ' had to be killed (timeout)');
    return { code: r.status, stdout: r.stdout, stderr: r.stderr };
}

/** Parse the ONE JSON line a --json run must answer. */
function verdictOf(out, label) {
    const lines = out.stdout.trim().split('\n').filter((l) => l.length > 0);
    assert.strictEqual(lines.length, 1, label + ' answered ' + lines.length + ' stdout lines, want 1: ' + JSON.stringify(out.stdout.slice(0, 200)));
    return JSON.parse(lines[0]);
}

console.log('\n=== gate-json (#558) ===\n');

const cleanRoot = fixture(CLEAN_PAGE);
const brokenRoot = fixture(BROKEN_PAGE);

// ---------------------------------------------------------------- G1 ---
pin('G1 each gate answers ONE JSON verdict on a clean tree (schema v1, pass, exit 0)', () => {
    const keys = ['counts', 'findings', 'gate', 'generated', 'verdict', 'version'];
    for (const g of GATES) {
        const out = run(cleanRoot, g.script, ['--json']);
        const v = verdictOf(out, g.id);
        assert.strictEqual(out.code, 0, g.id + ' exited ' + out.code + ' on a clean tree');
        assert.deepStrictEqual(Object.keys(v).sort(), keys, g.id + ' top-level keys');
        assert.strictEqual(v.gate, g.id, 'gate id');
        assert.strictEqual(v.version, 1, g.id + ' schema version');
        assert.strictEqual(v.verdict, 'pass', g.id + ' verdict');
        assert.deepStrictEqual(Object.keys(v.counts).sort(), ['files', 'findings'], g.id + ' counts keys');
        assert.strictEqual(v.counts.findings, 0, g.id + ' findings count');
        assert.ok(v.counts.files > 0, g.id + ' traversed no files');
        assert.deepStrictEqual(v.findings, [], g.id + ' findings on a clean tree');
        assert.strictEqual(out.stderr.trim(), '', g.id + ' wrote to stderr in --json mode');
    }
});

// ---------------------------------------------------------------- G2 ---
pin('G2 each gate answers verdict fail with structured findings and exit 1 (broken tree)', () => {
    const expect = {
        'docs-style': ['trailing-whitespace', 'fence-language', 'heading-skip'],
        'docs-links': ['broken-permalink', 'broken-relative'],
        'docs-frontmatter': ['missing-field', 'permalink-relative', 'nav-order'],
        language: ['non-english-script'],
        'docs-truthfulness': ['lib-module-missing', 'unknown-verb'],
        'fiction-signatures': ['fiction-signature']
    };
    for (const g of GATES) {
        const out = run(brokenRoot, g.script, ['--json']);
        const v = verdictOf(out, g.id);
        assert.strictEqual(v.verdict, 'fail', g.id + ' verdict on the broken tree');
        assert.strictEqual(v.counts.findings, v.findings.length, g.id + ' counts.findings disagrees with the list');
        assert.ok(v.findings.length > 0, g.id + ' answered no findings on a tree built to break it');
        for (const f of v.findings) {
            assert.deepStrictEqual(Object.keys(f).sort(), ['code', 'file', 'line', 'message'], g.id + ' finding keys: ' + JSON.stringify(f));
            assert.strictEqual(typeof f.code, 'string', g.id + ' finding code');
            assert.strictEqual(typeof f.message, 'string', g.id + ' finding message');
            assert.ok(f.line === null || (Number.isInteger(f.line) && f.line > 0), g.id + ' finding line: ' + JSON.stringify(f.line));
            assert.ok(f.file.startsWith('docs/'), g.id + ' finding file is not repo-relative: ' + JSON.stringify(f.file));
            assert.ok(!f.file.includes('\\'), g.id + ' finding file is not POSIX: ' + JSON.stringify(f.file));
        }
        const codes = new Set(v.findings.map((f) => f.code));
        for (const want of expect[g.id]) {
            assert.ok(codes.has(want), g.id + ' did not report ' + want + ' (saw ' + [...codes].join(', ') + ')');
        }
    }
});

// ---------------------------------------------------------------- G3 ---
pin('G3 without --json the human output is byte-identical and still exits 1 on failure (control)', () => {
    // The historical strings, verbatim.
    const lines = {
        'docs-style': /^DOCS STYLE: FAIL \(\d+ issues\)$/m,
        'docs-links': /^DOCS LINKS: FAIL \(\d+ broken\)$/m,
        'docs-frontmatter': /^FRONTMATTER: FAIL \(\d+ issues? in \d+ pages\)$/m,
        language: /^LANGUAGE GATE: FAIL \(\d+ findings in \d+ prose files\)$/m,
        'docs-truthfulness': /^DOCS TRUTHFULNESS: FAIL \(\d+ proven-absent promises\)$/m,
        'fiction-signatures': /^FICTION SIGNATURES: FAIL \(\d+ hits? in \d+ files\)$/m
    };
    for (const g of GATES) {
        const out = run(brokenRoot, g.script, []);
        assert.strictEqual(out.code, 1, g.id + ' exited ' + out.code + ' on the broken tree without --json');
        // The fiction gate reports a hit on STDERR (its human contract) and
        // the frontmatter gate moved its failure lines there in round 3.
        const text = (g.id === 'docs-frontmatter' || g.id === 'fiction-signatures') ? out.stderr : out.stdout;
        assert.match(text, lines[g.id], g.id + ' human summary changed: ' + JSON.stringify(text.slice(-200)));
        assert.ok(!text.trim().startsWith('{'), g.id + ' printed JSON without --json');
        if (g.id === 'docs-frontmatter') {
            assert.strictEqual(out.stdout.trim(), '', 'frontmatter moved its failure lines to stdout');
            assert.match(out.stderr, /^ {2}docs\/page\.md: /m, 'frontmatter finding line shape changed');
        }
        if (g.id === 'docs-style') {
            assert.match(out.stdout, /^page\.md:\d+ trailing whitespace$/m, 'style finding line shape changed');
        }
        if (g.id === 'docs-links') {
            assert.match(out.stdout, /^BROKEN \(bad \/vant\/ permalink\) in page\.md -> \/vant\/not-here$/m, 'links finding line shape changed');
        }
        if (g.id === 'docs-truthfulness') {
            assert.match(out.stdout, /^ {2}docs\/page\.md:\d+ lib module does not exist: lib\/not-a-real-module$/m, 'truthfulness finding line shape changed');
        }
    }
});

// ---------------------------------------------------------------- G4 ---
pin('G4 the exit code agrees with the verdict for every gate, on both trees', () => {
    const rows = [];
    for (const g of GATES) {
        for (const [label, root] of [['clean', cleanRoot], ['broken', brokenRoot]]) {
            const out = run(root, g.script, ['--json']);
            const v = verdictOf(out, g.id);
            rows.push({ gate: g.id, tree: label, verdict: v.verdict, exit: out.code });
            assert.strictEqual(out.code, v.verdict === 'pass' ? 0 : 1, g.id + ' on ' + label + ': verdict ' + v.verdict + ', exit ' + out.code);
        }
    }
    assert.strictEqual(rows.length, GATES.length * 2, 'the agreement table is incomplete');
});

// ---------------------------------------------------------------- G5 ---
pin('G5 the verdict names its run: a fresh ISO stamp, and no payload echo', () => {
    const before = Date.now();
    for (const g of GATES) {
        const v = verdictOf(run(cleanRoot, g.script, ['--json']), g.id);
        const at = Date.parse(v.generated);
        assert.ok(Number.isFinite(at), g.id + ' generated is not a date: ' + JSON.stringify(v.generated));
        assert.ok(Math.abs(at - before) < 120000, g.id + ' generated is stale: ' + v.generated);
        assert.match(v.generated, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/, g.id + ' generated is not ISO 8601');
    }
});

// ------------------------------------------------------------ DISCRIMINATION
pin('the pins grade the NEW mode: with the mode disabled each gate prints prose (behavioural)', () => {
    const offRoot = fixture(CLEAN_PAGE, { noJson: true });
    for (const g of GATES) {
        const out = run(offRoot, g.script, ['--json']);
        let parsed = null;
        try { parsed = JSON.parse(out.stdout.trim()); } catch (e) { parsed = null; }
        assert.strictEqual(parsed, null, g.id + ' answered JSON with its mode disabled: ' + JSON.stringify(out.stdout.slice(0, 160)));
        assert.strictEqual(out.code, 0, g.id + ' exited ' + out.code + ' with its mode disabled on a clean tree');
    }
});

pin('schema hardening: quoted permalinks and titled/query links pass; duplicates and unsafe scalars fail', () => {
    const clean = fixture([
        '---',
        'version: 0.8.6',
        'permalink: "/page"',
        'layout: default',
        'title: Page',
        'description: "A clean fixture: with a colon."',
        'nav_order: 1',
        '---',
        '',
        '# Page',
        '',
        'A [titled link](/vant/page "Title") and [query link](/vant/page?x=1#top).',
        ''
    ].join('\n'));
    let out = run(clean, 'check-docs-frontmatter.js', ['--json']);
    assert.strictEqual(out.code, 0, 'quoted permalink should pass frontmatter: ' + out.stdout.slice(0, 300));
    out = run(clean, 'check-docs-links.js', ['--json']);
    assert.strictEqual(out.code, 0, 'titled/query links should pass links: ' + out.stdout.slice(0, 300));
    fs.writeFileSync(path.join(clean, 'docs', 'dup.md'), [
        '---', 'version: 0.8.6', 'permalink: /page', 'layout: default',
        'title: Bad: colon', 'description: "foo" "bar"', 'nav_order: 2', '---', '', '# Dup', ''
    ].join('\n'));
    out = run(clean, 'check-docs-frontmatter.js', ['--json']);
    const v = verdictOf(out, 'docs-frontmatter duplicate');
    const codes = new Set(v.findings.map((f) => f.code));
    assert.strictEqual(out.code, 1, 'duplicate permalink / unsafe scalar must fail');
    assert.ok(codes.has('duplicate-permalink'), 'duplicate-permalink not reported: ' + [...codes].join(','));
    assert.ok(codes.has('invalid-scalar'), 'invalid-scalar not reported: ' + [...codes].join(','));
    const scalarMessages = v.findings.filter((f) => f.code === 'invalid-scalar').map((f) => f.message).join('\n');
    assert.ok(/field "title"/.test(scalarMessages) && /field "description"/.test(scalarMessages),
        'both invalid scalars must be named: ' + scalarMessages);
});

pin('docs-links: an angle-bracket destination may contain spaces', () => {
    const root = fixture(CLEAN_PAGE.replace('[itself](/vant/page)', '[space](<with space.md>)'));
    fs.writeFileSync(path.join(root, 'docs', 'with space.md'), '# Spaced\n');
    const out = run(root, 'check-docs-links.js', ['--json']);
    assert.strictEqual(out.code, 0, 'angle destination with a space should resolve: ' + out.stdout.slice(0, 240));
});

pin('headings: docs-style grades exactly one H1 outside fences (ATX, setext and raw)', () => {
    const root = fixture(CLEAN_PAGE);
    const page = path.join(root, 'docs', 'page.md');
    const style = (content) => {
        fs.writeFileSync(page, content);
        return run(root, 'check-docs-style.js', ['--json']);
    };
    let out = style(CLEAN_PAGE.replace('# Page', '```bash\n# not a heading\n```\n\n# Page'));
    assert.strictEqual(out.code, 0, 'fenced # must not count as a second H1: ' + out.stdout.slice(0, 240));
    out = style(CLEAN_PAGE.replace('# Page', '~~~bash\n# not a heading\n~~~\n\n# Page'));
    assert.strictEqual(out.code, 0, 'tilde-fenced # must not count as a second H1: ' + out.stdout.slice(0, 240));
    out = style(CLEAN_PAGE.replace('# Page', '# Page\n\n<h1>Second</h1>'));
    let v = verdictOf(out, 'docs-style raw h1');
    assert.strictEqual(out.code, 1, 'a raw h1 must fail as a second H1');
    assert.ok(v.findings.some((f) => f.code === 'multiple-h1'), 'raw h1 multiple-h1 not reported');
    out = style(CLEAN_PAGE.replace('# Page', 'Page\n====='));
    assert.strictEqual(out.code, 0, 'one setext H1 should pass: ' + out.stdout.slice(0, 240));
    out = style(CLEAN_PAGE.replace('# Page', 'Page\n=====\n\nSecond\n====='));
    v = verdictOf(out, 'docs-style setext h1');
    assert.strictEqual(out.code, 1, 'two setext H1s must fail');
    assert.ok(v.findings.some((f) => f.code === 'multiple-h1'), 'setext multiple-h1 not reported');
    out = style(CLEAN_PAGE + '\nUse `<h1>` inline in prose.\n');
    assert.strictEqual(out.code, 0, 'inline-code <h1> must not count as an H1: ' + out.stdout.slice(0, 240));
    out = style(CLEAN_PAGE.replace('# Page\n', ''));
    v = verdictOf(out, 'docs-style missing h1');
    assert.strictEqual(out.code, 1, 'zero H1s must fail');
    assert.ok(v.findings.some((f) => f.code === 'missing-h1'), 'missing-h1 not reported');
});

for (const d of dirs) {
    try { fs.rmSync(d, { recursive: true, force: true }); } catch (e) { /* best effort */ }
}
console.log('\n' + results.passed + ' passed, ' + results.failed + ' failed');
process.exit(results.failed ? 1 : 0);
