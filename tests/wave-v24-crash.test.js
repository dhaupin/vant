#!/usr/bin/env node
/**
 * T1254-VANT-NB585 wave v24 crash-consistency pins.
 *
 * Uses scripts/crash-consistency-v24.js to kill real writer processes with
 * SIGKILL at deterministic points in a write batch, then grades what survived:
 *
 *   C1 kill -9 after the row-3 temp was written, before its rename: rows 0-2
 *      stay complete, row 3 is not live, the stranded temp is reported by
 *      health (aged) and removed by `vant health --sweep`; retrying the same
 *      8-key batch lands every marker exactly once (no duplicates).
 *   C2 kill -9 with a PARTIAL 9-byte temp write: no live row is partial, the
 *      partial temp is swept, and the retried batch is complete and unique.
 *   C3 kill -9 between committed rows: the committed prefix is valid, no temp
 *      or duplicate exists, health debris is clean, and retry is exact-once.
 *   C4 kill -9 mid semantic `experiences.md` rewrite (partial temp): the old
 *      memory bytes and both old rows survive byte-for-byte, health reads the
 *      intact store and reports the temp, `--sweep` removes it without
 *      changing live bytes, and retrying the interrupted remember adds its
 *      marker exactly once with no duplicates.
 *   C5 a corrupt live state row makes health fail with the repair command;
 *      `--sweep` quarantines it as evidence without changing bytes, health
 *      then reports the kept evidence, and a new state write succeeds.
 *   C6 replaying semantic remember() with the same idempotencyKey across two
 *      processes leaves exactly one row (no duplicate).
 *
 * Non-asserting diagnostics logged from the harness:
 *   - unkeyed semantic remember() still creates two rows on an unkeyed retry
 *     (use { idempotencyKey } for exact-once replay).
 *
 * Run: VANT_GATE_STRICT=0 VANT_GATE_QUIET=1 node tests/wave-v24-crash.test.js
 */

'use strict';

const assert = require('assert');
const harness = require('../scripts/crash-consistency-v24.js');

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

(async () => {
    console.log('\nT1254-VANT-NB585 wave v24 crash consistency pins\n');
    let result = null;
    try {
        result = await harness.runAll();
        const s = result.scenarios;

        check('C1 kill -9 pre-rename keeps rows 0-2 complete, health sweeps temp, retry exact-once', () => {
            const f = s.stateMidWrite;
            assert.strictEqual(f.killedOnGate, true, 'kill did not land on the rename gate: ' + JSON.stringify(f));
            assert.deepStrictEqual(f.crashed.invalid, [], 'live partial/corrupt rows after kill: ' + JSON.stringify(f.crashed.invalid));
            assert.strictEqual(f.crashed.targets, 3, 'committed prefix changed: ' + f.crashed.targets);
            assert.strictEqual(f.crashed.temps, 1, 'stranded temp count: ' + JSON.stringify(f.crashed.temps));
            assert.deepStrictEqual(f.crashed.markers, ['crash-state-m-0', 'crash-state-m-1', 'crash-state-m-2']);
            assert.strictEqual(f.health.report, true, 'health --json unparseable');
            assert.strictEqual(f.health.debris1 && f.health.debris1.status, 'warn', 'health did not report aged temp: ' + JSON.stringify(f.health.debris1));
            assert.ok(/--sweep/.test(String(f.health.debris1.detail)), 'health detail lacks --sweep: ' + f.health.debris1.detail);
            assert.strictEqual(f.health.debris2 && f.health.debris2.status, 'ok', 'sweep did not resolve debris: ' + JSON.stringify(f.health.debris2));
            assert.strictEqual(f.afterSweep.temps, 0, 'temp survived --sweep');
            assert.strictEqual(f.afterSweep.liveUnchangedBySweep, true, '--sweep changed live rows');
            assert.strictEqual(f.retry.exit, 0, 'retry writer failed');
            assert.deepStrictEqual(f.retry.invalid, [], 'retry left invalid rows');
            assert.strictEqual(f.retry.targets, 8, 'retry row count: ' + f.retry.targets);
            assert.strictEqual(f.retry.duplicates.length, 0, 'retry duplicates: ' + JSON.stringify(f.retry.duplicates));
            assert.deepStrictEqual(f.retry.markers, Array.from({ length: 8 }, (_, i) => 'crash-state-m-' + i).sort());
            assert.strictEqual(f.retry.temps, 0, 'retry left temps');
            assert.deepStrictEqual(f.violations, [], 'harness violations: ' + f.violations.join('; '));
        });

        check('C2 kill -9 with a partial temp row never publishes it; retry completes exact-once', () => {
            const f = s.statePartialTemp;
            assert.strictEqual(f.killedOnGate, true, 'kill did not land on the partial-write gate: ' + JSON.stringify(f));
            assert.deepStrictEqual(f.crashed.invalid, [], 'live partial/corrupt rows: ' + JSON.stringify(f.crashed.invalid));
            assert.strictEqual(f.crashed.targets, 2, 'committed prefix changed: ' + f.crashed.targets);
            assert.strictEqual(f.crashed.temps, 1, 'partial temp count: ' + JSON.stringify(f.crashed.temps));
            assert.deepStrictEqual(f.crashed.partialTempBytes, [9], 'temp was not the partial write: ' + JSON.stringify(f.crashed.partialTempBytes));
            assert.strictEqual(f.crashed.tempContents[0], '{"value":', 'temp bytes unexpected: ' + JSON.stringify(f.crashed.tempContents[0]));
            assert.strictEqual(f.health.debris1 && f.health.debris1.status, 'warn', 'health did not report partial temp');
            assert.strictEqual(f.health.debris2 && f.health.debris2.status, 'ok', 'sweep did not resolve partial temp');
            assert.strictEqual(f.retry.exit, 0, 'retry writer failed');
            assert.deepStrictEqual(f.retry.invalid, [], 'retry left invalid rows');
            assert.strictEqual(f.retry.targets, 6, 'retry row count: ' + f.retry.targets);
            assert.strictEqual(f.retry.duplicates.length, 0, 'retry duplicates');
            assert.deepStrictEqual(f.retry.markers, Array.from({ length: 6 }, (_, i) => 'crash-partial-m-' + i).sort());
            assert.strictEqual(f.retry.temps, 0, 'retry left temps');
            assert.deepStrictEqual(f.violations, [], 'harness violations: ' + f.violations.join('; '));
        });

        check('C3 kill -9 between rows leaves a valid prefix, clean health, exact-once retry', () => {
            const f = s.stateBetweenRows;
            assert.strictEqual(f.killedOnGate, true, 'kill did not land between rows');
            assert.strictEqual(f.crashed.targets, 2, 'committed rows changed: ' + f.crashed.targets);
            assert.deepStrictEqual(f.crashed.invalid, [], 'partial/corrupt rows: ' + JSON.stringify(f.crashed.invalid));
            assert.strictEqual(f.crashed.temps, 0, 'unexpected temp: ' + JSON.stringify(f.crashed.temps));
            assert.strictEqual(f.crashed.duplicates.length, 0, 'duplicates before retry');
            assert.strictEqual(f.health.debris1 && f.health.debris1.status, 'ok', 'health debris not clean');
            assert.strictEqual(f.retry.exit, 0, 'retry writer failed');
            assert.strictEqual(f.retry.targets, 6, 'retry row count: ' + f.retry.targets);
            assert.strictEqual(f.retry.duplicates.length, 0, 'retry duplicates');
            assert.deepStrictEqual(f.retry.markers, Array.from({ length: 6 }, (_, i) => 'crash-between-m-' + i).sort());
            assert.deepStrictEqual(f.violations, [], 'harness violations: ' + f.violations.join('; '));
        });

        check('C4 kill -9 mid semantic rewrite preserves old bytes; health sweeps temp; retry adds once', () => {
            const f = s.semanticMidSave;
            assert.strictEqual(f.killedOnGate, true, 'semantic kill did not land on the temp gate: ' + JSON.stringify(f));
            assert.strictEqual(f.crashed.invalid, null, 'live semantic store invalid after kill: ' + f.crashed.invalid);
            assert.strictEqual(f.crashed.liveEqualBefore, true, 'old semantic bytes changed on mid-write kill');
            assert.strictEqual(f.crashed.rows, 2, 'old semantic rows lost: ' + f.crashed.rows);
            assert.deepStrictEqual(f.crashed.markers, ['old-1', 'old-2']);
            assert.strictEqual(f.crashed.temps.length, 1, 'expected one partial semantic temp: ' + JSON.stringify(f.crashed.temps));
            assert.strictEqual(f.crashed.temps[0].bytes, 11, 'semantic temp not partial 11 bytes');
            assert.deepStrictEqual(f.crashed.evidence, [], 'unexpected corrupt evidence');
            assert.strictEqual(f.health.memory1 && f.health.memory1.status, 'ok', 'health did not read intact semantic store: ' + JSON.stringify(f.health.memory1));
            assert.ok(/2 experiences/.test(String(f.health.memory1.detail)), 'health memory detail wrong: ' + f.health.memory1.detail);
            assert.strictEqual(f.health.debris1 && f.health.debris1.status, 'warn', 'health did not report semantic temp');
            assert.strictEqual(f.health.debris2 && f.health.debris2.status, 'ok', 'sweep did not remove semantic temp');
            assert.strictEqual(f.afterSweep.temps, 0, 'semantic temp survived sweep');
            assert.strictEqual(f.afterSweep.liveEqualBefore, true, 'sweep changed semantic live bytes');
            assert.strictEqual(f.retry.exit, 0, 'semantic retry failed');
            assert.strictEqual(f.retry.rows, 3, 'semantic retry row count: ' + f.retry.rows);
            assert.strictEqual(f.retry.invalid, null, 'semantic retry left invalid store: ' + f.retry.invalid);
            assert.deepStrictEqual(f.retry.markers.slice().sort(), ['old-1', 'old-2', 'sem-killed']);
            assert.strictEqual(f.retry.duplicates.length, 0, 'semantic retry duplicates: ' + JSON.stringify(f.retry.duplicates));
            assert.strictEqual(f.retry.temps, 0, 'semantic retry left temps');
            assert.deepStrictEqual(f.retry.evidence, [], 'semantic retry left corrupt evidence');
            assert.deepStrictEqual(f.violations, [], 'harness violations: ' + f.violations.join('; '));
        });

        check('C5 corrupt live state row fails health, sweeps to preserved evidence, retry works', () => {
            const f = s.corruptStateHealth;
            assert.ok(f.health1 && f.health1.status === 'fail', 'health did not fail corrupt row: ' + JSON.stringify(f.health1));
            assert.ok(/corrupt state row/.test(f.health1.detail), 'detail lacks corrupt state row: ' + f.health1.detail);
            assert.ok(/--sweep/.test(f.health1.detail), 'detail lacks --sweep: ' + f.health1.detail);
            assert.ok(f.health2 && f.health2.status === 'warn', 'sweep result not warn: ' + JSON.stringify(f.health2));
            assert.ok(/quarantined/.test(f.health2.detail), 'sweep detail lacks quarantined: ' + f.health2.detail);
            assert.strictEqual(f.evidence.length, 1, 'evidence count: ' + JSON.stringify(f.evidence));
            assert.strictEqual(f.evidencePreserved, true, 'evidence bytes changed');
            assert.strictEqual(f.liveAfterSweep, false, 'corrupt live row survived');
            assert.ok(f.health3 && f.health3.status === 'warn' && /evidence kept/.test(f.health3.detail), 'health lost evidence note: ' + JSON.stringify(f.health3));
            assert.strictEqual(f.retryExit, 0, 'retry writer failed');
            assert.strictEqual(f.retryPersisted, true, 'retry did not persist');
            assert.strictEqual(f.retryValue, 'repaired', 'retry value wrong');
            assert.deepStrictEqual(f.violations, [], 'harness violations: ' + f.violations.join('; '));
        });

        check('C6 keyed semantic remember replay across processes stays one row', () => {
            const f = s.semanticKeyedReplay;
            assert.strictEqual(f.exitA, 0, 'first keyed remember failed');
            assert.strictEqual(f.exitB, 0, 'replay keyed remember failed');
            assert.strictEqual(f.invalid, null, 'semantic store invalid: ' + f.invalid);
            assert.strictEqual(f.rows, 1, 'keyed replay rows: ' + f.rows);
            assert.strictEqual(f.markerCount, 1, 'keyed replay marker count: ' + f.markerCount);
            assert.deepStrictEqual(f.duplicates, [], 'keyed replay duplicates');
            assert.deepStrictEqual(f.violations, [], 'harness violations: ' + f.violations.join('; '));
        });

        if (result.diagnostics) {
            console.log('  i diagnostics: corrupt state row healthReported=' + result.diagnostics.corruptStateRow.healthReported
                + ', recallReturnedUndefined=' + result.diagnostics.corruptStateRow.recallReturnedUndefined
                + '; semantic replay duplicateOnUnkeyedRetry=' + result.diagnostics.semanticReplay.duplicateOnUnkeyedRetry);
        }
    } catch (e) {
        failed++;
        failures.push('harness threw: ' + ((e && e.stack) || e));
        console.log('  \u2717 harness threw: ' + ((e && e.message) || e));
    } finally {
        harness.cleanup();
    }

    console.log('\n=== T1254-VANT-NB585 wave v24 crash: ' + passed + ' passed, ' + failed + ' failed ===\n');
    if (failed) {
        for (const f of failures) console.log('  - ' + f);
        process.exit(1);
    }
})();
