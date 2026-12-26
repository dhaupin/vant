/**
 * Brain lock — authorization lease (v0.8.6; renamed from lib/lock.js, pass 102)
 *
 * This is NOT a state-write mutex. It is the long-lived, token-verified,
 * agent-scoped lease that answers "who may write to this brain?" (TTL default
 * 1h, emits `brain-lock:*` events). The short cross-process
 * write serializer is the separate `lib/lock.js` (a mutex) — use THAT one to
 * serialize a snapshot write; use this one only for agent write ownership.
 *
 * SEPARATION OF CONCERN (pass 106, PRD §8.3):
 *   - This module = authorization LEASE ("who may write"), token + agent +
 *     TTL. It is NOT a write serializer and must not be used to serialize a
 *     snapshot write.
 *   - ROOT: `models/private/.locks/.lock-<brain>.json` — ONE directory ABOVE
 *     the per-brain dirs (the mutex root is `models/private/<brain>/.locks/`).
 *     The lease is a cross-brain registry (one file per brain), so it lives at
 *     the shared parent, and it is REPLACED atomically (temp+rename), not taken
 *     with O_EXCL. Root + mechanism differ from the mutex ON PURPOSE — do NOT
 *     fold this into lib/lock.js pathFor().
 *
 * Usage:
 *   const brainLock = require('./brain-lock');
 *   const token = await brainLock.acquireBrainLock('agent-1');
 *   if (token) { ... do work ... await brainLock.releaseBrainLock('agent-1', token); }
 *
 * Multibrain:
 *   const token = await brainLock.acquireBrainLock('agent-1', 60000, { brain: 'nova' });
 *   // Uses .lock-nova.json instead of .lock-brain.json
 *
 * SECURITY:
 * - Uses atomic file operations to prevent races
 * - Token-based ownership validation before release
  *   - Timeout prevents stuck locks
 *   - A lease whose OWNER IS GONE is reclaimable at once (see _ownerAlive):
 *     the body records `pid` + `hostname`, and on THIS host a dead pid is
 *     proof the holder cannot write, so the TTL is not waited out (vant#640)
 * - Token cached in memory for secure release
 * - Per-brain lock files prevent cross-brain contention
 *
 * STATES (2026-12-04, see LEASE_STATES below): every surface answers WHICH fact
 * it found. `brainLockStatus()` returns null only for an ABSENT lease; an
 * unreadable, corrupt, invalid or symlinked lease is a named state, because
 * "cannot read the lease" must never be reported as "no lease" - callers
 * (security.validateLock, health, `vant lock status`) read the difference as
 * permission to write. `acquireBrainLock` keeps its token-or-null contract and
 * `acquireBrainLockResult` answers the reason; `releaseBrainLock` and
 * `forceReleaseBrainLockResult` name a delete that did not happen instead of
 * reporting success.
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
const Encrypt = require('./encrypt');
const vaf = require('./vaf');
const audit = require('./audit');
const primitives = require('./primitives');

const LOCK_DIR = '.locks';
// (round 34) The lease file carries the ownership token in PLAINTEXT — the same
// secret round 32 stopped returning from brainLockStatus(). On a shared machine
// a 0644 lease handed any local user the string that authorises a release, and
// the directory gave them a listing of every live lease. 0600/0700 on every
// path we write; a filesystem that cannot express modes must never turn a lease
// into a refusal, so every tighten is best effort.
const LEASE_FILE_MODE = 0o600;
const LOCK_DIR_MODE = 0o700;
const DEFAULT_TIMEOUT_MS = 3600000; // 1 hour
// NOTE (pass 105): the lease is acquired HOT by internal writers (sandbox
// write, shell exec, tmp put/delete) as well as by `vant lock`. A per-agent
// per-minute cap here would throttle those legitimately-frequent internal
// acquires — and rate limiting is QoS's concern anyway (lib/qos.js). The old
// RATE_LIMIT_WINDOW / MAX_ACQUIRES_PER_MINUTE constants and their
// `_checkRateLimit` were dead (never called) and referenced an undefined
// `errors`; removed so the docstring stops promising a limit that never fired.

// v0.8.6 fs->storage migration: lock files are coordination artifacts owned by
// this subsystem and must operate even during races, so writes go through
// storage's atomicWrite (temp+rename) via FileStorage.writeRaw and reads via
// readRaw. Paths are anchored to models/ and validated with vaf so a hostile
// brain name cannot traverse out. raw variants are deliberate: locks must
// keep working when capability gates are locked down (release-before-deny).
const lockStore = new (require('./storage').FileStorage)({
    basePath: path.join((() => { try { return require('./brain').getBrainPath(); } catch (e) { return 'models/private'; } })(), '..')
});



// MULTIBRAIN: Brain-scoped state
const _brainLocks = new Map();

/**
 * Resolve brain from options or current context.
 *
 * The context name must be the ENV-AWARE one (`VANT_BRAIN` > state.json >
 * default). `brain.currentBrain()` is the module-load pointer, so a process
 * pinned to a scratch/named brain named its lock after the DEFAULT brain —
 * two processes on different brains then contended for one lock file.
 *
 * @param {string|null} brain - Explicit brain name
 * @returns {string|null} - Resolved brain name
 */
function _resolveBrain(brain) {
    if (brain) return brain;
    try {
        const ss = require('./state-store');
        if (ss && typeof ss.currentBrain === 'function') return ss.currentBrain();
    } catch (e) { /* fall through to the load-time pointer */ }
    try {
        const brainMod = require('./brain');
        return brainMod.currentBrain ? brainMod.currentBrain() : null;
    } catch (e) {
        return null;
    }
}

/**
 * Get brain-scoped lock state
 * @param {string|null} brain - Brain name or null for default
 * @returns {object} - Brain lock state
 */
function getBrainLock(brain) {
    const resolvedBrain = _resolveBrain(brain);
    const brainKey = resolvedBrain || 'default';

    if (!_brainLocks.has(brainKey)) {
        _brainLocks.set(brainKey, {
            brain: resolvedBrain,
            lockFile: `.lock-${brainKey}.json`,
            tokenCache: new Map()
        });
    }
    return _brainLocks.get(brainKey);
}

/**
 * Get lock file path for brain
 * @param {string|null} brain - Brain name
 * @returns {string} - Lock file path
 */
function _getBrainLockFile(brain) {
    const brainLock = getBrainLock(brain);
    // Caller-controlled brain name is interpolated into the filename. Validate
    // the NAME itself (same pattern as context.js) - post-hoc path checks are
    // insufficient here because normalize() can absorb the traversal, e.g.
    // '.lock-../../x' collapses to '.locks/x' (odd .. counts escape).
    if (!/^[a-zA-Z0-9_-]+$/.test(brainLock.brain === null ? 'default' : brainLock.brain)) {
        throw new (require('./error').VantError)('Invalid brain name for lock file', { code: 'VAF_PATH_BLOCKED', retryable: false });
    }
    return path.join(LOCK_DIR, brainLock.lockFile);
}

/**
 * Clear token from cache (brain-scoped)
 */
function _clearToken(agentId, brain) {
    const brainLock = getBrainLock(brain);
    brainLock.tokenCache.delete(agentId);
}

/**
 * Store token in cache (brain-scoped)
 */
function _storeToken(agentId, token, brain) {
    const brainLock = getBrainLock(brain);
    brainLock.tokenCache.set(agentId, token);
}

/**
 * Get cached token (brain-scoped)
 */
function _getToken(agentId, brain) {
    const brainLock = getBrainLock(brain);
    return brainLock.tokenCache.get(agentId) || null;
}

function _checkWrite() {
    // (round 62) The event below used to fire on the STATIC sandbox.canWrite()
    // verdict, which is false on every stock install - so every lease acquire
    // announced a missing write permission. A sudo task or durable grant could
    // not clear it either. Ask lib/gate.js (the enforcement verdict) and emit
    // ONLY on a real denial, naming the reason.
    let verdict;
    try {
        verdict = require('./gate').checkCapability('canWrite', { scope: 'brain-lock' });
    } catch (e) {
        verdict = {
            allowed: false,
            code: 'GATE_SANDBOX_UNAVAILABLE',
            error: String((e && e.message) || e).slice(0, 300)
        };
    }
    if (!verdict.allowed) {
        // Log warning but don't throw - the lease is coordination, and a
        // release-before-deny path must keep working in read-only mode.
        _emit('brain-lock:writePermissionMissing', {
            timestamp: Date.now(),
            code: verdict.code || 'CAPABILITY_NOT_ALLOWED',
            reason: verdict.error || null
        });
    }
}

/**
 * Ensure lock directory exists
 */
function ensureBrainLockDir() {
    _checkWrite();
    // Directory creation is infrastructure, not data I/O. First writeRaw via
    // storage also auto-creates directories; this just makes it explicit.
    const dir = path.join(lockStore.basePath, LOCK_DIR);
    try {
        fs.mkdirSync(dir, { recursive: true, mode: LOCK_DIR_MODE });
    } catch (e) {
        if (!e || e.code !== 'EEXIST') throw e;
    }
    // (round 34) An older tree may already have a group/world-readable lease
    // dir. Tighten it on every acquire (best effort): a directory we cannot
    // chmod must not stop a lease from being taken.
    try { fs.chmodSync(dir, LOCK_DIR_MODE); } catch (e) { /* mode-less fs */ }
}

/**
 * (round 34) The lease file holds the ownership token in plaintext. Tighten it
 * to owner-only after every write we make (create and refresh). Explicit chmod
 * because openSync's mode is masked by umask, and writeRaw's temp+rename takes
 * whatever the temp got. Never throws: a chmod failure is not a lease failure.
 *
 * @param {string} absLockPath - absolute path of the lease file we just wrote
 * @returns {boolean} - whether the mode is now owner-only
 */
function _tightenLeaseMode(absLockPath) {
    try {
        fs.chmodSync(absLockPath, LEASE_FILE_MODE);
        return true;
    } catch (e) {
        return false;
    }
}

/**
 * Get agent ID (default: hostname-pid)
 */
function getAgentId() {
    return process.env.VANT_AGENT_ID || `agent-${process.pid}`;
}

/**
 * Generate unique lock token
 */
function generateToken() {
    return Encrypt.generateToken();
}

// ==================== LEASE STATES (2026-12-04) ====================
//
// ONE FACT, ONE ANSWER. This module used to answer `null` for every lease it
// could not describe - absent, unreadable, corrupt, and a planted symlink all
// looked identical - and `acquireBrainLock` answered `null` for "a peer holds
// it" and "I could not read/write" alike. A caller could not tell a free brain
// from an unreadable one, so `security.validateLock` answered
// `{valid:false, reason:'no_lock'}` (which reads as "nobody holds it, go
// ahead") and `health` printed "no active lease (the brain is free to write)"
// for a lease that merely failed to parse.
//
// Every surface here now names the state it is in:
//
//   absent      no lease file exists (the ONLY state `brainLockStatus()`
//               reports as `null`, so existing null-checks keep their meaning)
//   valid       parsed, timestamp usable, within its TTL
//   stale       parsed, TTL elapsed
//   invalid     parsed but unusable (timestamp not a number, in the future
//               beyond MAX_FUTURE_SKEW_MS, or a TTL outside the bound) - and
//               therefore not proof anyone is alive
//   corrupt     present but unparseable
//   unreadable  present but the read failed (EACCES, EISDIR, I/O)
//   refused     the lease path is a symlink (a planted link is not an absence)
//
// "cannot read the lease" is NEVER reported as "no lease": only `absent` is
// absence.

const LEASE_STATES = Object.freeze({
    ABSENT: 'absent',
    VALID: 'valid',
    STALE: 'stale',
    INVALID: 'invalid',
    CORRUPT: 'corrupt',
    UNREADABLE: 'unreadable',
    REFUSED: 'refused'
});

// A lease body is data from disk (and, on a synced brain, from another host),
// so its TTL and timestamp are untrusted input. Unbounded TTL = an immortal
// lease nobody can reclaim; a timestamp far in the future = the same, via
// clock skew. Both are refused as `invalid` (which is not proof of life).
const MAX_TTL_MS = 30 * 24 * 60 * 60 * 1000; // 30 days
const MAX_FUTURE_SKEW_MS = 5 * 60 * 1000;     // 5 minutes

/**
 * (vant#640) Is the lease's OWNER still alive? Three answers, because a
 * verifier must never guess:
 *
 *   true   the pid is this process, or `process.kill(pid, 0)` answered
 *          (EPERM included: the process exists, we may not signal it)
 *   false  the pid answered ESRCH - the holder is gone
 *   null   the body cannot be judged from here: no usable pid, or a
 *          `hostname` that is not this machine (a peer host's pid means
 *          nothing locally). `null` keeps the pre-existing TTL bound.
 *
 * A lease with no `hostname` is `null` too: leases written before this field
 * was recorded stay exactly as bounded as they were.
 * @param {object} lockData parsed lease body
 * @returns {boolean|null}
 */
function _ownerAlive(lockData) {
    if (!lockData || typeof lockData !== 'object') return null;
    const pid = lockData.pid;
    if (!Number.isInteger(pid) || pid <= 0) return null;
    const host = typeof lockData.hostname === 'string' && lockData.hostname ? lockData.hostname : null;
    if (!host) return null;
    try {
        if (host !== require('os').hostname()) return null;
    } catch (e) {
        return null;
    }
    if (pid === process.pid) return true;
    try {
        process.kill(pid, 0);
        return true;
    } catch (e) {
        return e && e.code === 'EPERM';
    }
}

/**
 * Grade a parsed lease body. Total: never throws on hostile input.
 * @param {object} lockData
 * @returns {{valid: boolean, state: string, reason: string|null, age: number|null, timeout: number}}
 */
function _leaseVerdict(lockData) {
    if (!lockData || typeof lockData !== 'object') {
        return { valid: false, state: LEASE_STATES.CORRUPT, reason: 'lease-not-an-object', age: null, timeout: DEFAULT_TIMEOUT_MS };
    }
    const ts = typeof lockData.timestamp === 'number' ? lockData.timestamp : Number(lockData.timestamp);
    if (!Number.isFinite(ts) || ts <= 0) {
        // NaN age used to fall through `age < timeout` as "expired" with no
        // trace: the holder was silently evicted on a parse accident.
        return { valid: false, state: LEASE_STATES.INVALID, reason: 'invalid-timestamp', age: null, timeout: DEFAULT_TIMEOUT_MS };
    }
    const age = Date.now() - ts;
    if (age < -MAX_FUTURE_SKEW_MS) {
        return { valid: false, state: LEASE_STATES.INVALID, reason: 'future-timestamp', age, timeout: DEFAULT_TIMEOUT_MS };
    }
    let ttl = typeof lockData.timeout === 'number' ? lockData.timeout : Number(lockData.timeout);
    if (!Number.isFinite(ttl) || ttl <= 0) ttl = DEFAULT_TIMEOUT_MS; // legacy fallback, unchanged
    else if (ttl > MAX_TTL_MS) {
        return { valid: false, state: LEASE_STATES.INVALID, reason: 'ttl-out-of-range', age, timeout: ttl };
    }
    const valid = age < ttl;
    // (vant#640) A dead owner is a PROVEN fact, not an inference from age: the
    // holder cannot write, so waiting out the rest of the TTL keeps the brain
    // blocked for nothing. Only a local, recorded pid is judged.
    if (valid && _ownerAlive(lockData) === false) {
        return { valid: false, state: LEASE_STATES.STALE, reason: 'owner-gone', age, timeout: ttl };
    }
    return { valid, state: valid ? LEASE_STATES.VALID : LEASE_STATES.STALE, reason: valid ? null : 'expired', age, timeout: ttl };
}

/**
 * Check if lock is valid (not expired)
 * @param {object} lockData
 * @returns {boolean}
 */
function isLockValid(lockData) {
    return _leaseVerdict(lockData).valid;
}

/**
 * Read the lease file as an EXPLICIT outcome instead of throwing or returning
 * a bare null. Uses lstat first: `lockStore.has()` answers false for a symlink
 * (its containment guard refuses), which made a planted link read as "no
 * lease exists".
 * @param {string} lockPath - store-relative path
 * @returns {{state: string, reason?: string, data?: object, token?: string|null}}
 */
function _readLease(lockPath) {
    const absPath = path.join(lockStore.basePath, lockPath);
    const probe = _guardStat(absPath);
    if (probe.link) return { state: LEASE_STATES.REFUSED, reason: 'lease-path-is-a-symlink' };
    if (probe.st === undefined) return { state: LEASE_STATES.ABSENT };
    if (!probe.st) return { state: LEASE_STATES.UNREADABLE, reason: 'lstat:unknown' };
    const st = probe.st;
    if (st.isDirectory()) return { state: LEASE_STATES.UNREADABLE, reason: 'lease-path-is-a-directory' };

    let raw = null;
    try {
        raw = primitives.readFileSync(absPath, 'utf8');
    } catch (e) {
        return { state: LEASE_STATES.UNREADABLE, reason: 'read:' + ((e && (e.code || e.message)) || 'unknown') };
    }
    if (!raw || !raw.trim()) return { state: LEASE_STATES.CORRUPT, reason: 'empty-lease' };

    const parts = raw.split('\n---\n');
    let data = null;
    try {
        data = JSON.parse(parts[0]);
    } catch (e) {
        return { state: LEASE_STATES.CORRUPT, reason: 'unparseable-lease' };
    }
    if (!data || typeof data !== 'object') return { state: LEASE_STATES.CORRUPT, reason: 'lease-not-an-object' };
    return { state: 'parsed', data, token: parts[1] ? parts[1].trim() : null };
}

/**
 * Lock Configuration
 */
const BRAIN_LOCK_CONFIG = {
    MAX_ATTEMPTS: 5,           // More attempts (was 3)
    BASE_BACKOFF_MS: 50,        // Exponential backoff base
    MAX_BACKOFF_MS: 1000,      // Cap at 1s
    LOCK_CHECK_INTERVAL: 100    // Check interval when stale
};

/**
 * Sleep helper with optional backoff
 */
function sleep(ms) {
    return new Promise(resolve => setTimeout(resolve, ms));
}

/**
 * Calculate exponential backoff
 */
function getBackoff(attempt) {
    const backoff = BRAIN_LOCK_CONFIG.BASE_BACKOFF_MS * Math.pow(2, attempt);
    return Math.min(backoff, BRAIN_LOCK_CONFIG.MAX_BACKOFF_MS);
}

/** Constant-time token equality for release ownership checks. */
function _sameToken(a, b) {
    if (typeof a !== 'string' || typeof b !== 'string' || !a || !b) return false;
    try {
        const ab = Buffer.from(a, 'utf8');
        const bb = Buffer.from(b, 'utf8');
        return ab.length === bb.length && require('crypto').timingSafeEqual(ab, bb);
    } catch (e) {
        return false;
    }
}

// Refresh, release and fresh takeover all read-then-write the lease path. The
// lease file itself is replaced by rename/O_EXCL, so those steps need a short
// cross-process critical section of their own: otherwise a stale reader can
// refresh over (or release-delete) a peer's newer lease. The guard is a tiny
// O_EXCL file beside the lease; it is held only for synchronous fs work and
// reclaimed if its owner died or it outlived LEASE_GUARD_STALE_MS.
const LEASE_GUARD_STALE_MS = 5000;
const LEASE_GUARD_WAIT_MS = 2000;

/** Stat/genus probe through the storage symlink guard (no direct fs call site). */
function _guardStat(abs) {
    try {
        const st = lockStore._checkSymlink(abs);
        return { link: false, st };
    } catch (e) {
        const code = (e && e.code) || '';
        if (code === 'SECURITY_SYMLINK_ATTACK' || /symlink/i.test((e && e.message) || '')) {
            return { link: true, st: null };
        }
        return { link: false, st: null };
    }
}

function _unlinkLeaseGuardFile(abs) {
    try { fs.unlinkSync(abs); return true; } catch (e) { return false; }
}

function _reapStaleLeaseGuard(absGuardPath) {
    const probe = _guardStat(absGuardPath);
    if (probe.link) { _unlinkLeaseGuardFile(absGuardPath); return; }
    const st = probe.st;
    if (!st || !st.isFile()) return;
    let stale = false;
    const age = Date.now() - Number(st.mtimeMs || 0);
    if (Number.isFinite(age) && age > LEASE_GUARD_STALE_MS) stale = true;
    if (!stale) {
        try {
            const info = JSON.parse(primitives.readFileSync(absGuardPath, 'utf8'));
            if (info && info.hostname === require('os').hostname() && Number.isInteger(info.pid) && info.pid > 0 && info.pid !== process.pid) {
                try { process.kill(info.pid, 0); } catch (e) {
                    if (e && e.code === 'ESRCH') stale = true;
                }
            }
        } catch (e) { /* corrupt guard waits for the age bound */ }
    }
    if (!stale) return;
    const now = _guardStat(absGuardPath);
    if (now.st && now.st.dev === st.dev && now.st.ino === st.ino) _unlinkLeaseGuardFile(absGuardPath);
}

async function _acquireLeaseGuard(lockPath) {
    const abs = path.join(lockStore.basePath, lockPath + '.guard');
    const deadline = Date.now() + LEASE_GUARD_WAIT_MS;
    for (;;) {
        let fd = null;
        try {
            fd = fs.openSync(abs, 'wx', LEASE_FILE_MODE);
            fs.writeSync(fd, JSON.stringify({ pid: process.pid, hostname: require('os').hostname(), at: Date.now() }));
            const st = lockStore._checkSymlink(abs);
            if (!st || typeof st.isFile !== 'function' || !st.isFile()) return null;
            _tightenLeaseMode(abs);
            return { abs, dev: st.dev, ino: st.ino };
        } catch (e) {
            if (!e || e.code !== 'EEXIST') return null;
        } finally {
            if (fd !== null) { try { fs.closeSync(fd); } catch (e) { /* closed with process */ } }
        }
        _reapStaleLeaseGuard(abs);
        if (Date.now() >= deadline) return null;
        await sleep(5 + Math.floor(Math.random() * 10));
    }
}

function _releaseLeaseGuard(handle) {
    if (!handle || !handle.abs) return;
    const probe = _guardStat(handle.abs);
    if (probe.st && probe.st.dev === handle.dev && probe.st.ino === handle.ino) {
        _unlinkLeaseGuardFile(handle.abs);
    }
}

async function _withLeaseGuard(lockPath, fn) {
    const handle = await _acquireLeaseGuard(lockPath);
    if (!handle) return { acquired: false, value: undefined };
    try {
        return { acquired: true, value: fn() };
    } finally {
        _releaseLeaseGuard(handle);
    }
}

/** Refresh a lease we re-read as ours while holding the mutation guard. */
function _refreshOwnedLease(lockPath, read, currentAgent, ttl, attempt, resolvedBrain, generatedToken) {
    const existing = read.data;
    const existingToken = read.token;
    existing.timestamp = Date.now();
    existing.timeout = ttl;
    existing.attempt = attempt;
    const keepToken = existingToken || existing.token || generatedToken;
    const newContent = JSON.stringify(existing, null, 2) + '\n---\n' + keepToken;
    lockStore.writeRaw(lockPath, newContent);
    // (round 34) A refresh is also the migration point for a legacy 0644 lease.
    _tightenLeaseMode(path.join(lockStore.basePath, lockPath));
    audit.info(`[brain-lock] Refreshed lock for ${currentAgent}`);
    _emit('brain-lock:refreshed', { agentId: currentAgent, timestamp: Date.now(), brain: resolvedBrain });
    _storeToken(currentAgent, keepToken, resolvedBrain);
    _leaseStats.refreshed++; // (pass 117) lease observability
    return { token: keepToken, state: 'refreshed', agentId: currentAgent, brain: resolvedBrain };
}

/**
 * Acquire the brain lock for agent (atomic, race-condition safe)
 * Uses exponential backoff for better contention handling
 * @param {string} agentId - Optional agent identifier
 * @param {number} timeout - Optional timeout in ms
 * @param {object} options - Optional options
 * @param {string} options.brain - Brain name for multibrain isolation
 * @returns {Promise<string|null>} - Token if acquired, null if failed
 */
async function acquireBrainLock(agentId = null, timeout = DEFAULT_TIMEOUT_MS, options = {}) {
    const result = await acquireBrainLockResult(agentId, timeout, options);
    return result.token || null;
}

/**
 * The same acquire, answering WHY instead of a bare null.
 * @param {string} agentId
 * @param {number} timeout
 * @param {object} options - { brain, recordOwner }
 *   `recordOwner: false` writes the lease WITHOUT a pid/hostname. The CLI takes
 *   this path: `vant lock acquire` writes a lease for a shell and then exits,
 *   so its own pid is already gone when the next command asks - recording it
 *   would make every CLI-held lease look like a crash and hand it away. The
 *   lease is then TTL-bound, which is what a command-held mutex means.
 * @returns {Promise<{token: string|null, state: string, reason?: string, agentId?: string, brain?: string}>}
 *   state: 'acquired' | 'refreshed' | 'held' | 'unreadable' | 'refused' |
 *          'unavailable' (fs failure on every attempt)
 */
async function acquireBrainLockResult(agentId = null, timeout = DEFAULT_TIMEOUT_MS, options = {}) {
    const brain = options.brain || null;
    const resolvedBrain = _resolveBrain(brain);

    ensureBrainLockDir();

    const currentAgent = agentId || getAgentId();
    vaf.check(currentAgent, { type: 'string', name: 'agentId', maxLength: 100 });
    const lockPath = _getBrainLockFile(resolvedBrain);
    const token = generateToken();
    // A non-finite timeout used to be written straight into the lease body
    // (`timeout: 'abc'`), where it silently became the 1h default on read, and
    // a huge one (`1e15`) became an immortal lease. Normalise at the WRITE too.
    const ttl = (typeof timeout === 'number' && Number.isFinite(timeout) && timeout > 0 && timeout <= MAX_TTL_MS)
        ? timeout
        : DEFAULT_TIMEOUT_MS;
    let lastFailure = { state: LEASE_STATES.UNREADABLE, reason: 'no-attempt' };

    // Try with exponential backoff for better contention handling
    for (let attempt = 0; attempt < BRAIN_LOCK_CONFIG.MAX_ATTEMPTS; attempt++) {
        let existing = null;

        // Read the existing lease as an EXPLICIT outcome. Unreadability is not
        // staleness: the old code caught every read failure as "Corrupted - try
        // to take over", and the pinned sweep then unlinked a lease it had
        // failed to read (a chmod-000 lease belonging to a live holder was
        // destroyed). `refused` (a planted symlink) still falls through to the
        // takeover path, which removes ONLY the link.
        const read = _readLease(lockPath);
        if (read.state === LEASE_STATES.UNREADABLE) {
            audit.info(`[brain-lock] Lease unreadable (${read.reason}) - refusing to take over`);
            _leaseStats.denied++;
            return { token: null, state: LEASE_STATES.UNREADABLE, reason: read.reason, agentId: currentAgent, brain: resolvedBrain };
        }
        if (read.state === 'parsed') {
            existing = read.data;
        } else if (read.state !== LEASE_STATES.ABSENT && read.state !== LEASE_STATES.REFUSED) {
            // corrupt: parseable path, unparseable lease - the historical
            // takeover contract, now audible.
            audit.info(`[brain-lock] Lease corrupt (${read.reason || read.state}) - taking over`);
            _emit('brain-lock:corrupt', { reason: read.reason || read.state, brain: resolvedBrain, timestamp: Date.now() });
        }

        // (pass 108 FIX) Check if we already own it — by AGENT IDENTITY, not
        // by token. The old branch compared the file token against a token
        // freshly generated THIS call, so it was dead code: a same-agent
        // re-acquire (nested sandbox.write, `vant lock acquire` twice) was
        // misclassified as contention and FAILED after ~1.5s of backoff while
        // the agent was ALREADY HOLDING the lease. Refresh in place and keep
        // the FILE token stable so outstanding references stay valid.
        if (existing && existing.agentId === currentAgent) {
            // Re-read under the mutation guard: the lease we saw above can be
            // released or taken over before the refresh lands. Only a fresh
            // read that still names us may be refreshed.
            let guarded;
            try {
                guarded = await _withLeaseGuard(lockPath, () => {
                    const fresh = _readLease(lockPath);
                    if (fresh.state === LEASE_STATES.UNREADABLE) return { kind: 'unreadable', read: fresh };
                    if (fresh.state === 'parsed' && fresh.data && fresh.data.agentId === currentAgent) {
                        return { kind: 'done', result: _refreshOwnedLease(lockPath, fresh, currentAgent, ttl, attempt, resolvedBrain, token) };
                    }
                    if (fresh.state === 'parsed' && isLockValid(fresh.data)) {
                        return { kind: 'held', holder: fresh.data.agentId };
                    }
                    return { kind: 'retry', state: fresh.state === 'parsed' ? 'held' : fresh.state, reason: 'lease-changed' };
                });
            } catch (e) {
                audit.info(`[brain-lock] Refresh failed for ${currentAgent}: ${(e && (e.code || e.message)) || 'unknown'}`);
                _leaseStats.denied++;
                return { token: null, state: LEASE_STATES.UNREADABLE, reason: 'write:' + ((e && (e.code || e.message)) || 'unknown'), agentId: currentAgent, brain: resolvedBrain };
            }
            if (!guarded.acquired) {
                lastFailure = { state: 'held', reason: 'lease-guard-busy' };
                await sleep(getBackoff(attempt));
                continue;
            }
            const gv = guarded.value;
            if (gv.kind === 'done') return gv.result;
            if (gv.kind === 'unreadable') {
                audit.info(`[brain-lock] Lease unreadable (${gv.read.reason}) - refusing to take over`);
                _leaseStats.denied++;
                return { token: null, state: LEASE_STATES.UNREADABLE, reason: gv.read.reason, agentId: currentAgent, brain: resolvedBrain };
            }
            if (gv.kind === 'held') {
                lastFailure = { state: 'held', reason: 'lease-held-by-peer', holder: gv.holder };
                audit.info(`[brain-lock] Lock held by ${gv.holder}, attempt ${attempt + 1}/${BRAIN_LOCK_CONFIG.MAX_ATTEMPTS}`);
                await sleep(getBackoff(attempt));
                await sleep(Math.floor(Math.random() * 10));
                continue;
            }
            lastFailure = { state: gv.state || 'held', reason: gv.reason || 'lease-changed' };
            await sleep(getBackoff(attempt));
            continue;
        }

        // Check if another agent has valid lock
        if (existing && isLockValid(existing)) {
            lastFailure = { state: 'held', reason: 'lease-held-by-peer', holder: existing.agentId };
            audit.info(`[brain-lock] Lock held by ${existing.agentId}, attempt ${attempt + 1}/${BRAIN_LOCK_CONFIG.MAX_ATTEMPTS}`);
            // Exponential backoff before retry
            await sleep(getBackoff(attempt));
            // Add small random jitter to reduce collision
            await sleep(Math.floor(Math.random() * 10));
            continue;
        }

        // Lock is stale or missing - acquire it atomically
        let guardHandle = await _acquireLeaseGuard(lockPath);
        if (!guardHandle) {
            lastFailure = { state: 'held', reason: 'lease-guard-busy' };
            await sleep(getBackoff(attempt));
            continue;
        }
        const releaseGuard = () => {
            if (guardHandle) { _releaseLeaseGuard(guardHandle); guardHandle = null; }
        };
        try {
            // Re-read under the guard: a peer (or same-agent refresh) may have
            // changed the lease after the loop-top read.
            const fresh = _readLease(lockPath);
            if (fresh.state === LEASE_STATES.UNREADABLE) {
                audit.info(`[brain-lock] Lease unreadable (${fresh.reason}) - refusing to take over`);
                _leaseStats.denied++;
                return { token: null, state: LEASE_STATES.UNREADABLE, reason: fresh.reason, agentId: currentAgent, brain: resolvedBrain };
            }
            if (fresh.state === 'parsed') {
                if (fresh.data && fresh.data.agentId === currentAgent) {
                    return _refreshOwnedLease(lockPath, fresh, currentAgent, ttl, attempt, resolvedBrain, token);
                }
                if (isLockValid(fresh.data)) {
                    lastFailure = { state: 'held', reason: 'lease-held-by-peer', holder: fresh.data.agentId };
                    audit.info(`[brain-lock] Lock held by ${fresh.data.agentId}, attempt ${attempt + 1}/${BRAIN_LOCK_CONFIG.MAX_ATTEMPTS}`);
                    releaseGuard();
                    await sleep(getBackoff(attempt));
                    await sleep(Math.floor(Math.random() * 10));
                    continue;
                }
            }
        const lockData = {
            // Store token in lock file for persistence across restarts
            token: token,
            agentId: currentAgent,
            timestamp: Date.now(),
            timeout: ttl, // normalised: a lease we write is always readable
            attempt: attempt,  // Track attempts
            pid: options.recordOwner === false ? null : process.pid,
            hostname: options.recordOwner === false ? null : require('os').hostname()
        };

        const content = JSON.stringify(lockData, null, 2) + '\n---\n' + token;
        const absLockPath = path.join(lockStore.basePath, lockPath);

        // (pass 108 FIX) Take over with an atomic CREATE-OR-FAIL (O_EXCL), not
        // a blind atomic REPLACE. writeRaw is temp+rename: it clobbers whatever
        // is on disk NOW with no freshness re-check, so two agents that both
        // read the same stale lock could BOTH replace it and BOTH pass the
        // read-back verify (last writer wins the file) — two live holders of
        // an "exclusive" lease (observed 1 in 12 probe races). O_EXCL is the
        // compare-and-swap: exactly one create wins; the loser re-reads and
        // backs off. A symlink planted at the path also refuses O_EXCL
        // (EEXIST) and is swept below, preserving the old symlink guard.
        try {
            // Sweep ONLY what we re-verify right now: a planted symlink, or a
            // file still stale/corrupt. A lock that went FRESH between the
            // loop-top read and here is left alone.
            //
            // (pass 128 FIX) The old unlink-on-sight had a TOCTOU double-win:
            // racer R1 reads stale, gets descheduled (multi-ms under runner
            // load); racer R2 completes a FULL takeover (sweep->create->write)
            // in that window; R1 resumes and unlinks R2's FRESH lock, then its
            // own O_EXCL create succeeds — two live holders of one lease
            // (observed as CI gate-B wins=2 on a loaded runner; 26+ local
            // runs could not hit the window). Fix: pin the file identity at
            // read time (dev+ino), and unlink ONLY if the path still refers
            // to that exact inode at unlink time. The pathological window
            // collapses to two adjacent syscalls (fstat->unlink). A winner's
            // inode can never match R1's pinned one, so a fresh lock is never
            // swept. Symlinks still refuse O_EXCL (EEXIST) and are handled
            // below, preserving the symlink guard.
            try {
                const st = fs.lstatSync(absLockPath);
                if (st.isSymbolicLink()) {
                    // Symlink attack path (gates C/D): unlinkSync on a link path
                    // removes ONLY the link — the target file is untouched. No
                    // inode guard here: the guard below would compare the link's
                    // inode against the TARGET's (openSync follows links) and
                    // refuse to sweep forever, so the replant attacker always
                    // wins. Unconditional link-unlink is the pinned behavior.
                    fs.unlinkSync(absLockPath);
                } else {
                    // Regular file: read + verify staleness through a pinned fd,
                    // then unlink only if the path still holds that inode.
                    let fd = null, pinned = null, sawStale = false, unreadableReason = null;
                    try {
                        // O_NOFOLLOW when available: if an attacker swapped a
                        // symlink in between our lstat and open, refuse to read
                        // (ELOOP) and let the next lstat see the link instead.
                        // Numeric flags — openSync's third arg is the file MODE,
                        // never extra flags, and flags must not be the string
                        // 'rundefined' (invalid, throws, silently disables the
                        // whole pinned-sweep path).
                        const openFlags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0);
                        fd = fs.openSync(absLockPath, openFlags);
                        pinned = fs.fstatSync(fd);
                        let re = null;
                        try { re = primitives.readFileSync(fd, 'utf8'); }
                        catch (readErr) { unreadableReason = (readErr && (readErr.code || readErr.message)) || 'unknown'; throw readErr; }
                        const reData = JSON.parse(re.split('\n---\n')[0]);
                        sawStale = !reData || !isLockValid(reData) || reData.agentId === currentAgent;
                    } catch (e2) {
                        // A read that FAILED is not evidence of staleness. The old
                        // catch counted EACCES/EISDIR as "corrupt" and the sweep
                        // below unlinked a lease it had just failed to read, so a
                        // live holder's chmod-000 lease was destroyed.
                        if (unreadableReason) {
                            sawStale = false;
                            lastFailure = { state: LEASE_STATES.UNREADABLE, reason: 're-read:' + unreadableReason };
                        } else if (e2 && e2.code === 'ENOENT') {
                            sawStale = false;
                            lastFailure = { state: LEASE_STATES.ABSENT };
                        } else if (e2 && e2.code === 'ELOOP') {
                            // path became a symlink — back off, next lstat sees the link
                            sawStale = false;
                            lastFailure = { state: LEASE_STATES.REFUSED, reason: 'lease-path-became-a-symlink' };
                        } else {
                            // corrupt BODY: the historical takeover contract
                            sawStale = true;
                            lastFailure = { state: LEASE_STATES.CORRUPT, reason: 'unparseable-lease' };
                        }
                    } finally {
                        if (fd !== null) { try { fs.closeSync(fd); } catch (e2b) { /* a failed close is unrecoverable and harmless here: the fd dies with the process and the lock verdict is already decided */ } }
                    }
                    if (!sawStale) {
                        releaseGuard();
                        await sleep(getBackoff(attempt)); continue; // fresh peer lock (or symlink re-planted) — back off
                    }
                    if (pinned) {
                        // Inode-pinned conditional unlink (pass 128 fix): never
                        // remove a path that now holds someone else's FRESH lock.
                        // The old read-then-unlink let a descheduled racer delete
                        // a competitor's fresh create — two live holders (CI
                        // gate-B wins=2 under runner load).
                        try {
                            const now = fs.lstatSync(absLockPath);
                            if (!(now.dev === pinned.dev && now.ino === pinned.ino)) {
                                releaseGuard();
                                await sleep(getBackoff(attempt)); continue; // a racer won mid-flight — back off
                            }
                        } catch (e2c) { /* vanished between close and lstat — O_EXCL below arbitrates */ }
                    }
                    fs.unlinkSync(absLockPath); // verified-stale file whose inode never changed under us
                }
            } catch (e3) { /* vanished — O_EXCL below is the arbiter */ }

            const fd = fs.openSync(absLockPath, 'wx', LEASE_FILE_MODE); // create-or-fail: the CAS
            try { fs.writeSync(fd, content); } finally { fs.closeSync(fd); }
            // (round 34) openSync's mode is umask-masked; make it exact.
            _tightenLeaseMode(absLockPath);

            // Verify we got it (read back and check token)
            const verify = lockStore.readRaw(lockPath);
            const vParts = verify.split('\n---\n');
            const vData = JSON.parse(vParts[0]);

            if (vData.agentId === currentAgent && (vParts[1] || '').trim() === token) {
                audit.info(`[brain-lock] Acquired by ${currentAgent}`);

                // EVENT: lock acquired
                _emit('brain-lock:acquired', { agentId: currentAgent, timestamp: Date.now(), brain: resolvedBrain });

                // Cache token for secure release
                _storeToken(currentAgent, token, resolvedBrain);
                _leaseStats.granted++; // (pass 117) lease observability
                return { token, state: 'acquired', agentId: currentAgent, brain: resolvedBrain };
            }
            // Contents changed under us — retry with backoff
            releaseGuard();
            await sleep(getBackoff(attempt));
        } catch (e) {
            // EEXIST: another agent's create won the takeover race — the CAS
            // worked; re-read and back off. Anything else: fs trouble, which is
            // a named outcome rather than a bare null.
            lastFailure = {
                state: e && e.code === 'EEXIST' ? 'held' : LEASE_STATES.UNREADABLE,
                reason: e && e.code === 'EEXIST' ? 'lease-created-by-peer' : 'write:' + ((e && (e.code || e.message)) || 'unknown')
            };
            releaseGuard();
            await sleep(getBackoff(attempt));
        }
        } finally { releaseGuard(); }
    }

    audit.info(`[brain-lock] Could not acquire after ${BRAIN_LOCK_CONFIG.MAX_ATTEMPTS} attempts (${lastFailure.reason || lastFailure.state || 'unknown'})`);
    _leaseStats.denied++; // (pass 117) lease observability
    return { token: null, state: lastFailure.state, reason: lastFailure.reason, holder: lastFailure.holder, agentId: currentAgent, brain: resolvedBrain };
}

/**
 * Release the brain lock (only if we own it with valid token)
 * @param {string} agentId - Optional agent identifier
 * @param {string} token - Token from acquireBrainLock()
 * @param {object} options - Optional options
 * @param {string} options.brain - Brain name for multibrain isolation
 * @returns {Promise<{success: boolean, message: string}>}
 */
async function releaseBrainLock(agentId = null, token = null, options = {}) {
    const brain = options.brain || null;
    const resolvedBrain = _resolveBrain(brain);

    const currentAgent = agentId || getAgentId();
    vaf.check(currentAgent, { type: 'string', name: 'agentId', maxLength: 100 });
    const lockPath = _getBrainLockFile(resolvedBrain);

    const read = _readLease(lockPath);
    if (read.state === LEASE_STATES.ABSENT) {
        audit.info(`[brain-lock] No lock to release`);
        _clearToken(currentAgent, resolvedBrain);
        _leaseStats.releaseDenied++; // (pass 117)
        return { success: false, state: LEASE_STATES.ABSENT, message: 'No lock to release' };
    }
    if (read.state !== 'parsed') {
        // Unreadable/corrupt/refused is NOT "no lock": the caller must not be
        // told its lease is gone when nobody could read it.
        audit.info(`[brain-lock] Cannot release - lease ${read.state} (${read.reason})`);
        _leaseStats.releaseDenied++; // (pass 117)
        return {
            success: false,
            state: read.state,
            message: `Cannot release: lease is ${read.state}${read.reason ? ' (' + read.reason + ')' : ''}`
        };
    }

    let guarded;
    try {
        guarded = await _withLeaseGuard(lockPath, () => {
            // Re-read under the mutation guard: the lease we saw above may be
            // gone, or a peer may hold a newer lease; never delete by stale path.
            const fresh = _readLease(lockPath);
            if (fresh.state === LEASE_STATES.ABSENT) {
                return { outcome: { success: false, state: LEASE_STATES.ABSENT, message: 'No lock to release' } };
            }
            if (fresh.state !== 'parsed') {
                return { outcome: { success: false, state: fresh.state, message: `Cannot release: lease is ${fresh.state}${fresh.reason ? ' (' + fresh.reason + ')' : ''}` } };
            }
            const existing = fresh.data;
            const fileToken = fresh.token;
            if (!existing || existing.agentId !== currentAgent) {
                return { outcome: { success: false, state: 'wrong-agent', message: `Lock owned by ${existing && existing.agentId}` } };
            }
            // The file token is the ownership proof. A cached token that no
            // longer matches the lease must not authorise a release either.
            const cachedToken = _getToken(currentAgent, resolvedBrain);
            const effectiveToken = token || cachedToken;
            if (!fileToken || !_sameToken(effectiveToken, fileToken)) {
                return { outcome: { success: false, state: 'token-mismatch', message: 'Invalid token - release denied' } };
            }
            let removed = false;
            try {
                removed = lockStore.delete(lockPath);
            } catch (e) {
                // A refused unlink (read-only brain, capability denial, EPERM) is
                // NOT a release. The old code deleted the token cache here and
                // returned the raw message, so the caller lost the fact that it
                // still owns a lease on disk.
                return { code: (e && typeof e.code === 'string' && e.code) || 'E_BRAIN_LOCK_RELEASE', error: (e && (e.code || e.message)) || 'unknown', outcome: { success: false, state: 'delete-failed', message: 'Lease could not be removed: ' + ((e && (e.code || e.message)) || 'unknown') } };
            }
            if (removed !== true) {
                // `has()` said present, `delete()` says gone: another process got
                // there first. The lease IS gone, but this call did not release it
                // — the old code answered `success: true` here, which also hid a
                // delete that returned false instead of throwing.
                return { outcome: { success: false, state: 'vanished', message: 'Lease already gone' } };
            }
            _clearToken(currentAgent, resolvedBrain);
            audit.info(`[brain-lock] Released by ${currentAgent}`);
            _leaseStats.released++; // (pass 117) lease observability
            // EVENT: lock released
            _emit('brain-lock:released', { agentId: currentAgent, timestamp: Date.now(), brain: resolvedBrain });
            return { outcome: { success: true, state: 'released', message: 'Lock released' } };
        });
    } catch (e) {
        audit.info(`[brain-lock] Error releasing: ${e.message}`);
        return { success: false, state: 'error', message: e.message };
    }
    if (!guarded.acquired) {
        _leaseStats.releaseDenied++; // (pass 117)
        return { success: false, state: 'lease-busy', message: 'Lease is busy; retry' };
    }
    const out = guarded.value.outcome;
    if (out.state === 'released') return out;
    if (out.state === LEASE_STATES.ABSENT) {
        audit.info(`[brain-lock] No lock to release`);
        _clearToken(currentAgent, resolvedBrain);
    } else if (out.state === 'wrong-agent') {
        audit.info(`[brain-lock] Cannot release - ${String(out.message).replace(/^Lock owned by /, 'owned by ')}`);
    } else if (out.state === 'token-mismatch') {
        audit.info(`[brain-lock] Token mismatch - release denied for ${currentAgent}`);
    } else if (out.state === 'delete-failed') {
        audit.info(`[brain-lock] Release failed for ${currentAgent}: ${guarded.value.error}`);
    } else if (out.state === 'vanished') {
        audit.info(`[brain-lock] Lease vanished before release (${currentAgent})`);
    } else {
        audit.info(`[brain-lock] Cannot release - lease ${out.state} (${out.message})`);
    }
    _leaseStats.releaseDenied++; // (pass 117)
    return out;
}

/**
 * Check current brain-lock status.
 *
 * CONTRACT (2026-12-04): `null` means exactly ONE thing - no lease file exists.
 * Every other outcome is a named object (`state`), so an unreadable, corrupt or
 * symlinked lease can never be read as a free brain again.
 *
 * TOKEN REDACTION (round 32): the ownership `token` is what authorises a
 * RELEASE, so it is not public data. status used to return it to every caller,
 * which meant any direct/REST consumer of this module held the same authority
 * as the holder (the MCP door was redacting only its own copy). By default the
 * token is omitted and `tokenRedacted: true` says it was there. The holder can
 * ask for it with `{ includeToken: true, agentId: <holder> }`; a non-holder
 * asking the same question gets NO token (`tokenWithheld: 'not-holder'`) rather
 * than a refusal, so observability callers still see the lease's other fields.
 * Token VERIFICATION (the `security.validateLock` need) is
 * `verifyLeaseToken(agentId, token)`, which never returns the file token.
 *
 * @param {object} options - Optional options
 * @param {string} options.brain - Brain name for multibrain isolation
 * @param {boolean} options.includeToken - Holder-only: include the raw token
 * @param {string} options.agentId - the caller's identity (required for includeToken)
 * @returns {object|null} - { state, present, readable, valid, stale, reason,
 *   agentId, age, timeout, brain, tokenRedacted[, token] }; null only for
 *   `state: 'absent'`
 */
function brainLockStatus(options = {}) {
    const brain = options.brain || null;
    const resolvedBrain = _resolveBrain(brain);
    const lockPath = _getBrainLockFile(resolvedBrain);

    const read = _readLease(lockPath);
    if (read.state === LEASE_STATES.ABSENT) return null;

    if (read.state === 'parsed') {
        const verdict = _leaseVerdict(read.data);
        const status = {
            state: verdict.state,
            present: true,
            readable: true,
            valid: verdict.valid,
            // `stale` stays reserved for a lease we PROVED is reclaimable:
            // expired, or its owner process is gone on this host (vant#640).
            // An unusable body is `invalid`, not stale, and must not invite a
            // takeover verdict from a caller that only reads this flag.
            stale: verdict.state === LEASE_STATES.STALE,
            reason: verdict.reason,
            agentId: read.data.agentId || null,
            age: verdict.age,
            timeout: verdict.timeout,
            // (vant#640) the owner facts, so an operator can see WHY a lease
            // is reclaimable. `null` = not judgeable from here.
            ownerPid: Number.isInteger(read.data.pid) ? read.data.pid : null,
            ownerAlive: _ownerAlive(read.data),
            brain: resolvedBrain
        };
        const fileToken = read.token || null;
        if (!fileToken) {
            status.tokenRedacted = false;
            return status;
        }
        const holder = status.agentId;
        const caller = typeof options.agentId === 'string' ? options.agentId : null;
        if (options.includeToken === true && caller && holder && caller === holder) {
            status.token = fileToken;
            status.tokenRedacted = false;
        } else {
            status.tokenRedacted = true;
            if (options.includeToken === true) {
                status.tokenWithheld = caller ? 'not-holder' : 'agent-id-required';
            }
        }
        return status;
    }

    // present, but not readable: unreadable / refused (symlink) / corrupt.
    return {
        state: read.state,
        present: true,
        readable: false,
        valid: false,
        stale: false,
        reason: read.reason || null,
        agentId: null,
        token: null,
        tokenRedacted: false,
        age: null,
        timeout: null,
        brain: resolvedBrain
    };
}

/**
 * (round 32) Verify a presented token against the lease on disk WITHOUT
 * returning the file token. This is the holder-side primitive that replaces
 * reading `brainLockStatus().token` (security.validateLock), so the raw
 * ownership proof never has to travel through a status surface.
 *
 * Total: never throws on hostile input; answers `{valid, reason}`.
 *
 * @param {string} agentId - the caller's identity
 * @param {string} token - the token it presents
 * @param {object} options - { brain }
 * @returns {{valid: boolean, reason: string}}
 */
function verifyLeaseToken(agentId, token, options = {}) {
    let lockPath;
    try {
        lockPath = _getBrainLockFile(_resolveBrain(options.brain || null));
    } catch (e) {
        return { valid: false, reason: 'unresolvable-brain' };
    }
    const read = _readLease(lockPath);
    if (read.state !== 'parsed') {
        return { valid: false, reason: read.state === LEASE_STATES.ABSENT ? 'no_lock' : 'lease-' + read.state };
    }
    const fileToken = read.token || null;
    if (!fileToken) return { valid: false, reason: 'lease-has-no-token' };
    if (!agentId || read.data.agentId !== agentId) return { valid: false, reason: 'wrong_agent' };
    if (typeof token !== 'string' || !token) return { valid: false, reason: 'token-missing' };
    // Constant-time compare of equal-length buffers; a length mismatch is
    // already a non-match and timingSafeEqual refuses unequal lengths.
    let match = false;
    try {
        const a = Buffer.from(fileToken, 'utf8');
        const b = Buffer.from(token, 'utf8');
        match = a.length === b.length && require('crypto').timingSafeEqual(a, b);
    } catch (e) {
        match = false;
    }
    return match ? { valid: true, reason: 'ok' } : { valid: false, reason: 'invalid_token' };
}

/**
 * Force release the brain lock (admin)
 * @param {object} options - Optional options
 * @param {string} options.brain - Brain name for multibrain isolation
 * @returns {boolean} true if a lock file was deleted, false otherwise
 *   (pass 108 FIX: was undefined, so MCP `vant_lock force` reported
 *   `forceReleased: undefined` instead of a truthful fact)
 */
function forceReleaseBrainLock(options = {}) {
    return forceReleaseBrainLockResult(options).removed;
}

/**
 * The same force release, answering WHAT happened.
 *
 * The old boolean was computed from `has()`, not from the delete: a lease that
 * `has()` could not see (a planted symlink, whose containment guard refuses) and
 * a delete that FAILED both read as "false, nothing there", and a delete that
 * THREW (EISDIR/EPERM on a hostile lease path) escaped this admin path entirely
 * and crashed `vant lock force`.
 *
 * @param {object} options - Optional options
 * @param {string} options.brain - Brain name for multibrain isolation
 * @returns {{removed: boolean, state: string, reason: string|null}} state:
 *   'forced' | 'absent' | 'refused' | 'failed' | <lease state>
 */
function forceReleaseBrainLockResult(options = {}) {
    const brain = options.brain || null;
    const resolvedBrain = _resolveBrain(brain);
    const lockPath = _getBrainLockFile(resolvedBrain);

    const read = _readLease(lockPath);
    if (read.state === LEASE_STATES.ABSENT) {
        return { removed: false, state: LEASE_STATES.ABSENT, reason: null };
    }

    let removed = false;
    try {
        removed = lockStore.delete(lockPath);
    } catch (e) {
        const reason = (e && (e.code || e.message)) || 'unknown';
        audit.info(`[brain-lock] Force release refused: ${reason}`);
        return { removed: false, state: 'refused', reason };
    }

    if (!removed) {
        audit.info(`[brain-lock] Force release found nothing to remove (${read.state})`);
        return { removed: false, state: 'failed', reason: read.reason || read.state };
    }

    audit.info(`[brain-lock] Force released`);
    _emit('brain-lock:force-released', { brain: resolvedBrain, timestamp: Date.now() });
    _leaseStats.forced++; // (pass 117) lease observability
    return { removed: true, state: 'forced', reason: null };
}

// (pass 117, post-PRD target #2) Lease observability. Deltas are the
// intended read pattern (no reset API — a resettable counter can lie about
// the past). Surfaced through health.getStackHealthStatus() and MCP
// vant_lock stats, next to the mutex counters from lib/lock.stats().
const _leaseStats = {
    granted: 0,       // fresh grants (CAS win + verify)
    refreshed: 0,     // same-agent re-acquire (refresh in place)
    denied: 0,        // acquire gave up after MAX_ATTEMPTS
    released: 0,      // successful releases
    releaseDenied: 0, // no lock / token mismatch / agent mismatch
    forced: 0         // force releases that removed a lock
};
function leaseStats() {
    return { ..._leaseStats };
}

// ==================== MULTIBRAIN STACK SUPPORT ====================

/**
 * Check locks across all brains in the stack
 * @param {Object} options - Options
 * @returns {Object} Combined lock status
 */
function getStackLockStatus(options = {}) {
    const brain = require('./brain');
    const stack = brain.getStack();
    const results = { source: 'stack', brains: stack, byBrain: {} };

    for (const brainName of stack) {
        try {
            // Pass the brain EXPLICITLY (no pushBrain global mutation): the
            // lease status is per-brain and reading it must not move the
            // process-active brain out from under concurrent work.
            results.byBrain[brainName] = brainLockStatus({ ...options, brain: brainName });
        } catch (e) {
            results.byBrain[brainName] = { error: e.message };
        }
    }

    return results;
}

/**
 * List the locks currently HELD across every brain in the stack.
 * (pass 105: previously spread brain-name STRINGS into junk rows,
 * `{...'abc'}` -> `{0:'a',...}`; now emits real status rows.)
 * @param {Object} options - Options
 * @returns {Array<object>} rows: { brain, agentId, token, age, valid }
 */
function listStackLocks(options = {}) {
    const brain = require('./brain');
    const stack = brain.getStack();
    const results = [];

    for (const brainName of stack) {
        try {
            const s = brainLockStatus({ ...options, brain: brainName });
            if (s && s.valid) results.push(s);
        } catch (e) {
            // Skip brains whose name/lock cannot be resolved.
        }
    }

    return results;
}

/**
 * Boot/health layer status — matches sibling layers' shape
 * (`{ name, type, enabled, ... }`). Reports the LEASE (who may write), not the
 * cross-process mutex in lib/lock.js.
 * @returns {object}
 */
function getLayerStatus() {
    return {
        name: 'Brain lock',
        type: 'authorization_lease',
        enabled: true,
        trackedBrains: _brainLocks.size,
        defaultTtlMs: DEFAULT_TIMEOUT_MS
    };
}

/**
 * The CLI's ownership-token record for a brain. It lands BESIDE the lease it
 * describes — the cross-brain lease root, one directory above the per-brain
 * dirs — and the FORMULA lives here because that root is this module's.
 * bin/lock.js used to build it inline, which made the token path the last
 * lock-shaped literal outside the canonical modules (audit-locks law 1).
 *
 * @param {string} brainName - the active brain's name (validated; interpolated
 *   into a filename, so traversal must be impossible)
 */
function tokenPathFor(brainName) {
    const key = String(brainName || 'default');
    if (!/^[a-zA-Z0-9_-]+$/.test(key)) {
        // (round 58) typed, not a raw Error: every refusal on this backbone
        // surface carries a code (tests/backbone-wiring pins the sweep).
        const errors = require('./error');
        throw new errors.VantError('Invalid brain name for lock token: ' + key,
            { code: errors.CODES.LOCK_TOKEN_INPUT_INVALID, retryable: false });
    }
    let base;
    try { base = path.join(require('./brain').getBrainPath(), '..'); }
    catch (e) { base = path.join('models', 'private'); }
    return path.join(base, LOCK_DIR, '.lock-token-' + key);
}

module.exports = {
    acquireBrainLock,
    acquireBrainLockResult, // (2026-12-04) the same acquire, with a named state
    releaseBrainLock,
    brainLockStatus,
    verifyLeaseToken,            // (round 32) holder-side token check, no token returned
    forceReleaseBrainLock,
    forceReleaseBrainLockResult, // (2026-12-04) removed + state + reason
    LEASE_STATES,                // (2026-12-04) the named lease states
    MAX_TTL_MS,                  // (2026-12-04) lease TTL ceiling
    MAX_FUTURE_SKEW_MS,          // (2026-12-04) tolerated clock skew
    tokenPathFor,                // (round 50) the CLI token record's ONE formula
    getAgentId,
    DEFAULT_TIMEOUT_MS,
    BRAIN_LOCK_CONFIG,  // Export config for diagnostics/adjustment
    // MULTIBRAIN exports
    getBrainLock,

    getLayerStatus,
    leaseStats, // (pass 117) lease observability counters

    // Multibrain Stack
    getStackLockStatus,
    listStackLocks
};
