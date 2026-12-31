#!/usr/bin/env node
/**
 * One tree, one layout verdict (fit-check #2).
 *
 * A fresh `vant init --yes` + `vant start` install was reported three ways at
 * once:
 *
 *   vant start            ✓ Layout at v3 ... [Start] Install: ⏳ legacy
 *   vant onboard status   ⏳ Install state: LEGACY — "invisible to the loader"
 *   vant migrate --status   marker version: v3 / target version: v3 / ✓ up to date
 *   vant doctor             layout: no marker (fresh tree)
 *
 * The truth is the project tree with the marker in it (v3). The other three
 * read `lib/migrations`'s MODULE_ROOT default - the PACKAGE checkout - which
 * is a different `models/` (from an npm install it holds only the shipped
 * `models/public` template, no marker), so the content detector read the
 * template as a pre-multibrain brain and asked the operator to migrate a tree
 * that was already migrated.
 *
 * The fix is that the layout root is cwd, like every other brain path in Vant
 * (`lib/brain.js` and `lib/audit.js` both use `path.resolve(process.cwd(), 'models')`).
 *
 * Pins:
 *   P1 start            one command must not print "Layout at v3" and "legacy" together
 *   P2 onboard status   CURRENT, layout v3
 *   P3 migrate --status marker v3 / target v3 / up to date
 *   P4 doctor           layout v3, never "no marker"
 *   P5 agreement        no surface names an older layout
 *   P6 control          a genuinely pre-multibrain tree still reads LEGACY
 *
 * The fixture is an "installed posture" tree (bin + lib + package.json copied,
 * `models/public` only, NO layout marker) so the suite reproduces the npm
 * install shape rather than the checkout, where cwd and MODULE_ROOT happen to
 * be the same directory and the bug is invisible.
 *
 * Run: node tests/layout-verdict-agreement.test.js
 */

'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { spawnCollect } = require('./_child');

const ROOT = path.resolve(__dirname, '..');
const TIMEOUT_MS = 120000;

let passed = 0;
let failed = 0;

function check(name, fn) {
    try {
        fn();
        passed++;
        console.log('  ✓ ' + name);
    } catch (e) {
        failed++;
        console.log('  ✗ ' + name + ': ' + e.message);
    }
}

function says(out, re, what) {
    assert.ok(re.test(out), what + ' (output did not match ' + re + '):\n' + out.slice(0, 1200));
}

function refuses(out, re, what) {
    assert.ok(!re.test(out), what + ' (output matched ' + re + '):\n' + out.slice(0, 1200));
}

/** An "installed posture" checkout: the code, no project, no layout marker. */
function makeInstall(dir) {
    fs.mkdirSync(dir, { recursive: true });
    for (const sub of ['bin', 'lib']) {
        fs.cpSync(path.join(ROOT, sub), path.join(dir, sub), { recursive: true });
    }
    fs.copyFileSync(path.join(ROOT, 'package.json'), path.join(dir, 'package.json'));
    // doctor reads the known-gaps page from the package root (round 326).
    fs.mkdirSync(path.join(dir, 'docs', 'security'), { recursive: true });
    fs.copyFileSync(
        path.join(ROOT, 'docs', 'security', 'known-gaps.md'),
        path.join(dir, 'docs', 'security', 'known-gaps.md')
    );
    // The npm tarball ships models/public (the template) and no marker.
    fs.mkdirSync(path.join(dir, 'models', 'public'), { recursive: true });
    fs.symlinkSync(path.join(ROOT, 'node_modules'), path.join(dir, 'node_modules'), 'dir');
    return dir;
}

function childEnv() {
    const env = Object.assign({}, process.env, {
        VANT_BRAIN: '',
        VANT_GATE_QUIET: '1',
        VANT_BRAIN_QUIET: '1',
        VANT_FRESH_STATE_QUIET: '1'
    });
    for (const k of ['VANT_STORAGE_KEY', 'VANT_TOKEN_SECRET', 'VANT_AUDIT_HEAD_SECRET', 'VANT_STORAGE_ENCRYPT']) {
        delete env[k];
    }
    return env;
}

async function vant(install, cwd, argv) {
    const out = await spawnCollect(process.execPath, [path.join(install, 'bin', 'vant.js')].concat(argv), {
        cwd,
        env: childEnv(),
        timeoutMs: TIMEOUT_MS,
        label: 'vant ' + argv.join(' ')
    });
    return String(out.stdout || '') + String(out.stderr || '');
}

async function main() {
    console.log('\n🧭 LAYOUT VERDICT: ONE TREE, ONE ANSWER\n');

    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vant-layout-verdict-'));
    const install = makeInstall(path.join(tmp, 'install'));
    const project = path.join(tmp, 'project');
    fs.mkdirSync(project, { recursive: true });

    await vant(install, project, ['init', '--yes']);
    const startOut = await vant(install, project, ['start']);
    const onboardOut = await vant(install, project, ['onboard', 'status']);
    const migrateOut = await vant(install, project, ['migrate', '--status']);
    const doctorOut = await vant(install, project, ['doctor']);

    check('P0 the fixture package checkout carries no layout marker', () => {
        assert.ok(!fs.existsSync(path.join(install, 'models', 'private', '.layout-version.json')),
            'the fixture install has a layout marker: this suite would grade the package, not the project');
    });

    check('P1 start does not print "Layout at v3" and "legacy" in one run', () => {
        says(startOut, /Layout at v3/i, 'start must report the layout it just wrote');
        refuses(startOut, /Install:\s*⏳|\blegacy\b/i,
            'start called a v3 tree legacy in the same run that wrote the v3 marker');
        refuses(startOut, /invisible to the loader/i, 'start told the operator the brain is invisible');
    });

    check('P2 onboard status says CURRENT at layout v3', () => {
        says(onboardOut, /Install state:\s*CURRENT/i, 'onboard must read the project layout');
        says(onboardOut, /Layout:\s*v3/i, 'onboard must name v3');
        refuses(onboardOut, /LEGACY/i, 'onboard called a migrated tree LEGACY');
    });

    check('P3 migrate --status agrees: marker v3, target v3, up to date', () => {
        says(migrateOut, /marker version:\s*v3/i, 'migrate must print marker v3');
        says(migrateOut, /target version:\s*v3/i, 'migrate must print target v3');
        says(migrateOut, /up to date/i, 'migrate must report up to date');
        refuses(migrateOut, /^\s*pending:/im, 'migrate still has pending steps for a migrated tree');
    });

    check('P4 doctor reports the marker it is standing in', () => {
        says(doctorOut, /^layout:\s*v3\b/m, 'doctor must print layout v3');
        refuses(doctorOut, /no marker/i, 'doctor claimed there is no marker');
    });

    check('P5 no surface names an older layout for this tree', () => {
        const surfaces = [['start', startOut], ['onboard', onboardOut], ['migrate', migrateOut], ['doctor', doctorOut]];
        for (const [name, text] of surfaces) {
            refuses(text, /\blayout[^\n]{0,24}\bv(1|2)\b/i, name + ' named an older layout');
        }
    });

    // --- control: the verdict still exists for a tree that is really legacy --
    const legacy = path.join(tmp, 'legacy');
    fs.mkdirSync(path.join(legacy, 'models', 'public'), { recursive: true });
    fs.mkdirSync(path.join(legacy, 'models', 'private'), { recursive: true });
    fs.writeFileSync(path.join(legacy, 'models', 'public', 'identity.md'), '# identity\n');
    fs.writeFileSync(path.join(legacy, 'models', 'public', 'goals.md'), '# goals\n');
    const legacyOnboard = await vant(install, legacy, ['onboard', 'status']);
    const legacyMigrate = await vant(install, legacy, ['migrate', '--status']);

    check('P6 control a pre-multibrain tree still reads LEGACY and still has pending steps', () => {
        says(legacyOnboard, /Install state:\s*LEGACY/i, 'the LEGACY verdict disappeared for a legacy tree');
        says(legacyMigrate, /^\s*pending:/im, 'a legacy tree must still have pending steps');
    });

    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (e) { /* best effort */ }
    console.log('\n' + (failed === 0 ? '✅' : '❌') + ' ' + passed + ' passed, ' + failed + ' failed\n');
    process.exit(failed === 0 ? 0 : 1);
}

main().catch((e) => {
    console.error('SUITE ERROR: ' + (e && e.stack || e));
    process.exit(1);
});
