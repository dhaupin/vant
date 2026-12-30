#!/usr/bin/env node
/**
 * Known-gap pin: audit-head migration and strict policy (T1195-VANT-7G5NQ).
 *
 * The residual: a legacy install without VANT_AUDIT_HEAD_SECRET MACs the audit
 * head and offsite anchor with VANT_TOKEN_SECRET (ADR 0007's one shared pair),
 * and adding the dedicated key later makes the old anchor fail closed until it
 * is re-anchored. This suite pins the explicit strict policy and the guided
 * `vant init --reanchor-audit-head` migration.
 *
 *   M1  strict policy refuses the shared fallback on writes, reads and offsite
 *       publication; malformed strict values fail closed; dedicated key passes
 *   M2  reanchorHead moves a token-MAC local anchor to the dedicated key,
 *       records one audit row, verifies clean, and is idempotent on rerun
 *   M3  a legacy-order (round-78) token MAC migrates and verifies under the
 *       current MAC order
 *   M4  refusals: missing/unusable dedicated key, equal keys, malformed strict,
 *       forged or mismatched anchor, missing anchor, unreadable or broken ledger
 *   M5  offsite sink records migrate to the dedicated key, verify, and a
 *       forged offsite record refuses the migration before the local write
 *   M6  CLI: `vant init --reanchor-audit-head [--json]` succeeds, reruns are
 *       idempotent, refuses with exit 1 and leaves files unchanged, and rejects
 *       unknown flags with exit 2; no key material is printed
 *
 * Run: node tests/known-gap-audit-head-migrate.test.js
 */

'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const INIT = path.join(ROOT, 'bin', 'init.js');
const scratchBrain = require('./scratch-brain').scratchBrain('kgauditm' + Date.now().toString(36));
process.env.VANT_BRAIN = scratchBrain;

const audit = require(path.join(ROOT, 'lib', 'audit'));
const anchor = require(path.join(ROOT, 'lib', 'audit-anchor'));
const encrypt = require(path.join(ROOT, 'lib', 'encrypt'));
const keys = require(path.join(ROOT, 'lib', 'keys'));

const TOKEN_A = 'token-secret-audit-migrate-test-0123456789';
const TOKEN_B = 'token-secret-audit-migrate-test-rotated-9876';
const AUDIT_A = 'audit-head-secret-migrate-test-0123456789ab';
const AUDIT_B = 'audit-head-secret-migrate-test-rotated-abcdef';

let passed = 0;
let failed = 0;
function pin(name, fn) {
    try {
        fn();
        passed++;
        console.log('  ✓ ' + name);
    } catch (e) {
        failed++;
        console.log('  ✗ ' + name + ': ' + String((e && e.message) || e).split('\n')[0]);
    }
}

function brainDir() { return path.join(ROOT, 'models', 'private', scratchBrain); }
function ledgerPath() { return path.join(brainDir(), '.audit.json'); }
function headPath() { return path.join(brainDir(), '.audit-head.json'); }

function setEnv(name, value) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
}

function reset(opts = {}) {
    try { fs.rmSync(brainDir(), { recursive: true, force: true }); } catch (e) { /* best effort */ }
    fs.mkdirSync(brainDir(), { recursive: true });
    setEnv('VANT_TOKEN_SECRET', opts.token);
    setEnv('VANT_AUDIT_HEAD_SECRET', opts.audit);
    setEnv('VANT_AUDIT_HEAD_REQUIRE_DEDICATED', opts.strict);
    setEnv('VANT_AUDIT_ANCHOR_DIR', opts.anchorDir);
    setEnv('VANT_AUDIT_ANCHOR_SINKS', undefined);
    setEnv('VANT_AUDIT_ANCHOR_MAX_BYTES', undefined);
}

function tmpDir(prefix) {
    return fs.mkdtempSync(path.join(os.tmpdir(), 'vant-kg-audit-migrate-' + prefix + '-'));
}
function cleanupDir(dir) {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch (e) { /* best effort */ }
}

function readHeadRaw() { return JSON.parse(fs.readFileSync(headPath(), 'utf8')); }
function writeHeadRaw(rec) { fs.writeFileSync(headPath(), JSON.stringify(rec, null, 2)); }

function payloadOf(rec) {
    return { version: rec.version, seq: rec.seq, hash: rec.hash, count: rec.count, at: rec.at };
}
function signHead(rec, secret, legacyOrder = false) {
    const body = JSON.stringify(payloadOf(rec));
    return legacyOrder ? encrypt.hmacSign(secret, body) : encrypt.hmacSign(body, secret);
}

function cleanChildEnv(extra = {}) {
    const env = Object.assign({}, process.env, { VANT_GATE_QUIET: '1' });
    for (const name of [
        'VANT_BRAIN', 'VANT_BRAIN_SOURCE', 'VANT_TOKEN_SECRET', 'VANT_STORAGE_KEY',
        'VANT_AUDIT_HEAD_SECRET', 'VANT_AUDIT_HEAD_REQUIRE_DEDICATED', 'VANT_STORAGE_ENCRYPT',
        'VANT_AUDIT_ANCHOR_DIR', 'VANT_AUDIT_ANCHOR_SINKS', 'VANT_AUDIT_ANCHOR_MAX_BYTES', 'VANT_LOG_LEVEL'
    ]) delete env[name];
    return Object.assign(env, extra);
}
function runNodeCwd(cwd, script, env) {
    return spawnSync(process.execPath, ['-e', script], {
        cwd,
        env,
        encoding: 'utf8',
        timeout: 30000,
        killSignal: 'SIGKILL'
    });
}
function runInit(cwd, argv, env) {
    return spawnSync(process.execPath, [INIT, ...argv], {
        cwd,
        env,
        encoding: 'utf8',
        timeout: 30000,
        killSignal: 'SIGKILL'
    });
}

const ORIGINAL = {
    token: process.env.VANT_TOKEN_SECRET,
    audit: process.env.VANT_AUDIT_HEAD_SECRET,
    strict: process.env.VANT_AUDIT_HEAD_REQUIRE_DEDICATED,
    anchorDir: process.env.VANT_AUDIT_ANCHOR_DIR,
    anchorSinks: process.env.VANT_AUDIT_ANCHOR_SINKS,
    anchorMax: process.env.VANT_AUDIT_ANCHOR_MAX_BYTES
};
const ANCHOR_DIR = tmpDir('offsite');
process.once('exit', () => {
    setEnv('VANT_TOKEN_SECRET', ORIGINAL.token);
    setEnv('VANT_AUDIT_HEAD_SECRET', ORIGINAL.audit);
    setEnv('VANT_AUDIT_HEAD_REQUIRE_DEDICATED', ORIGINAL.strict);
    setEnv('VANT_AUDIT_ANCHOR_DIR', ORIGINAL.anchorDir);
    setEnv('VANT_AUDIT_ANCHOR_SINKS', ORIGINAL.anchorSinks);
    setEnv('VANT_AUDIT_ANCHOR_MAX_BYTES', ORIGINAL.anchorMax);
    try { fs.rmSync(brainDir(), { recursive: true, force: true }); } catch (e) { /* best effort */ }
    cleanupDir(ANCHOR_DIR);
});

console.log('\n=== audit-head migration and strict policy (T1195-VANT-7G5NQ) ===\n');

pin('M1 strict policy refuses shared fallback; malformed values fail closed; dedicated passes', () => {
    const noDedicated = keys.resolveAuditHeadSecret({ VANT_TOKEN_SECRET: TOKEN_A, VANT_AUDIT_HEAD_REQUIRE_DEDICATED: '1' });
    assert.strictEqual(noDedicated.secret, null, 'strict policy returned the token fallback');
    assert.strictEqual(noDedicated.invalid, true, 'strict policy did not mark missing dedicated key invalid');
    assert.strictEqual(noDedicated.shared, false, 'strict refusal labelled as shared fallback');
    assert.strictEqual(noDedicated.strict, true, 'strict refusal did not say strict');
    assert.ok(/VANT_AUDIT_HEAD_REQUIRE_DEDICATED/.test(noDedicated.reason || ''), 'reason did not name the strict flag: ' + noDedicated.reason);
    assert.ok(/VANT_AUDIT_HEAD_SECRET/.test(noDedicated.reason || ''), 'reason did not name the dedicated key: ' + noDedicated.reason);
    assert.ok(!JSON.stringify(noDedicated).includes(TOKEN_A), 'strict refusal leaked the token secret');

    const dedicated = keys.resolveAuditHeadSecret({ VANT_TOKEN_SECRET: TOKEN_A, VANT_AUDIT_HEAD_SECRET: AUDIT_A, VANT_AUDIT_HEAD_REQUIRE_DEDICATED: 'true' });
    assert.strictEqual(dedicated.secret, AUDIT_A);
    assert.strictEqual(dedicated.source, 'audit-head');
    assert.strictEqual(dedicated.invalid, false);
    assert.strictEqual(dedicated.shared, false);
    assert.strictEqual(dedicated.strict, true);

    const relaxed = keys.resolveAuditHeadSecret({ VANT_TOKEN_SECRET: TOKEN_A, VANT_AUDIT_HEAD_REQUIRE_DEDICATED: '0' });
    assert.strictEqual(relaxed.secret, TOKEN_A);
    assert.strictEqual(relaxed.shared, true);
    assert.strictEqual(relaxed.invalid, false);

    for (const badValue of ['maybe', '', 'yes', 'on']) {
        const bad = keys.resolveAuditHeadSecret({ VANT_TOKEN_SECRET: TOKEN_A, VANT_AUDIT_HEAD_SECRET: AUDIT_A, VANT_AUDIT_HEAD_REQUIRE_DEDICATED: badValue });
        assert.strictEqual(bad.secret, null, 'malformed strict value ' + JSON.stringify(badValue) + ' returned a secret');
        assert.strictEqual(bad.invalid, true, 'malformed strict value ' + JSON.stringify(badValue) + ' was accepted');
        assert.ok(/must be 1, true, 0 or false/.test(bad.reason || ''), 'malformed strict reason: ' + bad.reason);
    }

    // Literal process.env read path.
    reset({ token: TOKEN_A, audit: undefined, strict: '1' });
    assert.strictEqual(keys.resolveAuditHeadSecret().invalid, true, 'literal env strict policy did not fail closed');

    // Write side: refuse BEFORE any ledger/head write.
    assert.throws(() => audit.log('kg.audit.strict.refused', { i: 1 }), (e) => e.code === 'ENCRYPT_KEY_INVALID',
        'strict policy did not refuse audit.log with ENCRYPT_KEY_INVALID');
    assert.strictEqual(fs.existsSync(ledgerPath()), false, 'ledger was written under strict policy without dedicated key');
    assert.strictEqual(fs.existsSync(headPath()), false, 'head was written under strict policy without dedicated key');

    // Read side: a legacy token anchor fails closed when strict is enabled later.
    reset({ token: TOKEN_A, audit: undefined });
    audit.log('kg.audit.strict.legacy', { i: 1 });
    assert.strictEqual(audit.readHead().verified, true, 'precondition: legacy anchor did not verify');
    process.env.VANT_AUDIT_HEAD_REQUIRE_DEDICATED = '1';
    const strictRead = audit.readHead();
    assert.strictEqual(strictRead.verified, false, 'strict read accepted the shared token anchor');
    assert.strictEqual(strictRead.keyInvalid, true, 'strict read did not mark the key invalid');
    assert.ok(/VANT_AUDIT_HEAD_REQUIRE_DEDICATED/.test(strictRead.keyError || ''), 'strict read error: ' + strictRead.keyError);
    const strictVerify = audit.verify();
    assert.strictEqual(strictVerify.valid, false, 'verify passed under strict policy without dedicated key');
    assert.strictEqual(strictVerify.anchorKeyInvalid, true, 'verify did not name the strict key fault');

    // Malformed strict value fails closed even with a dedicated key present.
    reset({ token: TOKEN_A, audit: AUDIT_A, strict: 'maybe' });
    assert.throws(() => audit.log('kg.audit.strict.malformed', { i: 1 }), (e) => e.code === 'ENCRYPT_KEY_INVALID',
        'malformed strict policy did not fail closed on write');
    assert.strictEqual(fs.existsSync(ledgerPath()), false, 'ledger was written under malformed strict policy');

    // Dedicated key + strict policy still works end to end.
    reset({ token: TOKEN_A, audit: AUDIT_A, strict: '1' });
    audit.log('kg.audit.strict.ok', { i: 1 });
    const okHead = audit.readHead();
    assert.strictEqual(okHead.verified, true, 'strict dedicated anchor did not verify: ' + JSON.stringify(okHead));
    assert.strictEqual(okHead.keySource, 'audit-head');
    assert.strictEqual(audit.verify().valid, true, 'strict dedicated trail did not verify');
});

pin('M2 reanchorHead migrates a legacy local anchor, records one row, and is idempotent', () => {
    reset({ token: TOKEN_A, audit: undefined });
    audit.log('kg.audit.migrate', { i: 1 });
    audit.log('kg.audit.migrate', { i: 2 });
    const beforeHead = audit.readHead();
    assert.strictEqual(beforeHead.sharedKey, true, 'precondition: anchor is not legacy shared');
    assert.strictEqual(audit.verify().valid, true, 'precondition: legacy trail does not verify');
    const rawBefore = readHeadRaw();

    process.env.VANT_AUDIT_HEAD_SECRET = AUDIT_A;
    const mismatched = audit.readHead();
    assert.strictEqual(mismatched.verified, false, 'adding the dedicated key should expose the old token MAC');
    assert.strictEqual(audit.verify().valid, false, 'verify should fail before migration');

    const result = audit.reanchorHead();
    assert.strictEqual(result.ok, true);
    assert.strictEqual(result.migrated, true, 'reanchor did not report a migration: ' + JSON.stringify(result));
    assert.strictEqual(result.alreadyMigrated, false);
    assert.strictEqual(result.seq, rawBefore.seq, 'reanchor seq changed: ' + result.seq);
    assert.strictEqual(result.hash, rawBefore.hash, 'reanchor hash changed');
    assert.strictEqual(result.count, rawBefore.count, 'reanchor count changed');
    assert.strictEqual(result.offsite.configured, false, 'offsite should be unconfigured');
    assert(result.auditRow && result.auditRow.action === 'audit:head-reanchored', 'no audit row recorded: ' + JSON.stringify(result.auditRow));
    assert.strictEqual(result.auditRow.seq, rawBefore.seq + 1, 'audit row seq: ' + result.auditRow.seq);

    const afterHead = audit.readHead();
    assert.strictEqual(afterHead.verified, true, 'migrated head did not verify: ' + JSON.stringify(afterHead));
    assert.strictEqual(afterHead.keySource, 'audit-head');
    assert.strictEqual(afterHead.sharedKey, false);
    assert.strictEqual(afterHead.seq, rawBefore.seq + 1, 'head seq did not follow the audit row');
    assert.strictEqual(audit.verify().valid, true, 'trail did not verify after migration');
    assert.strictEqual(audit.verify().anchorForged, false, 'migrated trail still reports forged anchor');

    const stored = JSON.parse(fs.readFileSync(ledgerPath(), 'utf8'));
    const row = stored.entries.find((e) => e.action === 'audit:head-reanchored');
    assert(row, 'audit:head-reanchored row missing from ledger');
    assert.strictEqual(row.data.from, 'token', 'row from: ' + row.data.from);
    assert.strictEqual(row.data.to, 'audit-head', 'row to: ' + row.data.to);
    assert.strictEqual(row.data.seq, rawBefore.seq);
    assert.strictEqual(row.data.offsiteRecords, 0);
    const storedText = JSON.stringify(stored);
    assert.ok(!storedText.includes(TOKEN_A) && !storedText.includes(AUDIT_A), 'ledger leaked key material');

    // Idempotent rerun: no new row, no head change.
    const entriesBefore = stored.entries.length;
    const rerun = audit.reanchorHead();
    assert.strictEqual(rerun.ok, true);
    assert.strictEqual(rerun.migrated, false, 'rerun reported another migration');
    assert.strictEqual(rerun.alreadyMigrated, true, 'rerun did not report already migrated');
    assert.strictEqual(rerun.auditRow, undefined, 'rerun appended another audit row');
    const storedAfter = JSON.parse(fs.readFileSync(ledgerPath(), 'utf8'));
    assert.strictEqual(storedAfter.entries.length, entriesBefore, 'rerun changed the ledger');
    assert.strictEqual(audit.readHead().seq, afterHead.seq, 'rerun changed the head');
    assert.strictEqual(audit.verify().valid, true, 'rerun broke verification');

    // Strict policy works after migration, and a strict rerun still changes nothing.
    process.env.VANT_AUDIT_HEAD_REQUIRE_DEDICATED = '1';
    const strictRerun = audit.reanchorHead();
    assert.strictEqual(strictRerun.alreadyMigrated, true, 'strict rerun did not report already migrated');
    assert.strictEqual(strictRerun.migrated, false, 'strict rerun migrated again');
    audit.log('kg.audit.migrate.after', { i: 3 });
    assert.strictEqual(audit.verify().valid, true, 'strict post-migration trail does not verify');
    assert.strictEqual(audit.readHead().verified, true);
});

pin('M3 a legacy-order token MAC migrates and verifies under the current MAC order', () => {
    reset({ token: TOKEN_A, audit: undefined });
    audit.log('kg.audit.oldorder', { i: 1 });
    audit.log('kg.audit.oldorder', { i: 2 });
    const rec = readHeadRaw();
    const legacyMac = signHead(rec, TOKEN_A, true);
    assert.notStrictEqual(legacyMac, signHead(rec, TOKEN_A, false), 'test fixture did not change the MAC order');
    writeHeadRaw(Object.assign({}, rec, { mac: legacyMac }));
    const oldHead = audit.readHead();
    assert.strictEqual(oldHead.verified, true, 'legacy-order anchor did not verify under the token fallback: ' + JSON.stringify(oldHead));
    assert.strictEqual(oldHead.legacyMac, true, 'legacy-order anchor did not report legacyMac');
    assert.strictEqual(audit.verify().valid, true, 'precondition: legacy-order trail does not verify');

    process.env.VANT_AUDIT_HEAD_SECRET = AUDIT_A;
    const result = audit.reanchorHead();
    assert.strictEqual(result.migrated, true, 'legacy-order anchor did not migrate');
    const stored = JSON.parse(fs.readFileSync(ledgerPath(), 'utf8'));
    const row = stored.entries.find((e) => e.action === 'audit:head-reanchored');
    assert(row && row.data.from === 'token-legacy-order', 'row did not name the legacy order: ' + JSON.stringify(row && row.data));
    const afterHead = audit.readHead();
    assert.strictEqual(afterHead.verified, true, 'migrated legacy-order head did not verify');
    assert.strictEqual(afterHead.legacyMac, undefined, 'migrated head still claims legacy MAC order');
    assert.strictEqual(audit.verify().valid, true, 'migrated legacy-order trail did not verify');
});

pin('M4 reanchorHead refuses bad keys, forged or mismatched anchors, and missing or broken ledgers', () => {
    function legacyTrail() {
        reset({ token: TOKEN_A, audit: undefined });
        audit.log('kg.audit.refuse', { i: 1 });
        audit.log('kg.audit.refuse', { i: 2 });
        return { raw: fs.readFileSync(headPath(), 'utf8'), ledger: fs.readFileSync(ledgerPath(), 'utf8') };
    }
    function assertUnchanged(snap, msg) {
        assert.strictEqual(fs.readFileSync(headPath(), 'utf8'), snap.raw, msg + ': anchor changed');
        assert.strictEqual(fs.readFileSync(ledgerPath(), 'utf8'), snap.ledger, msg + ': ledger changed');
    }

    // Missing dedicated key.
    let snap = legacyTrail();
    assert.throws(() => audit.reanchorHead(), (e) => e.code === 'ENCRYPT_KEY_INVALID', 'missing dedicated key was accepted');
    assertUnchanged(snap, 'missing dedicated key');

    // Dedicated key equals the token key.
    snap = legacyTrail();
    process.env.VANT_AUDIT_HEAD_SECRET = TOKEN_A;
    assert.throws(() => audit.reanchorHead(), (e) => e.code === 'ENCRYPT_KEY_INVALID' && /equals VANT_TOKEN_SECRET/.test(e.message),
        'equal dedicated/token keys were accepted');
    assertUnchanged(snap, 'equal keys');

    // Malformed strict policy.
    snap = legacyTrail();
    process.env.VANT_AUDIT_HEAD_SECRET = AUDIT_A;
    process.env.VANT_AUDIT_HEAD_REQUIRE_DEDICATED = 'maybe';
    assert.throws(() => audit.reanchorHead(), (e) => e.code === 'ENCRYPT_KEY_INVALID' && /VANT_AUDIT_HEAD_REQUIRE_DEDICATED/.test(e.message),
        'malformed strict policy was accepted');
    assertUnchanged(snap, 'malformed strict policy');

    // Forged MAC (edited anchor bytes).
    snap = legacyTrail();
    const forged = readHeadRaw();
    forged.mac = /^0+$/.test(forged.mac) ? '1'.repeat(forged.mac.length) : '0'.repeat(forged.mac.length);
    writeHeadRaw(forged);
    const forgedRaw = fs.readFileSync(headPath(), 'utf8');
    process.env.VANT_AUDIT_HEAD_SECRET = AUDIT_A;
    assert.throws(() => audit.reanchorHead(), (e) => e.code === 'E_AUDIT_LEDGER_CORRUPT',
        'forged legacy anchor was accepted');
    assert.strictEqual(fs.readFileSync(headPath(), 'utf8'), forgedRaw, 'forged anchor was rewritten');
    assert.strictEqual(fs.readFileSync(ledgerPath(), 'utf8'), snap.ledger, 'ledger changed on forged anchor refusal');

    // Valid legacy MAC but anchor seq does not match the ledger head.
    snap = legacyTrail();
    const mismatched = readHeadRaw();
    mismatched.seq = mismatched.seq + 1;
    mismatched.mac = signHead(mismatched, TOKEN_A);
    writeHeadRaw(mismatched);
    const mismatchRaw = fs.readFileSync(headPath(), 'utf8');
    process.env.VANT_AUDIT_HEAD_SECRET = AUDIT_A;
    assert.throws(() => audit.reanchorHead(), (e) => e.code === 'E_AUDIT_LEDGER_CORRUPT' && /does not match/.test(e.message),
        'mismatched anchor was accepted');
    assert.strictEqual(fs.readFileSync(headPath(), 'utf8'), mismatchRaw, 'mismatched anchor was rewritten');

    // Missing anchor.
    snap = legacyTrail();
    fs.rmSync(headPath());
    process.env.VANT_AUDIT_HEAD_SECRET = AUDIT_A;
    assert.throws(() => audit.reanchorHead(), (e) => e.code === 'E_AUDIT_LEDGER_CORRUPT' && /no audit head anchor/.test(e.message),
        'missing anchor was accepted');
    assert.strictEqual(fs.existsSync(headPath()), false, 'missing anchor was created on refusal');
    assert.strictEqual(fs.readFileSync(ledgerPath(), 'utf8'), snap.ledger, 'ledger changed on missing anchor refusal');

    // Unreadable ledger.
    snap = legacyTrail();
    fs.writeFileSync(ledgerPath(), '{not-json');
    process.env.VANT_AUDIT_HEAD_SECRET = AUDIT_A;
    assert.throws(() => audit.reanchorHead(), (e) => e.code === 'E_AUDIT_LEDGER_CORRUPT',
        'unreadable ledger was accepted');
    assert.strictEqual(fs.readFileSync(headPath(), 'utf8'), snap.raw, 'anchor changed on unreadable ledger refusal');

    // Ledger row tampered (digest mismatch) with the old anchor intact.
    snap = legacyTrail();
    const tampered = JSON.parse(snap.ledger);
    tampered.entries[0].data.i = 999;
    fs.writeFileSync(ledgerPath(), JSON.stringify(tampered, null, 2));
    const tamperedRaw = fs.readFileSync(ledgerPath(), 'utf8');
    process.env.VANT_AUDIT_HEAD_SECRET = AUDIT_A;
    assert.throws(() => audit.reanchorHead(), (e) => e.code === 'E_AUDIT_LEDGER_CORRUPT' && /does not verify/.test(e.message),
        'tampered ledger row was accepted');
    assert.strictEqual(fs.readFileSync(headPath(), 'utf8'), snap.raw, 'anchor changed on tampered ledger refusal');
    assert.strictEqual(fs.readFileSync(ledgerPath(), 'utf8'), tamperedRaw, 'tampered ledger was rewritten on refusal');

    // Legacy anchor with no usable token secret cannot prove its old MAC.
    snap = legacyTrail();
    process.env.VANT_TOKEN_SECRET = TOKEN_B; // different token, not the signer
    process.env.VANT_AUDIT_HEAD_SECRET = AUDIT_A;
    assert.throws(() => audit.reanchorHead(), (e) => e.code === 'E_AUDIT_LEDGER_CORRUPT',
        'wrong token secret verifying old anchor was accepted');
    assertUnchanged(snap, 'wrong token secret');
    process.env.VANT_TOKEN_SECRET = undefined;
    assert.throws(() => audit.reanchorHead(), (e) => e.code === 'ENCRYPT_KEY_INVALID',
        'missing token secret for legacy anchor was accepted');
    assertUnchanged(snap, 'missing token secret');
});

pin('M5 offsite anchor records migrate to the dedicated key; forged offsite refuses before local write', () => {
    function resetOffsite() {
        cleanupDir(ANCHOR_DIR);
        fs.mkdirSync(ANCHOR_DIR, { recursive: true });
        reset({ token: TOKEN_A, audit: undefined, anchorDir: ANCHOR_DIR });
        audit.log('kg.audit.offsite.migrate', { i: 1 });
        audit.log('kg.audit.offsite.migrate', { i: 2 });
    }
    function offsiteLines() {
        return fs.readFileSync(path.join(ANCHOR_DIR, 'audit-anchor.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    }

    resetOffsite();
    assert.strictEqual(anchor.latest().verified, true, 'precondition: legacy offsite anchor did not verify');
    assert.strictEqual(anchor.latest().keySource, 'token');
    assert.strictEqual(anchor.latest().sharedKey, true);
    const beforeCount = offsiteLines().length;
    assert.strictEqual(beforeCount, 2, 'expected two offsite records, got ' + beforeCount);

    process.env.VANT_AUDIT_HEAD_SECRET = AUDIT_A;
    assert.strictEqual(anchor.latest().verified, false, 'dedicated key should expose legacy offsite MAC');
    const result = audit.reanchorHead();
    assert.strictEqual(result.migrated, true, 'local anchor was not migrated');
    assert.strictEqual(result.offsite.configured, true);
    assert.strictEqual(result.offsite.migrated, 2, 'expected two offsite records rewritten: ' + JSON.stringify(result.offsite));

    const lines = offsiteLines();
    assert.strictEqual(lines.length, 3, 'audit row publish should append one offsite record; got ' + lines.length);
    for (const rec of lines) {
        const body = JSON.stringify(payloadOf(rec));
        assert.strictEqual(encrypt.hmacVerify(body, AUDIT_A, rec.mac), true, 'offsite record not MACed by dedicated key');
        assert.strictEqual(encrypt.hmacVerify(body, TOKEN_A, rec.mac), false, 'offsite record still verifies with the token');
    }
    const latest = anchor.latest();
    assert.strictEqual(latest.verified, true, 'migrated offsite anchor did not verify: ' + JSON.stringify(latest));
    assert.strictEqual(latest.keySource, 'audit-head');
    assert.strictEqual(latest.sharedKey, false);
    const verified = audit.verify();
    assert.strictEqual(verified.valid, true, 'trail with migrated offsite anchor did not verify: ' + JSON.stringify(verified));
    assert.strictEqual(verified.offsiteForged, false, 'migrated offsite anchor still reported forged');

    // Idempotent rerun leaves both local and offsite untouched.
    const ledgerBefore = fs.readFileSync(ledgerPath(), 'utf8');
    const offsiteBefore = fs.readFileSync(path.join(ANCHOR_DIR, 'audit-anchor.jsonl'), 'utf8');
    const rerun = audit.reanchorHead();
    assert.strictEqual(rerun.migrated, false, 'rerun reported local migration');
    assert.strictEqual(rerun.alreadyMigrated, true);
    assert.strictEqual(rerun.offsite.migrated, 0, 'rerun reported offsite migration');
    assert.strictEqual(fs.readFileSync(ledgerPath(), 'utf8'), ledgerBefore, 'rerun changed the ledger');
    assert.strictEqual(fs.readFileSync(path.join(ANCHOR_DIR, 'audit-anchor.jsonl'), 'utf8'), offsiteBefore, 'rerun changed offsite file');

    // A forged offsite record refuses the migration before any local write.
    resetOffsite();
    const file = path.join(ANCHOR_DIR, 'audit-anchor.jsonl');
    const rawLines = fs.readFileSync(file, 'utf8').trim().split('\n');
    const last = JSON.parse(rawLines[rawLines.length - 1]);
    last.mac = /^0+$/.test(last.mac) ? '1'.repeat(last.mac.length) : '0'.repeat(last.mac.length);
    rawLines[rawLines.length - 1] = JSON.stringify(last);
    fs.writeFileSync(file, rawLines.join('\n') + '\n');
    const offsiteRaw = fs.readFileSync(file, 'utf8');
    const localRaw = fs.readFileSync(headPath(), 'utf8');
    const ledgerRaw = fs.readFileSync(ledgerPath(), 'utf8');
    process.env.VANT_AUDIT_HEAD_SECRET = AUDIT_A;
    assert.throws(() => audit.reanchorHead(), (e) => e.code === 'E_AUDIT_LEDGER_CORRUPT',
        'forged offsite record was accepted');
    assert.strictEqual(fs.readFileSync(file, 'utf8'), offsiteRaw, 'offsite file changed on refusal');
    assert.strictEqual(fs.readFileSync(headPath(), 'utf8'), localRaw, 'local anchor changed before offsite refusal');
    assert.strictEqual(fs.readFileSync(ledgerPath(), 'utf8'), ledgerRaw, 'ledger changed before offsite refusal');

    // Legacy offsite record without a usable token secret refuses with the key code.
    resetOffsite();
    const localKeyRefusalRaw = fs.readFileSync(headPath(), 'utf8');
    process.env.VANT_TOKEN_SECRET = TOKEN_B; // wrong token
    process.env.VANT_AUDIT_HEAD_SECRET = AUDIT_A;
    assert.throws(() => audit.reanchorHead(), (e) => e.code === 'E_AUDIT_LEDGER_CORRUPT',
        'wrong token verifying legacy offsite record was accepted');
    process.env.VANT_TOKEN_SECRET = undefined;
    assert.throws(() => audit.reanchorHead(), (e) => e.code === 'ENCRYPT_KEY_INVALID',
        'missing token verifying legacy offsite record was accepted');
    assert.strictEqual(fs.readFileSync(headPath(), 'utf8'), localKeyRefusalRaw, 'local anchor changed on offsite key refusal');
});

pin('M6 CLI init --reanchor-audit-head migrates, reruns idempotently, refuses cleanly, and prints no secrets', () => {
    const dir = tmpDir('cli');
    try {
        const envLegacy = cleanChildEnv({ VANT_BRAIN: 'clibrain', VANT_TOKEN_SECRET: TOKEN_A });
        const seedScript = "const audit=require(" + JSON.stringify(path.join(ROOT, 'lib', 'audit')) + ");"
            + "audit.log('kg.cli.legacy',{i:1});audit.log('kg.cli.legacy',{i:2});";
        const seed = runNodeCwd(dir, seedScript, envLegacy);
        assert.strictEqual(seed.status, 0, 'seed child failed: ' + String(seed.stderr || seed.stdout));
        const brain = path.join(dir, 'models', 'private', 'clibrain');
        assert.strictEqual(fs.existsSync(path.join(brain, '.audit-head.json')), true, 'seed did not create the audit head');

        fs.writeFileSync(path.join(dir, '.env'),
            'VANT_TOKEN_SECRET=' + TOKEN_A + '\nVANT_AUDIT_HEAD_SECRET=' + AUDIT_A + '\n', { mode: 0o600 });
        const cliEnv = cleanChildEnv({ VANT_BRAIN: 'clibrain' });
        const first = runInit(dir, ['--reanchor-audit-head', '--json'], cliEnv);
        assert.strictEqual(first.status, 0, 'reanchor CLI exited ' + first.status + ': ' + String(first.stderr || first.stdout));
        let out;
        try { out = JSON.parse(first.stdout); } catch (e) { throw new Error('CLI --json did not print pure JSON: ' + first.stdout); }
        assert.strictEqual(out.ok, true, 'CLI result not ok: ' + first.stdout);
        assert.strictEqual(out.migrated, true, 'CLI did not migrate: ' + first.stdout);
        assert.strictEqual(out.seq, 2, 'CLI seq: ' + out.seq);
        assert(out.auditRow && out.auditRow.action === 'audit:head-reanchored', 'CLI did not record the audit row');
        for (const text of [first.stdout, first.stderr]) {
            assert.ok(!String(text).includes(TOKEN_A) && !String(text).includes(AUDIT_A), 'CLI output leaked key material');
        }

        // Rerun is idempotent and exits 0 (`--yes` is accepted and ignored).
        const again = runInit(dir, ['--reanchor-audit-head', '--yes', '--json'], cliEnv);
        assert.strictEqual(again.status, 0, 'idempotent CLI rerun exited ' + again.status + ': ' + String(again.stderr || again.stdout));
        const outAgain = JSON.parse(again.stdout);
        assert.strictEqual(outAgain.migrated, false, 'CLI rerun migrated again: ' + again.stdout);
        assert.strictEqual(outAgain.alreadyMigrated, true, 'CLI rerun did not report already migrated');
        const human = runInit(dir, ['--reanchor-audit-head'], cliEnv);
        assert.strictEqual(human.status, 0, 'human CLI rerun exited ' + human.status + ': ' + String(human.stderr || human.stdout));
        assert.ok(/already uses the dedicated/.test(human.stdout || ''), 'human output did not say nothing changed: ' + human.stdout);
        for (const text of [again.stdout, again.stderr, human.stdout, human.stderr]) {
            assert.ok(!String(text).includes(TOKEN_A) && !String(text).includes(AUDIT_A), 'CLI rerun output leaked key material');
        }

        // The migrated trail verifies when loaded from .env.
        const verifyScript = "require(" + JSON.stringify(path.join(ROOT, 'lib', 'primitives')) + ").loadEnvFile({ warn: ()=>{} });"
            + "const audit=require(" + JSON.stringify(path.join(ROOT, 'lib', 'audit')) + ");"
            + "const v=audit.verify();const h=audit.readHead();"
            + "console.log(JSON.stringify({valid:v.valid,verified:h.verified,keySource:h.keySource,seq:h.seq}));";
        const verified = runNodeCwd(dir, verifyScript, cliEnv);
        assert.strictEqual(verified.status, 0, 'verify child failed: ' + String(verified.stderr || verified.stdout));
        const verdict = JSON.parse(verified.stdout.trim().split('\n').pop());
        assert.strictEqual(verdict.valid, true, 'CLI-migrated trail did not verify: ' + JSON.stringify(verdict));
        assert.strictEqual(verdict.verified, true, 'CLI-migrated head did not verify: ' + JSON.stringify(verdict));
        assert.strictEqual(verdict.keySource, 'audit-head');
        assert.strictEqual(verdict.seq, 3, 'CLI-migrated head seq: ' + verdict.seq);

        // Unknown flag is a usage refusal (exit 2).
        const unknown = runInit(dir, ['--reanchor-audit-head', '--bogus'], cliEnv);
        assert.strictEqual(unknown.status, 2, 'unknown flag exit: ' + unknown.status);
        assert.ok(/Unknown option: --bogus/.test(unknown.stderr || ''), 'unknown flag did not name the flag: ' + unknown.stderr);
        assert.ok(/Usage: vant init/.test(unknown.stderr || '') && /--help/.test(unknown.stderr || ''),
            'unknown flag did not print usage/next step: ' + unknown.stderr);

        // Refusal in a project with no anchor: exit 1, stderr names the refusal, no files created.
        const empty = tmpDir('empty');
        try {
            const refused = runInit(empty, ['--reanchor-audit-head'], cleanChildEnv({}));
            assert.strictEqual(refused.status, 1, 'refusal exit: ' + refused.status + ' out=' + refused.stdout + ' err=' + refused.stderr);
            assert.ok(/re-anchor|anchor/.test(refused.stderr || ''), 'refusal did not name the anchor: ' + refused.stderr);
            assert.strictEqual(refused.stdout, '', 'refusal wrote to stdout: ' + refused.stdout);
            assert.strictEqual(fs.existsSync(path.join(empty, 'config.ini')), false, 'refusal wrote config.ini');
            assert.strictEqual(fs.existsSync(path.join(empty, 'models')), false, 'refusal created models/');
        } finally { cleanupDir(empty); }
    } finally { cleanupDir(dir); }
});

console.log('\n' + passed + ' passed, ' + failed + ' failed\n');
process.exit(failed ? 1 : 0);
