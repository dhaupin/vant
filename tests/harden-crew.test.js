#!/usr/bin/env node
/**
 * T1091-VANT-CSJMA — crew/messaging/governance hardening pins.
 *
 * H1  team-snapshot persistence: an adopted roster survives a restart
 *     (kind/alg/kid persisted, _hydrate reads it back).
 * H2  governance stack configs: each stack member is read under its own
 *     active context (pushBrain does not switch getCurrentBrain).
 * H3  msg stack helpers: listStack/getStackStats/getStackMessages read each
 *     stack brain's persisted state, not the active in-memory maps repeated.
 * H4  agent-isolation revoke with a malformed path refuses instead of
 *     dropping brain-wide shares.
 * H5  delegation capabilityFor looks up own properties only; prototype names
 *     fall back to canExecute instead of returning inherited functions.
 *
 * Run: node tests/harden-crew.test.js
 */

'use strict';

const fs = require('fs');
const path = require('path');
const ROOT = path.resolve(__dirname, '..');

require('./scratch-brain').scratchBrain('harden-crew-' + process.pid + '-' + Date.now().toString(36));

const sandbox = require(path.join(ROOT, 'lib', 'sandbox'));
sandbox.defaultSandbox.setCapabilities({
    canRead: true, canWrite: true, canNetwork: true, canTrade: true, canSpawn: true
});

const results = { passed: 0, failed: 0 };
function test(name, fn) {
    try {
        fn();
        results.passed++;
        console.log('  ok   ' + name);
    } catch (e) {
        results.failed++;
        console.log('  FAIL ' + name + ': ' + e.message);
    }
}
function assert(cond, msg) { if (!cond) throw new Error(msg || 'assertion failed'); }
function eq(a, b, msg) {
    const x = JSON.stringify(a);
    const y = JSON.stringify(b);
    if (x !== y) throw new Error((msg || 'not equal') + ': ' + x + ' !== ' + y);
}

const brain = require(path.join(ROOT, 'lib', 'brain'));
const agentKeys = require(path.join(ROOT, 'lib', 'agent-keys'));
const stateStore = require(path.join(ROOT, 'lib', 'state-store'));
const teamSnapshot = require(path.join(ROOT, 'lib', 'team-snapshot'));
const governance = require(path.join(ROOT, 'lib', 'governance'));
const msg = require(path.join(ROOT, 'lib', 'msg'));
const agentIsolation = require(path.join(ROOT, 'lib', 'agent-isolation'));
const delegation = require(path.join(ROOT, 'lib', 'delegation'));

const EXTRA_BRAINS = [];
function mintBrain(label) {
    const name = ('harden-' + label + '-' + process.pid + '-' + Date.now().toString(36)).slice(0, 60);
    fs.mkdirSync(path.join(ROOT, 'models', 'private', name), { recursive: true });
    EXTRA_BRAINS.push(name);
    return name;
}
function cleanup() {
    for (const name of EXTRA_BRAINS.splice(0)) {
        try { fs.rmSync(path.join(ROOT, 'models', 'private', name), { recursive: true, force: true }); } catch (e) {}
        try { fs.rmSync(path.join(ROOT, 'models', 'public', name), { recursive: true, force: true }); } catch (e) {}
    }
}
process.on('exit', cleanup);

console.log('\ncrew/messaging/governance hardening (T1091-VANT-CSJMA)\n');

// ---------- H1: team-snapshot survives a restart ----------
test('H1 adopted team snapshot rehydrates with kind/alg/kid persisted', () => {
    const kp = agentKeys.ensure('host-crew');
    agentKeys.enroll('host-crew', kp.publicKey);
    const snap = teamSnapshot.build({
        team: 'team_crew', members: ['member-a', 'member-b'], generation: 7, signer: 'host-crew'
    });
    assert(snap && snap.sig, 'snapshot build failed');
    teamSnapshot._reset();
    const first = teamSnapshot.accept(snap, { expectedSigner: 'host-crew', requireJv: false });
    assert(first.ok && first.adopted, 'valid snapshot not adopted: ' + JSON.stringify(first));
    eq([...teamSnapshot.members('team:team_crew')].sort(), ['member-a', 'member-b'], 'roster mismatch');

    const { store, file } = stateStore.getStore(teamSnapshot.STATE_FILE);
    const persisted = JSON.parse(store.read(file));
    const row = persisted && persisted.teams && persisted.teams.team_crew;
    assert(row && row.kind === teamSnapshot.KIND, 'persisted row lost kind: ' + JSON.stringify(row));
    assert(typeof row.alg === 'string' && row.alg, 'persisted row lost alg');
    assert(typeof row.kid === 'string' && row.kid, 'persisted row lost kid');

    // Simulate a fresh process: drop memory, hydrate from disk.
    teamSnapshot._reset();
    const after = teamSnapshot.members('team:team_crew');
    assert(after, 'adopted roster vanished after restart');
    eq([...after].sort(), ['member-a', 'member-b'], 'restored roster mismatch');
    const st = teamSnapshot.status();
    assert(st.teams.length === 1 && st.teams[0].generation === 7, 'status lost the restored team');
});

// ---------- H2: governance stack configs are per brain ----------
test('H2 getStackGovernanceConfigs reads each stack brain in its own context', () => {
    const a = mintBrain('gov-a');
    const b = mintBrain('gov-b');
    const origStack = brain.getStack;
    try {
        brain.getStack = () => [a, b];
        brain.withActiveBrain(a, () => governance.setBrainGovernanceConfig({ policies: ['alpha'] }));
        brain.withActiveBrain(b, () => governance.setBrainGovernanceConfig({ policies: ['beta'] }));
        const out = governance.getStackGovernanceConfigs();
        eq(out.byBrain[a], { policies: ['alpha'] }, 'brain a config was not its own');
        eq(out.byBrain[b], { policies: ['beta'] }, 'brain b config was not its own');
        eq(out.brains, [a, b], 'brains list drifted');
    } finally {
        brain.getStack = origStack;
    }
});

// ---------- H3: msg stack helpers read per-brain persisted state ----------
test('H3 msg listStack/getStackStats/getStackMessages read every stack brain', () => {
    const a = mintBrain('msg-a');
    const b = mintBrain('msg-b');
    const writeState = (name, data) => {
        const dir = path.join(ROOT, 'models', 'private', name, 'state');
        fs.mkdirSync(dir, { recursive: true });
        fs.writeFileSync(path.join(dir, 'msg-conversations.json'), JSON.stringify({
            kind: 'vant-protocol-state', module: 'msg', savedAt: Date.now(), ...data
        }));
    };
    writeState(a, {
        conversations: [{
            id: 'conv-a', participants: ['p1'], maxMessages: 100, created: 1, lastActivity: 100,
            messages: [{ id: 'ma1', author: 'p1', content: 'hello a', timestamp: 100 }]
        }],
        channels: [{ channel: 'chan-a', owner: null, messages: [{ content: 'a' }] }]
    });
    writeState(b, {
        conversations: [{
            id: 'conv-b', participants: ['p2', 'p3'], maxMessages: 100, created: 2, lastActivity: 300,
            messages: [
                { id: 'mb1', author: 'p2', content: 'hello b1', timestamp: 200 },
                { id: 'mb2', author: 'p3', content: 'hello b2', timestamp: 300 }
            ]
        }],
        channels: []
    });
    const origStack = brain.getStack;
    try {
        brain.getStack = () => [a, b];
        const listed = msg.listStack();
        eq(listed.map((r) => [r.id, r.brain]).sort(), [['conv-a', a], ['conv-b', b]], 'listStack rows');
        const rowA = listed.find((r) => r.id === 'conv-a');
        const rowB = listed.find((r) => r.id === 'conv-b');
        assert(rowA.messageCount === 1 && rowA.participantCount === 1, 'conv-a counts');
        assert(rowB.messageCount === 2 && rowB.participantCount === 2, 'conv-b counts');

        const stats = msg.getStackStats();
        assert(stats.totalConversations === 2 && stats.totalChannels === 1, 'stack totals: ' + JSON.stringify(stats));
        eq(stats.byBrain[a], { conversations: 1, channels: 1 }, 'brain a stats');
        eq(stats.byBrain[b], { conversations: 1, channels: 0 }, 'brain b stats');

        const msgs = msg.getStackMessages('conv-b');
        eq(msgs.map((m) => [m.id, m.brain]), [['mb1', b], ['mb2', b]], 'stack messages');
        eq(msg.getStackMessages('conv-b', { limit: 1 }).map((m) => m.id), ['mb2'], 'limit');
        eq(msg.getStackMessages('conv-b', { since: 250 }).map((m) => m.id), ['mb2'], 'since');
        eq(msg.getStackMessages('conv-a').map((m) => m.id), ['ma1'], 'single message');
    } finally {
        brain.getStack = origStack;
    }
});

// ---------- H4: agent-isolation invalid-path revoke does not widen the cut ----
test('H4 revoke with an invalid path refuses and leaves brain-wide grants intact', () => {
    const owner = 'owner-isolation';
    const grantee = 'grantee-isolation';
    assert(agentIsolation.grant(owner, grantee, { reason: 'brain grant' }).scope === 'brain', 'brain grant setup');
    assert(agentIsolation.grant(owner, grantee, { path: 'notes/a.md', reason: 'path grant' }).scope === 'path', 'path grant setup');
    assert(agentIsolation.list(owner).length === 2, 'two grants expected');

    const bad = agentIsolation.revoke(owner, grantee, { path: '../escape' });
    assert(bad.removed === 0 && bad.reason === 'invalid_path', 'invalid path was not refused: ' + JSON.stringify(bad));
    assert(agentIsolation.list(owner).length === 2, 'invalid-path revoke dropped a grant');

    const one = agentIsolation.revoke(owner, grantee, { path: 'notes/a.md' });
    assert(one.removed === 1, 'valid path revoke removed ' + one.removed);
    const left = agentIsolation.list(owner);
    assert(left.length === 1 && left[0].scope === 'brain', 'path revoke touched the brain grant: ' + JSON.stringify(left));

    const all = agentIsolation.revoke(owner, grantee);
    assert(all.removed === 1 && agentIsolation.list(owner).length === 0, 'unfiltered revoke did not clear the rest');
});

// ---------- H5: delegation prototype lookups stay own-property only ----
test('H5 capabilityFor refuses prototype names and falls back to canExecute', () => {
    for (const op of ['toString', 'constructor', '__proto__', 'valueOf', 'hasOwnProperty']) {
        eq(delegation.capabilityFor({ operation: op }), 'canExecute', 'prototype op ' + op);
    }
    eq(delegation.capabilityFor({ operation: 'brainRead' }), 'canRead', 'mapped op');
    eq(delegation.capabilityFor({ capability: 'canDeploy', operation: 'brainRead' }), 'canDeploy', 'explicit capability wins');
    eq(delegation.capabilityFor({ mcp: { tool: 'agent_spawn' } }), 'canSpawn', 'tool derivation');
});

cleanup();
console.log(`\n=== harden-crew (T1091-VANT-CSJMA): ${results.passed} passed, ${results.failed} failed ===\n`);
process.exit(results.failed > 0 ? 1 : 0);
