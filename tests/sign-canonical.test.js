#!/usr/bin/env node
/**
 * The signing canon (#630).
 *
 * `lib/crew-bus.js` signed `JSON.stringify(envelope)` and `lib/messaging.js`
 * did the same behind a helper named `_canonicalBytes`. JSON.stringify is not a
 * signing canon:
 *
 *   - key order follows INSERTION order, so the signature depends on how the
 *     object was built (a shuffle of the same fields signs differently);
 *   - `undefined` values disappear, so `{a: undefined}` and `{}` sign the SAME
 *     bytes - two different logical envelopes, one signature;
 *   - NaN/Infinity become `null`, so a third envelope collides with both.
 *
 * Both paths now sign `canonical.encodeJson(value)`: sorted keys at every
 * level, and a typed refusal for anything that cannot be represented
 * unambiguously (instead of dropping or coercing it).
 *
 *   C1  a key-order shuffle produces the SAME signature (DISCRIMINATING)
 *   C2  a parse -> re-encode round trip produces the SAME signature (the hop)
 *   C3  `undefined` is REFUSED, not dropped (the ambiguity C1 cannot see)
 *   C4  a non-finite number is REFUSED (it used to become null)
 *   C5  messaging.verifyEnvelope still answers false for a bad signature
 *       and never throws on an unserializable body (the TOTAL verifier)
 *
 * Run: node tests/sign-canonical.test.js
 */

'use strict';

const assert = require('assert');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const canonical = require(path.join(ROOT, 'lib', 'state', 'canonical.js'));
const Encrypt = require(path.join(ROOT, 'lib', 'encrypt.js'));
const messaging = require(path.join(ROOT, 'lib', 'messaging.js'));

let passed = 0, failed = 0;
const failures = [];
function test(name, fn) {
    try {
        fn();
        passed++;
        console.log('  \u2713 ' + name);
    } catch (e) {
        failed++;
        failures.push(name + ': ' + (e && e.message ? e.message : e));
        console.log('  \u2717 ' + name + ': ' + (e && e.message ? e.message.split('\n')[0] : e));
    }
}

const SECRET = 'canon-secret-0123456789';

test('C1: a key-order shuffle produces the same signature', () => {
    const a = { event: 'crew.message', from: 'alpha', payload: { text: 'hi', n: 1 }, ts: 1 };
    const b = { ts: 1, payload: { n: 1, text: 'hi' }, from: 'alpha', event: 'crew.message' };
    const sa = Encrypt.hmacSign(canonical.encodeJson(a), SECRET);
    const sb = Encrypt.hmacSign(canonical.encodeJson(b), SECRET);
    assert.strictEqual(sa, sb, 'the same envelope signed two ways');
});

test('C2: a parse -> re-encode round trip produces the same signature', () => {
    const env = { event: 'crew.message', from: 'alpha', payload: { text: 'hi' }, ts: 7 };
    const sent = canonical.encodeJson(env);
    const reencoded = canonical.encodeJson(JSON.parse(sent));
    assert.strictEqual(reencoded, sent, 'the bytes changed through a re-serializing hop');
    assert.strictEqual(Encrypt.hmacSign(reencoded, SECRET), Encrypt.hmacSign(sent, SECRET));
});

test('C3: undefined is refused, not silently dropped', () => {
    assert.throws(() => canonical.encodeJson({ a: undefined }), /undefined/,
        'an undefined value was accepted - it collides with the field being absent');
    assert.throws(() => canonical.encodeJson([1, undefined]), /undefined/);
});

test('C4: a non-finite number is refused', () => {
    assert.throws(() => canonical.encodeJson({ n: NaN }), /non-finite/);
    assert.throws(() => canonical.encodeJson({ n: Infinity }), /non-finite/);
});

test('C5: the messaging verifier stays total and honest', () => {
    const env = { event: 'x', payload: { a: 1 } };
    const sig = messaging.signEnvelope(env, SECRET);
    assert.strictEqual(messaging.verifyEnvelope(env, SECRET, sig), true, 'a valid envelope did not verify');
    assert.strictEqual(messaging.verifyEnvelope({ event: 'x', payload: { a: 2 } }, SECRET, sig), false,
        'a tampered envelope verified');
    const circular = {}; circular.self = circular;
    assert.strictEqual(messaging.verifyEnvelope(circular, SECRET, sig), false,
        'an unverifiable envelope must answer false, never throw');
});

console.log('\n' + passed + ' passed, ' + failed + ' failed');
if (failed) {
    console.log('\nFailures:');
    for (const f of failures) console.log('  - ' + f);
}
process.exit(failed ? 1 : 0);
