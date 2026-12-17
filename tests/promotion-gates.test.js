#!/usr/bin/env node
/**
 * Every per-change gate must know what a promotion is (round 186).
 *
 * The axolotl -> staging promotion (302 commits behind staging) failed THREE
 * separate gates before it could land, each for the same reason: the gate asked
 * its question of the PR's own base, and `staging` predates the code under test.
 *
 *   ROW GATE      `git diff origin/staging...HEAD` listed every module in the
 *                 tree -> ~40 UNCLASSIFIED findings for modules that landed,
 *                 reviewed, months ago.
 *   CADENCE       `git log staging..HEAD` re-graded 302 merged subjects -> 70
 *                 PREFIX findings, with no remedy short of rewriting history.
 *   CRASHTEST-BASE the base exam materialised the merge base's packs and
 *                 expectations, which predate the code they grade.
 *
 * Each now grades a promotion against the reviewed tip (`origin/axolotl`),
 * guarded by an ancestry check so a hotfix promotion keeps the conservative
 * full range. This pin holds the CLASS: any step that grades against the PR base
 * must carry the promotion branch, or say in an allowlist why it is
 * informational. A fourth gate added next month fails here first.
 *
 * Run: node tests/promotion-gates.test.js
 */

'use strict';

const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const WORKFLOWS = path.join(ROOT, '.github', 'workflows');
const results = { passed: 0, failed: 0 };

function test(name, fn) {
    try {
        const r = fn();
        if (r === true || (r && r.success)) { results.passed++; console.log(`  \u2713 ${name}`); }
        else { results.failed++; console.log(`  \u2717 ${name}: ${(r && r.error) || 'assertion failed'}`); }
    } catch (e) { results.failed++; console.log(`  \u2717 ${name}: ${e.message}`); }
}

// Steps that READ the PR base but grade nothing (a job-summary diff).
const INFORMATIONAL = [
    'Pack changes in this PR (job summary)'
];

// The graders: a step that answers a verdict about the change.
const GRADERS = ['git diff', 'merge-base', 'git log', 'cadence.js', 'adversarial-row-gate.js'];

function workflowFiles() {
    return fs.readdirSync(WORKFLOWS).filter((f) => f.endsWith('.yml') || f.endsWith('.yaml'))
        .map((f) => ({ name: f, text: fs.readFileSync(path.join(WORKFLOWS, f), 'utf8') }));
}

function steps(text) {
    const parts = text.split(/\n      - (?:name|uses): /);
    return parts.slice(1).map((body) => ({ name: body.split('\n')[0].trim(), body }));
}

function gradingSteps() {
    const out = [];
    for (const wf of workflowFiles()) {
        for (const st of steps(wf.text)) {
            if (!/BASE_REF/.test(st.body)) continue;
            if (!GRADERS.some((g) => st.body.includes(g))) continue;
            out.push({ workflow: wf.name, ...st });
        }
    }
    return out;
}

console.log('\n\ud83d\udea6  PROMOTION-AWARE GATES (round 186)\n');

test('the class scan finds the gates it is meant to police', () => {
    const found = gradingSteps();
    if (found.length < 3) {
        return { success: false, error: 'the scan found ' + found.length + ' grading step(s); the scan itself is broken' };
    }
    return { success: true };
});

test('every step that grades against the PR base knows about a promotion', () => {
    const missing = [];
    for (const st of gradingSteps()) {
        if (INFORMATIONAL.includes(st.name)) continue;
        const promotionAware = /"staging"/.test(st.body) && /"main"/.test(st.body) && /axolotl/.test(st.body);
        if (!promotionAware) missing.push(st.workflow + ' :: ' + st.name);
    }
    if (missing.length) {
        return {
            success: false,
            error: 'a gate grades against the PR base with no promotion branch (a promotion would fail it): ' + missing.join(' | ')
        };
    }
    return { success: true };
});

test('each promotion branch is guarded by an ancestry check (no blind skip)', () => {
    // The guard may live in the step (a shell branch) or in the script the step
    // runs - what it may NOT do is select the tip without proving it is in the
    // range, which would turn the gate into a blind skip.
    const guardedIn = (st) => {
        if (/--is-ancestor/.test(st.body)) return true;
        const scripts = (st.body.match(/scripts\/[\w.-]+\.js/g) || []);
        return scripts.some((rel) => {
            const p = path.join(ROOT, rel);
            return fs.existsSync(p) && /--is-ancestor/.test(fs.readFileSync(p, 'utf8'));
        });
    };
    const unguarded = [];
    for (const st of gradingSteps()) {
        if (INFORMATIONAL.includes(st.name)) continue;
        if (!guardedIn(st)) unguarded.push(st.workflow + ' :: ' + st.name);
    }
    if (unguarded.length) {
        return { success: false, error: 'a promotion branch selects the tip without proving it is in the range: ' + unguarded.join(' | ') };
    }
    return { success: true };
});

test('the informational allowlist stays honest (each entry still exists)', () => {
    const names = new Set(gradingSteps().map((s) => s.name));
    const stale = INFORMATIONAL.filter((n) => !names.has(n));
    if (stale.length) return { success: false, error: 'stale allowlist entr(y/ies): ' + stale.join(', ') };
    return { success: true };
});

console.log('\n  === promotion-aware gates: ' + results.passed + ' passed, ' + results.failed + ' failed ===');
process.exit(results.failed ? 1 : 0);
