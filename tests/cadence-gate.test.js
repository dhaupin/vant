#!/usr/bin/env node
/**
 * Cadence gate (vant#553) - `node tests/cadence-gate.test.js`
 *
 * THE GAP, measured before this suite existed: nothing read the branch flow.
 * A PR against `main`, a PR into `staging` from a work branch, a commit subject
 * with no round prefix, and a `lib/` change with no CHANGELOG entry all passed
 * every lane. `scripts/cadence.js` did not exist, so the four cases below had no
 * verdict at all - the honest pre-fix number is "0 of 4 refused", not "green".
 *
 * DISCRIMINATION, stated honestly. The script is new, so a pin that calls it
 * cannot fail "pre-fix" - there is nothing to fail against. What this suite CAN
 * prove is that the rules discriminate: C14 runs the real CLI against a real git
 * fixture and refuses it, then C15 adds the two files and the same CLI passes,
 * which rules out a constant refusal. C7/C8 rule out a constant pass. The pure
 * pins (C1-C13) grade the rule table that the CLI delegates to.
 *
 * The suite also pins the two escapes: each label skips exactly one half, and an
 * unknown label skips nothing. A typo must not read as an override.
 *
 * Run: node tests/cadence-gate.test.js
 */

'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnCollect } = require('./_child');
const cadence = require('../scripts/cadence');

const ROOT = path.resolve(__dirname, '..');
const SCRIPT = path.join(ROOT, 'scripts', 'cadence.js');

let pass = 0, fail = 0;
function ok(name, cond, extra) {
    if (cond) { pass++; console.log('  \u2713 ' + name); }
    else { fail++; console.log('  \u2717 ' + name + (extra ? ' :: ' + String(extra).slice(0, 400) : '')); }
}

function rules(findings) {
    return findings.map((f) => f.rule).sort().join(',');
}

function hasMessage(findings, re) {
    return findings.some((f) => re.test(f.message));
}

/** A good PR: the control every refusal is measured against. */
function goodPr(over) {
    return Object.assign({
        eventName: 'pull_request',
        baseRef: 'axolotl',
        headRef: 'agent-me/thing',
        files: ['lib/thing.js', 'CHANGELOG.md', 'AGENTS.md'],
        subjects: ['agent-me: change a thing'],
        labels: []
    }, over || {});
}

(async () => {
    console.log('\n\u23f1  CADENCE GATE (#553)\n');

    // ------------------------------------------------------------- BASE ---
    {
        const f = cadence.cadenceFindings(goodPr({ baseRef: 'main' }));
        ok('C1 a PR against main is refused and names the fast-forward promotion',
            rules(f) === 'BASE' && hasMessage(f, /fast-forward push from `staging`/) && hasMessage(f, /main/),
            JSON.stringify(f));
    }
    {
        const f = cadence.cadenceFindings(goodPr());
        ok('C2 CONTROL: a well-formed PR into axolotl is silent', f.length === 0, JSON.stringify(f));
    }
    {
        const work = cadence.cadenceFindings(goodPr({ baseRef: 'staging', headRef: 'agent-me/thing' }));
        const fromMain = cadence.cadenceFindings(goodPr({ baseRef: 'staging', headRef: 'main' }));
        const labelled = cadence.cadenceFindings(goodPr({ baseRef: 'staging', headRef: 'agent-me/thing', labels: ['promotion'] }));
        ok('C3 staging takes a promotion (head main, or the label) and refuses a work head',
            rules(work) === 'BASE' && fromMain.length === 0 && labelled.length === 0,
            JSON.stringify({ work, fromMain, labelled }));
    }
    {
        const weird = cadence.cadenceFindings(goodPr({ baseRef: 'develop' }));
        const empty = cadence.cadenceFindings(goodPr({ baseRef: '' }));
        ok('C4 an unknown base and an empty base both refuse, and the message names the flow',
            rules(weird) === 'BASE' && rules(empty) === 'BASE' && hasMessage(weird, /axolotl/),
            JSON.stringify({ weird, empty }));
    }

    // ---------------------------------------------------- CHANGELOG / MEMORY ---
    {
        const missing = cadence.cadenceFindings(goodPr({ files: ['lib/thing.js', 'AGENTS.md'] }));
        const present = cadence.cadenceFindings(goodPr({ files: ['lib/thing.js', 'CHANGELOG.md', 'AGENTS.md'] }));
        ok('C5 a lib/ change with no CHANGELOG entry refuses; adding the entry clears it',
            rules(missing) === 'CHANGELOG' && present.length === 0 && hasMessage(missing, /lint:changelog/),
            JSON.stringify({ missing, present }));
    }
    {
        const missing = cadence.cadenceFindings(goodPr({ files: ['lib/thing.js', 'CHANGELOG.md'] }));
        const present = cadence.cadenceFindings(goodPr());
        ok('C6 a behaviour change with no AGENTS.md entry refuses; adding it clears it',
            rules(missing) === 'MEMORY' && present.length === 0,
            JSON.stringify({ missing, present }));
    }
    {
        const f = cadence.cadenceFindings(goodPr({ files: ['lib/thing.js'], labels: ['no-memory'] }));
        ok('C7 no-memory skips the memory half and keeps the changelog half',
            rules(f) === 'CHANGELOG', JSON.stringify(f));
    }
    {
        const f = cadence.cadenceFindings(goodPr({ files: ['lib/thing.js'], labels: ['no-changelog'] }));
        ok('C8 no-changelog skips the changelog half and keeps the memory half',
            rules(f) === 'MEMORY', JSON.stringify(f));
    }
    {
        const f = cadence.cadenceFindings(goodPr({ files: ['lib/thing.js'], labels: ['no-memry', 'skip-cadence'] }));
        ok('C9 an unknown label skips nothing - a typo is not an override',
            rules(f) === 'CHANGELOG,MEMORY', JSON.stringify(f));
    }
    {
        const scriptsOnly = cadence.cadenceFindings(goodPr({ files: ['scripts/x.js', 'CHANGELOG.md'] }));
        const libOnly = cadence.cadenceFindings(goodPr({ files: ['lib/x.js', 'CHANGELOG.md'] }));
        ok('C10 scripts/ needs the changelog but not the memory edit, and lib/ needs both',
            scriptsOnly.length === 0 && rules(libOnly) === 'MEMORY',
            JSON.stringify({ scriptsOnly, libOnly }));
    }
    {
        const docsOnly = cadence.cadenceFindings(goodPr({ files: ['docs/security/x.md'] }));
        ok('C11 CONTROL: a docs-only PR needs neither file - the gate is not a blanket refusal',
            docsOnly.length === 0, JSON.stringify(docsOnly));
    }

    // ------------------------------------------------------------- PREFIX ---
    {
        const cases = [
            ['agent-axolotl: change a thing', true],
            ['fix: repair the door', true],
            ['chore(ci): pin an action', true],
            ['deps: bump the npm-minor-patch group', true],
            ['docs: explain the lane', true],
            ['test: cover the gate', true],
            ['release: cut the next checkpoint', true],
            ["Merge branch 'axolotl' into staging", true],
            ['update stuff', false],
            ['wip: half done', false],
            ['fixup! agent-me: change a thing', false],
            ['agent-me: wip', false]
        ];
        const wrong = [];
        for (const [subject, expected] of cases) {
            const f = cadence.cadenceFindings(goodPr({ subjects: [subject] }));
            const accepted = !f.some((x) => x.rule === 'PREFIX');
            if (accepted !== expected) wrong.push(subject + ' -> ' + (accepted ? 'accepted' : 'refused'));
        }
        ok('C12 every prefix is graded, a WIP mark refuses, a merge subject is exempt', wrong.length === 0, wrong.join('; '));
    }
    {
        const f = cadence.cadenceFindings(goodPr({
            headRef: 'dependabot/npm_and_yarn/web/home/x',
            subjects: ['Bump x from 1.0.0 to 1.0.1']
        }));
        const empty = cadence.cadenceFindings(goodPr({ headRef: 'dependabot/docker/x', subjects: [] }));
        ok('C12b a dependabot branch is not graded on the bot\'s subject or its empty range',
            !f.some((x) => x.rule === 'PREFIX') && empty.length === 0,
            JSON.stringify({ f, empty }));
    }
    {
        const f = cadence.cadenceFindings(goodPr({ subjects: [] }));
        ok('C13 an empty commit range is a finding, not a pass (a stale base reads as drift)',
            rules(f) === 'PREFIX', JSON.stringify(f));
    }
    {
        const f = cadence.cadenceFindings(goodPr({ eventName: 'push' }));
        ok('C14 a push event is out of scope: no base, no PR rules',
            f.length === 0, JSON.stringify(f));
    }

    // ----------------------------------------------------------------- CLI ---
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vant-cadence-'));
    async function gitIn(args) {
        return spawnCollect('git', args, { cwd: dir, timeoutMs: 20000, label: 'git ' + args[0] });
    }
    async function cli(args) {
        try {
            const r = await spawnCollect(process.execPath, [SCRIPT, '--event=pull_request'].concat(args), {
                cwd: dir,
                timeoutMs: 20000,
                label: 'cadence'
            });
            return { code: 0, out: r.stdout + r.stderr };
        } catch (e) {
            return { code: e.code === undefined ? e.code : e.code, out: String(e.stdout || '') + String(e.stderr || '') };
        }
    }

    try {
        await gitIn(['init', '-q']);
        fs.writeFileSync(path.join(dir, 'README.md'), 'fixture\n');
        await gitIn(['add', '.']);
        await gitIn(['-c', 'user.email=f@example.com', '-c', 'user.name=f', 'commit', '-qm', 'agent-fixture: base']);
        await gitIn(['branch', 'base']);

        fs.mkdirSync(path.join(dir, 'lib'), { recursive: true });
        fs.writeFileSync(path.join(dir, 'lib', 'thing.js'), 'module.exports = 1;\n');
        await gitIn(['add', '.']);
        await gitIn(['-c', 'user.email=f@example.com', '-c', 'user.name=f', 'commit', '-qm', 'agent-fixture: change lib']);

        const refused = await cli(['--base=axolotl', '--head=agent-fixture/x', '--git-base=base', '--labels=']);
        ok('C15 the real CLI refuses a lib/ change with no changelog and no memory entry',
            refused.code === 1 && /CADENCE: FAIL/.test(refused.out) && /CHANGELOG/.test(refused.out) && /MEMORY/.test(refused.out),
            refused.code + ' ' + refused.out.slice(0, 300));

        fs.writeFileSync(path.join(dir, 'CHANGELOG.md'), '## 0.8.6\n\n### Added\n\n- a thing\n');
        fs.writeFileSync(path.join(dir, 'AGENTS.md'), '# agents\n');
        await gitIn(['add', '.']);
        await gitIn(['-c', 'user.email=f@example.com', '-c', 'user.name=f', 'commit', '-qm', 'agent-fixture: write the entry and the memory']);

        const accepted = await cli(['--base=axolotl', '--head=agent-fixture/x', '--git-base=base', '--labels=']);
        ok('C16 the same CLI passes once the two files land (it is not a constant refusal)',
            accepted.code === 0 && /CADENCE: PASS/.test(accepted.out),
            accepted.code + ' ' + accepted.out.slice(0, 300));

        const json = await cli(['--base=axolotl', '--head=agent-fixture/x', '--git-base=base', '--labels=', '--json']);
        let parsed = null;
        try { parsed = JSON.parse(json.out); } catch (e) { parsed = null; }
        ok('C17 --json answers the same verdict as data',
            json.code === 0 && parsed && parsed.findings.length === 0 && parsed.files === 3 && parsed.base === 'axolotl',
            json.out.slice(0, 300));

        const skipped = await cli(['--base=axolotl', '--head=agent-fixture/x', '--git-base=base', '--labels=no-memory,no-changelog']);
        ok('C18 the CLI says out loud which halves a label skipped',
            skipped.code === 0 && /skipping .* by label/.test(skipped.out),
            skipped.out.slice(0, 300));

        const unmeasurable = await cli(['--base=axolotl', '--head=agent-fixture/x', '--git-base=does-not-exist', '--labels=']);
        ok('C19 an unresolvable base exits 2 and says how to fix it (never a silent pass)',
            unmeasurable.code === 2 && /CANNOT MEASURE/.test(unmeasurable.out) && /git fetch/.test(unmeasurable.out),
            unmeasurable.code + ' ' + unmeasurable.out.slice(0, 300));

        // A shallow checkout cuts history at the base, so every older commit
        // reads as head-only: one shallow fetch in CI produced 1646 PREFIX
        // findings against a clean PR. Refuse to measure instead.
        const shallowDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vant-cadence-shallow-'));
        try {
            await spawnCollect('git', ['clone', '-q', '--depth=1', 'file://' + dir, shallowDir], {
                cwd: os.tmpdir(), timeoutMs: 20000, label: 'git clone --depth=1'
            });
            let shallow;
            try {
                const r = await spawnCollect(process.execPath,
                    [SCRIPT, '--event=pull_request', '--base=axolotl', '--head=agent-fixture/x', '--git-base=HEAD', '--labels='],
                    { cwd: shallowDir, timeoutMs: 20000, label: 'cadence shallow' });
                shallow = { code: 0, out: r.stdout + r.stderr };
            } catch (e) {
                shallow = { code: e.code, out: String(e.stdout || '') + String(e.stderr || '') };
            }
            ok('C21 a shallow checkout is unmeasurable, not thousands of false findings',
                shallow.code === 2 && /CANNOT MEASURE/.test(shallow.out) && /shallow/.test(shallow.out),
                shallow.code + ' ' + shallow.out.slice(0, 300));
        } finally {
            fs.rmSync(shallowDir, { recursive: true, force: true });
        }
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }

    // ------------------------------------------------------ the skip table ---
    {
        const halves = cadence.skippedHalves(['no-memory', 'promotion']);
        ok('C20 skippedHalves names only the two documented halves',
            halves.length === 1 && halves[0] === 'MEMORY', JSON.stringify(halves));
    }

    console.log('\n--- RESULTS ---');
    console.log('  Passed:  ' + pass);
    console.log('  Failed:  ' + fail);
    process.exit(fail > 0 ? 1 : 0);
})();
