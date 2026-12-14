#!/usr/bin/env node
/**
 * Signed team-membership snapshots (vant#535) — the member-side proof of a
 * team's members.
 *
 * THE MEASURED GAP: `scope.canAccess` resolves `team:<id>` through the LOCAL
 * teams store. A member install has neither the org record nor the assignment,
 * so a team-scoped crew-bus envelope was received and dispatched to nobody
 * (`received:true, handlers:1, dispatched:0`). `tests/mesh-team-scope.test.js`
 * covers the narrow vant#447 widening (self-only, flag-gated). This suite
 * covers Option A of the issue: the host publishes a SIGNED roster, the member
 * verifies it against the JV it already acked, and resolves scope from it.
 *
 * GRADED HERE (behavioural — every one flips if the seam is removed):
 *   S1  a signed snapshot verifies; a tampered body does not
 *   S2  a snapshot is adopted only when the signer is the host this node
 *       joined, the team matches the locally-acked JV, and the generation is
 *       newer (stale replay, wrong team, unknown signer, tampered members all
 *       leave the held roster untouched)
 *   S3  a failed persist REVERTS the adoption (a roster a restart forgets
 *       would silently re-deny real members)
 *   S4  the sovereign local org model still wins: a snapshot never widens an
 *       owner the local model resolves
 *   S5  `scope.explain` names the reason instead of a bare false:
 *       `not-a-member` / `no-snapshot` / `unknown-entity` / `unknown-member` /
 *       `unscoped` / `public` (the snapshot-sourced verdicts are graded on the
 *       real wire, where the member install genuinely has no org model)
 *   S6  the wire gate drops a snapshot from a node other than the host
 *
 * NOT GRADED HERE: the real two-process wire (that is
 * `tests/mesh-team-snapshot-wire.test.js`), and the crew-bus log line (it
 * still says "not a member" for every denial; naming the reason there is a
 * crew-bus change, a sibling lane owns that file).
 *
 * Run: node tests/mesh-team-snapshot.test.js
 */

'use strict';

const path = require('path');

const ROOT = path.resolve(__dirname, '..');
// A suite that writes protocol state must not write the operator's live brain.
require('./scratch-brain').scratchBrain('snap535-' + Date.now().toString(36));

const results = { passed: 0, failed: 0 };
function test(name, fn) {
    try {
        fn();
        results.passed++;
        console.log('  ✓ ' + name);
    } catch (e) {
        results.failed++;
        console.log('  ✗ ' + name + ': ' + e.message);
    }
}
function assert(cond, msg) { if (!cond) throw new Error(msg || 'assertion failed'); }
function eq(a, b, msg) {
    const x = JSON.stringify(a);
    const y = JSON.stringify(b);
    if (x !== y) throw new Error((msg || 'not equal') + ': ' + x + ' !== ' + y);
}

const sandbox = require(path.join(ROOT, 'lib', 'sandbox'));
sandbox.defaultSandbox.setCapabilities({ canRead: true, canWrite: true });

const teams = require(path.join(ROOT, 'lib', 'teams'));
const agentKeys = require(path.join(ROOT, 'lib', 'agent-keys'));
const stateStore = require(path.join(ROOT, 'lib', 'state-store'));
const teamSnapshot = require(path.join(ROOT, 'lib', 'team-snapshot'));
const scope = require(path.join(ROOT, 'lib', 'scope'));

// ---------- fixtures: a host org model + a member install's local facts ----------
const org = teams.createOrg('Snap Org');
const dept = teams.createDept('Ops', { org: org.id });
const team = teams.createTeam('Carriers', { dept: dept.id });
const otherTeam = teams.createTeam('Receivers', { dept: dept.id });
assert(org && org.id && dept && dept.id && team && team.id && otherTeam && otherTeam.id,
    'org/dept/team fixture did not build: ' + JSON.stringify([org, dept, team, otherTeam]));

// The member install's ONLY proof of membership: the JV it acked at genesis.
// (The member does not share the host's org model, so the team is absent from
// its local store — which is exactly the gap.)
stateStore.persist({
    moduleName: 'genesis',
    stateFile: 'state/genesis.json',
    data: {
        module: 'genesis',
        role: 'join',
        self: { name: 'snap-member', agentId: 'member-agent', port: 4901 },
        peers: [{ name: 'snap-host', agentId: 'host-agent', url: 'http://127.0.0.1:4902' }],
        jv: { org: org.id, dept: dept.id, team: team.id, scope: { owner: 'team:' + team.id, visibility: 'scope' } },
        secretSource: 'memory'
    }
});
// The host's signing key as this node pinned it at genesis ack.
const hostKp = agentKeys.ensure('host-agent');
agentKeys.enroll('host-agent', hostKp.publicKey);
teamSnapshot._reset();

function snapshot(over = {}) {
    return teamSnapshot.build({
        team: over.team || team.id,
        members: over.members || ['member-agent', 'other-agent'],
        generation: over.generation || 1000,
        signer: over.signer || 'host-agent'
    });
}

// ---------- S1. shape + signature ----------
test('S1: a signed snapshot verifies; a tampered body does not', () => {
    const snap = snapshot();
    assert(snap && snap.sig, 'build returned no signature');
    const v = teamSnapshot.verify(snap);
    assert(v.ok === true, 'a freshly built snapshot did not verify: ' + v.reason);

    const tampered = { ...snap, members: ['mallory'] };
    eq(teamSnapshot.verify(tampered).reason, 'bad-signature', 'a rewritten member list verified');

    const regen = { ...snap, generation: snap.generation + 1 };
    eq(teamSnapshot.verify(regen).reason, 'bad-signature', 'a bumped generation verified');

    eq(teamSnapshot.verify({ ...snap, kind: 'other' }).reason, 'malformed', 'a foreign kind was accepted');

    // An un-enrolled principal's key cannot speak for the host.
    const stranger = agentKeys.ensure('stranger-agent');
    assert(stranger && stranger.publicKey, 'could not mint the stranger key');
    const forged = teamSnapshot.build({ team: team.id, members: ['mallory'], generation: 5, signer: 'stranger-agent' });
    eq(teamSnapshot.verify(forged, { signer: 'host-agent' }).reason, 'signer-mismatch',
        'a snapshot signed by another principal passed the host check');
    eq(teamSnapshot.verify(forged).reason, 'unknown-signer',
        'a snapshot from an un-enrolled signer verified');
});

// ---------- S2. adoption rules ----------
test('S2: adoption needs the host signer, the acked JV team, and a newer generation', () => {
    const snap = snapshot();
    const first = teamSnapshot.accept(snap);
    assert(first.ok && first.adopted, 'a valid host snapshot was not adopted: ' + JSON.stringify(first));
    eq([...teamSnapshot.members('team:' + team.id)].sort(), ['member-agent', 'other-agent'],
        'the adopted roster does not match the signed members');

    // Replay of the same generation changes nothing.
    const stale = teamSnapshot.accept(snap);
    eq(stale.reason, 'stale', 'a replayed generation was re-adopted');

    // A snapshot for a team this node never acked is refused outright.
    const wrongTeam = snapshot({ team: otherTeam.id, generation: 2000 });
    eq(teamSnapshot.accept(wrongTeam).reason, 'jv-mismatch',
        'a snapshot for a team outside the acked JV was adopted');
    assert(!teamSnapshot.members('team:' + otherTeam.id), 'the foreign team leaked into the roster store');

    // A tampered list for the RIGHT team must not move the held roster.
    const before = [...teamSnapshot.members('team:' + team.id)].sort();
    eq(teamSnapshot.accept({ ...snapshot({ generation: 2001 }), members: ['mallory'] }).reason, 'bad-signature',
        'a tampered snapshot was graded as valid');
    eq([...teamSnapshot.members('team:' + team.id)].sort(), before, 'a refused snapshot changed the held roster');

    // A newer signed roster IS adopted.
    const newer = snapshot({ generation: 3000, members: ['member-agent'] });
    assert(teamSnapshot.accept(newer).adopted === true, 'a newer signed roster was not adopted');
    eq([...teamSnapshot.members('team:' + team.id)], ['member-agent'], 'the newer roster did not replace the old one');
});

// ---------- S3. persist is part of the adoption ----------
test('S3: a failed persist reverts the adoption', () => {
    const before = [...teamSnapshot.members('team:' + team.id)];
    const realPersist = stateStore.persist;
    stateStore.persist = () => false;
    let out;
    try {
        out = teamSnapshot.accept(snapshot({ generation: 4000, members: ['member-agent', 'other-agent'] }));
    } finally {
        stateStore.persist = realPersist;
    }
    eq(out.reason, 'persist-failed', 'an adoption whose write failed was reported as landed');
    eq([...teamSnapshot.members('team:' + team.id)], before,
        'a roster the state file never received stayed in memory (a restart would re-deny members)');
});

// ---------- S4. the shadowing rule ----------
test('S4: the local org model still wins over a snapshot', () => {
    const localTeam = teams.createTeam('Local Only', { dept: dept.id });
    const a = teams.assign('local-only-agent', { org: org.id, dept: dept.id, team: localTeam.id });
    assert(!a || !a.error, 'assignment fixture failed: ' + JSON.stringify(a));

    // A valid host snapshot for the SAME local team that omits its real member.
    const snap = teamSnapshot.build({
        team: localTeam.id,
        members: ['host-agent'],
        generation: 5000,
        signer: 'host-agent'
    });
    const adopted = teamSnapshot.accept(snap, { requireJv: false }); // JV is for the other team
    assert(adopted.adopted === true, 'control: the snapshot was not adopted: ' + JSON.stringify(adopted));

    const scoped = { scope: { owner: 'team:' + localTeam.id, visibility: 'scope' } };
    const local = scope.explain(scoped, 'local-only-agent');
    assert(local.allowed === true, 'the local model\'s own member was denied by a snapshot');
    eq(local.source, 'local', 'a snapshot shadowed the sovereign local model');
    assert(scope.explain(scoped, 'host-agent').allowed === false,
        'a snapshot widened an owner the local model already resolves');
    eq(scope.explain(scoped, 'host-agent').reason, 'not-a-member',
        'a resolved local model must name not-a-member');
});

// ---------- S5. typed refusal reasons on every deny path ----------
test('S5: scope names the reason on every deny path', () => {
    // (The snapshot-sourced allow/deny verdict itself is graded on the real
    // two-process wire — the member install there has no local org model. A
    // single process cannot fake that absence without re-hydrating.)
    const noSnap = scope.explain({ scope: { owner: 'team:team_not_in_any_book', visibility: 'scope' } }, 'member-agent');
    assert(noSnap.allowed === false, 'an unknown team was admitted');
    eq(noSnap.reason, 'no-snapshot', 'an unresolved team must name no-snapshot');

    eq(scope.explain({ scope: { owner: 'org:org_not_in_any_book', visibility: 'scope' } }, 'member-agent').reason,
        'unknown-entity', 'an unresolved org must name unknown-entity');

    eq(scope.explain({ scope: { owner: 'team:' + team.id, visibility: 'scope' } }, null).reason,
        'unknown-member', 'a missing principal must name unknown-member');
    eq(scope.explain({ scope: { owner: null, visibility: 'public' } }, 'mallory').reason, 'unscoped',
        'an unscoped entity must name unscoped');
    eq(scope.explain({ scope: { owner: 'team:' + team.id, visibility: 'public' } }, 'mallory').reason, 'public',
        'a published entity must name public');

    // canAccess stays the boolean projection of the same verdict.
    const scoped = { scope: { owner: 'team:' + team.id, visibility: 'scope' } };
    assert(scope.canAccess(scoped, 'mallory') === false, 'canAccess disagreed with explain (deny)');
    assert(scope.canAccess({ scope: { owner: null } }, 'mallory') === true, 'canAccess disagreed with explain (unscoped)');
    const reasons = new Set(scope.ACCESS_REASONS);
    assert(reasons.has('no-snapshot') && reasons.has('not-a-member') && reasons.has('unknown-member'),
        'the documented reason vocabulary drifted');
});

// ---------- S6. the wire gate ----------
test('S6: the wire gate drops a snapshot from a node other than the host', () => {
    const handlers = {};
    const bus = {
        onDispatch(t, fn) { handlers[t] = fn; },
        nodes() { return [{ name: 'snap-host' }, { name: 'snap-intruder' }]; },
        status() { return { agentId: 'member-agent' }; }
    };
    const install = teamSnapshot.install(bus);
    assert(install.installed === true && typeof handlers[teamSnapshot.WIRE_TYPE] === 'function',
        'the snapshot dispatcher was not installed');
    eq(teamSnapshot.hostNodeName(), 'snap-host', 'the topology host node is not the acked peer');

    // A REGISTERED peer that is not the host: delivery is not authority.
    const before = [...teamSnapshot.members('team:' + team.id)];
    handlers[teamSnapshot.WIRE_TYPE]({
        from: 'snap-intruder', payload: { snapshot: snapshot({ generation: 6000, members: ['member-agent', 'other-agent'] }) }
    });
    eq([...teamSnapshot.members('team:' + team.id)], before,
        'a relayed snapshot from a non-host peer was adopted');

    // The host's own delivery IS adopted.
    handlers[teamSnapshot.WIRE_TYPE]({
        from: 'snap-host', payload: { snapshot: snapshot({ generation: 6001, members: ['member-agent', 'other-agent'] }) }
    });
    eq([...teamSnapshot.members('team:' + team.id)], ['member-agent', 'other-agent'],
        'a snapshot delivered by the host was not adopted');

    // Re-install is idempotent.
    eq(teamSnapshot.install(bus).already, true, 'install is not idempotent');
});

console.log(`\n=== mesh team snapshot (#535): ${results.passed} passed, ${results.failed} failed ===\n`);
process.exit(results.failed > 0 ? 1 : 0);
