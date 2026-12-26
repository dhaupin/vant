/**
 * Vant Crew Bus (v0.8.6, pass 35) — node-crew v0.2 transport
 *
 * The PRD's v0.1 constraint: crew nodes shared ONE process because protocol
 * state lived in module singletons, so "parallel" meant in-process actors.
 * This module is the network bridge: crew messages travel as SIGNED webhook
 * envelopes between node processes (labs/prd-node-crew.md v0.2).
 *
 *   node A                              node B
 *   crewBus.configure({name, port})     crewBus.configure({name, port})
 *   crewBus.registerNode({name:'b',…})  crewBus.registerNode({name:'a',…})
 *   crewBus.listen(port)                crewBus.listen(port)
 *   crewBus.send('b','message',payload) ── HMAC-signed POST ──▶ /b route
 *                                        └─ verify → dispatch → ack
 *
 * Security posture (reuses existing chains, zero new crypto):
 *   - Envelopes are HMAC-SHA256 signed (Encrypt.hmacSign) and verified by
 *     lib/webhooks' inbound route (timing-safe Encrypt.hmacVerify) before
 *     anything dispatches. Unsigned/missigned POSTs get 401.
 *   - (vant#531) The HMAC key is SHARED, so it proves "a holder of the key",
 *     never WHICH peer sent a body. Every envelope therefore also carries an
 *     ed25519 `sig` over its canonical unsigned bytes, signed with the
 *     sending node's lib/agent-keys identity (`configure({ identity })`,
 *     default: the node name). A receiver that has PINNED that peer's key
 *     (`agent-keys.enroll`, fed by genesis/ring intro, or
 *     `registerNode({ publicKey })`) refuses an unsigned envelope and any
 *     envelope whose signature does not verify — a shared-secret holder can
 *     no longer speak as another node. The HMAC stays as the second factor.
 *   - Posture knob: `configure({ signatures })` or `VANT_CREW_SIGNATURES` =
 *     'required' (default: refuse unsigned or unknown-key envelopes), 'auto'
 *     (explicit opt-in: verify when a key is pinned, tolerate a peer we have
 *     not pinned yet), or 'legacy' (HMAC only — the documented deprecation
 *     window for old peers).
 *   - (vant#595) The envelope names its ALGORITHM and key id (`alg`, `kid`),
 *     both covered by the signature. A receiver dispatches on `alg`; an
 *     unknown or unsupported one is refused, never checked as ed25519.
 *   - (vant#532) Revocation travels the same wire: a signed
 *     `vant-key-revocation` record with a monotonic epoch is delivered as a
 *     `revocation` envelope, applied by lib/agent-keys, and from then on every
 *     envelope signed with the revoked key is refused. Re-enrolling a NEW key
 *     restores service; the old key never comes back.
 *   - Outbound delivery goes through lib/network.fetch with system:true
 *     (system-initiated transport — the sandbox gate stays for agent-space
 *     fetches). The SSRF domain allowlist still applies: nodes call
 *     network.setAllowedDomains([...]) for their crew peers.
 *   - Node names share the brain/topic charset [A-Za-z0-9_-] — they become
 *     webhook route segments.
 *
 * Envelope shape (JSON body):
 *   { event: 'crew.<type>', from, type, payload, ts, nonce }
 * The `event` field is what lib/webhooks' eventKeyExpr reads; verified
 * deliveries emit `webhook:crew.<type>` into the event system AND dispatch
 * to the bus's registered handler for `<type>`.
 */

const Encrypt = require('./encrypt');
const errors = require('./error');
const logger = require('./audit');
const network = require('./network');

// ==================== EVENT SYSTEM ====================
let _event = null;
function _emit(event, data) {
    if (!_event) {
        try { _event = require('./event'); } catch (e) { return; }
    }
    if (_event && _event.emit) {
        try { return _event.emit(event, data); } catch (e) { return -1; }
    }
    return 0;
}

const VALID_NAME = /^[A-Za-z0-9_-]{1,64}$/;
const SIGNATURE_HEADER = 'X-Signature-256';
const SIGNATURE_MODES = new Set(['auto', 'required', 'legacy']);

// (pass 61 / Wave E) ENVELOPE PROTOCOL VERSION — the stamps on the Post.
// Nodes of different ages must interoperate or refuse loudly, never
// silently misread each other. MAJOR bumps change the envelope's parsing
// contract (field names, semantics, required fields) — a receiver that
// does not know the major CANNOT interpret the payload and must refuse
// loudly. MINOR bumps are additive (new optional fields, new types) —
// an older receiver tolerates them; its known fields read as before.
//
// GATES RUN ON THE RECEIVER (the Wave-E watch-item): a sender's version
// claim — or a missing, forged, or downgraded one — never widens what a
// receiving node accepts. The receiver evaluates every payload with its
// OWN gate stack (scope, registered-peers, merge re-derivation) exactly
// as if the envelope carried no version at all. The stamp exists so the
// receiver can REFUSE what it cannot parse, not so it can trust more.
const ENVELOPE_VERSION = { major: 1, minor: 0 };

// (pass 61) Test/ops seam: stage the receiver's version to exercise the
// cross-version matrix for real (an v1 receiver cannot otherwise meet a
// v1 sender as 'the older one'). Guarded by the same validator as the
// wire; the PRODUCTION stamp reads this object live, so a staged value
// changes what the receiver accepts AND what it signs — always restore.
function _setReceiverVersion(v) {
    // (Wave E) delegate to the shared seam — same staging, one home.
    _messaging.setReceiverVersion(v);
    ENVELOPE_VERSION.major = _messaging.ENVELOPE_VERSION.major;
    ENVELOPE_VERSION.minor = _messaging.ENVELOPE_VERSION.minor;
    return { ...ENVELOPE_VERSION };
}

// (Wave E) version validator is shared — lib/messaging.js owns the
// envelope shape + version contract; crew-bus requires it so the wire
// rule has exactly one home.
const _messaging = require('./messaging');
function _validVersion(v) { return _messaging.versionGate(v).verdict !== 'invalid'; }

function _validNodeName(name) {
    return typeof name === 'string' && VALID_NAME.test(name);
}

function _validUrl(url) {
    try {
        const parsed = new URL(url);
        return parsed.protocol === 'http:' || parsed.protocol === 'https:';
    } catch (e) { return false; }
}

/**
 * Create an isolated bus instance. One per node process is normal; the
 * factory exists so tests can run twin buses in-process (each instance
 * registers its own webhook route and filters events by its own name).
 * @param {object} [opts] - { name, port, secret } to configure immediately
 */
function createBus(opts = {}) {
    const state = {
        config: null,          // { name, port, secret }
        server: null,          // http server from webhooks.startServer
        nodes: new Map(),      // peer name → { name, url, secret }
        dispatchers: new Map(),// type → handler fn(envelope)
        subscribed: new Set(), // event types with a live webhook:… subscription
        seq: 0,
        listening: false
    };

    function _configured() {
        if (!state.config) {
            throw new errors.VantError('Crew bus not configured — call configure({ name, port, secret }) first',
                { code: errors.CODES.CONFIG_MISSING });
        }
        return state.config;
    }

    // Inbound: lib/webhooks verified the HMAC + matched the filter, then
    // emitted webhook:<event>. Filter to OUR route (twin buses in one
    // process must not cross-dispatch), validate the envelope, dispatch.
    function _onWebhookEvent(data) {
        if (!state.config) return;
        if (!data || data.webhook !== state.config.name) return;
        const env = data.body;
        if (!env || typeof env !== 'object') return;
        if (env.from == null || env.type == null || env.payload === undefined) {
            logger.warn('[CrewBus] Malformed envelope dropped: ' + JSON.stringify(env).slice(0, 120));
            return;
        }
        if (env.event !== 'crew.' + env.type) {
            logger.warn('[CrewBus] Event/type mismatch dropped: ' + String(env.event).slice(0, 60));
            return;
        }
        // (pass 61 / Wave E) VERSION GATE — before the scope gate, because
        // this gate decides whether the receiver can INTERPRET the payload
        // at all. Precedence inside this gate:
        //   1. malformed v (garbage, wrong shape, out of range) → drop
        //   2. future MAJOR (sender newer than receiver) → loud drop:
        //      the parsing contract itself is unknown
        //   3. past MAJOR (sender older than receiver) → loud drop: the
        //      receiver's contract assumes fields the old wire may not
        //      carry (a lenient read of an old format would be the
        //      silent-misparse the PRD forbids)
        //   4. MINOR mismatch (either direction) → tolerated: additive
        //   5. missing v (pre-Wave-E sender) → tolerated as {1,0}: the
        //      current envelope shape IS v1.0, so an unstamped v1-era
        //      envelope is exactly what this receiver already reads
        // Forged claims change nothing further down: every payload gate
        // (scope, registered-peers, re-derivation) runs on the receiver
        // with its own resolvers regardless of the stamp.
        if (!_validVersion(env.v)) {
            logger.warn('[CrewBus] Malformed envelope version dropped (v=' + JSON.stringify(env.v) + '): ' + env.type + ' from ' + env.from);
            return;
        }
        if (env.v && env.v.major !== ENVELOPE_VERSION.major) {
            const dir = env.v.major > ENVELOPE_VERSION.major ? 'newer sender' : 'older sender';
            logger.warn('[CrewBus] Envelope MAJOR version mismatch — DROPPED (' + dir + ': v' + env.v.major + '.' + env.v.minor + ', receiver v' + ENVELOPE_VERSION.major + '.' + ENVELOPE_VERSION.minor + '): ' + env.type + ' from ' + env.from);
            _emit('crew:version:mismatch', { from: env.from, type: env.type, sender: env.v, receiver: { ...ENVELOPE_VERSION }, direction: dir });
            return;
        }
        if (env.v && env.v.minor !== ENVELOPE_VERSION.minor) {
            logger.warn('[CrewBus] Envelope minor version difference tolerated (sender v' + env.v.major + '.' + env.v.minor + ', receiver v' + ENVELOPE_VERSION.major + '.' + ENVELOPE_VERSION.minor + '): ' + env.type + ' from ' + env.from);
        }
        // (round 68) REGISTERED-PEER GATE. The route's HMAC key is shared by
        // every peer, so the signature proves "a holder of the key", not WHICH
        // peer sent this — `from` is a claim. The transport's own contract
        // (header + prd-node-crew) is that a receiver dispatches registered
        // peers only, and this gate was described in the version-gate comment
        // but never implemented: a holder of the shared key could speak as any
        // other peer. A bus that registered no peers has no list to check
        // (inbound-only / open-mesh posture) and keeps the old behaviour.
        if (state.nodes.size > 0 && !state.nodes.has(env.from)) {
            logger.warn('[CrewBus] Envelope from an unregistered peer DROPPED: ' +
                String(env.from).slice(0, 64) + ' (' + String(env.type).slice(0, 64) + ')');
            _emit('crew:peer:refused', { from: env.from, type: env.type, reason: 'unregistered-peer', timestamp: Date.now() });
            return;
        }
        // (vant#531/#532) IDENTITY GATE. The HMAC above proves only that the
        // sender holds the shared key. This gate binds the `from` claim to a
        // key: unsigned from a pinned peer, a bad signature, or a signature
        // from a REVOKED key is refused before any payload gate runs.
        const identityVerdict = _verifyInbound(env);
        if (!identityVerdict.ok) {
            logger.warn('[CrewBus] Envelope identity REFUSED (' + identityVerdict.reason + '): ' +
                String(env.type).slice(0, 64) + ' from ' + String(env.from).slice(0, 64));
            _emit('crew:peer:refused', {
                from: env.from, type: env.type, reason: identityVerdict.reason,
                epoch: identityVerdict.epoch, timestamp: Date.now()
            });
            return;
        }
        if (identityVerdict.legacy) {
            logger.warn('[CrewBus] Legacy HMAC-only envelope accepted in auto mode (no pinned key for ' +
                String(env.from).slice(0, 64) + ') — pin the peer key, or remove VANT_CREW_SIGNATURES=auto');
        }
        // (vant#532) Revocation is a TRANSPORT control message, not app data:
        // apply it and stop. lib/agent-keys verifies the issuer's signature and
        // the monotonic epoch; a forged or stale record never widens a pin.
        if (env.type === 'revocation') {
            const rec = env.payload && env.payload.record;
            let out;
            try { out = require('./agent-keys').applyRevocation(rec); } catch (e) { out = { applied: false, reason: 'error' }; }
            if (out && out.applied) {
                logger.info('[CrewBus] Revocation applied: ' + String(rec.principal).slice(0, 64) +
                    ' epoch ' + out.epoch + ' (from ' + String(env.from).slice(0, 64) + ')');
                _emit('crew:revocation:applied', { principal: rec.principal, epoch: out.epoch, by: rec.by, from: env.from });
            } else {
                logger.warn('[CrewBus] Revocation REFUSED (' + ((out && out.reason) || 'unknown') +
                    ') from ' + String(env.from).slice(0, 64));
                _emit('crew:revocation:refused', { from: env.from, reason: (out && out.reason) || 'unknown' });
            }
            return;
        }
        // (pass 40 / agora) Scope gate on inbound envelopes: a payload
        // carrying scope must pass canAccess for THIS node's agentId, or
        // it is dropped (scoped means unseen — same rule as market).
        // Unscoped payloads flow as before. The node identity is the bus
        // name; configure({ agentId }) links the node to its principal so
        // team/org/agent scopes resolve. Without an agentId, a scoped
        // payload is invisible (fail-closed).
        //
        // (round 68) PRESENCE, not truthiness. `if (env.payload.scope)` read a
        // malformed falsy scope ('', 0, false) as "unscoped" and skipped the
        // gate canAccess would have denied; a payload that carries the field
        // is now always graded. Present-but-null stays the documented public
        // tier (scope.normalize(null) -> owner null / public), so it flows as
        // unscoped exactly as before.
        const payloadHasScope = env.payload && typeof env.payload === 'object'
            && env.payload.scope !== undefined && env.payload.scope !== null;
        if (payloadHasScope) {
            // (pass 41 live-fire hardening) FAIL-CLOSED: if the scope module
            // cannot even be loaded we cannot evaluate the boundary, so a
            // scoped envelope is dropped — never dispatched. The old shape
            // fell through to dispatch when the require threw (the gate
            // vanished exactly when the system is broken).
            let scopeMod = null;
            try { scopeMod = require('./scope'); } catch (e) { scopeMod = null; }
            if (!scopeMod) {
                logger.warn('[CrewBus] Scope module unavailable - scoped envelope DROPPED (fail-closed): ' + env.type + ' from ' + env.from);
                return;
            }
            let visible = false;
            try { visible = scopeMod.canAccess({ scope: env.payload.scope }, state.config.agentId); } catch (e) { visible = false; }
            if (!visible) {
                logger.warn('[CrewBus] Scoped envelope dropped (not a member): ' + env.type + ' from ' + env.from);
                return;
            }
        }
        const handler = state.dispatchers.get(env.type);
        if (handler) {
            // (pass 65 live-fire fix) Report the REAL dispatch to the
            // webhook ack: a dropped envelope (version/scope gates above)
            // never marks this, so the sender's ack carries dispatched:0
            // — delivery vs silent refusal is now observable over the wire.
            // (2026-12-04) A dispatcher that THREW was counted as a dispatch,
            // so the ack answered dispatched:1, handlersFailed:0,
            // delivered:true for an envelope nothing consumed, and the sender
            // told the crew the push landed. The failure rides the same
            // collector the wire reads.
            try {
                handler(env);
                if (data._dispatchState) data._dispatchState.dispatched++;
            } catch (e) {
                logger.error('[CrewBus] Dispatcher error (' + env.type + '): ' + e.message);
                if (data._dispatchState) data._dispatchState.failed = (data._dispatchState.failed || 0) + 1;
            }
        }
        // Local event for other vant systems (islands, cron, consensus…)
        _emit('crew:' + env.type, env);
    }

    function _subscribe(type) {
        if (state.subscribed.has(type)) return;
        try {
            const event = require('./event');
            event.on('webhook:crew.' + type, _onWebhookEvent);
            state.subscribed.add(type);
        } catch (e) { /* event system unavailable — dispatchers still get nothing inbound */ }
    }

    /** Configure this node: { name, port, secret, agentId? }. Required before listen/send. */
    function configure(opts2 = {}) {
        const name = opts2.name;
        if (!_validNodeName(name)) {
            throw new errors.VantError('Invalid crew node name: ' + JSON.stringify(name).slice(0, 40) +
                ' (allowed: [A-Za-z0-9_-])', { code: errors.CODES.INPUT_VALIDATION_FAILED });
        }
        const port = parseInt(opts2.port, 10);
        if (!Number.isInteger(port) || port < 1 || port > 65535) {
            throw new errors.VantError('Invalid crew bus port', { code: errors.CODES.INPUT_VALIDATION_FAILED });
        }
        // (pass 42 live-fire) A node that listens MUST have a secret: the
        // inbound route HMAC-verifies envelopes against it, and outbound
        // HMAC-signing with an undefined key already throws. Secretless crew
        // = zero transport auth. Outbound-only nodes may omit it.
        if (typeof opts2.secret !== 'string' || !opts2.secret) {
            throw new errors.VantError('Crew bus requires a secret (shared HMAC key for envelope auth) — pass { secret }',
                { code: errors.CODES.INPUT_VALIDATION_FAILED });
        }
        // (vant#531) The identity this node signs with — its lib/agent-keys
        // principal. Defaults to the node name, which is also the `from`
        // value a receiver resolves the pinned key against.
        const identity = (typeof opts2.identity === 'string' && opts2.identity) ? opts2.identity : name;
        // (vant#531) Signature posture; see the header. Read once at configure
        // time so a mid-flight env change cannot widen acceptance.
        const requested = opts2.signatures || process.env.VANT_CREW_SIGNATURES || 'required';
        if (!SIGNATURE_MODES.has(requested)) {
            throw new errors.VantError('Invalid crew-bus signatures mode: ' + JSON.stringify(requested).slice(0, 40) +
                " (allowed: auto, required, legacy)", { code: errors.CODES.INPUT_VALIDATION_FAILED });
        }
        // (pass 40 / agora) agentId links this node to its principal agent
        // for scope resolution (scoped envelopes resolve membership against
        // it). Optional: without it, scoped inbound payloads are dropped.
        state.config = { name, port, secret: opts2.secret, agentId: opts2.agentId || null, identity, signatures: requested };
        return { name, port, agentId: state.config.agentId, identity, signatures: requested };
    }

    /**
     * Register a peer node. Peers are webhook routes on THEIR process:
     * url is the base (we append /<name>), secret is the shared HMAC key.
     *
     * (vant#531) `publicKey` (PEM) pins the peer's ed25519 envelope key at the
     * same moment the operator declares the peer — the transport's trust
     * decision and the identity pin become one act. A pinned key changes only
     * along a signed rotation chain (agent-keys.enroll).
     */
    function registerNode({ name, url, secret, publicKey } = {}) {
        _configured();
        if (!_validNodeName(name)) {
            throw new errors.VantError('Invalid peer node name', { code: errors.CODES.INPUT_VALIDATION_FAILED });
        }
        if (!_validUrl(url)) {
            throw new errors.VantError('Invalid peer node url: ' + String(url).slice(0, 60),
                { code: errors.CODES.INPUT_VALIDATION_FAILED });
        }
        let pinned = false;
        if (typeof publicKey === 'string' && publicKey) {
            try { pinned = require('./agent-keys').enroll(name, publicKey) === true; } catch (e) { pinned = false; }
            if (!pinned) {
                throw new errors.VantError('crew-bus: cannot pin the public key for "' + name + '" ' +
                    '(malformed PEM, or a key a revocation record names)',
                    { code: 'E_CREW_KEY_REFUSED', statusCode: 400, retryable: false });
            }
        }
        state.nodes.set(name, { name, url: url.replace(/\/+$/, ''), secret, pinned });
        _admitLanPeerHost(url);
        _emit('crew:node:registered', { name, url, pinned, timestamp: Date.now() });
        return { name, url, pinned };
    }

    /**
     * A registered peer IS the operator's trust decision, and a LAN peer's
     * host would otherwise be refused by the SSRF domain wall on the very
     * next delivery — including the genesis ack — unless the operator had
     * also run network.setAllowedDomains. Admit the peer's OWN host, but
     * only for private-LAN addresses (loopback / RFC1918 / ULA) or the
     * literal name 'localhost': a public peer still needs the explicit
     * allowlist, and cloud metadata / link-local is never admitted.
     */
    function _admitLanPeerHost(url) {
        try {
            const network = require('./network');
            const host = new URL(url).hostname;
            const lan = String(host).toLowerCase() === 'localhost' || network.isPrivateLanIP(host);
            if (!lan) return false;
            const allowed = network.getAllowedDomains();
            if (!allowed.includes(host)) network.setAllowedDomains([...allowed, host]);
            return true;
        } catch (e) {
            return false; // admission is best-effort; the wall stays as configured
        }
    }

    function removeNode(name) {
        return state.nodes.delete(name);
    }

    /** Peer snapshot — secrets never leave the process. */
    function nodes() {
        return [...state.nodes.values()].map((n) => ({ name: n.name, url: n.url, pinned: !!n.pinned }));
    }

    // ---------- (vant#531/#532) envelope identity ----------

    /**
     * The bytes a signature covers: the envelope WITHOUT `sig`. Built from an
     * explicit field list so a receiver reconstructs the exact same object
     * from the wire (canonical encoding sorts keys, so insertion order is
     * irrelevant, but the FIELD SET must match on both sides).
     */
    function _unsignedEnvelope(env) {
        const unsigned = {
            event: env.event, from: env.from, type: env.type, payload: env.payload,
            ts: env.ts, nonce: env.nonce
        };
        if (env.v !== undefined) unsigned.v = env.v;
        if (env.keyEpoch !== undefined) unsigned.keyEpoch = env.keyEpoch;
        return unsigned;
    }

    /**
     * Sign one envelope's unsigned bytes with this node's identity key.
     * (vant#595) The seal names the algorithm and the key id, and the
     * signature covers both, so a downgrade of either fails verification.
     */
    function _signEnvelope(unsigned) {
        try { return require('./record-alg').seal(state.config.identity, unsigned); } catch (e) { return null; }
    }

    /**
     * Inbound identity verdict. Ordered from cheapest to most specific so the
     * refusal reason names what actually failed:
     *   legacy mode  -> HMAC is the only factor (documented deprecation window)
     *   no signature -> refused when the peer's key is pinned (downgrade), or
     *                   whenever signatures are required
     *   signature    -> must verify against the PINNED key for `from`; once
     *                   that key is revoked, the envelope is refused even if
     *                   the signature is genuine (that is what revocation
     *                   means). The envelope's own `keyEpoch` claim cannot
     *                   widen acceptance: a key revoked at or before the
     *                   claimed epoch is refused.
     */
    function _verifyInbound(env) {
        const mode = state.config.signatures;
        if (mode === 'legacy') return { ok: true, legacy: true };
        let agentKeys;
        try { agentKeys = require('./agent-keys'); } catch (e) { agentKeys = null; }
        if (!agentKeys) return { ok: false, reason: 'keys-unavailable' };
        const pinned = agentKeys.enrolledKey(env.from);
        if (typeof env.sig !== 'string' || !env.sig) {
            if (pinned) return { ok: false, reason: 'unsigned-envelope' };
            return mode === 'required'
                ? { ok: false, reason: 'unsigned-envelope' }
                : { ok: true, legacy: true };
        }
        const trusted = pinned || agentKeys.publicKeyFor(env.from);
        if (!trusted) {
            return mode === 'required'
                ? { ok: false, reason: 'unknown-key' }
                : { ok: true, legacy: true };
        }
        // (vant#595/#578) Dispatch on the record's `alg` instead of assuming
        // ed25519: unknown -> refused, unsupported -> refused, absent -> the
        // documented legacy window (closed by `required`). A `kid` that names a
        // different key than the pinned one is refused before any crypto runs.
        const verdict = require('./record-alg').verifySealed({
            record: env,
            body: _unsignedEnvelope(env),
            pem: trusted,
            allowLegacy: mode !== 'required'
        });
        if (!verdict.ok) {
            const reason = verdict.code === 'E_ALG_UNKNOWN' || verdict.code === 'E_ALG_UNAVAILABLE' ? 'unknown-alg'
                : verdict.code === 'E_ALG_REQUIRED' ? 'unsigned-envelope'
                    : verdict.code === 'E_ALG_KID_MISMATCH' ? 'wrong-key'
                        : 'bad-signature';
            return { ok: false, reason, code: verdict.code || null };
        }
        const revokedAt = agentKeys.isRevoked(env.from, trusted);
        if (revokedAt > 0) return { ok: false, reason: 'revoked-key', epoch: revokedAt };
        if (Number.isInteger(env.keyEpoch) && revokedAt > 0 && revokedAt <= env.keyEpoch) {
            return { ok: false, reason: 'revoked-key', epoch: revokedAt };
        }
        return { ok: true };
    }

    /** Register the dispatcher for an envelope type (e.g. 'message'). */
    function onDispatch(type, handler) {
        if (typeof handler !== 'function') {
            throw new errors.VantError('Dispatcher must be a function', { code: errors.CODES.INPUT_VALIDATION_FAILED });
        }
        state.dispatchers.set(type, handler);
        _subscribe(type);
    }

    /** Start the webhook server for this node's route. */
    function listen(port) {
        const config = _configured();
        if (state.listening) return state.server;
        const webhooks = require('./webhooks');
        // Route = /<node name> (webhooks routes by registered name).
        webhooks.register({
            name: config.name,
            source: 'vant-crew',
            eventKeyExpr: 'event',
            signatureHeader: SIGNATURE_HEADER,
            secret: config.secret
        });
        state.server = webhooks.startServer(port || config.port);
        state.listening = true;
        // (vant#532) Revocation records arrive as their own envelope type; the
        // webhook event subscription must exist before the first one lands.
        _subscribe('revocation');
        // (pass 36 / prd-vant-os Wave 1) Crew nodes are first-class registry
        // peers: listen() registers into node-registry (consensus's vote-
        // verification anchor) so peers can be verified and quorum-counted.
        // Deterministic id — a re-listen refreshes the entry instead of
        // duplicating it.
        try {
            const registry = require('./node-registry');
            registry.register({
                id: 'crew_' + config.name,
                name: config.name,
                host: 'localhost',
                port: config.port,
                status: 'alive',
                metadata: { kind: 'crew-node', source: 'vant-crew' }
            });
        } catch (e) {
            logger.error('[CrewBus] Registry registration failed: ' + e.message);
        }
        _emit('crew:bus:listening', { name: config.name, port: config.port, timestamp: Date.now() });
        return state.server;
    }

    /** Deliver one envelope to one peer. Resolves { ok, handlers, ack }. */
    async function _deliver(node, type, payload) {
        const config = _configured();
        const unsigned = {
            event: 'crew.' + type,
            from: config.name,
            type,
            payload,
            ts: Date.now(),
            nonce: ++state.seq,
            v: { ...ENVELOPE_VERSION }, // (pass 61) the stamp on the Post
            // (vant#532) The revocation epoch this sender knows for itself, so
            // a receiver can refuse a key revoked at or before the claim.
            keyEpoch: (() => {
                try { return require('./agent-keys').revocationEpoch(config.identity); } catch (e) { return 0; }
            })()
        };
        const envelope = { ...unsigned };
        // (vant#531) Bind the `from` claim to a key. In legacy mode the wire
        // stays HMAC-only for the deprecation window.
        if (config.signatures !== 'legacy') {
            const sealed = _signEnvelope(unsigned);
            if (sealed) {
                envelope.alg = sealed.alg;
                envelope.kid = sealed.kid;
                envelope.sig = sealed.sig;
            } else if (config.signatures === 'required') {
                throw new errors.VantError(
                    'crew-bus: signatures are required but this node has no signing key for identity "' +
                    config.identity + '" — check the brain state (state/agent-keys.json)',
                    { code: 'E_CREW_SIGN', statusCode: 400, retryable: false }
                );
            }
        }
        // (#630) Sign a CANONICAL encoding, not JSON.stringify: key order,
        // undefined-dropping and number formatting all make the default
        // serializer a different byte string per call site. The receiver
        // verifies the bytes it received, and canonical text survives a
        // parse -> re-encode hop unchanged.
        const body = require('./state/canonical').encodeJson(envelope);
        // (EW6, #190) A node registered WITHOUT a secret made hmacSign throw
        // deep inside crypto (an opaque TypeError), killing the sender. Fail
        // CLEAN here with a message that names the fix.
        if (!node.secret || typeof node.secret !== 'string' || !node.secret.length) {
            throw new errors.VantError(
                'crew-bus: node "' + node.name + '" has no signing secret — re-register it with one (nodes.secret), envelopes are HMAC-signed and cannot go unsigned',
                { code: 'E_CREW_NO_SECRET', statusCode: 400, retryable: false }
            );
        }
        const signature = Encrypt.hmacSign(body, node.secret);
        const url = node.url + '/' + node.name;
        const raw = await network.fetch(url, {
            method: 'POST',
            body,
            headers: { 'Content-Type': 'application/json', [SIGNATURE_HEADER]: signature },
            circuit: true,
            system: true // system-initiated transport (see header: security posture)
        });
        let ack = null;
        try { ack = JSON.parse(raw); } catch (e) { /* non-JSON ack body */ }
        // (2026-12-04) `received` means the envelope parsed and was dispatched -
        // it stays true when a subscriber THREW, so a push whose handlers all
        // failed read as ok. The intake now reports `delivered`; prefer it and
        // surface the failures, keeping `received`-only acks working.
        const delivered = ack
            ? (typeof ack.delivered === 'boolean' ? ack.delivered : !!ack.received)
            : false;
        return {
            ok: delivered,
            delivered,
            handlers: ack && typeof ack.handlers === 'number' ? ack.handlers : 0,
            handlersFailed: ack && typeof ack.handlersFailed === 'number' ? ack.handlersFailed : 0,
            ack
        };
    }

    /** Send one message to one peer. Throws on unknown node / not configured. */
    async function send(nodeName, type, payload = {}) {
        const config = _configured();
        if (!_validNodeName(nodeName) || !state.nodes.has(nodeName)) {
            throw new errors.VantError('Unknown crew node: ' + String(nodeName).slice(0, 40),
                { code: errors.CODES.NOT_FOUND });
        }
        if (nodeName === config.name) {
            throw new errors.VantError('Cannot send to self', { code: errors.CODES.VAF_INPUT_INVALID });
        }
        return _deliver(state.nodes.get(nodeName), type, payload);
    }

    /** Send to every registered peer (parallel). Never rejects per-peer. */
    async function broadcast(type, payload = {}) {
        _configured();
        const targets = [...state.nodes.values()].filter((n) => n.name !== state.config.name);
        return Promise.all(targets.map((n) =>
            _deliver(n, type, payload)
                .then((r) => ({ node: n.name, ...r }))
                .catch((e) => ({ node: n.name, ok: false, error: e.message }))
        ));
    }

    /** Bus status snapshot (safe for logs). */
    function status() {
        let revocations = {};
        try { revocations = require('./agent-keys').revocationSummary(); } catch (e) { revocations = {}; }
        return {
            configured: !!state.config,
            name: state.config ? state.config.name : null,
            // (vant#531) Who this node signs as, and how strictly it grades
            // inbound signatures — observable so an operator can see whether
            // the deprecation window is still open.
            identity: state.config ? state.config.identity : null,
            signatures: state.config ? state.config.signatures : null,
            // (pass 50) The node's principal agent (configure({ agentId }))
            // — identity, not a secret; consumers (agora-sync.vote) need it
            // to attribute remote ballots.
            agentId: state.config ? state.config.agentId : null,
            port: state.config ? state.config.port : null,
            listening: state.listening,
            peers: nodes().map((n) => n.name),
            revocations
        };
    }

    // ============================================
    // (vant#699) THE ORDERED-LANE SEAL
    // ============================================

    // The bus is the one traveler lane with a real wire: a packet crosses to
    // one peer and its record is consumed once, which is the shape a counter
    // nonce needs. A counter is only safe when the sequence cannot repeat, so
    // `Encrypt.sealLane` takes it from `lib/nonce-ledger.js` (durable, single
    // writer) and this module supplies the one thing it cannot guess: the
    // shared key.
    //
    // DERIVED, NEVER SHARED. The root HMAC secret never leaves this module. A
    // lane key is sha256(domain || lane || SENDER || secret), so the sealing
    // key is one-way from the route key and two nodes cannot count into one
    // sequence: the sender names itself, the receiver names the `from` it
    // already verified. The salt is a fixed public constant - a salt is not a
    // secret, and a stable one is what makes the ledger row stable across
    // restarts (a new salt would be a rekey, with a new sequence).
    const LANE_SALT = require('./hash').sha256('vant/crew-lane-salt/v1').slice(0, 32);

    function _laneKey(secret, sender, lane) {
        return require('./hash').sha256('vant/crew-lane-key/v1\u0000' + String(lane) + '\u0000' + String(sender) + '\u0000' + String(secret));
    }

    /**
     * Seal one payload for a peer on an ordered lane. The record is the
     * four-field `Encrypt.sealLane` record; it carries its own sequence, so a
     * receiver can refuse a byte-for-byte replay. A retry is a NEW seal (a new
     * number), which is why a re-send still lands.
     */
    async function laneSeal(lane, payload, opts = {}) {
        const config = _configured();
        const peerName = opts && opts.peer ? String(opts.peer) : '';
        const peer = peerName ? state.nodes.get(peerName) : null;
        if (!peer) {
            throw new errors.VantError('crew-bus laneSeal: unknown peer ' + JSON.stringify(peerName.slice(0, 60)),
                { code: errors.CODES.NOT_FOUND, retryable: false });
        }
        if (typeof peer.secret !== 'string' || !peer.secret) {
            throw new errors.VantError('crew-bus laneSeal: peer "' + peer.name + '" has no shared secret',
                { code: 'E_CREW_NO_SECRET', retryable: false });
        }
        const key = _laneKey(peer.secret, config.name, lane);
        return Encrypt.sealLane(lane, String(payload), key, { salt: LANE_SALT });
    }

    /**
     * Open one record a peer sealed on an ordered lane. Answers
     * `{ plaintext, seq, keyId }`; a replayed record refuses with
     * `ENCRYPT_NONCE_REPLAY` and a torn one with `E_DECRYPT_FORMAT`, before the
     * caller parses anything.
     */
    async function laneOpen(lane, record, opts = {}) {
        const config = _configured();
        const from = opts && opts.from ? String(opts.from) : '';
        if (!from) {
            throw new errors.VantError('crew-bus laneOpen: the sender name is required to derive the lane key',
                { code: errors.CODES.INPUT_VALIDATION_FAILED, retryable: false });
        }
        const key = _laneKey(config.secret, from, lane);
        return Encrypt.openLane(lane, record, key);
    }

    /**
     * (vant#532) Revoke a peer's current key and publish the signed record to
     * every registered peer. The local pin is revoked first: this node stops
     * accepting the old key even if the delivery fails.
     */
    async function revokePeer(name) {
        const config = _configured();
        if (!_validNodeName(name)) {
            throw new errors.VantError('Invalid peer node name', { code: errors.CODES.INPUT_VALIDATION_FAILED });
        }
        const agentKeys = require('./agent-keys');
        // The issuer must hold a local key; minting the ISSUER's own key is
        // legitimate (it signs), never the revoked principal's.
        try { agentKeys.ensure(config.identity); } catch (e) { /* refusal below names it */ }
        const record = agentKeys.revoke(name, { by: config.identity });
        if (!record) {
            throw new errors.VantError('crew-bus: cannot revoke "' + name + '" — no pinned key for it, or no local signing key for "' +
                config.identity + '"', { code: 'E_CREW_REVOKE', statusCode: 400, retryable: false });
        }
        const deliveries = [];
        for (const peer of state.nodes.values()) {
            if (peer.name === config.name) continue;
            try {
                const out = await _deliver(peer, 'revocation', { record });
                deliveries.push({ node: peer.name, ...out });
            } catch (e) {
                deliveries.push({ node: peer.name, ok: false, error: e.message });
            }
        }
        return { record, deliveries };
    }

    /** Stop the HTTP server. Idempotent. */
    function stop() {
        if (!state.listening) return Promise.resolve();
        const server = state.server;
        state.listening = false;
        state.server = null;
        // (pass 36) Leave the registry as we came in — the peer is gone
        // from the wire the moment the server closes.
        try {
            require('./node-registry').unregister('crew_' + state.config.name);
        } catch (e) { /* registry unavailable — server still closes */ }
        return new Promise((resolve) => server.close(() => resolve()));
    }

    if (opts.name) configure(opts);

    return {
        configure, listen, send, broadcast,
        registerNode, removeNode, nodes, onDispatch,
        laneSeal, laneOpen,
        status, stop, revokePeer,
        // test seams
        _state: state
    };
}

// (pass 61 / Wave E) The receiver's own protocol version. Exported so
// tools and tests can stamp/stage envelopes against the truth instead of
// hardcoding literals that would drift at the next bump.
const ENVELOPE_V = { get major() { return ENVELOPE_VERSION.major; }, get minor() { return ENVELOPE_VERSION.minor; } };

// Default singleton: the normal one-bus-per-process case.
const defaultBus = createBus();

module.exports = {
    createBus,
    ENVELOPE_V,
    _setReceiverVersion,
    // singleton convenience (closures — no `this`, safe to spread)
    configure: defaultBus.configure,
    listen: defaultBus.listen,
    send: defaultBus.send,
    broadcast: defaultBus.broadcast,
    registerNode: defaultBus.registerNode,
    removeNode: defaultBus.removeNode,
    nodes: defaultBus.nodes,
    onDispatch: defaultBus.onDispatch,
    laneSeal: defaultBus.laneSeal,
    laneOpen: defaultBus.laneOpen,
    status: defaultBus.status,
    stop: defaultBus.stop,
    revokePeer: defaultBus.revokePeer,
    default: defaultBus
};
