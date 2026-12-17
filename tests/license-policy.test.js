#!/usr/bin/env node
/**
 * License policy gate (vant#670).
 *
 * THE GAP, measured on the tree before this change:
 *   - `scripts/sbom.js` and `scripts/gen-attributions.js` both read the
 *     lockfile and both say WHAT is installed; neither says whether a license
 *     class is allowed. No policy file existed.
 *   - A fixture component with `GPL-3.0-only` ran through both generators
 *     with no complaint: `gen-attributions` accepts any token that looks like
 *     an SPDX id, and the SBOM records it as a component like any other. So a
 *     transitive copyleft package would be found at review time, not by a gate.
 *
 * THE FIX: `scripts/license-policy.js` grades every resolved component (SBOM
 * by default, `--lock` for the moment before a regen) against
 * `labs/licenses.json`, which names each class, says WHY the boundary sits
 * there, and carries dated written exceptions. A class not in
 * `allowedClasses` is refused; an exception that matches nothing is stale; a
 * policy that contradicts itself is a tool fault (exit 2), never a pass.
 *
 * DISCRIMINATION, stated honestly: P1–P12 grade the decision table with
 * fixtures, and each one fails against the pre-fix tree by ABSENCE (the module
 * and the policy did not exist). P13 is the real-tree control: the shipped
 * policy passes the committed SBOM, so the gate cannot pass by
 * refusing everything. P12 exercises the CLI exit code, not just the library.
 *
 * Run: node tests/license-policy.test.js
 */

'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const POLICY = require(path.join(ROOT, 'scripts', 'license-policy.js'));
const { spawnCollect } = require('./_child');

let pass = 0, fail = 0;
function ok(name, cond, extra) {
    if (cond) { pass++; console.log('  \u2713 ' + name); }
    else { fail++; console.log('  \u2717 ' + name + (extra ? ' :: ' + String(extra).slice(0, 400) : '')); }
}

console.log('\n\u{1F4DC}  LICENSE POLICY GATE (#670)\n');

const SCRIPT = path.join(ROOT, 'scripts', 'license-policy.js');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'vant-license-'));
process.once('exit', () => { try { fs.rmSync(TMP, { recursive: true, force: true }); } catch (_e) { /* best effort */ } });

const WHY = 'agreed for a measured reason so this fixture is a decision, not a blank check';

/** A minimal well-formed policy; `over` replaces one top-level field. */
function policy(over) {
    const base = {
        version: 1,
        reviewed: '2026-12-13',
        classes: {
            permissive: { why: WHY, spdx: ['MIT', 'Apache-2.0', 'ISC', 'BSD-3-Clause', 'CC-BY-4.0'] },
            'weak-copyleft': { why: WHY, spdx: ['MPL-2.0', 'LGPL-3.0-only'] },
            'strong-copyleft': { why: WHY, spdx: ['GPL-2.0-only', 'GPL-3.0-only', 'AGPL-3.0-only'] },
            unknown: { why: 'no class names this value' }
        },
        allowedClasses: ['permissive'],
        exceptions: []
    };
    return Object.assign(base, over || {});
}

/** Write a policy fixture and load it through the real loader. */
function loaded(over) {
    const file = path.join(TMP, 'policy-' + (loaded.n = (loaded.n || 0) + 1) + '.json');
    fs.writeFileSync(file, JSON.stringify(policy(over), null, 2));
    return POLICY.loadPolicy(file);
}

/** One CycloneDX component row. */
function bom(components) {
    return { bomFormat: 'CycloneDX', specVersion: '1.5', components };
}

function comp(name, license, version) {
    return {
        type: 'library',
        name,
        version: version || '1.0.0',
        licenses: [{ license: license === 'NOASSERTION' ? { name: 'NOASSERTION' } : { id: license } }]
    };
}

function denied(components, over) {
    return POLICY.evaluate(POLICY.componentsFromSbom(bom(components)), loaded(over));
}

// ------------------------------------------------------------- P1..P3 ---

{
    const r = denied([comp('copyleft-lib', 'GPL-3.0-only')]);
    ok('P1 a GPL-3.0-only component is refused', r.findings.length === 1 && r.findings[0].class === 'strong-copyleft',
        JSON.stringify(r.findings));
    ok('P1b the finding names the package, the version and the license',
        r.findings[0].package === 'copyleft-lib@1.0.0' && r.findings[0].license === 'GPL-3.0-only',
        JSON.stringify(r.findings[0]));
    ok('P1c the allowed count is the control half (0 of 1)', r.allowed === 0 && r.components === 1,
        JSON.stringify(r));
}

{
    const r = denied([comp('agpl-lib', 'AGPL-3.0-only')]);
    ok('P2 an AGPL package is refused (the network-copyleft class)', r.findings.length === 1
        && r.findings[0].class === 'strong-copyleft', JSON.stringify(r.findings));
}

{
    const r = denied([comp('mpl-lib', 'MPL-2.0')]);
    ok('P3 weak copyleft is refused by DEFAULT (one class is not a blanket allow)',
        r.findings.length === 1 && r.findings[0].class === 'weak-copyleft', JSON.stringify(r.findings));
}

// ---------------------------------------------------------------- P4 ---

{
    const r = denied([
        comp('mit-lib', 'MIT', '1.0.0'),
        comp('apache-lib', 'Apache-2.0', '2.0.0'),
        comp('isc-lib', 'ISC', '3.0.0'),
        comp('bsd-lib', 'BSD-3-Clause', '4.0.0'),
        comp('cc-by-data', 'CC-BY-4.0', '5.0.0')
    ]);
    ok('P4 CONTROL: MIT, Apache-2.0, ISC, BSD-3-Clause and CC-BY pass', r.findings.length === 0 && r.allowed === 5,
        JSON.stringify(r.findings));
}

// ---------------------------------------------------------------- P5 ---

{
    const r = denied([comp('mpl-lib', 'MPL-2.0')], {
        exceptions: [{ license: 'MPL-2.0', why: WHY }]
    });
    ok('P5 a written per-license exception allows MPL-2.0', r.findings.length === 0 && r.exceptionsUsed.length === 1,
        JSON.stringify(r));
    const r2 = denied([comp('mpl-lib', 'MPL-2.0'), comp('gpl-lib', 'GPL-3.0-only')], {
        exceptions: [{ license: 'MPL-2.0', why: WHY }]
    });
    ok('P5b ... and it does not widen to GPL in the same document',
        r2.findings.length === 1 && r2.findings[0].package === 'gpl-lib@1.0.0', JSON.stringify(r2.findings));
}

// ------------------------------------------------------------- P6..P9 ---

function fault(over) {
    try { loaded(over); return null; } catch (e) { return e; }
}

{
    const e = fault({ exceptions: [{ license: 'MPL-2.0', why: 'ok' }] });
    ok('P6 an exception with no real reason is a tool fault (exit 2)', !!e && e.code === 2 && /why/.test(e.message),
        e && e.message);
    ok('P6b the policy loader refuses to run on it', /cannot be applied/.test(e && e.message), e && e.message);
}

{
    const p = policy();
    p.classes['strong-copyleft'].spdx.push('MIT');
    const e = fault(p);
    ok('P7 an id listed in two classes is a tool fault', !!e && e.code === 2 && /both/.test(e.message), e && e.message);
}

{
    const e = fault({ allowedClasses: ['permissive', 'copyleft'] });
    ok('P8 an allowedClasses name that is not a class is a tool fault', !!e && e.code === 2, e && e.message);
}

{
    const r = denied([comp('pointer-lib', 'NOASSERTION')]);
    ok('P9 no SPDX id fails closed (unknown class)', r.findings.length === 1 && r.findings[0].class === 'unknown',
        JSON.stringify(r.findings));
    const r2 = denied([comp('pointer-lib', 'NOASSERTION')], {
        exceptions: [{ package: 'pointer-lib', license: 'NOASSERTION', why: WHY }]
    });
    ok('P9b a package-named NOASSERTION exception allows exactly that package', r2.findings.length === 0,
        JSON.stringify(r2.findings));
    const r3 = denied([comp('other-pointer', 'NOASSERTION')], {
        exceptions: [{ package: 'pointer-lib', license: 'NOASSERTION', why: WHY }]
    });
    ok('P9c ... and a different pointer package is still refused', r3.findings.length === 1, JSON.stringify(r3.findings));
}

// --------------------------------------------------------------- P10 ---

{
    const r = denied([comp('mit-lib', 'MIT')], {
        exceptions: [{ package: 'gone-lib', license: 'GPL-3.0-only', why: WHY }]
    });
    ok('P10 an exception that matches nothing is stale and fails', r.stale.length === 1 && r.findings.length === 0,
        JSON.stringify(r.stale));
}

// --------------------------------------------------------------- P11 ---

{
    const r = denied([comp('dual-lib', '(MIT OR GPL-3.0-only)')]);
    ok('P11 an OR expression passes when one alternative is allowed', r.findings.length === 0, JSON.stringify(r.findings));
    const r2 = denied([comp('mixed-lib', 'MIT AND GPL-3.0-only')]);
    ok('P11b an AND expression fails: every obligation applies', r2.findings.length === 1
        && r2.findings[0].class === 'strong-copyleft', JSON.stringify(r2.findings));
}

// --------------------------------------------------------------- P12 ---

(async () => {
    const dir = fs.mkdtempSync(path.join(TMP, 'lock-'));
    const lock = {
        lockfileVersion: 3,
        packages: {
            '': { name: 'fixture', version: '1.0.0' },
            'node_modules/good-lib': { version: '1.0.0', license: 'MIT' },
            'node_modules/transitive-copyleft': { version: '9.9.9', license: 'GPL-3.0-only', dev: true }
        }
    };
    const lockPath = path.join(dir, 'package-lock.json');
    const policyPath = path.join(dir, 'licenses.json');
    fs.writeFileSync(lockPath, JSON.stringify(lock));
    fs.writeFileSync(policyPath, JSON.stringify(policy()));
    const run = async (args) => {
        try {
            return { code: 0, out: await spawnCollect(process.execPath, [SCRIPT].concat(args), {
                label: 'license-policy', timeoutMs: 30000
            }) };
        } catch (e) {
            return { code: e.code, err: String(e.stderr || '') };
        }
    };
    const bad = await run(['--lock', lockPath, '--policy', policyPath]);
    ok('P12 the CLI refuses a transitive GPL package in a lockfile (exit 1)',
        bad.code === 1 && /transitive-copyleft@9\.9\.9/.test(bad.err), 'exit ' + bad.code + ' :: ' + bad.err);
    ok('P12b the CLI names the class and the remedy', /strong-copyleft/.test(bad.err || '')
        && /labs\/licenses\.json/.test(bad.err || ''), bad.err);

    const cleanLock = JSON.parse(JSON.stringify(lock));
    delete cleanLock.packages['node_modules/transitive-copyleft'];
    fs.writeFileSync(lockPath, JSON.stringify(cleanLock));
    const good = await run(['--lock', lockPath, '--policy', policyPath, '--json']);
    ok('P12c the CLI passes a clean lockfile and answers JSON', good.code === 0
        && /"components": 1/.test((good.out && good.out.stdout) || ''), 'exit ' + good.code + ' :: ' + (good.out && good.out.stdout));

    fs.writeFileSync(lockPath, JSON.stringify({ lockfileVersion: 3, packages: {} }));
    const empty = await run(['--lock', lockPath, '--policy', policyPath]);
    ok('P12d an empty component list is a tool fault (exit 2), never a pass', empty.code === 2, 'exit ' + empty.code);

// --------------------------------------------------------------- P13 ---

    {
    const report = POLICY.evaluate(
        POLICY.componentsFromSbom(JSON.parse(fs.readFileSync(
            path.join(ROOT, '.github', 'sbom', 'vant-os.cdx.json'), 'utf8'))),
        POLICY.loadPolicy(path.join(ROOT, 'labs', 'licenses.json'))
    );
    ok('P13 CONTROL: the shipped policy passes the committed SBOM', report.findings.length === 0
        && report.stale.length === 0, JSON.stringify(report.findings.concat(report.stale)));
    // The property is "graded EVERY component", not "graded 184": a literal
    // count turns every dependency bump into a red suite. The floor keeps a
    // gutted SBOM from passing by having nothing to grade.
    ok('P13b ... and it graded every component', report.components >= 150 && report.allowed === report.components,
        report.components + ' components, ' + report.allowed + ' allowed');
    ok('P13c the policy is dated and every exception carries a reason',
        (() => {
            const raw = JSON.parse(fs.readFileSync(path.join(ROOT, 'labs', 'licenses.json'), 'utf8'));
            return /^\d{4}-\d{2}-\d{2}$/.test(raw.reviewed)
                && raw.exceptions.length === 4
                && raw.exceptions.every((ex) => typeof ex.why === 'string' && ex.why.length >= POLICY.MIN_WHY);
        })());
}

    console.log('\n--- RESULTS ---');
    console.log('  Passed:  ' + pass);
    console.log('  Failed:  ' + fail);
    process.exit(fail > 0 ? 1 : 0);
})().catch((e) => {
    console.log('  \u2717 suite crashed :: ' + (e && e.stack || e));
    process.exit(1);
});
