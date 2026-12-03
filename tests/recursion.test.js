#!/usr/bin/env node
/**
 * Recursion Module Unit Tests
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

console.log('\n💨 RECURSION MODULE TESTS\n');

// ============================================
// LOAD
// ============================================

test('recursion module loads', () => {
    const r = require(path.join(ROOT, 'lib', 'recursion'));
    return { success: !!r };
});

test('recursion has check function', () => {
    const r = require(path.join(ROOT, 'lib', 'recursion'));
    return { success: typeof r.check === 'function' };
});

test('recursion has release function', () => {
    const r = require(path.join(ROOT, 'lib', 'recursion'));
    return { success: typeof r.release === 'function' };
});

test('recursion has getDepth function', () => {
    const r = require(path.join(ROOT, 'lib', 'recursion'));
    return { success: typeof r.getDepth === 'function' };
});

test('recursion has reset function', () => {
    const r = require(path.join(ROOT, 'lib', 'recursion'));
    return { success: typeof r.reset === 'function' };
});

test('recursion has guard function', () => {
    const r = require(path.join(ROOT, 'lib', 'recursion'));
    return { success: typeof r.guard === 'function' };
});

// ============================================
// BEHAVIOR - check() / release()
// ============================================

const recursion = require(path.join(ROOT, 'lib', 'recursion'));

test('check returns allowed: true for first call', () => {
    recursion.reset(); // Clean slate
    const result = recursion.check('test_op');
    return { success: result.allowed === true };
});

test('check returns depth: 1 for first call', () => {
    recursion.reset();
    const result = recursion.check('test_op');
    return { success: result.depth === 1 };
});

test('check increments depth on repeated calls', () => {
    recursion.reset();
    recursion.check('test_op');
    const result = recursion.check('test_op');
    return { success: result.depth === 2 };
});

test('release decrements depth', () => {
    recursion.reset();
    recursion.check('test_op');
    recursion.check('test_op');
    recursion.release('test_op');
    const depth = recursion.getDepth('test_op');
    return { success: depth === 1 };
});

test('release allows depth to go to 0', () => {
    recursion.reset();
    recursion.check('test_op');
    recursion.release('test_op');
    const depth = recursion.getDepth('test_op');
    return { success: depth === 0 };
});

test('getDepth returns 0 for unknown operation', () => {
    recursion.reset();
    const depth = recursion.getDepth('nonexistent_op');
    return { success: depth === 0 };
});

test('check with maxDepth returns allowed: false when exceeded', () => {
    recursion.reset();
    recursion.check('test_op');
    recursion.check('test_op');
    const result = recursion.check('test_op', 2); // max 2
    return { success: result.allowed === false };
});

test('check with maxDepth returns correct reason', () => {
    recursion.reset();
    recursion.check('test_op');
    recursion.check('test_op');
    const result = recursion.check('test_op', 2);
    return { success: result.reason === 'max_depth_exceeded' };
});

test('reset clears all depths', () => {
    recursion.check('test_op');
    recursion.check('test_op');
    recursion.reset();
    const depth = recursion.getDepth('test_op');
    return { success: depth === 0 };
});

test('guard wrapper executes function and releases', () => {
    recursion.reset();
    let executed = false;
    const result = recursion.guard('test_op', () => {
        executed = true;
        return 'result';
    });
    const depth = recursion.getDepth('test_op');
    return { success: executed === true && result === 'result' && depth === 0 };
});

// ============================================
// RESULTS
// ============================================

// The multibrain config family here wrote an in-memory map nothing read
// (set* was never called, so get* always answered its hardcoded default).
// Retired: the surface must stay gone.
test('recursion: the phantom multibrain config family stays gone', () => {
    const m = require(path.join(ROOT, 'lib', 'recursion'));
    const leaked = ['getBrainRecursionConfig', 'setBrainRecursionConfig', 'getStackRecursionConfigs']
        .filter((k) => typeof m[k] !== 'undefined');
    return leaked.length
        ? { success: false, error: 'still exported: ' + leaked.join(',') }
        : { success: true };
});

console.log('\n--- RESULTS ---\n');
console.log(`  Passed:  ${results.passed}`);
console.log(`  Failed:  ${results.failed}`);
process.exit(results.failed > 0 ? 1 : 0);
