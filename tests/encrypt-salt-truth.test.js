#!/usr/bin/env node
/**
 * Encryption salt truth (T1085 correctness pass).
 *
 * Encrypt.encrypt used to pass a hex-string opts.salt straight into
 * scrypt/pbkdf2 as UTF-8 text while the record header recorded the same
 * characters as hex. The record could be written and then never opened.
 * Bad lengths and non-string/Buffer types were also accepted and failed on
 * decrypt. The write path now normalizes one salt Buffer (hex string decoded
 * to bytes or a Buffer copy), validates 8..64 bytes, and refuses bad shapes
 * with ENCRYPT_KEY_INVALID before any ciphertext is produced.
 *
 * Pins:
 *   S1 hex-string salt round-trips
 *   S2 Buffer and hex-string salts produce the same salt field and open
 *   S3 legacy relay envelope with a hex-string salt round-trips
 *   S4 default unpinned salt still round-trips
 *   S5 8-byte and 64-byte boundary salts round-trip (Buffer and hex string)
 *   S6 bad lengths refuse typed
 *   S7 malformed strings and wrong types refuse typed
 *   S8 nonceUsage and encrypt treat Buffer and hex strings as one pinned key
 */

'use strict';

const assert = require('assert');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const Encrypt = require(path.join(ROOT, 'lib', 'encrypt'));

let passed = 0;
let failed = 0;

function test(name, fn) {
    try {
        fn();
        passed++;
        console.log('  \u2713 ' + name);
    } catch (e) {
        failed++;
        console.log('  \u2717 ' + name + ': ' + (e && e.message ? e.message : e));
    }
}

function codeOf(e) {
    return e && (e.code || (e.details && e.details.code));
}

function refuses(fn, label) {
    let err = null;
    try { fn(); } catch (e) { err = e; }
    assert.ok(err, label + ': expected a refusal, got success');
    assert.strictEqual(codeOf(err), 'ENCRYPT_KEY_INVALID', label + ': wrong code ' + codeOf(err) + ' (' + err.message + ')');
}

const KEY = 'salt-truth-key-0123456789abcdef';
const SALT_HEX = '00112233445566778899aabbccddeeff';
const SALT_BUF = Buffer.from(SALT_HEX, 'hex');

test('S1 hex-string salt round-trips through encrypt/decrypt', () => {
    const rec = Encrypt.encrypt('hex-salt-message', KEY, { salt: SALT_HEX });
    assert.strictEqual(Encrypt.decrypt(rec, KEY), 'hex-salt-message', 'record did not decrypt');
});

test('S2 Buffer and hex-string salts produce the same salt field and open', () => {
    const byString = Encrypt.encrypt('same-salt', KEY, { salt: SALT_HEX });
    const byBuffer = Encrypt.encrypt('same-salt', KEY, { salt: SALT_BUF });
    const fieldString = byString.split(':')[0];
    const fieldBuffer = byBuffer.split(':')[0];
    assert.strictEqual(fieldString, fieldBuffer, 'salt fields differ: ' + fieldString + ' vs ' + fieldBuffer);
    assert.ok(fieldString.includes(SALT_HEX), 'hex-string salt missing from header: ' + fieldString);
    assert.strictEqual(Encrypt.decrypt(byString, KEY), 'same-salt');
    assert.strictEqual(Encrypt.decrypt(byBuffer, KEY), 'same-salt');
});

test('S3 legacy relay envelope with a hex-string salt round-trips', () => {
    const rec = Encrypt.encrypt('legacy-wire', KEY, { salt: SALT_HEX, envelope: 'legacy' });
    assert.ok(/^[0-9a-f]{32}:/.test(rec), 'wire envelope does not start with the 32-hex salt: ' + rec.slice(0, 40));
    assert.strictEqual(Encrypt.decrypt(rec, KEY), 'legacy-wire');
});

test('S4 default unpinned salt still round-trips', () => {
    const rec = Encrypt.encrypt('default-salt', KEY);
    assert.strictEqual(Encrypt.decrypt(rec, KEY), 'default-salt');
});

test('S5 8-byte and 64-byte boundary salts round-trip as Buffer and hex string', () => {
    for (const size of [8, 64]) {
        const buf = Buffer.alloc(size, 0x5a);
        for (const salt of [buf, buf.toString('hex')]) {
            const msg = 'boundary-' + size + '-' + (typeof salt === 'string' ? 'hex' : 'buf');
            const rec = Encrypt.encrypt(msg, KEY, { salt });
            assert.strictEqual(Encrypt.decrypt(rec, KEY), msg, size + '-byte ' + typeof salt + ' salt did not round-trip');
        }
    }
});

test('S6 bad salt lengths refuse typed before writing', () => {
    refuses(() => Encrypt.encrypt('x', KEY, { salt: Buffer.alloc(7, 1) }), '7-byte Buffer');
    refuses(() => Encrypt.encrypt('x', KEY, { salt: Buffer.alloc(65, 1) }), '65-byte Buffer');
    refuses(() => Encrypt.encrypt('x', KEY, { salt: SALT_HEX.slice(0, 14) }), '7-byte hex string');
    refuses(() => Encrypt.encrypt('x', KEY, { salt: 'aa'.repeat(65) }), '65-byte hex string');
});

test('S7 malformed strings and wrong types refuse typed', () => {
    refuses(() => Encrypt.encrypt('x', KEY, { salt: 'zz'.repeat(16) }), 'non-hex string');
    refuses(() => Encrypt.encrypt('x', KEY, { salt: '0'.repeat(31) }), 'odd-length hex string');
    refuses(() => Encrypt.encrypt('x', KEY, { salt: '' }), 'empty string');
    refuses(() => Encrypt.encrypt('x', KEY, { salt: 123 }), 'number');
    refuses(() => Encrypt.encrypt('x', KEY, { salt: {} }), 'object');
    refuses(() => Encrypt.encrypt('x', KEY, { salt: [] }), 'array');
});

test('S8 nonceUsage and encrypt treat Buffer, lowercase and uppercase hex as one pinned key', () => {
    const k = 'salt-truth-nonce-key-0123456789';
    assert.strictEqual(Encrypt.nonceUsage(k, SALT_HEX).used, 0);
    assert.strictEqual(Encrypt.nonceUsage(k, SALT_BUF).used, 0);
    Encrypt.encrypt('one', k, { salt: SALT_BUF });
    assert.strictEqual(Encrypt.nonceUsage(k, SALT_HEX).used, 1, 'Buffer encrypt was not counted for the hex salt');
    assert.strictEqual(Encrypt.nonceUsage(k, SALT_HEX.toUpperCase()).used, 1, 'uppercase hex was counted as a different salt');
    const upper = Encrypt.encrypt('upper', k, { salt: SALT_HEX.toUpperCase() });
    assert.strictEqual(Encrypt.decrypt(upper, k), 'upper', 'uppercase hex salt did not round-trip');
    assert.strictEqual(Encrypt.nonceUsage(k, SALT_BUF).used, 2, 'hex encrypt was not counted for the Buffer salt');
    assert.strictEqual(Encrypt.nonceUsage(k, 'not-hex'), null, 'malformed salt still answered usage');
    assert.strictEqual(Encrypt.nonceUsage(k, Buffer.alloc(7, 1)), null, '7-byte Buffer salt still answered usage');
    assert.strictEqual(Encrypt.nonceUsage(k, 'aa'.repeat(65)), null, '65-byte hex salt still answered usage');
});

console.log('\n--- RESULTS ---');
console.log('  Passed:  ' + passed);
console.log('  Failed:  ' + failed);
process.exit(failed > 0 ? 1 : 0);
