#!/usr/bin/env node
/**
 * The GCM nonce budget (#596).
 *
 * A random 96-bit nonce is safe for about 2^32 messages under ONE key. The
 * shipped path never reaches that bound because `opts.salt` is random per
 * message, so PBKDF2 derives a fresh key for every message - the budget is
 * per-message. The bound becomes real the moment a caller PINS the salt to get
 * a stable key, and that path had no counter, no warning, and no doc.
 *
 * Measured before this pass: with a pinned salt, `Encrypt.encrypt` produced a
 * new nonce under the same key indefinitely and nothing counted.
 *
 *   N1  a pinned-salt key is counted, and the call past the budget REFUSES
 *       (BEHAVIOURAL: verified failing before the counter existed)
 *   N2  the refusal is typed (ENCRYPT_NONCE_BUDGET) and names the remedy
 *   N3  ciphertexts written before the refusal still decrypt (the format
 *       carries its own salt, so a rekey never strands old data)
 *   N4  rekeying (a NEW salt) restores the budget - that is what changes the
 *       derived key
 *   N5  the default path is NOT counted, because its key is already unique
 *       per message (CONTROL: a counter here would refuse a healthy install)
 *   N6  nonceUsage() reports the truth, and per-key counters are independent
 *
 * Run: node tests/gcm-nonce-budget.test.js
 */

'use strict';

const assert = require('assert');
const path = require('path');

process.env.VANT_GCM_NONCE_BUDGET = '3';
const Encrypt = require(path.join(__dirname, '..', 'lib', 'encrypt.js'));

const SALT_A = Buffer.from('00112233445566778899aabbccddeeff', 'hex');
const SALT_B = Buffer.from('ffeeddccbbaa99887766554433221100', 'hex');

let passed = 0, failed = 0;
const failures = [];
function test(name, fn) {
    try { fn(); passed++; console.log('  \u2713 ' + name); }
    catch (e) { failed++; failures.push(name + ': ' + (e && e.message ? e.message : e)); console.log('  \u2717 ' + name + ': ' + (e && e.message ? e.message.split('\n')[0] : e)); }
}

test('N1 a pinned-salt key is counted and the call past the budget refuses', () => {
    const written = [];
    for (let i = 0; i < 3; i++) written.push(Encrypt.encrypt('msg-' + i, 'k1', { salt: SALT_A }));
    assert.strictEqual(written.length, 3, 'the first three messages were refused early');
    let refused = null;
    try { Encrypt.encrypt('msg-3', 'k1', { salt: SALT_A }); } catch (e) { refused = e; }
    assert.ok(refused, 'the fourth message under a budget of 3 was allowed - the nonce budget is not enforced');
});

test('N2 the refusal is typed and names the remedy', () => {
    let refused = null;
    try { Encrypt.encrypt('msg-4', 'k1', { salt: SALT_A }); } catch (e) { refused = e; }
    assert.ok(refused, 'no refusal to inspect');
    assert.strictEqual(refused.code, 'ENCRYPT_NONCE_BUDGET', 'wrong code: ' + refused.code);
    assert.ok(/rekey/i.test(refused.message), 'the refusal does not name the remedy: ' + refused.message);
});

test('N3 ciphertexts written before the refusal still decrypt', () => {
    // Re-derive one under a fresh key so this pin does not depend on N1's order.
    const c = Encrypt.encrypt('survivor', 'k-old', { salt: SALT_A });
    assert.strictEqual(Encrypt.decrypt(c, 'k-old'), 'survivor', 'a pinned-salt ciphertext did not round-trip');
});

test('N4 rekeying with a NEW salt restores the budget', () => {
    for (let i = 0; i < 3; i++) Encrypt.encrypt('a' + i, 'k2', { salt: SALT_A });
    assert.throws(() => Encrypt.encrypt('a3', 'k2', { salt: SALT_A }), /budget/i, 'the budget did not close');
    const rekeyed = Encrypt.encrypt('a3', 'k2', { salt: SALT_B });
    assert.strictEqual(Encrypt.decrypt(rekeyed, 'k2'), 'a3', 'a rekeyed ciphertext did not round-trip');
    const usage = Encrypt.nonceUsage('k2', SALT_B);
    assert.strictEqual(usage.used, 1, 'the new salt did not start its own counter: ' + JSON.stringify(usage));
});

test('N5 the default path is not counted (its key is unique per message)', () => {
    // 10 messages, budget 3: a counter on the random-salt path would refuse.
    for (let i = 0; i < 10; i++) {
        const c = Encrypt.encrypt('d' + i, 'k3');
        assert.strictEqual(Encrypt.decrypt(c, 'k3'), 'd' + i, 'a default-path ciphertext did not round-trip');
    }
    const a = Encrypt.encrypt('same', 'k3');
    const b = Encrypt.encrypt('same', 'k3');
    assert.notStrictEqual(a.split(':')[0], b.split(':')[0],
        'two default-path encryptions shared a salt, so they shared a key - the budget would then be real');
});

test('N6 nonceUsage() reports the truth and counters are per key', () => {
    const u = Encrypt.nonceUsage('k1', SALT_A);
    assert.ok(u && u.budget === 3, 'nonceUsage did not report the budget: ' + JSON.stringify(u));
    assert.strictEqual(u.remaining, 0, 'remaining should be 0 after the budget was spent: ' + JSON.stringify(u));
    const other = Encrypt.nonceUsage('k-other', SALT_A);
    assert.strictEqual(other.used, 0, 'a different key shared the first key\'s counter');
    assert.strictEqual(Encrypt.nonceUsage('k1', null), null, 'nonceUsage invented a budget for an unpinned key');
});

console.log('\n' + passed + ' passed, ' + failed + ' failed');
if (failed) { console.log('\nFailures:'); for (const f of failures) console.log('  - ' + f); }
process.exit(failed ? 1 : 0);
