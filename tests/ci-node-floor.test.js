#!/usr/bin/env node
/**
 * tests/ci.js node gate pins.
 *
 * The gate used to hold a hand-kept list (`supportedNode: ['18','20','22']`).
 * A literal rots: 18 fell below the engines floor, and 24 - the runtime the
 * container image now ships - was never added, so the gate answered "warning"
 * and exited 2 on a runtime the code supports (measured 2026-12-02 on Node
 * 24.22.2: 529 passed, 0 failed, 1 warning, exit 2).
 *
 * The gate now reads package.json's engines floor. These pins hold both
 * directions: a version at or above the floor passes, one below it warns.
 *
 * Run: node tests/ci-node-floor.test.js
 */

const path = require('path');
const { nodeMeetsFloor, CONFIG, FLOOR_MAJOR, FLOOR_MINOR } = require('./ci.js');

const results = { passed: 0, failed: 0 };

function test(name, fn) {
    try {
        const err = fn();
        if (err) {
            results.failed++;
            console.log(`  ✗ ${name}: ${err.message || err}`);
        } else {
            results.passed++;
            console.log(`  ✓ ${name}`);
        }
    } catch (e) {
        results.failed++;
        console.log(`  ✗ ${name}: ${e.message}`);
    }
}

const PKG = require(path.join(__dirname, '..', 'package.json'));

test('the floor is the engines floor, not a literal', () => {
    const m = String(PKG.engines.node).match(/(\d+)(?:\.(\d+))?/);
    const want = `${Number(m[1])}.${Number(m[2] || 0)}`;
    if (CONFIG.nodeFloor !== want) {
        return new Error(`gate floor ${CONFIG.nodeFloor} != engines floor ${want}`);
    }
});

test('a version exactly at the floor passes', () => {
    if (!nodeMeetsFloor(`${FLOOR_MAJOR}.${FLOOR_MINOR}.0`)) {
        return new Error(`${FLOOR_MAJOR}.${FLOOR_MINOR}.0 was refused`);
    }
});

test('a newer major passes (the image ships node:24)', () => {
    if (!nodeMeetsFloor(`${FLOOR_MAJOR + 4}.0.0`)) {
        return new Error('a newer LTS major was refused');
    }
});

test('one minor below the floor is refused', () => {
    if (nodeMeetsFloor(`${FLOOR_MAJOR}.${Math.max(0, FLOOR_MINOR - 1)}.0`)) {
        return new Error('a version below the floor passed');
    }
});

test('an older major is refused (node 18 is below >=20.19)', () => {
    if (nodeMeetsFloor(`${FLOOR_MAJOR - 1}.99.0`)) {
        return new Error('an older major passed');
    }
});

test('a v-prefixed version parses', () => {
    if (!nodeMeetsFloor(`v${FLOOR_MAJOR}.${FLOOR_MINOR}.0`)) {
        return new Error('v-prefixed version was refused');
    }
});

console.log(`\n  ${results.passed} passed, ${results.failed} failed\n`);
process.exit(results.failed > 0 ? 1 : 0);
