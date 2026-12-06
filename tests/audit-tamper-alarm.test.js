#!/usr/bin/env node
/**
 * Round 54 pins - the trail that healed and told nobody.
 *
 * Run from the repo root:
 *   node tests/audit-tamper-alarm.test.js
 *
 * The salvage path (round 21) is correct: a torn ledger is recovered from its
 * intact prefix and the next append heals the file. What it never did was
 * leave a durable trace. `audit:corrupt` and `audit:salvaged` were emitted to
 * an event bus with ZERO subscribers in the tree, and the healed chain
 * verified clean - so a truncated trail was indistinguishable from an intact
 * one afterwards. These pins grade the durable half:
 *
 *   R54-T1  a torn ledger is still salvaged (CONTROL) and the tear is now
 *           visible through `tamperStatus()`.
 *   R54-T2  the journal on disk is hash-chained (prev/hash), and `verify()`
 *           answers valid:true AND tampered:true - the two questions are
 *           different, and the second one used to have no answer.
 *   R54-T3  `security:tamper` is emitted at critical severity with the file
 *           and byte count (the alarm, not a console line).
 *   R54-T4  `healthCheck()` is degraded while the tear is unacknowledged and
 *           returns to ok after `acknowledgeTamper()`; the acknowledgement is
 *           itself a journal record.
 *   R54-T5  an unrecoverable tear refuses typed AND leaves evidence
 *           (recoverable:false) instead of vanishing with the throw.
 *   R54-T6  an intact ledger raises nothing (CONTROL: no over-reach).
 */

'use strict';

const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');

const SCRATCH_BRAIN = require('./scratch-brain').scratchBrain(
    'r54tamper' + Date.now().toString(36)
);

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

function brainDir() { return path.join(ROOT, 'models', 'private', SCRATCH_BRAIN); }
function ledgerPath() { return path.join(brainDir(), '.audit.json'); }
function journalPath() { return path.join(brainDir(), '.audit-tamper.json'); }

function entry(n) {
    return {
        timestamp: '2026-12-02T0' + n + ':00:00.000Z',
        action: 'state:persist',
        data: { n },
        hash: 'a'.repeat(60) + n
    };
}

/** Two whole entries, then a third cut mid-string. */
function tornLedger() {
    const body = '{\n  "version": "1.0",\n  "entries": [\n    ' +
        JSON.stringify(entry(1), null, 2).split('\n').join('\n    ') + ',\n    ' +
        JSON.stringify(entry(2), null, 2).split('\n').join('\n    ') + ',\n    {\n      "timestamp": "2026-12-02T03:0';
    return body;
}

function resetBrain() {
    fs.rmSync(brainDir(), { recursive: true, force: true });
    fs.mkdirSync(brainDir(), { recursive: true });
}

(async () => {
    // The audit module resolves its ledger per call (active brain), so the
    // scratch brain set above is enough; require AFTER it is set.
    const audit = require('../lib/audit');
    const event = require('../lib/event');

    await check('R54-T1 a torn ledger is salvaged (CONTROL) and the tear is visible', async () => {
        resetBrain();
        const torn = tornLedger();
        fs.writeFileSync(ledgerPath(), torn);
        const ledger = audit.getLedger();
        assert(ledger.entries.length === 2, 'salvage regressed: ' + ledger.entries.length + ' rows, expected 2');

        const st = audit.tamperStatus();
        assert(st && st.tampered === true, 'the tear left no durable trace: ' + JSON.stringify(st));
        assert(st.bytes === torn.length, 'the record names ' + st.bytes + ' bytes, the tear was ' + torn.length);
        assert(st.salvagedEntries === 2, 'the record names ' + st.salvagedEntries + ' salvaged rows, expected 2');
        assert(typeof st.evidence === 'string' && fs.existsSync(st.evidence), 'the evidence copy is not on disk: ' + st.evidence);
    });

    await check('R54-T2 the journal is hash-chained and verify() answers both questions', async () => {
        assert(fs.existsSync(journalPath()), 'no tamper journal at ' + journalPath());
        const journal = JSON.parse(fs.readFileSync(journalPath(), 'utf8'));
        assert(Array.isArray(journal.records) && journal.records.length === 1,
            'journal holds ' + (journal.records || []).length + ' records, expected 1');
        const rec = journal.records[0];
        assert(rec.prev === null, 'the first record claims a predecessor: ' + rec.prev);
        assert(/^[a-f0-9]{64}$/.test(rec.hash || ''), 'the record carries no sha256: ' + rec.hash);
        assert(rec.kind === 'tamper', 'record kind is ' + rec.kind);

        const v = audit.verify();
        assert(v.valid === true, 'the salvaged prefix should verify clean, got ' + JSON.stringify(v.broken));
        assert(v.tampered === true, 'verify() called a truncated trail clean: ' + JSON.stringify({ valid: v.valid, tampered: v.tampered }));
        assert(v.tamper && v.tamper.at, 'verify() carries no tamper detail');
    });

    await check('R54-T3 security:tamper is emitted at critical severity', async () => {
        resetBrain();
        const torn = tornLedger();
        const seen = [];
        const handler = (payload) => seen.push(payload);
        event.on('security:tamper', handler);
        try {
            fs.writeFileSync(ledgerPath(), torn);
            audit.getLedger();
        } finally {
            event.off('security:tamper', handler);
        }
        assert(seen.length === 1, 'security:tamper fired ' + seen.length + ' times, expected 1');
        assert(seen[0].severity === 'critical', 'severity is ' + seen[0].severity);
        assert(seen[0].bytes === torn.length, 'the alarm names ' + seen[0].bytes + ' bytes, expected ' + torn.length);
        assert(seen[0].salvagedEntries === 2, 'the alarm names ' + seen[0].salvagedEntries + ' salvaged rows');
    });

    await check('R54-T4 health is degraded until acknowledged, and the ack is evidence', async () => {
        const before = audit.healthCheck();
        assert(before.healthy === false, 'a torn trail reported healthy');
        assert(before.status === 'degraded', 'status is ' + before.status);
        assert(before.issues.some(m => /torn/.test(m)), 'no issue names the tear: ' + JSON.stringify(before.issues));

        const ack = audit.acknowledgeTamper('r54-test');
        assert(ack.acknowledged === true, 'acknowledgement refused: ' + JSON.stringify(ack));

        const after = audit.healthCheck();
        assert(after.healthy === true, 'health stayed degraded after acknowledgement: ' + JSON.stringify(after.issues));
        assert(after.tampered === false, 'tampered stayed true after acknowledgement');

        const journal = JSON.parse(fs.readFileSync(journalPath(), 'utf8'));
        assert(journal.records.length === 2, 'journal holds ' + journal.records.length + ' records, expected tamper + ack');
        const ackRec = journal.records[1];
        assert(ackRec.kind === 'ack', 'second record kind is ' + ackRec.kind);
        assert(ackRec.by === 'r54-test', 'the ack names ' + ackRec.by);
        assert(ackRec.prev === journal.records[0].hash, 'the ack does not chain to the tamper record');
    });

    await check('R54-T5 an unrecoverable tear refuses typed AND leaves evidence', async () => {
        resetBrain();
        fs.writeFileSync(ledgerPath(), '{\n  "version": "1.0",\n  "entries": [\n    {\n      "timest');
        let code = null;
        try { audit.getLedger(); } catch (e) { code = e && e.code; }
        assert(code === 'E_AUDIT_LEDGER_CORRUPT', 'the refusal answered ' + code);

        const st = audit.tamperStatus();
        assert(st.tampered === true, 'the refusal left no record: ' + JSON.stringify(st));
        assert(st.recoverable === false, 'the record claims the tear was recoverable');
        assert(st.salvagedEntries === 0, 'the record claims ' + st.salvagedEntries + ' salvaged rows');
    });

    await check('R54-T6 an intact ledger raises nothing (CONTROL)', async () => {
        resetBrain();
        audit.clear();
        audit.log('r54.clean', { ok: true });
        const st = audit.tamperStatus();
        assert(st.tampered === false, 'an intact trail reported tampered: ' + JSON.stringify(st));
        const v = audit.verify();
        assert(v.valid === true && v.tampered === false, 'verify() on an intact trail: ' + JSON.stringify({ valid: v.valid, tampered: v.tampered }));
        const h = audit.healthCheck();
        assert(h.healthy === true && h.status === 'ok', 'health on an intact trail: ' + JSON.stringify(h));
    });

    console.log('\n' + passed + ' passed, ' + failed + ' failed');
    if (failed) {
        console.log('\nFailures:');
        for (const f of failures) console.log('  - ' + f);
    }
    process.exit(failed ? 1 : 0);
})();
