/**
 * Vant Stream Module (v0.8.6)
 * WITH EVENT EMISSIONS - async queue emits globally
 *
 * Async work queue with brain persistence for agent delegation
 * Protected by sandbox, vaf, qos pipeline like brain
 *
 * Usage:
 *   const stream = require('./stream');
 *   stream.enqueue('agent_name', task);
 *   stream.poll('agent_name');
 *   stream.complete(id, result);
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

const brain = require('./brain');

// 0.8.6 T9: bundle 5 lazy security loaders into one _getSecurity().
// Was 5 separate getters (sandbox/vaf/qos/escrow/encrypt) each with the same
// try/catch + null-check pattern. Now one fetch returns the full bundle.
//
// 0.8.6 T9b: removed the 5 individual getters (nuclear breaking —
// 0.8.6 → 1.0.0 is a fresh foundation, no backward-compat wrappers).
// Callers that need a single security module should destructure it from the
// bundle: `const { sandbox } = _getSecurity();`
let _sandbox = null;
let _vaf = null;
let _qos = null;
let _escrow = null;
let _encrypt = null;
let _securityLoaded = false;

function _getSecurity() {
    if (_securityLoaded) {
        return { sandbox: _sandbox, vaf: _vaf, qos: _qos, escrow: _escrow, encrypt: _encrypt };
    }
    try { _sandbox = require('./sandbox'); } catch (e) {}
    try { _vaf = require('./vaf'); } catch (e) {}
    try { _qos = require('./qos'); } catch (e) {}
    try { _escrow = require('./escrow'); } catch (e) {}
    try { _encrypt = require('./encrypt'); } catch (e) {}
    _securityLoaded = true;
    return { sandbox: _sandbox, vaf: _vaf, qos: _qos, escrow: _escrow, encrypt: _encrypt };
}

// In-memory cache (brain-synced)
const _queues = new Map();
const _work = new Map();
const _leases = new Map();  // Lease tracking: workId → { agent, expires }
const _watchers = new Map();  // Event listeners

// ==================== LEASE ====================
// Prevent flooded queues - release stuck work after timeout

function lease(workId, agentId, ttlMs = 60000) {
    _leases.set(workId, { agentId, expires: Date.now() + ttlMs });
}

function release(workId) {
    const l = _leases.get(workId);
    _leases.delete(workId);
    return l;
}

function checkLease(workId) {
    const l = _leases.get(workId);
    if (!l) return null;
    if (Date.now() > l.expires) {
        _leases.delete(workId);
        return { stale: true, agentId: l.agentId };
    }
    return l;
}

// Clean expired leases periodically (async)
// 0.8.6: registered with boot's timer lifecycle (was bare unref'd setInterval)
if (typeof setInterval !== 'undefined') {
    const _leaseSweep = () => {
        const now = Date.now();
        for (const [workId, l] of _leases) {
            if (now > l.expires) {
                const queue = _queues.get(l.agentId);
                if (queue) queue.push({ id: workId, status: 'pending', error: 'lease_expired' });
                _leases.delete(workId);
            }
        }
    };
    const _bootMod = (() => { try { return require('./boot'); } catch (e) { return null; } })();
    if (_bootMod && _bootMod.registerTimer) {
        _bootMod.registerTimer('stream.leaseSweep', _leaseSweep, 10000, { unref: true });
    } else {
        setInterval(_leaseSweep, 10000).unref();
    }
}

// Pipeline: sandbox → vaf → qos → escrow → method handler
async function _gate(operation, streamName, data = {}) {
    // 0.8.6 T9: single fetch instead of 4 separate lazy-loads
    const { sandbox: sb, vaf: v, qos: q, escrow: esc } = _getSecurity();

    // 1. Sandbox capability check
    //
    // (round-26) This read the STATIC verdict: `sandbox.can()` is false on an
    // untouched install, so a stock vant refused EVERY stream write with a
    // bare 'sandbox_denied' and no advisory (measured through the MCP door:
    // stream_enqueue -> {error:'sandbox_denied',capability:'canWrite'}). The
    // house law (lib/gate.js, round 10) is safe-by-default: an untouched stub
    // ALLOWS with one advisory and only an explicitly configured deny
    // refuses. Route through the shared gate, which also consults sudo task
    // scope + durable grants.
    if (sb?.can) {
        const canOp = { enqueue: 'canWrite', poll: 'canRead', complete: 'canWrite', fail: 'canWrite' };
        const cap = canOp[operation] || 'canRead';
        // _getSecurity() caches the sandbox MODULE (not an instance); the gate's
        // stub detection is `instanceof Sandbox`, so hand it the instance.
        const sandboxInstance = sb && sb.defaultSandbox ? sb.defaultSandbox : sb;
        const verdict = require('./gate').checkCapability(cap, { scope: 'stream', sandbox: sandboxInstance });
        if (!verdict.allowed) {
            return { error: 'sandbox_denied', capability: cap, reason: verdict.error || 'capability not allowed' };
        }
    }

    // 2. VAF input validation
    if (v?.validate) {
        const valid = await v.validate(operation, data);
        if (!valid?.valid) {
            return { error: valid?.reason || 'validation_failed', details: valid };
        }
    }

    // 3. QoS rate limiting
    if (q?.check) {
        const limited = await q.check('stream', { stream: streamName });
        if (!limited?.allowed) {
            return { error: 'rate_limited', retryAfter: limited?.retryAfter };
        }
    }

    // 4. Escrow operation approval
    if (esc?.needsApproval) {
        if (esc.needsApproval(operation)) {
            // Force approval for high-value ops (complete, fail)
            if (operation === 'complete' || operation === 'fail') {
                const approved = await esc.approveOperation(operation, data);
                if (!approved?.approved) {
                    return { error: 'escrow_pending', approvalId: approved?.approvalId };
                }
            }
        }
        // Check quota per stream
        const quota = await esc.checkQuota(streamName, operation);
        if (!quota?.allowed) {
            return { error: 'quota_exceeded', limit: quota?.limit };
        }
    }

    return { allowed: true };
}

// ==================== EVENTS / WATCHERS ====================
// Stream state change listeners

function watch(event, callback) {
    if (!_watchers.has(event)) {
        _watchers.set(event, new Set());
    }
    _watchers.get(event).add(callback);
}

function unwatch(event, callback) {
    const ws = _watchers.get(event);
    if (ws) ws.delete(callback);
}

function emit(event, data) {
    const ws = _watchers.get(event);
    if (ws) {
        for (const cb of ws) cb(data);
    }
}

// ==================== ENQUEUE ====================

async function enqueue(streamName, task) {
    // Gate: sandbox → vaf → qos
    const gated = await _gate('enqueue', streamName, { task });
    if (gated?.error) {
        return gated;
    }

    // Get or create stream
    if (!_queues.has(streamName)) {
        _queues.set(streamName, []);
    }

    const queue = _queues.get(streamName);
    const { encrypt } = _getSecurity();
    const keyPart = encrypt && encrypt.key ? encrypt.key(16) : Math.random().toString(36).slice(2, 18);
    const id = 'w_' + Date.now().toString(36) + keyPart;

    const workItem = {
        id,
        stream: streamName,
        task,           // The task payload
        status: 'pending',
        created: Date.now(),
        started: null,
        completed: null,
        result: null
    };

    queue.push(workItem);
    _work.set(id, workItem);

    // Persist to brain
    await _persist(streamName);

    // EVENT: enqueued
    _emit('stream:enqueued', { id, stream: streamName, timestamp: Date.now() });

    return { id, stream: streamName, status: 'pending' };
}

// ==================== POLL ====================

async function poll(streamName, options = {}) {
    // Gate: sandbox → vaf → qos
    const gated = await _gate('poll', streamName);
    if (gated?.error) {
        return gated;
    }

    const { timeout: _timeout = 0 } = options;  // 0 = blocking, ms = wait

    const queue = _queues.get(streamName) || [];

    // Find pending work
    for (const item of queue) {
        if (item.status === 'pending') {
            item.status = 'working';
            item.started = Date.now();
            _work.set(item.id, item);
            await _persist(streamName);

            // EVENT: polled
            _emit('stream:polled', { id: item.id, stream: streamName, timestamp: Date.now() });

            return item;
        }
    }

    // No work available
    return null;
}

// ==================== COMPLETE ====================

async function complete(workId, result) {
    // Gate: sandbox → vaf → qos
    const item = _work.get(workId);
    const gated = await _gate('complete', item?.stream || 'unknown', { workId, result });
    if (gated?.error) {
        return gated;
    }

    // (item already retrieved above)
    if (!item) {
        return { error: 'Work not found: ' + workId };
    }

    item.status = 'completed';
    item.completed = Date.now();
    item.result = result;

    // Persist
    await _persist(item.stream);

    // EVENT: completed
    _emit('stream:completed', { id: workId, stream: item.stream, timestamp: Date.now() });
    // (round-26) the index was never pruned: completed work stayed in _work
    // forever. The queue row keeps the history; the fast lookup goes.
    _work.delete(workId);

    return { id: workId, status: 'completed', result };
}

// ==================== FAIL ====================

async function fail(workId, error) {
    // Gate: sandbox → vaf → qos
    const item = _work.get(workId);
    const gated = await _gate('fail', item?.stream || 'unknown', { workId, error });
    if (gated?.error) {
        return gated;
    }

    if (!item) {
        return { error: 'Work not found: ' + workId };
    }

    item.status = 'failed';
    item.completed = Date.now();
    item.error = error;

    await _persist(item.stream);
    _work.delete(workId);

    return { id: workId, status: 'failed', error };
}

// ==================== LIST ====================

function list(streamName, options = {}) {
    // If no streamName provided, return all stream names
    if (!streamName) {
        return Array.from(_queues.keys());
    }

    const { status = null } = options;

    const queue = _queues.get(streamName) || [];

    if (status) {
        return queue.filter(q => q.status === status);
    }
    return queue;
}

// ==================== INFO ====================

function info(streamName) {
    const queue = _queues.get(streamName) || [];

    return {
        stream: streamName,
        total: queue.length,
        pending: queue.filter(q => q.status === 'pending').length,
        working: queue.filter(q => q.status === 'working').length,
        completed: queue.filter(q => q.status === 'completed').length,
        failed: queue.filter(q => q.status === 'failed').length
    };
}

// ==================== PERSIST ====================

const STREAM_CATEGORY = 'stream';

/** Extract the body from brain.load's answer (object with content, or a raw string). */
function _bodyOf(raw) {
    if (raw && typeof raw === 'object' && typeof raw.content === 'string') return raw.content;
    return typeof raw === 'string' ? raw : null;
}

async function _persist(streamName) {
    // Save stream state to brain for durability
    const queue = _queues.get(streamName);
    if (!queue) return { persisted: false, reason: 'no_queue' };
    const lock = require('./lock');
    const rel = STREAM_CATEGORY + '/' + streamName;
    // (round-26) The queue file is a WHOLE-ARRAY rewrite, so two processes
    // each held their own snapshot and the last writer erased the other's
    // rows (measured: 2 processes x 10 enqueues left 10 items, both exit 0).
    // Re-read INSIDE the cross-process lock and merge by id - disk rows this
    // process has never seen are kept; our own rows win on conflict because
    // they carry the status this call is persisting.
    const res = await lock.withLock(lock.pathFor('stream', streamName), async () => {
        let onDisk = [];
        try {
            const parsed = JSON.parse(_bodyOf(await brain.load(rel)) || 'null');
            if (Array.isArray(parsed)) onDisk = parsed;
        } catch (e) { /* absent or unreadable: our rows are all there are */ }
        const seen = new Set(queue.map(w => w && w.id).filter(Boolean));
        const merged = onDisk.filter(w => w && w.id && !seen.has(w.id)).concat(queue);
        if (merged.length !== queue.length) {
            for (const w of merged) if (w && w.id && !_work.has(w.id)) _work.set(w.id, w);
            _queues.set(streamName, merged);
        }
        // SECURITY: Use brain.write (includes VAF → QoS → Escrow by default)
        await brain.write(STREAM_CATEGORY, streamName, JSON.stringify(merged));
        return merged.length;
    }, { staleMs: 10000, waitMs: 8000 });
    if (res && res.ok === false && res.aborted) {
        return { persisted: false, reason: res.reason || 'lock_unavailable' };
    }
    return { persisted: true };
}

// ==================== LOAD ====================

async function load(streamName) {
    try {
        // (round-26) The writer persists through brain.write('stream', name)
        // -> models/private/<brain>/stream/<name>.md, but this read asked for
        // `stream_<name>` - a different path that never existed, so a fresh
        // process loaded nothing and every queued item vanished on restart.
        // Read the SAME category path the writer uses.
        const content = _bodyOf(await brain.load(`${STREAM_CATEGORY}/${streamName}`));
        if (!content || !content.trim()) return { loaded: false, reason: 'absent' };
        const queue = JSON.parse(content);
        if (!Array.isArray(queue)) return { loaded: false, reason: 'not_a_queue' };
        _queues.set(streamName, queue);

        // Rebuild work index
        for (const item of queue) {
            if (item && item.id) _work.set(item.id, item);
        }
        return { loaded: true, items: queue.length };
    } catch (e) {
        // First time - no stream yet
        return { loaded: false, reason: e.code || e.message };
    }
}

// ==================== INIT ====================

async function init() {
    // (round-26) loadCorpus() is ASYNC and it never listed `stream_<name>`
    // anyway (streams live under the `stream/` category). Enumerate the real
    // category through the brain store, then load each row by the same path
    // load() uses.
    let files = [];
    try {
        const store = brain.getBrainStorage();
        files = store.list(`${STREAM_CATEGORY}/*.md`) || [];
        if (!files.length) files = store.list(`${STREAM_CATEGORY}/*`) || [];
    } catch (e) {
        return { loaded: 0, reason: e.code || e.message };
    }
    let loaded = 0;
    for (const rel of files) {
        const streamName = String(rel).replace(/^.*\//, '').replace(/\.md$/, '');
        if (!streamName) continue;
        const r = await load(streamName);
        if (r && r.loaded) loaded++;
    }
    return { loaded };
}

// ==================== CREATE ====================

async function create(streamName, options = {}) {
    if (_queues.has(streamName)) {
        return { error: 'Stream exists: ' + streamName };
    }
    _queues.set(streamName, []);
    emit('created', { stream: streamName, options });
    return { stream: streamName, created: true };
}

// ==================== DELETE ====================

async function deleteStream(streamName) {
    const q = _queues.get(streamName);
    if (!q) {
        return { error: 'Stream not found: ' + streamName };
    }
    _queues.delete(streamName);
    // (round-26) `_work` is keyed by WORK id, so deleting by stream name was a
    // no-op that leaked every item of the stream forever.
    for (const [id, item] of Array.from(_work)) {
        if (!item || !item.stream || item.stream === streamName) _work.delete(id);
    }
    // (round-26) The old body called brain.write(..., null), which throws a raw
    // ERR_INVALID_ARG_TYPE AFTER the in-memory delete - so `vant stream delete`
    // exited 1 on its own success path and the persisted row survived. Delete
    // the real row through the brain store instead.
    let persistedRemoved = false;
    try {
        // BrainStorage (brain.getBrainStorage()) has has/list/write but no
        // delete, and its has() refuses a nested rel. A FileStorage rooted at
        // the same brain path is the door that can remove one file (the audit
        // ledger uses the same shape for its own store).
        const Storage = require('./storage');
        const store = new Storage.FileStorage({ basePath: brain.getBrainPath() });
        for (const rel of [`${STREAM_CATEGORY}/${streamName}.md`, `${STREAM_CATEGORY}/${streamName}.json`]) {
            if (store.has(rel)) { store.delete(rel); persistedRemoved = true; }
        }
    } catch (e) {
        return {
            error: 'stream removed from memory but its persisted row could not be deleted: ' + (e.code || e.message),
            stream: streamName,
            deleted: false
        };
    }
    emit('deleted', { stream: streamName });
    return { stream: streamName, deleted: true, persistedRemoved };
}

function _remove(workId) {
    // (round-26) `_queues` is keyed by STREAM name; this looked it up with a
    // WORK id, so the item was never spliced. Go through the item's stream.
    const item = _work.get(workId);
    const streamName = item && item.stream ? item.stream : null;
    if (streamName) {
        const q = _queues.get(streamName);
        if (q) {
            const i = q.findIndex(w => w && w.id === workId);
            if (i >= 0) q.splice(i, 1);
        }
    }
    _work.delete(workId);
}

// ==================== PEEK ====================

function peek(streamName) {
    const queue = _queues.get(streamName) || [];
    return queue.find(w => w.status === 'pending') || null;
}

// ==================== STATS ====================

function stats() {
    const streams = {};
    for (const [name, queue] of _queues) {
        streams[name] = {
            total: queue.length,
            pending: queue.filter(w => w.status === 'pending').length,
            working: queue.filter(w => w.status === 'working').length,
            completed: queue.filter(w => w.status === 'completed').length,
            failed: queue.filter(w => w.status === 'failed').length
        };
    }
    return {
        streams,
        leases: _leases.size,
        watchers: _watchers.size
    };
}

// ==================== MULTIBRAIN STACK SUPPORT ====================

/**
 * List streams from all brains in the stack
 * @param {Object} options - Filter options
 * @returns {Array} Combined streams from all brains
 */
function listStack(options = {}) {
    // (round-26) Three bugs in one helper: `list(options)` put the options
    // object in the streamName slot (list(streamName, options)), the
    // push/remove dance never actually switched brains (pushBrain is a no-op
    // for a name already on the stack), and `_queues` is PROCESS memory - so
    // walking the stack returned the same map per brain, or nothing at all.
    // Streams are not per-brain: answer one honest entry per stream, labelled
    // with the active brain.
    const b = require('./brain');
    const current = typeof b.currentBrain === 'function' ? b.currentBrain() : null;
    const status = options && typeof options.status === 'string' ? options.status : null;
    const entries = list(null).map((name) => {
        const info2 = info(name);
        const rows = status ? list(name, { status }) : [];
        return Object.assign({ stream: name, brain: current }, info2, status ? { matching: rows.length } : {});
    });
    return entries;
}

/**
 * Get stream info from all brains in stack
 * @param {string} streamId - Stream ID
 * @param {Object} options - Options
 * @returns {Object} Stream info if found
 */
function getStackStreamInfo(streamId, _options = {}) {
    // (round-26) `info()` ALWAYS returns an object (zeros for an unknown
    // stream), so the old `if (streamInfo)` was true on the first iteration
    // and every lookup answered the active process's zeros labelled with the
    // first brain in the stack. An unknown stream is null; a known one is its
    // real info. `_queues` is process memory, so there is no stack to walk.
    if (!_queues.has(streamId)) return null;
    const b = require('./brain');
    const current = typeof b.currentBrain === 'function' ? b.currentBrain() : null;
    return Object.assign({}, info(streamId), { brain: current });
}

/**
 * Get stats from all brains in stack
 * @returns {Object} Combined stats
 */
function getStackStats() {
    const b = require('./brain');
    const stack = typeof b.getStack === 'function' ? b.getStack() : [];
    const current = typeof b.currentBrain === 'function' ? b.currentBrain() : null;
    const s = stats();
    // (round-26) `s.streams` is an OBJECT MAP, so `s.streams.length` was
    // undefined and `totalStreams` was NaN. And the push/remove walk never
    // switched brains, so every brain was labelled with THIS process's rows.
    // Streams are process memory; report the one truthful bucket and say so.
    const byBrain = {};
    if (current) byBrain[current] = s;
    return {
        source: 'stack',
        brains: stack,
        totalStreams: Object.keys(s.streams).length,
        byBrain,
        processGlobal: true,
        note: 'stream queues live in process memory; every brain in the stack sees the same rows'
    };
}

// Exports
module.exports = {
    init,
    enqueue,
    poll,
    complete,
    fail,
    list,
    info,
    load,
    // new exports
    create,
    deleteStream,
    peek,
    stats,
    lease,
    release,
    checkLease,
    watch,
    unwatch,
    emit,

    // Multibrain Stack
    listStack,
    getStackStreamInfo,
    getStackStats
};
