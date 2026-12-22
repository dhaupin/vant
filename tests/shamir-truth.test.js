#!/usr/bin/env node
/**
 * Shamir secret sharing truth (round 353, T1075-VANT-KR4W2)
 *
 * `lib/shamir.js` is the ONE field implementation behind key escrow
 * (vant#629) and horcrux shards (vant#592), and NO suite mentioned it by name:
 * the coverage census (a lib module no test requires) found it at 179 lines of
 * crypto with zero pins.
 *
 * Walking it found two silent paths, both measured on the pre-fix module:
 *
 *   combineBytes([{x: 1.5, ...}])  -> a WRONG secret, no error
 *   combineBytes([{x: '1', ...}])  -> the RIGHT secret (a string indexes a table)
 *   combineBytes([{x: null, ...}]) -> a WRONG secret, no error
 *   splitBytes({ a: 1 })           -> split the literal text '[object Object]'
 *   splitBytes(12345)              -> split '12345'
 *
 * x is a field element used as a table index, and the secret is bytes: neither
 * can be coerced. S1-S4 are the properties (controls that must hold both ways);
 * S5-S7 are the refusals (S5/S6 fail against the pre-fix module); S8 pins the
 * documented ABSENCE of an integrity check, which is why both callers verify.
 *
 * Run: node tests/shamir-truth.test.js
 */

'use strict';

const assert = require('assert');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const shamir = require(path.join(ROOT, 'lib', 'shamir.js'));

let passed = 0, failed = 0;
const failures = [];
function pin(name, fn) {
    try {
        fn();
        passed++;
        console.log('  \u2713 ' + name);
    } catch (e) {
        failed++;
        failures.push({ name, error: e });
        console.log('  \u2717 ' + name + ': ' + e.message);
    }
}
function refusal(fn) {
    try { fn(); return null; } catch (e) { return e; }
}
function points(shares, xs) {
    return xs.map((x) => ({ x, y: shares[x - 1] }));
}

// ---- properties -------------------------------------------------------------

pin('S1 3-of-5 round trip reconstructs from ANY three shares, both fields', () => {
    const secret = Buffer.from('the secret payload');
    for (const field of [shamir.FIELD_11B, shamir.FIELD_11D]) {
        const shares = shamir.splitBytes(secret, { total: 5, threshold: 3, field });
        const combos = [[1, 2, 3], [1, 2, 4], [1, 3, 5], [2, 4, 5], [3, 4, 5]];
        for (const xs of combos) {
            assert.strictEqual(shamir.combineBytes(points(shares, xs), { field }).toString(),
                secret.toString(), 'field ' + field.polynomial + ' xs ' + xs.join(','));
        }
    }
});

pin('S2 threshold - 1 shares do not reconstruct, and the answer varies per split', () => {
    const secret = Buffer.from('0123456789abcdef');
    const answers = new Set();
    for (let run = 0; run < 5; run++) {
        const shares = shamir.splitBytes(secret, { total: 5, threshold: 3 });
        const two = shamir.combineBytes(points(shares, [1, 2]));
        assert.notStrictEqual(two.toString(), secret.toString(), 'two of three shares rebuilt the secret');
        answers.add(two.toString('hex'));
    }
    assert.ok(answers.size > 1, 'the below-threshold answer was the same every split: the coefficients are not random');
});

pin('S3 the two fields are not interchangeable (the header says never mix)', () => {
    const secret = Buffer.from('field separation matters');
    const aes = shamir.splitBytes(secret, { total: 3, threshold: 2, field: shamir.FIELD_11B });
    const mixed = shamir.combineBytes(points(aes, [1, 2]), { field: shamir.FIELD_11D });
    assert.notStrictEqual(mixed.toString(), secret.toString(), 'a 0x11b share reconstructed under 0x11d');
});

pin('S4 controls: threshold = total, total = 255, and a one-byte secret', () => {
    const secret = Buffer.from('x');
    const all = shamir.splitBytes(secret, { total: 3, threshold: 3 });
    assert.strictEqual(shamir.combineBytes(points(all, [1, 2, 3])).toString(), 'x');
    const many = shamir.splitBytes(secret, { total: 255, threshold: 2 });
    assert.strictEqual(many.length, 255);
    assert.strictEqual(shamir.combineBytes(points(many, [1, 255])).toString(), 'x');
});

// ---- refusals ---------------------------------------------------------------

pin('S5 an unrepresentable x is refused, never interpolated into a wrong secret', () => {
    const secret = Buffer.from('abcdefgh');
    const shares = shamir.splitBytes(secret, { total: 5, threshold: 3 });
    for (const bad of [256, -1, 1.5, '1', null, NaN, undefined, {}, []]) {
        const e = refusal(() => shamir.combineBytes([{ x: bad, y: shares[0] }, { x: 3, y: shares[2] }, { x: 5, y: shares[4] }]));
        assert.ok(e, 'x = ' + JSON.stringify(bad) + ' was accepted');
        assert.strictEqual(e.code, 'E_SHAMIR_SHAPE', 'x = ' + JSON.stringify(bad) + ' refused as ' + e.code);
    }
});

pin('S6 x = 0 and a duplicate x are refused with a named shape error', () => {
    const secret = Buffer.from('abcdefgh');
    const shares = shamir.splitBytes(secret, { total: 5, threshold: 3 });
    const zero = refusal(() => shamir.combineBytes([{ x: 0, y: shares[0] }, { x: 3, y: shares[2] }]));
    assert.ok(zero && zero.code === 'E_SHAMIR_SHAPE', 'x = 0 accepted: ' + (zero && zero.code));
    const dup = refusal(() => shamir.combineBytes([{ x: 1, y: shares[0] }, { x: 1, y: shares[1] }]));
    assert.ok(dup && dup.code === 'E_SHAMIR_SHAPE', 'duplicate x refused as ' + (dup && dup.code));
});

pin('S7 a secret that is not bytes is refused, never coerced with String()', () => {
    for (const bad of [12345, { a: 1 }, null, undefined, ['a', 'b'], true, Buffer.alloc(0), '']) {
        const e = refusal(() => shamir.splitBytes(bad, { total: 2, threshold: 2 }));
        assert.ok(e, 'splitBytes accepted ' + JSON.stringify(bad));
        assert.strictEqual(e.code, 'E_SHAMIR_SHAPE', JSON.stringify(bad) + ' refused as ' + e.code);
    }
    // controls: a Buffer and a string both split
    assert.strictEqual(shamir.splitBytes(Buffer.from('k'), { total: 2, threshold: 2 }).length, 2);
    assert.strictEqual(shamir.splitBytes('k', { total: 2, threshold: 2 }).length, 2);
});

pin('S8 the split carries NO integrity check: a flipped share byte changes the secret', () => {
    // Documented, not blessed: information-theoretic secrecy and tamper
    // detection are different problems. Callers verify - key-escrow checksums
    // each share and pins the set id; horcrux-census re-hashes the payload.
    const secret = Buffer.from('a key that matters');
    const shares = shamir.splitBytes(secret, { total: 3, threshold: 2 });
    const bent = Buffer.from(shares[0]);
    bent[0] = bent[0] ^ 0xff;
    const rebuilt = shamir.combineBytes([{ x: 1, y: bent }, { x: 2, y: shares[1] }]);
    assert.notStrictEqual(rebuilt.toString(), secret.toString(),
        'a flipped share byte still rebuilt the secret (that would mean the split ignores shares)');
    assert.strictEqual(rebuilt.length, secret.length, 'the length survives, which is why a caller must hash');
});

console.log('\n=== shamir truth: ' + passed + ' passed, ' + failed + ' failed ===');
if (failed) {
    for (const f of failures) console.log('  - ' + f.name + ': ' + (f.error && f.error.message));
    process.exit(1);
}
