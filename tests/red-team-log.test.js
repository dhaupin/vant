#!/usr/bin/env node
/**
 * Red-team log gate (vant#695).
 *
 * THE CLAIM the page makes: every published finding has a fix commit and a
 * pin. This suite grades the gate that checks it, and proves the gate refuses
 * each way a row can go stale - a renamed test, a dead SHA, an unknown status,
 * a pin id that left the file, a round with no rows, and a credit with no
 * receipt.
 *
 * The CONTROL is L1: the real page passes. A gate that only refuses is not a
 * gate; it must also let the shipped evidence through.
 *
 * Run: node tests/red-team-log.test.js
 */

'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const { lint } = require(path.join(ROOT, 'scripts', 'red-team-log'));

let pass = 0, fail = 0;
const ok = (name, cond, extra) => {
    if (cond) { pass++; console.log('  \u2713 ' + name); }
    else { fail++; console.log('  \u2717 ' + name + (extra ? ' :: ' + String(extra).slice(0, 300) : '')); }
};

const HEADER = '| ID | Finding | Issue | Status | Fix commit | Pin |\n|---|---|---|---|---|---|\n';
const GOOD_ROW = '| R99-1 | A real finding with enough text to identify it | #695 | fixed | 9a0fbadc | `tests/tls-policy.test.js` T1 |\n';
const HALL_EMPTY = '## Credits\n\nNo external credit is published yet.\n';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rt-log-'));

function fixture(logBody, hallBody = HALL_EMPTY) {
    const dir = fs.mkdtempSync(path.join(tmp, 'case-'));
    const logPath = path.join(dir, 'log.md');
    const hallPath = path.join(dir, 'hall.md');
    fs.writeFileSync(logPath, logBody);
    fs.writeFileSync(hallPath, hallBody);
    return { root: ROOT, logPath, hallPath };
}

const errText = (r) => r.errors.map((e) => e.where + ': ' + e.message).join(' | ');

console.log('\n\ud83d\udee1\ufe0f  RED-TEAM LOG GATE (#695)\n');

// ------------------------------------------------------------------ L1 ---
// The shipped page, graded by the shipped gate.
const real = lint();
ok('L1 control: the published log passes (rounds, rows, commits and pins)',
    real.ok === true && real.rounds >= 2 && real.rows >= 13
    && real.commits === real.rows && real.pins >= real.rows
    && real.byStatus.fixed === real.rows,
    JSON.stringify({ ok: real.ok, rounds: real.rounds, rows: real.rows, byStatus: real.byStatus, errors: real.errors.slice(0, 3) }));
ok('L2 the round headings are the last two rounds, both published with findings',
    /## Round 86\b/.test(fs.readFileSync(path.join(ROOT, 'docs', 'security', 'red-team-log.md'), 'utf8'))
    && /## Round 85\b/.test(fs.readFileSync(path.join(ROOT, 'docs', 'security', 'red-team-log.md'), 'utf8')));

// ------------------------------------------------------------------ L3 ---
// A pin that names a test file which does not exist.
const deadPin = fixture('## Round 99\n\n' + HEADER + GOOD_ROW.replace('tests/tls-policy.test.js', 'tests/no-such-suite.test.js'));
const deadPinOut = lint(deadPin);
ok('L3 a pin that names a missing test file is refused',
    deadPinOut.ok === false && /does not exist/.test(errText(deadPinOut)), errText(deadPinOut));

// ------------------------------------------------------------------ L4 ---
// A fix commit that does not resolve.
const deadSha = fixture('## Round 99\n\n' + HEADER + GOOD_ROW.replace('9a0fbadc', 'deadbee'));
const deadShaOut = lint(deadSha);
ok('L4 a fix commit that does not resolve is refused',
    deadShaOut.ok === false && /does not resolve/.test(errText(deadShaOut)), errText(deadShaOut));

// ------------------------------------------------------------------ L5 ---
// A status outside the closed set.
const badStatus = fixture('## Round 99\n\n' + HEADER + GOOD_ROW.replace('| fixed |', '| mitigated |'));
const badStatusOut = lint(badStatus);
ok('L5 an unknown status is refused',
    badStatusOut.ok === false && /unknown status/.test(errText(badStatusOut)), errText(badStatusOut));

// ------------------------------------------------------------------ L6 ---
// A pin id that left the file it is cited from.
const deadId = fixture('## Round 99\n\n' + HEADER + GOOD_ROW.replace('T1', 'Z9'));
const deadIdOut = lint(deadId);
ok('L6 a pin id that is not in the cited test is refused',
    deadIdOut.ok === false && /Z9 is not in/.test(errText(deadIdOut)), errText(deadIdOut));

// ------------------------------------------------------------------ L7 ---
// A round with a heading and no findings.
const emptyRound = fixture('## Round 99\n\nNothing to report.\n');
const emptyRoundOut = lint(emptyRound);
ok('L7 a round with no finding rows is refused',
    emptyRoundOut.ok === false && /has no finding rows/.test(errText(emptyRoundOut)), errText(emptyRoundOut));

// ------------------------------------------------------------------ L8 ---
// A credit row with no receipt.
const credit = fixture('## Round 99\n\n' + HEADER + GOOD_ROW,
    '## Credits\n\n| Reporter | Receipt |\n|---|---|\n| @someone | docs/security/no-such-page.md |\n');
const creditOut = lint(credit);
ok('L8 a credit row that cites a missing page is refused',
    creditOut.ok === false && /credit cites a missing page/.test(errText(creditOut)), errText(creditOut));

// ------------------------------------------------------------------ L9 ---
// An empty hall of fame must SAY it is empty; silence is not an empty state.
const silentHall = fixture('## Round 99\n\n' + HEADER + GOOD_ROW, '## Credits\n\n');
const silentHallOut = lint(silentHall);
ok('L9 a hall of fame with no credits and no explicit sentence is refused',
    silentHallOut.ok === false && /No external credit is published yet/.test(errText(silentHallOut)), errText(silentHallOut));

try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (e) { /* best effort */ }

console.log('\n--- RESULTS ---');
console.log('  Passed:  ' + pass);
console.log('  Failed:  ' + fail);
process.exit(fail > 0 ? 1 : 0);
