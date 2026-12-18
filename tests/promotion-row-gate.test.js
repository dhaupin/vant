#!/usr/bin/env node
/**
 * A promotion could not pass its own row gate (round 186).
 *
 * THE GAP, measured on promotion PR #756 (axolotl -> staging, 302 commits):
 *
 *   `ci` failed with ~40 `UNCLASSIFIED lib/<module>.js` findings and a
 *   `SENSITIVE-GAP-TOUCHED lib/backup.js`. Nothing was wrong with the code:
 *   the row gate diffed the PR against its OWN base
 *   (`git diff origin/staging...HEAD`), and `staging` lags `axolotl` by 302
 *   commits, so every module in the tree read as "changed by this PR".
 *
 * The gate's question is "what does this CHANGE introduce". For a promotion
 * that is what `axolotl` (the reviewed tip) does not already carry - a module
 * that landed on axolotl months ago was gated when it landed. The workflow now
 * diffs a `staging`/`main` PR against `origin/axolotl`, and falls back to the PR
 * base when axolotl is not an ancestor of HEAD (a hotfix promotion), which is
 * the conservative direction.
 *
 * Pins 1-3 grade the workflow text (the shape); pin 4 grades the shell rule
 * itself in a throwaway repo (the behaviour), so a future edit that keeps the
 * words but loses the logic still fails.
 *
 * Run: node tests/promotion-row-gate.test.js
 */

'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const results = { passed: 0, failed: 0 };

function test(name, fn) {
    try {
        const r = fn();
        if (r === true || (r && r.success)) { results.passed++; console.log(`  \u2713 ${name}`); }
        else { results.failed++; console.log(`  \u2717 ${name}: ${(r && r.error) || 'assertion failed'}`); }
    } catch (e) { results.failed++; console.log(`  \u2717 ${name}: ${e.message}`); }
}

const workflow = fs.readFileSync(path.join(ROOT, '.github', 'workflows', 'test.yml'), 'utf8');
const stepStart = workflow.indexOf('Adversarial row gate');
const step = stepStart === -1 ? '' : workflow.slice(stepStart, workflow.indexOf('- name:', stepStart + 10));

console.log('\n\ud83d\udeaa  PROMOTION ROW GATE (round 186)\n');

test('the row gate still runs the gate script (no bypass)', () => {
    if (!step) return { success: false, error: 'the row-gate step is gone from .github/workflows/test.yml' };
    if (!/node scripts\/adversarial-row-gate\.js --files-from changed-lib\.txt/.test(step)) {
        return { success: false, error: 'the step no longer runs the gate script' };
    }
    return { success: true };
});

test('the default diff base is still the PR base', () => {
    if (!/DIFF_BASE="origin\/\$BASE_REF"/.test(step)) {
        return { success: false, error: 'the PR base is no longer the default diff base' };
    }
    return { success: true };
});

test('a promotion diffs against the reviewed tip, with a conservative fallback', () => {
    if (!/BASE_REF" = "staging"[\s\S]*BASE_REF" = "main"/.test(step)) {
        return { success: false, error: 'the promotion bases (staging, main) are not named' };
    }
    if (!/git merge-base --is-ancestor origin\/axolotl HEAD/.test(step)) {
        return { success: false, error: 'the axolotl fallback is not guarded by an ancestry check' };
    }
    if (!/DIFF_BASE=origin\/axolotl/.test(step)) {
        return { success: false, error: 'the step never selects origin/axolotl as the diff base' };
    }
    return { success: true };
});

test('the shell rule, graded in a throwaway repo: tip-diff empty, base-diff wholesale', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vant-promo-gate-'));
    const git = (args, env) => execFileSync('git', args, {
        cwd: dir, encoding: 'utf8', timeout: 30000,
        env: { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t', ...env }
    }).trim();
    try {
        git(['init', '-q', '-b', 'staging']);
        fs.mkdirSync(path.join(dir, 'lib'), { recursive: true });
        fs.writeFileSync(path.join(dir, 'lib', 'old.js'), '// reviewed long ago\n');
        git(['add', '-A']); git(['commit', '-qm', 'staging tip']);
        git(['checkout', '-q', '-b', 'axolotl']);
        fs.writeFileSync(path.join(dir, 'lib', 'new.js'), '// landed, reviewed, on axolotl\n');
        git(['add', '-A']); git(['commit', '-qm', 'axolotl adds a module']);
        git(['checkout', '-q', '-b', 'promote/axolotl-to-staging']);

        // The CI clones with remote-tracking refs; recreate them locally.
        git(['update-ref', 'refs/remotes/origin/staging', git(['rev-parse', 'staging'])]);
        git(['update-ref', 'refs/remotes/origin/axolotl', git(['rev-parse', 'axolotl'])]);
        const againstBaseRef = git(['diff', '--name-only', 'origin/staging...HEAD', '--', 'lib/*.js']).split('\n').filter(Boolean);
        const againstTip = git(['diff', '--name-only', 'origin/axolotl...HEAD', '--', 'lib/*.js']).split('\n').filter(Boolean);

        if (againstBaseRef.length !== 1 || againstBaseRef[0] !== 'lib/new.js') {
            return { success: false, error: 'the base diff did not list the whole tree: ' + JSON.stringify(againstBaseRef) };
        }
        if (againstTip.length !== 0) {
            return { success: false, error: 'the tip diff was not empty for an identical promotion: ' + JSON.stringify(againstTip) };
        }
        // And the rule keeps its teeth: a module the tip does NOT carry still shows.
        fs.writeFileSync(path.join(dir, 'lib', 'hotfix.js'), '// after the tip\n');
        git(['add', '-A']); git(['commit', '-qm', 'unreviewed addition']);
        const afterHotfix = git(['diff', '--name-only', 'origin/axolotl...HEAD', '--', 'lib/*.js']).split('\n').filter(Boolean);
        if (afterHotfix.length !== 1 || afterHotfix[0] !== 'lib/hotfix.js') {
            return { success: false, error: 'a post-tip module slipped past the gate: ' + JSON.stringify(afterHotfix) };
        }
        return { success: true };
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

console.log('\n  === promotion row gate: ' + results.passed + ' passed, ' + results.failed + ' failed ===');
process.exit(results.failed ? 1 : 0);
