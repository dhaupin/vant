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
 */

const store = require('./state-store');

const MAX_TAIL = 500;       // replay reads at most this many tail events
const MAX_LOGGED_EVENTS = 500; // per-subscriber event log cap (FIFO)
const TAIL_WINDOW_BYTES = 64 * 1024; // bounded read for the newest record

function durableSubscriber(_bus, options = {}) {
    const subscriberName = options.subscriber || 'durable';
    const stateFile = options.stateFile || ('state/' + subscriberName + '.json');
    const moduleName = options.moduleName || 'bus-durable';

    // Live-bound handlers: { channel: [fn] } (mirrors bus.on semantics)
    const handlers = {};
    // The bus holds attach()'s WRAPPER, not the caller's handler: detach must
    // unbind that exact function. { channel: [{ handler, wrapped }] }
    const bound = {};

    // Hydrate subscriber state: per-channel positions + a bounded event log.
    //   { watermark: <max>, channels: { <type>: <seq> }, legacyFloor, log }
    let state = { watermark: 0, channels: {}, legacyFloor: 0, log: [] };
    let _hydrated = false;
    let hydrateReason = 'fresh';
    let lastPersistError = null;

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
                    if (snapshot.channels && typeof snapshot.channels === 'object') {
                        for (const [ch, seq] of Object.entries(snapshot.channels)) {
                            if (typeof ch === 'string' && Number.isFinite(seq) && seq >= 0) {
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
    }

    /** Record one live/replayed event at its channel position. */
    function _note(channel, seq, data, extra) {
        if (!Number.isFinite(seq)) return;
        state.channels[channel] = Math.max(state.channels[channel] || 0, seq);
        state.log.push(Object.assign({
            seq, type: channel, data: data || {}, t: Date.now()
        }, extra || {}));
        if (state.log.length > MAX_LOGGED_EVENTS) state.log = state.log.slice(-MAX_LOGGED_EVENTS);
    }

    function persist() {
        state.watermark = _maxSeq();
        let ok = false;
        try {
            ok = store.persist({ moduleName, stateFile, data: { subscriber: subscriberName, ...state } });
        } catch (e) {
            ok = false;
        }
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

    /**
     * The newest sink sequence recorded for EXACTLY `channel`.
     * Returns a finite number, null (the bounded window holds no record for
     * this channel), or undefined (the file could not be read).
     */
    function _lastSeqFor(channel, sinkPath) {
        try {
            const fs = require('fs');
            const st = fs.statSync(sinkPath);
            if (!st.size) return null;
            const len = Math.min(st.size, TAIL_WINDOW_BYTES);
            const fd = fs.openSync(sinkPath, 'r');
            let raw = '';
            try {
                const buf = Buffer.alloc(len);
                fs.readSync(fd, buf, 0, len, st.size - len);
                raw = buf.toString('utf8');
            } finally {
                try { fs.closeSync(fd); } catch (e) { /* closed */ }
            }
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
        const wrapped = (data) => {
            try {
                const sinkPath = _sinkPathOf();
                if (sinkPath) {
                    let seq = _lastSeqFor(channel, sinkPath);
                    if (seq === undefined) {
                        // Unreadable path: fall back to the engine's tail, but
                        // still require an EXACT type match.
                        if (typeof _bus.sinkTail === 'function') {
                            const tail = _bus.sinkTail({ max: 1, nameFilter: channel });
                            const rec = (tail.events || [])[0];
                            if (rec && rec.type === channel && Number.isFinite(rec.seq)) seq = rec.seq;
                        }
                    }
                    if (Number.isFinite(seq)) {
                        hydrate();
                        _note(channel, seq, data, { live: true });
                        persist();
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
        hydrate();
        const seq = _maxSeq() + 1;
        state.watermark = seq;
        // Ingest seqs are this subscriber's own currency, not sink seqs: the
        // log records them, the per-channel sink positions do not move.
        state.log.push({ seq, type: channel, data: data || {}, t: Date.now() });
        if (state.log.length > MAX_LOGGED_EVENTS) {
            state.log = state.log.slice(-MAX_LOGGED_EVENTS);
        }
        persist();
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
        const report = { subscriber: subscriberName, seen: 0, delivered: 0, skipped: 0, source: 'none', channels: {} };
        const sinkPath = _sinkPathOf();
        if (!sinkPath) {
            report.source = 'sink-disabled';
            return report;
        }
        const wanted = Object.keys(handlers).filter(ch => (handlers[ch] || []).length > 0);
        if (wanted.length === 0) { report.source = 'no-handlers'; return report; }
        let tail = null;
        try {
            tail = (typeof _bus.sinkTail === 'function')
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
        persist();
        return report;
    }

    /** Watermark read (tests + CLI status). */
    function status() {
        hydrate();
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
            lastPersistError
        };
    }

    return { attach, detach, ingest, replay, status };
}

module.exports = { durableSubscriber, MAX_TAIL, MAX_LOGGED_EVENTS };
