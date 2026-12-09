#!/usr/bin/env node
/**
 * Round 68 - CLI print sites that reported success without reading the verdict.
 *
 * Measured on the pre-fix tree (temp cwd, clean env):
 *
 *   vant rls workspace ten-ghost
 *     -> "Workspace set: ten-ghost", exit 0
 *     lib/rls.js `setWorkspace()` answers `false` for an unknown or forbidden
 *     workspace (round 67); the bin never read it.
 *
 *   vant habitat init ten-a      (a workspace that already existed)
 *     -> "✓ Workspace created: ten-a", exit 0
 *     `createWorkspace()` rebuilds the roles table (owner only), so a second
 *     init SILENTLY DROPPED every grant the workspace had. Creation read as
 *     success while the workspace's authority was replaced.
 *
 *   vant habitat policy res '[]'
 *     -> "✓ Policy set for res", exit 0, boundaries showing the DEFAULT policy
 *     `setPolicy()` spreads the payload over `defaultPolicy`; a spread of an
 *     array (or null) is the defaults, so a malformed policy read as applied.
 *
 * Which pins are discriminating: T1, T3 and T5 fail on the pre-fix bins.
 * T2, T4 and T6 are controls and must pass in BOTH trees. T3 also proves the
 * grant survives the refused re-create, which is the damage the old success
 * line hid.
 *
 * Run: node tests/audit-round68-cliverdict.test.js
 */

const { spawnSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const ROOT = path.resolve(__dirname, '..');

const results = { passed: 0, failed: 0 };
function test(name, fn) {
    try {
        const r = fn();
        if (r === true || (r && r.success)) { results.passed++; console.log(`  \u2713 ${name}`); }
        else { results.failed++; console.log(`  \u2717 ${name}: ${(r && r.error) || 'assertion failed'}`); }
    } catch (e) {
        results.failed++;
        console.log(`  \u2717 ${name}: ${e.message}`);
    }
}
const ok = () => ({ success: true });
const bad = (m) => ({ success: false, error: m });

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'r68-cliverdict-'));

function run(bin, args) {
    return spawnSync(process.execPath, [path.join(ROOT, 'bin', bin), ...args], {
        cwd: TMP,
        encoding: 'utf8',
        timeout: 30000,
        env: {
            ...process.env,
            VANT_BRAIN: '',
            VANT_TMP_ROOT: path.join(TMP, 'tmp-space'),
            VANT_GATE_QUIET: '1',
            LANG: 'C'
        }
    });
}
const text = (r) => (r.stdout || '') + (r.stderr || '');

console.log('\n\ud83d\udd10 CLI VERDICTS: THE PRINT SITE READS THE ANSWER\n');

// ---- lib/rls.js via bin/rls.js ------------------------------------------

test('R68-L1-T1 an unknown workspace refuses and names the code', () => {
    const r = run('rls.js', ['workspace', 'ten-ghost']);
    if (r.status === 0) return bad('exit 0: ' + text(r).slice(0, 300));
    if (/Workspace set/.test(r.stdout || '')) return bad('printed a success line: ' + r.stdout);
    if (!/RLS_WORKSPACE_UNKNOWN/.test(r.stderr || '')) return bad('no typed code on stderr: ' + text(r).slice(0, 300));
    return ok();
});

test('R68-L1-T2 CONTROL: a known workspace still switches and says so', () => {
    const r = run('rls.js', ['workspace', 'default']);
    if (r.status !== 0) return bad('exit ' + r.status + ': ' + text(r).slice(0, 300));
    if (!/Workspace set: default/.test(r.stdout || '')) return bad('no success line: ' + r.stdout);
    return ok();
});

// ---- lib/habitat.js via bin/habitat.js ----------------------------------

test('R68-L1-T3 init over an existing workspace refuses and keeps its grants', () => {
    const first = run('habitat.js', ['init', 'ten-a']);
    if (first.status !== 0) return bad('seed init failed: ' + text(first).slice(0, 300));
    const grant = run('habitat.js', ['grant', 'ten-a', 'viewer', 'u-survivor']);
    if (grant.status !== 0) return bad('seed grant failed: ' + text(grant).slice(0, 300));
    const again = run('habitat.js', ['init', 'ten-a']);
    if (again.status === 0) return bad('a second init reported success: ' + again.stdout);
    if (!/E_WORKSPACE_EXISTS/.test(again.stderr || '')) return bad('no typed code: ' + text(again).slice(0, 300));
    const roles = run('habitat.js', ['roles', 'ten-a', 'u-survivor']);
    if (roles.status !== 0) return bad('roles exit ' + roles.status + ': ' + text(roles).slice(0, 300));
    if (!/viewer/.test(roles.stdout || '')) return bad('the grant was lost: ' + roles.stdout);
    return ok();
});

test('R68-L1-T4 CONTROL: --force still re-creates an existing workspace', () => {
    const r = run('habitat.js', ['init', 'ten-a', '--force']);
    if (r.status !== 0) return bad('exit ' + r.status + ': ' + text(r).slice(0, 300));
    if (!/Workspace created/.test(r.stdout || '')) return bad('no success line: ' + r.stdout);
    return ok();
});

test('R68-L1-T5 an array policy is refused instead of applied as defaults', () => {
    const r = run('habitat.js', ['policy', 'res-array', '[]']);
    if (r.status === 0) return bad('exit 0 for a malformed policy: ' + text(r).slice(0, 300));
    if (/Policy set/.test(r.stdout || '')) return bad('printed "Policy set": ' + r.stdout);
    if (!/E_POLICY_SHAPE/.test(r.stderr || '')) return bad('no typed code: ' + text(r).slice(0, 300));
    const b = run('habitat.js', ['boundaries']);
    if (/res-array/.test(b.stdout || '')) return bad('the boundary was still set: ' + b.stdout);
    return ok();
});

test('R68-L1-T6 CONTROL: a real policy object is still set and shown', () => {
    const r = run('habitat.js', ['policy', 'res-ok', '{"readableBy":["role:viewer"]}']);
    if (r.status !== 0) return bad('exit ' + r.status + ': ' + text(r).slice(0, 300));
    const b = run('habitat.js', ['boundaries']);
    if (!/res-ok/.test(b.stdout || '') || !/role:viewer/.test(b.stdout || '')) {
        return bad('boundary not shown: ' + b.stdout);
    }
    return ok();
});

try { fs.rmSync(TMP, { recursive: true, force: true }); } catch (_e) { /* best effort */ }

console.log(`\n${results.passed} passed, ${results.failed} failed`);
process.exit(results.failed ? 1 : 0);
