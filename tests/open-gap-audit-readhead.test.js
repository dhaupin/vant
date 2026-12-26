#!/usr/bin/env node
/**
 * Open-gap pin: audit.readHead() must not accept an unsigned lowered head
 * when VANT_TOKEN_SECRET is configured.
 *
 * Before the fix: with a secret set, every append wrote a signed
 * .audit-head.json. Replacing it with an unsigned record carrying a lower
 * seq/count - after cutting the same rows from .audit.json - made
 * readHead().verified answer null ("unverifiable"), verify() answer
 * valid:true / anchorForged:false, and healthCheck() answer 'ok'. A signed
 * head could therefore be silently lowered by an unsigned one.
 *
 *   T1  a signed head verifies true (CONTROL)
 *   T2  an unsigned lowered head with a secret set reads verified:false,
 *       verify() raises anchorForged and fails valid, health degrades
 *   T3  the next append records the signature failure before rewriting the
 *       head (no laundering)
 *   T4  an unsigned head is still honestly unverifiable when NO secret is set
 *       (CONTROL - no signing law to downgrade)
 *   T5  a legacy-order MAC remains accepted with legacyMac:true (COMPAT)
 *
 * Run: node tests/open-gap-audit-readhead.test.js
 */

'use strict';

const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const SCRATCH_BRAIN = require('./scratch-brain').scratchBrain(
    'opengapaudit' + Date.now().toString(36)
);
process.env.VANT_BRAIN = SCRATCH_BRAIN;

const ORIGINAL_SECRET = process.env.VANT_TOKEN_SECRET;
let passed = 0;
let failed = 0;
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

function reset() {
    fs.rmSync(brainDir(), { recursive: true, force: true });
    fs.mkdirSync(brainDir(), { recursive: true });
}
function readLedger() { return JSON.parse(fs.readFileSync(ledgerPath(), 'utf8')); }
function writeLedger(d) { fs.writeFileSync(ledgerPath(), JSON.stringify(d, null, 2)); }
function seed(n) { for (let i = 0; i < n; i++) audit.log('open-gap.audit.seed', { i }); }

function setSecret(secret) {
    if (secret === undefined) delete process.env.VANT_TOKEN_SECRET;
    else process.env.VANT_TOKEN_SECRET = secret;
}

const audit = require('../lib/audit');
const encrypt = require('../lib/encrypt');

const SECRET = 'open-gap-audit-readhead-secret-0123456789';

console.log('open-gap - audit.readHead must not lower a signed head\n');

check('T1 a signed head verifies true (CONTROL)', () => {
    reset();
    setSecret(SECRET);
    seed(3);
    const h = audit.readHead();
    assert(h && h.present === true, 'no head anchor: ' + JSON.stringify(h));
    assert(h.seq === 3, 'signed head seq ' + h.seq + ', expected 3');
    assert(h.verified === true, 'signed head was not verified: ' + JSON.stringify(h));
    assert(audit.verify().valid === true, 'intact signed trail did not verify');
});

check('T2 an unsigned lowered head fails closed when a secret is set', () => {
    reset();
    setSecret(SECRET);
    seed(5);
    assert(audit.readHead().verified === true, 'precondition: the head was not signed');
    // Attack: cut 2 rows and replace the signed anchor with a lower unsigned one.
    const d = readLedger();
    d.entries.splice(3);
    writeLedger(d);
    fs.writeFileSync(headPath(), JSON.stringify({
        version: '1.0',
        seq: 3,
        hash: d.entries[2].hash,
        count: 3,
        at: new Date().toISOString()
    }, null, 2));
    const h = audit.readHead();
    assert(h.verified === false, 'unsigned lowered head read as ' + JSON.stringify(h.verified));
    const v = audit.verify();
    assert(v.anchorForged === true, 'verify did not name the unsigned head: ' + JSON.stringify(v.anchor));
    assert(v.valid === false, 'lowered signed head verified valid');
    assert(v.truncated === false, 'no local truncation is measurable after the re-anchor');
    const health = audit.healthCheck();
    assert(health.status !== 'ok', 'health stayed ok after the unsigned downgrade');
    assert(/failed its signature check/.test(health.issues.join(' ')),
        'health named the wrong reason: ' + JSON.stringify(health.issues));
});

check('T3 the next append records the downgrade before rewriting the head', () => {
    reset();
    setSecret(SECRET);
    seed(4);
    const d = readLedger();
    d.entries.splice(2);
    writeLedger(d);
    fs.writeFileSync(headPath(), JSON.stringify({
        version: '1.0',
        seq: 2,
        hash: d.entries[1].hash,
        count: 2,
        at: new Date().toISOString()
    }, null, 2));
    assert(audit.readHead().verified === false, 'precondition: the downgraded head was not flagged');
    audit.log('open-gap.audit.after-downgrade', {});
    const st = audit.tamperStatus();
    assert(st.tampered === true, 'an append laundered the unsigned downgrade: ' + JSON.stringify(st));
    assert(/signature/.test(String(st.reason)), 'tamper row does not name the signature failure: ' + st.reason);
    assert(audit.readHead().verified === true, 'the rewritten head is not signed again');
});

check('T4 unsigned head stays unverifiable when no secret is set (CONTROL)', () => {
    reset();
    setSecret(undefined);
    seed(3);
    const h = audit.readHead();
    assert(h && h.verified === null, 'no-secret head verified as ' + JSON.stringify(h && h.verified));
    assert(audit.verify().valid === true, 'intact no-secret trail did not verify');
});

check('T5 a legacy-order MAC remains accepted (COMPAT)', () => {
    reset();
    setSecret(SECRET);
    seed(2);
    const rec = JSON.parse(fs.readFileSync(headPath(), 'utf8'));
    assert(typeof rec.mac === 'string' && rec.mac.length > 0, 'precondition: no signed mac');
    const payload = { version: rec.version, seq: rec.seq, hash: rec.hash, count: rec.count, at: rec.at };
    const body = JSON.stringify(payload);
    rec.mac = encrypt.hmacSign(SECRET, body); // pre-round-78 swapped order
    fs.writeFileSync(headPath(), JSON.stringify(rec, null, 2));
    const h = audit.readHead();
    assert(h.verified === true, 'a legacy MAC was read as forged: ' + JSON.stringify(h));
    assert(h.legacyMac === true, 'legacy MAC was not labelled legacyMac');
});

if (ORIGINAL_SECRET === undefined) delete process.env.VANT_TOKEN_SECRET;
else process.env.VANT_TOKEN_SECRET = ORIGINAL_SECRET;
try { fs.rmSync(brainDir(), { recursive: true, force: true }); } catch (e) { /* reap */ }

console.log('\n' + passed + ' passed, ' + failed + ' failed');
if (failed) {
    console.log('\nFailures:');
    for (const f of failures) console.log('  - ' + f);
    process.exit(1);
}
