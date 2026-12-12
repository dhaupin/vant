#!/usr/bin/env node
/**
 * The install-wide daily spend cap (vant#635).
 *
 * THE FINDING. Every budget in this tree is per-agent or per-workspace. A loop
 * of many small tasks, each comfortably inside its own task budget, can spend
 * without bound overall: the per-task gates all say yes. Measured on the
 * pre-fix tree: ten 10-credit debits on a 1000-credit row all recorded, and no
 * surface reported a total for the day.
 *
 * WHAT THIS SUITE GRADES:
 *   D1 ten small debits stop at the cap, each later one refused
 *      E_DAILY_CAP_EXCEEDED with spent/cap/headroom (DISCRIMINATING: pre-fix
 *      all ten record)
 *   D2 the stop is independent of the task budget: the row still has headroom
 *      (DISCRIMINATING: pre-fix the row is 100 spent, 900 left)
 *   D3 the window is DURABLE: a fresh instance reads the cap and the day total
 *      from disk and refuses the next debit (DISCRIMINATING: pre-fix no such
 *      fields exist)
 *   D4 a new UTC day frees the budget: yesterday's total does not count
 *      (DISCRIMINATING: pre-fix there is no window to roll)
 *   D5 headroom is reported as data, which `vant escrow status` prints
 *      (DISCRIMINATING: pre-fix gatherState().daily is undefined)
 *   D6 setting the cap is an audited action: a set appends one
 *      `escrow:daily-cap` row, and a raise with no operator identity is
 *      refused (DISCRIMINATING: pre-fix setDailyCap does not exist)
 *   D7 CONTROL: with no cap set the same loop records every debit and the
 *      store carries no daily row (holds on both trees)
 *
 * Isolation: the escrow store and the audit ledger are cwd-anchored, so the
 * suite chdirs to ONE throwaway root BEFORE it requires any project module
 * (a module cached against the repo root refuses the ledger write), then gives
 * each pin its own brain (its own store and its own ledger).
 *
 * Run: node tests/escrow-daily-cap.test.js
 */

'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const TMP_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'vant-daily-'));
process.chdir(TMP_ROOT);

// After the chdir, on purpose (see the header).
const escrowMod = require(path.join(ROOT, 'lib', 'escrow.js'));
const audit = require(path.join(ROOT, 'lib', 'audit.js'));
const { Escrow } = escrowMod;

const results = { passed: 0, failed: 0 };

async function pin(name, fn) {
    try {
        await fn();
        results.passed++;
        console.log('  \u2713 ' + name);
    } catch (e) {
        results.failed++;
        console.log('  \u2717 ' + name + ': ' + e.message);
    }
}

/** Point this process at a fresh brain under the throwaway root. */
function useBrain(name) {
    process.env.VANT_BRAIN = name;
    fs.mkdirSync(path.join(TMP_ROOT, 'models', 'private', name, 'orgchart'), { recursive: true });
    return name;
}
const storeFile = (brain) => path.join(TMP_ROOT, 'models', 'private', brain, 'orgchart', 'escrow.json');
const readStore = (brain) => JSON.parse(fs.readFileSync(storeFile(brain), 'utf8'));
const escrowIn = () => new Escrow({ persistBudgets: true, defaultBudget: 1000 });

/** `count` debits of `amount`, answered as recorded/refused. */
function debitLoop(e, agent, count = 10, amount = 10) {
    const out = [];
    for (let i = 0; i < count; i++) out.push(e.recordSpend(agent, amount));
    return out;
}

(async () => {
    console.log('\n=== escrow-daily-cap ===\n');

    await pin('D1 ten small debits stop at the daily cap', async () => {
        const brain = useBrain('qc-daily-d1');
        const e = escrowIn();
        const set = e.setDailyCap(50, { by: 'operator-1' });
        assert.strictEqual(set.persisted, true, 'the cap did not persist: ' + JSON.stringify(set));
        const out = debitLoop(e, 'loop-d1', 10, 10);
        const recorded = out.filter((r) => r.recorded === true).length;
        assert.strictEqual(recorded, 5, recorded + ' of 10 debits recorded under a 50-credit cap');
        const refused = out.filter((r) => r.recorded === false);
        assert.strictEqual(refused.length, 5, 'refusal count: ' + refused.length);
        assert.strictEqual(refused[0].code, 'E_DAILY_CAP_EXCEEDED',
            'the refusal is not typed: ' + refused[0].code);
        assert.strictEqual(refused[0].spent, 50, 'refusal spent: ' + refused[0].spent);
        assert.strictEqual(refused[0].cap, 50, 'refusal cap: ' + refused[0].cap);
        assert.strictEqual(refused[0].headroom, 0, 'refusal headroom: ' + refused[0].headroom);
        assert.ok(readStore(brain).daily.spent === 50, 'the day total did not persist');
    });

    await pin('D2 the stop is independent of the task budget', async () => {
        useBrain('qc-daily-d2');
        const e = escrowIn();
        e.setDailyCap(50, { by: 'operator-1' });
        e.setBudgetLimit('loop-d2', 1000);
        debitLoop(e, 'loop-d2', 10, 10);
        const row = e.getBudget('loop-d2');
        assert.strictEqual(row.spent, 50, 'the task row spent ' + row.spent + ' instead of 50');
        assert.strictEqual(row.available, 950,
            'the task budget lost headroom to the daily cap: ' + row.available);
    });

    await pin('D3 the window and the cap survive a restart', async () => {
        const brain = useBrain('qc-daily-d3');
        const e = escrowIn();
        e.setDailyCap(50, { by: 'operator-1' });
        debitLoop(e, 'loop-d3', 5, 10);
        const disk = readStore(brain);
        assert.strictEqual(disk.dailyCap, 50, 'the cap is not on disk: ' + JSON.stringify(disk.dailyCap));
        assert.ok(disk.daily && disk.daily.spent === 50, 'the day total is not on disk: ' + JSON.stringify(disk.daily));

        const fresh = escrowIn();   // a restarted process
        const next = fresh.recordSpend('loop-d3', 10);
        assert.strictEqual(next.recorded, false, 'a restart reset the cap');
        assert.strictEqual(next.code, 'E_DAILY_CAP_EXCEEDED', 'fresh refusal code: ' + next.code);
        assert.strictEqual(next.spent, 50, 'fresh refusal spent: ' + next.spent);
    });

    await pin('D4 a new UTC day frees the budget', async () => {
        const brain = useBrain('qc-daily-d4');
        const e = escrowIn();
        e.setDailyCap(50, { by: 'operator-1' });
        e.setBudgetLimit('loop-d4', 1000);
        debitLoop(e, 'loop-d4', 5, 10);
        // Move the persisted window to yesterday: the same store, one day later.
        const disk = readStore(brain);
        const yesterday = new Date(Date.now() - 24 * 3600 * 1000).toISOString().slice(0, 10);
        disk.daily = { day: yesterday, spent: 50 };
        fs.writeFileSync(storeFile(brain), JSON.stringify(disk, null, 2));

        const fresh = escrowIn();
        const w = fresh.dailyWindow();
        assert.strictEqual(w.spent, 0, 'yesterday counted toward today: ' + w.spent);
        const out = debitLoop(fresh, 'loop-d4', 5, 10);
        assert.strictEqual(out.filter((r) => r.recorded === true).length, 5,
            'a new day did not free the cap: ' + JSON.stringify(out.map((r) => r.recorded)));
    });

    await pin('D5 headroom is reported as data', async () => {
        useBrain('qc-daily-d5');
        const e = escrowIn();
        e.setDailyCap(50, { by: 'operator-1' });
        debitLoop(e, 'loop-d5', 3, 10);
        const state = escrowMod.gatherState();
        assert.ok(state.daily, 'gatherState carries no daily window');
        assert.strictEqual(state.daily.enforced, true, 'the window does not read as enforced: ' + JSON.stringify(state.daily));
        assert.strictEqual(state.daily.spent, 30, 'reported spent: ' + state.daily.spent);
        assert.strictEqual(state.daily.headroom, 20, 'reported headroom: ' + state.daily.headroom);
    });

    await pin('D6 setting the cap is an audited action', async () => {
        useBrain('qc-daily-d6');
        const e = escrowIn();
        const dropped = e.setDailyCap(50, { by: 'operator-1' });
        assert.strictEqual(dropped.audited, true, 'the first cap was not audited: ' + JSON.stringify(dropped));
        const rows = audit.getLedger().entries.filter((r) => r.action === 'escrow:daily-cap');
        assert.strictEqual(rows.length, 1, 'expected one escrow:daily-cap row, saw ' + rows.length);
        assert.strictEqual(rows[0].data.cap, 50, 'the row does not name the cap: ' + JSON.stringify(rows[0].data));
        assert.strictEqual(rows[0].data.by, 'operator-1', 'the row does not name the operator');

        assert.throws(() => e.setDailyCap(200, {}), /operator identity/,
            'a raise with no operator identity was accepted');
        assert.throws(() => e.setDailyCap(-1, { by: 'operator-1' }), /finite number/,
            'a negative cap was accepted');
        assert.strictEqual(e.dailyWindow().cap, 50, 'a refused raise changed the cap');
    });

    await pin('D7 (control) with no cap set every debit records and no day row is written', async () => {
        const brain = useBrain('qc-daily-d7');
        const e = escrowIn();
        const out = debitLoop(e, 'loop-d7', 10, 10);
        assert.strictEqual(out.filter((r) => r.recorded === true).length, 10,
            'an uncapped install refused a debit');
        const disk = readStore(brain);
        assert.strictEqual(disk.daily, undefined, 'a cap-off store gained a daily row: ' + JSON.stringify(disk.daily));
        assert.strictEqual(disk.dailyCap, undefined, 'a cap-off store gained a cap field: ' + JSON.stringify(disk.dailyCap));
    });

    console.log('\n' + results.passed + ' passed, ' + results.failed + ' failed');
    process.exit(results.failed ? 1 : 0);
})();
