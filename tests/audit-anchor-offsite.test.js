#!/usr/bin/env node
/**
 * #700 pins - an offsite disagreement used to be a status, not an alarm.
 *
 * Run from the repo root:
 *   node tests/audit-anchor-offsite.test.js
 *
 * The offsite head (`lib/audit-anchor.js`, `VANT_AUDIT_ANCHOR_DIR`) already
 * survives a brain-directory rewrite: a trail cut and re-anchored locally
 * answers `offsiteTruncated: true` and degrades `healthCheck()` (pinned by
 * `tests/audit-anchor.test.js` A3). What nothing did was ANNOUNCE it: the
 * tamper journal stayed empty, `tamperStatus().tampered` stayed false, and no
 * `security:tamper` event reached a subscriber. An operator who never ran
 * health was never told, and the durable evidence surface an acknowledgement
 * is written against had no row to acknowledge.
 *
 *   O1  a coordinated cut + local re-anchor raises a critical
 *       `security:tamper` naming BOTH heads, and the journal carries it
 *       (DISCRIMINATING: pre-fix, no event and no journal row)
 *   O2  a repeat verification of the same disagreement does not append a
 *       second row (DISCRIMINATING: pre-fix there is no row at all)
 *   O3  CONTROL: an airgapped install (no sink configured) keeps the round-59
 *       posture exactly - the local rewrite verifies clean and raises nothing
 *
 * The env knob is `VANT_AUDIT_ANCHOR_DIR`; it is already declared in
 * `lib/config.js` `PER_DOMAIN_ENV`, so this file sets no new name.
 */

'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');

const SCRATCH_BRAIN = require('./scratch-brain').scratchBrain(
    'r700anchor' + Date.now().toString(36)
);
process.env.VANT_BRAIN = SCRATCH_BRAIN;
process.env.VANT_TOKEN_SECRET = 'r700-anchor-test-secret-0123456789';
delete process.env.VANT_INTERNAL_SIGNING_KEY;

const ANCHOR_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'vant-anchor-700-'));
process.once('exit', () => { try { fs.rmSync(ANCHOR_DIR, { recursive: true, force: true }); } catch (e) {} });

const audit = require('../lib/audit');
const event = require('../lib/event');

const alarms = [];
event.on('security:tamper', (payload) => { alarms.push(payload || {}); });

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
    delete process.env.VANT_AUDIT_ANCHOR_SINKS;
    process.env.VANT_AUDIT_ANCHOR_DIR = ANCHOR_DIR;
    alarms.length = 0;
}
function readLedger() { return JSON.parse(fs.readFileSync(ledgerPath(), 'utf8')); }
function writeLedger(d) { fs.writeFileSync(ledgerPath(), JSON.stringify(d, null, 2)); }
function seed(n, action = 'r700.seed') { for (let i = 0; i < n; i++) audit.log(action, { i }); }
function tamperRows() {
    if (!fs.existsSync(journalPath())) return [];
    const j = JSON.parse(fs.readFileSync(journalPath(), 'utf8'));
    return (j.records || []).filter((r) => r.kind === 'tamper');
}

/** The attack: cut rows off the tail AND lower the local anchor to match. */
function cutAndReanchor(fromTail) {
    const d = readLedger();
    d.entries.splice(d.entries.length - fromTail, fromTail);
    writeLedger(d);
    const last = d.entries[d.entries.length - 1];
    fs.writeFileSync(headPath(), JSON.stringify({
        version: '1.0',
        seq: Number.isFinite(last.seq) ? last.seq : 0,
        hash: last.hash || null,
        count: d.entries.length,
        at: new Date().toISOString()
    }, null, 2));
}

console.log('#700 - an offsite disagreement must be an alarm, not a status\n');

check('O1 a coordinated cut raises a critical security:tamper naming BOTH heads', () => {
    reset();
    seed(6);
    cutAndReanchor(2);
    const v = audit.verify();
    assert(v.offsiteTruncated === true, 'the offsite cut was not seen: ' + JSON.stringify(v.offsite));

    const alarm = alarms.find((a) => a.severity === 'critical');
    assert(!!alarm, 'no critical security:tamper event was raised; events: ' + JSON.stringify(alarms));
    assert(/seq 6/.test(String(alarm.reason)), 'the alarm does not name the offsite head: ' + alarm.reason);
    assert(/seq 4/.test(String(alarm.reason)), 'the alarm does not name the local head: ' + alarm.reason);

    const rows = tamperRows();
    assert(rows.length === 1, 'journal rows: ' + rows.length + ', expected 1');
    assert(rows[0].reason === alarm.reason, 'the journal row and the event disagree');

    const st = audit.tamperStatus();
    assert(st.tampered === true, 'tamperStatus did not carry the alarm: ' + JSON.stringify(st));
    assert(audit.healthCheck().status !== 'ok', 'health stayed ok after the alarm');
});

check('O2 a repeat verification does not append a second row', () => {
    reset();
    seed(6);
    cutAndReanchor(2);
    audit.verify();
    audit.verify();
    audit.healthCheck();
    const rows = tamperRows();
    assert(rows.length === 1, 'journal rows after three verifications: ' + rows.length + ', expected 1');
    assert(alarms.length === 1, 'events after three verifications: ' + alarms.length + ', expected 1');
});

check('O3 CONTROL: an airgapped install raises no offsite alarm and catches an unsigned anchor downgrade locally', () => {
    reset();
    delete process.env.VANT_AUDIT_ANCHOR_DIR;
    seed(4);
    cutAndReanchor(1);
    const v = audit.verify();
    assert(v.offsite && v.offsite.configured === false, 'offsite was not inert: ' + JSON.stringify(v.offsite));
    // A signing secret is configured in this suite, so the unsigned re-anchor
    // is a downgrade of the signed head now caught locally (open-gap). No
    // offsite alarm is raised because no sink exists.
    assert(v.anchorForged === true, 'the unsigned lowered head was not caught locally: ' + JSON.stringify(v.anchor));
    assert(v.valid === false, 'an unsigned lowered head verified valid without a sink');
    assert(v.tampered === false, 'an unconfigured install raised a tamper');
    assert(alarms.length === 0, 'an unconfigured install raised an event: ' + JSON.stringify(alarms));
    assert(!fs.existsSync(anchorFile()), 'an anchor file was written without a sink');
    process.env.VANT_AUDIT_ANCHOR_DIR = ANCHOR_DIR;
});

console.log('\n' + (failed === 0 ? 'PASS' : 'FAIL') + ' - ' + passed + ' passed, ' + failed + ' failed');
if (failed) { console.log('\n' + failures.join('\n')); process.exit(1); }
