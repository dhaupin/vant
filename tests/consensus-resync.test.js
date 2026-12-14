#!/usr/bin/env node
'use strict';
/**
 * Partition/rejoin reconciliation pins (vant#533)
 *
 * THE GAP. `lib/consensus.js` locks per topic and signs ballots; the agora
 * sync pulls ledgers. Neither answers "what did this node miss while it was
 * down". Two nodes could hold different views of one topic, and the merge
 * path adopted whichever snapshot arrived last — a fork presented as history,
 * with no record that a fork ever happened.
 *
 * The fix, measured here: a signed round-manifest chain per topic
 * (lib/round-manifest). A rejoining node exchanges its chain, the common
 * ancestor is found by round + digest, and:
 *   - a peer AHEAD of us, whose chain links to our head, is adopted (caught
 *     up), and voting opens again;
 *   - a peer at OUR round with a DIFFERENT digest is a fork: it is
 *     quarantined with a typed, dated reason, its rows are NOT adopted, and
 *     voting on that topic is blocked until an operator releases it;
 *   - a broken chain, a signature we cannot verify, or an unreadable local
 *     store is refused the same way (fail-closed).
 *
 * Pin shape, stated honestly:
 *   R1 R3 R4 R5 are BEHAVIOURAL — each fails if its enforcement seam (the
 *   adopt-after-ancestor path, the fork comparison, the signature verdict,
 *   the chain-link check) is removed. R2 is the opposite direction (our gate
 *   stays open when the PEER is behind), and R6 is a shape guard on the
 *   persisted record.
 *
 * Discrimination: run against the pre-fix tree (no lib/round-manifest.js,
 * no consensus.resync) and R1..R6 fail at the first call — the module had no
 * resync surface at all.
 *
 * Run: node tests/consensus-resync.test.js   (picked up by tests/run-all.js)
 */

const path = require('path');
const ROOT = path.resolve(__dirname, '..');
// Protocol state (agent keys, manifests) must never touch the operator's brain.
require('./scratch-brain').scratchBrain('consensus-resync-' + Date.now().toString(36));

const consensus = require(path.join(ROOT, 'lib', 'consensus.js'));
const manifests = require(path.join(ROOT, 'lib', 'round-manifest.js'));
const agentKeys = require(path.join(ROOT, 'lib', 'agent-keys.js'));

const NODE_A = 'node-a';
const NODE_B = 'node-b';

let passed = 0;
let failed = 0;

function ok(name, cond, detail) {
    if (cond) {
        passed++;
        console.log('  \u2713 ' + name);
        return;
    }
    failed++;
    console.log('  \u2717 ' + name + (detail === undefined ? '' : ' — ' + detail));
}

// Both nodes must be ENROLLED: a manifest is verified against the vetted
// public key, never against a key the peer brings with it.
for (const p of [NODE_A, NODE_B]) {
    agentKeys.ensure(p);
    agentKeys.enroll(p, agentKeys.publicKeyFor(p));
}

function createTopic(topic) {
    return consensus.create(topic, {
        ballot: ['yes', 'no'],
        minQuorum: 1,
        requireRegistry: false,
        useTrustWeight: false
    });
}

function remoteRound(topic, node, round, prev, view) {
    const out = manifests.mint(topic, {
        node,
        round,
        prev,
        digest: manifests.digestOf({ topic, round, view })
    });
    if (out.error) throw new Error('mint failed: ' + out.error);
    return out.manifest;
}

async function testCatchUp() {
    console.log('\nR1 — a node that missed rounds catches up and its vote counts');
    const topic = 'resync-catchup';
    await createTopic(topic);

    const own = consensus.recordRound(topic, NODE_B);
    ok('R1a this node publishes round 1 for the view it holds',
        !own.error && own.manifest.round === 1 && own.manifest.prev === null,
        JSON.stringify(own.error || own.manifest));

    const r2 = remoteRound(topic, NODE_A, 2, own.manifest.digest, { note: 'round two' });
    const r3 = remoteRound(topic, NODE_A, 3, r2.digest, { note: 'round three' });

    const out = consensus.resync([r3, r2]);
    ok('R1b the peer chain links to our head, so it is adopted (caught-up)',
        out.verdict === 'caught-up' && out.adopted === 2, JSON.stringify(out));
    ok('R1c our head is now the peer round, not a merged guess',
        manifests.headFor(topic).round === 3 && manifests.headFor(topic).digest === r3.digest,
        JSON.stringify(manifests.headFor(topic)));
    ok('R1d no gate is left on the topic', consensus.resyncStatus(topic) === null,
        JSON.stringify(consensus.resyncStatus(topic)));

    const vote = await consensus.vote(topic, 'yes', 'agent-a');
    ok('R1e the caught-up node casts a ballot and it is counted',
        !vote.error && vote.totalVotes === 1 && vote.status === 'passed' && consensus.hasVoted(topic, 'agent-a'),
        JSON.stringify(vote.error || { totalVotes: vote.totalVotes, status: vote.status }));
}

async function testPeerBehind() {
    console.log('\nR2 — a peer BEHIND us does not block our votes');
    const topic = 'resync-ahead';
    await createTopic(topic);
    const own = consensus.recordRound(topic, NODE_B);
    const r2 = remoteRound(topic, NODE_A, 2, own.manifest.digest, { note: 'two' });
    consensus.recordRound(topic, NODE_B); // round 2 locally, from our own head
    consensus.recordRound(topic, NODE_B); // round 3

    const out = consensus.resync([r2]);
    ok('R2a the older chain is reported ahead, not adopted',
        out.verdict === 'ahead' && manifests.headFor(topic).round === 3, JSON.stringify(out));
    const vote = await consensus.vote(topic, 'no', 'agent-b');
    ok('R2b our head is still the newer one and the vote counts',
        !vote.error && vote.totalVotes === 1, JSON.stringify(vote.error || { totalVotes: vote.totalVotes }));
}

async function testFork() {
    console.log('\nR3 — a fork at the same round quarantines the peer and blocks votes');
    const topic = 'resync-fork';
    await createTopic(topic);
    const own = consensus.recordRound(topic, NODE_B);

    // The peer advanced to the SAME round from a different view.
    const fork = remoteRound(topic, NODE_A, 1, null, { other: 'view' });
    const out = consensus.resync([fork]);
    ok('R3a the fork is detected at the shared round',
        out.verdict === 'diverged' && out.reason === 'fork@round-1', JSON.stringify(out));
    ok('R3b the peer is quarantined with the typed reason',
        (manifests.quarantined(topic, NODE_A) || {}).reason === 'fork@round-1',
        JSON.stringify(manifests.quarantined(topic, NODE_A)));
    ok('R3c our head was NOT replaced by the peer branch',
        manifests.headFor(topic).digest === own.manifest.digest,
        JSON.stringify(manifests.headFor(topic)));
    ok('R3d voting on the topic is blocked',
        (consensus.resyncStatus(topic) || {}).status === 'blocked',
        JSON.stringify(consensus.resyncStatus(topic)));

    const vote = await consensus.vote(topic, 'yes', 'agent-a');
    ok('R3e the blocked topic refuses a ballot with E_RESYNC_REQUIRED',
        vote && vote.code === 'E_RESYNC_REQUIRED', JSON.stringify(vote));

    const merge = consensus.mergeTopic(
        { topic, ballot: ['yes', 'no'], votes: { 'agent-z': { outcome: 'yes' } } },
        { node: NODE_A }
    );
    ok('R3f the quarantined node\'s snapshot is not merged and is named',
        merge.merged === false && merge.reason === 'quarantined' && merge.detail === 'fork@round-1',
        JSON.stringify(merge));

    const released = consensus.releaseResync(topic, NODE_A);
    ok('R3g an operator release lifts the quarantine and the gate',
        released.released === true && manifests.quarantined(topic, NODE_A) === null &&
            consensus.resyncStatus(topic) === null, JSON.stringify(released));
}

async function testBadSignature() {
    console.log('\nR4 — a manifest whose signature does not verify is refused');
    const topic = 'resync-forge';
    await createTopic(topic);
    const own = consensus.recordRound(topic, NODE_B);

    // Round 1's signature re-used on a rewritten round 2 row.
    const forged = {
        ...own.manifest,
        round: 2,
        prev: own.manifest.digest,
        digest: manifests.digestOf({ forged: true })
    };
    const out = consensus.resync([forged]);
    ok('R4a the rewrite is unverifiable, never adopted',
        out.verdict === 'unverifiable' && out.reason === 'bad-manifest-signature', JSON.stringify(out));
    ok('R4b the peer is quarantined for the forged row',
        (manifests.quarantined(topic, NODE_B) || {}).reason === 'bad-manifest-signature',
        JSON.stringify(manifests.quarantined(topic, NODE_B)));
    ok('R4c our head did not advance', manifests.headFor(topic).round === 1,
        JSON.stringify(manifests.headFor(topic)));
}

async function testBrokenChain() {
    console.log('\nR5 — a gap in the chain is refused, not spliced');
    const topic = 'resync-gap';
    await createTopic(topic);
    const own = consensus.recordRound(topic, NODE_B);

    const r2 = remoteRound(topic, NODE_A, 2, own.manifest.digest, { note: 'two' });
    const r5 = remoteRound(topic, NODE_A, 5, r2.digest, { note: 'five' });
    const out = consensus.resync([r2, r5]);
    ok('R5a the broken chain is a divergence with its own reason',
        out.verdict === 'diverged' && out.reason === 'broken-manifest-chain', JSON.stringify(out));
    ok('R5b nothing past our head was adopted', manifests.headFor(topic).round === 1,
        JSON.stringify(manifests.headFor(topic)));
}

async function testPersistedShape() {
    console.log('\nR6 — the quarantine record is dated and persisted for the audit trail');
    const all = manifests.quarantines();
    const fork = all.find((q) => q.topic === 'resync-fork' && q.node === NODE_A);
    ok('R6a the released fork is gone, but the other records carry a reason + timestamp',
        all.length > 0 && all.every((q) => typeof q.reason === 'string' && Number.isFinite(q.at)) &&
            fork === undefined,
        JSON.stringify(all));
}

async function main() {
    console.log('\n\u26a1 CONSENSUS RESYNC (round manifests) TESTS\n');
    await testCatchUp();
    await testPeerBehind();
    await testFork();
    await testBadSignature();
    await testBrokenChain();
    await testPersistedShape();
    console.log('');
    console.log(failed === 0 ? 'ALL PASS (' + passed + ' pins)' : failed + ' FAILED');
    process.exit(failed === 0 ? 0 : 1);
}

main().catch((e) => {
    console.error('SUITE ERROR:', e && e.stack ? e.stack : e);
    process.exit(1);
});
