#!/usr/bin/env node
/**
 * Wave v4 org/scenario persistence pins (T1152-VANT-3DF7X).
 *
 * `vant org demo` and `vant scenario crew` both spawn agents whose roster
 * save is asynchronous. They used to discard the agents.flush() verdict, so
 * a refused roster write (for example a fail-closed lock root that cannot be
 * created) still printed the success chart or the next-step instructions and
 * exited 0.
 *
 * Technique: point VANT_BRAIN at a scratch brain and replace its `.locks`
 * path with a regular file, the same fail-closed roster lock fixture used by
 * tests/save-refusal-parity.test.js and tests/known-gap-agents-cli-persist.test.js.
 * After restoring the lock root, a control run proves both commands still
 * succeed and persist the roster when locks work.
 *
 * Run: node tests/known-gap-org-scenario-persist.test.js
 */
'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const SCRATCH = require('./scratch-brain').scratchBrain('k12-org-scenario-persist-' + Date.now().toString(36));
const BRAIN = path.join(ROOT, 'models', 'private', SCRATCH);
const LOCKS = path.join(BRAIN, '.locks');
const ROSTER = path.join(BRAIN, 'orgchart', 'agents.json');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'k12-org-scenario-'));

process.on('exit', () => {
    try { fs.rmSync(TMP, { recursive: true, force: true }); } catch (_e) { /* best effort */ }
});

function env() {
    return {
        ...process.env,
        VANT_BRAIN: SCRATCH,
        VANT_BRAIN_QUIET: '1',
        VANT_ALLOW_SCRATCH_BRAIN: '1',
        VANT_GATE_QUIET: '1',
        VANT_TMP_ROOT: path.join(TMP, 'tmp-space'),
        LANG: 'C'
    };
}

function breakLocks() {
    fs.rmSync(LOCKS, { recursive: true, force: true });
    fs.mkdirSync(BRAIN, { recursive: true });
    fs.writeFileSync(LOCKS, 'not a directory');
}

function fixLocks() {
    fs.rmSync(LOCKS, { recursive: true, force: true });
}

// The org demo's real team steps are stubbed so this pin grades the demo's
// flush handling without writing a real org chart. Agents stay real: their
// async roster save is what the broken lock makes refuse.
const TEAMS_PRELOAD = path.join(TMP, 'stub-teams.cjs');
fs.writeFileSync(TEAMS_PRELOAD, [
    'const ROOT = ' + JSON.stringify(ROOT) + ';',
    'const teams = require(ROOT + "/lib/teams");',
    'teams.createOrg = () => ({ id: "org_pin", name: "DemoOrgPin" });',
    'teams.createDept = () => ({ id: "dept_pin", name: "Research" });',
    'teams.createTeam = () => ({ id: "team_pin", name: "Wranglers" });',
    'teams.createRole = () => ({ id: "role_pin", name: "agent-wrangler" });',
    'teams.assign = () => ({ brain: "pin", org: "org_pin" });',
    ''
].join('\n'));

function runNode(args, preload = null) {
    const argv = preload ? ['-r', preload, ...args] : args;
    return spawnSync(process.execPath, argv, {
        cwd: ROOT,
        env: env(),
        encoding: 'utf8',
        timeout: 30000
    });
}

function runOrgDemo() {
    return runNode([path.join(ROOT, 'bin', 'org.js'), 'demo'], TEAMS_PRELOAD);
}

function runScenarioCrew(name) {
    return runNode([path.join(ROOT, 'bin', 'scenario.js'), 'crew', name, '--agents', '2', '--budget', '40']);
}

let passed = 0, failed = 0;
const failures = [];
function check(name, fn) {
    try {
        fn();
        passed++;
        console.log('  ✓ ' + name);
    } catch (e) {
        failed++;
        const msg = name + ': ' + ((e && e.message) || e);
        failures.push(msg);
        console.log('  ✗ ' + msg.split('\n')[0]);
    }
}

try {
    console.log('\n=== org/scenario CLI persistence truth: pins ===\n');

    check('P1 org demo exits 1, prints the refusal and no success chart when the roster lock refuses', () => {
        breakLocks();
        let r;
        try {
            r = runOrgDemo();
        } finally {
            fixLocks();
        }
        const out = (r.stdout || '') + (r.stderr || '');
        assert.strictEqual(r.status, 1, 'org demo exit ' + r.status + ' out: ' + out.slice(0, 400));
        assert(/save REFUSED/.test(r.stderr || ''), 'org refusal line missing: ' + out.slice(0, 400));
        assert(/roster not persisted/.test(r.stderr || ''), 'org not-persisted note missing: ' + out.slice(0, 400));
        assert(!/Demo org flow:/.test(out), 'org demo printed its success chart after a refused save: ' + out.slice(0, 400));
        assert(!/Clean up with:/.test(out), 'org demo printed cleanup success after a refused save: ' + out.slice(0, 400));
        assert(!fs.existsSync(ROSTER), 'roster exists after a refused org demo save');
    });

    check('P2 control: org demo with a working lock exits 0, prints the chart and persists the roster', () => {
        const r = runOrgDemo();
        const out = (r.stdout || '') + (r.stderr || '');
        assert.strictEqual(r.status, 0, 'org demo exit ' + r.status + ' out: ' + out.slice(0, 500));
        assert(/Demo org flow:/.test(r.stdout || ''), 'org success chart missing: ' + out.slice(0, 400));
        assert(/Clean up with:/.test(r.stdout || ''), 'org chart tail missing: ' + out.slice(0, 400));
        assert(fs.existsSync(ROSTER), 'roster missing after a clean org demo');
    });

    check('P3 scenario crew exits 1 and prints no success next-steps when the roster lock refuses', () => {
        breakLocks();
        let r;
        try {
            r = runScenarioCrew('k12-refuse-crew');
        } finally {
            fixLocks();
        }
        const out = (r.stdout || '') + (r.stderr || '');
        assert.strictEqual(r.status, 1, 'scenario crew exit ' + r.status + ' out: ' + out.slice(0, 500));
        assert(/save REFUSED/.test(r.stderr || ''), 'scenario refusal line missing: ' + out.slice(0, 500));
        assert(/roster not persisted/.test(r.stderr || ''), 'scenario not-persisted note missing: ' + out.slice(0, 500));
        assert(!/Scenario crew:/.test(out), 'scenario crew printed its success header after a refused save: ' + out.slice(0, 500));
        assert(!/Run a gated task:/.test(out), 'scenario crew printed next-step success after a refused save: ' + out.slice(0, 500));
    });

    check('P4 control: scenario crew with a working lock exits 0, prints the crew and persists the roster', () => {
        const r = runScenarioCrew('k12-ok-crew');
        const out = (r.stdout || '') + (r.stderr || '');
        assert.strictEqual(r.status, 0, 'scenario crew exit ' + r.status + ' out: ' + out.slice(0, 500));
        assert(/Scenario crew: k12-ok-crew/.test(r.stdout || ''), 'scenario success header missing: ' + out.slice(0, 500));
        assert(/Run a gated task:/.test(r.stdout || ''), 'scenario next-step line missing: ' + out.slice(0, 500));
        assert(fs.existsSync(ROSTER), 'roster missing after a clean scenario crew');
    });
} finally {
    fixLocks();
}

console.log('\n=== org/scenario CLI persistence truth: ' + passed + ' passed, ' + failed + ' failed ===\n');
if (failed) {
    console.log('Failures:');
    for (const f of failures) console.log('  - ' + f);
}
process.exit(failed ? 1 : 0);
