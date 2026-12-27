#!/usr/bin/env node
/**
 * Pins for the agents CLI's honest roster persistence (T1149-VANT-1TGH8).
 *
 * `vant agents spawn`, `kill` and `prune` drain the serialized save chain, but
 * the CLI used to discard the save verdict: spawn ignored flush(), kill read
 * only the first refusal then ignored the retry, and prune checked a
 * `persisted` field flush() never returns (`_saveAgents` returns `{ok:false}`).
 * A refused roster write therefore printed "(persisted)" and exited 0.
 *
 * Technique: the fail-closed roster lock root (models/private/<brain>/.locks)
 * is replaced by a regular file, so every lock acquisition fails natively.
 * After restoring the root, a fresh CLI process proves the refused mutation
 * did not land (the agent is still on disk).
 *
 * Run: node tests/known-gap-agents-cli-persist.test.js
 */
'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const SCRATCH = require('./scratch-brain').scratchBrain('k7-agents-cli-' + Date.now().toString(36));
const BRAIN = path.join(ROOT, 'models', 'private', SCRATCH);
const LOCKS = path.join(BRAIN, '.locks');
const ROSTER = path.join(BRAIN, 'orgchart', 'agents.json');

function env() {
    return {
        ...process.env,
        VANT_BRAIN: SCRATCH,
        VANT_BRAIN_QUIET: '1',
        VANT_ALLOW_SCRATCH_BRAIN: '1',
    };
}

function run(args) {
    return spawnSync(process.execPath, [path.join(ROOT, 'bin', 'agents.js'), ...args], {
        cwd: ROOT,
        env: env(),
        encoding: 'utf8',
        timeout: 30000,
    });
}

function breakLocks() {
    fs.rmSync(LOCKS, { recursive: true, force: true });
    fs.mkdirSync(BRAIN, { recursive: true });
    fs.writeFileSync(LOCKS, 'not a directory');
}

function fixLocks() {
    fs.rmSync(LOCKS, { recursive: true, force: true });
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
    console.log('\n=== agents CLI persistence truth: pins ===\n');

    let agentId = null;

    check('A1 spawn exits 1 and never claims persisted when the roster lock refuses', () => {
        breakLocks();
        let r;
        try {
            r = run(['spawn', 'k7-cli-refuse-spawn']);
        } finally {
            fixLocks();
        }
        assert.strictEqual(r.status, 1, 'spawn exit ' + r.status + ' stderr: ' + r.stderr.slice(0, 300));
        assert(/save REFUSED/.test(r.stderr), 'refusal line missing: ' + r.stderr.slice(0, 300));
        assert(/roster not persisted/.test(r.stderr), 'not-persisted note missing: ' + r.stderr.slice(0, 300));
        assert(!/persisted \(agents\.json\)/.test(r.stdout), 'spawn falsely claimed persistence: ' + r.stdout.slice(0, 300));
        assert(!fs.existsSync(ROSTER), 'roster file exists after a refused save');
    });

    check('A2 control: spawn with a working lock exits 0, prints persisted and writes the roster', () => {
        const r = run(['spawn', 'k7-cli-persist-probe']);
        assert.strictEqual(r.status, 0, 'spawn exit ' + r.status + ' stderr: ' + r.stderr.slice(0, 300));
        assert(/persisted \(agents\.json\)/.test(r.stdout), 'success line missing: ' + r.stdout.slice(0, 300));
        agentId = (r.stdout.match(/agent_[a-z0-9]+/) || [])[0] || null;
        assert(agentId, 'agent id not parsed from stdout: ' + r.stdout.slice(0, 300));
        assert(fs.existsSync(ROSTER), 'roster file missing after success');
    });

    check('A3 kill exits 1 when the follow-up flush refuses, and the disk roster keeps the agent', () => {
        assert(agentId, 'precondition: a2 must have spawned an agent');
        breakLocks();
        let r;
        try {
            r = run(['kill', agentId]);
        } finally {
            fixLocks();
        }
        assert.strictEqual(r.status, 1, 'kill exit ' + r.status + ' stderr: ' + r.stderr.slice(0, 300));
        assert(/save REFUSED/.test(r.stderr), 'kill refusal line missing: ' + r.stderr.slice(0, 300));
        assert(/roster not persisted/.test(r.stderr), 'kill not-persisted note missing: ' + r.stderr.slice(0, 300));
        assert(!/\(persisted\)/.test(r.stdout), 'kill falsely claimed persistence: ' + r.stdout.slice(0, 300));
        const list = run(['list']);
        assert.strictEqual(list.status, 0, 'list exit ' + list.status);
        assert(list.stdout.includes(agentId), 'killed agent vanished from disk after a refused save: ' + list.stdout.slice(0, 300));
    });

    check('A4 prune exits 1 on a refused save (flush returns ok:false, not persisted:false)', () => {
        assert(agentId, 'precondition: a2 must have spawned an agent');
        const rows = JSON.parse(fs.readFileSync(ROSTER, 'utf8'));
        const row = rows.find((r) => Array.isArray(r) && r[0] === agentId);
        assert(row && row[1], 'roster row for ' + agentId + ' missing');
        row[1].state = 'idle';
        row[1].created = 1;
        fs.writeFileSync(ROSTER, JSON.stringify(rows, null, 2));
        breakLocks();
        let r;
        try {
            r = run(['prune']);
        } finally {
            fixLocks();
        }
        assert.strictEqual(r.status, 1, 'prune exit ' + r.status + ' stderr: ' + r.stderr.slice(0, 300));
        assert(/save REFUSED/.test(r.stderr), 'prune refusal line missing: ' + r.stderr.slice(0, 300));
        assert(/roster not persisted/.test(r.stderr), 'prune not-persisted note missing: ' + r.stderr.slice(0, 300));
        assert(!/\(persisted\)/.test(r.stdout), 'prune falsely claimed persistence: ' + r.stdout.slice(0, 300));
        const list = run(['list']);
        assert(list.stdout.includes(agentId), 'pruned agent vanished from disk after a refused save: ' + list.stdout.slice(0, 300));
    });

    check('A5 control: prune with a working lock exits 0, persists and the stale agent is gone', () => {
        const r = run(['prune']);
        assert.strictEqual(r.status, 0, 'prune exit ' + r.status + ' stderr: ' + r.stderr.slice(0, 300));
        assert(/Pruned \d+ stale idle agents \(persisted\)/.test(r.stdout), 'prune success line missing: ' + r.stdout.slice(0, 300));
        const list = run(['list']);
        assert(!list.stdout.includes(agentId), 'pruned agent still listed after a successful save: ' + list.stdout.slice(0, 300));
    });
} finally {
    fixLocks();
}

console.log('\n=== agents CLI persistence truth: ' + passed + ' passed, ' + failed + ' failed ===\n');
if (failed) {
    console.log('Failures:');
    for (const f of failures) console.log('  - ' + f);
}
process.exit(failed ? 1 : 0);
