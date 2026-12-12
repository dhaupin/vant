#!/usr/bin/env node
/**
 * Release cache audit (vant#675) - `node scripts/release-cache-audit.js`
 *
 * THE PROBLEM: a CI cache is a directory an earlier run wrote, restored into a
 * later run's workspace. `actions/cache` with `path: node_modules` is the worst
 * shape: a pull request can populate that entry with a tree of its choosing,
 * and a build that restores it runs the PR's code with the release token -
 * inside the run that produces the artifact. The artifact then carries the
 * provenance of a clean build.
 *
 * WHAT THIS GATE REFUSES
 *   node-modules-cache   an `actions/cache` step whose path or key names
 *                        `node_modules`. A dependency tree is `npm ci`'s job,
 *                        verified against package-lock.json every time.
 *   release-cache        a RELEASE-CLASS workflow (`release.yml`, `publish.yml`,
 *                        `docker.yml`) that declares a cache at all: an
 *                        `actions/cache` step or `setup-node`'s `cache:`.
 *                        A release build starts from a fresh install.
 *   pr-controlled-key    a cache `key:` or `restore-keys:` entry built from
 *                        PR-controlled context (`github.head_ref`,
 *                        `github.event.pull_request.*`, `refs/pull`). Such a
 *                        key lets a PR mint an entry under a name a later run
 *                        looks for.
 *   release-install      a RELEASE-CLASS `run:` block with a bare
 *                        `npm install` (not `-g`). `npm install` reuses an
 *                        existing `node_modules`; `npm ci` deletes it.
 *
 * The census is the other half: every setup-node `cache:` directive and every
 * `actions/cache` step is listed with file:line and its class, so the answer to
 * "what does this pipeline restore?" is a report and not a reading exercise.
 *
 * Exit: 0 clean, 1 a finding (named by file:line), 2 usage or IO error.
 *
 * Pins: tests/release-cache.test.js
 */

'use strict';

const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');

// A workflow whose output is published: an npm tarball, a GH release object,
// a Docker image. These are the runs where a poisoned dependency tree ships.
const RELEASE_CLASS_FILES = /^(release|publish|docker)\.ya?ml$/i;

// Context a pull request can steer. A cache key built from one of these lets
// the PR choose the entry name a later run restores.
const PR_CONTROLLED = /github\.head_ref|github\.event\.pull_request|refs\/pull/;

const CACHE_USES = /^\s*(?:-\s*)?uses:\s*actions\/cache@/;
const SETUP_NODE_USES = /^\s*(?:-\s*)?uses:\s*actions\/setup-node@/;

function usage() {
    return [
        'Usage: node scripts/release-cache-audit.js [options]',
        '',
        '  --json              machine-readable report',
        '  --root DIR          audit another tree (reads DIR/.github/workflows)',
        '  --help              this text',
        '',
        'A cache is a directory one run writes and a later run restores. This',
        'gate refuses a `node_modules` cache, any cache in a release-class',
        'workflow, and a cache key built from PR-controlled context.',
        'Exit: 0 clean, 1 a finding, 2 usage or IO.'
    ].join('\n');
}

function parseArgs(argv) {
    const opts = { json: false, root: ROOT, help: false };
    for (let i = 0; i < argv.length; i++) {
        const a = argv[i];
        if (a === '--json') opts.json = true;
        else if (a === '--help' || a === '-h') opts.help = true;
        else if (a === '--root') {
            const next = argv[i + 1];
            if (!next) return { error: '--root needs a directory' };
            opts.root = path.resolve(next);
            i++;
        } else return { error: 'unknown argument: ' + a };
    }
    return opts;
}

/** A release-class workflow: its artifact is published (npm, GH, Docker). */
function classifyFile(file) {
    return RELEASE_CLASS_FILES.test(path.basename(file)) ? 'release' : 'ci';
}

/** The indentation of the list item a `uses:` line belongs to. A step is
 * written either `- uses: ...` on the marker line or `- name: ...` followed by
 * `uses: ...`; both end where the next item at that indentation begins. */
function stepIndent(lines, usesIndex) {
    for (let i = usesIndex; i >= 0; i--) {
        const m = lines[i].match(/^(\s*)-\s/);
        if (m) return m[1].length;
        if (lines[i].trim() !== '') {
            const ind = lines[i].length - lines[i].replace(/^\s*/, '').length;
            if (ind === 0) break;
        }
    }
    return lines[usesIndex].length - lines[usesIndex].replace(/^\s*/, '').length;
}

/** The indented body of the step whose `uses:` line is at `start`. */
function stepBlock(lines, start) {
    const stop = stepIndent(lines, start);
    const body = [];
    for (let i = start + 1; i < lines.length; i++) {
        const line = lines[i];
        if (line.trim() === '') { body.push({ text: line, line: i + 1 }); continue; }
        const ind = line.length - line.replace(/^\s*/, '').length;
        if (ind <= stop) break;
        body.push({ text: line, line: i + 1 });
    }
    return body;
}

/**
 * Analyse one workflow's text. Pure: the pins call it with fixtures.
 * @param {string} text
 * @param {string} file - the file name (or path) used in findings
 * @returns {{file, class, cacheSteps, setupNodeCaches, findings}}
 */
function analyseWorkflow(text, file) {
    const lines = String(text).split('\n');
    const cls = classifyFile(file);
    const findings = [];
    const cacheSteps = [];
    const setupNodeCaches = [];
    let job = null;

    for (let i = 0; i < lines.length; i++) {
        const line = lines[i];

        // A job key sits at exactly two spaces under `jobs:`; a top-level key
        // (on:, permissions:, env:) resets it.
        if (/^[A-Za-z0-9_-]+:\s*(\S.*)?$/.test(line)) { job = null; continue; }
        const jobKey = line.match(/^ {2}([A-Za-z0-9_.-]+):\s*$/);
        if (jobKey) { job = jobKey[1]; continue; }

        if (CACHE_USES.test(line)) {
            const block = stepBlock(lines, i);
            const body = block.map((b) => b.text).join('\n');
            const step = { line: i + 1, job, names: /node_modules/.test(body) };
            cacheSteps.push(step);
            if (step.names) {
                findings.push({
                    rule: 'node-modules-cache',
                    file,
                    line: i + 1,
                    detail: 'actions/cache step caches a node_modules tree: a PR can write the entry a later build restores'
                });
            }
            if (cls === 'release') {
                findings.push({
                    rule: 'release-cache',
                    file,
                    line: i + 1,
                    detail: 'release-class workflow declares an actions/cache step: a release build must start from a fresh install'
                });
            }
            // Every line of the step body, not only the `key:` line: a
            // `restore-keys: |` block puts its entries on the lines below, and
            // a `path:` built from the same context is the same input.
            for (const b of block) {
                if (!/^\s*#/.test(b.text) && PR_CONTROLLED.test(b.text)) {
                    findings.push({
                        rule: 'pr-controlled-key',
                        file,
                        line: b.line,
                        detail: 'cache key is built from PR-controlled context, so a pull request can choose the entry name'
                    });
                }
            }
        }

        if (SETUP_NODE_USES.test(line)) {
            const block = stepBlock(lines, i);
            const cacheLine = block.find((b) => /^\s*cache\s*:\s*\S/.test(b.text));
            if (cacheLine) {
                const value = cacheLine.text.replace(/^\s*cache\s*:\s*/, '').trim();
                const depLine = block.find((b) => /^\s*cache-dependency-path\s*:/.test(b.text));
                setupNodeCaches.push({
                    line: cacheLine.line,
                    job,
                    value,
                    dependencyPath: depLine ? depLine.text.replace(/^\s*cache-dependency-path\s*:\s*/, '').trim() : null
                });
                if (cls === 'release') {
                    findings.push({
                        rule: 'release-cache',
                        file,
                        line: cacheLine.line,
                        detail: 'release-class workflow restores a ' + value + ' cache: a release build must start from a fresh install'
                    });
                }
            }
        }

        // `npm install` (not a global install) reuses whatever node_modules is
        // present. Only release-class workflows are graded: elsewhere the
        // cache is absent anyway, and npm ci is the house rule.
        if (cls === 'release' && !/^\s*#/.test(line) && /npm\s+install(?!\s+(-g|--global))/.test(line)) {
            findings.push({
                rule: 'release-install',
                file,
                line: i + 1,
                detail: 'release-class workflow runs npm install rather than npm ci, so it can reuse an existing dependency tree'
            });
        }
    }

    return { file, class: cls, jobs: jobCount(lines), cacheSteps, setupNodeCaches, findings };
}

/** Count the job keys under `jobs:` (census only). */
function jobCount(lines) {
    let inJobs = false;
    let n = 0;
    for (const line of lines) {
        if (/^jobs:\s*$/.test(line)) { inJobs = true; continue; }
        if (inJobs && /^[A-Za-z0-9_-]+:/.test(line)) { inJobs = false; continue; }
        if (inJobs && /^ {2}[A-Za-z0-9_.-]+:\s*$/.test(line)) n++;
    }
    return n;
}

/**
 * Audit a tree. Reads `<root>/.github/workflows/*.yml`.
 * @param {string} [root]
 * @returns {{root, workflows, findings, counts, ok}}
 */
function audit(root) {
    const base = root ? path.resolve(root) : ROOT;
    const dir = path.join(base, '.github', 'workflows');
    let names;
    try {
        names = fs.readdirSync(dir).filter((f) => /\.ya?ml$/.test(f)).sort();
    } catch (e) {
        const err = new Error('cannot read ' + dir + ': ' + e.message);
        err.code = 'E_WORKFLOWS_UNREADABLE';
        throw err;
    }
    const workflows = names.map((name) => analyseWorkflow(fs.readFileSync(path.join(dir, name), 'utf8'), name));
    const findings = workflows.flatMap((w) => w.findings);
    const counts = {
        workflows: workflows.length,
        cacheSteps: workflows.reduce((n, w) => n + w.cacheSteps.length, 0),
        nodeModulesCaches: workflows.reduce((n, w) => n + w.cacheSteps.filter((s) => s.names).length, 0),
        setupNodeCaches: workflows.reduce((n, w) => n + w.setupNodeCaches.length, 0),
        releaseClassWorkflows: workflows.filter((w) => w.class === 'release').length,
        releaseClassCaches: workflows.reduce((n, w) => n + (w.class === 'release' ? w.findings.filter((f) => f.rule === 'release-cache').length : 0), 0),
        findings: findings.length
    };
    return { root: base, workflows, findings, counts, ok: findings.length === 0 };
}

function renderHuman(report) {
    const out = [];
    for (const f of report.findings) {
        out.push('FAIL ' + f.rule + ' ' + f.file + ':' + f.line + ' - ' + f.detail);
    }
    const c = report.counts;
    const summary = 'RELEASE CACHE AUDIT: ' + (report.ok ? 'PASS' : 'FAIL')
        + ' (' + c.workflows + ' workflows, ' + c.releaseClassWorkflows + ' release-class, '
        + c.cacheSteps + ' actions/cache step(s), ' + c.setupNodeCaches + ' setup-node cache directive(s), '
        + c.nodeModulesCaches + ' node_modules cache(s), ' + c.findings + ' finding(s))';
    out.push(summary);
    return out.join('\n');
}

function main(argv) {
    const opts = parseArgs(argv);
    if (opts.error) { process.stderr.write(opts.error + '\n\n' + usage() + '\n'); return 2; }
    if (opts.help) { process.stdout.write(usage() + '\n'); return 0; }
    let report;
    try {
        report = audit(opts.root);
    } catch (e) {
        process.stderr.write('release cache audit: ' + e.message + '\n');
        return 2;
    }
    if (opts.json) process.stdout.write(JSON.stringify(report, null, 2) + '\n');
    else process.stdout.write(renderHuman(report) + '\n');
    return report.ok ? 0 : 1;
}

module.exports = { audit, analyseWorkflow, classifyFile, renderHuman, RELEASE_CLASS_FILES, PR_CONTROLLED };

if (require.main === module) {
    process.exitCode = main(process.argv.slice(2));
}
