#!/usr/bin/env node
/**
 * Round 70 - `vant org demo` graded one step and printed a whole org chart.
 *
 * `bin/org.js` graded `createOrg` only:
 *
 *     const dept = teams.createDept('Research', { org: org.id });
 *     const team = teams.createTeam('Wranglers', { dept: dept.id });
 *     ...
 *     console.log('  dept: ', dept.id, dept.name);
 *
 * So a refused `createDept` left `dept.id === undefined`, the team was built
 * with no parent, an agent was spawned, every line printed `undefined`, and the
 * process exited 0 - a half-built org reported as a complete demonstration.
 *
 * The demo now stops at the first refusal, names it with its code, and exits 1.
 *
 * Which pins are discriminating: T1, T2 and T3 fail on the pre-fix bin (it
 * exits 0 and prints the chart); T4 is the CONTROL that must pass in both
 * trees. Every step is stubbed by a `-r` preload, so the pin grades the bin's
 * grading, not the library's refusal, and no org chart is written to any store.
 *
 * T4 grades the printed chart, not the exit status: measured on this tree (and
 * on HEAD), `vant org demo` prints its chart and then does not exit even with
 * `agents.flush` stubbed - the boot restore leaves the process alive in a
 * throwaway cwd. That hang is outside this lane; the refused pins exit through
 * `process.exit(1)` and are graded on their status.
 *
 * Run: node tests/audit-round70-orgdemo.test.js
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
    } catch (e) { results.failed++; console.log(`  \u2717 ${name}: ${e.message}`); }
}
const ok = () => ({ success: true });
const bad = (m) => ({ success: false, error: m });

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'r70-orgdemo-'));
const MARKER_SPAWN = path.join(TMP, 'spawn-called.marker');
const MARKER_ASSIGN = path.join(TMP, 'assign-called.marker');

const TEAMS = JSON.stringify(path.join(ROOT, 'lib', 'teams'));
const AGENTS = JSON.stringify(path.join(ROOT, 'lib', 'agents'));

// Every preload stubs the whole flow; only the graded step differs. That keeps
// the run off the real store (no teams.json, no agents.json) and fast.
function buildPreload(file, { refuse = null } = {}) {
    const p = path.join(TMP, file);
    const body =
        'const fs = require("fs");\n' +
        'const teams = require(' + TEAMS + ');\n' +
        'const agents = require(' + AGENTS + ');\n' +
        'teams.createOrg = () => ' + (refuse === 'org'
            ? '({ error: "org refused (pin)", code: "E_PIN_ORG" })'
            : '({ id: "org_pin", name: "DemoOrgPin" })') + ';\n' +
        'teams.createDept = () => ' + (refuse === 'dept'
            ? '({ error: "dept refused (pin)", code: "E_PIN_DEPT" })'
            : '({ id: "dept_pin", name: "Research" })') + ';\n' +
        'teams.createTeam = () => ' + (refuse === 'team'
            ? '({ error: "team refused (pin)", code: "E_PIN_TEAM" })'
            : '({ id: "team_pin", name: "Wranglers" })') + ';\n' +
        'teams.createRole = () => ' + (refuse === 'role'
            ? '({ error: "role refused (pin)", code: "E_PIN_ROLE" })'
            : '({ id: "role_pin", name: "agent-wrangler" })') + ';\n' +
        'teams.assign = function () { fs.writeFileSync(' + JSON.stringify(MARKER_ASSIGN) + ', "1"); ' +
            (refuse === 'assign' ? 'return { error: "assign refused (pin)", code: "E_PIN_ASSIGN" };' : 'return { brain: "pin", org: "org_pin" };') + ' };\n' +
        'agents.spawn = function () { fs.writeFileSync(' + JSON.stringify(MARKER_SPAWN) + ', "1"); ' +
            (refuse === 'spawn' ? 'return { error: "spawn refused (pin)", code: "E_PIN_SPAWN" };' : 'return { id: "agent_pin", name: "Wrangler-1", brain: "pin" };') + ' };\n' +
        'agents.flush = async () => ({ ok: true });\n';
    fs.writeFileSync(p, body);
    return p;
}

const REFUSE_DEPT = buildPreload('refuse-dept.cjs', { refuse: 'dept' });
const REFUSE_ROLE = buildPreload('refuse-role.cjs', { refuse: 'role' });
const REFUSE_SPAWN = buildPreload('refuse-spawn.cjs', { refuse: 'spawn' });
const REFUSE_ASSIGN = buildPreload('refuse-assign.cjs', { refuse: 'assign' });
const CLEAN = buildPreload('clean.cjs');

function run(pre = null, timeout = 30000) {
    for (const m of [MARKER_SPAWN, MARKER_ASSIGN]) {
        try { fs.rmSync(m, { force: true }); } catch (_e) { /* best effort */ }
    }
    const argv = pre
        ? ['-r', pre, path.join(ROOT, 'bin', 'org.js'), 'demo']
        : [path.join(ROOT, 'bin', 'org.js'), 'demo'];
    return spawnSync(process.execPath, argv, {
        cwd: TMP,
        encoding: 'utf8',
        timeout,
        env: {
            ...process.env,
            VANT_BRAIN: 'r70-orgdemo-pin',
            VANT_TMP_ROOT: path.join(TMP, 'tmp-space'),
            VANT_GATE_QUIET: '1',
            LANG: 'C'
        }
    });
}

const text = (r) => (r.stdout || '') + (r.stderr || '');

console.log('\n\ud83c\udfe2 THE ORG DEMO STOPS WHERE A STEP REFUSED\n');

test('a refused createDept stops the demo and names the code', () => {
    const r = run(REFUSE_DEPT);
    const out = text(r);
    if (r.status === 0) return bad('exit 0 after a refused createDept: ' + out.slice(0, 300));
    if (!/createDept: dept refused \(pin\) \(E_PIN_DEPT\)/.test(r.stderr || '')) {
        return bad('the refusal was not named on stderr: ' + out.slice(0, 400));
    }
    if (/Demo org flow:/.test(out)) return bad('printed the demo chart after the refusal');
    if (/^\s+team: /m.test(out)) return bad('printed a team line after the refusal');
    if (fs.existsSync(MARKER_SPAWN)) return bad('an agent was spawned after the refused dept');
    return ok();
});

test('a refused createRole stops before spawning an agent', () => {
    const r = run(REFUSE_ROLE);
    const out = text(r);
    if (r.status === 0) return bad('exit 0 after a refused createRole: ' + out.slice(0, 300));
    if (!/createRole: role refused \(pin\) \(E_PIN_ROLE\)/.test(r.stderr || '')) {
        return bad('the refusal was not named on stderr: ' + out.slice(0, 400));
    }
    if (fs.existsSync(MARKER_SPAWN)) return bad('an agent was spawned after the refused role');
    return ok();
});

test('a refused spawn stops before the assignment', () => {
    const r = run(REFUSE_SPAWN);
    const out = text(r);
    if (r.status === 0) return bad('exit 0 after a refused spawn: ' + out.slice(0, 300));
    if (!/spawn: spawn refused \(pin\) \(E_PIN_SPAWN\)/.test(r.stderr || '')) {
        return bad('the refusal was not named on stderr: ' + out.slice(0, 400));
    }
    if (fs.existsSync(MARKER_ASSIGN)) return bad('assign was reached after the refused spawn');
    return ok();
});

test('a refused assign is not printed as OK', () => {
    const r = run(REFUSE_ASSIGN);
    const out = text(r);
    if (r.status === 0) return bad('exit 0 after a refused assign: ' + out.slice(0, 300));
    if (!/assign: assign refused \(pin\) \(E_PIN_ASSIGN\)/.test(r.stderr || '')) {
        return bad('the refusal was not named on stderr: ' + out.slice(0, 400));
    }
    if (/assign: OK/.test(out)) return bad('a refused assign printed OK');
    return ok();
});

test('CONTROL: a clean demo still prints the whole flow', () => {
    const r = run(CLEAN, 8000);
    const out = text(r);
    // Status is not asserted here: see the header (the demo does not exit on
    // either tree after printing). The chart itself is the graded surface.
    for (const line of ['Demo org flow:', '  org: ', '  dept: ', '  team: ', '  role: ', '  agent: ', '  assign: OK']) {
        if (!out.includes(line)) return bad('missing line: ' + JSON.stringify(line) + ' in ' + out.slice(0, 400));
    }
    if (/undefined/.test(out.split('Demo org flow:')[1] || '')) return bad('the chart printed undefined ids');
    return ok();
});

try { fs.rmSync(TMP, { recursive: true, force: true }); } catch (_e) { /* best effort */ }

console.log(`\n${results.passed} passed, ${results.failed} failed`);
process.exit(results.failed ? 1 : 0);
