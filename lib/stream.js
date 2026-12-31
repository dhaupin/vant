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
const _hash = require('./hash');
// (T1265-VANT-3TYCW) the one size-cap policy: the shard size and the queue
// depth are read from `lib/limits.js`, never kept as literals here.
const limits = require('./limits');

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

// (known-gap door/stream/tmp sweep) REAL rate limiter and escrow probe.
// The old `_gate` checked `q.check`, `vaf.validate` and `esc.needsApproval` -
// none of which exist on those modules - so only the sandbox layer ever ran.
// A limiter built per call starts with an empty window and can never refuse,
// so it lives at module scope. The queue is bursty (a sharded persist alone
// can enqueue dozens of items), hence a generous 600/min ceiling.
const STREAM_RATE_PER_MINUTE = 600;
let _streamLimiter = null;
let _escrowProbe = null;

function _getStreamLimiter(q) {
    if (_streamLimiter) return _streamLimiter;
    if (q && typeof q.RateLimiter === 'function') {
        try {
            _streamLimiter = new q.RateLimiter({ windowMs: 60000, maxPerMinute: STREAM_RATE_PER_MINUTE });
        } catch (e) { _streamLimiter = null; }
    }
    return _streamLimiter;
}

/** Test-only seam: inject a limiter (null restores the lazily built one). */
function _setStreamLimiter(limiter) {
    _streamLimiter = limiter || null;
    return _streamLimiter;
}

/**
 * Test-only seam: fill one scope's live queue with `count` placeholder rows, so
 * a pin can reach the depth cap without a thousand persisted enqueues (each one
 * rewrites the growing queue). `count: null` clears what it seeded.
 *
 * It seeds the QUEUE only - no `_work` row, no persist - because the property
 * under test is the depth refusal, not durability. The refusal itself runs the
 * real `limits.enforce('stream.queue', ...)` path against the policy cap.
 *
 * @param {string} streamName
 * @param {number|null} count
 * @returns {number} the queue length after seeding
 */
function _seedQueueForTest(streamName, count) {
    const scope = _currentScope();
    const qKey = _queueKey(streamName, scope);
    if (count === null) {
        _queues.delete(qKey);
        return 0;
    }
    const queue = _queues.get(qKey) || [];
    const want = Math.max(0, Number(count) || 0);
    while (queue.length < want) {
        queue.push({
            id: 'seed_' + queue.length,
            stream: streamName,
            task: null,
            status: 'pending',
            created: 0,
            started: null,
            completed: null,
            result: null,
            scope: { tenant: scope.tenant, brain: scope.brain }
        });
    }
    _queues.set(qKey, queue);
    return queue.length;
}

function _getEscrowProbe(esc) {
    if (_escrowProbe) return _escrowProbe;
    if (esc && typeof esc.Escrow === 'function') {
        try { _escrowProbe = new esc.Escrow(); } catch (e) { _escrowProbe = null; }
    }
    return _escrowProbe;
}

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

// Every mutating stream entry maps to its sandbox capability. New operation
// names are stream_* so they do not collide with escrow's default approval
// families (delete/admin/write:critical) while retaining the real gate.
const STREAM_OP_CAP = Object.freeze({
    enqueue: 'canWrite',
    poll: 'canRead',
    complete: 'canWrite',
    fail: 'canWrite',
    stream_create: 'canWrite',
    stream_delete: 'canDelete',
    stream_lease: 'canWrite',
    stream_release: 'canWrite',
    stream_load: 'canRead'
});

// Tenant-scoped persistence keys use a flat reserved shape under the stream
// category (`t.<tenantTag>.s.<name>`). Legacy top-level stream names are
// otherwise arbitrary, so reserve this shape for tenant-scoped keys: accepting
// it as a legacy name lets one tenant alias or pre-claim another tenant's file.
const STREAM_SCOPED_KEY_RE = /^t\.([0-9a-f]{16})\.s\.(.+)$/;

function _reservedScopedNameRefusal(streamName) {
    if (typeof streamName !== 'string' || !STREAM_SCOPED_KEY_RE.test(streamName)) return null;
    return {
        error: 'stream name uses the reserved tenant-scoped namespace',
        code: 'VALIDATION_FAILED',
        reason: 'VAF_INPUT_INVALID'
    };
}

function _validateStreamNameSync(streamName) {
    const reserved = _reservedScopedNameRefusal(streamName);
    if (reserved) return reserved;
    const v = _getSecurity().vaf;
    if (!v || typeof v.check !== 'function') return null;
    try {
        v.check(streamName, { name: 'stream name', minLength: 1, maxLength: 200 });
        return null;
    } catch (e) {
        return {
            error: (e && e.message) || 'validation_failed',
            code: 'VALIDATION_FAILED',
            reason: (e && e.code) || 'VAF_INPUT_INVALID'
        };
    }
}

// Sync read-path guard: VAF validates the name and the sandbox canRead
// capability is enforced through the shared gate. It returns a typed refusal
// or null; the sync read functions keep their established return shapes when
// the guard passes.
function _readGuard(operation, streamName, requireName = false) {
    if (((streamName !== undefined && streamName !== null && streamName !== '') || requireName)) {
        const refused = _validateStreamNameSync(streamName);
        if (refused) return refused;
    }
    const sb = _getSecurity().sandbox;
    if (sb?.can) {
        const sandboxInstance = sb && sb.defaultSandbox ? sb.defaultSandbox : sb;
        const verdict = require('./gate').checkCapability('canRead', { scope: 'stream', sandbox: sandboxInstance });
        if (!verdict.allowed) {
            return {
                error: 'sandbox_denied',
                capability: 'canRead',
                code: verdict.code || 'CAPABILITY_NOT_ALLOWED',
                reason: verdict.error || 'capability not allowed'
            };
        }
    }
    return null;
}

// Consume one quota unit for an accepted gate call. The module helper
// esc.checkQuota() reads disk through a fresh instance, so without an
// increment + save the count never advances and a quota can never refuse.
// The consumer is a fresh Escrow (disk-coherent) and persists when the store
// is persistent; a save failure fails closed instead of granting a free pass.
function _consumeStreamQuota(esc, streamName, operation) {
    if (!esc || typeof esc.Escrow !== 'function') return null;
    let consumer;
    try { consumer = new esc.Escrow(); } catch (e) {
        return { error: 'quota_exceeded', code: 'ESCROW_LIMIT', reason: (e && e.message) || 'quota consumer unavailable' };
    }
    if (typeof consumer.incrementQuota !== 'function') return null;
    try {
        consumer.incrementQuota(streamName, operation);
        if (consumer.options && consumer.options.persistBudgets && typeof consumer.save === 'function') {
            const saved = consumer.save();
            if (!saved || saved.saved === false) {
                return { error: 'quota_exceeded', code: 'ESCROW_LIMIT', reason: (saved && saved.reason) || 'quota_persist_failed' };
            }
        }
    } catch (e) {
        return { error: 'quota_exceeded', code: 'ESCROW_LIMIT', reason: (e && e.message) || 'quota_increment_failed' };
    }
    return null;
}

// In-memory cache (brain-synced)
const _queues = new Map();
const _work = new Map();
const _leases = new Map();  // Lease tracking: workId → { agent, expires, scope }
const _watchers = new Map();  // Event listeners
const _tenantClaims = new Map(); // explicit same-name stream claims → tenant-scoped storage key

// ==================== TENANT / BRAIN SCOPE ====================
// A stream row belongs to the caller's tenant and the brain it was written
// into. The tenant comes from the request-scoped verified credential when the
// MCP door is loaded (host/API-key calls fall back to the RLS workspace), and
// never from caller-supplied options. Legacy rows without a scope are treated
// as the default tenant's rows so an upgraded install stays readable in the
// default workspace, while a named tenant refuses them instead of claiming
// them.
function _normScopePart(value) {
    if (typeof value !== 'string') return null;
    const s = value.trim();
    if (!s || s.length > 200) return null;
    for (let i = 0; i < s.length; i++) {
        const code = s.charCodeAt(i);
        if (code < 0x20 || code === 0x7f) return null;
    }
    return s;
}

function _currentTenant() {
    let mcpEntry = null;
    try {
        mcpEntry = require.cache[require.resolve('./mcp')];
    } catch (e) {
        // mcp not loaded: fall through to the session workspace
        mcpEntry = null;
    }
    const als = mcpEntry && mcpEntry.exports && mcpEntry.exports._requestAls;
    if (als && typeof als.getStore === 'function') {
        const store = als.getStore();
        const ctx = store && store.verifiedCtx;
        if (ctx) {
            const ws = _normScopePart(ctx.workspace);
            if (ws) return ws;
            if (ctx.guest) return _normScopePart(ctx.guest.scopeOwner) || 'default';
        }
    }
    let rls = null;
    try {
        rls = require('./rls');
    } catch (e) {
        // rls unavailable: default tenant
        rls = null;
    }
    const ws = rls && typeof rls.getWorkspace === 'function' ? _normScopePart(rls.getWorkspace()) : null;
    if (ws) return ws;
    return 'default';
}

function _currentBrain() {
    let b = null;
    try {
        b = require('./brain');
    } catch (e) {
        // fall through to the state store
        b = null;
    }
    if (b && typeof b.getBrainPath === 'function') {
        const base = require('path').basename(String(b.getBrainPath() || ''));
        const name = _normScopePart(base);
        if (name) return name;
    }
    let ss = null;
    try {
        ss = require('./state-store');
    } catch (e) {
        // fall through to the default workspace
        ss = null;
    }
    const name = ss && typeof ss.currentBrain === 'function' ? _normScopePart(ss.currentBrain()) : null;
    if (name) return name;
    return 'default';
}

function _currentScope() {
    return { tenant: _currentTenant(), brain: _currentBrain() };
}

function _normScope(scope) {
    if (!scope || typeof scope !== 'object' || Array.isArray(scope)) return null;
    const tenant = _normScopePart(scope.tenant);
    const brainName = _normScopePart(scope.brain);
    if (!tenant || !brainName) return null;
    return { tenant, brain: brainName };
}

function _sameScope(a, b) {
    return !!(a && b && a.tenant === b.tenant && a.brain === b.brain);
}

function _scopeRefusal() {
    return { error: 'stream belongs to another tenant or brain scope', code: 'RLS_DENIED' };
}

function _scopeKey(scope) {
    return JSON.stringify([scope.tenant, scope.brain]);
}

function _queueKey(streamName, scope) {
    const s = _normScope(scope) || _currentScope();
    return JSON.stringify([s.tenant, s.brain, streamName]);
}

function _queueKeyParts(key) {
    try {
        const arr = JSON.parse(key);
        if (!Array.isArray(arr) || arr.length !== 3) return null;
        const tenant = _normScopePart(arr[0]);
        const brainName = _normScopePart(arr[1]);
        if (!tenant || !brainName || typeof arr[2] !== 'string') return null;
        return { scope: { tenant, brain: brainName }, streamName: arr[2] };
    } catch (e) { return null; }
}

function _foreignQueueExists(streamName, scope) {
    for (const key of _queues.keys()) {
        const parts = _queueKeyParts(key);
        if (parts && parts.streamName === streamName && !_sameScope(parts.scope, scope)) return true;
    }
    return false;
}

// One brain store still holds one stream category. The first tenant to persist
// a stream name keeps the legacy top-level key (`stream/<name>.md`, so existing
// rows and tests stay byte-compatible). A second tenant that explicitly claims
// the same name gets its own flat tenant-scoped key under the same category
// (brain's storage key contract forbids separators in keys). The key hashes the
// verified tenant id and keeps the stream name, so it is stable across
// processes and cannot collide with another tenant's file. Legacy stream names
// that match STREAM_SCOPED_KEY_RE are refused at every entry point.

function _tenantTag(tenant) {
    return _hash.sha256(String(tenant || 'default')).slice(0, 16);
}

function _scopedStorageKey(streamName, tenant) {
    return 't.' + _tenantTag(tenant) + '.s.' + streamName;
}

function _claimKey(streamName, scope) {
    return JSON.stringify([scope.tenant, scope.brain, streamName]);
}

function _claimScopedKey(streamName, scope) {
    const key = _scopedStorageKey(streamName, scope.tenant);
    _tenantClaims.set(_claimKey(streamName, scope), key);
    return key;
}

function _rowScope(row) {
    if (!row || typeof row !== 'object' || row.scope === undefined || row.scope === null) return null;
    return _normScope(row.scope);
}

function _stampScope(row, scope) {
    if (row && typeof row === 'object' && !Array.isArray(row)) {
        row.scope = { tenant: scope.tenant, brain: scope.brain };
    }
}

function _rowMatchesScope(row, scope) {
    if (!row || typeof row !== 'object') return false;
    if (row.scope === undefined || row.scope === null) return scope.tenant === 'default';
    const s = _normScope(row.scope);
    return !!s && _sameScope(s, scope);
}

function _leaseMatchesScope(leaseRow, scope) {
    if (!leaseRow || typeof leaseRow !== 'object') return false;
    if (leaseRow.scope === undefined || leaseRow.scope === null) return scope.tenant === 'default';
    const s = _normScope(leaseRow.scope);
    return !!s && _sameScope(s, scope);
}

/**
 * Classify persisted rows by scope. Legacy rows (no scope field) belong to the
 * default tenant in the brain that holds the file; mixing legacy and named
 * rows, invalid scope shapes and multiple scopes all fail closed.
 */
function _classifyRows(items, brainName) {
    let legacy = 0;
    const scopes = new Map();
    for (const row of Array.isArray(items) ? items : []) {
        if (!row || typeof row !== 'object' || row.scope === undefined || row.scope === null) {
            legacy++;
            continue;
        }
        const s = _normScope(row.scope);
        if (!s) return { ok: false, reason: 'invalid_scope', legacy: 0 };
        scopes.set(_scopeKey(s), s);
    }
    if (scopes.size > 1) return { ok: false, reason: 'mixed_scope', legacy };
    if (scopes.size === 1) {
        const only = Array.from(scopes.values())[0];
        if (legacy > 0) {
            const legacyScope = { tenant: 'default', brain: brainName || only.brain };
            if (!_sameScope(only, legacyScope)) return { ok: false, reason: 'mixed_scope', legacy };
        }
        return { ok: true, scope: only, legacy };
    }
    if (legacy > 0) {
        return { ok: true, scope: { tenant: 'default', brain: brainName || 'default' }, legacy };
    }
    return { ok: true, scope: null, legacy: 0 };
}

// ==================== LEASE ====================
// Prevent flooded queues - release stuck work after timeout

async function lease(workId, agentId, ttlMs = 60000) {
    const item = _work.get(workId);
    const scope = _currentScope();
    if (item && !_rowMatchesScope(item, scope)) return _scopeRefusal();
    const gated = await _gate('stream_lease', item?.stream || 'unknown', { workId });
    if (gated?.error) return gated;
    const row = { agentId, expires: Date.now() + ttlMs, scope: { tenant: scope.tenant, brain: scope.brain } };
    _leases.set(workId, row);
    return { workId, agentId: row.agentId, expires: row.expires };
}

async function release(workId) {
    const item = _work.get(workId);
    const scope = _currentScope();
    if (item && !_rowMatchesScope(item, scope)) return _scopeRefusal();
    const l = _leases.get(workId);
    if (!item && l && !_leaseMatchesScope(l, scope)) return _scopeRefusal();
    const gated = await _gate('stream_release', item?.stream || 'unknown', { workId });
    if (gated?.error) return gated;
    if (l && !_leaseMatchesScope(l, scope)) return _scopeRefusal();
    _leases.delete(workId);
    if (!l) return l;
    return { agentId: l.agentId, expires: l.expires };
}

function checkLease(workId) {
    const l = _leases.get(workId);
    if (!l) return null;
    if (!_leaseMatchesScope(l, _currentScope())) return null;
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
        const cap = STREAM_OP_CAP[operation] || 'canRead';
        // _getSecurity() caches the sandbox MODULE (not an instance); the gate's
        // stub detection is `instanceof Sandbox`, so hand it the instance.
        const sandboxInstance = sb && sb.defaultSandbox ? sb.defaultSandbox : sb;
        const verdict = require('./gate').checkCapability(cap, { scope: 'stream', sandbox: sandboxInstance });
        if (!verdict.allowed) {
            return { error: 'sandbox_denied', capability: cap, code: verdict.code || 'CAPABILITY_NOT_ALLOWED', reason: verdict.error || 'capability not allowed' };
        }
    }

    // 2. VAF input validation (vaf.check THROWS a typed refusal; there is no
    // vaf.validate). The caller-controlled inputs are the stream name and the
    // operation; a task payload is shape-checked for depth/key limits only
    // (its strings are task content, not paths).
    const reserved = _reservedScopedNameRefusal(streamName);
    if (reserved) return reserved;
    if (v && typeof v.check === 'function') {
        try {
            v.check(streamName, { name: 'stream name', minLength: 1, maxLength: 200 });
            v.check(operation, { name: 'stream operation', minLength: 1, maxLength: 32 });
            if (data && data.task !== undefined && data.task !== null) {
                v.check(data.task, { type: 'object', name: 'stream task' });
            }
        } catch (e) {
            return {
                error: (e && e.message) || 'validation_failed',
                code: 'VALIDATION_FAILED',
                reason: (e && e.code) || 'VAF_INPUT_INVALID'
            };
        }
    }

    // 3. QoS rate limiting (module-level RateLimiter; check() is async)
    const limiter = _getStreamLimiter(q);
    if (limiter && typeof limiter.check === 'function') {
        const clientId = 'stream';
        let verdict;
        try {
            verdict = await limiter.check(clientId, operation);
        } catch (e) {
            // QoS.check throws on refusal / an untrusted clock; RateLimiter.check
            // answers false. Both are a rate refusal, never a pass.
            verdict = { allowed: false, reason: (e && e.message) || 'rate check refused' };
        }
        const allowed = verdict && typeof verdict === 'object' ? verdict.allowed === true : verdict === true;
        if (!allowed) {
            let hint = Number(verdict && typeof verdict === 'object' ? verdict.retryAfterSeconds : NaN);
            if (!Number.isFinite(hint) || hint < 1) {
                hint = Number(typeof limiter.retryAfterSeconds === 'function' ? limiter.retryAfterSeconds(clientId) : 0);
            }
            const refusal = { error: 'rate_limited', code: 'RATE_LIMIT_EXCEEDED' };
            if (verdict && typeof verdict === 'object' && verdict.retryAfter !== undefined) refusal.retryAfter = verdict.retryAfter;
            if (Number.isFinite(hint) && hint >= 1) refusal.retryAfterSeconds = Math.ceil(hint);
            return refusal;
        }
    }

    // 4. Escrow: approval through the real Escrow instance API and quota
    // through escrow.checkQuota. The old block gated BOTH behind the missing
    // module export `esc.needsApproval`, so the quota check never ran either.
    if (esc) {
        const probe = _getEscrowProbe(esc);
        const needsApproval = !!(probe && typeof probe.needsApproval === 'function' && probe.needsApproval(operation));
        if (needsApproval) {
            const approvalId = data && data.approvalId;
            let consumer = null;
            try { consumer = typeof esc.Escrow === 'function' ? new esc.Escrow() : null; } catch (e) { consumer = null; }
            if (!approvalId) {
                // No approval presented yet: mint a pending request so the
                // caller gets an approvalId to present after the operator signs.
                let requested = null;
                if (consumer && typeof consumer.requestApproval === 'function') {
                    try {
                        requested = consumer.requestApproval(operation, 'stream ' + operation + ' requires escrow approval');
                    } catch (e) { requested = null; }
                }
                return Object.assign(
                    { error: 'escrow_pending', code: 'E_ESCROW_PENDING' },
                    requested && requested.approvalId ? { approvalId: requested.approvalId } : {}
                );
            }
            const signoff = consumer && typeof consumer.consumeApproval === 'function'
                ? consumer.consumeApproval(approvalId, operation)
                : { approved: false, reason: 'approval_unavailable' };
            if (!signoff || signoff.approved !== true) {
                // (round 121) a pending approval is a state conflict (409),
                // not a rate wait or a denial: the table gives it
                // E_ESCROW_PENDING and no Retry-After rule.
                return {
                    error: 'escrow_pending',
                    code: 'E_ESCROW_PENDING',
                    approvalId,
                    reason: (signoff && signoff.reason) || 'approval_required'
                };
            }
        }
        if (typeof esc.checkQuota === 'function') {
            let quota;
            try {
                quota = await esc.checkQuota(streamName, operation);
            } catch (e) {
                quota = { allowed: false, reason: (e && e.message) || 'quota check failed' };
            }
            if (!quota || quota.allowed !== true) {
                const wait = Number(quota && quota.retryAfterSeconds);
                const refusal = { error: 'quota_exceeded', code: 'ESCROW_LIMIT', limit: quota && quota.limit };
                if (Number.isFinite(wait) && wait >= 1) refusal.retryAfterSeconds = Math.ceil(wait);
                return refusal;
            }
            const consumed = _consumeStreamQuota(esc, streamName, operation);
            if (consumed && consumed.error) return consumed;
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

async function enqueue(streamName, task, options = {}) {
    // Gate: sandbox → vaf → qos → escrow
    const gated = await _gate('enqueue', streamName, { task, approvalId: options && options.approvalId });
    if (gated?.error) {
        return gated;
    }

    const scope = _currentScope();
    const preScope = await _resolveStreamKey(streamName, scope, { allowClaim: false });
    if (!preScope.ok) return _scopeRefusal();
    if (_foreignQueueExists(streamName, scope)
        && !_queues.has(_queueKey(streamName, scope))
        && !preScope.scoped) {
        return _scopeRefusal();
    }

    // Get or create the stream in this tenant/brain scope. Caller options are
    // never read for identity: scope comes from the verified request context
    // (MCP ALS) or the session workspace, plus the active brain path.
    const qKey = _queueKey(streamName, scope);
    if (!_queues.has(qKey)) {
        _queues.set(qKey, []);
    }

    const queue = _queues.get(qKey);
    // (T1265-VANT-3TYCW) THE DEPTH REFUSAL. Measured as the size the queue
    // WOULD have (`length + 1`), because `enforce` grades the payload the
    // surface is about to hold - a queue already at the cap is full, not legal.
    // The refusal is returned in this module's own shape (the `_gate` and
    // `_scopeRefusal` convention) so every caller that already reads
    // `{ error, code }` handles it without a new branch.
    try {
        limits.enforce('stream.queue', queue.length + 1, {
            stream: streamName,
            tenant: scope.tenant,
            brain: scope.brain
        });
    } catch (e) {
        _emit('stream:queue-full', {
            stream: streamName,
            tenant: scope.tenant,
            queued: queue.length,
            cap: STREAM_QUEUE_MAX_ITEMS,
            timestamp: Date.now()
        });
        return {
            error: e.message,
            code: e.code || limits.CODES.EXCEEDED,
            surface: 'stream.queue',
            queued: queue.length,
            cap: STREAM_QUEUE_MAX_ITEMS
        };
    }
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
        result: null,
        scope: { tenant: scope.tenant, brain: scope.brain }
    };

    queue.push(workItem);
    _work.set(id, workItem);

    // Persist to brain (a refusal is reported, never thrown: the item is still
    // in memory and handing back its id would otherwise imply durability).
    const stored = _persistVerdictFor(await _persist(streamName, scope), id);
    if (stored.persistCode === 'RLS_DENIED') {
        // A persisted row with the same name belongs to another scope: do not
        // leave a ghost row in this scope or imply the enqueue was accepted.
        const idx = queue.indexOf(workItem);
        if (idx >= 0) queue.splice(idx, 1);
        _work.delete(id);
        if (queue.length === 0) _queues.delete(qKey);
        return _scopeRefusal();
    }

    // EVENT: enqueued
    _emit('stream:enqueued', { id, stream: streamName, timestamp: Date.now() });

    return Object.assign({ id, stream: streamName, status: 'pending' }, stored);
}

// ==================== POLL ====================

async function poll(streamName, options = {}) {
    // Gate: sandbox → vaf → qos → escrow
    const gated = await _gate('poll', streamName, { approvalId: options && options.approvalId });
    if (gated?.error) {
        return gated;
    }

    const { timeout: _timeout = 0 } = options;  // 0 = blocking, ms = wait
    const scope = _currentScope();
    const queue = _queues.get(_queueKey(streamName, scope));
    if (!queue) return _foreignQueueExists(streamName, scope) ? _scopeRefusal() : null;

    // Find pending work in this scope
    for (const item of queue) {
        if (item.status === 'pending' && _rowMatchesScope(item, scope)) {
            item.status = 'working';
            item.started = Date.now();
            _work.set(item.id, item);
            const stored = _persistVerdictFor(await _persist(streamName, scope), item.id);
            if (stored.persisted === false) {
                // Non-enumerable: the row is handed out as before, the warning
                // rides along without changing what gets persisted.
                Object.defineProperty(item, 'persisted', { value: false, enumerable: false, configurable: true });
                Object.defineProperty(item, 'persistReason', {
                    value: stored.persistReason || 'unknown', enumerable: false, configurable: true
                });
            }

            // EVENT: polled
            _emit('stream:polled', { id: item.id, stream: streamName, timestamp: Date.now() });

            return item;
        }
    }

    // No work available
    return null;
}

// ==================== COMPLETE ====================

async function complete(workId, result, options = {}) {
    // Gate: sandbox → vaf → qos → escrow
    const item = _work.get(workId);
    const scope = _currentScope();
    if (item && !_rowMatchesScope(item, scope)) return _scopeRefusal();
    const gated = await _gate('complete', item?.stream || 'unknown', { workId, result, approvalId: options && options.approvalId });
    if (gated?.error) {
        return gated;
    }

    // (item already retrieved above)
    if (!item) {
        return { error: 'Work not found: ' + workId, code: 'NOT_FOUND' };
    }
    const itemScope = _rowScope(item) || scope;

    item.status = 'completed';
    item.completed = Date.now();
    item.result = result;

    // Persist (a refusal is surfaced, never thrown)
    const stored = _persistVerdictFor(await _persist(item.stream, itemScope), workId);

    // EVENT: completed
    _emit('stream:completed', { id: workId, stream: item.stream, timestamp: Date.now() });
    // (round-26) the index was never pruned: completed work stayed in _work
    // forever. The queue row keeps the history; the fast lookup goes.
    _work.delete(workId);

    return Object.assign({ id: workId, status: 'completed', result }, stored);
}

// ==================== FAIL ====================

async function fail(workId, error, options = {}) {
    // Gate: sandbox → vaf → qos → escrow
    const item = _work.get(workId);
    const scope = _currentScope();
    if (item && !_rowMatchesScope(item, scope)) return _scopeRefusal();
    const gated = await _gate('fail', item?.stream || 'unknown', { workId, error, approvalId: options && options.approvalId });
    if (gated?.error) {
        return gated;
    }

    if (!item) {
        return { error: 'Work not found: ' + workId, code: 'NOT_FOUND' };
    }
    const itemScope = _rowScope(item) || scope;

    item.status = 'failed';
    item.completed = Date.now();
    item.error = error;

    const stored = _persistVerdictFor(await _persist(item.stream, itemScope), workId);
    _work.delete(workId);

    return Object.assign({ id: workId, status: 'failed', error }, stored);
}

// ==================== LIST ====================

function list(streamName, options = {}) {
    const refused = _readGuard('list', streamName, false);
    if (refused) return refused;
    const scope = _currentScope();

    // If no streamName provided, return stream names in this scope only.
    if (!streamName) {
        const names = [];
        for (const key of _queues.keys()) {
            const parts = _queueKeyParts(key);
            if (parts && _sameScope(parts.scope, scope) && !names.includes(parts.streamName)) {
                names.push(parts.streamName);
            }
        }
        return names;
    }

    const { status = null } = options;
    const queue = _queues.get(_queueKey(streamName, scope));
    if (!queue) return _foreignQueueExists(streamName, scope) ? _scopeRefusal() : [];
    const visible = queue.filter(q => _rowMatchesScope(q, scope));

    if (status) {
        return visible.filter(q => q.status === status);
    }
    return visible;
}

// ==================== INFO ====================

function info(streamName) {
    const refused = _readGuard('info', streamName, true);
    if (refused) return refused;
    const scope = _currentScope();
    const queue = _queues.get(_queueKey(streamName, scope));
    if (!queue) {
        if (_foreignQueueExists(streamName, scope)) return _scopeRefusal();
        return {
            stream: streamName,
            total: 0,
            pending: 0,
            working: 0,
            completed: 0,
            failed: 0
        };
    }
    const rows = queue.filter(q => _rowMatchesScope(q, scope));

    return {
        stream: streamName,
        total: rows.length,
        pending: rows.filter(q => q.status === 'pending').length,
        working: rows.filter(q => q.status === 'working').length,
        completed: rows.filter(q => q.status === 'completed').length,
        failed: rows.filter(q => q.status === 'failed').length
    };
}

// ==================== PERSIST ====================

const STREAM_CATEGORY = 'stream';

// (round 50) A queue document must never be the reason a write is refused.
// VAF rejects any single string over MAX_STRING_LENGTH (default 100000, see
// lib/vaf.js) and the whole queue used to be ONE document: the real
// models/private/vant/stream/forumpub.md hit 99791 bytes, so the next enqueue
// threw out of _persist and the stream could never persist again. Queues at
// rest are now split into shards under this limit; a queue that fits still
// writes one document exactly as before (no migration, no manifest).
const STREAM_SHARD_LIMIT = limits.capOf('stream.shard').bytes;
// (T1265-VANT-3TYCW) THE LIVE QUEUE HAS A DEPTH. Sharding bounded what one
// document holds; nothing bounded how MANY rows a stream could hold in memory,
// and the rate limiter above bounds the enqueue RATE, not the queued total - so
// a caller under the rate limit could grow one stream without limit (the item
// also stays in `_work` and is re-serialized on every persist). The cap is per
// (stream, tenant/brain) scope, because that is the unit `_queues` keys and the
// unit one persist writes. It is measured in ROWS: a queue depth is a count,
// not a size, and `limits` refuses to compare it as bytes or chars.
const STREAM_QUEUE_MAX_ITEMS = limits.capOf('stream.queue').bytes;
const STREAM_PART_SUFFIX = '.part-';
const STREAM_MANIFEST_VERSION = 1;

/** The storage door that can remove/read one file under the brain root. */
function _streamStore() {
    const Storage = require('./storage');
    return new Storage.FileStorage({ basePath: brain.getBrainPath() });
}

/** The brain KEY of one shard (no extension: brain.write appends it). */
function _partKey(storageKey, gen, i) {
    return storageKey + STREAM_PART_SUFFIX + gen + '-' + i;
}

/** The storage REL path of one shard (what FileStorage sees on disk). */
function _partRel(storageKey, gen, i) {
    return STREAM_CATEGORY + '/' + _partKey(storageKey, gen, i) + '.md';
}

/**
 * Split a queue so every serialized shard stays under STREAM_SHARD_LIMIT.
 * An item whose own JSON cannot fit is NOT silently dropped: it is named in
 * `tooLarge` and left in memory (there is nowhere on disk it could go).
 * Returns { parts: [[item…]…], tooLarge: [id…] }.
 */
function _shardQueue(queue) {
    const parts = [];
    const tooLarge = [];
    let current = [];
    let len = 2; // '[' + ']'
    for (const item of queue) {
        let encoded;
        try { encoded = JSON.stringify(item); } catch (e) { tooLarge.push(item && item.id ? item.id : null); continue; }
        const itemLen = encoded.length + (current.length ? 1 : 0); // comma between rows
        if (2 + encoded.length > STREAM_SHARD_LIMIT) {
            tooLarge.push(item && item.id ? item.id : null);
            continue;
        }
        if (current.length && len + itemLen > STREAM_SHARD_LIMIT) {
            parts.push(current);
            current = [];
            len = 2;
        }
        current.push(item);
        len += encoded.length + (current.length > 1 ? 1 : 0);
    }
    if (current.length) parts.push(current);
    return { parts, tooLarge };
}

/** Read every shard a manifest names. Missing/unreadable parts are REPORTED,
 * never papered over: a queue that lost a shard is not a whole queue. */
async function _readShardItems(storageKey, manifest) {
    const items = [];
    const missing = [];
    const parts = Math.max(0, parseInt(manifest && manifest.parts, 10) || 0);
    for (let i = 0; i < parts; i++) {
        let raw = null;
        try { raw = _bodyOf(await brain.load(STREAM_CATEGORY + '/' + _partKey(storageKey, manifest.gen, i))); } catch (e) { raw = null; }
        if (raw == null || !raw.trim()) { missing.push(i); continue; }
        try {
            const arr = JSON.parse(raw);
            if (Array.isArray(arr)) items.push(...arr);
            else missing.push(i);
        } catch (e) { missing.push(i); }
    }
    return { items, missing };
}

/** Delete one generation of shards, best effort. Returns how many were found. */
function _deleteParts(storageKey, gen, count) {
    let removed = 0;
    try {
        const store = _streamStore();
        const n = Math.max(0, parseInt(count, 10) || 0);
        for (let i = 0; i < n; i++) {
            const rel = _partRel(storageKey, gen, i);
            if (store.has(rel)) { store.delete(rel); removed++; }
        }
    } catch (e) { /* leftover shards are reported by the caller, not fatal */ }
    return removed;
}

/** What the document on disk says: a raw array, a shard manifest, or neither. */
async function _readDocForMergeAt(storageKey) {
    let raw = null;
    try {
        raw = _bodyOf(await brain.load(STREAM_CATEGORY + '/' + storageKey));
    } catch (e) {
        return { kind: 'foreign', items: [], unreadable: true };
    }
    if (raw == null || !raw.trim()) return { kind: 'absent', items: [] };
    let parsed = null;
    try {
        parsed = JSON.parse(raw);
    } catch (e) {
        return { kind: 'foreign', items: [] };
    }
    if (Array.isArray(parsed)) return { kind: 'single', items: parsed };
    if (parsed && parsed.vantStream === STREAM_MANIFEST_VERSION) {
        const { items, missing } = await _readShardItems(storageKey, parsed);
        return {
            kind: 'parts', items, gen: parsed.gen, parts: parsed.parts, missing,
            scope: parsed.scope, dropped: parsed.dropped
        };
    }
    return { kind: 'foreign', items: [] };
}

/** Does a persisted document belong to this scope, sit empty/absent, or fail closed? */
function _scopeVerdictForDoc(doc, scope) {
    if (!doc || doc.kind === 'absent') return { ok: true, owned: false, empty: true, scope: null, legacy: 0 };
    if (doc.kind === 'foreign') return { ok: false, reason: 'not_a_queue', foreign: true };
    let manifestScope = null;
    if (doc.kind === 'parts' && doc.scope !== undefined && doc.scope !== null) {
        manifestScope = _normScope(doc.scope);
        if (!manifestScope) return { ok: false, reason: 'invalid_scope' };
    }
    const st = _classifyRows(doc.items || [], scope.brain);
    if (!st.ok) return { ok: false, reason: st.reason };
    if (manifestScope && st.scope && !_sameScope(manifestScope, st.scope)) return { ok: false, reason: 'scope_conflict' };
    const docScope = st.scope || manifestScope;
    if (docScope) {
        return {
            ok: true,
            owned: _sameScope(docScope, scope),
            scope: docScope,
            legacy: st.legacy || 0,
            empty: (doc.items || []).length === 0 && !manifestScope
        };
    }
    return { ok: true, owned: false, empty: true, scope: null, legacy: 0 };
}

/**
 * Resolve the persistence key for one tenant's stream name. Own scoped rows win
 * across restarts; a free top-level key keeps legacy compatibility; a valid
 * foreign top-level owner gets its scoped key only for an explicit claim
 * (create) or an already-persisted scoped row. Invalid/mixed scope fails closed.
 */
async function _resolveStreamKey(streamName, scope, opts = {}) {
    const scopedKey = _scopedStorageKey(streamName, scope.tenant);
    const scopedDoc = await _readDocForMergeAt(scopedKey);
    if (scopedDoc.kind !== 'absent') {
        const sv = _scopeVerdictForDoc(scopedDoc, scope);
        if (!sv.ok) return { ok: false, reason: sv.reason, doc: scopedDoc, key: scopedKey };
        if (!sv.owned) return { ok: false, reason: 'scope_denied', doc: scopedDoc, key: scopedKey };
        return { ok: true, key: scopedKey, doc: scopedDoc, legacy: sv.legacy || 0, scoped: true, owned: true, empty: sv.empty };
    }
    const topDoc = await _readDocForMergeAt(streamName);
    if (topDoc.kind === 'absent') {
        const claim = _tenantClaims.get(_claimKey(streamName, scope));
        if (claim) return { ok: true, key: claim, doc: topDoc, legacy: 0, scoped: claim !== streamName, owned: true, empty: true, claim };
        return { ok: true, key: streamName, doc: topDoc, legacy: 0, scoped: false, owned: true, empty: true };
    }
    const tv = _scopeVerdictForDoc(topDoc, scope);
    if (!tv.ok) return { ok: false, reason: tv.reason, doc: topDoc, key: streamName };
    if (tv.owned || tv.empty) return { ok: true, key: streamName, doc: topDoc, legacy: tv.legacy || 0, scoped: false, owned: true, empty: true };
    const claim = _tenantClaims.get(_claimKey(streamName, scope));
    if (claim === scopedKey || opts.allowClaim) {
        if (opts.allowClaim) _claimScopedKey(streamName, scope);
        return { ok: true, key: scopedKey, doc: { kind: 'absent', items: [] }, legacy: 0, scoped: true, owned: true, empty: true, foreignTop: true };
    }
    return { ok: false, reason: 'scope_denied', doc: topDoc, key: streamName, foreignTop: true };
}

/**
 * Per-row durability verdict: did THIS row make it to disk? A write that had
 * to drop a row too large to shard is a failure for that row only - the rest
 * of the queue is on disk and must not be reported as lost with it.
 */
function _persistVerdictFor(stored, id) {
    const dropped = stored && Array.isArray(stored.dropped) ? stored.dropped : [];
    if (dropped.length && dropped.includes(id)) {
        return { persisted: false, persistReason: 'item_too_large', persistCode: 'E_STREAM_ITEM_TOO_LARGE' };
    }
    if (stored && stored.persisted === true) return { persisted: true };
    return {
        persisted: false,
        persistReason: (stored && stored.reason) || 'unknown',
        persistCode: (stored && stored.code) || undefined
    };
}

/** Extract the body from brain.load's answer (object with content, or a raw string). */
function _bodyOf(raw) {
    if (raw && typeof raw === 'object' && typeof raw.content === 'string') return raw.content;
    return typeof raw === 'string' ? raw : null;
}

/** Does the persisted document on disk belong to this scope (or absently non-existent)? */
async function _diskScopeVerdict(streamName, scope, opts = {}) {
    const resolved = await _resolveStreamKey(streamName, scope, opts);
    if (!resolved.ok) {
        return { ok: false, reason: resolved.reason, previous: resolved.doc || { kind: 'absent', items: [] } };
    }
    return {
        ok: true, previous: resolved.doc, legacy: resolved.legacy || 0,
        key: resolved.key, scoped: !!resolved.scoped
    };
}

async function _persist(streamName, scopeArg) {
    // Save stream state to brain for durability. NEVER throws: every refusal
    // (size, VAF, lock) comes back as a verdict the caller can surface.
    const scope = _normScope(scopeArg) || _currentScope();
    const qKey = _queueKey(streamName, scope);
    const queue = _queues.get(qKey);
    if (!queue) return { persisted: false, reason: 'no_queue' };
    const lock = require('./lock');
    let verdict;
    try {
        // (round-26) The queue file is a WHOLE-ARRAY rewrite, so two processes
        // each held their own snapshot and the last writer erased the other's
        // rows (measured: 2 processes x 10 enqueues left 10 items, both exit 0).
        // Re-read INSIDE the cross-process lock and merge by id - disk rows this
        // process has never seen are kept; our own rows win on conflict because
        // they carry the status this call is persisting.
        verdict = await lock.withLock(lock.pathFor('stream', streamName), async () => {
            const resolved = await _resolveStreamKey(streamName, scope, { allowClaim: false });
            if (!resolved.ok) {
                return { persisted: false, reason: 'scope_conflict', code: 'RLS_DENIED', message: resolved.reason };
            }
            const storageKey = resolved.key;
            const previous = resolved.doc;
            const diskState = _scopeVerdictForDoc(previous, scope);
            if (!diskState.ok) {
                return { persisted: false, reason: 'scope_conflict', code: 'RLS_DENIED', message: diskState.reason };
            }
            if (!diskState.owned && !diskState.empty) {
                return { persisted: false, reason: 'scope_conflict', code: 'RLS_DENIED' };
            }
            const onDisk = previous.items || [];
            for (const w of onDisk) {
                if (w && typeof w === 'object' && (w.scope === undefined || w.scope === null)) _stampScope(w, scope);
            }
            for (const w of queue) _stampScope(w, scope);
            const seen = new Set(queue.map(w => w && w.id).filter(Boolean));
            const merged = onDisk.filter(w => w && w.id && !seen.has(w.id)).concat(queue);
            if (merged.length !== queue.length) {
                for (const w of merged) if (w && w.id && _rowMatchesScope(w, scope) && !_work.has(w.id)) _work.set(w.id, w);
                _queues.set(qKey, merged);
            }

            // Fits in one document: write it exactly as before. The write is
            // the commit point; the previous generation's shards (if any) are
            // garbage once it lands.
            const whole = JSON.stringify(merged);
            if (whole.length <= STREAM_SHARD_LIMIT) {
                await brain.write(STREAM_CATEGORY, storageKey, whole);
                let leftoverPartsDeleted = 0;
                if (previous.kind === 'parts' && previous.gen) {
                    leftoverPartsDeleted = _deleteParts(storageKey, previous.gen, previous.parts);
                }
                return { persisted: true, shard: 'single', parts: 1, leftoverPartsDeleted };
            }

            // Too big for one document: shards first, manifest LAST. The
            // manifest is the commit point, and it names its own generation so
            // a failed shard write leaves the previous queue intact instead of
            // half-overwriting it.
            const { parts, tooLarge } = _shardQueue(merged);
            const gen = Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
            let writtenParts = 0;
            try {
                for (let i = 0; i < parts.length; i++) {
                    await brain.write(STREAM_CATEGORY, _partKey(storageKey, gen, i), JSON.stringify(parts[i]));
                    writtenParts++;
                }
                const manifest = {
                    vantStream: STREAM_MANIFEST_VERSION,
                    gen,
                    parts: parts.length,
                    count: parts.reduce((n, p) => n + p.length, 0),
                    scope: { tenant: scope.tenant, brain: scope.brain }
                };
                if (tooLarge.length) manifest.dropped = tooLarge;
                await brain.write(STREAM_CATEGORY, storageKey, JSON.stringify(manifest));
            } catch (e) {
                return {
                    persisted: false,
                    reason: 'write_refused',
                    code: (e && e.code) || null,
                    message: e && e.message,
                    partsWritten: writtenParts,
                    itemTooLarge: tooLarge.length ? tooLarge : undefined
                };
            }
            let leftoverPartsDeleted = 0;
            if (previous.kind === 'parts' && previous.gen && previous.gen !== gen) {
                leftoverPartsDeleted = _deleteParts(storageKey, previous.gen, previous.parts);
            }
            // The write itself committed (manifest written last). What did not
            // fit is named in `dropped`: a caller can tell whether ITS row made
            // it, instead of hearing one blanket verdict for the whole queue.
            return {
                persisted: true,
                shard: 'parts',
                parts: parts.length,
                count: parts.reduce((n, p) => n + p.length, 0),
                dropped: tooLarge,
                droppedCode: tooLarge.length ? 'E_STREAM_ITEM_TOO_LARGE' : undefined,
                leftoverPartsDeleted
            };
        }, { staleMs: 10000, waitMs: 8000 });
        if (verdict == null) {
            verdict = { persisted: false, reason: 'lock_unavailable' };
        } else if (verdict && verdict.ok === false && verdict.aborted) {
            verdict = { persisted: false, reason: verdict.reason || 'lock_unavailable' };
        }
    } catch (e) {
        verdict = {
            persisted: false,
            reason: 'persist_failed',
            code: (e && e.code) || null,
            message: e && e.message
        };
    }
    if (verdict && verdict.persisted === false) {
        _emit('stream:persist:failed', {
            stream: streamName, reason: verdict.reason, code: verdict.code || null, timestamp: Date.now()
        });
    }
    return verdict;
}

// ==================== LOAD ====================

async function load(streamName) {
    const gated = await _gate('stream_load', streamName);
    if (gated?.error) return gated;
    const scope = _currentScope();
    const qKey = _queueKey(streamName, scope);
    try {
        // Resolve the tenant-scoped key (own scoped row wins across restarts;
        // a free top-level key keeps the legacy path; a foreign top-level row
        // refuses unless this tenant has an explicit claim or own scoped row).
        const resolved = await _resolveStreamKey(streamName, scope, { allowClaim: false });
        if (!resolved.ok) {
            if (resolved.reason === 'not_a_queue') return { loaded: false, reason: 'not_a_queue' };
            return Object.assign({ loaded: false, reason: resolved.reason || 'scope_denied' }, _scopeRefusal());
        }
        if (_foreignQueueExists(streamName, scope) && !_queues.has(qKey) && !resolved.scoped) {
            return Object.assign({ loaded: false, reason: 'scope_denied' }, _scopeRefusal());
        }
        const doc = resolved.doc;
        if (!doc || doc.kind === 'absent') return { loaded: false, reason: 'absent' };
        if (doc.kind === 'foreign') return { loaded: false, reason: 'not_a_queue' };

        // (round 50) A big queue is a manifest plus shards. A missing shard
        // means the queue is NOT whole: load what exists and say so.
        let queue;
        let extra = {};
        let manifestScope = null;
        if (doc.kind === 'single') {
            queue = doc.items;
        } else if (doc.kind === 'parts') {
            if (doc.scope !== undefined && doc.scope !== null) {
                manifestScope = _normScope(doc.scope);
                if (!manifestScope) {
                    return Object.assign({ loaded: false, reason: 'invalid_scope' }, _scopeRefusal());
                }
                if (!_sameScope(manifestScope, scope)) {
                    return Object.assign({ loaded: false, reason: 'scope_denied' }, _scopeRefusal());
                }
            }
            queue = doc.items;
            const missing = doc.missing || [];
            extra = {
                complete: missing.length === 0,
                parts: doc.parts,
                missingParts: missing
            };
            if (Array.isArray(doc.dropped) && doc.dropped.length) extra.dropped = doc.dropped;
        } else {
            return { loaded: false, reason: 'not_a_queue' };
        }
        const diskState = _classifyRows(queue, scope.brain);
        if (!diskState.ok) {
            return Object.assign({ loaded: false, reason: diskState.reason }, _scopeRefusal());
        }
        if (diskState.scope && !_sameScope(diskState.scope, scope)) {
            return Object.assign({ loaded: false, reason: 'scope_denied' }, _scopeRefusal());
        }
        if (manifestScope && diskState.scope && !_sameScope(manifestScope, diskState.scope)) {
            return Object.assign({ loaded: false, reason: 'scope_conflict' }, _scopeRefusal());
        }
        for (const item of queue) {
            if (item && typeof item === 'object' && (item.scope === undefined || item.scope === null)) {
                _stampScope(item, scope);
            }
        }
        _queues.set(qKey, queue);

        // Rebuild work index
        for (const item of queue) {
            if (item && item.id) _work.set(item.id, item);
        }
        const answer = Object.assign({ loaded: true, items: queue.length }, extra);
        const legacyCount = diskState.legacy || resolved.legacy || 0;
        if (legacyCount > 0) answer.legacyRows = legacyCount;
        return answer;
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
        // (round 50) brain.getBrainStorage() LISTED NOTHING here - measured:
        // list('stream/*.md') answered [] with stream/c1.md on disk, so init()
        // restored zero streams and every `vant stream` restart looked empty.
        // Enumerate through the FileStorage door deleteStream already uses.
        const store = _streamStore();
        files = store.list(`${STREAM_CATEGORY}/*.md`) || [];
        if (!files.length) files = store.list(`${STREAM_CATEGORY}/*`) || [];
    } catch (e) {
        return { loaded: 0, reason: e.code || e.message };
    }
    let loaded = 0;
    const initScope = _currentScope();
    const currentTag = _tenantTag(initScope.tenant);
    const seen = new Set();
    for (const rel of files) {
        let fileKey = String(rel).replace(/^.*\//, '').replace(/\.md$/, '');
        if (!fileKey) continue;
        // (round 50) Shards are storage rows, NOT streams: `c2.part-…` must
        // never be enumerated as a queue of its own.
        if (fileKey.includes(STREAM_PART_SUFFIX)) continue;
        // Tenant-scoped files are flat keys in this category. Only the current
        // tenant's files are candidates; other tenants' rows stay private.
        let streamName = fileKey;
        const scoped = STREAM_SCOPED_KEY_RE.exec(fileKey);
        if (scoped) {
            if (scoped[1] !== currentTag) continue;
            streamName = scoped[2];
        }
        if (!streamName || seen.has(streamName)) continue;
        seen.add(streamName);
        const r = await load(streamName);
        if (r && r.loaded) loaded++;
    }
    return { loaded };
}

// ==================== CREATE ====================

async function create(streamName, options = {}) {
    const gated = await _gate('stream_create', streamName, { approvalId: options && options.approvalId });
    if (gated?.error) return gated;
    const scope = _currentScope();
    const qKey = _queueKey(streamName, scope);
    if (_queues.has(qKey)) {
        return { error: 'Stream exists: ' + streamName, code: 'CONFLICT' };
    }
    const hadForeignQueue = _foreignQueueExists(streamName, scope);
    let resolved = null;
    try {
        // Explicit create is the opt-in for a same-name stream after another
        // tenant owns the legacy top-level key: claim the tenant-scoped key.
        resolved = await _resolveStreamKey(streamName, scope, { allowClaim: true });
        if (!resolved.ok) return _scopeRefusal();
    } catch (e) { /* unreadable disk stays a write-time refusal */ }
    if (resolved && (resolved.scoped || resolved.foreignTop)) {
        _claimScopedKey(streamName, scope);
    } else if (hadForeignQueue && (!resolved || resolved.doc.kind === 'absent')) {
        _claimScopedKey(streamName, scope);
    }
    _queues.set(qKey, []);
    emit('created', { stream: streamName, options });
    return { stream: streamName, created: true };
}

// ==================== DELETE ====================

async function deleteStream(streamName) {
    const gated = await _gate('stream_delete', streamName);
    if (gated?.error) return gated;
    const scope = _currentScope();
    const qKey = _queueKey(streamName, scope);
    const q = _queues.get(qKey);
    if (!q) {
        if (_foreignQueueExists(streamName, scope)) return _scopeRefusal();
        return { error: 'Stream not found: ' + streamName, code: 'NOT_FOUND' };
    }
    // (round-26) `_work` is keyed by WORK id, so deleting by stream name was a
    // no-op that leaked every item of the stream forever. Clear the memory
    // queues only after the persisted row's scope is verified (below).
    const removeMemory = () => {
        _queues.delete(qKey);
        for (const [id, item] of Array.from(_work)) {
            if (!item || !item.stream) continue;
            if (item.stream === streamName && _rowMatchesScope(item, scope)) _work.delete(id);
        }
    };
    let removedInfo = null;
    let storageFailure = null;
    let scopeDenied = false;
    const claimKey = _claimKey(streamName, scope);
    try {
        // (round-26) The old body called brain.write(..., null), which throws a raw
        // ERR_INVALID_ARG_TYPE AFTER the in-memory delete - so `vant stream delete`
        // exited 1 on its own success path and the persisted row survived. Delete
        // the real row through the brain store instead, under the same cross-
        // process stream lock the writer takes so a concurrent foreign write cannot
        // slip a row in between the scope check and the unlink.
        const lock = require('./lock');
        const lockResult = await lock.withLock(lock.pathFor('stream', streamName), async () => {
            const pre = await _diskScopeVerdict(streamName, scope, { allowClaim: _tenantClaims.has(claimKey) });
            if (!pre.ok) return { scopeDenied: true, reason: pre.reason };
            const storageKey = pre.key || streamName;
            const store = _streamStore();
            const prev = pre.previous;
            const manifest = prev && prev.kind === 'parts' && prev.gen ? { gen: prev.gen, parts: prev.parts } : null;
            let persistedRemoved = false;
            let partsRemoved = 0;
            let partsExpected = 0;
            for (const rel of [`${STREAM_CATEGORY}/${storageKey}.md`, `${STREAM_CATEGORY}/${storageKey}.json`]) {
                if (store.has(rel)) { store.delete(rel); persistedRemoved = true; }
            }
            if (manifest) {
                partsExpected = Math.max(0, parseInt(manifest.parts, 10) || 0);
                for (let i = 0; i < partsExpected; i++) {
                    const rel = _partRel(storageKey, manifest.gen, i);
                    if (store.has(rel)) { store.delete(rel); partsRemoved++; }
                }
            }
            return { persistedRemoved, partsRemoved, partsExpected };
        }, { staleMs: 10000, waitMs: 8000 });
        if (!lockResult) storageFailure = { reason: 'lock_unavailable' };
        else if (lockResult.ok === false && lockResult.aborted) storageFailure = { reason: lockResult.reason || 'lock_unavailable' };
        else if (lockResult.scopeDenied) scopeDenied = true;
        else removedInfo = lockResult;
    } catch (e) {
        storageFailure = e;
    }
    if (scopeDenied) return _scopeRefusal();
    _tenantClaims.delete(claimKey);
    removeMemory();
    if (storageFailure || !removedInfo) {
        return {
            error: 'stream removed from memory but its persisted row could not be deleted: ' +
                ((storageFailure && (storageFailure.code || storageFailure.reason || storageFailure.message)) || 'unknown'),
            code: 'STORAGE_ERROR',
            stream: streamName,
            deleted: false,
            partsRemoved: 0,
            partsExpected: 0
        };
    }
    emit('deleted', { stream: streamName });
    return {
        stream: streamName,
        deleted: true,
        persistedRemoved: removedInfo.persistedRemoved,
        partsRemoved: removedInfo.partsRemoved,
        partsExpected: removedInfo.partsExpected,
        // A partial delete is visible, never assumed complete.
        partsRemovedComplete: removedInfo.partsRemoved === removedInfo.partsExpected
    };
}

function _remove(workId) {
    // (round-26) `_queues` is keyed by STREAM name; this looked it up with a
    // WORK id, so the item was never spliced. Go through the item's stream.
    const item = _work.get(workId);
    const streamName = item && item.stream ? item.stream : null;
    if (streamName) {
        const scope = _rowScope(item) || _currentScope();
        const q = _queues.get(_queueKey(streamName, scope));
        if (q) {
            const i = q.findIndex(w => w && w.id === workId);
            if (i >= 0) q.splice(i, 1);
        }
    }
    _work.delete(workId);
}

// ==================== PEEK ====================

function peek(streamName) {
    const refused = _readGuard('peek', streamName, true);
    if (refused) return refused;
    const scope = _currentScope();
    const queue = _queues.get(_queueKey(streamName, scope));
    if (!queue) return _foreignQueueExists(streamName, scope) ? _scopeRefusal() : null;
    return queue.find(w => w.status === 'pending' && _rowMatchesScope(w, scope)) || null;
}

// ==================== STATS ====================

function stats() {
    const refused = _readGuard('stats', undefined, false);
    if (refused) return refused;
    const scope = _currentScope();
    const streams = {};
    for (const [key, queue] of _queues) {
        const parts = _queueKeyParts(key);
        if (!parts || !_sameScope(parts.scope, scope)) continue;
        const rows = queue.filter(w => _rowMatchesScope(w, scope));
        streams[parts.streamName] = {
            total: rows.length,
            pending: rows.filter(w => w.status === 'pending').length,
            working: rows.filter(w => w.status === 'working').length,
            completed: rows.filter(w => w.status === 'completed').length,
            failed: rows.filter(w => w.status === 'failed').length
        };
    }
    let leases = 0;
    for (const l of _leases.values()) if (_leaseMatchesScope(l, scope)) leases++;
    return {
        streams,
        leases,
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
    const names = list(null);
    if (!Array.isArray(names)) return names;
    const entries = [];
    for (const name of names) {
        const info2 = info(name);
        if (info2 && info2.error) return info2;
        const rows = status ? list(name, { status }) : [];
        if (status && !Array.isArray(rows)) return rows;
        entries.push(Object.assign({ stream: name, brain: current }, info2, status ? { matching: rows.length } : {}));
    }
    return entries;
}

/**
 * Get stream info from all brains in stack
 * @param {string} streamId - Stream ID
 * @param {Object} options - Options
 * @returns {Object} Stream info if found
 */
function getStackStreamInfo(streamId, _options = {}) {
    const refused = _readGuard('info', streamId, true);
    if (refused) return refused;
    // (round-26) `info()` ALWAYS returns an object (zeros for an unknown
    // stream), so the old `if (streamInfo)` was true on the first iteration
    // and every lookup answered the active process's zeros labelled with the
    // first brain in the stack. An unknown stream is null; a known one is its
    // real info. `_queues` is process memory, so there is no stack to walk.
    const scope = _currentScope();
    if (!_queues.has(_queueKey(streamId, scope))) {
        return _foreignQueueExists(streamId, scope) ? _scopeRefusal() : null;
    }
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
    if (!s || typeof s.streams !== 'object') return s;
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
        note: 'stream queues live in process memory per tenant and brain scope'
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
    getStackStats,

    // Test seam: inject/restore the stream rate limiter
    _setStreamLimiter,
    _seedQueueForTest
};
