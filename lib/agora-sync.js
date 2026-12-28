/**
 * Agora State Sync (pass 49 / next-wave candidate 2)
 *
 * Cross-machine consensus sync over the crew-bus. The hazard: protocol
 * state is per-node (per-brain state/ files); a peer that never saw topic
 * X could not vote on it, and a peer with stale state could not count the
 * votes cast after its last hydration. demo-v02's re-hydrate trick only
 * works for same-disk processes — real nodes are on different machines.
 *
 * Design: a PULL round-trip, not replication. The node that is missing a
 * topic asks the node that owns it:
 *
 *   A -> B  crew.state.request  { topic }            (signed, scope-gated)
 *   B -> A  crew.state        { ledger, from }       (signed, scope-gated)
 *
 * B answers by re-reading its LIVE ledger at reply time (stale-cache-
 * proof: B may have voted after A's last view). A merges via
 * consensus.mergeTopic, which re-derives ALL derived fields (status,
 * outcomes, hash) locally — the wire never declares a topic passed.
 * Scope rides the payload: crew-bus drops scoped envelopes for non-
 * members (pass 40 rule), so a team-private topic is invisible to
 * outsiders on BOTH legs.
 *
 * Security posture: rides crew-bus's HMAC envelope auth (pass 42,
 * fail-closed), the webhook inbound gate, and the scope gate. No new
 * crypto. The reply handler validates before merge (consensus side).
 *
 * Usage (node B, the owner):
 *   const sync = require('./agora-sync');
 *   sync.install(bus);            // wires dispatchers
 *
 * Usage (node A, the peer missing a topic):
 *   const result = await sync.pull(bus, 'node-b', 'topic-name');
 *   // -> { pulled: true, merged: { adopted, created } } or { pulled: false, reason }
 */

const crypto = require('crypto');
const errors = require('./error');  // (pass 169) backbone wiring: coded errors

// One listener set per bus instance (install is idempotent per bus).
const _installed = new WeakSet();
// (pass 56) Strong refs to installed buses for status() — install() already
// holds them via the dispatchers; these just make the roster inspectable.
const _busRefs = new Map(); // label -> bus

/**
 * Wire the crew.state.request / crew.state dispatchers onto a bus.
 * Call once per node on the OWNER side (the node whose consensus is the
 * source of truth for its topics). Idempotent.
 *
 * @param {object} bus - a createBus() instance (or the singleton)
 * @param {object} [opts] - { maxTopicLength, replyTimeoutMs }
 */
function install(bus, opts = {}) {
    if (!bus || typeof bus.onDispatch !== 'function') {
        throw new errors.VantError('agora-sync.install: bus required', { code: errors.CODES.INPUT_VALIDATION_FAILED });
    }
    if (_installed.has(bus)) return { installed: true, already: true };
    _installed.add(bus);
    _busRefs.set(busName(bus) || ('bus-' + _busRefs.size), bus);

    const MAX_TOPIC = Math.min(parseInt(opts.maxTopicLength, 10) || 100, 100);
    // (T1191-VANT-RC518) Optional strict ballot policy for this bus: when
    // allowLegacy is false, consensus refuses legacy string/pre-stamp ballots
    // even inside the open record-alg legacy window.
    const allowLegacy = opts && opts.allowLegacy === false ? false : undefined;

    // A peer asks us for a topic we (may) own. Re-read LIVE state at reply
    // time — never a cached view. Reply over the SAME shared-secret channel
    // by looking the requester up in OUR registered peers.
    bus.onDispatch('state.request', (env) => {
        const from = env && env.from;
        const topic = env && env.payload && env.payload.topic;
        if (typeof topic !== 'string' || topic.length < 1 || topic.length > MAX_TOPIC) {
            return; // malformed ask: drop silently (bad actors learn nothing)
        }
        let peers;
        try { peers = bus.nodes(); } catch (e) { peers = []; }
        if (!peers.some((p) => p.name === from)) {
            // Only answer registered peers — an unknown origin does not get
            // a state oracle, even though the envelope was signed.
            return;
        }
        let ledger = null;
        let tallyHash = null;
        try {
            const consensus = require('./consensus');
            ledger = consensus.exportTopic(topic);
            // (pass 387 / audit) OWNER-SIDE scope gate. The reply NESTS the
            // ledger, so the crew-bus envelope gate (which reads top-level
            // payload.scope) never sees this topic's scope — without this
            // check a registered peer outside the scope received the FULL
            // scoped ledger, votes and identities included (probe-verified:
            // labs/probe-state-scope-leak.js). Withhold as null —
            // indistinguishable from not-found, the design rule below.
            if (ledger && ledger.scope) {
                let visible = false;
                try {
                    const scopeMod = require('./scope');
                    visible = !!scopeMod.canAccess({ scope: ledger.scope }, _senderPrincipal(from));
                } catch (e) { visible = false; } // scope layer broken: fail-closed
                if (!visible) ledger = null;
            }
            // (pass 184) WIRING candidate 3: transport verify on the state
            // keeper (Wave F §7 adoption wave 2). The owner stamps its reply
            // with the LOCALLY re-derived tally hash of the ledger it is
            // sending — the asker's mergeTopic re-derives everything locally,
            // so a snapshot whose claimed hash cannot be re-derived after
            // merge is detectable on the ASKER side instead of silently
            // adopted. The owner asserts nothing about truth: the stamp is
            // "this is what I have", the asker verifies against its OWN re-tally.
            if (ledger) {
                try {
                    const t = consensus.tally(topic);
                    tallyHash = t && t.hash ? String(t.hash).slice(0, 128) : null;
                } catch (e) { tallyHash = null; }
            }
        } catch (e) { ledger = null; }
        // Reply even when null ({ ledger: null }) so the asker can stop
        // retrying instead of timing out. Null reply is NOT distinguishable
        // from "exists but scope-hidden" by design (crew-bus scope gate
        // already dropped the latter before we saw it).
        const reply = bus.send(from, 'state', { ledger, tallyHash, from: busName(bus), reqId: env.payload.reqId || null })
            .catch(() => { /* reply is best-effort; asker has a timeout */ });
        if (reply && typeof reply.catch === 'function') { /* floating on purpose */ }
    });

    // (pass 50 / next-wave 3) Distributed agora: a peer casts a vote on
    // OUR topic by envelope. The OWNER runs consensus's FULL gate stack
    // locally — scope resolves where the team registry lives (owner),
    // requireRegistry verifies the voter against the owner's registry,
    // quarantine + one-vote + deadline all apply unchanged. The wire
    // carries only { topic, outcome, agentId }; every trust decision stays
    // local. Remote agents must be PRE-REGISTERED (vetted) in the owner's
    // node-registry — the genesis flow — or the ack returns the denial.
    bus.onDispatch('vote', (env) => {
        const from = env && env.from;
        const p = env && env.payload;
        if (!p || typeof p.topic !== 'string' || typeof p.outcome !== 'string' || !p.outcome || typeof p.agentId !== 'string' || !/^[a-zA-Z0-9_-]+$/.test(p.agentId)) {
            return; // malformed ballot: drop
        }
        let peers;
        try { peers = bus.nodes(); } catch (e) { peers = []; }
        if (!peers.some((n) => n.name === from)) return; // registered peers only
        // (pass 387 / audit) IDENTITY BINDING. A signed envelope proves the
        // sending NODE's key — NOT that the node owns the agent it claims to
        // vote for. The shared mesh secret (genesis boots both ends with the
        // same pair secret; the tests use one SECRET across all nodes) means
        // any registered peer could otherwise cast a ballot AS any other
        // registry-known agent (probe-verified: peer-c voted as victim-agent,
        // the owner counted + attributed it). Resolve the sender's VETTED
        // principal through the same registry anchor genesis writes (node
        // name -> agent id) and require the claimed agentId to be that
        // principal; when no binding was vetted the node-name convention
        // stands (principal = from). Fail-closed: a mismatch is dropped.
        if (p.agentId !== _senderPrincipal(from)) return;
        // consensus.vote is lock-wrapped (returns a PROMISE). Keep this
        // dispatcher synchronous (crew-bus try/catch won't see async
        // rejections) and ack from the promise's own resolution.
        const ballot = {
            // (pass 388) Carry the voter's OWN signature + ts through so
            // consensus verifies the ballot against the voter's enrolled
            // key instead of re-signing it under our key. `remote:true`
            // makes the owner's vote() FAIL CLOSED when the signature is
            // absent — without it the missing signature fell into the
            // local-signing branch and the owner minted a key for the
            // peer's principal, vouching for a ballot it never signed.
            remote: true,
            signature: typeof p.signature === 'string' ? p.signature : undefined,
            ts: Number.isFinite(p.ts) ? p.ts : undefined
        };
        // Carry the record-alg stamp from the voter so the owner verifies the
        // exact algorithm/key claim, not just a bare legacy signature.
        if (p.alg !== undefined) ballot.alg = typeof p.alg === 'string' ? p.alg : null;
        if (p.kid !== undefined) ballot.kid = typeof p.kid === 'string' ? p.kid : null;
        if (p.sig !== undefined) ballot.sig = typeof p.sig === 'string' ? p.sig : null;
        if (allowLegacy === false) ballot.allowLegacy = false;
        Promise.resolve()
            .then(() => require('./consensus').vote(p.topic, p.outcome, p.agentId, ballot))
            .then(async (result) => {
                // A ballot implies the ledger: when we do not hold the topic
                // yet, ask the voter (a registered peer, and the party that
                // HAS it) for the ledger, merge, then retry ONCE. This is the
                // self-healing half of the auto-push on the asker side.
                if (result && result.error === 'Vote not found') {
                    const got = await pull(bus, from, p.topic, { timeoutMs: 3000 }).catch(() => null);
                    if (got && got.pulled && got.merged && got.merged.merged !== false) {
                        return require('./consensus').vote(p.topic, p.outcome, p.agentId, ballot);
                    }
                }
                return result;
            })
            .then((result) => {
                // Ack with the verdict (trimmed — no ledger dump on the vote leg).
                return bus.send(from, 'vote.ack', {
                    reqId: p.reqId || null,
                    result: {
                        error: result && result.error ? String(result.error).slice(0, 120) : null,
                        code: result && result.code ? String(result.code).slice(0, 40) : null,
                        status: result && result.status ? String(result.status).slice(0, 20) : null,
                        totalVotes: result && Number.isFinite(result.totalVotes) ? result.totalVotes : null
                    },
                    from: busName(bus)
                });
            })
            .catch((e) => {
                // Gate threw or ack failed — try to ack the error once.
                bus.send(from, 'vote.ack', {
                    reqId: p.reqId || null,
                    result: { error: 'vote_failed: ' + String(e.message).slice(0, 100), code: null, status: null, totalVotes: null },
                    from: busName(bus)
                }).catch(() => { /* ack is best-effort */ });
            });
    });

    // (pass 50) The vote ACK leg: resolves the voter's pending promise.
    // A dedicated dispatcher — the ack is a crew.vote.ack envelope, and
    // without this handler a REAL bus would silently drop it (the stub
    // test caught exactly that).
    bus.onDispatch('vote.ack', (env) => {
        const payload = env && env.payload;
        if (!payload || typeof payload !== 'object' || !payload.result) return;
        const pending = _pending.get(pendingKey(bus, payload.reqId));
        if (!pending) return; // unsolicited / late ack — drop
        // (pass 51 / live-fire) Sender binding: the ack must come from the
        // node the ballot was addressed to. reqId alone is not proof — a
        // hostile registered peer that observes a reqId must not be able
        // to forge a "vote accepted" verdict onto our pending promise.
        if (pending.from && env.from !== pending.from) return;
        clearTimeout(pending.timer);
        _pending.delete(pendingKey(bus, payload.reqId));
        pending.resolve({
            voted: !payload.result.error,
            reason: payload.result.error || null,
            code: payload.result.code || null,
            tally: payload.result.status ? { status: payload.result.status, totalVotes: payload.result.totalVotes } : null
        });
    });

    // (pass 49) Return leg: a peer that VOTED on a synced topic pushes
    // its updated ledger back so the owner's tally reflects the crew's
    // votes, not just local ones. Same merge invariants: adopt only
    // unknown agents' votes, in-memory wins on conflict, status re-derived
    // locally by tally() — a push can never declare a topic passed, it can
    // only add ballots the owner then tallies itself.
    bus.onDispatch('state.push', (env) => {
        const from = env && env.from;
        const ledger = env && env.payload && env.payload.ledger;
        if (!ledger || typeof ledger !== 'object') return;
        let peers;
        try { peers = bus.nodes(); } catch (e) { peers = []; }
        if (!peers.some((p) => p.name === from)) return; // registered peers only
        try {
            // (pass 387 / audit) An UNSOLICITED push may only carry the
            // sender's OWN ballot. The wire proves the sending NODE's key,
            // not each carried ballot's identity — without this a registered
            // peer stuffs ballots for other nodes' agents (probe-verified via
            // state.push: peer-c's ballot for victim-agent was counted).
            // Foreign votes are learned by pulling the owner you trust, never
            // adopted from a push.
            require('./consensus').mergeTopic({ ...ledger, syncedFrom: from },
                { admitVote: (agentId) => agentId === _senderPrincipal(from), allowLegacy });
        } catch (e) { /* malformed push: drop — sender's ack shows 0 handlers */ }
    });

    // The reply leg: merge the ledger (consensus.mergeTopic re-derives
    // everything). Registered so the owner side ALSO tolerates pulls from
    // peers it owns topics for (symmetric install is normal).
    bus.onDispatch('state', (env) => {
        const payload = env && env.payload;
        if (!payload || typeof payload !== 'object') return;
        const pending = _pending.get(pendingKey(bus, payload.reqId));
        if (!pending) return; // unsolicited / late reply — drop
        // (pass 51 / live-fire) Sender binding, pull leg: the ledger reply
        // must come from the node that was ASKED. A third peer replaying
        // (or forging) a reqId it observed must not be able to feed our
        // merge path a snapshot of its choosing.
        if (pending.from && env.from !== pending.from) return;
        clearTimeout(pending.timer);
        _pending.delete(pendingKey(bus, payload.reqId));
        pending.resolve({ pulled: payload.ledger ? true : false, reason: payload.ledger ? null : 'not_found', envelope: { from: env.from }, ledger: payload.ledger || null, tallyHash: payload.tallyHash ? String(payload.tallyHash).slice(0, 128) : null });
    });

    // (pass 58 / Wave C) Gossip summary leg: a registered peer asks what
    // topics we have. OWN-SIDE SCOPE FILTER: we summarize OUR ledgers and
    // strip every scoped topic the asker cannot access — scope resolves
    // HERE where the team registry lives (pass-50 rule); the asker's
    // member set never rides the wire and a scoped topic is never NAMED
    // to a non-member. Only topic names leave; details ride the gated
    // pull legs. Bounded summary.
    bus.onDispatch('gossip.request', (env) => {
        const from = env && env.from;
        const p = env && env.payload;
        if (!p) return;
        let peers;
        try { peers = bus.nodes(); } catch (e) { peers = []; }
        if (!peers.some((n) => n.name === from)) return; // registered peers only
        let topics = [];
        try {
            const scope = require('./scope');
            const consensus = require('./consensus');
            // (pass 387 / audit) Scope resolves the asker's VETTED principal,
            // not the node name — the same rule msg.request and
            // status.request use. Membership is by agent id; keying the
            // filter on the crew node name wrongly hid a member's OWN scoped
            // topics whenever the node name differed from its principal.
            const viewer = _senderPrincipal(from);
            topics = consensus.list().filter((l) => {
                if (!l.scoped) return true; // public topic: nameable
                const ledger = consensus.get(l.topic);
                try {
                    return !!(ledger && ledger.scope && scope.canAccess({ scope: ledger.scope }, viewer));
                } catch (e) { return false; } // scope error: fail-closed (name withheld)
            }).map((l) => l.topic).slice(0, 200);
        } catch (e) { topics = []; }
        bus.send(from, 'gossip.reply', { reqId: p.reqId || null, topics, from: busName(bus) }).catch(() => { /* best-effort */ });
    });

    // (pass 58) The summary reply resolves the asker's pending gossipAsk.
    // Sender-bound like every reply leg (pass-51 rule): a peer that merely
    // observed the reqId cannot feed us a summary.
    bus.onDispatch('gossip.reply', (env) => {
        const payload = env && env.payload;
        if (!payload || !Array.isArray(payload.topics)) return;
        const pending = _pending.get(pendingKey(bus, payload.reqId));
        if (!pending) return; // unsolicited / late reply — drop
        if (pending.from && env.from !== pending.from) return;
        clearTimeout(pending.timer);
        _pending.delete(pendingKey(bus, payload.reqId));
        pending.resolve({
            asked: true,
            topics: payload.topics.filter((t) => typeof t === 'string' && /^[a-zA-Z0-9_-]+$/.test(t) && t.length <= 100).slice(0, 200)
        });
    });

    // (pass 59 / Wave D) MSG SYNC — the town's postal service. Same trust
    // posture as every agora leg: registered peers only, scope resolves
    // OWNER-SIDE on the request leg (a scoped conversation is never named
    // to a non-member), reply legs sender-bound (pass-51 rule), and the
    // receiving node merges via msg.mergeSnapshot which adopts only what
    // it has never seen (the wire never edits local history).
    //
    //   A -> B  crew.msg.request  { convId, reqId }   (registered peers)
    //   B -> A  crew.msg          { snapshot, from }  (scope-gated reply)
    //   B -> A  crew.msg.push     { snapshot, from }  (receiver-side gate)
    //
    // Scope rides the payload so crew-bus's pass-40 gate ALSO drops a
    // scoped envelope for a non-member before any dispatcher sees it —
    // two independent gates on one boundary (belt and suspenders, the
    // genesis-lesson pattern).
    bus.onDispatch('msg.request', (env) => {
        const from = env && env.from;
        const p = env && env.payload;
        if (!p || typeof p.convId !== 'string' || p.convId.length < 1 || p.convId.length > 100) {
            return; // malformed ask: drop silently
        }
        let peers;
        try { peers = bus.nodes(); } catch (e) { peers = []; }
        if (!peers.some((n) => n.name === from)) return; // registered peers only
        // OWNER-SIDE SCOPE GATE: resolve the asker's PRINCIPAL through the
        // node-registry — the same vetting anchor genesis writes and
        // consensus's requireRegistry reads (no new trust path).
        // resolvePrincipal is registry-first (pass 59 live-fire fix): the
        // vetted agent identity beats the crew_ transport self-registration
        // when both carry the node name; the fallback is the node name
        // itself (the pass-40 convention where node name = principal when
        // no agentId was vetted).
        let visible = true;
        try {
            const scopeMod = require('./scope');
            const convScope = require('./msg').getScope(p.convId);
            if (convScope) {
                let principal = from;
                try {
                    principal = require('./node-registry').resolvePrincipal(from) || from;
                } catch (e2) { /* registry unavailable: node-name fallback stands */ }
                visible = !!scopeMod.canAccess({ scope: convScope }, principal);
            }
        } catch (e) { visible = false; } // scope layer broken: fail-closed
        let snapshot = null;
        if (visible) {
            try { snapshot = require('./msg').exportSnapshot(p.convId); } catch (e) { snapshot = null; }
        }
        bus.send(from, 'msg', { snapshot, scope: snapshot ? snapshot.scope : null, from: busName(bus), reqId: p.reqId || null })
            .catch(() => { /* reply is best-effort; asker has a timeout */ });
    });    // The reply leg resolves the asker's pending msgPull. Sender-bound:
    // the reply must come from the node that was ASKED (a third peer
    // replaying an observed reqId must not feed our merge path).
    bus.onDispatch('msg', (env) => {
        const payload = env && env.payload;
        if (!payload || typeof payload !== 'object' || !('snapshot' in payload)) return;
        const pending = _msgPending.get(pendingKey(bus, payload.reqId));
        if (!pending) return; // unsolicited / late reply — drop
        if (pending.from && env.from !== pending.from) return;
        clearTimeout(pending.timer);
        _msgPending.delete(pendingKey(bus, payload.reqId));
        pending.resolve({ pulled: payload.snapshot ? true : false, reason: payload.snapshot ? null : 'not_found', envelope: { from: env.from }, snapshot: payload.snapshot || null });
    });

    // (pass 68 / Wave G) ASK-PEERS STATUS LEGS — the Stewardship question
    // across the wire. A registered peer asks for this node's SHAREABLE
    // status subset; the answer is filtered through the pass-65 read-scope
    // gate owner-side (mesh-status.shareableReport(viewerPrincipal)), so a
    // scoped topic is never NAMED to a non-member. Registered peers only;
    // the reply is sender-bound; the viewer principal resolves through the
    // node-registry (vetted identity beats crew_ transport id).
    //   A -> B  crew.status.request  { reqId }
    //   B -> A  crew.status.reply    { report, reqId }
    bus.onDispatch('status.request', (env) => {
        const from = env && env.from;
        const p = env && env.payload;
        if (!p || typeof p.reqId !== 'string') return; // malformed ask: drop
        if (!_isRegisteredPeerStatic(bus, from)) return; // no report for strangers
        let viewer = from;
        try {
            viewer = require('./node-registry').resolvePrincipal(from) || from;
        } catch (e) { /* registry unavailable: node-name fallback stands */ }
        let report = null;
        try {
            report = require('./mesh-status').shareableReport(viewer);
        } catch (e) { report = { module: 'mesh-status', kind: 'vant-mesh-status-shareable', error: 'unavailable' }; }
        bus.send(from, 'status.reply', { report, reqId: p.reqId, from: busName(bus) })
            .catch(() => { /* reply is best-effort; asker has a timeout */ });
    });

    // The reply leg resolves the asker's pending ask (sender-bound).
    bus.onDispatch('status.reply', (env) => {
        const payload = env && env.payload;
        if (!payload || !payload.report || typeof payload.report !== 'object') return;
        const pending = _statusPending.get(pendingKey(bus, payload.reqId));
        if (!pending) return; // unsolicited / late reply — drop
        if (pending.from && env.from !== pending.from) return;
        clearTimeout(pending.timer);
        _statusPending.delete(pendingKey(bus, payload.reqId));
        pending.resolve({ asked: true, from: env.from, report: payload.report });
    });

    // (pass 68 / Wave H) MEMBER.INTRO — the rite's standing leg. The host
    // broadcasts this when admitting a member; every standing member adopts
    // the new principal into ITS OWN registry merge-only (unknown ids only,
    // in-memory wins — the node-registry hydrate rule). Registered ring
    // members only; the intro carries NON-secret topology (name/agentId/
    // url), never the ring secret; membership facts may federate, the key
    // may not (frame §4).
    bus.onDispatch('member.intro', (env) => {
        const from = env && env.from;
        const p = env && env.payload;
        if (!p || !p.member || typeof p.member.name !== 'string') return;
        if (!_isRegisteredPeerStatic(bus, from)) return; // ring members only
        const m = p.member;
        const nameOk = /^[a-zA-Z0-9_-]{1,64}$/.test(m.name);
        const idOk = m.agentId === null || m.agentId === undefined || (typeof m.agentId === 'string' && /^[a-zA-Z0-9_-]{1,64}$/.test(m.agentId));
        const urlOk = m.url === undefined || m.url === null || (typeof m.url === 'string' && /^https?:\/\//.test(m.url));
        if (!nameOk || !idOk || !urlOk) return; // malformed intro: drop
        // (pass 388) A NON-secret vote-signing public key may ride the intro
        // (the host re-broadcasts it once the member's hello delivered the
        // key). Validate the shape, then enroll so the member's ballots can
        // be cryptographically verified by every standing member.
        const pkOk = m.publicKey === undefined || m.publicKey === null
            || (typeof m.publicKey === 'string' && m.publicKey.includes('PUBLIC KEY') && m.publicKey.length <= 2048);
        if (!pkOk) return; // malformed key: drop the whole intro
        // (pass 387 / audit) SELF-INTRO REFUSAL. An intro introduces OTHER
        // nodes (genesis.admit broadcasts a NEW member's facts); a node never
        // introduces itself. Without this, a registered peer self-intros with
        // any agentId and resolvePrincipal then returns it — forging a vetted
        // principal and BYPASSING the pass-387 vote identity bind
        // (probe-verified: peer-c self-intro'd as ghost-member, then voted as
        // it and the owner counted the ballot).
        if (m.name === from) return;
        try {
            const registry = require('./node-registry');
            const id = m.agentId || m.name;
            const existing = registry.get(id);
            if (!existing) {
                registry.register({
                    id,
                    name: m.name,
                    host: '127.0.0.1',
                    port: parseInt(m.url && m.url.split(':').pop(), 10) || 4892,
                    metadata: { kind: 'ring-member', introducedBy: from } // provenance: the envelope
                });
            }
            if (typeof m.publicKey === 'string') {
                // (pass 389) A key is enrolled ONLY for a principal this node
                // has never seen, or when the SAME introducer re-broadcasts it
                // (the genesis host propagating a member's key after the
                // hello). Otherwise a registered peer could pin ITS OWN key
                // for an existing principal that has no key yet (the migration
                // window) and re-key it — probe-verified:
                // labs/probe-intro-rekey.js. enroll() is immutable, so a
                // principal whose key is already set is never changed.
                const mayEnroll = !existing
                    || (existing.metadata && existing.metadata.kind === 'ring-member' && existing.metadata.introducedBy === from);
                if (mayEnroll) {
                    const chain = Array.isArray(m.rotations) ? m.rotations : [];
                    require('./agent-keys').enroll(id, m.publicKey, { chain });
                }
            }
        } catch (e) { /* adoption best-effort — the hello path also vets */ }
    });

    // The push leg: a peer PUSHES a conversation snapshot (e.g. after a
    // standup post on a JV channel). RECEIVER-SIDE gate: a scoped payload
    // must be accessible to THIS node's agentId (scope resolves here, where
    // our registry lives — the pass-50 rule on the push leg); crew-bus's
    // envelope gate already filtered once, this one re-checks with the
    // conversation's own scope record. Unscoped snapshots flow. Merge is
    // the same validating mergeSnapshot — adopt-only-unknown.
    bus.onDispatch('msg.push', (env) => {
        const from = env && env.from;
        const snapshot = env && env.payload && env.payload.snapshot;
        if (!snapshot || typeof snapshot !== 'object') return;
        let peers;
        try { peers = bus.nodes(); } catch (e) { peers = []; }
        if (!peers.some((n) => n.name === from)) return; // registered peers only
        let allowed = true;
        try {
            if (snapshot.scope) {
                const scopeMod = require('./scope');
                const me = (bus.status && bus.status().agentId) || busName(bus);
                allowed = !!scopeMod.canAccess({ scope: snapshot.scope }, me);
            }
        } catch (e) { allowed = false; } // fail-closed
        if (!allowed) return;
        try { require('./msg').mergeSnapshot(snapshot); } catch (e) { /* malformed push: drop */ }
    });

    return { installed: true, already: false };
}

function busName(bus) {
    return (bus.status && bus.status().name) || null;
}

/**
 * (round 67) Did the PEER handle an envelope? A crew-bus send resolves
 * `{ ok, handlers }`: `ok:false` is the transport's own refusal, and
 * `handlers:0` means no dispatcher ran (a receiver-side gate dropped it). A
 * send that resolved is NOT a push that landed - this is the difference the
 * answer has to carry. A stub bus that reports no counters keeps the old
 * reading (an undefined count is not a refusal); only an explicit one flips.
 */
function _sendHandled(r) {
    if (!r || typeof r !== 'object') return false;
    if (r.ok === false) return false;
    if (r.handlers === 0) return false;
    return true;
}

function _sendRefusalReason(r) {
    if (!r || typeof r !== 'object') return 'no_answer';
    if (r.ok === false) return 'refused';
    return 'not_handled';
}

// Registered-peers-only check used by the status legs (same rule as
// every dispatcher above — the inline try/catch form).
function _isRegisteredPeerStatic(bus, from) {
    let peers;
    try { peers = bus.nodes(); } catch (e) { peers = []; }
    return peers.some((p) => p.name === from);
}

/**
 * (pass 387 / audit) The VETTED principal of a crew NODE — the identity
 * binding a signed envelope does NOT carry. A signature proves the NODE's
 * key, not the agent it names: with a shared mesh secret any registered peer
 * could otherwise act as any registry-known agent. Resolution is
 * registry-first (the same anchor genesis writes, node name -> agent id);
 * when no binding was vetted the node-name convention stands (principal =
 * the node name). Callers compare a claimed agentId against this.
 */
function _senderPrincipal(from) {
    try { return require('./node-registry').resolvePrincipal(from) || from; }
    catch (e) { return from; }
}

/**
 * (pass 56 / Wave A) Sync-surface status for the MCP/CLI layer: which
 * buses have dispatchers installed and whether the node has an agentId
 * (remote ballots attribute to it). Read-only; no secrets.
 */
function status() {
    const buses = [];
    _busRefs.forEach((bus, label) => {
        const s = (bus.status && bus.status()) || {};
        buses.push({
            bus: label,
            name: s.name || null,
            agentId: s.agentId || null,
            configured: !!s.configured,
            listening: !!s.listening,
            peers: Array.isArray(s.peers) ? s.peers.length : 0
        });
    });
    return {
        installedBuses: buses.length,
        buses,
        pending: _pending.size,
        msgPending: _msgPending.size
    };
}

// Pull round-trips in flight: bus-specific key -> { resolve, timer }.
// WeakMap would be nicer but the key must be a string (bus has no stable
// object key); buses are few and long-lived, so a Map is fine — entries
// always resolve or time out.
const _pending = new Map();
function pendingKey(bus, reqId) {
    return (busName(bus) || 'bus') + ':' + String(reqId);
}

/**
 * Pull a topic's ledger from a peer. Resolves
 *   { pulled: true, merged: { adopted, created } }   — got it + merged
 *   { pulled: false, reason }                        — not found / timeout / refused
 * Never throws for wire-level failures (returns { pulled: false }).
 *
 * @param {object} bus - configured bus with the peer registered
 * @param {string} nodeName - peer to ask
 * @param {string} topic - consensus topic name
 * @param {object} [opts] - { timeoutMs: 8000 }
 */
async function pull(bus, nodeName, topic, opts = {}) {
    if (!bus || typeof bus.send !== 'function') {
        throw new errors.VantError('agora-sync.pull: bus required', { code: errors.CODES.INPUT_VALIDATION_FAILED });
    }
    if (typeof topic !== 'string' || !/^[a-zA-Z0-9_-]+$/.test(topic) || topic.length > 100) {
        return { pulled: false, reason: 'invalid_topic' };
    }
    const timeoutMs = Math.min(parseInt(opts.timeoutMs, 10) || 8000, 60000);
    const reqId = crypto.randomBytes(8).toString('hex');

    // Install reply leg on demand (pull-only nodes never installed).
    if (!_installed.has(bus)) install(bus);

    const result = await new Promise((resolve) => {
        const timer = setTimeout(() => {
            _pending.delete(pendingKey(bus, reqId));
            resolve({ pulled: false, reason: 'timeout' });
        }, timeoutMs);
        _pending.set(pendingKey(bus, reqId), { resolve, timer, from: nodeName });

        bus.send(nodeName, 'state.request', { topic, reqId }).catch((e) => {
            clearTimeout(timer);
            _pending.delete(pendingKey(bus, reqId));
            resolve({ pulled: false, reason: 'send_failed: ' + e.message });
        });
    });

    if (!result.pulled) return result;

    // Merge through consensus's validating seam — re-derives all derived
    // fields locally; the wire never declares status.
    let merged;
    try {
        const mergeOpts = opts && opts.allowLegacy === false ? { allowLegacy: false } : undefined;
        merged = require('./consensus').mergeTopic({ ...result.ledger, syncedFrom: result.envelope.from }, mergeOpts);
    } catch (e) {
        return { pulled: true, merged: { merged: false, reason: 'merge_error: ' + e.message } };
    }

    // (pass 184) TRANSPORT VERIFY: when the reply carries the owner's tally
    // stamp, the asker verifies its OWN local tally against it after merge.
    // A mismatch is REPORTED (verified:false), never coerced into blessed —
    // the votes stay adopted (they survive on their own merge gates); the
    // verdict is "the peer's claims and our re-derivation disagree".
    let verify = null;
    if (result.tallyHash) {
        try {
            const t = require('./consensus').tally(result.ledger.topic);
            const localHash = t && t.hash ? String(t.hash) : null;
            verify = { verified: localHash === String(result.tallyHash), ownerHash: String(result.tallyHash).slice(0, 128), localHash: localHash && localHash.slice(0, 128) };
        } catch (e) {
            verify = { verified: false, reason: 'tally_unavailable' };
        }
    }
    return { pulled: true, merged, verify };
}

/**
 * (pass 50 / next-wave 3) Distributed agora: cast a ballot on a PEER's
 * topic by envelope. The OWNER applies its full local gate stack (scope
 * resolves where the team lives; requireRegistry verifies the voter
 * against the OWNER's registry; quarantine; one vote) and acks the
 * verdict. Resolves:
 *   { voted: true, tally: { status, totalVotes } }   — accepted
 *   { voted: false, reason, code }                    — denied by a gate
 *   { voted: false, reason: 'timeout' | 'send_failed: …' }
 *
 * @param {object} bus - configured bus with the peer registered
 * @param {string} nodeName - the topic owner node
 * @param {string} topic - consensus topic name
 * @param {string} outcome - the ballot choice
 * @param {object} [opts] - { agentId (defaults to the bus agentId), timeoutMs: 8000 }
 */
async function vote(bus, nodeName, topic, outcome, opts = {}) {
    if (!bus || typeof bus.send !== 'function') {
        throw new errors.VantError('agora-sync.vote: bus required', { code: errors.CODES.INPUT_VALIDATION_FAILED });
    }
    if (typeof topic !== 'string' || !/^[a-zA-Z0-9_-]+$/.test(topic) || topic.length > 100) {
        return { voted: false, reason: 'invalid_topic' };
    }
    if (typeof outcome !== 'string' || !outcome) {
        return { voted: false, reason: 'invalid_outcome' };
    }
    const agentId = typeof opts.agentId === 'string' && opts.agentId
        ? opts.agentId
        : ((bus.status && bus.status().agentId) || busName(bus));
    if (!agentId) {
        return { voted: false, reason: 'no_agent_id' };
    }
    const timeoutMs = Math.min(parseInt(opts.timeoutMs, 10) || 8000, 60000);
    const reqId = crypto.randomBytes(8).toString('hex');

    // A ballot implies the ledger. Push the topic first (merge-only, idempotent)
    // so a peer that never received it can record the ballot in ONE call
    // instead of answering "Vote not found". Best-effort: a peer that already
    // holds the topic, or an unreachable one, just proceeds to the ballot.
    if (opts.pushFirst !== false) {
        try { await push(bus, nodeName, topic); } catch (e) { /* ballot still goes out */ }
    }

    // (pass 388 + T1186-VANT-BQWXE) Sign the ballot with OUR per-agent key
    // through lib/record-alg.js. The owner cannot mint this signature (it is
    // not us), so a valid signature proves this agent — not merely this node —
    // cast the ballot. ts is fixed here and travels with the signature so the
    // owner verifies the exact payload. The stamp names alg + kid; `signature`
    // stays as an alias for older peers.
    const ts = Date.now();
    let signature = null;
    let alg;
    let kid;
    let sig;
    try {
        const sealed = require('./record-alg').seal(agentId, { kind: 'vant-vote', topic, agentId, outcome, ts });
        if (sealed && typeof sealed.sig === 'string' && sealed.sig) {
            alg = sealed.alg;
            kid = sealed.kid;
            sig = sealed.sig;
            signature = sealed.sig;
        }
    } catch (e) { signature = null; }

    if (!_installed.has(bus)) install(bus);

    const acked = await new Promise((resolve) => {
        const timer = setTimeout(() => {
            _pending.delete(pendingKey(bus, reqId));
            resolve({ voted: false, reason: 'timeout' });
        }, timeoutMs);
        _pending.set(pendingKey(bus, reqId), { resolve, timer, from: nodeName });
        const wireBallot = { topic, outcome, agentId, reqId, ts, signature };
        if (alg !== undefined) wireBallot.alg = alg;
        if (kid !== undefined) wireBallot.kid = kid;
        if (sig !== undefined) wireBallot.sig = sig;
        bus.send(nodeName, 'vote', wireBallot).catch((e) => {
            clearTimeout(timer);
            _pending.delete(pendingKey(bus, reqId));
            resolve({ voted: false, reason: 'send_failed: ' + e.message });
        });
    });
    return acked;
}

/**
 * Push a topic's LOCAL ledger to a peer (the return leg after voting on
 * a synced topic). Resolves { pushed: true, ok, handlers } or
 * { pushed: false, reason }. The OWNER side merges with the same
 * validating mergeTopic — never blind trust.
 *
 * @param {object} bus - configured bus with the peer registered
 * @param {string} nodeName - peer to push to (usually the topic owner)
 * @param {string} topic - consensus topic name
 */
async function push(bus, nodeName, topic) {
    if (!bus || typeof bus.send !== 'function') {
        throw new errors.VantError('agora-sync.push: bus required', { code: errors.CODES.INPUT_VALIDATION_FAILED });
    }
    if (typeof topic !== 'string' || !/^[a-zA-Z0-9_-]+$/.test(topic) || topic.length > 100) {
        return { pushed: false, reason: 'invalid_topic' };
    }
    if (!_installed.has(bus)) install(bus);
    let ledger;
    try {
        ledger = require('./consensus').exportTopic(topic);
    } catch (e) {
        return { pushed: false, reason: 'export_failed' };
    }
    if (!ledger) return { pushed: false, reason: 'not_found' };
    try {
        const r = await bus.send(nodeName, 'state.push', { ledger, from: busName(bus) });
        // (round 67) `pushed` means the PEER ACCEPTED it, not that the send
        // call resolved. The old answer was `{pushed:true, ok, handlers}`, so a
        // bus that refused the envelope (ok:false) or ran no handler for it
        // (handlers:0 - the receiver's gate dropped it) still read as a push.
        const handled = _sendHandled(r);
        if (!handled) return { pushed: false, reason: _sendRefusalReason(r), ok: r && r.ok, handlers: r && r.handlers };
        return { pushed: true, ok: r.ok, handlers: r.handlers };
    } catch (e) {
        return { pushed: false, reason: 'send_failed: ' + e.message };
    }
}

// ---------- pass 58 / Wave C: ledger hygiene + gossip ----------

const REAP_DEFAULT_MAX_AGE_MS = 24 * 3600 * 1000;  // synced ledgers age out after 24h
const REAP_MIN_INTERVAL_MS = 60 * 1000;             // reaper runs at most once/min per bus (pass-53 throttle precedent)
const GOSSIP_DEFAULT_INTERVAL_MS = 60 * 1000;       // gossip pull cycle
const GOSSIP_MAX_INTERVAL_MS = 30 * 60 * 1000;      // backoff ceiling
const GOSSIP_PEER_MIN_MS = 30 * 1000;               // per-peer pull floor (miss-flood guard)

// Reaper state per bus label: last-run gate only. The reaper NEVER holds
// topic state — the decision is per-ledger, local, re-derived.
const _reapState = new Map();

/**
 * Reap stale SYNCED ledgers (syncedFrom-stamped). Locally created ledgers
 * are UNREACHABLE — consensus.reapSynced refuses any ledger without the
 * stamp (hard guard inside consensus, not a filter here). Rules (prd-mesh
 * §4 Wave C): a synced ledger qualifies when it is past maxAge, OR terminal
 * (passed/rejected/expired) AND unreferenced by local msg. Reaped topics
 * are re-pullable by design — the pull seam is the recovery path.
 *
 * @param {object} [opts] - { maxAgeMs (default 24h), now, bus (labels the throttle key) }
 * @returns {{ reaped: string[], scanned: number, skipped?: 'throttled' }}
 */
function reap(opts = {}) {
    const busLabel = (opts.bus && busName(opts.bus)) || 'node';
    const now = Number.isFinite(opts.now) ? opts.now : Date.now();
    const maxAgeMs = Math.max(parseInt(opts.maxAgeMs, 10) || REAP_DEFAULT_MAX_AGE_MS, 60 * 1000);
    // Throttle: at most once per minute per bus. Miss-floods cannot turn
    // into disk floods (the pass-53 teams-refresh throttle precedent).
    const last = _reapState.get(busLabel) || 0;
    if (now - last < REAP_MIN_INTERVAL_MS) return { reaped: [], scanned: 0, skipped: 'throttled' };
    _reapState.set(busLabel, now);

    // Local references (msg) are read fresh each pass; msg absence degrades
    // to "unreferenced" (msg is an optional subsystem — hygiene cannot
    // require it). Reference convention: a msg conversation whose ID equals
    // the topic name (the JV-standup channel pattern) pins that ledger.
    // Terminal-and-REFERENCED synced ledgers survive the reaper.
    let refs = null;
    try {
        refs = new Set(require('./msg').list().map((c) => c.id));
    } catch (e) { refs = null; }

    const consensus = require('./consensus');
    let scanned = 0;
    const reaped = consensus.reapSynced((topic, v) => {
        scanned++;
        // v is a synced ledger by construction (hard guard in consensus).
        const age = now - v.created;
        if (age > maxAgeMs) return true;                                   // old synced snapshot: age out
        if (['passed', 'rejected', 'expired'].includes(v.status) && !(refs && refs.has(topic))) {
            return true;                                                   // terminal + unreferenced: done
        }
        return false;
    });
    return { reaped, scanned };
}

// ---------- gossip pull scheduler (pass 58 / Wave C) ----------

// Per-bus gossip loop state: one timer per bus, backoff on total failure,
// per-peer pull floor so one chatty peer cannot flood the wire.
const _gossip = new Map(); // busLabel -> { bus, timer, intervalMs, peers: Map(name -> lastPullMs), lastRoundMs }

function _gossipKey(bus) { return busName(bus) || ('bus#' + _gossip.size); }

/**
 * Gossip summary leg: what topics does a peer have that we don't?
 * Sends agora.gossip.request; the OWNER filters its OWN summary by the
 * asker's member set — a scoped topic is never named to a non-member
 * (scoped means unseen, the pass-50 rule, now on the summary leg too).
 *
 * @param {object} bus - configured bus with the peer registered
 * @param {string} nodeName - peer to ask
 * @param {object} [opts] - { timeoutMs }
 * @returns {Promise<{ asked: true, topics: string[] } | { asked: false, reason }>} - topics we lack
 */
async function gossipAsk(bus, nodeName, opts = {}) {
    if (!bus || typeof bus.send !== 'function') throw new errors.VantError('agora-sync.gossipAsk: bus required', { code: errors.CODES.INPUT_VALIDATION_FAILED });
    const timeoutMs = Math.min(parseInt(opts.timeoutMs, 10) || 8000, 60000);
    const reqId = crypto.randomBytes(8).toString('hex');
    if (!_installed.has(bus)) install(bus);
    const result = await new Promise((resolve) => {
        const timer = setTimeout(() => {
            _pending.delete(pendingKey(bus, reqId));
            resolve({ asked: false, reason: 'timeout' });
        }, timeoutMs);
        _pending.set(pendingKey(bus, reqId), { resolve, timer, from: nodeName });
        bus.send(nodeName, 'gossip.request', { reqId }).catch((e) => {
            clearTimeout(timer);
            _pending.delete(pendingKey(bus, reqId));
            resolve({ asked: false, reason: 'send_failed: ' + e.message });
        });
    });
    if (!result.asked) return { asked: false, reason: result.reason };
    return { asked: true, topics: result.topics };
}

/**
 * One gossip round: ask every registered peer for its topic summary and
 * merge-then-pull details for topics we lack. Bounded by design: summaries
 * first; detail pulls only for topics below local quorum (merge-then-pull,
 * prd-mesh §4 Wave C); per-peer pull floor enforced.
 *
 * @param {object} bus - configured bus (peers = registered nodes)
 * @param {object} [opts] - { timeoutMs, maxPulls (per round), now }
 * @returns {Promise<{ peers: number, topics: number, pulls: { topic, node }[] }>} 
 */
async function gossipRound(bus, opts = {}) {
    if (!bus || typeof bus.nodes !== 'function') throw new errors.VantError('agora-sync.gossipRound: bus required', { code: errors.CODES.INPUT_VALIDATION_FAILED });
    if (!_installed.has(bus)) install(bus);
    let peers = [];
    try { peers = (bus.nodes() || []).filter((p) => p && p.name); } catch (e) { peers = []; }
    const maxPulls = Math.max(parseInt(opts.maxPulls, 10) || 10, 1);
    // Per-peer pull floor state: shared with startGossip's scheduler (same
    // map), and lazily created here so STANDALONE rounds are floor-guarded
    // too — a caller hammering gossipRound directly must not bypass the
    // miss-flood guard.
    const key = _gossipKey(bus);
    let state = _gossip.get(key);
    if (!state) {
        state = { bus, timer: null, peers: new Map(), stopped: false, opts: {} };
        _gossip.set(key, state);
    }
    const now = Number.isFinite(opts.now) ? opts.now : Date.now();

    const pulls = [];
    let topics = 0;
    const consensus = require('./consensus');
    const localList = consensus.list();
    for (const p of peers) {
        const lastPull = (state && state.peers.get(p.name)) || 0;
        if (now - lastPull < GOSSIP_PEER_MIN_MS) continue; // per-peer floor
        if (state) state.peers.set(p.name, now);
        let summary;
        try {
            summary = await gossipAsk(bus, p.name, { timeoutMs: opts.timeoutMs });
        } catch (e) { summary = { asked: false, reason: e.message }; }
        if (!summary.asked) continue; // offline peer: skipped (backoff handled at the scheduler level)
        topics += summary.topics.length;
        for (const topic of summary.topics) {
            if (pulls.length >= maxPulls) break;
            const local = consensus.get(topic);
            const view = localList.find((l) => l.topic === topic);
            if (view && ['passed', 'rejected', 'expired'].includes(view.status)) continue; // terminal locally: nothing to learn
            if (local && local.votes && Object.keys(local.votes).length >= (local.minQuorum || 2)) continue; // at/over quorum: no pull
            pulls.push({ topic, node: p.name });
        }
        if (pulls.length >= maxPulls) break;
    }
    for (const job of pulls) {
        // Bounded by the round's timeout: a silent peer must not stretch a
        // gossip round to the pull seam's default 8s per topic.
        await pull(bus, job.node, job.topic, { timeoutMs: opts.timeoutMs }).catch(() => {});
    }
    return { peers: peers.length, topics, pulls };
}

/**
 * Interval gossip scheduler: starts a per-bus timer (one per bus), backs
 * off ×2 on fully-failed rounds (offline peers), capped at 30 min. Returns
 * a stop handle. Idempotent per bus: a second start() replaces nothing —
 * the existing loop keeps running.
 *
 * @param {object} bus - configured bus
 * @param {object} [opts] - { intervalMs (default 60s), maxPulls, timeoutMs }
 * @returns {{ stop: () => void }}
 */
function startGossip(bus, opts = {}) {
    if (!bus) throw new errors.VantError('agora-sync.startGossip: bus required', { code: errors.CODES.INPUT_VALIDATION_FAILED });
    const key = _gossipKey(bus);
    // Adopt-or-start: a bare state may exist from standalone gossipRound
    // calls (floor guard) — upgrade it instead of refusing to schedule.
    let state = _gossip.get(key);
    if (state && state.started) return { stop: () => stopGossip(bus), already: true };
    if (!state) {
        state = { bus, timer: null, peers: new Map(), stopped: false, opts: {} };
        _gossip.set(key, state);
    }
    state.started = true;
    state.bus = bus;
    state.stopped = false;
    state.opts = opts;
    state.intervalMs = Math.min(Math.max(parseInt(opts.intervalMs, 10) || GOSSIP_DEFAULT_INTERVAL_MS, 5000), GOSSIP_MAX_INTERVAL_MS);

    function schedule(delayMs) {
        if (state.stopped) return;
        state.timer = setTimeout(async () => {
            if (state.stopped) return;
            try {
                const r = await gossipRound(bus, state.opts);
                // Fully-failed round (peers registered but ALL skipped/failed)
                // → back off; any success resets the interval.
                const failed = r.peers > 0 && r.topics === 0 && r.pulls.length === 0;
                state.intervalMs = failed
                    ? Math.min(state.intervalMs * 2, GOSSIP_MAX_INTERVAL_MS)
                : (parseInt(state.opts.intervalMs, 10) || GOSSIP_DEFAULT_INTERVAL_MS);
            } catch (e) { state.intervalMs = Math.min(state.intervalMs * 2, GOSSIP_MAX_INTERVAL_MS); }
            schedule(state.intervalMs);
        }, delayMs);
    }
    schedule(state.intervalMs);
    return { stop: () => stopGossip(bus), already: false };
}

function stopGossip(bus) {
    const key = _gossipKey(bus);
    const state = _gossip.get(key);
    if (!state) return { stopped: false };
    state.stopped = true;
    if (state.timer) clearTimeout(state.timer);
    _gossip.delete(key);
    return { stopped: true };
}

// ---------- msg snapshot legs (pass 59 / Wave D) ----------

// Pull round-trips for the msg legs. Same lifecycle contract as _pending:
// every entry resolves or times out.
const _msgPending = new Map();

// (pass 68 / Wave G) Pending ask-peers round-trips — same lifecycle
// contract: every entry resolves or times out.
const _statusPending = new Map();

const MSG_PULL_DEFAULT_TIMEOUT_MS = 8000;

/**
 * Pull a conversation snapshot from a peer. Mirrors agora-sync.pull:
 * the OWNER filters by the asker's membership (owner-side scope), the
 * reply is sender-bound, and the merge adopts only unknown messages via
 * msg.mergeSnapshot. Resolves:
 *   { pulled: true, merged: { merged, adopted, ... } }  — got it + merged
 *   { pulled: false, reason }                           — not found / timeout / refused
 * Never throws for wire-level failures.
 *
 * @param {object} bus - configured bus with the peer registered
 * @param {string} nodeName - peer to ask
 * @param {string} convId - conversation id
 * @param {object} [opts] - { timeoutMs: 8000 }
 */
async function msgPull(bus, nodeName, convId, opts = {}) {
    if (!bus || typeof bus.send !== 'function') {
        throw new errors.VantError('agora-sync.msgPull: bus required', { code: errors.CODES.INPUT_VALIDATION_FAILED });
    }
    if (typeof convId !== 'string' || !convId || convId.length > 100) {
        return { pulled: false, reason: 'invalid_conv_id' };
    }
    const timeoutMs = Math.min(parseInt(opts.timeoutMs, 10) || MSG_PULL_DEFAULT_TIMEOUT_MS, 60000);
    const reqId = crypto.randomBytes(8).toString('hex');

    if (!_installed.has(bus)) install(bus);

    const result = await new Promise((resolve) => {
        const timer = setTimeout(() => {
            _msgPending.delete(pendingKey(bus, reqId));
            resolve({ pulled: false, reason: 'timeout' });
        }, timeoutMs);
        _msgPending.set(pendingKey(bus, reqId), { resolve, timer, from: nodeName });
        bus.send(nodeName, 'msg.request', { convId, reqId }).catch((e) => {
            clearTimeout(timer);
            _msgPending.delete(pendingKey(bus, reqId));
            resolve({ pulled: false, reason: 'send_failed: ' + e.message });
        });
    });

    if (!result.pulled) return result;
    let merged;
    try {
        merged = require('./msg').mergeSnapshot(result.snapshot);
    } catch (e) {
        return { pulled: true, merged: { merged: false, adopted: 0, reason: 'merge_error: ' + e.message } };
    }
    return { pulled: true, merged };
}

/**
 * Push a conversation's LOCAL snapshot to a peer (e.g. the JV standup
 * owner distributing its channel history). The receiving node gates
 * receiver-side on its own agentId + the conversation's scope record,
 * then merges merge-only. Resolves { pushed: true, ok, handlers } or
 * { pushed: false, reason }.
 *
 * @param {object} bus - configured bus with the peer registered
 * @param {string} nodeName - peer to push to
 * @param {string} convId - conversation id
 */
async function msgPush(bus, nodeName, convId) {
    if (!bus || typeof bus.send !== 'function') {
        throw new errors.VantError('agora-sync.msgPush: bus required', { code: errors.CODES.INPUT_VALIDATION_FAILED });
    }
    if (typeof convId !== 'string' || !convId || convId.length > 100) {
        return { pushed: false, reason: 'invalid_conv_id' };
    }
    if (!_installed.has(bus)) install(bus);
    let snapshot;
    try { snapshot = require('./msg').exportSnapshot(convId); } catch (e) {
        return { pushed: false, reason: 'export_failed' };
    }
    if (!snapshot) return { pushed: false, reason: 'not_found' };
    try {
        const r = await bus.send(nodeName, 'msg.push', { snapshot, scope: snapshot.scope, from: busName(bus) });
        // (round 67) see push(): a refused or unhandled envelope is not a push.
        const handled = _sendHandled(r);
        if (!handled) return { pushed: false, reason: _sendRefusalReason(r), ok: r && r.ok, handlers: r && r.handlers };
        return { pushed: true, ok: r.ok, handlers: r.handlers };
    } catch (e) {
        return { pushed: false, reason: 'send_failed: ' + e.message };
    }
}

// ---------- ask-peers status legs (pass 68 / Wave G) ----------

/**
 * Ask a peer for its SHAREABLE status subset (mesh-status.shareableReport,
 * filtered through the pass-65 read-scope gate for OUR principal).
 * Resolves:
 *   { asked: true, from, report }        — got it (kind: vant-mesh-status-shareable)
 *   { asked: false, reason }             — timeout / send_failed
 * Never throws for wire-level failures.
 *
 * @param {object} bus - configured bus with the peer registered
 * @param {string} nodeName - peer to ask
 * @param {object} [opts] - { timeoutMs: 8000 }
 */
async function askStatus(bus, nodeName, opts = {}) {
    if (!bus || typeof bus.send !== 'function') {
        throw new errors.VantError('agora-sync.askStatus: bus required', { code: errors.CODES.INPUT_VALIDATION_FAILED });
    }
    const timeoutMs = Math.min(parseInt(opts.timeoutMs, 10) || 8000, 60000);
    const reqId = crypto.randomBytes(8).toString('hex');
    if (!_installed.has(bus)) install(bus);
    const result = await new Promise((resolve) => {
        const timer = setTimeout(() => {
            _statusPending.delete(pendingKey(bus, reqId));
            resolve({ asked: false, reason: 'timeout' });
        }, timeoutMs);
        _statusPending.set(pendingKey(bus, reqId), { resolve, timer, from: nodeName });
        bus.send(nodeName, 'status.request', { reqId }).catch((e) => {
            clearTimeout(timer);
            _statusPending.delete(pendingKey(bus, reqId));
            resolve({ asked: false, reason: 'send_failed: ' + e.message });
        });
    });
    return result;
}

module.exports = { install, pull, push, vote, status, reap, gossipAsk, gossipRound, startGossip, stopGossip, msgPull, msgPush, askStatus };
