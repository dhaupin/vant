#!/usr/bin/env node
/**
 * Dependabot security auto-merge pins (vant#615).
 *
 * WHAT WAS MISSING, measured on the tree before this change: the security
 * update group existed and the `security` label rule was written down, but
 * nothing merged the advisory PR when the wall was green, so the published fix
 * target was a promise the review queue could break. `tests/security-fast-lane.test.js`
 * grades the four TEXTS of the lane; this suite grades the MECHANISM.
 *
 * THE RULE, decided by `scripts/security-update-gate.js` from facts handed to
 * it (never from a PR title): Dependabot author, `axolotl` base, the `security`
 * label or an OPEN advisory state, no draft and no conflict, and a diff of a
 * manifest plus its lockfile only. Anything else waits for a human.
 *
 * DISCRIMINATION: L1 is the CONTROL (the eligible fixture must be eligible),
 * and L2-L11 are one fixture per refusal, so a classifier that always says yes
 * and one that always says no both fail. W1-W7 read the workflow: a lane that
 * could never fire, or that would run PR code with a write token, is a fence
 * made of paper.
 *
 * Run: node tests/security-automerge.test.js
 */

'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const GATE = require(path.join(ROOT, 'scripts', 'security-update-gate.js'));

let passed = 0;
let failed = 0;

function pin(name, fn) {
    try {
        fn();
        passed += 1;
        console.log('  \u2713 ' + name);
    } catch (e) {
        failed += 1;
        console.log('  \u2717 ' + name + ': ' + String((e && e.message) || e).split('\n')[0]);
    }
}

const FILES = ['package-lock.json', 'package.json'];
const PR = {
    number: 900,
    title: 'Bump lodash from 4.17.20 to 4.17.21',
    user: { login: 'dependabot[bot]' },
    base: { ref: 'axolotl' },
    draft: false,
    mergeable: true,
    mergeable_state: 'clean',
    labels: [{ name: 'security' }]
};

function verdict(over) {
    return GATE.classify(Object.assign({ pr: PR, files: FILES }, over || {}));
}

pin('L1 CONTROL: a labelled Dependabot security bump on axolotl is ELIGIBLE', () => {
    const v = verdict();
    assert.strictEqual(v.code, 'ELIGIBLE', JSON.stringify(v));
    assert.strictEqual(v.eligible, true);
});

pin('L2 an OPEN advisory state is the other eligible signal (no label needed)', () => {
    const v = verdict({ pr: Object.assign({}, PR, { labels: [] }), alertState: 'OPEN' });
    assert.strictEqual(v.code, 'ELIGIBLE', JSON.stringify(v));
});

pin('L3 a hand-written author is refused', () => {
    const v = verdict({ pr: Object.assign({}, PR, { user: { login: 'someone' } }) });
    assert.strictEqual(v.code, 'NOT-DEPENDABOT', JSON.stringify(v));
});

pin('L4 the base must be axolotl, never main or staging', () => {
    for (const base of ['main', 'staging', '']) {
        const v = verdict({ pr: Object.assign({}, PR, { base: { ref: base } }) });
        assert.strictEqual(v.code, 'WRONG-BASE', base + ' :: ' + JSON.stringify(v));
    }
});

pin('L5 a draft is refused', () => {
    const v = verdict({ pr: Object.assign({}, PR, { draft: true }) });
    assert.strictEqual(v.code, 'DRAFT', JSON.stringify(v));
});

pin('L6 a conflicted PR is refused', () => {
    const v = verdict({ pr: Object.assign({}, PR, { mergeable_state: 'dirty' }) });
    assert.strictEqual(v.code, 'CONFLICT', JSON.stringify(v));
});

pin('L7 no label and no OPEN advisory is routine work: refused', () => {
    const v = verdict({ pr: Object.assign({}, PR, { labels: [] }), alertState: 'CLOSED' });
    assert.strictEqual(v.code, 'NOT-SECURITY', JSON.stringify(v));
});

pin('L8 a diff that reaches lib/ is refused by name (the fast lane is not a merge lane)', () => {
    const v = verdict({ files: ['package-lock.json', 'package.json', 'lib/crew-bus.js'] });
    assert.strictEqual(v.code, 'OUTSIDE-SCOPE', JSON.stringify(v));
    assert.ok(/lib\/crew-bus\.js/.test(v.why), v.why);
});

pin('L9 a diff that reaches a workflow, a test or a doc is refused too', () => {
    for (const f of ['.github/workflows/test.yml', 'tests/ci.js', 'README.md']) {
        const v = verdict({ files: ['package-lock.json', f] });
        assert.strictEqual(v.code, 'OUTSIDE-SCOPE', f + ' :: ' + JSON.stringify(v));
    }
});

pin('L10 a manifest change with no lockfile is refused (the tree is not pinned)', () => {
    const v = verdict({ files: ['package.json'] });
    assert.strictEqual(v.code, 'NO-LOCKFILE', JSON.stringify(v));
});

pin('L11 the web and docs trees are in scope when the pair moves', () => {
    for (const dir of ['web/home', 'web/dashboard', 'web/relay', 'docs']) {
        const v = verdict({ files: [dir + '/package.json', dir + '/package-lock.json'] });
        assert.strictEqual(v.code, 'ELIGIBLE', dir + ' :: ' + JSON.stringify(v));
    }
});

const WF = fs.readFileSync(path.join(ROOT, '.github', 'workflows', 'dependabot-automerge.yml'), 'utf8');

pin('W1 the lane is workflow_run on the CI workflow (a pull_request run has a read-only token)', () => {
    assert.ok(/on:\s*\n\s*workflow_run:/.test(WF), 'no workflow_run trigger');
    assert.ok(/workflows:\s*\['VANT CI'\]/.test(WF), 'the workflow name must match test.yml\'s');
    assert.ok(/types:\s*\[completed\]/.test(WF), 'the lane must run after completion');
    assert.ok(!/^\s*pull_request:/m.test(WF), 'a pull_request trigger would get a read-only token');
});

pin('W2 the lane never uses pull_request_target and never reads or checks out the PR head', () => {
    assert.ok(!/pull_request_target/.test(WF), 'pull_request_target is forbidden here');
    assert.ok(!/pull_request\.head/.test(WF), 'never read or check out the PR head');
});

pin('W3 every action is pinned by commit SHA', () => {
    const refs = WF.match(/uses:\s*\S+/g) || [];
    assert.ok(refs.length > 0, 'the lane uses no action at all');
    for (const ref of refs) {
        assert.ok(/@[0-9a-f]{40}\b/.test(ref), 'not SHA-pinned: ' + ref);
    }
});

pin('W4 the workflow and the job both declare permissions, and the write is the PR one', () => {
    assert.ok(/^permissions:\n {2}contents: read/m.test(WF), 'no workflow-level permissions block');
    const job = WF.slice(WF.indexOf('  gate:'));
    assert.ok(/pull-requests: write/.test(job), 'the job must declare pull-requests: write');
    assert.ok(!/write-all/.test(WF), 'write-all is never allowed');
});

pin('W5 no GitHub expression is interpolated into a run block', () => {
    for (const block of WF.split(/\n\s+(?:- )?run:\s*/).slice(1)) {
        const body = block.split(/\n\s+- name:/)[0];
        assert.ok(!/\$\{\{/.test(body), 'context values reach the shell through env: ' + body.slice(0, 60));
    }
});

pin('W6 the lane is bounded and only gates a green PR run', () => {
    assert.ok(/timeout-minutes:\s*\d+/.test(WF), 'no timeout-minutes');
    assert.ok(/workflow_run\.conclusion == 'success'/.test(WF), 'the lane does not require a green run');
});

pin('W7 the lane runs the gate script this suite grades', () => {
    assert.ok(/node scripts\/security-update-gate\.js/.test(WF), 'the lane does not run the gate script');
    assert.ok(/--pr "\$N"/.test(WF), 'the lane does not pass the PR number');
    assert.ok(/--apply/.test(WF), 'the lane never asks for the merge');
});

pin('W8 auto-merge is ENABLED, never performed (it cannot beat the checks)', () => {
    const src = fs.readFileSync(path.join(ROOT, 'scripts', 'security-update-gate.js'), 'utf8');
    assert.ok(/'merge'.*'--auto'|--auto/.test(src), 'the script must enable auto-merge');
    assert.ok(!/--admin/.test(src) && !/--admin/.test(WF), '--admin would bypass the required checks');
    assert.ok(/pr', 'merge'/.test(src), 'the script has no merge call at all');
});

console.log('=== dependabot security auto-merge: ' + passed + ' passed, ' + failed + ' failed ===');
process.exit(failed ? 1 : 0);
