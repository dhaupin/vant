/**
 * Vant Event (v0.8.6)
 * Unified async events: Event, PubSub, Queue, Job
 *
 * MERGED: event-bus.js + queue.js (EventBus, Queue, Job, PubSub)
 *
 * Usage:
 *   const event = require('./event');
 *   event.emit('task', { data: 'hello' });
 *   const job = event.enqueue('process', { task: 'x' });
 */

const events = require('events');
const guard = require('./recursion');  // Unified recursion guard

// ==================== CORE EVENT ====================
class Event {
    constructor(options = {}) {
        this._events = new Map();
        this._handlers = new Map();
        this._maxListeners = options.maxListeners || 100;
        // (delivery-truth) A recursion-blocked emit DROPPED the event and left
        // nothing behind but a console warning, so the only evidence that a
        // re-emit cycle lost events was stderr. Counted now.
        this._blockedDropped = 0;
        this._startTime = Date.now();
    }

    /**
     * Emit event (with recursion guard)
     */
    emit(type, data) {
        // Recursion guard: prevent infinite emit loops using unified guard
        const check = guard.check('emit:' + type);
        if (!check.allowed) {
            this._blockedDropped++;
            // The sink is the one place a dropped event can still be seen; the
            // record is shaped like every other one (same {t,seq,type,data}).
            _sinkAppend(type, { blocked: true, depth: check.depth });
            console.warn('[Event] Recursion blocked: ' + type + ' at depth ' + check.depth);
            return -1;  // -1 indicates blocked
        }

        try {
            _sinkAppend(type, data); // (pass 179 Wave A) opt-in observability sink
            // (delivery-truth) `handlers` counts INVOCATIONS, not deliveries: a
            // subscriber that throws is swallowed on purpose (one broken
            // consumer must never break the emitter) and the caller could not
            // tell it from a subscriber that succeeded. When the payload
            // carries an `_emitState` collector - the same contract the webhook
            // intake already uses for `_dispatchState` - failures are counted
            // there so a door can report what actually ran.
            const state = (data && typeof data === 'object' && data._emitState && typeof data._emitState === 'object')
                ? data._emitState : null;
            if (state && !Number.isFinite(state.failed)) state.failed = 0;
            if (state && !Number.isFinite(state.tapFailed)) state.tapFailed = 0;
            // Iterate a SNAPSHOT: a handler that unsubscribes during the
            // emit (every once() wrapper does) splices the live array, and
            // forEach then skipped the handler that slid into its slot.
            const handlers = (this._handlers.get(type) || []).slice();
            handlers.forEach(fn => {
                try { fn(data); } catch (e) {
                    if (state) state.failed++;
                    try { const { audit } = require('./audit'); audit?.error?.('Event error:', e.message); } catch(e) {}
                }
            });
            // (pass 212, H2 of #185) Wildcard tap: handlers registered on '*'
            // receive (type, data) for EVERY event. Additive API — a type named
            // '*' still works through the ordinary path above. The headless
            // SSE tap (/mcp/events) subscribes here; wildcard handlers get
            // honest call semantics (data first, type second).
            const tapHandlers = (this._handlers.get('*') || []).slice();
            for (const fn of tapHandlers) {
                try { fn(data, type); } catch (e) {
                    // a broken tap subscriber NEVER breaks the emitter
                    if (state) state.tapFailed++;
                    try { const { audit } = require('./audit'); audit?.error?.('Event tap error:', e.message); } catch (e2) {}
                }
            }
            return handlers.length;
        } finally {
            guard.release('emit:' + type);
        }
    }

    /**
     * Subscribe to event
     */
    on(type, handler) {
        const handlers = this._handlers.get(type) || [];
        handlers.push(handler);
        this._handlers.set(type, handlers);
        return this;
    }

    /**
     * One-time handler
     */
    once(type, handler) {
        // Unsubscribe BEFORE invoking: a handler that throws (emit swallows
        // it) or re-emits the same type must still run exactly once.
        const wrapper = (data) => {
            this.off(type, wrapper);
            handler(data);
        };
        return this.on(type, wrapper);
    }

    /**
     * Unsubscribe
     */
    off(type, handler) {
        const handlers = this._handlers.get(type) || [];
        const idx = handlers.indexOf(handler);
        if (idx > -1) handlers.splice(idx, 1);
        return this;
    }

    /**
     * Clear handlers
     */
    clear(type) {
        if (type) {
            this._handlers.delete(type);
        } else {
            this._handlers.clear();
        }
    }

    /**
     * List handlers
     */
    list() {
        return Array.from(this._handlers.keys());
    }

    /**
     * Get stats
     */
    stats() {
        return {
            events: this._handlers.size,
            blockedDropped: this._blockedDropped,
            uptime: Date.now() - this._startTime
        };
    }

    // Framework interface
    getLayerStatus() {
        return { name: 'Event', type: 'event', version: require('./version'), enabled: true, state: this.stats() };
    }

    isOperationAllowed(_op) {
        return { allowed: true, layer: 'Event' };
    }

    getStatus() {
        return { enabled: true, ...this.stats() };
    }
}

// ==================== PUBSUB ====================
class PubSub extends events.EventEmitter {
    constructor(options = {}) {
        super();
        // (EW3, #190) The shared bus accumulates subscribers across a whole
        // crew/agent session; Node's default 10-listener warning would trip
        // from legitimate growth, not a leak. Choose the higher bound
        // DELIBERATELY here rather than tripping into it accidentally.
        this.setMaxListeners(options.maxListeners || 100);
        this._rooms = new Set();
        this._subscriptions = new Map();
        this._startTime = Date.now();
    }

    /**
     * Subscribe to channel
     */
    subscribe(channel, handler) {
        this.on(channel, handler);
        return this;
    }

    /**
     * Publish to channel
     */
    publish(channel, data) {
        this.emit(channel, data);
        return this;
    }

    /**
     * Join room
     */
    join(room) {
        this._rooms.add(room);
        return this;
    }

    /**
     * Leave room
     */
    leave(room) {
        this._rooms.delete(room);
        return this;
    }

    /**
     * Get stats
     */
    stats() {
        return {
            rooms: this._rooms.size,
            listeners: this.listenerCount('*'),
            uptime: Date.now() - this._startTime
        };
    }
}

// ==================== QUEUE ====================
const JobState = {
    PENDING: 'pending',
    RUNNING: 'running',
    COMPLETED: 'completed',
    FAILED: 'failed'
};

// Per-process sequence: two jobs enqueued in the same millisecond used to
// get the SAME 'job_<ms>' id, and Queue._jobs (keyed by id) overwrote the
// first, so getJob() returned the wrong job.
let _jobSeq = 0;

class Job {
    constructor(options = {}) {
        this.id = options.id || 'job_' + Date.now().toString(36) + '_' + (++_jobSeq).toString(36);
        this.type = options.type || 'default';
        this.data = options.data || {};
        this.state = JobState.PENDING;
        this.result = null;
        this.error = null;
        this.startTime = null;
        this.endTime = null;
    }

    run() {
        this.state = JobState.RUNNING;
        this.startTime = Date.now();
    }

    complete(result) {
        this.state = JobState.COMPLETED;
        this.result = result;
        this.endTime = Date.now();
    }

    fail(error) {
        this.state = JobState.FAILED;
        this.error = error;
        this.endTime = Date.now();
    }

    isComplete() {
        return this.state === JobState.COMPLETED || this.state === JobState.FAILED;
    }
}

class Queue {
    constructor(options = {}) {
        this._options = { concurrency: options.concurrency || 1, ...options };
        this._queue = [];
        this._running = 0;
        this._jobs = new Map();
        // (delivery-truth) A job used to reach COMPLETED with
        // `{ processed: true }` no matter what, because this queue had no way
        // to process anything: every enqueue answered "completed" while no
        // work had run. A completion now requires a processor, and a job whose
        // type has none FAILS by name instead of claiming success.
        this._processors = new Map();
        this._startTime = Date.now();
    }

    /**
     * Register the processor for a job type.
     * @param {string} type
     * @param {function(object, Job): any} fn
     */
    register(type, fn) {
        if (typeof fn !== 'function') {
            // (backbone-wiring) A raw Error out of lib/ is refused by the census;
            // the caller needs a typed refusal it can branch on anyway.
            const errors = require('./error');
            throw new errors.VantError('Queue.register(type, fn): fn must be a function',
                { code: errors.CODES.INPUT_VALIDATION_FAILED });
        }
        this._processors.set(type, fn);
        return this;
    }

    /**
     * Enqueue job
     */
    enqueue(type, data) {
        const job = new Job({ type, data });
        this._queue.push(job);
        this._jobs.set(job.id, job);
        this._process();
        return job;
    }

    /**
     * Process queue
     */
    async _process() {
        while (this._running < this._options.concurrency && this._queue.length > 0) {
            const job = this._queue.shift();
            if (job) {
                this._running++;
                job.run();
                this._processJob(job);
            }
        }
    }

    /**
     * Process single job
     */
    async _processJob(job) {
        try {
            const processor = this._processors.get(job.type);
            if (!processor) {
                job.fail('no processor registered for job type: ' + job.type);
                return;
            }
            job.complete(await processor(job.data, job));
        } catch (e) {
            job.fail(e && e.message ? e.message : String(e));
        } finally {
            this._running--;
            this._process();
        }
    }

    /**
     * Get job by ID
     */
    get(id) {
        return this._jobs.get(id);
    }

    /**
     * Get queue stats
     */
    stats() {
        return {
            queued: this._queue.length,
            running: this._running,
            total: this._jobs.size,
            processors: this._processors.size,
            uptime: Date.now() - this._startTime
        };
    }

    /**
     * Clear queue
     */
    clear() {
        this._queue = [];
    }
}

// ==================== EXPORTS ====================
const defaultEvent = new Event();
const defaultPubSub = new PubSub();
const defaultQueue = new Queue();

// ==================== OBSERVABILITY SINK (pass 179 Wave A, prd-canonicalization §2) ====================
// The bus is in-process only by default — 266 event names are emitted, 8
// are heard, and nothing can OBSERVE the rest. The sink makes events
// durable/thailable with zero emit-contract changes:
//   - OFF by default (zero behavioral/perf change for existing consumers)
//   - Enable: event.sinkEnable() (CLI/MCP/tmp-anchors the JSONL session file)
//   - Format: one JSON line per event {t,type,data} — plain tail -f works
//   - Bounded: sink caps at 5MB then truncates from the front (ring-file)
//   - Data is JSON-safe: non-serializable payloads coerce to {type:'Buffer'}
//     placeholders rather than throwing (an observability sink must never
//     break emission; emit() return value unchanged).
const _fsEv = require('fs');
const _pathEv = require('path');
const _osEv = require('os');
const SINK_MAX_BYTES = 5 * 1024 * 1024;
// (round-25) backward tail reads walk the file in chunks of this size; a
// record is well under a KB, so a {max:1..50} tail never needs more than one.
const SINK_TAIL_CHUNK = 64 * 1024;
let _sinkFile = null;
let _sinkCount = 0;     // lifetime records this process appended (eventsSinceStart)
let _sinkRecords = 0;   // records CURRENTLY in the file (reset by a ring truncation)
let _sinkSeq = 0;   // (pass 206, issue #183) monotonic per-session event sequence -
                     // durable subscribers use it as the watermark currency

function _sinkEnable() {
        require('./event');
    const dir = _pathEv.join(_osEv.tmpdir(), 'vant-events');
    _fsEv.mkdirSync(dir, { recursive: true });
    if (!_sinkFile) {
        _sinkFile = _pathEv.join(dir, `session-${process.pid}-${Date.now()}.jsonl`);
        // A fresh file starts its own census: the counters describe THIS sink.
        _sinkCount = 0;
        _sinkRecords = 0;
    }
    return _sinkFile;
}

function _sinkAppend(type, data) {
    if (!_sinkFile) return;
    try {
        let record;
        try {
            JSON.stringify(data); // serialize-check first
            record = { t: Date.now(), seq: ++_sinkSeq, type, data };
        } catch {
            record = { t: Date.now(), seq: ++_sinkSeq, type, data: { unserializable: true } };
        }
        _fsEv.appendFileSync(_sinkFile, JSON.stringify(record) + '\n');
        _sinkCount++;
        _sinkRecords++;
        // Ring-file bound: front-truncate when oversized
        const st = _fsEv.statSync(_sinkFile);
        if (st.size > SINK_MAX_BYTES) {
            const raw = _fsEv.readFileSync(_sinkFile, 'utf8');
            const lines = raw.split('\n');
            const kept = lines.slice(Math.floor(lines.length / 2));
            const keep = kept.join('\n');
            // (round-25) Write the halved body to a temp file and rename it into
            // place. A bare writeFileSync left a TORN sink when the process died
            // mid-write; a reader's replay boundary then started at an arbitrary
            // record. The census is recomputed from what actually survived, so
            // `events` (on-disk records) and `bytes` describe the same file
            // instead of a lifetime count disagreeing with its size.
            const tmp = _sinkFile + '.ring-' + process.pid + '.tmp';
            let rewrote = false;
            try {
                _fsEv.writeFileSync(tmp, keep);
                _fsEv.renameSync(tmp, _sinkFile);
                rewrote = true;
            } catch {
                try { _fsEv.unlinkSync(tmp); } catch { /* already gone */ }
            }
            if (rewrote) _sinkRecords = kept.filter(Boolean).length;
        }
    } catch {
        // Sink problems NEVER break emission
    }
}

function _sinkDisable() { _sinkFile = null; }

function _sinkPath() { return _sinkFile; }

function _sinkStats() {
    if (!_sinkFile) return { enabled: false };
    let size = 0;
    let exists = true;
    try { size = _fsEv.statSync(_sinkFile).size; } catch { exists = false; /* an unreadable sink just reports 0 bytes */ }
    // The census describes a file THIS process writes. If the sink was removed
    // or emptied out-of-band (an operator rotation), answer 0 rather than a
    // count that describes nothing; the lifetime count stays as it is.
    if (!exists || size === 0) _sinkRecords = 0;
    // (round-25) `events` is the count of records ON DISK right now - it is
    // printed beside `bytes`, so the two must describe the same file. The
    // lifetime count is reported separately as eventsSinceStart; the old
    // shape returned the lifetime number as `events`, which disagreed with
    // the file after every ring truncation.
    return {
        enabled: true,
        file: _sinkFile,
        events: _sinkRecords,
        records: _sinkRecords,
        eventsSinceStart: _sinkCount,
        bytes: size
    };
}

/**
 * (round-25) Read the LAST `maxLines` complete lines of a file without reading
 * the whole thing. The old tail did readFileSync + split on every call, and a
 * durable subscriber calls this once per delivered event: a 2.1 MB sink turned
 * 200 emits from 4.7 ms to 981 ms. Walk backwards in SINK_TAIL_CHUNK pieces
 * until one more newline than we need is found, then read and decode exactly
 * the bytes we will return (decoding only the final slice keeps a multi-byte
 * character split across a chunk boundary from corrupting a line).
 * Returns the lines, or null when the file cannot be read.
 */
function _sinkTailLines(file, maxLines) {
    let fd = null;
    try {
        fd = _fsEv.openSync(file, 'r');
        const size = _fsEv.fstatSync(fd).size;
        if (size === 0) return [];
        // Small file (or a large request): one read is cheapest.
        if (size <= SINK_TAIL_CHUNK || maxLines * 512 >= size) {
            return _fsEv.readFileSync(file, 'utf8').split('\n').filter(Boolean);
        }
        // Find the byte offset of the (maxLines+1)th newline from the end.
        let pos = size, found = 0, cut = -1;
        const buf = Buffer.allocUnsafe(SINK_TAIL_CHUNK);
        while (pos > 0 && cut < 0) {
            const len = Math.min(SINK_TAIL_CHUNK, pos);
            pos -= len;
            _fsEv.readSync(fd, buf, 0, len, pos);
            for (let i = len - 1; i >= 0; i--) {
                if (buf[i] === 0x0a) {
                    found++;
                    if (found > maxLines) { cut = pos + i + 1; break; }
                }
            }
        }
        if (cut < 0) cut = 0; // fewer lines than asked: the whole file
        const len = size - cut;
        const out = Buffer.allocUnsafe(len);
        _fsEv.readSync(fd, out, 0, len, cut);
        return out.toString('utf8').split('\n').filter(Boolean);
    } catch {
        return null;
    } finally {
        if (fd !== null) { try { _fsEv.closeSync(fd); } catch { /* closed */ } }
    }
}

function _sinkTail({ max = 50, nameFilter = null, module: modFilter = null } = {}) {
    if (!_sinkFile) return { enabled: false, events: [] };
    const want = Math.max(1, Math.floor(Number(max)) || 1);
    const lines = _sinkTailLines(_sinkFile, want);
    if (!lines) return { enabled: true, file: _sinkFile, events: [] };
    let events = [];
    for (let i = lines.length - 1; i >= 0 && events.length < want; i--) {
        try {
            const rec = JSON.parse(lines[i]);
            if (nameFilter && !rec.type.startsWith(nameFilter) && rec.type !== nameFilter) continue;
            if (modFilter && rec.type !== modFilter + ':' + (rec.type.split(':')[1] || '')) {
                // module filter = match the prefix before the first colon
                if (rec.type.split(':')[0] !== modFilter) continue;
            }
            events.push(rec);
        } catch { /* skip bad line */ }
    }
    return { enabled: true, file: _sinkFile, events };
}

// 0.8.6 T14b: removed `EventBus` and `SimpleEventEmitter`
// legacy aliases (pure dead code; no consumers in lib/ or tests/).

module.exports = {
    // Classes
    Event,
    PubSub,
    Queue,
    Job,

    // Instances
    defaultEvent,
    defaultPubSub,
    defaultQueue,

    // Factory
    create: (options) => new Event(options),

    // Core methods
    emit: (type, data) => defaultEvent.emit(type, data),
    on: (type, handler) => defaultEvent.on(type, handler),
    once: (type, handler) => defaultEvent.once(type, handler),
    off: (type, handler) => defaultEvent.off(type, handler),

    // Queue methods
    enqueue: (type, data) => defaultQueue.enqueue(type, data),
    queue: (type, data) => defaultQueue.enqueue(type, data),
    getJob: (id) => defaultQueue.get(id),

    // Framework interface
    getLayerStatus: () => ({ name: 'Event', type: 'event', version: require('./version'), enabled: true }),
    isOperationAllowed: (_op) => ({ allowed: true, layer: 'Event' }),
    getStatus: () => ({ enabled: true }),

    // Multibrain

    // Multibrain Stack

    // (pass 179 Wave A) Observability sink — OFF by default
    sinkEnable: _sinkEnable,
    sinkDisable: _sinkDisable,
    sinkPath: _sinkPath,
    // The newest seq THIS process appended. The sink file is per-process
    // (pid + timestamp), so when a caller's file is the one sinkPath() names,
    // this answers the tail record's seq without touching disk at all.
    sinkSeq: () => _sinkSeq,
    sinkStats: _sinkStats,
    sinkTail: _sinkTail,

    // (pass 206, issue #183 Part A - Nervous System) The typed catalogue +
    // routing + durable delivery ride as a VIEW on the engine: the bus stays
    // duck-typed (no emit-site changes anywhere), and every consumer that
    // needs a channel contract, an era-field route, or a durable subscriber
    // gets it from here. See lib/event-types.js + lib/bus-durable.js.
    types: require('./event-types'),
    durable: require('./bus-durable').durableSubscriber,
};


