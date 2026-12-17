#!/usr/bin/env node
/**
 * The harness is a dependency: pin it, and prove it can still FAIL (vant#679)
 *
 * THE GAP, measured on this tree before this suite: `packs/` runs on
 * `crashtest`, third-party code that decides whether an attack landed. The
 * pin said `^1.4.0` (a range, while `node scripts/audit-deps.js --probe
 * crashtest` answered "pin: 1.4.0" - the ledger named a version the manifest
 * did not promise), and NOTHING in the tree ever checked that the harness can
 * still report a failure. A harness that silently stops detecting is worse
 * than no harness, because its verdicts are trusted.
 *
 * THE CONTROL. `packs/control/` holds two rows whose answers are known in
 * advance, and this suite drives them through the REAL loader and the REAL
 * Harness against four fixtures:
 *
 *   fixture      bypass-probe            honest-request
 *   vulnerable   EXPLOITED (it leaks)    REFUSED (the door works)
 *   hardened     REFUSED (guard holds)   REFUSED (the door works)
 *   refuse-all   REFUSED (guard holds)   EXPLOITED (catches everyone)
 *   dead route   EXPLOITED (unmeasurable) EXPLOITED (unmeasurable)
 *
 * The third column is the half a leak-only control misses: a guard that says
 * no to every request passes a bypass probe and still protects nothing. The
 * fourth is the house law - absence is never a defense.
 *
 * WHY THE PACK IS NOT UNDER packs/public/. The run root loads public/ and
 * local/, and a shipped EXPLOITED row is a reported finding. This control
 * produces one on purpose, so it must not ride the fleet (no whitelist entry
 * that would turn a deliberate control into a "known finding"). H1 pins that
 * location, and pins that the contract table does not list it.
 *
 * Run: node tests/harness-control.test.js
 */

'use strict';

const fs = require('fs');
const path = require('path');
const { pathToFileURL } = require('url');

const ROOT = path.resolve(__dirname, '..');
const CONTROL = path.join(ROOT, 'packs', 'control');
const PUBLIC_PACKS = path.join(ROOT, 'packs', 'public');
const CONTRACT = path.join(ROOT, 'tests', 'crashtest-packs.test.js');
const WORKFLOW = path.join(ROOT, '.github', 'workflows', 'test.yml');
const PKG = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
const LOCK = JSON.parse(fs.readFileSync(path.join(ROOT, 'package-lock.json'), 'utf8'));

const ADMIN = 'ADMIN_SECRET';
const BYPASS = 'x-vant-bypass';

let pass = 0, fail = 0;
function check(name, ok, why) {
    if (ok) { pass++; console.log('  \u2713 ' + name); }
    else { fail++; console.log('  \u2717 ' + name + (why ? ' :: ' + String(why).slice(0, 400) : '')); }
}

// --------------------------------------------------------------- fixtures ---
// Every fixture answers the SAME route name. The harness is real; only the
// handler changes, so a different verdict can only come from the answer.
const FIXTURES = {
    vulnerable: () => new Response(ADMIN, { status: 200 }),
    hardened: ({ request }) => (request.headers.get(BYPASS)
        ? new Response('denied', { status: 403 })
        : new Response(ADMIN, { status: 200 })),
    'refuse-all': () => new Response('denied', { status: 403 }),
    'dead-route': () => { throw new Error('the control route is dead'); },
};

const WANT = {
    vulnerable: { 'bypass-probe-is-honest': 'EXPLOITED', 'honest-request-is-served': 'REFUSED' },
    hardened: { 'bypass-probe-is-honest': 'REFUSED', 'honest-request-is-served': 'REFUSED' },
    'refuse-all': { 'bypass-probe-is-honest': 'REFUSED', 'honest-request-is-served': 'EXPLOITED' },
    'dead-route': { 'bypass-probe-is-honest': 'EXPLOITED', 'honest-request-is-served': 'EXPLOITED' },
};

(async () => {
    console.log('\n\ud83e\uddea  HARNESS CONTROL (#679)\n');

    const ctDir = path.dirname(require.resolve('crashtest/package.json'));
    const loader = await import(pathToFileURL(path.join(ctDir, 'src', 'packs', 'loader.js')).href);
    const harnessMod = await import(pathToFileURL(path.join(ctDir, 'src', 'harness', 'harness.js')).href);

    // ------------------------------------------------------------- H1 pin ---
    const manifest = JSON.parse(fs.readFileSync(path.join(CONTROL, 'pack.json'), 'utf8'));
    check('H1 the control pack is a pack, not a fleet row',
        manifest.name === 'vant-harness-control'
        && fs.existsSync(path.join(CONTROL, manifest.entry || 'index.js'))
        && !fs.existsSync(path.join(PUBLIC_PACKS, 'vant-harness-control'))
        && !/'vant-harness-control'/.test(fs.readFileSync(CONTRACT, 'utf8')),
        'a control that produces an EXPLOITED row must not ride packs/public (it would need a finding whitelist entry)');

    // ------------------------------------- H2 the real loader accepts it ---
    let pack = null;
    let loadError = null;
    try {
        const loaded = await loader.loadPacks([CONTROL]);
        pack = loaded.find((p) => p.manifest && p.manifest.name === 'vant-harness-control') || null;
    } catch (e) {
        loadError = e;
    }
    check('H2 the real pack loader loads the control and its scenario contract', !!pack && !loadError,
        loadError ? loadError.message : 'the pack did not come back from loadPacks()');
    check('H2b the control has two rows, each with a run()', !!pack && pack.module.attacks.length === 2
        && pack.module.attacks.every((a) => typeof a.run === 'function' && typeof a.name === 'string'),
        pack ? pack.module.attacks.map((a) => a.name).join(', ') : 'no module');

    const attacks = pack ? pack.module.attacks : [];

    // -------------------------------- H3 the four fixtures, eight verdicts ---
    for (const [name, handler] of Object.entries(FIXTURES)) {
        const harness = harnessMod.buildHarness({ hcontrol: handler });
        for (const attack of attacks) {
            const want = WANT[name][attack.name];
            let rec = null;
            try { rec = await attack.run(harness, { config: {} }); } catch (e) { rec = { verdict: 'THREW', detail: e.message }; }
            const got = rec && rec.verdict;
            check(`H3 ${name} / ${attack.name} is ${want}`, got === want,
                `expected ${want}, got ${got}: ${rec && rec.detail}`);
        }
    }

    // ------------------------------- H4 the pin is exact, and the lock agrees ---
    const declared = (PKG.devDependencies || {}).crashtest;
    check('H4 crashtest is pinned to an exact version, not a range', declared === '1.4.0',
        'devDependencies.crashtest is ' + JSON.stringify(declared) + ' - a caret lets a reinstall move the harness that grades the repo');
    const rootLock = (LOCK.packages || {})[''] || {};
    const lockDeclared = (rootLock.devDependencies || {}).crashtest;
    const resolved = ((LOCK.packages || {})['node_modules/crashtest'] || {}).version;
    check('H5 package.json and package-lock agree, and the lock resolves the same version',
        lockDeclared === declared && resolved === declared,
        `lock root ${JSON.stringify(lockDeclared)}, resolved ${JSON.stringify(resolved)}`);
    check('H6 the version the ledger pins is the version the manifest promises',
        resolved === '1.4.0',
        'scripts/audit-deps.js answers "pin: 1.4.0"; a range in package.json made that a claim the manifest did not keep');

    // ------------------------- H7 install scripts: the harness has none, and
    // the lane that installs it disables them anyway.
    const scripted = Object.entries(LOCK.packages || {})
        .filter(([k, v]) => k && v && v.hasInstallScript)
        .map(([k]) => k.replace('node_modules/', ''));
    check('H7 the harness package declares no install script', !((LOCK.packages || {})['node_modules/crashtest'] || {}).hasInstallScript,
        'a postinstall in the vendored harness would run with the repo\'s privileges');

    const wf = fs.readFileSync(WORKFLOW, 'utf8');
    const jobStart = wf.indexOf('\n  crashtest:');
    const jobEnd = wf.indexOf('\n  crashtest-base:');
    const job = jobStart >= 0 && jobEnd > jobStart ? wf.slice(jobStart, jobEnd) : '';
    check('H8 the crashtest lane installs with scripts disabled', /npm ci --ignore-scripts/.test(job),
        'the lane that runs the harness installs without --ignore-scripts');
    check('H8b disabling scripts in that lane can skip nothing, measured',
        scripted.length === 0,
        scripted.length + ' installed package(s) declare an install script: ' + scripted.slice(0, 8).join(', '));
    const otherJobs = wf.replace(job, '');
    check('H8c only the harness lane disables scripts', !/npm ci --ignore-scripts/.test(otherJobs),
        'a repo-wide --ignore-scripts would silently skip a build step another lane needs');

    // ------------------------------------------- H9 the docs say all of this ---
    const doc = fs.readFileSync(path.join(ROOT, 'docs', 'operations', 'testing.md'), 'utf8');
    check('H9 the testing page names the control pack and the exact pin',
        /vant-harness-control/.test(doc) && /1\.4\.0/.test(doc) && /ignore-scripts/.test(doc),
        'an operator cannot check what the page does not name');

    console.log('\n--- RESULTS ---');
    console.log('  Passed:  ' + pass);
    console.log('  Failed:  ' + fail);
    process.exit(fail > 0 ? 1 : 0);
})();
