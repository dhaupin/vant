#!/usr/bin/env node
/**
 * Round 68 - backup verdicts that answered nothing, or answered "good" for
 * data that was not there.
 *
 * Measured on the pre-fix tree (temp root, no password, fresh brain kit):
 *
 *   1. `backup.info()` on a truncated JSON artifact answered
 *      `{ error: 'Unexpected end of JSON input' }` with NO `valid`, NO
 *      `restorable` and NO code. `backup.validate()` on the same file answered
 *      a definite `valid:false`. A caller branching on the verdict read damage
 *      as "unknown", and an operator got no class (password vs corruption).
 *   2. `backup.list()` on a zero-byte `backup-horcrux-<ms>.svg` answered
 *      `{ restorable:true, validated:true, encrypted:true }` - the NAME was the
 *      only evidence. A file that cannot hold one byte was listed as a good,
 *      restorable backup.
 *   3. `backup-staleness.stalenessReport()` documented `findings` ("filled by
 *      the aggregate helper below") and always returned `null`, so a consumer
 *      reading `report.findings` read "no findings" or crashed.
 *   4. A receipt stamped in the FUTURE (clock skew, hand-edited ledger) read
 *      `RECENT` with `ageMs:0` - the damaged receipt was the freshest thing the
 *      health gate could see.
 *
 * Discriminating pins: T1, T2, T3, T4 fail on the pre-fix files. C1/C2 are the
 * controls (a real backup still validates, a non-empty artifact keeps its
 * listing claims) and pass in both trees.
 *
 * Run: node tests/audit-round68-backupverdict.test.js
 */

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

// The modules anchor their models root at require-time cwd, so own the world
// before the first require.
const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'r68-backup-'));
process.chdir(ROOT);
delete process.env.VANT_BRAIN;
delete process.env.VANT_BRAIN_PASSWORD;
process.env.VANT_GATE_QUIET = '1';

fs.mkdirSync(path.join(ROOT, 'models', 'private', 'vant'), { recursive: true });
fs.writeFileSync(path.join(ROOT, 'models', 'private', 'vant', 'identity.md'), '# vant\n');
fs.mkdirSync(path.join(ROOT, 'models', 'public', 'vant'), { recursive: true });
fs.mkdirSync(path.join(ROOT, 'models', 'backup'), { recursive: true });
fs.writeFileSync(path.join(ROOT, 'models', 'state.json'), JSON.stringify({ stack: ['vant'], currentBrain: 'vant' }));

const backup = require('../lib/backup');
const staleness = require('../lib/backup-staleness');

const NOW = 1700000000000;
let passed = 0;
let failed = 0;

async function acheck(name, fn) {
    try {
        await fn();
        passed++;
        console.log('  \u2713 ' + name);
    } catch (e) {
        failed++;
        console.log('  \u2717 ' + name + ': ' + e.message);
    }
}

const backupDir = path.join(ROOT, 'models', 'backup');

(async () => {
    console.log('\n\u26a0\ufe0f  BACKUP VERDICTS: THE ANSWER MUST MATCH THE BYTES\n');

    // ---- T1: a corrupt artifact answers a definite verdict -----------------
    await acheck('R68-T1 info() on a corrupt JSON artifact answers valid:false, restorable:false and a code', async () => {
        const bad = path.join(backupDir, 'backup-json-1600000000000.json');
        fs.writeFileSync(bad, '{"timestamp":1,"type":"vant-horcrux","payload":');
        const info = await backup.info(bad);
        assert(info.valid === false, 'valid is not false: ' + JSON.stringify({ valid: info.valid, error: info.error }));
        assert(info.restorable === false, 'restorable is not false: ' + JSON.stringify({ restorable: info.restorable }));
        assert(info.error, 'no reason carried');
        assert(info.code === 'E_BACKUP_CORRUPT', 'no damage code: ' + info.code);
    });

    // ---- T2: a zero-byte artifact is not restorable -----------------------
    await acheck('R68-T2 list() does not claim a zero-byte artifact is restorable, validated or encrypted', async () => {
        const empty = path.join(backupDir, 'backup-horcrux-1600000000001.svg');
        fs.writeFileSync(empty, '');
        const row = backup.list().find((r) => path.basename(r.filepath || r.path) === path.basename(empty));
        assert(row, 'the empty artifact is not listed at all');
        assert(row.size === 0, 'size read as ' + row.size);
        assert(row.empty === true, 'no empty flag: ' + JSON.stringify(row));
        assert(row.restorable === false, 'an empty artifact is listed restorable');
        assert(row.validated === false, 'an empty artifact is listed validated');
        assert(row.encrypted === false, 'an empty artifact is listed encrypted');
    });

    // ---- T3: the report fills the findings it documents -------------------
    await acheck('R68-T3 stalenessReport().findings is the findings array, not null', async () => {
        const report = staleness.stalenessReport({ now: NOW, stack: ['vant'] });
        assert(Array.isArray(report.findings), 'findings is not an array: ' + JSON.stringify(report.findings));
        assert(report.findings.length === 1, 'expected one NEVER finding, got ' + report.findings.length);
        assert(report.findings[0].brain === 'vant' && report.findings[0].status === 'NEVER', JSON.stringify(report.findings[0]));

        staleness.stamp({ brain: 'vant', artifact: path.join(backupDir, 'landed.svg'), at: NOW });
        const fresh = staleness.stalenessReport({ now: NOW, stack: ['vant'] });
        assert(fresh.findings.length === 0, 'a RECENT stamp still reports a finding: ' + JSON.stringify(fresh.findings));
    });

    // ---- T4: a receipt from the future is a finding -----------------------
    await acheck('R68-T4 a future-dated receipt is a FINDING, never RECENT', async () => {
        staleness.stamp({ brain: 'vant', artifact: path.join(backupDir, 'future.svg'), at: NOW + 60000 });
        const report = staleness.stalenessReport({ now: NOW, stack: ['vant'] });
        const row = report.brains[0];
        assert(row.status !== 'RECENT', 'a future receipt read RECENT');
        assert(row.finding === true, 'a future receipt is not a finding: ' + JSON.stringify(row));
        assert(report.findings.length === 1, 'findings does not carry it');
    });

    // ---- C1: a real backup still validates -------------------------------
    await acheck('R68-C1 CONTROL: a real json backup still answers valid:true and restorable', async () => {
        // Clear the receipts the pins above wrote, so this control is about
        // the artifact, not the ledger.
        fs.rmSync(path.join(ROOT, 'models', 'backup-receipts.json'), { force: true });
        const made = await backup.create({ type: 'json', outputPath: path.join('models', 'backup', 'backup-json-1700000000000.json'), quiet: true });
        const info = await backup.info(made.path);
        assert(info.valid === true, 'a real backup is not valid: ' + JSON.stringify(info));
        assert(info.restorable === true, 'a real backup is not restorable: ' + JSON.stringify(info));
        assert(!info.code, 'a healthy backup carries a failure code: ' + info.code);
    });

    // ---- C2: a non-empty artifact keeps its listing claims ---------------
    await acheck('R68-C2 CONTROL: a non-empty artifact is listed restorable (no over-tightening)', async () => {
        const solid = path.join(backupDir, 'backup-horcrux-1600000000002.svg');
        fs.writeFileSync(solid, 'not-really-an-svg-but-bytes');
        const row = backup.list().find((r) => path.basename(r.filepath || r.path) === path.basename(solid));
        assert(row && row.size > 0, 'the non-empty artifact is not listed');
        // Deliberately does NOT assert the new `empty` field: a control must
        // hold on BOTH trees, and the pre-fix row has no such field.
        assert(row.restorable === true, 'a non-empty artifact is no longer listed restorable');
    });

    fs.rmSync(ROOT, { recursive: true, force: true });
    console.log(`audit-round68-backupverdict: ${passed} passed, ${failed} failed\n`);
    process.exit(failed ? 1 : 0);
})().catch((e) => {
    console.error('THREW: ' + (e && e.stack ? e.stack : e));
    try { fs.rmSync(ROOT, { recursive: true, force: true }); } catch (_e) { /* best effort */ }
    process.exit(2);
});
