#!/usr/bin/env node
/**
 * Barcode projection truth (round 352, T1074-VANT-BN3Q7)
 *
 * `lib/geometry/projection.js` claims "every unique barcode gets a unique key"
 * and ships `verifyUniqueness()` to prove it. The decoder underneath stripped
 * every non-digit and then took `substring(1, 6)` WITHOUT looking at the marker
 * digit, so:
 *
 *   '1-31814-04200-8' and '2-31814-04200-8' -> ONE parse, one _key, one signature
 *   '1abc31814xyz04200z8'                  -> accepted (junk stripped)
 *   12345                                  -> raw TypeError
 *
 * Two barcodes that differ only in the indicator therefore shared one address,
 * a corrupted code addressed a valid cell silently, and a caller's wrong type
 * crashed the module instead of refusing. The indicator is a real field (the
 * parity suite mints `9-…` codes), so it is parsed and carried into `_key`.
 *
 * B1/B3 are the identity refusals (FAIL pre-fix); B2 is the junk refusal; B4-B6
 * are the controls; B7 the typed refusal; B8-B10 `reconstruct`; B11-B14 the
 * uniqueness claims. Round 352 also found the geometric signature collided for
 * 38% of adjacent sequences (depth written at 5 decimals): B13 grades that.
 *
 * Run: node tests/barcode-projection-truth.test.js
 */

'use strict';

const assert = require('assert');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const projection = require(path.join(ROOT, 'lib', 'geometry', 'projection.js'));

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

// ---- the refusals -----------------------------------------------------------

pin('B1 two barcodes differing only in the INDICATOR are two identities', () => {
    const a = projection.project('1-31814-04200-8');
    const b = projection.project('2-31814-04200-8');
    assert.strictEqual(a._parsed.indicator, 1);
    assert.strictEqual(b._parsed.indicator, 2);
    assert.notStrictEqual(a._key, b._key, 'two barcodes share a storage key: ' + a._key);
});

pin('B2 a 12-digit code with any indicator still parses (control: 9- is a real code)', () => {
    const p = projection.parseBarcode('9-74555-67004-8');
    assert.deepStrictEqual(p, { indicator: 9, facility: 74555, sequence: 67004, checksum: 8 });
    assert.deepStrictEqual(projection.parseBarcode('999999999999'),
        { indicator: 9, facility: 99999, sequence: 99999, checksum: 9 });
});

pin('B3 junk between the digits is refused', () => {
    const e = refusal(() => projection.parseBarcode('1abc31814xyz04200z8'));
    assert.ok(e, 'letters were stripped and the code accepted');
    assert.strictEqual(e.code, 'VAF_INPUT_INVALID');
});

pin('B4 the short form is refused (11 digits, no checksum)', () => {
    const e = refusal(() => projection.parseBarcode('1-31814-04200'));
    assert.ok(e, 'a truncated barcode was accepted');
});

// ---- the controls (must hold before AND after the fix) ----------------------

pin('B5 a valid barcode parses exactly (control)', () => {
    const p = projection.parseBarcode('1-31814-04200-8');
    assert.deepStrictEqual(p, { indicator: 1, facility: 31814, sequence: 4200, checksum: 8 });
});

pin('B6 separators are still tolerated (control: - and whitespace)', () => {
    assert.deepStrictEqual(projection.parseBarcode('1 31814 04200 8'),
        { indicator: 1, facility: 31814, sequence: 4200, checksum: 8 });
    assert.deepStrictEqual(projection.parseBarcode('131814042008'),
        { indicator: 1, facility: 31814, sequence: 4200, checksum: 8 });
});

// ---- the typed refusal for a wrong type ------------------------------------

pin('B7 a non-string is a TYPED refusal, never a raw TypeError', () => {
    for (const bad of [12345, null, undefined, {}, [], true]) {
        const e = refusal(() => projection.parseBarcode(bad));
        assert.ok(e, 'accepted ' + JSON.stringify(bad));
        assert.notStrictEqual(e.name, 'TypeError', 'raw TypeError for ' + JSON.stringify(bad));
        assert.strictEqual(e.code, 'VAF_INPUT_INVALID', 'untyped refusal for ' + JSON.stringify(bad) + ': ' + e.code);
    }
});

// ---- reconstruct -----------------------------------------------------------

pin('B8 reconstruct refuses a key that is not four digit groups', () => {
    for (const bad of ['abc_def_ghi', '31814_04200_x', '1_2_3', 'x_1_2_3', '', null, 42]) {
        assert.strictEqual(projection.reconstruct(bad), null, 'reconstructed ' + JSON.stringify(bad));
    }
    // the pre-fix shape: a claim of validity with NaN fields
    const bad = projection.reconstruct('abc_def_ghi');
    assert.ok(!bad || bad.isValid !== true, 'still claims isValid for a NaN key');
});

pin('B9 reconstruct refuses an out-of-range part (the key format pads to 5/5/1)', () => {
    assert.strictEqual(projection.reconstruct('1_100000_1_1'), null);
    assert.strictEqual(projection.reconstruct('1_1_1_10'), null);
    assert.ok(projection.reconstruct('1_99999_99999_9'), 'the last in-range key must still reconstruct');
});

pin('B10 reconstruct(project(bc)._key) round-trips (control)', () => {
    const bc = '1-31814-04200-8';
    const proj = projection.project(bc);
    const back = projection.reconstruct(proj._key);
    assert.ok(back, 'the module\'s own key did not reconstruct');
    assert.strictEqual(back.indicator, 1);
    assert.strictEqual(back.facility, 31814);
    assert.strictEqual(back.sequence, 4200);
    assert.strictEqual(back.checksum, 8);
    assert.strictEqual(back.barcode, bc);
});

pin('B11 two DIFFERENT barcodes still get different fingerprints (the uniqueness claim)', () => {
    const a = projection.project('1-31814-04200-8');
    const b = projection.project('1-31814-04201-8');
    assert.notStrictEqual(a.fingerprint, b.fingerprint, 'two barcodes share a fingerprint');
    assert.notStrictEqual(a._key, b._key, 'two barcodes share a storage key');
});

pin('B12 the storage key is unique across 200 adjacent barcodes (the identity claim)', () => {
    const codes = [];
    for (let i = 0; i < 200; i++) codes.push('1-31814-' + String(42000 + i).padStart(5, '0') + '-8');
    const u = projection.verifyUniqueness(codes);
    assert.strictEqual(u.total, 200);
    assert.strictEqual(u.keysUnique, true, 'storage keys collided: ' + u.uniqueKeys + '/200');
    assert.strictEqual(u.uniqueKeys, 200);
});

pin('B13 the geometric signature is unique across 2000 adjacent sequences', () => {
    // Pre-fix: 1236 of 2000 (62%), because depth was written at 5 decimals and
    // one sequence step is 6.18e-6.
    const codes = [];
    for (let i = 0; i < 2000; i++) codes.push('1-31814-' + String(i).padStart(5, '0') + '-8');
    const u = projection.verifyUniqueness(codes);
    assert.strictEqual(u.allUnique, true, 'fingerprint collisions: ' + u.collisions + ' of 2000 (' + u.unique + ' unique)');
});

pin('B14 verifyUniqueness reports BOTH claims, so a verdict names which failed', () => {
    const u = projection.verifyUniqueness(['1-31814-04200-8', '1-31814-04201-8']);
    for (const k of ['total', 'unique', 'allUnique', 'uniqueKeys', 'keysUnique', 'collisions']) {
        assert.ok(Object.prototype.hasOwnProperty.call(u, k), 'verifyUniqueness does not report ' + k);
    }
    assert.strictEqual(u.collisions, u.total - u.unique);
});

console.log('\n=== barcode projection truth: ' + passed + ' passed, ' + failed + ' failed ===');
if (failed) {
    for (const f of failures) console.log('  - ' + f.name + ': ' + (f.error && f.error.message));
    process.exit(1);
}
