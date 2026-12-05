#!/usr/bin/env node
/**
 * Audit round 23 pins - a budget row's SHAPE must not decide its limit.
 *
 * Run from the repo root with VANT_BRAIN unset:
 *   node tests/audit-round23-escrow.test.js
 *
 * `_hydrateSaved` adopted persisted budget rows verbatim, and `getBudget`
 * seeds {spent, limit, available} only for an ABSENT row. A present-but-
 * partial row (hand-edited, older schema, truncated-then-merged store) then
 * reached the round-20 invariant as `undefined`:
 *
 *     if (budget.spent + amount > budget.limit)   // NaN > limit === false
 *
 * so the check that exists to stop an over-limit debit let it through, and
 * `spent`/`available` both became NaN - every later canSpend false with
 * "NaN available". The invariant is only as strong as its operands.
 *
 *   R23-E1  a row missing `spent` cannot debit past its limit (was: allowed)
 *   R23-E2  a non-numeric `limit` fails CLOSED (was: allowed, available NaN)
 *   R23-E3  CONTROL: a well-formed row still spends and still caps
 *   R23-E4  the malformed row is NAMED (event), not silently zeroed
 *   R23-E5  CONTROL: a well-formed row emits nothing
 *   R23-E6  the workspace POOL guard has the same operand problem (was: the
 *           member row admitted the draw and the pool row went NaN)
 *
 * No disk store is touched (persistBudgets:false), so no brain is written.
 */

'use strict';

const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const { Escrow } = require(path.join(ROOT, 'lib', 'escrow'));
const event = require(path.join(ROOT, 'lib', 'event'));

let passed = 0, failed = 0;
const failures = [];

async function check(name, fn) {
    try {
        await fn();
        passed++;
        console.log('  \u2713 ' + name);
    } catch (e) {
        failed++;
        failures.push(name + ': ' + (e && e.message ? e.message : e));
        console.log('  \u2717 ' + name + ': ' + (e && e.message ? e.message.split('\n')[0] : e));
    }
}

function assert(cond, msg) { if (!cond) throw new Error(msg); }

function seeded(row, id = 'a1', options = {}) {
    const e = new Escrow({ persistBudgets: false, ...options });
    e._hydrateSaved({ budgets: { [id]: row } });
    return e;
}

(async () => {
    await check('R23-E1 a row missing `spent` cannot debit past its limit', async () => {
        const e = seeded({ limit: 10 });
        const r = e.recordSpend('a1', 50);
        assert(r.recorded === false,
            'a debit of 50 against a 10 limit was RECORDED (NaN bypass): ' + JSON.stringify(r));
        assert(r.code === 'E_BUDGET_EXCEEDED', 'refused with ' + r.code + ', expected E_BUDGET_EXCEEDED');
        assert(r.available === 10, 'refusal reports ' + r.available + ' available, expected 10');
        const b = e.getBudget('a1');
        assert(b.spent === 0, 'spent is ' + b.spent + ' after a refusal, expected 0');
        assert(Number.isFinite(b.available), 'available is ' + b.available + ', expected a finite number');
    });

    await check('R23-E2 a non-numeric limit fails closed', async () => {
        const e = seeded({ limit: 'abc', spent: 0 });
        const r = e.recordSpend('a1', 5);
        assert(r.recorded === false,
            'a debit against a non-numeric limit was recorded: ' + JSON.stringify(r));
        assert(r.code === 'E_BUDGET_EXCEEDED', 'refused with ' + r.code);
        const b = e.getBudget('a1');
        assert(b.limit === 0, 'limit normalised to ' + b.limit + ', expected 0 (fail closed)');
        assert(Number.isFinite(b.spent) && Number.isFinite(b.available),
            'row is not finite after the refusal: ' + JSON.stringify({ spent: b.spent, available: b.available }));
    });

    await check('R23-E3 CONTROL: a well-formed row still spends and still caps', async () => {
        const e = seeded({ spent: 0, limit: 10, available: 10 });
        const ok = e.recordSpend('a1', 5);
        assert(ok.recorded === true && ok.spent === 5, 'a legal 5 of 10 was refused: ' + JSON.stringify(ok));
        const b = e.getBudget('a1');
        assert(b.available === 5, 'available ' + b.available + ' after spending 5 of 10, expected 5');
        const over = e.recordSpend('a1', 6);
        assert(over.recorded === false && over.code === 'E_BUDGET_EXCEEDED',
            'the cap did not hold at the limit: ' + JSON.stringify(over));
        assert(over.available === 5, 'refusal says ' + over.available + ' available, expected 5');
    });

    await check('R23-E4 a malformed row is NAMED, not silently zeroed', async () => {
        const seen = [];
        const onMalformed = (d) => seen.push(d);
        event.on('escrow:budget:malformed', onMalformed);
        try {
            seeded({ limit: 10 });
            await new Promise(r => setTimeout(r, 0));
        } finally {
            event.off('escrow:budget:malformed', onMalformed);
        }
        assert(seen.length === 1, 'emitted ' + seen.length + ' malformed-row events, expected 1');
        assert(seen[0].key === 'a1', 'the event names ' + seen[0].key);
        assert(Array.isArray(seen[0].problems) && seen[0].problems.includes('spent'),
            'the event does not name the missing field: ' + JSON.stringify(seen[0].problems));
    });

    await check('R23-E5 CONTROL: a well-formed row emits nothing', async () => {
        const seen = [];
        const onMalformed = (d) => seen.push(d);
        event.on('escrow:budget:malformed', onMalformed);
        try {
            seeded({ spent: 3, limit: 10, available: 7 });
            await new Promise(r => setTimeout(r, 0));
        } finally {
            event.off('escrow:budget:malformed', onMalformed);
        }
        assert(seen.length === 0, 'a valid row was reported malformed: ' + JSON.stringify(seen));
    });

    await check('R23-E6 the workspace pool guard has the same operand problem', async () => {
        const poolKey = Escrow.WORKSPACE_KEY('org', null);
        const e = seeded({ limit: 10 }, poolKey, { enforceWorkspaceRLS: false });
        const r = e.recordSpend('a1', 50, { workspace: 'org', memberLimit: 100 });
        assert(r.recorded === false,
            'a 50 draw against a 10 pool was recorded (pool NaN bypass): ' + JSON.stringify(r));
        assert(r.reason === 'workspace_pool_exceeded',
            'refused for ' + r.reason + ', expected workspace_pool_exceeded');
        const pool = e.getBudget(null, { workspace: 'org' });
        assert(pool.spent === 0 && Number.isFinite(pool.available),
            'pool row after the refusal: ' + JSON.stringify({ spent: pool.spent, available: pool.available }));
    });

    console.log('\n' + passed + ' passed, ' + failed + ' failed');
    if (failed) {
        console.log('\nFailures:');
        for (const f of failures) console.log('  - ' + f);
    }
    process.exit(failed ? 1 : 0);
})();
