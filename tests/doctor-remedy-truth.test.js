#!/usr/bin/env node
// Doctor remedy truth: a remedy is an instruction, so its file path must be
// readable in the posture the remedy is printed in, and its command must exist.
//
// Measured before this pin (npm pack -> install -> `vant doctor`): every remedy
// that pointed at a page named `docs/<dir>/<page>.md`, and the package ships
// exactly one doc (`docs/security/known-gaps.md`), so an npm-installed operator
// was told to read files that are not there. Two remedies also named commands
// that do not exist (`vant audit report`, `vant audit ledger append`).
//
// The catalogue is scanned as SOURCE, not through run(): the interesting
// branches need a corrupt ledger, a plaintext brain and a git-less tree at once,
// and a source scan is total over every branch. R3 proves the detectors bite on
// a fixture, because a scan that cannot fail is documentation.
//
// Run: node tests/doctor-remedy-truth.test.js

'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const SRC = fs.readFileSync(path.join(ROOT, 'lib', 'doctor-security.js'), 'utf8');
const VANT = fs.readFileSync(path.join(ROOT, 'bin', 'vant.js'), 'utf8');
const DOCTOR_BIN = fs.readFileSync(path.join(ROOT, 'bin', 'doctor.js'), 'utf8');

// Docs that actually ship inside the tarball (package.json `files`).
const SHIPPED_DOCS = ['docs/security/known-gaps.md'];
const DOC_PATH_RE = /\bdocs\/[a-z0-9-]+\/[a-z0-9-]+\.md\b/g;
const VANT_VERB_RE = /\bvant ([a-z][a-z0-9-]*)/g;

let passed = 0;
let failed = 0;

function pin(name, fn) {
    try {
        fn();
        passed++;
        console.log('  \u2713 ' + name);
    } catch (e) {
        failed++;
        console.log('  \u2717 ' + name + ' - ' + e.message);
    }
}

// Every string literal in the module, which is where remedies live.
function stringLiterals(source) {
    const out = [];
    const re = /'((?:[^'\\\n]|\\.)*)'/g;
    let m;
    while ((m = re.exec(source)) !== null) out.push(m[1]);
    return out;
}

// A URL that names a doc page is readable from an install; only a bare
// relative path is not. Mask URLs before the path scan so the public links the
// remedies print are not reported as missing files.
const LITERALS = stringLiterals(SRC).map((s) => s.replace(/https?:\/\/\S+/g, '<url>'));

// The CLI verbs `bin/vant.js` routes, read from its own command table.
function routedVerbs(source) {
    const verbs = new Set();
    const re = /^\s{4}'?([a-z][a-z0-9-]*)'?:\s*'([a-z0-9-]+\.js)'/gm;
    let m;
    while ((m = re.exec(source)) !== null) verbs.add(m[1]);
    return verbs;
}

const ROUTED = routedVerbs(VANT);

pin('R1 the route table parsed (a scan over an empty set would pass for free)', () => {
    assert.ok(ROUTED.size > 100, 'only ' + ROUTED.size + ' verbs parsed from bin/vant.js');
    assert.ok(ROUTED.has('doctor') && ROUTED.has('audit') && ROUTED.has('memory'), 'expected verbs missing');
});

pin('R2 no remedy points at a doc page the package does not ship', () => {
    const offenders = [];
    for (const literal of LITERALS) {
        for (const hit of literal.match(DOC_PATH_RE) || []) {
            if (!SHIPPED_DOCS.includes(hit)) offenders.push(hit + '  (in: ' + literal.slice(0, 70) + ')');
        }
    }
    assert.deepStrictEqual(offenders, [], 'unshipped doc paths in doctor text:\n    ' + offenders.join('\n    '));
});

pin('R2b every doc URL a remedy prints names a page this tree ships', () => {
    const urls = SRC.match(/https:\/\/(?:docs\.creadev\.org\/vant|github\.com\/dhaupin\/vant\/blob\/[a-z0-9]+\/docs)\/[a-z0-9/.-]+/g) || [];
    assert.ok(urls.length >= 5, 'expected the catalogue to carry doc URLs, saw ' + urls.length);
    const missing = [];
    for (const url of urls) {
        const rel = url
            .replace(/^https:\/\/docs\.creadev\.org\/vant\//, 'docs/')
            .replace(/^https:\/\/github\.com\/dhaupin\/vant\/blob\/[a-z0-9]+\//, '')
            .replace(/\.md$/, '').concat('.md');
        if (!fs.existsSync(path.join(ROOT, rel))) missing.push(url + '  -> ' + rel);
    }
    assert.deepStrictEqual(missing, [], 'remedy URLs with no page behind them: ' + missing.join(', '));
});

pin('R3 the doc-path detector bites (fixture)', () => {
    const bad = ['read docs/operations/limits.md before you act'];
    const hits = bad.flatMap((s) => s.match(DOC_PATH_RE) || []);
    assert.deepStrictEqual(hits, ['docs/operations/limits.md'], 'the detector missed a real path');
    assert.deepStrictEqual('see https://docs.creadev.org/vant/operations/limits'.match(DOC_PATH_RE), null,
        'a public URL must not read as a repo path');
});

pin('R4 every `vant <verb>` named in a remedy is a routed command', () => {
    const offenders = [];
    for (const literal of LITERALS) {
        for (const m of literal.matchAll(VANT_VERB_RE)) {
            const verb = m[1];
            if (!ROUTED.has(verb)) offenders.push('vant ' + verb + '  (in: ' + literal.slice(0, 70) + ')');
        }
    }
    assert.deepStrictEqual(offenders, [], 'remedies name commands that are not routed:\n    ' + offenders.join('\n    '));
});

pin('R5 the two commands that were invented are gone', () => {
    assert.ok(!/vant audit report/.test(SRC), '`vant audit report` is not a command (bin/audit.js takes --out/--json)');
    assert.ok(!/vant audit ledger/.test(SRC), '`vant audit ledger` is not a command (the archive inspector is `vant audit-ledger`)');
});

pin('R6 the report names a reachable page instead of a source path', () => {
    assert.ok(/https:\/\/(?:docs\.creadev\.org\/vant|github\.com\/dhaupin\/vant\/blob\/[a-z0-9]+\/docs)\/operations\/doctor-security/.test(DOCTOR_BIN),
        'bin/doctor.js must name a published doctor page (the source tree is not in the tarball)');
    assert.ok(!/See docs\/operations\/doctor-security\.md/.test(DOCTOR_BIN), 'bin/doctor.js still names a source path');
});

console.log('\n=== doctor-remedy-truth: ' + passed + ' passed, ' + failed + ' failed ===');
process.exit(failed === 0 ? 0 : 1);
