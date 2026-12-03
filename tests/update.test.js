#!/usr/bin/env node
/**
 * Update Module Unit Tests
 */

const path = require('path');
const ROOT = path.resolve(__dirname, '..');

const results = { passed: 0, failed: 0, skipped: 0, tests: [] };

async function test(name, fn) {
    try {
        const result = await fn();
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

console.log('\n🔄 UPDATE MODULE TESTS\n');

async function main() {

await test('update module loads', () => {
    const update = require(path.join(ROOT, 'lib', 'update'));
    return { success: !!update };
});

await test('update has getVersion function', () => {
    const update = require(path.join(ROOT, 'lib', 'update'));
    return { success: typeof update.getVersion === 'function' };
});

await test('update has compareVersions function', () => {
    const update = require(path.join(ROOT, 'lib', 'update'));
    return { success: typeof update.compareVersions === 'function' };
});

await test('update has CURRENT_VERSION', () => {
    const update = require(path.join(ROOT, 'lib', 'update'));
    return { success: typeof update.CURRENT_VERSION === 'string' };
});

await test('update has checkForUpdate function', () => {
    const update = require(path.join(ROOT, 'lib', 'update'));
    return { success: typeof update.checkForUpdate === 'function' };
});

await test('update has getLatestRelease function', () => {
    const update = require(path.join(ROOT, 'lib', 'update'));
    return { success: typeof update.getLatestRelease === 'function' };
});

await test('update has getLayerStatus function', () => {
    const update = require(path.join(ROOT, 'lib', 'update'));
    return { success: typeof update.getLayerStatus === 'function' };
});

await test('update getStatus returns current version', () => {
    const update = require(path.join(ROOT, 'lib', 'update'));
    const status = update.getStatus();
    return { success: status && status.currentVersion === update.CURRENT_VERSION };
});

await test('update getLayerStatus returns update layer', () => {
    const update = require(path.join(ROOT, 'lib', 'update'));
    const layer = update.getLayerStatus();
    return { success: layer && layer.type === 'update' };
});

await test('update has getStatus function', () => {
    const update = require(path.join(ROOT, 'lib', 'update'));
    return { success: typeof update.getStatus === 'function' };
});

await test('update has isOperationAllowed function', () => {
    const update = require(path.join(ROOT, 'lib', 'update'));
    return { success: typeof update.isOperationAllowed === 'function' };
});

// ============================================
// MULTIBRAIN STACK TESTS
// ============================================

console.log('\n📚 STACK SUPPORT TESTS\n');

await test('update has getStackUpdateStatus function', () => {
    const update = require(path.join(ROOT, 'lib', 'update'));
    return { success: typeof update.getStackUpdateStatus === 'function' };
});

await test('update has getStackVersions function', () => {
    const update = require(path.join(ROOT, 'lib', 'update'));
    return { success: typeof update.getStackVersions === 'function' };
});

await test('getStackUpdateStatus returns object with source stack', async () => {
    const update = require(path.join(ROOT, 'lib', 'update'));
    // checkForUpdate() is async, so the aggregate is too - awaiting is the
    // contract now (a sync call handed back per-brain Promises).
    const status = await update.getStackUpdateStatus();
    return { success: status && status.source === 'stack' };
});

await test('getStackVersions returns object with source stack', () => {
    const update = require(path.join(ROOT, 'lib', 'update'));
    const versions = update.getStackVersions();
    return { success: versions && versions.source === 'stack' };
});

    console.log('\n--- RESULTS ---\n');
    console.log(`  Passed:  ${results.passed}`);
    console.log(`  Failed:  ${results.failed}`);
    process.exit(results.failed > 0 ? 1 : 0);
}

main().catch(e => { console.error('harness error:', e); process.exit(1); });