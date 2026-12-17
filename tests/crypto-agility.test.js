#!/usr/bin/env node
/**
 * The AEAD rides the record (vant#595)
 *
 * THE MEASUREMENT, on the pre-fix tree:
 *   - `const algorithm = 'aes-256-gcm'` was written inline at BOTH ends of
 *     `lib/encrypt.js` (encrypt and decrypt) and no record named it;
 *   - the KDF learned to ride the record in vant#598 (field 0 is
 *     `vant-kdf-v2$scrypt$N$r$p$<salthex>`), so a record could name its cost
 *     but not its cipher;
 *   - therefore a record from a build that used another AEAD was undecidable
 *     from the data. The reader assumed aes-256-gcm and any mismatch surfaced
 *     as "wrong key or corrupted data", which is the same answer a wrong key
 *     gives. Two different faults, one message.
 *
 * THE FIX this suite grades:
 *   - a new record appends the cipher id after the salt, then the field-0
 *     authentication marker: `vant-kdf-v2$scrypt$N$r$p$<salthex>$aes-256-gcm$aad-v1`.
 *     The marker belongs to the field-0 binding pass (the tag covers field 0);
 *     the fixtures below rewrite the CIPHER and keep the marker, and A4 drops
 *     both to reproduce a pre-#595 six-field record;
 *   - a SIX-field header (every record written before this pass) still reads,
 *     as the only cipher this module ever wrote;
 *   - the record shape stays four `:` fields, so a reader that splits on `:`
 *     needs no change beyond field 0;
 *   - an id this build cannot open is REFUSED with `E_DECRYPT_ALGORITHM` and
 *     the supported list. It is never guessed at, and never downgraded.
 *
 * DISCRIMINATION, stated honestly. The tagged-write pins (A1, A9) fail on the
 * pre-fix tree because the header has six fields there - a shape guard. The
 * behavioural pins are A4/A5/A10: on the pre-fix tree an unknown cipher cannot
 * even be expressed, so those three are pinned against a hand-built field 0,
 * and they are the ones that matter for the law (refuse, do not assume).
 *
 * Run: node tests/crypto-agility.test.js
 */

'use strict';

const path = require('path');
const crypto = require('crypto');
const assert = require('assert');

const ROOT = path.resolve(__dirname, '..');
const Encrypt = require(path.join(ROOT, 'lib', 'encrypt'));

const results = { passed: 0, failed: 0 };
function pin(name, fn) {
    try {
        fn();
        results.passed++;
        console.log('  \u2713 ' + name);
    } catch (e) {
        results.failed++;
        console.log('  \u2717 ' + name + ': ' + e.message);
    }
}

const KEY = 'cipher-agility-test-key';
const PLAIN = 'the record names the algorithm that opened it';

/** Encrypt, then rewrite field 0 through `fn`. Leaves the other 3 fields. */
function rewriteHeader(record, fn) {
    const parts = record.split(':');
    assert.strictEqual(parts.length, 4, 'record is not four fields');
    parts[0] = fn(parts[0]);
    return parts.join(':');
}

/** The error a call throws, with `code` read out of the typed refusal. */
function refusal(fn) {
    try {
        fn();
    } catch (e) {
        return e;
    }
    throw new Error('expected a refusal, the call returned');
}

console.log('\nCRYPTO AGILITY (vant#595)\n');

// ---------------------------------------------------------------- write side
pin('A1 a new record names its cipher in field 0', () => {
    const rec = Encrypt.encrypt(PLAIN, KEY);
    const field0 = rec.split(':')[0];
    assert.ok(field0.startsWith('vant-kdf-v2$'), 'field 0 lost the v2 KDF header: ' + field0);
    const head = field0.split('$');
    assert.strictEqual(head.length, 8, 'header is not 8 fields (v2 + cipher + aad marker): ' + field0);
    assert.strictEqual(head[6], 'aes-256-gcm', 'the header does not name the default cipher');
    assert.strictEqual(head[7], 'aad-v1', 'the header lost the field-0 authentication marker');
    assert.strictEqual(Encrypt.decrypt(rec, KEY), PLAIN, 'a named record did not round-trip');
});

pin('A2 the record shape is still four colon fields', () => {
    assert.strictEqual(Encrypt.encrypt(PLAIN, KEY).split(':').length, 4);
});

pin('A3 the cipher list is published and frozen', () => {
    const list = Encrypt.ciphers();
    assert.ok(Array.isArray(list), 'ciphers() is not an array');
    assert.deepStrictEqual(list, ['aes-256-gcm']);
    list.push('rot13');
    assert.deepStrictEqual(Encrypt.ciphers(), ['aes-256-gcm'], 'the published list is mutable');
    assert.ok(Object.isFrozen(Encrypt.CIPHERS), 'CIPHERS is not frozen');
});

// ------------------------------------------------------- backward read paths
pin('A4 a six-field record (no cipher) still opens', () => {
    // A GENUINE pre-#595 record: six fields, no cipher, and (before the
    // field-0 binding pass) no marker, so it was written with no AAD. It is
    // hand-built, not a marked record with its marker removed - removing the
    // marker from a marked record is a TAMPER (tests/encrypt-field0-aad A3).
    const salt = crypto.randomBytes(16);
    const iv = crypto.randomBytes(12);
    const derived = crypto.scryptSync(KEY, salt, 32, {
        N: 16384, r: 8, p: 1, maxmem: 64 * 1024 * 1024
    });
    const c = crypto.createCipheriv('aes-256-gcm', derived, iv);
    let ct = c.update(PLAIN, 'utf8', 'hex');
    ct += c.final('hex');
    const header = ['vant-kdf-v2', 'scrypt', 16384, 8, 1, salt.toString('hex')].join('$');
    const untagged = header + ':' + iv.toString('hex') + ':' + c.getAuthTag().toString('hex') + ':' + ct;
    assert.strictEqual(untagged.split(':')[0].split('$').length, 6, 'the fixture is not six fields');
    assert.strictEqual(Encrypt.decrypt(untagged, KEY), PLAIN, 'a pre-#595 record stopped opening');
});

pin('A5 a legacy bare-salt record still opens', () => {
    const legacy = Encrypt.encrypt(PLAIN, KEY, { envelope: 'legacy' });
    const field0 = legacy.split(':')[0];
    assert.ok(/^[0-9a-f]{32}$/.test(field0), 'the legacy wire record changed shape: ' + field0);
    assert.strictEqual(Encrypt.decrypt(legacy, KEY), PLAIN, 'the legacy read path broke');
});

// ------------------------------------------------------------- refusal side
pin('A6 an unknown cipher refuses with E_DECRYPT_ALGORITHM', () => {
    const rec = Encrypt.encrypt(PLAIN, KEY);
    const bad = rewriteHeader(rec, (h) => h.replace(/\$aes-256-gcm\$aad-v1$/, '$aes-128-gcm$aad-v1'));
    const e = refusal(() => Encrypt.decrypt(bad, KEY));
    assert.strictEqual(e.code, 'E_DECRYPT_ALGORITHM', 'unknown cipher answered ' + e.code + ': ' + e.message);
    assert.ok(/aes-256-gcm/.test(e.message), 'the refusal does not name what this build opens: ' + e.message);
});

pin('A7 the cipher id is matched exactly, not case-folded', () => {
    const rec = Encrypt.encrypt(PLAIN, KEY);
    const bad = rewriteHeader(rec, (h) => h.replace(/\$aes-256-gcm\$aad-v1$/, '$AES-256-GCM$aad-v1'));
    const e = refusal(() => Encrypt.decrypt(bad, KEY));
    assert.strictEqual(e.code, 'E_DECRYPT_ALGORITHM', 'a case variant was accepted as the default');
});

pin('A8 an empty trailing field is a format refusal, not a default', () => {
    const rec = Encrypt.encrypt(PLAIN, KEY);
    const bad = rewriteHeader(rec, (h) => h + '$');
    assert.strictEqual(bad.split(':')[0].split('$').length, 9, 'the fixture is not a 9-field header');
    const e = refusal(() => Encrypt.decrypt(bad, KEY));
    // Field count is checked BEFORE the cipher id, so this answers the format
    // refusal. The law the pin enforces is "a missing name never falls back
    // to the default", whichever of the two typed codes answers.
    assert.strictEqual(e.code, 'E_DECRYPT_FORMAT', 'an empty trailing field answered ' + e.code);
});

pin('A9 a broken KDF header is still the FORMAT refusal', () => {
    const rec = Encrypt.encrypt(PLAIN, KEY);
    const bad = rewriteHeader(rec, (h) => h.replace('$scrypt$', '$bcrypt$'));
    const e = refusal(() => Encrypt.decrypt(bad, KEY));
    assert.strictEqual(e.code, 'E_DECRYPT_FORMAT', 'a bad KDF answered ' + e.code + ', not E_DECRYPT_FORMAT');
});

pin('A10 the record is not a downgrade oracle: a wrong key still fails closed', () => {
    const rec = Encrypt.encrypt(PLAIN, KEY);
    const e = refusal(() => Encrypt.decrypt(rec, KEY + '-wrong'));
    assert.strictEqual(e.code, 'E_DECRYPT_FAILED', 'a wrong key answered ' + e.code);
});

pin('A11 tampering with the cipher field does not open with the default', () => {
    const rec = Encrypt.encrypt(PLAIN, KEY);
    const bad = rewriteHeader(rec, (h) => h.replace(/\$aes-256-gcm\$aad-v1$/, '$none$aad-v1'));
    const e = refusal(() => Encrypt.decrypt(bad, KEY));
    assert.strictEqual(e.code, 'E_DECRYPT_ALGORITHM', 'a tampered cipher opened or answered ' + e.code);
    assert.notStrictEqual(e.code, 'E_DECRYPT_FAILED', 'a tampered cipher was reported as a wrong key');
});

console.log('\n  ' + results.passed + ' passed, ' + results.failed + ' failed\n');
if (results.failed > 0) process.exit(1);
