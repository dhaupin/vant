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
 *     blob?:'sha256hex', inline?:string, done?:bool, abort?:bool }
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
    }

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
        // A crash mid-append leaves a torn line with no newline. The first
        // append of this instance closes it off; otherwise the record is
        // glued onto the partial bytes and replay drops BOTH -- the very
        // intent the journal exists to recover is lost. (Later appends of
        // this instance always follow one of its own complete lines.)
        let prefix = '';
        if (!this._tailChecked) {
            this._tailChecked = true;
            if (this._endsTorn()) prefix = '\n';
        }
        const fd = fs.openSync(this.logPath, 'a');
        try {
            fs.writeSync(fd, prefix + JSON.stringify(record) + '\n');
            try { fs.fsyncSync(fd); } catch (e) { /* best effort */ }
        } finally {
            fs.closeSync(fd);
        }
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
                last.set(rec.file, rec);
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
                    applyFn(rec.op, rel, payload);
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
                }
            }
            this.compact();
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
                else if (s.length <= MAX_INLINE) { rec.inline = s; }
                else {
                    this._ensureDirs();
                    // (Wave C) digest via lib/hash.js — identical bytes
                    const digest = require('./hash').sha256(s);
                    // (P2 #27) atomic — a torn blob would fail replay digest checks
                    // and strand the journaled intent.
                    require('./primitives').atomicWriteFile(path.join(this.blobsDir, digest), s);
                    rec.blob = digest;
                    // (pass 215) Track for the done/abort cleanup below.
                    this._pendingBlobs.set(rec.seq, digest);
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
            this._append({ seq, done: true, file, ts: Date.now() });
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
            this._append({ seq, abort: true, file, ts: Date.now() });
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

    /** Drop the journal entirely (after a verified-clean replay or explicit reset). */
    reset() {
        try {
            if (!fs.existsSync(this.dir)) return true;
            fs.rmSync(this.dir, { recursive: true, force: true });
            return true;
        } catch (e) { return false; }
    }

    /** Truncate the log when it is DONE/ABORT-only or oversized. */
    compact() {
        try {
            if (!fs.existsSync(this.logPath)) return { compacted: false, reason: 'missing' };
            const size = fs.statSync(this.logPath).size;
            if (size <= MAX_LOG_BYTES) return { compacted: false, reason: 'under-limit' };

            const lines = fs.readFileSync(this.logPath, 'utf8').split('\n').filter(Boolean);
            // keep only the latest record per file when ALL of them are ack'd
            const last = new Map();
            for (const line of lines) {
                try {
                    const rec = JSON.parse(line);
                    if (rec && typeof rec.file === 'string') last.set(rec.file, rec);
                } catch (e) { /* skip corrupt */ }
            }
            const pending = [...last.values()].filter(r => !r.done && !r.abort && !r.resolved);
            if (pending.length === 0) {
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
                return { compacted: true, kept: 0 };
            }
            return { compacted: false, reason: 'pending-intents', pending: pending.length };
        } catch (e) {
            return { compacted: false, reason: 'error' };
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
