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

pin('I6 the gate refuses a baseline that hides an open issue', () => {
    const baseline = JSON.parse(fs.readFileSync(path.join(ROOT, 'labs/issues/dashboard-baseline.json'), 'utf8'));
    assert.ok(baseline.accepted.length > 0, 'the baseline is empty, so this pin proves nothing');
    const tmp = path.join(os.tmpdir(), 'dash-issues-baseline-' + process.pid + '.json');
    fs.writeFileSync(tmp, JSON.stringify({ accepted: baseline.accepted.slice(1) }));
    let code = 0;
    try {
        execFileSync(process.execPath, [SCRIPT, '--check', '--baseline', tmp], { cwd: ROOT, stdio: 'pipe', timeout: 120000 });
    } catch (e) {
        code = e.status;
    } finally {
        fs.unlinkSync(tmp);
    }
    assert.strictEqual(code, 1, 'a hidden open issue must fail the gate with exit 1, saw ' + code);
});

pin('I7 the baseline and the tree agree (a fixed issue is removed)', () => {
    const baseline = JSON.parse(fs.readFileSync(path.join(ROOT, 'labs/issues/dashboard-baseline.json'), 'utf8'));
    const open = report.issues.filter((i) => i.verdict === 'open').map((i) => i.id).sort();
    assert.deepStrictEqual([...baseline.accepted].sort(), open, 'the baseline drifted from the census');
});

pin('I8 the findings this pass verified are open', () => {
    const open = new Set(report.issues.filter((i) => i.verdict === 'open').map((i) => i.id));
    for (const id of ['audit:no-raw-fetch', 'struct-audit:pin', 'organizations:docs']) {
        assert.ok(open.has(id), id + ' should be an open issue');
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

console.log('=== dashboard issue model: ' + passed + ' passed, ' + failed + ' failed ===');
for (const line of results) console.log(line);
process.exit(failed ? 1 : 0);
