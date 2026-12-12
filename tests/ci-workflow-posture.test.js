#!/usr/bin/env node
/**
 * CI workflow posture pins (vant#680, #681, #682, lane ci-cd)
 *
 * THE GAP, measured on the tree before this change:
 *   - `pull_request_target`: 0 workflows use it and nothing refused it. The
 *     dangerous shape was neither present nor forbidden, so the next workflow
 *     that wanted a PR labeler could add it and no check would notice.
 *   - dispatch inputs: 1 declared (release.yml `mode`, already `type: choice`)
 *     and 0 interpolated into `run:`; again, nothing refused the other shape.
 *   - secrets: 3 stored-secret references, in 2 jobs (docker.yml `build` read
 *     DOCKERHUB_USERNAME + DOCKERHUB_TOKEN, staging-ff-sync.yml `ff-sync` read
 *     GITHUB_TOKEN), and no inventory anywhere. Measured by
 *     `node scripts/ci-workflow-posture.js`: the secret census printed those
 *     three and the inventory rule failed on all of them.
 *   - dependabot: 7 updates, 7/7 targeted `axolotl` (the base was already
 *     right), 0/7 had a security-updates group, and 2/7 (docker,
 *     github-actions) had no `open-pull-requests-limit` at all.
 *   - environments: 0 workflows declared one, so the job that holds the Docker
 *     Hub credentials ran with no approval gate.
 *
 * THE FIX: `scripts/ci-workflow-posture.js` (wired into the `ci` job) refuses
 * the dangerous shape of each surface, and the inventory table in
 * .github/SECURITY.md is graded both ways - an unlisted reference and a dead
 * row are both drift. The Dependabot config now groups security updates
 * separately and bounds every ecosystem; the Docker Hub job declares the
 * `docker-release` environment.
 *
 * DISCRIMINATION, stated honestly. The F* pins build a tiny tree in a temp
 * directory, break one rule, and fail if the gate cannot see it; each pair has
 * a control that holds on the fixed tree. The R* pins are red on the pre-fix
 * tree for the reasons measured above (no security group, two ecosystems with
 * no limit, no inventory, no environment) and green once the YAML is fixed,
 * which this test does not edit.
 *
 * Run: node tests/ci-workflow-posture.test.js
 */

'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const POSTURE = require(path.join(ROOT, 'scripts', 'ci-workflow-posture.js'));

let pass = 0, fail = 0;
function ok(name, cond, extra) {
    if (cond) { pass++; console.log('  \u2713 ' + name); }
    else { fail++; console.log('  \u2717 ' + name + (extra ? ' :: ' + extra : '')); }
}

console.log('\n\u{1F6E1}  CI WORKFLOW POSTURE (#680, #681, #682)\n');

// ------------------------------------------------------------- fixtures ---

const CHECKOUT = 'actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1';

const CLEAN_CI = [
    'name: ci',
    'on:',
    '  push:',
    '    branches: [axolotl]',
    'permissions:',
    '  contents: read',
    'jobs:',
    '  ci:',
    '    runs-on: ubuntu-latest',
    '    steps:',
    '      - uses: ' + CHECKOUT,
    '      - run: node tests/ci.js',
    ''
].join('\n');

const CLEAN_DEPS = [
    'version: 2',
    'updates:',
    '  - package-ecosystem: npm',
    '    directory: /',
    '    target-branch: axolotl',
    '    open-pull-requests-limit: 5',
    '    groups:',
    '      npm-minor-patch:',
    '        applies-to: version-updates',
    '        patterns:',
    '          - "*"',
    '      npm-security:',
    '        applies-to: security-updates',
    '        patterns:',
    '          - "*"',
    ''
].join('\n');

const CLEAN_DOC = [
    '# Security Policy',
    '',
    '## CI posture',
    '',
    '<!-- ci-secrets -->',
    '| workflow | job | secret | why it is needed |',
    '|----------|-----|--------|------------------|',
    '<!-- /ci-secrets -->',
    ''
].join('\n');

/** A throwaway tree with the three inputs the gate reads. */
function tree(over) {
    const o = over || {};
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ci-posture-'));
    const wf = path.join(dir, 'workflows');
    fs.mkdirSync(wf);
    const workflows = o.workflows || { 'ci.yml': CLEAN_CI };
    for (const name of Object.keys(workflows)) fs.writeFileSync(path.join(wf, name), workflows[name]);
    fs.writeFileSync(path.join(dir, 'dependabot.yml'), o.dependabot || CLEAN_DEPS);
    fs.writeFileSync(path.join(dir, 'SECURITY.md'), o.doc || CLEAN_DOC);
    return { dir, workflows: wf, dependabot: path.join(dir, 'dependabot.yml'), inventory: path.join(dir, 'SECURITY.md') };
}

/** Run the gate over a tree and answer one rule's verdict. */
function rule(opts, id) {
    const report = POSTURE.audit(opts);
    if (report.io) throw new Error(report.io);
    const found = report.rules.find((r) => r.id === id);
    return found || { id, ok: false, findings: ['rule not evaluated'] };
}

function withTree(over, fn) {
    const t = tree(over);
    try { return fn(t); } finally { fs.rmSync(t.dir, { recursive: true, force: true }); }
}

/** The finding text joined, for a readable failure message. */
function why(r) { return r.findings.join(' | '); }

// ------------------------------------------------------------- real tree ---

{
    const report = POSTURE.audit({
        workflows: path.join(ROOT, '.github', 'workflows'),
        dependabot: path.join(ROOT, '.github', 'dependabot.yml'),
        inventory: path.join(ROOT, '.github', 'SECURITY.md')
    });
    const failing = report.rules.filter((r) => !r.ok);
    ok('R1 the real tree passes every rule', failing.length === 0,
        failing.map((r) => r.id + ': ' + why(r)).join(' | '));
    ok('R2 the secret census is exactly the Docker Hub pair, in the one release job',
        JSON.stringify(report.secrets) === JSON.stringify([
            { workflow: 'docker.yml', job: 'build', secret: 'DOCKERHUB_USERNAME' },
            { workflow: 'docker.yml', job: 'build', secret: 'DOCKERHUB_TOKEN' }
        ]), JSON.stringify(report.secrets));
    ok('R3 the one secret-bearing job is the one behind an environment',
        JSON.stringify(report.environments) === JSON.stringify(['docker-release']),
        JSON.stringify(report.environments));
    ok('R4 no workflow uses pull_request_target today (the rule is a fence, not a fix)',
        POSTURE.triggersOf(fs.readFileSync(path.join(ROOT, '.github', 'workflows', 'test.yml'), 'utf8')).indexOf('pull_request_target') === -1);
    const release = fs.readFileSync(path.join(ROOT, '.github', 'workflows', 'release.yml'), 'utf8');
    const releaseInputs = POSTURE.dispatchInputs(release);
    ok('R5 release.yml dispatch input is the constrained one (mode: choice)',
        releaseInputs.length === 1 && releaseInputs[0].name === 'mode'
        && releaseInputs[0].type === 'choice' && releaseInputs[0].line > 70,
        JSON.stringify(releaseInputs));
    const sync = fs.readFileSync(path.join(ROOT, '.github', 'workflows', 'staging-ff-sync.yml'), 'utf8');
    ok('R6 the staging sync lane reads the automatic token, not a stored secret',
        !/secrets\./.test(sync) && /github\.token/.test(sync));
    const entries = POSTURE.dependabotEntries(fs.readFileSync(path.join(ROOT, '.github', 'dependabot.yml'), 'utf8'));
    ok('R7 all 7 dependabot entries target axolotl with a security group and a bounded PR count',
        entries.length === 7
        && entries.every((e) => e.targetBranch === 'axolotl' && e.securityGroup && e.limit !== null && e.limit <= 10),
        JSON.stringify(entries));
    const doc = fs.readFileSync(path.join(ROOT, '.github', 'SECURITY.md'), 'utf8');
    const rows = POSTURE.inventoryRows(doc);
    ok('R8 the documented inventory has exactly the two live rows',
        rows.length === 2 && rows.every((r) => r.workflow === 'docker.yml' && r.job === 'build'),
        JSON.stringify(rows));
    ok('R9 ... and the doc names the environment and its reviewers',
        doc.includes('docker-release') && /required reviewers/i.test(doc));
}

// ------------------------------------------------------------- #680 pins ---

{
    const prt = [
        'name: label',
        'on:',
        '  pull_request_target:',
        '    types: [opened]',
        'jobs:',
        '  label:',
        '    runs-on: ubuntu-latest',
        '    steps:',
        '      - uses: ' + CHECKOUT,
        '      - run: echo label',
        ''
    ].join('\n');
    const r = withTree({ workflows: { 'label.yml': prt } }, (t) => rule(t, 'PRT-FORBIDDEN'));
    ok('F1 a bare pull_request_target fails the lint', r.ok === false, why(r));

    const safe = prt.replace('jobs:', '# ci-posture: allow-pull_request_target\njobs:')
        .replace('      - uses: ' + CHECKOUT,
            '      - uses: ' + CHECKOUT + '\n        with:\n          ref: ${{ github.event.pull_request.base.sha }}');
    const rc = withTree({ workflows: { 'label.yml': safe } }, (t) => rule(t, 'PRT-FORBIDDEN'));
    ok('F2 CONTROL: the annotated base-sha pattern passes', rc.ok === true, why(rc));

    const annotatedOnly = prt.replace('jobs:', '# ci-posture: allow-pull_request_target\njobs:');
    const r2 = withTree({ workflows: { 'label.yml': annotatedOnly } }, (t) => rule(t, 'PRT-FORBIDDEN'));
    ok('F3 the annotation alone is not the pattern: a checkout of the PR tree still fails',
        r2.ok === false && /base\.sha/.test(why(r2)), why(r2));

    const headRead = safe.replace('      - run: echo label', '      - run: echo "${{ github.event.pull_request.head.sha }}"');
    const r3 = withTree({ workflows: { 'label.yml': headRead } }, (t) => rule(t, 'PRT-FORBIDDEN'));
    ok('F4 ... and reading the PR head fails even on the annotated pattern', r3.ok === false, why(r3));
}

{
    const wf = CLEAN_CI.replace('  push:', '  workflow_dispatch:\n    inputs:\n      target:\n        description: x\n        type: string\n  push:')
        .replace('      - run: node tests/ci.js', '      - run: echo "${{ inputs.target }}"');
    const r = withTree({ workflows: { 'ci.yml': wf } }, (t) => rule(t, 'DISPATCH-NO-RUN-INPUT'));
    ok('F5 an input interpolated into a run block fails (env indirection is the route)', r.ok === false, why(r));

    const viaEnv = CLEAN_CI.replace('  push:', '  workflow_dispatch:\n    inputs:\n      target:\n        description: x\n        type: string\n  push:')
        .replace('      - run: node tests/ci.js',
            '      - name: validate the free-form input\n        env:\n          TARGET: ${{ inputs.target }}\n        run: test -n "$TARGET"');
    const untyped = CLEAN_CI.replace('  push:', '  workflow_dispatch:\n    inputs:\n      target:\n        description: x\n  push:');
    const r2 = withTree({ workflows: { 'ci.yml': untyped } }, (t) => rule(t, 'DISPATCH-TYPED'));
    ok('F6 an input with no type fails', r2.ok === false && /declares no `type:`/.test(why(r2)), why(r2));

    const unvalidated = CLEAN_CI.replace('  push:', '  workflow_dispatch:\n    inputs:\n      target:\n        description: x\n        type: string\n  push:')
        .replace('      - run: node tests/ci.js', '      - run: node tests/ci.js');
    const r3 = withTree({ workflows: { 'ci.yml': unvalidated } }, (t) => rule(t, 'DISPATCH-TYPED'));
    ok('F7 a free-form input with no validation fails', r3.ok === false && /ci-posture: validate/.test(why(r3)), why(r3));

    const marked = viaEnv.replace('  push:', '# ci-posture: validate target\n  push:');
    const r4 = withTree({ workflows: { 'ci.yml': marked } }, (t) => rule(t, 'DISPATCH-TYPED'));
    ok('F8 CONTROL: a marked free-form input with a validating step passes', r4.ok === true, why(r4));

    const choice = CLEAN_CI.replace('  push:', '  workflow_dispatch:\n    inputs:\n      mode:\n        description: x\n        type: choice\n        options: [a, b]\n  push:');
    const r5 = withTree({ workflows: { 'ci.yml': choice } }, (t) => rule(t, 'DISPATCH-TYPED'));
    ok('F9 CONTROL: a choice input needs no extra validation', r5.ok === true, why(r5));
}

// ------------------------------------------------------------- #681 pins ---

{
    const wrongBase = CLEAN_DEPS.replace('target-branch: axolotl', 'target-branch: main');
    const r = withTree({ dependabot: wrongBase }, (t) => rule(t, 'DEP-BASE'));
    ok('F10 a dependabot entry that targets main fails', r.ok === false && /not `axolotl`/.test(why(r)), why(r));

    const noSecurity = CLEAN_DEPS.replace('      npm-security:\n        applies-to: security-updates\n        patterns:\n          - "*"\n', '');
    const r2 = withTree({ dependabot: noSecurity }, (t) => rule(t, 'DEP-SECURITY-GROUP'));
    ok('F11 an entry with no security-updates group fails', r2.ok === false, why(r2));

    const noLimit = CLEAN_DEPS.replace('    open-pull-requests-limit: 5\n', '');
    const r3 = withTree({ dependabot: noLimit }, (t) => rule(t, 'DEP-LIMIT'));
    ok('F12 an entry with no open-pull-requests-limit fails', r3.ok === false, why(r3));

    const bigLimit = CLEAN_DEPS.replace('open-pull-requests-limit: 5', 'open-pull-requests-limit: 25');
    const r4 = withTree({ dependabot: bigLimit }, (t) => rule(t, 'DEP-LIMIT'));
    ok('F13 an entry above the ceiling of 10 fails', r4.ok === false && /25/.test(why(r4)), why(r4));
}

// ------------------------------------------------------------- #682 pins ---

{
    const leaky = CLEAN_CI.replace('      - run: node tests/ci.js',
        '      - run: echo "${{ secrets.NPM_TOKEN }}" > /dev/null');
    const r = withTree({ workflows: { 'ci.yml': leaky } }, (t) => rule(t, 'SECRET-RELEASE-ONLY'));
    ok('F14 a publish secret read outside a release-class workflow fails', r.ok === false, why(r));

    const r2 = withTree({ workflows: { 'ci.yml': leaky } }, (t) => rule(t, 'SECRET-INVENTORY'));
    ok('F15 a secret reference with no inventory row fails',
        r2.ok === false && /does not list/.test(why(r2)), why(r2));
    const docWithRow = CLEAN_DOC.replace('|----------|-----|--------|------------------|',
        '|----------|-----|--------|------------------|\n| ci.yml | ci | NPM_TOKEN | fixture |');
    const r2b = withTree({ workflows: { 'ci.yml': leaky }, doc: docWithRow }, (t) => rule(t, 'SECRET-INVENTORY'));
    ok('F15b CONTROL: the same reference with a row passes', r2b.ok === true, why(r2b));

    const docDead = CLEAN_DOC.replace('|----------|-----|--------|------------------|',
        '|----------|-----|--------|------------------|\n| ci.yml | ci | GONE_TOKEN | no reference |');
    const r3 = withTree({ doc: docDead }, (t) => rule(t, 'SECRET-INVENTORY'));
    ok('F16 an inventory row with no live reference fails (a dead row is drift)', r3.ok === false && /dead row/.test(why(r3)), why(r3));

    const publish = [
        'name: publish',
        'on:',
        '  push:',
        '    tags: [v*]',
        'jobs:',
        '  publish:',
        '    runs-on: ubuntu-latest',
        '    steps:',
        '      - run: echo "${{ secrets.NPM_TOKEN }}" > /dev/null',
        ''
    ].join('\n');
    const r4 = withTree({ workflows: { 'publish.yml': publish } }, (t) => rule(t, 'RELEASE-ENVIRONMENT'));
    ok('F17 a release-class job holding a publish secret with no environment fails',
        r4.ok === false && /environment/.test(why(r4)), why(r4));

    const withEnv = publish.replace('    runs-on: ubuntu-latest', '    runs-on: ubuntu-latest\n    environment: npm-release');
    const docNamed = CLEAN_DOC.replace('|----------|-----|--------|------------------|',
        '|----------|-----|--------|------------------|\n| publish.yml | publish | NPM_TOKEN | fixture |')
        .replace('## CI posture', '## CI posture\n\n`npm-release` requires reviewers.');
    const r5 = withTree({ workflows: { 'publish.yml': withEnv }, doc: docNamed }, (t) => rule(t, 'RELEASE-ENVIRONMENT'));
    ok('F18 CONTROL: the same job with an environment passes', r5.ok === true, why(r5));

    const r6 = withTree({ workflows: { 'publish.yml': withEnv }, doc: docNamed.replace('`npm-release` requires reviewers.', '') },
        (t) => rule(t, 'ENV-APPROVAL-DOCUMENTED'));
    ok('F19 an environment the policy doc does not promise fails', r6.ok === false, why(r6));

    const shared = publish.replace('  publish:\n', '  publish:\n    environment: npm-release\n').replace(
        '      - run: echo "${{ secrets.NPM_TOKEN }}" > /dev/null',
        '      - run: echo "${{ secrets.NPM_TOKEN }}" > /dev/null\n  again:\n    environment: npm-release\n    steps:\n      - run: echo "${{ secrets.NPM_TOKEN }}" > /dev/null');
    const r7 = withTree({ workflows: { 'publish.yml': shared } }, (t) => rule(t, 'SECRET-RELEASE-ONLY'));
    ok('F20 a publish secret read by two jobs fails', r7.ok === false && /two jobs|2 jobs/.test(why(r7)), why(r7));
}

console.log('\n--- RESULTS ---');
console.log('  Passed:  ' + pass);
console.log('  Failed:  ' + fail);
process.exit(fail > 0 ? 1 : 0);
