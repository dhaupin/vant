#!/usr/bin/env node
/**
 * VAF Module Unit Tests
 */

const path = require('path');
const ROOT = path.resolve(__dirname, '..');

const results = { passed: 0, failed: 0, skipped: 0, tests: [] };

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

console.log('\n🛡️  VAF MODULE TESTS\n');

// ============================================
// LOAD
// ============================================

test('vaf module loads', () => {
    const vaf = require(path.join(ROOT, 'lib', 'vaf'));
    return { success: !!vaf };
});

// Regression (audit vaf C1, 2026-09-22): _loadBlockedIPs() called audit.info()
// while vaf's own `audit` was a plain function — a valid .circuit-vaf.json
// crashed the ENTIRE vaf module at require time. Happy path (no blocklist
// file) masked it. A fresh child process gives us a clean module graph.
test('vaf loads with blocked-IPs file present (audit C1 regression)', () => {
    const fs = require('fs');
    const { execFileSync } = require('child_process');
    const blockedFile = path.join(ROOT, '.circuit-vaf.json');
    const planted = JSON.stringify({
        '203.0.113.9': { until: Date.now() + 60000, reason: 'vaf-test' }
    });
    const existed = fs.existsSync(blockedFile);
    if (!existed) fs.writeFileSync(blockedFile, planted, 'utf8');
    try {
        execFileSync(process.execPath, [
            '-e',
            'const vaf = require(process.argv[1]);' +
            'if (typeof vaf.check !== "function") throw new Error("vaf exports broken");',
            path.join(ROOT, 'lib', 'vaf.js')
        ], { cwd: ROOT, timeout: 15000 });
        return { success: true };
    } catch (e) {
        return { success: false, error: (e.message || 'require crashed').split('\n')[0] };
    } finally {
        if (!existed) { try { fs.unlinkSync(blockedFile); } catch (e) {} }
    }
});

test('vaf has validateString function', () => {
    const vaf = require(path.join(ROOT, 'lib', 'vaf'));
    return { success: typeof vaf.validateString === 'function' };
});

test('vaf has check function', () => {
    const vaf = require(path.join(ROOT, 'lib', 'vaf'));
    return { success: typeof vaf.check === 'function' };
});

test('vaf has sanitize function', () => {
    const vaf = require(path.join(ROOT, 'lib', 'vaf'));
    return { success: typeof vaf.sanitize === 'function' };
});

test('vaf has middleware function', () => {
    const vaf = require(path.join(ROOT, 'lib', 'vaf'));
    return { success: typeof vaf.middleware === 'function' };
});

test('vaf has getStatus function', () => {
    const vaf = require(path.join(ROOT, 'lib', 'vaf'));
    return { success: typeof vaf.getStatus === 'function' };
});

test('vaf has isOperationAllowed function', () => {
    const vaf = require(path.join(ROOT, 'lib', 'vaf'));
    return { success: typeof vaf.isOperationAllowed === 'function' };
});

// ============================================
// SUMMARY
// Multibrain tests
test('vaf has getBrainVafConfig function', () => {
    const vaf = require(path.join(ROOT, 'lib', 'vaf'));
    return { success: typeof vaf.getBrainVafConfig === 'function' };
});

test('vaf has setBrainVafConfig function', () => {
    const vaf = require(path.join(ROOT, 'lib', 'vaf'));
    return { success: typeof vaf.setBrainVafConfig === 'function' };
});

// Stack tests
test('vaf has getStackVafConfigs function', () => {
    const vaf = require(path.join(ROOT, 'lib', 'vaf'));
    return { success: typeof vaf.getStackVafConfigs === 'function' };
});

test('getStackVafConfigs returns object with source stack', () => {
    const vaf = require(path.join(ROOT, 'lib', 'vaf'));
    const result = vaf.getStackVafConfigs();
    return { success: result && result.source === 'stack' };
});

// ============================================
// SCAN COST (perf): a clean input is scanned ONCE per pattern
// ============================================

test('checkContent scans clean (non-encoded) input once per pattern', () => {
    const vaf = require(path.join(ROOT, 'lib', 'vaf'));
    const patterns = new Set(vaf.getConfig('DANGEROUS_PATTERNS'));
    const realTest = RegExp.prototype.test;
    let calls = 0;
    RegExp.prototype.test = function (s) { if (patterns.has(this)) calls++; return realTest.call(this, s); };
    let out;
    try { out = vaf.checkContent('an ordinary sentence about agents and memory'); }
    finally { RegExp.prototype.test = realTest; }
    return { success: out.blocked === false && calls === patterns.size, error: 'pattern tests: ' + calls + ' (want ' + patterns.size + ')' };
});

test('checkContent still scans the ORIGINAL when decoding changed it', () => {
    const vaf = require(path.join(ROOT, 'lib', 'vaf'));
    // decoded '{{\n}}' slips past /\{\{.*\}\}/ ('.' stops at \n); the raw form does not
    const out = vaf.checkContent('{{%0A}}');
    return { success: out.blocked === true && out.decoded === undefined, error: JSON.stringify(out) };
});

test('checkContent re-scans with a stateful (g) pattern even when nothing decoded', () => {
    const vaf = require(path.join(ROOT, 'lib', 'vaf'));
    const saved = vaf.getConfig('DANGEROUS_PATTERNS');
    const sticky = /zz/g;
    sticky.lastIndex = 5; // first test starts past the match and fails (resetting lastIndex)
    vaf.setConfig('DANGEROUS_PATTERNS', [sticky]);
    let out;
    try { out = vaf.checkContent('zz--------'); }
    finally { vaf.setConfig('DANGEROUS_PATTERNS', saved); }
    return { success: out.blocked === true, error: JSON.stringify(out) };
});

test('checkPathTraversal answers the same for clean and encoded traversal', () => {
    const vaf = require(path.join(ROOT, 'lib', 'vaf'));
    const clean = vaf.checkPathTraversal('models/public/vant/identity.md');
    const enc = vaf.checkPathTraversal('models%2f..%2fsecret');
    return { success: clean.blocked === false && enc.blocked === true, error: JSON.stringify({ clean, enc }) };
});

// ============================================

console.log('\n--- RESULTS ---\n');
console.log(`  Passed:  ${results.passed}`);
console.log(`  Failed:  ${results.failed}`);
console.log(`  Total:   ${results.passed + results.failed}`);

process.exit(results.failed > 0 ? 1 : 0);