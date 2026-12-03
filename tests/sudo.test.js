#!/usr/bin/env node
/**
 * Sudo Module Unit Tests
 */

const path = require('path');
const ROOT = path.resolve(__dirname, '..');

const results = { passed: 0, failed: 0 };

function test(name, fn) {
    try {
        const result = fn();
        if (result === true || (result && result.success)) {
            results.passed++;
            console.log(`  ✓ ${name}`);
        } else {
            results.failed++;
            console.log(`  ✗ ${name}: ${result.error || 'failed'}`);
        }
    } catch (e) {
        results.failed++;
        console.log(`  ✗ ${name}: ${e.message}`);
    }
}

console.log('\n💨 SUDO MODULE TESTS\n');

test('sudo module loads', () => {
    const s = require(path.join(ROOT, 'lib', 'sudo'));
    return { success: !!s };
});

test('sudo has can function', () => {
    const s = require(path.join(ROOT, 'lib', 'sudo'));
    return { success: typeof s.can === 'function' };
});

test('sudo has lock function', () => {
    const s = require(path.join(ROOT, 'lib', 'sudo'));
    return { success: typeof s.lock === 'function' };
});

// The multibrain config family here wrote an in-memory map nothing read
// (set* was never called, so get* always answered its hardcoded default).
// Retired: the surface must stay gone.
test('sudo: the phantom multibrain config family stays gone', () => {
    const m = require(path.join(ROOT, 'lib', 'sudo'));
    const leaked = ['getBrainSudoConfig', 'setBrainSudoConfig', 'getStackSudoConfigs']
        .filter((k) => typeof m[k] !== 'undefined');
    return leaked.length
        ? { success: false, error: 'still exported: ' + leaked.join(',') }
        : { success: true };
});

console.log('\n--- RESULTS ---\n');
console.log(`  Passed:  ${results.passed}`);
console.log(`  Failed:  ${results.failed}`);
process.exit(results.failed > 0 ? 1 : 0);
