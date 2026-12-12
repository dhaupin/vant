#!/usr/bin/env node
/**
 * The crashtest warning census must key on the REVIEWED class, never on a
 * run's random suffix.
 *
 * The run root names its outsider station `'outsider-' + fx.np`
 * (scripts/crashtest-run.js), and `np` is
 * `'rt' + Date.now().toString(36) + Math.floor(Math.random() * 1e9).toString(36)`.
 * Base36 can come out ALL LETTERS, and the census only replaced id tokens
 * that CONTAIN A DIGIT — so a letters-only suffix minted a brand-new class on
 * that run and shard 4 went RED with "new warning class" for a warning the
 * baseline already reviewed:
 *
 *   '[WARN] [Traveler] RLS refused: <id> outside <id>/scope': 1
 *
 * W1/W4 are discriminating: with the digit-only normalizer, two such runs are
 * two different classes and the gate refuses both. W2/W3 keep the fix honest —
 * prose stays literal, and digit-bearing ids still collapse.
 *
 * Run: node tests/crashtest-warning-census.test.js
 */

'use strict';

const gate = require('./ci-crashtest-gate');

const results = { passed: 0, failed: 0 };

function test(name, fn) {
    try {
        const r = fn();
        if (r === true || (r && r.success)) {
            results.passed++;
            console.log(`  ✓ ${name}`);
        } else {
            results.failed++;
            console.log(`  ✗ ${name}: ${(r && r.error) || 'assertion failed'}`);
        }
    } catch (e) {
        results.failed++;
        console.log(`  ✗ ${name}: ${e.message}`);
    }
}

const REVIEWED = '[WARN] [Traveler] RLS refused: <id> outside <id>/scope';

console.log('\nThe warning census keys on the reviewed class (letters-only ids included)\n');

test('W1 (discriminating): two letters-only outsider suffixes are the SAME class', () => {
    // The two ids actually observed: CI on 3ec84f9a, then locally.
    const a = gate.normalizeWarningClass(
        '[WARN] [Traveler] RLS refused: outsider-rtmxalgncqbwocpc outside brain-7f3/scope'
    );
    const b = gate.normalizeWarningClass(
        '[WARN] [Traveler] RLS refused: outsider-rtmxalmallnaqgjdb outside brain-9ab/scope'
    );
    if (a !== b) return { error: `two runs mint different classes: "${a}" vs "${b}"` };
    if (a !== REVIEWED) return { error: `class does not match the reviewed row: "${a}"` };
    return true;
});

test('W2 (control): prose tokens stay literal', () => {
    const cls = gate.normalizeWarningClass('[WARN] [Traveler] RLS refused: bod outside agent:aria/private');
    if (cls !== '[WARN] [Traveler] RLS refused: bod outside agent:aria/private') {
        return { error: `an id-less scope was rewritten: "${cls}"` };
    }
    return true;
});

test('W3 (control): a digit-bearing id still collapses', () => {
    const cls = gate.normalizeWarningClass('[WARN] [Traveler] RLS refused: outsider-rt4x9 outside brain-7f3/scope');
    if (cls !== REVIEWED) return { error: `digit-bearing ids stopped normalizing: "${cls}"` };
    return true;
});

test('W4 (discriminating): a synthetic shard log raises no unreviewed class', () => {
    const log = [
        '[WARN] [Traveler] RLS refused: outsider-rtmxalgncqbwocpc outside brain-7f3/scope',
        '[WARN] [Traveler] RLS refused: outsider-rtmxalmallnaqgjdb outside brain-9ab/scope',
        '[WARN] [RateLimiter] Global rate exceeded: brain-7f3/team-1f2',
    ].join('\n');
    const counts = gate.censusWarnings(log);
    const unreviewed = [...counts.keys()].filter((cls) => !(cls in gate.WARNING_CENSUS_BASELINE));
    if (unreviewed.length) return { error: `unreviewed class(es): ${JSON.stringify(unreviewed)}` };
    const burst = counts.get(REVIEWED) || 0;
    if (burst !== 2) return { error: `the two outsider variants did not fold into one class (got ${burst})` };
    return true;
});

// W5/W6 (#59b): a row that POISONS a handler asks for the [ERROR] lines it
// provokes. The load-circuit row makes vaf throw so the breaker opens, and the
// pipeline logs that as [ERROR] - which the census counted as an unread
// failure, so crashtest shards 1 and 4 went RED on a scenario doing its job.
// W6 is the CONTROL: the allowance is the row's own declared marker, never
// "any [ERROR] line".
const WEDGE = 'census wedge: poisoned critical handler';
const fs = require('fs');
const path = require('path');
const RUNNER = fs.readFileSync(path.join(__dirname, '..', 'scripts', 'crashtest-run.js'), 'utf8');

// (vant#658) The log redactor prints `[REDACTED:<reason>]` where a masked value
// stood. That marker is an id-shaped placeholder: a masked team id must fold
// into the reviewed class, never mint one class per masked value.
test('W8 (discriminating): a redacted value folds into the reviewed class', () => {
    const cls = gate.normalizeWarningClass(
        '[WARN] [Traveler] RLS refused: outsider-rtmxalgncqbwocpc outside team:[REDACTED:high-entropy-token]'
    );
    if (cls !== '[WARN] [Traveler] RLS refused: <id> outside team:<id>') {
        return { error: `a redacted marker did not fold: "${cls}"` };
    }
    if (!(cls in gate.WARNING_CENSUS_BASELINE)) return { error: 'the folded class is not in the reviewed baseline' };
    const other = gate.normalizeWarningClass(
        '[WARN] [Traveler] RLS refused: outsider-rtmxalmallnaqgjdb outside team:[REDACTED:secret-key]'
    );
    if (other !== cls) return { error: `two masked values mint different classes: "${cls}" vs "${other}"` };
    return true;
});

test('W5 (discriminating): the provoked wedge ERROR lines are not a census problem', () => {
    const log = [
        `[ERROR] [BRAIN PIPELINE] FATAL: vaf threw error: ${WEDGE}`,
        `[ERROR] [BRAIN PIPELINE] Stack: Error: ${WEDGE}`,
        `[ERROR] [brain] Load circuit OPEN after 2 consecutive failures: ${WEDGE}`
    ].join('\n');
    const counts = gate.censusWarnings(log);
    const leaked = [...counts.keys()].filter((cls) => !gate.isProvokedError(cls));
    if (leaked.length) return { error: `provoked lines read as unasked: ${JSON.stringify(leaked)}` };
    return true;
});

test('W6 (control): an unasked ERROR line is still a problem', () => {
    const cls = gate.normalizeWarningClass('[ERROR] [brain] the write did not land: /tmp/x');
    if (gate.isProvokedError(cls)) return { error: 'an unrelated ERROR line was excused' };
    return true;
});

test('W7 (structural): the allowance names a wedge the runner actually declares', () => {
    if (!RUNNER.includes(gate.PROVOKED_WEDGE_MARKER)) {
        return { error: `scripts/crashtest-run.js no longer declares "${gate.PROVOKED_WEDGE_MARKER}" - the census allowance is stale` };
    }
    return true;
});

console.log(`\n${results.passed} passed, ${results.failed} failed\n`);
process.exit(results.failed ? 1 : 0);
