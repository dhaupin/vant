/**
 * Vant Audit (v0.8.6)
 * WITH EVENT EMISSIONS - audit events emit globally
 * Unified audit + metrics + user tracking
 *
 * Merged: audit, audit-log, metrics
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

const fs = require('fs');
const path = require('path');
const _crypto = require('crypto');
const _os = require('os');
const errors = require('./error');
// (vant#658) Every line and every emitted payload is redacted before it leaves
// this module. The egress filter's pattern table is the detector; see
// lib/redact.js for why a log line fails CLOSED there while a request does not.
const redact = require('./redact');

// Lazy-load sandbox for capability check
let _sandbox = null;
function _getSandbox() {
    if (!_sandbox) {
        try { _sandbox = require('./sandbox'); } catch (e) {}
    }
    return _sandbox;
}

// Check capability before operations
function _checkWrite() {
    // (r10) Routed through the shared gate.js helper. The old inline
    // probe called sandbox.canWrite() (the STATIC verdict) and swallowed its
    // own refusal in `catch (e) {}` (the throw lived INSIDE the try), so
    // an explicitly configured canWrite:false sandbox was never enforced.
    // gate.js consults sandbox.can(), allows the untouched stub with one
    // advisory, and enforces once configured.
    const gate = require('./gate');
    const verdict = gate.checkCapability('canWrite', { scope: 'audit' });
    if (!verdict.allowed) {
        throw new errors.VantError('Write permission required for audit operations' + gate.refusalDetail(verdict), { code: errors.CODES.STORAGE_WRITE_DENIED, retryable: false });
    }
}

function _checkRead() {
    // (r10) Routed through the shared gate.js helper. The old inline
    // probe called sandbox.canRead() (the STATIC verdict) and swallowed its
    // own refusal in `catch (e) {}` (the throw lived INSIDE the try), so
    // an explicitly configured canRead:false sandbox was never enforced.
    // gate.js consults sandbox.can(), allows the untouched stub with one
    // advisory, and enforces once configured.
    const gate = require('./gate');
    const verdict = gate.checkCapability('canRead', { scope: 'audit' });
    if (!verdict.allowed) {
        throw new errors.VantError('Read permission required for audit operations' + gate.refusalDetail(verdict), { code: errors.CODES.STORAGE_READ_DENIED, retryable: false });
    }
}

/**
 * (pass 90) Per-context RLS check — the MISSING piece. The four reader
 * functions below have accepted a userCtx parameter forever and called
 * _checkRead(userCtx, ...) — but _checkRead takes NO arguments, so every
 * per-tenant context was silently dropped: any holder of process
 * capability could read ANY tenant's audit trail.
 *
 * Enforces inline via rls.assertSync (sync, throws RLS_DENIED). Anonymous
 * internal callers (no userCtx) keep the capability check only — the
 * explicit-ctx convention this pass: no userCtx, no RLS gate.
 */
function _checkRls(userCtx, resource) {
    if (!userCtx) return;
    const sandbox = _getSandbox();
    if (sandbox && sandbox.rls && sandbox.rls.assertSync) {
        sandbox.rls.assertSync(userCtx, resource, 'read');
    }
}

// Lazy-load brain to avoid circular dependency: audit → brain → ... → event → audit
let _brain = null;
function _getBrain() {
    if (!_brain) {
        _brain = require('./brain');
    }
    return _brain;
}

// Lazy path resolution - only called when actually needed
function _getModelsPath() {
    return _getBrain().getBrainPath();
}
function _getPublicPath() {
    return _getBrain().getPublicPath();
}
function _getLedgerFile() {
    return path.join(_getModelsPath(), '.audit.json');
}

const VERSION = '1.0';

// (pass 113, live-fire) LEDGER CAP. The ledger is a WHOLE-file rewrite per
// append (getLedger -> push -> saveLedger), so an unbounded entries array
// made every log() cost O(filesize): a 47 MB / 164k-row ledger (EPIPE storm,
// Oct 2-4) turned each fatal into a full read+write of the file. Cap the
// in-memory AND on-disk array at LEDGER_MAX_ENTRIES (newest kept, oldest
// dropped) at the write sites - log() and batch(). Explicit archival still
// goes through rotate(); clear() empties everything. Diagnostic trail, not
// a contract: callers that need long history call rotate() on a schedule.
// At 2x the cap the overflow is ARCHIVED (same shape as rotate(), applied
// in-place so the caller's pending entry survives) instead of silently
// dropped; between 1x and 2x it is a plain newest-kept trim.
const LEDGER_MAX_ENTRIES = 10000;

// (vant#619) THE ARCHIVE FAMILY HAD NO CEILING. LEDGER_MAX_ENTRIES caps the
// live ledger, and every cap event ARCHIVES the overflow into
// models/audit-rotate/ - so the live file stopped growing and the DIRECTORY did
// not. Measured before this change: 40 rotations of an 8-row ledger left 40
// archive files and 66,340 bytes resident, with no ceiling, no counter and no
// way to see the family growing except by watching the disk. The two ceilings
// below are the answer: pruneArchives() removes the oldest archives until both
// hold, and archiveBounds() states the numbers. A prune never touches the live
// ledger (it lives under the brain directory, not here) and never touches the
// newest archive while the ceilings allow it, so the chain's tail stays whole.
const ARCHIVE_MAX_FILES = 24;
const ARCHIVE_MAX_BYTES = 64 * 1024 * 1024;

// (round 81) A PRUNE MUST LEAVE A RECEIPT, AND NO DELETE WITHOUT ONE.
// Deleting the oldest archives produces exactly the shape a cut trail has: the
// rows are gone and nothing says whether a policy or an editor removed them.
// The bus event (audit:archives-pruned) is not evidence - it has no consumer
// and no file. This receipt is a file beside the family it describes: every
// prune names the files it is about to remove, and the record is written
// BEFORE the first delete. A receipt that cannot be written REFUSES the prune,
// so the family grows rather than losing rows with no record of who took them.
// The name is a dotfile on purpose: `_archiveFiles()` only accepts
// `audit-<digits>.json`, so the receipt is never a prune candidate itself.
const PRUNE_RECEIPT_FILE = '.audit-pruned.json';
const PRUNE_RECEIPT_MAX = 24; // 12 prunes of planned+done records

/**
 * (pass 113) Shared write-site cap. Mutates ledger.entries in place; the
 * caller saves afterwards. See LEDGER_MAX_ENTRIES for the shape.
 */
/** First free archive name at or after `stamp` (same shape, never overwrite). */
function _nextArchiveName(stamp = Date.now()) {
    let n = Number.isFinite(stamp) ? stamp : Date.now();
    let name = `audit-${n}.json`;
    while (fs.existsSync(path.join(_auditModelRoot, 'audit-rotate', name))) {
        n++;
        name = `audit-${n}.json`;
    }
    return name;
}

function _capLedger(ledger) {
    const n = (ledger.entries || []).length;
    if (n <= LEDGER_MAX_ENTRIES) return;
    if (n >= LEDGER_MAX_ENTRIES * 2) {
        const keep = ledger.entries.slice(n - LEDGER_MAX_ENTRIES);
        const archive = ledger.entries.slice(0, n - LEDGER_MAX_ENTRIES);
        // (2026-12-04) "archive best-effort; trim regardless" DELETED the rows
        // when the archive write failed: measured with models/audit-rotate
        // unusable, 10,001 rows vanished with no file and no error. A trim is
        // only allowed to drop what it has actually archived; otherwise the
        // rows stay and the fact is named.
        try {
            _getLedgerStore().write(
                path.join('audit-rotate', _nextArchiveName()),
                JSON.stringify(archive, null, 2),
                { mode: 0o600 });
        } catch (e) {
            _emit('audit:ledger-full', { entries: n, cap: LEDGER_MAX_ENTRIES, reason: e.message, timestamp: Date.now() });
            return;
        }
        ledger.entries = keep;
        _emit('audit:rotated', { archived: archive.length, kept: keep.length, timestamp: Date.now(), auto: true });
        // The write site is where the family grows, so it is where the family is
        // bounded. A refusal here must never fail the audit write: the rows are
        // already archived and the live ledger is already saved.
        try { pruneArchives({ trigger: 'ledger-cap' }); }
        catch (e) { _emit('audit:archive-prune-failed', { reason: e.message, timestamp: Date.now() }); }
        return;
    }
    ledger.entries.splice(0, n - LEDGER_MAX_ENTRIES);
}

// Ledger I/O routes through the shared models FileStorage (containment /
// symlink / VAF / atomic-write). The ledger lives under the CURRENT brain path
// (_getModelsPath() resolves per call), so stores are keyed by basePath and
// cache-invalidate when the stack position changes (pushBrain).
const _metrics = new Map();
const _counters = new Map();
const _gauges = new Map();
let _metricsStart = Date.now();

const _auditModelRoot = path.resolve(process.cwd(), 'models');
let _auditStores = new Map();
// (T1250-VANT-0Z51Z) One random salt per process for the hot audit ledger and
// head writes. Reusing the derived key is safe here because every ciphertext
// still takes a fresh random 96-bit GCM nonce, and the existing nonce budget
// bounds a pinned-salt key. The savings are the four scrypt derivations per
// log() (read+write ledger, read+write head) that capped writes at ~5/s.
let _auditWriteSalt = null;
function _auditSalt() {
    if (!_auditWriteSalt) _auditWriteSalt = _crypto.randomBytes(16);
    return _auditWriteSalt;
}
function _getLedgerStore() {
    const brainPath = path.resolve(_getModelsPath());
    if (!_auditStores.has(brainPath)) {
        const Storage = require('./storage');
        // (T1250-VANT-0Z51Z) The ledger is rewritten in full on every append;
        // under encryption, gzip before sealing cuts a 10k-row write from
        // ~3 MB to ~100 KB of ciphertext. Plaintext stores stay raw JSON so
        // existing on-disk readers and operators see the same file shape.
        _auditStores.set(brainPath, new Storage.FileStorage({
            basePath: _auditModelRoot,
            compressAbove: 4096,
            compressWhenEncrypted: true
        }));
    }
    return _auditStores.get(brainPath);
}
function _ledgerRel() {
    return path.relative(_auditModelRoot, _getLedgerFile());
}

// (pass 214, perf) Ledger cache keyed by a disk fingerprint (mtime:size) of
// the CURRENT brain's ledger file. Before this, every log() was a full
// read+JSON.parse of the whole file (the profiler showed getLedger at 27%
// of a high-frequency publish loop, where _audit fires per state write and
// the ledger capped at 10k entries is megabytes on disk). The write side
// keeps old semantics (whole-file rewrite, cap at the write site); the
// cache kills the redundant READ side. Invalidations:
//   - fingerprint change (size/mtime) = another process wrote the ledger
//     (or clear()/rotate() bumped it) → miss → honest re-read
//   - brain moves resolve a different _getLedgerFile() → key mismatch →
//     miss. One cache slot per ledger file path; last path wins.
// Aliasing note: log()/batch() mutate the parsed ledger from the cache and
// save afterwards (saveLedger re-fingerprints), so returning the same
// object across calls is exactly what they already did with a fresh parse.
// Consumers that treat getLedger() as fresh-parse-and-mutate keep working.
let _ledgerCache = { key: null, fingerprint: null, ledger: null };
function _ledgerFingerprint() {
    try {
        const st = require('fs').statSync(_getLedgerFile());
        return st.mtimeMs + ':' + st.size;
    } catch (e) { return 'absent'; }
}
function _ledgerCacheKey() { return path.resolve(_getLedgerFile()); }

// User activity (from audit-log.js). Rows are tagged with the brain that was
// active when they were logged, so a stack walk can attribute each brain's
// activity instead of duplicating the process-wide table under every name.
const _activity = [];
let _activityStart = Date.now();

function _activityBrain() {
    try {
        const b = _getBrain();
        const name = typeof b.currentBrain === 'function' ? b.currentBrain() : null;
        return typeof name === 'string' && name ? name : null;
    } catch (e) {
        return null;
    }
}

function _activityForActiveBrain() {
    const active = _activityBrain();
    if (!active) return _activity.filter((e) => !e || !e.brain);
    return _activity.filter((e) => e && e.brain === active);
}

// ==================== LEDGER (from audit.js) ====================
/**
 * (round-21) Salvage the complete leading entries of a torn ledger.
 *
 * The reader's refusal (below) is correct but was a dead end: no repair path
 * existed, and every later log() re-threw, so one torn byte made the trail
 * permanently unwritable. The chain only breaks at the CUT; every entry before
 * it is intact. Walk the text respecting strings and nesting, remember every
 * point where a top-level entry object closes (depth back to 2), then try to
 * close the envelope there - newest boundary first. Returns the parsed ledger
 * or null (a tear inside the FIRST entry is unrecoverable and still refuses).
 */
/**
 * A FRAGMENT is not a row. Every writer produces a row with a string
 * timestamp, action and hash; a cut that swallowed the row's own hash leaves a
 * truthy object that parses as JSON but was never an entry. Counting one of
 * those as "recovered" made a torn ledger (measured: '
 * `{"version":"1.0","entries":[{"action":"keep.me","data":{}}`) answer as a
 * usable ledger holding 1 row, so the next append rewrote the bytes and the
 * unrecoverable tail was lost with a success receipt.
 */
function _isCompleteRow(row) {
    return !!row && typeof row === 'object'
        && typeof row.timestamp === 'string' && row.timestamp.length > 0
        && typeof row.action === 'string' && row.action.length > 0
        && typeof row.hash === 'string' && row.hash.length > 0;
}

function _salvageLedger(content) {
    const candidates = [];
    let depth = 0, inStr = false, esc = false;
    for (let i = 0; i < content.length; i++) {
        const c = content[i];
        if (inStr) {
            if (esc) esc = false;
            else if (c === '\\') esc = true;
            else if (c === '"') inStr = false;
            continue;
        }
        if (c === '"') { inStr = true; continue; }
        if (c === '{' || c === '[') depth++;
        else if (c === '}') { depth--; if (depth === 2) candidates.push(i); }
        else if (c === ']') depth--;
    }
    for (let k = candidates.length - 1; k >= 0; k--) {
        const head = content.slice(0, candidates[k] + 1);
        for (const tail of ['\n  ]\n}', ']}', '] }']) {
            try {
                const parsed = JSON.parse(head + tail);
                if (!parsed || !Array.isArray(parsed.entries)) continue;
                // Recover the COMPLETE prefix only: stop at the first fragment,
                // because the cut may be mid-array and nothing after it can be
                // trusted. Zero complete rows means the trail is unrecoverable
                // - the caller must refuse, not overwrite it.
                const rows = [];
                for (const row of parsed.entries) {
                    if (!_isCompleteRow(row)) break;
                    rows.push(row);
                }
                if (rows.length > 0) return { ...parsed, entries: rows };
            } catch (e) { /* try the next boundary */ }
        }
    }
    return null;
}

/** Best-effort: keep the operator's bytes as evidence before any later append
 * rewrites the file. Answers the evidence path, or null when it could not be
 * written (the salvage still proceeds; the event carries the truth). */
function _preserveCorruptLedger(file) {
    try {
        const evidence = file + '.corrupt-' + new Date().toISOString().replace(/[:.]/g, '-');
        const original = require('fs').readFileSync(file);
        require('./primitives').atomicWriteFile(evidence, original, { mode: 0o600 });
        return evidence;
    } catch (e) { return null; }
}

// ==================== TAMPER JOURNAL (round 54) ====================
// A torn ledger is salvaged and healed, which is correct — but the healing
// left NO durable trace: the recovered chain verified clean, so a truncated
// trail was indistinguishable from an intact one afterwards. The events
// (`audit:corrupt`, `audit:salvaged`) had zero subscribers anywhere in the
// tree, so the "alarm" was a message into the void.
//
// The journal is the durable half: an append-only, hash-chained record of
// every tear, next to the ledger it describes, readable across processes by
// `tamperStatus()` and `verify()`. Acknowledgement is itself a record, so
// "we saw it" is evidence too.
const TAMPER_JOURNAL_FILE = '.audit-tamper.json';

function _tamperJournalRel() {
    const dir = path.dirname(_ledgerRel());
    return dir === '.' ? TAMPER_JOURNAL_FILE : path.join(dir, TAMPER_JOURNAL_FILE);
}

function _readTamperJournal() {
    let raw;
    try {
        raw = _getLedgerStore().read(_tamperJournalRel());
    } catch (e) {
        return { version: '1.0', records: [], unreadable: e && e.message ? e.message : String(e) };
    }
    if (!raw) return { version: '1.0', records: [] };
    try {
        const parsed = JSON.parse(raw);
        if (!parsed || !Array.isArray(parsed.records)) return { version: '1.0', records: [], unreadable: 'shape' };
        return parsed;
    } catch (e) {
        // A corrupt journal is itself a tamper signal; never answer it as empty.
        return { version: '1.0', records: [], unreadable: e.message };
    }
}

function _tamperHash(rec) {
    // lib/hash is the ONE sha256 surface (hash-canon gate); the journal is a
    // chain, so it hashes the same way every other chain in the tree does.
    return require('./hash').sha256(JSON.stringify({
        at: rec.at, kind: rec.kind, file: rec.file, bytes: rec.bytes,
        salvagedEntries: rec.salvagedEntries, evidence: rec.evidence,
        recoverable: rec.recoverable, reason: rec.reason, by: rec.by, prev: rec.prev
    }));
}

/** Append a record to the tamper journal. Never throws: a journal that cannot
 * be written still leaves `_lastTamper` set for this process, and the caller's
 * salvage path must not fail because evidence could not be persisted. */
function _appendTamperRecord(partial) {
    const journal = _readTamperJournal();
    const prev = journal.records.length ? (journal.records[journal.records.length - 1].hash || null) : null;
    const rec = {
        at: new Date().toISOString(),
        kind: partial.kind || 'tamper',
        file: partial.file || null,
        bytes: Number.isFinite(partial.bytes) ? partial.bytes : null,
        salvagedEntries: Number.isFinite(partial.salvagedEntries) ? partial.salvagedEntries : null,
        evidence: partial.evidence || null,
        recoverable: partial.recoverable !== false,
        reason: partial.reason || null,
        by: partial.by || null,
        prev
    };
    rec.hash = _tamperHash(rec);
    journal.records.push(rec);
    try {
        _getLedgerStore().write(_tamperJournalRel(), JSON.stringify(journal, null, 2), { mode: 0o600 });
    } catch (e) {
        // A journal that cannot be written must not fail the salvage, and it
        // must not disappear either: the reason is reported by tamperStatus()
        // and on the bus, so "the alarm could not be recorded" is itself known.
        _journalUnwritable = (e && e.message) ? e.message : String(e);
        _emit('security:tamper:unrecorded', { file: rec.file, at: rec.at, error: _journalUnwritable });
    }
    if (rec.kind === 'tamper') _lastTamper = rec;
    return rec;
}

let _lastTamper = null;
let _journalUnwritable = null;

/** Record a tear, emit the alarm, and answer the record. */
/** Has the journal's LATEST record already named this exact tear?
 *
 * A repeated read of the same torn bytes is not a new event, and
 * `vant audit tamper-status` reads the ledger on every invocation - so without
 * this the journal grew one row per status check and `count` inflated on a
 * file nobody touched. Same idiom as `_alarmOffsiteDisagreement`: only the last
 * record can match, and an acknowledgement is a new record, so a tear that
 * persists after an ack is still recorded again.
 */
function _tearAlreadyRecorded(reason, file, bytes) {
    const journal = _readTamperJournal();
    const records = journal.records || [];
    const names = (r) => Boolean(r) && r.kind === 'tamper' && r.reason === reason && r.file === file && r.bytes === bytes;
    const last = records[records.length - 1];
    if (names(last)) return true;
    // An ack names the tear it acknowledged, so the SAME damage does not re-alarm
    // on every read: the operator already answered for this exact tear. A different
    // cut carries a different reason (the JSON position is in it), so a new tear
    // still alarms, and the offsite path (whose reason moves with seq) is untouched.
    if (last && last.kind === 'ack') {
        return names(records[records.length - 2]) && last.file === file && last.bytes === bytes;
    }
    return false;
}

function _recordTamper(info) {
    const rec = _appendTamperRecord(info);
    _lastTamper = rec;
    _emit('security:tamper', {
        severity: 'critical',
        file: rec.file,
        bytes: rec.bytes,
        salvagedEntries: rec.salvagedEntries,
        evidence: rec.evidence,
        recoverable: rec.recoverable,
        reason: rec.reason,
        at: rec.at
    });
    return rec;
}

/** The latest unacknowledged tear, or null. Reads the journal (cross-process)
 * so a health probe in a second process sees what the first one recorded. */
function tamperStatus() {
    const journal = _readTamperJournal();
    const records = journal.records || [];
    const last = records.length ? records[records.length - 1] : null;
    if (!last || last.kind !== 'tamper') {
        return { tampered: false, unreadable: journal.unreadable || null, journalUnwritable: _journalUnwritable, count: records.filter(r => r.kind === 'tamper').length };
    }
    return {
        tampered: true,
        unreadable: journal.unreadable || null,
        journalUnwritable: _journalUnwritable,
        count: records.filter(r => r.kind === 'tamper').length,
        at: last.at,
        file: last.file,
        bytes: last.bytes,
        salvagedEntries: last.salvagedEntries,
        evidence: last.evidence,
        recoverable: last.recoverable,
        reason: last.reason,
        hash: last.hash
    };
}

/** Acknowledge the latest tear. The acknowledgement is a journal record, so
 * the fact that someone looked at it is itself evidence. */
function acknowledgeTamper(by) {
    const st = tamperStatus();
    if (!st.tampered) return { acknowledged: false, reason: 'nothing-to-acknowledge' };
    const rec = _appendTamperRecord({ kind: 'ack', by: by || 'operator', file: st.file, bytes: st.bytes, salvagedEntries: st.salvagedEntries });
    return { acknowledged: true, at: rec.at, by: rec.by, tamperAt: st.at };
}


function getLedger() {
    _checkRead();
    const key = _ledgerCacheKey();
    const fingerprint = _ledgerFingerprint();
    if (_ledgerCache.key === key && _ledgerCache.fingerprint === fingerprint && _ledgerCache.ledger) {
        return _ledgerCache.ledger;
    }
    // (storage migration: read() returns null when missing - same contract as
    // the old existsSync check)
    const content = _getLedgerStore().read(_ledgerRel());
    let ledger;
    if (!content) {
        // (round 355, T1077) A null read means ABSENT only when the path is
        // absent. `FileStorage.read` answers null for a directory too (the
        // Files-UI fix), so a `.audit.json` that exists and answers no content
        // - a directory, an unreadable file - used to read as an EMPTY ledger:
        // measured, the posture report printed "verdict BLIND, rows 0" and
        // exited 0, which is the difference between "nothing happened" and
        // "the evidence is gone". A present-but-unreadable trail is a refusal
        // (round 185d's law: ask `has()` before calling a null read absent).
        // An ungated existence probe: `store.has()` runs the capability gate,
        // which prints its one-time "sandbox is not configured" advisory and
        // latches it, so a boot-time ledger read would spend the operator's
        // advisory before their own command. `readdirSync` is the existing
        // primitive (no new fs call site, no gate) and answers [] for a
        // missing directory.
        let present = false;
        try {
            const store = _getLedgerStore();
            const full = path.join(store.basePath, _ledgerRel());
            present = require('./primitives').readdirSync(path.dirname(full)).includes(path.basename(full));
        } catch (e) { present = false; }
        if (present) {
            throw new errors.VantError(
                'the audit ledger exists at ' + _ledgerRel() + ' but could not be read as a ledger (a directory or an unreadable file) - refusing to report an empty trail',
                { code: 'E_AUDIT_LEDGER_CORRUPT', retryable: false });
        }
        ledger = { version: VERSION, entries: [] };
    } else {
        // (2026-12-04) A ledger that would not parse was answered as an EMPTY
        // one, so the next log() saved a fresh ledger over it: measured, a
        // 47-byte torn file became a 191-byte file holding only the new row,
        // and the trail it held was gone with no error anywhere. An unreadable
        // trail is a refusal, never an absence.
        try {
            ledger = JSON.parse(content);
        } catch (e) {
            _emit('audit:corrupt', { file: key, bytes: content.length, error: e.message, timestamp: Date.now() });
            // (round-21) salvage the intact prefix instead of dead-ending.
            // The old shape threw without a repair path, so the ledger stayed
            // unreadable forever (a 100 000-byte cut from the transform gather
            // slice, fixed the same round). A ledger with a usable prefix is
            // RECOVERED: the leading rows and their chain are real, and the
            // next append writes a valid file. Unrecoverable heads still
            // refuse typed - never an empty ledger.
            const salvaged = _salvageLedger(content);
            if (!salvaged) {
                // (round 54) an unrecoverable tear is the loudest case: record
                // it before refusing, so the refusal leaves evidence too.
                if (!_tearAlreadyRecorded(e.message, key, content.length)) {
                    _recordTamper({
                        file: key,
                        bytes: content.length,
                        salvagedEntries: 0,
                        evidence: _preserveCorruptLedger(key),
                        recoverable: false,
                        reason: e.message
                    });
                }
                throw new errors.VantError(
                    'audit ledger is unreadable (' + content.length + ' bytes at ' + key + '): ' + e.message +
                    ' - refusing to overwrite it; move it aside to start a new trail, or call' +
                    " audit.recoverLedger() to quarantine it (the bytes are kept as .corrupt-* evidence)",
                    { code: 'E_AUDIT_LEDGER_CORRUPT', retryable: false });
            }
            const repeat = _tearAlreadyRecorded(e.message, key, content.length);
            const evidence = repeat ? null : _preserveCorruptLedger(key);
            if (!repeat) {
                _emit('audit:salvaged', {
                    file: key,
                    salvagedEntries: salvaged.entries.length,
                    bytes: content.length,
                    evidence,
                    timestamp: Date.now()
                });
                _recordTamper({
                    file: key,
                    bytes: content.length,
                    salvagedEntries: salvaged.entries.length,
                    evidence,
                    recoverable: true,
                    reason: e.message
                });
            }
            ledger = { version: VERSION, entries: salvaged.entries };
            _ledgerCache = { key, fingerprint, ledger };
            return ledger;
        }
        if (!ledger || typeof ledger !== 'object' || !Array.isArray(ledger.entries)) {
            _emit('audit:corrupt', { file: key, bytes: content.length, error: 'no entries array', timestamp: Date.now() });
            throw new errors.VantError(
                'audit ledger has no entries array (' + key + ') - refusing to overwrite it',
                { code: 'E_AUDIT_LEDGER_CORRUPT', retryable: false });
        }
    }
    _ledgerCache = { key, fingerprint, ledger };
    return ledger;
}

function saveLedger(data) {
    _checkWrite();
    // (T1185-VANT-C0RPB) A malformed explicit audit-head secret fails closed
    // BEFORE the ledger moves: never silently fall back to the bearer-token
    // secret and never append rows with an unsigned or downgraded anchor.
    const anchorKey = _anchorKey();
    if (anchorKey.invalid) throw _invalidAnchorKey(anchorKey);
    // (round 54) CRASH-SAFE WRITE, and the reason it is stated here: the ledger
    // is a whole-file rewrite, so an in-place write interrupted by a crash left
    // a torn file (measured in this workspace: a restart mid-write produced a
    // ledger whose envelope was gone, and every later log() refused until a
    // human moved it). FileStorage.write is atomicWrite: fsync the temp, then
    // rename. A kill at any point therefore leaves the PREVIOUS complete ledger
    // (or no file), never a half-written one. tests/audit-round54-auditcrash
    // pins that property by killing a logging child and re-reading.
    // Compact JSON: the ledger is rewritten per append, so indentation only
    // inflated every decrypt/parse/stringify/write on the hot path.
    _getLedgerStore().write(_ledgerRel(), JSON.stringify(data), { salt: _auditSalt(), mode: 0o600 });
    // (round 59) The anchor moves with the trail: the ledger first (the rows
    // are the evidence), then the head that makes a later cut visible. A crash
    // between the two leaves a chained ledger with no anchor, which verify()
    // reports as `anchorMissing` rather than a pass - and the next append heals
    // it, so the window is self-correcting.
    const head = _writeHead(data, anchorKey);
    // (#593) ... and the offsite copy, when the operator configured one.
    _publishAnchor(head);
    // Keep the cache honest after our own write: the on-disk mtime changed,
    // so re-fingerprint and re-seat; the NEXT fingerprint check still hits.
    _ledgerCache = { key: _ledgerCacheKey(), fingerprint: _ledgerFingerprint(), ledger: data };
}

/**
 * (round 54) Explicit recovery for a ledger that no longer has a usable
 * prefix.
 *
 * The reader's refusal is right - an unreadable trail must never be silently
 * replaced - but it was also a dead end: after a crash tore the FIRST entry,
 * every later log() threw, so the audit trail (and every surface that reads
 * it) stayed down until a human moved the file. This is the repair path the
 * refusal names. It is EXPLICIT on purpose (never automatic):
 *   - the torn bytes are copied to `.corrupt-<ts>` evidence FIRST;
 *   - the fresh ledger's first row is `audit:ledger-quarantined`, naming the
 *     evidence path, the discarded byte count and the parse error, so the
 *     break in the chain is visible in the trail itself;
 *   - a ledger that is readable, or whose tail is salvageable by the next
 *     log(), is NOT touched (`reason: 'readable' | 'salvageable'`) - recovery
 *     is for the unrecoverable case only.
 *
 * @returns {{recovered:boolean, reason:string, entries:number, evidence?:string|null, quarantinedBytes?:number}}
 */
function recoverLedger(opts = {}) {
    _checkWrite();
    const key = _ledgerCacheKey();
    const content = _getLedgerStore().read(_ledgerRel());
    if (!content) return { recovered: false, reason: 'absent', entries: 0 };

    let reason = 'unreadable';
    try {
        const parsed = JSON.parse(content);
        if (parsed && typeof parsed === 'object' && Array.isArray(parsed.entries)) {
            return { recovered: false, reason: 'readable', entries: parsed.entries.length };
        }
        reason = 'no_entries_array';
    } catch (e) {
        reason = e.message;
    }
    // A salvageable prefix heals itself on the next log(); do not throw its
    // tail away to "fix" something that is not broken. `force` opts out.
    if (opts.force !== true) {
        const salvaged = _salvageLedger(content);
        if (salvaged) {
            return { recovered: false, reason: 'salvageable', entries: salvaged.entries.length };
        }
    }

    const evidence = _preserveCorruptLedger(key);
    if (!evidence) {
        // No evidence copy means the torn bytes would be lost by the rewrite.
        // Refuse, naming why, rather than trade the trail for a writable file.
        throw new errors.VantError(
            'audit ledger cannot be quarantined (' + key + '): its bytes could not be copied as evidence',
            { code: 'E_AUDIT_LEDGER_CORRUPT', retryable: true });
    }
    const marker = {
        timestamp: new Date().toISOString(),
        action: 'audit:ledger-quarantined',
        data: { evidence, bytes: content.length, reason },
        hash: ''
    };
    marker.hash = hashEntry(marker);
    const fresh = { version: VERSION, entries: [marker] };
    saveLedger(fresh);
    _emit('audit:recovered', {
        file: key, evidence, quarantinedBytes: content.length, reason, timestamp: Date.now()
    });
    return { recovered: true, reason, entries: 1, evidence, quarantinedBytes: content.length };
}

// (Wave C) internal entry-chain digest via the canonical hashing module
// (lib/hash.js) — same sha256 over the same JSON bytes, 16-hex prefix.
function hashEntry(entry) {
    const hashlib = require('./hash');
    // (round 59) A chained row's digest covers its position and its
    // predecessor, so deleting, reordering or splicing a row breaks the link
    // that follows it. Legacy rows carry neither field and keep the original
    // four-key digest - an upgrade must not invalidate an existing trail.
    const canon = { timestamp: entry.timestamp, action: entry.action, data: entry.data };
    if (Number.isFinite(entry.seq)) canon.seq = entry.seq;
    if (typeof entry.prev === 'string' || entry.prev === null) canon.prev = entry.prev;
    canon.hash = '';
    return hashlib.sha256H().update(JSON.stringify(canon)).digest('hex').substring(0, 16);
}

// (round 59) THE HEAD ANCHOR. A per-row digest answers "does this row match
// itself"; it cannot answer "is this row still here". Measured before this
// landed: deleting a MIDDLE row from .audit.json left verify() at
// valid:true / tampered:false and healthCheck() at status:'ok' - the evidence
// substrate for every conformance claim was editable with an editor and
// reported healthy. The anchor is the smallest durable fact that makes a cut
// visible: where the trail ended, and how many rows it had. It lives in its
// own file so truncating the ledger alone cannot lower it.
const HEAD_FILE = '.audit-head.json';

function _headRel() {
    return path.relative(_auditModelRoot, path.join(_getModelsPath(), HEAD_FILE));
}

function _anchorKey() {
    // Only an EXPLICIT operator secret: a per-process generated key could not
    // verify another process's anchor (the round-57 ephemeral-token trap).
    // Prefer the dedicated VANT_AUDIT_HEAD_SECRET (ADR 0007 key separation);
    // when it is absent a valid VANT_TOKEN_SECRET keeps legacy anchors working.
    const resolved = require('./keys').resolveAuditHeadSecret(process.env);
    if (resolved.invalid || resolved.secret === null) return resolved;
    const s = resolved.secret;
    // The documented floor stays explicit at this call site too: any secret
    // used for the head MAC must be a string of at least 16 characters.
    if (typeof s === 'string' && s.length >= 16) return resolved;
    return {
        secret: null,
        source: resolved.source,
        shared: false,
        invalid: true,
        reason: 'VANT_AUDIT_HEAD_SECRET must be a non-empty string of at least 16 characters'
    };
}

function _invalidAnchorKey(info) {
    return new errors.VantError(
        'audit anchor: ' + info.reason + ' — refusing to sign or verify with a malformed audit-head key',
        { code: errors.CODES.ENCRYPT_KEY_INVALID, retryable: false, details: { env: 'VANT_AUDIT_HEAD_SECRET' } });
}

function _headPayload(ledger) {
    const entries = ledger.entries || [];
    const last = entries.length ? entries[entries.length - 1] : null;
    const seq = last && Number.isFinite(last.seq) ? last.seq : 0;
    return {
        version: VERSION,
        seq,
        hash: last && typeof last.hash === 'string' ? last.hash : null,
        count: entries.length,
        at: new Date().toISOString()
    };
}

function _writeHead(ledger, key = _anchorKey()) {
    const payload = _headPayload(ledger);
    const record = Object.assign({}, payload);
    if (key.invalid) throw _invalidAnchorKey(key);
    const secret = key.secret;
    if (secret) {
        // (round 78) hmacSign(data, key). This call had the two swapped, so the
        // MAC was keyed on the PUBLIC payload with the secret as the message: a
        // low-entropy secret could be tested offline against one anchor record.
        // The order is part of the wire now, and readHead() still accepts a
        // legacy record so an upgrade does not cry forgery.
        try { record.mac = require('./encrypt').hmacSign(JSON.stringify(payload), secret); }
        catch (e) { record.mac = null; }
    }
    try { _getLedgerStore().write(_headRel(), JSON.stringify(record, null, 2), { salt: _auditSalt(), mode: 0o600 }); return record; }
    catch (e) {
        _emit('audit:anchor-unwritable', { reason: e && e.message ? e.message : String(e) });
        return null;
    }
}

// (#593) The local anchor above lives in the SAME brain directory as the
// ledger, so a writer who can edit the brain can cut the tail and lower the
// anchor to match. The offsite sink carries the same head to a directory the
// operator chooses; when it is configured, verify() compares against it. A
// sink failure must never fail the append (the rows are the evidence), so the
// publish is best-effort and its refusal is emitted, never swallowed silently.
let _auditAnchor = null;
function _getAuditAnchor() {
    if (!_auditAnchor) _auditAnchor = require('./audit-anchor');
    return _auditAnchor;
}

function _publishAnchor(head) {
    if (!head) return null;
    let anchor;
    try { anchor = _getAuditAnchor(); } catch (e) { return null; }
    if (!anchor.configured().configured) return null;
    try {
        const res = anchor.publish(head, { brainPath: _getModelsPath() });
        if (res && res.published > 0) {
            _emit('audit:anchored', { seq: head.seq, sinks: res.published, at: head.at });
        }
        return res;
    } catch (e) {
        _emit('audit:anchor-refused', {
            reason: e && e.message ? e.message : String(e),
            code: e && e.code ? e.code : null
        });
        return null;
    }
}

// (#700) THE ALARM. A verification that NAMES an offsite disagreement and
// writes nothing is a status, not an alarm: measured on this tree, a trail cut
// and re-anchored locally while an offsite head stood answered
// `offsiteTruncated: true` / health `degraded`, and the tamper journal stayed
// empty - `tamperStatus().tampered` was false, so no operator surface and no
// subscriber ever heard a critical `security:tamper`. The offsite head is the
// one fact a brain-directory rewrite cannot lower, so its disagreement is the
// same class of event as a tear and rides the same surface: one journal row
// plus the critical event, naming BOTH heads. A repeat verification of the
// same disagreement does not append a second row (the journal's own hash
// covers the reason, so suppressing the row by editing it breaks the chain).
function _alarmOffsiteDisagreement(offsite, lastSeq) {
    if (!offsite || offsite.configured !== true) return null;
    const cut = offsite.truncated === true;
    const forged = offsite.forged === true;
    if (!cut && !forged) return null;
    const local = Number.isFinite(lastSeq) ? lastSeq : 0;
    const published = Number.isFinite(offsite.seq) ? offsite.seq : 0;
    const publishedAt = offsite.at ? ' (published ' + offsite.at + ')' : '';
    const reason = cut
        ? 'offsite anchor disagreement: the ledger ends at seq ' + local + ', the offsite head is seq ' +
            published + publishedAt + ' - ' + (published - local) + ' row(s) are missing from the brain'
        : 'offsite anchor disagreement: the offsite head seq ' + published + publishedAt +
            ' fails its signature, the ledger ends at seq ' + local;
    // Cross-process dedupe: the journal is read fresh, so a second verifier
    // sees the row the first one wrote. Only the LAST record can match, which
    // is enough - an acknowledgement is a new record and a persisting
    // disagreement deserves a new alarm after it.
    const st = tamperStatus();
    if (st.tampered === true && st.reason === reason) return null;
    return _recordTamper({
        kind: 'tamper',
        file: _getLedgerFile(),
        bytes: 0,
        salvagedEntries: local,
        recoverable: true,
        reason,
        evidence: null
    });
}

function readHead() {
    try {
        const raw = _getLedgerStore().read(_headRel());
        if (!raw) return null;
        const rec = JSON.parse(raw);
        if (!rec || typeof rec !== 'object') return null;
        const key = _anchorKey();
        let verified = null; // unverifiable without a secret - reported honestly
        let legacyMac = false;
        if (key.invalid) {
            // (T1185-VANT-C0RPB) An explicit malformed audit-head secret is a
            // configuration fault, not a pass: fail closed as forged and name
            // the fault without echoing the secret.
            verified = false;
        } else if (key.secret) {
            const secret = key.secret;
            if (typeof rec.mac !== 'string' || rec.mac.length === 0) {
                // (open-gap) A signing secret is configured, so every anchor
                // this install writes carries a MAC. An unsigned record is a
                // downgrade: accepting it as "unverifiable" would let a writer
                // replace a signed head with a lower unsigned one and hide a
                // tail cut. Fail closed and let callers treat it as forged.
                verified = false;
            } else {
                const payload = { version: rec.version, seq: rec.seq, hash: rec.hash, count: rec.count, at: rec.at };
                const body = JSON.stringify(payload);
                const enc = require('./encrypt');
                verified = enc.hmacVerify(body, secret, rec.mac) === true;
                // A record written before the round-78 order fix can only be
                // checked the old way. It is authentic evidence, just created under
                // the weak keying; say so instead of reading it as forged.
                if (!verified && enc.hmacVerify(secret, body, rec.mac) === true) {
                    verified = true;
                    legacyMac = true;
                }
            }
        }
        return {
            present: true,
            seq: Number.isFinite(rec.seq) ? rec.seq : 0,
            hash: typeof rec.hash === 'string' ? rec.hash : null,
            count: Number.isFinite(rec.count) ? rec.count : null,
            at: rec.at || null,
            verified,
            keySource: key.source,
            sharedKey: key.shared === true,
            ...(key.invalid ? { keyInvalid: true, keyError: key.reason } : {}),
            ...(legacyMac ? { legacyMac: true } : {})
        };
    } catch (e) {
        return null;
    }
}

/**
 * (T1195-VANT-7G5NQ) Verify one anchor record's MAC under a supplied secret,
 * accepting the current order and the legacy round-78 order. Returns
 * `{ valid, legacyOrder }`; no secret material is returned or logged.
 */
function _verifyAnchorRecordMac(rec, secret) {
    if (!rec || typeof rec !== 'object' || typeof rec.mac !== 'string' || !rec.mac) {
        return { valid: false, legacyOrder: false };
    }
    if (typeof secret !== 'string' || secret.length < 16) return { valid: false, legacyOrder: false };
    const payload = { version: rec.version, seq: rec.seq, hash: rec.hash, count: rec.count, at: rec.at };
    const body = JSON.stringify(payload);
    const enc = require('./encrypt');
    if (enc.hmacVerify(body, secret, rec.mac) === true) return { valid: true, legacyOrder: false };
    if (enc.hmacVerify(secret, body, rec.mac) === true) return { valid: true, legacyOrder: true };
    return { valid: false, legacyOrder: false };
}

/**
 * The rows-vs-digests law, shared by `reanchorHead()` and `adoptKeylessHead()`
 * so a re-anchor and an adoption cannot disagree about what "verifies" means.
 *
 * Returns the indexes of rows whose digest no longer matches, whose chain link
 * is broken, or which are not objects at all. An empty array means every row
 * still proves itself and its predecessor.
 *
 * @param {Array} entries
 * @returns {number[]}
 */
function _badRowIndexes(entries) {
    const badRows = [];
    for (let i = 0; i < entries.length; i++) {
        const row = entries[i];
        if (!row || typeof row !== 'object') { badRows.push(i); continue; }
        if (typeof row.hash === 'string' && _HASH_SHAPE.test(row.hash) && hashEntry(row) !== row.hash) {
            badRows.push(i);
            continue;
        }
        if (i > 0 && Number.isFinite(row.seq) && Number.isFinite(entries[i - 1].seq)) {
            if (row.seq !== entries[i - 1].seq + 1 || row.prev !== entries[i - 1].hash) badRows.push(i);
        }
    }
    return badRows;
}

/**
 * (T1267-VANT-XJP6T) Adopt a head anchor that was written BEFORE any
 * audit-head key existed.
 *
 * THE TRAP: a fresh checkout has no `VANT_AUDIT_HEAD_SECRET`, and an audited
 * write still writes the ledger and its head anchor — with no MAC, because
 * there is nothing to sign with. `vant qc` is the write the CLI banner
 * advertises ("Start here"), so running the battery before `vant init` is the
 * ordinary way to land in this state. `vant init` then mints the key, and from
 * that moment `readHead()` must treat an unsigned anchor as a DOWNGRADE (an
 * attacker could otherwise replace a signed head with a lower unsigned one and
 * hide a tail cut). So the install answered `anchorForged: true`: `verify()`
 * failed, doctor's `audit-chain` row failed CRITICAL, and
 * `reanchorHead()` refused — it proves an old head by its old MAC and this one
 * has none. The reported reason ("the ledger does not match its digests") was
 * wrong too: every row still matched.
 *
 * THE RULE: only one moment can tell "written before the key" from "forged" —
 * the moment the key is introduced. `vant init` is that moment, so it is the
 * only caller. Nothing is weakened by adopting an anchor then: a trail written
 * with no key was never verifiable (`readHead()` reported `verified: null`), so
 * there is no guarantee to preserve. Once the key exists every anchor write
 * signs, and this function refuses — a MAC that fails is forged, and a MAC that
 * verifies means there is nothing to adopt.
 *
 * Every condition below must hold, or this reports a reason and writes nothing:
 *   - a usable dedicated VANT_AUDIT_HEAD_SECRET is configured;
 *   - the anchor carries NO mac at all (present-but-wrong is forged: refuse);
 *   - the anchor's version/seq/hash/count equal the current ledger head (a cut
 *     or a mismatch is exactly what an anchor exists to catch: refuse);
 *   - every ledger row still matches its digest and its chain link.
 *
 * @returns {{adopted:boolean, reason:string, seq:?number, hash:?string, count:?number, auditRow?:object}}
 */
function adoptKeylessHead() {
    _checkWrite();
    const keys = require('./keys');
    const resolved = keys.resolveAuditHeadSecret({
        VANT_AUDIT_HEAD_SECRET: process.env.VANT_AUDIT_HEAD_SECRET,
        VANT_TOKEN_SECRET: process.env.VANT_TOKEN_SECRET,
        VANT_AUDIT_HEAD_REQUIRE_DEDICATED: '1'
    });
    if (resolved.invalid || !resolved.secret || resolved.source !== 'audit-head') {
        return { adopted: false, reason: resolved.reason || 'no dedicated VANT_AUDIT_HEAD_SECRET is configured', seq: null };
    }
    // Same separation rule `reanchorHead()` enforces: signing with the shared
    // token key would mint a head the (strict) boot refuses to verify later.
    if (typeof process.env.VANT_TOKEN_SECRET === 'string' && process.env.VANT_TOKEN_SECRET === resolved.secret) {
        return { adopted: false, reason: 'VANT_AUDIT_HEAD_SECRET equals VANT_TOKEN_SECRET - use a distinct audit-head key', seq: null };
    }
    const keyObj = { secret: resolved.secret, source: 'audit-head', shared: false, invalid: false, strict: true };
    // A pre-key trail can also be PLAINTEXT while the install now demands
    // encryption at rest (a fresh install turns the posture on and the write
    // that landed first left the ledger and head in the clear). That is a
    // different remedy - seal the trail, then adopt - so it gets its own typed
    // answer instead of prose the caller would have to pattern-match.
    const plaintextRefusal = (e) => !!(e && e.code === 'STORAGE_BRAIN_PLAINTEXT_MIGRATION_REQUIRED');
    const result = _withLedgerLock(() => {
        let rawHead = null;
        try {
            rawHead = _getLedgerStore().read(_headRel());
        } catch (e) {
            if (plaintextRefusal(e)) {
                return { adopted: false, blocked: 'plaintext-at-rest', reason: (e && e.message) || String(e), seq: null };
            }
            return { adopted: false, reason: 'the audit head anchor is unreadable: ' + ((e && e.message) || e), seq: null };
        }
        if (!rawHead) return { adopted: false, skip: true, reason: 'no audit head anchor exists', seq: null };
        let rec;
        try {
            rec = JSON.parse(rawHead);
        } catch (e) {
            return { adopted: false, reason: 'the audit head anchor is not readable JSON', seq: null };
        }
        if (!rec || typeof rec !== 'object' || rec.version !== VERSION || !Number.isFinite(rec.seq)) {
            return { adopted: false, reason: 'the audit head anchor has an invalid shape', seq: null };
        }
        if (typeof rec.mac === 'string' && rec.mac.length > 0) {
            const signed = _verifyAnchorRecordMac(rec, resolved.secret);
            return {
                adopted: false,
                skip: signed.valid,
                reason: signed.valid
                    ? 'the audit head anchor is already signed (nothing to adopt)'
                    : 'the audit head anchor carries a MAC that does not verify — refusing to adopt a forged anchor',
                seq: rec.seq
            };
        }
        let ledger;
        try {
            ledger = _reloadLedger();
        } catch (e) {
            if (plaintextRefusal(e)) {
                return { adopted: false, blocked: 'plaintext-at-rest', reason: (e && e.message) || String(e), seq: rec.seq };
            }
            return { adopted: false, reason: 'the audit ledger could not be read: ' + ((e && e.message) || e), seq: rec.seq };
        }
        const entries = Array.isArray(ledger.entries) ? ledger.entries : [];
        const badRows = _badRowIndexes(entries);
        if (badRows.length > 0) {
            return { adopted: false, reason: 'the audit ledger does not verify (' + badRows.length + ' bad row(s))', seq: rec.seq };
        }
        const want = _headPayload(ledger);
        if (rec.seq !== want.seq || rec.hash !== want.hash || rec.count !== want.count) {
            return {
                adopted: false,
                reason: 'the audit head anchor does not match the ledger head (anchor seq ' + rec.seq + ', ledger seq ' + want.seq + ')',
                seq: rec.seq
            };
        }
        const written = _writeHead(ledger, keyObj);
        if (!written || typeof written.mac !== 'string' || !written.mac) {
            return { adopted: false, reason: 'the signed audit head anchor could not be written', seq: rec.seq };
        }
        return { adopted: true, reason: 'the audit head anchor carried no MAC (it predates the audit-head key)', seq: written.seq, hash: written.hash, count: written.count };
    });
    if (result.adopted) {
        const row = log('audit:head-keyless-adopted', {
            seq: result.seq,
            hash: result.hash,
            count: result.count,
            keySource: 'audit-head'
        });
        result.auditRow = { seq: row.seq, action: row.action };
        _emit('audit:head-keyless-adopted', { seq: result.seq, auditSeq: row.seq });
    }
    return result;
}

/**
 * (T1195-VANT-7G5NQ) Re-anchor a legacy token-MAC audit head under the
 * dedicated VANT_AUDIT_HEAD_SECRET (and rewrite legacy offsite sink records
 * the same way). Validation happens before any write: the ledger rows and
 * chain, the anchor-to-ledger binding and the old anchor MAC must all hold.
 * A rerun with the dedicated key already in place changes nothing.
 *
 * A keyless anchor (no `mac` at all) is NOT re-anchored here: this verb proves
 * the old head by its old MAC, and a head that predates every key has none. An
 * install that reaches that state is adopted by `vant init`, the one process
 * that knows the key did not exist a moment ago — see `adoptKeylessHead()`.
 *
 * @returns {{ok:boolean, migrated:boolean, alreadyMigrated:boolean, seq:number|null, hash:string|null, count:number|null, offsite:object, auditRow?:object}}
 */
function reanchorHead() {
    _checkWrite();
    const keys = require('./keys');
    const policy = keys.auditHeadRequireDedicated(process.env);
    if (policy.invalid) {
        throw new errors.VantError(
            'audit head reanchor: ' + policy.reason,
            { code: errors.CODES.ENCRYPT_KEY_INVALID, retryable: false, details: { env: keys.AUDIT_HEAD_REQUIRE_DEDICATED_ENV } });
    }
    const dedicatedRaw = process.env.VANT_AUDIT_HEAD_SECRET;
    const tokenRaw = process.env.VANT_TOKEN_SECRET;
    const resolved = keys.resolveAuditHeadSecret({
        VANT_AUDIT_HEAD_SECRET: dedicatedRaw,
        VANT_TOKEN_SECRET: tokenRaw,
        VANT_AUDIT_HEAD_REQUIRE_DEDICATED: '1'
    });
    if (resolved.invalid || !resolved.secret || resolved.source !== 'audit-head') {
        throw new errors.VantError(
            'audit head reanchor: ' + (resolved.reason || 'a valid dedicated VANT_AUDIT_HEAD_SECRET is required'),
            { code: errors.CODES.ENCRYPT_KEY_INVALID, retryable: false, details: { env: 'VANT_AUDIT_HEAD_SECRET' } });
    }
    const dedicated = resolved.secret;
    const token = typeof tokenRaw === 'string' && tokenRaw.length >= 16 ? tokenRaw : null;
    if (token && token === dedicated) {
        throw new errors.VantError(
            'audit head reanchor: VANT_AUDIT_HEAD_SECRET equals VANT_TOKEN_SECRET — use a distinct audit-head key',
            { code: errors.CODES.ENCRYPT_KEY_INVALID, retryable: false, details: { env: 'VANT_AUDIT_HEAD_SECRET' } });
    }
    const keyObj = { secret: dedicated, source: 'audit-head', shared: false, invalid: false, strict: true };
    let oldOrder = false;
    const result = _withLedgerLock(() => {
        const ledger = _reloadLedger();
        const entries = Array.isArray(ledger.entries) ? ledger.entries : [];
        const badRows = _badRowIndexes(entries);
        if (badRows.length > 0) {
            throw new errors.VantError(
                'audit head reanchor: the audit ledger does not verify (' + badRows.length + ' bad row(s)) — refusing to re-anchor an unverified trail',
                { code: 'E_AUDIT_LEDGER_CORRUPT', retryable: false, details: { badRows: badRows.slice(0, 20) } });
        }
        let rawHead = null;
        try {
            rawHead = _getLedgerStore().read(_headRel());
        } catch (e) {
            throw new errors.VantError(
                'audit head reanchor: the audit head anchor is unreadable: ' + ((e && e.message) || e),
                { code: 'E_AUDIT_LEDGER_CORRUPT', retryable: false });
        }
        if (!rawHead) {
            throw new errors.VantError(
                'audit head reanchor: no audit head anchor exists to re-anchor — let one audit write land first',
                { code: 'E_AUDIT_LEDGER_CORRUPT', retryable: false });
        }
        let rec;
        try {
            rec = JSON.parse(rawHead);
        } catch (e) {
            throw new errors.VantError(
                'audit head reanchor: the audit head anchor is not readable JSON — refusing to rewrite it',
                { code: 'E_AUDIT_LEDGER_CORRUPT', retryable: false });
        }
        if (!rec || typeof rec !== 'object' || rec.version !== VERSION || !Number.isFinite(rec.seq)) {
            throw new errors.VantError(
                'audit head reanchor: the audit head anchor has an invalid shape — refusing to rewrite it',
                { code: 'E_AUDIT_LEDGER_CORRUPT', retryable: false });
        }
        const want = _headPayload(ledger);
        if (rec.seq !== want.seq || rec.hash !== want.hash || rec.count !== want.count) {
            throw new errors.VantError(
                'audit head reanchor: the audit head anchor does not match the current ledger head (anchor seq '
                    + rec.seq + ', ledger seq ' + want.seq + ') — refusing to bless a cut or mismatch',
                { code: 'E_AUDIT_LEDGER_CORRUPT', retryable: false });
        }
        const byNew = _verifyAnchorRecordMac(rec, dedicated);
        if (!byNew.valid) {
            if (typeof rec.mac !== 'string' || rec.mac.length === 0) {
                // (T1267-VANT-XJP6T) A head with NO mac at all was written before
                // any audit-head key existed. This verb cannot prove such a head
                // (it checks the OLD mac and there is none), and blessing it here
                // on an operator's say-so would also bless a trail an attacker
                // truncated and re-headed, so it refuses and names the door that
                // can: `vant init` adopts a keyless anchor at the moment it
                // introduces the key.
                throw new errors.VantError(
                    'audit head reanchor: the existing anchor carries no MAC at all — it was written before any audit-head key existed '
                        + '(an audited write such as `vant qc` landed before `vant init`). This verb proves a head by its old MAC, so it '
                        + 'cannot bless this one; `vant init` adopts a keyless anchor when it introduces the audit-head key',
                    { code: 'E_AUDIT_LEDGER_CORRUPT', retryable: false, details: { keyless: true } });
            }
            if (!token) {
                throw new errors.VantError(
                    'audit head reanchor: the existing anchor does not verify under the dedicated key and VANT_TOKEN_SECRET is not usable, so its legacy MAC cannot be verified',
                    { code: errors.CODES.ENCRYPT_KEY_INVALID, retryable: false, details: { env: 'VANT_TOKEN_SECRET' } });
            }
            const byOld = _verifyAnchorRecordMac(rec, token);
            if (!byOld.valid) {
                throw new errors.VantError(
                    'audit head reanchor: the existing anchor verifies under neither the dedicated key nor the legacy VANT_TOKEN_SECRET — refusing to bless a forged anchor',
                    { code: 'E_AUDIT_LEDGER_CORRUPT', retryable: false });
            }
            oldOrder = byOld.legacyOrder;
        }
        const anchorMod = _getAuditAnchor();
        const offsitePre = anchorMod.reanchorLegacy({ previousSecret: token, key: keyObj, dryRun: true });
        if (!byNew.valid) {
            const payload = { version: rec.version, seq: rec.seq, hash: rec.hash, count: rec.count, at: rec.at };
            const mac = require('./encrypt').hmacSign(JSON.stringify(payload), dedicated);
            if (typeof mac !== 'string' || !mac) {
                throw new errors.VantError(
                    'audit head reanchor: the dedicated key could not sign the head anchor',
                    { code: errors.CODES.ENCRYPT_KEY_INVALID, retryable: false });
            }
            const next = Object.assign({}, payload, { mac, reanchoredAt: new Date().toISOString() });
            _getLedgerStore().write(_headRel(), JSON.stringify(next, null, 2), { mode: 0o600 });
        }
        let offsiteApplied = offsitePre;
        if (offsitePre && offsitePre.configured && offsitePre.migrated > 0) {
            offsiteApplied = anchorMod.reanchorLegacy({ previousSecret: token, key: keyObj, dryRun: false });
        }
        return {
            ok: true,
            migrated: !byNew.valid,
            alreadyMigrated: byNew.valid,
            seq: rec.seq,
            hash: rec.hash,
            count: rec.count,
            offsite: {
                configured: !!(offsiteApplied && offsiteApplied.configured),
                migrated: (offsiteApplied && offsiteApplied.migrated) || 0
            }
        };
    });
    if (result.migrated || result.offsite.migrated > 0) {
        const row = log('audit:head-reanchored', {
            from: result.alreadyMigrated ? 'already-dedicated' : (oldOrder ? 'token-legacy-order' : 'token'),
            to: 'audit-head',
            seq: result.seq,
            offsiteRecords: result.offsite.migrated
        });
        result.auditRow = { seq: row.seq, action: row.action };
        _emit('audit:head-reanchored', {
            seq: result.seq,
            offsiteRecords: result.offsite.migrated,
            auditSeq: row.seq
        });
    }
    return result;
}

// (2026-12-04) The ledger is a WHOLE-FILE rewrite (read, push, write) with no
// lock, so concurrent appenders lose each other's rows: measured, three child
// processes writing 40 rows each left 92 of 120 entries on disk and every one
// of them exited 0. Every mutating entry point now holds the audit ledger lock
// and re-reads INSIDE it, so a reader's cached copy can never be written back
// over a peer's newer file.
function _withLedgerLock(fn) {
    const lock = require('./lock');
    // (round 55) The wait must outlive the takeover window or a dead holder's
    // lock is unreclaimable by ONE call: takeover happens at staleMs + graceMs
    // (5000 + 2000 = 7000 here), and the old waitMs of 8000 was measured
    // against a staleMs of 10000 (12000 takeover) - so a log() arriving right
    // after a SIGKILL gave up at 8s and only a later retry landed ~12s on.
    // staleMs stays the module default; the wait now covers it with margin.
    const res = lock.withLockSync(lock.pathFor('audit', 'ledger'), fn, { staleMs: 5000, waitMs: 12000 });
    if (res && res.ok === false && res.aborted) {
        throw new errors.VantError(
            'audit ledger lock unavailable (' + (res.reason || 'held') + '): the entry was NOT recorded',
            { code: errors.CODES.LOCK_TIMEOUT, retryable: true });
    }
    return res;
}

function _reloadLedger() {
    _ledgerCache = { key: null, fingerprint: null, ledger: null };
    return getLedger();
}

/**
 * Before an append heals the trail forward, record any disagreement between
 * the local head anchor and the rows about to be extended: a cut shorter than
 * the anchor, or an anchor whose signature check failed. Without this, an
 * append overwrites the anchor and launders the evidence. Round 59 pinned the
 * cut half for log(); batch() and forged-anchor laundering were still open.
 */
function _guardHeadBeforeAppend(head, rows, lastSeq) {
    if (!head) return;
    if (head.verified === false) {
        _recordTamper({
            kind: 'tamper',
            file: _getLedgerFile(),
            bytes: 0,
            salvagedEntries: rows.length,
            recoverable: true,
            reason: 'audit head anchor failed its signature check before the append (seq ' +
                (Number.isFinite(head.seq) ? head.seq : 'unknown') + ')',
            evidence: null
        });
    }
    if (Number.isFinite(head.seq) && head.seq > lastSeq) {
        // kind 'tamper' on purpose: tamperStatus()/acknowledgeTamper() are
        // the one alarm surface an operator already has, and a cut is the
        // same class of event as a tear. The shape is named in the reason.
        _recordTamper({
            kind: 'tamper',
            file: _getLedgerFile(),
            bytes: 0,
            salvagedEntries: rows.length,
            recoverable: true,
            reason: 'ledger truncation: head ' + lastSeq + ' is behind the anchor ' + head.seq +
                ' (' + (head.seq - lastSeq) + ' row(s) removed)',
            evidence: null
        });
    }
}

function _requireAction(action, where) {
    if (typeof action === 'string' && action.length > 0) return action;
    // A non-string action is a CALL-SITE bug and the row it produced was
    // unfindable: lib/memory.js passed the whole payload as the action, so the
    // file holds {"type":"memory.write",...} as `action` and search({action})'
    // can never match it (measured: 0 hits for a row that exists). Refusing is
    // the only honest answer - the caller still holds the fact.
    throw new errors.VantError(
        where + ': audit action must be a non-empty string, got ' +
        (action === null ? 'null' : Array.isArray(action) ? 'array' : typeof action),
        { code: 'E_AUDIT_ACTION_INVALID', retryable: false });
}

/**
 * (vant#667, the open half) A ROW IS AN EXTRACT, NOT A COPY OF THE PAYLOAD.
 *
 * `data` was written exactly as the caller built it, so a token, an API key or a
 * whole envelope dump reached the one file this tree never rewrites - the same
 * bytes the logger already redacts on their way to stderr (vant#658) landed
 * verbatim in `.audit.json`. An erasure then could not take them back without
 * breaking the chain, which is the conflict #667 names.
 *
 * The payload is graded HERE, before the digest covers it, so the stored bytes
 * are the graded bytes and `verify()` stays honest about what the file holds.
 * Both row writers (`log` and `batch`) call this one function, so a module that
 * appends a row inherits the grade and there is nothing to opt into.
 *
 * Shape-based, not a classifier: a value that matches no credential shape still
 * lands (an email in a note field), and `docs/security/erasure.md` states that
 * residual. The redactor contracts to answer, never throw; if it ever did, the
 * row keeps a marker rather than the payload it could not grade - losing one
 * field is cheaper than copying an ungraded secret into a trail no one may edit.
 *
 * @param {string} action - the row's action, named in a refusal event
 * @param {*} payload - the caller's data
 * @returns {*} the graded payload
 */
/**
 * (vant#667) ONE exception to the grade, and the reason it exists.
 *
 * `lib/redact.js` runs an entropy heuristic (`high-entropy-token`) beside its
 * shape table. It is right for a log LINE: nothing proves what a 32+ character
 * blob is there. A ledger row is different - it names its own action, and the
 * blob sits under a field the module chose - so masking it removes evidence:
 * measured, a delegation row's `actor`, `agent` and `chain` all became
 * `[REDACTED:high-entropy-token]` and the row could no longer say who acted or
 * over which chain. A row that loses its identifiers proves nothing, so the run
 * the heuristic masked is restored in place, while every exact credential shape
 * (GitHub, AWS, Slack and Google tokens, a private-key block, a secret
 * assignment), every secret-named key and every home path stay masked.
 *
 * The residual follows: a long opaque secret that matches no exact shape is kept
 * in a row. It is stated in `docs/security/erasure.md` and pinned by E14's
 * opaque-identifier control.
 */
const ENTROPY_MARK = '[REDACTED:high-entropy-token]';

/** Put back exactly the run the entropy heuristic masked, keeping every other
 *  marker in place. The graded string is the original with matched runs replaced
 *  and every other character copied verbatim, so the literal chunks between
 *  markers still locate their position in the original: walk them in order and
 *  take the original text that sits in each marker's slot. */
function _restoreEntropy(original, graded) {
    if (typeof original !== 'string' || typeof graded !== 'string') return graded;
    if (graded.indexOf(ENTROPY_MARK) === -1) return graded;
    const parts = graded.split(ENTROPY_MARK);
    let out = '';
    let cursor = 0;
    for (let i = 0; i < parts.length; i++) {
        const chunk = parts[i];
        if (i > 0) {
            let end = original.length;
            if (chunk.length > 0) {
                const at = original.indexOf(chunk, cursor);
                end = at === -1 ? original.length : at;
            }
            out += original.slice(cursor, end);
            cursor = end;
        }
        out += chunk;
        cursor += chunk.length;
    }
    return out;
}

function _regrade(original, graded) {
    if (typeof graded !== 'string') {
        if (Array.isArray(graded) && Array.isArray(original)) {
            return graded.map((g, i) => _regrade(original[i], g));
        }
        if (graded && typeof graded === 'object' && original && typeof original === 'object'
            && !Array.isArray(original) && !Array.isArray(graded)) {
            const out = {};
            for (const key of Object.keys(graded)) out[key] = _regrade(original[key], graded[key]);
            return out;
        }
        return graded;
    }
    return _restoreEntropy(original, graded);
}

function _gradePayload(action, payload) {
    try {
        return _regrade(payload, redact.value(payload));
    } catch (e) {
        _emit('audit:redaction-failed', { action, reason: e && e.message ? e.message : String(e) });
        return { redaction: 'failed' };
    }
}

function log(action, data = {}) {
    const name = _requireAction(action, 'audit.log');
    // (vant#631) A payload that names its model gets a CHECKED provenance. The
    // strict shape lives inside `data`, which the row digest already covers, so
    // editing the model on disk breaks the chain like any other field. The
    // first version seen per provider is pinned; a later different version
    // appends a `model:drift` row BEFORE the row that revealed it. Writing the
    // drift row here (outside the lock) keeps the two rows ordered and avoids a
    // nested ledger lock. A malformed provenance throws typed, and no row lands.
    let payload = data;
    if (data && typeof data === 'object' && Object.prototype.hasOwnProperty.call(data, 'provenance')) {
        const provenance = require('./model-provenance');
        const observed = provenance.observe(data.provenance);
        payload = Object.assign({}, data, { provenance: observed.current });
        if (observed.drift) {
            const driftRow = {
                provider: observed.current.provider,
                previousVersion: observed.previous ? observed.previous.modelVersion : null,
                currentVersion: observed.current.modelVersion,
                previousModel: observed.previous ? observed.previous.model : null,
                currentModel: observed.current.model,
                previousPromptTemplateId: observed.previous && observed.previous.promptTemplateId !== undefined
                    ? observed.previous.promptTemplateId : null,
                currentPromptTemplateId: observed.current.promptTemplateId,
                revealedBy: name,
                source: observed.current.source
            };
            if (observed.current.attested === true) {
                driftRow.attested = true;
                driftRow.attestation = { alg: observed.current.attestation.alg, kid: observed.current.attestation.kid };
                if (observed.current.responseSha256) driftRow.responseSha256 = observed.current.responseSha256;
            }
            log('model:drift', driftRow);
        }
    }
    // (vant#667) the payload is graded before the row digest covers it - see
    // `_gradePayload` above for the law and the residual.
    const stored = _gradePayload(name, payload);
    return _withLedgerLock(() => {
        const ledger = _reloadLedger();
        const rows = ledger.entries || (ledger.entries = []);
        // (round 59) Appending after a cut must not launder it. The anchor
        // still names the old head, so the cut is recorded as evidence BEFORE
        // the new row overwrites the anchor with a longer one.
        const head = readHead();
        const lastRow = rows.length ? rows[rows.length - 1] : null;
        const lastSeq = lastRow && Number.isFinite(lastRow.seq) ? lastRow.seq : 0;
        _guardHeadBeforeAppend(head, rows, lastSeq);
        const prev = lastRow && typeof lastRow.hash === 'string' ? lastRow.hash : null;
        const entry = {
            timestamp: new Date().toISOString(),
            action: name,
            data: stored,
            seq: (lastRow && Number.isFinite(lastRow.seq) ? lastRow.seq : rows.length) + 1,
            prev,
            hash: ''
        };
        entry.hash = hashEntry(entry);
        rows.push(entry);
        // (pass 113) Cap at the write site - see LEDGER_MAX_ENTRIES above.
        _capLedger(ledger);
        saveLedger(ledger);
        return entry;
    });
}

function logHydrate(island) { return log('island:hydrate', { island }); }
function logStego(snapshot) { return log('stego:snapshot', { snapshot }); }
function logSync(target) { return log('raid:sync', { target }); }

// ==================== USER ACTIVITY (from audit-log.js) ====================
function logActivity(user, action, details = {}) {
    const entry = { timestamp: new Date().toISOString(), user, action, details, brain: _activityBrain() };
    _activity.push(entry);
    if (_activity.length > 10000) _activity.shift();
    return entry;
}

function query(filter = {}, userCtx) {
    if (userCtx) _checkRls(userCtx, '_audit:query');

    return _activityForActiveBrain().filter(e => {
        if (filter.user && e.user !== filter.user) return false;
        if (filter.action && e.action !== filter.action) return false;
        return true;
    });
}

function getUserActivity(user) { return _activityForActiveBrain().filter(e => e.user === user); }

function getActivityStats(userCtx) {
    if (userCtx) _checkRls(userCtx, '_audit:activity');

    const rows = _activityForActiveBrain();
    const now = Date.now();
    const active = rows.filter(e => now - new Date(e.timestamp).getTime() < 3600000);
    return { total: rows.length, lastHour: active.length, users: new Set(rows.map(e => e.user)).size };
}

// ==================== METRICS (from metrics.js) ====================
function increment(metric, value = 1, tags = []) {
    const key = metric + ':' + tags.join(',');
    _counters.set(key, (_counters.get(key) || 0) + value);
    _metrics.set(key, { metric, value: _counters.get(key), tags, timestamp: Date.now() });
}

function gauge(metric, value, tags = []) {
    const key = metric + ':' + tags.join(',');
    _gauges.set(key, value);
    _metrics.set(key, { metric, value, tags, timestamp: Date.now() });
}

function timing(metric, duration, tags = []) {
    const key = metric + ':' + tags.join(',');
    _metrics.set(key, { metric, value: duration, tags, timestamp: Date.now(), type: 'timing' });
}

function getStats(userCtx) {
    if (userCtx) _checkRls(userCtx, '_audit:stats');

    const stats = { counters: {}, gauges: {}, uptime: Date.now() - _metricsStart };
    for (const [k, v] of _counters) stats.counters[k] = v;
    for (const [k, v] of _gauges) stats.gauges[k] = v;
    return stats;
}

function clearMetrics() { _metrics.clear(); _counters.clear(); _gauges.clear(); _metricsStart = Date.now(); }

// Logger methods (merged from logger.js)
let _logLevel = null; // null = resolve from config on first use (setLevel wins)
let _resolvingLevel = false;
let _logFormat = 'text';
// (security round 56) Diagnostics go to STDERR, never stdout: stdout is the
// data channel. A `--json` command whose stdout carries one stray `[INFO]`
// line is unparseable, and an MCP stdio server uses stdout as its JSON-RPC
// wire - one breaker message there ends the client's session. `setOutput()`
// still overrides (bin/carrier.js pins stderr explicitly, which is now the
// default it was reaching for).
let _logOutput = process.stderr;

function setLevel(level) { _logLevel = level; }

// The declared `log.level` / VANT_LOG_LEVEL knob had NO reader: this module kept
// 'info' forever and only setLevel() could move it, so an operator asking for
// debug output got none. Resolve lazily (config requires this module, so the
// require cannot be static) with a recursion guard, like storage's WAL probe.
function _effectiveLevel() {
    if (_logLevel !== null) return _logLevel;
    if (_resolvingLevel) return 'info';
    _resolvingLevel = true;
    try {
        const cfg = require('./config');
        const level = typeof cfg.logLevel === 'function' ? cfg.logLevel() : null;
        if (typeof level === 'string' && _levels[level] !== undefined) {
            _logLevel = level;
            return level;
        }
    } catch (e) {
        // config unavailable: keep the default posture
    } finally {
        _resolvingLevel = false;
    }
    return 'info';
}
function setFormat(format) { _logFormat = format; }
function setOutput(output) { _logOutput = output; }

/**
 * CLI quiet default (wave v19): normal command output hides INFO diagnostics
 * such as the repeated `[BRAIN PIPELINE] OK` lines. `--verbose` and `--json`
 * keep the detail; an explicit VANT_LOG_LEVEL or non-default config level is
 * respected. WARN and ERROR still print.
 */
function quietUnlessDetailed(detailed) {
    if (detailed) return false;
    let configured = null;
    try {
        const cfg = require('./config');
        configured = typeof cfg.logLevel === 'function' ? cfg.logLevel() : null;
    } catch (e) { /* config unavailable: use the quiet default */ }
    const envLevel = typeof process.env.VANT_LOG_LEVEL === 'string'
        ? process.env.VANT_LOG_LEVEL.trim().toLowerCase() : '';
    const explicitEnv = ['debug', 'info', 'warn', 'error'].includes(envLevel);
    if (!explicitEnv && (!configured || configured === 'info')) {
        setLevel('warn');
        return true;
    }
    return false;
}

/**
 * (vant#658) Point the logger at a bounded, rotating file.
 *
 * The alternative was `setOutput(fs.createWriteStream(path))`, which grows
 * without limit and keeps no history. This sink holds the live file under
 * `maxBytes` (8 MiB default), keeps `maxFiles` rotated copies (5 default) and
 * deletes a copy older than `maxAgeDays` (14 default). A write that fails is
 * counted, never thrown into the caller.
 *
 * @param {string} file
 * @param {{maxBytes?: number, maxFiles?: number, maxAgeDays?: number}} [opts]
 * @returns {{write: Function, end: Function, bounds: Function, file: string}}
 */
function logFile(file, opts = {}) {
    const sink = redact.createRotatingLog(Object.assign({}, opts, { file }));
    _logOutput = sink;
    return sink;
}

const _levels = { debug: 0, info: 1, warn: 2, error: 3 };
function _shouldLog(level) {
    return _levels[level] >= _levels[_effectiveLevel()];
}

function debug(msg, data) {
    if (_shouldLog('debug')) _logOutput.write(redact.line('DEBUG', msg, data));
}
function info(msg, data) {
    if (_shouldLog('info')) {
        _logOutput.write(redact.line('INFO', msg, data));
        // Also emit to global event system - REDACTED: a subscriber may persist
        // the payload, and the bus is not a more trustworthy sink than the file.
        _emit('audit:info', { msg: redact.text(msg), data: data ? redact.value(data) : data, timestamp: Date.now() });
    }
}
function warn(msg, data, opts) {
    if (_shouldLog('warn')) {
        _logOutput.write(redact.line('WARN', msg, data, opts));
        _emit('audit:warn', { msg: redact.text(msg), data: data ? redact.value(data) : data, timestamp: Date.now() });
    }
}
function error(msg, data, opts) {
    if (_shouldLog('error')) {
        _logOutput.write(redact.line('ERROR', msg, data, opts));
        _emit('audit:error', { msg: redact.text(msg), data: data ? redact.value(data) : data, timestamp: Date.now() });
    }
}

// ==================== FRAMEWORK ====================
function getLayerStatus() {
    return {
        name: 'Audit', type: 'unified', enabled: true,
        state: { entries: getLedger().entries.length, metrics: _metrics.size, activity: _activityForActiveBrain().length, uptime: Date.now() - _metricsStart }
    };
}

function isOperationAllowed(_op) { return { allowed: true, layer: 'Audit' }; }
function getStatus() { return { enabled: true, entries: getLedger().entries.length }; }

// (pass 88 — prime #110) Contract drift: bin/validate.js reads
// {healthy, issues, entries} but this returned {status, entries} —
// `healthy` was always undefined, so EVERY `vant validate` took the
// failure branch and printed "✗ Issues:" with an empty list. Restore the
// validate contract (healthy/issues) alongside the old keys; health
// derives from ledger verification (verify() is permissive today — it
// returns valid:true — so healthy tracks that honestly).
function healthCheck() {
    const v = verify();
    const issues = [];
    if (!v.valid) {
        if (v.reason === 'ledger-unreadable') issues.push('ledger unreadable: ' + v.error);
        // (round 59) only when a DIGEST actually failed: a chain break or a cut
        // is not "0 entries do not match their digest", and saying so buries
        // the real reason under a misleading count.
        else if ((v.brokenTotal || 0) > 0) issues.push(v.brokenTotal + ' ledger entr(ies) do not match their stored digest');
    }
    // (round 54) a salvaged trail verifies clean by construction; the tear is
    // only visible in the tamper journal. It stays a degraded verdict until an
    // operator acknowledges it, so a break cannot pass as a healthy chain.
    // (round 59) A row that was removed is not a torn file - it verifies clean
    // row by row. It is still a broken trail, and it has to fail the same
    // surface the tear does.
    if (v.chain && v.chain.brokenTotal) {
        issues.push(v.chain.brokenTotal + ' audit row(s) do not follow their predecessor (a row was removed, reordered or spliced)');
    }
    if (v.truncated) {
        issues.push('audit trail is ' + v.missing + ' row(s) SHORT of its recorded head' +
            (v.anchor && v.anchor.at ? ' (anchor ' + v.anchor.at + ')' : ''));
    }
    if (v.anchorMissing) {
        issues.push('audit head anchor is missing for a chained trail (the anchor was deleted or a write was interrupted)');
    }
    if (v.anchorKeyInvalid) {
        issues.push('audit head anchor key is invalid: ' + ((v.anchor && v.anchor.keyError) || 'malformed VANT_AUDIT_HEAD_SECRET'));
    } else if (v.anchorForged) {
        issues.push('audit head anchor failed its signature check (the anchor was edited)');
    }
    // (#593) the offsite comparison is the one that survives a brain-directory
    // rewrite, so it must fail the same surface the local anchor does.
    // (#700) verify() also records it as a tamper (see
    // _alarmOffsiteDisagreement), so the disclosure below and the journal
    // cannot disagree about whether the install was told.
    if (v.offsite && v.offsite.configured) {
        if (v.offsiteTruncated) {
            issues.push('audit trail is ' + v.offsite.missingRows + ' row(s) SHORT of its OFFSITE anchor' +
                (v.offsite.at ? ' (published ' + v.offsite.at + ')' : '') +
                ' - the brain was edited, not only the local anchor');
        }
        if (v.offsiteForged) {
            issues.push('offsite audit anchor failed its signature check (the offsite copy was edited)');
        }
        if (v.offsiteMissing) {
            issues.push('offsite audit anchor is configured but holds no published head for a chained trail' +
                ' (' + (v.offsite.reason || 'no-head-published') + ')');
        }
    }
    if (v.tampered) {
        issues.push('audit trail was torn at ' + (v.tamper && v.tamper.at ? v.tamper.at : 'an unrecorded time') +
            (v.tamper && Number.isFinite(v.tamper.bytes) ? ' (' + v.tamper.bytes + ' bytes)' : '') +
            ' - unacknowledged; review the evidence, then audit.acknowledgeTamper(operator)');
    }
    const healthy = v.valid === true && v.tampered !== true;
    return {
        healthy,
        issues,
        status: healthy ? 'ok' : 'degraded',
        entries: v.entries,
        hashed: v.hashed,
        unverified: v.unverified,
        tampered: v.tampered === true,
        tamper: v.tamper || null
    };
}

// (2026-12-04) verify() answered `{ valid: true, entries: n }` unconditionally:
// it counted rows and never looked at one stored digest, so a ledger whose rows
// were rewritten on disk (measured: action and data replaced) reported a
// verified, HEALTHY trail. It recomputes each row now. A row carrying our
// digest shape (16 lowercase hex) must match; a row without one (a legacy row,
// a row a test seeded, a foreign writer) is counted as UNVERIFIED rather than
// fatal - the verdict names which of the two states it found instead of
// pretending either way.
const _HASH_SHAPE = /^[0-9a-f]{16}$/;
function _verifyNow() {
    let ledger;
    // getLedger(), not _reloadLedger(): the cache is keyed by the on-disk
    // fingerprint, so a writer's append is still re-read under the lock, while
    // an unchanged salvaged ledger is not re-salvaged (which would record a
    // fresh tamper on every verify and undo an operator's acknowledgement).
    try { ledger = getLedger(); }
    catch (e) {
        return { valid: false, entries: 0, hashed: 0, unverified: 0, broken: [], brokenTotal: 0, reason: 'ledger-unreadable', error: e.message };
    }
    const entries = ledger.entries || [];
    const broken = [];
    const chainBroken = [];
    let hashed = 0;
    let unverified = 0;
    let chained = 0;
    entries.forEach((e, i) => {
        if (!e || typeof e !== 'object') { broken.push({ index: i, reason: 'not-an-entry' }); return; }
        const stored = e.hash;
        if (typeof stored !== 'string' || !_HASH_SHAPE.test(stored)) { unverified++; return; }
        hashed++;
        if (Number.isFinite(e.seq)) chained++;
        const expected = hashEntry(e);
        if (expected !== stored) {
            broken.push({ index: i, action: typeof e.action === 'string' ? e.action : null, stored, expected });
        }
        // (round 59) the LINK: a row that names a predecessor must follow the
        // row that has it. The first present row is exempt - the ledger cap
        // drops the oldest rows, so its predecessor may be archived away.
        if (i > 0 && Number.isFinite(e.seq) && Number.isFinite(entries[i - 1].seq)) {
            const wantSeq = entries[i - 1].seq + 1;
            const wantPrev = entries[i - 1].hash;
            if (e.seq !== wantSeq || e.prev !== wantPrev) {
                chainBroken.push({
                    index: i,
                    action: typeof e.action === 'string' ? e.action : null,
                    seq: e.seq,
                    wantSeq,
                    prev: e.prev,
                    wantPrev
                });
            }
        }
    });
    const anchor = readHead();
    const lastSeq = entries.reduce((m, e) => (e && Number.isFinite(e.seq) && e.seq > m ? e.seq : m), 0);
    const truncated = !!(anchor && Number.isFinite(anchor.seq) && anchor.seq > lastSeq);
    // A chained trail ALWAYS has an anchor (saveLedger writes both). A chained
    // trail without one means the anchor was deleted - fail closed. A legacy
    // trail (no seq anywhere) is not held to a file it never had.
    const anchorMissing = chained > 0 && !anchor;
    const anchorKeyInvalid = !!(anchor && anchor.keyInvalid === true);
    const anchorForged = !!(anchor && anchor.verified === false);
    // (#593) the offsite answer: a head published outside the brain cannot be
    // lowered by editing the brain, so a cut plus a re-anchored .audit-head.json
    // is still visible here. Unconfigured installs keep the round-59 posture.
    let offsite = { configured: false, present: false, truncated: false, missing: false, forged: false };
    try {
        offsite = _getAuditAnchor().verifyAgainst({ lastSeq, chained: chained > 0 });
    } catch (e) {
        offsite = { configured: false, present: false, truncated: false, missing: false, forged: false, error: e.message };
    }
    const offsiteTruncated = !!(offsite.configured && offsite.truncated);
    const offsiteForged = !!(offsite.configured && offsite.forged);
    const offsiteMissing = !!(offsite.configured && offsite.missing);
    // (#700) A disagreement with the head outside the brain is recorded and
    // announced before this answer is returned, so the operator surface and
    // the tamper journal carry it even when nobody reads health.
    _alarmOffsiteDisagreement(offsite, lastSeq);
    // (round 54) the chain can verify clean and still be a truncated one: a
    // tear that was salvaged leaves every surviving row intact. `valid` answers
    // "do the rows I have match their digests"; `tampered` answers "was this
    // trail ever torn" — the two are different questions and the second one
    // used to have no answer at all.
    const tamper = tamperStatus();
    return {
        valid: broken.length === 0 && chainBroken.length === 0 && !truncated && !anchorMissing && !anchorForged
            && !offsiteTruncated && !offsiteForged && !offsiteMissing,
        entries: entries.length,
        hashed,
        unverified,
        broken: broken.slice(0, 20),
        brokenTotal: broken.length,
        tampered: tamper.tampered === true,
        tamper,
        // (round 59) "was a row removed, reordered or spliced" - a question the
        // per-row digest could not answer.
        chained,
        chain: { broken: chainBroken.slice(0, 20), brokenTotal: chainBroken.length },
        truncated,
        missing: truncated ? (anchor.seq - lastSeq) : 0,
        anchor,
        anchorMissing,
        anchorKeyInvalid,
        anchorForged,
        // (#593) the offsite head: where it came from and what it proves.
        offsite,
        offsiteTruncated,
        offsiteForged,
        offsiteMissing
    };
}

// (T1250-VANT-0Z51Z) verify() reads the ledger and its head as ONE snapshot.
// Without the ledger lock a writer could land between the two reads: verify
// compared the old ledger with the new anchor and reported `truncated` -> a
// false audit-chain failure while concurrent writers were healthy. Holding the
// lock for the snapshot (and the offsite comparison, which a writer also
// advances) removes the race. A read-only/unlockable brain falls back to the
// unlocked read so a read path never requires creating a lockfile.
function verify() {
    let locked;
    try {
        locked = _withLedgerLock(() => _verifyNow());
    } catch (e) {
        return { valid: false, entries: 0, hashed: 0, unverified: 0, broken: [], brokenTotal: 0, reason: 'ledger-unreadable', error: e.message, code: 'E_AUDIT_LEDGER_CORRUPT' };
    }
    if (locked && locked.ok === false && locked.aborted) return _verifyNow();
    return locked;
}

/** (#593) The offsite anchor as data: what is configured, what it published,
 * and how it compares with the local trail. Read-only; `verify()` embeds it. */
function anchorStatus() {
    const ledger = getLedger();
    const entries = ledger.entries || [];
    const lastSeq = entries.reduce((m, e) => (e && Number.isFinite(e.seq) && e.seq > m ? e.seq : m), 0);
    const chained = entries.some(e => e && Number.isFinite(e.seq));
    const cfg = _getAuditAnchor().configured();
    return Object.assign({ sinks: cfg.sinks, unknownSinks: cfg.unknownSinks }, _getAuditAnchor().verifyAgainst({ lastSeq, chained }));
}

function clear() {
    _withLedgerLock(() => saveLedger({ version: VERSION, entries: [] }));
    // An explicit reset starts a new trail, so the tamper journal goes with it;
    // `clear()` is already the destructive admin action that drops every row.
    try {
        _getLedgerStore().write(_tamperJournalRel(), JSON.stringify({ version: '1.0', records: [] }, null, 2), { mode: 0o600 });
    } catch (e) {
        _journalUnwritable = (e && e.message) ? e.message : String(e);
    }
    _lastTamper = null;
    _activity.length = 0;
    clearMetrics();
}

// ==================== NEW: SEARCH + BATCH + ROTATE ====================

/**
 * Search audit entries
 * @param {object} filter - { action?, start?, end?, limit? }
 */
function search(filter = {}, userCtx) {
    if (userCtx) _checkRls(userCtx, '_audit:search');

    const ledger = getLedger();
    let entries = ledger.entries || [];

    if (filter.action) {
        entries = entries.filter(e => e.action === filter.action);
    }
    if (filter.start) {
        entries = entries.filter(e => new Date(e.timestamp) >= new Date(filter.start));
    }
    if (filter.end) {
        entries = entries.filter(e => new Date(e.timestamp) <= new Date(filter.end));
    }
    if (filter.limit) {
        entries = entries.slice(-filter.limit);
    }

    return entries.reverse();
}

/**
 * Batch log multiple entries
 * @param {array} entries - [{ action, data }]
 */
function batch(entries) {
    if (!Array.isArray(entries)) {
        throw new errors.VantError('audit.batch expects an array of { action, data }',
            { code: 'E_AUDIT_ACTION_INVALID', retryable: false });
    }
    // Validate the WHOLE batch before writing any of it: a bad row halfway
    // through used to leave the earlier rows saved and the rest unwritten.
    entries.forEach((e, i) => _requireAction(e && e.action, 'audit.batch[' + i + ']'));
    const result = _withLedgerLock(() => {
        const ledger = _reloadLedger();
        const rows = ledger.entries || (ledger.entries = []);
        const head = readHead();
        const lastRow = rows.length ? rows[rows.length - 1] : null;
        const lastSeq = lastRow && Number.isFinite(lastRow.seq) ? lastRow.seq : 0;
        _guardHeadBeforeAppend(head, rows, lastSeq);
        // Chain batch rows like log() rows. The old rows carried no seq/prev,
        // so a batch at the tail lowered the head anchor's seq to 0 (a cut of
        // the chained prefix could no longer be seen) and left a hole in the
        // chain where two chained rows stopped comparing predecessors.
        let prev = lastRow && typeof lastRow.hash === 'string' ? lastRow.hash : null;
        let seq = (lastRow && Number.isFinite(lastRow.seq) ? lastRow.seq : rows.length) + 1;
        for (const e of entries) {
            const entry = {
                timestamp: new Date().toISOString(),
                action: e.action,
                data: _gradePayload(e.action, e.data || {}),
                seq: seq++,
                prev,
                hash: ''
            };
            entry.hash = hashEntry(entry);
            rows.push(entry);
            prev = entry.hash;
        }
        // (pass 113) Cap at the write site - see LEDGER_MAX_ENTRIES above.
        _capLedger(ledger);
        saveLedger(ledger);
        return entries.length;
    });

    _emit('audit:batch', { count: entries.length, timestamp: Date.now() });
    return result;
}

/**
 * Rotate audit logs (archive old and start fresh)
 * @param {number} maxEntries - Keep last N entries
 * @param {string} archiveDir - Directory for archives
 */
function rotate(maxEntries = 10000, _archiveDir = null) {
    return _withLedgerLock(() => {
        const ledger = _reloadLedger();
        const entries = ledger.entries || [];

        if (entries.length <= maxEntries) {
            return { rotated: 0 };
        }

        const keep = entries.slice(-maxEntries);
        const archive = entries.slice(0, entries.length - maxEntries);

        // Archive old entries (FileStorage write into the contained models-root
        // dir; caller-supplied paths are not trusted — archives always land in
        // models/audit-rotate/.) A write that throws propagates BEFORE the
        // trim, so a failed archive never costs rows.
        let archiveFile = null;
        if (archive.length > 0) {
            // (round 81) A NAME IS A SECOND OF HISTORY. Two rotations inside one
            // millisecond both chose `audit-<ms>.json`, and the second write
            // replaced the first: rotation itself destroyed evidence before any
            // prune ran. Step to the first free name (same shape, still the
            // newest by name) so an archive is never overwritten.
            archiveFile = _nextArchiveName();
            _getLedgerStore().write(path.join('audit-rotate', archiveFile), JSON.stringify(archive, null, 2), { mode: 0o600 });
        }

        // Keep recent entries
        ledger.entries = keep;
        saveLedger(ledger);

        // (#593) Name the SEAM so rotation is verifiable rather than hopeful:
        // the first kept row must point at the last archived row, or the trail
        // has a gap that neither file's own rows can see. Legacy rows carry no
        // seq, and the seam is then honestly null.
        const lastArchived = archive.length ? archive[archive.length - 1] : null;
        const firstKept = keep.length ? keep[0] : null;
        const seam = {
            archive: archiveFile ? path.join('models', 'audit-rotate', archiveFile) : null,
            archived: archive.length,
            lastArchivedSeq: lastArchived && Number.isFinite(lastArchived.seq) ? lastArchived.seq : null,
            lastArchivedHash: lastArchived && typeof lastArchived.hash === 'string' ? lastArchived.hash : null,
            firstKeptSeq: firstKept && Number.isFinite(firstKept.seq) ? firstKept.seq : null,
            firstKeptPrev: firstKept && typeof firstKept.prev === 'string' ? firstKept.prev : null,
            linked: !!(firstKept && lastArchived && firstKept.prev === lastArchived.hash)
        };

        _emit('audit:rotated', { archived: archive.length, kept: keep.length, timestamp: Date.now() });

        // (vant#619) Rotation is the moment the family grows, so it is the
        // moment the ceiling is applied. `archive` is the state AFTER the
        // prune, so a caller never has to ask twice.
        const family = pruneArchives({ trigger: 'rotate' });
        return { archived: archive.length, kept: keep.length, seam, archive: family };
    });
}

/**
 * (vant#619) The archive family, by SIZE only (a stat per file, no parse).
 * listArchives() reads and parses every file, which is right for an inspector
 * and wrong for a ceiling that runs on a write path.
 * (round 83) `modelRoot` names the tree to measure. A report asked about a
 * copied, restored or inspected tree must count THAT tree's family, so the
 * reader takes the root as an argument instead of assuming the process's own.
 * @param {string} [modelRoot] models root to measure; default: this process's
 * @returns {Array<{name: string, bytes: number}>} oldest first
 */
function _archiveFiles(modelRoot) {
    const root = modelRoot ? path.resolve(modelRoot) : _auditModelRoot;
    const dir = path.join(root, 'audit-rotate');
    let names = [];
    try { names = fs.readdirSync(dir).filter(f => /^audit-\d+\.json$/.test(f)); }
    catch (e) { return []; } // no archives yet
    names.sort(); // audit-<ts>.json sorts chronologically by construction
    return names.map(name => {
        let bytes = 0;
        try { bytes = fs.statSync(path.join(dir, name)).size; }
        catch (e) { bytes = 0; }
        return { name, bytes };
    });
}

function _pruneReceiptRel() {
    return path.join('audit-rotate', PRUNE_RECEIPT_FILE);
}

/** The prune receipt, read through the shared FileStorage like every other
 * evidence file. A corrupt receipt is answered as `unreadable`, never as empty:
 * "no prune ever ran" and "the record of the prunes was destroyed" are
 * different facts. */
function _readPruneReceipt(modelRoot) {
    const root = modelRoot ? path.resolve(modelRoot) : _auditModelRoot;
    const named = root !== _auditModelRoot;
    let raw;
    try {
        // A caller-named tree is read with plain fs: it is not this process's
        // models root, so the ledger store (bound to that root) cannot reach it.
        raw = named
            ? fs.readFileSync(path.join(root, 'audit-rotate', PRUNE_RECEIPT_FILE), 'utf8')
            : _getLedgerStore().read(_pruneReceiptRel());
    } catch (e) {
        // No receipt in a named tree is an absence, not a destroyed record.
        if (named && e && e.code === 'ENOENT') return { version: '1.0', records: [] };
        return { version: '1.0', records: [], unreadable: e && e.message ? e.message : String(e) };
    }
    if (!raw) return { version: '1.0', records: [] };
    if (named) {
        const shared = require('./storage/shared');
        if (raw.startsWith(shared.BRAIN_SEAL_PREFIX)) {
            try {
                raw = shared.unsealBrainContent(raw, process.env.VANT_STORAGE_KEY || null);
            } catch (e) {
                return { version: '1.0', records: [], unreadable: e && e.message ? e.message : String(e) };
            }
        } else if (shared.isStorageEncryptionEnabled() && raw.trim() !== '') {
            return {
                version: '1.0', records: [],
                unreadable: shared.brainPlaintextMigrationError(path.join(root, 'audit-rotate', PRUNE_RECEIPT_FILE)).message
            };
        }
        if (raw.startsWith('vant-gz:v1:')) {
            try {
                raw = require('zlib').gunzipSync(Buffer.from(raw.slice('vant-gz:v1:'.length), 'base64')).toString('utf8');
            } catch (e) {
                return { version: '1.0', records: [], unreadable: e && e.message ? e.message : String(e) };
            }
        }
    }
    try {
        const parsed = JSON.parse(raw);
        if (!parsed || !Array.isArray(parsed.records)) return { version: '1.0', records: [], unreadable: 'shape' };
        return parsed;
    } catch (e) {
        return { version: '1.0', records: [], unreadable: e.message };
    }
}

/** Append one receipt record. THROWS when the record cannot be written: the
 * caller turns that into a refused prune. The list is bounded to
 * PRUNE_RECEIPT_MAX so the receipt cannot become the next unbounded family. */
function _appendPruneRecord(rec) {
    const receipt = _readPruneReceipt();
    if (receipt.unreadable) {
        throw new errors.VantError(
            'audit prune receipt is unreadable: ' + receipt.unreadable,
            { code: 'AUDIT_PRUNE_RECEIPT_UNREADABLE', retryable: false }
        );
    }
    receipt.version = '1.0';
    receipt.records.push(rec);
    if (receipt.records.length > PRUNE_RECEIPT_MAX) {
        receipt.records = receipt.records.slice(-PRUNE_RECEIPT_MAX);
    }
    _getLedgerStore().write(_pruneReceiptRel(), JSON.stringify(receipt, null, 2), { mode: 0o600 });
    return rec;
}

/**
 * (vant#619) What the archive family holds against its ceiling. Read-only.
 * (round 83) `modelRoot` measures a named tree, so a health report about a
 * copied or restored tree counts that tree's family, not this process's. The
 * default stays this process's models root and its paths stay models-relative.
 * @param {{maxFiles?: number, maxBytes?: number, modelRoot?: string}} [opts]
 * @returns {{dir, modelRoot, files, bytes, maxFiles, maxBytes, oldest, newest,
 *            overCeiling, lastPrune, receiptUnreadable}}
 */
function archiveBounds(opts = {}) {
    const maxFiles = Number.isFinite(opts.maxFiles) ? Math.max(0, opts.maxFiles) : ARCHIVE_MAX_FILES;
    const maxBytes = Number.isFinite(opts.maxBytes) ? Math.max(0, opts.maxBytes) : ARCHIVE_MAX_BYTES;
    const modelRoot = opts.modelRoot ? path.resolve(opts.modelRoot) : _auditModelRoot;
    const named = modelRoot !== _auditModelRoot;
    const dir = path.join(modelRoot, 'audit-rotate');
    const files = _archiveFiles(modelRoot);
    const bytes = files.reduce((m, f) => m + f.bytes, 0);
    const receipt = _readPruneReceipt(modelRoot);
    const records = receipt.records || [];
    const last = records.length ? records[records.length - 1] : null;
    const shown = named ? dir : path.join('models', 'audit-rotate');
    return {
        dir,
        modelRoot,
        files: files.length,
        bytes,
        maxFiles,
        maxBytes,
        oldest: files.length ? path.join(shown, files[0].name) : null,
        newest: files.length ? path.join(shown, files[files.length - 1].name) : null,
        overCeiling: files.length > maxFiles || bytes > maxBytes,
        // (round 81) What the last prune took, from the durable receipt: an
        // operator can tell a policy deletion from a cut, and health reads the
        // same record instead of keeping a second opinion.
        lastPrune: last ? {
            at: last.at || null,
            phase: last.phase || null,
            trigger: last.trigger || null,
            removeCount: Number.isFinite(last.removeCount) ? last.removeCount : (Array.isArray(last.remove) ? last.remove.length : null),
            removeBytes: Number.isFinite(last.removeBytes) ? last.removeBytes : null,
            removed: Number.isFinite(last.removed) ? last.removed : null,
            removedBytes: Number.isFinite(last.removedBytes) ? last.removedBytes : null,
            failed: Array.isArray(last.failed) ? last.failed.slice() : []
        } : null,
        receiptUnreadable: receipt.unreadable || null
    };
}

/**
 * (vant#619) Prune the archive family, oldest first, until both ceilings hold.
 *
 * The LIVE ledger is never a candidate: it is `<brain>/.audit.json` under the
 * brain directory, while this family is `models/audit-rotate/audit-<ts>.json`,
 * and the name filter says so. A deletion goes through the shared FileStorage
 * so it carries WAL, containment and capability gates like every other write.
 * A deletion that fails is REPORTED, not swallowed, and the file stays counted.
 *
 * @param {{maxFiles?: number, maxBytes?: number, trigger?: string}} [opts]
 * @returns {{files, bytes, pruned, prunedBytes, maxFiles, maxBytes, oldest,
 *            failed, refused, receipt, receiptError}}
 */
function pruneArchives(opts = {}) {
    const maxFiles = Number.isFinite(opts.maxFiles) ? Math.max(0, opts.maxFiles) : ARCHIVE_MAX_FILES;
    const maxBytes = Number.isFinite(opts.maxBytes) ? Math.max(0, opts.maxBytes) : ARCHIVE_MAX_BYTES;
    const trigger = typeof opts.trigger === 'string' ? opts.trigger : 'manual';
    const files = _archiveFiles();
    const count = files.length;
    const bytes = files.reduce((m, f) => m + f.bytes, 0);
    const oldestOf = (list) => (list.length ? path.join('models', 'audit-rotate', list[0].name) : null);

    // Decide the whole plan BEFORE touching a file: the receipt names exactly
    // what will be removed, and a partial prune can never be described after
    // the fact. The oldest go first, so the seam row that links the live ledger
    // to the newest archive survives any ceiling of one or more.
    const plan = [];
    let plannedFiles = count;
    let plannedBytes = bytes;
    for (const file of files) {
        if (plannedFiles <= maxFiles && plannedBytes <= maxBytes) break;
        plan.push(file);
        plannedFiles--;
        plannedBytes -= file.bytes;
    }
    const base = { at: new Date().toISOString(), maxFiles, maxBytes, trigger };
    const result = {
        files: count,
        bytes,
        pruned: 0,
        prunedBytes: 0,
        maxFiles,
        maxBytes,
        oldest: oldestOf(files),
        failed: [],
        refused: null,
        receipt: _pruneReceiptRel(),
        receiptError: null
    };
    if (plan.length === 0) return result;

    // THE SAFETY RULE: no receipt, no delete. A prune that cannot record what it
    // took is refused, and the family stays over its ceiling (which health
    // names) rather than losing rows with nothing to show for them.
    try {
        _appendPruneRecord(Object.assign({}, base, {
            phase: 'planned',
            remove: plan.map((f) => ({ name: f.name, bytes: f.bytes })),
            removeCount: plan.length,
            removeBytes: plan.reduce((m, f) => m + f.bytes, 0)
        }));
    } catch (e) {
        const reason = (e && e.message) ? e.message : String(e);
        result.refused = 'receipt-unwritable';
        result.receiptError = reason;
        result.failed = [{ file: plan[0].name, reason: 'receipt-unwritable: ' + reason }];
        _emit('audit:archive-prune-refused', { planned: plan.length, reason, timestamp: Date.now() });
        return result;
    }

    let pruned = 0;
    let prunedBytes = 0;
    let left = count;
    for (const file of plan) { // oldest first
        try {
            const removed = _getLedgerStore().delete(path.join('audit-rotate', file.name));
            if (removed === false) {
                result.failed.push({ file: file.name, reason: 'delete refused (absent or gate)' });
                continue;
            }
        } catch (e) {
            result.failed.push({ file: file.name, reason: e.message });
            continue;
        }
        left--;
        pruned++;
        prunedBytes += file.bytes;
    }
    if (pruned > 0) {
        _emit('audit:archives-pruned', { pruned, bytes: prunedBytes, files: left, timestamp: Date.now() });
    }
    const kept = _archiveFiles();
    result.files = kept.length;
    result.bytes = kept.reduce((m, f) => m + f.bytes, 0);
    result.pruned = pruned;
    result.prunedBytes = prunedBytes;
    result.oldest = oldestOf(kept);
    // The DONE record is best effort: the planned record already names every row
    // that left, so a failed close does not lose evidence, it only leaves the
    // outcome open - and `receiptError` says so.
    try {
        _appendPruneRecord(Object.assign({}, base, {
            phase: 'done',
            removed: pruned,
            removedBytes: prunedBytes,
            files: result.files,
            bytes: result.bytes,
            oldest: result.oldest,
            failed: result.failed.map((f) => f.file)
        }));
    } catch (e) {
        result.receiptError = (e && e.message) ? e.message : String(e);
    }
    return result;
}

// ==================== ARCHIVE INSPECTOR (pass 118, small fry #6a) ====================
// The pass-113 rotation cap moves trimmed entries into models/audit-rotate/
// as BARE JSON ARRAYS (audit-<ts>.json). Until now nothing could look inside
// — the operator had raw cat + jq. These helpers make the archive a
// queryable surface for health/CLI; both are read-only.

/**
 * List audit ledger archives (models/audit-rotate/), oldest first.
 * @returns {Array<{file, bytes, entries, first: string|null, last: string|null}>}
 */
function listArchives() {
    const dir = path.join(_auditModelRoot, 'audit-rotate');
    let names = [];
    // (round 81) The same name shape the prune and the ceiling use. The prune
    // receipt is a .json file too, and listing it as an archive made the
    // inspector report a phantom unreadable row beside the real family.
    try { names = fs.readdirSync(dir).filter(f => /^audit-\d+\.json$/.test(f)); }
    catch (e) { return []; } // no archives yet
    names.sort(); // audit-<ts>.json sorts chronologically by construction
    const out = [];
    for (const f of names) {
        try {
            const raw = _getLedgerStore().read(path.join('audit-rotate', f));
            const arr = JSON.parse(raw);
            const entries = Array.isArray(arr) ? arr : [];
            out.push({
                file: path.join('models', 'audit-rotate', f),
                bytes: Buffer.byteLength(raw || '', 'utf8'),
                entries: entries.length,
                first: entries.length ? entries[0].timestamp : null,
                last: entries.length ? entries[entries.length - 1].timestamp : null
            });
        } catch (e) {
            out.push({ file: path.join('models', 'audit-rotate', f), bytes: 0, entries: -1, first: null, last: null, error: e.message });
        }
    }
    return out;
}

/**
 * Read one audit archive (or ALL archives concatenated oldest-first).
 * @param {string} [file] - archive basename (e.g. 'audit-1770.json'); omit for all
 * @param {object} [opts] - { action: substring filter, limit }
 * @returns {{file: string|null, entries: Array, total: number}}
 */
function readArchive(file, opts = {}) {
    const action = typeof opts.action === 'string' ? opts.action : null;
    const limit = Number(opts.limit) > 0 ? Number(opts.limit) : null;
    let names;
    if (file) {
        if (!/^audit-\d+\.json$/.test(String(file))) {
            throw Object.assign(new Error('invalid archive name: ' + file), { code: 'E_INVALID_ARCHIVE' });
        }
        names = [file];
    } else {
        // (2026-12-04) This filtered OUT every archive listArchives() had
        // already marked unreadable (entries -1), so a torn archive vanished
        // before the loop that was supposed to report it and `skipped` could
        // never be populated. Read what is there and let the parse speak.
        names = listArchives().map(a => path.basename(a.file));
    }
    const entries = [];
    const skipped = [];
    for (const f of names) {
        try {
            const arr = JSON.parse(_getLedgerStore().read(path.join('audit-rotate', f)));
            if (Array.isArray(arr)) entries.push(...arr);
            else skipped.push({ file: f, error: 'not an array' });
        } catch (e) {
            // (2026-12-04) An unparseable archive was skipped in silence, so a
            // reader got the survivors and a TOTAL that looked complete
            // (measured: one torn archive, total 1, nothing said).
            skipped.push({ file: f, error: e.message });
        }
    }
    const total = entries.length;
    let filtered = action ? entries.filter(e => e && typeof e.action === 'string' && e.action.includes(action)) : entries;
    if (limit) filtered = filtered.slice(-limit); // newest N of the match set
    return {
        file: file ? path.join('models', 'audit-rotate', file) : null,
        entries: filtered,
        total,
        skipped,
        complete: skipped.length === 0
    };
}

/**
 * Get aggregates for metrics
 */
function getAggregates(metricPrefix = null) {
    const stats = {};

    for (const [key, val] of _counters) {
        if (!metricPrefix || key.startsWith(metricPrefix)) {
            stats[key] = { type: 'counter', value: val };
        }
    }
    for (const [key, val] of _gauges) {
        if (!metricPrefix || key.startsWith(metricPrefix)) {
            stats[key] = { type: 'gauge', value: val };
        }
    }

    return stats;
}

// ==================== MULTIBRAIN STACK SUPPORT ====================

/**
 * Get ledger from all brains in the stack
 * @returns {Object} Combined ledger from all brains
 */
function getStackLedger() {
    const brain = _getBrain();
    const stack = brain.getStack();
    const results = {
        version: VERSION,
        source: 'stack',
        brains: stack,
        entries: []
    };

    for (const brainName of stack) {
        try {
            brain.withActiveBrain(brainName, () => {
                const ledger = getLedger();
                if (ledger && ledger.entries) {
                    ledger.entries.forEach(entry => {
                        results.entries.push({ ...entry, brain: brainName });
                    });
                }
            });
        } catch (e) {
            // A brain that cannot be read must not hide the live rows.
        }
    }

    return results;
}

/**
 * Query activity across all brains in stack
 * @param {Object} options - Query options
 * @returns {Array} Combined activity from all brains
 */
function queryStack(options = {}) {
    const brain = _getBrain();
    const stack = brain.getStack();
    const results = [];

    for (const brainName of stack) {
        try {
            brain.withActiveBrain(brainName, () => {
                const activity = query(options);
                if (Array.isArray(activity)) {
                    activity.forEach(entry => {
                        results.push({ ...entry, brain: brainName });
                    });
                }
            });
        } catch (e) {
            // A brain that cannot be read must not hide the live rows.
        }
    }

    return results;
}

/**
 * Get activity stats from all brains in stack
 * @returns {Object} Combined stats from all brains
 */
function getStackActivityStats() {
    const brain = _getBrain();
    const stack = brain.getStack();
    const results = {
        source: 'stack',
        brains: stack,
        total: 0,
        byBrain: {}
    };

    for (const brainName of stack) {
        try {
            results.byBrain[brainName] = brain.withActiveBrain(brainName, () => getActivityStats());
            results.total += results.byBrain[brainName].total || 0;
        } catch (e) {
            results.byBrain[brainName] = { error: e.message };
        }
    }

    return results;
}

module.exports = {
    // Ledger
    log, logHydrate, logStego, logSync, getLedger, recoverLedger, healthCheck, verify, clear,
    LEDGER_MAX_ENTRIES,
    // (round 54) tamper journal: the durable half of a torn-trail alarm
    tamperStatus, acknowledgeTamper, TAMPER_JOURNAL_FILE,
    // (round 59) the head anchor: the durable answer to "was a row removed"
    readHead, HEAD_FILE,
    // (T1195-VANT-7G5NQ) guided migration from the legacy shared token MAC
    reanchorHead,
    // (T1267-VANT-XJP6T) `vant init` adopts a head anchor that predates the key
    adoptKeylessHead,
    // (#593) the offsite anchor: a head a brain-directory rewrite cannot lower
    anchorStatus,
    // User activity
    logActivity, query, getUserActivity, getActivityStats,
    // Metrics
    increment, gauge, timing, getStats, getAggregates, clearMetrics,
    // Logger (merged)
    setLevel, setFormat, setOutput, logFile, debug, info, warn, error, quietUnlessDetailed,
    // New
    search, batch, rotate,
    // (pass 118) archive inspector (read-only)
    listArchives, readArchive,
    // (vant#619) the archive family ceiling: prune, report, and the numbers
    pruneArchives, archiveBounds, ARCHIVE_MAX_FILES, ARCHIVE_MAX_BYTES,
    PRUNE_RECEIPT_FILE,
    // Framework
    getLayerStatus, isOperationAllowed, getStatus,
    // Multibrain Stack
    getStackLedger, queryStack, getStackActivityStats
};
