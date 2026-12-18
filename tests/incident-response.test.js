#!/usr/bin/env node
/**
 * Incident response runbook (vant#613)
 *
 * THE GAP, measured on this tree: `docs/operations/` carried three disaster
 * runbooks (one damage each) and a steward cookbook (one install), and nothing
 * general. There was no severity ladder outside SECURITY.md's response targets,
 * no phase order, no evidence-preservation rule, and no record the review feeds.
 * The most expensive mistake a runbook prevents - repairing the damage before
 * copying it - was written down nowhere.
 *
 * THE RULE: the page names the four severities with the SAME fix targets
 * SECURITY.md publishes, walks the five phases in order, and puts the copy
 * before every change in the contain phase. The record it ends with carries a
 * nonconformity row that links the advisories page, and the tabletop page is a
 * dated paper exercise that says so.
 *
 * DISCRIMINATION: I11 is the pre-fix shape - it reads the exact nonconformity
 * link out of the review table and fails when the row points elsewhere
 * (measured: pointing it at `/vant/security/known-gaps` fails I11 alone).
 * I9 is the cross-file pin: raising the runbook's Critical target to 45 days
 * and nothing else fails I9 alone. I3/I4 grade sentences that existed nowhere
 * on this tree before the change.
 *
 * Run: node tests/incident-response.test.js
 */

'use strict';

const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const RUNBOOK = 'docs/operations/incident-response.md';
const TABLETOP = 'labs/archives/docs/tabletop-2026-12.md';
const INDEX = 'docs/operations/index.md';
const POLICY = '.github/SECURITY.md';

let pass = 0, fail = 0;
function ok(name, cond, extra) {
    if (cond) { pass++; console.log('  \u2713 ' + name); }
    else { fail++; console.log('  \u2717 ' + name + (extra ? ' :: ' + String(extra).slice(0, 400) : '')); }
}
function read(rel) {
    try { return fs.readFileSync(path.join(ROOT, rel), 'utf8'); } catch (e) { return null; }
}
function frontmatter(text) {
    const m = String(text || '').match(/^---\n([\s\S]*?)\n---/);
    if (!m) return null;
    const out = {};
    for (const line of m[1].split('\n')) {
        const kv = line.match(/^([a-z_]+):\s*(.*\S)\s*$/);
        if (kv) out[kv[1]] = kv[2].replace(/^["']|["']$/g, '');
    }
    return out;
}
/** The last cell of the first table row that starts with `| <name>`. */
function ladderTarget(text, name) {
    const line = String(text || '').split('\n')
        .find((l) => new RegExp('^\\|\\s*' + name + '\\b', 'i').test(l));
    if (!line) return null;
    const cells = line.split('|').map((s) => s.trim()).filter(Boolean);
    return cells[cells.length - 1].toLowerCase();
}

console.log('\n\ud83e\udde8  INCIDENT RESPONSE RUNBOOK (#613)\n');

const runbook = read(RUNBOOK);
const tabletop = read(TABLETOP);
const index = read(INDEX);
const policy = read(POLICY);

// ------------------------------------------------------------- I1 shape ---
{
    const fm = frontmatter(runbook);
    ok('I1 the runbook exists with the five frontmatter fields', !!fm
        && !!fm.version && fm.permalink === '/operations/incident-response'
        && fm.layout === 'default' && !!fm.title && fm.nav_order === '86', JSON.stringify(fm));
    ok('I2 the operations index lists the runbook',
        /\]\(\/vant\/operations\/incident-response\)/.test(String(index)),
        'the index has no row that links it');
}

// ------------------------------------------------------- I3 the phases ---
{
    const body = String(runbook || '');
    const phases = ['### 1. Detect', '### 2. Contain', '### 3. Eradicate', '### 4. Recover', '### 5. Review'];
    const at = phases.map((p) => body.indexOf(p));
    ok('I3 the five phases appear once each, in order',
        at.every((i) => i >= 0) && at.every((i, n) => n === 0 || i > at[n - 1]),
        'indexes: ' + at.join(','));
    ok('I4 detect names BOTH verdict commands (health alone reported ok while the chain was cut)',
        /vant health --json/.test(body) && /vant validate --check/.test(body),
        'a reader who runs only health misses a chain cut');
}

// --------------------------------------------- I5 evidence before repair ---
{
    const body = String(runbook || '');
    const contain = body.slice(body.indexOf('### 3. Eradicate') === -1 ? 0 : body.indexOf('### 2. Contain'), body.indexOf('### 3. Eradicate'));
    ok('I5 the contain phase copies the ledger, the anchor and the tamper journal',
        /\.audit\.json/.test(contain) && /\.audit-head\.json/.test(contain) && /\.audit-tamper\.json/.test(contain),
        'the three files that make the trail verifiable are not all named');
    ok('I6 the copy comes before the first change in the contain phase',
        contain.indexOf('cp -a') >= 0 && contain.indexOf('cp -a') < contain.indexOf('vant guest revoke'),
        'a change is proposed before the evidence is copied');
    ok('I7 the page states rotate-before-scrub in the leak order',
        /rotate the credential first/i.test(body) || /rotat[^.]*before[^.]*scrub/i.test(body),
        'the leak order is missing or reversed');
}

// ------------------------------------------------------- I8/9 the ladder ---
{
    const body = String(runbook || '');
    const levels = ['Critical', 'High', 'Medium', 'Low'];
    const missing = levels.filter((l) => ladderTarget(body, l) === null);
    ok('I8 the ladder carries all four severities', missing.length === 0, 'missing: ' + missing.join(','));
    const drifted = levels.filter((l) => {
        const mine = ladderTarget(body, l);
        const theirs = ladderTarget(policy, l);
        return mine === null || theirs === null || mine !== theirs;
    });
    ok('I9 every fix target matches the one SECURITY.md publishes',
        drifted.length === 0,
        'drifted: ' + drifted.map((l) => l + ': runbook=' + ladderTarget(body, l) + ' policy=' + ladderTarget(policy, l)).join(' | '));
    ok('I10 the ladder says to choose the higher level when two rows fit',
        /choose the higher/i.test(body), 'the tie-break is missing');
}

// --------------------------------------- I11 the nonconformity link (pin) ---
{
    const body = String(runbook || '');
    const row = body.split('\n').find((l) => /^\|\s*Nonconformity\s*\|/i.test(l));
    ok('I11 the review record has a nonconformity row that links the advisories page',
        !!row && /nonconformity/i.test(row) && /\/vant\/security\/advisories/.test(row),
        row ? 'row does not link the advisories page: ' + row.slice(0, 160) : 'no Nonconformity row in the review table');
    ok('I12 the review record links the ISO 8.7 / 10.2 evidence shape',
        /8\.7/.test(body) && /10\.2/.test(body), 'the clause mapping is missing');
}

// ------------------------------------------------------- I13 the Do not ---
{
    const body = String(runbook || '');
    const start = body.indexOf('## Do not');
    const section = start === -1 ? '' : body.slice(start, body.indexOf('\n## ', start + 5));
    const bullets = section.split('\n').filter((l) => /^- /.test(l));
    ok('I13 the Do not section names at least six moves', bullets.length >= 6,
        'found ' + bullets.length);
    ok('I14 Do not forbids acknowledging the tamper alarm before the ledger is safe',
        /acknowledgeTamper/.test(section), 'the alarm-clearing move is not named');
}

// -------------------------------------------------- I16 the policy links ---
{
    ok('I15 SECURITY.md links the runbook', /docs\/operations\/incident-response\.md/.test(String(policy || '')),
        'the policy does not point at it');
    ok('I16 SECURITY.md names the copy-before-repair rule', /copy the evidence before you repair/i.test(String(policy || '')),
        'the policy states the rule it relies on the runbook for');
}

// ---------------------------------------------------- I18 the tabletop ---
{
    const fm = frontmatter(tabletop);
    const body = String(tabletop || '');
    ok('I17 the tabletop page has its frontmatter and a dated permalink',
        !!fm && fm.permalink === '/security/tabletop-2026-12' && fm.nav_order === '132', JSON.stringify(fm));
    ok('I18 the tabletop is dated and says it is a paper exercise',
        /2026-12-13/.test(body) && /paper exercise/i.test(body),
        'a record without a date or a format is a story');
    ok('I19 the tabletop names its scenario, its findings and its follow-ups',
        /clean cut/i.test(body) && /## Findings/.test(body) && /## Follow-ups/.test(body),
        'one of the three is missing');
    ok('I20 the tabletop states the one gap it did not close',
        /does not claim a quarterly scheduler exists/i.test(body), 'the open follow-up is not named');
    ok('I21 the tabletop links the runbook it tested', /\/vant\/operations\/incident-response/.test(body),
        'a record that does not name the runbook cannot be audited against it');
}

console.log('\n--- RESULTS ---');
console.log('  Passed:  ' + pass);
console.log('  Failed:  ' + fail);
process.exit(fail > 0 ? 1 : 0);
