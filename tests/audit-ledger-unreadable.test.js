#!/usr/bin/env node
/**
 * A present-but-unreadable audit ledger is a REFUSAL, never an empty trail
 * (round 355, T1077-VANT-MT4K9)
 *
 * `FileStorage.read` answers `null` for a directory as well as for an absent
 * path (the Files-UI fix). `audit.getLedger()` treated every null as "no
 * ledger", so a `.audit.json` that existed and answered no content read as an
 * EMPTY ledger. Measured on the pre-fix tree with the path a directory:
 *
 *   node scripts/metrics-report.js --since 24h
 *     rows 0 / verdict BLIND / exit 0
 *
 * and the module header promises `2` for exactly that case ("the ledger exists
 * but could not be read (a refusal, never an absence)"). A trail that cannot be
 * read is the difference between "nothing happened" and "the evidence is gone".
 *
 * U1/U2 are the refusal (both fail pre-fix); U3 is the absent-ledger control,
 * which must keep answering an empty ledger with exit 0.
 *
 * Run: node tests/audit-ledger-unreadable.test.js
 */

'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { spawnCollect } = require('./_child');
const { scratchBrain } = require('./scratch-brain');

const ROOT = path.resolve(__dirname, '..');
scratchBrain('au-unreadable');

const brain = require(path.join(ROOT, 'lib', 'brain.js'));
const audit = require(path.join(ROOT, 'lib', 'audit.js'));
const REPORT = path.join(ROOT, 'scripts', 'metrics-report.js');

let passed = 0, failed = 0;
const failures = [];
async function pin(name, fn) {
    try { await fn(); passed++; console.log('  \u2713 ' + name); }
    catch (e) { failed++; failures.push({ name, error: e }); console.log('  \u2717 ' + name + ': ' + e.message); }
}
function ledgerPath() {
    return path.join(brain.getBrainPath(), '.audit.json');
}

(async () => {
    await pin('U1 a ledger path that exists and cannot be read refuses (E_AUDIT_LEDGER_CORRUPT)', () => {
        const p = ledgerPath();
        fs.mkdirSync(path.dirname(p), { recursive: true });
        fs.rmSync(p, { recursive: true, force: true });
        fs.mkdirSync(p);
        try {
            assert.throws(() => audit.getLedger(), (e) => e.code === 'E_AUDIT_LEDGER_CORRUPT',
                'a directory named .audit.json was answered as an empty ledger');
        } finally {
            fs.rmSync(p, { recursive: true, force: true });
        }
    });

    await pin('U2 the posture report exits 2 (not 0 with BLIND) when the ledger cannot be read', async () => {
        const p = ledgerPath();
        fs.mkdirSync(p, { recursive: true });
        let r;
        try {
            try {
                const ok = await spawnCollect(process.execPath, [REPORT, '--since', '24h'], { label: 'metrics-report', timeoutMs: 60000 });
                r = { status: ok.code, stdout: ok.stdout, stderr: ok.stderr };
            } catch (e) {
                r = { status: e.code, stdout: e.stdout || '', stderr: e.stderr || '' };
            }
        } finally {
            fs.rmSync(p, { recursive: true, force: true });
        }
        assert.strictEqual(r.status, 2, 'exit ' + r.status + ' (stdout ' + String(r.stdout).slice(0, 80) + ')');
        assert.ok(/could not be read/.test(r.stderr), 'the refusal does not say the ledger could not be read: ' + r.stderr.slice(0, 120));
    });

    await pin('U3 control: an ABSENT ledger is still an empty trail and exit 0', async () => {
        const p = ledgerPath();
        fs.rmSync(p, { recursive: true, force: true });
        assert.strictEqual(audit.getLedger().entries.length, 0, 'an absent ledger did not answer empty');
        let r;
        try {
            const ok = await spawnCollect(process.execPath, [REPORT, '--since', '24h'], { label: 'metrics-report', timeoutMs: 60000 });
            r = { status: ok.code, stdout: ok.stdout, stderr: ok.stderr };
        } catch (e) {
            r = { status: e.code, stdout: e.stdout || '', stderr: e.stderr || '' };
        }
        assert.strictEqual(r.status, 0, 'an absent ledger must not be refused: ' + r.stderr.slice(0, 120));
        assert.ok(/verdict/.test(r.stdout), 'no report printed');
    });

    console.log('\n=== audit ledger unreadable: ' + passed + ' passed, ' + failed + ' failed ===');
    if (failed) {
        for (const f of failures) console.log('  - ' + f.name + ': ' + (f.error && f.error.message));
        process.exit(1);
    }
})();
