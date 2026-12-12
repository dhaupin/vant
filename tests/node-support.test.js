#!/usr/bin/env node
/**
 * The Node.js support policy (vant#645).
 *
 * THE DEFECT, measured on `88d1f90a`: `engines.node` was `>=20.19.0` - a floor
 * with no ceiling and no EOL discipline - and no runtime surface compared the
 * caller's node with the three points CI actually tests. `node 26.15.0`
 * (upstream's Active LTS since 2026-10-28) installed cleanly and ran untested;
 * `node 20.20.2` (EOL 2026-04-30) looked as supported as 24.
 *
 * THE FIX (`lib/node-support.js`): one policy object - floor 20.19.0, tested
 * 22 + 24, exclusive ceiling 25, upstream EOL dates - and one `check()` that
 * grades a version. `engines.node` is `>=20.19.0 <25.0.0`, the workflow's
 * floor/ci/ceiling jobs carry the three tested values, `vant doctor` prints a
 * `node:` line plus a `node` field in `--json`, and this suite pins the four
 * against each other.
 *
 * THE PINS
 *   N1  package.json `engines.node` is exactly the policy's admission range
 *   N2  the range admits the floor and rejects 20.18.x and 25.x (both ends)
 *   N3  every line's verdict: 22/24 ok, 20.19 EOL-warn, 26 newer-warn,
 *       21/25 never-supported-warn, 19.9 fail, garbage unknown
 *   N4  only a below-floor version is a failure (a newer major WARNS)
 *   N5  the workflow matrix still runs the floor, 22 and the ceiling, and no
 *       job runs a version outside {20.19, 22, 24}
 *   N6  the install page states the range, the floor, both tested majors, the
 *       20.x EOL date, and no longer claims Node 18
 *   N7  `vant doctor` carries the verdict: one `node` object in --json and one
 *       `node:` line in the human report, for the running version
 *   N8  every supported LTS line has an ISO EOL date, and the current LTS
 *       (26) is declared but not claimed as tested
 *
 * DISCRIMINATION: on the pre-fix tree `lib/node-support.js` did not exist, so
 * N1-N4 and N8 fail with MODULE_NOT_FOUND by absence. N5, N6 and N7 fail on
 * facts measured before the change: `engines.node` was `>=20.19.0` (no
 * ceiling), install.md required "Node.js 18", and doctor's --json body had no
 * `node` key. Post-fix: 8 of 8.
 *
 * Run: node tests/node-support.test.js
 */

'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const PKG = require(path.join(ROOT, 'package.json'));
const NS = require(path.join(ROOT, 'lib', 'node-support'));
const WF = path.join(ROOT, '.github', 'workflows', 'test.yml');
const INSTALL = path.join(ROOT, 'docs', 'getting-started', 'install.md');

let pass = 0;
let fail = 0;
function test(name, fn) {
    try {
        const r = fn();
        if (r === true) { pass++; console.log('  \u2713 ' + name); }
        else { fail++; console.log('  \u2717 ' + name + (r ? ': ' + r : '')); }
    } catch (e) {
        fail++;
        console.log('  \u2717 ' + name + ': ' + String((e && e.message) || e).split('\n')[0]);
    }
}

/** One workflow job's text, by its top-level key. */
function jobBlock(name) {
    const src = fs.readFileSync(WF, 'utf8');
    const at = src.indexOf('\n  ' + name + ':');
    if (at < 0) return '';
    const rest = src.slice(at + 1);
    const next = rest.search(/\n {2}[a-z][a-z0-9-]*:\s*\n/);
    return next >= 0 ? rest.slice(0, next) : rest;
}

const NODE_IN = (block) => (String(block).match(/node-version:\s*'([^']+)'/g) || [])
    .map((l) => l.replace(/.*'([^']+)'.*/, '$1'));

console.log('\n=== node support policy (#645) ===\n');

// ---------------------------------------------------------------- N1 ---
test('N1 package.json engines.node is exactly the policy admission range', () => {
    assert.deepStrictEqual(PKG.engines, { node: NS.POLICY.engines });
    return true;
});

// ---------------------------------------------------------------- N2 ---
test('N2 the range admits the floor and rejects both ends', () => {
    assert.strictEqual(NS.admits(NS.POLICY.floor), true, 'the floor is not admitted');
    assert.strictEqual(NS.admits('20.18.9'), false, '20.18.x was admitted below the 20.19 floor');
    assert.strictEqual(NS.admits('25.0.0'), false, '25.x was admitted past the exclusive ceiling');
    assert.strictEqual(NS.admits('24.99.99'), true, 'the newest tested major is not admitted');
    assert.strictEqual(NS.admits('v22.24.0'), true, 'a v-prefixed LTS version is not admitted');
    assert.strictEqual(NS.admits('not-a-version'), false, 'an unparsable version was admitted');
    return true;
});

// ---------------------------------------------------------------- N3 ---
test('N3 every line gets its honest verdict', () => {
    const ok = ['22.24.0', '24.22.1'];
    for (const v of ok) {
        const r = NS.check(v);
        assert.strictEqual(r.status, 'ok', v + ' answered ' + r.status + ': ' + r.message);
    }
    const eolFloor = NS.check('20.19.0');
    assert.strictEqual(eolFloor.status, 'warn', 'the EOL floor must warn, not pass');
    assert.match(eolFloor.message, /End-of-Life/);
    assert.match(eolFloor.message, /2026-04-30/);

    const newer = NS.check('26.15.0');
    assert.strictEqual(newer.status, 'warn', '26 (newer than tested) must warn');
    assert.match(newer.message, /newer than the tested ceiling/);

    for (const v of ['21.7.3', '25.9.0']) {
        const r = NS.check(v);
        assert.strictEqual(r.status, 'warn', v + ' (odd line) answered ' + r.status);
        assert.match(r.message, /odd/);
    }

    const below = NS.check('19.9.0');
    assert.strictEqual(below.status, 'fail', 'a below-floor version must fail');
    assert.match(below.message, /below the declared floor/);

    const unknown = NS.check('garbage');
    assert.strictEqual(unknown.status, 'unknown', 'an unparsable version must not pass');
    assert.strictEqual(unknown.ok, false);
    return true;
});

// ---------------------------------------------------------------- N4 ---
test('N4 only a below-floor version is a failure - a newer major warns', () => {
    assert.strictEqual(NS.fails('19.9.0'), true);
    assert.strictEqual(NS.fails('20.19.0'), false, 'the admitted EOL floor fails');
    assert.strictEqual(NS.fails('26.15.0'), false, 'a newer-than-tested major changed the exit code');
    assert.strictEqual(NS.fails('garbage'), false, 'an unknown version changed the exit code');
    return true;
});

// ---------------------------------------------------------------- N5 ---
test('N5 the CI matrix runs the floor, the LTS line and the tested ceiling', () => {
    const floor = NODE_IN(jobBlock('floor'));
    const ci = NODE_IN(jobBlock('ci'));
    const ceiling = NODE_IN(jobBlock('ceiling'));
    const ceilingWall = NODE_IN(jobBlock('ceiling-wall'));
    assert.deepStrictEqual(floor, ['20.19'], 'the floor job moved: ' + JSON.stringify(floor));
    assert.deepStrictEqual(ci, ['22'], 'the ci job moved: ' + JSON.stringify(ci));
    assert.deepStrictEqual(ceiling, ['24'], 'the ceiling job moved: ' + JSON.stringify(ceiling));
    assert.deepStrictEqual(ceilingWall, ['24'], 'the ceiling-wall job moved: ' + JSON.stringify(ceilingWall));
    // The floor job is the engines floor, to the minor.
    assert.strictEqual(floor[0], NS.POLICY.floor.split('.').slice(0, 2).join('.'));
    // No job tests a version the policy does not name.
    const all = NODE_IN(fs.readFileSync(WF, 'utf8'));
    const allowed = new Set([floor[0], '22', '24'].concat(NS.POLICY.tested.map(String)));
    const strays = all.filter((v) => !allowed.has(v));
    assert.deepStrictEqual(strays, [], 'jobs run node versions outside the policy: ' + JSON.stringify(strays));
    return true;
});

// ---------------------------------------------------------------- N6 ---
test('N6 the install page states the policy and no longer claims Node 18', () => {
    const doc = fs.readFileSync(INSTALL, 'utf8');
    assert.ok(doc.includes(NS.POLICY.engines), 'the page does not name the admission range');
    assert.ok(doc.includes(NS.POLICY.floor), 'the page does not name the floor');
    for (const major of NS.POLICY.tested) {
        assert.match(doc, new RegExp('\\| ' + major + '\\.x \\|'), 'the page has no row for ' + major + '.x');
    }
    assert.ok(doc.includes(NS.POLICY.eol[20]), 'the page does not state the 20.x EOL date');
    assert.ok(doc.includes(String(NS.POLICY.currentLts.major) + '.x'), 'the page does not name the current LTS');
    assert.ok(!/Node\.js 18|nvm install 18|v18\.x/.test(doc), 'the page still claims Node 18');
    return true;
});

// ---------------------------------------------------------------- N7 ---
test('N7 vant doctor carries the verdict in JSON and in the human report', () => {
    const json = spawnSync(process.execPath, [path.join(ROOT, 'bin', 'doctor.js'), '--json'], {
        cwd: ROOT, encoding: 'utf8', timeout: 60000,
        env: Object.assign({}, process.env, { VANT_NODE_PARITY: 'off' })
    });
    assert.ok(json.status === 0 || json.status === 1, 'doctor exited ' + json.status + ' (usage/crash)');
    let report;
    try { report = JSON.parse(json.stdout); } catch (e) {
        return 'doctor --json did not print JSON: ' + String(json.stdout).slice(0, 160);
    }
    assert.ok(report.node && typeof report.node === 'object', 'doctor --json carries no node verdict');
    assert.strictEqual(report.node.version, process.versions.node, 'the verdict is not for the running node');
    assert.strictEqual(report.node.status, NS.check().status, 'doctor and the policy disagree');

    const human = spawnSync(process.execPath, [path.join(ROOT, 'bin', 'doctor.js')], {
        cwd: ROOT, encoding: 'utf8', timeout: 60000,
        env: Object.assign({}, process.env, { VANT_NODE_PARITY: 'off' })
    });
    assert.match(human.stdout, /^node: v\d+\.\d+\.\d+ {2}[A-Z]+ - /m, 'the human report has no node: line');
    return true;
});

// ---------------------------------------------------------------- N8 ---
test('N8 every supported line has an ISO EOL date; the current LTS stays untested', () => {
    const ISO = /^\d{4}-\d{2}-\d{2}$/;
    for (const major of NS.POLICY.tested) {
        assert.ok(NS.POLICY.ltsEol[major], 'no EOL date for supported line ' + major);
        assert.match(NS.POLICY.ltsEol[major], ISO, 'line ' + major + ' EOL is not ISO');
    }
    for (const [major, at] of Object.entries(NS.POLICY.eol)) {
        assert.match(at, ISO, 'EOL for ' + major + ' is not ISO');
    }
    assert.strictEqual(NS.POLICY.tested.indexOf(NS.POLICY.currentLts.major), -1,
        'the current LTS is claimed as tested, but no CI job runs it');
    assert.ok(NS.POLICY.currentLts.eol, 'the current LTS has no EOL date to publish');
    return true;
});

console.log('\n=== node-support: ' + pass + ' passed, ' + fail + ' failed ===');
process.exit(fail === 0 ? 0 : 1);
