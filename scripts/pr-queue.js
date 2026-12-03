#!/usr/bin/env node
/**
 * PR queue — what is open against a base, what is ready, and what will collide.
 *
 * Why this exists: on 2026-12-03 two agent sessions worked `axolotl` at the
 * same time. Every merge turned the other session's PR `dirty`, and one PR
 * (#495) re-did work that had already landed (#487) because neither could see
 * the other's queue. GitHub shows a PR's own state; it does not show the
 * ORDER, and it does not show two PRs touching the same files.
 *
 * This prints three things:
 *   1. the queue: state, check rollup, and age per open PR against a base;
 *   2. the ORDER to merge in (clean+green first, oldest first, drafts last);
 *   3. the OVERLAP matrix: which open PRs touch the same files, so a rebase
 *      is expected rather than discovered.
 *
 * Usage:
 *   node scripts/pr-queue.js                  # base = axolotl
 *   node scripts/pr-queue.js --base=staging
 *   node scripts/pr-queue.js --json
 *
 * Exit codes: 0 = something is mergeable now, 1 = nothing is (all red/dirty),
 * 3 = could not reach the API.
 */

'use strict';

const { execFileSync } = require('child_process');

const READY = 'ready';
const NEEDS_REBASE = 'needs-rebase';
const RED = 'red';
const RUNNING = 'running';
const DRAFT = 'draft';

/** Roll the check runs up into a one-word verdict. */
function checkRollup(checks) {
    if (!checks || checks.length === 0) return { state: RUNNING, passed: 0, failed: 0, pending: 0 };
    let passed = 0;
    let failed = 0;
    let pending = 0;
    for (const c of checks) {
        const conclusion = c.conclusion;
        const status = c.status;
        if (status !== 'completed') pending++;
        else if (conclusion === 'success' || conclusion === 'skipped' || conclusion === 'neutral') passed++;
        else failed++;
    }
    if (failed > 0) return { state: RED, passed, failed, pending };
    if (pending > 0) return { state: RUNNING, passed, failed, pending };
    return { state: READY, passed, failed, pending };
}

/**
 * One PR's queue state. `mergeable_state` is GitHub's word ('clean', 'dirty',
 * 'blocked', 'behind', 'unknown'); the check rollup can veto a clean tree.
 */
function classify(pr) {
    if (pr.draft) return DRAFT;
    const roll = checkRollup(pr.checks);
    const mergeable = pr.mergeable_state;
    if (mergeable === 'dirty') return NEEDS_REBASE;
    if (mergeable === 'unknown' || mergeable === null || mergeable === undefined) return RUNNING;
    if (roll.state === RED) return RED;
    if (roll.state === RUNNING) return RUNNING;
    if (mergeable === 'clean') return READY;
    if (mergeable === 'behind') return NEEDS_REBASE;
    return RUNNING; // blocked: a review or a required check is missing
}

const RANK = { [READY]: 0, [RUNNING]: 1, [NEEDS_REBASE]: 2, [RED]: 3, [DRAFT]: 4 };

/** Ready first, then running, then needs-rebase, then red, drafts last; oldest first within a rank. */
function orderQueue(prs) {
    return [...prs].sort((a, b) => {
        const ra = RANK[classify(a)];
        const rb = RANK[classify(b)];
        if (ra !== rb) return ra - rb;
        return String(a.updated_at).localeCompare(String(b.updated_at)) || a.number - b.number;
    });
}

/** Every pair of PRs sharing at least one path, with the shared paths. */
function overlapMap(prs) {
    const pairs = [];
    for (let i = 0; i < prs.length; i++) {
        for (let j = i + 1; j < prs.length; j++) {
            const a = new Set(prs[i].files || []);
            const shared = (prs[j].files || []).filter((f) => a.has(f));
            if (shared.length > 0) pairs.push({ a: prs[i].number, b: prs[j].number, files: shared });
        }
    }
    return pairs;
}

/** The merge plan: what to do, in order, in one line per PR. */
function plan(prs) {
    const ordered = orderQueue(prs);
    return ordered.map((pr) => {
        const state = classify(pr);
        const action = {
            [READY]: 'merge now',
            [RUNNING]: 'wait for checks',
            [NEEDS_REBASE]: 'rebase onto the base, then re-run',
            [RED]: 'fix the failing check first',
            [DRAFT]: 'still a draft',
        }[state];
        return { number: pr.number, state, action };
    });
}

/**
 * `gh` reads GH_TOKEN, not GITHUB_TOKEN. A shell that carries only the latter
 * (every CI runner, most agent sandboxes) makes `gh` answer "please run gh auth
 * login" and the queue reports nothing rather than an empty queue.
 */
function ghEnv(env = process.env) {
    const out = { ...env };
    if (!out.GH_TOKEN && out.GITHUB_TOKEN) out.GH_TOKEN = out.GITHUB_TOKEN;
    return out;
}

function fetchPrs({ base, repo }) {
    const out = execFileSync('gh', [
        'pr', 'list', '--state', 'open', '--base', base, '--repo', repo, '--limit', '50',
        '--json', 'number,title,headRefName,isDraft,mergeable,mergeStateStatus,updatedAt,files,statusCheckRollup',
    ], { encoding: 'utf8', timeout: 120000, env: ghEnv() });
    return JSON.parse(out).map((p) => ({
        number: p.number,
        title: p.title,
        head: p.headRefName,
        draft: p.isDraft,
        mergeable_state: p.mergeStateStatus === 'UNKNOWN' ? null : String(p.mergeStateStatus || '').toLowerCase(),
        updated_at: p.updatedAt,
        files: (p.files || []).map((f) => f.path),
        checks: (p.statusCheckRollup || []).map((c) => ({
            status: c.status === 'COMPLETED' ? 'completed' : (c.state === 'SUCCESS' || c.state === 'FAILURE' ? 'completed' : 'in_progress'),
            conclusion: c.conclusion ? String(c.conclusion).toLowerCase() : (c.state === 'SUCCESS' ? 'success' : c.state === 'FAILURE' ? 'failure' : null),
        })),
    }));
}

function render(prs, { base }) {
    const lines = [];
    const ordered = orderQueue(prs);
    lines.push(`\nPR QUEUE -> ${base} (${prs.length} open)\n`);
    for (const pr of ordered) {
        const state = classify(pr);
        const roll = checkRollup(pr.checks);
        lines.push(`  #${pr.number}  ${state.padEnd(12)} checks ${roll.passed}p/${roll.failed}f/${roll.pending}w  ${pr.head}`);
    }
    const pairs = overlapMap(prs);
    if (pairs.length > 0) {
        lines.push('\nOVERLAP (merging one turns the other dirty — expect the rebase)');
        for (const p of pairs) {
            lines.push(`  #${p.a} <-> #${p.b}: ${p.files.slice(0, 6).join(', ')}${p.files.length > 6 ? ` (+${p.files.length - 6} more)` : ''}`);
        }
    }
    lines.push('\nPLAN');
    for (const step of plan(prs)) lines.push(`  #${step.number}  ${step.state.padEnd(12)} ${step.action}`);
    lines.push('');
    return lines.join('\n');
}

function main(argv) {
    const base = (argv.find((a) => a.startsWith('--base=')) || '--base=axolotl').split('=')[1];
    const repo = (argv.find((a) => a.startsWith('--repo=')) || '--repo=dhaupin/vant').split('=')[1];
    const asJson = argv.includes('--json');
    let prs;
    try {
        prs = fetchPrs({ base, repo });
    } catch (e) {
        console.error('could not read the queue: ' + (e.stderr ? String(e.stderr).trim() : e.message));
        return 3;
    }
    if (asJson) {
        console.log(JSON.stringify({ base, prs: orderQueue(prs).map((pr) => ({ number: pr.number, state: classify(pr), checks: checkRollup(pr.checks) })), overlap: overlapMap(prs), plan: plan(prs) }, null, 2));
    } else {
        console.log(render(prs, { base }));
    }
    return prs.some((pr) => classify(pr) === READY) ? 0 : 1;
}

module.exports = { classify, checkRollup, orderQueue, overlapMap, plan, render, ghEnv, READY, NEEDS_REBASE, RED, RUNNING, DRAFT };

if (require.main === module) {
    process.exit(main(process.argv.slice(2)));
}
