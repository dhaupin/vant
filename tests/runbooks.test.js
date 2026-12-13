#!/usr/bin/env node
/**
 * Disaster runbook pins (vant#657).
 *
 * THE GAP, measured on the tree before this change: the three disasters an
 * operator actually meets - a corrupted brain, a lost key, a split mesh - had
 * no procedure. `docs/operations/steward-runbook.md` covered standing a group
 * up; nothing covered the moment where the wrong restore is worse than the
 * outage.
 *
 * THE PINS. R1-R12 grade the three documents this change adds:
 *
 *   R1  each runbook exists at its permalink
 *   R2  each has every required section, including `## Do not`
 *   R3  `## Do not` carries at least three bullets (a single rule is not a guard)
 *   R4  every `vant <verb>` in a bash block names a REAL top-level verb
 *   R5  every `vant <verb> <sub>` names a sub-verb that verb's own help prints
 *   R6  every `node scripts/<x>.js` in a bash block names a file that exists
 *   R7  the operations index links all three runbooks, by permalink and title
 *   R8  each runbook names the two siblings and its issue
 *
 * R9-R12 are the measurement, not a shape check: the read-only commands the
 * runbooks tell an operator to run first are spawned against a scratch brain
 * and must exit 0 (a usage error, rc 2, means the prose taught a command the
 * CLI does not accept).
 *
 * DISCRIMINATION. R4/R5 have a self-test (R11) that feeds a fabricated
 * `vant frobnicate` line to the SAME grader and asserts it is refused, so the
 * check cannot pass by grading nothing. Pre-fix, R1 alone fails because the
 * three files do not exist; the sub-verb pins fail for any runbook that names a
 * command the CLI does not have.
 *
 * Run: node tests/runbooks.test.js
 */

'use strict';

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const BIN = path.join(ROOT, 'bin', 'vant.js');
const DOCS = path.join(ROOT, 'docs', 'operations');

const BOOKS = [
    {
        file: 'runbook-brain-corruption.md',
        title: 'Runbook: Corrupted Brain',
        permalink: '/vant/operations/runbook-brain-corruption',
        siblings: ['runbook-key-loss', 'runbook-mesh-split'],
        issue: 'vant#657'
    },
    {
        file: 'runbook-key-loss.md',
        title: 'Runbook: Lost Key',
        permalink: '/vant/operations/runbook-key-loss',
        siblings: ['runbook-brain-corruption', 'runbook-mesh-split'],
        issue: 'vant#657'
    },
    {
        file: 'runbook-mesh-split.md',
        title: 'Runbook: Mesh Split',
        permalink: '/vant/operations/runbook-mesh-split',
        siblings: ['runbook-brain-corruption', 'runbook-key-loss'],
        issue: 'vant#657'
    }
];

const SECTIONS = ['## When this applies', '## Do this, in order', '## Verify', '## Do not', '## Tabletop exercise', '## Related'];

let pass = 0, fail = 0;
function ok(name, cond, extra) {
    if (cond) { pass++; console.log('  \u2713 ' + name); }
    else { fail++; console.log('  \u2717 ' + name + (extra ? ' :: ' + String(extra).slice(0, 500) : '')); }
}

const read = (f) => fs.readFileSync(path.join(DOCS, f), 'utf8');

/** Every fenced bash block, as an array of command lines. */
function bashLines(src) {
    const out = [];
    const re = /```bash\n([\s\S]*?)```/g;
    let m;
    while ((m = re.exec(src))) {
        for (const raw of m[1].split('\n')) {
            const line = raw.trim();
            if (!line || line.startsWith('#')) continue;
            out.push(line);
        }
    }
    return out;
}

/** The words a `vant ...` command names, flags excluded. */
function vantWords(line) {
    if (!/^vant\s/.test(line)) return null;
    return line.split(/\s+/).slice(1).filter((w) => !w.startsWith('-') && !/^["'<]/.test(w));
}

/** The top-level verbs the CLI help lists: `vant <verb>` rows plus the routed list. */
function helpVerbs(helpText) {
    const verbs = new Set();
    const re = /(?:^|\s)vant\s+([a-z][a-z0-9-]*)\b/g;
    let m;
    while ((m = re.exec(helpText))) verbs.add(m[1]);
    const routed = helpText.match(/Also routed[^:]*:\s*([\s\S]*?)(?:\n\n|$)/);
    if (routed) for (const w of routed[1].split(/\s+/)) if (/^[a-z][a-z0-9-]*$/.test(w)) verbs.add(w);
    return verbs;
}

/**
 * Grade a list of command lines. Pure, so the self-test can feed it a line the
 * CLI does not have. `known` is the verb set; `subOk(verb, sub)` answers
 * whether that verb's help names the sub-verb (a stub for the self-test).
 */
function grade(lines, known, subOk) {
    const badVerbs = [], badSubs = [], badScripts = [];
    for (const line of lines) {
        const m = line.match(/^node\s+scripts\/([A-Za-z0-9._-]+\.js)/);
        if (m) {
            if (!fs.existsSync(path.join(ROOT, 'scripts', m[1]))) badScripts.push(line);
            continue;
        }
        const words = vantWords(line);
        if (!words) continue;
        const verb = words[0];
        if (!verb) continue;
        if (!known.has(verb)) { badVerbs.push(verb + ' (' + line + ')'); continue; }
        const sub = words[1];
        if (sub && !subOk(verb, sub)) badSubs.push(verb + ' ' + sub + ' (' + line + ')');
    }
    return { badVerbs, badSubs, badScripts };
}

const help = spawnSync(process.execPath, [BIN, '--help'], { cwd: ROOT, encoding: 'utf8', timeout: 30000, killSignal: 'SIGKILL' });
const helpText = String(help.stdout || '') + String(help.stderr || '');
const KNOWN = helpVerbs(helpText);

/** Spawn one verb's help once; cache the answer. */
const subCache = new Map();
function subOk(verb, sub) {
    if (!subCache.has(verb)) {
        const r = spawnSync(process.execPath, [BIN, verb, '--help'], {
            cwd: ROOT, encoding: 'utf8', timeout: 30000, killSignal: 'SIGKILL',
            env: Object.assign({}, process.env, { VANT_GATE_QUIET: '1' })
        });
        subCache.set(verb, String(r.stdout || '') + String(r.stderr || ''));
    }
    return new RegExp('(^|[^a-z-])' + sub + '([^a-z-]|$)', 'm').test(subCache.get(verb));
}

console.log('\n\ud83d\udcd5  DISASTER RUNBOOKS (vant#657)\n');

// ------------------------------------------------------------- R1-R8 ---
for (const b of BOOKS) {
    let src = null;
    try { src = read(b.file); } catch (e) { /* named by R1 below */ }
    ok('R1 ' + b.file + ' exists', !!src, 'missing');

    if (!src) continue;
    const missing = SECTIONS.filter((s) => src.indexOf('\n' + s) === -1);
    ok('R2 ' + b.file + ' has every required section', missing.length === 0, missing.join(', '));

    const doNot = src.split('\n## Do not')[1] || '';
    const bullets = (doNot.split('\n## ')[0] || '').split('\n').filter((l) => /^\s*[-*]\s+/.test(l));
    ok('R3 ' + b.file + ': `Do not` carries at least 3 rules', bullets.length >= 3, bullets.length + ' bullet(s)');

    const lines = bashLines(src);
    ok('R4 ' + b.file + ' names a command block', lines.length > 0, '0 command lines');
    const g = grade(lines, KNOWN, subOk);
    ok('R5 ' + b.file + ': every `vant` verb exists', g.badVerbs.length === 0, g.badVerbs.join(', '));
    ok('R6 ' + b.file + ': every `vant` sub-verb is one its help prints', g.badSubs.length === 0, g.badSubs.join(', '));
    ok('R7 ' + b.file + ': every `node scripts/<x>.js` exists', g.badScripts.length === 0, g.badScripts.join(', '));

    const index = read('index.md');
    ok('R8a index links ' + b.title, index.indexOf(b.permalink) !== -1 && index.indexOf(b.title) !== -1);
    const links = b.siblings.every((s) => src.indexOf('/vant/operations/' + s) !== -1);
    ok('R8b ' + b.file + ' links its two siblings', links, b.siblings.join(', '));
    ok('R8c ' + b.file + ' cites ' + b.issue, src.indexOf(b.issue) !== -1);
}

// ------------------------------------------------------------- R9 ---
// The grader must refuse a command the CLI does not have, or R5 proves nothing.
{
    const fakeKnown = new Set(['health', 'lock']);
    const g = grade(['vant frobnicate --now', 'vant health --json'], fakeKnown, () => true);
    ok('R9 self-test: the grader refuses `vant frobnicate`', g.badVerbs.length === 1 && /frobnicate/.test(g.badVerbs[0]),
        JSON.stringify(g));
    const g2 = grade(['vant lock restach'], new Set(['lock']), () => false);
    ok('R9b self-test: an unknown sub-verb is refused', g2.badSubs.length === 1, JSON.stringify(g2));
}

// ------------------------------------------------------------- R10 ---
// The read-only first steps are run on a scratch brain. rc 2 would mean the
// prose taught a usage error; rc 1 is a finding, not a bad command.
{
    const scratch = require('./scratch-brain').scratchBrain('ag-runbook-pin-' + Date.now().toString(36));
    const run = (args) => spawnSync(process.execPath, [BIN, ...args], {
        cwd: ROOT, encoding: 'utf8', timeout: 60000, killSignal: 'SIGKILL',
        env: Object.assign({}, process.env, { VANT_BRAIN: scratch, VANT_GATE_QUIET: '1' })
    });
    const health = run(['health', '--json']);
    ok('R10 `vant health --json` runs on a scratch brain (not a usage error)',
        health.status === 0 && /"ok"/.test(String(health.stdout || '')), 'rc ' + health.status);
    const lock = run(['lock', 'status']);
    ok('R10b `vant lock status` runs on a scratch brain', lock.status === 0 && /lock/i.test(String(lock.stdout || '')), 'rc ' + lock.status);
    const check = run(['validate', '--check']);
    ok('R10c `vant validate --check` runs on a scratch brain (rc 0 or a typed refusal, never rc 2)',
        check.status === 0 || check.status === 1, 'rc ' + check.status);
}

console.log('\n--- RESULTS ---');
console.log('  Passed:  ' + pass);
console.log('  Failed:  ' + fail);
process.exit(fail > 0 ? 1 : 0);
