'use strict';

/**
 * Nonce ledger (vant#699) — the durable, single-writer sequence behind a
 * deterministic GCM counter nonce.
 *
 * THE DEFECT this replaces: `lib/encrypt.js` counted nonce use per PROCESS
 * (a Map that died with the process, #596). A counter nonce built on that
 * would restart at zero on every boot and mint the SAME nonce twice under a
 * pinned-salt key — the exact failure it exists to prevent, made deterministic.
 *
 * THE RULE:
 *   - the sequence is DURABLE: it lives in protocol state
 *     (`state/nonce-ledger.json`, one row per keyId = hash(key + salt));
 *   - it is SINGLE-WRITER: every allocation runs under the brain's cross-
 *     process lock (`lib/lock`), so two writers cannot read the same value and
 *     both mint it. A lock that cannot be had is a REFUSAL, never a guess
 *     (failMode 'closed');
 *   - it carries a HIGH-WATER MARK: `issued` is what was handed out, `opened`
 *     is the highest sequence this install has accepted. A caller that offers
 *     a `floor` (the highest sequence it has seen from the wire) above
 *     `issued` means the ledger is BEHIND reality — a restored backup, a
 *     cloned brain, a rolled-back volume. That refuses (E_NONCE_ROLLBACK)
 *     instead of replaying numbers already used elsewhere;
 *   - it is BOUNDED: one row per keyId, capped at MAX_KEYS. Past the cap a
 *     NEW key refuses (E_NONCE_LEDGER_FULL). Dropping an old row to make space
 *     would forget a high-water mark, which is the one thing this file exists
 *     to remember.
 *
 * What it does NOT do: it does not encrypt. `lib/encrypt.js` asks for a
 * sequence and writes it into the record (`nonce-ctr-<n>` in field 0); the
 * AEAD, the KDF and the nonce bytes stay in that module.
 */

const errors = require('./error');

const STATE_FILE = 'nonce-ledger.json';
const SCHEMA = 1;
const LOCK_STALE_MS = 10 * 1000;
const LOCK_WAIT_MS = 5 * 1000;
const MAX_KEYS = 512;
const KEY_ID_RE = /^[0-9a-f]{16,64}$/;

/**
 * The store seam. Kept as a function so tests can swap the brain without
 * reloading this module (state-store resolves the store PER CALL by design).
 */
function _state() {
    return require('./state-store');
}

function _lock() {
    return require('./lock');
}

function _refuse(message, code, details) {
    throw new errors.VantError(message, { code, retryable: false, details });
}

function _checkKeyId(keyId) {
    if (typeof keyId !== 'string' || !KEY_ID_RE.test(keyId)) {
        _refuse('nonce-ledger needs a hex keyId (hash of key + salt), got ' + JSON.stringify(String(keyId).slice(0, 24)),
            'ENCRYPT_NONCE_LANE');
    }
    return keyId;
}

/** Current brain's ledger, as data. A missing or corrupt file is a fresh one. */
function _load() {
    const { store, file } = _state().getStore(STATE_FILE);
    let raw = null;
    try {
        raw = store.read(file);
    } catch (e) {
        // A sandbox denial is NOT corruption: surface it, never reset over it.
        if (e && (e.code === 'STORAGE_READ_DENIED' || e.code === 'E_STATE_READ')) throw e;
        raw = null;
    }
    if (!raw) return { schema: SCHEMA, keys: {} };
    // (vant#699 hardening) A MISSING file is a fresh ledger; a PRESENT one that
    // does not parse (or has no keys table) is DAMAGED, not empty. The old
    // branch returned a fresh ledger here, which silently dropped every
    // high-water mark and let the counter start again at 1 - the audit ledger's
    // own law applies: a damaged ledger is not an empty one.
    let parsed;
    try {
        parsed = JSON.parse(raw);
    } catch (e) {
        _refuse('nonce ledger at ' + file + ' is corrupt (not JSON): refusing to reset a high-water mark - restore it from a backup, or remove it by hand to start a new sequence',
            'ENCRYPT_NONCE_LEDGER_CORRUPT', { file, why: 'unparseable' });
    }
    if (!parsed || typeof parsed !== 'object' || !parsed.keys || typeof parsed.keys !== 'object') {
        _refuse('nonce ledger at ' + file + ' has no keys table: refusing to reset a high-water mark - restore it from a backup, or remove it by hand to start a new sequence',
            'ENCRYPT_NONCE_LEDGER_CORRUPT', { file, why: 'shape' });
    }
    return { schema: SCHEMA, keys: parsed.keys };
}

function _save(data) {
    const { store, file } = _state().getStore(STATE_FILE);
    store.write(file, JSON.stringify({
        schema: SCHEMA,
        keys: data.keys,
        kind: 'vant-protocol-state',
        module: 'nonce-ledger',
        savedAt: Date.now()
    }));
}

function _row(data, keyId) {
    const row = data.keys[keyId];
    if (!row || typeof row !== 'object') return { issued: 0, opened: 0 };
    return {
        issued: Number.isFinite(row.issued) && row.issued > 0 ? Math.floor(row.issued) : 0,
        opened: Number.isFinite(row.opened) && row.opened > 0 ? Math.floor(row.opened) : 0
    };
}

function _stamp(row) {
    return { issued: row.issued, opened: row.opened, at: new Date().toISOString() };
}

/**
 * Read one row without allocating. `null` when the key has no row yet.
 * Used by `Encrypt.nonceUsage()` so a caller can see the durable truth.
 */
function peek(keyId) {
    _checkKeyId(keyId);
    const row = _row(_load(), keyId);
    return { issued: row.issued, opened: row.opened, maxKeys: MAX_KEYS };
}

/**
 * Allocate the NEXT sequence for a keyId. Resolves to the number that was
 * handed out; never returns the same number twice for one install.
 *
 * opts.floor — the highest sequence the caller has already seen (from a peer,
 *   a restored packet, an inbound audit row). A floor above `issued` means this
 *   ledger is behind the world it is part of: refuse rather than replay.
 *
 * Runs under the cross-process lock, so the read-modify-write is one critical
 * section. A caller that cannot take the lock gets E_NONCE_BUSY; it must NOT
 * fall back to a random nonce under a pinned salt (that is the collision).
 */
async function allocate(keyId, opts = {}) {
    _checkKeyId(keyId);
    const floor = Number(opts.floor);
    const seen = Number.isFinite(floor) && floor > 0 ? Math.floor(floor) : 0;
    const lockPath = _state().lockPathFor(STATE_FILE);

    const result = await _lock().withLock(lockPath, () => {
        const data = _load();
        const row = _row(data, keyId);
        if (seen > row.issued) {
            _refuse(
                'nonce ledger is behind the observed floor for this key: issued ' + row.issued +
                ', caller has seen ' + seen + ' - a restored or cloned brain refuses rather than replay',
                'ENCRYPT_NONCE_ROLLBACK', { keyId, issued: row.issued, floor: seen });
        }
        if (!data.keys[keyId] && Object.keys(data.keys).length >= MAX_KEYS) {
            _refuse('nonce ledger is full (' + MAX_KEYS + ' keys): rekey or prune an unused keyId by hand',
                'ENCRYPT_NONCE_LEDGER_FULL', { maxKeys: MAX_KEYS });
        }
        const next = Math.max(row.issued, row.opened, seen) + 1;
        // (vant#699 hardening) A number past 2^53 loses precision: two calls
        // would return the same "next", and the writer could never mint above
        // its own high-water again. Refuse at the ceiling; rekey is the remedy.
        if (!Number.isSafeInteger(next) || next <= 0) {
            _refuse('nonce ledger cannot mint another sequence for this key: the counter is at the safe-integer ceiling (issued ' +
                row.issued + ', opened ' + row.opened + ') - rekey with a new salt',
                'ENCRYPT_NONCE_EXHAUSTED', { keyId, issued: row.issued, opened: row.opened });
        }
        data.keys[keyId] = _stamp({ issued: next, opened: row.opened });
        _save(data);
        return next;
    }, { staleMs: LOCK_STALE_MS, waitMs: LOCK_WAIT_MS, failMode: 'closed' });

    if (result && result.aborted) {
        _refuse('nonce ledger lock unavailable (' + String(result.reason || 'held') + '): refusing to mint a sequence',
            'ENCRYPT_NONCE_BUSY');
    }
    if (!Number.isInteger(result) || result <= 0) {
        _refuse('nonce ledger did not return a sequence', 'ENCRYPT_NONCE_BUSY');
    }
    return result;
}

/**
 * Record that `seq` was OPENED (accepted from a record). A sequence at or
 * below `opened` is a replay of one this install already took; it refuses.
 * Call this only AFTER the AEAD tag verified, or a forged record can push the
 * high-water mark forward and deny every later genuine one.
 */
async function observe(keyId, seq, opts = {}) {
    _checkKeyId(keyId);
    const n = Number(seq);
    if (!Number.isSafeInteger(n) || n <= 0) {
        _refuse('nonce ledger needs a positive SAFE integer sequence, got ' + JSON.stringify(String(seq).slice(0, 24)),
            'ENCRYPT_NONCE_LANE');
    }
    const floor = Number(opts.floor);
    const seen = Number.isFinite(floor) && floor > 0 ? Math.floor(floor) : 0;
    const lockPath = _state().lockPathFor(STATE_FILE);

    const result = await _lock().withLock(lockPath, () => {
        const data = _load();
        const row = _row(data, keyId);
        if (seen > row.issued) {
            _refuse('nonce ledger is behind the observed floor for this key: issued ' + row.issued +
                ', caller has seen ' + seen, 'ENCRYPT_NONCE_ROLLBACK', { keyId, issued: row.issued, floor: seen });
        }
        if (n <= row.opened) {
            _refuse('nonce sequence ' + n + ' was already opened for this key (high-water ' + row.opened + '): replay refused',
                'ENCRYPT_NONCE_REPLAY', { keyId, seq: n, opened: row.opened });
        }
        data.keys[keyId] = _stamp({ issued: row.issued, opened: n });
        _save(data);
        return n;
    }, { staleMs: LOCK_STALE_MS, waitMs: LOCK_WAIT_MS, failMode: 'closed' });

    if (result && result.aborted) {
        _refuse('nonce ledger lock unavailable (' + String(result.reason || 'held') + ')', 'ENCRYPT_NONCE_BUSY');
    }
    return result;
}

/** Test seam: forget the ledger for this brain (never called by lib/ code). */
function _reset() {
    const { store, file } = _state().getStore(STATE_FILE);
    try { store.remove ? store.remove(file) : store.write(file, JSON.stringify({ schema: SCHEMA, keys: {} })); } catch (e) { /* test seam */ }
}

module.exports = {
    STATE_FILE,
    SCHEMA,
    MAX_KEYS,
    allocate,
    observe,
    peek,
    _reset
};
