#!/usr/bin/env node
/**
 * Branch protection, measured (vant#677)
 *
 * THE GAP, before this file: `.github/SECURITY.md` and the release-signing page
 * both state the merge-gate posture, `docs/operations/release-signing.md` lists
 * it as "invisible in the tree - owner to record", and nothing could answer
 * "is it on?". A repository where an admin can force-push a red commit makes
 * the crashtest fleet advisory, and the tree could not see it.
 *
 * THE PINS grade `run()` - the same code the CLI runs - against fixtures, so no
 * socket and no token are needed. Each OFF property is one pin; the two exit-2
 * pins are the fail-closed half (an unmeasured gate is never a pass), and the
 * redaction pin is the part that matters when the request fails in a log.
 *
 * DISCRIMINATION: the fixture is one clean payload (`good()`), and every
 * finding-shaped pin changes exactly ONE field from it. The control (P1) and
 * the prefix control (P9) hold on both trees. Against the pre-fix tree every
 * pin failed with "run is not a function": a missing capability, not a
 * behavioural refusal - the honest statement is that these pins grade a gate
 * that did not exist, and the fixtures are what make each verdict specific.
 *
 * Run: node tests/branch-protection.test.js
 */

'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');

const { run, missingContexts, redact } = require('../scripts/branch-protection.js');

const ROOT = path.resolve(__dirname, '..');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vant-bp-'));
const fixturePath = path.join(tmp, 'protection.json');

let passed = 0;
let failed = 0;
const failures = [];

function ok(name, cond, detail) {
    if (cond) { passed++; console.log('  \u2713 ' + name); }
    else { failed++; failures.push(name + (detail ? ' :: ' + detail : '')); console.log('  \u2717 ' + name + (detail ? ' :: ' + detail : '')); }
}

function eq(name, actual, expected) {
    ok(name, actual === expected, 'got ' + JSON.stringify(actual) + ', expected ' + JSON.stringify(expected));
}

/** The one clean payload every pin starts from. */
function good() {
    return {
        required_status_checks: { contexts: ['ci', 'sweep (1)', 'crashtest (2)'] },
        required_pull_request_reviews: { required_approving_review_count: 1, require_code_owner_reviews: true },
        allow_force_pushes: { enabled: false },
        required_linear_history: { enabled: true },
        enforce_admins: { enabled: true }
    };
}

function fixture(payload) {
    fs.writeFileSync(fixturePath, JSON.stringify(payload));
    return ['--from', fixturePath, '--root', ROOT];
}

async function argvFor(payload) {
    return run(fixture(payload), {}, {});
}

(async () => {
    console.log('\nBRANCH PROTECTION (#677)\n');

    // ---- the control -------------------------------------------------------
    {
        const r = await argvFor(good());
        eq('P1 control: a fully protected branch exits 0', r.exitCode, 0);
        ok('P1b every property answered OK', r.out.join('\n').includes('every property holds'), r.out.join(' | '));
    }

    // ---- one field off, one finding ---------------------------------------
    {
        const p = good(); p.allow_force_pushes = { enabled: true };
        const r = await argvFor(p);
        eq('P2 force pushes allowed exits 1', r.exitCode, 1);
        ok('P2b it names force-push', r.out.join('\n').includes('force-push'), r.out.join(' | '));
    }
    {
        const p = good(); p.required_status_checks.contexts = ['ci', 'sweep (1)'];
        const r = await argvFor(p);
        eq('P3 required checks missing crashtest exit 1', r.exitCode, 1);
        ok('P3b it names crashtest as uncovered', /crashtest/.test(r.out.join('\n')) && /do not cover/.test(r.out.join('\n')), r.out.join(' | '));
    }
    {
        const p = good(); p.enforce_admins = { enabled: false };
        const r = await argvFor(p);
        eq('P4 admin bypass (enforce_admins off) exits 1', r.exitCode, 1);
        ok('P4b it names admin-bypass', r.out.join('\n').includes('admin-bypass'), r.out.join(' | '));
    }
    {
        const p = good(); p.required_linear_history = { enabled: false };
        const r = await argvFor(p);
        eq('P5 linear history off exits 1', r.exitCode, 1);
    }
    {
        const p = good(); p.required_pull_request_reviews.required_approving_review_count = 0;
        const r = await argvFor(p);
        eq('P6 no approving review required exits 1', r.exitCode, 1);
    }
    {
        const p = good(); p.required_pull_request_reviews.require_code_owner_reviews = false;
        const r = await argvFor(p);
        eq('P7 CODEOWNERS review off exits 1', r.exitCode, 1);
    }
    {
        const p = good(); p.required_status_checks = null;
        const r = await argvFor(p);
        eq('P8 no required status checks exits 1', r.exitCode, 1);
        ok('P8b it says every red check can merge', /every red check can merge/.test(r.out.join('\n')), r.out.join(' | '));
    }

    // ---- the prefix rule ---------------------------------------------------
    {
        const p = good();
        p.required_status_checks.contexts = ['ci', 'sweep (1/6)', 'crashtest (3/6)'];
        const r = await argvFor(p);
        eq('P9 control: matrix job names cover the wall and the fleet', r.exitCode, 0);
        const near = missingContexts(['circleci', 'sweeping', 'crashtest-nightly'], ['ci', 'sweep', 'crashtest']);
        ok('P9b a look-alike name does not cover the real one', near.join(',') === 'ci,sweep,crashtest', 'missing: ' + near.join(','));
    }

    // ---- fail-closed: nothing measured is not a pass ----------------------
    {
        const r = await run(['--repo', 'o/r', '--branch', 'main'], {}, {
            fetchProtection: () => { throw new Error('protection: HTTP 403 Forbidden'); }
        });
        eq('P10 a 403 exits 2, never 0', r.exitCode, 2);
        ok('P10b it says nothing was measured', /nothing measured|not a pass/.test(r.err.join('\n')), r.err.join(' | '));
    }
    {
        const r = await run(['--repo', 'o/r'], {}, {});
        eq('P11 no token exits 2', r.exitCode, 2);
        ok('P11b it names the credential it needs', /GITHUB_TOKEN/.test(r.err.join('\n')), r.err.join(' | '));
    }
    {
        const token = 'ghs_FAKE_TOKEN_VALUE_123';
        const r = await run(['--repo', 'o/r'], { GITHUB_TOKEN: token }, {
            fetchProtection: () => { throw new Error('protection: HTTP 401 body=' + token); }
        });
        const shown = r.out.join('\n') + r.err.join('\n');
        eq('P12 the failed request still exits 2', r.exitCode, 2);
        ok('P12b the token never reaches the output', !shown.includes(token), shown);
        ok('P12c the credential is redacted, not dropped', shown.includes('***'), shown);
        eq('P12d redact() is the one scrubber', redact('x' + token + 'y', token), 'x***y');
    }

    // ---- machine output and a bad offline file ---------------------------
    {
        const p = good(); p.allow_force_pushes = { enabled: true };
        fs.writeFileSync(fixturePath, JSON.stringify(p));
        const r = await run(['--from', fixturePath, '--root', ROOT, '--json'], {}, {});
        let parsed = null;
        try { parsed = JSON.parse(r.out.join('\n')); } catch (e) { /* graded below */ }
        ok('P13 --json parses', Boolean(parsed), r.out.join(' | '));
        ok('P13b --json says not ok and names the finding', parsed && parsed.ok === false && parsed.findings.includes('force-push'),
            JSON.stringify(parsed && parsed.findings));
        ok('P13c --json carries one row per property', parsed && parsed.rows.length === 7, String(parsed && parsed.rows && parsed.rows.length));
    }
    {
        const bad = path.join(tmp, 'broken.json');
        fs.writeFileSync(bad, '{ not json');
        const r = await run(['--from', bad, '--root', ROOT], {}, {});
        eq('P14 an unreadable fixture exits 2', r.exitCode, 2);
    }

    // ---- the tree fact the reviews depend on -----------------------------
    {
        const bare = fs.mkdtempSync(path.join(os.tmpdir(), 'vant-bp-bare-'));
        fs.writeFileSync(fixturePath, JSON.stringify(good()));
        const r = await run(['--from', fixturePath, '--root', bare], {}, {});
        eq('P15 no CODEOWNERS file exits 1', r.exitCode, 1);
        ok('P15b it names codeowners-file', r.out.join('\n').includes('codeowners-file'), r.out.join(' | '));
    }

    console.log('\n--- RESULTS ---\n');
    console.log('  Passed:  ' + passed);
    console.log('  Failed:  ' + failed);
    if (failed) for (const f of failures) console.log('    ' + f);
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (e) { /* best effort */ }
    process.exit(failed > 0 ? 1 : 0);
})();
