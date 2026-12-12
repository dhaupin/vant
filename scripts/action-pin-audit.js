#!/usr/bin/env node
/**
 * Action pin audit (vant#672) - `node scripts/action-pin-audit.js`
 *
 * THE PROBLEM: a workflow that says `actions/checkout@v4` runs whatever code
 * that tag points at TODAY. A tag is a movable label, so the owner of the
 * action (or anyone who compromises that account) can point it at new code and
 * it runs in our CI with the release token - before a single test. The tag
 * needs no compromise of this repository at all.
 *
 * THE ANSWER is a pin: `owner/repo@<40-hex commit sha>`. A commit cannot be
 * moved. The version stays readable as a trailing comment (`# v7.0.1`).
 *
 * WHAT THIS ADDS over `scripts/check-action-pins.cjs` (the `lint:pins` gate):
 * a CENSUS with a verdict per reference, not only a wall of failures. Each
 * `uses:` is classified (sha / tag / local / docker) and answered as data, so
 * an operator can read what the pipeline trusts and how it is pinned:
 *
 *   node scripts/action-pin-audit.js            human summary + failures
 *   node scripts/action-pin-audit.js --json     machine report
 *   node scripts/action-pin-audit.js --workflows DIR   another tree (tests)
 *
 * VERDICTS
 *   pinned   a 40-char lowercase commit SHA
 *   local    `./path` - an action or reusable workflow in this repository;
 *            there is no remote ref to move, so it passes
 *   pinned   `docker://image@sha256:<64 hex>` - a digest cannot be moved
 *   floating a tag, a branch, or a docker image by tag - REFUSED
 *
 * A reference with no `@` at all (`actions/checkout`) is floating too: it
 * resolves to the action's default branch.
 *
 * Exit: 0 every reference is pinned, 1 a floating reference (named by
 * file:line and action), 2 usage error.
 */

'use strict';

const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const DEFAULT_WORKFLOWS = path.join(ROOT, '.github', 'workflows');
const SHA_RE = /^[0-9a-f]{40}$/;
const DOCKER_DIGEST_RE = /@sha256:[0-9a-f]{64}$/;
const USES_RE = /^\s*(?:-\s*)?uses:\s*(.+?)\s*$/;

function usage() {
    return [
        'Usage: node scripts/action-pin-audit.js [options]',
        '',
        '  --json               machine-readable report',
        '  --workflows DIR      scan another workflows directory (default .github/workflows)',
        '  --help               this text',
        '',
        'Every `uses:` must be a 40-hex commit SHA, a local `./path`, or a',
        'docker image pinned by digest. A tag or a branch is refused.',
        'Exit: 0 all pinned, 1 a floating reference, 2 usage.'
    ].join('\n');
}

function parseArgs(argv) {
    const opts = { json: false, workflows: DEFAULT_WORKFLOWS, help: false };
    for (let i = 0; i < argv.length; i++) {
        const a = argv[i];
        if (a === '--json') opts.json = true;
        else if (a === '--help' || a === '-h') opts.help = true;
        else if (a === '--workflows') {
            const next = argv[i + 1];
            if (!next) return { error: '--workflows needs a directory' };
            opts.workflows = path.resolve(next);
            i++;
        } else return { error: 'unknown argument: ' + a };
    }
    return opts;
}

/** Strip surrounding quotes a YAML writer may have added. */
function unquote(value) {
    const v = String(value);
    if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) {
        return v.slice(1, -1);
    }
    return v;
}

/**
 * Classify one `uses:` value. Pure, so the pins can grade it directly.
 * @param {string} raw - the value after `uses:`
 * @returns {{ref: string, action: string, class: string, verdict: string, reason: string|null}}
 */
function classify(raw) {
    // A trailing YAML comment is not part of the ref (`@<sha> # v7.0.1`), but
    // it is the one place the human-readable version lives.
    const ref = unquote(String(raw).replace(/\s+#.*$/, '').trim());

    if (ref.startsWith('./')) {
        return { ref, action: ref, class: 'local', verdict: 'pinned', reason: null };
    }

    if (ref.startsWith('docker://')) {
        const image = ref.slice('docker://'.length);
        if (DOCKER_DIGEST_RE.test(image)) {
            return { ref, action: image, class: 'docker', verdict: 'pinned', reason: null };
        }
        return {
            ref,
            action: image,
            class: 'docker',
            verdict: 'floating',
            reason: 'docker image is named by tag, not by a sha256 digest'
        };
    }

    const at = ref.lastIndexOf('@');
    if (at === -1) {
        return {
            ref,
            action: ref,
            class: 'tag',
            verdict: 'floating',
            reason: 'no ref: a bare action resolves to its default branch'
        };
    }
    const action = ref.slice(0, at);
    const sha = ref.slice(at + 1);
    if (SHA_RE.test(sha)) {
        return { ref, action, class: 'sha', verdict: 'pinned', reason: null };
    }
    return {
        ref,
        action,
        class: 'tag',
        verdict: 'floating',
        reason: 'ref "' + sha + '" is a tag or branch, and a tag can be moved'
    };
}

function scanFile(dir, name) {
    const file = path.join(dir, name);
    // Report a path an operator can open: relative to the repository when the
    // file is inside it, and the basename when the audit is pointed at another
    // tree (a fixture, an extracted artifact). `../../tmp/...` names nothing.
    const relToRoot = path.relative(ROOT, file);
    const rel = (relToRoot.startsWith('..') || path.isAbsolute(relToRoot))
        ? name
        : relToRoot.split(path.sep).join('/');
    const lines = fs.readFileSync(file, 'utf8').split('\n');
    const refs = [];
    lines.forEach((line, i) => {
        // A commented-out line is not a live reference: `# uses:` must not be
        // counted, or the census would grade dead text.
        if (/^\s*#/.test(line)) return;
        const m = line.match(USES_RE);
        if (!m) return;
        const verdict = classify(m[1]);
        refs.push({
            file: rel,
            line: i + 1,
            action: verdict.action,
            ref: verdict.ref,
            class: verdict.class,
            verdict: verdict.verdict,
            reason: verdict.reason
        });
    });
    return refs;
}

/**
 * Scan a workflows directory.
 * @param {string} dir
 * @returns {{ok: boolean, workflows: number, files: string[], refs: Array,
 *            counts: object, problems: Array}}
 */
function audit(dir) {
    const result = {
        ok: false,
        workflows: 0,
        files: [],
        refs: [],
        counts: { sha: 0, tag: 0, local: 0, docker: 0, pinned: 0, floating: 0 },
        problems: []
    };
    if (!fs.existsSync(dir)) {
        result.problems.push({
            code: 'WORKFLOWS_MISSING',
            message: dir + ' is missing: there is no pipeline to audit'
        });
        return result;
    }
    let names;
    try {
        names = fs.readdirSync(dir).filter((f) => f.endsWith('.yml') || f.endsWith('.yaml')).sort();
    } catch (e) {
        result.problems.push({ code: 'WORKFLOWS_UNREADABLE', message: dir + ' cannot be read: ' + e.message });
        return result;
    }
    result.workflows = names.length;
    result.files = names;
    for (const name of names) {
        let refs;
        try {
            refs = scanFile(dir, name);
        } catch (e) {
            result.problems.push({
                code: 'WORKFLOW_UNREADABLE',
                file: name,
                message: name + ' cannot be read: ' + e.message
            });
            continue;
        }
        for (const ref of refs) {
            result.refs.push(ref);
            if (Object.prototype.hasOwnProperty.call(result.counts, ref.class)) result.counts[ref.class]++;
            result.counts[ref.verdict]++;
            if (ref.verdict === 'floating') {
                result.problems.push({
                    code: 'FLOATING_REF',
                    file: ref.file,
                    line: ref.line,
                    action: ref.action,
                    ref: ref.ref,
                    message: ref.file + ':' + ref.line + ': ' + ref.action + '@' + ref.ref.split('@').pop()
                        + ' is floating (' + ref.reason + ') - pin it to a 40-hex commit SHA'
                });
            }
        }
    }
    result.ok = result.problems.length === 0;
    return result;
}

function printHuman(report) {
    const c = report.counts;
    if (report.ok) {
        console.log('ACTION PIN AUDIT: PASS (' + report.refs.length + ' ref(s) across '
            + report.workflows + ' workflow(s): ' + c.sha + ' sha, ' + c.local + ' local, '
            + c.docker + ' docker)');
    } else {
        console.log('ACTION PIN AUDIT: FAIL (' + report.problems.length + ' problem(s))');
    }
    for (const p of report.problems) {
        console.log('  ' + p.code + ': ' + p.message);
        // A CI reader sees the summary, not this log, so a refusal becomes an
        // annotation on the run and names the file, the line and the action.
        if (process.env.GITHUB_ACTIONS === 'true') {
            console.log('::error title=ACTION PIN::' + p.code + ': ' + String(p.message).replace(/\r?\n/g, ' '));
        }
    }
}

function main(argv) {
    const opts = parseArgs(argv);
    if (opts.error) {
        console.error(opts.error + '\n\n' + usage());
        return 2;
    }
    if (opts.help) {
        console.log(usage());
        return 0;
    }
    const report = audit(opts.workflows);
    report.workflowsDir = opts.workflows;
    if (opts.json) console.log(JSON.stringify(report, null, 2));
    else printHuman(report);
    return report.ok ? 0 : 1;
}

if (require.main === module) {
    process.exitCode = main(process.argv.slice(2));
}

module.exports = { audit, classify, scanFile, parseArgs, main, SHA_RE, DEFAULT_WORKFLOWS };
