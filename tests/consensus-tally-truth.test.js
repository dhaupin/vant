#!/usr/bin/env node
/**
 * Consensus settlement truth (finding, 2026-12-04)
 *
 * The tally is where a topic becomes a DECISION, so every way it can answer
 * "decided" for a fact it does not actually have is a governance hole. Walking
 * the settlement internals beyond merge+tally found five, all pinned here:
 *
 *   T1  the ballot was validated at create and then thrown away, so ANY
 *       non-empty string was a legal vote (E_INVALID_OUTCOME now)
 *   T2  ...which meant a topic could resolve to a choice nobody was offered;
 *       an off-ballot outcome is VOID and can never be the winner
 *   T3  `percentages` divided the WEIGHTED count by the headcount, so a
 *       unanimous 2-voter topic read 0.5 (a share of neither)
 *   T4  an unvalidated trust score (NaN / negative / >1) silently froze the
 *       topic at 'open' or subtracted from its own side - the tally refuses
 *   T5  the expiry branch was unreachable whenever quorum was unmet, so an
 *       expired topic reported 'quorum' forever (expiry settles first)
 *   T6  a tie was broken by insertion order and reported as a "leading" side
 *   T7  an abstention (explicit or off-ballot) could LEAD and be resolved
 *
 * Every finding-shaped pin fails against the pre-fix lib/consensus.js; T8 is
 * the control that a clean tally still passes (a fix that over-tightens a real
 * majority would fail it). Run: node tests/consensus-tally-truth.test.js
 */

'use strict';

const assert = require('assert');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const consensus = require(path.join(ROOT, 'lib', 'consensus'));
const trust = require(path.join(ROOT, 'lib', 'trust'));

let passed = 0;
let failed = 0;
async function test(name, fn) {
    try {
        await fn();
        passed++;
        console.log('  \u2713 ' + name);
    } catch (e) {
        failed++;
        console.log('  \u2717 ' + name + ': ' + e.message);
    }
}

let seq = 0;
function topic(name) {
    seq++;
    return 'tally_' + name + '_' + Date.now().toString(36) + '_' + seq;
}

(async () => {
    console.log('\nconsensus-tally-truth');
    if (typeof consensus.clearState === 'function') await consensus.clearState();
    if (typeof trust.clearState === 'function') await trust.clearState();

    // ---- T1: the ballot is a contract -------------------------------------
    await test('T1: a vote for a choice the ledger never offered refuses (E_INVALID_OUTCOME)', async () => {
        const T = topic('ballot');
        const led = await consensus.create(T, { ballot: ['yes', 'no'], minQuorum: 2, requireRegistry: false, useTrustWeight: false });
        assert(!led.error, 'create failed: ' + JSON.stringify(led).slice(0, 120));
        assert.deepStrictEqual(led.ballot, ['yes', 'no'], 'the ballot must persist on the ledger, got ' + JSON.stringify(led.ballot));

        const bad = await consensus.vote(T, 'banana', 't1-voter', { requireRegistry: false });
        assert(bad && bad.code === 'E_INVALID_OUTCOME', 'off-ballot vote must refuse with E_INVALID_OUTCOME, got ' + JSON.stringify(bad));
        assert.strictEqual(consensus.tally(T).totalVotes, 0, 'a refused ballot must not be counted');

        const ok = await consensus.vote(T, 'yes', 't1-voter', { requireRegistry: false });
        assert(!ok.error, 'an on-ballot vote must still be accepted, got ' + JSON.stringify(ok).slice(0, 140));
    });

    // ---- T2: an off-ballot outcome can never win --------------------------
    await test('T2: an adopted ballot for an unoffered choice is void, never the winner', async () => {
        const T = topic('void');
        // A wire snapshot: the ledger offers yes/no, one ballot says "banana"
        // (an adopted legacy vote), one says yes. The peer signature is null, so
        // an un-enrolled principal is adopted as unverified, not dropped.
        const merged = consensus.mergeTopic({
            topic: T,
            ballot: ['yes', 'no'],
            votes: {
                't2-legacy': { outcome: 'banana', signature: null, ts: Date.now() },
                't2-honest': { outcome: 'yes', signature: null, ts: Date.now() },
            },
            threshold: 0.51,
            status: 'open',
            created: Date.now(),
            deadline: Date.now() + 3600000,
            minQuorum: 2,
            useTrustWeight: false,
        });
        assert(merged && merged.merged, 'the snapshot should be adopted: ' + JSON.stringify(merged));

        const t = consensus.tally(T);
        assert(!t.error, 'tally failed: ' + JSON.stringify(t).slice(0, 160));
        assert.deepStrictEqual(t.voidOutcomes, ['banana'], 'the unoffered outcome must be named void, got ' + JSON.stringify(t.voidOutcomes));
        assert.notStrictEqual(t.leading, 'banana', 'a void outcome must never lead');
        assert.strictEqual(t.leading, 'yes', 'the only eligible choice leads, got ' + JSON.stringify(t.leading));
        assert.strictEqual(t.totalVotes, 2, 'void ballots still count as participation, got ' + t.totalVotes);
    });

    // ---- T3: percentages are a headcount share ----------------------------
    await test('T3: percentages are a headcount share, not weight/headcount', async () => {
        const T = topic('pct');
        await consensus.create(T, { ballot: ['yes', 'no'], minQuorum: 3, requireRegistry: false, useTrustWeight: true });
        // Three fresh agents (trust 0.5 each), two yes and one no.
        await consensus.vote(T, 'yes', 't3-a', { requireRegistry: false });
        await consensus.vote(T, 'yes', 't3-b', { requireRegistry: false });
        const t = await consensus.vote(T, 'no', 't3-c', { requireRegistry: false });
        assert(!t.error, 'vote failed: ' + JSON.stringify(t).slice(0, 140));

        assert(Math.abs(t.percentages.yes - 2 / 3) < 1e-9, 'headcount share of yes must be 2/3, got ' + t.percentages.yes);
        assert(Math.abs(t.percentages.no - 1 / 3) < 1e-9, 'headcount share of no must be 1/3, got ' + t.percentages.no);
        assert(Math.abs(t.headCounts.yes - 2) < 1e-9, 'headCounts.yes must be 2, got ' + t.headCounts.yes);
        assert(Math.abs(t.weightedPercentages.yes - 1.0 / 1.5) < 1e-9, 'weighted share of yes must be 2/3 of weight, got ' + t.weightedPercentages.yes);
        const sum = Object.values(t.percentages).reduce((a, b) => a + b, 0);
        assert(Math.abs(sum - 1) < 1e-9, 'headcount shares must sum to 1, got ' + sum);
    });

    // ---- T4: an unreadable weight refuses the tally -----------------------
    await test('T4: a NaN / negative / out-of-range trust weight refuses the tally (E_TALLY_WEIGHT)', async () => {
        const T = topic('weight');
        await consensus.create(T, { ballot: ['yes', 'no'], minQuorum: 2, requireRegistry: false, useTrustWeight: true });
        await consensus.vote(T, 'yes', 't4-a', { requireRegistry: false });
        const real = trust.getScore;
        try {
            for (const bad of [NaN, -0.5, 1.5, null]) {
                trust.getScore = () => bad;
                const t = consensus.tally(T);
                assert(t && t.code === 'E_TALLY_WEIGHT',
                    'weight ' + String(bad) + ' must refuse the tally, got ' + JSON.stringify(t).slice(0, 160));
            }
        } finally {
            trust.getScore = real;
        }
        const clean = consensus.tally(T);
        assert(!clean.error, 'the real weight must still tally, got ' + JSON.stringify(clean).slice(0, 140));
    });

    // ---- T5: expiry settles ----------------------------------------------
    await test('T5: an expired topic is rejected, not parked at quorum', async () => {
        const T = topic('expired');
        const past = Date.now() - 1000;
        await consensus.create(T, { ballot: ['yes', 'no'], minQuorum: 5, requireRegistry: false, useTrustWeight: false, deadline: past, lockDeadline: false });
        const t = consensus.tally(T);
        assert.strictEqual(t.status, 'rejected', 'no votes + expired must be rejected, got ' + t.status);
        assert.strictEqual(consensus.list().find((l) => l.topic === T).status, 'rejected', 'the ledger must record the verdict');

        // The case that matters more: ballots EXIST, quorum is unmet, and the
        // deadline has passed. Pre-fix this reported 'quorum' forever (the
        // expired branch was unreachable). An adopted snapshot carries its own
        // old deadline, which is exactly how an hour of real time looks.
        const T2 = topic('expired2');
        const adopted = consensus.mergeTopic({
            topic: T2,
            ballot: ['yes', 'no'],
            votes: { 't5-a': { outcome: 'yes', signature: null, ts: Date.now() } },
            threshold: 0.51,
            status: 'open',
            created: Date.now() - 7200000,
            deadline: Date.now() - 1000,
            minQuorum: 5,
            useTrustWeight: false,
        });
        assert(adopted && adopted.merged, 'the snapshot should be adopted: ' + JSON.stringify(adopted));
        const t2 = consensus.tally(T2);
        assert.strictEqual(t2.status, 'rejected', 'ballots + expired + under quorum must be rejected, got ' + t2.status);
        assert.strictEqual(t2.totalVotes, 1, 'the ballot must still be visible on the settled tally, got ' + t2.totalVotes);

        // ...and a LIVE topic under quorum is still waiting (no over-tightening).
        const T3 = topic('live');
        await consensus.create(T3, { ballot: ['yes', 'no'], minQuorum: 5, requireRegistry: false, useTrustWeight: false });
        await consensus.vote(T3, 'yes', 't5-b', { requireRegistry: false });
        assert.strictEqual(consensus.tally(T3).status, 'quorum', 'a live topic under quorum must still wait');
    });

    // ---- T6: a tie is a tie ----------------------------------------------
    await test('T6: equal sides are reported as a tie, not a leading side', async () => {
        const T = topic('tie');
        await consensus.create(T, { ballot: ['yes', 'no'], minQuorum: 2, requireRegistry: false, useTrustWeight: true });
        await consensus.vote(T, 'yes', 't6-a', { requireRegistry: false });
        const t = await consensus.vote(T, 'no', 't6-b', { requireRegistry: false });
        assert(!t.error, 'vote failed: ' + JSON.stringify(t).slice(0, 140));
        assert.deepStrictEqual(t.tied, ['yes', 'no'], 'both sides must be named tied, got ' + JSON.stringify(t.tied));
        assert.strictEqual(t.leading, null, 'a tie has no leading side, got ' + String(t.leading));
        assert.notStrictEqual(t.status, 'passed', 'a tie must never pass, got ' + t.status);
    });

    // ---- T7: abstention can never be the decision ------------------------
    await test('T7: an abstention counts as participation but never leads', async () => {
        const T = topic('abstain');
        await consensus.create(T, { ballot: ['abstain', 'yes', 'no'], minQuorum: 2, requireRegistry: false, useTrustWeight: false });
        await consensus.vote(T, 'abstain', 't7-a', { requireRegistry: false });
        await consensus.vote(T, 'abstain', 't7-b', { requireRegistry: false });
        const t = await consensus.vote(T, 'yes', 't7-c', { requireRegistry: false });
        assert(!t.error, 'vote failed: ' + JSON.stringify(t).slice(0, 140));
        assert.notStrictEqual(t.leading, 'abstain', 'an abstention must never lead');
        assert.strictEqual(t.leading, 'yes', 'the only real choice leads, got ' + String(t.leading));
        assert(t.voidOutcomes.includes('abstain'), 'the abstention must be named void, got ' + JSON.stringify(t.voidOutcomes));
        assert.strictEqual(t.totalVotes, 3, 'abstentions still count toward participation, got ' + t.totalVotes);
    });

    // ---- T8: control - a clean majority still passes ---------------------
    await test('T8 (control): a real 2-of-3 majority still passes and stamps a hash', async () => {
        const T = topic('control');
        await consensus.create(T, { ballot: ['yes', 'no'], minQuorum: 2, requireRegistry: false, useTrustWeight: false });
        await consensus.vote(T, 'yes', 't8-a', { requireRegistry: false });
        const t = await consensus.vote(T, 'yes', 't8-b', { requireRegistry: false });
        assert.strictEqual(t.status, 'passed', 'a unanimous 2-voter topic must pass, got ' + t.status);
        assert.strictEqual(t.winner, 'yes', 'winner must be yes, got ' + String(t.winner));
        assert(t.hash && t.checksum === t.hash, 'a passed tally must stamp hash === checksum');
        // Guarded so this stays a CONTROL (it must hold on the pre-fix tree too,
        // or it proves nothing about over-tightening): the field only exists
        // after the fix, and when it exists a clean tally must leave it empty.
        if ('voidOutcomes' in t) {
            assert.deepStrictEqual(t.voidOutcomes, [], 'nothing is void in a clean tally, got ' + JSON.stringify(t.voidOutcomes));
        }
        assert.strictEqual(consensus.verify(T).valid, true, 'the stamped ledger must verify');
    });

    console.log('\n' + passed + ' passed, ' + failed + ' failed\n');
    process.exit(failed === 0 ? 0 : 1);
})().catch((e) => {
    console.error('harness failure: ' + (e && e.stack || e));
    process.exit(1);
});
