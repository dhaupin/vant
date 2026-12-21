#!/usr/bin/env node
/**
 * Dependabot's base lane (vant#715).
 *
 * THE ISSUE says `.github/dependabot.yml` targets `staging`, so a merged
 * dependency PR moves staging ahead of main and the ff-only mirror refuses the
 * push. MEASURED ON THIS TREE: that premise does not reproduce here. All 7
 * updates target `axolotl`, none targets `staging`, and `staging-ff-sync.yml`
 * only ever pushes `origin/main:refs/heads/staging` (a fast-forward from main).
 *
 * WHY THE BASE STAYS `axolotl` AND NOT `main` OR `staging`:
 *   - `axolotl` is the dev branch. A merge there never touches `staging`, so
 *     the mirror's invariant (staging is an ancestor of main) is untouched.
 *   - `staging` is the promotion lane. The mirror fast-forwards it FROM main,
 *     so a merge into staging is exactly the non-fast-forward the mirror
 *     refuses; that is the failure the issue describes, and it is why the base
 *     is not staging.
 *   - `main` lags the dev branch by design. AGENTS.md records the 2026-12-01
 *     sweep: every PR computed against main arrived stale (#413-#421), and the
 *     fix was `target-branch: axolotl`. Moving back to main would reintroduce a
 *     measured tax, not fix one.
 *
 * DISCRIMINATION, stated honestly: the real config already sits on the safe
 * base, so D1/D2/D7 pass before this change too. D3 is the pin this change
 * adds - the gate must name the MIRROR reason when a base is `staging` (before
 * the wording change it only said "AGENTS.md branch flow"). D4/D6 are the
 * behavioural halves: an explicit `main` or an omitted base (the default) must
 * still refuse. D5 is the control that an `axolotl` base passes.
 *
 * Run: node tests/dependabot-lane.test.js
 */

'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const POSTURE = require(path.join(ROOT, 'scripts', 'ci-workflow-posture.js'));

let pass = 0, fail = 0;
const ok = (name, cond, extra) => {
    if (cond) { pass++; console.log('  \u2713 ' + name); }
    else { fail++; console.log('  \u2717 ' + name + (extra ? ' :: ' + String(extra).slice(0, 300) : '')); }
};

const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
const DEPS = read('.github/dependabot.yml');
const SYNC = read('.github/workflows/staging-ff-sync.yml');
const entries = POSTURE.dependabotEntries(DEPS);

/** A dependabot entry with one base (or none when `base` is null). */
function depsFixture(base) {
    const lines = [
        'version: 2',
        'updates:',
        '  - package-ecosystem: npm',
        '    directory: /'
    ];
    if (base) lines.push('    target-branch: ' + base);
    lines.push(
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
    );
    return lines.join('\n');
}

/** Run the gate over a throwaway tree and answer the DEP-BASE rule. */
function depBase(base) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dep-lane-'));
    try {
        const wf = path.join(dir, 'workflows');
        fs.mkdirSync(wf);
        fs.writeFileSync(path.join(dir, 'dependabot.yml'), depsFixture(base));
        fs.writeFileSync(path.join(dir, 'SECURITY.md'), '# Security\n\n<!-- ci-secrets -->\n| workflow | job | secret | why it is needed |\n|----------|-----|--------|------------------|\n<!-- /ci-secrets -->\n');
        const report = POSTURE.audit({
            workflows: wf,
            dependabot: path.join(dir, 'dependabot.yml'),
            inventory: path.join(dir, 'SECURITY.md')
        });
        if (report.io) throw new Error(report.io);
        return report.rules.find((r) => r.id === 'DEP-BASE') || { ok: false, findings: ['rule not evaluated'] };
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
}

console.log('\n\ud83d\udd01 DEPENDABOT BASE LANE (#715)\n');

// ------------------------------------------------------------------ D1 ---
// The measured config: 7 entries, every one on the dev branch.
ok('D1 the real config has 7 updates and every base is `axolotl`',
    entries.length === 7 && entries.every((e) => e.targetBranch === 'axolotl'),
    JSON.stringify(entries.map((e) => ({ eco: e.ecosystem, dir: e.directory, base: e.targetBranch }))));

// ------------------------------------------------------------------ D2 ---
// The two branches the mirror cannot accept, named explicitly.
ok('D2 no update targets `staging` (the mirror lane) or `main` (the lagging default)',
    entries.every((e) => e.targetBranch !== 'staging' && e.targetBranch !== 'main'),
    JSON.stringify(entries.filter((e) => e.targetBranch === 'staging' || e.targetBranch === 'main')));

// ------------------------------------------------------------------ D3 ---
// A `staging` base must be refused for the MIRROR reason, not a generic one.
const staging = depBase('staging');
ok('D3 a `staging` base is refused and the finding names the mirror',
    staging.ok === false && /mirror/.test(staging.findings.join(' ')) && /staging/.test(staging.findings.join(' ')),
    staging.findings.join(' | '));

// ------------------------------------------------------------------ D4 ---
const main = depBase('main');
ok('D4 an explicit `main` base is refused for the stale-bump reason',
    main.ok === false && /lags|stale/.test(main.findings.join(' ')),
    main.findings.join(' | '));

// ------------------------------------------------------------------ D5 ---
const dev = depBase('axolotl');
ok('D5 CONTROL: an `axolotl` base passes DEP-BASE', dev.ok === true, dev.findings.join(' | '));

// ------------------------------------------------------------------ D6 ---
// Omitting the line is not "let it default": the default is main.
const omitted = depBase(null);
ok('D6 an omitted base (which defaults to main) is refused',
    omitted.ok === false && /default branch/.test(omitted.findings.join(' ')),
    omitted.findings.join(' | '));

// ------------------------------------------------------------------ D7 ---
// The invariant the base choice protects: the mirror only fast-forwards.
// Scope the flag check to the PUSH LINES: the file's prose names
// `gh pr merge --delete-branch`, which is not a git push flag.
const pushLines = SYNC.split('\n').filter((l) => /git push origin origin\/main:refs\/heads\/staging/.test(l));
ok('D7 the staging mirror pushes main to staging as a fast-forward only',
    pushLines.length >= 1
    && pushLines.every((l) => !/--force|--delete|\+refs\/heads\/staging/.test(l))
    && /git fetch -q origin main/.test(SYNC),
    pushLines.length ? pushLines.join(' | ') : 'the ff-only push line is gone');

// ------------------------------------------------------------------ D8 ---
// The whole real tree, scoped to this rule.
const real = POSTURE.audit({
    workflows: path.join(ROOT, '.github', 'workflows'),
    dependabot: path.join(ROOT, '.github', 'dependabot.yml'),
    inventory: path.join(ROOT, '.github', 'SECURITY.md')
});
const realBase = real.rules.find((r) => r.id === 'DEP-BASE');
ok('D8 the real tree passes DEP-BASE', !!realBase && realBase.ok === true,
    realBase ? realBase.findings.join(' | ') : 'rule not evaluated');

// ------------------------------------------------------------------ D9 ---
// (#715 part 1) A docs change is graded on the PULL REQUEST, not only after the
// merge. Measured before this pin: `triggersOf(docs.yml)` was [push,
// workflow_dispatch], so a broken page was first seen on a branch that already
// carried it.
const DOCS = read('.github/workflows/docs.yml');
const docsTriggers = POSTURE.triggersOf(DOCS);
const prAt = DOCS.indexOf('  pull_request:');
const prBlock = prAt < 0 ? '' : DOCS.slice(prAt, DOCS.indexOf('  workflow_dispatch:', prAt));
ok('D9 the docs lane runs on pull_request over docs/** and its own file',
    docsTriggers.indexOf('pull_request') !== -1
    && /branches:\s*\[main, staging, axolotl\]/.test(prBlock)
    && /paths:\s*\['docs\/\*\*', '\.github\/workflows\/docs\.yml'\]/.test(prBlock),
    JSON.stringify(docsTriggers) + ' :: ' + prBlock.replace(/\n/g, ' '));

// ----------------------------------------------------------------- D10 ---
// The new trigger must not become a publish path. The file owns NO deploy step:
// it calls the pinned lane, whose deploy job gates to main from inside. A PR
// builds the battery and stops.
ok('D10 the PR build cannot publish: no deploy step here, the pinned lane holds it',
    /uses:\s*dhaupin\/freestruct\/\.github\/workflows\/docs-lane\.yml@[0-9a-f]{40}/.test(DOCS)
    && !/actions\/deploy-pages|gh-pages|pages deploy/.test(DOCS)
    && /branches: \[main, staging, axolotl\]\n\s{4}paths: \['docs\/\*\*'/.test(DOCS),
    'the push trigger or the pinned lane call changed');

// ----------------------------------------------------------------- D11 ---
// (T1053) The TypeScript major is ignored because a PEER forbids it, and the
// ignore must not outlive that fact. If @typescript-eslint ever widens its peer
// range to admit typescript 7, this pin fails and the ignore row is removed in
// the same change - a suppression with no expiry is how a real upgrade gets
// forgotten for a year.
const DEPENDABOT = read('.github/dependabot.yml');
const tsPeer = (() => {
    try {
        const pkg = JSON.parse(read('node_modules/@typescript-eslint/parser/package.json'));
        return (pkg.peerDependencies && pkg.peerDependencies.typescript) || null;
    } catch (e) { return null; }
})();
const admits7 = (() => {
    if (!tsPeer) return null; // not installed: nothing to grade (the CI install decides)
    // An EXCLUSIVE upper bound is the only thing that can forbid a major: `<6.1.0`
    // admits every 6.x and no 7.x, so the bound's major must exceed 7 to admit it.
    const upper = /<\s*(\d+)(?:\.(\d+))?/.exec(tsPeer);
    if (upper) return Number(upper[1]) > 7;
    const caret = /^\^(\d+)/.exec(tsPeer);
    if (caret) return Number(caret[1]) >= 7;
    return /^>=?\s*\d+$/.test(tsPeer.trim()) ? true : null;
})();
ok('D11 the typescript major ignore exists while a peer forbids it',
    /ignore:\s*\n\s*- dependency-name: "typescript"\s*\n\s*update-types: \["version-update:semver-major"\]/.test(DEPENDABOT)
    && admits7 !== true,
    'peer=' + tsPeer + ' admits7=' + admits7
    + (admits7 === true ? ' - typescript-eslint now admits TS 7: remove the ignore row' : ''));

console.log('\n--- RESULTS ---');
console.log('  Passed:  ' + pass);
console.log('  Failed:  ' + fail);
process.exit(fail > 0 ? 1 : 0);
