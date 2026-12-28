#!/usr/bin/env node
/**
 * Known-gap residual: record-alg pending ledger (T1186-VANT-BQWXE).
 *
 * lib/consensus.js ballots and lib/agora-sync.js votes used to sign and verify
 * through lib/agent-keys.js directly, so they carried no `alg`/`kid` stamp and
 * could not refuse an unknown or downgraded algorithm. This suite pins the
 * converted paths:
 *   R1  a local consensus ballot is sealed by record-alg and its persisted
 *       record carries alg/kid/sig (signature remains as a legacy alias)
 *   R2  an exported ballot round-trips into a mirror topic with its stamp
 *   R3  a wire ballot with a valid stamp is adopted verified
 *   R4  an unknown algorithm is refused and never checked as ed25519
 *   R5  a wrong key id is refused
 *   R6  a stripped alg/kid stamp is a tamper, not a legacy pass
 *   R7  a legacy un-stamped ballot verifies inside the window and is refused
 *       after it
 *   R8  an explicit legacy HMAC agentSecret still works and is not stamped
 *   R9  agora-sync's vote envelope carries alg/kid/sig and the owner accepts
 *       the stamped ballot; a tampered stamp is dropped
 */

'use strict';

const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const { runNode } = require('./_child');
const scratch = require('./scratch-brain').scratchBrain('record-alg-ballots-' + process.pid.toString(36));

require(path.join(ROOT, 'lib', 'sandbox')).defaultSandbox.setCapabilities({
    canRead: true, canWrite: true, canNetwork: true, canTrade: true, canSpawn: true
});

const consensus = require(path.join(ROOT, 'lib', 'consensus'));
const agoraSync = require(path.join(ROOT, 'lib', 'agora-sync'));
const agentKeys = require(path.join(ROOT, 'lib', 'agent-keys'));
const recordAlg = require(path.join(ROOT, 'lib', 'record-alg'));

let passed = 0;
let failed = 0;
function ok(name, cond, detail) {
    if (cond) { passed++; console.log('  \u2713 ' + name); }
    else { failed++; console.log('  \u2717 ' + name + (detail ? ': ' + String(detail).slice(0, 300) : '')); }
}

function withEnv(name, value, fn) {
    const prev = process.env[name];
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
    try { return fn(); } finally {
        if (prev === undefined) delete process.env[name];
        else process.env[name] = prev;
    }
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const payload = (topic, agentId, outcome, ts) => ({ kind: 'vant-vote', topic, agentId, outcome, ts });
const FUTURE = '2099-12-31';
const PAST = '2020-01-01';
const OPTS = { ballot: ['yes', 'no'], minQuorum: 5, useTrustWeight: false, requireRegistry: false };

function enroll(name) {
    const kp = agentKeys.ensure(name);
    agentKeys.enroll(name, kp.publicKey);
    return kp;
}

function wireSnapshot(topic, votes) {
    const now = Date.now();
    return {
        topic,
        votes,
        minQuorum: 5,
        threshold: 0.51,
        created: now - 1000,
        deadline: now + 3600000,
        from: 'wire-peer'
    };
}

(async () => {
    console.log('\n=== record-alg ballots (T1186-VANT-BQWXE) ===\n');

    // ---- R1: local consensus ballot carries alg/kid/sig ------------------
    {
        enroll('rg-local');
        await consensus.create('rg-local-topic', OPTS);
        await consensus.vote('rg-local-topic', 'yes', 'rg-local', { requireRegistry: false });
        const rec = consensus.get('rg-local-topic').votes['rg-local'];
        const pem = agentKeys.enrolledKey('rg-local');
        ok('R1a a local ballot carries alg, kid and sig', !!rec && rec.alg === 'ed25519' && rec.kid === recordAlg.keyId(pem) && typeof rec.sig === 'string' && rec.sig.length > 0, JSON.stringify(rec));
        ok('R1b signature stays as a compatibility alias for sig', rec && rec.signature === rec.sig, JSON.stringify(rec));
        ok('R1c the stamped record verifies through record-alg', rec && recordAlg.verifySealed({
            record: { alg: rec.alg, kid: rec.kid, sig: rec.sig },
            body: payload('rg-local-topic', 'rg-local', 'yes', rec.ts),
            pem
        }).ok === true, JSON.stringify(rec));
    }

    // ---- R2: export -> fresh child process merge preserves the stamp ----
    {
        const snap = consensus.exportTopic('rg-local-topic');
        const pem = agentKeys.enrolledKey('rg-local');
        const childScript = [
            "const path = require('path');",
            "const ROOT = process.cwd();",
            "require(path.join(ROOT, 'tests', 'scratch-brain')).scratchBrain('rg-child-' + process.pid.toString(36));",
            "require(path.join(ROOT, 'lib', 'sandbox')).defaultSandbox.setCapabilities({ canRead: true, canWrite: true, canNetwork: true, canTrade: true, canSpawn: true });",
            "const agentKeys = require(path.join(ROOT, 'lib', 'agent-keys'));",
            "agentKeys.enroll('rg-local', process.env.RG_PEM);",
            "const consensus = require(path.join(ROOT, 'lib', 'consensus'));",
            "const snap = JSON.parse(process.env.RG_SNAP);",
            "const merged = consensus.mergeTopic(snap);",
            "const led = consensus.get(snap.topic);",
            "console.log(JSON.stringify({ merged, rec: led && led.votes['rg-local'] || null }));"
        ].join('\n');
        const out = await runNode(childScript, {
            env: Object.assign({}, process.env, { RG_SNAP: JSON.stringify(snap), RG_PEM: pem }),
            timeoutMs: 30000
        });
        const line = out.trim().split('\n').filter((l) => l.startsWith('{')).pop() || '{}';
        const parsed = JSON.parse(line);
        ok('R2 export merged by a fresh child process keeps alg/kid/sig and verified', parsed.merged && parsed.merged.merged === true && parsed.merged.created === true && parsed.rec && parsed.rec.alg === 'ed25519' && /^sha256:/.test(parsed.rec.kid) && typeof parsed.rec.sig === 'string' && parsed.rec.verified === true, JSON.stringify(parsed));
    }

    // ---- R3-R6: wire verification of stamped ballots ---------------------
    {
        enroll('rg-wire');
        const pem = agentKeys.enrolledKey('rg-wire');
        const goodTs = Date.now();
        const good = recordAlg.seal('rg-wire', payload('rg-wire-good', 'rg-wire', 'yes', goodTs));
        const goodVote = { outcome: 'yes', signature: good.sig, alg: good.alg, kid: good.kid, sig: good.sig, ts: goodTs };
        consensus.mergeTopic(wireSnapshot('rg-wire-good', { 'rg-wire': goodVote }));
        const adopted = consensus.get('rg-wire-good').votes['rg-wire'];
        ok('R3 a valid stamped wire ballot is adopted and verified', adopted && adopted.verified === true && adopted.alg === 'ed25519' && adopted.kid === recordAlg.keyId(pem) && adopted.sig === good.sig, JSON.stringify(adopted));

        const unknownTs = Date.now();
        const unknown = recordAlg.seal('rg-wire', payload('rg-wire-unknown', 'rg-wire', 'yes', unknownTs));
        consensus.mergeTopic(wireSnapshot('rg-wire-unknown', {
            'rg-wire': { outcome: 'yes', signature: unknown.sig, alg: 'rsa-2048-sha256', kid: unknown.kid, sig: unknown.sig, ts: unknownTs }
        }));
        ok('R4 an unknown algorithm is refused and never checked as ed25519', !consensus.get('rg-wire-unknown').votes['rg-wire'], JSON.stringify(consensus.get('rg-wire-unknown').votes));

        const wrongKidTs = Date.now();
        const wrongKid = recordAlg.seal('rg-wire', payload('rg-wire-kid', 'rg-wire', 'yes', wrongKidTs));
        consensus.mergeTopic(wireSnapshot('rg-wire-kid', {
            'rg-wire': { outcome: 'yes', signature: wrongKid.sig, alg: wrongKid.alg, kid: 'sha256:0000000000000000', sig: wrongKid.sig, ts: wrongKidTs }
        }));
        ok('R5 a wrong key id is refused', !consensus.get('rg-wire-kid').votes['rg-wire'], JSON.stringify(consensus.get('rg-wire-kid').votes));

        const strippedTs = Date.now();
        const stripped = recordAlg.seal('rg-wire', payload('rg-wire-stripped', 'rg-wire', 'yes', strippedTs));
        consensus.mergeTopic(wireSnapshot('rg-wire-stripped', {
            'rg-wire': { outcome: 'yes', signature: stripped.sig, sig: stripped.sig, ts: strippedTs }
        }));
        ok('R6 a stripped alg/kid stamp after signing is refused, not treated as legacy', !consensus.get('rg-wire-stripped').votes['rg-wire'], JSON.stringify(consensus.get('rg-wire-stripped').votes));
    }

    // ---- R7: legacy un-stamped ballot window -----------------------------
    {
        enroll('rg-legacy');
        const ts = Date.now();
        const raw = payload('rg-legacy-window', 'rg-legacy', 'yes', ts);
        const legacySig = agentKeys.sign('rg-legacy', raw);
        withEnv('VANT_ALG_LEGACY_UNTIL', FUTURE, () => {
            consensus.mergeTopic(wireSnapshot('rg-legacy-window', {
                'rg-legacy': { outcome: 'yes', signature: legacySig, ts }
            }));
        });
        const rec = consensus.get('rg-legacy-window') && consensus.get('rg-legacy-window').votes['rg-legacy'];
        ok('R7a a legacy un-stamped ballot verifies inside the window', rec && rec.verified === true && rec.alg === undefined && rec.signature === legacySig, JSON.stringify(rec));
        const ts2 = Date.now();
        const raw2 = payload('rg-legacy-closed', 'rg-legacy', 'yes', ts2);
        const legacySig2 = agentKeys.sign('rg-legacy', raw2);
        withEnv('VANT_ALG_LEGACY_UNTIL', PAST, () => {
            consensus.mergeTopic(wireSnapshot('rg-legacy-closed', {
                'rg-legacy': { outcome: 'yes', signature: legacySig2, ts: ts2 }
            }));
        });
        ok('R7b after the window closes the un-stamped ballot is refused', !consensus.get('rg-legacy-closed').votes['rg-legacy'], JSON.stringify(consensus.get('rg-legacy-closed').votes));
    }

    // ---- R8: explicit legacy HMAC path -----------------------------------
    {
        await consensus.create('rg-hmac-topic', OPTS);
        await consensus.vote('rg-hmac-topic', 'yes', 'rg-hmac', { requireRegistry: false, agentSecret: 'legacy-shared-secret' });
        const rec = consensus.get('rg-hmac-topic').votes['rg-hmac'];
        ok('R8 explicit agentSecret still signs a legacy HMAC ballot with no alg stamp', rec && typeof rec.signature === 'string' && rec.signature.length > 0 && rec.alg === undefined && rec.verified === true, JSON.stringify(rec));
    }

    // ---- R9: agora-sync vote envelope and remote verification ------------
    {
        // Client side: sync.vote signs through record-alg and sends the stamp.
        const handlers = new Map();
        const sent = [];
        let acked = false;
        const clientBus = {
            onDispatch: (t, fn) => handlers.set(t, fn),
            send: async (to, type, payloadObj) => {
                sent.push({ to, type, payload: payloadObj });
                if (type === 'vote') {
                    setImmediate(() => {
                        acked = true;
                        const h = handlers.get('vote.ack');
                        if (h) h({ from: to, payload: { reqId: payloadObj.reqId, result: { error: null, code: null, status: 'quorum', totalVotes: 1 } } });
                    });
                }
                return { ok: true, handlers: type === 'vote' ? 1 : 0 };
            },
            nodes: () => [{ name: 'rg-owner' }],
            status: () => ({ name: 'rg-client-bus', agentId: 'rg-client' })
        };
        const result = await agoraSync.vote(clientBus, 'rg-owner', 'rg-client-topic', 'yes', { pushFirst: false, timeoutMs: 1000 });
        const vreq = sent.find((s) => s.type === 'vote');
        ok('R9a sync.vote sends alg/kid/sig and keeps signature as an alias', result.voted === true && acked && vreq && vreq.payload.alg === 'ed25519' && /^sha256:/.test(vreq.payload.kid) && typeof vreq.payload.sig === 'string' && vreq.payload.signature === vreq.payload.sig, JSON.stringify({ result, payload: vreq && vreq.payload }));

        // Owner side: a stamped peer ballot verifies; a tampered alg is dropped.
        const ownerHandlers = new Map();
        const ownerSent = [];
        const ownerBus = {
            onDispatch: (t, fn) => ownerHandlers.set(t, fn),
            send: async (to, type, payloadObj) => { ownerSent.push({ to, type, payload: payloadObj }); return { ok: true, handlers: 1 }; },
            nodes: () => [{ name: 'rg-peer' }],
            status: () => ({ name: 'rg-owner-bus', agentId: 'rg-owner-agent' })
        };
        agoraSync.install(ownerBus);
        enroll('rg-peer');
        await consensus.create('rg-remote-stamped', OPTS);
        const ts = Date.now();
        const sealed = recordAlg.seal('rg-peer', payload('rg-remote-stamped', 'rg-peer', 'yes', ts));
        ownerHandlers.get('vote')({ from: 'rg-peer', payload: { topic: 'rg-remote-stamped', outcome: 'yes', agentId: 'rg-peer', reqId: 'str1', ts, signature: sealed.sig, alg: sealed.alg, kid: sealed.kid, sig: sealed.sig } });
        await sleep(50);
        const rec = consensus.get('rg-remote-stamped') && consensus.get('rg-remote-stamped').votes['rg-peer'];
        ok('R9b the owner accepts a stamped remote ballot and stores its stamp', rec && rec.verified === true && rec.alg === 'ed25519' && rec.kid === sealed.kid && rec.sig === sealed.sig, JSON.stringify(rec));

        await consensus.create('rg-remote-tampered', OPTS);
        const ts2 = Date.now();
        const sealed2 = recordAlg.seal('rg-peer', payload('rg-remote-tampered', 'rg-peer', 'yes', ts2));
        ownerHandlers.get('vote')({ from: 'rg-peer', payload: { topic: 'rg-remote-tampered', outcome: 'yes', agentId: 'rg-peer', reqId: 'bad1', ts: ts2, signature: sealed2.sig, alg: 'rsa-2048-sha256', kid: sealed2.kid, sig: sealed2.sig } });
        await sleep(50);
        ok('R9c the owner drops a remote ballot with an unknown algorithm', !consensus.get('rg-remote-tampered').votes['rg-peer'], JSON.stringify(consensus.get('rg-remote-tampered').votes));
        const ack = ownerSent.find((s) => s.type === 'vote.ack' && s.payload && s.payload.reqId === 'bad1');
        ok('R9d the dropped ballot is acked as E_BAD_SIGNATURE', ack && ack.payload.result && ack.payload.result.code === 'E_BAD_SIGNATURE', JSON.stringify(ack && ack.payload));
    }

    console.log('\n  ' + passed + ' passed, ' + failed + ' failed\n');
    process.exitCode = failed ? 1 : 0;
})().catch((e) => { console.error('suite error:', e && e.stack ? e.stack : e); process.exit(1); });
