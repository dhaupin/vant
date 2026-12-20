#!/usr/bin/env node
/**
 * Cadence gate (vant#553) - `node scripts/cadence.js`
 *
 * THE GAP. The branch flow lives in AGENTS.md as prose: `axolotl` is the only
 * lane into `main`, work PRs target `axolotl`, every commit says which round it
 * belongs to, and a code change carries a CHANGELOG entry and (for a behaviour
 * change) a note in AGENTS.md. Prose is enforced by whoever remembers it. The
 * PR that prompted this issue failed on a stale base, then conflicts, then a CI
 * run that never touched the new head - three drift modes, none of them seen by
 * a gate.
 *
 * THE RULES, and only the rules a machine can decide:
 *
 *   BASE       `axolotl` takes work PRs. `staging` takes a promotion only (head
 *              `main`, or the `promotion` label). `main` is not a PR base:
 *              promotion is a fast-forward push from `staging` after the full
 *              wall, and a PR into `main` skips the integration lane.
 *   PREFIX     every non-merge commit subject starts with `agent-<name>:`,
 *              `fix:`, `chore:`, `deps:`, `docs:`, `test:`, `release:` or
 *              `promotion:`. A `wip`, `fixup!` or `squash!` subject refuses.
 *   CHANGELOG  a PR that touches `lib/`, `bin/` or `scripts/` also touches
 *              `CHANGELOG.md`. The `no-changelog` label skips this half.
 *   MEMORY     a PR that touches `lib/` or `bin/` also touches `AGENTS.md`.
 *              The `no-memory` label skips this half.
 *
 * WHAT IT DOES NOT MEASURE, stated rather than implied: "one logical round per
 * PR" is a review judgement. The gate grades the prefix and the markers; it
 * cannot see that a PR does three unrelated things. A behaviour change that no
 * file name reveals still needs the AGENTS.md edit by hand.
 *
 * A label skips ONE half and nothing else. No label skips BASE, and an unknown
 * label skips nothing: a typo is not an override.
 *
 * Usage:
 *   node scripts/cadence.js --base=axolotl --head=agent-me/thing --git-base=origin/axolotl
 *   node scripts/cadence.js --base=axolotl --head=agent-me/thing \
 *       --files=lib/a.js,bin/b.js --commits='agent-me: one|agent-me: two'
 *   node scripts/cadence.js --json
 *
 * Exit codes: 0 pass, 1 findings, 2 cannot measure (no base to diff against).
 */

'use strict';

const fs = require('fs');
const { execFileSync } = require('child_process');

const GIT_TIMEOUT_MS = 15000;

/** A commit subject names its round: an agent lane or a kind. */
const PREFIX = /^(agent-[a-z0-9][a-z0-9._-]*|fix|chore|deps|docs|test|release|promotion|revert)(\([^)]*\))?:/i;
const WIP = /^(wip|fixup!|squash!)\b/i;
const MERGE = /^Merge /;
const THROWAWAY = /\bwip\b\.?$/i;

/** A directory that changes shipped code, and so needs a changelog line. */
const CODE_DIRS = ['lib/', 'bin/', 'scripts/'];
/** A directory that changes behaviour, and so needs the memory edit. */
const BEHAVIOUR_DIRS = ['lib/', 'bin/'];

const SKIP_LABELS = {
    'no-changelog': 'CHANGELOG',
    'no-memory': 'MEMORY'
};

/**
 * Grade one pull request.
 * Answers findings, never throws: missing input is a finding about that input.
 * @param {object} input
 * @param {string} [input.eventName] `pull_request` or a push-style event
 * @param {string} [input.baseRef]
 * @param {string} [input.headRef]
 * @param {string[]} [input.files]
 * @param {string[]} [input.subjects] commit subjects, newest first
 * @param {string[]} [input.labels]
 * @returns {{rule: string, message: string}[]} findings, empty when the PR passes
 */
function cadenceFindings(input) {
    const {
        eventName = 'pull_request',
        baseRef = '',
        headRef = '',
        files = [],
        subjects = [],
        labels = [],
        promotionTip = false
    } = input || {};

    const findings = [];
    // A push has no base to diff against, so the PR rules do not apply. The CI
    // step is PR-gated as well; this keeps the function total for either caller.
    if (eventName !== 'pull_request') return findings;

    const labelSet = new Set(labels.map((l) => String(l || '').toLowerCase()));
    const fileList = files.map(String);
    const has = (p) => fileList.includes(p);

    // ---------------------------------------------------------------- BASE ---
    const base = String(baseRef || '').trim();
    const head = String(headRef || '').trim();
    if (!base) {
        findings.push({
            rule: 'BASE',
            message: 'no base ref: a pull request must name the branch it targets (axolotl for work, staging for a promotion)'
        });
    } else if (base === 'main') {
        findings.push({
            rule: 'BASE',
            message: '`main` is not a PR base: promotion is a fast-forward push from `staging` after the full wall (`git push origin staging:main`), and a PR into main skips the integration lane. Target `axolotl` for work or `staging` for a promotion.'
        });
    } else if (base !== 'axolotl' && base !== 'staging') {
        findings.push({
            rule: 'BASE',
            message: 'base `' + base + '` is not in the branch flow: work targets `axolotl`, `staging` takes a promotion, and `main` is a push from `staging`'
        });
    } else if (base === 'staging' && head !== 'main' && !labelSet.has('promotion')) {
        findings.push({
            rule: 'BASE',
            message: '`staging` takes a promotion only (head `main`, or the `promotion` label); a work PR targets `axolotl` so the dev lane and the integration lane never move at once'
        });
    }

    // -------------------------------------------------------------- PREFIX ---
    // A bot writes its own subjects, and it also merges the base into its
    // branch, so the range can carry base commits the PR did not author. The
    // human controls the bump, not the message; grade the other halves.
    const botBranch = /^dependabot\//i.test(head);
    // A promotion whose subject range is empty introduced nothing beyond the
    // reviewed tip: that is the correct state, not an empty PR.
    if (!subjects.length && !botBranch && !promotionTip) {
        findings.push({
            rule: 'PREFIX',
            message: 'the PR carries no commits to grade: an empty range usually means the head is already merged or the base fetch is stale (`git fetch origin <base>`)'
        });
    }
    for (const raw of botBranch ? [] : subjects) {
        const subject = String(raw || '').trim();
        if (!subject) {
            findings.push({ rule: 'PREFIX', message: 'an empty commit subject cannot say which round it belongs to' });
            continue;
        }
        if (MERGE.test(subject)) continue;
        if (WIP.test(subject) || THROWAWAY.test(subject)) {
            findings.push({
                rule: 'PREFIX',
                message: '`' + clip(subject) + '` is a work-in-progress mark; squash it into the round it belongs to before the PR'
            });
            continue;
        }
        if (!PREFIX.test(subject)) {
            findings.push({
                rule: 'PREFIX',
                message: '`' + clip(subject) + '` carries no round prefix; name the lane (`agent-axolotl: ...`) or the kind (`fix:`, `chore:`, `deps:`, `docs:`, `test:`, `release:`, `promotion:`)'
            });
        }
    }

    // ----------------------------------------------------------- CHANGELOG ---
    const codeFiles = fileList.filter((f) => CODE_DIRS.some((d) => f.startsWith(d)));
    if (codeFiles.length && !has('CHANGELOG.md') && !labelSet.has('no-changelog')) {
        findings.push({
            rule: 'CHANGELOG',
            message: codeFiles.length + ' code file(s) changed (' + clip(codeFiles.join(', '), 120) + ') with no `CHANGELOG.md` entry. Add one bullet under the CURRENT version heading - `lint:changelog` drops a `###` block placed above the `##` heading. The `no-changelog` label skips this half.'
        });
    }

    // -------------------------------------------------------------- MEMORY ---
    const behaviour = fileList.filter((f) => BEHAVIOUR_DIRS.some((d) => f.startsWith(d)));
    if (behaviour.length && !has('AGENTS.md') && !labelSet.has('no-memory')) {
        findings.push({
            rule: 'MEMORY',
            message: behaviour.length + ' behaviour file(s) changed (' + clip(behaviour.join(', '), 120) + ') with no `AGENTS.md` entry. Write what this round learned, or say why it taught nothing with the `no-memory` label.'
        });
    }

    return findings;
}

/** The label skips this run answers, so the CLI can say it out loud. */
function skippedHalves(labels) {
    const out = [];
    for (const [label, rule] of Object.entries(SKIP_LABELS)) {
        if (labels.map((l) => String(l || '').toLowerCase()).includes(label)) out.push(rule);
    }
    return out;
}

function clip(s, max = 90) {
    const value = String(s).replace(/\s+/g, ' ').trim();
    return value.length > max ? value.slice(0, max - 1) + '\u2026' : value;
}

function splitList(value, sep) {
    if (value === null || value === undefined) return [];
    return String(value).split(sep).map((v) => v.trim()).filter(Boolean);
}

function git(args, cwd) {
    return execFileSync('git', args, {
        cwd,
        encoding: 'utf8',
        // A bound, because a child with no deadline is a hang with no name.
        timeout: GIT_TIMEOUT_MS,
        stdio: ['ignore', 'pipe', 'pipe']
    });
}

function parseArgs(argv) {
    const out = {
        json: false,
        event: null,
        base: null,
        head: null,
        files: null,
        commits: null,
        labels: null,
        gitBase: null,
        prefixBase: null
    };
    for (const arg of argv) {
        if (arg === '--json') { out.json = true; continue; }
        const m = /^--([a-z-]+)=(.*)$/.exec(arg);
        if (!m) continue;
        const key = m[1];
        const value = m[2];
        if (key === 'base') out.base = value;
        else if (key === 'head') out.head = value;
        else if (key === 'files') out.files = value;
        else if (key === 'commits') out.commits = value;
        else if (key === 'labels') out.labels = value;
        else if (key === 'git-base') out.gitBase = value;
        else if (key === 'prefix-base') out.prefixBase = value;
        else if (key === 'event') out.event = value;
    }
    return out;
}

/**
 * Read the change set. An explicit --files/--commits pair is graded as given (a
 * fixture, a test, a replay); otherwise git answers against --git-base.
 */
function measure(opts, cwd) {
    if (opts.files !== null || opts.commits !== null) {
        if (opts.files === null || opts.commits === null) {
            throw new Error('--files and --commits go together: one without the other is half a change set');
        }
        return {
            files: splitList(opts.files, ','),
            subjects: splitList(opts.commits, '|'),
            source: 'arguments'
        };
    }
    const base = opts.gitBase || 'FETCH_HEAD';
    try {
        git(['rev-parse', '--verify', '--quiet', base + '^{commit}'], cwd);
    } catch (e) {
        throw new Error('base `' + base + '` does not resolve in this checkout: fetch it first (`git fetch origin <base>`) or pass --git-base');
    }
    // A shallow base cuts history at the base commit, so every commit older
    // than the base looks like it is only on the head: one shallow fetch in
    // the job produced 1646 "no round prefix" findings against a clean PR.
    if (git(['rev-parse', '--is-shallow-repository'], cwd).trim() === 'true') {
        throw new Error('this checkout is shallow, so `' + base + '..HEAD` cannot be trusted: fetch the base without `--depth` into a named ref (`git fetch origin +refs/heads/<base>:refs/remotes/origin/<base>`)');
    }
    return {
        files: git(['diff', '--name-only', base + '...HEAD'], cwd).split('\n').map((s) => s.trim()).filter(Boolean),
        subjects: git(['log', '--no-merges', '--format=%s', base + '..HEAD'], cwd).split('\n').map((s) => s.trim()).filter(Boolean),
        source: 'git ' + base + '...HEAD'
    };
}

/** Labels from --labels, else the pull_request payload Actions writes. */
function readLabels(opts) {
    if (opts.labels !== null) return splitList(opts.labels, ',');
    const eventPath = process.env.GITHUB_EVENT_PATH;
    if (!eventPath) return [];
    try {
        const payload = JSON.parse(fs.readFileSync(eventPath, 'utf8'));
        const labels = (payload && payload.pull_request && payload.pull_request.labels) || [];
        return labels.map((l) => (typeof l === 'string' ? l : l && l.name)).filter(Boolean);
    } catch (e) {
        return [];
    }
}

function main() {
    const opts = parseArgs(process.argv.slice(2));
    const eventName = opts.event || process.env.GITHUB_EVENT_NAME || 'pull_request';

    if (eventName !== 'pull_request') {
        console.log('CADENCE: SKIP (event `' + eventName + '` has no base; the PR rules run on pull requests only)');
        return 0;
    }

    const baseRef = opts.base !== null ? opts.base : (process.env.GITHUB_BASE_REF || '');
    const headRef = opts.head !== null ? opts.head : (process.env.GITHUB_HEAD_REF || '');
    const labels = readLabels(opts);

    let measured;
    let promotionTip = false;
    try {
        measured = measure(opts, process.cwd());
    } catch (e) {
        console.error('CADENCE: CANNOT MEASURE - ' + e.message);
        return 2;
    }

    // A PROMOTION is a merge of already-reviewed history (round 186). The
    // PREFIX rule grades what a PR INTRODUCES, and for a promotion that is what
    // NEITHER side already carries - the 302 commits behind an axolotl ->
    // staging promotion were subject-graded when their own PRs landed on
    // axolotl, and re-grading them made every promotion fail (70 findings on a
    // clean tree). The FILE list stays on the PR base: a promotion's own diff
    // is the whole delta, which is what the changelog and code-touch rules
    // should see.
    //
    // The base side is excluded too, not just the reviewed tip. GitHub grades
    // `refs/pull/<n>/merge`, a merge of the head into the base, so a commit
    // that landed on the BASE (a horcrux/state stone, a squash-merged
    // dependabot bump) is inside the merge ref while the head does not carry
    // it - and the tip range then reports it as something this promotion
    // introduces. Measured on #793: staging carried `horcrux: Cinder ...`,
    // axolotl did not, and the promotion failed on a commit it never wrote.
    if ((baseRef === 'staging' || baseRef === 'main') && String(measured.source).startsWith('git ')) {
        const tip = opts.prefixBase || 'origin/axolotl';
        const baseSide = opts.gitBase || ('origin/' + baseRef);
        try {
            git(['rev-parse', '--verify', '--quiet', tip + '^{commit}'], process.cwd());
            git(['merge-base', '--is-ancestor', tip, 'HEAD'], process.cwd());
            const excludes = [tip];
            try {
                git(['rev-parse', '--verify', '--quiet', baseSide + '^{commit}'], process.cwd());
                excludes.push(baseSide);
            } catch (e) {
                // No base ref in this checkout: the reviewed tip alone is the
                // narrower, already-reviewed set.
            }
            // `--not` negates every revision after it, so HEAD comes FIRST.
            measured.subjects = git(['log', '--no-merges', '--format=%s', 'HEAD', '--not', ...excludes], process.cwd())
                .split('\n').map((s) => s.trim()).filter(Boolean);
            measured.source = measured.source + ' (subjects from ' + excludes.join(' + ') + ')';
            promotionTip = true;
        } catch (e) {
            // No reviewed tip here (a hotfix promotion): grade the whole range,
            // which is the conservative direction.
        }
    }

    const findings = cadenceFindings({
        eventName,
        baseRef,
        headRef,
        labels,
        files: measured.files,
        subjects: measured.subjects,
        promotionTip
    });

    if (opts.json) {
        console.log(JSON.stringify({
            base: baseRef,
            head: headRef,
            labels,
            source: measured.source,
            files: measured.files.length,
            commits: measured.subjects.length,
            skipped: skippedHalves(labels),
            findings
        }, null, 2));
        return findings.length ? 1 : 0;
    }

    const skipped = skippedHalves(labels);
    if (skipped.length) console.log('CADENCE: skipping ' + skipped.join(' + ') + ' by label (' + labels.join(', ') + ')');
    if (!findings.length) {
        console.log('CADENCE: PASS (base ' + baseRef + ', ' + measured.files.length + ' file(s), ' + measured.subjects.length + ' commit(s), from ' + measured.source + ')');
        return 0;
    }
    console.log('CADENCE: FAIL (' + findings.length + ' finding' + (findings.length === 1 ? '' : 's') + ')');
    for (const f of findings) console.log('  ' + f.rule.padEnd(10) + f.message);
    return 1;
}

module.exports = {
    cadenceFindings,
    skippedHalves,
    parseArgs,
    measure,
    PREFIX,
    CODE_DIRS,
    BEHAVIOUR_DIRS,
    SKIP_LABELS
};

if (require.main === module) {
    process.exit(main());
}
