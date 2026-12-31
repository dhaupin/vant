#!/usr/bin/env node
/**
 * Round 74 - the operator's pattern was compiled with no guard (vant#618).
 *
 * A filter or a glob arrives from a config file, a CLI call or a peer. One
 * catastrophic shape blocks Node's only thread, so the guard has to refuse at
 * LOAD, name the rule, and keep a real escape hatch that is never silent.
 *
 * Pins:
 *   G1  `(a+)+$` refused, typed, naming NESTED_QUANTIFIER and the opt-in
 *   G2  the sibling shapes: `(a*)*`, `([a-z]+)+`, `(a+){2,}`
 *   G3  `(a|aa)+$` refused as AMBIGUOUS_ALTERNATION (the heuristic half)
 *   G4  a backreference is refused beside the shapes that make it exponential
 *   G5  the length ceiling holds, WITH and WITHOUT the escape hatch
 *   G6  a bad source is a typed SYNTAX refusal, never a raw engine throw
 *   G7  the shapes that are safe on purpose still compile
 *   G8  `{ unsafe: true }` accepts knowingly: rules returned + onUnsafe called
 *   G9  a repeat ceiling above the cap is refused
 *   G10 globs are linear by construction: escaping first, star runs collapsed
 *   G11 an accepted pattern evaluates in linear time on adversarial input
 *   G12 the webhook filter door refuses at load and fails closed at match
 */
'use strict';

// A direct `node tests/redos-guard.test.js` must behave like the sweep. The runner
// mints a scratch brain and sets VANT_GATE_STRICT=0 for every child; a bare
// run got neither, so webhooks.addFilter writes routes into the brain
// and the default-deny gate refused before a pin could grade anything.
// Requiring this helper pins the brain AND the posture in one line.
const SCRATCH_BRAIN = require('./scratch-brain').scratchBrain('ag-redos-guard-' + process.pid);

const safety = require('../lib/regex-safety');
const webhooks = require('../lib/webhooks');
const errors = require('../lib/error');

let pass = 0;
let fail = 0;
const failures = [];

function pin(name, fn) {
    try {
        fn();
        pass++;
        console.log('  ✓ ' + name);
    } catch (e) {
        fail++;
        failures.push(name + ' — ' + (e && e.message ? e.message : String(e)));
        console.log('  ✗ ' + name + ' — ' + (e && e.message ? e.message : String(e)));
    }
}

function eq(actual, expected, what) {
    if (actual !== expected) throw new Error(`${what}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
}

function ok(value, what) {
    if (!value) throw new Error(what);
}

/** Run `fn`, require a typed refusal, and hand back the error. */
function refusal(fn, what) {
    try {
        fn();
    } catch (e) {
        ok(e && e.code === errors.CODES.INPUT_VALIDATION_FAILED,
            `${what}: refusal code is ${e && e.code}, expected INPUT_VALIDATION_FAILED`);
        return e;
    }
    throw new Error(`${what}: the pattern was accepted`);
}

console.log('\n🛡  OPERATOR PATTERN SAFETY\n');

// ---- G1: the canonical catastrophic shape --------------------------------
pin('G1 `(a+)+$` is refused, typed, naming the rule and the opt-in', () => {
    const e = refusal(() => safety.validatePattern('(a+)+$'), 'nested quantifier');
    eq(e.patternRule, 'NESTED_QUANTIFIER', 'patternRule');
    ok(/NESTED_QUANTIFIER/.test(e.message), 'the message does not name the rule: ' + e.message);
    ok(/unsafe: true/.test(e.message), 'the message does not name the escape hatch: ' + e.message);
    ok(Array.isArray(e.details && e.details.patternRules) && e.details.patternRules.includes('NESTED_QUANTIFIER'),
        'details.patternRules is missing the rule');
});

// ---- G2: the family ------------------------------------------------------
pin('G2 `(a*)*`, `([a-z]+)+` and `(a+){2,}` are refused', () => {
    for (const src of ['(a*)*', '([a-z]+)+$', '(a+){2,}', '(a+){2,5}']) {
        const e = refusal(() => safety.validatePattern(src), src);
        eq(e.patternRule, 'NESTED_QUANTIFIER', src + ' rule');
    }
});

// ---- G3: ambiguous alternation ------------------------------------------
pin('G3 `(a|aa)+$` is refused as AMBIGUOUS_ALTERNATION', () => {
    const e = refusal(() => safety.validatePattern('(a|aa)+$'), 'alternation');
    eq(e.patternRule, 'AMBIGUOUS_ALTERNATION', 'patternRule');
});

// ---- G4: backreferences --------------------------------------------------
pin('G4 a backreference is refused', () => {
    const e = refusal(() => safety.validatePattern('^(\\w+)\\s\\1$'), 'backreference');
    eq(e.patternRule, 'BACKREFERENCE', 'patternRule');
});

// ---- G5: the length ceiling ---------------------------------------------
pin('G5 the length ceiling holds, with and without the escape hatch', () => {
    const long = 'a'.repeat(safety.MAX_PATTERN_LENGTH + 1);
    const plain = refusal(() => safety.validatePattern(long), 'long pattern');
    eq(plain.patternRule, 'TOO_LONG', 'patternRule');
    const opted = refusal(() => safety.validatePattern(long, { unsafe: true }), 'long pattern + unsafe');
    eq(opted.patternRule, 'TOO_LONG', 'patternRule with unsafe');
});

// ---- G6: syntax ----------------------------------------------------------
pin('G6 an invalid source is a typed SYNTAX refusal', () => {
    for (const src of ['(a', '[z-a]', '\\']) {
        const e = refusal(() => safety.validatePattern(src), 'source ' + JSON.stringify(src));
        ok(['SYNTAX', 'UNBALANCED'].includes(e.patternRule), 'source ' + JSON.stringify(src) + ' rule ' + e.patternRule);
    }
});

// ---- G7: the safe shapes ------------------------------------------------
pin('G7 the shapes that are safe on purpose still compile', () => {
    const good = [
        '^[a-z0-9._-]+$',
        '(ab)+',
        '(\\d+)?',
        '(a{2})+',
        '^(?:foo|bar)$',
        'v\\d+\\.\\d+\\.\\d+',
        '^refs/heads/[\\w./-]+$',
        '(?:a|b)*'
    ];
    for (const src of good) {
        const verdict = safety.validatePattern(src);
        eq(verdict.rules.length, 0, src + ' rules');
        ok(verdict.regex instanceof RegExp, src + ' returned no regex');
        ok(safety.isSafePattern(src), src + ' isSafePattern');
    }
    ok(!safety.isSafePattern('(a+)+$'), 'isSafePattern accepted the catastrophic shape');
});

// ---- G8: the escape hatch ------------------------------------------------
pin('G8 `{ unsafe: true }` accepts knowingly and is never silent', () => {
    const seen = [];
    const verdict = safety.validatePattern('(a+)+$', { unsafe: true, onUnsafe: (r) => seen.push(r) });
    eq(verdict.unsafe, true, 'unsafe flag');
    ok(verdict.rules.includes('NESTED_QUANTIFIER'), 'rules: ' + JSON.stringify(verdict.rules));
    eq(seen.length, 1, 'onUnsafe call count');
    eq(seen[0].source, '(a+)+$', 'onUnsafe record source');
    // No onUnsafe hook: the default audit warn must not throw.
    const quiet = safety.validatePattern('(a+)+$', { unsafe: true });
    eq(quiet.unsafe, true, 'default-path unsafe flag');
});

// ---- G9: repeat ceilings -------------------------------------------------
pin('G9 a repeat ceiling above the cap is refused', () => {
    const e = refusal(() => safety.validatePattern('a{0,999999}'), 'repeat ceiling');
    eq(e.patternRule, 'REPEAT_TOO_LARGE', 'patternRule');
    ok(safety.isSafePattern('a{1,3}'), 'a bounded repeat was refused');
});

// ---- G10: globs ----------------------------------------------------------
pin('G10 globs escape first and collapse star runs', () => {
    const g = safety.globToRegExp('myorg/*');
    ok(g.test('myorg/repo'), 'myorg/* missed myorg/repo');
    ok(!g.test('other/repo'), 'myorg/* matched other/repo');
    // A trailing star is zero-or-more by contract, so the bare prefix matches;
    // a star in the MIDDLE does not swallow a segment separator's neighbour.
    ok(g.test('myorg/'), 'a trailing star must be zero-or-more');
    ok(!safety.globToRegExp('a/*/c').test('a/b/d'), 'a mid-pattern star crossed the literal tail');

    const collapsed = safety.globToRegExp('a' + '*'.repeat(200) + 'b');
    eq(collapsed.source, '^a.*b$', 'star run not collapsed');
    ok(collapsed.test('axb'), 'collapsed glob missed axb');

    const dotted = safety.globToRegExp('v1.2*');
    ok(dotted.test('v1.2x'), 'escaped dot missed v1.2x');
    ok(!dotted.test('v1x2x'), 'the dot was not escaped');

    const e = refusal(() => safety.globToRegExp('a'.repeat(safety.MAX_GLOB_LENGTH + 1)), 'long glob');
    eq(e.patternRule, 'TOO_LONG', 'long glob rule');
});

// ---- G11: linear time ---------------------------------------------------
pin('G11 an accepted pattern evaluates in linear time on adversarial input', () => {
    const re = safety.compilePattern('^[a-z0-9._-]{1,40}$');
    const evil = 'a'.repeat(200000) + '!';
    const t0 = process.hrtime.bigint();
    const matched = re.test(evil);
    const ms = Number(process.hrtime.bigint() - t0) / 1e6;
    eq(matched, false, 'the adversarial string matched');
    ok(ms < 100, `an accepted pattern took ${ms.toFixed(1)}ms on 200k characters`);

    const glob = safety.globToRegExp('*'.repeat(300).slice(0, safety.MAX_GLOB_LENGTH - 1) + 'z');
    const t1 = process.hrtime.bigint();
    glob.test('a'.repeat(20000));
    const ms2 = Number(process.hrtime.bigint() - t1) / 1e6;
    ok(ms2 < 100, `the glob took ${ms2.toFixed(1)}ms on 20k characters`);
});

// ---- G12: the webhook door ----------------------------------------------
pin('G12 the filter door refuses at load and fails closed at match', () => {
    ok(webhooks.matchFilter("glob(name, 'wall/*')", { name: 'wall/x' }), 'a matching glob filter missed');
    ok(!webhooks.matchFilter("glob(name, 'wall/*')", { name: 'floor/x' }), 'a non-matching glob filter matched');

    const longGlob = "glob(name, '" + 'a'.repeat(safety.MAX_GLOB_LENGTH + 40) + "')";
    const e = refusal(() => webhooks.addFilter('wall', 'push', longGlob), 'addFilter long glob');
    ok(/Glob|TOO_LONG/.test(e.message), 'the refusal does not name the glob ceiling: ' + e.message);

    // At MATCH time the same expression must answer false, never throw.
    eq(webhooks.matchFilter(longGlob, { name: 'a'.repeat(200) }), false, 'long glob match result');

    // A normal filter still registers.
    webhooks.addFilter('wall', 'push', "glob(name, 'wall/*')");
});

console.log(`\n=== operator pattern safety: ${pass} passed, ${fail} failed ===`);
if (fail) {
    for (const f of failures) console.log('  - ' + f);
    process.exit(1);
}
process.exit(0);
