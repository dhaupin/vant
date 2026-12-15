#!/usr/bin/env node
/**
 * (round 122) THE RETURNED-REFUSAL CENSUS RATCHET.
 *
 * Rounds 118-121 closed the code-less returned refusals in lib/ by hand: a
 * `return { error: '...' }` without a `code` cannot be mapped through the
 * status table by a client. Round 120 triaged the candidates (degraded
 * successes, probes, validity answers and real refusals); the remaining
 * candidates are deliberately code-less. This gate keeps the class from
 * growing: `labs/returned-refusal-baseline.json` freezes the exact per-file
 * counts and `tests/returned-refusal-census.test.js` refuses a change.
 *
 *   R1  the baseline matches the census EXACTLY per file and total (a file
 *       that grew or fell, a new file, or a total change fails with the
 *       update command and the reason rule)
 *   R2  the parser is honest on a synthetic sample: multiline counted,
 *       nested counted once, shorthand `code` / `code:` expressions NOT
 *       counted, `return { error }` in a comment, string or template NOT
 *       counted; braces in comments do not break the match
 *   R3  the baseline never lists a file with zero count, and its total is
 *       the sum of its per-file counts (no stale entries)
 *   R4  the CLI `--json` exits 0 and parses; its total equals its rows
 *   R5  summarize(): total equals the sum of its per-file counts and the
 *       row count; every row names a lib/ file, a 1-based line and a snippet
 *
 * Update the baseline with:
 *   node scripts/returned-refusal-census.js --write
 * A new uncoded returned refusal must either carry a `code` or be added to the
 * baseline with a reason; when a count falls, lower the baseline in the same
 * change.
 *
 * Run: node tests/returned-refusal-census.test.js
 */

'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const censusMod = require(path.join(ROOT, 'scripts', 'returned-refusal-census.js'));

let passed = 0, failed = 0;
const failures = [];
function test(name, fn) {
    try {
        fn();
        passed++;
        console.log('  \u2713 ' + name);
    } catch (e) {
        failed++;
        const msg = name + ': ' + ((e && e.message) || e);
        failures.push(msg);
        console.log('  \u2717 ' + msg.split('\n')[0]);
    }
}

console.log('\n=== returned-refusal census ratchet: pins ===\n');

// Measure once; R1/R3/R5 read the same tree.
const rows = censusMod.census();
const summary = censusMod.summarize(rows);
const baseline = JSON.parse(fs.readFileSync(censusMod.baselinePath, 'utf8'));

test('R1: baseline matches the census exactly per file and total', () => {
    assert.ok(baseline && typeof baseline === 'object', 'baseline is not an object');
    assert.ok(baseline.files && typeof baseline.files === 'object' && !Array.isArray(baseline.files),
        'baseline.files is missing');
    const extra = [];
    const grew = [];
    const fell = [];
    for (const f of Object.keys(summary.files).sort()) {
        const now = summary.files[f];
        if (!Object.prototype.hasOwnProperty.call(baseline.files, f)) {
            extra.push(f + ': new file with ' + now + ' uncoded returned refusal(s)');
        } else if (now > baseline.files[f]) {
            grew.push(f + ': baseline ' + baseline.files[f] + ', now ' + now);
        } else if (now < baseline.files[f]) {
            fell.push(f + ': baseline ' + baseline.files[f] + ', now ' + now + ' (lower the baseline)');
        }
    }
    for (const f of Object.keys(baseline.files).sort()) {
        if (!Object.prototype.hasOwnProperty.call(summary.files, f)) {
            fell.push(f + ': baseline ' + baseline.files[f] + ', now 0 (file has no uncoded return left)');
        }
    }
    const totalChanged = summary.total !== baseline.total;
    const problems = [];
    if (extra.length) problems.push('new files:\n    ' + extra.join('\n    '));
    if (grew.length) problems.push('grown files:\n    ' + grew.join('\n    '));
    if (fell.length) problems.push('fallen files:\n    ' + fell.join('\n    '));
    if (totalChanged) problems.push('total: baseline ' + baseline.total + ', now ' + summary.total);
    if (problems.length) {
        assert.fail('the returned-refusal baseline drifted.\n  ' + problems.join('\n  ') +
            '\n  A new uncoded returned refusal must carry a `code` (status table) or be added to the baseline with a reason.' +
            '\n  When a count falls, lower the baseline in the same change.' +
            '\n  Update with: node scripts/returned-refusal-census.js --write');
    }
});

test('R2: the parser counts real returned literals and skips coded/comment/string shapes', () => {
    const src = [
        'function a() {',                                              // 1
        '  return {',                                                  // 2  multiline: COUNT
        '    ok: false,',                                              // 3
        '    error: "no",',                                            // 4
        '    meta: { error: "inner" }',                                // 5
        '  };',                                                        // 6
        '}',                                                           // 7
        'function b() { return { error: "e", code: "X" }; }',          // 8  code: literal
        'function c() { return { error: "e", code }; }',               // 9  shorthand code
        'function d() { const code = "Y"; return { error: "e", code }; }', // 10 shorthand code
        'function e() { return { error: "e", code: cond ? "A" : "B" }; }', // 11 code: expression
        '// return { error: "comment" }',                              // 12 comment
        'const s = "return { error: \'string\' }";',                   // 13 string
        'const t = `return { error: \'tpl\' }`;',                      // 14 template
        'function f() { return { error: "e" }; // trailing } comment {', // 15 COUNT (comment brace ignored)
        '}',                                                           // 16
        'function g() { return { error: "outer", inner: { error: "inner", ok: false } }; }', // 17 COUNT once
        'function h() { return { ok: false, extra: 1 }; }',            // 18 no error key
        'function i() { return { fn: () => { return { error: "inner" }; } }; }', // 19 outer no error, inner skipped
    ].join('\n');
    const got = censusMod.extractFromSource(src);
    const lines = got.map((r) => r.line);
    assert.deepStrictEqual(lines, [2, 15, 17],
        'expected the multiline return, the trailing-comment return and the nested-object return once; got lines ' + JSON.stringify(lines));
    assert.ok(got[0].snippet.includes('return {'), 'snippet lost: ' + JSON.stringify(got[0]));
    assert.ok(got[2].snippet.includes('error: "outer"'), 'nested binding returned the wrong line: ' + JSON.stringify(got[2]));
    // maskSource hides literal contents (braces inside strings/comments/templates)
    assert.ok(!/return\s*\{/.test(censusMod.maskSource('const s = "return { error: 1 }";')), 'string literal was not masked');
    assert.ok(!/return\s*\{/.test(censusMod.maskSource('// return { error: 1 }')), 'comment was not masked');
    assert.ok(!/return\s*\{/.test(censusMod.maskSource('const t = `return { error: 1 }`;')), 'template was not masked');
});

test('R3: baseline has no zero counts and its total equals the sum of per-file counts', () => {
    let sum = 0;
    for (const [f, n] of Object.entries(baseline.files || {})) {
        assert.ok(Number.isInteger(n) && n > 0, f + ' has a non-positive/non-integer baseline count: ' + n);
        assert.ok(/^lib\/.+\.js$/.test(f), 'baseline key is not a lib/ js file: ' + f);
        sum += n;
    }
    assert.strictEqual(baseline.total, sum,
        'baseline.total ' + baseline.total + ' is not the sum of its per-file counts ' + sum);
});

test('R4: CLI --json exits 0 and prints a parseable summary', () => {
    const r = spawnSync(process.execPath, [path.join(ROOT, 'scripts', 'returned-refusal-census.js'), '--json'], {
        cwd: ROOT,
        encoding: 'utf8',
        timeout: 30000,
        env: { ...process.env, VANT_GATE_QUIET: '1' },
    });
    assert.strictEqual(r.status, 0, 'CLI exit ' + r.status + ': ' + String(r.stderr || '').slice(0, 300));
    let parsed;
    try { parsed = JSON.parse(String(r.stdout || '')); } catch (e) {
        assert.fail('CLI --json did not print JSON: ' + String(r.stdout || '').slice(0, 200));
    }
    assert.strictEqual(typeof parsed.total, 'number', 'json.total missing');
    assert.ok(parsed.files && typeof parsed.files === 'object', 'json.files missing');
    assert.ok(Array.isArray(parsed.rows), 'json.rows missing');
    assert.strictEqual(parsed.total, parsed.rows.length, 'json.total is not the row count');
    const sum = Object.values(parsed.files).reduce((a, b) => a + b, 0);
    assert.strictEqual(parsed.total, sum, 'json.total is not the sum of json.files');
});

test('R5: summarize() total equals the sum of per-file counts and the row count', () => {
    assert.strictEqual(summary.total, rows.length, 'summary.total is not the row count');
    const sum = Object.values(summary.files).reduce((a, b) => a + b, 0);
    assert.strictEqual(summary.total, sum, 'summary.total is not the sum of summary.files');
    for (const row of summary.rows) {
        assert.ok(/^lib\/.+\.js$/.test(row.file), 'bad row file: ' + JSON.stringify(row));
        assert.ok(Number.isInteger(row.line) && row.line >= 1, 'bad row line: ' + JSON.stringify(row));
        assert.strictEqual(typeof row.snippet, 'string', 'bad row snippet: ' + JSON.stringify(row));
    }
    for (const [f, n] of Object.entries(summary.files)) {
        assert.ok(Number.isInteger(n) && n > 0, 'zero count kept for ' + f);
    }
});

console.log('\n' + passed + ' passed, ' + failed + ' failed');
if (failed) {
    console.log('\nFailures:');
    for (const f of failures) console.log('  - ' + f.split('\n')[0]);
    process.exit(1);
}
