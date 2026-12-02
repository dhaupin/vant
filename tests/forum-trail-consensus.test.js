#!/usr/bin/env node
/**
 * Forum decision trail ↔ consensus pins.
 *
 * A thread can be linked to a consensus topic that was decided OUTSIDE the
 * forum vote flow (consensus.vote from a peer, a remote ballot, a CLI run).
 * exportTrail read the ledger for votes and status but answered
 * `outcome: null` / `decision: null` for a ledger it had just reported as
 * `passed` — the trail could not name the decision it was carrying.
 *
 * The ledger is the same source of truth the votes came from, so the trail
 * derives the outcome from it (consensus.tally's winner) when no formal
 * forum decision record exists.
 */
const path = require('path');
const assert = require('assert');
const ROOT = path.resolve(__dirname, '..');
require('./scratch-brain').scratchBrain('forum-trail-' + Date.now().toString(36));

require(path.join(ROOT, 'lib', 'sandbox.js')).defaultSandbox.setCapabilities({
    canRead: true, canWrite: true, canNetwork: true, canExec: true
});
const consensus = require(path.join(ROOT, 'lib', 'consensus'));

let pass = 0, fail = 0;
async function test(name, fn) {
    try { await fn(); console.log('  \u2713 ' + name); pass++; }
    catch (e) { console.log('  \u2717 ' + name + ': ' + e.message); fail++; }
}

(async () => {
    console.log('\n\ud83e\uddf5 FORUM TRAIL ↔ CONSENSUS\n');
    const topic = 'trail-topic-' + Date.now().toString(36);
    // create/vote are lock-wrapped: they resolve the verdict (a PROMISE).
    await consensus.create(topic, { ballot: ['yes', 'no'], minQuorum: 1, useTrustWeight: false, requireRegistry: false });
    await consensus.vote(topic, 'yes', 'agent-a');
    const t = consensus.tally(topic);

    // The forum loads AFTER the decision — the real-world shape: a node
    // votes (locally or by a synced/remote ballot) and only later opens the
    // thread that discusses it. No decision event reached this module.
    const forum = require(path.join(ROOT, 'lib', 'forum'));

    const pub = await forum.publish('Charter debate', 'body of the proposal', {});
    const thread = pub && pub.publication && pub.publication.id;
    const link = forum.linkThreadToVote(thread, topic, { author: 'agent-a', proposal: 'charter' });
    const trail = forum.exportTrail(thread);

    await test('the ledger really passed (control)', async () => {
        assert.strictEqual(t.status, 'passed');
        assert(link && link.ok, 'link failed: ' + JSON.stringify(link));
        assert(trail && trail.ok, 'trail failed: ' + JSON.stringify(trail));
        assert.strictEqual(trail.ledgerStatus, 'passed');
    });

    await test('the trail names the winning outcome of a passed ledger', async () => {
        assert.strictEqual(trail.outcome, 'yes',
            'trail reported outcome ' + JSON.stringify(trail.outcome) + ' for a passed ledger');
    });

    await test('the trail ledger block carries the winner alongside its status', async () => {
        const raw = forum.threadDecisionTrail(thread);
        assert(raw.ledger && raw.ledger.winner === 'yes',
            'ledger block has no winner: ' + JSON.stringify(raw.ledger));
    });

    console.log('\n=== forum trail: ' + pass + ' passed, ' + fail + ' failed ===\n');
    process.exit(fail ? 1 : 0);
})().catch((e) => { console.error('FATAL', e); process.exit(1); });
