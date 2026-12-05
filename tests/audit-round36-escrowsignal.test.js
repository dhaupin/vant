#!/usr/bin/env node
/**
 * Audit round 36 pins - a malformed budget row leaves a DURABLE trace.
 *
 * Round 23 normalised the operands and emitted `escrow:budget:malformed`;
 * round 24 taught `vant health` to read malformed rows. But the event has no
 * subscriber and nothing persisted, so a short-lived process could hydrate a
 * broken row, refuse the spend and exit with no record that it ever happened -
 * health was the only place it could be seen, and only while someone ran it.
 *
 *   R36-S1  a malformed row writes an audit-ledger entry naming the identity
 *           and the offending field (was: bus event only, nothing durable)
 *   R36-S2  repeated detections do not duplicate the entry (per identity+field,
 *           per process)
 *   R36-S3  the spend is still refused exactly as before (CONTROL)
 *   R36-S4  a failing audit write cannot change the refusal or throw
 *   R36-S5  CONTROL: a well-formed row writes nothing
 *   R36-S6  the entry is on DISK, so a fresh process can read it back
 *
 * The scratch brain keeps the ledger out of the live models/ tree.
 */

'use strict';

const path = require('path');
const fs = require('fs');

const ROOT = path.resolve(__dirname, '..');
const { scratchBrain, reapScratchBrain } = require('./scratch-brain');

const BRAIN = scratchBrain('r36esc-' + Date.now().toString(36));
process.once('exit', () => { try { reapScratchBrain(BRAIN); } catch (e) { /* reaped */ } });

const { Escrow } = require(path.join(ROOT, 'lib', 'escrow'));
const audit = require(path.join(ROOT, 'lib', 'audit'));

let passed = 0, failed = 0;
const failures = [];

function check(name, fn) {
    try {
        fn();
        passed++;
        console.log('  \u2713 ' + name);
    } catch (e) {
        failed++;
        failures.push(name + ': ' + (e && e.message ? e.message : e));
        console.log('  \u2717 ' + name + ': ' + (e && e.message ? e.message.split('\n')[0] : e));
    }
}

function assert(cond, msg) { if (!cond) throw new Error(msg); }

function seeded(row, id) {
    const e = new Escrow({ persistBudgets: false });
    e._hydrateSaved({ budgets: { [id]: row } });
    return e;
}

function ledgerFile() {
    return path.join(ROOT, 'models', 'private', BRAIN, '.audit.json');
}

function malformedRows() {
    const ledger = audit.getLedger();
    return (ledger.entries || []).filter((e) => e.action === 'escrow:budget:malformed');
}

function rowsFor(key) {
    return malformedRows().filter((e) => e.data && e.data.key === key);
}

(async () => {
    check('R36-S1 a malformed row writes a durable entry naming identity + field', () => {
        const before = rowsFor('r36-a').length;
        seeded({ limit: 10 }, 'r36-a');       // missing `spent`
        const rows = rowsFor('r36-a');
        assert(rows.length === before + 1,
            'expected one new audit row for r36-a, got ' + (rows.length - before));
        const row = rows[rows.length - 1];
        assert(row.data.field === 'spent',
            'the entry names field ' + JSON.stringify(row.data.field) + ', expected "spent"');
        assert(Array.isArray(row.data.problems) && row.data.problems.includes('spent'),
            'the entry does not carry the problems: ' + JSON.stringify(row.data));
        assert(Number.isFinite(row.data.spent) && Number.isFinite(row.data.limit),
            'the entry does not carry normalised operands: ' + JSON.stringify(row.data));
        assert(typeof row.hash === 'string' && row.hash.length > 0,
            'the entry is not hash-chained like every other ledger row');
    });

    check('R36-S2 repeated detections do not duplicate the entry', () => {
        const before = rowsFor('r36-a').length;
        for (let i = 0; i < 5; i++) seeded({ limit: 10 }, 'r36-a');
        const after = rowsFor('r36-a').length;
        assert(after === before,
            'five more hydrations added ' + (after - before) + ' audit row(s) (dedupe broken)');
    });

    check('R36-S3 CONTROL: the spend is still refused exactly as before', () => {
        const e = seeded({ limit: 10 }, 'r36-a');
        const r = e.recordSpend('r36-a', 50);
        assert(r.recorded === false, 'a 50 debit against a 10 limit was recorded: ' + JSON.stringify(r));
        assert(r.code === 'E_BUDGET_EXCEEDED', 'refused with ' + r.code + ', expected E_BUDGET_EXCEEDED');
        assert(r.available === 10, 'refusal reports ' + r.available + ' available, expected 10');
        const b = e.getBudget('r36-a');
        assert(b.spent === 0 && Number.isFinite(b.available),
            'the row was left poisoned: ' + JSON.stringify({ spent: b.spent, available: b.available }));
    });

    check('R36-S4 a failing audit write cannot change the refusal or throw', () => {
        const realLog = audit.log;
        audit.log = () => { throw new Error('ledger unavailable (pin)'); };
        try {
            let threw = null;
            try { seeded({ spent: 'x', limit: 5 }, 'r36-b'); } catch (e) { threw = e; }
            assert(!threw, 'a refused audit write escaped hydration: ' + (threw && threw.message));
            assert(rowsFor('r36-b').length === 0,
                'a row was recorded despite the failing audit write');
            const e = seeded({ spent: 'x', limit: 5 }, 'r36-b');
            const r = e.recordSpend('r36-b', 9);
            assert(r.recorded === false && r.code === 'E_BUDGET_EXCEEDED',
                'the refusal changed while the audit write failed: ' + JSON.stringify(r));
        } finally {
            audit.log = realLog;
        }
        // The attempted record was NOT marked as reported, so a later healthy
        // pass can still make it durable.
        seeded({ spent: 'x', limit: 5 }, 'r36-b');
        assert(rowsFor('r36-b').length >= 1,
            'the row was never recorded after the audit write recovered');
    });

    check('R36-S5 CONTROL: a well-formed row writes nothing', () => {
        const before = malformedRows().length;
        seeded({ spent: 0, limit: 10, available: 10 }, 'r36-c');
        const after = malformedRows().length;
        assert(after === before,
            'a well-formed row added ' + (after - before) + ' malformed audit row(s)');
    });

    check('R36-S6 the entry is on disk, so a fresh process can read it', () => {
        const file = ledgerFile();
        assert(fs.existsSync(file), 'no audit ledger exists at ' + file);
        const onDisk = JSON.parse(fs.readFileSync(file, 'utf8'));
        const rows = (onDisk.entries || []).filter((e) => e.action === 'escrow:budget:malformed');
        assert(rows.length >= 1, 'the malformed-row entry is not on disk');
        assert(rows.some((e) => e.data && e.data.key === 'r36-a' && e.data.field === 'spent'),
            'the on-disk entry does not name r36-a/spent: ' + JSON.stringify(rows.map((r) => r.data)));
    });

    console.log('\n' + passed + ' passed, ' + failed + ' failed');
    if (failed) {
        console.log('\nFailures:');
        for (const f of failures) console.log('  - ' + f);
    }
    process.exit(failed ? 1 : 0);
})();
