#!/usr/bin/env node
/**
 * Tally-hash portability pins (pilot-mesh finding, pass 379).
 *
 * THE DEFECT: consensus's tally hash covered `unverifiedBallots` — a NODE-LOCAL
 * counter ("which ballots could THIS node cryptographically verify"). The
 * agora-sync transport verify compares the owner's stamped tally hash with the
 * asker's re-derived one, so in the migration window (a ballot from a principal
 * whose key is not enrolled on the asker) an HONEST pull reported
 * `verified:false`. The three-pod pilot measured it: the only differing field
 * between owner and asker was unverifiedBallots 0 vs 1.
 *
 * THE LAW: the hash covers the tally RESULT; local verification bookkeeping is
 * observability, not consensus. A real difference in the tally still changes
 * the hash (the control pin).
 *
 * Run: node tests/mesh-tally-portability.test.js
 */
const path = require('path');
const assert = require('assert');
const ROOT = path.resolve(__dirname, '..');
require('./scratch-brain').scratchBrain('mesh-tally-' + Date.now().toString(36));
require(path.join(ROOT, 'lib', 'sandbox.js')).defaultSandbox.setCapabilities({
    canRead: true, canWrite: true, canNetwork: true, canExec: true
});
const consensus = require(path.join(ROOT, 'lib', 'consensus'));

let pass = 0, fail = 0;
async function test(name, fn) {
    try { await fn(); console.log('  \u2713 ' + name); pass++; }
    catch (e) { console.log('  \u2717 ' + name + ': ' + e.message); fail++; }
}

const TALLY = {
    status: 'passed',
    totalVotes: 1,
    totalWeight: 0.5,
    counts: { yes: 0.5 },
    percentages: { yes: 0.5 },
    leading: 'yes',
    leadingPct: 0.5,
    deadline: 1796000000000,
    useTrustWeight: true
};

async function main() {
    console.log('\n\ud83d\udd78\ufe0f  MESH TALLY-HASH PORTABILITY\n');

    await test('a ballot the asker cannot verify does NOT change the tally hash', async () => {
        assert.strictEqual(
            consensus._hashTally(Object.assign({}, TALLY, { unverifiedBallots: 0 })),
            consensus._hashTally(Object.assign({}, TALLY, { unverifiedBallots: 1 })),
            'unverifiedBallots leaked into the hash projection');
    });

    await test('a real tally difference still changes the hash (control)', async () => {
        assert.notStrictEqual(
            consensus._hashTally(Object.assign({}, TALLY, { unverifiedBallots: 0 })),
            consensus._hashTally(Object.assign({}, TALLY, { totalVotes: 2, unverifiedBallots: 0 })),
            'the hash no longer covers the tally result');
        assert.notStrictEqual(
            consensus._hashTally(Object.assign({}, TALLY, { unverifiedBallots: 0 })),
            consensus._hashTally(Object.assign({}, TALLY, { status: 'open', unverifiedBallots: 0 })),
            'the hash no longer covers status');
    });

    await test('the live tally still SURFACES the unverified count', async () => {
        // create/vote take the per-topic lock and return a promise.
        const created = await consensus.create('tally-portability-topic', {
            ballot: ['yes', 'no'], minQuorum: 1, requireRegistry: false
        });
        assert(created && !created.error, 'create failed: ' + JSON.stringify(created));
        await consensus.vote('tally-portability-topic', 'yes', 'portability-agent');
        const t = consensus.tally('tally-portability-topic');
        assert.strictEqual(typeof t.unverifiedBallots, 'number',
            'the observability field must stay on the returned tally');
    });

    console.log(`\n=== mesh tally-hash portability: ${pass} passed, ${fail} failed ===\n`);
    process.exit(fail ? 1 : 0);
}

main().catch((e) => { console.error('FATAL', e); process.exit(1); });
