#!/usr/bin/env node
/**
 * Wave v21 upgrade pin (T1242-VANT-P07G2).
 *
 * Walks a brain from the last released fixture shape (v0.8.4, flat single-brain
 * layout) to 0.8.6 through the shipped migrate CLI. The fixture adds durable
 * legacy private data in the flat layout so the upgrade is graded on the data
 * users care about:
 *   U1  status sees the legacy brain and the fixture manifest matches disk
 *   U2  migrate --apply imports the flat brain and reaches layout v3
 *   U3  memory survives: semantic rows, durable state value, learned document
 *   U4  rules survive: the durable distrust rule still matches/quarantines rows
 *   U5  tasks survive: stream task and sudo escalation task record still read
 *   U6  doctor and health pass (exit 0, no fail/unknown checks)
 *   U7  a second migrate --apply is idempotent (no byte changes, exit 0)
 *
 * Run: VANT_GATE_STRICT=0 VANT_GATE_QUIET=1 node tests/wave-v21-upgrade.test.js
 */

'use strict';

const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const FIXTURE = path.join(ROOT, 'tests', 'fixtures', 'upgrades', 'v0.8.4-ship');
const SCRATCH = fs.mkdtempSync(path.join(os.tmpdir(), 'vant-v21-upgrade-'));
process.once('exit', () => {
    try { fs.rmSync(SCRATCH, { recursive: true, force: true }); } catch (e) { /* best effort */ }
});

let passed = 0;
let failed = 0;
const failures = [];

function check(name, fn) {
    try {
        fn();
        passed++;
        console.log('  \u2713 ' + name);
    } catch (e) {
        failed++;
        const msg = name + ': ' + ((e && e.message) || e);
        failures.push(msg);
        console.log('  \u2717 ' + msg.split('\n')[0]);
    }
}

function sha256(buf) {
    return crypto.createHash('sha256').update(buf).digest('hex');
}

function hashTree(dir) {
    const out = new Map();
    const walk = (rel) => {
        const abs = path.join(dir, rel);
        let st;
        try { st = fs.lstatSync(abs); } catch (e) { return; }
        if (st.isSymbolicLink()) return;
        if (st.isFile()) {
            out.set(rel.split(path.sep).join('/'), sha256(fs.readFileSync(abs)));
            return;
        }
        if (!st.isDirectory()) return;
        for (const name of fs.readdirSync(abs).sort()) walk(path.join(rel, name));
    };
    walk('');
    return out;
}

function cleanEnv() {
    return {
        PATH: process.env.PATH || '/usr/bin:/bin',
        HOME: SCRATCH,
        TMPDIR: SCRATCH,
        TMP: SCRATCH,
        TEMP: SCRATCH,
        VANT_NODE_PARITY: 'off',
        VANT_GATE_STRICT: '0',
        VANT_GATE_QUIET: '1'
    };
}

function makeInstall() {
    const dir = fs.mkdtempSync(path.join(SCRATCH, 'install-'));
    fs.cpSync(path.join(ROOT, 'lib'), path.join(dir, 'lib'), { recursive: true });
    fs.mkdirSync(path.join(dir, 'bin'));
    for (const bin of ['migrate.js', 'health.js', 'doctor.js', 'start.js', 'onboard.js']) {
        fs.copyFileSync(path.join(ROOT, 'bin', bin), path.join(dir, 'bin', bin));
    }
    fs.copyFileSync(path.join(ROOT, 'package.json'), path.join(dir, 'package.json'));
    fs.mkdirSync(path.join(dir, 'docs', 'security'), { recursive: true });
    fs.copyFileSync(path.join(ROOT, 'docs', 'security', 'known-gaps.md'),
        path.join(dir, 'docs', 'security', 'known-gaps.md'));
    fs.cpSync(path.join(FIXTURE, 'models'), path.join(dir, 'models'), { recursive: true });
    return dir;
}

function runCli(dir, bin, args) {
    const r = spawnSync(process.execPath, [path.join(dir, 'bin', bin), ...args], {
        cwd: dir,
        env: cleanEnv(),
        encoding: 'utf8',
        timeout: 120000,
        killSignal: 'SIGKILL'
    });
    return {
        code: r.status,
        stdout: String(r.stdout || ''),
        stderr: String(r.stderr || ''),
        out: String(r.stdout || '') + String(r.stderr || '')
    };
}

function runLib(dir, body) {
    const script = [
        'const DIR = ' + JSON.stringify(dir) + ';',
        'const out = (x) => console.log("##" + JSON.stringify(x));',
        body
    ].join('\n');
    const r = spawnSync(process.execPath, ['-e', script], {
        cwd: dir,
        env: cleanEnv(),
        encoding: 'utf8',
        timeout: 120000,
        killSignal: 'SIGKILL'
    });
    const lines = String(r.stdout || '').split('\n').filter((l) => l.startsWith('##'));
    let json = null;
    try { json = JSON.parse(lines[lines.length - 1].slice(2)); } catch (e) { json = null; }
    return { code: r.status, json, stdout: String(r.stdout || ''), stderr: String(r.stderr || '') };
}

function assertOk(r, label) {
    assert.strictEqual(r.code, 0, label + ' exited ' + r.code + ': ' + r.out.slice(-500));
    assert.ok(!/\n\s+at\s+/.test(r.out), label + ' leaked a stack trace: ' + r.out.slice(-300));
}

console.log('\nT1242-VANT-P07G2 wave v21 v0.8.4 -> 0.8.6 upgrade pins\n');

// Fixture integrity: the new fixture records every file it ships.
const manifest = JSON.parse(fs.readFileSync(path.join(FIXTURE, 'MANIFEST.json'), 'utf8'));

check('U1 the v0.8.4 fixture matches its manifest and reports the pending legacy import', () => {
    const disk = hashTree(path.join(FIXTURE, 'models'));
    const recorded = new Map(manifest.files.map((f) => [f.relpath.replace(/^models\//, ''), f.sha256]));
    assert.deepStrictEqual([...disk.keys()].sort(), [...recorded.keys()].sort(), 'fixture file set drifted');
    for (const [rel, digest] of recorded) {
        assert.strictEqual(disk.get(rel), digest, 'fixture digest drifted: ' + rel);
    }
    const dir = makeInstall();
    const st = runCli(dir, 'migrate.js', ['--status']);
    assertOk(st, 'migrate --status before upgrade');
    assert.ok(/marker version: \(none\)/.test(st.stdout), 'legacy fixture did not report no marker:\n' + st.stdout);
    assert.ok(/legacy\.multibrain-import/.test(st.stdout), 'legacy import is not pending:\n' + st.stdout);
    assert.ok(/models\/public: 21 flat \.md/.test(st.stdout), 'flat public brain evidence missing:\n' + st.stdout);
    // The upgrade path is a write only with --apply; a status must not mutate.
    assert.ok(!fs.existsSync(path.join(dir, 'models', 'private', '.layout-version.json')), 'status wrote the marker');
    fs.rmSync(dir, { recursive: true, force: true });
});

const installDir = makeInstall();
const apply = runCli(installDir, 'migrate.js', ['--apply']);
const libRead = runLib(installDir, [
    "const { Memory } = require(DIR + '/lib/memory');",
    "const stream = require(DIR + '/lib/stream');",
    "const sudo = require(DIR + '/lib/sudo');",
    "(async () => {",
    "  const m = new Memory();",
    "  await m._ready;",
    "  const clean = await m.provenance('legacy-mem-1');",
    "  const tainted = await m.provenance('legacy-mem-tainted');",
    "  const state = await m.recall('ship-state', { fresh: true });",
    "  const doc = await m.query('ship/doc');",
    "  await stream.load('fixture-stream');",
    "  const tasks = stream.list('fixture-stream');",
    "  const sudoTasks = sudo.getEscalationAuditLog(10);",
    "  out({ ids: m.experiences.map((e) => e.id).sort(), cleanFound: clean && clean.found,",
    "    taintedQuarantined: tainted && tainted.quarantined, taintedRules: tainted && tainted.rules,",
    "    stateValue: state, docValue: doc, tasks, sudoTasks });",
    "})().catch((e) => { console.error(e.stack || e); process.exit(1); });"
].join('\n'));
const health = runCli(installDir, 'health.js', ['--json']);
const doctor = runCli(installDir, 'doctor.js', ['--json']);
const beforeSecond = hashTree(path.join(installDir, 'models'));
const second = runCli(installDir, 'migrate.js', ['--apply']);
const afterSecond = hashTree(path.join(installDir, 'models'));
const statusAfter = runCli(installDir, 'migrate.js', ['--status']);

check('U2 migrate --apply imports the v0.8.4 flat brain into layout v3', () => {
    assertOk(apply, 'migrate --apply');
    assert.ok(/legacy\.multibrain-import/.test(apply.stdout), 'apply did not run legacy import:\n' + apply.stdout.slice(-500));
    assert.ok(/"verified":true/.test(apply.stdout), 'legacy import did not verify:\n' + apply.stdout.slice(-500));
    assert.ok(/Layout at v3/.test(apply.stdout), 'apply did not reach layout v3:\n' + apply.stdout.slice(-500));
    const marker = JSON.parse(fs.readFileSync(path.join(installDir, 'models', 'private', '.layout-version.json'), 'utf8'));
    assert.strictEqual(marker.version, 3, 'layout marker is v' + marker.version);
    const state = JSON.parse(fs.readFileSync(path.join(installDir, 'models', 'state.json'), 'utf8'));
    assert.deepStrictEqual(state.stack, ['vant'], 'synthesized stack is ' + JSON.stringify(state.stack));
    for (const rel of ['private/memory', 'private/state', 'private/ship', 'private/stream']) {
        assert.ok(!fs.existsSync(path.join(installDir, 'models', rel)), 'flat legacy path remains: models/' + rel);
        assert.ok(fs.existsSync(path.join(installDir, 'models', 'private', 'vant', rel.slice('private/'.length))),
            'migrated brain path missing: models/private/vant/' + rel.slice('private/'.length));
    }
    const flatPublic = fs.readdirSync(path.join(installDir, 'models', 'public')).filter((f) => f.endsWith('.md'));
    assert.deepStrictEqual(flatPublic, [], 'flat public .md files remain: ' + flatPublic.join(', '));
    assert.ok(fs.existsSync(path.join(installDir, 'models', 'public', 'vant', 'identity.md')), 'public brain identity missing');
    assert.ok(fs.existsSync(path.join(installDir, 'models', 'latent', '.resolution.vpatch')), 'models-root latent patch moved');
});

check('U3 memory survives: semantic rows, durable state, learned document', () => {
    assert.strictEqual(libRead.code, 0, 'readback script failed: ' + libRead.stderr.slice(0, 400));
    const j = libRead.json || {};
    assert.deepStrictEqual(j.ids, ['legacy-mem-1', 'legacy-mem-tainted'], 'semantic rows lost: ' + JSON.stringify(j.ids));
    assert.strictEqual(j.cleanFound, true, 'clean semantic row not readable');
    assert.deepStrictEqual(j.stateValue, { note: 'state memory survives upgrade' }, 'state memory lost: ' + JSON.stringify(j.stateValue));
    assert.ok(typeof j.docValue === 'string' && j.docValue.includes('Learned document survives'),
        'learned document lost: ' + JSON.stringify(j.docValue));
});

check('U4 rules survive: the durable distrust rule still applies after upgrade', () => {
    const j = libRead.json || {};
    assert.strictEqual(j.taintedQuarantined, true, 'tainted row lost its quarantine: ' + JSON.stringify(j));
    assert.ok(Array.isArray(j.taintedRules) && j.taintedRules.some((r) => r && r.pattern === 'legacy:*'),
        'distrust rule lost: ' + JSON.stringify(j.taintedRules));
    const rulesFile = path.join(installDir, 'models', 'private', 'vant', 'state', 'taint-distrust-rules.json.md');
    const row = JSON.parse(fs.readFileSync(rulesFile, 'utf8'));
    assert.ok(row && row.value && Array.isArray(row.value.rules), 'rules state row is malformed after upgrade');
});

check('U5 tasks survive: persisted stream task and sudo escalation record read back', () => {
    const j = libRead.json || {};
    assert.ok(Array.isArray(j.tasks) && j.tasks.some((t) => t && t.id === 'w_fixture_task' &&
        t.task && t.task.task === 'ship-task' && t.task.note === 'upgrade fixture task'),
        'stream task lost: ' + JSON.stringify(j.tasks));
    assert.ok(Array.isArray(j.sudoTasks) && j.sudoTasks.some((e) => e && e.taskId === 'fix-task-1'),
        'sudo task record lost: ' + JSON.stringify(j.sudoTasks));
    assert.ok(fs.existsSync(path.join(installDir, 'models', 'private', 'vant', 'sudo', 'escalations.jsonl')),
        'legacy sudo audit was not carried into the brain');
    assert.ok(!fs.existsSync(path.join(installDir, 'models', 'private', 'sudo', 'escalations.jsonl')),
        'legacy sudo audit file was left behind after carry');
});

check('U6 doctor and health pass on the upgraded brain', () => {
    assertOk(health, 'health');
    let h = null;
    try { h = JSON.parse(health.stdout); } catch (e) { h = null; }
    assert.ok(h && Array.isArray(h.checks), 'health --json did not parse: ' + health.stdout.slice(0, 300));
    assert.strictEqual(h.exitCode, 0, 'health exitCode is ' + h.exitCode);
    assert.notStrictEqual(h.status, 'fail', 'health status is fail');
    for (const id of ['brain', 'migration', 'audit-ledger']) {
        const row = h.checks.find((c) => c.id === id);
        assert.ok(row && row.status === 'ok', 'health row ' + id + ' is not ok: ' + JSON.stringify(row));
    }
    assertOk(doctor, 'doctor');
    let d = null;
    try { d = JSON.parse(doctor.stdout); } catch (e) { d = null; }
    assert.ok(d && d.counts, 'doctor --json did not parse: ' + doctor.stdout.slice(0, 300));
    assert.strictEqual(d.counts.fail, 0, 'doctor reported failures: ' + JSON.stringify(d.fails));
    assert.strictEqual(d.counts.unknown, 0, 'doctor could not measure: ' + JSON.stringify(d.unknowns));
    assert.notStrictEqual(d.status, 'fail', 'doctor status is fail');
});

check('U7 a second migrate --apply is idempotent and changes no byte', () => {
    assertOk(second, 'second migrate --apply');
    assert.ok(/Nothing to migrate/.test(second.out), 'second apply did not settle:\n' + second.out.slice(-400));
    const keys = [...new Set([...beforeSecond.keys(), ...afterSecond.keys()])].sort();
    const changed = keys.filter((rel) => beforeSecond.get(rel) !== afterSecond.get(rel));
    assert.deepStrictEqual(changed, [], 'second apply changed: ' + changed.join(', '));
    assertOk(statusAfter, 'status after upgrade');
    assert.ok(/✓ up to date/.test(statusAfter.stdout), 'status is not up to date:\n' + statusAfter.stdout);
    assert.ok(/marker version: v3/.test(statusAfter.stdout), 'marker version moved:\n' + statusAfter.stdout);
});

console.log('\n=== T1242-VANT-P07G2 wave v21 upgrade: ' + passed + ' passed, ' + failed + ' failed ===\n');
if (failed) {
    for (const f of failures) console.log('  - ' + f);
    process.exit(1);
}
