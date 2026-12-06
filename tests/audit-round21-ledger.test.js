#!/usr/bin/env node
/**
 * Audit round 21 pins - the ledger that could not heal, and the stone that
 * cut it.
 *
 * Run from the repo root with VANT_BRAIN unset:
 *   node tests/audit-round21-ledger.test.js
 *
 *   R21-L1  a ledger torn mid-entry is RECOVERED from its intact prefix
 *           (286 of 287 rows here) instead of dead-ending every later write;
 *           the corrupt bytes are kept as evidence and the next append heals
 *           the file. Before: every read threw E_AUDIT_LEDGER_CORRUPT forever.
 *   R21-L2  a ledger torn inside the FIRST entry still refuses typed (CONTROL:
 *           salvage must never answer an empty trail as if it were the truth).
 *   R21-L3  transform's gather no longer clips a file body (the slice that
 *           produced two 100 000-byte .audit.json files, mid-string);
 *           restore() refuses a record whose body is shorter than its size.
 *   R21-L4  a brain file over the bound is OMITTED from the stone and named,
 *           while an ordinary file is still gathered whole (behaviour, not
 *           just source shape).
 */

'use strict';

const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');

const SCRATCH_BRAIN = require('./scratch-brain').scratchBrain(
    'r21ledger' + Date.now().toString(36)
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

/** Two whole entries, then a third cut mid-string (the measured shape). */
function tornLedger() {
    const entry = (n) => ({ timestamp: '2026-11-04T01:0' + n + ':00.000Z', action: 'state:persist', data: { n }, hash: 'deadbeef0000000' + n });
    const body = '{\n  "version": "1.0",\n  "entries": [\n    ' +
        JSON.stringify(entry(1), null, 2).split('\n').join('\n    ') + ',\n    ' +
        JSON.stringify(entry(2), null, 2).split('\n').join('\n    ') + ',\n    {\n      "timestamp": "2026-11-04T01:02:0';
    return body; // cut mid-token, exactly like a 100 000-byte slice
}

function resetBrain() {
    fs.rmSync(brainDir(), { recursive: true, force: true });
    fs.mkdirSync(brainDir(), { recursive: true });
}

(async () => {
    // The audit module resolves its ledger per call (active brain), so a
    // scratch brain set above is enough; require AFTER the brain is set.
    const audit = require('../lib/audit');
    const transform = require('../lib/transform');

    await check('R21-L1 a torn ledger is recovered from its intact prefix', async () => {
        resetBrain();
        fs.writeFileSync(ledgerPath(), tornLedger());
        const ledger = audit.getLedger(); // threw E_AUDIT_LEDGER_CORRUPT before
        assert(Array.isArray(ledger.entries), 'no entries array after salvage');
        assert(ledger.entries.length === 2,
            'salvaged ' + ledger.entries.length + ' entries, expected the 2 whole ones');
        assert(ledger.entries[1].action === 'state:persist', 'salvaged rows are not the originals');

        const evidence = fs.readdirSync(brainDir()).filter(f => f.includes('.audit.json.corrupt-'));
        assert(evidence.length === 1, 'the corrupt bytes were not kept as evidence: ' + JSON.stringify(evidence));
        assert(fs.readFileSync(path.join(brainDir(), evidence[0]), 'utf8').length === tornLedger().length,
            'the evidence copy is not the original bytes');

        // The next append must heal the file: a valid ledger on disk.
        audit.log('r21.ledger.healed', { salvaged: ledger.entries.length });
        const disk = JSON.parse(fs.readFileSync(ledgerPath(), 'utf8'));
        assert(Array.isArray(disk.entries) && disk.entries.length === 3,
            'the healed ledger holds ' + (disk.entries || []).length + ' entries, expected 3');
    });

    await check('R21-L2 a ledger torn inside the first entry still refuses (CONTROL)', async () => {
        resetBrain();
        fs.writeFileSync(ledgerPath(), '{\n  "version": "1.0",\n  "entries": [\n    {\n      "timest');
        let code = null;
        try { audit.getLedger(); } catch (e) { code = e && e.code; }
        assert(code === 'E_AUDIT_LEDGER_CORRUPT',
            'an unrecoverable ledger answered ' + code + ' instead of the typed refusal');
    });

    await check('R21-L3 the gather slice is gone and restore refuses a cut record', async () => {
        const src = fs.readFileSync(path.join(ROOT, 'lib', 'transform.js'), 'utf8');
        assert(!/content\.slice\(0,\s*100000\)/.test(src),
            'the gather still clips file bodies at 100 000 bytes');
        assert(/MAX_GATHER_FILE_BYTES/.test(src), 'the whole-file bound is missing');
        assert(/record is truncated/.test(src),
            'restore has no size-vs-body guard for a stone minted by the old slice');
    });

    await check('R21-L4 an oversized file is never clipped, and a normal one is gathered whole', async () => {
        resetBrain();
        const big = 'x'.repeat(120000);
        const bigBody = JSON.stringify({ blob: big });
        fs.writeFileSync(path.join(brainDir(), 'big.json'), bigBody);
        fs.writeFileSync(path.join(brainDir(), 'notes.md'), '# notes\n\nA whole note.\n');

        const gathered = await transform.gatherBrainStorage({ brains: [SCRATCH_BRAIN] });
        assert(gathered && gathered.loaded, 'gather did not run: ' + JSON.stringify(gathered));
        const files = (gathered.brains[SCRATCH_BRAIN] || {}).files || [];
        const names = files.map(f => f.path);
        // (round 53) An oversized file is no longer OMITTED: it is carried as
        // ordered chunks that reassemble to the exact bytes. The law this pin
        // grades is "never clipped" - either named as omitted, or gathered in
        // full through chunks - so a plain single clipped record still fails.
        const bigRecords = files.filter(f => f.path === 'big.json');
        const omitted = (gathered.omitted || []).some(o => o.path === 'big.json');
        if (bigRecords.length) {
            const chunked = bigRecords.every(r => r.chunk && r.chunk.total > 1);
            assert(chunked, 'the oversized file was gathered without chunk metadata (it would have been clipped): ' + JSON.stringify(bigRecords.map(r => r.path)));
            const joined = bigRecords.slice().sort((a, b) => a.chunk.index - b.chunk.index)
                .map(r => r.content).join('');
            assert(joined === bigBody, 'the chunks do not reassemble to the file bytes');
            assert(bigRecords.length === bigRecords[0].chunk.total, 'not every declared chunk was gathered');
        } else {
            assert(omitted, 'the oversized file was neither chunked nor named as omitted: ' + JSON.stringify(names));
        }
        const note = files.find(f => f.path === 'notes.md');
        assert(note && note.content === '# notes\n\nA whole note.\n', 'an ordinary file was not gathered whole');
        assert(note.size === note.content.length, 'gathered record declares a size it does not carry');
    });

    console.log('\n' + passed + ' passed, ' + failed + ' failed');
    if (failed) {
        console.log('\nFailures:');
        for (const f of failures) console.log('  - ' + f);
    }
    process.exit(failed ? 1 : 0);
})();
