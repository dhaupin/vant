/**
 * Vant WAL — write-ahead intent journal (prd-storage: crash recovery)
 *
 * Per-store intent journal for FileStorage write/delete operations. Before a
 * mutation lands, an intent record is appended (append-only, fsync'd); after
 * it lands, a matching DONE record is appended. On the next store open the
 * journal is replayed: an intent with no DONE and no ABORT whose target file
 * is OLDER than the intent (or missing) is re-applied; a target newer than
 * the intent means the write fully landed before the crash — the record is
 * marked done and dropped.
 *
 * Layout (inside the store's basePath, fully contained):
 *   <basePath>/.wal/            journal dir
 *   <basePath>/.wal/wal.log     one JSON record per line
 *   <basePath>/.wal/blobs/      spilled intent blobs (sha256-named)
 *
 * Record:
 *   { seq, op:'write'|'delete', file, ts,
 *     blob?:'sha256hex', inline?:string, sealed?:bool, done?:bool, abort?:bool }
 *
 * SEALING (round 16): the journal is a copy of the payload by design, which on
 * an encrypted store made .wal/wal.log (and .wal/blobs/*) a PLAINTEXT shadow
 * of data the store encrypts at rest. A store may pass `seal(s)`/`open(s)`
 * hooks; intent() then journals the sealed form and sets rec.sealed, and
 * replay() unseals before applying. A plain store passes no hooks and keeps
 * today's bytes exactly. Seal failure journals NOTHING (never plaintext).
 *
 * CONCURRENCY (round 16): append and truncate are serialized through
 * lib/lock on <dir>/wal.lock, because a compact() that renamed a fresh log
 * over the path while another process held the old inode silently erased
 * that process's record — and a truncate decided from a read taken outside
 * the lock erased records appended after the read.
 *
 * Contract:
 *   - FileStorage ops NEVER throw because of WAL activity: every public
 *     entry point swallows its own errors (best-effort durability aid).
 *   - Replay rule (idempotent): re-apply only when target mtime < intent ts
 *     (or target missing). A newer target = write landed; drop the record.
 *   - ABORT tombstones mark an intent as rolled back; replay skips them.
 *   - delete-intent replay re-deletes a resurrected file (mtime check skips
 *     files deleted before the intent landed).
 *   - Compaction: DONE/ABORT-only journals are truncated to zero lines.
 *
 * Enable per store with `wal: true` or env VANT_WAL=1.
 */

const fs = require('fs');
const path = require('path');
const _crypto = require('crypto');

// (pass 169) Backbone wiring: journal lifecycle events on the shared bus.
let _event = null;
function _emit(event, data) {
    if (!_event) { try { _event = require('./event'); } catch (e) { return; } }
    if (_event && _event.emit) { _event.emit(event, data); }
}

const WAL_DIR = '.wal';
const LOG_FILE = 'wal.log';
const BLOBS_DIR = 'blobs';
const MAX_INLINE = 64 * 1024;      // spill larger payloads to .wal/blobs
const MAX_LOG_BYTES = 4 * 1024 * 1024; // compact above this
const NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._\/ -]{0,200}$/; // relative store paths only
const BLOB_RE = /^[0-9a-f]{64}$/; // spilled blob names are sha256 hex only

class Wal {
    constructor(basePath, options = {}) {
        this.basePath = basePath;
        this.enabled = options.enabled === true;
        this.dir = path.join(basePath, WAL_DIR);
        this.logPath = path.join(this.dir, LOG_FILE);
        this.blobsDir = path.join(this.dir, BLOBS_DIR);
        this._seq = 0;
        this._replayed = false;
        // (pass 215) Spill blobs this process FUNDED but that are still
        // recoverable: seq → sha256 digest. Cleaned by done()/abort() at the
        // exact moment the record resolves, so the normal runtime path never
        // orphans a blob even between replays.
        this._pendingBlobs = new Map();
        // (round 16) Optional payload codec: an encrypted store journals the
        // sealed bytes so the journal is never a plaintext shadow.
        this._seal = typeof options.seal === 'function' ? options.seal : null;
        this._open = typeof options.open === 'function' ? options.open : null;
        this._sealBroken = false;
    }

    /** The journal's own mutex (inside .wal/, never in models/private). */
    _lockPath() { return require('./lock').pathBeside(this.dir, 'wal'); }

    /**
     * (pass 215) Delete a spill blob by digest. Name re-validated against
     * BLOB_RE (the dir must never be used as a free-write zone); missing
     * files are fine (already gone). Never throws — the contract holds.
     */
    _unlinkBlob(digest) {
        try {
            const name = String(digest || '');
            if (!BLOB_RE.test(name)) return false;
            fs.unlinkSync(path.join(this.blobsDir, name));
            return true;
        } catch (e) { return false; }
    }

    /** Resolve a store-relative path; refuses escaping or absolute paths. */
    _resolveRel(file) {
        if (typeof file !== 'string' || !NAME_RE.test(file) || path.isAbsolute(file)) return null;
        const full = path.resolve(this.basePath, file);
        const rel = path.relative(this.basePath, full);
        if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return null;
        return rel;
    }

    _ensureDirs() {
        fs.mkdirSync(this.dir, { recursive: true });
        fs.mkdirSync(this.blobsDir, { recursive: true });
    }

    _append(record) {
        this._ensureDirs();
        const json = JSON.stringify(record);
        const writeOnce = () => {
            // A crash mid-append leaves a torn line with no newline. Check the
            // tail on EVERY append under the lock: a peer process may crash
            // mid-append while this instance is already running, and an
            // earlier append of ours must not make us glue the next record
            // onto the partial bytes (replay would drop both).
            const prefix = this._endsTorn() ? '\n' : '';
            const payload = prefix + json + '\n';
            const fd = fs.openSync(this.logPath, 'a');
            try {
                fs.writeSync(fd, payload);
                try { fs.fsyncSync(fd); } catch (e) { /* best effort */ }
            } finally {
                fs.closeSync(fd);
            }
            return payload;
        };
        const guarded = () => {
            const payload = writeOnce();
            // (round 16) Another process's compact()/truncate can rename a
            // fresh log over this path between our open and our write: the
            // bytes land in the now-unlinked inode and vanish while this
            // writer believes the intent is durable. Verify the tail really
            // is our record, and append once more if it is not.
            if (!this._tailIs(payload)) writeOnce();
        };
        try {
            const lock = require('./lock');
            const r = lock.withLockSync(this._lockPath(), guarded, { waitMs: 2000, staleMs: 5000 });
            // Lock unusable/held past the wait: append anyway. The journal
            // contract is "never break the mutation because of WAL activity".
            if (r && r.aborted) guarded();
        } catch (e) {
            guarded();
        }
    }

    /** True when the journal's last bytes are exactly `payload`. */
    _tailIs(payload) {
        try {
            const size = fs.statSync(this.logPath).size;
            const len = Buffer.byteLength(payload, 'utf8');
            if (size < len) return false;
            const fd = fs.openSync(this.logPath, 'r');
            try {
                const b = Buffer.alloc(len);
                fs.readSync(fd, b, 0, len, size - len);
                return b.toString('utf8') === payload;
            } finally { fs.closeSync(fd); }
        } catch (e) { return false; }
    }

    /** True when the journal is non-empty and its last byte is not a newline. */
    _endsTorn() {
        let fd = null;
        try {
            fd = fs.openSync(this.logPath, 'r');
            const size = fs.fstatSync(fd).size;
            if (size === 0) return false;
            const b = Buffer.alloc(1);
            fs.readSync(fd, b, 0, 1, size - 1);
            return b[0] !== 0x0a;
        } catch (e) {
            return false; // no journal yet: nothing to close off
        } finally {
            if (fd !== null) { try { fs.closeSync(fd); } catch (e) { /* closed */ } }
        }
    }

    _nextSeq() { return ++this._seq; }

    /**
     * Replay the journal at (re)open. Idempotent via the mtime rule:
     * re-apply only when the target is missing or older than the intent.
     * Returns { scanned, replayed, aborted, dropped, denied } (null when
     * disabled).
     *
     * (#163) DENIAL ≠ ABSENCE: an unreadable journal is NOT an empty one.
     * The store still opens (the FileStorage never-throw contract holds)
     * but `denied` is set and the refusal is LOUD — recovery must never
     * quietly look like a fresh log when the truth is unreadable.
     */
    replay(applyFn) {
        if (!this.enabled || this._replayed) return null;
        this._replayed = true;
        const stats = { scanned: 0, replayed: 0, aborted: 0, dropped: 0, denied: 0 };
        try {
            if (!fs.existsSync(this.logPath)) return stats; // ABSENT: provably missing, fresh start is legit

            let raw;
            try {
                raw = fs.readFileSync(this.logPath, 'utf8');
            } catch (readErr) {
                // DENIED: existence known, contents unknown — refuse the
                // empty-log interpretation loudly
                stats.denied++;
                console.error('[WAL] Journal READ DENIED (' + readErr.message + ') — ' +
                    'treating as DENIED, not empty (#163). State may be stale; ' +
                    'do not reset or rebuild from this view.');
                _emit('wal:denied', { file: this.logPath, error: readErr.message });
                return stats;
            }
            const lines = raw.split('\n').filter(Boolean);
            // last state per rel path
            const last = new Map();
            for (const line of lines) {
                let rec;
                try { rec = JSON.parse(line); } catch (e) { stats.dropped++; continue; }
                // done/abort markers carry no `op` — they still participate
                // in per-file last-state resolution (they supersede intents)
                if (!rec || typeof rec.file !== 'string' || (typeof rec.op !== 'string' && !rec.done && !rec.abort && !rec.resolved)) {
                    stats.dropped++;
                    continue;
                }
                // Canonicalize the key the same way replay resolves the path:
                // a non-canonical spelling (a//b, a/./b) and the resolved
                // marker keyed by the canonical path must map to the SAME
                // latest state, or the marker never supersedes the intent.
                last.set(this._resolveRel(rec.file) || rec.file, rec);
            }

            for (const rec of last.values()) {
                stats.scanned++;
                if (rec.abort) { stats.aborted++; continue; }
                // A resolved marker (written by an earlier replay) closes the
                // intent: it carries no op/payload, so it must never be fed
                // to applyFn or re-counted as a replay on every reopen.
                if (rec.resolved) { stats.dropped++; continue; }
                // Journal contents are data, not trust: rel-path containment is
                // re-validated here (a crafted wal.log must not escape basePath),
                // and blob names must be bare sha256 hex (no `..`/absolute reads).
                const rel = this._resolveRel(rec.file);
                if (!rel) { stats.dropped++; continue; }
                if (rec.blob !== undefined && !BLOB_RE.test(String(rec.blob))) { stats.dropped++; continue; }
                const target = path.resolve(this.basePath, rel);
                let targetMtime = 0;
                try { targetMtime = fs.statSync(target).mtimeMs; } catch (e) { targetMtime = 0; }
                const intentTs = Number(rec.ts) || 0;
                if (targetMtime > intentTs + 1) {
                    stats.dropped++; // landed before crash
                    // (pass 215) The payload landed; its spill blob is dead.
                    if (rec.blob) this._unlinkBlob(rec.blob);
                    this._append({ seq: rec.seq, file: rel, resolved: true, ts: Date.now() });
                    continue;
                }
                if (rec.done) { stats.dropped++; continue; } // explicit ack
                // (pass 215) NOTE: this pending-intent path is where the blob
                // is still RECOVERABLE data — it is about to be applied. The
                // GC points for DONE'd spills are: done()/abort() at ack
                // time, the newer-target branch above, and the compact()
                // all-acked sweep. Never unlink here.
                try {
                    const payload = rec.blob
                        ? fs.readFileSync(path.join(this.blobsDir, rec.blob), 'utf8')
                        : (rec.inline !== undefined ? rec.inline : undefined);
                    // (round 16) A sealed record carries ciphertext; unseal
                    // before applying. A missing/broken opener DROPS the
                    // record rather than writing garbage into the store.
                    let plain = payload;
                    if (rec.sealed === true) {
                        // (round 58) typed refusals: a sealed record with no
                        // opener (or one that cannot open) is a named
                        // corruption, not a bare Error on the replay path.
                        const errors = require('./error');
                        if (!this._open) {
                            throw new errors.VantError('sealed journal record but no opener',
                                { code: errors.CODES.WAL_SEALED_NO_OPENER, retryable: false });
                        }
                        plain = this._open(payload);
                        if (typeof plain !== 'string') {
                            throw new errors.VantError('sealed journal record did not open',
                                { code: errors.CODES.WAL_SEALED_UNOPENABLE, retryable: false });
                        }
                    }
                    applyFn(rec.op, rel, plain);
                    stats.replayed++;
                    // (pass 215) The payload is now IN the target file — its
                    // spill blob is recoverable no more. Unlink AFTER the
                    // apply (a leak, not a loss): the crashed-intent recovery
                    // used to leave this blob behind forever.
                    if (rec.blob) this._unlinkBlob(rec.blob);
                    _emit('wal:replayed', { op: rec.op, file: rel });
                    // resolved marker (append-only, crash-safe): status/compaction
                    // and future replays see this intent as handled
                    this._append({ seq: rec.seq, file: rel, resolved: true, ts: Date.now() });
                } catch (e) {
                    stats.dropped++; // missing blob etc. — never throw out of replay
                    // (round 17) An intent that CANNOT be applied (missing blob,
                    // a delete that keeps failing on a directory) used to be
                    // retried on every open and, because pending intents block
                    // compaction, grew the journal without bound. Resolve it
                    // once with an ABORT tombstone so it stops being pending.
                    try {
                        this._append({ seq: rec.seq, file: rel, abort: true, reason: String((e && e.message) || e).slice(0, 120), ts: Date.now() });
                    } catch (e2) { /* never throw out of replay */ }
                }
            }
            this.compact();
            // (round 19) Sealing stopped NEW plaintext; it did not clean the
            // copy already on disk. A journal written before round 16 still
            // holds raw payloads inline and in .wal/blobs/*, so re-journal any
            // such record in its sealed form on open.
            if (this._seal) this.scrubPlaintext();
        } catch (e) {
            // (#163) journal unreadable at a deeper level (permissions, IO):
            // the store still opens (never-throw contract) but this is DENIED,
            // not absent — say so loudly instead of pretending a fresh log.
            stats.denied++;
            console.error('[WAL] Journal replay failed (' + e.message + ') — ' +
                'marked DENIED, not empty (#163).');
            _emit('wal:denied', { file: this.logPath, error: e.message });
        }
        return stats;
    }

    /** Before a mutation lands: append intent (spilling large payloads). */
    intent(op, file, content) {
        try {
            if (!this.enabled) return null;
            const rel = this._resolveRel(file);
            if (!rel) return null;
            const rec = { seq: this._nextSeq(), op, file: rel, ts: Date.now() };
            if (op === 'write') {
                const s = typeof content === 'string' ? content : JSON.stringify(content);
                if (typeof s !== 'string') { rec.inline = null; }
                else {
                    // (round 16) Seal BEFORE journaling. The journal is a
                    // durable COPY of the payload; on an encrypted store that
                    // copy was plaintext (inline up to 64 KB per record, and
                    // spilled blobs named by the plaintext's own sha256).
                    // A store with no seal hook keeps today's bytes exactly.
                    let stored = s;
                    if (this._seal) {
                        try { stored = String(this._seal(s)); }
                        catch (e) {
                            // NEVER journal plaintext when sealing was asked
                            // for: skip the record (the write still lands; it
                            // loses only crash-recovery for this mutation).
                            if (!this._sealBroken) {
                                this._sealBroken = true;
                                console.error('[WAL] seal failed (' + (e.message || e) + ') — journaling DISABLED for this store rather than storing plaintext.');
                            }
                            return null;
                        }
                        rec.sealed = true;
                    }
                    if (stored.length <= MAX_INLINE) { rec.inline = stored; }
                    else {
                        this._ensureDirs();
                        // (Wave C) digest via lib/hash.js — identical bytes
                        const digest = require('./hash').sha256(stored);
                        // (P2 #27) atomic — a torn blob would fail replay digest checks
                        // and strand the journaled intent.
                        require('./primitives').atomicWriteFile(path.join(this.blobsDir, digest), stored);
                        rec.blob = digest;
                        // (pass 215) Track for the done/abort cleanup below.
                        this._pendingBlobs.set(rec.seq, digest);
                    }
                }
            }
            this._append(rec);
            _emit('wal:intent', { op, file: rec.file, seq: rec.seq, spilled: !!rec.blob });
            return rec.seq;
        } catch (e) { return null; }
    }    /** After the mutation landed: append DONE ack (empty record, compacts away).
     * Carries the file so per-file last-state scans (status/compaction) work. */
    done(seq, file) {
        try {
            if (!this.enabled || !seq) return false;
            // Normalize the file the same way intent() stores it. FileStorage
            // accepts paths like 'a//b.txt'; storing the raw spelling in the
            // DONE record gave the ack a different journal key than the
            // intent, so replay kept reporting a pending intent after a
            // successful write (and could replay it again).
            const rel = this._resolveRel(file);
            if (!rel) return false;
            this._append({ seq, done: true, file: rel, ts: Date.now() });
            // (pass 215) The mutation landed — its spill blob is no longer
            // recoverable data. Unlink the moment the ack is durable.
            if (this._pendingBlobs.has(seq)) {
                this._unlinkBlob(this._pendingBlobs.get(seq));
                this._pendingBlobs.delete(seq);
            }
            _emit('wal:done', { seq, file });
            return true;
        } catch (e) { return false;
        }
    }    
    /** Mark an intent as rolled back; replay skips it. Carries the file. */
    abort(seq, file) {
        try {
            if (!this.enabled || !seq) return false;
            const rel = this._resolveRel(file);
            if (!rel) return false;
            this._append({ seq, abort: true, file: rel, ts: Date.now() });
            // (pass 215) Rolled back — the spill payload will never be
            // applied; replay skips aborts, so the blob is unreachable.
            if (this._pendingBlobs.has(seq)) {
                this._unlinkBlob(this._pendingBlobs.get(seq));
                this._pendingBlobs.delete(seq);
            }
            return true;
        } catch (e) { return false;
        }
    }

    /**
     * Drop the journal entirely (after a verified-clean replay or explicit
     * reset). REFUSES while intents are still unaccounted for — a blind rm
     * deleted recoverable writes the caller never inspected. `force:true` is
     * the explicit abandon (`vant wal --reset --yes`).
     */
    reset(opts = {}) {
        try {
            if (!fs.existsSync(this.dir)) return true;
            // (round 58) pendingCount() is 0 for a denial; destroying on that
            // answer would discard a journal nobody could read.
            if (opts.force !== true) {
                const pv = this.pendingVerdict();
                if (pv.count > 0) return false;
                if (pv.state === 'denied' || pv.state === 'corrupt' || pv.state === 'error') return false;
            }
            fs.rmSync(this.dir, { recursive: true, force: true });
            return true;
        } catch (e) { return false; }
    }

    /** Truncate the log when it is DONE/ABORT-only or oversized. */
    /**
     * (round 58) Parse once, count what was there and what could not be read.
     * The old `_pendingFrom` skipped unparseable lines silently, so garbage and
     * an empty journal were the same answer - the same class `replay()`'s
     * `dropped` counter already refuses to hide.
     */
    _parseJournal(raw) {
        const last = new Map();
        let records = 0;
        let dropped = 0;
        let lines = 0;
        for (const line of String(raw || '').split('\n').filter(Boolean)) {
            lines++;
            let rec;
            try { rec = JSON.parse(line); } catch (e) { dropped++; continue; }
            if (!rec || typeof rec.file !== 'string') { dropped++; continue; }
            records++;
            // Same canonical key as replay(): a non-canonical spelling and a
            // resolved marker for the same file must resolve to one entry.
            last.set(this._resolveRel(rec.file) || rec.file, rec);
        }
        return { last, records, dropped, lines };
    }

    /** Latest record per file → how many intents are still unaccounted for. */
    _pendingFrom(raw) {
        const parsed = this._parseJournal(raw);
        return [...parsed.last.values()].filter(r => !r.done && !r.abort && !r.resolved);
    }

    /** Pending intents currently in the journal (0 when absent/unreadable). */
    pendingCount() {
        try {
            if (!fs.existsSync(this.logPath)) return 0;
            return this._pendingFrom(fs.readFileSync(this.logPath, 'utf8')).length;
        } catch (e) { return 0; }
    }

    /**
     * (round 58) The verdict behind `pendingCount()`: which state the journal
     * is in, and how many lines could not be parsed. A caller that is about to
     * DESTROY or rewrite the journal must not read a denial as "zero pending".
     *   absent | readable | corrupt (non-empty, no parseable record) | denied
     */
    pendingVerdict() {
        try {
            if (!fs.existsSync(this.logPath)) return { count: 0, state: 'absent' };
            let raw;
            try { raw = fs.readFileSync(this.logPath, 'utf8'); }
            catch (e) {
                return { count: 0, state: 'denied', reason: e.message, code: 'WAL_JOURNAL_DENIED' };
            }
            const parsed = this._parseJournal(raw);
            const pending = [...parsed.last.values()].filter(r => !r.done && !r.abort && !r.resolved);
            const state = (parsed.lines > 0 && parsed.records === 0) ? 'corrupt' : 'readable';
            return {
                count: pending.length, state, records: parsed.records,
                dropped: parsed.dropped, lines: parsed.lines,
                ...(state === 'corrupt' ? { code: 'WAL_JOURNAL_CORRUPT' } : {})
            };
        } catch (e) {
            return { count: 0, state: 'error', reason: e.message };
        }
    }

    /** Truncate under the journal lock, and only if the bytes are unchanged. */
    _truncateUnderLock(raw, opts = {}) {
        const swap = () => {
            let now;
            try { now = fs.readFileSync(this.logPath, 'utf8'); } catch (e) { return { compacted: false, reason: 'missing' }; }
            // (round 16) The truncate used to be decided from a read taken
            // OUTSIDE any lock, so a record another process appended after the
            // read was erased by the rename — a pending intent, silently. Only
            // rewrite the exact bytes we analyzed.
            if (now !== raw) return { compacted: false, reason: 'contended' };
            // (P2 #27) atomic truncate — a torn truncate could leave the log
            // half-erased, resurrecting stale intents at replay.
            require('./primitives').atomicWriteFile(this.logPath, '');
            // (pass 215) The journal is empty by definition, so EVERY blob
            // still on disk is unreferenced debris. Full sweep so the
            // truncate also clears the burst the journal channeled.
            try {
                const names = fs.existsSync(this.blobsDir) ? fs.readdirSync(this.blobsDir) : [];
                for (const n of names) this._unlinkBlob(n);
            } catch (e2) { /* best effort */ }
            return {
                compacted: true, kept: 0,
                dropped: Number(opts.dropped) || 0,
                ...(opts.corrupt ? { corrupt: true } : {})
            };
        };
        try {
            const r = require('./lock').withLockSync(this._lockPath(), swap, { waitMs: 1000, staleMs: 5000 });
            if (r && r.aborted) return { compacted: false, reason: 'locked' };
            return r || { compacted: false, reason: 'error' };
        } catch (e) {
            // Lock unavailable: fall back to the swap (a rare lost record beats
            // a journal that can never be compacted).
            try { return swap(); } catch (e2) { return { compacted: false, reason: 'error' }; }
        }
    }

    compact() {
        try {
            if (!fs.existsSync(this.logPath)) return { compacted: false, reason: 'missing' };
            const raw = fs.readFileSync(this.logPath, 'utf8');
            const size = Buffer.byteLength(raw, 'utf8');
            if (size <= MAX_LOG_BYTES) return { compacted: false, reason: 'under-limit' };
            const parsed = this._parseJournal(raw);
            const pending = [...parsed.last.values()].filter(r => !r.done && !r.abort && !r.resolved);
            if (pending.length > 0) return { compacted: false, reason: 'pending-intents', pending: pending.length };
            // (round 58) An oversized journal whose every line is unparseable
            // still has to be bounded - but the verdict must say it discarded
            // corruption rather than report a clean compaction of nothing.
            const corrupt = parsed.lines > 0 && parsed.records === 0;
            return this._truncateUnderLock(raw, { dropped: parsed.dropped, corrupt });
        } catch (e) {
            return { compacted: false, reason: 'error' };
        }
    }

    /**
     * LEGACY PLAINTEXT SCRUB (round 19). Round 16 sealed new intents, but an
     * encrypted install upgraded in place still carries the journal it wrote
     * BEFORE that: raw payloads inline in wal.log and raw spill blobs named by
     * the plaintext's own digest. Sealing new writes cannot retract bytes that
     * are already there, so on open (replay, with a seal hook) every
     * payload-bearing record without rec.sealed is re-journaled sealed:
     * inline -> sealed inline (or a ciphertext-named blob when it grows),
     * blob -> a new blob named by the ciphertext, old blob unlinked.
     * A record whose scrub throws is left EXACTLY as it was: losing a
     * recoverable intent is worse than a plaintext line the next open retries.
     * Returns {scrubbed, reason?}.
     */
    scrubPlaintext() {
        // (T1250-VANT-0Z51Z) A missing journal has nothing to scrub. Without
        // this check EVERY FileStorage construction on an encrypted store (WAL
        // off) still created .wal/, took wal.lock with a temp-file fsync and
        // unlinked it — ~14 extra fsyncs per audit append. Do not create or
        // lock a journal that does not exist.
        try {
            if (!fs.existsSync(this.logPath)) return { scrubbed: 0, reason: 'missing' };
        } catch (e) { return { scrubbed: 0, reason: 'missing' }; }
        const swap = () => {
            let raw;
            try { raw = fs.readFileSync(this.logPath, 'utf8'); } catch (e) { return { scrubbed: 0, reason: 'missing' }; }
            const out = [];
            let scrubbed = 0;
            for (const line of raw.split('\n').filter(Boolean)) {
                let rec;
                try { rec = JSON.parse(line); } catch (e) { out.push(line); continue; }
                if (!rec || rec.sealed === true || (rec.inline === undefined && rec.blob === undefined)) {
                    out.push(line);
                    continue;
                }
                try {
                    let plain;
                    let oldDigest = null;
                    if (rec.inline !== undefined) plain = rec.inline;
                    else {
                        if (!BLOB_RE.test(String(rec.blob))) { out.push(line); continue; }
                        oldDigest = rec.blob;
                        plain = fs.readFileSync(path.join(this.blobsDir, oldDigest), 'utf8');
                    }
                    const sealed = String(this._seal(plain));
                    if (sealed.length <= MAX_INLINE) {
                        rec.inline = sealed;
                        delete rec.blob;
                    } else {
                        this._ensureDirs();
                        const digest = require('./hash').sha256(sealed);
                        require('./primitives').atomicWriteFile(path.join(this.blobsDir, digest), sealed);
                        rec.blob = digest;
                        delete rec.inline;
                        // The plaintext blob is now unreferenced debris: unlink
                        // it, or the scrub would leave the very bytes it came
                        // to remove sitting in .wal/blobs.
                        if (oldDigest && oldDigest !== digest) this._unlinkBlob(oldDigest);
                    }
                    rec.sealed = true;
                    if (this._pendingBlobs.has(rec.seq) && this._pendingBlobs.get(rec.seq) !== rec.blob) {
                        this._unlinkBlob(this._pendingBlobs.get(rec.seq));
                        this._pendingBlobs.delete(rec.seq);
                    }
                    out.push(JSON.stringify(rec));
                    scrubbed++;
                } catch (e) {
                    out.push(line); // never lose an intent to a scrub
                }
            }
            if (scrubbed === 0) return { scrubbed: 0, reason: 'already-sealed' };
            // Compare-and-swap under the journal lock: a peer that appended
            // since our read keeps its record.
            let now;
            try { now = fs.readFileSync(this.logPath, 'utf8'); } catch (e) { return { scrubbed: 0, reason: 'missing' }; }
            if (now !== raw) return { scrubbed: 0, reason: 'contended' };
            require('./primitives').atomicWriteFile(this.logPath, out.length ? out.join('\n') + '\n' : '');
            return { scrubbed };
        };
        try {
            const r = require('./lock').withLockSync(this._lockPath(), swap, { waitMs: 1000, staleMs: 5000 });
            if (r && r.aborted) return { scrubbed: 0, reason: 'locked' };
            return r || { scrubbed: 0, reason: 'error' };
        } catch (e) {
            try { return swap(); } catch (e2) { return { scrubbed: 0, reason: 'error' }; }
        }
    }

    /** Best-effort fsync of the journal file (called after acks). */
    sync() {
        try {
            if (!this.enabled || !fs.existsSync(this.logPath)) return false;
            const fd = fs.openSync(this.logPath, 'r+');
            try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
            return true;
        } catch (e) { return false; }
    }
}

module.exports = { Wal, WAL_DIR, MAX_INLINE, MAX_LOG_BYTES, NAME_RE };
