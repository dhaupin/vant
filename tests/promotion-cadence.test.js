#!/usr/bin/env node
/**
 * The cadence gate re-graded 302 already-merged commits (round 186).
 *
 * THE GAP, measured on promotion PR #756 (axolotl -> staging):
 *
 *   `ci` failed with `CADENCE: FAIL (70 findings)`, every one of them a PREFIX
 *   finding against a commit that landed months ago ("Add Agora dashboard
 *   page...", "web: pin Pairing and Guests..."). The PREFIX rule grades what a
 *   PR INTRODUCES, and the promotion's range (`staging..HEAD`) is the whole 302
 *   commits behind the promotion - history that was subject-graded when its own
 *   PRs landed on `axolotl`. A promotion could therefore never pass, and the
 *   remedy the finding asks for (renaming 302 merged commits) is not one.
 *
 * The script now grades a `staging`/`main` PR's subjects against the reviewed
 * tip (`origin/axolotl`, overridable with `--prefix-base`), guarded by an
 * ancestry check; a hotfix promotion (no reviewed tip in the range) keeps the
 * full range, which is the conservative direction. The FILE list stays on the PR
 * base - a promotion's own diff is the whole delta, which is what the changelog
 * and code-touch rules should see.
 *
 * Pins 1-3 grade the behaviour in a throwaway repo (the rule itself); pin 4 is
 * the control that the rule keeps its teeth on an ordinary work PR.
 *
 * Run: node tests/promotion-cadence.test.js
 */

'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const CADENCE = path.join(ROOT, 'scripts', 'cadence.js');
const results = { passed: 0, failed: 0 };

function test(name, fn) {
    try {
        const r = fn();
        if (r === true || (r && r.success)) { results.passed++; console.log(`  \u2713 ${name}`); }
        else { results.failed++; console.log(`  \u2717 ${name}: ${(r && r.error) || 'assertion failed'}`); }
    } catch (e) { results.failed++; console.log(`  \u2717 ${name}: ${e.message}`); }
}

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vant-promo-cadence-'));
process.once('exit', () => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch (e) { /* best effort */ } });

function git(args) {
    return execFileSync('git', args, {
        cwd: dir, encoding: 'utf8', timeout: 30000,
        env: {
            ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t',
            GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t'
        }
    }).trim();
}

function write(rel, body) {
    const p = path.join(dir, rel);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, body);
}

function commit(message) {
    git(['add', '-A']);
    git(['commit', '-qm', message]);
}

function cadenceIn(cwd, args) {
    try {
        const out = execFileSync(process.execPath, [CADENCE, ...args], {
            cwd, encoding: 'utf8', timeout: 60000, env: { ...process.env, GITHUB_EVENT_NAME: 'pull_request', GITHUB_EVENT_PATH: '' }
        });
        return { code: 0, out };
    } catch (e) {
        return { code: e.status === undefined ? 2 : e.status, out: (e.stdout || '') + (e.stderr || '') };
    }
}

function cadence(args) {
    return cadenceIn(dir, args);
}

console.log('\n\ud83e\udd9e  PROMOTION CADENCE (round 186)\n');

// staging -> axolotl (three landed commits, none of them prefixed: the policy
// postdates them) -> the promotion branch, which is the axolotl tip.
git(['init', '-q', '-b', 'staging']);
write('docs/start.md', 'start\n');
commit('Initial docs');
git(['checkout', '-q', '-b', 'axolotl']);
write('docs/a.md', 'a\n'); commit('Add Agora dashboard page, Tools explorer upgrades, and coverage map');
write('docs/b.md', 'b\n'); commit('web: pin Pairing and Guests operator-seat gate');
write('docs/c.md', 'c\n'); commit('Fix operator flows and cover dashboard modules under the operator seat');
git(['checkout', '-q', '-b', 'promote/axolotl-to-staging']);

test('a promotion grades its subjects against the reviewed tip (no findings)', () => {
    const r = cadence(['--base=staging', '--head=promote/axolotl-to-staging',
        '--git-base=staging', '--prefix-base=axolotl', '--labels=promotion']);
    if (r.code !== 0) return { success: false, error: 'the promotion still fails: ' + r.out.split('\n').slice(0, 4).join(' | ') };
    if (/PREFIX/.test(r.out)) return { success: false, error: 'a PREFIX finding survived: ' + r.out.slice(0, 300) };
    return { success: true };
});

test('the same promotion without a reviewed tip keeps the full range (conservative)', () => {
    const r = cadence(['--base=staging', '--head=promote/axolotl-to-staging',
        '--git-base=staging', '--prefix-base=does-not-exist', '--labels=promotion']);
    if (r.code !== 1) return { success: false, error: 'a promotion with no reviewed tip passed: ' + r.out.slice(0, 300) };
    if (!/PREFIX/.test(r.out)) return { success: false, error: 'the fallback produced no PREFIX findings' };
    return { success: true };
});

test('a commit the reviewed tip does not carry is still graded', () => {
    write('docs/d.md', 'd\n');
    commit('Add an unprefixed thing after the tip');
    const r = cadence(['--base=staging', '--head=promote/axolotl-to-staging',
        '--git-base=staging', '--prefix-base=axolotl', '--labels=promotion']);
    if (r.code !== 1) return { success: false, error: 'a post-tip unprefixed commit slipped through: ' + r.out.slice(0, 300) };
    if (!/Add an unprefixed thing after the tip/.test(r.out)) {
        return { success: false, error: 'the finding did not name the post-tip commit: ' + r.out.slice(0, 300) };
    }
    return { success: true };
});

test('control: a work PR into axolotl still grades every commit it carries', () => {
    const r = cadence(['--base=axolotl', '--head=promote/axolotl-to-staging', '--git-base=axolotl']);
    if (r.code !== 1) return { success: false, error: 'an unprefixed work commit passed: ' + r.out.slice(0, 300) };
    if (!/Add an unprefixed thing after the tip/.test(r.out)) {
        return { success: false, error: 'the work-PR range did not include the commit: ' + r.out.slice(0, 300) };
    }
    return { success: true };
});

// The #793 topology: `staging` received a commit AFTER `axolotl` branched, so
// GitHub's merge ref (a merge of the head into the base) contains a commit the
// head never carried. Grading the reviewed tip alone reports that base-side
// commit as something the promotion introduces.
test('a promotion is not graded on a commit the BASE introduced (vant#793)', () => {
    const d2 = fs.mkdtempSync(path.join(os.tmpdir(), 'vant-promo-base-'));
    process.once('exit', () => { try { fs.rmSync(d2, { recursive: true, force: true }); } catch (e) { /* best effort */ } });
    const g = (args) => execFileSync('git', args, {
        cwd: d2, encoding: 'utf8', timeout: 30000,
        env: { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' }
    }).trim();
    const w = (rel, body) => {
        const p = path.join(d2, rel);
        fs.mkdirSync(path.dirname(p), { recursive: true });
        fs.writeFileSync(p, body);
    };
    const c = (m) => { g(['add', '-A']); g(['commit', '-qm', m]); };

    g(['init', '-q', '-b', 'staging']);
    w('docs/start.md', 'start\n'); c('Initial docs');
    g(['checkout', '-q', '-b', 'axolotl']);
    w('docs/a.md', 'a\n'); c('agent-x: one reviewed commit');
    g(['checkout', '-q', 'staging']);
    w('horcrux/README.md', 'stone\n'); c('horcrux: Cinder, the coreforge OSS engineer stone');
    g(['checkout', '-q', '-b', 'pull-merge', 'axolotl']);
    g(['merge', '-q', '--no-ff', '-m', 'Merge axolotl into staging', 'staging']);

    const r = cadenceIn(d2, ['--base=staging', '--head=axolotl', '--git-base=staging',
        '--prefix-base=axolotl', '--labels=promotion']);
    if (r.code !== 0) return { success: false, error: 'the promotion failed on a base-side commit: ' + r.out.split('\n').slice(0, 4).join(' | ') };
    if (/horcrux/.test(r.out)) return { success: false, error: 'the base-side commit was graded: ' + r.out.slice(0, 300) };
    return { success: true };
});

console.log('\n  === promotion cadence: ' + results.passed + ' passed, ' + results.failed + ' failed ===');
process.exit(results.failed ? 1 : 0);
