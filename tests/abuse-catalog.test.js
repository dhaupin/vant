#!/usr/bin/env node
/**
 * Abuse-case catalog pins (vant#691).
 *
 * docs/security/abuse-cases.md is a surface x STRIDE catalog, and
 * scripts/abuse-catalog.js is the gate that keeps it true. These pins grade
 * the gate in both directions:
 *
 *   A1-A4  the REAL catalog: 14 surfaces, 6 letters each, 84 rows, every cited
 *          test exists, every gap names an issue.
 *   A5-A9  the gate REFUSES a fixture with one defect each (missing test,
 *          missing letter, gap without an issue, blank abuse case, unregistered
 *          surface). This is what proves the gate can fail - a checker that
 *          only ever answers clean is decoration.
 *   A10    every registered surface names a module that exists.
 *   A11    the CLI exits 0 and reports the same counts as data.
 *
 * DISCRIMINATION, stated honestly: A1-A4 and A11 fail on the pre-fix tree by
 * ABSENCE (the catalog, the script and this suite did not exist). A5-A9 are
 * the behavioural half: each mutates a copy of the real catalog and expects a
 * named refusal.
 *
 * Run: node tests/abuse-catalog.test.js
 */

'use strict';

const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const { runBin } = require('./_child');
const gate = require(path.join(ROOT, 'scripts', 'abuse-catalog.js'));

let pass = 0, fail = 0;
const ok = (name, cond, extra) => {
    if (cond) { pass++; console.log('  \u2713 ' + name); }
    else { fail++; console.log('  \u2717 ' + name + (extra ? ' :: ' + String(extra).slice(0, 300) : '')); }
};

const CATALOG = fs.readFileSync(gate.DEFAULT_CATALOG, 'utf8');
const real = gate.validate(CATALOG);
const problemHas = (res, surface, letter, needle) => res.problems.some((p) =>
    p.surface === surface && p.letter === letter && p.problem.includes(needle));

/** Replace one exact line, so a fixture defect is the only change. */
function mutate(from, to) {
    if (!CATALOG.includes(from)) throw new Error('fixture anchor not found: ' + from.slice(0, 60));
    return CATALOG.replace(from, to);
}

(async () => {
    console.log('\n\ud83d\uddfa\ufe0f  ABUSE-CASE CATALOG (#691)\n');

    // ------------------------------------------------------------------ A1 --
    ok('A1 the catalog parses into the 14 registered surfaces',
        real.stats.surfaces === gate.SURFACES.length && real.surfaces.length === gate.SURFACES.length,
        JSON.stringify({ parsed: real.stats.surfaces, registered: gate.SURFACES.length }));

    // ------------------------------------------------------------------ A2 --
    ok('A2 every row is six STRIDE letters across every surface (84 cells)',
        real.stats.rows === gate.SURFACES.length * gate.LETTERS.length
        && gate.LETTERS.every((l) => real.stats.byLetter[l] === gate.SURFACES.length),
        JSON.stringify(real.stats.byLetter));

    // ------------------------------------------------------------------ A3 --
    ok('A3 every cited test exists and every gap names an issue with a reason',
        real.ok === true, JSON.stringify(real.problems.slice(0, 5)));
    ok('A3b the catalog is mixed: some cells are tests and some are accepted gaps',
        real.stats.tests > 0 && real.stats.gaps > 0
        && real.stats.tests + real.stats.gaps === real.stats.rows,
        JSON.stringify({ tests: real.stats.tests, gaps: real.stats.gaps }));

    // ------------------------------------------------------------------ A4 --
    ok('A4 every surface carries exactly six rows',
        gate.SURFACES.every((s) => real.stats.bySurface[s.id] === gate.LETTERS.length),
        JSON.stringify(real.stats.bySurface));

    // ------------------------------------------------------------------ A5 --
    const missingTest = mutate('test: tests/traveler-policy.test.js', 'test: tests/no-such-catalog-suite.test.js');
    const mt = gate.validate(missingTest, { checkModules: false });
    ok('A5 a cited test that does not exist is refused by surface and letter',
        mt.ok === false && problemHas(mt, 'traveler', 'I', 'cited test does not exist'));

    // ------------------------------------------------------------------ A6 --
    const noRepudiation = CATALOG.replace('| R | A landing row claims a packet it did not carry, or hides one it did. | `test: tests/audit-round71-travelerlanding.test.js` |\n', '');
    const nr = gate.validate(noRepudiation, { checkModules: false });
    ok('A6 a surface missing a STRIDE letter is refused (repudiation named)',
        noRepudiation !== CATALOG && nr.ok === false
        && problemHas(nr, 'traveler', 'R', 'no row for this STRIDE letter'));

    // ------------------------------------------------------------------ A7 --
    const badGap = mutate(
        'gap: #634 - metering is unverified; escrow debits are not reconciled against provider usage.',
        'gap: no issue tracked - we know about it.'
    );
    const bg = gate.validate(badGap, { checkModules: false });
    ok('A7 an accepted gap with no issue number is refused',
        bg.ok === false && problemHas(bg, 'escrow-authority', 'R', 'evidence must be'));

    // ------------------------------------------------------------------ A8 --
    const blankAbuse = mutate(
        '| D | Appends grow the brain with no ceiling. |',
        '| D |  |'
    );
    const ba = gate.validate(blankAbuse, { checkModules: false });
    ok('A8 an empty abuse case is refused',
        ba.ok === false && problemHas(ba, 'brain-write', 'D', 'empty or too short'));

    // ------------------------------------------------------------------ A9 --
    const mystery = CATALOG.replace('## Accepted gaps', [
        '### mystery-surface',
        '',
        '| STRIDE | Abuse case | Evidence |',
        '|---|---|---|',
        ...gate.LETTERS.map((l) => '| ' + l + ' | A real-looking abuse case for this letter. | `test: tests/main.test.js` |'),
        '',
        '## Accepted gaps'
    ].join('\n'));
    const my = gate.validate(mystery, { checkModules: false });
    ok('A9 a surface that is not in the registry is refused',
        my.ok === false && problemHas(my, 'mystery-surface', '*', 'not in the registry'));

    // ------------------------------------------------------------------ A10 --
    const brokenModule = gate.validate(CATALOG, { root: path.join(ROOT, 'no-such-root-for-catalog') });
    ok('A10 a registered surface whose module is gone is refused',
        brokenModule.ok === false
        && brokenModule.problems.some((p) => p.problem.includes('registered module is missing')));

    // ------------------------------------------------------------------ A11 --
    const cli = JSON.parse(await runBin(path.join(ROOT, 'scripts', 'abuse-catalog.js'), ['--json'], { cwd: ROOT }));
    ok('A11 the gate CLI reports the same clean verdict as data',
        cli.ok === true && cli.stats.rows === real.stats.rows
        && cli.stats.tests === real.stats.tests && cli.stats.gaps === real.stats.gaps
        && cli.problems.length === 0,
        JSON.stringify({ ok: cli.ok, rows: cli.stats && cli.stats.rows }));

    console.log('\n--- RESULTS ---');
    console.log('  Passed:  ' + pass);
    console.log('  Failed:  ' + fail);
    process.exit(fail > 0 ? 1 : 0);
})().catch((e) => {
    console.log('  \u2717 suite crashed :: ' + (e && e.stack || e));
    console.log('\n--- RESULTS ---');
    console.log('  Passed:  ' + pass);
    console.log('  Failed:  ' + (fail + 1));
    process.exit(1);
});
