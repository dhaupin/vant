/**
 * Ledger (wave E, vant#337) — the credit side of the economy's books.
 *
 * lib/settlement.js's header is candid: credit-side accounting is the
 * missing half — its claims ledger records THAT a settlement happened
 * (evidence), but nothing answers the listing owner's most basic economic
 * question: "what have I earned, and what am I holding?" This module is
 * that half, and its law is the one settlement's header wrote: **the
 * owner's record is evidence, not income.** A credit is a DERIVED row
 * over an existing, referenced record — never an independently minted
 * number.
 *
 *   credit(principal, { kind, amount, ref })  — append a credit row onto a
 *       settlement/trade reference (refs are UNIQUE: economy.events ride
 *       the bus; integrators meter without scraping)
 *   balance(principal) / history(principal, opts) — read-only reads
 *
 * Fail-closed everywhere: an amount must be a positive finite number
 * under the cap; a ref must be present, unique (no double-credit), and
 * string-typed. Merge-only adoption with the settlement _seenSettlements
 * pattern: hydrate merges peer rows prev without clobbering hot state,
 * seen-but-absent rows are tombstoned (local deletes stay dead), and
 * nothing here mints value on its own.
 *
 * Persistence rides the state spine exactly like siblings:
 *   state/ledger.json, per-brain, written at the mutation point.
 */

const crypto = require('crypto');
const { atomicWriteFile } = require('./primitives');
const stateStore = require('./state-store');
const lock = require('./lock');

const LEDGER_STATE_FILE = 'state/ledger.json';
const MAX_AMOUNT = 1000000;      // a single credit's cap (mirrors settlement MAX_PRICE discipline at ledger scale)
const MAX_MEMO = 200;

let _event = null;
function _emit(event, data) {
    if (!_event) {
        try { _event = require('./event'); } catch (e) { return; }
    }
    if (_event && _event.emit) _event.emit(event, data);
}

const _ledger = new Map();            // id -> entry
const _refs = new Map();              // ref -> id (a ref settles ONCE)
const _seenIds = new Set();           // merge tombstone set (pass-99 law)
let _hydrated = false;

// (round 49) A DENIED OR TORN LEDGER IS NOT AN EMPTY ONE. 
// The hydrate verdict used to be dropped (`catch {}`), so a torn ledger read as
// `balance: 0`, its refs were rebuilt empty (a ref was credited TWICE), and the
// next credit replaced the file - rows gone, no evidence. trust's round-47
// discipline applies here unchanged: name the verdict, keep the bytes, and
// refuse to mint value out of state we could not read.
const HYDRATE = {
    PENDING: 'pending', LOADED: 'loaded', ABSENT: 'absent',
    CORRUPT: 'corrupt', UNMARKED: 'unmarked', DENIED: 'denied'
};
let _hydrateState = HYDRATE.PENDING;
let _hydrateError = null;
let _storeDamage = null;   // { reason, evidence, salvaged, ids, at }
const STORE_CORRUPT_CODE = 'E_LEDGER_STORE_CORRUPT';

// ==================== EVENTS (the typed economy event family, #337) ========

function _wireEconomyEvents() {
    _emit('economy:ledger.ready', { module: 'ledger', brands: 'credit-side' });
}
_wireEconomyEvents();

// ==================== HYDRATE / PERSIST (pass-38 pattern) ==================

function _adopt(entries) {
    if (!Array.isArray(entries)) return 0;
    let adopted = 0;
    for (const e of entries) {
        if (!e || typeof e.id !== 'string' || !e.id) continue;
        _seenIds.add(e.id); // loaded rows are "seen"
        if (_ledger.has(e.id)) continue;   // hot wins
        _ledger.set(e.id, { ...e });
        if (typeof e.ref === 'string' && e.ref && !_refs.has(e.ref)) _refs.set(e.ref, e.id);
        adopted++;
    }
    return adopted;
}

function _hydrate() {
    // A DENIED read is retried on the next touch (trust's shape): a transient
    // sandbox refusal must not disable the ledger for the process's lifetime.
    if (_hydrated && _hydrateState !== HYDRATE.DENIED) return;
    _hydrated = true;
    // (B0, #249 inheritance) merge-only adoption, tombstone-aware:
    // hot state wins, seen-but-absent is never re-adopted.
    try {
        const result = stateStore.hydrate({
            moduleName: 'ledger',
            stateFile: LEDGER_STATE_FILE,
            apply: (data) => {
                if (!data || typeof data !== 'object' || !Array.isArray(data.entries)) return;
                _adopt(data.entries);
            }
        });
        const reason = result && result.reason;
        if (result && result.applied) {
            _hydrateState = HYDRATE.LOADED;
        } else if (reason === 'corrupt' || reason === 'unmarked' || reason === 'apply-failed') {
            // A torn or foreign ledger is READABLE-but-damaged: keep the bytes,
            // salvage every credit row that still parses, and refuse to mint new
            // value over it until a human resolves it.
            _hydrateState = reason === 'unmarked' ? HYDRATE.UNMARKED : HYDRATE.CORRUPT;
            _captureStoreDamage(reason);
        } else {
            _hydrateState = HYDRATE.ABSENT;
        }
        _hydrateError = null;
    } catch (e) {
        // A denial is not an absence: remember it and let the callers refuse.
        _hydrateState = HYDRATE.DENIED;
        _hydrateError = e;
    }
}

/** Absolute path of the live ledger (for evidence copies). */
function _ledgerFilePath() {
    const path = require('path');
    return path.resolve('models', 'private', stateStore.currentBrain(), LEDGER_STATE_FILE);
}

function _readStoreRaw() {
    try {
        const { store, file } = stateStore.getStore(LEDGER_STATE_FILE);
        return store.read(file);
    } catch (e) { return null; }
}

/**
 * Credit rows that still parse out of a torn/foreign payload.
 *
 * Deliberately bounded and conservative: a candidate is adopted only when it is
 * a complete JSON object carrying the shape a credit row has (id `credit_*`, a
 * principal, a positive finite amount). A partially-parsed row is ignored - it
 * would be value minted from a guess.
 */
function _salvageEntries(raw) {
    const out = [];
    if (typeof raw !== 'string' || !raw) return out;
    const text = raw.slice(0, 4 * 1024 * 1024);
    try {
        const whole = JSON.parse(text);
        if (whole && Array.isArray(whole.entries)) {
            for (const e of whole.entries) {
                if (e && typeof e.id === 'string' && e.id && typeof e.principal === 'string'
                    && Number.isFinite(e.amount) && e.amount > 0) out.push(e);
            }
            if (out.length) return out;
        }
    } catch (e) { /* torn: fall through to the object scanner */ }
    let i = 0;
    let scanned = 0;
    while (i < text.length && scanned < 2000) {
        const start = text.indexOf('{', i);
        if (start === -1) break;
        let depth = 0;
        let inStr = false;
        let esc = false;
        let end = -1;
        for (let j = start; j < text.length && j - start < 8192; j++) {
            const ch = text[j];
            if (inStr) {
                if (esc) esc = false;
                else if (ch === '\\') esc = true;
                else if (ch === '"') inStr = false;
                continue;
            }
            if (ch === '"') { inStr = true; continue; }
            if (ch === '{') depth++;
            else if (ch === '}') { depth--; if (depth === 0) { end = j; break; } }
        }
        scanned++;
        if (end === -1) { i = start + 1; continue; }
        try {
            const obj = JSON.parse(text.slice(start, end + 1));
            if (obj && typeof obj.id === 'string' && obj.id.indexOf('credit_') === 0
                && typeof obj.principal === 'string'
                && Number.isFinite(obj.amount) && obj.amount > 0) out.push(obj);
        } catch (e) { /* not a whole entry */ }
        i = end + 1;
    }
    return out;
}

/**
 * (round 49) Evidence first, salvage second - trust's `_repairCorruptLedger`
 * shape. The torn bytes are copied next to the ledger before anything can
 * replace them; the salvaged rows are adopted so reads and ref-dedupe keep the
 * truth they contain.
 */
function _captureStoreDamage(reason) {
    const raw = _readStoreRaw();
    let evidence = null;
    if (typeof raw === 'string' && raw) {
        try {
            const fs = require('fs');
            const path = require('path');
            const target = _ledgerFilePath();
            fs.mkdirSync(path.dirname(target), { recursive: true });
            const stamp = new Date().toISOString().replace(/[:.]/g, '-');
            evidence = target + '.corrupt-' + stamp;
            atomicWriteFile(evidence, raw);
        } catch (e) { evidence = null; }
    }
    const salvaged = _salvageEntries(raw);
    const adopted = _adopt(salvaged);
    const ids = salvaged.map((e) => e.id).filter(Boolean);
    _storeDamage = { reason, evidence, salvaged: adopted, ids, at: Date.now() };
    _emit('economy:ledger.store-damaged', { stateFile: LEDGER_STATE_FILE, reason, evidence, salvaged: adopted, ids });
    return _storeDamage;
}

function _damageRefusal(operation) {
    const d = _storeDamage || {};
    return {
        error: 'ledger: ' + operation + ' refused - the ledger store is ' + (d.reason || 'damaged')
            + ' and ' + (d.salvaged || 0) + ' credit row(s) were salvaged from it.'
            + ' Evidence: ' + (d.evidence || '(could not be preserved)') + '.'
            + ' Resolve it with ledger.resolveStore() after checking that evidence, then retry.',
        code: STORE_CORRUPT_CODE,
        reason: d.reason || 'corrupt',
        evidence: d.evidence || null,
        persisted: false
    };
}

function _readRefusal(operation) {
    const cause = _hydrateError && _hydrateError.message ? _hydrateError.message : 'read denied';
    return {
        error: 'ledger: ' + operation + ' needs a readable ledger and the read was refused (' + cause + ')'
            + ' - refusing instead of answering from empty maps (a denial is not an absence)',
        code: stateStore.STATE_READ_CODE || 'E_STATE_READ',
        persisted: false
    };
}

/**
 * Merged, locked write - the house spine for anything that must not lose a
 * peer's row. Sync by construction (the ledger's API is sync): the same brain
 * lock `persistMergedResult` takes, acquired with withLockSync; the disk is
 * re-read INSIDE the lock and unseen ids are adopted before the union is
 * written, so two processes crediting at once both land.
 *
 * @returns {{ok:boolean, persisted:boolean, reason?:string, code?:string}}
 */
function _persist() {
    // Never write a ledger we could not read: that turns a transient denial into
    // durable data loss (trust's round-47 guard, same words).
    if (_hydrateState === HYDRATE.DENIED || _hydrateState === HYDRATE.PENDING) {
        _emit('economy:ledger.persist-skipped', { reason: 'ledger unreadable', stateFile: LEDGER_STATE_FILE });
        return { ok: false, persisted: false, reason: 'unreadable', code: stateStore.STATE_READ_CODE || 'E_STATE_READ' };
    }
    // A damaged store may only be replaced through an explicit repair (which
    // keeps the evidence), never as a side effect of a credit.
    if (_hydrateState === HYDRATE.CORRUPT || _hydrateState === HYDRATE.UNMARKED) {
        _emit('economy:ledger.persist-skipped', { reason: 'store damaged', stateFile: LEDGER_STATE_FILE, damage: _hydrateState });
        return { ok: false, persisted: false, reason: _hydrateState, code: STORE_CORRUPT_CODE };
    }
    const refused = { ok: false, persisted: false };
    let out;
    try {
        out = lock.withLockSync(stateStore.lockPathFor(LEDGER_STATE_FILE), () => {
            let raw;
            try {
                const { store, file } = stateStore.getStore(LEDGER_STATE_FILE);
                raw = store.read(file);
            } catch (e) {
                if (e && (e.code === 'STORAGE_READ_DENIED' || e.code === (stateStore.STATE_READ_CODE || 'E_STATE_READ'))) {
                    return { ok: false, persisted: false, reason: 'read-denied', code: stateStore.STATE_READ_CODE || 'E_STATE_READ' };
                }
                return { ok: false, persisted: false, reason: 'read-failed', code: (e && e.code) || 'E_LEDGER_WRITE' };
            }
            if (raw !== null && raw !== undefined) {
                let disk = null;
                try { disk = JSON.parse(raw); } catch (e) { disk = null; }
                if (disk === null) {
                    // A torn file inside the lock: never clobber it. (A credit that
                    // raced a peer's tear must refuse, not win the race by writing.)
                    return { ok: false, persisted: false, reason: 'disk-corrupt', code: STORE_CORRUPT_CODE };
                }
                if (Array.isArray(disk.entries)) _adopt(disk.entries);
            }
            const ok = stateStore.persist({
                moduleName: 'ledger',
                stateFile: LEDGER_STATE_FILE,
                data: { entries: Array.from(_ledger.values()) }
            });
            if (!ok) return { ok: false, persisted: false, reason: 'write-failed', code: 'E_LEDGER_WRITE_REFUSED' };
            return { ok: true, persisted: true };
        });
    } catch (e) {
        return { ok: false, persisted: false, reason: 'write-failed', code: (e && e.code) || 'E_LEDGER_WRITE_REFUSED' };
    }
    if (out && out.ok === false && out.aborted) {
        // fail-closed lock refusal: the body never ran
        return { ...refused, reason: 'lock-' + (out.reason || 'unavailable'), code: 'E_LEDGER_WRITE_REFUSED' };
    }
    if (!out || typeof out !== 'object') return { ...refused, reason: 'write-failed', code: 'E_LEDGER_WRITE_REFUSED' };
    return out;
}

// ==================== CREDIT ====================

/**
 * Append a credit row onto a referenced record. The ref names an
 * EXISTING settlement/trade/settlementId (evidence); the row is typed
 * and idempotent-by-ref (a ref settles once, so a double-credit is
 * structurally impossible).
 *
 * @param {string} principal  - who earned (the listing owner)
 * @param {object} opts       - { kind, amount, ref, note, refs }
 * @returns {object}          - { credited: true, id, ref, balance } | typed refusal envelope
 */
function credit(principal, opts = {}) {
    _hydrate();
    if (_hydrateState === HYDRATE.DENIED) return _readRefusal('credit');
    if (_hydrateState === HYDRATE.CORRUPT || _hydrateState === HYDRATE.UNMARKED) return _damageRefusal('credit');
    if (!principal || typeof principal !== 'string' || principal.length > 80) {
        return { error: 'principal required (who the credit belongs to)', code: 'E_LEDGER_PRINCIPAL' };
    }
    if (typeof opts !== 'object' || opts === null || Array.isArray(opts)) {
        return { error: 'opts must be an object', code: 'E_LEDGER_INPUT' };
    }
    const amount = typeof opts.amount === 'number' ? opts.amount : null;
    if (amount === null || !Number.isFinite(amount) || amount <= 0 || amount > MAX_AMOUNT) {
        return { error: 'amount must be a positive finite number up to ' + MAX_AMOUNT, code: 'E_LEDGER_AMOUNT' };
    }
    if (typeof opts.ref !== 'string' || !opts.ref.trim()) {
        return { error: 'ref required - a credit names the settlement/trade row it derives from (evidence, not income)', code: 'E_LEDGER_REF_REQUIRED' };
    }
    const ref = opts.ref.trim().slice(0, 120);
    if (_refs.has(ref)) {
        return { error: 'this ref already credited (' + _refs.get(ref) + ') - a settlement becomes income exactly once', code: 'E_LEDGER_DUPLICATE' };
    }
    const kind = (typeof opts.kind === 'string' && opts.kind.trim()) ? opts.kind.trim().slice(0, 40) : 'settlement';
    const entry = {
        id: 'credit_' + crypto.randomBytes(6).toString('hex'),
        kind,
        principal,
        amount: Math.round(amount * 100) / 100,   // cents-clean, never float-noise
        ref,
        note: (typeof opts.note === 'string' && opts.note) ? opts.note.slice(0, MAX_MEMO) : null,
        refs: (Array.isArray(opts.refs) && opts.refs.length) ? opts.refs.slice(0, 5).map(String).slice(0, 200) : null,
        creditedAt: Date.now()
    };
    _ledger.set(entry.id, entry);
    _refs.set(ref, entry.id);
    _seenIds.add(entry.id);
    const write = _persist();
    if (!write.ok) {
        // The row exists in no durable place: keep memory consistent with disk
        // (a balance nobody persisted is the lie this replaces).
        _ledger.delete(entry.id);
        _refs.delete(ref);
        _seenIds.delete(entry.id);
        _emit('economy:ledger.credit-refused', {
            id: entry.id, principal, amount: entry.amount, ref, kind, reason: write.reason, code: write.code
        });
        return {
            credited: false, persisted: false, id: entry.id, kind, amount: entry.amount, ref,
            reason: write.reason || 'not-persisted',
            code: write.code || 'E_LEDGER_WRITE_REFUSED',
            error: 'credit not recorded: the ledger write was refused (' + (write.reason || 'unknown') + ')',
            balance: balance(principal)
        };
    }
    _emit('economy:ledger.credited', { id: entry.id, principal, amount: entry.amount, ref, kind });
    return { credited: true, persisted: true, id: entry.id, kind, amount: entry.amount, ref, balance: balance(principal) };
}

// ==================== READS ====================

/**
 * A denial is not an absence (round 24 contract, trust's words): a read from a
 * ledger this process could not open throws instead of answering 0 credits.
 */
function _requireReadable(operation) {
    if (_hydrateState !== HYDRATE.DENIED) return;
    const VantError = require('./error').VantError;
    throw new VantError(_readRefusal(operation).error, {
        code: stateStore.STATE_READ_CODE || 'E_STATE_READ', retryable: true
    });
}

function balance(principal) {
    _hydrate();
    _requireReadable('balance');
    if (!principal || typeof principal !== 'string') {
        return { error: 'principal required', code: 'E_LEDGER_PRINCIPAL' };
    }
    let total = 0;
    let count = 0;
    for (const e of _ledger.values()) {
        if (e.principal === principal) { total += e.amount; count++; }
    }
    return { principal, balance: Math.round(total * 100) / 100, credits: count };
}

/**
 * Read-only history for one principal, newest first. `since` (ms epoch)
 * bounds the window; `limit` caps the page (default 50, max 200).
 */
function history(principal, opts = {}) {
    _hydrate();
    _requireReadable('history');
    if (!principal || typeof principal !== 'string') {
        return { error: 'principal required', code: 'E_LEDGER_PRINCIPAL' };
    }
    const since = Number.isFinite(opts.since) ? opts.since : null;
    const limit = (Number.isFinite(opts.limit) && opts.limit > 0 && opts.limit <= 200) ? Math.floor(opts.limit) : 50;
    const rows = Array.from(_ledger.values())
        .filter((e) => e.principal === principal && (since == null || (e.creditedAt || 0) >= since))
        .sort((a, b) => (b.creditedAt || 0) - (a.creditedAt || 0))
        .slice(0, limit)
        .map((e) => ({ ...e }));
    return { principal, rows, count: rows.length };
}

// ---------- tests/ops seams (sibling pattern) ----------

/**
 * (round 49) What hydrate found: `state` plus, for a damaged store, the
 * evidence copy and how many credit rows were salvaged from it.
 */
function ledgerVerdict() {
    _hydrate();
    return {
        state: _hydrateState,
        damage: _storeDamage ? { ..._storeDamage, ids: [..._storeDamage.ids] } : null
    };
}

/**
 * (round 49) The only escape hatch out of a damaged store, and it is explicit:
 * after a human has looked at `ledgerVerdict().damage.evidence`, this writes the
 * SALVAGED state (with the protocol marker) and clears the verdict. It never
 * invents rows, never deletes the evidence copy, and refuses while the evidence
 * could not be preserved - replacing a ledger we could not keep would be the
 * same silent loss with an extra step.
 */
function resolveStore() {
    _hydrate();
    if (_hydrateState !== HYDRATE.CORRUPT && _hydrateState !== HYDRATE.UNMARKED) {
        return { resolved: false, state: _hydrateState, reason: 'not-damaged' };
    }
    if (!_storeDamage || !_storeDamage.evidence) {
        return {
            resolved: false, state: _hydrateState, reason: 'evidence-unavailable',
            code: STORE_CORRUPT_CODE,
            error: 'refusing to replace a damaged ledger whose bytes could not be preserved'
        };
    }
    const out = lock.withLockSync(stateStore.lockPathFor(LEDGER_STATE_FILE), () => stateStore.persist({
        moduleName: 'ledger',
        stateFile: LEDGER_STATE_FILE,
        data: { entries: Array.from(_ledger.values()) }
    }));
    if (!out || out.aborted) {
        return { resolved: false, state: _hydrateState, reason: 'lock-' + ((out && out.reason) || 'unavailable') };
    }
    if (out !== true) {
        return { resolved: false, state: _hydrateState, reason: 'write-failed', code: 'E_LEDGER_WRITE_REFUSED' };
    }
    _hydrateState = HYDRATE.LOADED;
    _storeDamage = null;
    _emit('economy:ledger.store-resolved', { stateFile: LEDGER_STATE_FILE });
    return { resolved: true, state: _hydrateState, rows: _ledger.size };
}

module.exports = {
    credit,
    balance,
    history,
    ledgerVerdict,
    resolveStore,
    _stateFile: LEDGER_STATE_FILE,
    _seenCount: () => _seenIds.size,
    _persistNow: () => _persist(),
    _resetHydration: () => {
        _hydrated = false;
        _hydrateState = HYDRATE.PENDING;
        _hydrateError = null;
        _storeDamage = null;
    },
    clearState: () => {
        // (round 14b) memory follows the disk verdict (see trust.clearState)
        const v = stateStore.clearVerdict(LEDGER_STATE_FILE);
        if (!v.ok) return false;
        _ledger.clear();
        _refs.clear();
        _seenIds.clear();
        _hydrated = true;
        _hydrateState = HYDRATE.ABSENT;
        _hydrateError = null;
        _storeDamage = null;
        return true;
    }
};
