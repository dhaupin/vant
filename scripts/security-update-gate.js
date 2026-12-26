#!/usr/bin/env node
/**
 * The security-update fast lane's gate (vant#615).
 *
 * THE GAP: a dependency fix driven by an advisory competes for the same review
 * queue as feature work. Dependabot already opens security updates alone (the
 * `applies-to: security-updates` group), but nothing merged one when the wall
 * was green, so the published fix target was a promise the queue could not
 * keep.
 *
 * THE RULE: an update may MERGE ITSELF only when every one of these holds:
 *   1. the author is Dependabot,
 *   2. the base is `axolotl` (never `main`, never `staging`),
 *   3. a human (or a future tool) said this PR is advisory-driven: it carries
 *      the `security` label, or the caller passed `alert-state: OPEN`. The
 *      script never guesses that from a title - a "Bump foo from 1.0 to 1.0.1"
 *      title is the same text for a CVE fix and a routine patch,
 *   4. the PR is not a draft and has no conflict,
 *   5. the diff touches ONLY a manifest and a lockfile. A "security bump" that
 *      edits `lib/`, a workflow or a test is refused by name: the fast lane is
 *      for bytes nobody wrote.
 * Anything else is INELIGIBLE and waits for a human, which is the old
 * behaviour and the safe one.
 *
 * WHY THE LABEL AND NOT THE DEPENDABOT ALERTS API: `GITHUB_TOKEN` cannot read
 * `/repos/{owner}/{repo}/dependabot/alerts` - that endpoint needs a fine-grained
 * token with `dependabot_alerts: read`, which a workflow does not get. The
 * label is the maintainer's security judgment, and the five rules above are
 * what the automation adds on top of it. The honest limit: a maintainer who
 * puts the label on a hand-written bump still cannot merge a diff outside a
 * manifest and lockfile through this lane.
 *
 * Auto-merge (not a merge): GitHub holds the PR until the required checks pass,
 * so this script can never merge a red tree. Two owner-side settings make it
 * real - "Allow auto-merge" on the repository and a required-check set. With
 * them absent `--apply` reports AUTO-MERGE-UNAVAILABLE and leaves the PR alone;
 * the documented manual step is then one click.
 *
 *   node scripts/security-update-gate.js --pr 123 --alert-state OPEN --dry-run
 *   node scripts/security-update-gate.js --pr 123 --alert-state OPEN --apply
 *   node scripts/security-update-gate.js --json --pr 123 --alert-state OPEN
 *
 * Exit 0: a verdict was reached (ELIGIBLE, INELIGIBLE, AUTO-MERGE-UNAVAILABLE or
 *         PR-GONE - the PR a finished run named no longer exists, so there is
 *         nothing to gate).
 * Exit 1: the PR could not be read. Exit 2: usage. Exit 3: `--require-eligible`
 * and the verdict was not ELIGIBLE (the test harness uses this).
 */

'use strict';

const path = require('path');
const { execFileSync } = require('child_process');

/** A manifest/lockfile pair inside one of the trees Dependabot manages. */
const MANIFEST = /^(package\.json|package-lock\.json|npm-shrinkwrap\.json)$/;
const NESTED_MANIFEST = /^(web\/(home|dashboard|relay)|docs)\/(package\.json|package-lock\.json)$/;
const LOCKFILE = /(^|\/)(package-lock\.json|npm-shrinkwrap\.json)$/;

const DEPENDABOT = new Set(['dependabot[bot]', 'app/dependabot', 'dependabot']);
const BASE = 'axolotl';
const SECURITY_LABEL = 'security';

function argOf(argv, name, fallback) {
    const i = argv.indexOf(name);
    if (i === -1) return fallback;
    const v = argv[i + 1];
    return v === undefined || v.startsWith('--') ? true : v;
}

/**
 * Decide one pull request. Pure: every fact arrives in the object, so the pins
 * can grade the rules without a network.
 *
 * @param {{pr: object, files: Array<string|{filename: string}>, alertState?: string, labels?: Array<string|{name: string}>}} input
 * @returns {{eligible: boolean, code: string, why: string}}
 */
function classify(input) {
    const pr = (input && input.pr) || {};
    const files = ((input && input.files) || []).map((f) => (typeof f === 'string' ? f : f && f.filename)).filter(Boolean);
    const alertState = String((input && input.alertState) || '').toUpperCase();
    const labels = ((input && input.labels) || pr.labels || [])
        .map((l) => (typeof l === 'string' ? l : l && l.name))
        .filter(Boolean)
        .map((l) => String(l).toLowerCase());
    const login = String((pr.user && pr.user.login) || pr.author || '');

    if (!DEPENDABOT.has(login)) return { eligible: false, code: 'NOT-DEPENDABOT', why: 'the author is `' + (login || 'unknown') + '`, not Dependabot' };
    if (pr.draft === true) return { eligible: false, code: 'DRAFT', why: 'the PR is a draft' };
    if (String((pr.base && pr.base.ref) || pr.baseRef || '') !== BASE) {
        return { eligible: false, code: 'WRONG-BASE', why: 'the base is `' + ((pr.base && pr.base.ref) || pr.baseRef || '?') + '`, not `' + BASE + '`' };
    }
    if (pr.mergeable === false || /dirty/.test(String(pr.mergeable_state || ''))) {
        return { eligible: false, code: 'CONFLICT', why: 'the PR cannot merge cleanly' };
    }
    const securityLabelled = labels.indexOf(SECURITY_LABEL) !== -1;
    if (!securityLabelled && alertState !== 'OPEN') {
        return {
            eligible: false,
            code: 'NOT-SECURITY',
            why: 'no `' + SECURITY_LABEL + '` label and no OPEN advisory state' + (alertState ? ' (alert-state `' + alertState + '`)' : '') + ', so this is routine version work and it waits for review'
        };
    }
    if (files.length === 0) return { eligible: false, code: 'NO-DIFF', why: 'the PR reports no changed files' };
    const outside = files.filter((f) => !MANIFEST.test(f) && !NESTED_MANIFEST.test(f));
    if (outside.length > 0) {
        return {
            eligible: false,
            code: 'OUTSIDE-SCOPE',
            why: 'the diff touches ' + outside.slice(0, 3).join(', ') + (outside.length > 3 ? ' (+' + (outside.length - 3) + ')' : '') + ' - a security bump is manifest and lockfile only'
        };
    }
    if (!files.some((f) => LOCKFILE.test(f))) {
        return { eligible: false, code: 'NO-LOCKFILE', why: 'no lockfile changed, so the resolved tree is not pinned by this PR' };
    }
    return {
        eligible: true,
        code: 'ELIGIBLE',
        why: 'Dependabot security update on `' + BASE + '`, manifest and lockfile only, ' + (securityLabelled ? 'labelled `' + SECURITY_LABEL + '`' : 'advisory OPEN')
    };
}

function gh(args, opts) {
    return execFileSync('gh', args, Object.assign({ encoding: 'utf8', timeout: 60000 }, opts || {})).trim();
}

/** Read one PR and its file list through the token the workflow holds. */
function readPr(repo, number) {
    const pr = JSON.parse(gh(['api', 'repos/' + repo + '/pulls/' + number]));
    const files = JSON.parse(gh(['api', 'repos/' + repo + '/pulls/' + number + '/files?per_page=100']));
    return { pr, files };
}

function applyAutoMerge(repo, number) {
    try {
        gh(['pr', 'merge', String(number), '--repo', repo, '--auto', '--squash']);
        return { applied: true, why: 'auto-merge enabled; GitHub merges it when the required checks pass' };
    } catch (e) {
        const text = String((e && (e.stderr || e.message)) || e);
        return {
            applied: false,
            why: 'auto-merge is not available in this repository (' + text.split('\n')[0].trim() + ') - an owner enables "Allow auto-merge" and a required-check set; until then a maintainer merges by hand'
        };
    }
}

function main() {
    const argv = process.argv.slice(2);
    const json = argv.includes('--json');
    const dryRun = argv.includes('--dry-run');
    const apply = argv.includes('--apply');
    const strict = argv.includes('--require-eligible');
    const number = argOf(argv, '--pr', null);
    const repo = argOf(argv, '--repo', process.env.GITHUB_REPOSITORY || '');
    const alertState = argOf(argv, '--alert-state', '');

    if (!number || number === true || !repo) {
        console.error('security-update-gate: need --pr <number> and --repo <owner/name> (or GITHUB_REPOSITORY)');
        process.exit(2);
    }

    let data;
    try {
        data = readPr(repo, number);
    } catch (e) {
        const text = String((e && (e.stderr || e.message)) || e);
        // (round 356, T1080-VANT-36QRM) A PR that VANISHED is not an error.
        // Dependabot closes and recreates its security PRs, and the lane reads
        // the PR number from a finished CI run - so a `workflow_run` can arrive
        // for a number that no longer exists. Measured on main at 080d089: the
        // lane went RED twice on `readPr` (404) with "Process completed with
        // exit code 1", which puts a red check on the release commit for a PR
        // that is already gone. Nothing to gate is a verdict (exit 0), the same
        // way "AUTO-MERGE-UNAVAILABLE" is.
        if (/404|410|Not Found|no pull requests found/i.test(text)) {
            const gone = { repo, pr: Number(number), verdict: 'PR-GONE', why: 'the PR no longer exists, so there is nothing to gate', eligible: false, applied: false, note: 'nothing to do' };
            if (json) console.log(JSON.stringify(gone, null, 2));
            else console.log('security-update-gate: ' + repo + '#' + gone.pr + ' - ' + gone.verdict + '\n  ' + gone.why);
            process.exit(0);
        }
        console.error('security-update-gate: cannot read PR ' + repo + '#' + number + ': ' + text.split('\n')[0]);
        process.exit(1);
    }

    const verdict = classify({ pr: data.pr, files: data.files, alertState });
    let action = null;
    if (verdict.eligible && apply && !dryRun) action = applyAutoMerge(repo, number);

    const out = {
        repo,
        pr: Number(number),
        title: data.pr.title,
        verdict: verdict.code,
        why: verdict.why,
        eligible: verdict.eligible,
        applied: action ? action.applied : false,
        note: action ? action.why : (verdict.eligible ? 'dry run: auto-merge not enabled' : 'a maintainer decides this one')
    };

    if (json) {
        console.log(JSON.stringify(out, null, 2));
    } else {
        console.log('security-update-gate: ' + repo + '#' + out.pr + ' - ' + out.verdict);
        console.log('  ' + out.why);
        console.log('  ' + out.note);
    }

    if (strict && !verdict.eligible) process.exit(3);
    process.exit(0);
}

if (require.main === module) main();

module.exports = { classify, readPr, applyAutoMerge, MANIFEST, NESTED_MANIFEST, LOCKFILE, BASE, SECURITY_LABEL };
