'use strict';

/**
 * WAL ↔ Snapshot Interplay (#151) — storage, 3/5
 * ===============================================
 *
 * The WAL grows; recovery replays an unbounded log with no fast-forward.
 * The relationship should be mechanical: SNAPSHOTS ARE LOG CHECKPOINTS.
 *
 *   - every N log entries, snapshot the state root (hash + node set),
 *   - recovery: load latest snapshot, replay only entries after it,
 *   - snapshots are content-addressed (hash of the node set), so two
 *     processes compare "same checkpoint?" with one string,
 *   - BOUNDED snapshot history (last K); the log truncates past the oldest
 *     retained snapshot.
 *
 * Storage-agnostic: the caller supplies (a) applyRecord(record) to fold a
 * log entry into state, (b) serialize()/restore(cp) for the state payload.
 * Works with lib/wal.js's journal or any append-only record source.
 *
 * Engine-parity series (storage, 3/5).
 */

const fs = require('fs');
const path = require('path');
const _crypto = require('crypto');
// atomic writes route through the one shared helper (the atomic-writes
// structural gate enforces this for every final-path write)
const atomicWriteFile = require('../primitives').atomicWriteFile;

function _vantErr(msg, code) {
    return new (require('../error').VantError)(msg, { code, retryable: false });
}

/** Deterministic checkpoint id: hash of the serialized state (via lib/hash.js, Wave C). */
function checkpointId(serialized) {
    return require('../hash').sha256(serialized);
}

class SnapshottedLog {
    /**
     * @param {object} opts
     * @param {string} opts.dir - directory for wal.log + snapshots/
     * @param {(record:object)=>void} opts.applyRecord - fold one log record into state
     * @param {()=>string} opts.serialize - full state → deterministic string
     * @param {(s:string)=>void} opts.restore - string → state (replaces)
     * @param {number} [opts.everyN] - snapshot interval (records), default 100
     * @param {number} [opts.keepK] - snapshot history bound, default 3
     */
    constructor(opts) {
        if (!opts || typeof opts.dir !== 'string' || !opts.dir) {
            throw _vantErr('checkpoint: dir required', 'E_CHECKPOINT_DIR');
        }
        for (const [k, t] of [['applyRecord', 'function'], ['serialize', 'function'], ['restore', 'function']]) {
            if (typeof opts[k] !== t) throw _vantErr('checkpoint: ' + k + ' required', 'E_CHECKPOINT_INPUT');
        }
        this.dir = opts.dir;
        this.logPath = path.join(this.dir, 'wal.log');
        this.snapDir = path.join(this.dir, 'snapshots');
        this._applyRecord = opts.applyRecord;
        this._serialize = opts.serialize;
        this._restore = opts.restore;
        this.everyN = opts.everyN > 0 ? opts.everyN : 100;
        this.keepK = opts.keepK > 0 ? opts.keepK : 3;
        // (round 16) Resume past the log on disk. A second process (daemon +
        // CLI) that opened the same log started at 0 and REUSED seq numbers
        // another writer had already used — two records could claim the same
        // seq, which is the ordering key recovery ranks on.
        this._seq = this._resumeSeq();
        this._sinceSnapshot = 0;
    }

    _ensure() {
        fs.mkdirSync(this.snapDir, { recursive: true });
    }

    /** Highest seq already in the log (0 when absent/unreadable/torn). */
    _resumeSeq() {
        try {
            const raw = fs.readFileSync(this.logPath, 'utf8');
            let max = 0;
            for (const line of raw.split('\n')) {
                if (!line.trim()) continue;
                let rec;
                try { rec = JSON.parse(line); } catch (e) { break; /* torn tail */ }
                if (rec && Number.isFinite(rec.seq) && rec.seq > max) max = rec.seq;
            }
            return max;
        } catch (e) { return 0; }
    }

    _snapshotPaths() {
        // (round 15) Ordering by SEQ ALONE is not an order. Two snapshots taken
        // with no append between them share a seq (a manual snapshot right after
        // an interval one), and the tie fell back to readdir order — recover()
        // then restored the OLDER of the two, with no later log record to replay
        // the newer state back in (probe: same seq, states {v:2} then {v:1};
        // recover() restored v1). Ties break by mtime, then by name.
        try {
            return fs.readdirSync(this.snapDir)
                .filter(f => f.endsWith('.snap') && /^[0-9]+-[0-9a-f]{64}\.snap$/.test(f));
        } catch (e) { return []; }
    }

    /**
     * Snapshots in TRUE age order: (seq, then the snapshot's own ts field).
     *
     * (round 15) Ordering by SEQ ALONE is not an order. Two snapshots taken
     * with no append between them share a seq (a manual snapshot right after an
     * interval one), and the tie fell back to readdir order — recover() then
     * restored the OLDER of the two, with no later log record to replay the
     * newer state back in (probe: same seq, states {v:2} then {v:1}; recover()
     * restored v1). The `ts` field is written into every snapshot, so rank on
     * the data rather than on the directory's iteration order.
     */
    _rankedSnapshots() {
        const ranked = [];
        for (const name of this._snapshotPaths()) {
            let seq = parseInt(name.split('-')[0], 10);
            let ts = 0;
            try {
                const cp = JSON.parse(fs.readFileSync(path.join(this.snapDir, name), 'utf8'));
                if (Number.isFinite(cp.seq)) seq = cp.seq;
                if (Number.isFinite(cp.ts)) ts = cp.ts;
            } catch (e) { ts = 0; /* unreadable: ranked as oldest; recover names it */ }
            ranked.push({ name, seq: Number.isFinite(seq) ? seq : 0, ts });
        }
        return ranked.sort((a, b) => (a.seq - b.seq) || (a.ts - b.ts) || a.name.localeCompare(b.name));
    }

    /** Append one record to the log; snapshot when the interval elapses.
     * The record is folded into the LIVE state via applyRecord first — the
     * log is the source of truth and append must not leave state stale
     * (a snapshot taken here would otherwise checkpoint an old world). */
    append(record) {
        this._ensure();
        this._seq++;
        const line = JSON.stringify({ seq: this._seq, ...record }) + '\n';
        fs.appendFileSync(this.logPath, line);
        this._applyRecord(record);
        this._sinceSnapshot++;
        let snapshotted = null;
        if (this._sinceSnapshot >= this.everyN) {
            snapshotted = this.snapshot('interval(' + this.everyN + ')');
        }
        return { seq: this._seq, snapshotted };
    }

    /**
     * Take a snapshot NOW. Content-addressed: the id is the hash of the
     * serialized state, so two processes compare checkpoints with one
     * string. Deterministic boundary: the snapshot records the log seq it
     * covers, given the same log the boundary is identical.
     */
    snapshot(cause) {
        this._ensure();
        const serialized = this._serialize();
        const id = checkpointId(serialized);
        const file = path.join(this.snapDir, this._seq + '-' + id + '.snap');
        atomicWriteFile(file, JSON.stringify({
            id,
            seq: this._seq,
            cause: String(cause || '').slice(0, 120),
            ts: Date.now(),
            state: serialized
        }));
        this._sinceSnapshot = 0;
        this._pruneSnapshots();
        this._truncateLogPastOldest();
        return { id, seq: this._seq, file };
    }

    _pruneSnapshots() {
        const snaps = this._rankedSnapshots();
        const excess = snaps.length - this.keepK;
        for (let i = 0; i < excess; i++) {
            try { fs.unlinkSync(path.join(this.snapDir, snaps[i].name)); } catch (e) { /* best effort */ }
        }
    }

    /** Log truncates past the oldest retained snapshot (bounded recovery). */
    _truncateLogPastOldest() {
        const snaps = this._rankedSnapshots();
        if (snaps.length === 0) return;
        const oldestSeq = snaps[0].seq;
        try {
            const raw = fs.readFileSync(this.logPath, 'utf8');
            const lines = raw.split('\n').filter(Boolean);
            const kept = [];
            for (let i = 0; i < lines.length; i++) {
                const line = lines[i];
                let rec;
                try { rec = JSON.parse(line); } catch (e) {
                    // (round 15) Keeping an unparseable line re-wrote the
                    // corruption into the truncated log, so every later
                    // recover() refused forever with no scrub path (the only
                    // exit was deleting the log and the state it covers). A torn
                    // TAIL is dropped; mid-file corruption refuses the snapshot
                    // rather than being carried forward.
                    if (i === lines.length - 1) continue;
                    throw _vantErr('checkpoint: refusing to snapshot over a corrupt log record (line ' + (i + 1) + ')', 'E_LOG_DENIED');
                }
                if (rec && rec.seq > oldestSeq) kept.push(line);
            }
            // (round 16) Compare-and-swap: two processes truncate this log, and
            // the rebuild is decided from bytes read OUTSIDE any lock — a
            // record appended after that read was erased by the rename. Only
            // rewrite the exact bytes we analyzed.
            let now;
            try { now = fs.readFileSync(this.logPath, 'utf8'); } catch (e) { return; }
            if (now !== raw) return; // a peer appended: leave it for the next snapshot
            atomicWriteFile(this.logPath, kept.length ? kept.join('\n') + '\n' : '');
        } catch (e) {
            if (e && e.code === 'E_LOG_DENIED') throw e;
            if (e && e.code === 'ENOENT') return; // log missing = nothing to truncate
            /* other IO: leave the log alone rather than truncate blind */
        }
    }

    /**
     * Recovery: load latest snapshot (fast-forward), replay ONLY entries
     * after it. Deterministic: same log → same boundary → same state.
     *
     * DENIAL ≠ ABSENCE (#163): an unreadable log is E_LOG_DENIED, not
     * "empty log, fresh state". Only a provably missing log starts clean.
     */
    recover() {
        this._ensure();
        const snaps = this._rankedSnapshots();
        let state = null;
        let fromSeq = 0;
        if (snaps.length > 0) {
            const newest = snaps[snaps.length - 1].name;
            try {
                const cp = JSON.parse(fs.readFileSync(path.join(this.snapDir, newest), 'utf8'));
                this._restore(cp.state);
                state = cp.id;
                fromSeq = cp.seq;
            } catch (e) {
                throw _vantErr('checkpoint: latest snapshot unreadable — refusing fresh start: ' + e.message, 'E_SNAPSHOT_DENIED');
            }
        }
        // The append counter must resume PAST everything recovered: a fresh
        // instance started at seq 0, so post-restart appends reused seqs at
        // or below the snapshot boundary -- the next recover() skipped them
        // as "covered by snapshot" and the next snapshot sorted as oldest.
        this._seq = Math.max(this._seq, fromSeq);
        let logLines;
        try {
            if (!fs.existsSync(this.logPath)) {
                // ABSENT: provably missing — a legit fresh start, loudly noted
                return { recovered: true, fromSnapshot: state, replayed: 0, fromSeq, freshStart: snaps.length === 0 };
            }
            logLines = fs.readFileSync(this.logPath, 'utf8');
        } catch (e) {
            throw _vantErr('checkpoint: log unreadable — DENIED, not absent (#163): ' + e.message, 'E_LOG_DENIED');
        }
        let replayed = 0;
        const lines = logLines.split('\n').filter(Boolean);
        for (let i = 0; i < lines.length; i++) {
            const line = lines[i];
            let rec;
            try { rec = JSON.parse(line); } catch (e) {
                // (round 15) The old test was `line !== <text of last line>`, and
                // `rec` was ALWAYS undefined in this catch — so two identical
                // garbage lines mid-log compared equal to the tail and were
                // skipped as 'torn tail', silently DROPPING a record (probe:
                // valid record + GARBAGE + GARBAGE → recovered:true, replayed:1).
                // Position, not text, decides: only the LAST line may be torn.
                if (i !== lines.length - 1) {
                    throw _vantErr('checkpoint: corrupt log record mid-file (line ' + (i + 1) + ')', 'E_LOG_DENIED');
                }
                continue; // torn tail: skip
            }
            if (Number.isFinite(rec.seq) && rec.seq > this._seq) this._seq = rec.seq;
            if (rec.seq <= fromSeq) continue; // covered by snapshot — fast-forwarded
            this._applyRecord(rec);
            replayed++;
        }
        // A torn tail is only tolerable while it is the LAST line: the next
        // append() glues its record onto the partial line, which is then
        // corruption mid-file and every later recover() refuses with
        // E_LOG_DENIED. Close it off now -- drop a torn partial tail, or
        // terminate a complete-but-unterminated final record.
        if (logLines.length > 0 && !logLines.endsWith('\n')) {
            const cut = logLines.lastIndexOf('\n') + 1;
            let complete = true;
            try { JSON.parse(logLines.slice(cut)); } catch (e) { complete = false; }
            try {
                if (complete) fs.appendFileSync(this.logPath, '\n');
                else fs.truncateSync(this.logPath, Buffer.byteLength(logLines.slice(0, cut), 'utf8'));
            } catch (e) { /* best effort: a torn tail is still skipped while it stays last */ }
        }
        return { recovered: true, fromSnapshot: state, replayed, fromSeq, freshStart: false };
    }

    /** "Are we at the same checkpoint?" — one string comparison. */
    currentCheckpointId() {
        return checkpointId(this._serialize());
    }
}

module.exports = { SnapshottedLog, checkpointId };
