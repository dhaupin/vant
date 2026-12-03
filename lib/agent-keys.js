'use strict';

/**
 * Agent Keys — per-agent Ed25519 vote-signing identity (pass 388).
 *
 * WHY THIS EXISTS
 * ---------------
 * consensus.vote() always "signed" ballots, but the signing was decorative:
 * `_signVote` fell through to `createHmac('sha256', agentSecret || 'default')`
 * because no caller ever threaded a secret, and `_verifyVote` was never
 * called from anywhere. Every ballot in a ledger was therefore HMAC'd with
 * the literal constant 'default' — reproducible by anyone — and nothing ever
 * checked it. The ledger had no cryptographic proof of WHO cast a ballot or
 * that a ballot was not edited after the fact.
 *
 * This module gives each principal a real Ed25519 keypair:
 *   - the PRIVATE key stays local, on disk at mode 0600, and never leaves;
 *   - the PUBLIC key is published (node-registry metadata / genesis intro)
 *     so peers can verify that principal's ballots.
 *
 * A ballot is signed over the CANONICAL encoding of {topic, agentId, outcome,
 * ts, nonce} (lib/state/canonical, the #146 deterministic encoder), so the
 * signature is stable across processes and key order. Verification is
 * fail-closed: once a principal's public key is ENROLLED (vetted via genesis
 * or a ring intro), a ballot for that principal must carry a valid signature
 * or it is dropped. Ballots from un-enrolled principals are still accepted
 * during the migration window but are COUNTED as unverified on the ledger —
 * observable, never silent.
 *
 * Everything here is SYNCHRONOUS: consensus.vote() is synchronous, so the
 * async lib/secret.js store cannot sit in the signing path. Keys live in the
 * same state spine as node-registry (models/private/<brain>/state/), with the
 * private-key file pinned 0600 like config.json.
 */

const crypto = require('crypto');
const stateStore = require('./state-store');
const errors = require('./error');

const STATE_FILE = 'state/agent-keys.json';
const PRINCIPAL_RE = /^[a-zA-Z0-9_-]{1,64}$/;
// Names that would collide with object-prototype or serialization keys; a
// principal carrying one would corrupt the key maps on lookup. Refused.
const _RESERVED = new Set(['__proto__', 'constructor', 'prototype', 'hasOwnProperty', 'toString']);
const _PRIVATE_KEY_HEADER = '-----BEGIN PRIVATE KEY-----';

let _hydrated = false;
// 'absent' (no state file — a fresh brain, minting is legitimate) |
// 'loaded' | 'unreadable' (a file exists but cannot be trusted — minting
// here would silently replace a real identity with a stranger's).
let _hydrateStatus = 'absent';
// principal -> { publicKey, privateKey, created }   (LOCAL, private key here)
const _keys = new Map();
// principal -> publicKey PEM                        (PEERS, public only)
const _enrolled = new Map();
// principal -> [ { kind, principal, old, new, ts, signature } ]
// A rotation record is signed by the key it REPLACES, so a peer holding the
// old pin can follow the chain forward and nobody else can extend it.
const _rotations = new Map();

function _validPrincipal(p) {
    return typeof p === 'string' && PRINCIPAL_RE.test(p) && !_RESERVED.has(p);
}

function _apply(data) {
    if (!data || typeof data !== 'object') return;
    if (data.keys && typeof data.keys === 'object') {
        for (const [p, k] of Object.entries(data.keys)) {
            if (!_validPrincipal(p) || !k || typeof k.publicKey !== 'string') continue;
            if (typeof k.privateKey !== 'string' || !k.privateKey.includes(_PRIVATE_KEY_HEADER)) continue;
            _keys.set(p, { publicKey: k.publicKey, privateKey: k.privateKey, created: Number(k.created) || Date.now() });
        }
    }
    if (data.enrolled && typeof data.enrolled === 'object') {
        for (const [p, pem] of Object.entries(data.enrolled)) {
            if (!_validPrincipal(p) || typeof pem !== 'string') continue;
            _enrolled.set(p, pem);
        }
    }
    if (data.rotations && typeof data.rotations === 'object') {
        for (const [p, chain] of Object.entries(data.rotations)) {
            if (!_validPrincipal(p) || !Array.isArray(chain)) continue;
            _rotations.set(p, chain.filter((r) => r && r.kind === 'vant-key-rotation'));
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
        // The store itself refused (permissions, IO). We cannot tell a fresh
        // brain from a broken one, so we do not guess: refuse to mint.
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
        const keys = {};
        for (const [p, k] of _keys.entries()) keys[p] = { publicKey: k.publicKey, privateKey: k.privateKey, created: k.created };
        const enrolled = {};
        for (const [p, pem] of _enrolled.entries()) enrolled[p] = pem;
        const rotations = {};
        for (const [p, chain] of _rotations.entries()) rotations[p] = chain;
        store.write(file, JSON.stringify({
            kind: 'vant-protocol-state',
            module: 'agent-keys',
            keys,
            enrolled,
            rotations,
            savedAt: Date.now()
        }, null, 2), { mode: 0o600 });
        return true;
    } catch (e) {
        return false;
    }
}

/** PEM public key -> KeyObject (null on malformed input). */
function _publicKeyObject(pem) {
    if (typeof pem !== 'string' || !pem.includes('PUBLIC KEY')) return null;
    try { return crypto.createPublicKey(pem); } catch (e) { return null; }
}

/** Canonical bytes for a vote payload — deterministic across processes. */
function _canonicalBytes(data) {
    return require('./state/canonical').encode(data);
}

/**
 * Ensure a local keypair exists for `principal`, generating + persisting one
 * on first use. Returns { publicKey, privateKey } or null on a bad principal.
 */
function ensure(principal) {
    _hydrate();
    if (_hydrateStatus === 'unreadable' && process.env.VANT_ALLOW_KEY_REINIT !== '1') {
        throw new errors.VantError(
            'agent-keys: ' + STATE_FILE + ' exists but cannot be read as vant protocol state. ' +
            'Refusing to mint a new identity over it (a wrong VANT_BRAIN, a permission problem, ' +
            'or corruption all look like this). Inspect the file; set VANT_ALLOW_KEY_REINIT=1 ' +
            'to re-initialise deliberately.',
            { code: 'E_KEYS_STATE_UNREADABLE', retryable: false }
        );
    }
    if (!_validPrincipal(principal)) return null;
    const existing = _keys.get(principal);
    if (existing) return { publicKey: existing.publicKey, privateKey: existing.privateKey };
    try {
        const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
        const entry = {
            publicKey: publicKey.export({ type: 'spki', format: 'pem' }).toString(),
            privateKey: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
            created: Date.now()
        };
        _keys.set(principal, entry);
        _persist();
        return { publicKey: entry.publicKey, privateKey: entry.privateKey };
    } catch (e) {
        return null;
    }
}

/** Local keypair for a principal (never generates). */
function getKeyPair(principal) {
    _hydrate();
    if (!_validPrincipal(principal)) return null;
    const k = _keys.get(principal);
    return k ? { publicKey: k.publicKey, privateKey: k.privateKey } : null;
}

/**
 * Sign `data` (canonical-encoded) with the local private key for `principal`.
 * Generates the keypair if absent. Returns a base64 signature, or null.
 */
function sign(principal, data) {
    const kp = ensure(principal);
    if (!kp) return null;
    try {
        const keyObject = crypto.createPrivateKey(kp.privateKey);
        return crypto.sign(null, _canonicalBytes(data), keyObject).toString('base64');
    } catch (e) {
        return null;
    }
}

/** Verify a base64 signature over `data` against a PEM public key. */
function verify(publicKeyPem, data, signature) {
    const keyObject = _publicKeyObject(publicKeyPem);
    if (!keyObject || typeof signature !== 'string' || !signature) return false;
    try {
        return crypto.verify(null, _canonicalBytes(data), keyObject, Buffer.from(signature, 'base64'));
    } catch (e) {
        return false;
    }
}

/**
 * Rotate a LOCAL principal's keypair. The record is signed by the key it
 * replaces and appended to that principal's chain, so a peer that pinned the
 * old key can follow it forward. Returns the record (public halves only) or
 * null when the principal has no local key.
 */
function rotate(principal) {
    _hydrate();
    if (!_validPrincipal(principal)) return null;
    const cur = _keys.get(principal);
    if (!cur) return null;
    let next;
    try { next = crypto.generateKeyPairSync('ed25519'); } catch (e) { return null; }
    const nextPub = next.publicKey.export({ type: 'spki', format: 'pem' }).toString();
    const nextPriv = next.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
    const rec = { kind: 'vant-key-rotation', principal, old: cur.publicKey, new: nextPub, ts: Date.now() };
    let signature;
    try {
        signature = crypto.sign(null, _canonicalBytes(rec), crypto.createPrivateKey(cur.privateKey)).toString('base64');
    } catch (e) {
        return null;
    }
    rec.signature = signature;
    _keys.set(principal, { publicKey: nextPub, privateKey: nextPriv, created: Date.now() });
    const chain = _rotations.get(principal) || [];
    chain.push(rec);
    _rotations.set(principal, chain);
    _persist();
    return { ...rec };
}

/** The rotation chain for a principal (public records only). */
function chainFor(principal) {
    _hydrate();
    if (!_validPrincipal(principal)) return [];
    return (_rotations.get(principal) || []).map((r) => ({ ...r }));
}

/**
 * Walk `chain` from `fromKey` to `targetKey`. Every link must be signed by
 * the key it replaces — only the holder of that private key can extend the
 * chain, so a third party cannot re-key a pinned principal.
 */
function _walkChain(fromKey, targetKey, chain) {
    if (!Array.isArray(chain) || chain.length === 0) return null;
    let cursor = fromKey;
    const seen = new Set();
    for (const rec of chain) {
        if (!rec || rec.kind !== 'vant-key-rotation' || typeof rec.signature !== 'string') continue;
        if (rec.old !== cursor || seen.has(rec.new)) continue;
        const unsigned = { kind: rec.kind, principal: rec.principal, old: rec.old, new: rec.new, ts: rec.ts };
        if (!verify(rec.old, unsigned, rec.signature)) continue;
        seen.add(rec.new);
        cursor = rec.new;
        if (cursor === targetKey) return cursor;
    }
    return null;
}

/**
 * Enroll (pin) a peer's public key. Called from the genesis / ring-intro
 * vetting path. Once enrolled, a ballot for that principal MUST verify
 * against this key or it is dropped.
 *
 * A pinned key changes ONLY along a rotation chain (`opts.chain`): every link
 * must be signed by the key it replaces, and the chain must start at the key
 * we pinned. Without that proof an attempt to change a pinned key is refused
 * (re-keying is never a bare wire mutation).
 *
 * Returns true when the key is now the pinned one, false otherwise.
 */
function enroll(principal, publicKeyPem, opts = {}) {
    _hydrate();
    if (!_validPrincipal(principal)) return false;
    if (!_publicKeyObject(publicKeyPem)) return false;
    const current = _enrolled.get(principal);
    if (current) {
        if (current === publicKeyPem) return true;
        if (!_walkChain(current, publicKeyPem, opts.chain)) return false;
        _enrolled.set(principal, publicKeyPem);
        _persist();
        return true;
    }
    _enrolled.set(principal, publicKeyPem);
    _persist();
    return true;
}

/** The enrolled (vetted) public key for a principal, or null. */
function enrolledKey(principal) {
    _hydrate();
    if (!_validPrincipal(principal)) return null;
    return _enrolled.get(principal) || null;
}

/** Public key for a principal: local key first, then the enrolled peer key. */
function publicKeyFor(principal) {
    _hydrate();
    if (!_validPrincipal(principal)) return null;
    const local = _keys.get(principal);
    if (local) return local.publicKey;
    return _enrolled.get(principal) || null;
}

/** Public-only view: local principals + enrolled peers. Never exposes a private key. */
function list() {
    _hydrate();
    const keys = {};
    for (const [p, k] of _keys.entries()) keys[p] = { publicKey: k.publicKey, created: k.created };
    const enrolled = {};
    for (const [p, pem] of _enrolled.entries()) enrolled[p] = pem;
    const rotations = {};
    for (const [p, chain] of _rotations.entries()) rotations[p] = chain.length;
    return { keys, enrolled, rotations };
}

/** Test seam: drop in-memory + on-disk state. */
function clear() {
    _keys.clear();
    _enrolled.clear();
    _rotations.clear();
    _hydrated = false;
    _hydrateStatus = 'absent';
    try {
        const { store, file } = stateStore.getStore(STATE_FILE);
        if (store.has(file)) store.delete ? store.delete(file) : null;
    } catch (e) { /* best-effort */ }
}

/** Diagnostics: 'absent' | 'loaded' | 'unreadable' (hydrates on first ask). */
function hydrateStatus() {
    _hydrate();
    return _hydrateStatus;
}

module.exports = {
    ensure,
    hydrateStatus,
    getKeyPair,
    sign,
    verify,
    enroll,
    rotate,
    chainFor,
    enrolledKey,
    publicKeyFor,
    list,
    clear,
    STATE_FILE
};
