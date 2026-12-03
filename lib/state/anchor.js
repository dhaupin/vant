'use strict';

/**
 * Root-Hash Content Anchor (#152) — storage, 4/5
 * ===============================================
 *
 * `lib/anchor.js` anchors PATHS (where is the install). This anchors STATE.
 * The state root hash is itself an anchor: written with a timestamp and a
 * short cause string into an append-only ledger (a git commit hash per
 * anchor is the natural carrier for a git-native system — pass the commit
 * as `carrier`).
 *
 * Now:
 *   - "same state?" between two agents = compare one hex string,
 *   - tamper evidence = recompute root over current nodes, compare to last
 *     anchor,
 *   - audit = the anchor chain IS the history.
 *
 * Ledger is append-only JSONL; survives process restarts via the file
 * carrier (default: under the brain's state dir, gitignored like all
 * protocol state).
 *
 * Engine-parity series (storage, 4/5).
 */

const fs = require('fs');
const path = require('path');

function _vantErr(msg, code) {
    return new (require('../error').VantError)(msg, { code, retryable: false });
}

class StateAnchor {
    /**
     * @param {string} ledgerPath - append-only JSONL file (carrier)
     */
    constructor(ledgerPath) {
        if (typeof ledgerPath !== 'string' || !ledgerPath) {
            throw _vantErr('state.anchor: ledgerPath required', 'E_ANCHOR_PATH');
        }
        this.ledgerPath = ledgerPath;
        this._idx = null; // lastFor() incremental index (perf; see lastFor)
    }

    _readAll() {
        try {
            if (!fs.existsSync(this.ledgerPath)) return [];
            const lines = fs.readFileSync(this.ledgerPath, 'utf8').split('\n').filter(Boolean);
            const out = [];
            for (const line of lines) {
                try { out.push(JSON.parse(line)); } catch (e) { /* torn tail line — anchors are append-only, skip */ }
            }
            return out;
        } catch (e) {
            // unreadable ledger is a DENIED situation, not an empty one (#163):
            // surface it — verify() must not bless an unreadable history
            throw _vantErr('state.anchor: ledger unreadable: ' + e.message, 'E_ANCHOR_READ');
        }
    }

    /**
     * Record {root_hash, timestamp, cause} append-only. Optional carrier
     * (e.g. a git commit hash) rides the entry. Returns the entry.
     */
    anchor(rootHash, cause, carrier) {
        if (typeof rootHash !== 'string' || !/^[0-9a-f]{64}$/.test(rootHash)) {
            throw _vantErr('state.anchor: rootHash must be a sha256 hex string', 'E_ANCHOR_INPUT');
        }
        const entry = {
            root_hash: rootHash,
            timestamp: Date.now(),
            cause: String(cause || '').slice(0, 200),
            carrier: carrier === undefined ? null : String(carrier)
        };
        fs.mkdirSync(path.dirname(this.ledgerPath), { recursive: true });
        // A crash mid-append leaves a torn line with no newline; appending
        // straight after it glued this entry onto the partial bytes and the
        // reader skipped both -- the newest anchor silently vanished. Start
        // on a fresh line whenever the ledger does not end with one.
        fs.appendFileSync(this.ledgerPath, (this._endsTorn() ? '\n' : '') + JSON.stringify(entry) + '\n');
        return entry;
    }

    /** True when the ledger is non-empty and its last byte is not a newline. */
    _endsTorn() {
        let fd = null;
        try {
            fd = fs.openSync(this.ledgerPath, 'r');
            const size = fs.fstatSync(fd).size;
            if (size === 0) return false;
            const b = Buffer.alloc(1);
            fs.readSync(fd, b, 0, 1, size - 1);
            return b[0] !== 0x0a;
        } catch (e) {
            return false; // missing ledger: nothing to close off
        } finally {
            if (fd !== null) { try { fs.closeSync(fd); } catch (e) { /* closed */ } }
        }
    }

    /** Latest anchor entry, or { state: 'ABSENT' } (#163 typed absence). */
    last() {
        const all = this._readAll();
        if (all.length === 0) return { state: 'ABSENT' };
        return { state: 'PRESENT', entry: all[all.length - 1] };
    }

    /** Full chain (audit = the chain IS the history). */
    chain() { return this._readAll(); }

    /**
     * Latest entry whose `carrier` === carrier: { state: 'PRESENT', entry }
     * or { state: 'ABSENT' }. Same answer as
     * `chain().filter(e => e.carrier === carrier).pop()`, without re-reading
     * the whole ledger per call (perf): the file is append-only, so an
     * incremental index parses only the bytes appended since the last call.
     * The index keeps each carrier's last RAW line and re-parses it on
     * return, so callers get a fresh object exactly like a full read. A
     * replaced inode (temp+rename rewrite), a shrink, or a changed final
     * consumed row rebuilds from byte 0; an in-place edit of an OLDER row
     * that keeps the size is outside the append-only contract and is only
     * seen on the next rebuild. Anything unusual (non-string carrier,
     * unreadable file, a `null` row the full scan would throw on) takes the
     * full-scan path.
     */
    lastFor(carrier) {
        const hit = typeof carrier === 'string' ? this._indexLookup(carrier) : null;
        if (hit) return hit;
        const entries = this.chain().filter(e => e.carrier === carrier);
        if (entries.length === 0) return { state: 'ABSENT' };
        return { state: 'PRESENT', entry: entries[entries.length - 1] };
    }

    /** Incremental index refresh + lookup. null = take the full-scan path. */
    _indexLookup(carrier) {
        let fd = null;
        try {
            let st;
            try { st = fs.statSync(this.ledgerPath); } catch (e) {
                if (e.code !== 'ENOENT') return null;
                this._idx = null;
                return { state: 'ABSENT' };
            }
            if (!st.isFile()) return null;
            let idx = this._idx;
            if (!idx || idx.dev !== st.dev || idx.ino !== st.ino || st.size < idx.offset) {
                idx = { dev: st.dev, ino: st.ino, offset: 0, tail: Buffer.alloc(0), last: new Map(), poisoned: false };
            }
            fd = fs.openSync(this.ledgerPath, 'r');
            if (idx.offset > 0) {
                // the consumed prefix must still end in the bytes we consumed
                const probe = Buffer.alloc(idx.tail.length);
                fs.readSync(fd, probe, 0, probe.length, idx.offset - probe.length);
                if (!probe.equals(idx.tail)) {
                    idx = { dev: st.dev, ino: st.ino, offset: 0, tail: Buffer.alloc(0), last: new Map(), poisoned: false };
                }
            }
            const len = st.size - idx.offset;
            const buf = Buffer.alloc(len);
            let got = 0;
            while (got < len) {
                const n = fs.readSync(fd, buf, got, len - got, idx.offset + got);
                if (n === 0) break;
                got += n;
            }
            const fresh = buf.subarray(0, got);
            const cut = fresh.lastIndexOf(0x0a) + 1; // consume whole lines only
            // returns true when a row parses to null (the full scan throws there)
            const scan = (text, into) => {
                let poisoned = false;
                for (const line of text.split('\n')) {
                    if (!line) continue;
                    let rec;
                    try { rec = JSON.parse(line); } catch (e) { continue; } // torn line: skipped, like _readAll
                    if (rec === null) { poisoned = true; continue; }
                    if (typeof rec.carrier === 'string') into.set(rec.carrier, line);
                }
                return poisoned;
            };
            if (cut > 0) {
                if (scan(fresh.subarray(0, cut).toString('utf8'), idx.last)) idx.poisoned = true;
                idx.offset += cut;
                const keep = Math.min(256, idx.offset); // >= one full row
                idx.tail = Buffer.alloc(keep);
                fs.readSync(fd, idx.tail, 0, keep, idx.offset - keep);
            }
            this._idx = idx;
            // An unterminated final line still counts for a full read; look
            // at it without consuming it (a later append may extend it).
            const pending = new Map();
            const pendingPoisoned = cut < fresh.length && scan(fresh.subarray(cut).toString('utf8'), pending);
            if (idx.poisoned || pendingPoisoned) return null;
            const line = pending.has(carrier) ? pending.get(carrier) : idx.last.get(carrier);
            if (line === undefined) return { state: 'ABSENT' };
            return { state: 'PRESENT', entry: JSON.parse(line) };
        } catch (e) {
            this._idx = null;
            return null;
        } finally {
            if (fd !== null) { try { fs.closeSync(fd); } catch (e) { /* closed */ } }
        }
    }

    /**
     * Verify: recompute the current root (caller supplies the recomputed
     * hash — this module stays storage-agnostic) and compare to the last
     * anchor. Returns { ok, lastAnchored, firstDivergence } where
     * firstDivergence is a cause string naming the latest good anchor.
     */
    verify(currentRootHash) {
        const last = this.last();
        if (last.state === 'ABSENT') {
            return { ok: false, lastAnchored: null, firstDivergence: 'no anchors recorded yet' };
        }
        const ok = last.entry.root_hash === currentRootHash;
        return {
            ok,
            lastAnchored: last.entry,
            firstDivergence: ok ? null :
                'state diverged since anchor at ' + new Date(last.entry.timestamp).toISOString() +
                ' (cause: ' + (last.entry.cause || 'unspecified') + ')'
        };
    }
}

module.exports = { StateAnchor };
