#!/usr/bin/env node
'use strict';
/**
 * Known-gap pins for mesh signatures (T1132-VANT-H8WC4).
 *
 * The crew bus now defaults to the `required` signature posture: an envelope
 * from a peer whose key is not pinned is refused unless the operator explicitly
 * opts into `auto` (or the legacy HMAC-only window). These pins grade that
 * default through the real webhook event seam, with explicit opt-ins as
 * controls.
 *
 * Run: node tests/known-gap-mesh-signatures.test.js
 */

const path = require('path');

const ROOT = path.resolve(__dirname, '..');
require('./scratch-brain').scratchBrain('known-gap-mesh-signatures-' + Date.now().toString(36));

const agentKeys = require(path.join(ROOT, 'lib', 'agent-keys.js'));
const crewBus = require(path.join(ROOT, 'lib', 'crew-bus.js'));
const recordAlg = require(path.join(ROOT, 'lib', 'record-alg.js'));
const event = require(path.join(ROOT, 'lib', 'event.js'));

const SECRET = 'known-gap-mesh-signatures-secret-' + process.pid;
let failures = 0;
let seq = 0;

function check(name, ok, detail) {
    if (!ok) failures++;
    console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${ok ? '' : ': ' + detail}`);
}

function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

function uniquePort() { return 59000 + (process.pid % 400) + (++seq); }

function makeBus(suffix, mode) {
    const opts = { name: 'kg-' + suffix + '-' + process.pid, port: uniquePort(), secret: SECRET };
    if (mode !== undefined) opts.signatures = mode;
    return crewBus.createBus(opts);
}

function unsignedFor(from, type, payload, extra = {}) {
    return Object.assign({
        event: 'crew.' + type,
        from,
        type,
        payload,
        ts: Date.now(),
        nonce: ++seq,
        v: { ...crewBus.ENVELOPE_V },
        keyEpoch: 0
    }, extra);
}

function wire(bus, body) {
    event.emit('webhook:crew.' + body.type, {
        webhook: bus.status().name,
        source: 'vant-crew',
        event: body.event,
        body
    });
}

async function main() {
    const priorEnv = process.env.VANT_CREW_SIGNATURES;
    delete process.env.VANT_CREW_SIGNATURES;
    try {
        // K1 — the default posture is required; explicit modes (opts or env) are opt-ins.
        const defaultBus = makeBus('default');
        const autoBus = makeBus('auto', 'auto');
        const legacyBus = makeBus('legacy', 'legacy');
        process.env.VANT_CREW_SIGNATURES = 'auto';
        const envAutoBus = makeBus('envauto');
        delete process.env.VANT_CREW_SIGNATURES;
        let badMode = null;
        try { makeBus('bad', 'sometimes'); } catch (e) { badMode = e.code || e.message; }
        check('K1 default configure posture is required; auto and legacy are explicit',
            defaultBus.status().signatures === 'required' &&
                autoBus.status().signatures === 'auto' &&
                legacyBus.status().signatures === 'legacy' &&
                envAutoBus.status().signatures === 'auto' &&
                badMode === 'INPUT_VALIDATION_FAILED',
            JSON.stringify({
                default: defaultBus.status().signatures,
                auto: autoBus.status().signatures,
                legacy: legacyBus.status().signatures,
                envAuto: envAutoBus.status().signatures,
                badMode
            }));

        // K2 — default refuses an unsigned envelope from an unpinned peer.
        {
            const refusals = [];
            const onRefused = (e) => { if (e && e.type === 'k2') refusals.push(e); };
            event.on('crew:peer:refused', onRefused);
            let dispatched = 0;
            defaultBus.onDispatch('k2', () => dispatched++);
            wire(defaultBus, unsignedFor('nobody', 'k2', {}));
            await sleep(25);
            check('K2 default required refuses an unsigned unpinned envelope',
                dispatched === 0 && refusals.some((r) => r.reason === 'unsigned-envelope'),
                'dispatched=' + dispatched + ' reasons=' + JSON.stringify(refusals.map((r) => r.reason)));
        }

        // K3 — default refuses a signed envelope whose sender key is unknown/unpinned.
        {
            const refusals = [];
            const onRefused = (e) => { if (e && e.type === 'k3') refusals.push(e); };
            event.on('crew:peer:refused', onRefused);
            let dispatched = 0;
            defaultBus.onDispatch('k3', () => dispatched++);
            const body = unsignedFor('stranger-' + process.pid, 'k3', {});
            wire(defaultBus, { ...body, alg: 'ed25519', kid: 'sha256:0000000000000000', sig: 'not-a-real-signature' });
            await sleep(25);
            check('K3 default required refuses an unknown unpinned signer key',
                dispatched === 0 && refusals.some((r) => r.reason === 'unknown-key'),
                'dispatched=' + dispatched + ' reasons=' + JSON.stringify(refusals.map((r) => r.reason)));
        }

        // K4 — explicit auto remains a deliberate legacy window; pinned peers still must sign.
        {
            let autoDispatched = 0;
            autoBus.onDispatch('k4', () => autoDispatched++);
            wire(autoBus, unsignedFor('nobody', 'k4', {}));
            await sleep(25);
            const pinnedName = 'kg-pinned-' + process.pid;
            agentKeys.ensure(pinnedName);
            agentKeys.enroll(pinnedName, agentKeys.publicKeyFor(pinnedName));
            const refusals = [];
            const onRefused = (e) => { if (e && e.type === 'k4b') refusals.push(e); };
            event.on('crew:peer:refused', onRefused);
            autoBus.onDispatch('k4b', () => autoDispatched++);
            wire(autoBus, unsignedFor(pinnedName, 'k4b', {}));
            await sleep(25);
            check('K4 explicit auto accepts an unpinned envelope and still refuses a pinned peer without a signature',
                autoDispatched === 1 && refusals.some((r) => r.reason === 'unsigned-envelope'),
                'autoDispatched=' + autoDispatched + ' reasons=' + JSON.stringify(refusals.map((r) => r.reason)));
        }

        // K5 — default required accepts a pinned signed peer and refuses the key after revocation.
        {
            const bus = makeBus('pinned');
            const peer = 'kg-peer-' + process.pid;
            agentKeys.ensure(peer);
            agentKeys.enroll(peer, agentKeys.publicKeyFor(peer));
            let dispatched = 0;
            bus.onDispatch('k5', () => dispatched++);
            const okUnsigned = unsignedFor(peer, 'k5', { ok: true });
            const okSealed = recordAlg.seal(peer, okUnsigned);
            wire(bus, { ...okUnsigned, alg: okSealed.alg, kid: okSealed.kid, sig: okSealed.sig });
            await sleep(25);
            const delivered = dispatched;
            const refusals = [];
            const onRefused = (e) => { if (e && e.type === 'k5r') refusals.push(e); };
            event.on('crew:peer:refused', onRefused);
            bus.onDispatch('k5r', () => dispatched++);
            await bus.revokePeer(peer);
            const revokedUnsigned = unsignedFor(peer, 'k5r', {});
            const revokedSealed = recordAlg.seal(peer, revokedUnsigned);
            wire(bus, { ...revokedUnsigned, alg: revokedSealed.alg, kid: revokedSealed.kid, sig: revokedSealed.sig });
            await sleep(25);
            check('K5 default required dispatches a pinned signed peer and refuses the revoked key',
                delivered === 1 && dispatched === 1 && refusals.some((r) => r.reason === 'revoked-key'),
                'delivered=' + delivered + ' dispatched=' + dispatched +
                    ' reasons=' + JSON.stringify(refusals.map((r) => r.reason)));
            await bus.stop();
        }

        await defaultBus.stop();
        await autoBus.stop();
        await legacyBus.stop();
        await envAutoBus.stop();
    } finally {
        if (priorEnv === undefined) delete process.env.VANT_CREW_SIGNATURES;
        else process.env.VANT_CREW_SIGNATURES = priorEnv;
    }

    console.log('');
    console.log(failures === 0 ? 'ALL PASS' : failures + ' FAILED');
    process.exit(failures === 0 ? 0 : 1);
}

main().catch((e) => {
    console.error('SUITE ERROR:', e && e.stack ? e.stack : e);
    process.exit(1);
});
