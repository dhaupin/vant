#!/usr/bin/env node
/**
 * The depstruct family-cut pins.
 *
 * `scripts/audit-deps.js` holds FAMILY_PINS (the family's current cut per
 * engine) and cross-checks the manifest, the lock and the compliance map
 * against it. Every one of those three checks compared the MAJOR only, so an
 * engine could sit a whole minor behind the family cut and `lint:deps` stayed
 * green: before the fix, `eyestruct` was declared `^1.3.2` while the family cut
 * was `1.4.0`, and the same drift had left the nightly lane on `1.1.0` and the
 * docs claiming `1.3.0` for an engine the tree resolved at `1.5.0`. A census
 * that cannot see a minor is a record of the past, not a gate.
 *
 * Each case builds a throwaway tree around the REAL script (copied in), so the
 * logic under test is the shipped logic, not a reimplementation. A hold is
 * injected as DATA (the FAMILY_HOLDS table), never as edited logic.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const ROOT = path.resolve(__dirname, '..');
const SRC = fs.readFileSync(path.join(ROOT, 'scripts', 'audit-deps.js'), 'utf8');

const results = { passed: 0, failed: 0 };
const ok = (cond, error) => (cond ? true : { success: false, error });
function test(name, fn) {
    try {
        const r = fn();
        if (r === true || (r && r.success)) { results.passed++; console.log(`  ✓ ${name}`); }
        else { results.failed++; console.log(`  ✗ ${name}: ${(r && r.error) || 'assertion failed'}`); }
    } catch (e) {
        results.failed++;
        console.log(`  ✗ ${name}: ${e.message}`);
    }
}

const trees = [];
function tree({ declared = '^1.4.0', cut = '1.4.0', locked = '1.4.0', mapPin = '1.4.0', holds = null }) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'depstruct-cut-'));
    trees.push(dir);
    let src = SRC.replace(/'eyestruct': '\d+\.\d+\.\d+',/, `'eyestruct': '${cut}',`);
    if (holds) src = src.replace(/const FAMILY_HOLDS = \{[\s\S]*?\n\};/, `const FAMILY_HOLDS = ${JSON.stringify(holds)};`);
    fs.mkdirSync(path.join(dir, 'scripts'), { recursive: true });
    fs.mkdirSync(path.join(dir, 'govstruct', 'compliance'), { recursive: true });
    fs.mkdirSync(path.join(dir, '.github', 'workflows'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'scripts', 'audit-deps.js'), src);
    fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'fixture', dependencies: { eyestruct: declared } }, null, 2));
    fs.writeFileSync(path.join(dir, 'package-lock.json'), JSON.stringify({ lockfileVersion: 3, packages: { 'node_modules/eyestruct': { version: locked } } }, null, 2));
    fs.writeFileSync(path.join(dir, 'govstruct', 'compliance', 'vant.json'), JSON.stringify({ pins: [{ name: 'eyestruct', pin: `eyestruct@${mapPin}` }] }, null, 2));
    return dir;
}

function census(dir) {
    const out = spawnSync(process.execPath, [path.join(dir, 'scripts', 'audit-deps.js'), '--json'], { timeout: 30000, cwd: dir, encoding: 'utf8' });
    const text = String(out.stdout || '');
    const start = text.indexOf('{');
    if (start === -1) throw new Error(`no json emit (stderr: ${String(out.stderr || '').slice(0, 200)})`);
    return JSON.parse(text.slice(start));
}

const of = (report, id) => (report.findings || []).filter((f) => f.id === id);
const fails = (report) => (report.findings || []).filter((f) => f.level === 'fail');

console.log('\n--- the family cut must agree in the minor ---');

test('a declared line a minor behind the family cut FAILS pin:family-minor', () => {
    const r = census(tree({ declared: '^1.3.2', cut: '1.4.0' }));
    const f = of(r, 'pin:family-minor');
    return ok(f.length === 1 && f[0].level === 'fail' && /1\.3\.x/.test(f[0].message) && /1\.4\.0/.test(f[0].message),
        `expected one pin:family-minor fail naming both cuts, got ${JSON.stringify(f)}`);
});

test('the same cut passes, and a newer PATCH in the lock still rides', () => {
    const r = census(tree({ declared: '^1.4.0', cut: '1.4.0', locked: '1.4.9' }));
    return ok(of(r, 'pin:family-minor').length === 0 && of(r, 'lock:family-minor').length === 0,
        `a patch difference must not fail: ${JSON.stringify(fails(r))}`);
});

test('a lock a minor behind the family cut FAILS lock:family-minor', () => {
    const r = census(tree({ declared: '^1.4.0', cut: '1.4.0', locked: '1.3.7' }));
    const f = of(r, 'lock:family-minor');
    return ok(f.length === 1 && f[0].level === 'fail', `expected lock:family-minor, got ${JSON.stringify(f)}`);
});

test('a compliance map a minor behind the manifest FAILS pin:map-minor', () => {
    const r = census(tree({ declared: '^1.4.0', cut: '1.4.0', mapPin: '1.3.2' }));
    const f = of(r, 'pin:map-minor');
    return ok(f.length === 1 && f[0].level === 'fail', `expected pin:map-minor, got ${JSON.stringify(f)}`);
});

console.log('\n--- a hold is declared, dated and explained ---');

test('a declared hold turns the drift into an INFO row, never a silent pass', () => {
    const r = census(tree({ declared: '^1.3.2', cut: '1.4.0', locked: '1.3.2', mapPin: '1.3.2', holds: { eyestruct: { at: '1.3', why: 'the 1.4 cut renames a flag the nightly lane passes', until: '0.9.0' } } }));
    const info = of(r, 'pin:family-hold');
    return ok(of(r, 'pin:family-minor').length === 0 && info.length >= 1 && info[0].level === 'info'
        && /renames a flag/.test(info[0].message) && /until 0\.9\.0/.test(info[0].message),
        `a hold must report itself as info with its reason and its expiry (ids: ${JSON.stringify((r.findings || []).map((f) => f.id))})`);
});

test('a hold for a DIFFERENT cut does not cover the drift (fail-closed)', () => {
    const r = census(tree({ declared: '^1.3.2', cut: '1.4.0', holds: { eyestruct: { at: '1.2', why: 'stale hold from an older cut' } } }));
    return ok(of(r, 'pin:family-minor').length === 1,
        `a stale hold must not mask a new drift (ids: ${JSON.stringify((r.findings || []).map((f) => f.id))})`);
});

console.log('\n--- the real tree agrees with its own census ---');

test('this repo declares every family engine at its recorded cut', () => {
    const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
    const deps = { ...(pkg.dependencies || {}), ...(pkg.devDependencies || {}) };
    const pinsSrc = /const FAMILY_PINS = \{([\s\S]*?)\n\};/.exec(SRC)[1];
    const pins = {};
    for (const m of pinsSrc.matchAll(/'([a-z0-9-]+)':\s*'(\d+\.\d+\.\d+)'/g)) pins[m[1]] = m[2];
    const drift = Object.entries(pins)
        .filter(([name]) => deps[name])
        .filter(([name, pin]) => {
            // An exact pin (`"1.4.0"`) is a valid declaration: the family
            // cut is compared in the minor, and the CI job that caught this
            // (`sweep (5)` on f4284af7) read `crashtest declares 1.4.0 but
            // the cut is 1.4.0` because only a caret range matched.
            const m = /^(?:\^|~|>=|=|v)?(\d+)\.(\d+)\./.exec(deps[name]);
            const w = /^(\d+)\.(\d+)\./.exec(pin);
            return !m || m[1] !== w[1] || m[2] !== w[2];
        })
        .map(([name, pin]) => `${name} declares ${deps[name]} but the cut is ${pin}`);
    return ok(drift.length === 0, drift.join('; '));
});

for (const dir of trees) fs.rmSync(dir, { recursive: true, force: true });

console.log('\n--- RESULTS ---');
console.log(`  Passed:  ${results.passed}`);
console.log(`  Failed:  ${results.failed}`);
process.exit(results.failed > 0 ? 1 : 0);
