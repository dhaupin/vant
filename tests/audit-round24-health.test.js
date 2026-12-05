#!/usr/bin/env node
/**
 * Audit round 24 pins - health draws the two ledgers that can block writes.
 *
 * Run from the repo root with VANT_BRAIN unset:
 *   node tests/audit-round24-health.test.js
 *
 *   R24-H1  a budget row that cannot enforce its own cap (no finite `spent` /
 *           `limit`) is a FAIL naming the identity - before this, round 23's
 *           escrow:budget:malformed event had NO consumer, so a corrupt row
 *           was only visible if something tried to spend.
 *   R24-H2  an absent escrow store, and a well-formed one, are ok (CONTROL:
 *           a fresh install must never go red).
 *   R24-H3  the audit-ledger and escrow-budget rows render as their own
 *           labelled sections instead of the anonymous "Additional checks:"
 *           fallback - the state that made a dead trail look like a footnote.
 *   R24-H4  the round-22 audit probe still fails on a torn ledger (REGRESSION
 *           guard: this round must not disturb it).
 *
 * DISCRIMINATION (measured against `git show HEAD:` health-report/health-human):
 * 1 passed / 3 failed. H1, H2 and H3 fail there - H1/H2 because no escrow row
 * exists to grade, H3 because both ids land in the fallback block. H2 is a
 * CONTROL IN DIRECTION (a fresh install and a well-formed store must never go
 * red), not a HEAD-indifferent control. H4 passes on HEAD by design - it
 * guards round 22.
 */

'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');

// Arm the scratch brain (the call pins VANT_BRAIN and reaps it on exit); the
// name itself is not needed by any assertion here.
require('./scratch-brain').scratchBrain('r24health' + Date.now().toString(36));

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
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'r24-health-'));
    dirs.push(dir);
    return dir;
}

function collect(dir) {
    return require('../lib/health-report').collect({ brainPath: dir });
}
function rowFor(report, id) {
    return (report.checks || []).find((c) => c.id === id);
}
function escrowFile(dir) { return path.join(dir, 'orgchart', 'escrow.json'); }
function writeEscrow(dir, body) {
    fs.mkdirSync(path.join(dir, 'orgchart'), { recursive: true });
    fs.writeFileSync(escrowFile(dir), JSON.stringify(body, null, 2));
}

check('R24-H1 a budget row without a finite spent/limit is a FAIL naming it', () => {
    const dir = scratchTree();
    // The exact round-23 shape: `spent` absent, so `spent + amount > limit` is
    // false and the over-limit guard walks through.
    writeEscrow(dir, {
        budgets: {
            'agent-alpha': { limit: 10 },
            'agent-beta': { limit: 'abc', spent: 2 },
            'agent-gamma': { limit: 10, spent: 1 }
        },
        holds: {},
        approvals: {}
    });
    const r = rowFor(collect(dir), 'escrow-budget');
    assert(r, 'health report has no escrow-budget row at all');
    assert(r.status === 'fail', 'status ' + r.status + ', expected fail: ' + r.detail);
    assert(/agent-alpha/.test(r.detail), 'detail does not name the malformed identity: ' + r.detail);
    assert(/agent-beta/.test(r.detail), 'detail does not name the second malformed identity: ' + r.detail);
    assert(!/agent-gamma/.test(r.detail), 'detail names a WELL-FORMED row as malformed: ' + r.detail);
    assert(/spent/.test(r.detail), 'detail does not name the missing field: ' + r.detail);
    assert(r.data && r.data.budgets === 3, 'data.budgets ' + (r.data && r.data.budgets));
    const keys = (r.data.malformed || []).map((m) => m.key).sort();
    assert(JSON.stringify(keys) === JSON.stringify(['agent-alpha', 'agent-beta']),
        'malformed keys: ' + JSON.stringify(keys));
    assert(escrowFile(dir) && fs.existsSync(escrowFile(dir)), 'the probe removed the store');
    return true;
});

check('R24-H2 absent and well-formed escrow stores are ok (CONTROL)', () => {
    const fresh = scratchTree();
    const r1 = rowFor(collect(fresh), 'escrow-budget');
    assert(r1 && r1.status === 'ok', 'absent store status ' + (r1 && r1.status) + ': ' + (r1 && r1.detail));
    assert(/no escrow ledger yet/.test(r1.detail), 'absent-store detail: ' + r1.detail);

    const good = scratchTree();
    writeEscrow(good, { budgets: { 'agent-ok': { limit: 10, spent: 2, available: 8 } }, holds: {}, approvals: {} });
    const r2 = rowFor(collect(good), 'escrow-budget');
    assert(r2 && r2.status === 'ok', 'well-formed store status ' + (r2 && r2.status) + ': ' + (r2 && r2.detail));
    assert(/well-formed/.test(r2.detail), 'well-formed detail: ' + r2.detail);

    // A store with no budgets key at all is an empty ledger, not a failure.
    const empty = scratchTree();
    writeEscrow(empty, { holds: {}, approvals: {} });
    const r3 = rowFor(collect(empty), 'escrow-budget');
    assert(r3 && r3.status === 'ok', 'budgetless store status ' + (r3 && r3.status) + ': ' + (r3 && r3.detail));
    return true;
});

check('R24-H3 both rows render as labelled sections, not the fallback', () => {
    const human = require('../lib/health-human');
    const ids = human.SECTIONS.map((s) => s[0]);
    assert(ids.includes('audit-ledger'), 'SECTIONS has no audit-ledger entry');
    assert(ids.includes('escrow-budget'), 'SECTIONS has no escrow-budget entry');

    const dir = scratchTree();
    writeEscrow(dir, { budgets: { 'agent-alpha': { limit: 10 } } });
    // render() answers { text, verdict }; the text is what an operator reads.
    const out = human.render(collect(dir)).text;
    assert(/Audit trail:/.test(out), 'the audit trail has no labelled section:\n' + out);
    assert(/Escrow ledger:/.test(out), 'the escrow ledger has no labelled section:\n' + out);

    // Whatever still falls through (e.g. `state`) must not include these two.
    // The fallback draws a row as `<id>: <detail>` - match THAT shape, since
    // the verdict line legitimately names a failing check id as well.
    const idx = out.indexOf('Additional checks:');
    const fallback = idx === -1 ? '' : out.slice(idx);
    assert(!/audit-ledger: /.test(fallback), 'audit-ledger still renders in the fallback block:\n' + fallback);
    assert(!/escrow-budget: /.test(fallback), 'escrow-budget still renders in the fallback block:\n' + fallback);
    return true;
});

check('R24-H4 a torn audit ledger still fails (round-22 regression guard)', () => {
    const dir = scratchTree();
    fs.writeFileSync(path.join(dir, '.audit.json'),
        '{\n  "version": "1.0",\n  "entries": [\n    {\n      "timest');
    const r = rowFor(collect(dir), 'audit-ledger');
    assert(r, 'health report has no audit-ledger row');
    assert(r.status === 'fail', 'torn ledger status ' + r.status + ': ' + r.detail);
    assert(/unreadable/.test(r.detail), 'torn ledger detail: ' + r.detail);
    return true;
});

// The scratch trees go; the brain is reaped by scratch-brain's exit hook.
for (const d of dirs) { try { fs.rmSync(d, { recursive: true, force: true }); } catch (e) { /* best effort */ } }

console.log('\n' + passed + ' passed, ' + failed + ' failed');
if (failed) {
    console.log('\nFailures:');
    for (const f of failures) console.log('  - ' + f);
}
process.exit(failed ? 1 : 0);
