#!/usr/bin/env node
/**
 * Purpose-bound key hierarchy (vant#597)
 *
 * THE MEASUREMENT, on the pre-fix tree (HEAD `273e1559`): every secret is a
 * string in config and nothing says which job it may do. With ONE string S:
 *
 *   Encrypt.signToken(payload, S)      -> signed (HMAC-SHA256 token)
 *   Encrypt.hmacSign(body, S)         -> a MAC (the crew-bus envelope shape)
 *
 * Both succeed. One leak of S is then a token forgery AND an envelope forgery,
 * and there was no code path that could refuse the reuse. `lib/keys.js` is the
 * gate that did not exist: HKDF-SHA256 purpose keys from an optional root, a
 * public `kid` label, and `audit()`/`assertSeparated()` for the reuse rule.
 *
 * DISCRIMINATION, stated honestly. This suite grades a NEW module, so its
 * pins cannot fail on the pre-fix tree with a wrong ANSWER - the module is
 * absent. The behaviour flip is K2/K3/K4/K6: with the collision loop in
 * `audit()` neutered (returns no collisions), K2/K3/K4/K6 answer "allowed"
 * where the fixed module refuses. K1/K5/K7 are SHAPE GUARDS: they call a
 * function that did not exist before, which is a contract that the pre-fix
 * tree cannot satisfy, and the header says so rather than claiming a
 * behavioural control.
 *
 * Run: node tests/crypto-keys.test.js
 */

'use strict';

const path = require('path');
const assert = require('assert');

const ROOT = path.resolve(__dirname, '..');
const keys = require(path.join(ROOT, 'lib', 'keys'));
const errors = require(path.join(ROOT, 'lib', 'error'));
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

const S = 'shared-secret-material-used-for-two-jobs-0123456789';
const REUSED = errors.CODES.ENCRYPT_KEY_INVALID;

console.log('\n=== crypto keys (#597) ===\n');

pin('K1 control: distinct purpose keys audit clean and list one kid each', () => {
    const verdict = keys.audit({ token: 'token-material-' + 'a'.repeat(20), storage: 'storage-material-' + 'b'.repeat(20) });
    assert.strictEqual(verdict.ok, true, 'distinct keys were refused: ' + JSON.stringify(verdict.collisions));
    assert.strictEqual(verdict.checked, 2, 'the audit did not count both keys');
    assert.strictEqual(verdict.keys.length, 2, 'the audit did not name both keys');
    for (const k of verdict.keys) {
        assert.match(k.kid, /^kid_[0-9a-f]{12}$/, 'kid shape: ' + k.kid);
    }
});

pin('K2 one material under two purposes is REFUSED, and both purposes are named', () => {
    assert.throws(() => keys.assertSeparated({ token: S, storage: S }),
        (e) => e.code === REUSED
            && /token/.test(e.message) && /storage/.test(e.message)
            && e.details.collisions.length === 1
            && e.details.collisions[0].purposes.sort().join(',') === 'storage,token',
        'the reuse was allowed');
});

pin('K3 the token secret doubling as the crew-bus secret is REFUSED', () => {
    // The exact pair the issue names: the token secret and the bus secret are
    // both "a string in config", and one leak must not forge both.
    assert.throws(() => keys.assertSeparated([
        { purpose: 'token', material: S, source: 'VANT_TOKEN_SECRET' },
        { purpose: 'bus', material: S, source: 'crew-bus configure({secret})' }
    ]), (e) => e.code === REUSED && /token/.test(e.message) && /bus/.test(e.message),
        'token = bus was allowed');
});

pin('K4 the ROOT material doubling as a purpose key is REFUSED', () => {
    assert.throws(() => keys.assertSeparated([
        { purpose: 'root', material: S, source: 'VANT_KEY_ROOT' },
        { purpose: 'storage', material: S, source: 'VANT_STORAGE_KEY' }
    ]), (e) => e.code === REUSED && /root/.test(e.message),
        'a root used as a working key was allowed');
});

pin('K5 derive is deterministic, 32 bytes, and distinct per purpose and label', () => {
    const root = 'root-secret-for-hkdf-' + 'c'.repeat(20);
    const token = keys.derive(root, 'token');
    const bus = keys.derive(root, 'bus');
    assert.match(token, /^[0-9a-f]{64}$/, 'the derived key is not 32 bytes of hex: ' + token.length);
    assert.strictEqual(keys.derive(root, 'token'), token, 'derivation is not deterministic');
    assert.notStrictEqual(token, bus, 'two purposes derived the same key');
    assert.notStrictEqual(token, root, 'the derived key IS the root');
    assert.notStrictEqual(keys.derive(root, 'storage', { label: 'one' }), keys.derive(root, 'storage', { label: 'two' }),
        'the label did not separate two derivations');
    assert.throws(() => keys.derive('', 'token'), (e) => e.code === REUSED, 'an empty root was accepted');
    assert.throws(() => keys.derive(root, 'Token!'), (e) => e.code === REUSED, 'an invalid purpose was accepted');
});

pin('K6 the env-sourced config case is graded: equal VANT_TOKEN_SECRET and VANT_STORAGE_KEY are REFUSED', () => {
    const env = { VANT_TOKEN_SECRET: S, VANT_STORAGE_KEY: S };
    const records = keys.fromEnv(env);
    assert.strictEqual(records.length, 2, 'fromEnv did not read both env keys: ' + records.length);
    const verdict = keys.audit(records);
    assert.strictEqual(verdict.ok, false, 'the env-level reuse was allowed');
    assert.throws(() => keys.assertSeparated(records), (e) => e.code === REUSED,
        'assertSeparated allowed the env-level reuse');
    // control: distinct env values pass, and only then.
    const distinct = keys.fromEnv({ VANT_TOKEN_SECRET: S, VANT_STORAGE_KEY: 'other-' + 'd'.repeat(20) });
    assert.strictEqual(keys.assertSeparated(distinct).ok, true, 'distinct env keys were refused');
});

pin('K7 the verdict never carries secret material (a kid is one-way)', () => {
    const verdict = keys.audit({ token: S, storage: S });
    const printed = JSON.stringify(verdict);
    assert.strictEqual(printed.indexOf(S), -1, 'the audit verdict contains the secret itself');
    assert.strictEqual(keys.kid(S), keys.kid(S), 'the kid is not stable');
    assert.strictEqual(keys.kid(S).indexOf(S), -1, 'the kid contains the material');
    assert.notStrictEqual(keys.kid(S), keys.kid(S + 'x'), 'the kid is not keyed to the material');
});

pin('K8 the measured defect: the same string still signs a token and a MAC, so ONLY the audit can refuse it', () => {
    // This is the pre-fix fact that makes the gate necessary - pinned so a
    // future refactor that makes hmacSign disagree with signToken is noticed.
    const token = Encrypt.signToken({ userId: 'u1' }, S, 60000);
    assert.strictEqual(token.split('.').length, 2, 'the token lane changed shape');
    assert.match(Encrypt.hmacSign('body', S), /^[0-9a-f]{64}$/, 'the MAC lane changed shape');
    assert.strictEqual(keys.audit({ token: S, bus: S }).ok, false, 'the two-lane reuse was allowed');
});

console.log('\n' + results.passed + ' passed, ' + results.failed + ' failed\n');
process.exit(results.failed ? 1 : 0);
