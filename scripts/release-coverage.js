'use strict';
// release-coverage.js - does every change in the release range have a CHANGELOG entry?
//
// The release notes are only as true as the changelog under them, and until now
// nothing checked that a merged change was written up: a lane could land a fix,
// name no round, and the notes would ship without it. This gate reads the range
// from the last release tag and asks, per commit, whether its identity appears in
// CHANGELOG.md.
//
// IDENTITY is the PR number (`(#908)`) or the task key (`T1273-VANT-Y565X`) the
// commit carries. A commit with neither is not graded: the keyless waves predate
// the task-key law, and a keyless change is written up through its round, which
// names the round's key. A commit with an identity but no entry is the defect -
// either the entry is missing, or the entry exists and does not name what it
// covers.
//
// WHAT COUNTS AS A SHIPPED CHANGE: a commit that touches a packaged tree (the
// same trees `package.json` ships). A commit that only touches tests, docs
// outside the tarball, release sheets or labs is not user-facing and is not
// graded.
//
// THE DEBT IS FROZEN, NOT FORGIVEN: the entries that were already uncovered when
// this gate landed live in scripts/release-coverage-baseline.json with the
// commit that froze them. The list is checked in BOTH directions - a new
// uncovered commit fails, and a baseline entry that is now covered (or has left
// the range) also fails, so the list cannot rot into an excuse.
//
// Usage:
//   node scripts/release-coverage.js                 # check (default)
//   node scripts/release-coverage.js --json          # machine-readable report
//   node scripts/release-coverage.js --from v0.8.4   # pick the range start
//   node scripts/release-coverage.js --write         # re-freeze the baseline
//
// Exit codes: 0 covered (or only frozen debt), 1 a new uncovered commit, 2 the
// range cannot be resolved (a shallow clone names the fetch it needs).

const { execFileSync } = require('child_process');
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const BASELINE = path.join(__dirname, 'release-coverage-baseline.json');
const CHANGELOG = path.join(ROOT, 'CHANGELOG.md');

// The trees the tarball ships. A commit that touches none of them is not
// user-facing: tests, release sheets, labs and non-shipped docs are excluded.
const SHIPPED_PREFIXES = ['lib/', 'bin/', 'web/', 'models/public/', 'packs/', 'index.js', 'package.json'];

const KEY_RE = /T\d{4}-[A-Z]+-[A-Z0-9]{5}/g;
// The squash-merge convention puts the PR number LAST: "subject (#908)". An
// issue reference mid-subject ("(vant#902)") is not the PR that landed it, and
// matching it would read a commit as covered because the changelog cites the
// issue for some other reason.
const PR_RE = /\(#(\d{3,4})\)\s*$/;

function git(args, opts) {
    return execFileSync('git', args, Object.assign({ cwd: ROOT, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }, opts || {}));
}

function parseArgs(argv) {
    const out = { json: false, write: false, from: null, to: 'HEAD' };
    for (let i = 0; i < argv.length; i += 1) {
        const a = argv[i];
        if (a === '--json') out.json = true;
        else if (a === '--write') out.write = true;
        else if (a === '--from') out.from = argv[(i += 1)];
        else if (a === '--to') out.to = argv[(i += 1)];
        else if (a === '--help' || a === '-h') out.help = true;
    }
    return out;
}

function newestTag() {
    try {
        const tags = git(['tag', '--list', 'v*', '--sort=-v:refname']).split('\n').filter(Boolean);
        return tags[0] || null;
    } catch (e) {
        return null;
    }
}

// A commit's identity: the full keys, their bases (a round often names T1216
// while the commit carries T1216-VANT-KYC3K), and the PR numbers.
function identities(subject) {
    const keys = subject.match(KEY_RE) || [];
    const bases = keys.map((k) => k.split('-')[0]);
    const pr = subject.match(PR_RE);
    const prs = pr ? [`#${pr[1]}`] : [];
    return { keys, bases, prs };
}

function readRange(from, to) {
    let out;
    try {
        out = git(['log', '--no-merges', '--name-only', '--format=@@%H%x09%s', `${from}..${to}`]);
    } catch (e) {
        const msg = String(e.stderr || e.message || '');
        if (/unknown revision|bad revision|not a valid object/i.test(msg)) {
            const err = new Error(
                `cannot resolve the release range ${from}..${to}. A shallow clone does not carry the tag's history - ` +
                    'fetch it with `git fetch --unshallow origin` (or --deepen until the tag resolves), then re-run.'
            );
            err.exitCode = 2;
            throw err;
        }
        throw e;
    }
    const commits = [];
    for (const block of out.split('@@').slice(1)) {
        const lines = block.trim().split('\n');
        const [sha, subject] = lines[0].split('\t');
        const files = lines.slice(1).map((l) => l.trim()).filter(Boolean);
        commits.push({ sha, subject, files });
    }
    return commits;
}

function shipped(files) {
    return files.some((f) => SHIPPED_PREFIXES.some((p) => (p.endsWith('/') ? f.startsWith(p) : f === p)));
}

function coverage(options) {
    const from = options.from || newestTag();
    if (!from) {
        const err = new Error('no release tag found (expected a v* tag). Pass --from <ref> to name the range start.');
        err.exitCode = 2;
        throw err;
    }
    const changelog = fs.readFileSync(CHANGELOG, 'utf8');
    const commits = readRange(from, options.to || 'HEAD');

    const graded = [];
    const uncovered = [];
    for (const c of commits) {
        if (!shipped(c.files)) continue;
        const id = identities(c.subject);
        if (!id.keys.length && !id.prs.length) continue; // keyless: covered through its round
        graded.push(c);
        const named =
            id.keys.some((k) => changelog.includes(k)) ||
            id.bases.some((b) => changelog.includes(b)) ||
            id.prs.some((p) => changelog.includes(p));
        if (!named) uncovered.push({ sha: c.sha, subject: c.subject, identity: [...id.keys, ...id.prs].join(' ') });
    }
    // The shas IN the range, so a narrowed grade (a PR's own commits) does not call
    // a frozen entry from older history "stale" - it is simply not measured here.
    return { from, to: options.to || 'HEAD', commits: commits.length, graded: graded.length, uncovered, inRange: new Set(commits.map((c) => c.sha)) };
}

function loadBaseline() {
    if (!fs.existsSync(BASELINE)) return { from: null, frozenAt: null, frozenBy: null, unnamed: [] };
    return JSON.parse(fs.readFileSync(BASELINE, 'utf8'));
}

function writeBaseline(report, previous) {
    const body = {
        // A frozen entry is a change that shipped without an entry in the range it
        // shipped in. Shrink this list by writing the entry; never grow it quietly.
        from: report.from,
        frozenAt: report.frozenAt,
        frozenBy: report.frozenBy || (previous && previous.frozenBy) || 'release-coverage',
        unnamed: report.uncovered.map((u) => u.sha).sort(),
    };
    fs.writeFileSync(BASELINE, JSON.stringify(body, null, 2) + '\n');
    return body;
}

function main() {
    const args = parseArgs(process.argv.slice(2));
    if (args.help) {
        console.log('usage: node scripts/release-coverage.js [--from <ref>] [--to <ref>] [--json] [--write]');
        return 0;
    }
    let report;
    try {
        report = coverage(args);
    } catch (e) {
        console.error(`RELEASE COVERAGE: cannot measure - ${e.message}`);
        return e.exitCode || 1;
    }
    report.frozenAt = new Date().toISOString().slice(0, 10);

    const baseline = loadBaseline();
    const frozen = new Set(baseline.unnamed || []);
    const fresh = report.uncovered.filter((u) => !frozen.has(u.sha));
    const nowCovered = new Set(report.uncovered.map((u) => u.sha));
    const stale = [...frozen].filter((sha) => report.inRange.has(sha) && !nowCovered.has(sha));

    if (args.write) {
        const body = writeBaseline(report, baseline);
        console.log(
            `RELEASE COVERAGE: froze ${body.unnamed.length} unnamed commit(s) in ${path.relative(ROOT, BASELINE)} ` +
                `(range ${report.from}..${report.to}, ${report.graded} graded of ${report.commits} commits)`
        );
        return 0;
    }

    if (args.json) {
        console.log(
            JSON.stringify(
                {
                    from: report.from,
                    to: report.to,
                    commits: report.commits,
                    graded: report.graded,
                    unnamed: report.uncovered.length,
                    frozen: frozen.size,
                    fresh,
                    stale,
                },
                null,
                2
            )
        );
        return fresh.length || stale.length ? 1 : 0;
    }

    if (fresh.length) {
        console.error(`RELEASE COVERAGE: FAIL - ${fresh.length} commit(s) in ${report.from}..${report.to} carry an identity but no CHANGELOG entry:`);
        for (const u of fresh) console.error(`  ${u.sha.slice(0, 9)} ${u.identity} - ${u.subject.slice(0, 100)}`);
        console.error('Write the entry (or name the identity in the round that describes it), then re-run.');
        return 1;
    }
    if (stale.length) {
        console.error(`RELEASE COVERAGE: FAIL - ${stale.length} baseline entr(ies) no longer need an exemption:`);
        for (const sha of stale.slice(0, 10)) console.error(`  ${sha.slice(0, 9)}`);
        console.error('Shrink scripts/release-coverage-baseline.json (npm run lint:release-coverage -- --write) after reviewing.');
        return 1;
    }
    console.log(
        `RELEASE COVERAGE: PASS (${report.graded} graded of ${report.commits} commits in ${report.from}..${report.to}, ` +
            `${frozen.size} frozen)`
    );
    return 0;
}

if (require.main === module) {
    process.exitCode = main();
}

module.exports = { coverage, identities, shipped, parseArgs, SHIPPED_PREFIXES };
