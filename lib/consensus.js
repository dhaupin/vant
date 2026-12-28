/**
 * Consensus Ledger (v0.8.6)
 * Agent voting system - NOT crypto
 * WITH EVENT EMISSIONS - voting lifecycle emits globally
 *
 * 51% agreement = truth
 * No blockchain, no mining, just agents voting
 *
 * PROTECTIONS:
 * - One vote per agent per topic
 * - Audit trail
 * - Threshold quorum
 *
 * Usage:
 *   const consensus = require('./consensus');
 *   consensus.vote('decision_1', 'approve_feature_x', agentId);
 *   const result = consensus.tally('decision_1');
 */

// ==================== EVENT SYSTEM ====================
let _event = null;
function _emit(event, data) {
    if (!_event) {
        try { _event = require('./event'); } catch (e) { return; }
    }
    if (_event && _event.emit) {
        _event.emit(event, data);
    }
}

// Lazy-load config
let _config = null;
function _getConfig() {
    if (!_config) {
        try { _config = require('./config'); } catch (e) {}
    }
    return _config;
}

function _getMaxLedgers() {
    const cfg = _getConfig();
    return cfg && cfg.get ? cfg.get('consensus.maxLedgers', 100) : 100;
}

const _ledgers = new Map();
const _votes = new Map();
// (T1024) The audit FALLBACK buffer. `_auditLog` writes through lib/audit;
// this array only fills when that throws, so it grows exactly when the durable
// chain is already broken - the one situation where an unbounded buffer turns a
// logging fault into an out-of-memory fault. It keeps the last 500 rows and
// counts what it dropped, so the loss is visible instead of silent.
const _audit = [];
const AUDIT_FALLBACK_MAX = 500;
let _auditDropped = 0;
const crypto = require('crypto');
const Encrypt = require('./encrypt');

// ==================== PERSISTENCE (pass 38 / prd-vant-os Wave 3) ====================
// Ledgers are the crew's decision record — dying with the process made
// every restart amnesiac. One snapshot file per brain (topics are bounded
// by maxLedgers=100; per-topic files are overkill at that scale), written
// at the _lockTopic-serialized mutation points (create/vote/resolve) so
// concurrent persists can't interleave. Rules live in lib/state-store.js.
const lock = require('./lock');
const stateStore = require('./state-store');
const CONSENSUS_STATE_FILE = 'state/consensus.json';

// (pass 174) TREE TIER — consensus is the THIRD live consumer of the state
// spine's tree tier (WIRING.md step ③; trust pass 172, node-registry pass
// 173). Vote ledgers mirror into one StateTree on hydrate and every merged
// persist; the root hash rides state:saved/state:hydrated + audit, so
// "same vote ledgers?" across processes is one string comparison. Mirror
// only — disk state stays in state/consensus.json.
let _tree = null;
function _stateTree() {
    if (!_tree) _tree = new stateStore.StateTree();
    return _tree;
}

function _serializeLedgers() {
    return Array.from(_ledgers.values()).map((l) => ({
        ...l,
        votes: { ...l.votes }
    }));
}

function _applyLedgers(data) {
    if (!data || typeof data !== 'object') return;
    _adoptReaped(data.reaped); // (pass 99) peer reap tombstones apply before rows
    if (!Array.isArray(data.ledgers)) return;
    for (const l of data.ledgers) {
        if (!l || typeof l.topic !== 'string' || typeof l.votes !== 'object' || l.votes === null) continue;
        _seenTopics.add(l.topic); // (pass 98) loaded rows are "seen"
        if (_reapedTopics.has(l.topic)) continue; // (pass 99) reaped on disk — do not re-adopt
        if (_ledgers.has(l.topic)) continue; // in-memory wins (hot state)
        _ledgers.set(l.topic, { ...l, votes: { ...l.votes } });
    }
}

// (pass 98) Cross-process merge (see lib/state-store.persistMerged). Topics
// this process has seen (loaded, created, or adopted) but no longer holds are
// local `reap()` tombstones and are never resurrected. For topics still held,
// peer votes are UNIONED — votes are immutable once cast, so a peer's ballot
// we hadn't seen must not be lost to a whole-snapshot clobber.
const _seenTopics = new Set();

// (pass 99) CROSS-PROCESS reap tombstone: topic -> reapedAt, PERSISTED in the
// snapshot and consulted by _mergeLedgers/_applyLedgers. A reap is a DELETE,
// and under in-memory-wins a peer that still holds the topic would otherwise
// resurrect it on its next write (it re-reads the disk, sees the topic gone,
// then re-serializes its own copy). Persisting the reap list makes a reap
// CONVERGENT across process boundaries: any peer that persists after the
// reap adopts it and drops its held copy — no resurrection window. Bounded
// (oldest evicted past MAX) so a long-lived mesh cannot grow it unboundedly.
const _reapedTopics = new Map();
const MAX_REAPED_TOMBSTONES = 1000;
// Topics just (re)adopted locally in the current write cycle (create / wire
// re-pull). A stale on-disk reap from a peer must not undo a deliberate local
// recovery during that same persistMerged read — this set is the clock-free
// "our intent wins this tick" signal, cleared as soon as the write lands.
const _reapRecovered = new Set();

function _serializeReaped() {
    return Array.from(_reapedTopics.entries()).map(([topic, at]) => ({ topic, at }));
}

function _pruneReaped() {
    if (_reapedTopics.size <= MAX_REAPED_TOMBSTONES) return;
    const oldest = Array.from(_reapedTopics.entries()).sort((a, b) => a[1] - b[1]);
    const drop = _reapedTopics.size - MAX_REAPED_TOMBSTONES;
    for (let i = 0; i < drop; i++) _reapedTopics.delete(oldest[i][0]);
}

// Adopt reap tombstones from a snapshot: add to our list and, if we still
// hold the topic locally, drop it — the reap wins. LOCALLY-created ledgers are
// exempt (the pass-58 invariant: local topics are never reaped by a peer), so
// a name collision with a reaped wire topic clears the tombstone instead.
function _adoptReaped(list) {
    if (!Array.isArray(list)) return;
    for (const r of list) {
        const topic = (r && typeof r === 'object') ? r.topic : r;
        if (typeof topic !== 'string' || !topic) continue;
        if (_reapRecovered.has(topic)) continue; // local recovery this tick wins over a stale reap
        _seenTopics.add(topic);
        const local = _ledgers.get(topic);
        if (local && local.localOrigin) { _reapedTopics.delete(topic); continue; }
        const at = (r && Number.isFinite(r.at)) ? r.at : Date.now();
        if (local) _ledgers.delete(topic);
        if (!_reapedTopics.has(topic)) _reapedTopics.set(topic, at);
    }
    _pruneReaped();
}

function _mergeLedgers(disk) {
    if (!disk || typeof disk !== 'object') return;
    _adoptReaped(disk.reaped); // (pass 99) adopt peer reaps BEFORE adopting rows
    if (!Array.isArray(disk.ledgers)) return;
    for (const l of disk.ledgers) {
        if (!l || typeof l.topic !== 'string' || !l.votes || typeof l.votes !== 'object') continue;
        if (_reapedTopics.has(l.topic)) continue; // (pass 99) tombstoned — never re-adopt
        if (_seenTopics.has(l.topic)) {
            const local = _ledgers.get(l.topic);
            if (local && local.votes) {
                for (const [agent, v] of Object.entries(l.votes)) {
                    if (!Object.prototype.hasOwnProperty.call(local.votes, agent)) local.votes[agent] = v;
                }
            }
            continue; // seen: locally held (vote-union above) or reaped (skip)
        }
        if (_ledgers.has(l.topic)) { _seenTopics.add(l.topic); continue; }
        _ledgers.set(l.topic, { ...l, votes: { ...l.votes } });
        _seenTopics.add(l.topic);
    }
}

let _consensusHydrated = false;
function _hydrate() {
    if (_consensusHydrated) return;
    _consensusHydrated = true;
    try {
        stateStore.hydrate({
            moduleName: 'consensus',
            stateFile: CONSENSUS_STATE_FILE,
            apply: _applyLedgers,
            tree: _stateTree()
        });
    } catch (err) {
        _consensusHydrated = false;
        throw err;
    }
}

function _persist() {
    stateStore.persistMerged({
        moduleName: 'consensus',
        stateFile: CONSENSUS_STATE_FILE,
        merge: _mergeLedgers,
        serialize: () => ({ ledgers: _serializeLedgers(), reaped: _serializeReaped() }),
        tree: _stateTree()
    });
}

// (T1035) Status helpers that MEASURE. Each one answers a question a client
// can act on, and each one can answer 'no'.
function _cryptoAvailable() {
    try {
        const k = require('./agent-keys');
        return typeof k.sign === 'function' && typeof k.verify === 'function';
    } catch (e) {
        return false;
    }
}

function _qosAvailable() {
    try {
        const q = require('./qos');
        return typeof q.canProceed === 'function' && typeof q.getStatus === 'function';
    } catch (e) {
        return false;
    }
}

/** How many recorded ballots THIS node could not verify, across every ledger. */
function _ballotVerification() {
    let unverifiedBallots = 0;
    let ballots = 0;
    for (const ledger of _ledgers.values()) {
        for (const v of Object.values((ledger && ledger.votes) || {})) {
            if (!v || typeof v !== 'object') continue;
            ballots++;
            if (v.verified === false) unverifiedBallots++;
        }
    }
    return { ballots, unverifiedBallots, verified: unverifiedBallots === 0 };
}

try {
    _hydrate();
} catch (err) {
    if (process.env.VANT_GATE_QUIET !== '1') {
        try { console.warn('[consensus] Load-time hydration deferred:', (err && err.message) || err); } catch (_) { /* warning must never fail import */ }
    }
}

// Lazy load vant for locking
let _vant = null;
function _getVant() {
    if (!_vant) {
        try { _vant = require('./vant'); } catch (e) {}
    }
    return _vant;
}

// Lazy load trust for vote weight (v0.8.6)
let _trust = null;
function _getTrust() {
    if (!_trust) {
        try { _trust = require('./trust'); } catch (e) { return null; }
    }
    return _trust;
}

// (vant#533) Lazy load the signed round-manifest store. A rejoin compares
// chains through it; a topic this node cannot reconcile is BLOCKED for
// voting until an operator releases it (see resync()).
let _roundManifest = null;
function _getRoundManifest() {
    if (!_roundManifest) {
        try { _roundManifest = require('./round-manifest'); } catch (e) { _roundManifest = null; }
    }
    return _roundManifest;
}

// topic -> { status: 'blocked', reason, node, at }. A CACHE, never the
// source of truth: the durable record is the quarantine row in the manifest
// store (lib/round-manifest). A process restart empties this map, so the vote
// gate must ask the store whenever the map has nothing (see _resyncGateFor).
const _resyncGates = new Map();

/**
 * The resync gate for a topic, from the durable record first.
 *
 * A map-only gate was a restart hole: the dated quarantine row survived on
 * disk, but `_voteInternal` read only the empty map after a restart and let
 * ballots into a forked history. The store now answers the question every
 * time it can. Order:
 *   - unreadable store  -> BLOCK (fail closed: "I cannot see my head" is not
 *                          "no quarantine");
 *   - loaded store      -> its verdict is the truth (a release in another
 *                          process opens voting here too);
 *   - absent store      -> the cache (a quarantine that could not persist
 *                          still blocks the process that saw it).
 */
function _resyncGateFor(topic) {
    const cached = _resyncGates.get(topic) || null;
    const rm = _getRoundManifest();
    if (!rm || typeof rm.quarantineFor !== 'function') return cached;
    const status = typeof rm.storeStatus === 'function' ? rm.storeStatus() : 'loaded';
    if (status === 'unreadable') {
        return { status: 'blocked', reason: 'manifest-store-unreadable', node: null, at: null };
    }
    if (status === 'absent') return cached;
    const rec = rm.quarantineFor(topic);
    if (!rec) return null;
    return { status: 'blocked', reason: rec.reason, node: rec.node || null, at: rec.at || null };
}

// Lazy load pipeline for unified security chain (0.8.6)
let _pipeline = null;
function _getPipeline() {
    if (!_pipeline) {
        try { _pipeline = require('./pipeline'); } catch (e) {}
    }
    return _pipeline;
}

// (pass 103) In-process serialization is the shared lib/lock.mutex() — one
// poison-proof implementation (pass 90) instead of a hand-rolled chain.
// Per-topic mutexes live in the map; each is reaped once its queue drains.
const _topicLocks = new Map();
function _lockTopic(topic, fn) {
    let m = _topicLocks.get(topic);
    if (!m) { m = lock.mutex(); _topicLocks.set(topic, m); }
    const p = m.run(fn);
    const reap = () => {
        if (m.pending === 0 && _topicLocks.get(topic) === m) _topicLocks.delete(topic);
    };
    p.then(reap, reap);
    return p;
}

// VAF: Input validation
function _validate(topic, outcome, agentId) {
    // Topic always required
    if (!topic || typeof topic !== 'string') {
        return { valid: false, error: 'Invalid topic', code: 'E_VAF_TOPIC' };
    }
    if (topic.length < 1 || topic.length > 100) {
        return { valid: false, error: 'Topic length 1-100', code: 'E_VAF_LEN' };
    }
    if (!/^[a-zA-Z0-9_-]+$/.test(topic)) {
        return { valid: false, error: 'Topic alphanumeric', code: 'E_VAF_CHARS' };
    }
    // agentId + outcome required ONLY for voting
    if (agentId !== null && (!agentId || typeof agentId !== 'string')) {
        return { valid: false, error: 'Invalid agentId', code: 'E_VAF_AGENT' };
    }
    if (outcome !== null && (outcome === undefined || outcome === '')) {
        return { valid: false, error: 'Invalid outcome', code: 'E_VAF_OUTCOME' };
    }
    return { valid: true };
}

// QOS: Rate limiting per agent
const _rateLimit = new Map();
function _checkRate(agentId, window = 60000, max = 10) {
    const now = Date.now();
    if (!_rateLimit.has(agentId)) {
        _rateLimit.set(agentId, { count: 1, reset: now + window });
        return { allowed: true };
    }
    const rl = _rateLimit.get(agentId);
    if (now > rl.reset) {
        rl.count = 1;
        rl.reset = now + window;
        return { allowed: true };
    }
    if (rl.count >= max) {
        // (round 117) the window resets at rl.reset: the refusal names the wait.
        return { allowed: false, error: 'Rate limited', code: 'E_QOS_LIMIT', retryAfterSeconds: Math.max(1, Math.ceil((rl.reset - now) / 1000)) };
    }
    rl.count++;
    return { allowed: true };
}

// Sandbox: Capability check
// (resolve lane) 'resolve' joins the set: every other write in this module
// checks a capability, and the admin valve was the one mutation that ignored
// the sandbox entirely.
// (T1036) THE INERT GATE IS GONE. This was a hardcoded Set plus three checks
// (`_checkCapability('create'|'vote'|'resolve')`) that refused with `E_SANDBOX` -
// a code naming a subsystem nobody consulted. Nothing could ever remove a member
// (`_revokeCapability` had no caller, and `_grantCapability` ignored its
// `agentId`, so wiring it would have made a per-agent grant global), so all three
// gates were constant true: dead branches wearing an authorization costume. A
// gate that cannot deny is worse than no gate, because an auditor reads it and
// concludes voting can be frozen.
//
// The gates that CAN deny, and where they live:
//   - vaf validation of topic/agent/outcome      (_validate, every write)
//   - the rate limiter                           (_checkRate, create/vote)
//   - the registry requirement                   (requireRegistry -> E_NOT_REGISTRY)
//   - one vote per agent                         (hasVoted, before the write)
//   - the ledger cap                             (maxLedgers -> E_MAX_LEDGERS)
//   - the scope gate                             (scope.canAccess in _voteInternal)
//   - a forked history                           (the resync quarantine gate)
//   - the deadline                               (lockDeadline)
//   - the caller's pipeline                      (vaf/qos/sandbox, lib/pipeline.js)
// Each is pinned in the suites named at the top of this file.

// Protect: One vote per agent
function hasVoted(topic, agentId) {
    const ledger = _ledgers.get(topic);
    return ledger && ledger.votes[agentId] !== undefined;
}

// Protect: Audit trail
function _auditLog(action, data) {
    try {
        const audit = require('./audit');
        // (resolve lane) `audit.log(action, data)` takes a NAME and a payload;
        // the old single-object call put the whole row in the `action` field,
        // so a reader filtering by action name found nothing. Zero callers
        // existed before force-resolve became the first one.
        audit.log('consensus_' + action, data);
    } catch(e) {
        // Fallback to local audit
        _audit.push({ action, data, ts: Date.now() });
        while (_audit.length > AUDIT_FALLBACK_MAX) { _audit.shift(); _auditDropped++; }
    }
}

// CRYPTO: the canonical ballot payload a vote signature commits to. Both the
// signer and every verifier build this identically (canonical-encoded), so a
// signature is stable across processes and key order. The domain tag stops a
// vote signature being replayed as some other signed object.
function _ballotPayload(topic, agentId, outcome, ts) {
    return { kind: 'vant-vote', topic, agentId, outcome, ts };
}

// CRYPTO: Sign vote (prove I'm agent_X).
// (T1186-VANT-BQWXE) A ballot record names its algorithm and key id through
// lib/record-alg.js. `signature` stays as an alias for older readers, and a
// pre-stamp ballot (no `alg`/`kid`, `signature` only) still verifies inside
// the documented legacy window.
function _ballotSealRecord(voteObj) {
    const out = {};
    if (voteObj && Object.prototype.hasOwnProperty.call(voteObj, 'alg') && voteObj.alg !== undefined) out.alg = voteObj.alg;
    if (voteObj && Object.prototype.hasOwnProperty.call(voteObj, 'kid') && voteObj.kid !== undefined) out.kid = voteObj.kid;
    out.sig = voteObj && typeof voteObj.sig === 'string' ? voteObj.sig
        : (voteObj && typeof voteObj.signature === 'string' ? voteObj.signature : null);
    return out;
}

// (pass 388 + T1186-VANT-BQWXE) DEFAULT is a per-agent record-alg seal
// (Ed25519 today) over the canonical ballot payload. The old path fell through
// to a constant HMAC key 'default' (reproducible by anyone) and was never
// verified. An explicit options.agentSecret still selects the legacy HMAC
// token — advanced callers only; the module mints the per-agent key on first
// use through record-alg.
function _signVote(voteData, agentSecret, agentId) {
    if (typeof agentSecret === 'string' && agentSecret.length > 0) {
        try {
            return { signature: Encrypt.signToken(voteData, agentSecret), legacyHmac: true };
        } catch (e) {
            try {
                return {
                    signature: crypto.createHmac('sha256', agentSecret)
                        .update(JSON.stringify(voteData)).digest('hex'),
                    legacyHmac: true
                };
            } catch (e2) {
                return null;
            }
        }
    }
    try {
        const principal = agentId || voteData.agentId;
        const sealed = require('./record-alg').seal(
            principal,
            _ballotPayload(voteData.topic, principal, voteData.outcome, voteData.ts)
        );
        if (!sealed || typeof sealed.sig !== 'string' || !sealed.sig) return null;
        return { alg: sealed.alg, kid: sealed.kid, sig: sealed.sig, signature: sealed.sig };
    } catch (e) {
        return null;
    }
}

// CRYPTO: Verify a ballot's signature. Returns a VERDICT:
//   'valid'      — the signer's ENROLLED public key is known and it checks
//   'invalid'    — the key is known but the signature is missing/wrong, or the
//                  algorithm stamp is unknown/unsupported/downgraded
//   'unenrolled' — no vetted key for this principal (migration window)
// (pass 388) Verification is against the ENROLLED (vetted) peer key, not any
// local key: this answers "did this PEER's agent really cast this ballot?".
// Our OWN principals are protected by the pass-387 identity bind (a peer
// cannot ballot for an agent it does not own), so re-verifying our own
// signature here would be circular. Fail-closed at the call sites: 'invalid'
// ballots are dropped; 'unenrolled' are adopted but signalled.
function _verifyBallot(topic, agentId, voteObj, opts = {}) {
    const record = _ballotSealRecord(voteObj);
    // (T1191-VANT-RC518) Legacy policy FIRST, before the un-enrolled return:
    // an un-enrolled principal must not keep a string or pre-stamp ballot
    // accepted after the legacy window closes (or under allowLegacy:false).
    if (_ballotShapeRefused(voteObj, opts)) return 'invalid';
    // A stamp naming an algorithm this build cannot check is refused even
    // before a key is found: an un-enrolled ballot may stay unverified, never
    // masquerade as a checkable algorithm claim.
    if (record.alg !== undefined && record.alg !== null && record.alg !== '') {
        let recordAlg;
        try { recordAlg = require('./record-alg'); } catch (e) { return 'invalid'; }
        const status = recordAlg.statusOf(record.alg);
        if (status === 'unknown' || status === 'unsupported') return 'invalid';
        if (status === 'deprecated' && !recordAlg.legacyWindow().open) return 'invalid';
    }
    let agentKeys;
    try { agentKeys = require('./agent-keys'); } catch (e) { return 'unenrolled'; }
    const key = agentKeys.enrolledKey(agentId);
    if (!key) return 'unenrolled';
    if (typeof record.sig !== 'string' || !record.sig) return 'invalid';
    const payload = _ballotPayload(topic, agentId, voteObj && voteObj.outcome, voteObj && voteObj.ts);
    try {
        const verdict = require('./record-alg').verifySealed({
            record,
            body: payload,
            pem: key,
            allowLegacy: opts && opts.allowLegacy === false ? false : undefined
        });
        return verdict && verdict.ok === true ? 'valid' : 'invalid';
    } catch (e) {
        return 'invalid';
    }
}

// (T1191-VANT-RC518) LEGACY BALLOT POLICY. A legacy plain-string ballot and a
// pre-stamp object ballot (no `alg`) are accepted ONLY while the record-alg
// legacy window is open AND the caller did not set `allowLegacy: false`. One
// helper drives mergeTopic, tally, verify, get and _verifyBallot so an
// un-enrolled principal can never keep a legacy ballot alive outside the window.
function _recordAlgModule() {
    try { return require('./record-alg'); } catch (e) { return null; }
}

function _legacyWindowOpen() {
    const recordAlg = _recordAlgModule();
    if (!recordAlg || typeof recordAlg.legacyWindow !== 'function') return false;
    try { return recordAlg.legacyWindow().open === true; } catch (e) { return false; }
}

function _legacyAllowed(opts = {}) {
    if (opts && opts.allowLegacy === false) return false;
    return _legacyWindowOpen();
}

function _isLegacyBallotShape(voteObj) {
    if (typeof voteObj === 'string') return true;
    if (!voteObj || typeof voteObj !== 'object' || Array.isArray(voteObj)) return false;
    return voteObj.alg === undefined || voteObj.alg === null || voteObj.alg === '';
}

// True when a ballot's legacy/stamp shape must be refused under the current
// policy: legacy string or pre-stamp outside the window / under allowLegacy
// false, an unknown or unsupported algorithm, or a deprecated algorithm
// outside its transition window.
function _ballotShapeRefused(voteObj, opts = {}) {
    if (typeof voteObj === 'string') return !_legacyAllowed(opts);
    if (!voteObj || typeof voteObj !== 'object' || Array.isArray(voteObj)) return true;
    if (_isLegacyBallotShape(voteObj)) return !_legacyAllowed(opts);
    const recordAlg = _recordAlgModule();
    if (!recordAlg || typeof recordAlg.statusOf !== 'function') return true;
    let status;
    try { status = recordAlg.statusOf(voteObj.alg); } catch (e) { return true; }
    if (status === 'unknown' || status === 'unsupported') return true;
    if (status === 'deprecated' && !_legacyWindowOpen()) return true;
    return false;
}

// (T1197-VANT-GHH1B) LEGACY BALLOT MIGRATION. The legacy window refuses bare
// string and pre-stamp ballots for tally/verify once it closes; old ledgers
// still need a safe path to move those stored records onto record-alg stamps
// without changing what was voted. `legacyBallots()` is the deterministic
// inventory and `recastLegacyBallot()` stamps ONE stored ballot under the
// owning agent's enrolled key (refusing to mint a key or forge an outcome).
function _legacyBallotOutcome(voteObj) {
    if (typeof voteObj === 'string') return voteObj;
    if (voteObj && typeof voteObj === 'object' && !Array.isArray(voteObj)) return voteObj.outcome;
    return undefined;
}

function _legacyBallotTs(voteObj) {
    if (voteObj && typeof voteObj === 'object' && !Array.isArray(voteObj)
        && typeof voteObj.ts === 'number' && Number.isFinite(voteObj.ts) && voteObj.ts > 0) {
        return voteObj.ts;
    }
    return null;
}

/**
 * Inventory every stored legacy ballot (plain string or pre-stamp object with
 * no `alg`). Deterministic order: topic name, then agent id. The record names
 * the topic, agent, shape ('string' | 'pre-stamp'), stored outcome, stored ts
 * (null for a bare string, which never carried one) and the current legacy
 * window state. `opts.viewerId` applies the same scope filter as get()/list().
 *
 * @param {{viewerId?: string|null}} [opts]
 * @returns {Array<{topic:string, agentId:string, shape:string, outcome:*, ts:(number|null), legacyWindowOpen:boolean, verified?:boolean}>}
 */
function legacyBallots(opts = {}) {
    _hydrate();
    const legacyWindowOpen = _legacyWindowOpen();
    const out = [];
    for (const topic of Array.from(_ledgers.keys()).sort()) {
        const ledger = _ledgers.get(topic);
        if (!ledger || !ledger.votes || typeof ledger.votes !== 'object') continue;
        if (ledger.scope && opts && opts.viewerId !== undefined) {
            if (opts.viewerId === null) continue;
            let visible = false;
            try { visible = !!require('./scope').canAccess({ scope: ledger.scope }, opts.viewerId); }
            catch (e) { visible = false; } // fail closed, same rule as list()
            if (!visible) continue;
        }
        for (const agentId of Object.keys(ledger.votes).sort()) {
            const voteObj = ledger.votes[agentId];
            if (!_isLegacyBallotShape(voteObj)) continue;
            const record = {
                topic,
                agentId,
                shape: typeof voteObj === 'string' ? 'string' : 'pre-stamp',
                outcome: _legacyBallotOutcome(voteObj),
                ts: _legacyBallotTs(voteObj),
                legacyWindowOpen
            };
            if (voteObj && typeof voteObj === 'object' && voteObj.verified !== undefined) {
                record.verified = voteObj.verified === true;
            }
            out.push(record);
        }
    }
    return out;
}

/**
 * Re-cast a stored legacy ballot under its owning agent's ENROLLED key.
 *
 * The outcome is preserved verbatim; a pre-stamp object keeps its original
 * `ts`, while a bare string (which never carried one) is stamped at migration
 * time. The agent must have BOTH an enrolled public key and a local private
 * key whose kid matches it: this path never calls agent-keys.ensure(), so a
 * missing identity is a refusal, never a freshly minted stranger. Already
 * stamped records refuse with CONFLICT. Explicit operator migration works even
 * after the legacy window closes, because the result is a new stamped ballot -
 * accepting legacy ballots in tally/verify stays governed by the window policy.
 *
 * @param {string} topic
 * @param {string} agentId
 * @param {{tally?: object}} [opts]
 * @returns {Promise<object>}
 */
function recastLegacyBallot(topic, agentId, opts = {}) {
    return _lockTopic(topic, () => _recastLegacyInternal(topic, agentId, opts));
}

function _recastLegacyInternal(topic, agentId, opts = {}) {
    _hydrate();
    const vaf = _validate(topic, null, agentId);
    if (!vaf.valid) return Object.assign({ recast: false }, vaf);
    const ledger = _ledgers.get(topic);
    if (!ledger) return { recast: false, error: 'Vote not found', code: 'E_NOT_FOUND' };
    if (!ledger.votes || !Object.prototype.hasOwnProperty.call(ledger.votes, agentId)) {
        return { recast: false, error: 'Ballot not found', code: 'E_NOT_FOUND', topic, agentId };
    }
    const voteObj = ledger.votes[agentId];
    if (!_isLegacyBallotShape(voteObj)) {
        return { recast: false, error: 'Ballot already carries an algorithm stamp', code: 'CONFLICT', topic, agentId };
    }
    const outcome = _legacyBallotOutcome(voteObj);
    const outcomeVaf = _validate(topic, outcome, agentId);
    if (!outcomeVaf.valid) return Object.assign({ recast: false, topic, agentId }, outcomeVaf);

    let agentKeys;
    try { agentKeys = require('./agent-keys'); }
    catch (e) { return { recast: false, error: 'agent key store unavailable', code: 'E_ALG_NO_KEY', topic, agentId }; }
    const enrolledPem = agentKeys.enrolledKey(agentId);
    if (!enrolledPem) {
        return {
            recast: false,
            error: 'Cannot re-cast ballot: agent has no enrolled public key',
            code: 'E_ALG_NO_KEY',
            topic,
            agentId
        };
    }
    const local = agentKeys.getKeyPair(agentId);
    if (!local || !local.publicKey || !local.privateKey) {
        return {
            recast: false,
            error: 'Cannot re-cast ballot: no local signing key for this agent (refusing to mint a new identity)',
            code: 'E_ALG_NO_KEY',
            topic,
            agentId
        };
    }
    let recordAlg;
    try { recordAlg = require('./record-alg'); }
    catch (e) { return { recast: false, error: 'record-alg unavailable', code: 'E_ALG_UNAVAILABLE', topic, agentId }; }
    if (recordAlg.keyId(local.publicKey) !== recordAlg.keyId(enrolledPem)) {
        return {
            recast: false,
            error: 'Cannot re-cast ballot: local signing key does not match the enrolled key',
            code: 'E_ALG_KID_MISMATCH',
            topic,
            agentId
        };
    }

    const priorTs = _legacyBallotTs(voteObj);
    const ts = priorTs === null ? Date.now() : priorTs;
    const payload = _ballotPayload(topic, agentId, outcome, ts);
    let sealed;
    try {
        sealed = recordAlg.seal(agentId, payload);
    } catch (e) {
        return {
            recast: false,
            error: 'Re-cast signing refused: ' + String((e && e.message) || e).slice(0, 200),
            code: (e && e.code) || 'E_ALG_NO_KEY',
            topic,
            agentId
        };
    }
    if (!sealed || typeof sealed.alg !== 'string' || typeof sealed.sig !== 'string' || !sealed.sig) {
        return { recast: false, error: 'Re-cast signing returned no usable stamp', code: 'E_ALG_NO_KEY', topic, agentId };
    }

    const priorShape = typeof voteObj === 'string' ? 'string' : 'pre-stamp';
    const nextRecord = {
        outcome,
        signature: sealed.sig,
        ts,
        verified: true,
        alg: sealed.alg,
        kid: sealed.kid,
        sig: sealed.sig
    };
    if (voteObj && typeof voteObj === 'object'
        && Object.prototype.hasOwnProperty.call(voteObj, 'deposit')) {
        nextRecord.deposit = voteObj.deposit;
    }
    const verdict = _verifyBallot(topic, agentId, nextRecord, { allowLegacy: false });
    if (verdict !== 'valid') {
        return {
            recast: false,
            error: 'Re-cast ballot did not verify against the enrolled key',
            code: 'E_BAD_SIGNATURE',
            topic,
            agentId
        };
    }

    ledger.votes[agentId] = nextRecord;
    if (!_votes.has(topic)) _votes.set(topic, new Map());
    _votes.get(topic).set(agentId, {
        outcome,
        signature: sealed.sig,
        timestamp: Date.now(),
        alg: sealed.alg,
        kid: sealed.kid,
        sig: sealed.sig
    });

    // Re-derive status/hash from the migrated ballot set, then persist once.
    let tallyResult = null;
    try { tallyResult = tally(topic, opts && opts.tally ? opts.tally : {}); }
    catch (e) {
        const message = String((e && e.message) || e);
        tallyResult = { error: message };
    }
    _persist();

    _auditLog('recast', {
        topic,
        agentId,
        outcome,
        fromShape: priorShape,
        alg: sealed.alg,
        kid: sealed.kid,
        ts,
        hash: ledger.hash || null
    });
    _emit('vote:recast', {
        topic,
        agentId,
        outcome,
        alg: sealed.alg,
        kid: sealed.kid,
        ts,
        timestamp: Date.now()
    });

    return {
        recast: true,
        topic,
        agentId,
        outcome,
        fromShape: priorShape,
        alg: sealed.alg,
        kid: sealed.kid,
        ts,
        verified: true,
        hash: ledger.hash || null,
        status: ledger.status || null,
        ...(tallyResult && tallyResult.error
            ? { warning: 'tally after re-cast failed: ' + String(tallyResult.error).slice(0, 160) }
            : {})
    };
}

/**
 * Re-cast every matching legacy ballot (optional topic/agent filters).
 * Returns the scanned count, recasted/failed counts and per-ballot results.
 * A refusal on one ballot never stops the rest.
 *
 * @param {{topic?: string, agentId?: string, agent?: string, viewerId?: string|null, tally?: object}} [opts]
 * @returns {Promise<{scanned:number, recasted:number, failed:number, results:object[]}>}
 */
async function recastLegacyBallots(opts = {}) {
    const filterTopic = typeof opts.topic === 'string' && opts.topic ? opts.topic : null;
    const filterAgentRaw = typeof opts.agentId === 'string' && opts.agentId ? opts.agentId
        : (typeof opts.agent === 'string' && opts.agent ? opts.agent : null);
    const candidates = legacyBallots(opts).filter((row) =>
        (!filterTopic || row.topic === filterTopic) && (!filterAgentRaw || row.agentId === filterAgentRaw)
    );
    const results = [];
    let recasted = 0;
    let failed = 0;
    for (const cand of candidates) {
        let res;
        try {
            res = await recastLegacyBallot(cand.topic, cand.agentId, opts);
        } catch (e) {
            res = {
                recast: false,
                error: String((e && e.message) || e),
                code: (e && e.code) || null
            };
        }
        const row = Object.assign({ topic: cand.topic, agentId: cand.agentId }, res);
        results.push(row);
        if (res && res.recast === true) recasted++;
        else failed++;
    }
    return { scanned: candidates.length, recasted, failed, results };
}

// CRYPTO: Hash tally (tamper evidence)
function _hashTally(results) {
    // `unverifiedBallots` is node-local bookkeeping — which ballots THIS node
    // could cryptographically verify — not part of the tally result. Hashing it
    // made an honest pull report verified:false whenever the asker lacked the
    // owner's enrolled key (pilot-mesh, pass 379: the ONLY differing field
    // between owner and asker was unverifiedBallots 0 vs 1). The hash covers
    // the portable result only.
    // (T1191-VANT-RC518) `legacyRefused` is likewise node-local: the open
    // closed state of the legacy window can differ between peers.
    const { unverifiedBallots: _localOnly, legacyRefused: _legacyLocalOnly, ...portable } = results;
    const data = JSON.stringify(portable, Object.keys(portable).sort());
    return Encrypt.sha256(data);
}

// (resolve lane) A forced verdict needs ONE projection: the hash resolve()
// writes has to be the hash tally() and verify() recompute, or the module
// disowns its own decision. Measured pre-fix: verify() recomputed the vote
// tally, rewrote the forced outcome back to the vote's, compared the two
// hashes it had just made equal, and answered valid:true; tally() on a
// quorum-short topic answered 'quorum' under a ledger that said 'passed'.
function _resolutionProjection(ledger) {
    const r = ledger.resolution || {};
    return {
        topic: ledger.topic,
        status: 'passed',
        winner: r.outcome,
        forced: true,
        resolver: r.agentId,
        at: r.at,
        votes: r.votesAtResolution
    };
}

function _resolutionHash(ledger) {
    return _hashTally(_resolutionProjection(ledger));
}

// The REAL ballots, unweighted — never a fabricated count. A forced verdict
// over a topic nobody voted on reports no votes, because nobody voted.
function _ballotCounts(ledger, opts = {}) {
    const counts = {};
    for (const voteObj of Object.values(ledger.votes || {})) {
        if (_ballotShapeRefused(voteObj, opts)) continue;
        const outcome = typeof voteObj === 'string' ? voteObj : (voteObj && voteObj.outcome);
        if (typeof outcome !== 'string') continue;
        counts[outcome] = (counts[outcome] || 0) + 1;
    }
    return counts;
}

// (T1036) REMOVED: `_encryptBallot` / `_decryptBallot`, whose comments read
// "CRYPTO: Encrypt ballot (secret vote)". Ballots are SIGNED, not encrypted: the
// outcome is public by design (a tally has to be checkable), and what protects a
// ballot is the Ed25519 signature a peer verifies (`_verifyBallot`).
// A dead helper named "encrypt" is a confidentiality claim this product does not
// make, and a reader auditing consensus would believe the opposite.

// Create a new vote (SECURED + MIDDLEWARE + LOCKED)
function create(topic, options = {}) {
    return _lockTopic(topic, () => _createInternal(topic, options));
}

// Secured version using unified pipeline (0.8.6)
async function createSecured(topic, options = {}, userCtx = {}) {
    const pipeline = _getPipeline();
    if (!pipeline) return create(topic, options);
    return pipeline.run(
        { name: 'consensus.create', operation: 'write', input: topic, userCtx },
        () => create(topic, options),
        { mode: pipeline.PRIVATE }
    );
}

function _createInternal(topic, options) {
    // VAF: Validate topic (nulls for agent/outcome = optional for create)
    const vaf = _validate(topic, null, null);
    if (!vaf.valid) return vaf;

    // SECURITY: Prevent topic collision (can't recreate)
    if (_ledgers.has(topic)) {
        return { error: 'Topic exists', code: 'E_COLLISION' };
    }

    // SECURITY: Limit total ledgers (prevent memory exhaust)
    const maxLedgers = _getMaxLedgers();
    if (_ledgers.size >= maxLedgers) {
        return { error: 'Max ledgers reached (max ' + maxLedgers + ')', code: 'E_MAX_LEDGER' };
    }


    // (pass 40 / agora) Scope: optional, but malformed scope is REJECTED
    // (fail-closed). Valid scope persists with the ledger (state-store
    // write-through) and gates votes in _voteInternal.
    let scopeRecord = null;
    if (options.scope !== undefined) {
        scopeRecord = require('./scope').normalize(options.scope);
        if (!scopeRecord) {
            return { error: 'Invalid scope', code: 'E_SCOPE' };
        }
    }

    // SECURITY: Validate the ballot (must have at least 2 choices)
    // (pass 178) `options.options` was a name collision (the bag was itself
    // called options). The ballot is now options.ballot — balloting fields
    // (minQuorum, deposit, threshold ...) and the choices array no longer
    // share a noun.
    if (!options.ballot || !Array.isArray(options.ballot) || options.ballot.length < 2) {
        return { error: 'Must have at least 2 ballot choices (options.ballot)', code: 'E_INVALID_OPTIONS' };
    }

    // SECURITY: Validate each choice is a non-empty string
    for (const opt of options.ballot) {
        if (typeof opt !== 'string' || opt.trim().length === 0) {
            return { error: 'Invalid option: must be non-empty string', code: 'E_INVALID_OPTION' };
        }
    }

    const now = Date.now();

    // Sanitize numeric options
    const rawQuorum = parseInt(options.minQuorum) || 2;
    const minQuorum = Math.min(Math.max(rawQuorum, 1), 100);

    // OPTIONS for security
    const deposit = parseInt(options.deposit) || 0;                   // Stake required
    const lockDeadline = options.lockDeadline !== false;    // Lock at creation
    const requireRegistry = options.requireRegistry !== false; // Verified only

    const ledger = {
        topic,
        // (finding, 2026-12-04) The ballot used to be validated above and then
        // thrown away - never stored on the ledger - so vote() accepted ANY
        // non-empty string and tally() could resolve the topic to a choice the
        // ledger never offered ('banana' wins a yes/no vote). It persists now,
        // and both vote() and tally() read it.
        ballot: options.ballot.slice(),
        votes: {},
        outcomes: {},
        threshold: options.threshold ?? 0.51, // 51%
        status: 'open',
        created: now,
        createdHash: Encrypt.sha256(now + topic), // Genesis hash
        // Security
        deadline: options.deadline || now + 3600000,
        minQuorum,
        deposit,
        lockDeadline,
        requireRegistry,
        // Tracking
        voterWhitelist: options.voters || null,
        metadata: options.metadata || {},
        // (pass 58 / Wave C) Birth origin: created LOCALLY via consensus.create.
        // The synced-ledger reaper refuses any ledger carrying this flag —
        // sync provenance (syncedFrom) is not enough on its own, because
        // mergeTopic used to stamp it onto local topics that merely adopted
        // a remote ballot. Local ledgers are never reaped, by construction.
        localOrigin: true
    };

    // (pass 40 / agora) Persist the scope so a restart keeps the vote
    // private/public boundary intact.
    if (scopeRecord) {
        ledger.scope = scopeRecord;
    }

    // (pass 38) Trust weighting is read by tally() as
    // `ledger.useTrustWeight !== false` (default ON), but create never
    // stored the option — callers had no way to opt out, so integer
    // minQuorum semantics silently became fractional (a fresh voter
    // scores 0.5 < minQuorum 1). Honor it when explicitly provided.
    if (options.useTrustWeight !== undefined) {
        ledger.useTrustWeight = !!options.useTrustWeight;
    }

    if (lockDeadline) {
        // Pre-compute deadline hash for verification
        ledger.deadlineHash = Encrypt.sha256(ledger.deadline + '');
    }

    _ledgers.set(topic, ledger);
    _seenTopics.add(topic);
    _reapedTopics.delete(topic); // (pass 99) a fresh local topic clears any stale reap of the name
    _reapRecovered.add(topic);   // ...and a stale on-disk reap must not undo it in this write
    _persist();
    _reapRecovered.delete(topic);
    _auditLog('create', { topic, minQuorum, deposit });
    return ledger;
}

// Cast vote (PROTECTED + CRYPTO + SECURED + MIDDLEWARE + LOCKED)
function vote(topic, outcome, agentId, options = {}) {
    return _lockTopic(topic, () => _voteInternal(topic, outcome, agentId, options));
}

// Secured version using unified pipeline (0.8.6)
async function voteSecured(topic, outcome, agentId, options = {}, userCtx = {}) {
    const pipeline = _getPipeline();
    if (!pipeline) return vote(topic, outcome, agentId, options);
    return pipeline.run(
        { name: 'consensus.vote', operation: 'write', input: topic, userCtx },
        () => vote(topic, outcome, agentId, options),
        { mode: pipeline.PRIVATE }
    );
}

function _voteInternal(topic, outcome, agentId, options) {
    // VAF: Validate inputs first
    const vaf = _validate(topic, outcome, agentId);
    if (!vaf.valid) return vaf;

    // QOS: Rate limit
    const rate = _checkRate(agentId, 60000, options.maxVotes || 10);
    if (!rate.allowed) return rate;


    // (vant#533) RESYNC GATE. A partition/rejoin that could not be
    // reconciled blocks this topic until an operator resolves it: casting a
    // ballot into a forked history would make the fork official. A topic
    // that never went through resync() has no gate and behaves as before.
    const resyncGate = _resyncGateFor(topic);
    if (resyncGate) {
        return {
            error: 'Resync required before voting: ' + resyncGate.reason,
            code: 'E_RESYNC_REQUIRED',
            resync: { ...resyncGate }
        };
    }

    const ledger = _ledgers.get(topic);
    if (!ledger) return { error: 'Vote not found', code: 'E_NOT_FOUND' };

    // (pass 50 / agora hardening) Scope gate runs FIRST — before any state
    // read. A non-member must not distinguish open/closed/expired on a topic
    // it cannot see ("scoped means unseen"): the old closed-first order
    // leaked existence + state via 'Vote closed', and let a non-member's
    // ballot reach the deadline check (where it could flip a scoped ledger
    // to 'expired' and persist it). Members fall through unchanged.
    if (ledger.scope && !require('./scope').canAccess({ scope: ledger.scope }, agentId)) {
        return { error: 'Scope denied', code: 'E_SCOPE' };
    }
    if (ledger.status !== 'open') return { error: 'Vote closed', code: 'CONFLICT' };

    // SECURITY: Check deadline (locked if configured)
    if (ledger.lockDeadline && Date.now() > ledger.created + (ledger.deadline - ledger.created)) {
        return { error: 'Deadline locked at creation', code: 'CONFLICT' };
    }
    if (Date.now() > ledger.deadline) {
        ledger.status = 'expired';
        _persist();
        return { error: 'Vote expired', code: 'CONFLICT' };
    }

    // (finding, 2026-12-04) The ballot is a CONTRACT, not decoration: a ballot
    // for a choice the ledger does not offer refuses before it is signed,
    // recorded or counted. Legacy/wire ledgers that never carried a ballot stay
    // permissive (Array.isArray gate) - the choice here is not to break an
    // already-voting topic, not to bless the hole.
    if (Array.isArray(ledger.ballot) && !ledger.ballot.includes(outcome)) {
        return { error: 'Outcome not on the ballot', code: 'E_INVALID_OUTCOME' };
    }

    // SECURITY: Require registry verification.
    // (T1036) The ledger fixes its registry policy at CREATE, and a per-vote
    // `requireRegistry` used to be dropped on the floor: `vote(t,'a','x',
    // {requireRegistry:true})` on a lax ledger recorded the ballot with no
    // registry check at all, so the flag was a promise the code never kept.
    // The option is now MONOTONE - it can only TIGHTEN. Asking for the registry
    // on a lax ledger enforces it for this ballot; asking to skip it on a strict
    // ledger is ignored, because a voter may not opt out of the ledger's policy.
    if (ledger.requireRegistry || options.requireRegistry === true) {
        try {
            const registry = require('./node-registry');
            const peer = registry.get(agentId);
            if (!peer || peer.status !== 'alive') {
                return { error: 'Agent not verified', code: 'E_NOT_REGISTRY' };
            }
        } catch(e) {
            return { error: 'Registry unavailable', code: 'E_REGISTRY_DOWN' };
        }
    }

    // SECURITY: Quarantine gate (pass 41 live-fire find) — quarantine must
    // have teeth at the point of DECISION, not just registration. A peer
    // registered before being quarantined stays 'alive' via heartbeats, so
    // the registry-status check above is not enough. Belt-and-suspenders on
    // top of the node-registry gate: a quarantined agent never votes.
    // (finding, 2026-12-04) Same split as lib/node-registry.js: the catch used to
    // wrap require AND read, so an unreadable trust ledger let a quarantined
    // agent VOTE (the gate the block's own comment says has teeth). A module that
    // cannot load may still fall through to the registry/deposit gates; a denied
    // read refuses the ballot.
    let trustMod = null;
    try {
        trustMod = require('./trust');
    } catch (e) {
        trustMod = null; // trust unavailable — registry/other gates still apply
    }
    if (trustMod) {
        try {
            if (trustMod.isQuarantined(agentId)) {
                return { error: 'Agent quarantined', code: 'E_QUARANTINED' };
            }
        } catch (e) {
            return {
                error: 'Trust ledger unreadable — vote refused (fail-closed): ' + String((e && e.message) || e).slice(0, 160),
                code: 'E_TRUST_UNREADABLE'
            };
        }
    }

    // SECURITY: Deposit/stake check
    if (ledger.deposit > 0 && !options.deposit) {
        return { error: 'Deposit required', required: ledger.deposit, code: 'VALIDATION_FAILED' };
    }

    // PROTECT: One vote per agent per topic
    if (hasVoted(topic, agentId)) {
        return { error: 'Already voted', previous: ledger.votes[agentId]?.outcome, code: 'CONFLICT' };
    }

    // CRYPTO: Sign vote
    // (pass 388) A LOCAL ballot is signed with our own per-agent key. A
    // REMOTE ballot (the agora-sync vote leg) arrives with the peer's own
    // signature and MUST NOT be re-signed here — re-signing would launder a
    // foreign ballot under our key. When options.signature is present we
    // verify it against the voter's ENROLLED key (fail-closed: a bad
    // signature is rejected) and store it verbatim.
    const ts = Number.isFinite(options.ts) ? options.ts : Date.now();
    const voteData = { topic, agentId, outcome, ts, nonce: Date.now() };
    let signature = null;
    let alg;
    let kid;
    let sig;
    let verified;
    const suppliedSignature = typeof options.signature === 'string' && options.signature
        ? options.signature
        : (typeof options.sig === 'string' && options.sig ? options.sig : null);
    const hasSuppliedStamp = options.alg !== undefined || options.kid !== undefined || options.sig !== undefined;
    if (options.remote === true || suppliedSignature || hasSuppliedStamp) {
        // (pass 388) A REMOTE ballot is NEVER signed by us. The sender must
        // supply its OWN signature; absent → fail-closed. Without this the
        // remote leg's `signature: undefined` fell into the LOCAL branch
        // below, so the owner MINTED a key for the peer's principal and
        // signed the peer's ballot itself (verified:true) — the owner
        // vouching for a ballot it never saw a signature for. Verify against
        // the sender's ENROLLED key; an un-enrolled principal is adopted but
        // flagged unverified (the observable migration window), never
        // re-signed. The alg/kid/sig stamp rides through and is verified by
        // record-alg; a stripped stamp is refused by the signature check.
        const supplied = { outcome, ts };
        if (suppliedSignature) supplied.signature = suppliedSignature;
        if (options.alg !== undefined) supplied.alg = options.alg;
        if (options.kid !== undefined) supplied.kid = options.kid;
        if (options.sig !== undefined) supplied.sig = options.sig;
        const verdict = _verifyBallot(topic, agentId, supplied, { allowLegacy: options.allowLegacy });
        if (verdict === 'invalid') {
            return { error: 'Signature invalid', code: 'E_BAD_SIGNATURE' };
        }
        signature = suppliedSignature || (typeof options.sig === 'string' && options.sig ? options.sig : null);
        if (typeof options.alg === 'string' && options.alg) alg = options.alg;
        if (typeof options.kid === 'string' && options.kid) kid = options.kid;
        if (typeof options.sig === 'string' && options.sig) sig = options.sig;
        else if (alg && signature) sig = signature;
        verified = verdict === 'valid';
    } else {
        const signed = _signVote(voteData, options.agentSecret, agentId);
        // (T1191-VANT-RC518) A legacy HMAC ballot is a pre-stamp record: it
        // cannot be minted once the legacy window closes (or under
        // allowLegacy:false), or tally would immediately refuse it.
        if (signed && signed.legacyHmac && !_legacyAllowed({ allowLegacy: options.allowLegacy })) {
            return { error: 'Legacy HMAC ballots are refused outside the legacy window', code: 'E_ALG_REQUIRED' };
        }
        if (signed && typeof signed.signature === 'string' && signed.signature) {
            signature = signed.signature;
            if (signed.alg !== undefined) alg = signed.alg;
            if (signed.kid !== undefined) kid = signed.kid;
            if (signed.sig !== undefined) sig = signed.sig;
            verified = true; // our own ballot: verified by construction
        } else {
            verified = false;
        }
    }

    // Record vote with signature
    // (live-fire fix) deposit rides only when actually staked: an undefined
    // value makes the persisted ledger non-JSON (canonical.encode refuses
    // undefined) — persist failed and the vote vanished on restart, while
    // hasVoted lied 'true' from memory for the rest of the process. Absent
    // key ≡ no deposit (deposit check reads truthiness), same semantics.
    const voteRecord = { outcome, signature, ts: voteData.ts, verified };
    if (alg !== undefined) voteRecord.alg = alg;
    if (kid !== undefined) voteRecord.kid = kid;
    if (sig !== undefined) voteRecord.sig = sig;
    if (options.deposit !== undefined) voteRecord.deposit = options.deposit;
    ledger.votes[agentId] = voteRecord;

    // Audit trail
    _auditLog('vote', { topic, agentId, outcome, signature: signature?.slice(0, 16) });

    // Store in votes map too
    if (!_votes.has(topic)) _votes.set(topic, new Map());
    const cachedVote = { outcome, signature, timestamp: Date.now() };
    if (alg !== undefined) cachedVote.alg = alg;
    if (kid !== undefined) cachedVote.kid = kid;
    if (sig !== undefined) cachedVote.sig = sig;
    _votes.get(topic).set(agentId, cachedVote);
    _persist();

    // EVENT: vote:cast
    _emit('vote:cast', { topic, agentId, outcome, timestamp: Date.now() });

    // Auto-tally
    const result = tally(topic);

    // Check if quorum reached in this tally
    if (result.quorumReached) {
        _emit('vote:quorum', { topic, votes: result.total, quorum: result.quorum, threshold: result.threshold, timestamp: Date.now() });
    }

    return result;
}

// Tally results
function tally(topic, opts = {}) {
    const ledger = _ledgers.get(topic);
    if (!ledger) return { error: 'Vote not found', code: 'E_NOT_FOUND' };

    // (resolve lane) A RECORDED force-resolution IS the verdict. Without this
    // branch the module contradicted itself: a resolved topic tallied as
    // 'quorum' (below quorum) or as its old vote leader (above threshold, which
    // also overwrote ledger.outcomes), and verify() then compared hashes and
    // called the result valid. The tally reports the recorded verdict, says it
    // was forced, and reports the REAL ballots beside it — it does not recompute
    // a vote outcome over a decision an admin already took.
    if (ledger.resolution && ledger.status === 'passed') {
        const counts = _ballotCounts(ledger, opts);
        const legacyRefused = Object.values(ledger.votes || {}).filter((v) => _ballotShapeRefused(v, opts)).length;
        const votes = ledger.resolution.votesAtResolution || 0;
        const percentages = {};
        for (const [outcome, count] of Object.entries(counts)) percentages[outcome] = votes > 0 ? count / votes : 0;
        const hash = _resolutionHash(ledger);
        return {
            topic,
            totalVotes: votes,
            totalWeight: votes,
            counts,
            headCounts: { ...counts },
            percentages,
            weightedPercentages: null,
            leading: ledger.resolution.outcome,
            leadingPct: percentages[ledger.resolution.outcome] || 0,
            tied: [],
            voidOutcomes: [],
            status: 'passed',
            winner: ledger.resolution.outcome,
            forced: true,
            resolution: { ...ledger.resolution },
            deadline: ledger.deadline,
            useTrustWeight: false,
            unverifiedBallots: 0,
            legacyRefused,
            hash,
            checksum: hash
        };
    }

    const voteCounts = {};   // trust-weighted totals (what threshold reads)
    const headCounts = {};   // one per distinct ballot (the truthful headcount)
    let totalVotes = 0;
    let totalWeight = 0;
    // (pass 388) Ballots we adopted but could NOT cryptographically verify
    // (no enrolled public key for that principal — the migration window).
    // Surfaced on the tally so "unverified" is observable, never silent.
    let unverifiedBallots = 0;
    // (T1191-VANT-RC518) Legacy string / pre-stamp ballots refused by the
    // current window policy are excluded from every count and surfaced here.
    let legacyRefused = 0;

    // Get trust for vote weight
    const trust = _getTrust();
    const useTrustWeight = trust && ledger.useTrustWeight !== false;

    for (const [agentId, voteObj] of Object.entries(ledger.votes)) {
        // (T1191-VANT-RC518) Refused legacy ballots are not counted at all.
        if (_ballotShapeRefused(voteObj, opts)) { legacyRefused++; continue; }
        // Handle both string and object votes
        const outcome = typeof voteObj === 'string' ? voteObj : voteObj.outcome;
        if (voteObj && typeof voteObj === 'object' && voteObj.verified === false) unverifiedBallots++;

        // Calculate vote weight (trust score or 1)
        let weight = 1;
        if (useTrustWeight && trust && trust.getScore) {
            // (finding, 2026-12-04) Deliberately UNGUARDED against a THROW: a
            // trust-ledger read that throws must fail the tally rather than
            // silently weight every ballot 1 — the fallback is not neutral, it
            // is unweighted consensus dressed as trust-weighted consensus.
            weight = trust.getScore(agentId); // 0-1 range
            // (finding, 2026-12-04) ...but the VALUE is validated. A score that
            // is not a finite number in [0,1] (a corrupt ledger row, a null out
            // of a half-hydrated module) used to flow straight into the
            // arithmetic: NaN makes every `> threshold` comparison false, so the
            // topic sat at 'open' forever, and a negative score silently
            // subtracted from its own side. An unreadable weight is not an
            // approval, so the tally refuses by name.
            if (typeof weight !== 'number' || !Number.isFinite(weight) || weight < 0 || weight > 1) {
                return {
                    error: 'Trust weight unreadable for ' + agentId + ' (' + JSON.stringify(weight) + ') - tally refused (fail-closed)',
                    code: 'E_TALLY_WEIGHT',
                    topic
                };
            }
        }

        voteCounts[outcome] = (voteCounts[outcome] || 0) + weight;
        headCounts[outcome] = (headCounts[outcome] || 0) + 1;
        totalVotes++;
        totalWeight += weight;
    }

    // Outcomes nobody was offered are VOID (finding, 2026-12-04): ballots for
    // them were accepted before the ballot was persisted, and an adopted wire
    // ledger may never have carried one. They count as participation, never as
    // a decision. An explicit abstention is void on the same rule - a topic
    // resolved to "abstain" is not a decision either.
    const ballot = Array.isArray(ledger.ballot) ? ledger.ballot : null;
    const ABSTENTIONS = new Set(['abstain', 'abstention']);
    const voidOutcomes = Object.keys(voteCounts).filter((o) => ABSTENTIONS.has(o) || (ballot && !ballot.includes(o)));

    // Calculate percentages (use weight for trust-based voting)
    const results = {
        topic,
        totalVotes,
        totalWeight: useTrustWeight ? totalWeight : totalVotes,
        counts: voteCounts,
        // (finding, 2026-12-04) The unweighted headcount view, and the number
        // `percentages` is documented to be: it used to divide the WEIGHTED
        // count by the headcount, which is neither a share of the ballots nor
        // of the weight (a 2-voter unanimous topic read 0.5, not 1.0).
        headCounts,
        percentages: {},
        weightedPercentages: useTrustWeight ? {} : null,
        leading: null,
        leadingPct: 0,
        tied: [],
        voidOutcomes,
        status: ledger.status,
        deadline: ledger.deadline,
        useTrustWeight,
        // (pass 388) Adopted-but-unverified ballots (no enrolled key). A
        // non-zero count is the observable migration signal; callers that
        // want strict participation can require it to be 0.
        unverifiedBallots,
        // (T1191-VANT-RC518) Legacy ballots refused outside the window.
        legacyRefused
    };

    for (const [outcome, count] of Object.entries(voteCounts)) {
        // Standard percentage: UNWEIGHTED share of ballots cast (the truthful
        // headcount view; the weighted view lives in weightedPercentages).
        results.percentages[outcome] = totalVotes > 0 ? headCounts[outcome] / totalVotes : 0;
        // Weighted percentage (trust-based)
        if (useTrustWeight && totalWeight > 0) {
            results.weightedPercentages[outcome] = count / totalWeight;
        }
    }

    // Leading = the highest WEIGHT among ELIGIBLE outcomes. A tie is reported
    // as a tie (finding, 2026-12-04): insertion order used to break it silently,
    // so two equal sides produced a "leading" that was really "who voted first".
    let maxVotes = 0;
    for (const [outcome, count] of Object.entries(voteCounts)) {
        if (voidOutcomes.includes(outcome)) continue;
        if (count > maxVotes) maxVotes = count;
    }
    const leaders = maxVotes > 0
        ? Object.keys(voteCounts).filter((o) => !voidOutcomes.includes(o) && voteCounts[o] === maxVotes)
        : [];
    if (leaders.length === 1) {
        results.leading = leaders[0];
        results.leadingPct = results.percentages[leaders[0]];
    } else if (leaders.length > 1) {
        results.tied = leaders;
    }

    // (finding, 2026-12-04) Every ballot can legitimately score 0 (a ledger of
    // fresh agents). The weighted share is then 0/0: name it instead of letting
    // an undefined percentage fail a comparison silently.
    const weightless = useTrustWeight && totalVotes > 0 && totalWeight === 0;
    if (weightless) {
        results.weightless = true;
        results.note = 'every ballot scored weight 0 - no weighted majority is computable';
    }

    // Check threshold (51% default) - use weighted if trust enabled
    const winnerPct = useTrustWeight && results.weightedPercentages && results.leading
        ? results.weightedPercentages[results.leading]
        : results.leadingPct;

    // SECURITY: Check minimum quorum. minQuorum is a HEADCOUNT (a count of
    // distinct voters), so it must compare against totalVotes — never against
    // totalWeight. The old code compared count-vs-weight (fresh agents score
    // 0.5), so under the default trust weighting a unanimous 2-voter team
    // could never reach quorum 2 (it would need 4+ voters). Threshold
    // (majority) stays trust-weighted; participation (quorum) is per-head.
    // (pass 41 live-fire find; was only survivable in tests that all pinned
    // useTrustWeight:false.)
    // (finding, 2026-12-04) THE DEADLINE SETTLES. The old chain tested quorum
    // FIRST, so a topic that expired without reaching quorum reported 'quorum'
    // forever, and the 'rejected' branch below could only run for a topic with
    // ZERO votes - a past-deadline, quorum-met, no-majority topic stayed 'open'
    // for the rest of its life. Expiry is checked first now; a ledger already
    // declared 'passed' keeps its verdict (a decided topic does not un-decide).
    if (Date.now() > ledger.deadline && ledger.status !== 'passed') {
        results.status = 'rejected';
        results.hash = _hashTally(results);
        results.checksum = results.hash;
        ledger.hash = results.hash;
        ledger.status = 'rejected';
        _persist();
    } else if (totalVotes < ledger.minQuorum) {
        results.status = 'quorum';  // Waiting for more votes
        results.quorumNeeded = ledger.minQuorum - totalVotes;
    } else if (results.leading && !weightless && winnerPct > ledger.threshold && totalVotes > 0) {
        results.status = 'passed';
        results.winner = results.leading;
        // Hash BEFORE stamping hash/checksum onto the result, then derive the
        // checksum from the SAME whitelist — the old second _hashTally call
        // ran after results.hash existed, so the extra key changed the input
        // and checksum could never equal hash.
        const tallyHash = _hashTally(results);
        results.hash = tallyHash;
        results.checksum = tallyHash;
        // SAVE to ledger for verification
        ledger.hash = results.hash;
        ledger.status = 'passed';
        ledger.outcomes = voteCounts;
        _persist();

        // Internal event
        emit('passed', { topic, winner: results.leading, results });

        // EVENT: vote:consensus - 51%+ reached!
        _emit('vote:consensus', { topic, winner: results.leading, votes: totalVotes, percentage: (winnerPct * 100).toFixed(1), timestamp: Date.now() });
    } else if (totalVotes > 0) {
        results.status = 'open';
        results.hash = _hashTally(results);
        results.checksum = results.hash;
        ledger.hash = results.hash;
        _persist();
    }

    return results;
}

// Get vote info
function get(topic, viewerId, opts = {}) {
    // Return COPY to prevent reference manipulation
    const ledger = _ledgers.get(topic);
    if (!ledger) return null;
    // (pass 65 / star live-fire) SCOPE GATE ON THE READ PATH — the same
    // "scoped means unseen" rule the vote path has enforced since pass
    // 50. The star exercise caught a NON-MEMBER hub reading a scoped JV
    // ledger through get(): the vote gate held, the read gate did not
    // exist. Backward-compatible: no viewerId = the caller declares
    // itself trusted (internal callers: forum's decision-return path,
    // agora-sync's merge/summary internals); observability surfaces MUST
    // pass the viewer's principal. A scoped topic with an unresolvable
    // or non-member viewer returns null — same shape as a missing topic,
    // so existence itself stays invisible.
    if (ledger.scope) {
        if (viewerId === undefined) {
            // Legacy trusted-internal call: honor it, but scoped-ledger
            // reads through the un-gated door are auditable.
            try { require('./audit').info('[consensus] scoped ledger read WITHOUT viewerId: ' + ledger.topic); } catch (e) {}
        } else if (viewerId === null || !require('./scope').canAccess({ scope: ledger.scope }, viewerId)) {
            return null; // non-member: indistinguishable from not-found
        }
    }
    const copy = JSON.parse(JSON.stringify(ledger));
    // (T1191-VANT-RC518) Callers see only accepted ballots, plus the honest
    // list of legacy ballots refused under the current window policy.
    const refused = [];
    for (const [agentId, voteObj] of Object.entries(copy.votes || {})) {
        if (_ballotShapeRefused(voteObj, opts)) {
            refused.push(agentId);
            delete copy.votes[agentId];
        }
    }
    if (refused.length > 0) {
        copy.legacyRefused = refused.length;
        copy.refusedLegacyBallots = refused.sort();
    }
    return copy;
}

// List all votes
function list(viewerId) {
    _hydrate();
    // (pass 65 / star live-fire) Scope filter on the read path: a viewer
    // principal sees scoped ledgers only where canAccess admits them;
    // unscoped ledgers flow to everyone. viewerId === undefined keeps
    // the legacy full list for trusted-internal callers (gossip summary
    // pre-filters its own, tests); observability surfaces pass a
    // principal (or null for the anonymous counts-only view).
    return Array.from(_ledgers.values())
        .filter((l) => {
            if (!l.scope || viewerId === undefined) return true;
            if (viewerId === null) return false; // anonymous: scoped topics are unnameable
            try { return !!require('./scope').canAccess({ scope: l.scope }, viewerId); }
            catch (e) { return false; } // fail-closed
        })
        .map(l => ({
        topic: l.topic,
        status: l.status,
        votes: Object.keys(l.votes).length,
        deadline: l.deadline,
        // (pass 58 / Wave C) Sync provenance + visibility flags for the
        // gossip summary leg and mesh hygiene surfaces. Additive fields:
        // syncedFrom marks wire-born ledgers (the reaper's only candidates);
        // localOrigin marks locally created ones (never reapable); scoped
        // flags scope-gated visibility (never summarized to non-members —
        // the OWNER filters, the wire carries no members).
        syncedFrom: l.syncedFrom || null,
        localOrigin: !!l.localOrigin,
        scoped: !!l.scope
    }));
}

// (pass 58 / Wave C) The synced-ledger reaper's single entry point.
// Deletes ONLY wire-born ledgers (syncedFrom-stamped by mergeTopic) that a
// predicate accepts — LOCALLY CREATED LEDGERS ARE UNREACHABLE HERE. The
// predicate receives a COPY-safe view and must decide age/retain rules;
// the age default lives in agora-sync (24h), not in consensus. Reaped
// topics are re-pullable by design (the pull seam is the recovery path).
// Returns the reaped topic names (empty when nothing qualified).
function reapSynced(predicate, opts = {}) {
    const max = parseInt(opts.max, 10) || 500; // batch bound: one pass, bounded work
    const reaped = [];
    _hydrate();
    for (const [topic, ledger] of _ledgers) {
        if (reaped.length >= max) break;
        // HARD GUARD (pass 58): reapable = wire-BORN ledgers only. Both
        // conditions must hold: the syncedFrom stamp (mergeTopic creation
        // path) AND absence of the localOrigin birth flag (consensus.create).
        // A locally created ledger that adopted remote ballots keeps
        // localOrigin:true and is unreachable here — the PRD's #1 reaper
        // invariant ("NEVER reaps locally-created ledgers") is enforced in
        // consensus itself, not in the caller's predicate.
        if (!ledger.syncedFrom || ledger.localOrigin) continue;
        let verdict = false;
        try {
            verdict = !!predicate(topic, {
                status: ledger.status,
                votes: Object.keys(ledger.votes || {}).length,
                syncedFrom: ledger.syncedFrom,
                created: ledger.created,
                deadline: ledger.deadline,
                metadata: ledger.metadata || {}
            });
        } catch (e) { verdict = false; } // a broken predicate can never reap
        if (verdict) {
            _ledgers.delete(topic);
            _seenTopics.add(topic);                 // (pass 99) hold the tombstone
            _reapedTopics.set(topic, Date.now());   // (pass 99) persist the reap cross-process
            _pruneReaped();
            reaped.push(topic);
        }
    }
    if (reaped.length > 0) _persist();
    return reaped;
}

// (pass 49 / next-wave 2) Serialize a ledger for cross-machine transport.
// Plain JSON (the ledger is already plain data); kept as a named export so
// the wire shape has ONE definition shared by agora-sync and any future
// replication path. Secrets do not live on ledgers (votes carry HMAC
// signatures, not keys), so the snapshot is safe to share with peers that
// pass the scope gate.
function exportTopic(topic) {
    _hydrate();
    const ledger = _ledgers.get(topic);
    if (!ledger) return null;
    return JSON.parse(JSON.stringify({ ...ledger, votes: { ...ledger.votes } }));
}

// (pass 49 / next-wave 2) Merge a peer's ledger snapshot. ONLY used by
// agora-sync's crew.state pull — never a general import. Every invariant
// is re-derived LOCALLY (never trusted from the wire): status/outcomes/
// hash are recomputed by tally(), not copied. In-memory wins on conflict
// (same rule as hydrate). Accepts only ledgers whose local re-tally
// agrees with the peer's claimed status when the peer claims terminal —
// a tampered/malformed snapshot degrades to "votes count, status is ours".
function mergeTopic(ledger, opts = {}) {
    if (!ledger || typeof ledger !== 'object') return { merged: false, reason: 'invalid' };
    const vaf = _validate(ledger.topic, null, null);
    if (!vaf.valid) return { merged: false, reason: 'invalid_topic' };

    // (vant#533) A QUARANTINED peer's snapshot is EVIDENCE, not history. An
    // explicit `opts.node` names the sender; when that node could not be
    // reconciled for this topic, its snapshot is refused by name instead of
    // being adopted because it arrived last. Callers that pass no node (a
    // pull from a chosen owner, every pre-#533 caller) are unaffected.
    if (opts.node) {
        const rm = _getRoundManifest();
        if (!rm) return { merged: false, reason: 'resync_unavailable' };
        const q = rm.quarantined(ledger.topic, opts.node);
        if (q) return { merged: false, reason: 'quarantined', detail: q.reason };
    }
    // (pass 387 / audit) Optional per-vote admission filter. A merge is
    // UNTRUSTED input: the wire proves the sending NODE's key, not the
    // identity of each ballot it carries. A caller that knows the sender's
    // vetted principal passes admitVote(agentId) here so a peer cannot
    // inject ballots for agents it does not own (probe-verified: a
    // registered peer stuffed a ballot for another node's agent via
    // state.push and the owner counted it). Absent = no filter (a pull from
    // a chosen owner, and every existing caller, behave as before).
    const admitVote = typeof opts.admitVote === 'function' ? opts.admitVote : null;
    // (T1191-VANT-RC518) Same legacy policy as _verifyBallot/tally/verify.
    const mergeOpts = opts && opts.allowLegacy === false ? { allowLegacy: false } : {};

    // Scope: if the snapshot carries a scope, it must be well-formed
    // (fail-closed — a malformed scope on a foreign ledger is not adoptable).
    if (ledger.scope !== undefined && ledger.scope !== null) {
        const scopeRecord = require('./scope').normalize(ledger.scope);
        if (!scopeRecord) return { merged: false, reason: 'invalid_scope' };
        ledger.scope = scopeRecord;
    }

    _hydrate();
    const existing = _ledgers.get(ledger.topic);
    if (existing) {
        // (pass 58) Adoption provenance: record WHO we last adopted from on
        // every merge, but NEVER brand a locally created ledger as synced
        // (syncedFrom stays unset for localOrigin ledgers — the reaper's
        // guard reads it). Provenance for audit lives in lastSyncFrom.
        // In-memory wins; but ADOPT peer votes for agents we don't know
        // (the missing-vote problem is the point of sync). Local votes
        // are never overwritten.
        //
        // (pass 51 / live-fire) SCOPE FILTER on adoption: a scoped topic
        // only ever counts ballots from its member set — the same rule the
        // local vote gate enforces. A wire snapshot is untrusted input, not
        // a trust oracle: without this filter a registered peer could push
        // a scoped ledger with its own pre-stuffed ballot and the owner
        // would tally it (the envelope vote path gates scope; the sync
        // path must too). Unresolvable member set = adopt nothing
        // (fail-closed — we cannot prove the ballots are legitimate).
        let scopeMembers = null;
        if (existing.scope && existing.scope.owner) {
            try {
                scopeMembers = require('./scope').resolveMembers(existing.scope.owner);
            } catch (e) { scopeMembers = null; }
            if (!scopeMembers) return { merged: false, reason: 'scope_unresolved' };
        }
        let adopted = 0;
        for (const [agentId, voteObj] of Object.entries(ledger.votes || {})) {
            if (admitVote && !admitVote(agentId)) continue; // (pass 387) sender cannot ballot for a foreign agent
            if (!existing.votes[agentId]) {
                if (scopeMembers && !scopeMembers.has(agentId)) continue; // non-member ballot: drop
                // (pass 388) CRYPTOGRAPHIC BINDING. A wire ballot for a
                // principal whose public key is ENROLLED must carry a valid
                // per-agent signature or it is dropped — the envelope proves
                // the sending NODE, not that this agent cast this ballot.
                // Un-enrolled principals (no key yet) are adopted but marked
                // unverified: the migration window stays open, observably.
                const verdict = _verifyBallot(ledger.topic, agentId, voteObj, mergeOpts);
                if (verdict === 'invalid') continue;
                if (voteObj && typeof voteObj === 'object') {
                    existing.votes[agentId] = verdict === 'valid' ? { ...voteObj, verified: true } : { ...voteObj, verified: false };
                } else {
                    existing.votes[agentId] = voteObj; // legacy string ballot, un-enrolled (in-window only)
                }
                adopted++;
            }
        }
        if (adopted > 0) {
            // (pass 58) Adoption provenance: record WHO we last adopted from
            // (audit trail), but NEVER brand a locally created ledger as
            // synced — syncedFrom stays unset for localOrigin ledgers and
            // the reaper's guard reads it. Wire-shaped bounded string.
            existing.lastSyncFrom = typeof ledger.syncedFrom === 'string'
                ? ledger.syncedFrom.slice(0, 64)
                : (typeof ledger.from === 'string' ? ledger.from.slice(0, 64) : existing.lastSyncFrom || 'unknown');
            // Re-derive ALL derived fields locally (status/hash/outcomes).
            tally(ledger.topic, mergeOpts);
            _persist();
        }
        return { merged: true, adopted, created: false };
    }

    // New topic from the wire: rebuild a ledger with ONLY re-derivable or
    // bounded fields. Snapshot fields are sanitized: numbers coerced and
    // clamped like create(), strings charset-checked, timestamps bounded.
    const now = Date.now();
    const rawQuorum = parseInt(ledger.minQuorum) || 2;
    const minQuorum = Math.min(Math.max(rawQuorum, 1), 100);
    const created = Number.isFinite(ledger.created) ? Math.min(ledger.created, now) : now;
    const deadline = Number.isFinite(ledger.deadline)
        ? Math.min(Math.max(ledger.deadline, created), created + 86400000)
        : created + 3600000;
    // (pass 51 / live-fire) A wire-born SCOPED topic must prove its ballots
    // are from members too: resolve the scope locally and drop non-member
    // ballots; an unresolvable scope rejects the merge entirely (fail-closed
    // — the crew-bus envelope scope gate should have kept this snapshot away
    // from a non-member node anyway; this is the belt to that suspenders).
    let wireScopeMembers = null;
    if (ledger.scope && ledger.scope.owner) {
        try {
            wireScopeMembers = require('./scope').resolveMembers(ledger.scope.owner);
        } catch (e) { wireScopeMembers = null; }
        if (!wireScopeMembers) return { merged: false, reason: 'scope_unresolved' };
    }
    const votes = {};
    for (const [agentId, voteObj] of Object.entries(ledger.votes || {})) {
        // Vote shape: { outcome, signature, ts } — outcome must be a
        // non-empty string; agentId charset-checked by the loop key check.
        if (!/^[a-zA-Z0-9_-]+$/.test(agentId)) continue;
        if (admitVote && !admitVote(agentId)) continue; // (pass 387) sender cannot ballot for a foreign agent
        if (wireScopeMembers && !wireScopeMembers.has(agentId)) continue; // non-member ballot: drop
        const outcome = typeof voteObj === 'string' ? voteObj : (voteObj && typeof voteObj.outcome === 'string' ? voteObj.outcome : null);
        if (!outcome) continue;
        if (typeof voteObj === 'string') {
            // (T1191-VANT-RC518) A bare string carries no signature: it is a
            // legacy ballot, adopted only for an un-enrolled principal inside
            // the open legacy window. Enrolled or closed-window string ballots
            // are dropped instead of bypassing verification.
            const stringVerdict = _verifyBallot(ledger.topic, agentId, voteObj, mergeOpts);
            if (stringVerdict !== 'unenrolled') continue;
            votes[agentId] = voteObj;
            continue;
        }
        const record = {
            outcome,
            signature: typeof voteObj.signature === 'string' ? voteObj.signature
                : (typeof voteObj.sig === 'string' ? voteObj.sig : null),
            ts: Number.isFinite(voteObj.ts) ? voteObj.ts : now
        };
        // Carry the algorithm stamp and signature alias through the rebuild;
        // an older peer sends only `signature`, which stays a legacy record.
        if (voteObj.alg !== undefined) record.alg = voteObj.alg;
        if (voteObj.kid !== undefined) record.kid = voteObj.kid;
        if (voteObj.sig !== undefined) record.sig = typeof voteObj.sig === 'string' ? voteObj.sig : null;
        // (pass 388) Same cryptographic binding as the adopt path: an enrolled
        // principal's ballot must verify, or the whole snapshot is dropped.
        const verdict = _verifyBallot(ledger.topic, agentId, record, mergeOpts);
        if (verdict === 'invalid') continue;
        record.verified = verdict === 'valid';
        votes[agentId] = record;
    }

    const rebuilt = {
        topic: ledger.topic,
        votes,
        outcomes: {},
        // (finding, 2026-12-04) The ballot rides the merge: dropping it made an
        // adopted ledger permissive again, so the vote-time contract vanished
        // exactly on the topics that arrive from the wire.
        ballot: (Array.isArray(ledger.ballot) && ledger.ballot.length >= 2 && ledger.ballot.every((v) => typeof v === 'string' && v.trim().length > 0))
            ? ledger.ballot.slice()
            : null,
        threshold: (typeof ledger.threshold === 'number' && ledger.threshold > 0 && ledger.threshold <= 1) ? ledger.threshold : 0.51,
        status: 'open', // re-derived by tally below — never trusted from wire
        created,
        createdHash: Encrypt.sha256(created + ledger.topic),
        deadline,
        minQuorum,
        deposit: parseInt(ledger.deposit) || 0,
        lockDeadline: ledger.lockDeadline !== false,
        requireRegistry: ledger.requireRegistry !== false,
        voterWhitelist: (Array.isArray(ledger.voterWhitelist) && ledger.voterWhitelist.every(v => typeof v === 'string')) ? ledger.voterWhitelist : null,
        metadata: (ledger.metadata && typeof ledger.metadata === 'object' && !Array.isArray(ledger.metadata))
            ? JSON.parse(JSON.stringify(ledger.metadata))
            : {},
        // (pass 49) Sync provenance: merged ledgers are marked so ops (and
        // future audit tooling) can tell wire-born state from local state.
        // (pass 58) This stamp marks WIRE-BORN ledgers only — the adopt path
        // above must not set it on locally created topics.
        syncedFrom: typeof ledger.syncedFrom === 'string' ? ledger.syncedFrom.slice(0, 64) : (ledger.from || 'unknown'),
        localOrigin: false
    };
    if (ledger.scope) {
        rebuilt.scope = ledger.scope;
    }
    if (ledger.useTrustWeight !== undefined) {
        rebuilt.useTrustWeight = !!ledger.useTrustWeight;
    }
    // (resolve lane) Deliberately NOT carried here: `resolution`. A force-resolve
    // is an admin act on THIS node's ledger, and the wire does not get to
    // declare that a decision was forced — status/outcomes/hash are re-derived
    // locally by the tally below, which is the rule this merge already keeps.

    _ledgers.set(ledger.topic, rebuilt);
    _seenTopics.add(ledger.topic); // (pass 98) adopted wire topics are "seen"
    _reapedTopics.delete(ledger.topic); // (pass 99) re-pull is the recovery path — clear the reap tombstone
    _reapRecovered.add(ledger.topic);   // ...and a stale on-disk reap must not undo it in this write
    // Re-derive status/outcomes/hash LOCALLY from the merged vote set —
    // the wire never gets to declare a topic passed.
    tally(ledger.topic, mergeOpts);
    _persist();
    _reapRecovered.delete(ledger.topic);
    return { merged: true, adopted: Object.keys(votes).length, created: true };
}

// Force resolve (admin) — THE VALVE, AND WHAT IT HAS TO SAY ABOUT ITSELF.
//
// (resolve lane, 2026-12-04) This is an exported library API reached by NO
// door: there is no consensus_resolve MCP tool and no CLI verb, and no page in
// docs/ describes it, so its contract is this file's — and this file's contract
// was silence. Measured on the pre-fix tree, in this order:
//
//   - every call was allowed with NO identity at all, so any in-process caller
//     could settle any topic, including a scoped one it could not even READ
//     (get(topic, null) answered null for the same caller);
//   - the topic's ballot was ignored: a persisted yes/no ballot resolved to
//     "banana", the exact write vote() refuses with E_INVALID_OUTCOME;
//   - a topic with ZERO votes resolved to outcomes {yes: 1} — a fabricated
//     ballot, from a module whose whole job is counting real ones;
//   - a second resolve silently replaced a decided verdict;
//   - and the module then DISOWNED its own write: verify() recomputed the vote
//     tally, rewrote the forced outcome back to the vote's, compared the two
//     hashes it had just made equal, and reported valid:true; tally() on a
//     quorum-short topic answered 'quorum' under a ledger that said 'passed'.
//
// The valve stays — an admin must be able to settle a vote nobody can, and
// withholding that would be its own failure — but it is attributable now and
// it does not misstate participation. A resolver must name itself; a scope it
// cannot see, an outcome outside the ballot, a settlement with no votes and a
// replacement of a decided verdict each need `override: true` plus a stated
// `reason`, each is recorded on the ledger as `resolution`, and each is
// audited. Nothing about a normal vote or settlement moved.
function resolve(topic, outcome, options = {}) {
    _hydrate();
    const ledger = _ledgers.get(topic);
    if (!ledger) return { error: 'Vote not found', code: 'E_NOT_FOUND' };

    // VAF: the outcome is what lands in the ledger, so it is validated like any
    // other write (a non-string used to become the string "[object Object]" as
    // an outcomes key).
    const chosen = typeof outcome === 'string' ? outcome.trim() : '';
    if (!chosen) {
        return { error: 'Outcome must be a non-empty string', code: 'E_INVALID_OUTCOME', topic };
    }
    // ATTRIBUTION: a persisted verdict somebody forced has to name somebody.
    const agentId = typeof options.agentId === 'string' ? options.agentId.trim() : '';
    if (!agentId) {
        return {
            error: 'A resolver identity is required (resolve(topic, outcome, { agentId }))',
            code: 'E_RESOLVER_REQUIRED',
            topic
        };
    }
    const reason = typeof options.reason === 'string' ? options.reason.trim() : '';
    const override = options.override === true;
    const overrideOK = override && reason.length > 0;

    // SCOPE: settling a topic you cannot see needs the override, and the refusal
    // is worded exactly like a miss (the scope law: "scoped means unseen").
    const scopeDenied = !!(ledger.scope && !require('./scope').canAccess({ scope: ledger.scope }, agentId));
    if (scopeDenied && !overrideOK) {
        return { error: 'Vote not found', code: 'E_NOT_FOUND_OR_SCOPE', topic };
    }

    // BALLOT: vote() refuses an outcome the topic never offered; a force-resolve
    // that accepts one silently makes the ballot decoration. Overridable, with a
    // reason, and recorded as an override.
    const offBallot = Array.isArray(ledger.ballot) && !ledger.ballot.includes(chosen);
    if (offBallot && !overrideOK) {
        return {
            error: 'Outcome not on the ballot (needs override: true and a reason)',
            code: 'E_INVALID_OUTCOME',
            topic
        };
    }

    // ALREADY DECIDED: a decided topic does not silently become a different
    // decision. Replacing a verdict is an override with a reason, recorded.
    const priorOutcome = _decidedOutcome(ledger);
    if (priorOutcome && priorOutcome !== chosen && !overrideOK) {
        return {
            error: 'Topic already resolved to ' + priorOutcome + ' (needs override: true and a reason)',
            code: 'E_ALREADY_RESOLVED',
            topic,
            priorOutcome
        };
    }

    const votesAtResolution = Object.keys(ledger.votes).length;
    // PARTICIPATION: a settlement with no ballots is legitimate for an admin
    // valve and is never written as if somebody voted.
    if (votesAtResolution === 0 && !overrideOK) {
        return {
            error: 'No votes were cast (needs override: true and a reason)',
            code: 'E_NO_PARTICIPATION',
            topic
        };
    }

    const at = Date.now();
    ledger.resolution = {
        outcome: chosen,
        agentId,
        reason: reason || null,
        at,
        votesAtResolution,
        offBallot,
        scopeBypassed: scopeDenied,
        replaced: priorOutcome && priorOutcome !== chosen ? priorOutcome : null,
        expiredAtResolution: at > ledger.deadline,
        hashBefore: ledger.hash || null
    };
    ledger.status = 'passed';
    ledger.winner = chosen;
    // The REAL ballots, unweighted: never a fabricated count.
    ledger.outcomes = _ballotCounts(ledger);
    // ONE projection, the same one tally() and verify() recompute.
    ledger.hash = _resolutionHash(ledger);
    _persist();

    // The module HAS an audit seam (_auditLog) that nothing ever called, so a
    // forced verdict left no row anywhere. It leaves one now.
    _auditLog('resolve', {
        topic,
        outcome: chosen,
        agentId,
        reason: ledger.resolution.reason,
        offBallot,
        scopeBypassed: scopeDenied,
        votesAtResolution,
        replaced: ledger.resolution.replaced,
        hash: ledger.hash
    });

    return {
        resolved: true,
        topic,
        outcome: chosen,
        hash: ledger.hash,
        forced: true,
        resolution: { ...ledger.resolution }
    };
}

// (resolve lane) The verdict the tally would report WITHOUT any forced
// resolution: the only outcome with the highest REAL ballot count, or null on a
// tie (a tie is not "who was resolved first").
function _decidedOutcome(ledger) {
    if (ledger.resolution && typeof ledger.resolution.outcome === 'string') return ledger.resolution.outcome;
    if (ledger.status !== 'passed') return null;
    const counts = _ballotCounts(ledger);
    let best = null;
    let bestCount = 0;
    let tie = false;
    for (const [outcome, count] of Object.entries(counts)) {
        if (count > bestCount) { best = outcome; bestCount = count; tie = false; }
        else if (count === bestCount) tie = true;
    }
    return tie ? null : best;
}

// VALIDATOR: Verify tally hasn't been tampered
// Simply check if hash exists and matches returned result
function verify(topic, opts = {}) {
    const ledger = _ledgers.get(topic);
    if (!ledger) return { valid: false, error: 'Vote not found', code: 'E_NOT_FOUND' };
    if (!ledger.hash) return { valid: false, error: 'No hash to verify', code: 'CONFLICT' };

    // (T1191-VANT-RC518) A ledger that STILL CARRIES legacy ballots refused
    // by the current window policy (or by allowLegacy:false) is not valid,
    // even when recomputing its tally would match the stored hash.
    const refusedLegacyBallots = [];
    for (const [agentId, voteObj] of Object.entries(ledger.votes || {})) {
        if (_ballotShapeRefused(voteObj, opts)) refusedLegacyBallots.push(agentId);
    }
    refusedLegacyBallots.sort();

    // Get latest tally result
    const currentResults = tally(topic, opts);
    const currentHash = currentResults.hash;
    const match = ledger.hash === currentHash;
    const legacyRefused = refusedLegacyBallots.length;

    return {
        valid: match && legacyRefused === 0,
        topic,
        storedHash: ledger.hash,
        currentHash,
        match,
        legacyRefused,
        refusedLegacyBallots,
        timestamp: Date.now()
    };
}

// CHECKSUM: Generate full ledger checksum
function checksum(topic) {
    const ledger = _ledgers.get(topic);
    if (!ledger) return { error: 'Vote not found', code: 'E_NOT_FOUND' };

    // Include all votes in checksum. Voter order is made deterministic by
    // rebuilding the map with sorted keys -- NOT by passing the voter ids as
    // a JSON.stringify replacer array: a replacer array whitelists keys at
    // EVERY depth, so topic/threshold/votes/deadline were all dropped and
    // every ledger serialized to "{}" (one constant checksum for all topics).
    const votes = {};
    for (const voter of Object.keys(ledger.votes).sort()) votes[voter] = ledger.votes[voter];
    const data = JSON.stringify({
        topic: ledger.topic,
        threshold: ledger.threshold,
        votes,
        deadline: ledger.deadline
    });

    return {
        topic,
        checksum: Encrypt.sha256(data),
        voteCount: Object.keys(ledger.votes).length,
        hash: ledger.hash,  // Include tally hash
        generated: Date.now()
    };
}

// EVENT: Triggers on vote events
const _triggers = new Map();

function on(event, callback) {
    if (!_triggers.has(event)) _triggers.set(event, []);
    _triggers.get(event).push(callback);
    return { event, registered: true };
}

function emit(event, data) {
    const callbacks = _triggers.get(event);
    if (!callbacks) return { emitted: false, callbacks: 0 };
    callbacks.forEach(cb => { try { cb(data); } catch(e) { console.warn('[consensus] Event callback error:', e.message); } });
    return { emitted: true, callbacks: callbacks.length };
}

function off(event) {
    _triggers.delete(event);
    return { removed: true };
}

// PEER VERIFY: Ask other nodes to verify
async function peerVerify(topic, peers = []) {
    const results = { topic, verifying: false, peers: [], consensus: null };

    if (peers.length === 0) {
        try {
            const registry = require('./node-registry');
            const alivePeers = registry.discover({ status: 'alive' });
            peers = alivePeers.slice(0, 5); // Max 5 peers
        } catch(e) {
            return { ...results, error: 'No peers available' };
        }
    }

    if (peers.length === 0) return { ...results, error: 'No peers' };

    const localVerify = verify(topic);
    results.verifying = true;
    results.peers = peers.map(p => ({ peer: p.name, status: 'waiting' }));

    // In real distributed: would network.fetch to peers
    // For now: compare local hash
    results.consensus = {
        localValid: localVerify.valid,
        peerCount: peers.length,
        verified: localVerify.valid
    };

    return results;
}

// Get stats
function getStats() {
    const now = Date.now();
    let open = 0, passed = 0, rejected = 0, expired = 0;

    for (const ledger of _ledgers.values()) {
        if (ledger.status === 'open' && now > ledger.deadline) open++;
        else if (ledger.status === 'open') open++;
        else if (ledger.status === 'passed') passed++;
        else if (ledger.status === 'rejected') rejected++;
        else if (ledger.status === 'expired') expired++;
    }

    return {
        total: _ledgers.size,
        open,
        passed,
        rejected,
        expired,
        auditFallback: { kept: _audit.length, dropped: _auditDropped }
    };
}

// ==================== (#335, wave D) RECONCILE REPORT — roots, not ballots ====================

// (wave D) Row hash for a ledger — the deterministic thing two peers compare.
// Hash CANON rides lib/hash.js (the grep gate: no direct sha256 impl outside it).
function _ledgerRowHash(row) {
    if (!row) return null;
    return require('./hash').sha256(JSON.stringify({
        topic: row.topic,
        status: row.status || null,
        hash: row.hash || null,
        votes: row.votes || {}
    }));
}

// (wave D) Read-only probe of the disk snapshot row for a topic, exactly the
// way the spine hydrates it. Never writes, never repairs.
function _diskLedgerRow(topic) {
    try {
        const { store, file } = stateStore.getStore(CONSENSUS_STATE_FILE);
        if (!store.has(file)) return { reachable: false };
        const data = JSON.parse(store.read(file));
        if (!data || !Array.isArray(data.ledgers)) return { reachable: true, row: null };
        return { reachable: true, row: data.ledgers.find((l) => l && l.topic === topic) || null };
    } catch (e) {
        return { reachable: false };
    }
}

/**
 * (#335, wave D) reconcile(topic) — a health report, not a repair.
 *
 * The cross-process merge unions votes and carries reap tombstones, but the
 * surface never answered "do our ledgers agree". This reports, per reachable
 * peer view (hot in-memory tier + the disk snapshot row each hydrate would
 * load), the topic's row hash, vote-row count, and reap state, plus the first
 * divergent row id on divergence. DELIBERATELY no voting, no automatic
 * repair: the caller (tenant) decides what reconciliation means. Tombstone
 * discipline is kept — a reaped topic is reported as reaped, never re-adopted.
 */
function reconcile(topic) {
    if (!topic || typeof topic !== 'string') {
        return { error: 'topic required', code: 'E_TOPIC' };
    }
    const reapedAt = _reapedTopics.has(topic) ? _reapedTopics.get(topic) : null;
    const hot = _ledgers.get(topic) || null;
    const diskView = _diskLedgerRow(topic);
    const disk = diskView.reachable ? (diskView.row || null) : null;

    const hotRow = {
        present: !!hot,
        rows: hot ? Object.keys(hot.votes || {}).length : 0,
        rootHash: hot ? _ledgerRowHash(hot) : null
    };
    const diskRowInfo = {
        reachable: diskView.reachable,
        present: !!disk,
        rows: disk ? Object.keys(disk.votes || {}).length : 0,
        rootHash: disk ? _ledgerRowHash(disk) : null
    };

    let agree = true;
    let firstDivergentRow = null;
    if (hotRow.present !== diskRowInfo.present) {
        agree = false;
        if (disk) {
            const diskKeys = Object.keys(disk.votes || {}).sort();
            if (diskKeys.length) firstDivergentRow = diskKeys[0];
        }
    } else if (hotRow.present) {
        const hotVotes = hot.votes || {};
        const diskVotes = disk.votes || {};
        if (hotRow.rootHash !== diskRowInfo.rootHash) {
            agree = false;
            const keys = Array.from(new Set([...Object.keys(hotVotes), ...Object.keys(diskVotes)])).sort();
            for (const k of keys) {
                const a = JSON.stringify(hotVotes[k] || null);
                const b = JSON.stringify(diskVotes[k] || null);
                if (a !== b) { firstDivergentRow = k; break; }
            }
        }
    }
    // A tombstoned topic with a live disk row is divergence BY DESIGN REPORT:
    // the tombstone wins (never re-adopted), the disk peer still holds it.
    if (reapedAt != null && diskRowInfo.present) agree = false;

    return {
        topic,
        mode: 'report',                     // explicit: this is evidence, an action belongs to the caller
        reapedAt,
        hot: hotRow,
        disk: diskRowInfo,
        agree,
        firstDivergentRow
    };
}

    // ==================== PARTITION / REJOIN (vant#533) ====================
// A node that missed rounds cannot answer "what did I miss" from a ledger
// merge alone: two nodes can both hold a plausible view of the same topic.
// The signed round-manifest chain (lib/round-manifest) is the anchor that
// makes the difference VISIBLE. reconcile() finds the common ancestor; this
// wrapper records the verdict in three places: the manifest store (the
// chain, or a dated quarantine record), the audit trail, and the in-memory
// vote gate below.
//
// Verdicts: 'insync' and 'caught-up' clear the gate. 'diverged',
// 'unverifiable' and 'unreadable' BLOCK voting for that topic with
// E_RESYNC_REQUIRED until an operator calls releaseResync() — a fork is
// never resolved by waiting. 'ahead' (the peer is behind US) blocks
// nothing: the peer must pull, we hold the newer history.

/**
 * Reconcile a peer's signed round-manifest chain for one topic.
 * @param {Array} manifests - the peer's manifests (any order)
 * @returns {{verdict: string, topic?: string, node?: string, adopted?: number, reason?: string}}
 */
function resync(manifests) {
    const rm = _getRoundManifest();
    if (!rm) return { error: 'Round manifests unavailable', code: 'E_RESYNC_UNAVAILABLE' };
    const result = rm.reconcile(manifests);
    const topic = result.topic || null;
    if (!topic) return result;

    if (result.verdict === 'diverged' || result.verdict === 'unverifiable' || result.verdict === 'unreadable') {
        const gate = {
            status: 'blocked',
            reason: result.reason || result.verdict,
            node: result.node || null,
            at: Date.now()
        };
        _resyncGates.set(topic, gate);
        _auditLog('resync_quarantine', { topic, node: gate.node, reason: gate.reason });
        _emit('consensus:resync', { topic, verdict: result.verdict, reason: gate.reason, at: gate.at });
    } else if (result.verdict === 'caught-up' || result.verdict === 'insync') {
        _resyncGates.delete(topic);
        _auditLog('resync', { topic, node: result.node || null, verdict: result.verdict, adopted: result.adopted || 0 });
        _emit('consensus:resync', { topic, verdict: result.verdict, at: Date.now() });
    }
    return result;
}

/** The current resync gate for a topic, or null when voting is open. */
function resyncStatus(topic) {
    const gate = _resyncGateFor(topic);
    return gate ? { ...gate } : null;
}

/**
 * Operator resolution: lift a quarantine for one peer and clear the topic's
 * gate. Deliberate and audited — there is no timer that does this.
 */
function releaseResync(topic, node) {
    const rm = _getRoundManifest();
    if (!rm) return { error: 'Round manifests unavailable', code: 'E_RESYNC_UNAVAILABLE' };
    const released = rm.release(topic, node);
    if (released !== true) {
        // The store did not confirm the release (unknown topic/node, or a typo).
        // Lifting the gate anyway was the bug: voting opened while the dated
        // quarantine row still stood. A release is only a release when the
        // durable record says so.
        return {
            error: 'No quarantine record to release for ' + String(topic) + ' / ' + String(node),
            code: 'E_RESYNC_RELEASE_UNKNOWN',
            released: false,
            topic: topic || null,
            node: node || null
        };
    }
    _resyncGates.delete(topic);
    _auditLog('resync_release', { topic, node: node || null, released });
    return { released: true, topic, node: node || null };
}

/** Canonical digest of the ledger view this node holds for a topic. */
function _topicDigest(topic) {
    const ledger = _ledgers.get(topic);
    if (!ledger) return null;
    const rm = _getRoundManifest();
    if (!rm) return null;
    return rm.digestOf({
        topic,
        status: ledger.status,
        ballot: Array.isArray(ledger.ballot) ? ledger.ballot.slice() : null,
        votes: ledger.votes || {}
    });
}

/**
 * Publish THIS node's view as the next dated round for a topic.
 * @param {string} topic
 * @param {string} node - this node's principal (signs the manifest)
 */
function recordRound(topic, node) {
    const rm = _getRoundManifest();
    if (!rm) return { error: 'Round manifests unavailable', code: 'E_RESYNC_UNAVAILABLE' };
    const digest = _topicDigest(topic);
    if (!digest) return { error: 'Vote not found', code: 'E_NOT_FOUND' };
    const out = rm.record(topic, { node, digest });
    if (out.error) return out;
    _auditLog('resync_round', { topic, node, round: out.manifest.round, digest: out.manifest.digest.slice(0, 16) });
    return out;
}

module.exports = {
    create,
    createSecured,
    vote,
    voteSecured,
    tally,
    get,
    list,
    // (T1197-VANT-GHH1B) Legacy ballot inventory + operator re-cast
    legacyBallots,
    recastLegacyBallot,
    recastLegacyBallots,
    // (pass 49) Cross-machine sync seams (agora-sync / crew.state)
    exportTopic,
    mergeTopic,
    reapSynced,
    // (vant#533) partition/rejoin reconciliation
    resync,
    resyncStatus,
    releaseResync,
    recordRound,
    // Test seam: empty the cache without touching the durable quarantine, so
    // a pin can prove the vote gate reads the store (a restart simulation).
    _resetResyncGates: () => _resyncGates.clear(),
    resolve,
    getStats,
    hasVoted,
    verify,
    checksum,
    peerVerify,
    // Test seam: the tally hash projection (pilot-mesh pins its portability).
    _hashTally,
    // EVENT triggers
    on,       // Register callback
    emit,      // Trigger event
    off,       // Unregister
    // (_-prefixed middleware/internals removed from exports — dead-export
    // sweep: zero external callers; functions retained for internal use)
    getLayerStatus: () => ({
        name: 'Consensus',
        type: 'voting',
        version: require('./version'),
        enabled: true,
        // (T1035) MEASURED, not asserted. These were literals (`crypto: true,
        // verified: true, middleware: {vaf:true,qos:true,sandbox:true}`), so the
        // row read "verified" over a ledger that records unverified ballots and
        // "qos enforced" whether or not the module could load. Same class as
        // round 312's qos_canProceed: a status field that is a constant.
        crypto: _cryptoAvailable(),
        qosEnforced: _qosAvailable(),
        // the three middleware are the CALLER's pipeline (lib/pipeline.js runs
        // vaf/qos/sandbox); consensus does not run them, and claiming it did was
        // the lie. A caller that wants that protection must pass through it.
        middleware: 'caller-pipeline',
        design: { dedupe: 'per-agent', signatures: 'required' },
        ..._ballotVerification()
    }),
    isOperationAllowed: () => ({ allowed: true }),
    getStatus: () => ({
        enabled: true,
        ledgers: _ledgers.size,
        operations: ['create', 'vote', 'resolve', 'tally', 'resync'],
        crypto: _cryptoAvailable(),
        qosEnforced: _qosAvailable(),
        events: true,
        design: { dedupe: 'per-agent', signatures: 'required' },
        ..._ballotVerification()
    }),

    // Multibrain
    getBrainConsensusConfig,
    setBrainConsensusConfig,

    // Multibrain Stack
    getStackConsensusConfigs,
    gatherState,
    restoreState,

    // (#335, wave D) reconcile report — roots, not ballots (no voting, no repair)
    reconcile,

    // (pass 38) Persistence seams (tests/ops): reset hydration state and
    // drop the persisted state file for the CURRENT brain (sandbox-gated
    // via stateStore.clear). Mirrors the trust/registry/market seams.
    _resetHydration: () => { _consensusHydrated = false; },
    // (pass 99) Test/ops seam: force a persist without a state mutation so a
    // holder process can prove it converges to a peer's reap.
    _persistNow: () => _persist(),
    _stateFile: CONSENSUS_STATE_FILE,
    // (pass 174) Tree-tier seams (mirror of trust/registry): root hash of the
    // live mirror (null before first touch); clearState drops it.
    _treeRoot: () => (_tree ? _tree.rootHash() : null),
    _stateTree,
    clearState: () => {
        // (round 14b) memory follows the disk verdict (see trust.clearState)
        const v = stateStore.clearVerdict(CONSENSUS_STATE_FILE);
        if (!v.ok) return false;
        _ledgers.clear();
        _seenTopics.clear(); // (pass 98) drop tombstones with the state
        _reapedTopics.clear(); // (pass 99)
        _reapRecovered.clear();
        _votes.clear();
        _topicLocks.clear();
        _tree = null;
        _consensusHydrated = true;
        return true;
    },
};

// ==================== MULTIBRAIN SUPPORT ====================

const _brainConsensusConfigs = {};

function getBrainConsensusConfig() {
    const brain = require('./brain');
    const brainName = brain.getCurrentBrain();
    return _brainConsensusConfigs[brainName] || { voting: true };
}

function setBrainConsensusConfig(config) {
    const brain = require('./brain');
    const brainName = brain.getCurrentBrain();
    _brainConsensusConfigs[brainName] = config;
    return true;
}

// ==================== MULTIBRAIN STACK SUPPORT ====================

function getStackConsensusConfigs() {
    const brain = require('./brain');
    const stack = brain.getStack();
    const results = { source: 'stack', brains: stack, byBrain: {} };

    // (round-26) getBrainConsensusConfig() keys its answer on
    // brain.getCurrentBrain(), so the old push/collect/pop loop (push is a
    // no-op for a stacked brain, removeBrain() with no argument is one too)
    // reported the CURRENT brain's config under every name. withActiveBrain
    // makes getCurrentBrain() answer for the brain being walked and restores
    // the process context afterwards; an absent brain is refused by name.
    for (const brainName of stack) {
        try {
            results.byBrain[brainName] = brain.withActiveBrain(brainName, () => getBrainConsensusConfig());
        } catch (e) {
            results.byBrain[brainName] = { error: e.message };
        }
    }
    return results;
}

// ==================== HORCRUX GATHER/RESTORE ====================

function gatherState() {
    return {
        ledgers: Array.from(_ledgers.entries()),
        reaped: _serializeReaped(), // (pass 99) carry reap tombstones through the horcrux
        count: _ledgers.size,
        configs: { ..._brainConsensusConfigs },
        gatheredAt: Date.now()
    };
}

async function restoreState(data) {
    // (round 51) An absent or unusable payload cleared every ledger, lock and
    // reaped-topic set, then answered `restored:true` - a wipe reported as a
    // restore. Validate before clearing, install only what the payload carries,
    // and report what landed.
    if (!data || typeof data !== 'object') {
        return { restored: false, installed: 0, reason: 'no_data', invalid: false };
    }
    const configsUsable = data.configs && typeof data.configs === 'object' && !Array.isArray(data.configs);
    if (!Array.isArray(data.ledgers) && !Array.isArray(data.reaped) && !configsUsable) {
        return { restored: false, installed: 0, reason: 'invalid_payload', invalid: true };
    }
    _ledgers.clear();
    _seenTopics.clear(); // (pass 98) replaced wholesale — re-mark below
    _reapedTopics.clear(); // (pass 99) replaced wholesale — re-adopted below
    _reapRecovered.clear();
    _topicLocks.clear();
    let installed = 0;
    const refused = [];
    if (Array.isArray(data.ledgers)) {
        for (const entry of data.ledgers) {
            if (!Array.isArray(entry) || entry.length !== 2) { refused.push('ledgers'); continue; }
            const [topic, ledger] = entry;
            _ledgers.set(topic, ledger);
            _seenTopics.add(topic);
            installed++;
        }
    }
    if (Array.isArray(data.reaped)) {
        _adoptReaped(data.reaped); // (pass 99)
        installed += data.reaped.length;
    }
    if (configsUsable) {
        for (const [brainName, config] of Object.entries(data.configs)) {
            if (brainName === '__proto__' || brainName === 'constructor' || brainName === 'prototype' || brainName === 'hasOwnProperty') {
                refused.push(brainName);
                continue;
            }
            _brainConsensusConfigs[brainName] = config;
            installed++;
        }
    }
    return {
        restored: installed > 0,
        installed,
        ledgers: _ledgers.size,
        configs: Object.keys(_brainConsensusConfigs).length,
        cleared: true,
        reason: installed > 0 ? undefined : 'empty_snapshot',
        refused: refused.length ? refused : undefined
    };
}
