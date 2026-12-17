'use strict';

/**
 * Round Manifests — a signed receipt of what ONE node had seen, per topic,
 * at one round. (vant#533)
 *
 * WHY THIS EXISTS
 * ---------------
 * `lib/consensus.js` locks per topic and signs ballots; `lib/agora-sync.js`
 * pulls ledgers over the crew-bus. Neither answers "what did this node miss
 * while it was down". A node that missed rounds could hold a different view
 * of the same topic and nothing compared the two views: the pull path merged
 * whichever snapshot it fetched last, which is a fork presented as history.
 *
 * A round manifest is the smallest thing that makes divergence visible. Each
 * round a node records `{topic, round, prev, digest, ts, node}` and signs it
 * with its OWN per-node key through lib/record-alg, so every row carries the
 * algorithm id (`alg`) and the key id (`kid`) INSIDE the signature. A
 * verifier therefore knows how to check the row, and a stripped or
 * downgraded stamp is a failed signature, not a legacy row. `prev` is the previous
 * round's digest, so the manifests form a hash chain per topic per node.
 * Rejoining nodes exchange their chains. `reconcile()` finds the common
 * ancestor:
 *
 *   - same round, same digest          -> in sync
 *   - peer ahead, chain links to ours  -> caught up (adopt the peer's rounds)
 *   - diverged at a shared round, a
 *     broken chain, or a signature we
 *     cannot verify                     -> QUARANTINE the peer, keep both
 *                                          branches as evidence, adopt
 *                                          nothing
 *
 * The rule the module enforces: a node we cannot reconcile is never merged
 * silently. Quarantine is a dated, persisted record with a typed reason.
 * Release is an explicit operator act (`release()`), not a timeout.
 *
 * Everything here is SYNCHRONOUS and rides the state spine
 * (`state/round-manifests.json`, mode 0600) like lib/agent-keys.
 */

const hash = require('./hash');
const stateStore = require('./state-store');
const recordAlg = require('./record-alg');

const STATE_FILE = 'state/round-manifests.json';
const KIND = 'vant-round-manifest';
const TOPIC_RE = /^[a-zA-Z0-9_-]{1,100}$/;
const NODE_RE = /^[a-zA-Z0-9_.-]{1,64}$/;
const MAX_ROUNDS_PER_TOPIC = 512;
const MAX_QUARANTINES_PER_TOPIC = 64;

let _hydrated = false;
// 'absent' | 'loaded' | 'unreadable'. An unreadable manifest store is not a
// fresh one: reconcile() refuses to call two chains equal when it cannot
// read its own head, because "I have no head" and "I cannot see my head"
// must not both mean "adopt whatever the peer sent".
let _hydrateStatus = 'absent';
const _rounds = new Map();      // topic -> [manifest] ascending round
const _quarantines = new Map(); // topic -> Map(node -> record)

function _validTopic(topic) {
    return typeof topic === 'string' && TOPIC_RE.test(topic);
}

function _validNode(node) {
    return typeof node === 'string' && NODE_RE.test(node);
}

function _validDigest(digest) {
    return typeof digest === 'string' && /^[0-9a-f]{64}$/.test(digest);
}

function _apply(data) {
    if (!data || typeof data !== 'object') return;
    if (data.rounds && typeof data.rounds === 'object') {
        for (const [topic, rows] of Object.entries(data.rounds)) {
            if (!_validTopic(topic) || !Array.isArray(rows)) continue;
            const clean = rows.filter((m) => m && m.kind === KIND && _validTopic(m.topic) && _validNode(m.node));
            if (clean.length > 0) _rounds.set(topic, clean.slice(-MAX_ROUNDS_PER_TOPIC));
        }
    }
    if (data.quarantines && typeof data.quarantines === 'object') {
        for (const [topic, byNode] of Object.entries(data.quarantines)) {
            if (!_validTopic(topic) || !byNode || typeof byNode !== 'object') continue;
            const clean = new Map();
            for (const [node, rec] of Object.entries(byNode)) {
                if (!_validNode(node) || !rec || typeof rec.reason !== 'string') continue;
                clean.set(node, rec);
            }
            if (clean.size > 0) _quarantines.set(topic, clean);
        }
    }
}

function _hydrate() {
    if (_hydrated) return;
    _hydrated = true;
    let raw;
    try {
        const { store, file } = stateStore.getStore(STATE_FILE);
        if (!store.has(file)) { _hydrateStatus = 'absent'; return; }
        raw = store.read(file);
    } catch (e) {
        _hydrateStatus = 'unreadable';
        return;
    }
    if (!raw) { _hydrateStatus = 'absent'; return; }
    let data;
    try { data = JSON.parse(raw); } catch (e) { _hydrateStatus = 'unreadable'; return; }
    if (!data || data.kind !== 'vant-protocol-state') { _hydrateStatus = 'unreadable'; return; }
    _apply(data);
    _hydrateStatus = 'loaded';
}

function _persist() {
    try {
        const { store, file } = stateStore.getStore(STATE_FILE);
        const rounds = {};
        for (const [topic, rows] of _rounds.entries()) rounds[topic] = rows;
        const quarantines = {};
        for (const [topic, byNode] of _quarantines.entries()) quarantines[topic] = Object.fromEntries(byNode);
        store.write(file, JSON.stringify({
            kind: 'vant-protocol-state',
            module: 'round-manifest',
            rounds,
            quarantines,
            savedAt: Date.now()
        }, null, 2), { mode: 0o600 });
        return true;
    } catch (e) {
        return false;
    }
}

/**
 * Re-read the durable store into memory. `_hydrate()` runs once per process,
 * which is right for a reader and wrong for a writer: a process that mints a
 * round must derive `round`/`prev` from the head on DISK at that moment, or
 * two writers both see their own stale head and mint the same round with
 * different digests (a fork that never happened on the wire).
 *
 * Quarantine rows that exist only in memory (a persist that failed) are
 * carried over: dropping one would re-open voting on a peer this process
 * knows is quarantined, and forgetting a quarantine is the one loss this
 * module exists to prevent.
 */
function _reloadFromDisk() {
    const carried = [];
    for (const [topic, byNode] of _quarantines.entries()) {
        for (const [node, rec] of byNode.entries()) carried.push([topic, node, rec]);
    }
    _rounds.clear();
    _quarantines.clear();
    _hydrated = false;
    _hydrateStatus = 'absent';
    _hydrate();
    for (const [topic, node, rec] of carried) {
        let byNode = _quarantines.get(topic);
        if (!byNode) { byNode = new Map(); _quarantines.set(topic, byNode); }
        if (!byNode.has(node)) byNode.set(node, rec);
    }
}

/** 'absent' | 'loaded' | 'unreadable' — what the durable store answered. */
function storeStatus() {
    _hydrate();
    return _hydrateStatus;
}

/** Canonical sha256 (64-hex) of any value — the digest a manifest commits to. */
function digestOf(value) {
    return hash.hash(value);
}

/** The exact object a manifest signature commits to. */
function _payloadOf(m) {
    return {
        kind: KIND,
        topic: m.topic,
        round: m.round,
        prev: m.prev,
        digest: m.digest,
        ts: m.ts,
        node: m.node
    };
}

/**
 * Build and sign ONE manifest row. `prev` is the digest of the previous
 * round (null for round 1). Exported because a reconciler must be able to
 * mint a chain for a peer in tests and for repair/backfill tooling.
 *
 * Returns { manifest } or { error, code }.
 */
function mint(topic, opts = {}) {
    _hydrate();
    if (!_validTopic(topic)) return { error: 'Invalid topic', code: 'E_MANIFEST_TOPIC' };
    const node = opts.node;
    if (!_validNode(node)) return { error: 'Invalid node id', code: 'E_MANIFEST_NODE' };
    const round = opts.round;
    if (!Number.isInteger(round) || round < 1 || round > 1e9) {
        return { error: 'Invalid round', code: 'E_MANIFEST_ROUND' };
    }
    const digest = opts.digest;
    if (!_validDigest(digest)) return { error: 'Invalid digest', code: 'E_MANIFEST_DIGEST' };
    const prev = opts.prev === undefined ? null : opts.prev;
    if (prev !== null && !_validDigest(prev)) {
        return { error: 'Invalid prev digest', code: 'E_MANIFEST_PREV' };
    }
    const ts = Number.isFinite(opts.ts) ? opts.ts : Date.now();
    const body = { kind: KIND, topic, round, prev, digest, ts, node };
    let sealed = null;
    try {
        // Our OWN key signs; a peer's chain is verified against the ENROLLED
        // key, never re-signed here. record-alg binds `alg` and `kid` into the
        // signed body, so a row says how to check it and neither stamp can be
        // edited or stripped without failing verification.
        sealed = recordAlg.seal(node, _payloadOf(body));
    } catch (e) {
        sealed = null;
    }
    if (!sealed || typeof sealed.sig !== 'string' || !sealed.sig) {
        return { error: 'Cannot sign manifest', code: 'E_MANIFEST_SIGN' };
    }
    return { manifest: { ...body, alg: sealed.alg, kid: sealed.kid, signature: sealed.sig } };
}

/**
 * Record THIS node's next round for a topic. The digest is the caller's
 * statement of what it had seen (consensus passes the canonical digest of
 * the ledger it holds); the round and prev link are derived here so a
 * caller cannot skip or rewrite history by mistake.
 */
function record(topic, opts = {}) {
    _hydrate();
    if (_hydrateStatus === 'unreadable') {
        // A damaged store is not an empty one. Appending over it would make
        // the damage look like our next round (the audit ledger's round-47 law).
        return { error: 'Round-manifest store is unreadable; refusing to append over it', code: 'E_MANIFEST_UNREADABLE' };
    }
    // The read-modify-write must be one critical section: without it two
    // processes both compute `head.round + 1` from their own stale copy and
    // mint the SAME round with different digests, which every reader later
    // calls a fork. The head is re-read INSIDE the lock for the same reason.
    const lock = require('./lock');
    const out = lock.withLockSync(stateStore.lockPathFor(STATE_FILE), () => {
        _reloadFromDisk();
        if (_hydrateStatus === 'unreadable') {
            return { error: 'Round-manifest store became unreadable under the lock', code: 'E_MANIFEST_UNREADABLE' };
        }
        const head = headFor(topic);
        const round = head ? head.round + 1 : 1;
        const prev = head ? head.digest : null;
        const minted = mint(topic, { node: opts.node, round, prev, digest: opts.digest, ts: opts.ts });
        if (minted.error) return minted;
        const rows = _rounds.get(topic) || [];
        rows.push(minted.manifest);
        _rounds.set(topic, rows.slice(-MAX_ROUNDS_PER_TOPIC));
        if (!_persist()) {
            // A round that did not reach disk is not published. Rolling the
            // in-memory row back keeps this process honest about it too.
            rows.pop();
            return { error: 'Cannot persist the round manifest', code: 'E_MANIFEST_PERSIST' };
        }
        return { manifest: minted.manifest };
    }, { waitMs: 2000, staleMs: 5000 });
    if (out && out.aborted === true) {
        return { error: 'Round-manifest store is locked by another writer', code: 'E_MANIFEST_BUSY' };
    }
    return out;
}

/** Latest manifest this node holds for a topic, or null. */
function headFor(topic) {
    _hydrate();
    const rows = _rounds.get(topic);
    return rows && rows.length > 0 ? rows[rows.length - 1] : null;
}

/** Every manifest we hold for a topic (ascending round), or []. */
function chainFor(topic) {
    _hydrate();
    const rows = _rounds.get(topic) || [];
    return rows.slice();
}

/** 'valid' | 'invalid' | 'unenrolled' | 'malformed'. Fail-closed at callers. */
function verify(m) {
    if (!m || typeof m !== 'object') return 'malformed';
    if (m.kind !== KIND || !_validTopic(m.topic) || !_validNode(m.node)) return 'malformed';
    if (!Number.isInteger(m.round) || m.round < 1) return 'malformed';
    if (!_validDigest(m.digest) || (m.prev !== null && !_validDigest(m.prev))) return 'malformed';
    if (typeof m.signature !== 'string' || !m.signature) return 'invalid';
    let agentKeys;
    try { agentKeys = require('./agent-keys'); } catch (e) { return 'unenrolled'; }
    const key = agentKeys.enrolledKey(m.node);
    if (!key) return 'unenrolled';
    try {
        // Dispatch on the row's own `alg`; an unknown id, an unavailable one or
        // a mismatched kid is a refusal. A row written before the stamp existed
        // (no `alg`) is accepted only inside the documented legacy window.
        const verdict = recordAlg.verifySealed({
            record: { alg: m.alg, kid: m.kid, sig: m.signature },
            body: _payloadOf(m),
            pem: key
        });
        return verdict.ok === true ? 'valid' : 'invalid';
    } catch (e) {
        return 'invalid';
    }
}

/** Is `node` quarantined for `topic`? Returns the record, or null. */
function quarantined(topic, node) {
    _hydrate();
    const byNode = _quarantines.get(topic);
    if (!byNode || !node) return null;
    return byNode.get(node) || null;
}

function quarantine(topic, node, reason, detail) {
    _hydrate();
    if (!_validTopic(topic) || !_validNode(node) || typeof reason !== 'string' || !reason) return null;
    let byNode = _quarantines.get(topic);
    if (!byNode) { byNode = new Map(); _quarantines.set(topic, byNode); }
    const existing = byNode.get(node);
    if (existing) return existing; // first cause is the evidence; a later cry does not rewrite it
    const rec = { reason, detail: detail || null, at: Date.now() };
    byNode.set(node, rec);
    while (byNode.size > MAX_QUARANTINES_PER_TOPIC) byNode.delete(byNode.keys().next().value);
    // `persisted` names the durable truth: a quarantine that did not reach
    // disk still blocks THIS process (it is in memory), but a restart will
    // not know it. The caller can act on the difference.
    const persisted = _persist();
    rec.persisted = persisted;
    return rec;
}

/** The FIRST quarantine record this topic holds (any peer), or null. */
function quarantineFor(topic) {
    _hydrate();
    const byNode = _quarantines.get(topic);
    if (!byNode || byNode.size === 0) return null;
    const [node, rec] = byNode.entries().next().value;
    return { node, ...rec };
}

/** Operator release: the quarantined node may be reconciled again. */
function release(topic, node) {
    _hydrate();
    const byNode = _quarantines.get(topic);
    if (!byNode || !byNode.has(node)) return false;
    byNode.delete(node);
    if (byNode.size === 0) _quarantines.delete(topic);
    _persist();
    return true;
}

/** All quarantine records we hold, as [{topic, node, reason, detail, at}]. */
function quarantines() {
    _hydrate();
    const out = [];
    for (const [topic, byNode] of _quarantines.entries()) {
        for (const [node, rec] of byNode.entries()) out.push({ topic, node, ...rec });
    }
    return out;
}

/**
 * Compare a peer's chain with ours and act on the verdict.
 *
 * `remote` is the peer's manifests for ONE topic (any order; typically the
 * full chain it holds). Every row must verify against the peer's ENROLLED
 * key, and consecutive rounds must link by digest. The function either
 * adopts the peer's rounds after the common ancestor (caught up) or
 * quarantines the peer — it never adopts a row whose chain does not reach
 * our head.
 *
 * Returns { verdict, topic, node, adopted, reason, detail } where verdict is
 * one of: 'empty' | 'insync' | 'caught-up' | 'ahead' | 'diverged' |
 * 'unverifiable' | 'unreadable'.
 */
function reconcile(remote) {
    _hydrate();
    if (_hydrateStatus === 'unreadable') {
        return { verdict: 'unreadable', reason: 'manifest-store-unreadable' };
    }
    if (!Array.isArray(remote) || remote.length === 0) return { verdict: 'empty' };

    const first = remote[0];
    const topic = first && first.topic;
    const node = first && first.node;
    if (!_validTopic(topic) || !_validNode(node)) {
        return { verdict: 'diverged', reason: 'malformed-manifest' };
    }

    // Every row must verify, and must be the same node's rows for this topic.
    for (const m of remote) {
        if (!m || m.topic !== topic || m.node !== node) {
            quarantine(topic, node, 'mixed-batch', 'peer sent manifests for more than one topic or node');
            return { verdict: 'diverged', topic, node, reason: 'mixed-batch' };
        }
        const v = verify(m);
        if (v !== 'valid') {
            const reason = v === 'unenrolled' ? 'unverifiable-manifest' : 'bad-manifest-signature';
            quarantine(topic, node, reason, 'manifest ' + String(m.round) + ' verdict: ' + v);
            return { verdict: 'unverifiable', topic, node, reason, detail: v };
        }
    }

    const chain = remote.slice().sort((a, b) => a.round - b.round);
    for (let i = 1; i < chain.length; i++) {
        if (chain[i].round !== chain[i - 1].round + 1 || chain[i].prev !== chain[i - 1].digest) {
            quarantine(topic, node, 'broken-manifest-chain', 'round ' + chain[i].round + ' does not link to ' + chain[i - 1].round);
            return { verdict: 'diverged', topic, node, reason: 'broken-manifest-chain' };
        }
    }

    const local = headFor(topic);
    if (!local) {
        _adopt(topic, chain);
        return { verdict: 'caught-up', topic, node, adopted: chain.length };
    }

    const overlap = chain.find((m) => m.round === local.round);
    if (!overlap) {
        // No shared round. The chain is still usable if it starts exactly
        // one round after ours and names our head as its predecessor —
        // that is an ancestor link, not a fork.
        if (chain[0].round === local.round + 1 && chain[0].prev === local.digest) {
            _adopt(topic, chain);
            return { verdict: 'caught-up', topic, node, adopted: chain.length };
        }
        if (chain[chain.length - 1].round < local.round) {
            // The peer is BEHIND us. Its views are not evidence of a fork;
            // it must catch up (the caller tells it to pull).
            return { verdict: 'ahead', topic, node, reason: 'peer-behind' };
        }
        quarantine(topic, node, 'no-common-ancestor', 'peer rounds ' + chain[0].round + '..' + chain[chain.length - 1].round + ', local round ' + local.round);
        return { verdict: 'diverged', topic, node, reason: 'no-common-ancestor' };
    }
    if (overlap.digest !== local.digest) {
        const reason = 'fork@round-' + local.round;
        quarantine(topic, node, reason, 'both nodes advanced round ' + local.round + ' with different digests');
        return { verdict: 'diverged', topic, node, reason };
    }

    const aheadRows = chain.filter((m) => m.round > local.round);
    if (aheadRows.length === 0) return { verdict: 'insync', topic, node, adopted: 0 };
    _adopt(topic, aheadRows);
    return { verdict: 'caught-up', topic, node, adopted: aheadRows.length };
}

// Adopt peer rounds AFTER the common ancestor. Pre-existing local rows are
// never rewritten: the chain we append must extend our head exactly.
function _adopt(topic, rows) {
    const existing = _rounds.get(topic) || [];
    const head = existing.length > 0 ? existing[existing.length - 1] : null;
    const merged = existing.slice();
    for (const m of rows) {
        const prevRound = merged.length > 0 ? merged[merged.length - 1] : null;
        const expectedRound = prevRound ? prevRound.round + 1 : 1;
        const expectedPrev = prevRound ? prevRound.digest : null;
        if (m.round !== expectedRound || m.prev !== expectedPrev) break; // never splice a gap
        merged.push(m);
    }
    _rounds.set(topic, merged.slice(-MAX_ROUNDS_PER_TOPIC));
    _persist();
    void head;
}

/** Test seam: forget all in-memory state (the file is left alone). */
function _reset() {
    _hydrated = true;
    _hydrateStatus = 'absent';
    _rounds.clear();
    _quarantines.clear();
}

module.exports = {
    STATE_FILE,
    KIND,
    digestOf,
    mint,
    record,
    headFor,
    chainFor,
    verify,
    reconcile,
    quarantine,
    quarantined,
    quarantineFor,
    quarantines,
    release,
    storeStatus,
    _reset,
    // Test seam: drop the in-memory copy so the next read comes from disk,
    // the way a fresh process would see it (a restart, minus a new pid).
    _reload: _reloadFromDisk
};
