#!/usr/bin/env node
/**
 * (vant#829) Two promises consensus made and did not keep.
 *
 * 1. THE INERT GATE. `_capabilities` was a hardcoded Set and
 *    `_checkCapability('create'|'vote'|'resolve')` guarded three writes with a
 *    refusal carrying `E_SANDBOX` - a code naming a subsystem nobody consulted.
 *    Nothing could ever remove a member: `_revokeCapability` had no caller, and
 *    `_grantCapability(agentId, cap)` IGNORED its agentId, so wiring it would
 *    have turned a per-agent grant into a global one. All three gates were
 *    constant true. A gate that cannot deny is worse than no gate: an auditor
 *    reads it and concludes voting can be frozen.
 *
 * 2. THE DROPPED OPTION. The ledger fixes `requireRegistry` at CREATE, and the
 *    per-vote option was read NOWHERE. `vote(topic, outcome, agent, {
 *    requireRegistry: true })` on a ledger created with `requireRegistry:false`
 *    recorded the ballot with no registry check at all. The option is monotone
 *    now: it can tighten the ledger's policy, never loosen it.
 *
 * DISCRIMINATION: G2 (strict-on-lax) fails against the pre-fix module - the vote
 * was accepted. G1/G5 are structural (the shapes must stay gone); G3/G4 are
 * controls that the module is not now wide open.
 */
'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
require('./scratch-brain').scratchBrain('consensus-gate');
const consensus = require(path.join(ROOT, 'lib', 'consensus'));

let passed = 0;
let failed = 0;
// ASYNC pins: a sync `pin(fn)` that calls an async body reports SUCCESS for a
// rejection (the promise is dropped). Every pin below is awaited.
async function pin(name, fn) {
    try {
        await fn();
        passed++;
        console.log('  \u2713 ' + name);
    } catch (e) {
        failed++;
        console.log('  \u2717 ' + name + ': ' + String((e && e.message) || e).split('\n')[0]);
    }
}

const src = fs.readFileSync(path.join(ROOT, 'lib', 'consensus.js'), 'utf8');
const code = src.split('\n').filter(l => !/^\s*(\/\/|\*|\/\*)/.test(l)).join('\n');
const tag = 'cg-' + Date.now().toString(36) + '-' + process.pid;
const opts = { ballot: ['a', 'b'], minQuorum: 5, requireRegistry: false, useTrustWeight: false };

(async () => {
    // ---- G1: the inert gate is gone
    await pin('G1 the hardcoded capability gate is gone from the module', () => {
        assert.ok(!/_checkCapability\s*\(/.test(code), '_checkCapability is back: a gate that cannot deny');
        assert.ok(!/const\s+_capabilities\s*=\s*new Set/.test(code), 'the hardcoded capability Set is back');
        assert.ok(!/_grantCapability|_revokeCapability/.test(code), 'the dead grant/revoke helpers are back');
    });

    await pin('G1b and the writes it guarded still work (the gate was not load-bearing)', async () => {
        const r = await consensus.create(tag + '-g1', opts);
        assert.ok(r && r.topic === tag + '-g1', 'create refused: ' + JSON.stringify(r).slice(0, 120));
        const v = await consensus.vote(tag + '-g1', 'a', 'agent-' + tag, { requireRegistry: false });
        assert.ok(v && v.status, 'vote refused: ' + JSON.stringify(v).slice(0, 120));
    });

    // ---- G2: THE FINDING. A vote that asks for the registry gets it.
    await pin('G2 vote({requireRegistry:true}) on a lax ledger refuses an unregistered agent', async () => {
        const t = tag + '-g2';
        await consensus.create(t, opts);
        const r = await consensus.vote(t, 'a', 'stranger-' + tag, { requireRegistry: true });
        assert.strictEqual(r.code, 'E_NOT_REGISTRY', 'the vote-time requireRegistry was dropped: ' + JSON.stringify(r).slice(0, 140));
    });

    await pin('G3 control: requireRegistry:false cannot opt out of a strict ledger', async () => {
        const t = tag + '-g3';
        await consensus.create(t, { ...opts, requireRegistry: true });
        const r = await consensus.vote(t, 'a', 'stranger-' + tag, { requireRegistry: false });
        assert.strictEqual(r.code, 'E_NOT_REGISTRY', 'a voter opted out of the ledger policy: ' + JSON.stringify(r).slice(0, 140));
    });

    await pin('G4 control: a lax ledger still accepts a ballot from anyone (no over-reach)', async () => {
        const t = tag + '-g4';
        await consensus.create(t, opts);
        const r = await consensus.vote(t, 'a', 'anyone-' + tag, {});
        assert.ok(r && r.status === 'quorum', 'a lax ledger refused a plain ballot: ' + JSON.stringify(r).slice(0, 140));
    });

    // ---- G5: the encryption stubs are gone; the signature is the mechanism
    await pin('G5 the "CRYPTO: Encrypt ballot" stubs are gone (ballots are signed, not encrypted)', () => {
        assert.ok(!/_encryptBallot|_decryptBallot/.test(code), 'the encryption stubs are back: they claim a confidentiality the product does not provide');
        assert.ok(/_ballotPayload/.test(code) && /_verifyBallot/.test(code), 'the ballot payload/verify pair is gone - that IS the ballot mechanism');
    });

    await pin('G6 the signature verdict still records an unverifiable ballot', async () => {
        const t = tag + '-g6';
        await consensus.create(t, opts);
        await consensus.vote(t, 'a', 'agent-' + tag + '-1', { requireRegistry: false });
        const v = await consensus.vote(t, 'a', 'agent-' + tag + '-2', { requireRegistry: false, signature: 'deadbeef' });
        assert.strictEqual(v.unverifiedBallots, 1, 'a bogus signature was not counted: ' + JSON.stringify(v).slice(0, 160));
    });

    await pin('G7 status names operations, never a grant set', () => {
        const s = consensus.getStatus();
        assert.ok(Array.isArray(s.operations) && s.operations.includes('vote'), 'operations missing: ' + JSON.stringify(s).slice(0, 140));
        assert.ok(!('capabilities' in s), 'capabilities is back: there is no grant system to report');
    });

    console.log('\n=== consensus gate truth: ' + passed + ' passed, ' + failed + ' failed ===');
    process.exit(failed === 0 && passed > 0 ? 0 : 1);
})().catch(e => {
    console.error('SUITE ERROR:', e && e.message);
    process.exit(1);
});
