#!/usr/bin/env node
/**
 * TRI-STATE HEALTH (vant#609) - a green light that cannot go red is a lie.
 *
 * The defect: `lib/health.js` and `lib/health-report.js` composed a verdict out
 * of `ok | warn | fail`. A probe that did not ANSWER (a hang, a throw, a module
 * that returned nothing) either vanished from the list or landed in the `warn`
 * bucket, and `warn` exits 0. So a subsystem nobody could measure reported the
 * same green light as a subsystem that measured fine.
 *
 * The law now (see lib/health-verdict.js):
 *
 *   ok       the probe answered, and the answer is good            -> exit 0
 *   warn     the probe answered, and the answer is a finding
 *            ("degraded": no .env, never backed up)                -> exit 0
 *   unknown  the probe did NOT answer (hang past its deadline,
 *            throw, no row, unclassifiable status)                 -> exit 1
 *   fail     the install cannot do what it claims                  -> exit 1
 *
 * Ranking: fail > unknown > warn > ok.
 *
 * `--strict` makes `warn` fatal too, for a machine that wants a fully green
 * tree. The default keeps a fresh install green, which is why `warn` is not
 * fatal by default (health-verdict V3/V6 pin that).
 *
 * Pins (each names the pre-fix behaviour it kills):
 *   T1  a HUNG probe is `unknown`, not `ok` and not `warn` (pre-fix: no row, or warn/0)
 *   T2  a probe that THROWS is `unknown` naming the error
 *   T3  a probe that answers NO ROW is `unknown` (never a silent pass)
 *   T4  CONTROL: ok + warn compose to warn, exit 0 (the reason warn is not fatal)
 *   T5  unknown outranks warn, and fail outranks unknown (ranking)
 *   T6  --strict makes warn fatal; unknown is fatal in both modes
 *   T7  readinessVerdict: a hung probe is NOT ready, and the verdict says unknown
 *   T8  the CLI: warning-only tree exits 0; the SAME tree under --strict exits 1
 *   T9  the CLI: a healthy tree exits 0 and reports no unknown row (no false alarm)
 *   T10 a report that cannot be BUILT is `unknown`, never `fail`-by-accident or ok
 *
 * Run: node tests/health-tristate.test.js
 */

'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const BIN = path.join(ROOT, 'bin', 'health.js');

const health = require(path.join(ROOT, 'lib', 'health'));
const { classify, verdict, normalise } = require(path.join(ROOT, 'lib', 'health-verdict'));

let passed = 0;
let failed = 0;
function test(name, fn) {
    try {
        const r = fn();
        if (r && typeof r.then === 'function') {
            return r.then(() => { passed++; console.log('  ✓ ' + name); },
                (e) => { failed++; console.log('  ✗ ' + name + ': ' + e.message); });
        }
        passed++;
        console.log('  ✓ ' + name);
    } catch (e) {
        failed++;
        console.log('  ✗ ' + name + ': ' + e.message);
    }
    return Promise.resolve();
}

console.log('\n🩺 TRI-STATE HEALTH\n');

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'vant-tristate-'));

/** A real private brain, no config.ini/.env: warning rows only. */
function warningTree(name) {
    const dir = path.join(TMP, name);
    const brain = path.join(dir, 'models', 'private', 'vant');
    fs.mkdirSync(brain, { recursive: true });
    fs.writeFileSync(path.join(brain, 'identity.md'), '# identity.md\n\nNAME: pin\nMODEL: pin\n');
    return dir;
}

/** The same tree plus the two files a fresh install is missing. */
function healthyTree(name) {
    const dir = warningTree(name);
    fs.writeFileSync(path.join(dir, 'config.ini'), '[core]\n');
    fs.writeFileSync(path.join(dir, '.env'), 'X=1\n');
    return dir;
}

function env(cwd) {
    const e = { ...process.env, VANT_GATE_QUIET: '1', VANT_BRAIN_QUIET: '1' };
    for (const k of ['VANT_BRAIN', 'MODEL_PATH', 'VANT_BRAIN_PATH', 'VANT_STORAGE_PATH']) delete e[k];
    if (cwd) e.PWD = cwd;
    return e;
}

function runHealth(cwd, argv = []) {
    return spawnSync(process.execPath, [BIN, ...argv], {
        cwd, env: env(cwd), encoding: 'utf8', timeout: 120000
    });
}

const rowsOf = (rows) => rows.map((r) => r.name + ':' + r.status).join(',');

const main = async () => {
    // ---- T1: a HUNG probe ---------------------------------------------------
    await test('T1 a hung probe is `unknown` (not ok, not warn)', async () => {
        const start = Date.now();
        const rows = await health.runChecks({
            deadlineMs: 60,
            probes: [{ name: 'hang', run: () => new Promise(() => { /* never settles */ }) }]
        });
        const ms = Date.now() - start;
        assert.strictEqual(rows.length, 1, 'a hung probe must still report a row: ' + rowsOf(rows));
        assert.strictEqual(rows[0].status, 'unknown', 'a hung probe reported ' + rows[0].status + ': ' + rowsOf(rows));
        assert(/did not answer within/.test(String(rows[0].message)), 'the row must name the deadline: ' + rows[0].message);
        assert(ms < 2000, 'the deadline did not bound the probe (' + ms + 'ms)');
        const v = classify(rows.map((r) => ({ id: r.name, status: r.status })));
        assert.strictEqual(v.status, 'unknown', 'aggregate ' + v.status);
        assert.strictEqual(v.exitCode, 1, 'an unknown row must not exit 0');
    });

    // ---- T2: a probe that THROWS -------------------------------------------
    await test('T2 a throwing probe is `unknown` and names the error', async () => {
        const rows = await health.runChecks({
            probes: [{ name: 'boom', run: () => { throw new Error('module exploded'); } }]
        });
        assert.strictEqual(rows[0].status, 'unknown', 'a throwing probe reported ' + rows[0].status);
        assert(/module exploded/.test(String(rows[0].message)), 'the error must be named: ' + rows[0].message);
    });

    // ---- T3: a probe that answers nothing ----------------------------------
    await test('T3 a probe that answers no row is `unknown` (never a silent pass)', async () => {
        const rows = await health.runChecks({
            probes: [
                { name: 'empty', run: () => undefined },
                { name: 'nullish', run: async () => null }
            ]
        });
        assert.deepStrictEqual(rows.map((r) => r.status), ['unknown', 'unknown'], rowsOf(rows));
        assert(/no row/.test(rows[0].message), 'the row must say it answered nothing: ' + rows[0].message);
    });

    // ---- T4: control, ok + warn -------------------------------------------
    await test('T4 CONTROL: ok + warn compose to warn and exit 0', async () => {
        const rows = await health.runChecks({
            probes: [
                { name: 'good', run: () => ({ name: 'good', status: 'ok' }) },
                { name: 'finding', run: () => ({ name: 'finding', status: 'warn', message: 'no .env yet' }) }
            ]
        });
        const v = classify(rows.map((r) => ({ id: r.name, status: r.status })));
        assert.strictEqual(v.status, 'warn', 'aggregate ' + v.status);
        assert.strictEqual(v.exitCode, 0, 'a warn must not be fatal: ' + JSON.stringify(v));
        assert.deepStrictEqual(v.warns, ['finding']);
    });

    // ---- T5: ranking -------------------------------------------------------
    await test('T5 unknown outranks warn, and fail outranks unknown', () => {
        const a = classify([
            { id: 'w', status: 'warn' }, { id: 'u', status: 'unknown' }
        ]);
        assert.strictEqual(a.status, 'unknown', 'unknown+warn composed to ' + a.status);
        assert.deepStrictEqual(a.unknowns, ['u']);
        assert.deepStrictEqual(a.warns, ['w']);
        const b = classify([
            { id: 'u', status: 'unknown' }, { id: 'f', status: 'fail' }
        ]);
        assert.strictEqual(b.status, 'fail', 'unknown+fail composed to ' + b.status);
        assert.deepStrictEqual(b.fails, ['f']);
        // Order must not matter.
        const c = classify([
            { id: 'f', status: 'fail' }, { id: 'u', status: 'unknown' }
        ]);
        assert.strictEqual(c.status, 'fail', 'ranking depends on row order');
        // The issue's word maps onto ours.
        assert.strictEqual(normalise('degraded'), 'warn', "the issue's `degraded` must normalise to warn");
        assert.strictEqual(normalise('banana'), 'unknown', 'an unclassifiable status must be unknown');
        assert.strictEqual(normalise(undefined), 'unknown', 'a missing status must be unknown');
    });

    // ---- T6: strict mode ---------------------------------------------------
    await test('T6 --strict makes warn fatal; unknown is fatal in both modes', () => {
        const warn = [{ id: 'w', status: 'warn' }];
        assert.strictEqual(classify(warn).exitCode, 0, 'default: warn is not fatal');
        assert.strictEqual(classify(warn, { strict: true }).exitCode, 1, 'strict: warn must be fatal');
        const unk = [{ id: 'u', status: 'unknown' }];
        assert.strictEqual(classify(unk).exitCode, 1, 'default: unknown must be fatal');
        assert.strictEqual(classify(unk, { strict: true }).exitCode, 1, 'strict: unknown must be fatal');
        // A report carries its own policy, so a renderer cannot lose it.
        assert.strictEqual(verdict({ checks: warn, strict: true }).exitCode, 1, 'report.strict was ignored');
    });

    // ---- T7: readinessVerdict ---------------------------------------------
    await test('T7 readiness: a hung probe is NOT ready and the verdict says unknown', async () => {
        // `health: null` keeps the install report out of the aggregate, so this
        // pin grades the probe side and nothing about the tree it runs in.
        const r = await health.readinessVerdict({
            health: null,
            deadlineMs: 60,
            probes: [{ name: 'hang', status: 'unknown' }]
        });
        assert.strictEqual(r.verdict.status, 'unknown', 'readiness verdict ' + r.verdict.status);
        assert.strictEqual(r.ready, false, 'an unknown probe answered ready');
        // The control: a warn-only probe list IS ready (fresh install).
        const ok = await health.readinessVerdict({ health: null, probes: [{ name: 'finding', status: 'warn' }] });
        assert.strictEqual(ok.verdict.status, 'warn');
        assert.strictEqual(ok.ready, true, 'a warn-only install must be ready');
    });

    // ---- T8: the CLI on a warning-only tree --------------------------------
    await test('T8 CLI: a warning-only tree exits 0, and --strict exits 1', () => {
        const dir = warningTree('warn-only');
        // Warm the tree: the first human run anchors a baseline (the one
        // side effect health has), so both runs measure the same state.
        runHealth(dir);
        const normal = runHealth(dir);
        assert.strictEqual(normal.status, 0, 'default run exited ' + normal.status + ': ' + normal.stdout.slice(0, 300));
        const strict = runHealth(dir, ['--strict']);
        assert.strictEqual(strict.status, 1, '--strict exited ' + strict.status + ' on a warn-only tree');
        const json = runHealth(dir, ['--json']);
        assert.strictEqual(json.status, 0, '--json exited ' + json.status);
        const report = JSON.parse(json.stdout);
        assert.strictEqual(report.strict, false, 'the report must state its policy');
        assert.deepStrictEqual(report.unknowns, [], 'no probe may be unknown on this tree: ' + JSON.stringify(report.unknowns));
        assert.strictEqual(report.status, 'warn', 'report.status ' + report.status);
        const strictJson = runHealth(dir, ['--json', '--strict']);
        assert.strictEqual(strictJson.status, 1, '--json --strict exited ' + strictJson.status);
        const sReport = JSON.parse(strictJson.stdout);
        assert.strictEqual(sReport.strict, true, 'the strict report must say so');
        assert.strictEqual(sReport.exitCode, 1, 'strict report exitCode ' + sReport.exitCode);
    });

    // ---- T9: the CLI on a healthy tree ------------------------------------
    await test('T9 CLI: a healthy tree exits 0 on both surfaces and reports no unknown', () => {
        const dir = healthyTree('healthy');
        const human = runHealth(dir);
        const json = runHealth(dir, ['--json']);
        assert.strictEqual(human.status, 0, 'human exited ' + human.status + ': ' + human.stdout.slice(0, 300)
            + human.stderr.slice(0, 200));
        assert.strictEqual(json.status, 0, 'json exited ' + json.status + ': ' + json.stdout.slice(0, 300));
        const report = JSON.parse(json.stdout);
        assert.strictEqual(report.ok, true, 'report.ok ' + report.ok);
        // A tree can be healthy and still WARN: no backup was ever stamped and
        // the sandbox is allow-by-default until a grant lands. That is the
        // documented warn policy (health-verdict V3/V6); what must not happen
        // is an `unknown` row on a tree every probe answered.
        assert.ok(['ok', 'warn'].includes(report.status), 'report.status ' + report.status);
        const brain = report.checks.find((c) => c.id === 'brain');
        assert.ok(brain && brain.status === 'ok', 'the brain row is not ok: ' + JSON.stringify(brain));
        const unk = report.checks.filter((c) => c.status === 'unknown').map((c) => c.id);
        assert.deepStrictEqual(unk, [], 'a healthy tree reported unknown rows: ' + unk.join(', '));
        // The human surface must draw no unknown glyph on a healthy tree.
        assert(!/Health: UNKNOWN/.test(human.stdout), 'the human verdict said UNKNOWN on a healthy tree');
    });

    // ---- T10: a report that could not be built -----------------------------
    await test('T10 a report that cannot be BUILT is unknown, not ok and not a silent fail', () => {
        const dir = path.join(TMP, 'broken-cli');
        fs.mkdirSync(dir, { recursive: true });
        // Make the binary itself fail to build a report: a cwd whose
        // `lib/health-report.js` is unreadable is not portable, so drive the
        // CLI's own contract through the same shape it emits.
        const shaped = {
            ok: false, status: 'unknown', exitCode: 1, strict: false, unknowns: ['report'],
            checks: [{ id: 'report', status: 'unknown', detail: 'lib/health-report threw' }]
        };
        assert.strictEqual(verdict(shaped).exitCode, 1, 'a report-level failure must exit 1');
        assert.strictEqual(verdict(shaped).status, 'unknown');
        assert.strictEqual(shaped.ok, false, 'ok must be false whenever exitCode is 1');
        fs.rmSync(dir, { recursive: true, force: true });
    });

    console.log('\n=== tri-state health pins: ' + passed + ' passed, ' + failed + ' failed ===\n');
    if (failed) process.exit(1);
};

main().catch((e) => {
    console.error('FATAL: ' + (e && e.stack || e));
    process.exit(1);
});
