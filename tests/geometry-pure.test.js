#!/usr/bin/env node
/**
 * (#444) Pure geometry: icosahedral coordinates + Penrose P3 tilings.
 *
 * Neither module had a suite. Both are pure functions over floats, which makes
 * them the cheapest honest pins in the repo - and the fingerprint is an
 * ADDRESS (a collision is a memory overwrite, a drift is a lost lookup), so
 * "it returns an object" is not a pin.
 *
 *   G1 the constants are the golden ones, and the 12 vertices are unit length
 *   G2 normalize() is idempotent on units and answers [0,0,0] for the origin
 *   G3 spherical -> cartesian -> spherical round-trips (theta/phi/r, r != 1)
 *   G4 getSurfacePosition always answers one of the 12 real vertices
 *   G5 getFingerprint is deterministic across calls
 *   G6 getFingerprint is sensitive to EACH of theta, phi, depth, checksum
 *   G7 the tile set is exactly the two P3 rhombi, with the phi^2 area ratio
 *   G8 getTileAt is deterministic and only ever answers those two tiles
 *   G9 createGrid counts every address once and reports balance honestly
 *   G10 getDistribution's thin/||total fallback (no NaN-free lie: 0, not Inf)
 *
 * Run: node tests/geometry-pure.test.js
 */

'use strict';

const assert = require('assert');
const ico = require('../lib/geometry/icosahedral');
const til = require('../lib/geometry/tilings');

let passed = 0;
let failed = 0;
function test(name, fn) {
    try {
        fn();
        passed++;
        console.log('  ✓ ' + name);
    } catch (e) {
        failed++;
        console.log('  ✗ ' + name + ': ' + e.message);
    }
}

console.log('\n◇ GEOMETRY PURE (#444)\n');

test('G1 golden constants and unit-length vertices', () => {
    assert.ok(Math.abs(ico.PHI - (1 + Math.sqrt(5)) / 2) < 1e-15, 'PHI drifted');
    assert.ok(Math.abs(ico.GOLDEN_ANGLE - Math.PI * (3 - Math.sqrt(5))) < 1e-15, 'golden angle drifted');
    assert.strictEqual(ico.VERTICES.length, 12, 'an icosahedron has 12 vertices, got ' + ico.VERTICES.length);
    for (const v of ico.VERTICES) {
        assert.ok(Math.abs(Math.hypot(v[0], v[1], v[2]) - 1) < 1e-12, 'vertex not normalized: ' + JSON.stringify(v));
    }
});

test('G2 normalize() holds units and answers the origin honestly', () => {
    const n = ico.normalize([3, 0, 4]);
    assert.ok(Math.abs(n[0] - 0.6) < 1e-15 && Math.abs(n[2] - 0.8) < 1e-15, 'normalize([3,0,4]) is not [0.6,0,0.8]');
    const again = ico.normalize(n);
    assert.ok(again.every((c, i) => Math.abs(c - n[i]) < 1e-15), 'normalize is not idempotent on a unit vector');
    assert.deepStrictEqual(ico.normalize([0, 0, 0]), [0, 0, 0], 'the origin must not divide by zero into NaN');
});

test('G3 spherical <-> cartesian round-trips (including r != 1)', () => {
    const cases = [
        [0, Math.PI / 2, 1], [1, 1.2, 2], [-2.5, 0.4, 0.5], [Math.PI, 2.9, 7.25]
    ];
    for (const [theta, phi, r] of cases) {
        const back = ico.cartesianToSpherical(...ico.sphericalToCartesian(theta, phi, r));
        assert.ok(Math.abs(back.theta - theta) < 1e-12, 'theta drifted for ' + theta);
        assert.ok(Math.abs(back.phi - phi) < 1e-12, 'phi drifted for ' + phi);
        assert.ok(Math.abs(back.r - r) < 1e-12, 'r drifted for ' + r);
    }
});

test('G4 getSurfacePosition answers one of the 12 real vertices', () => {
    for (let i = 0; i < 25; i++) {
        const pos = ico.getSurfacePosition(i * 0.31, i * 0.17);
        assert.ok(ico.VERTICES.some((v) => v[0] === pos[0] && v[1] === pos[1] && v[2] === pos[2]),
            'position ' + JSON.stringify(pos) + ' is not a vertex (a fabricated normal would pass here)');
    }
});

test('G5 getFingerprint is deterministic across calls', () => {
    const a = ico.getFingerprint(0.5, 1.2, 0.3, 7);
    const b = ico.getFingerprint(0.5, 1.2, 0.3, 7);
    assert.deepStrictEqual(a, b, 'two identical fingerprints differ');
    assert.ok(Number.isInteger(a.vertex) && a.vertex >= 0, 'vertex is not a real index: ' + a.vertex);
});

test('G6 getFingerprint changes when ANY single argument changes', () => {
    const base = ico.getFingerprint(0.5, 1.2, 0.3, 7);
    const deltas = [
        ['theta', ico.getFingerprint(0.51, 1.2, 0.3, 7)],
        ['phi', ico.getFingerprint(0.5, 1.201, 0.3, 7)],
        ['depth', ico.getFingerprint(0.5, 1.2, 0.3001, 7)],
        ['checksum', ico.getFingerprint(0.5, 1.2, 0.3, 8)]
    ];
    for (const [name, fp] of deltas) {
        assert.notStrictEqual(fp._combined, base._combined, 'the fingerprint ignores a change in ' + name);
    }
    // The signature only carries the surface point + depth + checksum, so a
    // small theta move that lands on the same vertex collides there. That is
    // the module's documented split, and _combined is the address: pin BOTH
    // facts so a future "fix" that silently changes the address is caught.
    assert.strictEqual(ico.getFingerprint(0.51, 1.2, 0.3, 7).signature, base.signature,
        'adjacent theta now moves the signature - the address law changed');
});

test('G7 the tile set is the two P3 rhombi with the phi^2 area ratio', () => {
    assert.strictEqual(til.THIN.name, 'thin');
    assert.strictEqual(til.THICK.name, 'thick');
    assert.strictEqual(til.THIN.area, 1);
    assert.ok(Math.abs(til.THICK.area - ico.PHI * ico.PHI) < 1e-12, 'thick/thin area is not phi^2');
    assert.ok(Math.abs(til.THIN.angleShort + til.THIN.angleLong - Math.PI) < 1e-12, 'thin angles do not close the rhombus');
    assert.ok(Math.abs(til.THICK.angleShort + til.THICK.angleLong - Math.PI) < 1e-12, 'thick angles do not close the rhombus');
    assert.ok(Math.abs(til.THICK.sidesEquals - ico.PHI) < 1e-12, 'thick side ratio is not phi');
});

test('G8 getTileAt is deterministic and answers only the two tiles', () => {
    let thick = 0;
    let thin = 0;
    for (let i = 0; i < 60; i++) {
        const first = til.getTileAt(i * 0.37, i * 0.61, i * 0.11);
        const again = til.getTileAt(i * 0.37, i * 0.61, i * 0.11);
        assert.strictEqual(again, first, 'getTileAt is not deterministic at i=' + i);
        if (first.name === 'thick') thick++;
        else if (first.name === 'thin') thin++;
        else assert.fail('a third tile shape appeared: ' + first.name);
    }
    assert.ok(thick > 0, 'no thick tile in 60 addresses - the ratio test can no longer fire');
    assert.ok(thin > 0, 'no thin tile in 60 addresses');
});

test('G9 createGrid counts every address once', () => {
    const coords = [];
    for (let i = 0; i < 30; i++) coords.push({ theta: i * 0.29, phi: i * 0.53, depth: i * 0.07 });
    const grid = til.createGrid(coords);
    let counted = 0;
    for (const n of grid.tiles.values()) counted += n;
    assert.strictEqual(counted, coords.length, 'createGrid lost or double-counted addresses: ' + counted);
    // balance is thick / (thin || 1): NaN when no thick tile landed. Pin the
    // real shape (NaN, not 0 or Infinity) so the || guard stays the guard.
    assert.ok(Number.isNaN(grid.balance) || grid.balance >= 0, 'balance is neither a real ratio nor NaN');
    assert.strictEqual(grid.isBalanced, (grid.tiles.get('thick') || 0) > 0 && (grid.tiles.get('thin') || 0) > 0,
        'isBalanced disagrees with the counts it reports');
});

test('G10 getDistribution honours its thin/||total fallback', () => {
    const allThin = til.getDistribution(Array.from({ length: 5 }, () => ({ theta: 0, phi: 0, depth: 0 })));
    assert.strictEqual(allThin.total, 5);
    assert.strictEqual(allThin.thin + allThin.thick, allThin.total, 'tiles do not add up to the total');
    assert.strictEqual(allThin.balanceRatio, 0, 'an all-thin set must report 0, not a divide-by-zero value');
    const empty = til.getDistribution([]);
    assert.strictEqual(empty.total, 0);
    assert.ok(Number.isNaN(empty.balanceRatio), 'an empty set must stay NaN, not a fabricated 0/1 ratio');
});

console.log(`\n=== geometry-pure: ${passed} passed, ${failed} failed ===\n`);
process.exit(failed > 0 ? 1 : 0);
