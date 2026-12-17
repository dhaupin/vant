#!/usr/bin/env node
// Hermetic: this suite owns its brain; the operator's active brain is never touched.
require('./scratch-brain').scratchBrain('rb-field0-aad-' + Date.now().toString(36));

/**
 * Field 0 of a v2 ciphertext record is AUTHENTICATED (field-0 binding).
 *
 * THE DEFECT, measured on the pre-fix tree:
 *   a record is `<field0>:iv:tag:ct`. The tag covered the plaintext only, so a
 *   holder of a ciphertext could rewrite the `nonce-ctr-<n>` sequence in field
 *   0 and decryption still succeeded. `openLane()` reads that number and lets
 *   it move the durable high-water mark, so ONE edited field denies every
 *   later genuine row on that lane; the field could also be stripped, leaving
 *   the record with no order at all.
 *
 * THE FIX these pins hold:
 *   - an at-rest record names the trailing marker `aad-v1` in field 0, and the
 *     tag is computed over `vant-field0-v1 NUL <field 0 as written>`;
 *   - a record with NO marker (written before this pass) reads with no AAD,
 *     unchanged and forever;
 *   - an UNKNOWN marker (`aad-v2`), or an unknown `vant-kdf-v<N>` header, is a
 *     typed E_DECRYPT_FORMAT refusal - never a silent fall back to no AAD.
 *
 * Pin shape, stated honestly:
 *   A1 A2 A3 A4 are BEHAVIOURAL: each fails on the pre-fix tree (A1 and A3
 *   because the marker does not exist there, A2 because the rewritten
 *   sequence still decrypts, A4 because the unknown version fell through to
 *   the bare-salt path and answered E_DECRYPT_FAILED). A5 A6 A7 A8 are
 *   CONTROLS that hold in both trees: a genuine record opens, an unstamped v2
 *   record opens, the relay wire envelope keeps its frozen shape, and a
 *   counter record still opens on its ordered lane.
 *
 * Run: node tests/encrypt-field0-aad.test.js
 */

'use strict';

const path = require('path');
const crypto = require('crypto');

const ROOT = path.resolve(__dirname, '..');
require(path.join(ROOT, 'lib', 'sandbox')).defaultSandbox.setCapabilities({
    canRead: true, canWrite: true, canNetwork: true, canTrade: true, canSpawn: true
});
const Encrypt = require(path.join(ROOT, 'lib', 'encrypt'));

const results = { passed: 0, failed: 0 };
const failures = [];

async function test(name, fn) {
    try {
        await fn();
        results.passed++;
        console.log('  \u2713 ' + name);
    } catch (e) {
        results.failed++;
        failures.push(name);
        console.log('  \u2717 ' + name + ': ' + (e && e.message));
    }
}

function assert(cond, msg) {
    if (!cond) throw new Error(msg || 'assertion failed');
}
assert.strictEqual = (actual, expected, msg) => {
    assert(actual === expected, (msg || 'not equal') + ' (got ' + JSON.stringify(actual) + ', expected ' + JSON.stringify(expected) + ')');
};

function codeOf(e) {
    return e && (e.code || (e.details && e.details.code));
}

const KEY = 'b'.repeat(64);
const SALT_A = '00112233445566778899aabbccddeeff';
const SALT_B = 'ffeeddccbbaa99887766554433221100';

function field0Of(record) {
    return String(record).split(':')[0];
}

/** A v2 record with NO aad marker, written the way the pre-pass code wrote it. */
function unstampedRecord(msg, passphrase) {
    const salt = crypto.randomBytes(16);
    const iv = crypto.randomBytes(12);
    const key = crypto.scryptSync(passphrase, salt, 32, {
        N: 16384, r: 8, p: 1, maxmem: 64 * 1024 * 1024
    });
    const c = crypto.createCipheriv('aes-256-gcm', key, iv);
    let ct = c.update(msg, 'utf8', 'hex');
    ct += c.final('hex');
    const header = ['vant-kdf-v2', 'scrypt', 16384, 8, 1, salt.toString('hex'), 'aes-256-gcm'].join('$');
    return header + ':' + iv.toString('hex') + ':' + c.getAuthTag().toString('hex') + ':' + ct;
}

(async () => {
    console.log('\n=== encrypt field-0 authentication ===\n');

    await test('A1 [behavioural] a new at-rest record names aad-v1 and opens', async () => {
        const rec = Encrypt.encrypt('field0 binds', KEY);
        assert(/\$aad-v1$/.test(field0Of(rec)), 'field 0 lost the aad marker: ' + field0Of(rec));
        assert.strictEqual(Encrypt.decrypt(rec, KEY), 'field0 binds');
    });

    await test('A2 [behavioural] a rewritten nonce sequence fails the tag (no high-water DoS)', async () => {
        const rec = await Encrypt.sealLane('traveler', 'payload', KEY, { salt: SALT_A });
        assert(/\$nonce-ctr-1$/.test(field0Of(rec)), 'expected sequence 1, got: ' + field0Of(rec));
        const parts = rec.split(':');
        const tampered = parts[0].replace('$nonce-ctr-1', '$nonce-ctr-9007199254740991')
            + ':' + parts.slice(1).join(':');
        let err = null;
        try { Encrypt.decrypt(tampered, KEY); } catch (e) { err = e; }
        assert(err, 'a rewritten sequence still decrypted - field 0 is not authenticated');
        let laneErr = null;
        try { await Encrypt.openLane('traveler', tampered, KEY); } catch (e) { laneErr = e; }
        assert(laneErr, 'openLane accepted the tampered record');
        // The genuine record still opens: the tamper did not move the mark.
        const genuine = await Encrypt.openLane('traveler', rec, KEY);
        assert.strictEqual(genuine.plaintext, 'payload');
        assert.strictEqual(genuine.seq, 1);
    });

    await test('A3 [behavioural] removing the aad marker is a failed tag, not a downgrade', async () => {
        const rec = Encrypt.encrypt('strip me', KEY);
        const parts = rec.split(':');
        assert(/\$aad-v1/.test(parts[0]), 'no marker to strip: ' + parts[0]);
        const stripped = parts[0].replace('$aad-v1', '') + ':' + parts.slice(1).join(':');
        let err = null;
        try { Encrypt.decrypt(stripped, KEY); } catch (e) { err = e; }
        assert(err, 'stripping the marker downgraded the record to no-AAD and it opened');
    });

    await test('A4 [behavioural] an unknown marker or record version is a typed refusal', async () => {
        const rec = Encrypt.encrypt('future', KEY);
        const parts = rec.split(':');
        const futureMark = parts[0].replace('$aad-v1', '$aad-v2') + ':' + parts.slice(1).join(':');
        let markErr = null;
        try { Encrypt.decrypt(futureMark, KEY); } catch (e) { markErr = e; }
        assert(markErr && codeOf(markErr) === 'E_DECRYPT_FORMAT',
            'aad-v2 was not a typed format refusal (got ' + codeOf(markErr) + ')');

        const futureVersion = parts[0].replace('vant-kdf-v2', 'vant-kdf-v9') + ':' + parts.slice(1).join(':');
        let versionErr = null;
        try { Encrypt.decrypt(futureVersion, KEY); } catch (e) { versionErr = e; }
        assert(versionErr && codeOf(versionErr) === 'E_DECRYPT_FORMAT',
            'vant-kdf-v9 was not a typed format refusal (got ' + codeOf(versionErr) + ')');
    });

    await test('A5 control: a GENUINE new record opens unchanged', async () => {
        const rec = Encrypt.encrypt('genuine', KEY);
        assert.strictEqual(Encrypt.decrypt(rec, KEY), 'genuine');
    });

    await test('A6 control: an UNSTAMPED v2 record still opens (no migration needed)', async () => {
        const rec = unstampedRecord('written before the marker', KEY);
        assert.strictEqual(Encrypt.decrypt(rec, KEY), 'written before the marker');
    });

    await test('A7 control: the relay wire envelope keeps its frozen shape and opens', async () => {
        const wire = Encrypt.encrypt('relay body', KEY, { envelope: 'legacy' });
        assert(/^[0-9a-f]{32}:/.test(wire), 'the wire envelope no longer starts with a bare salt: ' + wire.slice(0, 40));
        assert.strictEqual(wire.split(':').length, 4, 'the wire envelope is not four fields');
        assert.strictEqual(Encrypt.decrypt(wire, KEY), 'relay body');
    });

    await test('A8 control: a counter record still opens on its ordered lane', async () => {
        const rec = await Encrypt.sealLane('audit', 'row', KEY, { salt: SALT_B });
        const out = await Encrypt.openLane('audit', rec, KEY);
        assert.strictEqual(out.plaintext, 'row');
        assert.strictEqual(out.seq, 1);
    });

    console.log('\n  ' + results.passed + ' passed, ' + results.failed + ' failed');
    if (failures.length) console.log('  failed: ' + failures.join(' | '));
    console.log('');
    process.exit(results.failed ? 1 : 0);
})().catch((e) => {
    console.error('FATAL:', e && e.stack ? e.stack : e);
    process.exit(1);
});
