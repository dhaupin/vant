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
 *   R7 R8 R9 grade DURABILITY, not the happy path: R7 restarts the process and
 *   proves the vote gate answers from the persisted quarantine, R8 runs two
 *   writer processes through a shared barrier and proves the round stamp is
 *   serialized (two distinct rounds, linked), and R9 proves a release the
 *   store did not confirm cannot open voting. Measured against the pre-fix
 *   tree, the BEHAVIOURAL pins are R7c (a fresh process let the ballot in),
 *   R8b/R8c (both writers minted round 1; the store held no chain) and
 *   R9a/R9c (an unknown-node release answered `released:false` but opened
 *   voting). R7a/R7b, R8a, R9b and R9d are controls that hold both ways.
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

async function testRestartGate() {
    console.log('\nR7 — a restart cannot open a quarantined topic');
    const topic = 'resync-restart';
    await createTopic(topic);
    consensus.recordRound(topic, NODE_B);
    const fork = remoteRound(topic, NODE_A, 1, null, { other: 'restart' });
    const out = consensus.resync([fork]);
    ok('R7a the fork blocks voting in this process',
        out.verdict === 'diverged' && (consensus.resyncStatus(topic) || {}).status === 'blocked',
        JSON.stringify(out));

    // Simulate a restart in-process: empty the gate cache and drop the
    // manifest module's in-memory copy. The vote gate must still answer
    // BLOCKED, because its source is the dated row on disk.
    // Both seams are post-fix only: guard them so a pre-fix run reaches the
    // assertion below (a clean red) instead of dying on a missing function.
    if (typeof consensus._resetResyncGates === 'function') consensus._resetResyncGates();
    if (typeof manifests._reload === 'function') manifests._reload();
    ok('R7b the gate is answered by the durable record, not the cache',
        (consensus.resyncStatus(topic) || {}).reason === 'fork@round-1',
        JSON.stringify(consensus.resyncStatus(topic)));

    // The strongest form: a fresh process that never saw the fork.
    const { runNode } = require('./_child');
    const script = `
      const C = require(${JSON.stringify(path.join(ROOT, 'lib', 'consensus.js'))});
      C.vote(${JSON.stringify(topic)}, 'yes', 'agent-restart')
        .then((v) => console.log('VERDICT:' + JSON.stringify({ code: v && v.code })))
        .catch((e) => console.log('VERDICT:THROW:' + (e && e.message)));
    `;
    const childOut = await runNode(script, { cwd: ROOT, timeoutMs: 30000, label: 'resync-restart' });
    ok('R7c a fresh process still refuses the ballot with E_RESYNC_REQUIRED',
        /VERDICT:.*E_RESYNC_REQUIRED/.test(childOut), childOut.trim());
}

async function testConcurrentRecord() {
    console.log('\nR8 — two writer processes cannot mint the same round');
    const topic = 'resync-concurrent';
    await createTopic(topic);

    // The barrier is a pair of files, not a delay: each child hydrates and
    // announces it, then waits for the peer. Both are then past their stale
    // read at the same moment — the window the lock must close.
    const fs = require('fs');
    const os = require('os');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vant-resync-'));
    const readyA = path.join(dir, 'a.ready');
    const readyB = path.join(dir, 'b.ready');
    const { runNode } = require('./_child');
    const child = (me, other, node) => `
      const fs = require('fs');
      const C = require(${JSON.stringify(path.join(ROOT, 'lib', 'consensus.js'))});
      C.get(${JSON.stringify(topic)});            // hydrate the ledger + manifests
      fs.writeFileSync(${JSON.stringify(me)}, '1');
      const until = Date.now() + 20000;
      while (!fs.existsSync(${JSON.stringify(other)})) {
          if (Date.now() > until) { console.log('BARRIER_TIMEOUT'); process.exit(3); }
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
      }
      const out = C.recordRound(${JSON.stringify(topic)}, ${JSON.stringify(node)});
      console.log('ROUND:' + JSON.stringify(out.error ? out : { round: out.manifest.round }));
    `;
    let outA;
    let outB;
    try {
        [outA, outB] = await Promise.all([
            runNode(child(readyA, readyB, NODE_A), { cwd: ROOT, timeoutMs: 30000, label: 'resync-writer-a' }),
            runNode(child(readyB, readyA, NODE_B), { cwd: ROOT, timeoutMs: 30000, label: 'resync-writer-b' })
        ]);
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
    ok('R8a both writers reported a round',
        /ROUND:\{"round":/.test(outA) && /ROUND:\{"round":/.test(outB),
        outA.trim() + ' / ' + outB.trim());
    ok('R8b the two writers minted different rounds',
        /"round":1\}/.test(outA + outB) && /"round":2\}/.test(outA + outB),
        outA.trim() + ' / ' + outB.trim());

    if (typeof manifests._reload === 'function') manifests._reload();
    const chain = manifests.chainFor(topic);
    ok('R8c the store holds two linked rounds, not two round ones',
        chain.length === 2 && chain[0].round === 1 && chain[1].round === 2 && chain[1].prev === chain[0].digest,
        JSON.stringify(chain.map((m) => ({ round: m.round, prev: (m.prev || '').slice(0, 8) }))));
}

async function testReleaseUnknown() {
    console.log('\nR9 — a release the store did not confirm cannot open voting');
    const topic = 'resync-release-typo';
    await createTopic(topic);
    consensus.recordRound(topic, NODE_B);
    const fork = remoteRound(topic, NODE_A, 1, null, { other: 'typo' });
    consensus.resync([fork]);

    const bad = consensus.releaseResync(topic, 'node-typo');
    ok('R9a an unknown node is refused with a typed code',
        bad.released === false && bad.code === 'E_RESYNC_RELEASE_UNKNOWN', JSON.stringify(bad));
    ok('R9b the quarantine record still stands after the refusal',
        (manifests.quarantined(topic, NODE_A) || {}).reason === 'fork@round-1',
        JSON.stringify(manifests.quarantined(topic, NODE_A)));
    const vote = await consensus.vote(topic, 'yes', 'agent-typo');
    ok('R9c voting stays blocked after a refused release',
        vote && vote.code === 'E_RESYNC_REQUIRED', JSON.stringify(vote));

    const good = consensus.releaseResync(topic, NODE_A);
    ok('R9d the real release lifts the quarantine and opens the topic',
        good.released === true && manifests.quarantined(topic, NODE_A) === null &&
            consensus.resyncStatus(topic) === null, JSON.stringify(good));
}

async function main() {
    console.log('\n\u26a1 CONSENSUS RESYNC (round manifests) TESTS\n');
    await testCatchUp();
    await testPeerBehind();
    await testFork();
    await testBadSignature();
    await testBrokenChain();
    await testPersistedShape();
    await testRestartGate();
    await testConcurrentRecord();
    await testReleaseUnknown();
    console.log('');
    console.log(failed === 0 ? 'ALL PASS (' + passed + ' pins)' : failed + ' FAILED');
    process.exit(failed === 0 ? 0 : 1);
}

main().catch((e) => {
    console.error('SUITE ERROR:', e && e.stack ? e.stack : e);
    process.exit(1);
});
