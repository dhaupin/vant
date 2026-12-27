/**
 * Durable Bus Subscribers (pass 206, issue #183 Part A - Nervous System)
 *
 * Delivery semantics per the #183 spec: at-most-once is the DEFAULT (the
 * plain lib/event.js emit); a subscriber may OPT IN to durable delivery.
 * A durable subscriber:
 *   - records its own WATERMARK (a monotonically increasing event sequence)
 *   - events persist under the SUBSCRIBER's stateFile via the arch-A state
 *     store (models/private/<brain>/<stateFile>) - no new storage engine
 *   - replay() reads the event tail from the sink (lib/event.js observability
 *     sink, enabled explicitly) past the watermark and invokes the handler
 *     ONLY for entries it has not seen (bounded replay, the sync-pull
 *     watermark pattern)
 *
 * Contract:
 *   const sub = durableSubscriber(bus, {
 *       subscriber: 'my-sink',          // state key in the subscriber's file
 *       stateFile: 'state/my-sink.json' // brain-scoped persistence location
 *   });
 *   sub.attach('era:closed', handler);   // live in-process delivery
 *   const replayed = sub.replay();       // drain unseen events from the tail
 *
 * The sequence counter lives in the SAME subscriber state file, so the
 * watermark survives process death; replay is IDEMPOTENT (a re-drained
 * event whose seq <= watermark is skipped, not re-delivered).
 *
 * (round-25) FOUR CONTRACT FIXES, each measured before the change:
 *
 *   1. The watermark was ONE global number, advanced by whichever channel
 *      fired last. A subscriber attached to two channels therefore lost
 *      events on one of them: emit a1 (live), detach a, emit a2, emit b1 ->
 *      b1's stamp moved the global watermark past a2, and replay() answered
 *      {seen:3,delivered:0} with a2 never delivered. Positions are now
 *      PER CHANNEL (`state.channels[type]`); a legacy single
 *      `{watermark:N}` file is honoured as a floor for channels that have no
 *      position yet (the only fact that file can tell us), recorded as
 *      `legacyFloor`.
 *   2. Live delivery re-read the WHOLE sink file per event (measured 200
 *      emits: 4.7 ms with no subscriber vs 981 ms with one on a 2.1 MB
 *      sink). The last record for a channel is now read from a bounded
 *      64 KB window at the end of the file, and the channel's own record is
 *      matched by EXACT type - the old `startsWith` filter let a sibling
 *      type (`era` vs `era:closed`) supply this channel's sequence.
 *   3. Passing the factory's own Event INSTANCE silently disabled dedupe:
 *      `sinkPath`/`sinkTail` live on the module export, not on an instance,
 *      so `event.durable(event.create(), ...)` never stamped a seq and the
 *      next replay re-delivered the live event. The sink is resolved from
 *      the instance when it has the methods, else from the module (the sink
 *      is module-global, so both name the same file).
 *   4. A failed persist was invisible: state-store's persist() NEVER throws
 *      (it returns false), so the old try/catch was dead and its comment
 *      ("degrades to at-most-once") described the opposite of the risk -
 *      a lost watermark causes at-least-once DUPLICATES on restart. The
 *      verdict is now checked, `bus:durable:persist-failed` is emitted, and
 *      status() exposes it. The hydrate verdict (absent/corrupt/unmarked/
 *      apply-failed) is exposed too, so a caller can refuse to replay on a
 *      state file it could not read instead of duplicating up to MAX_TAIL.
 *
 * (round-28) TWO MORE:
 *
 *   5. A TORN POSITION JOURNAL was only REPORTED (journalRepaired on
 *      status()) while replay() kept running on the state file's OLDER
 *      positions - the caller could neither see the duplicate window nor
 *      refuse it. replay() now answers a typed refusal while a repair is
 *      outstanding, the fact is persisted (journalRepairedAt) so a restart
 *      knows too, and both honest exits are explicit: reset() clears every
 *      position (a fresh start) or replay({acceptRepair:true}) proceeds and
 *      says so in the report.
 *   6. The remaining per-event cost was the 64 KB newest-record window read.
 *      Live delivery now reads ONE record's worth of tail over a REUSED file
 *      descriptor, widening to 64 KB only when this channel has no record
 *      that close to the end. sinkSeq() is deliberately NOT used as the
 *      stamp: it is the seq of the newest append by ANY type, so a handler
 *      that emits a nested event during the same dispatch would stamp this
 *      channel at the nested event's seq and skip one on this channel. It is
 *      only a negative signal (nothing appended since the record we read).
 */

const fs = require('fs');
const path = require('path');
const store = require('./state-store');
const errors = require('./error');

const MAX_TAIL = 500;       // replay reads at most this many tail events
const MAX_LOGGED_EVENTS = 500; // per-subscriber event log cap (FIFO)
const TAIL_WINDOW_BYTES = 64 * 1024; // widened read when one record is not enough
const SMALL_WINDOW_BYTES = 4 * 1024; // (round-28) one-record fast path
const MAX_JOURNAL_LINES = 1000;      // positions folded in by the next flush
const DEFAULT_FLUSH_INTERVAL_MS = 500; // lazy log flush window (round 27)
const CHANNEL_MAX = 256;
// eslint-disable-next-line no-control-regex -- reject control characters in channel names
const CONTROL_RE = /[\u0000-\u001f\u007f]/;

function _validChannel(channel) {
    return typeof channel === 'string' && channel.length > 0 && channel.length <= CHANNEL_MAX && !CONTROL_RE.test(channel);
}

function _channelError(method) {
    return new errors.VantError('bus-durable.' + method + ': channel must be a non-empty printable string', {
        code: errors.CODES.VAF_INPUT_INVALID,
        retryable: false
    });
}

/**
 * (round-27) WHY THERE ARE TWO WRITE PATHS.
 *
 * state-store.persist() is the durable, observable write: it emits
 * `state:saved`, appends `state:persist` to the audit ledger and mirrors the
 * tree. Measured on this file's own state: 7.90 ms with the 500-row log,
 * 5.62 ms with only the positions - so the PAYLOAD was never the cost, the
 * per-call fanout is (a raw writeFileSync of the same body is 0.07 ms).
 * Calling it on every live event therefore spent ~5.7 ms/emit to record a
 * handful of integers, and each of those receipts wrote more sink/ledger
 * rows than the event itself.
 *
 * The positions are the DELIVERY CONTRACT (they are what stops a replay
 * from duplicating), so they are still written synchronously on every
 * event - as one fsynced line in an append-only POSITION JOURNAL beside the
 * state file (`models/private/<brain>/bus/<stateFile>.positions`), then
 * folded into the arch-A state file and truncated by the next flush. The
 * journal lives OUTSIDE state/ on purpose: the dropfile migration treats a
 * non-`vant-protocol-state` file there as legacy user content and relocates
 * it. Writing the state file itself per event was tried first and cost
 * 3.74 ms/emit - the arch-A store pays WAL intent + atomic rename + fsync
 * (2.94 ms) no matter how small the body is - and it silently DROPPED the
 * delivery log a previous full persist had written. Appending a line cost
 * 0.006 ms (0.265 ms with fsync); measured 200 live emits: 5.85 ms/emit
 * before, ~0.3 ms/emit after, zero full persists. The bounded delivery LOG is diagnostics, so it is
 * flushed lazily (flush()/status()/replay(), or FLUSH_INTERVAL_MS after a
 * burst) and a crash may lose the log rows since the last flush. A crash
 * can never lose a POSITION ahead of its delivery: the position write
 * happens before attach() returns to the bus.
 */

function durableSubscriber(_bus, options = {}) {
    const opts = options && typeof options === 'object' && !Array.isArray(options) ? options : {};
    if (opts.subscriber !== undefined && (typeof opts.subscriber !== 'string' || !opts.subscriber.trim())) {
        throw new errors.VantError('bus-durable: subscriber must be a non-empty string', {
            code: errors.CODES.VAF_INPUT_INVALID, retryable: false
        });
    }
    if (opts.moduleName !== undefined && (typeof opts.moduleName !== 'string' || !opts.moduleName.trim())) {
        throw new errors.VantError('bus-durable: moduleName must be a non-empty string', {
            code: errors.CODES.VAF_INPUT_INVALID, retryable: false
        });
    }
    const subscriberName = opts.subscriber !== undefined ? opts.subscriber.trim() : 'durable';
    const moduleName = opts.moduleName !== undefined ? opts.moduleName.trim() : 'bus-durable';
    if (opts.stateFile !== undefined && typeof opts.stateFile !== 'string') {
        throw new errors.VantError('bus-durable: stateFile must be a string', {
            code: 'E_STATE_PATH', retryable: false
        });
    }
    const stateFile = opts.stateFile || ('state/' + subscriberName + '.json');
    // Fail closed at construction: stateFile must stay inside the active
    // brain's state tree. state-store owns the path rule; ask it once here so
    // an invalid path never reaches hydrate/persist as a silent false.
    try {
        store.getStore(stateFile);
    } catch (e) {
        throw new errors.VantError('bus-durable: invalid stateFile: ' + ((e && e.message) || e), {
            code: (e && e.code) || 'E_STATE_PATH', retryable: false
        });
    }

    // Live-bound handlers: { channel: [fn] } (mirrors bus.on semantics).
    // Null-prototype maps keep hostile channel names (__proto__, constructor)
    // as ordinary keys instead of touching Object.prototype.
    const handlers = Object.create(null);
    // The bus holds attach()'s WRAPPER, not the caller's handler: detach must
    // unbind that exact function. { channel: [{ handler, wrapped }] }
    const bound = Object.create(null);

    // Hydrate subscriber state: per-channel positions + a bounded event log.
    //   { watermark: <max>, channels: { <type>: <seq> }, legacyFloor, log }
    let state = { watermark: 0, channels: Object.create(null), legacyFloor: 0, log: [] };
    let _hydrated = false;
    let hydrateReason = 'fresh';
    let lastPersistError = null;
    // (round-27) the log is durable only from the last full persist()
    let _logDirty = false;
    let _flushTimer = null;
    const flushIntervalMs = Number.isFinite(opts.flushIntervalMs) && opts.flushIntervalMs >= 0
        ? opts.flushIntervalMs : DEFAULT_FLUSH_INTERVAL_MS;

    function _maxSeq() {
        let m = Number.isFinite(state.watermark) ? state.watermark : 0;
        for (const v of Object.values(state.channels)) {
            if (Number.isFinite(v) && v > m) m = v;
        }
        if (Number.isFinite(state.legacyFloor) && state.legacyFloor > m) m = state.legacyFloor;
        return m;
    }

    function hydrate() {
        if (_hydrated) return;
        _hydrated = true;
        try {
            const verdict = store.hydrate({
                moduleName,
                stateFile,
                apply: (snapshot) => {
                    if (!snapshot || typeof snapshot !== 'object') return;
                    if (snapshot.channels && typeof snapshot.channels === 'object' && !Array.isArray(snapshot.channels)) {
                        for (const [ch, seq] of Object.entries(snapshot.channels)) {
                            if (_validChannel(ch) && Number.isFinite(seq) && seq >= 0) {
                                state.channels[ch] = Math.max(state.channels[ch] || 0, seq);
                            }
                        }
                    } else if (Number.isFinite(snapshot.watermark) && snapshot.watermark > 0) {
                        // Legacy file: one global number, its channel unknown.
                        // Honour it as a floor rather than dropping it (the
                        // subscriber HAD seen up to this seq) and never let it
                        // mask a newer per-channel position.
                        state.legacyFloor = snapshot.watermark;
                    }
                    if (Number.isFinite(snapshot.watermark)) {
                        state.watermark = Math.max(state.watermark, snapshot.watermark);
                    }
                    if (Array.isArray(snapshot.log)) {
                        state.log = snapshot.log
                            .filter(l => l && typeof l === 'object' && Number.isFinite(l.seq))
                            .slice(-MAX_LOGGED_EVENTS);
                    }
                    // (round-28) a repaired journal is a fact about the
                    // SUBSCRIBER, not about this boot: carry it across
                    // restarts until reset() clears it.
                    if (Number.isFinite(snapshot.journalRepairedAt)) {
                        _journalRepairedAt = snapshot.journalRepairedAt;
                        _journalRepaired = true;
                    }
                }
            });
            // state-store names the verdict: absent is a fresh install, while
            // corrupt/unmarked/apply-failed mean a file EXISTS and we could not
            // read it. The old shape collapsed all four into "start at 0".
            if (verdict && verdict.applied) hydrateReason = 'ok';
            else if (verdict && verdict.reason === 'absent') hydrateReason = 'fresh';
            else hydrateReason = (verdict && verdict.reason) || 'fresh';
        } catch (e) {
            hydrateReason = (e && (e.code === 'E_STATE_READ' || e.code === 'STORAGE_READ_DENIED'))
                ? 'denied' : 'error';
        }
        // (round-27) the journal holds positions newer than the last flush;
        // max-merge it after the state file, whichever way that went.
        _hydrateJournal();
    }

    /** Record one live/replayed event at its channel position. */
    function _note(channel, seq, data, extra) {
        if (!_validChannel(channel) || !Number.isFinite(seq)) return;
        state.channels[channel] = Math.max(state.channels[channel] || 0, seq);
        state.log.push(Object.assign({
            seq, type: channel, data: data || {}, t: Date.now()
        }, extra || {}));
        if (state.log.length > MAX_LOGGED_EVENTS) state.log = state.log.slice(-MAX_LOGGED_EVENTS);
    }

    /**
     * (round-27) The append-only position journal: one fsynced line per live
     * event, folded into the state file and truncated by flush()/replay().
     * It lives beside the brain, outside state/, because the dropfile
     * migration classifies any non-`vant-protocol-state` file in state/ as
     * legacy user content and would relocate it.
     */
    let _journalPath = null;
    let _journalFd = null;
    let _journalLines = 0;
    let _journalRepaired = false;
    let _journalRepairedAt = null;
    // (round-28) The repair fact is a WRITE of its own: flush() used to return
    // early when only the log was clean, so a torn journal detected at start
    // (no pending log write) never reached the state file, and the next boot
    // was told nothing. Dirty until a persist succeeds carrying it.
    let _repairDirty = false;

    function _journalFile() {
        if (_journalPath) return _journalPath;
        const { store: st, file } = store.getStore(stateFile);   // validates the path
        const brainDir = path.dirname(st.basePath);
        _journalPath = path.join(brainDir, 'bus', file + '.positions');
        return _journalPath;
    }

    /** The journalled positions, max-merged into state.channels. */
    function _hydrateJournal() {
        try {
            const p = _journalFile();
            if (!fs.existsSync(p)) return;
            const raw = fs.readFileSync(p, 'utf8');
            for (const line of raw.split('\n')) {
                const s = line.trim();
                if (!s) continue;
                let rec;
                try { rec = JSON.parse(s); } catch (e) { _markRepaired(); continue; }
                if (rec && Number.isFinite(rec.w) && rec.w >= 0) {
                    // a subscriber-currency watermark line (ingest())
                    state.watermark = Math.max(state.watermark, rec.w);
                    _journalLines++;
                } else if (rec && _validChannel(rec.t) && Number.isFinite(rec.s) && rec.s >= 0) {
                    state.channels[rec.t] = Math.max(state.channels[rec.t] || 0, rec.s);
                    _journalLines++;
                } else {
                    _markRepaired();
                }
            }
        } catch (e) {
            // An unreadable journal is a REPAIR signal, never an empty one: the
            // state file still holds the last flushed positions.
            _markRepaired();
        }
    }

    /**
     * (round-28) A torn journal means the state file may be BEHIND what was
     * delivered. Record WHEN, so status() and a later boot can both name it.
     */
    function _markRepaired() {
        _journalRepaired = true;
        if (!_journalRepairedAt) _journalRepairedAt = Date.now();
        _repairDirty = true;
    }

    /** Append one journalled record, fsynced, before the handler runs. */
    function _appendLine(rec) {
        try {
            // Bound the journal: folding it in is a full persist, which is
            // exactly what flush() does (and it closes the fd).
            if (_journalLines >= MAX_JOURNAL_LINES) flush();
            if (_journalFd === null) {
                const p = _journalFile();
                fs.mkdirSync(path.dirname(p), { recursive: true });
                _journalFd = fs.openSync(p, 'a');
            }
            fs.writeSync(_journalFd, JSON.stringify(rec) + '\n');
            try { fs.fsyncSync(_journalFd); } catch (e) { /* best effort */ }
            _journalLines++;
            lastPersistError = null;
            return true;
        } catch (e) {
            lastPersistError = {
                at: Date.now(), reason: 'positions-refused', stateFile,
                code: (e && e.code) || 'JOURNAL_WRITE_FAILED'
            };
            try {
                require('./event').emit('bus:durable:persist-failed', {
                    subscriber: subscriberName,
                    moduleName,
                    stateFile,
                    effect: 'replay-may-duplicate-after-restart'
                });
            } catch (e2) { /* the bus itself must not break on a receipt */ }
            return false;
        }
    }

    /** One channel position. */
    function appendPosition(channel, seq) {
        return Number.isFinite(seq) ? _appendLine({ t: channel, s: seq }) : false;
    }

    /** One watermark advance in the subscriber's own currency (ingest()). */
    function appendWatermark(seq) {
        return Number.isFinite(seq) ? _appendLine({ w: seq }) : false;
    }

    /** Drop the journal once its positions are inside the state file. */
    function _truncateJournal() {
        try {
            if (_journalFd !== null) {
                try { fs.closeSync(_journalFd); } catch (e) { /* closed */ }
                _journalFd = null;
            }
            if (_journalPath && fs.existsSync(_journalPath)) fs.truncateSync(_journalPath, 0);
            _journalLines = 0;
        } catch (e) { /* a stale journal only costs a re-merge, never a position */ }
    }

    /** Mark the log as not-yet-durable and arrange one lazy flush. */
    function markLogDirty() {
        _logDirty = true;
        if (_flushTimer || flushIntervalMs === 0) return;
        try {
            _flushTimer = setTimeout(() => {
                _flushTimer = null;
                try { flush(); } catch (e) { /* a timer flush never throws */ }
            }, flushIntervalMs);
            if (_flushTimer && typeof _flushTimer.unref === 'function') _flushTimer.unref();
        } catch (e) { _flushTimer = null; }
    }

    /**
     * (round-27) Make the delivery log durable now. Answers the persist
     * verdict; a no-op (true) when nothing is pending.
     */
    function flush() {
        hydrate();
        if (_flushTimer) {
            try { clearTimeout(_flushTimer); } catch (e) { /* fired */ }
            _flushTimer = null;
        }
        if (!_logDirty && !_repairDirty) {
            // positions already journalled and the repair fact is on disk
            return true;
        }
        const ok = persist();
        if (ok) { _logDirty = false; _repairDirty = false; }
        return ok;
    }

    function persist() {
        state.watermark = _maxSeq();
        let ok = false;
        try {
            ok = store.persist({
                moduleName,
                stateFile,
                data: {
                    subscriber: subscriberName,
                    ...state,
                    journalRepairedAt: _journalRepairedAt || undefined
                }
            });
        } catch (e) {
            ok = false;
        }
        if (ok === true) { _truncateJournal(); _repairDirty = false; }
        if (ok === false) {
            // state-store.persist answers a boolean and NEVER throws, so the
            // old try/catch here could not see a failure at all. A lost
            // watermark means replay starts too far back on the next boot -
            // DUPLICATES, not the "at-most-once" the old comment claimed.
            lastPersistError = { at: Date.now(), reason: 'persist-refused', stateFile };
            try {
                require('./event').emit('bus:durable:persist-failed', {
                    subscriber: subscriberName,
                    moduleName,
                    stateFile,
                    effect: 'replay-may-duplicate-after-restart'
                });
            } catch (e) { /* the bus itself must not break on a receipt */ }
            return false;
        }
        lastPersistError = null;
        return true;
    }

    /** The sink path, from the bus instance when it has one (F3), else the module. */
    function _sinkPathOf() {
        try {
            if (_bus && typeof _bus.sinkPath === 'function') {
                const p = _bus.sinkPath();
                if (p) return p;
            }
        } catch (e) { /* an instance without sink methods is the documented shape */ }
        try {
            const ev = require('./event');
            if (ev && typeof ev.sinkPath === 'function') return ev.sinkPath();
        } catch (e) { /* no sink module */ }
        return null;
    }

    // (round-28) One reused read descriptor: the sink is appended in place, so
    // it stays valid; a ring rewrite renames a NEW inode into place, which the
    // ino/dev check catches (reopen, never read the stale file).
    let _reader = null;               // { fd, ino, dev }
    let _liveSeqReads = 0;            // windows read for live stamping (status)
    let _liveSeqBytes = 0;

    function _readTailWindow(sinkPath, maxBytes) {
        const st = fs.statSync(sinkPath);
        if (!st.size) return '';
        if (!_reader || _reader.ino !== st.ino || _reader.dev !== st.dev) {
            if (_reader) { try { fs.closeSync(_reader.fd); } catch (e) { /* closed */ } _reader = null; }
            _reader = { fd: fs.openSync(sinkPath, 'r'), ino: st.ino, dev: st.dev };
        }
        const len = Math.min(st.size, maxBytes);
        const buf = Buffer.allocUnsafe(len);
        const n = fs.readSync(_reader.fd, buf, 0, len, st.size - len);
        _liveSeqReads++;
        _liveSeqBytes += n;
        return buf.toString('utf8', 0, n);
    }

    /** The newest sink seq recorded for EXACTLY `channel` in one window. */
    function _seqInWindow(channel, sinkPath, maxBytes) {
        const raw = _readTailWindow(sinkPath, maxBytes);
        if (!raw) return null;
        const lines = raw.split('\n');
        for (let i = lines.length - 1; i >= 0; i--) {
            const line = lines[i].trim();
            if (!line) continue;
            let rec;
            try { rec = JSON.parse(line); } catch (e) { continue; }
            if (!rec || rec.type !== channel) continue;   // EXACT: no prefix siblings
            if (Number.isFinite(rec.seq)) return rec.seq;
        }
        return null;
    }

    /**
     * The newest sink sequence recorded for EXACTLY `channel`.
     * Returns a finite number, null (the tail holds no record for this
     * channel), or undefined (the file could not be read).
     */
    function _lastSeqFor(channel, sinkPath) {
        try {
            // Fast path: one record's worth of tail (4 KB). Widened only when
            // this channel has nothing that close to the end - a long run of
            // other channels' events - so the common case never pays 64 KB.
            const near = _seqInWindow(channel, sinkPath, SMALL_WINDOW_BYTES);
            if (Number.isFinite(near)) return near;
            const wide = _seqInWindow(channel, sinkPath, TAIL_WINDOW_BYTES);
            if (Number.isFinite(wide)) return wide;
            return null;
        } catch (e) {
            return undefined;
        }
    }

    // (pass 206 fix) Live-delivery dedupe: when the subscriber is attached
    // AND the sink records seq, a live emit reaches the handler through the
    // bus AND would be re-delivered by replay. The attach wrapper confirms
    // the seq as seen for THIS CHANNEL, so replay only delivers what the
    // subscriber MISSED while it was not attached.
    function attach(channel, handler) {
        if (!_validChannel(channel)) throw _channelError('attach');
        if (typeof handler !== 'function') {
            throw new errors.VantError('bus-durable.attach: handler must be a function', {
                code: errors.CODES.VAF_INPUT_INVALID, retryable: false
            });
        }
        if (!_bus || typeof _bus.on !== 'function' || typeof _bus.off !== 'function') {
            throw new errors.VantError('bus-durable.attach: a bus with on/off is required', {
                code: errors.CODES.VAF_INPUT_INVALID, retryable: false
            });
        }
        const wrapped = (data) => {
            try {
                const sinkPath = _sinkPathOf();
                if (sinkPath) {
                    let seq = _lastSeqFor(channel, sinkPath);
                    if (seq === undefined) {
                        // Unreadable path: fall back to the engine's tail, but
                        // still require an EXACT type match.
                        if (_bus && typeof _bus.sinkTail === 'function') {
                            const tail = _bus.sinkTail({ max: 1, nameFilter: channel });
                            const rec = (tail.events || [])[0];
                            if (rec && rec.type === channel && Number.isFinite(rec.seq)) seq = rec.seq;
                        }
                    }
                    if (Number.isFinite(seq)) {
                        hydrate();
                        _note(channel, seq, data, { live: true });
                        // delivery-critical: synchronous, cheap
                        appendPosition(channel, seq);
                        // diagnostics: bounded and lazily flushed
                        markLogDirty();
                    }
                }
            } catch (e) { /* dedupe is best-effort; delivery is not */ }
            handler(data);
        };
        handlers[channel] = handlers[channel] || [];
        handlers[channel].push(handler);
        bound[channel] = bound[channel] || [];
        bound[channel].push({ handler, wrapped });
        _bus.on(channel, wrapped);
        return () => detach(channel, handler);
    }

    function detach(channel, handler) {
        const arr = handlers[channel];
        if (arr) {
            const i = arr.indexOf(handler);
            if (i > -1) arr.splice(i, 1);
        }
        const b = bound[channel];
        const j = b ? b.findIndex((x) => x.handler === handler) : -1;
        if (j > -1) {
            _bus.off(channel, b[j].wrapped);
            b.splice(j, 1);
        } else {
            _bus.off(channel, handler);
        }
    }

    /** Accept one event from the ingress splice: sequence + log + deliver. */
    function ingest(channel, data) {
        if (!_validChannel(channel)) throw _channelError('ingest');
        hydrate();
        const seq = _maxSeq() + 1;
        state.watermark = seq;
        // Ingest seqs are this subscriber's own currency, not sink seqs: the
        // log records them, the per-channel sink positions do not move.
        state.log.push({ seq, type: channel, data: data || {}, t: Date.now() });
        if (state.log.length > MAX_LOGGED_EVENTS) {
            state.log = state.log.slice(-MAX_LOGGED_EVENTS);
        }
        appendWatermark(seq);
        markLogDirty();
        return seq;
    }

    /**
     * Replay: drain events from the sink tail PAST each wanted channel's
     * position, then re-deliver (handler wrapped in a try/catch, like the
     * engine's emit). Bounded by the sink tail (MAX_TAIL newest events).
     *
     * Watermark semantics: PER CHANNEL (the seq of the last event on that
     * channel this subscriber has seen). First replay: seeding marks every
     * wanted channel's CURRENT tail as the from-now-on point unless the
     * caller opts into { fromStart: true } - the #183 bounded-replay posture.
     *
     * Idempotency: the SECOND replay delivers ZERO (delivered events were
     * marked at their sink seq on their own channel; tail entries at or below
     * that channel's position skip).
     */
    function replay(opts2 = {}) {
        hydrate();
        // (round-28) NEVER open a silent duplicate window. A torn position
        // journal means positions were lost that the state file does not
        // have, so replaying from it can re-deliver. Refuse typed until the
        // caller chooses: reset() (start fresh) or {acceptRepair:true}.
        if (_journalRepaired && opts2.acceptRepair !== true) {
            return {
                subscriber: subscriberName,
                seen: 0, delivered: 0, skipped: 0,
                source: 'journal-repaired',
                refused: true,
                reason: 'journal-repaired',
                repairedAt: _journalRepairedAt,
                recovery: 'reset() clears the positions; replay({acceptRepair:true}) ' +
                    'proceeds from the state file and may duplicate'
            };
        }
        const repaired = _journalRepaired;
        const report = { subscriber: subscriberName, seen: 0, delivered: 0, skipped: 0, source: 'none', channels: {} };
        if (repaired) {
            report.repairAccepted = true;
            report.repairedAt = _journalRepairedAt;
        }
        const sinkPath = _sinkPathOf();
        if (!sinkPath) {
            report.source = 'sink-disabled';
            return report;
        }
        const wanted = Object.keys(handlers).filter(ch => (handlers[ch] || []).length > 0);
        if (wanted.length === 0) { report.source = 'no-handlers'; return report; }
        let tail = null;
        try {
            tail = (_bus && typeof _bus.sinkTail === 'function')
                ? _bus.sinkTail({ max: MAX_TAIL })
                : require('./event').sinkTail({ max: MAX_TAIL });
        } catch (e) { tail = null; }
        if (!tail || !Array.isArray(tail.events)) {
            report.source = 'sink-unreadable';
            return report;
        }
        report.source = 'sink';
        const upcoming = [...tail.events].reverse(); // oldest -> newest
        const fresh = Object.keys(state.channels).length === 0
            && !(Number.isFinite(state.legacyFloor) && state.legacyFloor > 0)
            && !state.log.some(l => l.seq);
        const floorFor = (ch) => {
            const known = state.channels[ch];
            if (Number.isFinite(known)) return known;
            if (Number.isFinite(state.legacyFloor) && state.legacyFloor > 0) return state.legacyFloor;
            if (fresh && !opts2.fromStart) {
                const seqs = upcoming.filter(r => r.type === ch && Number.isFinite(r.seq)).map(r => r.seq);
                if (seqs.length) return Math.max(...seqs) - 1;
            }
            return 0;
        };
        for (const rec of upcoming) {
            if (!wanted.includes(rec.type)) continue;
            report.seen++;
            if (Number.isFinite(rec.seq) && rec.seq <= floorFor(rec.type)) {
                report.skipped++;
                continue;
            }
            const arr = handlers[rec.type] || [];
            for (const fn of arr) {
                try { fn(rec.data, { seq: rec.seq, replayed: true }); } catch (e) { /* handler error never stops replay */ }
            }
            if (Number.isFinite(rec.seq)) {
                _note(rec.type, rec.seq, rec.data, { replayed: true, t: rec.t || Date.now() });
                report.channels[rec.type] = state.channels[rec.type];
            }
            report.delivered++;
        }
        // replay is a drain, not the hot path: pay for the full, observable
        // write here so the log and the receipt agree with what was delivered
        if (persist()) _logDirty = false;
        return report;
    }

    /** Watermark read (tests + CLI status). */
    function status() {
        hydrate();
        // (round-27) status is where the lazy half becomes honest: flush a
        // pending log before reporting, so `logged` is what is on disk.
        // (round-28) a pending REPAIR fact is flushed too - status must never
        // report a fact it has not made durable.
        if (_logDirty || _repairDirty) flush();
        return {
            subscriber: subscriberName,
            watermark: _maxSeq(),
            channels: { ...state.channels },
            legacyFloor: state.legacyFloor,
            logged: state.log.length,
            handlers: Object.keys(handlers),
            // 'ok' when a state file was read, 'fresh' when none existed, or
            // the state-store reason it could NOT be read (corrupt/unmarked/
            // apply-failed/denied/error). A caller may refuse a replay on
            // anything but ok/fresh, instead of duplicating up to MAX_TAIL.
            hydrated: hydrateReason,
            lastPersistError,
            // (round-27) positions are written on every event; the log is
            // durable from the last flush/replay. `pendingLog` is what a
            // crash would lose (diagnostics only, never a position).
            logPersisted: !_logDirty,
            pendingLog: _logDirty ? state.log.length : 0,
            // positions folded in by the next flush; `journalRepaired` true
            // means at least one line was unreadable (a torn tail from a
            // crash - a position may be behind, never ahead)
            journalLines: _journalLines,
            journalRepaired: _journalRepaired,
            journalRepairedAt: _journalRepairedAt,
            // what replay() answers while a repair is outstanding
            replayRefused: _journalRepaired ? 'journal-repaired' : null,
            // (round-28) bytes read to stamp live events (one small window
            // per event; the 64 KB widen only for a channel-dense tail)
            liveSeqReads: _liveSeqReads,
            liveSeqBytes: _liveSeqBytes
        };
    }

    /**
     * (round-28) Explicit recovery from a repaired journal: clear every
     * position and the diagnostic log, then start from the current tail. The
     * caller opts into the consequence - events already delivered may be
     * delivered again, and anything delivered while the journal was torn is
     * gone. Answers the persist verdict.
     */
    function reset() {
        hydrate();
        state = { watermark: 0, channels: Object.create(null), legacyFloor: 0, log: [] };
        _journalRepaired = false;
        _journalRepairedAt = null;
        _repairDirty = false;
        _logDirty = true;          // the cleared state must reach the disk
        const ok = persist();      // a success already truncates the journal
        if (ok) _logDirty = false;
        return ok;
    }

    return { attach, detach, ingest, replay, status, flush, reset };
}

module.exports = { durableSubscriber, MAX_TAIL, MAX_LOGGED_EVENTS };
