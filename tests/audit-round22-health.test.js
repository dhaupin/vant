#!/usr/bin/env node
/**
 * Audit round 22 pins - health finally looks at the audit trail.
 *
 * Run from the repo root with VANT_BRAIN unset:
 *   node tests/audit-round22-health.test.js
 *
 *   R22-H1  a torn .audit.json (the exact 100 000-byte-cut shape) is reported
 *           as a FAIL naming the file, byte count and parse error - before
 *           this, health had no audit row at all and the trail could be dead
 *           while the report stayed green.
 *   R22-H2  a repaired brain (evidence copy beside a readable ledger) is a
 *           WARN naming how many copies and the newest one.
 *   R22-H3  the probe is READ-ONLY: inspecting a corrupt ledger creates no
 *           evidence copy and rewrites nothing (calling lib/audit's reader
 *           would have done both, and would measure the ACTIVE brain rather
 *           than the tree asked for).
 *   R22-H4  a healthy ledger is ok, and a brain that has never logged is ok
 *           (guards against an always-red check).
 *
 * MEASURED DISCRIMINATION against `git show HEAD:lib/health-report.js`:
 * 1 passed / 3 failed. H1, H2 and H4 fail there because no audit-ledger row
 * exists at all. H3 passes on HEAD trivially (there is no probe to write) -
 * it discriminates not against HEAD but against a WRONG fix, one that calls
 * lib/audit's salvage-on-read instead of reading the file itself.
 */

'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');

const SCRATCH_BRAIN = require('./scratch-brain').scratchBrain(
    'r22health' + Date.now().toString(36)
);

let passed = 0, failed = 0;
const failures = [];

function check(name, fn) {
    try {
        const r = fn();
        if (r !== false) {
            passed++;
            console.log('  \u2713 ' + name);
        } else {
            failed++;
            failures.push(name);
            console.log('  \u2717 ' + name);
        }
    } catch (e) {
        failed++;
        failures.push(name + ': ' + (e && e.message ? e.message : e));
        console.log('  \u2717 ' + name + ': ' + (e && e.message ? e.message.split('\n')[0] : e));
    }
}

function assert(cond, msg) { if (!cond) throw new Error(msg); }

const dirs = [];
function scratchTree() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'r22-health-'));
    dirs.push(dir);
    return dir;
}

function auditRow(report) {
    return (report.checks || []).find((c) => c.id === 'audit-ledger');
}

function row(brainPath) {
    return auditRow(require('../lib/health-report').collect({ brainPath }));
}

const TORN = '{\n  "version": "1.0",\n  "entries": [\n    {\n      "timestamp": "2026-11-04T01:02:0';

check('R22-H1 a torn ledger is a FAIL naming file, bytes and error', () => {
    const dir = scratchTree();
    fs.writeFileSync(path.join(dir, '.audit.json'), TORN);
    const r = row(dir);
    assert(r, 'health report has no audit-ledger row at all');
    assert(r.status === 'fail', 'status ' + r.status + ', expected fail');
    assert(/unreadable/.test(r.detail), 'detail does not name the state: ' + r.detail);
    assert(r.detail.includes('.audit.json'), 'detail does not name the file: ' + r.detail);
    assert(r.detail.includes(String(TORN.length)), 'detail does not name the byte count: ' + r.detail);
    assert(r.data && r.data.readable === false, 'data.readable should be false');
    assert(r.data && r.data.bytes === TORN.length, 'data.bytes ' + (r.data && r.data.bytes));
    return true;
});

check('R22-H2 a repaired brain is a WARN naming the evidence', () => {
    const dir = scratchTree();
    fs.writeFileSync(path.join(dir, '.audit.json'), JSON.stringify({ version: '1.0', entries: [] }, null, 2));
    fs.writeFileSync(path.join(dir, '.audit.json.corrupt-2026-12-05T21-08-22-326Z'), TORN);
    fs.writeFileSync(path.join(dir, '.audit.json.corrupt-2026-12-06T09-00-00-000Z'), TORN);
    const r = row(dir);
    assert(r, 'health report has no audit-ledger row at all');
    assert(r.status === 'warn', 'status ' + r.status + ', expected warn');
    assert(/repaired/.test(r.detail), 'detail does not say repaired: ' + r.detail);
    assert(/2 corrupt copy/.test(r.detail), 'detail does not count the copies: ' + r.detail);
    assert(/2026-12-06T09-00-00-000Z/.test(r.detail), 'detail does not name the NEWEST copy: ' + r.detail);
    assert(r.data && r.data.evidence.length === 2, 'data.evidence length ' + (r.data && r.data.evidence.length));
    return true;
});

check('R22-H3 the probe is read-only (no repair, no rewrite)', () => {
    const dir = scratchTree();
    const file = path.join(dir, '.audit.json');
    fs.writeFileSync(file, TORN);
    const before = fs.readFileSync(file, 'utf8');
    const beforeNames = fs.readdirSync(dir).sort();
    row(dir);
    assert(fs.readFileSync(file, 'utf8') === before, 'the health probe rewrote the corrupt ledger');
    assert(JSON.stringify(fs.readdirSync(dir).sort()) === JSON.stringify(beforeNames),
        'the health probe created a file (evidence copy?): ' + JSON.stringify(fs.readdirSync(dir)));
    return true;
});

check('R22-H4 a healthy ledger is ok and a never-logged brain is ok', () => {
    const healthy = scratchTree();
    fs.writeFileSync(path.join(healthy, '.audit.json'),
        JSON.stringify({ version: '1.0', entries: [{ action: 'x' }] }, null, 2));
    const r = row(healthy);
    assert(r && r.status === 'ok', 'healthy ledger status ' + (r && r.status) + ': ' + (r && r.detail));
    assert(/readable/.test(r.detail), 'healthy detail: ' + r.detail);

    const fresh = scratchTree();
    const r2 = row(fresh);
    assert(r2 && r2.status === 'ok', 'never-logged brain status ' + (r2 && r2.status) + ': ' + (r2 && r2.detail));
    assert(/no audit trail yet/.test(r2.detail), 'never-logged detail: ' + r2.detail);

    // The RESOLVER path too (no brainPath): the report must name the ACTIVE
    // brain (the scratch one this suite pinned via VANT_BRAIN), not the
    // operator's real tree.
    const active = require('../lib/health-report').collect();
    assert(path.resolve(active.brainPath) === path.resolve(path.join(process.cwd(), 'models', 'private', SCRATCH_BRAIN))
        || String(active.brainPath).includes(SCRATCH_BRAIN),
        'collect() did not resolve the scratch brain: ' + active.brainPath);
    const r3 = auditRow(active);
    assert(r3 && r3.status === 'ok', 'active-brain audit row ' + (r3 && r3.status) + ': ' + (r3 && r3.detail));
    return true;
});

// Clean up the scratch trees this suite minted (the brain is reaped by
// scratch-brain's exit hook).
for (const d of dirs) { try { fs.rmSync(d, { recursive: true, force: true }); } catch (e) { /* best effort */ } }

console.log('\n' + passed + ' passed, ' + failed + ' failed');
if (failed) {
    console.log('\nFailures:');
    for (const f of failures) console.log('  - ' + f);
}
process.exit(failed ? 1 : 0);
