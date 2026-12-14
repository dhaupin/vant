#!/usr/bin/env node
/**
 * Workflow token permissions (vant#674, lane ci-cd)
 *
 * The docker `build` job joined the write list with vant#539: it signs the
 * pushed image digest with keyless cosign (id-token) and writes a SLSA
 * attestation for the image (attestations). Both scopes live on that one job;
 * the build-only `verify` job still reads contents and nothing else.
 *
 * THE GAP: `GITHUB_TOKEN` defaults are set at the repository, not in the tree.
 * A workflow that declares no `permissions:` block inherits whatever that
 * default is - often `contents: write` - and so does every step and every
 * third-party action in it. A compromised step then holds a token that can
 * push to the default branch. Measured on this tree before the fix: 3 of 6
 * workflows declared no block at all (`test.yml`, `docker.yml`,
 * `eyes-spot.yml`), so the whole suite wall, the docker lane and the eyes lane
 * ran with an unstated token scope. `release.yml` declared the write at the
 * WORKFLOW level, which handed `contents: write` to the `publish` and `verify`
 * jobs that only need `read`.
 *
 * THE RULE: every workflow declares `permissions:`, and a `write` scope is
 * allowed only where an entry in ALLOWED_WRITE names the workflow, the scope
 * and the reason. An allowance that no longer matches a live write is drift and
 * fails too. The write path is therefore a short list with a justification,
 * never an accident.
 *
 * THE PARSE: no dependency, no YAML library. `parseWorkflow()` reads the two
 * places GitHub honours - the workflow-level block and each job's own block -
 * and the census uses GitHub's own rule: a job-level block REPLACES the
 * workflow block, it does not merge with it.
 *
 * DISCRIMINATION, stated honestly:
 *   F1, F2, F4 are behavioural fixtures: they build a small workflow in a temp
 *       directory and fail if the census cannot see a missing block, an
 *       unallowed write or `write-all`.
 *   F3 is the CONTROL: a correct workflow produces no finding, so a census that
 *       always answers "fail" is refused too.
 *   R1/R2 and R3 are red on the pre-fix tree (3 workflows with no block, and
 *       `contents: write` inherited by the publish and verify jobs). They are
 *       green once the workflow YAML is scoped per job, which this test does
 *       NOT edit.
 *   R4, R5 and the fixture pins are guards that hold on both trees.
 *
 * Run: node tests/workflow-permissions.test.js
 */

'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const WF_DIR = path.join(ROOT, '.github', 'workflows');
const DOC = path.join(ROOT, 'docs', 'security', 'workflow-permissions.md');

/**
 * Every write scope this tree is allowed to ask for. A row must name the
 * workflow, the scope, the jobs that may hold it and WHY. Delete the row with
 * the write, or the census reports stale drift.
 */
const ALLOWED_WRITE = [
    {
        workflow: 'release.yml',
        scope: 'contents',
        jobs: ['release'],
        why: 'the release job creates the GitHub release object and uploads the served tarball to it'
    },
    {
        workflow: 'release.yml',
        scope: 'id-token',
        jobs: ['publish'],
        why: 'npm trusted publishing mints the OIDC token in the publish job'
    },
    {
        workflow: 'release.yml',
        scope: 'attestations',
        jobs: ['publish'],
        why: 'actions/attest-build-provenance writes the SLSA attestation for the packed tarball in the publish job'
    },
    {
        workflow: 'docker.yml',
        scope: 'id-token',
        jobs: ['build'],
        why: 'keyless cosign signs and attests the pushed image digest (vant#539)'
    },
    {
        workflow: 'docker.yml',
        scope: 'attestations',
        jobs: ['build'],
        why: 'actions/attest-build-provenance writes the image SLSA attestation (vant#539)'
    },
    {
        workflow: 'docs.yml',
        scope: 'pages',
        jobs: ['docs'],
        why: 'the Pages deploy runs inside the reusable docs lane, which gates itself to main'
    },
    {
        workflow: 'docs.yml',
        scope: 'id-token',
        jobs: ['docs'],
        why: 'the Pages deploy exchanges an OIDC token inside that same lane'
    },
    {
        workflow: 'staging-ff-sync.yml',
        scope: 'contents',
        jobs: ['ff-sync'],
        why: 'the sync job pushes the staging ref, which is the whole point of the lane'
    },
    {
        workflow: 'dependabot-automerge.yml',
        scope: 'pull-requests',
        jobs: ['gate'],
        why: 'the gate ENABLES auto-merge on an eligible Dependabot security PR (vant#615); GitHub performs the merge after the required checks pass, so this scope cannot merge a red tree'
    }
];

const ALL_SCOPES = [
    'actions', 'attestations', 'checks', 'contents', 'deployments', 'discussions',
    'id-token', 'issues', 'models', 'packages', 'pages', 'pull-requests',
    'repository-projects', 'security-events', 'statuses'
];

/** Add one permissions entry (or a flow map, or read-all/write-all) to a map. */
function addPerm(target, text) {
    const clean = String(text).replace(/\s+#.*$/, '').trim();
    if (!clean) return;
    if (clean === 'read-all') { for (const s of ALL_SCOPES) target[s] = 'read'; return; }
    if (clean === 'write-all') { for (const s of ALL_SCOPES) target[s] = 'write'; return; }
    let body = clean;
    if (body.startsWith('{') && body.endsWith('}')) body = body.slice(1, -1);
    for (const part of body.split(',')) {
        const m = part.trim().match(/^['"]?([A-Za-z-]+)['"]?:\s*['"]?(read|write|none)['"]?$/);
        if (m) target[m[1]] = m[2];
    }
}

/**
 * Read the permissions GitHub honours: the workflow block and each job's block.
 * A job block replaces the workflow block; it never merges with it.
 * @param {string} text the workflow file
 * @returns {{permissions: object|null, jobs: Array<{name: string, permissions: object|null, line: number}>}}
 */
function parseWorkflow(text) {
    const lines = String(text).split('\n');
    const out = { permissions: null, jobs: [] };
    let inJobs = false;
    let job = null;
    let target = null;

    for (let i = 0; i < lines.length; i++) {
        const raw = lines[i];
        if (!raw.trim() || raw.trim().startsWith('#')) continue;
        const indent = raw.length - raw.trimStart().length;
        const line = raw.trim();

        if (indent === 0) {
            job = null;
            target = null;
            inJobs = line === 'jobs:';
            if (/^permissions:/.test(line)) {
                out.permissions = {};
                target = out.permissions;
                const rest = line.slice('permissions:'.length).trim();
                if (rest) { addPerm(target, rest); target = null; }
            }
            continue;
        }

        if (inJobs) {
            if (indent === 2 && /^[^:]+:\s*$/.test(line)) {
                job = { name: line.slice(0, -1).trim().replace(/^['"]|['"]$/g, ''), permissions: null, line: i + 1 };
                out.jobs.push(job);
                target = null;
                continue;
            }
            if (job && indent === 4) {
                target = null;
                if (/^permissions:/.test(line)) {
                    job.permissions = {};
                    target = job.permissions;
                    const rest = line.slice('permissions:'.length).trim();
                    if (rest) { addPerm(target, rest); target = null; }
                }
                continue;
            }
            if (job && indent > 4 && target) addPerm(target, line);
            continue;
        }

        if (target) addPerm(target, line);
    }

    return out;
}

/** The scopes a job actually holds. A job block replaces the workflow block. */
function effectivePermissions(parsed, job) {
    return job.permissions || parsed.permissions || null;
}

/**
 * Grade a set of workflows against an allowance table.
 * @param {Array<{file: string, text: string}>} workflows
 * @param {Array} allowances
 * @returns {Array<{code: string, file?: string, scope?: string, job?: string, detail: string}>}
 */
function census(workflows, allowances = ALLOWED_WRITE) {
    const findings = [];
    const used = new Set();

    for (const wf of workflows) {
        const parsed = parseWorkflow(wf.text);
        if (!parsed.permissions) {
            findings.push({
                code: 'no-permissions',
                file: wf.file,
                detail: wf.file + ' declares no workflow-level `permissions:` block, so every job inherits the repository default'
            });
        }
        for (const job of parsed.jobs) {
            const perms = effectivePermissions(parsed, job);
            if (!perms) {
                findings.push({
                    code: 'no-permissions',
                    file: wf.file,
                    job: job.name,
                    detail: wf.file + ' job `' + job.name + '` has no permissions block of its own and no workflow-level block'
                });
                continue;
            }
            for (const [scope, value] of Object.entries(perms)) {
                if (value !== 'write') continue;
                const allowance = allowances.find((a) => a.workflow === wf.file
                    && a.scope === scope
                    && (!Array.isArray(a.jobs) || a.jobs.includes(job.name)));
                if (allowance) { used.add(allowance); continue; }
                findings.push({
                    code: 'write-not-allowed',
                    file: wf.file,
                    scope,
                    job: job.name,
                    detail: wf.file + ' job `' + job.name + '` holds `' + scope + ': write` with no allowance entry naming it'
                });
            }
        }
    }

    for (const a of allowances) {
        if (!used.has(a)) {
            findings.push({
                code: 'stale-allowance',
                file: a.workflow,
                scope: a.scope,
                detail: 'the allowance for ' + a.workflow + ' `' + a.scope + ': write` matches no live job - delete the row with the write'
            });
        }
    }

    return findings;
}

function readTree(dir) {
    return fs.readdirSync(dir)
        .filter((f) => /\.ya?ml$/.test(f))
        .sort()
        .map((f) => ({ file: f, text: fs.readFileSync(path.join(dir, f), 'utf8') }));
}

/** Count the write scopes a job holds, for R3's "verify reads only" half. */
function writeCount(perms) {
    return Object.values(perms).filter((v) => v === 'write').length;
}

const results = { passed: 0, failed: 0 };
function report(name, ok, detail) {
    if (ok) { results.passed++; console.log('  ✓ ' + name); }
    else {
        results.failed++;
        console.log('  ✗ ' + name + ': ' + (detail === undefined ? 'assertion failed' : detail));
    }
}

const workflows = readTree(WF_DIR);
const tmpRoots = [];

function fixture(files) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vant-wfperm-'));
    tmpRoots.push(dir);
    for (const [name, text] of Object.entries(files)) fs.writeFileSync(path.join(dir, name), text);
    return readTree(dir);
}

try {
    // ---------------------------------------------------------------- F1 ---
    // The classic miss: a workflow with no `permissions:` at all.
    {
        const tree = fixture({
            'bare.yml': [
                'name: bare',
                'on: push',
                'jobs:',
                '  build:',
                '    runs-on: ubuntu-latest',
                '    steps:',
                '      - uses: actions/checkout@' + 'a'.repeat(40)
            ].join('\n')
        });
        const found = census(tree, []);
        report('F1 a workflow with no permissions block fails the census, at the workflow and at the job',
            found.length === 2 && found.every((f) => f.code === 'no-permissions' && f.file === 'bare.yml')
                && found.some((f) => f.job === 'build'),
            JSON.stringify(found));
    }

    // ---------------------------------------------------------------- F2 ---
    // A write scope with no allowance entry.
    {
        const tree = fixture({
            'writes.yml': [
                'name: writes',
                'on: push',
                'permissions:',
                '  contents: write',
                'jobs:',
                '  build:',
                '    runs-on: ubuntu-latest',
                '    steps:',
                '      - run: echo hi'
            ].join('\n')
        });
        const found = census(tree, []);
        report('F2 an unallowed `contents: write` fails the census with the scope and the job',
            found.length === 1 && found[0].code === 'write-not-allowed'
                && found[0].scope === 'contents' && found[0].job === 'build',
            JSON.stringify(found));
    }

    // ---------------------------------------------------------------- F3 ---
    // CONTROL: a correct workflow is clean, and a job block REPLACES the
    // workflow block (the escalation rule GitHub actually applies).
    {
        const tree = fixture({
            'good.yml': [
                'name: good',
                'on: push',
                'permissions: { contents: read }',
                'jobs:',
                '  read:',
                '    runs-on: ubuntu-latest',
                '    steps:',
                '      - run: echo hi',
                '  publish:',
                '    permissions:',
                '      contents: read',
                '      id-token: write',
                '    runs-on: ubuntu-latest',
                '    steps:',
                '      - run: echo hi'
            ].join('\n')
        });
        const allowances = [{ workflow: 'good.yml', scope: 'id-token', jobs: ['publish'], why: 'fixture' }];
        const found = census(tree, allowances);
        report('F3 CONTROL: a declared, scoped workflow produces no finding, and a job block replaces the workflow block',
            found.length === 0, JSON.stringify(found));
    }

    // ---------------------------------------------------------------- F4 ---
    // `write-all` is the widest scope there is: it must never pass.
    {
        const tree = fixture({
            'wide.yml': [
                'name: wide',
                'on: push',
                'permissions: write-all',
                'jobs:',
                '  build:',
                '    runs-on: ubuntu-latest',
                '    steps:',
                '      - run: echo hi'
            ].join('\n')
        });
        const found = census(tree, []);
        report('F4 `write-all` fails the census on every scope it grants',
            found.some((f) => f.code === 'write-not-allowed' && f.scope === 'contents')
                && found.some((f) => f.code === 'write-not-allowed' && f.scope === 'packages'),
            JSON.stringify(found.map((f) => f.scope)));
    }

    // ---------------------------------------------------------------- F5 ---
    // A stale allowance is drift in the other direction: the write is gone and
    // the justification stays, which is how a short list becomes a longer one.
    {
        const tree = fixture({
            'quiet.yml': [
                'name: quiet',
                'on: push',
                'permissions:',
                '  contents: read',
                'jobs:',
                '  build:',
                '    runs-on: ubuntu-latest',
                '    steps:',
                '      - run: echo hi'
            ].join('\n')
        });
        const found = census(tree, [{ workflow: 'quiet.yml', scope: 'contents', jobs: ['build'], why: 'gone' }]);
        report('F5 an allowance that matches no live write fails as stale drift',
            found.length === 1 && found[0].code === 'stale-allowance', JSON.stringify(found));
    }

    // ---------------------------------------------------------------- R1 ---
    // The census over the REAL tree. Red until every workflow declares a block.
    {
        const found = census(workflows);
        report('R1 every workflow declares `permissions:`, and every write is on the allowance list',
            found.length === 0,
            found.map((f) => f.code + ' ' + f.file + (f.job ? '#' + f.job : '') + (f.scope ? ' ' + f.scope : '')).join('; '));
    }

    // ---------------------------------------------------------------- R2 ---
    // Name the workflows with no block, so the fix is a list and not a hunt.
    {
        const missing = workflows
            .filter((wf) => !parseWorkflow(wf.text).permissions)
            .map((wf) => wf.file);
        report('R2 a workflow with no `permissions:` block is named by file',
            missing.length === 0, 'no block in: ' + missing.join(', '));
    }

    // ---------------------------------------------------------------- R3 ---
    // The release ladder: only the release job writes contents, only the
    // publish job mints an OIDC token, and verify stays read-only.
    {
        const wf = workflows.find((w) => w.file === 'release.yml');
        const parsed = parseWorkflow(wf.text);
        const byJob = (name) => {
            const job = parsed.jobs.find((j) => j.name === name);
            return job ? effectivePermissions(parsed, job) : null;
        };
        const publish = byJob('publish') || {};
        const release = byJob('release') || {};
        const verify = byJob('verify') || {};
        report('R3 the release ladder escalates per job: publish mints the token, release writes contents, verify reads',
            publish.contents !== 'write' && publish['id-token'] === 'write'
                && release.contents === 'write' && verify.contents === 'read' && writeCount(verify) === 0,
            JSON.stringify({ publish, release, verify }));
    }

    // ---------------------------------------------------------------- R4 ---
    // No lane asks for the widest grant there is.
    {
        const wide = workflows.filter((wf) => /^\s*permissions:\s*write-all\s*$/m.test(wf.text)).map((wf) => wf.file);
        report('R4 no workflow asks for `write-all`', wide.length === 0, wide.join(', '));
    }

    // ---------------------------------------------------------------- R5 ---
    // The page states the rule and every live allowance, so the list cannot
    // grow in code while the doc still describes the old one.
    {
        const doc = fs.existsSync(DOC) ? fs.readFileSync(DOC, 'utf8') : '';
        const missingWorkflow = workflows.map((w) => w.file).filter((f) => !doc.includes(f));
        const missingAllowance = ALLOWED_WRITE
            .filter((a) => !doc.includes(a.scope))
            .map((a) => a.workflow + ':' + a.scope);
        report('R5 the doc names every workflow and every allowed write scope',
            doc.length > 0 && missingWorkflow.length === 0 && missingAllowance.length === 0,
            JSON.stringify({ missingWorkflow, missingAllowance }));
    }
} finally {
    for (const dir of tmpRoots) {
        try { fs.rmSync(dir, { recursive: true, force: true }); } catch (e) { /* tmp cleanup is best effort */ }
    }
}

console.log(`\n=== workflow token permissions: ${results.passed} passed, ${results.failed} failed ===`);
process.exit(results.failed > 0 ? 1 : 0);
