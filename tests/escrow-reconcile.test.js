#!/usr/bin/env node
/**
 * Escrow usage reconciliation (vant#634).
 *
 * THE FINDING. `lib/escrow.js` debits a LOCAL ESTIMATE per task. The provider's
 * own usage report was never compared, and a retry was free: the same call
 * attempted twice was charged once. Measured on the pre-fix tree: a
 * `recordSpend(agent, 10, { retries: 2 })` debited 10, and no surface named a
 * provider/local delta.
 *
 * WHAT THIS SUITE GRADES:
 *   R1  a forced discrepancy is REPORTED: `recordUsage` answers the delta and
 *       the relative variance, and writes the `escrow:usage` row
 *       (DISCRIMINATING: pre-fix `recordUsage` does not exist)
 *   R1b a within-threshold call is recorded but raises no variance row
 *       (control: no cry wolf on a normal call)
 *   R1c an estimate of 0 with a real cost is UNBOUNDED variance, not 0
 *   R1d an invalid estimate or threshold is a typed refusal, not a silent row
 *   R2  retries increment the debit: `recordSpend(..., { retries: 2 })` charges
 *       3x (DISCRIMINATING: pre-fix the debit is 1x)
 *   R2b the charged debit is durable for a fresh instance
 *   R2c an invalid retry count refuses before the ledger moves
 *   R2d `afterExecute({ retries })` charges the same 3x
 *   R3  the variance appears in the POSTURE METRICS report (the audit ledger
 *       is that report's only source): by code, by module, by actor
 *   R4  `reconcile` aggregates per agent over a window, and the window excludes
 *       rows outside it
 *   R5  `vant escrow reconcile --since 1d --json` prints the same report
 *
 * Isolation: the escrow store and the audit ledger are cwd-anchored, so the
 * suite chdirs to ONE throwaway root BEFORE it requires any project module,
 * then gives each pin its own brain (its own store and its own ledger).
 *
 * Run: node tests/escrow-reconcile.test.js
 */

'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const TMP_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'vant-reconcile-'));
process.chdir(TMP_ROOT);

// After the chdir, on purpose (see the header).
const escrowMod = require(path.join(ROOT, 'lib', 'escrow.js'));
const audit = require(path.join(ROOT, 'lib', 'audit.js'));
const pm = require(path.join(ROOT, 'lib', 'posture-metrics.js'));
const { Escrow } = escrowMod;

const results = { passed: 0, failed: 0 };

function pin(name, fn) {
    try {
        fn();
        results.passed++;
        console.log('  \u2713 ' + name);
    } catch (e) {
        results.failed++;
        console.log('  \u2717 ' + name + ': ' + String((e && e.message) || e).split('\n')[0]);
    }
}

/** Point this process at a fresh brain under the throwaway root. */
function useBrain(name) {
    process.env.VANT_BRAIN = name;
    fs.mkdirSync(path.join(TMP_ROOT, 'models', 'private', name, 'orgchart'), { recursive: true });
    return name;
}

const entries = () => (audit.getLedger() || {}).entries || [];
const escrowIn = () => new Escrow({ persistBudgets: true, defaultBudget: 1000 });

/** The error code a throwing call answers, or null. */
function codeOf(fn) {
    try { fn(); return null; } catch (e) { return e && e.code; }
}

console.log('\n=== escrow-reconcile ===\n');

// ------------------------------------------------------------------- R1 ---
pin('R1 a forced discrepancy is reported with delta, variance and an audit row', () => {
    useBrain('qr-r1');
    const out = escrowMod.recordUsage('meter-a', {
        estimate: 100, actual: 150, threshold: 0.1, operation: 'embed', provider: 'openai'
    });
    assert.strictEqual(out.recorded, true);
    assert.strictEqual(out.over, true, 'a 50% discrepancy was not flagged');
    assert.strictEqual(out.delta, 50);
    assert.strictEqual(out.variance, 0.5);
    assert.strictEqual(out.code, 'E_ESCROW_USAGE_VARIANCE');
    const usage = entries().filter((r) => r.action === 'escrow:usage');
    assert.strictEqual(usage.length, 1, 'the call itself was not recorded');
    assert.strictEqual(usage[0].data.estimate, 100);
    assert.strictEqual(usage[0].data.actual, 150);
    const warned = entries().filter((r) => r.action === 'escrow:usage:variance');
    assert.strictEqual(warned.length, 1, 'the over-threshold signal was not written');
    assert.strictEqual(warned[0].data.code, 'E_ESCROW_USAGE_VARIANCE');
    assert.strictEqual(warned[0].data.actor, 'agent:meter-a');
});

pin('R1b (control) a within-threshold call is recorded, with no variance row', () => {
    useBrain('qr-r1b');
    const out = escrowMod.recordUsage('meter-b', { estimate: 100, actual: 105, threshold: 0.1 });
    assert.strictEqual(out.over, false);
    assert.strictEqual(out.code, null);
    assert.strictEqual(entries().filter((r) => r.action === 'escrow:usage').length, 1);
    assert.strictEqual(entries().filter((r) => r.action === 'escrow:usage:variance').length, 0);
});

pin('R1c an estimate of 0 with a real cost is unbounded variance, not zero', () => {
    useBrain('qr-r1c');
    const out = escrowMod.recordUsage('meter-c', { estimate: 0, actual: 10, threshold: 0.1 });
    assert.strictEqual(out.variance, null, 'an unestimated cost read as a percentage');
    assert.strictEqual(out.over, true);
    assert.strictEqual(out.code, 'E_ESCROW_USAGE_VARIANCE');
});

pin('R1d an invalid estimate or threshold is a typed refusal, not a silent row', () => {
    useBrain('qr-r1d');
    assert.strictEqual(codeOf(() => escrowMod.recordUsage('meter-d', { estimate: -1, actual: 1 })),
        'E_ESCROW_USAGE_INVALID');
    assert.strictEqual(codeOf(() => escrowMod.recordUsage('meter-d', { estimate: 1, actual: 'x' })),
        'E_ESCROW_USAGE_INVALID');
    assert.strictEqual(codeOf(() => escrowMod.recordUsage('', { estimate: 1, actual: 1 })),
        'E_ESCROW_USAGE_INVALID');
    assert.strictEqual(codeOf(() => escrowMod.recordUsage('meter-d', { estimate: 1, actual: 1, threshold: -0.1 })),
        'E_ESCROW_VARIANCE_THRESHOLD');
    assert.strictEqual(entries().filter((r) => r.action === 'escrow:usage').length, 0,
        'a refused call wrote a row');
});

// ------------------------------------------------------------------- R2 ---
pin('R2 retries increment the debit: 10 credits with 2 retries charges 30', () => {
    useBrain('qr-r2');
    const e = escrowIn();
    const out = e.recordSpend('retry-a', 10, { retries: 2 });
    assert.strictEqual(out.recorded, true);
    assert.strictEqual(out.retries, 2);
    assert.strictEqual(out.charged, 30);
    assert.strictEqual(out.spent, 30, 'the retries were free');
    const fresh = escrowIn();
    assert.strictEqual(fresh.getBudget('retry-a').spent, 30, 'the charged debit did not persist');
});

pin('R2b a later plain debit adds only its own amount (30 + 10 = 40)', () => {
    useBrain('qr-r2b');
    const e = escrowIn();
    e.recordSpend('retry-b', 10, { retries: 2 });
    const out = escrowIn().recordSpend('retry-b', 10);
    assert.strictEqual(out.spent, 40);
    assert.strictEqual(out.charged, 10);
    assert.strictEqual(out.retries, 0);
});

pin('R2c an invalid retry count refuses before the ledger moves', () => {
    useBrain('qr-r2c');
    const e = escrowIn();
    assert.strictEqual(codeOf(() => e.recordSpend('retry-c', 10, { retries: -1 })), 'E_ESCROW_RETRIES_INVALID');
    assert.strictEqual(codeOf(() => e.recordSpend('retry-c', 10, { retries: 1.5 })), 'E_ESCROW_RETRIES_INVALID');
    assert.strictEqual(escrowIn().getBudget('retry-c').spent, 0, 'a refused retry count moved the ledger');
});

pin('R2d afterExecute charges retries the same way', () => {
    useBrain('qr-r2d');
    const e = escrowIn();
    const out = e.afterExecute({ agentId: 'retry-d', operation: 'embed', cost: 10, retries: 2, success: true });
    assert.strictEqual(out.recorded, true);
    assert.strictEqual(out.retries, 2);
    assert.strictEqual(out.spend.spent, 30);
});

// ------------------------------------------------------------------- R3 ---
pin('R3 the variance appears in the posture metrics by code, module and actor', () => {
    useBrain('qr-r3');
    escrowMod.recordUsage('meter-e', { estimate: 100, actual: 200, threshold: 0.1 });
    const report = pm.aggregate(entries(), { window: pm.parseWindow('1h') });
    assert.ok(report.refusals >= 1, 'the variance row was not classified as a refusal');
    assert.strictEqual(report.byCode.E_ESCROW_USAGE_VARIANCE, 1,
        'byCode: ' + JSON.stringify(report.byCode));
    assert.strictEqual(report.byModule['lib/escrow'], 1,
        'byModule: ' + JSON.stringify(report.byModule));
    assert.strictEqual(report.byActor['agent:meter-e'], 1,
        'byActor: ' + JSON.stringify(report.byActor));
});

// ------------------------------------------------------------------- R4 ---
pin('R4 reconcile aggregates per agent over a window, with a variance per agent', () => {
    useBrain('qr-r4');
    escrowMod.recordUsage('a', { estimate: 100, actual: 120, threshold: 0.1 });
    escrowMod.recordUsage('a', { estimate: 50, actual: 40, threshold: 0.1 });
    escrowMod.recordUsage('b', { estimate: 10, actual: 30, threshold: 0.1 });
    const r = escrowMod.reconcile({ since: '1h' });
    const a = r.agents.find((x) => x.agent === 'a');
    const b = r.agents.find((x) => x.agent === 'b');
    assert.ok(a && b, 'a per-agent row is missing: ' + JSON.stringify(r.agents));
    assert.strictEqual(a.calls, 2);
    assert.strictEqual(a.estimate, 150);
    assert.strictEqual(a.actual, 160);
    assert.strictEqual(a.delta, 10);
    assert.ok(Math.abs(a.variance - (10 / 150)) < 1e-12, 'a variance: ' + a.variance);
    // BOTH calls cross 10%: +20% and -20% are the same size of miss.
    assert.strictEqual(a.over, 2, 'a over count: ' + a.over);
    assert.strictEqual(b.calls, 1);
    assert.strictEqual(b.delta, 20);
    assert.strictEqual(b.variance, 2);
    assert.strictEqual(b.over, 1);
    assert.strictEqual(r.totals.calls, 3);
    assert.strictEqual(r.totals.estimate, 160);
    assert.strictEqual(r.totals.actual, 190);
    assert.strictEqual(r.totals.delta, 30);
    assert.strictEqual(r.totals.over, 3);
});

pin('R4b the window excludes rows outside it (no test seam: `now` moves)', () => {
    useBrain('qr-r4b');
    escrowMod.recordUsage('old', { estimate: 1, actual: 2, threshold: 0.1 });
    const later = new Date(Date.now() + (2 * 3600 * 1000));
    const r = escrowMod.reconcile({ since: '1h', now: later });
    assert.strictEqual(r.agents.length, 0, 'a row two hours old rode a one-hour window');
    assert.strictEqual(r.totals.calls, 0);
    assert.strictEqual(r.totals.variance, 0);
});

// ------------------------------------------------------------------- R5 ---
pin('R5 vant escrow reconcile --since 1d --json prints the same report', () => {
    useBrain('qr-r5');
    escrowMod.recordUsage('cli-agent', { estimate: 10, actual: 20, threshold: 0.1 });
    const out = execFileSync(process.execPath, [
        path.join(ROOT, 'bin', 'vant.js'), 'escrow', 'reconcile', '--since', '1d', '--json'
    ], {
        cwd: TMP_ROOT,
        timeout: 30000,
        encoding: 'utf8',
        env: { ...process.env, VANT_BRAIN: 'qr-r5', VANT_GATE_QUIET: '1' }
    });
    const start = out.indexOf('{');
    assert.ok(start >= 0, 'the CLI printed no JSON: ' + out.slice(-200));
    const report = JSON.parse(out.slice(start));
    assert.strictEqual(report.totals.calls, 1, 'CLI totals: ' + JSON.stringify(report.totals));
    const row = report.agents.find((a) => a.agent === 'cli-agent');
    assert.ok(row, 'the CLI report lost the agent: ' + JSON.stringify(report.agents));
    assert.strictEqual(row.variance, 1);
});

// ------------------------------------------------------------------ done ---
try { fs.rmSync(TMP_ROOT, { recursive: true, force: true }); } catch (e) { /* best effort */ }

console.log('\n=== escrow-reconcile: ' + results.passed + ' passed, ' + results.failed + ' failed ===\n');
process.exit(results.failed > 0 ? 1 : 0);
