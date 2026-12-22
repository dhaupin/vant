#!/usr/bin/env node
/**
 * Two validators whose INPUT could switch them off (T1057).
 *
 * Both functions are public lib exports with no in-tree caller, which is why
 * neither defect ever showed up in a suite:
 *
 * 1. `legal.getLegalText(section)` interpolated the section straight into a
 *    RegExp. `getLegalText('(')` threw a raw SyntaxError out of a function whose
 *    every other answer is a coded object, `.*` was read as a wildcard, and the
 *    trailing `[\s\w]*` absorbed the next character - so a caller asking for
 *    §1 could be handed §10's text.
 * 2. `vaf.checkWordStacking(content, minRepeats)` interpolated the threshold into
 *    a quantifier: `'abc'` compiled to `{NaN,}` and `0` to `{-1,}`. Both compile,
 *    neither can match, and the validator answered "not blocked" for input it
 *    exists to block - a guard that a malformed argument disables.
 *
 * legal.js resolves LEGAL.md as `<module dir>/../LEGAL.md`, so the section pins
 * run it from a throwaway tree holding a fixture document (the shipped LEGAL.md
 * has no § headings, which is why the function answers NOT_FOUND there).
 */
const fs = require('fs');
const os = require('os');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'vant-legal-input-'));

let passed = 0, failed = 0;
function ok(name, cond, detail) {
    if (cond) { passed++; console.log('  ✓ ' + name); }
    else { failed++; console.log('  ✗ ' + name + (detail ? ': ' + detail : '')); }
}

function fixtureLegal() {
    const tree = path.join(TMP, 'legal-tree');
    fs.mkdirSync(path.join(tree, 'lib'), { recursive: true });
    fs.copyFileSync(path.join(ROOT, 'lib', 'legal.js'), path.join(tree, 'lib', 'legal.js'));
    fs.writeFileSync(path.join(tree, 'LEGAL.md'), [
        '# Terms',
        '',
        '## §1 Grant',
        '',
        'Section one text: MIT grant.',
        '',
        '## §10 Commercial',
        '',
        'Section ten text: commercial restrictions.',
        '',
        '## §2 Conditions',
        '',
        'Section two text.',
        ''
    ].join('\n'));
    return require(path.join(tree, 'lib', 'legal.js'));
}

/** A raw throw is a finding, not a harness crash: grade it as an answer so the
 *  pre-fix run reports every pin instead of dying at the first one. */
function ask(legal, section) {
    try { return legal.getLegalText(section); }
    catch (e) { return { error: 'THREW ' + (e && e.constructor && e.constructor.name) + ': ' + String((e && e.message) || e).slice(0, 80), code: 'THREW' }; }
}

function main() {
    const legal = fixtureLegal();

    // ---------------------------------------------------------------- L1 ---
    // A hostile label is looked up literally and never thrown at the compiler.
    const paren = ask(legal, '(');
    ok('L1 a hostile section label answers a coded refusal, never a raw throw',
        paren && paren.code === 'NOT_FOUND' && !paren.data,
        JSON.stringify(paren));

    // ---------------------------------------------------------------- L2 ---
    // The boundary: §1 must not match §10.
    const one = ask(legal, '1');
    ok('L2 §1 returns section ONE, not §10 (the prefix collision)',
        one && typeof one.data === 'string' && /Section one text/.test(one.data) && !/Section ten/.test(one.data),
        JSON.stringify(one));

    // ---------------------------------------------------------------- L3 ---
    const ten = ask(legal, '10');
    ok('L3 §10 still resolves to its own text', ten && /Section ten text/.test(ten.data || ''), JSON.stringify(ten));

    // ---------------------------------------------------------------- L4 ---
    // A non-string / oversized / empty label is a caller error with a code.
    const bad = [ask(legal, 42), ask(legal, 'x'.repeat(64)), ask(legal, '   ')];
    ok('L4 a non-string, oversized or empty label is VALIDATION_FAILED',
        bad.every((r) => r && r.code === 'VALIDATION_FAILED'),
        JSON.stringify(bad).slice(0, 200));

    // ---------------------------------------------------------------- L5 ---
    // The full document still answers (the control: the fixture really loaded).
    const full = ask(legal, undefined);
    ok('L5 the whole document still answers', full && full.full === true && /§1 Grant/.test(full.data || ''));

    // ---------------------------------------------------------------- V1 ---
    // The validator's own threshold cannot switch it off.
    const vaf = require(path.join(ROOT, 'lib', 'vaf.js'));
    const samples = ['abc', 0, -5, 1, null, undefined, 2];
    const answers = samples.map((m) => vaf.checkWordStacking('docker docker docker', m));
    ok('V1 every malformed threshold still blocks stacked words',
        answers.every((r) => r && r.blocked === true && r.matches.indexOf('docker') !== -1),
        JSON.stringify(answers).slice(0, 240));

    // ---------------------------------------------------------------- V2 ---
    // Control: the honest default and an honest raise both work, and a
    // threshold above the repetition count does not over-block.
    const dflt = vaf.checkWordStacking('docker docker docker');
    const high = vaf.checkWordStacking('docker docker docker', 9);
    const clean = vaf.checkWordStacking('docker run nginx');
    ok('V2 the documented default blocks, a high threshold does not over-block, clean input passes',
        dflt.blocked === true && high.blocked === false && clean.blocked === false,
        JSON.stringify({ dflt, high, clean }).slice(0, 200));

    console.log('\n=== validator input pins: ' + passed + ' passed, ' + failed + ' failed ===');;
    try { fs.rmSync(TMP, { recursive: true, force: true }); } catch (e) { /* best effort */ }
    process.exit(failed ? 1 : 0);
}

try { main(); }
catch (e) {
    console.error('SUITE ERROR: ' + (e && e.stack || e));
    try { fs.rmSync(TMP, { recursive: true, force: true }); } catch (e2) { /* best effort */ }
    process.exit(1);
}
