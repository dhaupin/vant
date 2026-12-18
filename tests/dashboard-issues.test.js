#!/usr/bin/env node
/**
 * Pins for the dashboard issue model (scripts/dashboard-issues.js).
 *
 * The census is a claim about 47 modules and a 12-check model, so the pins
 * grade the model itself: it must be deterministic, it must cover every
 * registry module, its lanes must be the registry's own, and the accepted
 * backlog must equal what the tree actually has (a silent drift either way is
 * the failure the gate exists to catch).
 *
 * I6 grades the gate through a CHILD process with a temp baseline, so a gate
 * that always exits 0 cannot pass this suite.
 */

'use strict';

const assert = require('assert');
const { execFileSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const SCRIPT = path.join(ROOT, 'scripts/dashboard-issues.js');
const model = require(SCRIPT);

let passed = 0;
let failed = 0;
const results = [];
function pin(id, fn) {
    try {
        fn();
        passed++;
        results.push('  ✓ ' + id);
    } catch (e) {
        failed++;
        results.push('  ✗ ' + id + ' — ' + e.message);
    }
}

const report = model.build(ROOT);

pin('I1 the census builds and covers every registry module', () => {
    assert.ok(!report.error, 'build error: ' + report.error);
    const registry = model.readRegistry(ROOT).modules;
    assert.ok(registry.length >= 40, 'expected the real registry, saw ' + registry.length + ' module(s)');
    const seen = new Set(report.issues.map((i) => i.module));
    for (const m of registry) assert.ok(seen.has(m.id), 'no issues for registry module ' + m.id);
    assert.strictEqual(report.counts.modules, registry.length);
});

pin('I2 every issue carries a lane, a team, a check and a severity', () => {
    const ids = new Set(model.CHECKS.map((c) => c.id));
    for (const i of report.issues) {
        assert.ok(i.lane && i.lane !== 'unfiled' || i.check === 'manifest', i.id + ' has no lane');
        assert.ok(i.team, i.id + ' has no team');
        assert.ok(ids.has(i.check), i.id + ' has an unknown check');
        assert.ok(['blocker', 'major', 'minor'].includes(i.severity), i.id + ' has no severity');
        assert.ok(['pass', 'open', 'n/a', 'justified', 'unproven'].includes(i.verdict), i.id + ' has a bad verdict');
    }
});

pin('I3 every lane is a registry section or a declared infrastructure lane', () => {
    const sections = new Set(model.readRegistry(ROOT).modules.map((m) => model.laneOf(m)));
    const infra = new Set(model.INFRA_LANES);
    for (const lane of report.lanes) {
        assert.ok(lane === 'unfiled' || sections.has(lane) || infra.has(lane),
            'lane ' + lane + ' is neither a registry section nor declared in EDGE_TEAMS');
    }
    for (const lane of infra) assert.ok(report.lanes.includes(lane), 'declared infra lane ' + lane + ' has no team');
});

pin('I4 the census is deterministic (two builds agree)', () => {
    const again = model.build(ROOT);
    assert.deepStrictEqual(again.counts, report.counts);
    assert.deepStrictEqual(again.issues.map((i) => i.id), report.issues.map((i) => i.id));
});

pin('I5 the committed report matches the tree', () => {
    const onDisk = JSON.parse(fs.readFileSync(path.join(ROOT, 'labs/issues/dashboard.json'), 'utf8'));
    assert.deepStrictEqual(onDisk.counts, report.counts, 'labs/issues/dashboard.json is stale - rerun the census');
    assert.deepStrictEqual(onDisk.issues.map((i) => i.id + '=' + i.verdict), report.issues.map((i) => i.id + '=' + i.verdict));
});

pin('I6 the gate refuses a baseline that does not describe the tree', () => {
    // The gate has two directions and the pin must not depend on the backlog
    // being non-empty: a baseline that names a row the tree no longer has is
    // just as wrong as one that hides an open row, and it is always
    // reproducible. Both directions exit 1.
    const tmp = path.join(os.tmpdir(), 'dash-issues-baseline-' + process.pid + '.json');
    const run = (accepted) => {
        fs.writeFileSync(tmp, JSON.stringify({ accepted }));
        try {
            execFileSync(process.execPath, [SCRIPT, '--check', '--baseline', tmp], { cwd: ROOT, stdio: 'pipe', timeout: 180000 });
            return 0;
        } catch (e) {
            return e.status;
        }
    };
    try {
        assert.strictEqual(run(['no-such-module:no-such-check']), 1,
            'a baseline naming a row the tree does not have must fail the gate');
        const open = report.issues.filter((i) => i.verdict === 'open').map((i) => i.id).sort();
        if (open.length > 0) {
            assert.strictEqual(run(open.slice(1)), 1,
                'a baseline that hides an open issue must fail the gate');
        }
        assert.strictEqual(run(open), 0, 'the baseline that matches the tree must pass');
    } finally {
        fs.unlinkSync(tmp);
    }
});

pin('I7 the baseline and the tree agree (a fixed issue is removed)', () => {
    const baseline = JSON.parse(fs.readFileSync(path.join(ROOT, 'labs/issues/dashboard-baseline.json'), 'utf8'));
    const open = report.issues.filter((i) => i.verdict === 'open').map((i) => i.id).sort();
    assert.deepStrictEqual([...baseline.accepted].sort(), open, 'the baseline drifted from the census');
});

pin('I8 the classes this pass closed stay closed', () => {
    // These three were open when the model landed (round 186f) and were closed
    // in 377f3a16. The durable law is the VERDICT, not the history: a bare
    // fetch, a module with no pin, or a docs page that names no route must
    // reopen the row on its own.
    for (const id of ['audit:no-raw-fetch', 'struct-audit:pin', 'organizations:docs']) {
        const row = report.issues.find((i) => i.id === id);
        assert.ok(row, id + ' missing from the report');
        assert.notStrictEqual(row.verdict, 'open', id + ' reopened: ' + row.evidence);
    }
});

pin('I9 a module that reads through the shared card is not flagged for refusal', () => {
    const context = report.issues.find((i) => i.id === 'context:refusal');
    assert.ok(context, 'context:refusal missing');
    assert.strictEqual(context.verdict, 'pass', 'context renders ToolReadCard, so it has a refusal surface');
});

pin('I10 a read-only module has no seat to declare', () => {
    const readOnly = report.issues.filter((i) => i.check === 'seat' && /read-only/.test(i.evidence));
    assert.ok(readOnly.length > 0, 'no module was recognised as read-only');
    for (const i of readOnly) assert.strictEqual(i.verdict, 'n/a', i.id + ' should be n/a');
});

pin('I11 the pre-connection probes are justified, not open', () => {
    for (const id of ['onboarding:no-raw-fetch', 'settings:no-raw-fetch']) {
        const row = report.issues.find((i) => i.id === id);
        assert.ok(row, id + ' missing');
        assert.strictEqual(row.verdict, 'justified', id + ' probes an unbound origin and cannot use exec()');
    }
});

pin('I12 `--json` puts the report on stdout and nothing else', () => {
    // The mode is documented as "the report on stdout", and a caller that
    // JSON.parse()s it is the whole point. build() loads lib modules that print
    // at load time (lib/compute.js), which used to arrive ahead of the report.
    const out = require('child_process').execFileSync(process.execPath,
        [path.join(ROOT, 'scripts', 'dashboard-issues.js'), '--json'],
        { cwd: ROOT, encoding: 'utf8', timeout: 180000, maxBuffer: 64 * 1024 * 1024 });
    let parsed;
    try { parsed = JSON.parse(out); }
    catch (e) {
        throw new Error('stdout is not JSON (' + e.message.slice(0, 60) + ') — first line: ' +
            JSON.stringify(String(out).split('\n')[0].slice(0, 80)));
    }
    assert.ok(Array.isArray(parsed.issues) && parsed.issues.length > 0, 'no issues in the report');
    assert.ok(parsed.counts && typeof parsed.counts.issues === 'number', 'no counts in the report');
});

pin('I13 `--json` keeps its diagnostics off the report stream', () => {
    const out = require('child_process').execFileSync(process.execPath,
        [path.join(ROOT, 'scripts', 'dashboard-issues.js'), '--json'],
        { cwd: ROOT, encoding: 'utf8', timeout: 180000, maxBuffer: 64 * 1024 * 1024 });
    assert.ok(!/\[COMPUTE\]/.test(out), 'connector chatter leaked onto stdout');
    assert.ok(!/^dashboard issues:/m.test(out), 'the human summary leaked onto stdout');
});

console.log('=== dashboard issue model: ' + passed + ' passed, ' + failed + ' failed ===');
for (const line of results) console.log(line);
process.exit(failed ? 1 : 0);
