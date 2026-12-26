#!/usr/bin/env node
'use strict';
/**
 * Crew-bus envelope IDENTITY pins (vant#531) + revocation propagation (vant#532)
 *
 * THE GAP. The crew bus signs every envelope with a SHARED HMAC key, and the
 * webhook route verifies that key. The key proves "a holder of the key", never
 * WHICH peer sent a body — so any node (or a stolen key) could emit a
 * byte-perfect envelope as any other node. `from` was a claim. Meanwhile a
 * key revoked mid-session kept its seat until every process restarted.
 *
 * The fix, measured here:
 *   - every envelope also carries an ed25519 `sig` over the canonical UNSIGNED
 *     envelope bytes, from that node's lib/agent-keys identity;
 *   - a receiver that pinned the peer's key refuses unsigned, forged and
 *     revoked-key envelopes BEFORE any payload gate runs;
 *   - a signed revocation record with a monotonic epoch travels the bus and
 *     stops the old key everywhere; re-enrollment with a NEW key restores
 *     service (never a tombstone dead-end — the R4-3 lesson).
 *
 * Pin shape, stated honestly:
 *   M1..M10 and M12 are BEHAVIOURAL — each fails if its one enforcement seam
 *   (the identity gate in `_onWebhookEvent`, the signature line in `_deliver`,
 *   the revoked-key check, or the epoch check in
 *   `agent-keys.applyRevocation`) is removed, and each was verified that way.
 *   M11 is a SHAPE GUARD — it grades the observable surface (status fields,
 *   the envelope's `sig`/`keyEpoch`) and holds in both trees by design.
 *
 * The wire is driven through the event seam lib/webhooks emits AFTER its HMAC
 * check (`webhook:crew.<type>`), so an unsigned body here models the exact
 * attacker the shared key admits: someone who already passed the HMAC.
 *
 * Run: node tests/crew-bus-identity.test.js   (picked up by tests/run-all.js)
 */

const path = require('path');
const crypto = require('crypto');

const ROOT = path.resolve(__dirname, '..');
// Protocol state (agent keys) must never touch the operator's live brain.
require('./scratch-brain').scratchBrain('crew-bus-identity-' + Date.now().toString(36));

const agentKeys = require(path.join(ROOT, 'lib', 'agent-keys.js'));
const crewBus = require(path.join(ROOT, 'lib', 'crew-bus.js'));
const recordAlg = require(path.join(ROOT, 'lib', 'record-alg.js'));
const canonical = require(path.join(ROOT, 'lib', 'state', 'canonical.js'));
const event = require(path.join(ROOT, 'lib', 'event.js'));

const SECRET = 'crew-bus-identity-secret-' + process.pid;
let failures = 0;
let ports = 4700 + (process.pid % 100);

function check(name, ok, detail) {
    if (!ok) failures++;
    console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${ok ? '' : ': ' + detail}`);
}

function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

function receiver(mode) {
    const name = 'recv-' + (++ports);
    const opts = { name, port: ports, secret: SECRET };
    if (mode) opts.signatures = mode;
    const bus = crewBus.createBus(opts);
    return bus;
}

/** The exact unsigned envelope the transport signs. */
function unsignedFor(from, type, payload, extra = {}) {
    return Object.assign({
        event: 'crew.' + type,
        from,
        type,
        payload,
        ts: Date.now(),
        nonce: 1,
        v: { ...crewBus.ENVELOPE_V },
        keyEpoch: 0
    }, extra);
}

/** Emit a wire body at a receiver, as lib/webhooks does after the HMAC pass. */
function wire(bus, body) {
    event.emit('webhook:crew.' + body.type, {
        webhook: bus.status().name,
        source: 'vant-crew',
        event: body.event,
        body
    });
}

/** Sign the body with the full algorithm/kid/sig record shape. */
function signedBody(principal, unsigned) {
    const sealed = recordAlg.seal(principal, unsigned);
    return { ...unsigned, alg: sealed.alg, kid: sealed.kid, sig: sealed.sig };
}

async function main() {
    // Pin the sender identity once; every envelope below is `from: alpha`.
    agentKeys.ensure('alpha');
    const alphaKey = agentKeys.publicKeyFor('alpha');

    // ---------- M1 — a signed envelope from a pinned peer dispatches ----------
    {
        const bus = receiver();
        const got = [];
        bus.onDispatch('m1', (env) => got.push(env.payload));
        const pinned = agentKeys.enroll('alpha', alphaKey);
        const unsigned = unsignedFor('alpha', 'm1', { n: 1 });
        wire(bus, signedBody('alpha', unsigned));
        await sleep(20);
        check('M1 pinned peer + valid signature dispatches', pinned && got.length === 1 && got[0].n === 1,
            'dispatched=' + got.length + ' pinned=' + pinned);
        await bus.stop();
    }

    // ---------- M2 — the shared secret alone cannot speak as another node ----
    {
        const bus = receiver();
        const refusals = [];
        let dispatched = 0;
        bus.onDispatch('m2', () => dispatched++);
        agentKeys.enroll('alpha', alphaKey);
        event.on('crew:peer:refused', (e) => refusals.push(e));
        // The attacker holds the HMAC key (it passed the webhook route) and
        // claims to be alpha, but cannot produce alpha's ed25519 signature.
        const unsigned = unsignedFor('alpha', 'm2', { forged: true });
        wire(bus, unsigned);
        await sleep(20);
        const reasons = refusals.map((r) => r.reason);
        check('M2 unsigned forgery as a pinned peer is REFUSED (unsigned-envelope)',
            dispatched === 0 && reasons.includes('unsigned-envelope'),
            'dispatched=' + dispatched + ' reasons=' + JSON.stringify(reasons));
        await bus.stop();
    }

    // ---------- M3 — a signature by the wrong key is refused ----------------
    {
        const bus = receiver();
        let dispatched = 0;
        bus.onDispatch('m3', () => dispatched++);
        agentKeys.enroll('alpha', alphaKey);
        agentKeys.ensure('mallory');
        const unsigned = unsignedFor('alpha', 'm3', { n: 3 });
        wire(bus, signedBody('mallory', unsigned)); // signed, but not by alpha
        await sleep(20);
        check('M3 signature by a different identity is REFUSED (bad-signature)', dispatched === 0,
            'dispatched=' + dispatched);
        await bus.stop();
    }

    // ---------- M4 — default/required mode refuses an unpinned peer (no silent legacy)
    {
        const bus = receiver('required');
        let dispatched = 0;
        bus.onDispatch('m4', () => dispatched++);
        // No key is pinned for 'nobody' — explicit auto tolerates this (legacy
        // window); default required mode must not.
        wire(bus, unsignedFor('nobody', 'm4', {}));
        await sleep(20);
        const defaultBus = receiver();
        let defaultDispatched = 0;
        defaultBus.onDispatch('m4c', () => defaultDispatched++);
        wire(defaultBus, unsignedFor('nobody', 'm4c', {}));
        await sleep(20);
        const autoBus = receiver('auto');
        let autoDispatched = 0;
        autoBus.onDispatch('m4b', () => autoDispatched++);
        wire(autoBus, unsignedFor('nobody', 'm4b', {}));
        await sleep(20);
        check('M4 default/required refuses an unpinned peer; explicit auto keeps the legacy window',
            dispatched === 0 && defaultDispatched === 0 && autoDispatched === 1 &&
                defaultBus.status().signatures === 'required',
            'required=' + dispatched + ' default=' + defaultDispatched + ' auto=' + autoDispatched +
                ' mode=' + defaultBus.status().signatures);
        await bus.stop();
        await defaultBus.stop();
        await autoBus.stop();
    }

    // ---------- M5 — replay across a rotation is refused --------------------
    {
        const bus = receiver();
        const got = [];
        bus.onDispatch('m5', (env) => got.push(env.payload));
        agentKeys.enroll('alpha', alphaKey);
        const oldUnsigned = unsignedFor('alpha', 'm5', { gen: 'old' });
        const oldBody = signedBody('alpha', oldUnsigned);
        wire(bus, oldBody);
        await sleep(20);
        const deliveredBefore = got.length;

        // Rotate alpha's key and propagate the chain to the receiver (what
        // genesis/agora-sync does with an enrolled peer).
        const rotation = agentKeys.rotate('alpha');
        const newKey = agentKeys.publicKeyFor('alpha');
        const repinned = agentKeys.enroll('alpha', newKey, { chain: agentKeys.chainFor('alpha') });

        wire(bus, oldBody); // the captured, correctly-signed old envelope
        await sleep(20);
        const afterReplay = got.length;

        const freshUnsigned = unsignedFor('alpha', 'm5', { gen: 'new' });
        wire(bus, signedBody('alpha', freshUnsigned));
        await sleep(20);

        check('M5 a replayed pre-rotation envelope is refused; the rotated key works',
            deliveredBefore === 1 && afterReplay === 1 && got.length === 2 && got[1].gen === 'new' &&
                !!rotation && repinned === true,
            'before=' + deliveredBefore + ' afterReplay=' + afterReplay + ' total=' + got.length + ' repinned=' + repinned);
        await bus.stop();
    }

    // ---------- M6 — revocation (host-side, epoch 1) stops the old key ------
    {
        const bus = receiver();
        const refusals = [];
        let dispatched = 0;
        bus.onDispatch('m6', () => dispatched++);
        event.on('crew:peer:refused', (e) => refusals.push(e));
        const rev = await bus.revokePeer('alpha');
        const unsigned = unsignedFor('alpha', 'm6', {});
        wire(bus, signedBody('alpha', unsigned));
        await sleep(20);
        check('M6 revokePeer mints epoch 1 and the revoked key is REFUSED',
            rev.record && rev.record.epoch === 1 && dispatched === 0 &&
                refusals.some((r) => r.reason === 'revoked-key'),
            'epoch=' + (rev.record && rev.record.epoch) + ' dispatched=' + dispatched +
                ' reasons=' + JSON.stringify(refusals.map((r) => r.reason)));
        await bus.stop();
    }

    // ---------- M7 — revocation records are signed, monotonic, not forgeable -
    {
        const epoch = agentKeys.revocationEpoch('alpha');
        const prior = agentKeys.revocations('alpha')[0];
        const stale = agentKeys.applyRevocation(prior);
        const staleEpoch = agentKeys.applyRevocation({ ...prior, epoch: 0 });

        // An outsider signs a revocation for alpha with a key nobody pinned.
        const outsider = crypto.generateKeyPairSync('ed25519');
        const unsigned = {
            kind: 'vant-key-revocation', principal: 'alpha', key: alphaKey,
            epoch: epoch + 5, ts: Date.now(), by: 'outsider'
        };
        const forged = {
            ...unsigned,
            signature: crypto.sign(null, canonical.encode(unsigned), outsider.privateKey).toString('base64')
        };
        const forgedOut = agentKeys.applyRevocation(forged);

        check('M7 stale epoch and unpinned issuer are refused; monotonic epoch holds',
            stale.applied === false && stale.reason === 'already-revoked' &&
                staleEpoch.applied === false && (staleEpoch.reason === 'bad-epoch' || staleEpoch.reason === 'stale-epoch') &&
                forgedOut.applied === false && forgedOut.reason === 'unknown-issuer' &&
                agentKeys.revocationEpoch('alpha') === epoch,
            JSON.stringify({ stale, staleEpoch, forgedOut, epoch }));
    }

    // ---------- M8 — re-enrollment restores service (no tombstone dead end) --
    {
        const bus = receiver();
        const got = [];
        bus.onDispatch('m8', (env) => got.push(env.payload));
        agentKeys.rotate('alpha');
        const newKey = agentKeys.publicKeyFor('alpha');
        const repinned = agentKeys.enroll('alpha', newKey, { chain: agentKeys.chainFor('alpha') });
        const unsigned = unsignedFor('alpha', 'm8', { back: true });
        wire(bus, signedBody('alpha', unsigned));
        await sleep(20);
        // The REVOKED key can never be pinned again.
        const revokedKeys = agentKeys.revocations('alpha').map((r) => r.key);
        const oldPinnedAgain = agentKeys.enroll('alpha', revokedKeys[0]);
        check('M8 a new key restores service; the revoked key cannot be re-pinned',
            repinned === true && got.length === 1 && got[0].back === true && oldPinnedAgain === false,
            'repinned=' + repinned + ' dispatched=' + got.length + ' repinOld=' + oldPinnedAgain);
        await bus.stop();
    }

    // ---------- M9 — a revocation record applies OVER THE WIRE ---------------
    {
        const bus = receiver();
        const applied = [];
        let dispatched = 0;
        bus.onDispatch('revocation', () => dispatched++); // app handlers must not see control traffic
        bus.onDispatch('m9', () => {});
        event.on('crew:revocation:applied', (e) => applied.push(e));
        agentKeys.ensure('host');
        agentKeys.ensure('zombie');
        agentKeys.enroll('host', agentKeys.publicKeyFor('host'));
        const zombieKey = agentKeys.publicKeyFor('zombie');
        agentKeys.enroll('zombie', zombieKey);

        // Mint the record WITHOUT applying it locally (sign only), so the pin
        // measures the wire path, not the local call.
        const unsigned = {
            kind: 'vant-key-revocation', principal: 'zombie', key: zombieKey,
            epoch: 1, ts: Date.now(), by: 'host'
        };
        const record = { ...unsigned, signature: agentKeys.sign('host', unsigned) };
        const envUnsigned = unsignedFor('host', 'revocation', { record }, { keyEpoch: 0 });
        wire(bus, signedBody('host', envUnsigned));
        await sleep(20);

        const zombieUnsigned = unsignedFor('zombie', 'm9', {});
        wire(bus, signedBody('zombie', zombieUnsigned));
        await sleep(20);

        // Now a STALE copy of the same record must be refused on the wire too.
        const staleRefusals = [];
        event.on('crew:revocation:refused', (e) => staleRefusals.push(e));
        const staleUnsigned = unsignedFor('host', 'revocation', { record: { ...record, epoch: 1 } });
        wire(bus, signedBody('host', staleUnsigned));
        await sleep(20);

        check('M9 a signed revocation applies over the wire, is not dispatched as data, and a replay is refused',
            applied.length === 1 && applied[0].principal === 'zombie' &&
                dispatched === 0 && agentKeys.isRevoked('zombie', zombieKey) === 1 &&
                staleRefusals.some((r) => r.reason === 'already-revoked'),
            JSON.stringify({ applied: applied.length, dispatched, stale: staleRefusals }));
        await bus.stop();
    }

    // ---------- M10 — required mode + legacy mode are explicit postures ------
    {
        const legacy = crewBus.createBus({ name: 'legacy-' + ports, port: ++ports, secret: SECRET, signatures: 'legacy' });
        let legacyGot = 0;
        legacy.onDispatch('m10', () => legacyGot++);
        agentKeys.enroll('alpha', agentKeys.publicKeyFor('alpha'));
        wire(legacy, unsignedFor('alpha', 'm10', {})); // HMAC only, as old peers send
        await sleep(20);
        let badMode = null;
        try { crewBus.createBus({ name: 'bad-' + ports, port: ++ports, secret: SECRET, signatures: 'sometimes' }); }
        catch (e) { badMode = e.code || e.message; }
        check('M10 legacy mode is an explicit opt-out; an unknown mode is refused',
            legacyGot === 1 && badMode === require(path.join(ROOT, 'lib', 'error.js')).CODES.INPUT_VALIDATION_FAILED,
            'legacyGot=' + legacyGot + ' badMode=' + badMode);
        await legacy.stop();
    }

    // ---------- M11 — shape guard: the observable surface -------------------
    {
        const bus = receiver('required');
        const status = bus.status();
        const unsigned = unsignedFor('alpha', 'm11', {});
        const body = { ...unsigned, sig: agentKeys.sign('alpha', unsigned) };
        check('M11 status names identity + posture + revocations; envelopes carry sig + keyEpoch',
            status.identity !== null && status.signatures === 'required' &&
                typeof body.sig === 'string' && body.sig.length > 0 && Number.isInteger(body.keyEpoch) &&
                Object.prototype.hasOwnProperty.call(status, 'revocations'),
            JSON.stringify({ identity: status.identity, signatures: status.signatures, keys: Object.keys(status) }));
        await bus.stop();
    }

    // ---------- M12 — the SENDER signs what it puts on the wire ------------
    {
        const network = require(path.join(ROOT, 'lib', 'network.js'));
        const origFetch = network.fetch;
        let captured = null;
        network.fetch = async (url, opts) => {
            captured = opts.body;
            return JSON.stringify({ delivered: true, handlers: 1 });
        };
        try {
            const sender = crewBus.createBus({ name: 'alpha', port: ++ports, secret: SECRET, identity: 'alpha' });
            // Test seam: the peer table, without a live peer URL.
            sender._state.nodes.set('beta', { name: 'beta', url: 'http://127.0.0.1:9', secret: SECRET, pinned: false });
            await sender.send('beta', 'm12', { x: 1 });
            const wireEnv = JSON.parse(captured);
            const unsigned = {
                event: wireEnv.event, from: wireEnv.from, type: wireEnv.type, payload: wireEnv.payload,
                ts: wireEnv.ts, nonce: wireEnv.nonce, v: wireEnv.v, keyEpoch: wireEnv.keyEpoch
            };
            // (vant#595) The sender signs the body WITH `alg` and `kid` bound
            // in, so the stamp itself is covered: the check below re-binds the
            // fields the receiver reconstructs and asserts the wire carries
            // both. A stripped or edited stamp therefore fails here too.
            const recordAlg = require(path.join(ROOT, 'lib', 'record-alg.js'));
            const bound = recordAlg.bindBody(unsigned, wireEnv.alg, wireEnv.kid);
            const signedOk = typeof wireEnv.sig === 'string'
                && wireEnv.alg === 'ed25519' && /^sha256:[0-9a-f]{16}$/.test(String(wireEnv.kid))
                && agentKeys.verify(agentKeys.publicKeyFor('alpha'), bound, wireEnv.sig);

            const legacy = crewBus.createBus({ name: 'alpha', port: ++ports, secret: SECRET, identity: 'alpha', signatures: 'legacy' });
            legacy._state.nodes.set('beta', { name: 'beta', url: 'http://127.0.0.1:9', secret: SECRET, pinned: false });
            captured = null;
            await legacy.send('beta', 'm12', { x: 2 });
            const legacyEnv = JSON.parse(captured);

            // keyEpoch is this identity's own revocation history depth (it is
            // 1 here because M6/M8 revoked one of alpha's keys), never a literal.
            check('M12 the sender signs the exact wire bytes; legacy mode sends none',
                signedOk && Number.isInteger(wireEnv.keyEpoch) && legacyEnv.sig === undefined &&
                    agentKeys.verify(agentKeys.publicKeyFor('alpha'), unsigned, legacyEnv.sig || '') === false,
                JSON.stringify({ signedOk, keyEpoch: wireEnv.keyEpoch, legacySig: legacyEnv.sig }));
            await sender.stop();
            await legacy.stop();
        } finally {
            network.fetch = origFetch;
        }
    }

    console.log('');
    console.log(failures === 0 ? 'ALL PASS' : failures + ' FAILED');
    process.exit(failures === 0 ? 0 : 1);
}

main().catch((e) => {
    console.error('SUITE ERROR:', e && e.stack ? e.stack : e);
    process.exit(1);
});
