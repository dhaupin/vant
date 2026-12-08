#!/usr/bin/env node
/**
 * Forum Module Unit Tests
 * Tests for forum (discussion) functionality with multibrain support
 * 
 * Run: node tests/forum.test.js
 */

const path = require('path');
const fs = require('fs');
const ROOT = path.resolve(__dirname, '..');
// A suite that writes protocol state must not write the operator's live
// brain: mint a throwaway one and point every pinned path at it.
require('./scratch-brain').scratchBrain('forum-' + Date.now().toString(36));


const results = { passed: 0, failed: 0, skipped: 0, tests: [] };

function test(name, fn) {
    try {
        const result = fn();
        if (result === true || (result && result.success)) {
            results.passed++;
            results.tests.push({ name, status: 'passed' });
            console.log(`  ✓ ${name}`);
        } else {
            results.failed++;
            results.tests.push({ name, status: 'failed', error: result.error || 'assertion failed' });
            console.log(`  ✗ ${name}: ${result.error || 'assertion failed'}`);
        }
    } catch (e) {
        results.failed++;
        results.tests.push({ name, status: 'failed', error: e.message });
        console.log(`  ✗ ${name}: ${e.message}`);
    }
}

// 0.8.6: async test support. Mirrors storage.test.js pattern.
const _asyncTests = [];
function asyncTest(name, fn) {
    _asyncTests.push({ name, fn });
}

async function _runAsyncTests() {
    for (const t of _asyncTests) {
        try {
            const result = await t.fn();
            if (result === true || (result && result.success)) {
                results.passed++;
                results.tests.push({ name: t.name, status: 'passed' });
                console.log(`  ✓ ${t.name}`);
            } else {
                results.failed++;
                results.tests.push({ name: t.name, status: 'failed', error: result?.error || 'assertion failed' });
                console.log(`  ✗ ${t.name}: ${result?.error || 'assertion failed'}`);
            }
        } catch (e) {
            results.failed++;
            results.tests.push({ name: t.name, status: 'failed', error: e.message });
            console.log(`  ✗ ${t.name}: ${e.message}`);
        }
    }
}

async function _printResults() {
    await _runAsyncTests();
    console.log('\n--- RESULTS ---\n');
    console.log(`  Passed:  ${results.passed}`);
    console.log(`  Failed:  ${results.failed}`);
    console.log(`  Skipped: ${results.skipped}`);
    console.log(`  Total:   ${results.passed + results.failed + results.skipped}`);

    if (results.failed > 0) {
        console.log('\nFailed tests:');
        results.tests.filter(t => t.status === 'failed').forEach(t => {
            console.log(`  - ${t.name}: ${t.error}`);
        });
        process.exit(1);
    } else {
        console.log('\n✓ All tests passed!\n');
        process.exit(0);
    }
}

console.log('\n💬 FORUM MODULE TESTS\n');

// Test 1: Module loads
test('forum module loads', () => {
    const forum = require(path.join(ROOT, 'lib', 'forum'));
    return { success: !!forum };
});

// Test 2: Has Forum class
test('forum has Forum class', () => {
    const forum = require(path.join(ROOT, 'lib', 'forum'));
    return { success: !!forum.Forum };
});

// Test 3: Has list function
test('forum has list function', () => {
    const forum = require(path.join(ROOT, 'lib', 'forum'));
    return { success: typeof forum.list === 'function' };
});

// Test 4: Has get function
test('forum has get function', () => {
    const forum = require(path.join(ROOT, 'lib', 'forum'));
    return { success: typeof forum.get === 'function' };
});

// Test 5: Has save function
test('forum has save function', () => {
    const forum = require(path.join(ROOT, 'lib', 'forum'));
    return { success: typeof forum.save === 'function' };
});

// Test 6: Has load function
test('forum has load function', () => {
    const forum = require(path.join(ROOT, 'lib', 'forum'));
    return { success: typeof forum.load === 'function' };
});

// Test 7: Has publish function
test('forum has publish function', () => {
    const forum = require(path.join(ROOT, 'lib', 'forum'));
    return { success: typeof forum.publish === 'function' };
});

// Test 8: Has message function
test('forum has message function', () => {
    const forum = require(path.join(ROOT, 'lib', 'forum'));
    return { success: typeof forum.message === 'function' };
});

// Test 9: Has vote function
test('forum has vote function', () => {
    const forum = require(path.join(ROOT, 'lib', 'forum'));
    return { success: typeof forum.vote === 'function' };
});

// Test 10: Has status function
test('forum has status function', () => {
    const forum = require(path.join(ROOT, 'lib', 'forum'));
    return { success: typeof forum.status === 'function' };
});

// ============================================
// MULTIBRAIN TESTS
// ============================================

console.log('\n🧠 MULTIBRAIN TESTS\n');

// Test 11: forum integrates with brain module
test('forum integrates with brain module', () => {
    const _forum = require(path.join(ROOT, 'lib', 'forum'));
    const brain = require(path.join(ROOT, 'lib', 'brain'));
    
    const currentBrain = brain.currentBrain();
    const stack = brain.getStack();
    
    return { success: !!currentBrain && Array.isArray(stack) };
});

// Test 12: forum has loadFromBrain function
test('forum has loadFromBrain function', () => {
    const forum = require(path.join(ROOT, 'lib', 'forum'));
    return { success: typeof forum.loadFromBrain === 'function' };
});

// Test 13: forum has saveToBrain function
test('forum has saveToBrain function', () => {
    const forum = require(path.join(ROOT, 'lib', 'forum'));
    return { success: typeof forum.saveToBrain === 'function' };
});

// ============================================
// STACK SUPPORT TESTS
// ============================================

console.log('\n📚 STACK SUPPORT TESTS\n');

// Test 14: forum uses getBrainPath
test('forum uses getBrainPath', () => {
    const brain = require(path.join(ROOT, 'lib', 'brain'));
    const brainPath = brain.getBrainPath();
    return { success: !!brainPath };
});

// Test 15: forum can use brain context
test('forum can use brain context', () => {
    const brain = require(path.join(ROOT, 'lib', 'brain'));
    const currentBrain = brain.currentBrain();
    
    // Forum should work with current brain context
    return { success: !!currentBrain };
});

// Test 16: forum has getStackForumStatus
test('forum has getStackForumStatus function', () => {
    const forum = require(path.join(ROOT, 'lib', 'forum'));
    return { success: typeof forum.getStackForumStatus === 'function' };
});

// Test 17: forum has listStackIntersections function
test('forum has listStackIntersections function', () => {
    const forum = require(path.join(ROOT, 'lib', 'forum'));
    return { success: typeof forum.listStackIntersections === 'function' };
});

// Test 18: getStackForumStatus returns object with source stack
test('getStackForumStatus returns object with source stack', () => {
    const forum = require(path.join(ROOT, 'lib', 'forum'));
    const status = forum.getStackForumStatus();
    return { success: status && status.source === 'stack' };
});

// Test 19: listStackIntersections returns array
test('listStackIntersections returns array', () => {
    const forum = require(path.join(ROOT, 'lib', 'forum'));
    const intersections = forum.listStackIntersections();
    return { success: Array.isArray(intersections) };
});

// ==================== 0.8.6 T6 ====================

test('forum has unpublish method', () => {
    const forum = require(path.join(ROOT, 'lib', 'forum'));
    return { success: typeof forum.unpublish === 'function' };
});

test('forum source has a capability gate in unpublish', () => {
    // (round 62) This pin used to assert the literal `sandbox.canWrite` probe -
    // the STATIC verdict, false on every stock install and sudo-blind. The
    // unpublish gate now asks lib/gate.js, so the pin targets that seam.
    const src = fs.readFileSync(path.join(ROOT, 'lib', 'forum.js'), 'utf8');
    const hasUnpublish = src.includes('async unpublish(');
    const hasGateCheck = /async unpublish\([^)]*\)\s*\{[\s\S]{0,1200}checkCapability\(\s*'canWrite'/.test(src);
    return {
        success: hasUnpublish && hasGateCheck,
        error: !hasUnpublish ? 'no unpublish method' : !hasGateCheck ? 'no gate checkCapability(canWrite) in unpublish' : null
    };
});

asyncTest('forum unpublish blocks when sandbox denies write', async () => {
    // (round 62) A cache-injected fake sandbox export no longer reaches the
    // verdict: unpublish asks lib/gate.js, which asks the REAL defaultSandbox
    // (a foreign module export is refused as unusable, not obeyed). Configure
    // the real posture instead, exactly as an operator would.
    const forumPath = path.join(ROOT, 'lib', 'forum.js');
    const sb = require(path.join(ROOT, 'lib', 'sandbox')).defaultSandbox;
    const was = { caps: { ...sb.capabilities }, flag: sb._explicitlyConfigured, agent: sb.agentId };
    delete require.cache[forumPath];
    try {
        sb.agentId = 'forum-test-no-sudo-task';
        sb.setCapabilities({ canWrite: false });
        const forum = require(forumPath);
        const result = await forum.unpublish('PUB-NONEXISTENT');
        return {
            success: result && result.unpublished === false && result.reason === 'sandbox_write_denied',
            error: result ? `got: ${JSON.stringify(result)}` : 'no result'
        };
    } finally {
        sb.capabilities = { ...was.caps };
        sb._explicitlyConfigured = was.flag;
        sb.agentId = was.agent;
        delete require.cache[forumPath];
    }
});

asyncTest('forum unpublish returns not_found for missing barcode', async () => {
    // (round 62) No fake sandbox export: the untouched default posture allows
    // (allow-with-advisory), so a missing barcode must answer not_found.
    const forumPath = path.join(ROOT, 'lib', 'forum.js');
    const forum = require(forumPath);
    const result = await forum.unpublish('PUB-DOES-NOT-EXIST');
    return {
        success: result && result.unpublished === false && result.reason === 'not_found',
        error: result ? `got: ${JSON.stringify(result)}` : 'no result'
    };
});

// (QC pass-202) publish() had NO length caps: a hostile 5MB body was
// accepted whole into the publications Map + brain.write() (verified
// live before the fix). Typed caps matching market.js's 64KB skill
// payload cap now fail closed before any state mutation.
asyncTest('forum publish caps: empty/oversize title refused typed (E_FORUM_TITLE)', async () => {
    const forumPath = path.join(ROOT, 'lib', 'forum.js');
    const sandboxPath = path.join(ROOT, 'lib', 'sandbox.js');
    const originalSandbox = require.cache[sandboxPath];
    delete require.cache[sandboxPath];
    require.cache[sandboxPath] = {
        id: sandboxPath, filename: sandboxPath, loaded: true,
        exports: { canWrite: () => true, canRead: () => true }
    };
    delete require.cache[forumPath];
    const forum = require(forumPath);
    try {
        const empty = await forum.publish('', 'body');
        const oversize = await forum.publish('t'.repeat(250), 'body');
        const ok = await forum.publish('caps-boundary', 'x'.repeat(190));
        return {
            success: empty && empty.published === false && empty.code === 'E_FORUM_TITLE'
                && oversize && oversize.published === false && oversize.code === 'E_FORUM_TITLE'
                && ok && ok.published === true,
            error: `got: ${JSON.stringify({ empty, oversize, ok: ok && ok.published })}`
        };
    } finally {
        delete require.cache[forumPath];
        if (originalSandbox) require.cache[sandboxPath] = originalSandbox;
    }
});

asyncTest('forum publish caps: empty/oversize body refused typed (E_FORUM_CONTENT), no 5MB sink', async () => {
    const forumPath = path.join(ROOT, 'lib', 'forum.js');
    const sandboxPath = path.join(ROOT, 'lib', 'sandbox.js');
    const originalSandbox = require.cache[sandboxPath];
    delete require.cache[sandboxPath];
    require.cache[sandboxPath] = {
        id: sandboxPath, filename: sandboxPath, loaded: true,
        exports: { canWrite: () => true, canRead: () => true }
    };
    delete require.cache[forumPath];
    const forum = require(forumPath);
    try {
        const empty = await forum.publish('caps-probe', '   ');
        const oversize = await forum.publish('caps-probe', 'B'.repeat(70000));
        const exactly64k = await forum.publish('caps-boundary', 'B'.repeat(65536));
        return {
            success: empty && empty.published === false && empty.code === 'E_FORUM_CONTENT'
                && oversize && oversize.published === false && oversize.code === 'E_FORUM_CONTENT'
                && exactly64k && exactly64k.published === true,
            error: `got: ${JSON.stringify({ empty, oversize, exactly: exactly64k && exactly64k.published })}`
        };
    } finally {
        delete require.cache[forumPath];
        if (originalSandbox) require.cache[sandboxPath] = originalSandbox;
    }
});

// ============================================
// SUMMARY
// ============================================

_printResults();
