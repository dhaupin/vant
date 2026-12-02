#!/usr/bin/env node
/**
 * Consensus Module Unit Tests
 */

const path = require('path');
const ROOT = path.resolve(__dirname, '..');
// A suite that writes protocol state must not write the operator's live
// brain: mint a throwaway one and point every pinned path at it.
const BRAIN = require('./scratch-brain').scratchBrain('consensus-' + Date.now().toString(36));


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

console.log('\n💨 CONSENSUS MODULE TESTS\n');

// ============================================
// LOAD
// ============================================

test('consensus module loads', () => {
    const consensus = require(path.join(ROOT, 'lib', 'consensus'));
    return { success: !!consensus };
});

// ============================================
// EXPORTS
// ============================================

test('consensus has vote function', () => {
    const consensus = require(path.join(ROOT, 'lib', 'consensus'));
    return { success: typeof consensus.vote === 'function' };
});

test('consensus has tally function', () => {
    const consensus = require(path.join(ROOT, 'lib', 'consensus'));
    return { success: typeof consensus.tally === 'function' };
});

test('consensus has getLayerStatus function', () => {
    const consensus = require(path.join(ROOT, 'lib', 'consensus'));
    return { success: typeof consensus.getLayerStatus === 'function' };
});

// ============================================
// MULTIBRAIN TESTS
// ============================================

test('consensus has getBrainConsensusConfig function', () => {
    const consensus = require(path.join(ROOT, 'lib', 'consensus'));
    return { success: typeof consensus.getBrainConsensusConfig === 'function' };
});

test('consensus has setBrainConsensusConfig function', () => {
    const consensus = require(path.join(ROOT, 'lib', 'consensus'));
    return { success: typeof consensus.setBrainConsensusConfig === 'function' };
});

// Stack tests
test('consensus has getStackConsensusConfigs function', () => {
    const consensus = require(path.join(ROOT, 'lib', 'consensus'));
    return { success: typeof consensus.getStackConsensusConfigs === 'function' };
});

test('getStackConsensusConfigs returns object with source stack', () => {
    const consensus = require(path.join(ROOT, 'lib', 'consensus'));
    const result = consensus.getStackConsensusConfigs();
    return { success: result && result.source === 'stack' };
});

// checksum() passed the voter ids as a JSON.stringify REPLACER array, which
// whitelists keys at every depth: topic/threshold/votes/deadline were all
// dropped, so every ledger hashed "{}" -- one constant for every topic and
// every vote count.
async function checksumCoversLedger() {
    const consensus = require(path.join(ROOT, 'lib', 'consensus'));
    const s = Date.now().toString(36);
    const opts = { ballot: ['yes', 'no'], minQuorum: 5, requireRegistry: false, useTrustWeight: false };
    await consensus.create('ck-a-' + s, opts);
    await consensus.create('ck-b-' + s, opts);
    const empty = consensus.checksum('ck-a-' + s).checksum;
    await consensus.vote('ck-a-' + s, 'yes', 'ck-agent-1', { requireRegistry: false });
    const oneVote = consensus.checksum('ck-a-' + s).checksum;
    const other = consensus.checksum('ck-b-' + s).checksum;
    if (empty === oneVote) return { error: 'checksum did not change when a vote was cast' };
    if (empty === other) return { error: 'two different topics share one checksum' };
    if (consensus.checksum('ck-a-' + s).checksum !== oneVote) return { error: 'checksum not deterministic' };
    return { success: true };
}

(async () => {
    try {
        const r = await checksumCoversLedger();
        if (r.success) { results.passed++; console.log('  ✓ checksum() covers topic and votes'); }
        else { results.failed++; console.log('  ✗ checksum() covers topic and votes: ' + r.error); }
    } catch (e) {
        results.failed++;
        console.log('  ✗ checksum() covers topic and votes: ' + e.message);
    }

    // ============================================
    // SUMMARY
    // ============================================

    console.log('\n--- RESULTS ---\n');
    console.log(`  Passed:  ${results.passed}`);
    console.log(`  Failed:  ${results.failed}`);
    console.log(`  Total:   ${results.passed + results.failed}`);

    process.exit(results.failed > 0 ? 1 : 0);
})();
