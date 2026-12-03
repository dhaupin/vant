#!/usr/bin/env node
/**
 * Shell Module Unit Tests
 */

const path = require('path');
const ROOT = path.resolve(__dirname, '..');

const results = { passed: 0, failed: 0, tests: [] };

function test(name, fn) {
    try {
        const result = fn();
        if (result === true || (result && result.success)) {
            results.passed++;
            console.log(`  ✓ ${name}`);
        } else {
            results.failed++;
            console.log(`  ✗ ${name}: ${result.error || 'assertion failed'}`);
        }
    } catch (e) {
        results.failed++;
        console.log(`  ✗ ${name}: ${e.message}`);
    }
}

console.log('\n💨 SHELL MODULE TESTS\n');

// ============================================
// LOAD
// ============================================

test('shell module loads', () => {
    const shell = require(path.join(ROOT, 'lib', 'shell'));
    return { success: !!shell };
});

// ============================================
// EXPORTS
// ============================================

test('shell has exec function', () => {
    const shell = require(path.join(ROOT, 'lib', 'shell'));
    return { success: typeof shell.exec === 'function' };
});

test('shell has getLayerStatus function', () => {
    const shell = require(path.join(ROOT, 'lib', 'shell'));
    return { success: typeof shell.getLayerStatus === 'function' };
});

test('shell has isOperationAllowed function', () => {
    const shell = require(path.join(ROOT, 'lib', 'shell'));
    return { success: typeof shell.isOperationAllowed === 'function' };
});

// ============================================
// MULTIBRAIN TESTS
// ============================================

// ============================================
// SUMMARY
// ============================================

// The multibrain config family here wrote an in-memory map nothing read
// (set* was never called, so get* always answered its hardcoded default).
// Retired: the surface must stay gone.
test('shell: the phantom multibrain config family stays gone', () => {
    const m = require(path.join(ROOT, 'lib', 'shell'));
    const leaked = ['getBrainShellConfig', 'setBrainShellConfig', 'getStackShellConfigs']
        .filter((k) => typeof m[k] !== 'undefined');
    return leaked.length
        ? { success: false, error: 'still exported: ' + leaked.join(',') }
        : { success: true };
});

console.log('\n--- RESULTS ---\n');
console.log(`  Passed:  ${results.passed}`);
console.log(`  Failed:  ${results.failed}`);
console.log(`  Total:   ${results.passed + results.failed}`);

process.exit(results.failed > 0 ? 1 : 0);
