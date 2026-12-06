#!/usr/bin/env node
/**
 * Round 59 pins - the trail that could be edited and still read as healthy.
 *
 * Run from the repo root:
 *   node tests/audit-chain-truncation.test.js
 *
 * Every row in `.audit.json` carried a digest of ITSELF and nothing else, so
 * the file was a list, not a chain. Measured on the tree before this landed:
 *
 *   delete a MIDDLE row   -> verify() valid:true, tampered:false, health 'ok'
 *   delete the LAST row   -> verify() valid:true, tampered:false, health 'ok'
 *   swap two rows         -> verify() valid:true, tampered:false, health 'ok'
 *
 * The audit trail is the evidence substrate for every conformance claim, and
 * it could be rewritten with an editor while every downstream surface reported
 * healthy. These pins grade the two facts that make a cut visible: each row
 * names its predecessor (so a removal breaks the link that follows it), and a
 * head anchor records where the trail ended (so a tail cut cannot lower it).
 *
 *   R59-T1  a MIDDLE row removed -> chain break, valid:false, health degraded
 *   R59-T2  a TAIL cut -> truncated:true with the missing count, health degraded
 *   R59-T3  two rows swapped -> chain break (reorder is a rewrite too)
 *   R59-T4  an intact chained trail -> valid, anchored, health ok (CONTROL)
 *   R59-T5  a LEGACY trail (no seq/prev, no anchor) still verifies, and the
 *           next append chains to it and establishes the anchor (COMPAT)
 *   R59-T6  an append after a cut does NOT launder it: the trail heals forward
 *           and the alarm stays in the journal until it is acknowledged
 *   R59-T7  a SIGNED anchor that was edited is refused (anchorForged)
 *   R59-T8  a chained trail whose anchor was deleted fails closed
 *           (anchorMissing) instead of reading as healthy
 */

'use strict';

const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');

const SCRATCH_BRAIN = require('./scratch-brain').scratchBrain(
    'r59chain' + Date.now().toString(36)
);
process.env.VANT_BRAIN = SCRATCH_BRAIN;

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

function reset() {
    fs.rmSync(brainDir(), { recursive: true, force: true });
    fs.mkdirSync(brainDir(), { recursive: true });
}
function readLedger() { return JSON.parse(fs.readFileSync(ledgerPath(), 'utf8')); }
function writeLedger(d) { fs.writeFileSync(ledgerPath(), JSON.stringify(d, null, 2)); }
function seed(n) { for (let i = 0; i < n; i++) audit.log('r59.seed', { i }); }

const audit = require('../lib/audit');

console.log('R59 - the audit trail must notice a row that is no longer there\n');

check('R59-T1 a MIDDLE row removed breaks the chain', () => {
    reset();
    seed(4);
    const d = readLedger();
    d.entries.splice(1, 1);
    writeLedger(d);
    const v = audit.verify();
    assert(v.chain.brokenTotal === 1, 'chain breaks reported: ' + v.chain.brokenTotal + ', expected 1');
    assert(v.valid === false, 'a spliced trail verified as valid');
    assert(audit.healthCheck().status !== 'ok', 'health stayed ok after a row was removed');
    assert(/do not follow their predecessor/.test(audit.healthCheck().issues.join(' ')),
        'health named the wrong reason: ' + JSON.stringify(audit.healthCheck().issues));
});

check('R59-T2 a TAIL cut is measured against the anchor', () => {
    reset();
    seed(4);
    const d = readLedger();
    d.entries.pop();
    writeLedger(d);
    const v = audit.verify();
    assert(v.truncated === true, 'the cut was not detected: ' + JSON.stringify({ anchor: v.anchor, truncated: v.truncated }));
    assert(v.missing === 1, 'missing count is ' + v.missing + ', expected 1');
    assert(v.valid === false, 'a truncated trail verified as valid');
    const h = audit.healthCheck();
    assert(h.status !== 'ok', 'health stayed ok after a cut');
    assert(/SHORT of its recorded head/.test(h.issues.join(' ')), 'health did not name the cut: ' + JSON.stringify(h.issues));
});

check('R59-T3 two rows swapped is a rewrite too', () => {
    reset();
    seed(4);
    const d = readLedger();
    const t = d.entries[0]; d.entries[0] = d.entries[1]; d.entries[1] = t;
    writeLedger(d);
    const v = audit.verify();
    assert(v.chain.brokenTotal >= 1, 'a reordered trail reported ' + v.chain.brokenTotal + ' chain breaks');
    assert(v.valid === false, 'a reordered trail verified as valid');
});

check('R59-T4 an intact chained trail raises nothing (CONTROL)', () => {
    reset();
    seed(5);
    const v = audit.verify();
    assert(v.valid === true, 'an intact trail failed: ' + JSON.stringify(v.broken).slice(0, 120));
    assert(v.chained === 5, 'chained rows: ' + v.chained + ', expected 5');
    assert(v.chain.brokenTotal === 0, 'an intact trail reported chain breaks');
    assert(v.truncated === false, 'an intact trail reported truncated');
    assert(v.anchor && v.anchor.seq === 5, 'the anchor does not name the head: ' + JSON.stringify(v.anchor));
    assert(audit.healthCheck().status === 'ok', 'health is not ok on an intact trail');
});

check('R59-T5 a LEGACY trail still verifies and chains on the next append (COMPAT)', () => {
    reset();
    const hash = require('../lib/hash');
    const mk = (i) => {
        const e = { timestamp: '2026-01-0' + i + 'T00:00:00.000Z', action: 'legacy', data: { i }, hash: '' };
        e.hash = hash.sha256H().update(JSON.stringify(e)).digest('hex').substring(0, 16);
        return e;
    };
    fs.writeFileSync(ledgerPath(), JSON.stringify({ version: '1.0', entries: [mk(1), mk(2), mk(3)] }, null, 2));
    let v = audit.verify();
    assert(v.valid === true, 'a legacy trail was invalidated by the upgrade: ' + JSON.stringify(v.broken).slice(0, 150));
    assert(v.chained === 0, 'legacy rows were counted as chained');
    assert(v.anchorMissing === false, 'a legacy trail was held to an anchor it never had');
    assert(audit.healthCheck().status === 'ok', 'a legacy trail reads as degraded');

    audit.log('r59.first-new');
    v = audit.verify();
    assert(v.valid === true, 'the trail broke when it grew a chained row');
    assert(v.anchor && v.anchor.seq === 4, 'the anchor was not established: ' + JSON.stringify(v.anchor));
    const rows = audit.getLedger().entries;
    const last = rows[rows.length - 1];
    assert(last.seq === 4, 'the new row took seq ' + last.seq + ', expected 4');
    assert(last.prev === rows[rows.length - 2].hash, 'the new row does not chain to the legacy row');
});

check('R59-T6 an append after a cut does not launder it', () => {
    reset();
    seed(4);
    const d = readLedger();
    d.entries.pop();
    writeLedger(d);
    assert(audit.verify().truncated === true, 'precondition: the cut was not seen');
    audit.log('r59.after-cut');
    // The trail heals forward - that is the round-54 salvage philosophy - but
    // the evidence must survive the write.
    const v = audit.verify();
    assert(v.valid === true, 'the healed trail does not verify: ' + JSON.stringify(v.broken).slice(0, 120));
    const st = audit.tamperStatus();
    assert(st.tampered === true, 'the cut was laundered by the next append: ' + JSON.stringify(st).slice(0, 200));
    assert(/truncation/.test(st.reason || ''), 'the journal record does not name the shape: ' + st.reason);
    assert(audit.healthCheck().status !== 'ok', 'health cleared the cut without an acknowledgement');
    const ack = audit.acknowledgeTamper('r59-pin');
    assert(ack.acknowledged === true, 'the operator could not acknowledge the cut: ' + JSON.stringify(ack));
    assert(audit.healthCheck().status === 'ok', 'health stayed degraded after the acknowledgement');
});

check('R59-T7 a SIGNED anchor that was edited is refused', () => {
    reset();
    const prevSecret = process.env.VANT_TOKEN_SECRET;
    process.env.VANT_TOKEN_SECRET = 'r59-secret-0123456789abcdef0123';
    try {
        seed(3);
        assert(audit.readHead().verified === true, 'the anchor was not signed: ' + JSON.stringify(audit.readHead()));
        const rec = JSON.parse(fs.readFileSync(headPath(), 'utf8'));
        rec.seq = 1;
        fs.writeFileSync(headPath(), JSON.stringify(rec, null, 2));
        const v = audit.verify();
        assert(v.anchorForged === true, 'an edited anchor was not caught: ' + JSON.stringify(v.anchor));
        assert(v.valid === false, 'an edited anchor still verified valid');
        assert(/signature check/.test(audit.healthCheck().issues.join(' ')), 'health did not name the forgery');
    } finally {
        if (prevSecret === undefined) delete process.env.VANT_TOKEN_SECRET;
        else process.env.VANT_TOKEN_SECRET = prevSecret;
    }
});

check('R59-T8 a chained trail with no anchor fails closed', () => {
    reset();
    seed(3);
    fs.rmSync(headPath(), { force: true });
    const v = audit.verify();
    assert(v.anchorMissing === true, 'a deleted anchor was not reported: ' + JSON.stringify({ anchor: v.anchor, missing: v.anchorMissing }));
    assert(v.valid === false, 'a chained trail with no anchor verified valid');
    assert(/anchor is missing/.test(audit.healthCheck().issues.join(' ')), 'health did not name the missing anchor');
});

try { fs.rmSync(brainDir(), { recursive: true, force: true }); } catch (e) { /* reap */ }
try { fs.rmSync(journalPath(), { force: true }); } catch (e) { /* reap */ }

console.log('\n' + passed + ' passed, ' + failed + ' failed');
if (failed) { console.log('\nFailures:'); for (const f of failures) console.log('  - ' + f); }
process.exit(failed ? 1 : 0);
