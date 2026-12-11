#!/usr/bin/env node
/**
 * Claims bind to tests (vant#554) — pins for `scripts/check-claims-tests.js`.
 *
 *   G1  a named test path that does not exist FAILS (the detector fires)
 *   G2  a claim naming a pin the file does not declare FAILS
 *   G3  CONTROL: a true claim produces no finding
 *   G4  a line that says "retired" is describing an absence, not a claim
 *   G5  a RETIRED row turns the reference into a printed gap with the reason
 *   G6  a RETIRED row nothing references is a STALE row (a row that outlives
 *       its file would bless a future fabricated reference)
 *   G7  a NOT_A_PIN tag suppresses an id claim; an unused tag is stale
 *   G8  the resolver: exact, suffix (R5-1 <- R5-1a), prefixed (T1 <- R59b-T1),
 *       and a range that needs BOTH ends
 *   G9  an id-shaped protocol name (RFC1918, IPv6) is not a pin claim
 *   G10 this tree passes: 0 findings, 0 stale rows, and the measured floor
 *   G11 the CLI answers --json with the documented shape and exit 0
 *
 * Run from the repo root with VANT_BRAIN unset:
 *   node tests/claims-tests.test.js
 */

'use strict';

const assert = require('assert');
const { execFileSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const SCAN = require('../scripts/check-claims-tests');

const ROOT = path.resolve(__dirname, '..');
let passed = 0, failed = 0;
const failures = [];

function check(name, fn) {
    try { fn(); passed++; console.log('  \u2713 ' + name); }
    catch (e) {
        failed++;
        const msg = e && e.message ? e.message.split('\n')[0] : String(e);
        failures.push(name + ': ' + msg);
        console.log('  \u2717 ' + name + ': ' + msg);
    }
}

// ------------------------------------------------------------ fixture tree ---
function fixture(files) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'claims-fixture-'));
    for (const [rel, body] of Object.entries(files)) {
        const abs = path.join(dir, rel);
        fs.mkdirSync(path.dirname(abs), { recursive: true });
        fs.writeFileSync(abs, body);
    }
    return dir;
}

const RUNNER = "test('P1 the first pin', () => {});\ntest('P2 the second pin', () => {});\n";

console.log('\n\ud83d\udd17 CLAIMS -> TESTS PINS\n');

// ---------------------------------------------------------------------- G1
check('G1 a named test path that does not exist FAILS', () => {
    const dir = fixture({
        'docs/page.md': 'The property is pinned in `tests/nope.test.js` (P1).\n'
    });
    const r = SCAN.scan(dir, { staleRefs: [], retired: [], notAPin: [] });
    assert.strictEqual(r.findings.length, 1, 'expected one finding, got ' + JSON.stringify(r.findings));
    assert.strictEqual(r.findings[0].kind, 'FILE-MISSING');
    assert.strictEqual(r.findings[0].file, 'docs/page.md');
    assert.strictEqual(r.findings[0].line, 1);
});

// ---------------------------------------------------------------------- G2
check('G2 a claim naming a pin the file does not declare FAILS', () => {
    const dir = fixture({
        'tests/real.test.js': RUNNER,
        'docs/page.md': 'Pinned in `tests/real.test.js` (P9).\n'
    });
    const r = SCAN.scan(dir, { staleRefs: [], retired: [], notAPin: [] });
    assert.strictEqual(r.findings.length, 1, JSON.stringify(r.findings));
    assert.strictEqual(r.findings[0].kind, 'PIN-MISSING');
    assert.ok(/P9/.test(r.findings[0].detail), r.findings[0].detail);
});

// ---------------------------------------------------------------------- G3
check('G3 CONTROL: a true claim produces no finding', () => {
    const dir = fixture({
        'tests/real.test.js': RUNNER,
        'docs/page.md': 'Pinned in `tests/real.test.js` (P1).\nAlso see `tests/real.test.js`.\n'
    });
    const r = SCAN.scan(dir, { staleRefs: [], retired: [], notAPin: [] });
    assert.deepStrictEqual(r.findings, [], JSON.stringify(r.findings));
    // `claims` counts id bindings, not lines: only the parenthesis after a
    // backticked path binds, so the bare path on line 2 is a reference (counted
    // in refs) and not a claim.
    assert.strictEqual(r.refs, 2, 'both paths are references: ' + r.refs);
    assert.strictEqual(r.claims, 1, 'one bound id: ' + r.claims);
    assert.strictEqual(r.resolved, 1);
});

// ---------------------------------------------------------------------- G4
check('G4 a line that says "retired" describes an absence, not a claim', () => {
    const dir = fixture({
        'docs/page.md': 'Retired whole to pack rows: `tests/carriers.test.js`.\n'
    });
    const r = SCAN.scan(dir, { staleRefs: [], retired: [], notAPin: [] });
    assert.deepStrictEqual(r.findings, [], JSON.stringify(r.findings));
});

// ---------------------------------------------------------------------- G5
check('G5 a RETIRED row turns the reference into a printed gap', () => {
    const dir = fixture({
        'docs/page.md': 'The old harness `tests/old.test.js` said so.\n'
    });
    const retired = [{ target: 'tests/old.test.js', reason: 'retired to pack row X on 2026-01-01' }];
    const r = SCAN.scan(dir, { staleRefs: [], retired, notAPin: [] });
    assert.deepStrictEqual(r.findings, [], JSON.stringify(r.findings));
    assert.strictEqual(r.gaps.length, 1);
    assert.ok(/retired to pack row X/.test(r.gaps[0].reason), r.gaps[0].reason);
});

// ---------------------------------------------------------------------- G6
check('G6 a RETIRED row nothing references is a STALE row', () => {
    const dir = fixture({ 'docs/page.md': 'Nothing to see.\n' });
    const retired = [{ target: 'tests/old.test.js', reason: 'retired to pack row X on 2026-01-01' }];
    const r = SCAN.scan(dir, { staleRefs: [], retired, notAPin: [] });
    assert.strictEqual(r.stale.length, 1, JSON.stringify(r.stale));
    assert.ok(/stale ledger row/.test(r.stale[0].why), r.stale[0].why);
});

// ---------------------------------------------------------------------- G7
check('G7 a NOT_A_PIN tag suppresses an id claim, and an unused tag is stale', () => {
    const dir = fixture({
        'tests/real.test.js': RUNNER,
        'docs/page.md': 'Shipped with `tests/real.test.js` (W7 wave).\n'
    });
    const used = SCAN.scan(dir, { staleRefs: [], retired: [], notAPin: [{ id: 'W7', reason: 'a wave id, not a pin' }] });
    assert.deepStrictEqual(used.findings, [], JSON.stringify(used.findings));
    assert.strictEqual(used.gaps.length, 1);

    const unused = SCAN.scan(dir, { staleRefs: [], retired: [], notAPin: [{ id: 'W8', reason: 'a wave id, not a pin' }] });
    assert.strictEqual(unused.stale.length, 1, JSON.stringify(unused.stale));
});

// ---------------------------------------------------------------------- G8
check('G8 the resolver: exact, suffix, prefixed, and a range that needs both ends', () => {
    const names = new Set(['P1', 'P2', 'R5-1a', 'R5-4b', 'R59b-T1']);
    assert.strictEqual(SCAN.resolves('P1', names), true, 'exact');
    assert.strictEqual(SCAN.resolves('R5-1', names), true, 'suffix: R5-1 -> R5-1a');
    assert.strictEqual(SCAN.resolves('T1', names), true, 'prefixed: T1 -> R59b-T1');
    assert.strictEqual(SCAN.resolves('P3', names), false, 'absent');
    assert.strictEqual(SCAN.idResolves('P1-P2', names), true, 'range, both ends present');
    assert.strictEqual(SCAN.idResolves('P1-P3', names), false, 'range with a missing end');
});

// ---------------------------------------------------------------------- G9
check('G9 an id-shaped protocol name (RFC1918, IPv6) is not a pin claim', () => {
    const dir = fixture({
        'tests/real.test.js': RUNNER,
        'docs/page.md': 'Loopback and RFC1918 and IPv6 are refused; see `tests/real.test.js` (P1).\n'
    });
    const r = SCAN.scan(dir, { staleRefs: [], retired: [], notAPin: [] });
    assert.strictEqual(r.claims, 1, 'only P1 is a claim, got ' + r.claims);
    assert.strictEqual(r.ids, 1, 'RFC1918 and IPv6 must not reach the id scan: ' + r.ids);
    assert.deepStrictEqual(r.findings, [], JSON.stringify(r.findings));
});

// --------------------------------------------------------------------- G10
check('G10 this tree passes: 0 findings, 0 stale rows, and the measured floor', () => {
    const r = SCAN.scan(ROOT);
    assert.deepStrictEqual(r.findings, [],
        'a claim in this tree names a file or a pin that is not there: ' + JSON.stringify(r.findings));
    assert.deepStrictEqual(r.stale, [], 'a ledger row outlived its claim: ' + JSON.stringify(r.stale));
    assert.ok(r.files > 120, 'the walk read too little: ' + r.files + ' prose files');
    assert.ok(r.refs >= 350, 'too few test paths named: ' + r.refs);
    assert.ok(r.claims >= 40, 'too few bound claims: ' + r.claims);
    assert.ok(r.gaps.length > 0,
        'zero known gaps is suspicious: this tree DOES have retired references and non-pin tags, so the ledgers are not being read');
    for (const g of r.gaps) {
        assert.ok(typeof g.reason === 'string' && g.reason.length > 20,
            'a gap without a reason is a silent bless: ' + JSON.stringify(g));
    }
    console.log('      files=' + r.files + ' paths=' + r.refs + ' claims=' + r.claims +
        ' resolved=' + r.resolved + ' gaps=' + r.gaps.length);
});

// --------------------------------------------------------------------- G11
check('G11 the CLI answers --json with the documented shape and exit 0', () => {
    const out = execFileSync(process.execPath, [path.join(ROOT, 'scripts', 'check-claims-tests.js'), '--json'], {
        cwd: ROOT, encoding: 'utf8', timeout: 120000, env: { ...process.env, VANT_BRAIN: '' }
    });
    const r = JSON.parse(out);
    assert.strictEqual(r.schema, 'vant.claims-tests/1');
    for (const k of ['files', 'refs', 'claims', 'ids', 'resolved', 'findings', 'gaps', 'stale']) {
        assert.ok(k in r, 'the JSON is missing ' + k);
    }
    assert.ok(Array.isArray(r.findings) && r.findings.length === 0, JSON.stringify(r.findings));
    assert.strictEqual(r.findings.length + r.stale.length, 0);
});

console.log('\n=== claims->tests pins: ' + passed + ' passed, ' + failed + ' failed ===\n');
if (failed) {
    console.log('Failures:');
    for (const f of failures) console.log('  - ' + f);
}
process.exit(failed ? 1 : 0);
