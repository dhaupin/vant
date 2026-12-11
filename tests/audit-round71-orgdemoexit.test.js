#!/usr/bin/env node
/**
 * Round 71 - `vant org demo` printed a whole chart and then trusted the event
 * loop to end the process.
 *
 * `bin/org.js` demo ended with `await agents.flush(); return;`. That is the
 * right ORDER (the spawn's save is async, pass 88) but the wrong contract for
 * a CLI: termination is left to "nothing else is live". One handle held by any
 * subsystem the demo booted - a bus, a beat, a lease, a socket - and the
 * command prints a complete chart and then never exits. A script that waits on
 * it cannot tell "still working" from "finished".
 *
 * Measured on this tree before the fix: `node bin/vant.js org demo` exits in
 * ~0.4s from the repo root, and the preloaded run from a throwaway cwd (the
 * shape below) exits in ~1.2s - the hang the round-70 header recorded did NOT
 * reproduce here in either environment, and an exit hook showed no watchdog
 * handle surviving (`handles=Socket`, the stdio pair). So the two pins that
 * discriminate below do not claim a red that was not measured: they INJECT
 * the class the defect describes - a live interval and a live long timer armed
 * before the bin runs - and grade that the command still ends. That is the
 * property the fix installs, and it is the property that was absent.
 *
 * Which pins are discriminating: T2 and T3 fail on the pre-fix bin (the child
 * is killed by the bound, status null, signal SIGTERM); T1, T4 and T5 are
 * CONTROLS that pass in both trees. T5 guards the fix's own risk: an explicit
 * exit that fires before the pipe drains would cut the chart's tail, so the
 * child's captured stdout must still carry the demo's last line.
 *
 * Run: node tests/audit-round71-orgdemoexit.test.js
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

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'r71-orgdemoexit-'));
const TEAMS = JSON.stringify(path.join(ROOT, 'lib', 'teams'));
const AGENTS = JSON.stringify(path.join(ROOT, 'lib', 'agents'));

// Every preload stubs the whole flow, so no org chart reaches a real store and
// the graded surface is the bin's own termination. `hold` arms the handle class
// the defect describes before the bin's first line runs.
function buildPreload(file, { refuse = null, hold = null } = {}) {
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
        'teams.createTeam = () => ({ id: "team_pin", name: "Wranglers" });\n' +
        'teams.createRole = () => ({ id: "role_pin", name: "agent-wrangler" });\n' +
        'teams.assign = () => ({ brain: "pin", org: "org_pin" });\n' +
        'agents.spawn = () => ({ id: "agent_pin", name: "Wrangler-1", brain: "pin" });\n' +
        'agents.flush = async () => ({ ok: true });\n' +
        (hold === 'interval'
            ? 'setInterval(() => {}, 1000);\n'
            : hold === 'timer'
                ? 'setTimeout(() => {}, 30000);\n'
                : '');
    fs.writeFileSync(p, body);
    return p;
}

const CLEAN = buildPreload('clean.cjs');
const HOLD_INTERVAL = buildPreload('hold-interval.cjs', { hold: 'interval' });
const HOLD_TIMER = buildPreload('hold-timer.cjs', { hold: 'timer' });
const REFUSE_DEPT = buildPreload('refuse-dept.cjs', { refuse: 'dept' });

function run(pre = null, timeout = 20000) {
    const argv = pre
        ? ['-r', pre, path.join(ROOT, 'bin', 'org.js'), 'demo']
        : [path.join(ROOT, 'bin', 'org.js'), 'demo'];
    const started = Date.now();
    const r = spawnSync(process.execPath, argv, {
        cwd: TMP,
        encoding: 'utf8',
        timeout,
        env: {
            ...process.env,
            VANT_BRAIN: 'r71-orgdemoexit-pin',
            VANT_TMP_ROOT: path.join(TMP, 'tmp-space'),
            VANT_GATE_QUIET: '1',
            LANG: 'C'
        }
    });
    r.elapsed = Date.now() - started;
    return r;
}

const text = (r) => (r.stdout || '') + (r.stderr || '');
const chartLines = ['Demo org flow:', '  org: ', '  dept: ', '  team: ', '  role: ', '  agent: ', '  assign: OK'];

console.log('\n\u23f1  THE ORG DEMO ENDS ITSELF\n');

test('CONTROL: a clean demo prints the chart and exits 0', () => {
    const r = run(CLEAN);
    const out = text(r);
    for (const line of chartLines) {
        if (!out.includes(line)) return bad('missing line: ' + JSON.stringify(line) + ' in ' + out.slice(0, 400));
    }
    if (/undefined/.test(out.split('Demo org flow:')[1] || '')) return bad('the chart printed undefined ids');
    if (r.status !== 0) return bad('exit ' + r.status + ' (' + (r.error && r.error.message) + ')');
    return ok();
});

test('a live interval left by a booted subsystem does not hold the demo open', () => {
    const r = run(HOLD_INTERVAL, 6000);
    if (r.status === null) {
        return bad('the command was still alive after ' + r.elapsed + 'ms with a live interval ' +
            '(signal ' + (r.signal || 'none') + ') - the demo returned and left the loop running: ' +
            text(r).slice(-200));
    }
    if (r.status !== 0) return bad('exit ' + r.status + ' with a live interval: ' + text(r).slice(-300));
    if (!text(r).includes('Clean up with:')) return bad('exited without the chart tail: ' + text(r).slice(-300));
    return ok();
});

test('a pending long timer does not hold the demo open either', () => {
    const r = run(HOLD_TIMER, 6000);
    if (r.status === null) {
        return bad('the command was still alive after ' + r.elapsed + 'ms with a pending 30s timer ' +
            '(signal ' + (r.signal || 'none') + ')');
    }
    if (r.status !== 0) return bad('exit ' + r.status + ' with a pending timer: ' + text(r).slice(-300));
    return ok();
});

test('CONTROL: a refused step still exits 1 and names its code', () => {
    const r = run(REFUSE_DEPT);
    if (r.status === 0) return bad('exit 0 after a refused createDept: ' + text(r).slice(0, 300));
    if (!/createDept: dept refused \(pin\) \(E_PIN_DEPT\)/.test(r.stderr || '')) {
        return bad('the refusal was not named on stderr: ' + text(r).slice(0, 400));
    }
    if (/Demo org flow:/.test(text(r))) return bad('printed the chart after the refusal');
    return ok();
});

test('CONTROL: the explicit exit does not truncate stdout on a pipe', () => {
    const r = run(CLEAN);
    const out = r.stdout || '';
    const lines = out.split('\n').map((l) => l.trim()).filter(Boolean);
    // The cleanup hint is the last thing the DEMO prints (a transform gossip
    // line can follow it on a fresh brain), so its presence on the captured
    // pipe is the proof that the exit waited for the flush.
    if (!lines.some((l) => l.startsWith('Clean up with: teams.deleteOrg('))) {
        return bad('the chart tail is missing from piped stdout: ' + out.slice(-300));
    }
    if (!out.includes('Demo org flow:')) return bad('the whole chart is missing from piped stdout');
    return ok();
});

try { fs.rmSync(TMP, { recursive: true, force: true }); } catch (_e) { /* best effort */ }

console.log(`\n${results.passed} passed, ${results.failed} failed`);
process.exit(results.failed ? 1 : 0);
