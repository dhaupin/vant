#!/usr/bin/env node
/**
 * Round 60 pins - a trail that can be cut AND re-anchored in the same edit.
 *
 * Run from the repo root:
 *   node tests/audit-anchor.test.js
 *
 * Round 59 made a cut visible through `.audit-head.json`. That anchor lives in
 * the SAME brain directory as the ledger, so an attacker with write access to
 * the brain performs the whole cover-up locally: remove rows from the tail and
 * rewrite the anchor to the new head. Measured on the round-59 tree:
 *
 *   cut 2 rows + lower .audit-head.json -> verify() valid:true, health 'ok'
 *
 * The offsite sink (#593) publishes the head to a directory the operator
 * chooses, outside the brain. A local rewrite cannot lower it, so the same
 * attack is visible as `offsiteTruncated` and fails health.
 *
 *   A1  an append publishes a head to the configured sink (CONTROL)
 *   A2  an intact trail + a published head verifies clean (CONTROL)
 *   A3  cut + re-anchored local head -> detected against the OFFSITE head
 *   A4  an edited offsite record fails its signature (forged)
 *   A5  a configured sink with no published head degrades a chained trail
 *   A6  a sink INSIDE the brain is refused typed (E_AUDIT_ANCHOR_INSIDE)
 *   A7  the sink rotates without lowering the highest visible head
 *   A8  rotate() names the seam, and the first kept row points at the last
 *       archived row (verifiability across the seam)
 *   A9  an append after a cut cannot launder it while the offsite head stands
 *   A10 an unconfigured install keeps the round-59 posture exactly (CONTROL)
 */

'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');

const SCRATCH_BRAIN = require('./scratch-brain').scratchBrain(
    'r60anchor' + Date.now().toString(36)
);
process.env.VANT_BRAIN = SCRATCH_BRAIN;
process.env.VANT_TOKEN_SECRET = 'r60-anchor-test-secret-0123456789';
delete process.env.VANT_INTERNAL_SIGNING_KEY;

const ANCHOR_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'vant-anchor-'));
process.once('exit', () => { try { fs.rmSync(ANCHOR_DIR, { recursive: true, force: true }); } catch (e) {} });

let passed = 0, failed = 0;
const failures = [];

function check(name, fn) {
    try { fn(); passed++; console.log('  \u2713 ' + name); }
    catch (e) {
        failed++;
        failures.push(name + ': ' + (e && e.message ? e.message : e));
        console.log('  \u2717 ' + name + ': ' + (e && e.message ? e.message.split('\n')[0] : e));
    }
}
function assert(cond, msg) { if (!cond) throw new Error(msg); }

const audit = require('../lib/audit');
const anchor = require('../lib/audit-anchor');
const errors = require('../lib/error');

function brainDir() { return path.join(ROOT, 'models', 'private', SCRATCH_BRAIN); }
function ledgerPath() { return path.join(brainDir(), '.audit.json'); }
function headPath() { return path.join(brainDir(), '.audit-head.json'); }
function journalPath() { return path.join(brainDir(), '.audit-tamper.json'); }
function anchorFile() { return path.join(ANCHOR_DIR, 'audit-anchor.jsonl'); }

function rmDir(d) { try { fs.rmSync(d, { recursive: true, force: true }); } catch (e) {} }
function reset() {
    rmDir(brainDir());
    fs.mkdirSync(brainDir(), { recursive: true });
    rmDir(ANCHOR_DIR);
    fs.mkdirSync(ANCHOR_DIR, { recursive: true });
    delete process.env.VANT_AUDIT_ANCHOR_MAX_BYTES;
    process.env.VANT_AUDIT_ANCHOR_DIR = ANCHOR_DIR;
    delete process.env.VANT_AUDIT_ANCHOR_SINKS;
}
function readLedger() { return JSON.parse(fs.readFileSync(ledgerPath(), 'utf8')); }
function writeLedger(d) { fs.writeFileSync(ledgerPath(), JSON.stringify(d, null, 2)); }
function seed(n, action = 'r60.seed') { for (let i = 0; i < n; i++) audit.log(action, { i }); }

/** The attack: cut rows off the tail AND lower the local anchor to match. */
function cutAndReanchor(fromTail) {
    const d = readLedger();
    const removed = d.entries.splice(d.entries.length - fromTail, fromTail);
    writeLedger(d);
    const last = d.entries[d.entries.length - 1];
    fs.writeFileSync(headPath(), JSON.stringify({
        version: '1.0',
        seq: Number.isFinite(last.seq) ? last.seq : 0,
        hash: last.hash || null,
        count: d.entries.length,
        at: new Date().toISOString()
    }, null, 2));
    return removed;
}

console.log('R60 - a cut that re-anchors locally must meet the offsite head\n');

check('A1 an append publishes a head to the configured sink', () => {
    reset();
    seed(3);
    assert(fs.existsSync(anchorFile()), 'no anchor file was written');
    const lines = fs.readFileSync(anchorFile(), 'utf8').trim().split('\n');
    assert(lines.length === 3, 'anchor records: ' + lines.length + ', expected 3');
    const last = JSON.parse(lines[lines.length - 1]);
    assert(last.seq === 3, 'published seq ' + last.seq + ', expected 3');
    assert(typeof last.mac === 'string' && last.mac.length > 0, 'the record was not signed');
});

check('A2 an intact trail with a published head verifies clean', () => {
    reset();
    seed(4);
    const v = audit.verify();
    assert(v.valid === true, 'intact trail did not verify: ' + JSON.stringify(v.issues || v));
    assert(v.offsite && v.offsite.configured === true && v.offsite.present === true,
        'offsite view: ' + JSON.stringify(v.offsite));
    assert(v.offsite.truncated === false && v.offsiteForged === false && v.offsiteMissing === false,
        'a clean trail raised an offsite finding');
    assert(audit.healthCheck().status === 'ok', 'health was not ok on an intact trail');
});

check('A3 a cut plus a re-anchored local head is caught by the OFFSITE head', () => {
    reset();
    seed(6);
    cutAndReanchor(2);
    // Round 59 alone answers this as healthy, because the local anchor now
    // agrees with the local ledger. That is the defect.
    const localOnly = readLedger().entries.length;
    assert(localOnly === 4, 'the cut did not land: ' + localOnly + ' rows');
    const v = audit.verify();
    assert(v.offsiteTruncated === true, 'offsite truncation not reported: ' + JSON.stringify(v.offsite));
    assert(v.offsite.missingRows === 2, 'missing rows: ' + v.offsite.missingRows + ', expected 2');
    assert(v.valid === false, 'a locally re-anchored cut verified as valid');
    const health = audit.healthCheck();
    assert(health.status !== 'ok', 'health stayed ok after a locally re-anchored cut');
    assert(/OFFSITE anchor/.test(health.issues.join(' ')),
        'health named the wrong reason: ' + JSON.stringify(health.issues));
});

check('A4 an edited offsite record fails its signature', () => {
    reset();
    seed(3);
    const lines = fs.readFileSync(anchorFile(), 'utf8').trim().split('\n');
    const rec = JSON.parse(lines[lines.length - 1]);
    rec.seq = rec.seq + 50; // raise it without the key: the MAC no longer covers it
    lines[lines.length - 1] = JSON.stringify(rec);
    fs.writeFileSync(anchorFile(), lines.join('\n') + '\n');
    const v = audit.verify();
    assert(v.offsite.forged === true, 'a forged offsite record was not named: ' + JSON.stringify(v.offsite));
    assert(v.valid === false, 'a forged offsite record verified as valid');
    assert(/offsite audit anchor failed its signature/.test(audit.healthCheck().issues.join(' ')),
        'health named the wrong reason: ' + JSON.stringify(audit.healthCheck().issues));
});

check('A5 a configured sink with nothing published degrades a chained trail', () => {
    reset();
    seed(2);
    fs.rmSync(anchorFile(), { force: true });
    const v = audit.verify();
    assert(v.offsiteMissing === true, 'a configured-but-empty sink was not named: ' + JSON.stringify(v.offsite));
    assert(v.valid === false, 'a chained trail with an empty offsite sink verified as valid');
    assert(/holds no published head/.test(audit.healthCheck().issues.join(' ')),
        'health named the wrong reason: ' + JSON.stringify(audit.healthCheck().issues));
});

check('A6 a sink inside the brain is refused typed', () => {
    let code = null;
    // Point the directory at the brain for the call: anchoring next to the
    // attacker is the defect this module exists to close.
    const saved = process.env.VANT_AUDIT_ANCHOR_DIR;
    process.env.VANT_AUDIT_ANCHOR_DIR = brainDir();
    try {
        anchor.publish({ seq: 1, hash: 'x', count: 1, at: new Date().toISOString() }, { brainPath: brainDir() });
    } catch (e) { code = e.code; }
    process.env.VANT_AUDIT_ANCHOR_DIR = saved;
    assert(code === errors.CODES.AUDIT_ANCHOR_INSIDE,
        'inside-brain publish answered ' + code + ', expected E_AUDIT_ANCHOR_INSIDE');
});

check('A7 the sink rotates without lowering the highest visible head', () => {
    reset();
    process.env.VANT_AUDIT_ANCHOR_MAX_BYTES = '4096';
    seed(40);
    const rotated = fs.readdirSync(ANCHOR_DIR).filter(f => /^audit-anchor-\d/.test(f));
    assert(rotated.length >= 1, 'no rotation happened: ' + JSON.stringify(fs.readdirSync(ANCHOR_DIR)));
    const latest = anchor.latest();
    assert(latest.seq === 40, 'latest seq after rotation: ' + latest.seq + ', expected 40');
    assert(latest.verified === true, 'the highest record did not verify after rotation');
});

check('A8 rotate() names the seam and keeps the trail verifiable', () => {
    reset();
    seed(6);
    const res = audit.rotate(2);
    assert(res.archived === 4 && res.kept === 2, 'rotate answered ' + JSON.stringify(res));
    assert(res.seam && res.seam.linked === true,
        'the seam does not link the first kept row to the last archived row: ' + JSON.stringify(res.seam));
    assert(res.seam.lastArchivedSeq + 1 === res.seam.firstKeptSeq,
        'the seam is not adjacent: ' + JSON.stringify(res.seam));
    const v = audit.verify();
    assert(v.valid === true, 'a rotated trail did not verify: ' + JSON.stringify(v.chain));
    const archived = audit.readArchive(path.basename(res.seam.archive));
    assert(archived.total === 4, 'archive rows: ' + archived.total + ', expected 4');
    assert(archived.complete === true, 'the archive did not read completely');
});

check('A9 an append after a cut cannot launder it while the offsite head stands', () => {
    reset();
    seed(6);
    cutAndReanchor(3);
    audit.log('r60.after-cut', {});
    const v = audit.verify();
    assert(v.offsiteTruncated === true, 'the offsite cut vanished after an append: ' + JSON.stringify(v.offsite));
    assert(v.valid === false, 'an append laundered the offsite cut');
    assert(fs.existsSync(journalPath()) || audit.healthCheck().status !== 'ok',
        'neither the journal nor health carried the cut');
});

check('A10 an unconfigured install keeps the round-59 posture', () => {
    reset();
    delete process.env.VANT_AUDIT_ANCHOR_DIR;
    seed(4);
    const v = audit.verify();
    assert(v.offsite && v.offsite.configured === false, 'offsite was not inert: ' + JSON.stringify(v.offsite));
    assert(v.valid === true, 'an intact trail without an anchor sink did not verify');
    assert(!fs.existsSync(anchorFile()), 'an anchor was written without a configured sink');
    assert(audit.healthCheck().status === 'ok', 'health changed for an unconfigured install');
    process.env.VANT_AUDIT_ANCHOR_DIR = ANCHOR_DIR;
});

console.log('\n' + (failed === 0 ? 'PASS' : 'FAIL') + ' - ' + passed + ' passed, ' + failed + ' failed');
if (failed) { console.log('\n' + failures.join('\n')); process.exit(1); }
