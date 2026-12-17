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
// Every child below passes a timeout (tests/child-bounds.test.js grades it).
const { execFileSync } = require('child_process');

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
// A depth-1 clone cannot prove a SHA dead (L10 pins that verdict), so the
// same fixture answers "unverified" here. Assert the honest verdict for the
// tree under test instead of assuming full history.
const REPO_IS_SHALLOW = (() => {
    try {
        return execFileSync('git', ['rev-parse', '--is-shallow-repository'], { cwd: ROOT, encoding: 'utf8', timeout: 10000 }).trim() === 'true';
    } catch (_e) { return false; }
})();
ok('L4 a fix commit that does not resolve is refused',
    REPO_IS_SHALLOW
        ? (deadShaOut.ok === true && deadShaOut.unverified === 1)
        : (deadShaOut.ok === false && /does not resolve/.test(errText(deadShaOut))),
    REPO_IS_SHALLOW ? 'shallow clone: the verdict is unverified (L10 pins the rule)' : errText(deadShaOut));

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

// ----------------------------------------------------------------- L10 ---
// A depth-1 clone cannot answer "does this commit exist". The gate must
// report that as UNVERIFIED, not invent a dead SHA - and the same log on a
// full clone must still pass, so the branch is not a blanket excuse.
const runGit = (cwd, args) => execFileSync('git', args, { cwd, stdio: 'ignore', timeout: 10000 });
const srcRepo = path.join(tmp, 'shallow-src');
fs.mkdirSync(srcRepo);
runGit(srcRepo, ['init', '-q']);
runGit(srcRepo, ['config', 'user.email', 'test@example.invalid']);
runGit(srcRepo, ['config', 'user.name', 'Test']);
fs.writeFileSync(path.join(srcRepo, 'a.txt'), 'a');
runGit(srcRepo, ['add', 'a.txt']);
runGit(srcRepo, ['commit', '-qm', 'first']);
fs.writeFileSync(path.join(srcRepo, 'b.txt'), 'b');
runGit(srcRepo, ['add', 'b.txt']);
runGit(srcRepo, ['commit', '-qm', 'second']);
const oldSha = execFileSync('git', ['rev-parse', 'HEAD~1'], { cwd: srcRepo, encoding: 'utf8', timeout: 10000 }).trim();
const shallowDir = path.join(tmp, 'shallow-clone');
execFileSync('git', ['clone', '-q', '--depth', '1', 'file://' + srcRepo, shallowDir], { stdio: 'ignore', timeout: 30000 });
fs.mkdirSync(path.join(shallowDir, 'tests'), { recursive: true });
fs.copyFileSync(path.join(ROOT, 'tests', 'tls-policy.test.js'), path.join(shallowDir, 'tests', 'tls-policy.test.js'));
const shallowLog = fixture('## Round 99\n\n' + HEADER + GOOD_ROW.replace('9a0fbadc', oldSha.slice(0, 8)));
const shallowOut = lint({ root: shallowDir, logPath: shallowLog.logPath, hallPath: shallowLog.hallPath });
ok('L10 a shallow clone reports the unresolvable commit as unverified, not dead',
    shallowOut.ok === true && shallowOut.shallow === true && shallowOut.unverified === 1
    && shallowOut.commits === 1,
    JSON.stringify({ ok: shallowOut.ok, shallow: shallowOut.shallow, unverified: shallowOut.unverified, errors: shallowOut.errors.slice(0, 2) }));
fs.mkdirSync(path.join(srcRepo, 'tests'), { recursive: true });
fs.copyFileSync(path.join(ROOT, 'tests', 'tls-policy.test.js'), path.join(srcRepo, 'tests', 'tls-policy.test.js'));
const fullOut = lint({ root: srcRepo, logPath: shallowLog.logPath, hallPath: shallowLog.hallPath });
ok('L11 control: the same log on a full clone is VERIFIED (no blanket unverified pass)',
    fullOut.ok === true && fullOut.shallow === false && fullOut.unverified === 0
    && fullOut.commits === 1,
    JSON.stringify({ ok: fullOut.ok, shallow: fullOut.shallow, unverified: fullOut.unverified, errors: fullOut.errors.slice(0, 2) }));

try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (e) { /* best effort */ }

console.log('\n--- RESULTS ---');
console.log('  Passed:  ' + pass);
console.log('  Failed:  ' + fail);
process.exit(fail > 0 ? 1 : 0);
