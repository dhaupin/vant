/**
 * Vant Era — the resumable incarnation ledger (issues #177/#178/#179).
 *
 * One record per wake: WHY this agent got up (intent), WHAT happened
 * (threads/spend/social/stones/memory line-items folded from the event
 * bus), and the one sentence the NEXT wake should start with (next).
 * Stored in the arch-A state store (WAL + atomic rename + brain lock),
 * exactly like node-registry/universe — cross-process persistence is the
 * regression class this module is BUILT to pin (#172/#173 were all
 * memory-only state that died with the process).
 *
 * House rules honored:
 * - stateStore.persist()/hydrate() shapes copied from lib/node-registry.js
 *   / lib/state/genesis-snapshot.js (the proven live patterns).
 * - Subscriber is a NO-OP when no era is open: zero behavior change to any
 *   existing subsystem pre-`era start` (#178 acceptance criterion).
 * - Fail-closed reads: a state file that EXISTS but is unreadable is a
 *   typed E_STATE_READ denial, never a silent fresh start.
 * - Checksums via ONE hash source (lib/hash) — signed rollup, keyed to the
 *   era id (the #177 checksum row).
 *
 * Lifecycle:
 *   era.start('why I woke')            → opens the era (E_ERA_ALREADY_OPEN if one is open)
 *   ... any subscribed event folds in ...
 *   era.close({ next: 'sentence' })    → compact rollup + checksum, archive, clear current
 *   era.verify(<rollupId>)             → recompute the checksum over the archived record
 *
 * Slots are scoped out deliberately to the appendix issue (#179): org/mesh
 * sign-off, horcrux auto-refresh, namescope. This file implements Phases
 * 0–2 (skeleton + subscriber + persistence) and the A4 `next` hook surface.
 *
 * Usage:
 *   const era = require('./lib/era');
 *   await era.start('QC sweep');
 *   era.current();      // in-memory view (hydrated state)
 *   await era.close({ next: 'check the market suite first' });
 */

const { atomicWriteFile } = require('./primitives');
const stateStore = require('./state-store');
const hash = require('./hash');
const encrypt = require('./encrypt');

const CURRENT_FILE = 'state/era-current.json';
const ARCHIVE_FILE = 'state/era-eras.json';

// Line-item caps per field (#178 step 5): append-only within the era, the
// rollup compacts at close. At cap, further items flip the field's
// `overflow:true` flag and are dropped — never unbounded growth.
const MAX_LINES = 250;

// Era record shape (v1): every field optional at write time, typed on read.
const ERA_V = 1;

/**
 * The event→era-field catalogue (#178 step 4). Matched by PREFIX
 * (longest prefix wins) so subsystem subtypes ride along without this map
 * listing every emission name. One place, one map — the "pull it all
 * together" contract: NO subsystem changes to write into Era.
 */
const FIELD_FOR_EVENT = {
    'brain:':        'memory',     // brain load/layer events = orientation
    'memory:':       'memory',
    'sync:':         'threads',    // brain sync work
    'node-registry:':'social',     // peer contact
    'agent:':        'threads',    // spawn/complete = work threads
    'task:':         'threads',
    'escrow:':       'spend',      // holds/releases/debits
    'market:':       'spend',
    'forum:':        'social',
    'consensus:':    'social',     // votes/deliberation
    'msg:':          'social',
    'succession:':   'stones',
    'horcrux:':      'stones',
    'universe:':     'stones',
    'audit:':        'stones',     // audit ledger anchors = onboarding stones
    'era:':          null          // never self-fold (recursion guard)
};

let _hydrated = false;
let _current = null;   // open era record (null = NO ERA OPEN → subscriber no-op)
let _archive = [];     // closed rollups, newest last; FIFO cap below
const ARCHIVE_CAP = 200;

/** Reasons a state file exists but could not be applied — never "fresh". */
const UNREAD_STATES = new Set(['corrupt', 'unmarked', 'apply-failed']);

/**
 * (round 49) Hydration health per file.
 *
 * `{state:'ok'|'absent'<|UNREAD_STATES>, evidence}`. A torn era file used to
 * fall through as "fresh": `current()` answered `open:false` (indistinguishable
 * from "no era yet"), and the next `start`/`fold` overwrote the bytes — a
 * resumable incarnation ledger that silently forgot the incarnation.
 */
let _health = { current: { state: 'absent', evidence: null }, archive: { state: 'absent', evidence: null } };

/** Preserve the exact unread bytes as `<file>.corrupt-<stamp>` evidence. */
function _keepEvidence(stateFile) {
    let raw = null;
    try {
        const { store, file } = stateStore.getStore(stateFile);
        raw = store.read(file);
    } catch (e) { raw = null; }
    if (typeof raw !== 'string' || !raw) return null;
    try {
        const fs = require('fs');
        const path = require('path');
        const target = path.resolve('models', 'private', stateStore.currentBrain(), stateFile);
        fs.mkdirSync(path.dirname(target), { recursive: true });
        const stamp = new Date().toISOString().replace(/[:.]/g, '-');
        const evidence = target + '.corrupt-' + stamp;
        atomicWriteFile(evidence, raw, { mode: 0o600 });
        return evidence;
    } catch (e) { return null; }
}

function _recordHealth(which, stateFile, res) {
    const reason = (res && res.reason) || null;
    if (res && res.applied) {
        _health[which] = { state: 'ok', evidence: null };
    } else if (UNREAD_STATES.has(reason)) {
        _health[which] = { state: reason, evidence: _keepEvidence(stateFile), at: Date.now() };
        _emit('era:state-corrupt', { which, stateFile, state: reason, evidence: _health[which].evidence });
    } else {
        _health[which] = { state: 'absent', evidence: null };
    }
}

function _hydrate() {
    if (_hydrated) return;
    _hydrated = true;
    try {
        try {
            const res = stateStore.hydrate({
                moduleName: 'era',
                stateFile: CURRENT_FILE,
                apply: (snapshot) => {
                    if (snapshot && snapshot.era && typeof snapshot.era === 'object') {
                        if (_era(snapshot.era)) _current = snapshot.era;
                    }
                }
            });
            _recordHealth('current', CURRENT_FILE, res);
        } catch (e) {
            if (e && e.code === stateStore.STATE_READ_CODE) {
                // Denial, not absence — surface loudly instead of waking blank.
                console.error('[era] current-era state unreadable — denied, not absent: ' + e.message);
                throw e;
            }
            throw e;
        }
        try {
            const res = stateStore.hydrate({
                moduleName: 'era',
                stateFile: ARCHIVE_FILE,
                apply: (snapshot) => {
                    if (snapshot && Array.isArray(snapshot.eras)) {
                        _archive = snapshot.eras.filter(_era).slice(-ARCHIVE_CAP);
                    }
                }
            });
            _recordHealth('archive', ARCHIVE_FILE, res);
        } catch (e) {
            if (e && e.code === stateStore.STATE_READ_CODE) {
                console.error('[era] era archive unreadable — denied, not absent: ' + e.message);
            }
        }
        if (_current) _subscribe(); // an era survived the process boundary — resume folding
    } catch (err) {
        _hydrated = false;
        throw err;
    }
}

/** True when the named file exists but this process could not read it. */
function _unread(which) {
    return !!( _health[which] && UNREAD_STATES.has(_health[which].state));
}

function _writeVerdict(which) {
    const h = _health[which] || {};
    return {
        persisted: false,
        code: 'E_STATE_CORRUPT',
        reason: h.state || 'corrupt',
        evidence: h.evidence || null
    };
}

/** Persist the open era. Answers the store's verdict (never a bare undefined). */
function _persistCurrent() {
    if (_unread('current')) return _writeVerdict('current');
    const wrote = stateStore.persist({
        moduleName: 'era',
        stateFile: CURRENT_FILE,
        data: { era: _current }
    });
    return wrote
        ? { persisted: true }
        : { persisted: false, code: 'E_STATE_WRITE', reason: 'write-denied', evidence: null };
}

/** Persist the closed-rollup archive. */
function _persistArchive() {
    if (_unread('archive')) return _writeVerdict('archive');
    const wrote = stateStore.persist({
        moduleName: 'era',
        stateFile: ARCHIVE_FILE,
        data: { eras: _archive.slice(-ARCHIVE_CAP) }
    });
    return wrote
        ? { persisted: true }
        : { persisted: false, code: 'E_STATE_WRITE', reason: 'write-denied', evidence: null };
}

/** Type-check an era record (typed on read per #178 step 1). */
function _era(e) {
    return !!(e && typeof e === 'object'
        && typeof e.id === 'string' && e.id
        && typeof e.startedAt === 'number'
        && (e.closedAt === undefined || e.closedAt === null || typeof e.closedAt === 'number'));
}

function _emit(era_event, data) {
    try {
        require('./event').emit(era_event, data);
    } catch (e) { /* bus unavailable — lifecycle still returns its result */ }
}

// ==================== CHECKSUM (ONE hash source) ====================

function _stableStringify(value) {
    if (value === null || typeof value !== 'object') return JSON.stringify(value);
    if (Array.isArray(value)) return '[' + value.map(_stableStringify).join(',') + ']';
    const keys = Object.keys(value).sort();
    return '{' + keys.map(k => JSON.stringify(k) + ':' + _stableStringify(value[k])).join(',') + '}';
}

/** The signed part of a record: everything EXCEPT checksum. */
function _checksumPayload(record) {
    const out = {};
    for (const k of Object.keys(record).sort()) {
        if (k === 'checksum') continue;
        out[k] = record[k];
    }
    return hash.sha256(_stableStringify(out));
}

function _stampChecksum(record) {
    record.checksum = _checksumPayload(record);
    return record;
}

// ==================== CORE VERBS ====================

/**
 * Open a new era. One era is open at a time (#178: E_ERA_ALREADY_OPEN).
 * The `intent` argument is REQUIRED — an era without a why defeats the
 * whole ledger.
 */
async function start(intent, _opts = {}) {
    _hydrate();
    const text = typeof intent === 'string' ? intent.trim() : '';
    if (!text) {
        return { ok: false, error: 'era start requires an intent: era.start("why this wake exists")', code: 'E_ERA_INTENT' };
    }
    if (_current) {
        return {
            ok: false,
            error: 'an era is already open (' + _current.id.slice(0, 16) + ') — close it first',
            code: 'E_ERA_ALREADY_OPEN',
            openEraId: _current.id
        };
    }
    const record = {
        v: ERA_V,
        id: 'era-' + encrypt.generateId(),
        intent: text,
        startedAt: Date.now(),
        closedAt: null,
        threads: [],
        spend: [],
        social: [],
        stones: [],
        memory: [],
        next: null,
        overflow: {}
    };
    _stampChecksum(record);
    _current = record;
    const wrote = _persistCurrent();
    if (!wrote.persisted) {
        // (round 49) An era that is not durable is not open: keeping `_current`
        // would fold every later event into state no reader will ever see, and a
        // corrupt file would be replaced on the next write.
        _current = null;
        return { ok: false, error: 'era could not be persisted (' + wrote.reason + ')' + (wrote.evidence ? ' — evidence: ' + wrote.evidence : ''), ...wrote };
    }
    _subscribe();
    _emit('era:started', { id: record.id, intent: record.intent, startedAt: record.startedAt });
    return { ok: true, era: _current, persisted: true };
}

/** Fold one folded-verbatim line-item into the open era (subscriber + manual). */
function fold(type, data) {
    _hydrate();
    if (!_current) return null; // subscriber contract: NO-OP when no era is open
    if (typeof type !== 'string') return null;
    if (type.startsWith('era:')) return null; // never self-fold
    // Event prefixes end in ':' — the catalogue keys are regex-prefix
    // MATCHERS, not literal event names. Split on the FIRST ':', so
    // 'escrow:hold' → 'escrow', not a whole-map miss.
    let prefixHit = null;
    if (FIELD_FOR_EVENT[type] !== undefined) prefixHit = type;
    else {
        const family = type.split(':')[0] + ':';  // the catalogue keys END in ':'
        if (family in FIELD_FOR_EVENT) prefixHit = family;
    }
    if (prefixHit === null || FIELD_FOR_EVENT[prefixHit] === null) return null;
    const field = FIELD_FOR_EVENT[prefixHit];
    if (!field) return null;
    const bucket = Array.isArray(_current[field]) ? _current[field] : (_current[field] = []);
    if (bucket.length >= MAX_LINES) {
        _current.overflow[field] = true;
        const overflowWrote = _persistCurrent();
        if (!overflowWrote.persisted) return overflowWrote; // refusal is not "nothing to fold"
        return null;
    }
    const item = {
        type,
        at: Date.now(),
        data: (data && typeof data === 'object') ? data : { value: data === undefined ? null : data }
    };
    bucket.push(item);
    _stampChecksum(_current);
    const wrote = _persistCurrent();
    if (!wrote.persisted) {
        // Roll the item back so memory cannot claim a line the ledger does not hold.
        bucket.pop();
        _stampChecksum(_current);
        return wrote;
    }
    _emit('era:logged', { id: _current.id, field, type, count: bucket.length });
    return true;
}

function fieldFor(type) {
    if (typeof type !== 'string') return null;
    if (FIELD_FOR_EVENT[type] !== undefined) return FIELD_FOR_EVENT[type] ?? null;
    const family = type.split(':')[0] + ':';
    return (family in FIELD_FOR_EVENT) ? (FIELD_FOR_EVENT[family] ?? null) : null;
}

/** The CURRENT era (open one) or typed absence. */
function current() {
    _hydrate();
    if (!_current) {
        // (round 49) `open:false` over a torn file read as "no era yet" — the
        // one answer a resumable ledger must never fabricate.
        if (_unread('current')) return { open: false, ..._writeVerdict('current') };
        return { open: false, code: 'E_ERA_NONE' };
    }
    return { open: true, era: _current, integrity: _checksumPayload(_current) === _current.checksum };
}

/** Close the open era: sign the rollup, archive it, clear current. */
async function close(opts = {}) {
    _hydrate();
    if (!_current) {
        return { ok: false, error: 'no era is open — nothing to close', code: 'E_ERA_NONE' };
    }
    // (round 49) Build the rollup from a COPY, persist it, and only then close
    // the era. The old shape compacted `_current` in place, persisted without
    // reading the verdict, cleared memory and cleared the file — so a refused
    // archive write answered `ok:true` while the rollup was nowhere, and the
    // open era had already been destroyed.
    const record = _current;
    const rollup = { ...record };
    rollup.closedAt = Date.now();
    if (opts.next !== undefined && opts.next !== null) {
        const nextText = String(opts.next).trim();
        if (nextText) rollup.next = nextText.slice(0, 400);
    }
    // Compact rollup (#178 step 5): cap-trimmed buckets + first/last types
    // + per-field counts. Line-items inside stay (contiguous first N);
    // overflow flag survives into the archive.
    const sections = ['threads', 'spend', 'social', 'stones', 'memory'];
    for (const f of sections) {
        const bucket = Array.isArray(rollup[f]) ? rollup[f] : [];
        const counts = {};
        for (const it of bucket) counts[it.type] = (counts[it.type] || 0) + 1;
        rollup[f] = {
            count: bucket.length,
            byType: counts,
            ...(rollup.overflow && rollup.overflow[f] ? { overflow: true } : {})
        };
    }
    delete rollup.overflow;
    _stampChecksum(rollup);
    const candidate = _archive.concat([rollup]).slice(-ARCHIVE_CAP);
    const previousArchive = _archive;
    _archive = candidate;
    const archived = _persistArchive();
    if (!archived.persisted) {
        _archive = previousArchive;   // the rollup never landed; keep the era open
        return {
            ok: false,
            error: 'era close NOT persisted (' + archived.reason + ') — the era is still open' + (archived.evidence ? ' — evidence: ' + archived.evidence : ''),
            code: archived.code || 'E_STATE_WRITE',
            persisted: false,
            reason: archived.reason || null,
            evidence: archived.evidence || null,
            rollup
        };
    }
    _current = null;
    // Clearing the current file ON DISK: empty snapshot, next wake is blank
    // until a new `era start` — never a resurrected era. The verdict is
    // reported, because a resurrected era on the next wake is a real outcome.
    const cleared = stateStore.persist({ moduleName: 'era', stateFile: CURRENT_FILE, data: {} });
    _emit('era:closed', { id: rollup.id, checksum: rollup.checksum, closedAt: rollup.closedAt });
    // (A3) the missing hand-off event: next wake inherits the record, and
    // mesh consumers can key on era:succession even before sign-off (A2).
    _emit('era:succession', { previous: rollup.id, next: rollup.next || null, rollup });
    return {
        ok: true,
        rollup,
        archiveFile: ARCHIVE_FILE,
        persisted: true,
        cleared: !!cleared,
        ...(cleared ? {} : { clearError: 'E_STATE_WRITE' })
    };
}

/** Re-verify an archived rollup's checksum by id or prefix. */
function verify(id) {
    _hydrate();
    const want = String(id || '').trim();
    if (!want) return { ok: false, error: 'verify requires an era id', code: 'E_ERA_MANIFEST' };
    const hits = _archive.filter(r => r.id === want || r.id.startsWith(want));
    if (hits.length === 0) return { ok: false, error: 'no archived era matches ' + want.slice(0, 16), code: 'E_ERA_ABSENT' };
    if (hits.length > 1) return { ok: false, error: 'ambiguous id prefix matches ' + hits.length + ' eras', code: 'E_ERA_AMBIGUOUS' };
    const r = hits[0];
    const fresh = _checksumPayload(r);
    return { ok: true, id: r.id, match: fresh === r.checksum, expected: r.checksum, actual: fresh };
}

/** List archived eras (light: id/intent/next/timestamps/integrity). */
function list() {
    _hydrate();
    return _archive.map(r => ({
        id: r.id,
        intent: r.intent,
        startedAt: r.startedAt,
        closedAt: r.closedAt,
        next: r.next || null,
        checksum: r.checksum,
        integrity: _checksumPayload(r) === r.checksum
    }));
}

// ==================== SUBSCRIBER (#178 Phase 1) ====================

let _subscribed = false;
function _subscribe() {
    if (_subscribed) return;
    _subscribed = true;
    try {
        const event = require('./event');
        for (const prefix of Object.keys(FIELD_FOR_EVENT)) {
            event.on(prefix + '*', (data) => {
                if (prefix === 'era:') return;          // never self-fold
                if (!_current) return;                  // no-op without an open era
                try { fold(prefix.slice(0, -1), data); } catch (e) { /* folding must never break the emitter */ }
            });
        }
    } catch (e) { /* bus unavailable — manual fold() still works */ }
}

// Subscriber lives from module load (the era must resume folding even for
// events the waker never runs a CLI verb for). No-op without an open era.
try {
    _hydrate();
} catch (err) {
    if (process.env.VANT_GATE_QUIET !== '1') {
        try { console.warn('[era] Load-time hydration deferred:', (err && err.message) || err); } catch (_) { /* warning must never fail import */ }
    }
}
_subscribe();

// ==================== EXPORTS ====================

module.exports = {
    FIELD_FOR_EVENT,
    MAX_LINES,
    CURRENT_FILE,
    ARCHIVE_FILE,
    start,
    fold,
    close,
    current,
    verify,
    list,
    fieldFor,
    /** Test hooks (same shape as node-registry's _resetHydration). */
    /** (round 49) Hydration health for both era files — ops/test surface, never writes. */
    stateHealth: () => ({
        current: { ..._health.current },
        archive: { ..._health.archive }
    }),
    _resetHydration: () => { _hydrated = false; _current = null; _archive = []; _subscribed = false; _health = { current: { state: 'absent', evidence: null }, archive: { state: 'absent', evidence: null } }; },
    _resetSubscriber: () => { _subscribed = false; }
};
