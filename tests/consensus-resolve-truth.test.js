#!/usr/bin/env node
/**
 * Consensus force-resolve truth (finding, 2026-12-04)
 *
 * `consensus.resolve()` is the admin valve: "Force resolve (admin)" in the
 * source, exported, used by the ledger-persistence suite, and reached by NO
 * door (no consensus_resolve MCP tool, no CLI verb, no page in docs/). So its
 * contract was this file's, and this file's contract was silence. Measured on
 * the pre-fix tree, walking it from the outside:
 *
 *   R1  every call was allowed with NO identity at all. Any in-process caller
 *       could settle any topic, and nothing recorded who did it.
 *   R2  ...including a SCOPED topic the same caller could not read
 *       (get(topic, null) answered null), so the scope law held on every path
 *       but this one, and the forced verdict was adopted with no further gate.
 *   R3  the topic's ballot was ignored: a persisted yes/no ballot resolved to
 *       "banana", the exact write vote() refuses with E_INVALID_OUTCOME.
 *   R4  a topic with ZERO votes resolved to outcomes {yes: 1} - a fabricated
 *       ballot, from the module whose whole job is counting real ones.
 *   R5  and the module then DISOWNED its own verdict: verify() recomputed the
 *       vote tally, rewrote the forced outcome back to the vote's, compared the
 *       two hashes it had just made equal and answered valid:true, while
 *       tally() answered 'quorum' under a ledger that said 'passed'.
 *   R6  a second resolve silently replaced a decided verdict with another one.
 *   R7  nothing persisted about the act: no resolver, no reason, no audit row
 *       (the module HAS an audit seam, _auditLog, and nothing ever called it).
 *   R8  a non-string outcome became the key "[object Object]".
 *
 * The valve stays - an admin must be able to settle a vote nobody can - but it
 * is attributable now and it does not misstate participation: a resolver names
 * itself; a scope it cannot see, an outcome outside the ballot, a settlement
 * with no votes and a replacement of a decided verdict each need
 * `override: true` plus a stated reason, are recorded as `ledger.resolution`,
 * and are audited. R9 is the control: a normal vote still settles normally.
 *
 * Every finding pin fails against the pre-fix lib/consensus.js.
 * Run: node tests/consensus-resolve-truth.test.js
 */

'use strict';

const assert = require('assert');
const path = require('path');
const { execFileSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');

// A suite that writes protocol state must not write the operator's live brain.
const BRAIN = require('./scratch-brain').scratchBrain('consensus-resolve-' + Date.now().toString(36));
process.chdir(ROOT);

require(path.join(ROOT, 'lib', 'sandbox')).defaultSandbox.setCapabilities({
    canRead: true, canWrite: true, canNetwork: true, canTrade: true, canSpawn: true
});

const consensus = require(path.join(ROOT, 'lib', 'consensus'));
const teams = require(path.join(ROOT, 'lib', 'teams'));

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
    return 'res_' + name + '_' + Date.now().toString(36) + '_' + seq;
}

// A topic with a persisted ballot, trust-weighting off (the tally's own pins
// own that arithmetic) and the registry gate off (not what this suite walks).
async function makeTopic(name, extra = {}) {
    const T = topic(name);
    const led = await consensus.create(T, Object.assign({
        ballot: ['yes', 'no'],
        minQuorum: 1,
        deadline: Date.now() + 60000,
        requireRegistry: false,
        useTrustWeight: false
    }, extra));
    assert(!led.error, 'create failed: ' + JSON.stringify(led).slice(0, 140));
    return T;
}

// The ledger as a SECOND PROCESS reads it back from disk, plus the tally and
// the verifier that process computes over it.
function childRead(T) {
    const script = `
        process.chdir(${JSON.stringify(ROOT)});
        require(${JSON.stringify(path.join(ROOT, 'lib', 'sandbox'))}).defaultSandbox.setCapabilities({canRead:true,canWrite:true,canNetwork:true,canTrade:true,canSpawn:true});
        const c = require(${JSON.stringify(path.join(ROOT, 'lib', 'consensus'))});
        const T = ${JSON.stringify(T)};
        const l = c.get(T);
        const t = c.tally(T);
        const v = c.verify(T);
        console.log('@@' + JSON.stringify({
            ledger: l && { status: l.status, winner: l.winner, outcomes: l.outcomes, resolution: l.resolution },
            tally: t && { status: t.status, winner: t.winner, forced: !!t.forced },
            verifyValid: v && v.valid
        }));
    `;
    const out = execFileSync(process.execPath, ['-e', script], {
        encoding: 'utf8',
        env: { ...process.env, VANT_BRAIN: BRAIN },
        // (child-bounds) a hung child must die with its name attached.
        timeout: 60000, killSignal: 'SIGKILL'
    });
    const line = out.split('\n').filter((l) => l.startsWith('@@')).pop();
    assert(line, 'child printed no reading: ' + out.slice(-200));
    return JSON.parse(line.slice(2));
}

function auditRows() {
    const audit = require(path.join(ROOT, 'lib', 'audit'));
    const ledger = audit.getLedger();
    return (ledger && Array.isArray(ledger.entries)) ? ledger.entries : [];
}

(async () => {
    console.log('\nconsensus-resolve-truth');

    // ---- R1: an unnamed resolver is not a resolver ------------------------
    await test('R1: resolve refuses with no resolver identity (E_RESOLVER_REQUIRED)', async () => {
        // quorum 2 with one ballot: open, with real participation behind it.
        const T = await makeTopic('identity', { minQuorum: 2 });
        await consensus.vote(T, 'yes', 'r1-voter', { requireRegistry: false });
        const r = consensus.resolve(T, 'yes');
        assert(r && r.code === 'E_RESOLVER_REQUIRED',
            'an unnamed force-resolve must refuse, got ' + JSON.stringify(r));
        assert.strictEqual(consensus.get(T).status, 'open', 'a refused resolve must not settle the topic');
        const named = consensus.resolve(T, 'yes', { agentId: 'r1-admin' });
        assert(named && named.resolved === true, 'a named resolve must still work, got ' + JSON.stringify(named));
        assert.strictEqual(named.resolution.agentId, 'r1-admin', 'the resolver must be recorded');
    });

    // ---- R2: a scope you cannot see is not a scope you can settle ---------
    await test('R2: a non-member cannot settle a scoped topic without an override (E_NOT_FOUND_OR_SCOPE)', async () => {
        const org = teams.createOrg('res-org');
        const dept = teams.createDept('res-dept', { org: org.id });
        const team = teams.createTeam('res-team', { dept: dept.id });
        const asg = teams.assign('res-member', { org: org.id, dept: dept.id, team: team.id });
        assert(!asg.error, 'assign failed: ' + JSON.stringify(asg).slice(0, 120));
        // quorum 2 with one ballot: the vote path leaves it OPEN, so a status
        // change can only come from the resolve under test.
        const T = await makeTopic('scoped', { minQuorum: 2, scope: { owner: 'team:' + team.id, visibility: 'scope' } });
        await consensus.vote(T, 'yes', 'res-member', { requireRegistry: false });

        assert.strictEqual(consensus.get(T, null), null, 'the scoped topic must be unreadable to a non-member');
        const denied = consensus.resolve(T, 'no', { agentId: 'res-outsider' });
        assert(denied && denied.code === 'E_NOT_FOUND_OR_SCOPE',
            'a non-member force-resolve must be refused indistinguishably from a miss, got ' + JSON.stringify(denied));
        assert.strictEqual(consensus.get(T).status, 'open', 'the refused resolve must leave the topic unsettled');

        // ...and the override is allowed, but it says so on the ledger.
        const forced = consensus.resolve(T, 'no', {
            agentId: 'res-outsider', override: true, reason: 'owner asked ops to close it'
        });
        assert(forced && forced.resolved === true, 'an override with a reason must be allowed, got ' + JSON.stringify(forced).slice(0, 140));
        assert.strictEqual(forced.resolution.scopeBypassed, true, 'the bypass must be recorded on the resolution');
    });

    // ---- R3: the ballot is a contract on this path too -------------------
    await test('R3: an off-ballot force-resolve refuses, and an override records it (E_INVALID_OUTCOME)', async () => {
        // quorum 2 with one ballot: open, so the ballot gate is what answers.
        const T = await makeTopic('ballot', { minQuorum: 2 });
        await consensus.vote(T, 'yes', 'r3-voter', { requireRegistry: false });

        const refusedVote = await consensus.vote(T, 'banana', 'r3-other', { requireRegistry: false });
        assert(refusedVote && refusedVote.code === 'E_INVALID_OUTCOME', 'precondition: vote() refuses off-ballot');

        const off = consensus.resolve(T, 'banana', { agentId: 'r3-admin' });
        assert(off && off.code === 'E_INVALID_OUTCOME',
            'a yes/no topic must not resolve to a choice nobody was offered, got ' + JSON.stringify(off));
        assert.strictEqual(consensus.get(T).outcomes.banana, undefined, 'the refused outcome must not land on the ledger');

        const forced = consensus.resolve(T, 'banana', { agentId: 'r3-admin', override: true, reason: 'ballot was wrong' });
        assert(forced && forced.resolved === true, 'the override must be allowed, got ' + JSON.stringify(forced).slice(0, 140));
        assert.strictEqual(forced.resolution.offBallot, true, 'the off-ballot override must be recorded');
        assert.strictEqual(forced.resolution.reason, 'ballot was wrong', 'the reason must be recorded');
    });

    // ---- R4: nobody voted, so nothing was voted for ----------------------
    await test('R4: a zero-vote settlement does not fabricate a ballot', async () => {
        const T = await makeTopic('empty', { minQuorum: 2 });
        const bare = consensus.resolve(T, 'yes', { agentId: 'r4-admin' });
        assert(bare && bare.code === 'E_NO_PARTICIPATION',
            'a settlement with no votes must need an override and a reason, got ' + JSON.stringify(bare));

        const forced = consensus.resolve(T, 'yes', { agentId: 'r4-admin', override: true, reason: 'nobody could vote, closing' });
        assert(forced && forced.resolved === true, 'the override must be allowed, got ' + JSON.stringify(forced).slice(0, 140));
        const led = consensus.get(T);
        assert.deepStrictEqual(led.outcomes, {}, 'zero votes must not become outcomes {yes: 1}, got ' + JSON.stringify(led.outcomes));
        assert.strictEqual(led.resolution.votesAtResolution, 0, 'the resolution must state that no ballots were cast');
        assert.strictEqual(led.winner, 'yes', 'the forced verdict is still named as the winner');
    });

    // ---- R5: the module must not disown the verdict it wrote -------------
    await test('R5: a forced verdict survives tally() and verify() (no rewrite, no contradiction)', async () => {
        // quorum 2, one vote: the vote path cannot pass this topic, which is
        // exactly the case the pre-fix tally answered 'quorum' for.
        const T = await makeTopic('disowned', { minQuorum: 2 });
        await consensus.vote(T, 'yes', 'r5-voter', { requireRegistry: false });
        const forced = consensus.resolve(T, 'no', { agentId: 'r5-admin' });
        assert(forced && forced.resolved === true, 'resolve failed: ' + JSON.stringify(forced).slice(0, 140));

        const t = await consensus.tally(T);
        assert.strictEqual(t.status, 'passed', 'the tally must report the recorded verdict, got ' + t.status);
        assert.strictEqual(t.winner, 'no', 'the tally must name the recorded verdict, got ' + String(t.winner));
        assert.strictEqual(t.forced, true, 'the tally must say the verdict was forced');
        assert.deepStrictEqual(t.counts, { yes: 1 }, 'the tally still reports the REAL ballots, got ' + JSON.stringify(t.counts));

        const led = consensus.get(T);
        assert.deepStrictEqual(led.outcomes, { yes: 1 }, 'tally() must not rewrite the ledger outcomes back, got ' + JSON.stringify(led.outcomes));
        assert.strictEqual(led.winner, 'no', 'the ledger keeps the forced verdict');

        const v = consensus.verify(T);
        assert.strictEqual(v.valid, true, 'the ledger must verify against its own resolution hash');
        assert.strictEqual(v.storedHash, v.currentHash, 'stored and recomputed hashes must be the same projection');
    });

    // ---- R6: a decision is not silently re-decided -----------------------
    await test('R6: a decided verdict refuses a silent replacement (E_ALREADY_RESOLVED), the override records it', async () => {
        const T = await makeTopic('replace');
        await consensus.vote(T, 'yes', 'r6-voter', { requireRegistry: false });
        const first = consensus.resolve(T, 'yes', { agentId: 'r6-admin' });
        assert(first && first.resolved === true, 'first resolve failed: ' + JSON.stringify(first).slice(0, 140));

        const flip = consensus.resolve(T, 'no', { agentId: 'r6-other-admin' });
        assert(flip && flip.code === 'E_ALREADY_RESOLVED',
            'a decided topic must not flip silently, got ' + JSON.stringify(flip));
        assert.strictEqual(consensus.get(T).winner, 'yes', 'the refused flip must leave the verdict alone');

        const replaced = consensus.resolve(T, 'no', { agentId: 'r6-other-admin', override: true, reason: 'appeal upheld' });
        assert(replaced && replaced.resolved === true, 'the override must be allowed, got ' + JSON.stringify(replaced).slice(0, 140));
        assert.strictEqual(replaced.resolution.replaced, 'yes', 'the replaced verdict must be recorded');
        assert.strictEqual(consensus.get(T).winner, 'no', 'the override must actually replace the verdict');
    });

    // ---- R7: the act persists and is audited -----------------------------
    await test('R7: the resolution and its audit row survive a restart', async () => {
        const T = await makeTopic('persist');
        await consensus.vote(T, 'yes', 'r7-voter', { requireRegistry: false });
        const r = consensus.resolve(T, 'no', {
            agentId: 'r7-admin', override: true, reason: 'steward decision'
        });
        assert(r && r.resolved === true, 'resolve failed: ' + JSON.stringify(r).slice(0, 140));

        const rows = auditRows().filter((e) => e && e.action === 'consensus_resolve');
        const row = rows.find((e) => e.data && e.data.topic === T);
        assert(row, 'no consensus_resolve audit row for the topic (rows: ' + rows.length + ')');
        assert.strictEqual(row.data.agentId, 'r7-admin', 'the audit row must name the resolver');
        assert.strictEqual(row.data.reason, 'steward decision', 'the audit row must carry the reason');

        const second = childRead(T);
        assert.strictEqual(second.ledger.status, 'passed', 'the resolution must survive a restart');
        assert.strictEqual(second.ledger.winner, 'no', 'the verdict must survive a restart');
        assert(second.ledger.resolution, 'the resolution record must survive a restart');
        assert.strictEqual(second.ledger.resolution.agentId, 'r7-admin', 'the resolver must survive a restart');
        assert.strictEqual(second.tally.status, 'passed', 'a second process must tally the recorded verdict as passed');
        assert.strictEqual(second.tally.forced, true, 'a second process must see the verdict as forced');
        assert.strictEqual(second.verifyValid, true, 'a second process must verify the ledger');
    });

    // ---- R8: the outcome is a string, not whatever was passed ------------
    await test('R8: a non-string outcome refuses instead of becoming an outcomes key (E_INVALID_OUTCOME)', async () => {
        const T = await makeTopic('shape');
        await consensus.vote(T, 'yes', 'r8-voter', { requireRegistry: false });
        for (const bad of [{ a: 1 }, 42, null, '   ']) {
            const r = consensus.resolve(T, bad, { agentId: 'r8-admin' });
            assert(r && r.code === 'E_INVALID_OUTCOME',
                'outcome ' + JSON.stringify(bad) + ' must refuse, got ' + JSON.stringify(r));
        }
        assert.strictEqual(consensus.get(T).outcomes['[object Object]'], undefined, 'no object key may reach the ledger');
    });

    // ---- R9: control - a normal vote settles normally --------------------
    await test('R9 (control): a real majority still passes without any resolution record', async () => {
        const T = await makeTopic('control', { minQuorum: 2 });
        await consensus.vote(T, 'yes', 'r9-a', { requireRegistry: false });
        const t = await consensus.vote(T, 'yes', 'r9-b', { requireRegistry: false });
        assert.strictEqual(t.status, 'passed', 'a unanimous 2-voter topic must pass, got ' + t.status);
        assert.strictEqual(t.winner, 'yes', 'winner must be yes, got ' + String(t.winner));
        assert(!t.forced, 'a vote-passed topic is not a forced verdict');
        const led = consensus.get(T);
        assert.strictEqual(led.resolution, undefined, 'the vote path must not write a resolution record');
        assert.strictEqual(consensus.verify(T).valid, true, 'a vote-passed ledger must verify');
        // ...and the valve still works on it: re-stating the SAME verdict is not
        // a replacement, so it needs no override, and it stays attributed.
        const forced = consensus.resolve(T, 'yes', { agentId: 'r9-admin' });
        assert(forced && forced.resolved === true, 're-stating a verdict must still work: ' + JSON.stringify(forced).slice(0, 140));
        assert.strictEqual(consensus.verify(T).valid, true, 'the re-stated verdict must verify');
        // Guarded so this stays a CONTROL (both fields exist only after the fix,
        // or it proves nothing about over-tightening).
        if (forced.resolution) {
            assert.strictEqual(forced.resolution.replaced, null, 're-stating the same verdict replaces nothing');
            assert.strictEqual(forced.resolution.agentId, 'r9-admin', 'the valve stays attributable on a settled topic');
        }
        // ...while a DIFFERENT verdict on a settled topic is a replacement.
        const flip = consensus.resolve(T, 'no', { agentId: 'r9-admin' });
        if (flip && flip.code) assert.strictEqual(flip.code, 'E_ALREADY_RESOLVED', 'a different verdict needs an override, got ' + JSON.stringify(flip));
    });

    console.log('\n' + passed + ' passed, ' + failed + ' failed\n');
    process.exit(failed === 0 ? 0 : 1);
})().catch((e) => {
    console.error('harness failure: ' + (e && e.stack || e));
    process.exit(1);
});
