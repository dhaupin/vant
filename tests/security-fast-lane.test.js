#!/usr/bin/env node
/**
 * The security fast lane (vant#615).
 *
 * THE GAP, measured on this tree before this suite: `.github/dependabot.yml`
 * already separated advisory-driven updates into a `security-updates` group per
 * entry, and `tests/dependabot-lane.test.js` pinned the base. What did NOT
 * exist was the policy half: no file said that a security update skips the
 * feature queue, nothing named the label a reviewer adds, and no pin compared
 * the fix targets quoted in the docs to the table in `.github/SECURITY.md`. The
 * separation existed; the lane did not.
 *
 * THE RULE: four texts must agree.
 *   - `.github/dependabot.yml`: every entry targets `axolotl` and carries a
 *     `security-updates` group (docker has no routine group by design).
 *   - `CONTRIBUTING.md`: the fast-lane section, the `security` label sentence,
 *     the base, the clock command, and the auto-merge lane it now names
 *     (vant#615 landed after this suite was written: the rule flipped from
 *     "say auto-merge is off" to "name the lane and its fallback").
 *   - `docs/operations/ci.md`: the lane section, the group name, the command.
 *   - `.github/SECURITY.md`: the fix targets the other two quote.
 *
 * DISCRIMINATION, stated honestly. On the real tree every pin passes, because
 * the groups and the base were already right (D1-D8 of the dependabot lane
 * prove that). The discriminating half is the MUTATION block below: each case
 * changes ONE thing in memory and asserts the exact finding appears. So the
 * suite proves the audit can see a removed group, a moved base, a drifted
 * target, a dropped label rule, an auto-merge claim and a dropped clock.
 *
 * Run: node tests/security-fast-lane.test.js
 */

'use strict';

const fs = require('fs');
const path = require('path');
const YAML = require('yaml');

const ROOT = path.resolve(__dirname, '..');

let pass = 0, fail = 0;
function ok(name, cond, extra) {
    if (cond) { pass++; console.log('  \u2713 ' + name); }
    else { fail++; console.log('  \u2717 ' + name + (extra ? ' :: ' + String(extra).slice(0, 400) : '')); }
}

const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

/** The four texts the lane has to keep in step. */
const FILES = {
    dependabot: read('.github/dependabot.yml'),
    contributing: read('CONTRIBUTING.md'),
    security: read('.github/SECURITY.md'),
    ci: read('docs/operations/ci.md')
};

/** The fix target a severity carries in SECURITY.md's response table. */
function fixTarget(securityText, severity) {
    for (const line of securityText.split('\n')) {
        if (!/^\|\s*(Critical|High|Medium|Low)\b/.test(line)) continue;
        if (!new RegExp('^\\|\\s*' + severity + '\\b').test(line)) continue;
        const cells = line.split('|').map((c) => c.trim());
        // | severity | acknowledgement | triage | fix target |
        return cells[4] || null;
    }
    return null;
}

/**
 * Grade the four texts. Answer every finding, never throw: a file that does
 * not parse is a finding about that file.
 * @returns {string[]} findings, empty when the lane is coherent
 */
function audit(files) {
    const f = [];

    let cfg = null;
    try { cfg = YAML.parse(files.dependabot); } catch (e) { f.push('dependabot.yml does not parse: ' + e.message); }
    const updates = (cfg && Array.isArray(cfg.updates)) ? cfg.updates : [];
    if (!updates.length) f.push('dependabot.yml has no updates');

    for (const entry of updates) {
        const where = (entry['package-ecosystem'] || '?') + ' ' + (entry.directory || '?');
        if (entry['target-branch'] !== 'axolotl') {
            f.push(where + ': target-branch is ' + JSON.stringify(entry['target-branch']) + ', not axolotl');
        }
        const groups = entry.groups && typeof entry.groups === 'object' ? Object.entries(entry.groups) : [];
        const hasSec = groups.some(([, g]) => g && g['applies-to'] === 'security-updates');
        if (!hasSec) f.push(where + ': no group with applies-to: security-updates (the fast lane is gone)');
        // docker ships no routine version group on purpose (a base image bump is
        // its own decision), so only the package managers are held to this.
        if (entry['package-ecosystem'] !== 'docker') {
            const hasVer = groups.some(([, g]) => g && g['applies-to'] === 'version-updates');
            if (!hasVer) f.push(where + ': no group with applies-to: version-updates (the routine lane changed)');
        }
    }

    if (!/CONTRIBUTING\.md/.test(files.dependabot)) {
        f.push('dependabot.yml: does not point at CONTRIBUTING.md for the queue rule');
    }
    if (!/disclosure/i.test(files.dependabot)) {
        f.push('dependabot.yml: does not state that a security update follows the disclosure, not the schedule');
    }

    const contrib = files.contributing;
    if (!/^## Security fixes take the fast lane$/m.test(contrib)) {
        f.push('CONTRIBUTING.md: no "Security fixes take the fast lane" section');
    }
    if (!/`security` label/.test(contrib)) {
        f.push('CONTRIBUTING.md: does not name the `security` label a reviewer adds');
    }
    if (!/axolotl/.test(contrib)) {
        f.push('CONTRIBUTING.md: does not name the base the update targets');
    }
    // (vant#615 follow-on) The lane now ENABLES auto-merge, so the rule is no
    // longer "say it is off": it is "name the lane, the gate script and the
    // fallback". A claim that auto-merge is off is now the drift.
    if (!/dependabot-automerge\.yml/.test(contrib)) {
        f.push('CONTRIBUTING.md: does not name the auto-merge lane workflow');
    }
    if (!/security-update-gate\.js/.test(contrib)) {
        f.push('CONTRIBUTING.md: does not name the gate script that decides eligibility');
    }
    if (!/AUTO-MERGE-UNAVAILABLE/.test(contrib)) {
        f.push('CONTRIBUTING.md: does not name the fallback when auto-merge is not available');
    }
    if (/Auto-merge is not enabled/i.test(contrib)) {
        f.push('CONTRIBUTING.md: still claims auto-merge is off, which this lane contradicts');
    }
    if (!/npm run security:clock/.test(contrib)) {
        f.push('CONTRIBUTING.md: does not name the advisory clock command');
    }

    const ci = files.ci;
    if (!/^## The security fast lane$/m.test(ci)) {
        f.push('docs/operations/ci.md: no "The security fast lane" section');
    }
    if (!/security-updates/.test(ci)) {
        f.push('docs/operations/ci.md: does not name the security-updates group');
    }
    if (!/npm run security:clock/.test(ci)) {
        f.push('docs/operations/ci.md: does not name the advisory clock command');
    }

    // THE CROSS-FILE PIN: the numbers the docs quote must be SECURITY.md's.
    const crit = fixTarget(files.security, 'Critical');
    const high = fixTarget(files.security, 'High');
    if (!crit) f.push('SECURITY.md: no Critical fix target to compare against');
    if (!high) f.push('SECURITY.md: no High fix target to compare against');
    for (const [name, text] of [['CONTRIBUTING.md', contrib], ['docs/operations/ci.md', ci]]) {
        if (crit && !text.includes(crit + ' for Critical')) {
            f.push(name + ': Critical fix target is not "' + crit + ' for Critical" (drifted from SECURITY.md)');
        }
        if (high && !text.includes(high + ' for High')) {
            f.push(name + ': High fix target is not "' + high + ' for High" (drifted from SECURITY.md)');
        }
    }

    // The clock the docs name must exist and be runnable.
    if (!fs.existsSync(path.join(ROOT, 'scripts', 'security-intake-clock.js'))) {
        f.push('scripts/security-intake-clock.js is missing, so the command the docs name does nothing');
    }
    let pkg = null;
    try { pkg = JSON.parse(read('package.json')); } catch (e) { f.push('package.json does not parse'); }
    if (pkg && !(pkg.scripts && pkg.scripts['security:clock'])) {
        f.push('package.json has no security:clock script');
    }

    return f;
}

/** A YAML round-trip of the real config, mutated in memory. */
function mutateConfig(fn) {
    const cfg = YAML.parse(FILES.dependabot);
    fn(cfg);
    return Object.assign({}, FILES, { dependabot: YAML.stringify(cfg) });
}

console.log('\n\u26a1 THE SECURITY FAST LANE (#615)\n');

// ------------------------------------------------------------- control ---
{
    const findings = audit(FILES);
    ok('F1 the real tree keeps the four texts in step', findings.length === 0, findings.join(' | '));
}

// ------------------------------------------------------------ mutations ---
{
    const noSec = audit(mutateConfig((cfg) => {
        const g = cfg.updates[0].groups;
        for (const k of Object.keys(g)) if (g[k]['applies-to'] === 'security-updates') delete g[k];
    }));
    ok('F2 removing an entry\'s security group is a finding',
        noSec.some((x) => /no group with applies-to: security-updates/.test(x)), noSec.join(' | '));

    const mainBase = audit(mutateConfig((cfg) => { cfg.updates[0]['target-branch'] = 'main'; }));
    ok('F3 moving an entry off axolotl is a finding',
        mainBase.some((x) => /target-branch is "main", not axolotl/.test(x)), mainBase.join(' | '));

    const noRoutine = audit(mutateConfig((cfg) => {
        const g = cfg.updates[0].groups;
        for (const k of Object.keys(g)) if (g[k]['applies-to'] === 'version-updates') delete g[k];
    }));
    ok('F4 dropping the routine group is a finding',
        noRoutine.some((x) => /no group with applies-to: version-updates/.test(x)), noRoutine.join(' | '));

    const drifted = audit(Object.assign({}, FILES, {
        security: FILES.security.replace('| 30 days |', '| 45 days |')
    }));
    ok('F5 a Critical fix target drifted in SECURITY.md fails both docs',
        drifted.filter((x) => /Critical fix target/.test(x)).length === 2, drifted.join(' | '));

    const noLabel = audit(Object.assign({}, FILES, {
        contributing: FILES.contributing.replace('A reviewer adds the `security` label. Nothing creates it; the reviewer does.', '')
    }));
    ok('F6 dropping the label rule is a finding',
        noLabel.some((x) => /does not name the `security` label/.test(x)), noLabel.join(' | '));

    const claim = audit(Object.assign({}, FILES, {
        contributing: FILES.contributing.replace('`scripts/security-update-gate.js` decides eligibility', 'a reviewer decides')
    }));
    ok('F7 a CONTRIBUTING that drops the gate script is a finding',
        claim.some((x) => /does not name the gate script/.test(x)), claim.join(' | '));

    const offClaim = audit(Object.assign({}, FILES, {
        contributing: FILES.contributing.replace('Auto-merge is on for the advisory PR alone', 'Auto-merge is not enabled')
    }));
    ok('F10 a CONTRIBUTING that claims auto-merge is off is a finding',
        offClaim.some((x) => /still claims auto-merge is off/.test(x)), offClaim.join(' | '));

    const noClock = audit(Object.assign({}, FILES, {
        ci: FILES.ci.replace(/npm run security:clock/g, 'node scripts/gone.js')
    }));
    ok('F8 dropping the clock command from the page is a finding',
        noClock.some((x) => /does not name the advisory clock command/.test(x)), noClock.join(' | '));

    const noSection = audit(Object.assign({}, FILES, {
        contributing: FILES.contributing.replace('## Security fixes take the fast lane', '## Notes')
    }));
    ok('F9 dropping the CONTRIBUTING section is a finding',
        noSection.some((x) => /no "Security fixes take the fast lane" section/.test(x)), noSection.join(' | '));
}

console.log('\n--- RESULTS ---');
console.log('  Passed:  ' + pass);
console.log('  Failed:  ' + fail);
process.exit(fail > 0 ? 1 : 0);
