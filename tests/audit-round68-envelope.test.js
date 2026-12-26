#!/usr/bin/env node
/**
 * Round 68 - a claim graded as an identity, a malformed scope graded as none.
 *
 * Two intake faults in `lib/crew-bus.js` `_onWebhookEvent()`:
 *
 *   1. REGISTERED-PEER GATE ABSENT. The route's HMAC key is shared by every
 *      peer, so a valid signature proves "a holder of the key", not WHICH peer
 *      sent the envelope - `from` is a claim. The module's own version-gate
 *      comment (and prd-node-crew) say a receiver dispatches registered peers
 *      only, but no check existed: measured, an envelope from an unregistered
 *      name dispatched to the bus handler.
 *
 *   2. SCOPE GATE READ TRUTHINESS. `if (env.payload && env.payload.scope)`
 *      treated a malformed falsy scope ('', 0, false) as "unscoped" and
 *      skipped `scope.canAccess`, which denies exactly those shapes. Measured:
 *      `{ scope: '' }` and `{ scope: 0 }` dispatched.
 *
 * Which pins are discriminating (fail on the pre-fix file): T1, T2, T3, T8.
 * T4-T7 and T9 are CONTROLS: the public null tier, an unscoped envelope, the
 * no-peer-registered open posture, the member/outsider scope decision, and the
 * messaging HMAC ceremony all hold in both trees by design.
 *
 * The intake is driven through the real event seam the webhook route uses
 * (`webhook:crew.<type>` with the route name and the `_dispatchState`
 * collector), so no socket is needed and no state file is written.
 *
 * Run: node tests/audit-round68-envelope.test.js
 */

'use strict';

const path = require('path');
const ROOT = path.resolve(__dirname, '..');
const bus = require(path.join(ROOT, 'lib/crew-bus'));
const event = require(path.join(ROOT, 'lib/event'));
const messaging = require(path.join(ROOT, 'lib/messaging'));

const results = { passed: 0, failed: 0 };

function test(name, fn) {
    try {
        const r = fn();
        if (r === true || (r && r.success)) { results.passed++; console.log(`  \u2713 ${name}`); }
        else { results.failed++; console.log(`  \u2717 ${name}: ${(r && r.error) || 'assertion failed'}`); }
    } catch (e) {
        results.failed++;
        console.log(`  \u2717 ${name}: ${e.message}`);
    }
}
const ok = () => ({ success: true });
const bad = (m) => ({ success: false, error: m });

let seq = 0;
/**
 * A receiving bus wired to the real event seam. Each bus gets its own name so
 * the twin listeners filter each other's envelopes (`data.webhook`).
 */
function makeBus(opts = {}) {
    const n = ++seq;
    const name = 'r68-recv-' + n;
    const b = bus.createBus();
    // Explicit auto opt-in: these pins drive unsigned synthetic envelopes
    // through the intake seam to grade peer registration and scope handling.
    b.configure({ name, port: 39000 + n, secret: 'shared-secret', agentId: opts.agentId || 'a-1', signatures: 'auto' });
    for (const peer of opts.peers || []) {
        b.registerNode({ name: peer, url: 'http://127.0.0.1:' + (39900 + n), secret: 'shared-secret' });
    }
    const got = [];
    b.onDispatch('message', (env) => got.push({ from: env.from, payload: env.payload }));
    const state = { dispatched: 0 };
    function fire(from, payload, extra = {}) {
        const env = Object.assign({
            event: 'crew.message',
            from,
            type: 'message',
            payload,
            ts: Date.now(),
            nonce: 1,
            v: { major: 1, minor: 0 }
        }, extra);
        const before = got.length;
        event.emit('webhook:crew.message', { webhook: name, body: env, _dispatchState: state });
        return { dispatched: got.length > before, count: got.length };
    }
    return { b, got, fire, state };
}

console.log('\n\u2709\ufe0f  ENVELOPE INTAKE: WHO SENT IT, AND WHAT THE SCOPE SAYS\n');

test('T1 an envelope from an unregistered peer is dropped (identity is a claim)', () => {
    const { fire } = makeBus({ peers: ['peer'] });
    const r = fire('impostor', { hello: 1 });
    if (r.dispatched) return bad('an unregistered sender was dispatched to the bus handler');
    return ok();
});

test('T2 a payload with an empty-string scope is refused as malformed, not read as unscoped', () => {
    const { fire } = makeBus({ peers: ['peer'] });
    const r = fire('peer', { scope: '', secret: 'x' });
    if (r.dispatched) return bad("scope:'' dispatched - canAccess denies a non-object scope");
    return ok();
});

test('T3 a payload with a numeric scope is refused as malformed', () => {
    const { fire } = makeBus({ peers: ['peer'] });
    const r = fire('peer', { scope: 0, x: 1 });
    if (r.dispatched) return bad('scope:0 dispatched - canAccess denies a non-object scope');
    return ok();
});

test('T4 CONTROL: a present-but-null scope is the public tier and still flows', () => {
    const { fire } = makeBus({ peers: ['peer'] });
    const r = fire('peer', { scope: null, x: 1 });
    if (!r.dispatched) return bad('scope:null was dropped, but normalize(null) is the public tier');
    return ok();
});

test('T5 CONTROL: a registered peer with an unscoped payload dispatches', () => {
    const { fire } = makeBus({ peers: ['peer'] });
    const r = fire('peer', { hello: 2 });
    if (!r.dispatched) return bad('a registered peer was refused');
    return ok();
});

test('T6 CONTROL: with no peers registered the bus keeps its open intake posture', () => {
    const { fire } = makeBus();
    const r = fire('anyone', { hello: 3 });
    if (!r.dispatched) return bad('an inbound-only bus (no peer list) stopped dispatching');
    return ok();
});

test('T7 CONTROL: a scoped payload reaches a member and not an outsider', () => {
    // scope.canAccess resolves the scope against the RECEIVER's agentId, so
    // membership needs two receivers: the owner's node and a stranger's.
    const scope = { owner: 'agent:a-1', visibility: 'scope' };
    const member = makeBus({ peers: ['peer'], agentId: 'a-1' });
    if (!member.fire('peer', { scope, x: 1 }).dispatched) return bad('the owning agent was refused its own scope');
    const outsider = makeBus({ peers: ['peer'], agentId: 'b-2' });
    if (outsider.fire('peer', { scope, x: 2 }).dispatched) return bad('an outsider received a member-only payload');
    return ok();
});

test('T8 a refused envelope increments no dispatch counter (the sender reads not-delivered)', () => {
    const { fire, state } = makeBus({ peers: ['peer'] });
    fire('impostor', { hello: 1 });
    if (state.dispatched !== 0) return bad('dispatched counter moved for a refused envelope: ' + state.dispatched);
    if (state.failed) return bad('a refused envelope was recorded as a handler failure: ' + state.failed);
    return ok();
});

test('T9 CONTROL: the messaging HMAC ceremony still refuses an empty key and verifies a real one', () => {
    let threw = null;
    try { messaging.signEnvelope({ a: 1 }, ''); } catch (e) { threw = e; }
    if (!threw || threw.code !== 'ENCRYPT_KEY_REQUIRED') {
        return bad('signEnvelope under an empty key did not refuse typed: ' + (threw ? threw.code : 'no throw'));
    }
    const env = messaging.makeEnvelope('message', { a: 1 });
    const sig = messaging.signEnvelope(env, 'k-68');
    if (messaging.verifyEnvelope(env, '', sig) !== false) return bad('an empty key verified a signature');
    if (messaging.verifyEnvelope(env, 'k-68', sig) !== true) return bad('the real key failed to verify its own signature');
    return ok();
});

console.log(`\n${results.passed} passed, ${results.failed} failed`);
process.exit(results.failed ? 1 : 0);
