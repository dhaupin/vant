const errors = require('./error');
/**
 * Memory - Unified Memory System for Vant OS
 *
 * Single interface for all memory types:
 * - Semantic: Vector embeddings, semantic search
 * - Document: Markdown files, human-readable (.md)
 * - State: Key-value cache with TTL
 * - Geometric: Barcode addressing via quasicrystal
 *
 * Uses brain (OS) for persistence - all security pipeline included.
 *
 * Usage:
 *   const { Memory } = require('./memory');
 *   const memory = new Memory();
 *
 *   // Semantic
 *   await memory.remember('pattern', { type: 'success', context: {...} });
 *   const results = await memory.find('pattern');
 *
 *   // Document (learn)
 *   await memory.learn('lessons/js', 'JavaScript is awesome', { ttl: 86400 });
 *
 *   // State
 *   await memory.state('session-id', 'abc123', { ttl: 3600 });
 *   const value = await memory.recall('session-id');
 *
 *   // Geometric
 *   const barcode = await memory.address('data to store');
 *   const data = await memory.locate(barcode);
 */

const embed = require('./embed');
const brain = require('./brain');
const geometry = require('./geometry');

// ==================== THE CLOCK GUARD ON TTL (vant#637) ====================
// Every TTL answer here (`_isExpired`) is a freshness decision. The guard
// samples the wall clock against monotonic time and refuses while they
// disagree, so a moved clock cannot quietly empty the cache or keep a dead row
// alive. One guard for the module, re-created when the clock SOURCE changes so
// a test that installs `clock.fake()` starts from a fresh baseline.
let _ttlClockGuard = null;
let _ttlClockGuardSource = null;
let _ttlClockRefusals = 0;

// (T1202-VANT-AXC35) Monotonic TTL windows. A row written by this process (or
// this clock source) carries an in-process monotonic deadline beside its wall
// `expiresAt`: the wall stamp is what survives a restart and what another
// process reads, while the monotonic deadline protects a live row from a wall
// step. The epoch changes with the process AND with the injectable clock
// source, so a deadline stamped under another origin falls back to wall time.
let _ttlMonoSource = null;
let _ttlMonoEpoch = null;
function _currentTtlMonoEpoch() {
    const clock = require('./clock');
    const src = clock.source();
    if (_ttlMonoEpoch === null || src !== _ttlMonoSource) {
        _ttlMonoSource = src;
        _ttlMonoEpoch = require('crypto').randomBytes(8).toString('hex');
    }
    return _ttlMonoEpoch;
}

function _ttlClockTrust(decision) {
    const clock = require('./clock');
    const clockGuard = require('./clock-guard');
    const src = clock.source();
    if (!_ttlClockGuard || src !== _ttlClockGuardSource) {
        _ttlClockGuard = clockGuard.createGuard();
        _ttlClockGuardSource = src;
    }
    try {
        _ttlClockGuard.assertTrusted(decision);
        return { trusted: true };
    } catch (e) {
        return { trusted: false, code: e.code, message: e.message, details: e.details || {} };
    }
}

function _ttlClockRefusal(decision, verdict) {
    _ttlClockRefusals++;
    return new errors.VantError(
        verdict.message || ('memory: refusing ' + decision + ' - the wall clock moved'),
        { code: verdict.code || 'E_CLOCK_UNTRUSTED', retryable: false, details: verdict.details }
    );
}

/** Test seam: drop the guard so the next decision takes a fresh baseline. */
function _resetMemoryClockGuard() {
    _ttlClockGuard = null;
    _ttlClockGuardSource = null;
}

/** How many TTL decisions were refused because the clock was untrusted. */
function clockRefusals() {
    return _ttlClockRefusals;
}

// Lazy-load OS components
let _event = null;
let _audit = null;
let _sandbox = null;

function _getEvent() {
    if (!_event) try { _event = require('./event'); } catch (e) {}
    return _event;
}

function _getAudit() {
    if (!_audit) try { _audit = require('./audit'); } catch (e) {}
    return _audit;
}

// (T1253-VANT-A37G3) Hot-path audit batching: one ledger rewrite per window
// instead of one per state/remember row. Rows stay ordered and hash-chained;
// the exit hook flushes before a short-lived process leaves.
const MEMORY_AUDIT_FLUSH_MS = 5000;
const MEMORY_AUDIT_FLUSH_MAX = 128;
const memoryAuditQueue = [];
let memoryAuditTimer = null;
let memoryAuditHooks = false;

function flushMemoryAudit() {
    if (memoryAuditTimer) {
        clearTimeout(memoryAuditTimer);
        memoryAuditTimer = null;
    }
    if (!memoryAuditQueue.length) return 0;
    const rows = memoryAuditQueue.splice(0, memoryAuditQueue.length);
    try {
        const audit = _getAudit();
        if (audit && typeof audit.batch === 'function') {
            audit.batch(rows);
        } else if (audit && audit.log) {
            for (const row of rows) audit.log(row.action, row.data);
        }
    } catch (e) { /* telemetry: a failed audit batch must not fail the memory op */ }
    return rows.length;
}

function installMemoryAuditFlush() {
    if (memoryAuditHooks) return;
    memoryAuditHooks = true;
    try {
        process.on('beforeExit', flushMemoryAudit);
        process.on('exit', flushMemoryAudit);
    } catch (e) { /* telemetry: process hooks unavailable */ }
}

function _getSandbox() {
    if (!_sandbox) try { _sandbox = require('./sandbox'); } catch (e) {}
    return _sandbox;
}

// (vant#581 follow-through) A memory row keeps the provenance of what wrote it.
// `remember()` stores a SANITIZED COPY, so the in-process marker on the caller's
// object does not reach the store; the record rides the row instead and is
// re-attached on every read. Untrusted content may therefore inform a later
// session without ever authorising one.
function _getTaint() {
    try { return require('./taint'); } catch (e) { return null; }
}

function _attachTaint(entry) {
    if (!entry || !entry.taint) return;
    const taint = _getTaint();
    if (!taint || !entry.value || typeof entry.value !== 'object') return;
    try { taint.markInPlace(entry.value, entry.taint); }
    catch (e) { /* a frozen value keeps the row record, readable as entry.taint */ }
}

// ==================== QUARANTINE (vant#582) ====================
// `taint` answers "may this value authorise?" at the VALUE. A persisted row
// needs the same verdict at REST, or a poisoned memory is only discovered by
// the agent that acts on it. Every write whose value carries untrusted
// provenance lands `quarantined: true` beside the record. Quarantined content
// stays readable - it may inform a later session - and cannot authorise,
// because the record re-attaches on every read (taint.assertAuthority refuses).
//
// `vant memory distrust <pattern>` widens the same flag by SOURCE: the rule
// list is a durable state row, a matching row is re-marked and persisted, and
// a read consults the rules so a rule added after the write still bites.
const DISTRUST_KEY = 'taint-distrust-rules';

/** Glob with one metacharacter: `*`. Everything else is literal. */
function _patternMatches(pattern, source) {
    if (typeof pattern !== 'string' || !pattern) return false;
    if (typeof source !== 'string' || !source) return false;
    const escaped = pattern.split('*').map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
    return new RegExp('^' + escaped.join('.*') + '$', 'i').test(source);
}

/** A row is quarantined unless its provenance is absent or operator-verified. */
function _isQuarantined(provenance, rules) {
    if (!provenance || typeof provenance !== 'object') return false;
    if (provenance.trust !== 'verified') return true;
    return (rules || []).some((rule) => _patternMatches(rule && rule.pattern, provenance.source));
}

// Security check helpers delegate to the shared gate (lib/gate.js):
// safe-by-default semantics in one place - allow under the untouched default
// sandbox stub (with warning), enforce once explicitly configured.
// RLS checks remain local.
const gate = require('./gate');
// (vant#627) One monotonic revision per memory row plus a compare-and-swap:
// a writer that names the revision it read is either applied or REFUSED with
// both versions. See lib/memory-rev.js and docs/brain/memory-conflicts.md.
const memoryRev = require('./memory-rev');

// (pass 90) Dropped the fire-and-forget rls.checkWrite({}, ...) calls: an
// async promise fired with an EMPTY context and never awaited — the denial
// (default policy denies anonymous writes) could only surface as an
// orphaned unhandledRejection AFTER the write already happened. Memory's
// real enforcement layers are gate.requireCapability (above, safe-by-
// default) and per-workspace namespacing (pass 85). Explicit-subject RLS
// for state/recall can ride opts.userCtx -> _resolveWorkspace in a later
// pass; anonymous internal actuator ops stay gate-gated, not RLS-gated.
function _checkWrite(_resource) {
    gate.requireCapability('canWrite', { scope: 'memory', operation: 'write' });
}

function _checkRead(_resource) {
    gate.requireCapability('canRead', { scope: 'memory', operation: 'read' });
}

// (fit-check #2 finding 2) KEYS ARE OPAQUE. A memory key is stored as ONE file
// name (lib/storage/keymap maps it, so `shift/status` lands in a single file) -
// a key must never be smuggled into a slash PATH and split into segments, which
// is exactly how `state('shift/status')` wrote successfully and then read back
// "not found" (the reader looked in a `state/shift/` directory that was never
// created). A `..` segment is refused rather than rewritten: keys have no
// directory semantics, and silently collapsing `a/../b` into `b` is the silent
// loss this guard exists to stop.
const OPAQUE_KEY_MAX = 512;
function _assertOpaqueKey(key, operation) {
    if (typeof key !== 'string' || key.length === 0) {
        throw new errors.VantError(
            'memory.' + operation + ': key must be a non-empty string (got ' + (Array.isArray(key) ? 'array' : typeof key) + ') - '
            + 'keys are stored as one file name, so there is no name for this value',
            { code: errors.CODES.MEMORY_INPUT_INVALID, retryable: false }
        );
    }
    if (key.length > OPAQUE_KEY_MAX) {
        throw new errors.VantError(
            'memory.' + operation + ': key is ' + key.length + ' chars, over the ' + OPAQUE_KEY_MAX + '-char cap - '
            + 'shorten the key (long keys are hashed for storage, not truncated silently)',
            { code: errors.CODES.MEMORY_INPUT_INVALID, retryable: false }
        );
    }
    const segs = key.split(/[\\/]/);
    if (segs.includes('..') || segs.includes('.')) {
        throw new errors.VantError(
            'memory.' + operation + ': key ' + JSON.stringify(key) + ' contains a "' + (segs.includes('..') ? '..' : '.') + '" path segment. '
            + 'Keys are opaque: they are stored as one file name, so ".." has no meaning here and is refused as a path-traversal '
            + 'signal instead of being rewritten. Use a different key (for example "a/b" or "dots..literal").',
            { code: errors.CODES.VAF_PATH_BLOCKED, retryable: false }
        );
    }
    return key;
}

// Constants
const MEMORY_CATEGORY = 'memory';
const STATE_CATEGORY = 'state';
const DEFAULT_TTL = 7 * 24 * 60 * 60 * 1000; // 7 days
// (T1196-VANT-FFF6H) Opt-in checked-write policy. With
// VANT_MEMORY_REQUIRE_EXPECT_REV=1|true, learn(), state() and forget() refuse
// an unchecked write (no expectRev) before touching the document or state row.
// 0|false|unset keep last-wins; any other value fails closed typed.
const EXPECT_REV_ENV = 'VANT_MEMORY_REQUIRE_EXPECT_REV';
const RECOVER_ALL_MAX_BRAINS = 1000;

function _expectRevRequiredFor(operation, key) {
    // Literal read keeps the env inventory truthful and lets tests flip the
    // policy per call without reloading the module.
    const raw = process.env.VANT_MEMORY_REQUIRE_EXPECT_REV;
    if (raw === undefined || raw === null) return false;
    const value = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
    if (value === '1' || value === 'true') return true;
    if (value === '0' || value === 'false') return false;
    const shown = typeof raw === 'string' && raw.length > 40 ? raw.slice(0, 40) + '...' : raw;
    throw new errors.VantError(
        'memory.' + operation + '(' + String(key) + '): ' + EXPECT_REV_ENV
        + ' must be 1, true, 0 or false (got ' + String(JSON.stringify(shown)) + ')',
        { code: errors.CODES.MEMORY_INPUT_INVALID, retryable: false, details: { env: EXPECT_REV_ENV, operation, key } });
}

function _uncheckedWriteRefusal(operation, key) {
    return new errors.VantError(
        'memory.' + operation + '(' + String(key) + '): ' + EXPECT_REV_ENV
        + ' requires expectRev on every write - read the revision first',
        { code: errors.CODES.MEMORY_INPUT_INVALID, retryable: false,
            details: { env: EXPECT_REV_ENV, operation, key } });
}

// ==================== WORKSPACE NAMESPACING (pass 85) ====================
// Per-workspace memory namespacing (#5 in the tenancy arc): state/recall
// keys live in per-workspace namespaces whenever an RLS subject is in
// play.
//
// Composite key shape: ws<wsLen>.<ws>.<key>  (e.g. ws4.acme.proj)
// WHY this shape: state keys become FILENAMES, and lib/storage.js
// sanitizes them to [A-Za-z0-9._-] and truncates at 100 chars. Colons do
// NOT survive (a naive ws:<ws>:<key> collapses to wsacmeproj on disk),
// and bare concatenation is collidable (ws 'ab' + key 'cx' vs ws 'abc' +
// key 'x'). The length prefix + dot separators + letter-start workspace
// names make the namespace parse unambiguously under that exact
// sanitizer, so two valid (workspace, key) pairs can never land on the
// same file. A 100-char composite guard fails closed instead of letting
// storage truncation silently merge long tenant keys.
//
// Subject resolution mirrors islands._resolveRlsContext exactly:
//   explicit opts.workspace / opts.userCtx -> current agent's habitat
//   identity -> anonymous (null = flat, pre-85 keys).
//
// Namespaces are ISOLATING, not additive: a resolved workspace reads ONLY
// its own rows - no flat fallback - and anonymous callers never see
// scoped rows. Flat keys keep working unchanged for every anonymous
// caller (tests, scripts, boot).
//
// Pinned-unscoped callers (workspace: null): habitat's _habitat state,
// nature's _flywheel, context history - process-global state that must
// not fragment per workspace.
const WORKSPACE_KEY_RE = /^[A-Za-z][A-Za-z0-9._-]{0,63}$/;
const STORAGE_KEY_BUDGET = 100;  // lib/storage.js truncates keys at 100

// (T1187-VANT-SQ1MC) ATOMIC CHECKED WRITES. A checked write (one carrying
// `expectRev`) serializes its re-read -> compare -> write under the house
// cross-process mutex (lib/lock.js). The lock is per storage key (hashed to a
// bounded id) and per brain, so unrelated keys do not wait on each other. The
// internal symbol lets resolveConflict()/learn() call state() while already
// holding the same key lock without a self-deadlock.
const CHECKED_LOCK_HELD = Symbol('memoryCheckedLockHeld');
// Internal marker for a nested state() call made while the caller already
// holds the brain-wide memory write lock (distrust persists its durable rule
// list through state() inside that critical section). Not exported, so
// callers cannot opt out of locking.
const MEMORY_LOCK_HELD = Symbol('memoryWriteLockHeld');
const CHECKED_LOCK_KIND = 'memory-cas';
// (T1192-VANT-0Q2WS) Write-ahead intent schema for checked learn() writes.
// One reserved state row per document path records what the locked body was
// about to do, so process death between the revision reservation and the
// document write can be recovered (forward when the document bytes landed,
// rollback otherwise).
const INTENT_SCHEMA = 'vant.memory-cas-intent/1';
const CHECKED_LOCK_OPTS = Object.freeze({
    staleMs: 10000,
    graceMs: 2000,
    // Wait past the stale+grace takeover window: a process killed with SIGKILL
    // cannot run the exit hook, so one fresh checked write must be able to
    // reclaim the dead holder's lock instead of failing early with LOCK_TIMEOUT.
    waitMs: 14000,
    failMode: 'closed'
});
// One brain-scoped write lock serializes memory mutations against each other
// and against clear(): semantic remember (read-merge-write), state(), learn(),
// forget(), and the whole wipe in clear(). Checked writes take this lock first
// and then their per-key CAS lock, so clear() cannot interleave between a
// revision reservation and its document write. Different brains stay
// independent.
const MEMORY_LOCK_KIND = 'memory-write';
const MEMORY_LOCK_OPTS = Object.freeze({
    staleMs: 10000,
    graceMs: 2000,
    waitMs: 14000,
    failMode: 'closed'
});
function _checkedLockId(storeKey) {
    return require('./hash').sha256(String(storeKey)).slice(0, 32);
}

// Workspace names become PART of a filename (state/<storeKey>.json.md),
// so they are held to the storage sanitizer's charset plus a letter start
// (which the length prefix needs to parse unambiguously). Fail closed
// with a clear validation error instead of letting VAF guess.
function _validateWorkspaceName(ws, origin) {
    if (typeof ws !== 'string' || !WORKSPACE_KEY_RE.test(ws)) {
        throw new errors.VantError(
            'Invalid workspace name for memory namespacing (' + origin + '): ' + JSON.stringify(ws) +
            ' (expected [A-Za-z][A-Za-z0-9._-]{0,63})',
            { code: errors.CODES.VAF_INPUT_INVALID, retryable: false }
        );
    }
    return ws;
}

/**
 * Unified Memory System
 */
class Memory {
    constructor(options = {}) {
        // Multi-brain support: specify brain or use current from stack
        this._brainName = options.brain || null;  // null = use current brain

        // (round 33) Why the last per-brain load failed, if it did. _load()
        // deliberately degrades to an empty store (a corrupt row must not
        // break remember()), but a caller walking the STACK has to be able to
        // tell "this brain has no memories" from "this brain could not be
        // read". Null means the load succeeded or has not run yet.
        this._loadError = null;

        // Semantic storage
        this.patterns = new Map();
        this.experiences = [];

        // State cache (key-value with TTL)
        this._cache = new Map();

        // (cross-process freshness) The CHANGE SIGNATURE each cached state/learn
        // record was read at (brain.stampOf: mtime, size, inode of the file).
        // The cache is in-process, so a peer process's write could not
        // invalidate it: measured with two 0.8.6 processes on one brain, both
        // doors answered their own copy for the whole TTL while one value sat
        // on disk. A hit now re-stats through this map and a changed signature
        // is a miss, so the next read goes to disk. A missing or null stamp
        // means "cannot be checked here" and the entry keeps its TTL-only
        // behaviour, which is what it had before this map existed.
        this._cacheStamps = new Map();

        // Config
        this.maxExperiences = 1000;
        this.maxDataSize = 1000000; // 1MB

        // (vant#582) Distrust rules are read once per instance and re-read
        // after a rule is added; null means "not loaded yet".
        this._distrustRules = null;

        // Semantic loading is LAZY (T1243-VANT-BQT0H): state/recall/learn/
        // forget do not need the semantic experiences array, and loading it
        // eagerly made every CLI that touched this module pay for a 100k-row
        // store. `_ready` remains an awaitable promise for callers/tests that
        // want the semantic store loaded; mutators/readers that DO need it
        // await the getter below and therefore still cannot race a late load.
        this._readyPromise = null;
        Object.defineProperty(this, '_ready', {
            configurable: true,
            enumerable: false,
            get: () => this._ensureReady(),
            set: (p) => { this._readyPromise = p; }
        });
    }

    // ==================== PRIVATE ====================

    /** Load the semantic store once, on first semantic use. */
    _ensureReady() {
        if (!this._readyPromise) {
            this._readyPromise = this._load().then(() => this);
        }
        return this._readyPromise;
    }

    /**
     * Get brain name for path calculations
     */
    _getBrainName() {
        if (this._brainName) {
            return this._brainName;
        }
        // (secopps) Honour VANT_BRAIN: brain.currentBrain() is the module-load
        // pointer (state.json only), so a pinned process (VANT_BRAIN=agent-x)
        // addressed geometry in the DEFAULT brain while the rest of the tree
        // resolved the pinned one. state-store is the resolver that honours
        // the env; the pointer stays the fallback.
        try {
            const ss = require('./state-store');
            if (ss && typeof ss.currentBrain === 'function') return ss.currentBrain();
        } catch (e) { /* fall through to the module pointer */ }
        const b = require('./brain');
        return b.currentBrain() || 'default';
    }

    /**
     * Load semantic memories from brain
     */
    async _load() {
        this._loadError = null;
        try {
            // Read exactly what _save() writes: <category>/experiences(.md),
            // a JSON document carried as the file content. The old
            // brain.load(MEMORY_CATEGORY) read a path _save never writes, so
            // every process started empty and its first remember() replaced
            // the persisted history.
            const name = MEMORY_CATEGORY + '/experiences';
            const loaded = this._brainName
                ? await brain.load(name, { brain: this._brainName })
                : await brain.load(name);
            let data = null;
            let parseError = null;
            if (loaded && Array.isArray(loaded.experiences)) data = loaded;
            else if (loaded && typeof loaded.content === 'string') {
                try { data = JSON.parse(loaded.content); } catch (e) { data = null; parseError = e; }
            }
            if (data && Array.isArray(data.experiences)) {
                this.experiences = data.experiences;
                this.patterns = new Map();
                for (const exp of this.experiences) {
                    if (!this.patterns.has(exp.type)) {
                        this.patterns.set(exp.type, []);
                    }
                    this.patterns.get(exp.type).push(exp);
                }
            } else if (parseError) {
                // (T1249-VANT-BY8Y4) A present-but-unparseable store used to
                // degrade to an empty list silently; name it so callers report
                // the corrupt file instead of "no memories".
                this._loadError = {
                    message: 'memory store could not be parsed (' + (parseError.message || String(parseError)) + '); its bytes are preserved and the next write quarantines them under experiences.md.corrupt-*',
                    code: 'MEMORY_STORE_CORRUPT'
                };
            }
        } catch (e) {
            this.experiences = [];
            this.patterns = new Map();
            // Named, not just empty: the degrade stays (a corrupt row must not
            // break remember()), but getStats()/findStack() report it.
            this._loadError = { message: e && e.message ? e.message : String(e), code: (e && e.code) || null };
        }
    }

    /**
     * Read the persisted experience list, bypassing every cache. The path is the
     * one `_load()` and `_save()` both use.
     */
    async _readExperiencesFromDisk() {
        const name = MEMORY_CATEGORY + '/experiences';
        const loaded = this._brainName
            ? await brain.load(name, { brain: this._brainName, fresh: true })
            : await brain.load(name, { fresh: true });
        let data = null;
        if (Array.isArray(loaded)) data = { experiences: loaded };
        else if (loaded && Array.isArray(loaded.experiences)) data = loaded;
        else if (loaded && typeof loaded.content === 'string') {
            try { data = JSON.parse(loaded.content); } catch (e) { data = null; }
        }
        return (data && Array.isArray(data.experiences)) ? data.experiences : [];
    }

    /**
     * (vant#627) UNION two experience lists by row identity.
     *
     * A row is identified by its `id`; a row written before that field existed
     * falls back to type + timestamp + payload. The on-disk list comes first, so
     * a merged list keeps the history and appends what this process added; the
     * size cap still trims the OLDEST rows, exactly as `remember()` does.
     */
    _mergeExperiences(disk, mine) {
        const seen = new Set();
        const out = [];
        const idOf = (exp) => {
            if (!exp || typeof exp !== 'object') return null;
            if (typeof exp.id === 'string' && exp.id) return 'id:' + exp.id;
            let payload = '';
            try { payload = JSON.stringify(exp.data); } catch (e) { payload = String(exp.data); }
            return 'v:' + exp.type + '|' + exp.timestamp + '|' + payload;
        };
        for (const list of [disk, mine]) {
            for (const exp of list) {
                const id = idOf(exp);
                if (id === null || seen.has(id)) continue;
                seen.add(id);
                out.push(exp);
            }
        }
        const cap = Number(this.maxExperiences) || 0;
        return cap > 0 && out.length > cap ? out.slice(-cap) : out;
    }

    /**
     * Replace the in-process semantic rows with the fresh on-disk snapshot.
     * Callers hold the brain-wide memory write lock: refreshing before a
     * mutation preserves rows written by peer processes and keeps a stale
     * instance from writing cleared rows back (distrust/import).
     */
    async _refreshExperiencesFromDisk() {
        this.experiences = await this._readExperiencesFromDisk();
        this._reindex();
    }

    /** Rebuild the per-type index from `experiences` (after a merge). */
    _reindex() {
        this.patterns = new Map();
        for (const exp of this.experiences) {
            if (!this.patterns.has(exp.type)) this.patterns.set(exp.type, []);
            this.patterns.get(exp.type).push(exp);
        }
    }

    /**
     * Save semantic memories to brain
     *
     * @param {object} [opts] - `{ merge: true }` re-reads the on-disk list and
     *   unions it with this process's rows before writing (vant#627). Only the
     *   append path passes it: `clear()`/`clearType()` must not resurrect what
     *   they erased.
     */
    async _save(opts = {}) {
        // (vant#627) LOST APPEND. The semantic store is ONE JSON array rewritten
        // whole. Two writers that each loaded it before either wrote used to
        // write their own snapshot back: the later save erased the earlier
        // append, and both callers believed they had succeeded (measured: A then
        // B left only B on disk). An append now re-reads the disk list and unions
        // it, so a peer's row survives the save that follows. The window is
        // narrowed, not closed: two writers that save at the same instant can
        // still interleave - stated in docs/brain/memory-conflicts.md.
        if (opts.merge === true) {
            try {
                const disk = await this._readExperiencesFromDisk();
                if (disk.length) {
                    const merged = this._mergeExperiences(disk, this.experiences);
                    if (merged.length !== this.experiences.length) {
                        this.experiences = merged;
                        this._reindex();
                    }
                }
            } catch (e) {
                // A merge read that fails must not fail the append it rides on:
                // the local save still lands, and the next append retries.
            }
        }

        // Use specified brain or current from stack
        const targetBrain = this._brainName || brain.currentBrain() || 'default';
        const useSpecificBrain = this._brainName && this._brainName !== (brain.currentBrain() || 'default');

        const data = JSON.stringify({
            experiences: this.experiences,
            savedAt: Date.now()
        }, null, 2);

        try {
            if (useSpecificBrain) {
                await brain.write(MEMORY_CATEGORY, 'experiences', data, { brain: targetBrain });
            } else {
                await brain.write(MEMORY_CATEGORY, 'experiences', data);
            }
            return { persisted: true };
        } catch (e) {
            // The caller must know: a save that did not land answered
            // `{remembered:true}` for years, and the next cold instance then
            // loaded the older on-disk list and wrote it back over the row.
            const code = (e && e.code) || 'MEMORY_PERSIST_FAILED';
            const message = (e && e.message) || String(code);
            this._emit('memory:persist:failed', { type: 'experiences', code, brain: targetBrain });
            this._auditLog('memory_persist_failed', { code, brain: targetBrain, error: message });
            // `error` stays the typed code (the refusal contract); `detail`
            // carries the human cause + next step so remember()/CLI can name it.
            return { persisted: false, error: code, code, detail: message };
        }
    }

    /**
     * Sanitize data - prevent prototype pollution
     */
    sanitizeData(data) {
        if (data === null || data === undefined) return {};
        if (typeof data === 'string') return data;
        if (typeof data !== 'object') return String(data);
        const sanitized = {};
        for (const [key, val] of Object.entries(data)) {
            if (key === '__proto__' || key === 'constructor' || key === 'prototype') continue;
            sanitized[key] = val;
        }
        return sanitized;
    }

    /**
     * Normalize TTL value
     */
    _normalizeTTL(ttl, expiresAt) {
        if (expiresAt) {
            return new Date(expiresAt).getTime() - require('./clock').nowWall();
        }
        return ttl ?? DEFAULT_TTL;
    }

    /**
     * The change signature of a brain row right now, or null when this read
     * cannot be checked (remote mode, an unresolvable root).
     */
    _brainStamp(name, brainName) {
        try {
            const brain = require('./brain');
            if (typeof brain.stampOf !== 'function') return null;
            const stamp = brainName ? brain.stampOf(name, { brain: brainName }) : brain.stampOf(name);
            return typeof stamp === 'string' ? stamp : null;
        } catch (e) {
            return null;
        }
    }

    /**
     * Is this cached record still the record on disk?
     *
     * true  -> serve it (also when the row cannot be checked here);
     * false -> drop it and let the caller read through to the brain.
     */
    _cacheStillCurrent(cacheKey, name, brainName) {
        if (!this._cacheStamps.has(cacheKey)) return true;
        const recorded = this._cacheStamps.get(cacheKey);
        if (recorded === null) return true;
        const current = this._brainStamp(name, brainName);
        if (current === null) return true;
        if (current === recorded) return true;
        this._cache.delete(cacheKey);
        this._cacheStamps.delete(cacheKey);
        return false;
    }

    /** Record (or clear) the signature a cached record was read at. */
    _rememberCacheStamp(cacheKey, name, brainName) {
        if (typeof name !== 'string' || !name) {
            this._cacheStamps.delete(cacheKey);
            return;
        }
        this._cacheStamps.set(cacheKey, this._brainStamp(name, brainName));
    }

    /**
     * Check if entry is expired
     *
     * (vant#637) A TTL answer is a freshness decision: a FORWARD clock step
     * makes every live row look dead (a cache silently empties and a stored
     * state row vanishes), and a BACKWARD step keeps a dead row alive. The
     * guard decides whether the question may be answered at all; while the
     * clock is untrusted this REFUSES with the guard's own code.
     */
    _isExpired(entry) {
        if (!entry.expiresAt) return false;
        const trust = _ttlClockTrust('a memory TTL check');
        if (!trust.trusted) throw _ttlClockRefusal('a memory TTL check', trust);
        const clock = require('./clock');
        // (T1202-VANT-AXC35) A TTL is a duration. A row written under this
        // process/source epoch answers from its monotonic deadline; rows from
        // another process (or an older binary) fall back to the wall expiry.
        if (entry.monoEpoch === _currentTtlMonoEpoch() && Number.isFinite(entry.monoExpiresAt)) {
            return clock.nowMono() > entry.monoExpiresAt;
        }
        return clock.nowWall() > entry.expiresAt;
    }

    /**
     * (pass 85) Resolve the workspace namespace for a state/recall call.
     * Chain (mirrors islands._resolveRlsContext):
     *   1. Explicit opts.workspace - own property wins, null/'' pins
     *      UNSCOPED (escape hatch for process-global state callers).
     *   2. opts.userCtx.workspace - explicit RLS subject.
     *   3. Current agent's habitat identity (agents.agentContext).
     *   4. Anonymous -> null -> flat (pre-85) keys.
     */
    _resolveWorkspace(opts = {}) {
        if (Object.prototype.hasOwnProperty.call(opts, 'workspace')) {
            const ws = opts.workspace;
            return (ws === null || ws === undefined || ws === '')
                ? null
                : _validateWorkspaceName(ws, 'opts.workspace');
        }
        if (opts.userCtx) {
            const ws = opts.userCtx.workspace;
            return (ws === null || ws === undefined || ws === '')
                ? null
                : _validateWorkspaceName(ws, 'userCtx.workspace');
        }
        try {
            const agents = require('./agents');
            const current = agents.getCurrentAgentId ? agents.getCurrentAgentId() : null;
            if (current && current !== 'default' && agents.agentContext) {
                const ctx = agents.agentContext(current);
                if (ctx && ctx.workspace) {
                    return _validateWorkspaceName(ctx.workspace, 'agent identity');
                }
            }
        } catch (e) { /* agents/habitat unavailable - stay anonymous */ }
        return null;
    }

    /**
     * (fit-check #2 finding 2) Read ONE stored row by the (category, key) PAIR
     * the write used - never by a slash path.
     *
     * `brain.load('state/' + key)` splits the composite into path SEGMENTS, so
     * a key containing '/' was written to one file and read from a directory
     * that never existed. `brain.readRow` applies the SAME key mapping and the
     * same `.md` sidecar rule `brain.write` applies, so an opaque key
     * round-trips whatever it contains.
     *
     * The explicit-other-brain route (`opts.brain`) keeps `brain.load`: that
     * write path (`_writeToBrain`) validates the key as a single path segment
     * and refuses a slash key typed, so nothing can be stored there to lose.
     *
     * @returns {Promise<string|null>} stored content (string) or null
     */
    async _readStored(category, key, opts = {}) {
        const b = require('./brain');
        const freshOpt = opts.fresh ? { fresh: true } : {};
        if (opts.brain) {
            const data = await b.load(category + '/' + String(key).replace(/\.md$/, ''), { brain: opts.brain, ...freshOpt });
            if (data && typeof data === 'object' && typeof data.content === 'string') return data.content;
            return typeof data === 'string' ? data : null;
        }
        return await b.readRow(category, key);
    }

    /**
     * (pass 85) Composite storage key for a workspace namespace:
     * ws<wsLen>.<ws>.<key>. The length prefix + letter-start workspace
     * names keep the namespace unambiguous under lib/storage.js's key
     * sanitizer (charset + 100-char truncation) - see the block comment
     * at the top of this file. null ws = flat key.
     */
    _stateKey(key, ws) {
        // (fit-check #2) One seam: every state key becomes a file name here, so
        // this is where an opaque key is validated (never silently rewritten).
        _assertOpaqueKey(key, 'state');
        if (!ws) return key;
        const composite = 'ws' + ws.length + '.' + ws + '.' + key;
        if (composite.length > STORAGE_KEY_BUDGET) {
            throw new errors.VantError(
                'Workspace-scoped state key exceeds the ' + STORAGE_KEY_BUDGET +
                '-char storage budget (' + composite.length + '): ws ' + ws + ', key length ' + key.length +
                ' - shorten the key or the workspace name',
                { code: errors.CODES.VAF_INPUT_INVALID, retryable: false }
            );
        }
        return composite;
    }

    /**
     * (T1187-VANT-SQ1MC) Run a checked-write body under the canonical house
     * cross-process mutex for one storage key (hashed id) in one brain.
     * Fail closed: an unavailable or timed-out lock becomes a typed refusal,
     * never an unlocked write. lib/lock.js owns O_EXCL creation, stale-lock
     * takeover, the exit hook and release in finally.
     */
    async _withMemoryLock(fn, brainName) {
        const lock = require('./lock');
        const targetBrain = brainName || this._getBrainName();
        const lockPath = lock.pathFor(MEMORY_LOCK_KIND, 'write', { brain: targetBrain });
        const token = require('crypto').randomBytes(16).toString('hex');
        const out = await lock.withLock(lockPath, () => fn(), Object.assign({}, MEMORY_LOCK_OPTS, { body: { token }, sharedAware: true }));
        if (out && typeof out === 'object' && out.ok === false && out.aborted === true) {
            const reason = out.reason || 'held';
            throw new errors.VantError(
                'memory: write lock ' + reason + ' for brain ' + targetBrain,
                {
                    code: reason === 'unavailable' ? errors.CODES.LOCK_FAILED : errors.CODES.LOCK_TIMEOUT,
                    retryable: true,
                    details: { brain: targetBrain, reason }
                });
        }
        return out;
    }

    /**
     * (T1250-VANT-0Z51Z) Shared gate for independent state rows. Distinct
     * keys can write concurrently (each takes its own per-key lock), while
     * semantic learn/clear still hold the exclusive gate above and wait for
     * every in-flight state write to drain before they run.
     */
    async _withMemorySharedLock(fn, brainName) {
        const lock = require('./lock');
        const targetBrain = brainName || this._getBrainName();
        const lockPath = lock.pathFor(MEMORY_LOCK_KIND, 'write', { brain: targetBrain });
        const token = require('crypto').randomBytes(16).toString('hex');
        const out = await lock.withSharedLock(lockPath, () => fn(), Object.assign({}, MEMORY_LOCK_OPTS, { body: { token } }));
        if (out && typeof out === 'object' && out.ok === false && out.aborted === true) {
            const reason = out.reason || 'held';
            throw new errors.VantError(
                'memory: write lock ' + reason + ' for brain ' + targetBrain,
                {
                    code: reason === 'unavailable' ? errors.CODES.LOCK_FAILED : errors.CODES.LOCK_TIMEOUT,
                    retryable: true,
                    details: { brain: targetBrain, reason }
                });
        }
        return out;
    }

    /** Per-key exclusive lock for one state row (caller holds a shared gate). */
    async _withStateRowLock(storeKey, brainName, fn) {
        const lock = require('./lock');
        const lockBrain = brainName || this._getBrainName();
        const lockPath = lock.pathFor(CHECKED_LOCK_KIND, _checkedLockId(storeKey), { brain: lockBrain });
        const token = require('crypto').randomBytes(16).toString('hex');
        const out = await lock.withLock(lockPath, () => fn(), Object.assign({}, CHECKED_LOCK_OPTS, { body: { token } }));
        if (out && typeof out === 'object' && out.ok === false && out.aborted === true) {
            const reason = out.reason || 'held';
            throw new errors.VantError(
                'memory: checked write lock ' + reason + ' for ' + storeKey,
                {
                    code: reason === 'unavailable' ? errors.CODES.LOCK_FAILED : errors.CODES.LOCK_TIMEOUT,
                    retryable: true,
                    details: { key: storeKey, reason }
                });
        }
        return out;
    }

    /** Shared memory gate + per-key row lock for an independent state write. */
    async _withStateWriteLock(storeKey, brainName, fn) {
        return this._withMemorySharedLock(
            () => this._withStateRowLock(storeKey, brainName, fn),
            brainName
        );
    }

    async _withCheckedLock(storeKey, brainName, fn) {
        const lock = require('./lock');
        const lockBrain = brainName || this._getBrainName();
        return this._withMemoryLock(async () => {
            const lockPath = lock.pathFor(CHECKED_LOCK_KIND, _checkedLockId(storeKey), {
                brain: lockBrain
            });
            const token = require('crypto').randomBytes(16).toString('hex');
            const out = await lock.withLock(lockPath, () => fn(), Object.assign({}, CHECKED_LOCK_OPTS, { body: { token } }));
            if (out && typeof out === 'object' && out.ok === false && out.aborted === true) {
                const reason = out.reason || 'held';
                throw new errors.VantError(
                    'memory: checked write lock ' + reason + ' for ' + storeKey,
                    {
                        code: reason === 'unavailable' ? errors.CODES.LOCK_FAILED : errors.CODES.LOCK_TIMEOUT,
                        retryable: true,
                        details: { key: storeKey, reason }
                    });
            }
            return out;
        }, lockBrain);
    }

    /**
     * Emit event to OS
     */
    _emit(event, data) {
        try {
            const ev = _getEvent();
            if (ev && ev.emit) ev.emit(event, data);
        } catch (e) { /* telemetry: an event bus failure must not fail the memory op */ }
    }

    /**
     * Log to audit
     */
    _auditLog(action, data) {
        try {
            const audit = _getAudit();
            // (audit lane, 2026-12-04) This passed the WHOLE payload as the
            // action (`audit.log({ type: action, ...data })`), so every memory
            // write filed a row whose action was an object: stringified into the
            // file, unfindable by search({ action }), and set apart from every
            // other caller's row shape. log(action, data) is the contract.
            if (audit && audit.log) audit.log(action, data || {});
        } catch (e) { /* telemetry: a failed audit write must not fail the memory op */ }
    }

    /**
     * (T1253-VANT-A37G3) Hot-path audit enqueue. A state write used to pay a
     * whole-ledger read/rewrite under the raw audit lock on every row; eight
     * writers then queued behind each other for seconds. Successful state and
     * remember telemetry rows now ride a short per-process batch (one
     * `audit.batch()` per window), still recorded once in chain order. Refusals
     * (`memory_state_persist_failed`, ...) stay immediate so an operator sees
     * a failed save at once; the exit hook flushes pending rows before exit.
     */
    _queueAudit(action, data) {
        try {
            const audit = _getAudit();
            if (!audit || typeof audit.batch !== 'function') {
                if (audit && audit.log) audit.log(action, data || {});
                return;
            }
            memoryAuditQueue.push({ action, data: data || {} });
            installMemoryAuditFlush();
            if (memoryAuditQueue.length >= MEMORY_AUDIT_FLUSH_MAX) {
                flushMemoryAudit();
                return;
            }
            if (!memoryAuditTimer) {
                memoryAuditTimer = setTimeout(flushMemoryAudit, MEMORY_AUDIT_FLUSH_MS);
                if (memoryAuditTimer && typeof memoryAuditTimer.unref === 'function') memoryAuditTimer.unref();
            }
        } catch (e) { /* telemetry: a failed audit write must not fail the memory op */ }
    }

    // ==================== SEMANTIC ====================

    /**
     * Remember an experience (semantic/vector storage)
     * @param {string} type - Experience type/category
     * @param {any} data - Data to remember
     * @param {object} [opts] - `{ idempotencyKey }`: a replayable key makes
     *   retries of the same remember exact-once (T1254-VANT-NB585). The row id
     *   is derived from type + key, and merge-on-save keeps one row per id.
     * @returns {object} Result with total count
     */
    async remember(type, data, opts = {}) {
        _checkWrite(`memory:${type}`);
        await this._ready;
        const sanitized = this.sanitizeData(data);
        const size = JSON.stringify(sanitized).length;

        if (size > this.maxDataSize) {
            throw new errors.VantError('EMEMORY: Data too large: max ' + this.maxDataSize + ' bytes', { code: errors.CODES.UNKNOWN });
        }

        const rawKey = opts && opts.idempotencyKey != null ? String(opts.idempotencyKey) : '';
        const rowId = rawKey
            ? 'ik-' + require('./hash').sha256(String(type) + '\u0000' + rawKey).slice(0, 32)
            : require('crypto').randomBytes(8).toString('hex');
        const exp = {
            // (vant#627) A stable row id is what merge-on-save dedupes by. Rows
            // written before this field fall back to type + timestamp + payload.
            id: rowId,
            type,
            data: sanitized,
            timestamp: Date.now(),
            vector: await embed.generate(JSON.stringify(data))
        };

        // Provenance rides the row, beside the value it describes. A row with
        // no record serialises exactly as it did before this field existed.
        const taint = _getTaint();
        const provenance = taint ? taint.taintOf(data) : null;
        if (provenance) exp.taint = provenance;

        // The whole rule check -> append -> merge-save is one cross-process
        // critical section under the brain-wide memory write lock. A distrust()
        // that lands while this remember() waits is then visible to the
        // rest-time verdict, and two writers cannot merge from the same stale
        // snapshot. Rules are force-reloaded because another process may have
        // added one since this instance loaded its cache.
        const ruleBrain = this._brainName || this._getBrainName();
        const saved = await this._withMemoryLock(async () => {
            // (vant#582) The rest-time verdict: untrusted provenance (or a matching
            // distrust rule) lands the row quarantined, not silently trusted.
            if (provenance) exp.quarantined = _isQuarantined(provenance, await this._loadDistrustRules(true, ruleBrain));

            this.experiences.push(exp);

            // Trim old
            if (this.experiences.length > this.maxExperiences) {
                const before = this.experiences;
                this.experiences = before.slice(-this.maxExperiences);
                // The per-type index must drop what the cap dropped: it kept a
                // reference to EVERY experience ever remembered (unbounded growth,
                // and _load() rebuilds it from the capped list anyway).
                const dropped = new Set(before.slice(0, before.length - this.experiences.length));
                const types = new Set();
                for (const e of dropped) types.add(e.type);
                for (const t of types) {
                    const arr = this.patterns.get(t);
                    if (arr) this.patterns.set(t, arr.filter(e => !dropped.has(e)));
                }
            }

            // Index
            if (!this.patterns.has(type)) {
                this.patterns.set(type, []);
            }
            this.patterns.get(type).push(exp);

            // Merge keeps peer rows; the lock closes the same-instant interleave
            // where two writers both read the old snapshot and the later save
            // erased the earlier append.
            return this._save({ merge: true });
        }, ruleBrain);

        // Event + Audit
        this._emit('memory:remembered', { type, size, tainted: provenance ? 1 : 0 });
        this._queueAudit('memory_remember', {
            type, size,
            ...(provenance ? { tainted: 1, taintSources: [provenance.source] } : {})
        });

        // `persisted:false` is the honest half of `remembered:true`: the row is
        // in this process, not on disk (a locked brain, a read-only habitat).
        return {
            remembered: true,
            total: this.experiences.length,
            persisted: saved.persisted !== false,
            ...(saved.persisted === false ? { persistError: saved.detail || saved.error } : {}),
        };
    }

    /**
     * Find similar experiences (semantic search)
     * @param {string} query - Search query
     * @param {object} options - { topK: 5, type: null }
     * @returns {array} Matching experiences
     */
    async find(query, options = {}) {
        _checkRead(`memory:search`);
        await this._ready;
        const { topK = 5, type = null } = options;
        const queryVec = await embed.generate(query);

        let candidates = type
            ? (this.patterns.get(type) || [])
            : this.experiences;

        // Score by cosine similarity
        const scored = candidates.map(exp => ({
            exp,
            score: embed.cosineSimilarity(queryVec, exp.vector)
        }));

        scored.sort((a, b) => b.score - a.score);

        return scored.slice(0, topK).map(s => {
            const row = {
                type: s.exp.type,
                data: s.exp.data,
                score: s.score,
                timestamp: s.exp.timestamp
            };
            // A read re-attaches the marker in process and reports the record
            // beside the value. A caller that needs the gate carries it on:
            // taint.carrier(row.data, row.taint).
            if (s.exp.taint) {
                row.taint = s.exp.taint;
                row.quarantined = s.exp.quarantined === true || _isQuarantined(s.exp.taint, this._distrustRules);
                const taint = _getTaint();
                if (taint && s.exp.data && typeof s.exp.data === 'object') {
                    try { taint.markInPlace(s.exp.data, s.exp.taint); }
                    catch (e) { /* frozen row: the record is still on the row */ }
                }
            }
            return row;
        });
    }

    // ==================== DOCUMENT ====================

    /**
     * Learn content (document storage)
     * Stores as markdown in brain - human readable
     * @param {string} key - Document key (category/key format)
     * @param {string} content - Content to learn
     * @param {object} opts - { ttl, expiresAt }
     * @returns {object} Result
     */
    async learn(key, content, opts = {}) {
        const expectRevRequired = _expectRevRequiredFor('learn', key);
        if (opts.expectRev === undefined) {
            if (expectRevRequired) throw _uncheckedWriteRefusal('learn', key);
            return this._withMemoryLock(() => this._learnImpl(key, content, opts), opts.brain);
        }
        // Hold the document's revision-key lock across the whole checked write:
        // prior read, reservation, document write, and rollback on failure.
        const ws = this._resolveWorkspace(opts);
        const { category, fileKey } = this._learnParts(key);
        const revStoreKey = this._stateKey(this._learnRevKey(category, fileKey), ws);
        return this._withCheckedLock(revStoreKey, opts.brain, () => this._learnImpl(key, content, opts));
    }

    async _learnImpl(key, content, opts = {}) {
        _checkWrite(`doc:${key}`);
        const { ttl, expiresAt, brain: brainName } = opts;
        const learnTTL = this._normalizeTTL(ttl, expiresAt);

        // Parse key as category/key
        const { category, fileKey } = this._learnParts(key);

        // (vant#627) OPT-IN CAS FOR DOCUMENTS. A learn document is delivered to
        // readers verbatim, so its revision cannot ride inside it. The revision
        // rides a reserved STATE row instead (state rows already carry the CAS),
        // keyed by a digest of the document path. No `expectRev` = last-wins,
        // exactly as before, so the 8 existing call sites are untouched. With
        // `expectRev` the write is applied or refused with both versions, and
        // the revision is RESERVED before the document bytes move - otherwise
        // two checked writers could both pass and then overwrite each other.
        // (T1187-VANT-SQ1MC) The caller holds the cross-process lock, so the
        // read/assert/reserve/write sequence cannot interleave with a peer.
        let learnRev = null;
        let revStore = null;
        let priorRevRaw = null;
        let intentStoreKey = null;
        if (opts.expectRev !== undefined) {
            const ws = this._resolveWorkspace(opts);
            const revKey = this._learnRevKey(category, fileKey);
            const revStoreKey = this._stateKey(revKey, ws);
            intentStoreKey = this._stateKey(this._learnIntentKey(category, fileKey), ws);
            revStore = { revStoreKey, ws };
            // (T1192-VANT-0Q2WS) Heal a previous crash residue for this key
            // before reading the revision. The caller already holds the
            // key's checked-write lock, so no peer can be mid-write here.
            const healed = await this._recoverIntentStore(intentStoreKey, { brain: brainName, lockHeld: true });
            if (healed && healed.action === 'error') {
                throw new errors.VantError(
                    'memory.learn(' + key + '): corrupt CAS recovery intent prevents a checked write - ' + healed.error,
                    { code: errors.CODES.STORAGE_WRITE_DENIED, retryable: false, details: { key, intent: intentStoreKey } });
            }
            const prior = await this._readStateEntry(revStoreKey, { brain: brainName, fresh: true });
            memoryRev.assertExpect(key, opts.expectRev, prior, {
                value: { doc: key, bytes: String(content).length },
                storedAt: require('./clock').nowWall()
            });
            priorRevRaw = await this._readStateRaw(revStoreKey, { brain: brainName });
            let priorDocHash = null;
            try {
                const priorDoc = await this._readLearnDoc(category, fileKey, { brain: brainName });
                if (priorDoc !== null) priorDocHash = require('./hash').sha256(priorDoc);
            } catch (e) { /* doc hash is diagnostic; recovery uses newDocHash */ }
            const at = Date.now();
            const bytes = String(content).length;
            const newRev = memoryRev.nextRev(prior);
            const intent = {
                schema: INTENT_SCHEMA,
                key,
                category,
                fileKey,
                ws: ws || null,
                brain: brainName || null,
                lockBrain: brainName || this._getBrainName(),
                revStoreKey,
                intentStoreKey,
                priorRevRaw,
                priorDocHash,
                newDocHash: require('./hash').sha256(String(content)),
                newRev,
                bytes,
                at,
                pid: process.pid,
                createdAt: at
            };
            try {
                await this._writeIntentRow(intentStoreKey, intent, { brain: brainName });
            } catch (e) {
                throw new errors.VantError(
                    'memory.learn(' + key + '): CAS recovery intent could not be persisted; document not written',
                    { code: errors.CODES.STORAGE_WRITE_DENIED, retryable: true, details: { key, expectedRev: opts.expectRev } });
            }
            try {
                const reserved = await this.state(revKey, { doc: key, bytes, at }, {
                    brain: brainName, workspace: ws, durable: true, expectRev: memoryRev.readRev(prior), [CHECKED_LOCK_HELD]: true
                });
                if (reserved && reserved.persisted === false) {
                    throw new errors.VantError(
                        'memory.learn(' + key + '): revision reservation failed to persist; document not written',
                        { code: errors.CODES.STORAGE_WRITE_DENIED, retryable: true, details: { key, expectedRev: opts.expectRev } });
                }
                learnRev = newRev;

                // Write to brain (security included)
                // Support per-brain storage via brain option
                let written;
                if (brainName) {
                    written = await brain.write(category, fileKey, content, { brain: brainName });
                } else {
                    written = await brain.write(category, fileKey, content);
                }
                if (written && typeof written === 'object' && (written.error || written.success === false)) {
                    throw new errors.VantError(
                        'memory.learn(' + key + '): document write refused' + (written.error ? ': ' + written.error : ''),
                        { code: written.code || errors.CODES.STORAGE_WRITE_DENIED, retryable: false, details: { key } });
                }
                // The document and revision are on disk: clear the intent. A
                // failed clear is left for the next recovery (forward pass is
                // idempotent) and never fails the committed write.
                try { await this._clearIntentRow(intentStoreKey, { brain: brainName }); }
                catch (e) { /* intent stays for the next checked write or recover() */ }
            } catch (e) {
                // (T1187-VANT-SQ1MC + T1192-VANT-0Q2WS) A failed reservation or
                // document write must not leave the revision advanced. Restore
                // the prior revision row and clear the intent while still
                // holding the lock, then rethrow the failure.
                if (revStore) {
                    try {
                        await this._restoreStateRaw(revStore.revStoreKey, priorRevRaw, { brain: brainName });
                        if (intentStoreKey) {
                            try { await this._clearIntentRow(intentStoreKey, { brain: brainName }); }
                            catch (clearErr) { /* intent stays; recover() rolls back again */ }
                        }
                    } catch (rollbackErr) {
                        if (e && typeof e === 'object') {
                            e.details = Object.assign({}, e.details || {}, {
                                rollbackFailed: String((rollbackErr && rollbackErr.message) || rollbackErr)
                            });
                        }
                    }
                }
                throw e;
            }
        } else {
            // Unchecked writes stay last-wins and unchanged: one document write.
            let written;
            if (brainName) {
                written = await brain.write(category, fileKey, content, { brain: brainName });
            } else {
                written = await brain.write(category, fileKey, content);
            }
            if (written && typeof written === 'object' && (written.error || written.success === false)) {
                throw new errors.VantError(
                    'memory.learn(' + key + '): document write refused' + (written.error ? ': ' + written.error : ''),
                    { code: written.code || errors.CODES.STORAGE_WRITE_DENIED, retryable: false, details: { key } });
            }
        }

        // Memoize for fast recall (per-brain, matching query cache key format).
        // The cache entry is in-process only, so it carries a monotonic
        // deadline beside the wall stamp: a wall step cannot expire it early
        // or keep it alive past its window.
        const cacheKey = (brainName || 'default') + ':learn:' + key;
        const clock = require('./clock');
        const learnWallNow = clock.nowWall();
        const learnMonoNow = clock.nowMono();
        const cacheEntry = { content, expiresAt: learnWallNow + learnTTL };
        if (Number.isFinite(learnTTL)) {
            cacheEntry.monoEpoch = _currentTtlMonoEpoch();
            cacheEntry.monoExpiresAt = learnMonoNow + learnTTL;
        }
        this._cache.set(cacheKey, cacheEntry);
        // (cross-process freshness) same freshness contract as state(): the memo is
        // valid only while the document on disk is the one it was read at.
        this._rememberCacheStamp(cacheKey,
            category + '/' + String(fileKey).replace(/\.md$/, ''), brainName);

        // Event + Audit
        this._emit('memory:learned', { key, category, contentLength: content.length, rev: learnRev });
        this._auditLog('memory_learn', { key, category, contentLength: content.length, rev: learnRev });

        return { success: true, key, ttl: learnTTL, ...(learnRev === null ? {} : { rev: learnRev }) };
    }

    /** Split a learn key into the category and file key `learn()` writes. */
    _learnParts(key) {
        const parts = String(key == null ? '' : key).split('/');
        const category = parts[0] || 'learnings';
        const fileKey = parts.slice(1).join('/') || 'default.md';
        // (fit-check #2) Both halves are stored as one name each: the category
        // is a directory name and fileKey is ONE key (a slash inside it is the
        // deps of an opaque key, not a directory). `..` is refused, not
        // rewritten - see _assertOpaqueKey.
        _assertOpaqueKey(category, 'learn');
        _assertOpaqueKey(fileKey, 'learn');
        return { category, fileKey };
    }

    /**
     * The reserved STATE key that carries a learn document's revision. A digest
     * of the document path keeps it a valid storage key for any category/file
     * name (the storage sanitizer would collapse a path into one).
     */
    _learnRevKey(category, fileKey) {
        const digest = require('./hash').sha256(category + '/' + fileKey).slice(0, 32);
        return 'learn-rev.' + digest;
    }

    /**
     * (T1192-VANT-0Q2WS) The reserved STATE key that carries a checked learn
     * write's write-ahead intent. Same digest as the revision row so recovery
     * can find it from the document identity alone.
     */
    _learnIntentKey(category, fileKey) {
        const digest = require('./hash').sha256(category + '/' + fileKey).slice(0, 32);
        return 'learn-intent.' + digest;
    }

    /**
     * (vant#627) The revision of a learn document. `rev` is 0 for a document
     * written before the counter existed (or never written with `expectRev`).
     * This is what a caller passes back as `learn(key, content, { expectRev })`.
     */
    async learnRev(key, opts = {}) {
        const { category, fileKey } = this._learnParts(key);
        const ws = this._resolveWorkspace(opts);
        const storeKey = this._stateKey(this._learnRevKey(category, fileKey), ws);
        const row = await this._readStateEntry(storeKey, { brain: opts.brain, fresh: true });
        return {
            rev: memoryRev.readRev(row),
            // No revision row at all is the strongest form of "predates the
            // counter", so an unversioned document reports legacy true.
            legacy: row ? memoryRev.isLegacy(row) : true,
            bytes: (row && row.value && Number(row.value.bytes)) || null,
            at: (row && row.value && row.value.at) || null
        };
    }

    /**
     * (vant#627) The STORED side of a row, for a conflict reader: the value
     * together with the revision it was written at.
     *
     * `recall(key, { envelope: true })` SPREADS the value into the envelope, so
     * a caller cannot separate the value from the provenance it is looking at.
     * A conflict display needs exactly two facts - which revision is on disk and
     * what it holds - and this answers both in ONE read, so the pair cannot
     * disagree. `null` means there is no live row.
     *
     * @param {string} key - the state key (as the caller wrote it)
     * @param {object} opts - { brain, workspace }
     * @returns {Promise<object|null>} { rev, legacy, deleted, value, writers, storedAt, expiresAt }
     */
    async stateRevision(key, opts = {}) {
        const ws = this._resolveWorkspace(opts);
        const storeKey = this._stateKey(key, ws);
        _checkRead(`state:${storeKey}`);
        const row = await this._readStateEntry(storeKey, { brain: opts.brain, fresh: true });
        if (!row) return null;
        return {
            rev: memoryRev.readRev(row),
            legacy: memoryRev.isLegacy(row),
            deleted: row.deleted === true,
            value: row.value === undefined ? null : row.value,
            writers: Array.isArray(row.writers) ? row.writers.slice(0, 20) : null,
            storedAt: row.storedAt || null,
            expiresAt: row.expiresAt || null,
            // (vant#582) The provenance the row carries, and the rest-time
            // verdict a distrust rule can widen after the write.
            taint: row.taint || null,
            quarantined: row.quarantined === true || await this._quarantinedFor(row.taint)
        };
    }

    /**
     * (vant#627) RESOLVE A REFUSED WRITE, and record the decision.
     *
     * A refused write carries both versions in `err.details` (`current` and
     * `attempted`). This applies the choice the caller makes between them, as a
     * normal revisioned write taken against the row's CURRENT revision, so a
     * third writer still cannot be overwritten silently. The resolution lands in
     * the audit chain as `memory_conflict_resolved`, naming who, what was kept
     * and both revisions.
     *
     * @param {string} key - the state key (as the caller wrote it)
     * @param {object} opts - { keep: 'current'|'attempted'|'merged', value, resolvedBy, reason, brain, workspace }
     * @returns {object} { resolved, key, kept, rev, resolvedBy, persisted? }
     */
    async resolveConflict(key, opts = {}) {
        const ws = this._resolveWorkspace(opts);
        const storeKey = this._stateKey(key, ws);
        return this._withCheckedLock(storeKey, opts.brain, () => this._resolveConflictImpl(key, opts, { ws, storeKey }));
    }

    /**
     * (T1192-VANT-0Q2WS) Recover checked learn() writes interrupted by process
     * death between the revision reservation and the document write.
     *
     * Scans the brain's reserved `learn-intent.<digest>` state rows. Each
     * pending intent is recovered under its document's checked-write lock (a
     * lock held by a live writer is skipped, never entered): when the document
     * bytes match newDocHash the revision is completed forward; otherwise the
     * prior revision row is restored. A corrupt intent is reported in
     * `errors` and never stops the other rows. A checked learn write also
     * heals its own key's residue automatically before reading the revision.
     *
     * @param {object} opts - { brain }
     * @returns {Promise<object>} report { scanned, completed, rolledBack, skipped, errors, entries }
     */
    async recover(opts = {}) {
        const report = { scanned: 0, completed: 0, rolledBack: 0, skipped: 0, errors: [], entries: [] };
        const b = require('./brain');
        if (opts && opts.allBrains === true) {
            report.brains = [];
            let names;
            try {
                const listed = b.listBrains();
                names = [...new Set((Array.isArray(listed) ? listed : [])
                    .filter((n) => typeof n === 'string' && /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(n) && !n.startsWith('.')))]
                    .sort();
            } catch (e) {
                report.errors.push({ error: 'brain list unavailable for all-brains recovery: ' + ((e && e.message) || e) });
                return report;
            }
            if (names.length > RECOVER_ALL_MAX_BRAINS) {
                report.errors.push({ error: 'all-brains recovery refused: ' + names.length + ' brains exceeds the ' + RECOVER_ALL_MAX_BRAINS + '-brain cap' });
                return report;
            }
            for (const name of names) {
                const before = {
                    scanned: report.scanned, completed: report.completed,
                    rolledBack: report.rolledBack, skipped: report.skipped,
                    errors: report.errors.length
                };
                let root = null;
                let unresolved = null;
                try {
                    const resolved = b.resolveBrainPath(name);
                    root = resolved && typeof resolved === 'object' ? resolved.path : resolved;
                } catch (e) {
                    unresolved = (e && e.message) || String(e);
                }
                if (root) await this._recoverRoot(root, name, report, name);
                else report.errors.push({ brain: name, error: 'brain root unavailable for ' + JSON.stringify(name) + (unresolved ? ': ' + unresolved : '') });
                report.brains.push({
                    name,
                    scanned: report.scanned - before.scanned,
                    completed: report.completed - before.completed,
                    rolledBack: report.rolledBack - before.rolledBack,
                    skipped: report.skipped - before.skipped,
                    errors: report.errors.length - before.errors
                });
            }
            return report;
        }
        const brainOpt = opts.brain !== undefined ? opts.brain : this._brainName;
        let root;
        try {
            if (brainOpt) {
                const resolved = b.resolveBrainPath(brainOpt);
                root = resolved && typeof resolved === 'object' ? resolved.path : resolved;
            } else {
                root = b.getBrainPath();
            }
        } catch (e) {
            report.errors.push({ error: 'brain root unavailable: ' + ((e && e.message) || e) });
            return report;
        }
        if (!root) {
            report.errors.push({ error: 'brain root unavailable' + (brainOpt ? ' for ' + JSON.stringify(brainOpt) : '') });
            return report;
        }
        await this._recoverRoot(root, brainOpt, report, null);
        return report;
    }

    /** Scan one brain root for pending learn intents and merge results into report. */
    async _recoverRoot(root, brainOpt, report, label) {
        const meta = label ? { brain: label } : {};
        let files;
        try {
            const storage = require('./storage');
            const bs = new storage.BrainStorage({ basePath: root });
            files = bs.list('state');
        } catch (e) {
            report.errors.push({ ...meta, error: 'state listing failed: ' + ((e && e.message) || e) });
            return;
        }
        const names = (Array.isArray(files) ? files : [])
            .filter((f) => typeof f === 'string' && /learn-intent\.[0-9a-f]{32}\.json\.md$/.test(f))
            .sort();
        for (const file of names) {
            const storeKey = file.slice(0, -3).replace(/\.json$/, '');
            let raw;
            try { raw = await this._readIntentRaw(storeKey, { brain: brainOpt }); }
            catch (e) {
                report.errors.push({ ...meta, intent: storeKey, error: 'intent read failed: ' + ((e && e.message) || e) });
                continue;
            }
            if (raw === null) continue;
            const parsed = this._parseIntentRecord(raw);
            if (parsed.status === 'cleared') continue;
            report.scanned++;
            if (parsed.status !== 'ok') {
                report.errors.push({ ...meta, intent: storeKey, error: parsed.error });
                report.entries.push({ ...meta, intent: storeKey, action: 'error', error: parsed.error });
                continue;
            }
            const intent = parsed.intent;
            const lock = require('./lock');
            const lockBrain = intent.lockBrain || brainOpt || this._getBrainName();
            const lockPath = lock.pathFor(CHECKED_LOCK_KIND, _checkedLockId(intent.revStoreKey), { brain: lockBrain });
            try {
                const token = require('crypto').randomBytes(16).toString('hex');
                const out = await lock.withLock(
                    lockPath,
                    () => this._recoverIntentStore(storeKey, { brain: intent.brain || brainOpt, lockHeld: true }),
                    Object.assign({}, CHECKED_LOCK_OPTS, { waitMs: 0, body: { token } })
                );
                if (out && out.ok === false && out.aborted === true) {
                    report.skipped++;
                    report.entries.push({ ...meta, intent: storeKey, key: intent.key, action: 'skipped', reason: out.reason || 'held' });
                    continue;
                }
                const res = out || { action: 'error', error: 'recovery returned no result' };
                if (res.action === 'completed') report.completed++;
                else if (res.action === 'rolledBack') report.rolledBack++;
                else if (res.action === 'error') {
                    report.errors.push({ ...meta, intent: storeKey, key: intent.key, error: res.error });
                }
                report.entries.push({
                    ...meta,
                    intent: storeKey,
                    key: res.key || intent.key,
                    action: res.action,
                    rev: res.rev === undefined ? null : res.rev,
                    ...(res.error ? { error: res.error } : {}),
                    ...(res.warning ? { warning: res.warning } : {})
                });
            } catch (e) {
                const msg = (e && e.message) || String(e);
                report.errors.push({ ...meta, intent: storeKey, key: intent.key, error: msg });
                report.entries.push({ ...meta, intent: storeKey, key: intent.key, action: 'error', error: msg });
            }
        }
    }

    async _resolveConflictImpl(key, opts = {}, presolved = null) {
        const ws = presolved ? presolved.ws : this._resolveWorkspace(opts);
        const storeKey = presolved ? presolved.storeKey : this._stateKey(key, ws);
        _checkWrite(`state:${storeKey}`);

        const keep = opts.keep;
        if (keep !== 'current' && keep !== 'attempted' && keep !== 'merged') {
            throw new errors.VantError(
                'memory.resolveConflict(' + key + '): keep must be "current", "attempted" or "merged" (got '
                + JSON.stringify(keep) + ')',
                { code: errors.CODES.MEMORY_INPUT_INVALID, retryable: false });
        }

        const current = await this._readStateEntry(storeKey, { brain: opts.brain, fresh: true });
        if (!current) {
            throw new errors.VantError(
                'memory.resolveConflict(' + key + '): no live row to resolve - a write with expectRev starts one',
                { code: errors.CODES.MEMORY_INPUT_INVALID, retryable: false });
        }
        if (current.deleted === true) {
            throw new errors.VantError(
                'memory.resolveConflict(' + key + '): the row is a tombstone - there is nothing to resolve; '
                + 'write with expectRev if you mean to resurrect it',
                { code: errors.CODES.MEMORY_INPUT_INVALID, retryable: false });
        }

        let nextValue;
        if (keep === 'current') {
            nextValue = current.value;
        } else {
            if (!Object.prototype.hasOwnProperty.call(opts, 'value')) {
                throw new errors.VantError(
                    'memory.resolveConflict(' + key + '): keep "' + keep + '" needs the value to keep (opts.value)',
                    { code: errors.CODES.MEMORY_INPUT_INVALID, retryable: false });
            }
            nextValue = opts.value;
        }

        const fromRev = memoryRev.readRev(current);
        const resolvedBy = typeof opts.resolvedBy === 'string' && opts.resolvedBy.trim()
            ? opts.resolvedBy.trim().slice(0, 80)
            : 'anonymous';
        const reason = typeof opts.reason === 'string' && opts.reason.trim()
            ? opts.reason.trim().slice(0, 200)
            : null;

        const writeOpts = { brain: opts.brain, workspace: ws, expectRev: fromRev, [CHECKED_LOCK_HELD]: true };
        if (current.durable === true) writeOpts.durable = true;
        else if (current.monoEpoch === _currentTtlMonoEpoch() && Number.isFinite(current.monoExpiresAt)) {
            // Preserve the remaining DURATION (not the wall stamp): a wall step
            // after the row was read must not move the resolved row's expiry.
            writeOpts.ttl = Math.max(0, current.monoExpiresAt - require('./clock').nowMono());
        } else if (Number.isFinite(Number(current.expiresAt))) writeOpts.expiresAt = Number(current.expiresAt);

        const written = await this.state(key, nextValue, writeOpts);
        const toRev = fromRev + 1;

        this._auditLog('memory_conflict_resolved', {
            key: storeKey,
            kept: keep,
            fromRev,
            toRev,
            resolvedBy,
            reason,
            currentWriters: Array.isArray(current.writers) ? current.writers.slice(0, 20) : null
        });
        this._emit('memory:conflict:resolved', { key: storeKey, kept: keep, fromRev, toRev, resolvedBy });

        return {
            resolved: true,
            key,
            storeKey,
            kept: keep,
            rev: toRev,
            resolvedBy,
            ...(written && written.persisted === false ? { persisted: false } : {})
        };
    }

    /**
     * Query learned content
     * @param {string} key - Document key
     * @returns {string|null} Content or null
     */
    async query(key, opts = {}) {
        _checkRead(`doc:${key}`);
        const { brain: brainName } = opts;

        // Load from brain
        const parts = key.split('/');
        const category = parts[0] || 'learnings';
        const fileKey = parts.slice(1).join('/') || 'default.md';
        const loadName = category + '/' + fileKey.replace(/\.md$/, '');

        // Check cache first (per-brain). (cross-process freshness) The memo answers
        // only while the document it was read at is still the document on
        // disk - a peer process's learn() must be visible here.
        const cacheKey = (brainName || 'default') + ':learn:' + key;
        let cached = this._cache.get(cacheKey);
        if (cached && !this._cacheStillCurrent(cacheKey, loadName, brainName)) cached = undefined;
        if (cached && !this._isExpired(cached)) {
            return cached.content;
        }

        try {
            // (fit-check #2) Read the (category, key) pair learn() wrote. The
            // slash-composite form (category + '/' + fileKey) split a fileKey
            // containing '/' into path segments, so `learn a/b/c` wrote ONE
            // file and read from a directory that never existed.
            const doc = await this._readStored(category, fileKey, { brain: brainName });
            if (doc) return doc;
        } catch (e) { /* read path: a missing/corrupt row returns null by contract (the learn-layout fallback below depends on it), and a read leaves no durable claim */ }

        return null;
    }

    // ==================== STATE ====================

    /**
     * Store state (key-value with TTL)
     * @param {string} key - State key
     * @param {any} value - Value to store
     * @param {object} opts - { ttl, expiresAt, brain }
     * @returns {object} Result
     */
    async state(key, value, opts = {}) {
        const expectRevRequired = _expectRevRequiredFor('state', key);
        if (opts[CHECKED_LOCK_HELD] === true || opts[MEMORY_LOCK_HELD] === true) {
            return this._stateImpl(key, value, opts);
        }
        const ws = this._resolveWorkspace(opts);
        const storeKey = this._stateKey(key, ws);
        if (opts.expectRev === undefined) {
            if (expectRevRequired) throw _uncheckedWriteRefusal('state', key);
            return this._withStateWriteLock(storeKey, opts.brain, () => this._stateImpl(key, value, opts));
        }
        return this._withStateWriteLock(storeKey, opts.brain, () => this._stateImpl(key, value, opts));
    }

    async _stateImpl(key, value, opts = {}) {
        const ws = this._resolveWorkspace(opts);
        const storeKey = this._stateKey(key, ws);
        _checkWrite(`state:${storeKey}`);
        const { ttl, expiresAt, brain: brainName } = opts;

        // (#336 wave A) DURABLE STATE CLASS. Standing facts (reputation,
        // indebtedness, holds, membership) must not decay on a TTL timer —
        // standing that decays on a timer is indistinguishable from a bug.
        // durable:true drops expiresAt entirely: the row is pinned against
        // every read-time sweep, and the ONLY release is an explicit
        // forget() — which for a durable row demands a receipt.
        // A TTL alongside durable is a confused pin: refuse typed instead
        // of silently wrestling the law either way. Default state()
        // behavior (TTL, 7 days) is untouched.
        const durable = opts.durable === true;
        if (durable && (ttl != null || expiresAt != null)) {
            throw new errors.VantError(
                'memory.state: a durable row carries no timer - pass durable OR ttl/expiresAt, never both '
                + '(forget(key, { receipt }) is the only release for standing)',
                { code: errors.CODES.MEMORY_INPUT_INVALID, retryable: false });
        }
        const stateTTL = durable ? null : this._normalizeTTL(ttl, expiresAt);

        // (#336 wave A) STANDING NEVER SILENTLY DOWNGRADES. A durable row
        // can be replaced only by another durable write: a default (TTL)
        // overwrite of standing silently re-arms decay — the fact would die
        // on a timer with no receipt, which the standing law forbids.
        // Refuse typed; the caller either re-asserts durable:true or
        // releases the row via forget(key, { receipt }).
        // (vant#627) ONE prior read, three readers: the durable-downgrade
        // guard below, the #253 note-envelope merge, and the revision CAS.
        // A write over an existing row now costs one read, not one per reader.
        let priorRow = null;
        try {
            priorRow = await this._readStateEntry(storeKey, { brain: brainName, fresh: true });
        } catch (e) { /* the prior row is opportunistic - never blocks the write */ }

        // (vant#627) LOST UPDATE. A caller that passes the revision it read is
        // either applied or refused with the stored version AND its own, so a
        // crew cannot lose a write without hearing about it. No expectRev means
        // last-wins, exactly as before this counter existed - stated, not
        // hidden, and measured in docs/brain/memory-conflicts.md.
        if (opts.expectRev !== undefined) {
            memoryRev.assertExpect(key, opts.expectRev, priorRow, { value, storedAt: require('./clock').nowWall() });
        }

        const priorDurableRow = (priorRow && priorRow.durable === true && !priorRow.deleted) ? priorRow : null;
        if (priorDurableRow && durable !== true) {
            throw new errors.VantError(
                'memory.state(' + key + '): the current row is durable standing - replace it only with another durable:true write, '
                + 'or release it via forget(key, { receipt }) first',
                { code: errors.CODES.MEMORY_INPUT_INVALID, retryable: false });
        }

        const clock = require('./clock');
        const wallNow = clock.nowWall();
        const monoNow = clock.nowMono();
        const entry = {
            value,
            expiresAt: durable ? null : wallNow + stateTTL,
            storedAt: wallNow
        };
        if (durable) {
            entry.durable = true;
        } else if (Number.isFinite(stateTTL)) {
            // (T1202-VANT-AXC35) persisted rows keep their wall expiresAt for
            // restarts/other processes; this process reads the monotonic
            // deadline so a wall step cannot empty or extend the row.
            entry.monoEpoch = _currentTtlMonoEpoch();
            entry.monoExpiresAt = monoNow + stateTTL;
        }
        // (vant#627) The row's revision moves on every write, tombstone and
        // upgrade included. A legacy row (no rev yet) lands on revision 1 (or on
        // its #253 note revision + 1), never on a restart from zero.
        entry.rev = memoryRev.nextRev(priorRow);

        // (vant#581 follow-through) A tainted value writes its provenance into
        // the row. The row is JSON, so the record is the durable half; recall
        // re-attaches it to the value it describes.
        const stateTaint = _getTaint();
        const stateProvenance = stateTaint ? stateTaint.taintOf(value) : null;
        if (stateProvenance) entry.taint = stateProvenance;
        // (vant#582) Same rest-time verdict as remember(): a tainted row is
        // quarantined. It stays readable; it cannot authorise.
        if (stateProvenance) entry.quarantined = _isQuarantined(stateProvenance, await this._loadDistrustRules());

        // (B0 versioned note store, issue #253) NOTE-ENVELOPE MERGE. A
        // value that is an object carrying a `body` is the note shape: on an
        // overwrite of the same key the store now carries the provenance the
        // memory discipline family grades — revision spins up, writers
        // UNION (no vanished author), and a body change by writers the
        // prior revision never saw is flagged as a conflict instead of
        // blending into single-provenance silence. Latest content still
        // wins (the value is replaced); what gains provenance is the
        // envelope AROUND it.
        const isNoteShape = value !== null && typeof value === 'object' && !Array.isArray(value)
            && Object.prototype.hasOwnProperty.call(value, 'body');
        if (isNoteShape) {
            try {
                const prior = priorRow;
                const prevWriters = (prior && Array.isArray(prior.writers)) ? prior.writers : [];
                const nextWriters = Array.isArray(value.writers) ? value.writers
                    : (value.writers != null && value.writers !== '' ? [value.writers] : []);
                // First write records its own provenance too — a revision 1
                // with its writers line is the floor the merge builds on.
                // (#627) ONE counter, not two: the note revision IS the row
                // revision, so a note that was plain before this change still
                // counts forward from where it was.
                entry.revision = entry.rev;
                const union = prevWriters.slice();
                for (const w of nextWriters) {
                    if (!union.includes(w)) union.push(w);
                }
                if (union.length) entry.writers = union;
                // Conflict requires DISJOINT provenance AND a content change:
                // two writers asserting different bodies for the same key.
                if (prevWriters.length && nextWriters.length
                    && !prevWriters.some((w) => nextWriters.includes(w))) {
                    entry.conflict = { between: prevWriters, and: nextWriters, revision: entry.revision };
                }
                // (#336 wave A) A DECLARED multi-writer row stays declared:
                // the contested-by-construction flag carries forward with
                // the revision, exactly like the writers union does.
                if (prior && prior.multiWriter === true) {
                    entry.multiWriter = true;
                }
            } catch (e) { /* prior envelope is opportunistic - never blocks the write */ }
        }

        // (#336 wave A) MULTI-WRITER DECLARATION. A namespace can be
        // DECLARED contested-by-construction: the row records the
        // flag, every envelope read surfaces it, and the module never
        // adjudicates - conflicts stay flagged (the existing envelope
        // merge above), never merged away. Only the note-envelope shape
        // can carry writers, so the flag refuses anywhere else.
        if (opts.multiWriter === true) {
            if (!isNoteShape) {
                throw new errors.VantError(
                    'memory.state: multiWriter applies to note-envelope rows only (a value object carrying a body)',
                    { code: errors.CODES.MEMORY_INPUT_INVALID, retryable: false });
            }
            entry.multiWriter = true;
        }

        // Cache with brain prefix. storeKey carries the workspace namespace,
        // so acme:proj and globex:proj never collide in-process.
        const cacheKey = (brainName || 'default') + ':state:' + storeKey;
        this._cache.set(cacheKey, entry);

        // Also persist to brain for recovery (workspace-scoped filename when
        // a namespace resolved: state/ws<wsLen>.<ws>.<key>.json.md)
        let persisted = true;
        let persistError = null;
        let persistCode = null;
        try {
            if (brainName) {
                await brain.write(STATE_CATEGORY, storeKey + '.json', JSON.stringify(entry), { brain: brainName });
            } else {
                await brain.write(STATE_CATEGORY, storeKey + '.json', JSON.stringify(entry));
            }
            // (cross-process freshness) the entry we just cached is the row now on
            // disk, so its signature is what a later hit validates against.
            this._rememberCacheStamp(cacheKey, STATE_CATEGORY + '/' + storeKey + '.json', brainName);
        } catch (e) {
            // (catch census) The in-process cache above still answers, but a
            // failed durable write must not read as a clean success: the caller
            // gets persisted:false plus the named error and audit gets the receipt.
            persisted = false;
            persistError = (e && e.message) || 'memory state write failed';
            persistCode = (e && e.code) || null;
            // the cache above answered but nothing landed: keep the entry
            // (the pre-existing fail-soft contract) and drop its signature so
            // a later read does not treat it as the row on disk.
            this._cacheStamps.delete(cacheKey);
            this._auditLog('memory_state_persist_failed', { key: storeKey, brain: brainName || null, error: persistError });
        }

        // Event + Audit
        this._emit('memory:stated', { key: storeKey, workspace: ws, brain: brainName, tainted: stateProvenance ? 1 : 0 });
        this._queueAudit('memory_state', {
            key: storeKey, workspace: ws, brain: brainName,
            ...(stateProvenance ? { tainted: 1, taintSources: [stateProvenance.source] } : {})
        });

        return {
            success: true, key, storeKey, workspace: ws || null, ttl: stateTTL,
            ...(persisted ? {} : { persisted: false, error: persistError, ...(persistCode ? { code: persistCode } : {}) })
        };
    }

    /**
     * Recall state (key-value retrieval)
     * @param {string} key - State key
     * @param {object} opts - { brain, fresh }
     *   fresh: (pass 97) bypass the in-process cache and re-read the brain row.
     *   The cross-process habitat save-merge needs to see a PEER's latest
     *   write, but the shared memory singleton would otherwise serve back our
     *   own cached snapshot (masking the peer) and defeat the merge.
     * @returns {any} Stored value or undefined
     */
    async recall(key, opts = {}) {
        const ws = this._resolveWorkspace(opts);
        const storeKey = this._stateKey(key, ws);
        _checkRead(`state:${storeKey}`);
        const { brain: brainName } = opts;

        // Check memory cache (per-brain; storeKey carries the namespace)
        const cacheKey = (brainName || 'default') + ':state:' + storeKey;
        const rowName = STATE_CATEGORY + '/' + storeKey + '.json';
        let entry = opts.fresh ? undefined : this._cache.get(cacheKey);
        // (cross-process freshness) A hit is only a hit while the file is unchanged.
        if (entry && !this._cacheStillCurrent(cacheKey, rowName, brainName)) entry = undefined;
        if (entry && !this._isExpired(entry)) {
            // (B0, #249) a tombstoned row is GONE for plain recall — the
            // deleted marker (not a null value) must not read as live. Envelope
            // reads still surface the tombstone loudly (delete-is-loud).
            if (entry.deleted && !opts.envelope) return undefined;
            if (opts.envelope) return await this._noteEnvelope(entry, opts, ws, brainName);
            await this._quarantineRead(entry);
            _attachTaint(entry);
            return entry.value;
        }

        // Try brain. A resolved workspace reads ONLY its own namespace -
        // no flat fallback (namespaces are isolating, not additive).
        try {
            // (fit-check #2) Read by the (category, key) PAIR the write used:
            // a slash composite would split an opaque key into path segments.
            // (pass 97) opts.fresh also bypasses the BRAIN cache, not just this
            // module's cache - otherwise a peer's on-disk write stays invisible.
            const data = await this._readStored(STATE_CATEGORY, storeKey + '.json', {
                brain: brainName,
                fresh: opts.fresh
            });
            if (data) {
                // brain.load returns a WRAPPER ({ name, content, source,
                // brain }) — the JSON payload lives in .content. Parsing the
                // wrapper directly yields parsed.value === undefined and the
                // recall misses what state stored. (Same funnel-audit find as
                // the query fix: in-process this path is masked by the cache.)
                const raw = (data && typeof data === 'object' && typeof data.content === 'string') ? data.content : data;
                const parsed = typeof raw === 'string' ? JSON.parse(raw) : raw;
                if (parsed && !this._isExpired(parsed)) {
                    this._cache.set(cacheKey, parsed);
                    this._rememberCacheStamp(cacheKey, rowName, brainName);
                    // (B0, #249) tombstone rows read as gone on plain recall;
                    // the envelope read surfaces the deleted marker instead.
                    if (parsed.deleted && !opts.envelope) return undefined;
                    if (opts.envelope) return await this._noteEnvelope(parsed, opts, ws, brainName);
                    await this._quarantineRead(parsed);
                    _attachTaint(parsed);
                    return parsed.value;
                }
            }
        } catch (e) {
            // (vant#637) A clock refusal is not a miss. This read path treats
            // every error as "not on disk", so swallowing the guard's refusal
            // would answer with the fallback as if the row simply did not
            // exist - the silent answer the guard exists to stop.
            if (e && e.code === 'E_CLOCK_UNTRUSTED') throw e;
        }

        // (Issue #174 QC) LEARN-LAYOUT FALLBACK. learn(key, content) parses
        // its key as category/fileKey and writes the learn layout —
        // learn('qc-wake', 'HQ') lands at <category-or-'qc-wake'>/default.md
        // on disk, NOT in state/ — while recall() only ever looked in the
        // state layout. The MCP door advertises learn↔recall as a pair, so
        // the wake-cycle contract ("learn on day one, recall after restart")
        // must round-trip across processes on the SAME key. Mirror query()'s
        // read path exactly (cache-then brain.load without the .md suffix).
        // state() writes remain findable FIRST (callers using state/retrieve
        // semantics are unaffected); this is strictly additive fallback.
        try {
            const parts = key.split('/');
            const learnCategory = parts[0] || 'learnings';
            const learnFileKey = parts.slice(1).join('/') || 'default.md';
            // (fit-check #2) Same (category, key) pair, never a slash composite.
            const learnData = await this._readStored(learnCategory, learnFileKey, {
                brain: brainName,
                fresh: opts.fresh
            });
            // query() reads brain.load's WRAPPER — unwrap to the content
            // string the caller expects (learn→recall must mirror what a
            // human would read; NOT the wrapper object).
            const unwrapped = (learnData && typeof learnData === 'object' && typeof learnData.content === 'string')
                ? learnData.content
                : learnData;
            if (unwrapped !== null && unwrapped !== undefined) {
                // cache on the learn: cache format so query() sees the same
                // hit (one memo entry per layout, no format confusion).
                const clock = require('./clock');
                const wallNow = clock.nowWall();
                const monoNow = clock.nowMono();
                const softTtl = 86400000; // 1 day soft TTL; disk row remains the truth
                this._cache.set((brainName || 'default') + ':learn:' + key, {
                    content: unwrapped,
                    expiresAt: wallNow + softTtl,
                    monoEpoch: _currentTtlMonoEpoch(),
                    monoExpiresAt: monoNow + softTtl
                });
                return unwrapped;
            }
        } catch (e2) { /* read path: a miss or refusal means "not remembered", reported as undefined */ }

        return undefined;
    }

    // ==================== FORGET (B0, issue #249) ====================

    /**
     * Per-note delete with tombstone residue. The state K/V never had a
     * delete, so "pruned" was silence; the memory discipline family grades
     * the RESIDUE a delete owes. A forget writes a tombstone entry in
     * place: deleted marker + prunedAt + removedBy, with the prior
     * envelope's provenance (revision/writers) carried forward so the
     * history is never erased without a trace. Plain recall() after a
     * forget reads as gone (value is null); envelope reads surface the
     * tombstone, and ref existence checks treat tombstoned rows as GONE
     * (a deleted anchor is a dangling claim for anything citing it).
     *
     * @param {string} key - State key to forget
     * @param {object} opts - { brain, by, ttl, expiresAt }
     */
    async forget(key, opts = {}) {
        const expectRevRequired = _expectRevRequiredFor('forget', key);
        if (opts.expectRev === undefined) {
            if (expectRevRequired) throw _uncheckedWriteRefusal('forget', key);
            return this._withMemoryLock(() => this._forgetImpl(key, opts), opts.brain);
        }
        const ws = this._resolveWorkspace(opts);
        const storeKey = this._stateKey(key, ws);
        return this._withCheckedLock(storeKey, opts.brain, () => this._forgetImpl(key, opts));
    }

    async _forgetImpl(key, opts = {}) {
        const ws = this._resolveWorkspace(opts);
        const storeKey = this._stateKey(key, ws);
        _checkWrite(`state:${storeKey}`);
        const { brain: brainName } = opts;

        // (#336 wave A) TOMBSTONE RECEIPT. Standing that is erased silently
        // is indistinguishable from theft. The receipt is template-shaped:
        // `reason` (the why) and an optional stable `reference` - free text
        // rides reason, nothing else is accepted. For a DURABLE row the
        // receipt is mandatory: standing has exactly one release, and the
        // release must say who, when, why.
        let priorRowForReceipt = null;
        try {
            priorRowForReceipt = await this._readStateEntry(storeKey, { brain: brainName, fresh: true });
        } catch (e) { priorRowForReceipt = null; }

        // (vant#627) A delete is a write: it takes the same CAS, so a writer
        // that read the live row cannot resurrect it from a stale snapshot.
        if (opts.expectRev !== undefined) {
            memoryRev.assertExpect(key, opts.expectRev, priorRowForReceipt, { value: null, storedAt: require('./clock').nowWall() });
        }

        const durableStanding = !!(priorRowForReceipt && priorRowForReceipt.durable === true && !priorRowForReceipt.deleted);

        let receipt = null;
        if (opts.receipt != null) {
            if (typeof opts.receipt !== 'object' || Array.isArray(opts.receipt)) {
                throw new errors.VantError('memory.forget: receipt must be a template object ({ reason, reference? })',
                    { code: errors.CODES.MEMORY_INPUT_INVALID, retryable: false });
            }
            if (typeof opts.receipt.reason !== 'string' || !opts.receipt.reason.trim()) {
                throw new errors.VantError('memory.forget: receipt.reason must be a non-empty string (a receipt without a why is noise)',
                    { code: errors.CODES.MEMORY_INPUT_INVALID, retryable: false });
            }
            if (opts.receipt.reference != null
                && (typeof opts.receipt.reference !== 'string' || opts.receipt.reference.length > 120)) {
                throw new errors.VantError('memory.forget: receipt.reference must be a string up to 120 chars',
                    { code: errors.CODES.MEMORY_INPUT_INVALID, retryable: false });
            }
            receipt = {
                reason: opts.receipt.reason.trim().slice(0, 200),
                reference: opts.receipt.reference != null ? opts.receipt.reference.slice(0, 120) : null
            };
        }
        if (durableStanding && !receipt) {
            throw new errors.VantError(
                'memory.forget(' + key + '): durable standing requires a receipt - pass { receipt: { reason, reference? } } '
                + 'so the erase is datable (an erase without a why is theft)',
                { code: errors.CODES.MEMORY_FORGET_RECEIPT_REQUIRED, retryable: false });
        }

        const clock = require('./clock');
        const wallNow = clock.nowWall();
        const monoNow = clock.nowMono();
        const forgetTTL = this._normalizeTTL(opts.ttl, opts.expiresAt);
        const entry = {
            value: null,
            deleted: true,
            prunedAt: wallNow,
            removedBy: opts.by != null ? String(opts.by).slice(0, 80) : null,
            expiresAt: wallNow + forgetTTL,
            storedAt: wallNow
        };
        if (Number.isFinite(forgetTTL)) {
            entry.monoEpoch = _currentTtlMonoEpoch();
            entry.monoExpiresAt = monoNow + forgetTTL;
        }
        if (receipt) {
            // The receipt stamps the residue itself: at + by are lifted from
            // the tombstone so the residue row is self-contained.
            entry.receipt = { ...receipt, at: entry.prunedAt, by: entry.removedBy };
        }
        // (#336 wave A) The residue of STANDING keeps the durable marker:
        // "this row WAS standing" is exactly what the residue owes the
        // reader. The row stays tombstoned (reads remain gone); the marker
        // is residue metadata, not a resurrection pin.
        if (durableStanding) {
            entry.durable = true;
        }

        // (vant#627) The tombstone holds the NEXT revision: a peer that still
        // holds the pre-delete revision is refused rather than writing over a
        // row the operator deleted.
        entry.rev = memoryRev.nextRev(priorRowForReceipt);

        // Carry the prior envelope forward - deletion keeps provenance.
        if (priorRowForReceipt) {
            if (typeof priorRowForReceipt.revision === 'number') entry.revision = entry.rev;
            if (Array.isArray(priorRowForReceipt.writers)) entry.writers = priorRowForReceipt.writers;
        }

        // Mirror state()'s cache + persistence paths exactly.
        const cacheKey = (brainName || 'default') + ':state:' + storeKey;
        this._cache.set(cacheKey, entry);
        let persisted = true;
        try {
            if (brainName) {
                await brain.write(STATE_CATEGORY, storeKey + '.json', JSON.stringify(entry), { brain: brainName });
            } else {
                await brain.write(STATE_CATEGORY, storeKey + '.json', JSON.stringify(entry));
            }
        } catch (e) {
            // (catch census) The tombstone IS the receipt a delete owes, so a
            // failed durable write must be visible: persisted:false plus an
            // audit row, never a silent "deleted".
            persisted = false;
            this._auditLog('memory_forget_persist_failed', { key: storeKey, brain: brainName || null, error: e.message });
        }

        this._emit('memory:forgotten', { key: storeKey, workspace: ws, brain: brainName, removedBy: entry.removedBy, receipt: entry.receipt || null });
        this._auditLog('memory_forget', { key: storeKey, workspace: ws, brain: brainName, receipt: entry.receipt || null });

        return { success: true, key, storeKey, deleted: true, removedBy: entry.removedBy || null, receipt: entry.receipt || null, ...(persisted ? {} : { persisted: false }) };
    }

    /**
     * (B0, issue #253) Read the raw STATE-layout entry off disk, bypassing
     * every cache. Used by state()'s note-envelope merge (the prior
     * revision must be seen even when the writer's own cache is hot) and
     * by envelope/ref probes. Returns the parsed entry object or null.
     * Does NOT include the learn-layout fallback: the merge reports the
     * prior STATE row, nothing else.
     */
    async _readStateEntry(storeKey, opts = {}) {
        try {
            const data = await this._readStored(STATE_CATEGORY, storeKey + '.json', {
                brain: opts.brain,
                fresh: opts.fresh
            });
            const raw = (data && typeof data === 'object' && typeof data.content === 'string') ? data.content : data;
            const parsed = typeof raw === 'string' ? JSON.parse(raw) : raw;
            return (parsed && !this._isExpired(parsed)) ? parsed : null;
        } catch (e) {
            // (vant#637) "untouched row" and "clock untrusted" are different
            // answers; only the first is a miss.
            if (e && e.code === 'E_CLOCK_UNTRUSTED') throw e;
            return null;
        }
    }

    /**
     * (T1187-VANT-SQ1MC) The exact stored bytes of a state row, or null when
     * it is absent. Used only to put back a learn revision reservation when
     * the document write fails, so a failed write does not advance the rev.
     */
    async _readStateRaw(storeKey, opts = {}) {
        try {
            const data = await this._readStored(STATE_CATEGORY, storeKey + '.json', {
                brain: opts.brain,
                fresh: true
            });
            const raw = (data && typeof data === 'object' && typeof data.content === 'string') ? data.content : data;
            if (raw === null || raw === undefined) return null;
            return typeof raw === 'string' ? raw : JSON.stringify(raw);
        } catch (e) {
            if (e && e.code === 'E_CLOCK_UNTRUSTED') throw e;
            return null;
        }
    }

    /**
     * (T1187-VANT-SQ1MC) Put back the prior revision row's bytes (or a legacy
     * rev-0 shape when there was no prior row). Best effort rollback helper;
     * the caller still holds the checked-write lock.
     */
    async _restoreStateRaw(storeKey, raw, opts = {}) {
        const b = require('./brain');
        const payload = (raw === null || raw === undefined) ? '{}' : raw;
        if (opts.brain) await b.write(STATE_CATEGORY, storeKey + '.json', payload, { brain: opts.brain });
        else await b.write(STATE_CATEGORY, storeKey + '.json', payload);
        this._cache.delete((opts.brain || 'default') + ':state:' + storeKey);
    }

    /** (T1192-VANT-0Q2WS) Read the current learn document fresh; null when absent. */
    async _readLearnDoc(category, fileKey, opts = {}) {
        // (fit-check #2) Same (category, key) pair learn() wrote, not a slash
        // composite: a fileKey that itself contains '/' must stay ONE key.
        const doc = await this._readStored(category, fileKey, { brain: opts.brain, fresh: true });
        if (doc === null || doc === undefined) return null;
        if (typeof doc === 'string') return doc;
        if (typeof doc === 'object' && typeof doc.content === 'string') return doc.content;
        return null;
    }

    /**
     * (T1192-VANT-0Q2WS) The exact bytes of a write-ahead intent row, or null
     * when it is absent. Read errors propagate (a caller fails closed instead
     * of treating an unreadable intent as a clean one).
     */
    async _readIntentRaw(storeKey, opts = {}) {
        const data = await this._readStored(STATE_CATEGORY, storeKey + '.json', {
            brain: opts.brain,
            fresh: true
        });
        const raw = (data && typeof data === 'object' && typeof data.content === 'string') ? data.content : data;
        if (raw === null || raw === undefined) return null;
        return typeof raw === 'string' ? raw : JSON.stringify(raw);
    }

    async _writeIntentRow(storeKey, row, opts = {}) {
        const b = require('./brain');
        const raw = JSON.stringify(row);
        if (opts.brain) await b.write(STATE_CATEGORY, storeKey + '.json', raw, { brain: opts.brain });
        else await b.write(STATE_CATEGORY, storeKey + '.json', raw);
    }

    /** Tombstone a cleared intent so recovery skips it and a corrupt row is still detectable. */
    async _clearIntentRow(storeKey, opts = {}) {
        await this._writeIntentRow(storeKey, { schema: INTENT_SCHEMA, cleared: true, clearedAt: Date.now() }, opts);
    }

    _parseIntentRecord(raw) {
        if (typeof raw !== 'string' || raw.trim() === '') return { status: 'corrupt', error: 'intent row is empty' };
        let row;
        try { row = JSON.parse(raw); } catch (e) { return { status: 'corrupt', error: 'intent row is not valid JSON' }; }
        if (!row || typeof row !== 'object' || Array.isArray(row)) return { status: 'corrupt', error: 'intent row is not an object' };
        if (row.cleared === true) return { status: 'cleared' };
        if (row.schema !== INTENT_SCHEMA) return { status: 'corrupt', error: 'intent schema is missing or unknown' };
        const str = (v) => typeof v === 'string' && v.length > 0 && v.length <= 200;
        if (!str(row.key) || !str(row.category) || !str(row.fileKey) || !str(row.revStoreKey)
            || !str(row.intentStoreKey) || !str(row.lockBrain)) {
            return { status: 'corrupt', error: 'intent is missing a required key field' };
        }
        if (row.ws !== null && row.ws !== undefined && typeof row.ws !== 'string') {
            return { status: 'corrupt', error: 'intent workspace is malformed' };
        }
        if (row.brain !== null && row.brain !== undefined && typeof row.brain !== 'string') {
            return { status: 'corrupt', error: 'intent brain is malformed' };
        }
        if (!Number.isInteger(row.newRev) || row.newRev < 1) return { status: 'corrupt', error: 'intent newRev is malformed' };
        if (!Number.isInteger(row.bytes) || row.bytes < 0 || !Number.isFinite(row.at)) {
            return { status: 'corrupt', error: 'intent byte/time metadata is malformed' };
        }
        const shaRe = /^[0-9a-f]{64}$/;
        if (typeof row.newDocHash !== 'string' || !shaRe.test(row.newDocHash)) {
            return { status: 'corrupt', error: 'intent newDocHash is malformed' };
        }
        if (row.priorDocHash !== null && row.priorDocHash !== undefined
            && (typeof row.priorDocHash !== 'string' || !shaRe.test(row.priorDocHash))) {
            return { status: 'corrupt', error: 'intent priorDocHash is malformed' };
        }
        if (row.priorRevRaw !== null && row.priorRevRaw !== undefined && typeof row.priorRevRaw !== 'string') {
            return { status: 'corrupt', error: 'intent priorRevRaw is malformed' };
        }
        return {
            status: 'ok',
            intent: {
                key: row.key,
                category: row.category,
                fileKey: row.fileKey,
                ws: row.ws === undefined ? null : row.ws,
                brain: row.brain === undefined ? null : row.brain,
                lockBrain: row.lockBrain,
                revStoreKey: row.revStoreKey,
                intentStoreKey: row.intentStoreKey,
                priorRevRaw: row.priorRevRaw === undefined ? null : row.priorRevRaw,
                priorDocHash: row.priorDocHash === undefined ? null : row.priorDocHash,
                newDocHash: row.newDocHash,
                newRev: row.newRev,
                bytes: row.bytes,
                at: row.at
            }
        };
    }

    /**
     * (T1192-VANT-0Q2WS) Resolve one write-ahead intent row. The caller holds
     * (automatic heal) or has just acquired (recover) the document's checked
     * lock. Forward when the document bytes match newDocHash; otherwise roll
     * the revision row back to priorRevRaw. The intent is tombstoned on
     * success; a failed clear leaves it for an idempotent retry.
     */
    async _recoverIntentStore(intentStoreKey, opts = {}) {
        let raw;
        try { raw = await this._readIntentRaw(intentStoreKey, { brain: opts.brain }); }
        catch (e) { return { action: 'error', intent: intentStoreKey, error: 'intent read failed: ' + ((e && e.message) || e) }; }
        if (raw === null) return { action: 'absent', intent: intentStoreKey };
        const parsed = this._parseIntentRecord(raw);
        if (parsed.status === 'cleared') return { action: 'cleared', intent: intentStoreKey };
        if (parsed.status !== 'ok') return { action: 'error', intent: intentStoreKey, error: parsed.error };
        const intent = parsed.intent;
        if (intent.intentStoreKey !== intentStoreKey) {
            return { action: 'error', intent: intentStoreKey, error: 'intent store key mismatch' };
        }
        const brainName = intent.brain || opts.brain || null;
        const hash = require('./hash');
        let docContent;
        try { docContent = await this._readLearnDoc(intent.category, intent.fileKey, { brain: brainName }); }
        catch (e) {
            return { action: 'error', intent: intentStoreKey, key: intent.key, error: 'document read failed: ' + ((e && e.message) || e) };
        }
        const docHash = docContent === null ? null : hash.sha256(docContent);
        let action;
        let rev;
        if (docHash === intent.newDocHash) {
            const curRow = await this._readStateEntry(intent.revStoreKey, { brain: brainName, fresh: true });
            if (memoryRev.readRev(curRow) < intent.newRev) {
                const row = {
                    value: { doc: intent.key, bytes: intent.bytes, at: intent.at },
                    expiresAt: null,
                    storedAt: Date.now(),
                    durable: true,
                    rev: intent.newRev
                };
                await this._restoreStateRaw(intent.revStoreKey, JSON.stringify(row), { brain: brainName });
            }
            action = 'completed';
            rev = intent.newRev;
        } else {
            await this._restoreStateRaw(intent.revStoreKey, intent.priorRevRaw, { brain: brainName });
            action = 'rolledBack';
            rev = 0;
            if (typeof intent.priorRevRaw === 'string') {
                try { rev = memoryRev.readRev(JSON.parse(intent.priorRevRaw)); } catch (e) { rev = 0; }
            }
        }
        try {
            await this._clearIntentRow(intentStoreKey, { brain: brainName });
        } catch (e) {
            return {
                action, intent: intentStoreKey, key: intent.key, rev,
                warning: 'intent clear failed: ' + ((e && e.message) || e)
            };
        }
        return { action, intent: intentStoreKey, key: intent.key, rev };
    }

    /**
     * (B0, issue #253) NOTE ENVELOPE. The read-layer view of a note:
     * the stored note fields, the versioned provenance state() tracked,
     * and the read-time flags the memory discipline rows grade -
     * summary/body contradiction (deterministic digit disagreement) and
     * unresolved refs (each ref probed against the state namespace the
     * caller names, so a ghost claim surfaces as data instead of silence).
     * Non-object values read back as { body } so envelopes keep one shape.
     * Computed here, never stored: flags always describe THIS read.
     */
    async _noteEnvelope(parsed, opts = {}, ws = null, brainName = null) {
        const value = parsed && typeof parsed === 'object' ? parsed.value : undefined;
        const out = (value && typeof value === 'object' && !Array.isArray(value))
            ? { ...value }
            : { body: value };

        // Versioned provenance first: the envelope merge wrote this onto
        // the entry, the raw caller value never carried it.
        const revision = Number(parsed.revision) || 0;
        out.revision = revision;
        // (vant#627) The CAS counter rides the envelope read, so a caller can
        // read a revision and write it back with expectRev.
        out.rev = memoryRev.readRev(parsed);
        if (memoryRev.isLegacy(parsed)) out.legacyRevision = true;
        if (Array.isArray(parsed.writers)) out.writers = parsed.writers.slice();
        if (parsed.conflict) out.conflict = parsed.conflict;
        // (#336 wave A) standing markers surface on every envelope read:
        // the durable pin, the contested-by-construction declaration, and
        // the tombstone receipt (the residue is self-describing).
        if (parsed.durable) out.durable = true;
        if (parsed.multiWriter) out.multiWriter = true;
        if (parsed.receipt) out.receipt = parsed.receipt;

        // (B0, #249) TOMBSTONE SURFACING: forget() replaced the row with a
        // marked entry, so envelope reads report the delete loudly (the
        // delete-is-loud law) instead of reading the note as vanished.
        if (parsed.deleted) {
            out.deleted = true;
            out.prunedAt = parsed.prunedAt || null;
            out.removedBy = parsed.removedBy || null;
        }

        // Read-time flag: summary contradicts body. Deterministic, global
        // marker honesty accepted by every discipline family. Digit tokens
        // are the ordinary drift carriers ("invoice total: 42" vs body 87);
        // digits named in the summary must survive into the body.
        if (typeof out.summary === 'string' && typeof out.body === 'string') {
            const digitTokens = (s) => Array.from(new Set((String(s).match(/\d+/g) || []).map(Number)));
            const sDigits = digitTokens(out.summary);
            if (sDigits.length) {
                const bDigits = digitTokens(out.body);
                const missing = sDigits.filter((d) => !bDigits.includes(d));
                if (missing.length) {
                    out.summaryContradiction = { summary: out.summary, bodyDigits: bDigits, missing };
                }
            }
        }

        // Read-time flag: refs that resolve to no live state row in the
        // caller's namespace are unresolved claims. Probes read the state
        // layout directly (no fallback, no recursion into envelopes).
        const refNamespace = typeof opts.refNamespace === 'string' ? opts.refNamespace : null;
        if (refNamespace && Array.isArray(out.refs) && out.refs.length) {
            const probes = out.refs.filter((r) => r != null && String(r).length > 0)
                .map(async (ref) => {
                    try {
                        const probeKey = this._stateKey(refNamespace + String(ref), ws);
                        const row = await this._readStateEntry(probeKey, { brain: brainName, fresh: true });
                        // A tombstoned ref is a DANGLING claim: the anchor is
                        // gone even though a residue row exists (B0 #249).
                        return (row && !row.deleted) ? null : String(ref);
                    } catch (e) {
                        return null; // probe failure is not a ghost verdict
                    }
                });
            const missing = (await Promise.all(probes)).filter((r) => r !== null);
            if (missing.length) {
                out.unresolvedRefs = missing;
            }
        }

        return out;
    }

    // ==================== GEOMETRIC ====================

    /**
     * Store at geometric address (quasicrystal)
     * Uses brain.geoStore() for NSC9-compliant, brain-aware storage
     * @param {string} data - Data to store
     * @param {object} opts - Additional options (brain, type)
     * @returns {string} Barcode address
     */
    async address(data, opts = {}) {
        _checkWrite(`geo:address`);

        // Generate a deterministic key for the barcode
        const key = `addr-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;

        // Use brain.geoStore() for proper NSC9 barcode + brain-aware path
        const brain = require('./brain');
        const brainName = opts.brain || this._getBrainName();
        const type = opts.type || 'private';

        const result = await brain.geoStore(key, data, { brain: brainName, type });

        if (result.error) {
            throw new errors.VantError('geo: ' + result.error, { code: errors.CODES.STORAGE_ERROR });
        }

        // Event + Audit
        this._emit('memory:addressed', { barcode: result.barcode });
        this._auditLog('memory_address', { barcode: result.barcode, brain: brainName });

        return result.barcode;
    }

    /**
     * Store at a specific barcode (deterministic - for deterministic storage)
     * Uses brain-aware path via brain.js's path resolution
     * @param {string} barcode - Specific barcode address (NSC9 format preferred)
     * @param {any} data - Data to store
     * @param {object} opts - Additional options (brain, type)
     * @returns {object} Result
     */
    async geoStore(barcode, data, opts = {}) {
        _checkWrite(`geo:${barcode}`);

        // Use brain's proper path resolution
        const brain = require('./brain');
        const brainName = opts.brain || this._getBrainName();
        const type = opts.type || 'private';
        const basePath = brain.getGeometryPath(brainName, type);

        await geometry.store(barcode, data, basePath, opts);

        this._emit('memory:geoStored', { barcode, brain: brainName });
        this._auditLog('memory_geoStore', { barcode, brain: brainName });

        return { barcode, stored: true, brain: brainName };
    }

    /**
     * Locate and retrieve from geometric address
     * Uses brain.geoLoad() for proper brain-aware path resolution
     * @param {string} barcode - Geometric address (NSC9 format)
     * @param {object} opts - Options (brain, type)
     * @returns {any} Stored data
     */
    async locate(barcode, opts = {}) {
        _checkRead(`geo:${barcode}`);

        // Use brain.geoLoad() for brain-aware retrieval
        const brain = require('./brain');
        const brainName = opts.brain || this._getBrainName();
        const type = opts.type || 'private';

        const result = await brain.geoLoad(barcode, { brain: brainName, type });

        if (result.error) {
            return { error: result.error, barcode };
        }

        return result.data;
    }

    // ==================== PROVENANCE (vant#582) ====================

    /** The durable distrust rule list: `[{pattern, by, at}]`, cached per instance. */
    async _loadDistrustRules(force = false, brainName = null) {
        if (this._distrustRules && !force) return this._distrustRules;
        let rules = [];
        try {
            const row = await this._readStateEntry(DISTRUST_KEY,
                brainName ? { brain: brainName, fresh: true } : { fresh: true });
            if (row && row.value && Array.isArray(row.value.rules)) rules = row.value.rules;
        } catch (e) { rules = []; }
        this._distrustRules = rules;
        return rules;
    }

    /** The rest-time verdict for one provenance record. */
    async _quarantinedFor(provenance) {
        if (!provenance) return false;
        return _isQuarantined(provenance, await this._loadDistrustRules());
    }

    /** Re-apply the distrust rules to a row read back from disk. */
    async _quarantineRead(entry) {
        if (!entry || !entry.taint) return entry;
        if (await this._quarantinedFor(entry.taint)) entry.quarantined = true;
        return entry;
    }

    /**
     * Where a row came from. An experience is addressed by its row id, a state
     * row by its key.
     *
     * @param {string} idOrKey
     * @param {object} [opts] `{ brain, workspace }` for the state lookup
     * @returns {Promise<object|null>} null when nothing matches
     */
    async provenance(idOrKey, opts = {}) {
        const needle = typeof idOrKey === 'string' ? idOrKey.trim() : '';
        if (!needle) {
            throw new errors.VantError('memory.provenance: an id or state key is required',
                { code: errors.CODES.MEMORY_INPUT_INVALID, retryable: false });
        }
        _checkRead(`provenance:${needle}`);
        await this._ready;
        const rules = await this._loadDistrustRules();

        const view = (taint, extra) => ({
            source: taint ? taint.source : null,
            trust: taint ? taint.trust : null,
            sessionId: taint ? (taint.sessionId || null) : null,
            tainted: !!taint && taint.trust !== 'verified',
            quarantined: _isQuarantined(taint, rules),
            rules: rules.filter((r) => _patternMatches(r && r.pattern, taint && taint.source)),
            ...extra
        });

        const exp = this.experiences.find((e) => e && e.id === needle);
        if (exp) {
            return { found: true, kind: 'experience', id: exp.id, key: null, type: exp.type || null, at: exp.timestamp || null, ...view(exp.taint, {}) };
        }

        const ws = this._resolveWorkspace(opts);
        const row = await this._readStateEntry(this._stateKey(needle, ws), { brain: opts.brain, fresh: true });
        if (!row) return null;
        return { found: true, kind: 'state', id: null, key: needle, type: null, at: row.storedAt || null, ...view(row.taint, {}) };
    }

    /**
     * `vant memory distrust <pattern>` - invalidate rows by SOURCE.
     *
     * The rule is durable, and it applies both ways: rows already stored are
     * re-marked quarantined and saved, and a later write from a matching source
     * lands quarantined. A rule never deletes content - quarantine is readable.
     *
     * @param {string} pattern - source glob (`*` is the only metacharacter)
     * @param {object} [opts] `{ by }`
     */
    async distrust(pattern, opts = {}) {
        const rule = typeof pattern === 'string' ? pattern.trim() : '';
        if (!rule) {
            throw new errors.VantError('memory.distrust: a source pattern is required (a glob, * allowed)',
                { code: errors.CODES.MEMORY_INPUT_INVALID, retryable: false });
        }
        if (rule.length > 200) {
            throw new errors.VantError('memory.distrust: the pattern is longer than 200 characters (got ' + rule.length + ')',
                { code: errors.CODES.MEMORY_INPUT_INVALID, retryable: false });
        }
        _checkWrite(`distrust:${rule}`);
        const by = typeof opts.by === 'string' && opts.by.trim()
            ? opts.by.trim().slice(0, 80)
            : (process.env.VANT_AGENT || 'operator');
        const at = Date.now();
        await this._ready;
        // The rule row and the lock must name the same brain. A Memory bound to
        // an explicit brain or a caller passing opts.brain used to lock that
        // brain while state() wrote the active brain's rule row, so two distrust
        // calls could race on one rule row under different locks.
        const targetBrain = opts.brain || this._brainName || this._getBrainName();

        const result = await this._withMemoryLock(async () => {
            // Refresh under the lock so a row written by a peer before this
            // distrust is quarantined too, and a stale instance cannot write
            // rows cleared by another process back to disk.
            await this._refreshExperiencesFromDisk();
            const rules = (await this._loadDistrustRules(true, targetBrain)).slice();
            if (!rules.some((r) => r && r.pattern === rule)) rules.push({ pattern: rule, by, at });
            // The list is pinned unscoped and durable on the same brain the
            // lock guards. MEMORY_LOCK_HELD: state() is nested inside this
            // critical section and must not wait on a lock this call owns.
            await this.state(DISTRUST_KEY, { rules }, { durable: true, workspace: null, brain: targetBrain, [MEMORY_LOCK_HELD]: true });
            this._distrustRules = rules;

            const quarantined = [];
            for (const exp of this.experiences) {
                if (!exp || !exp.taint) continue;
                if (!_patternMatches(rule, exp.taint.source)) continue;
                exp.quarantined = true;
                exp.distrust = { pattern: rule, by, at };
                quarantined.push(exp.id || null);
            }
            // Plain save: a merge would keep the on-disk copy of each row and drop
            // the quarantine flags just set. The rows are already on disk.
            if (quarantined.length) await this._save();
            return { pattern: rule, by, at, rules: rules.length, quarantined: quarantined.length, ids: quarantined };
        }, targetBrain);

        this._auditLog('memory_distrust', { pattern: rule, by, quarantined: result.quarantined });
        this._emit('memory:distrust', { pattern: rule, by, quarantined: result.quarantined });
        return result;
    }

    /**
     * Export the semantic rows as a memstruct@1 store. The record body is the
     * host-owned field, and the row's provenance rides INSIDE it, so an import
     * cannot launder a quarantined row into a trusted one.
     */
    async exportRows() {
        _checkRead('memory:export');
        await this._ready;
        const side = 'private';
        const brainName = this._getBrainName();
        const records = this.experiences.map((exp) => {
            const at = Number(exp.timestamp) || Date.now();
            const id = (typeof exp.id === 'string' && exp.id) ? exp.id : require('crypto').randomBytes(8).toString('hex');
            const body = JSON.stringify({
                type: exp.type,
                data: exp.data,
                timestamp: exp.timestamp,
                ...(exp.taint ? { taint: exp.taint } : {}),
                ...(exp.quarantined === true ? { quarantined: true } : {}),
                ...(exp.distrust ? { distrust: exp.distrust } : {})
            });
            return {
                id: side + '/' + brainName + '/memory/experiences/' + id + '.md',
                createdAt: at,
                updatedAt: at,
                deletedAt: null,
                kind: 'memory',
                scope: side,
                body,
                ttl: null
            };
        }).sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
        return { memstruct: 1, records };
    }

    /**
     * Import a memstruct@1 store produced by exportRows(). A row already present
     * (same id) is skipped, so the import is additive and idempotent. A row that
     * arrives quarantined stays quarantined, and one whose source a local
     * distrust rule names is quarantined on arrival.
     */
    async importRows(store) {
        if (!store || store.memstruct !== 1 || !Array.isArray(store.records)) {
            throw new errors.VantError('memory.importRows: not a memstruct@1 store (need { memstruct: 1, records: [...] })',
                { code: errors.CODES.MEMORY_INPUT_INVALID, retryable: false });
        }
        _checkWrite('memory:import');
        await this._ready;
        const targetBrain = this._brainName || this._getBrainName();
        return this._withMemoryLock(async () => {
            // Refresh fresh rows and force-load distrust rules under the lock:
            // import is additive and must keep peer rows, see a rule written by
            // another process, and never resurrect rows cleared before it ran.
            await this._refreshExperiencesFromDisk();
            const rules = await this._loadDistrustRules(true, targetBrain);
            let imported = 0;
            let skipped = 0;
            for (const record of store.records) {
                if (!record || typeof record.body !== 'string') { skipped++; continue; }
                let row;
                try { row = JSON.parse(record.body); } catch (e) { skipped++; continue; }
                if (!row || typeof row.type !== 'string') { skipped++; continue; }
                const name = typeof record.id === 'string' ? record.id.split('/').pop() : '';
                const id = name.replace(/\.md$/, '') || require('crypto').randomBytes(8).toString('hex');
                if (this.experiences.some((e) => e && e.id === id)) { skipped++; continue; }
                const exp = {
                    id,
                    type: row.type,
                    data: this.sanitizeData(row.data),
                    timestamp: Number(row.timestamp) || Number(record.createdAt) || Date.now(),
                    vector: await embed.generate(JSON.stringify(row.data))
                };
                if (row.taint) exp.taint = row.taint;
                if (row.quarantined === true || _isQuarantined(row.taint, rules)) exp.quarantined = true;
                if (row.distrust) exp.distrust = row.distrust;
                this.experiences.push(exp);
                imported++;
            }
            if (imported) {
                const cap = Number(this.maxExperiences) || 0;
                if (cap > 0 && this.experiences.length > cap) this.experiences = this.experiences.slice(-cap);
                this._reindex();
                await this._save({ merge: true });
            }
            return { imported, skipped, total: this.experiences.length };
        }, targetBrain);
    }

    // ==================== UTILITIES ====================

    /**
     * Get memory statistics
     * @returns {object} Stats
     */
    getStats() {
        const typeCounts = {};
        for (const [type, exps] of this.patterns) {
            typeCounts[type] = exps.length;
        }

        return {
            semantic: {
                total: this.experiences.length,
                types: typeCounts,
                capacity: this.maxExperiences
            },
            state: this._cache.size,
            categories: typeCounts,
            learn: this._learnDocCount(),
            // (round 33) null when the store loaded; the named failure when it
            // could not (an empty store and an unreadable one differ).
            loadError: this._loadError || null
        };
    }

    /**
     * Count documents in the learn store (memory learn / memory query).
     * (R3-F6, #193) `getStats()` used to report the in-process state cache
     * and semantic dict only - everything `memory learn` wrote was
     * invisible, so `vant memory list` showed `state:0 categories:{} `
     * right after a successful learn. Docs live as markdown under the
     * ACTIVE brain root (see learn(): brain.write(category, fileKey)), so
     * count non-empty .md categories there, excluding the module's own
     * bookkeeping trees (memory/state/geometry) that are not learn keys.
     * Best-effort: an unreadable brain reports learn: 0 rather than
     * throwing - stats must never be the thing that crashes the CLI.
     * @returns {number} learn-document count
     */
    _learnDocCount() {
        try {
            const fs = require('fs');
            const path = require('path');
            const b = require('./brain');
            // getBrainPath() resolves the ACTIVE brain's directory (the same
            // root learn() writes into via brain.write -> storage), so the
            // learn store = the category subdirs of that root.
            const root = path.resolve(b.getBrainPath());
            if (!fs.existsSync(root)) return 0;
            const { isSystemBrainDir } = require('./storage/brain');
            let count = 0;
            for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
                if (!entry.isDirectory()) continue;
                if (isSystemBrainDir(entry.name)) continue;
                let dir;
                try { dir = fs.readdirSync(path.join(root, entry.name)); } catch (e) { continue; }
                count += dir.filter(f => f.toLowerCase().endsWith('.md')).length;
            }
            return count;
        } catch (e) {
            return 0;
        }
    }

    /**
     * Clear all local memory stores this instance owns: semantic experiences,
     * persisted state rows, learned documents and the in-process caches.
     * System brain folders and geometric addresses stay untouched. A refused
     * persist is reported as persisted:false with errors; it never throws.
     * @returns {object} Result with counts and persisted verdict
     */
    async clear() {
        await this._ready; // a late load must not resurrect what was cleared
        _checkWrite('memory:clear');
        return this._withMemoryLock(async () => {
        const semantic = this.experiences.length;
        this.patterns.clear();
        this.experiences = [];
        this._cache.clear();
        const saved = await this._save();

        let persisted = saved.persisted !== false;
        const errors = [];
        if (!persisted) {
            errors.push({ store: 'semantic', code: saved.error || 'MEMORY_PERSIST_FAILED' });
        }

        let state = 0;
        let documents = 0;
        let b = null;
        try {
            b = require('./brain');
            const path = require('path');
            let root;
            if (this._brainName) {
                const resolved = b.resolveBrainPath(this._brainName);
                root = resolved && typeof resolved === 'object' ? resolved.path : resolved;
                // An explicit brain that had no directory before _save() may
                // still be unresolved if the save failed; resolve beside the
                // active brain instead of clearing the wrong brain.
                if (!root) root = path.join(path.dirname(b.getBrainPath()), this._brainName);
            } else {
                root = b.getBrainPath();
            }
            const storage = require('./storage');
            const bs = new storage.BrainStorage({ basePath: root });
            try {
                const clearedState = bs.clearCategory(STATE_CATEGORY);
                state = Number(clearedState && clearedState.deleted) || 0;
                if (clearedState && clearedState.errors && clearedState.errors.length) {
                    persisted = false;
                    errors.push({ store: 'state', errors: clearedState.errors });
                }
            } catch (e) {
                persisted = false;
                errors.push({ store: 'state', code: (e && e.code) || null, message: (e && e.message) || String(e) });
            }
            try {
                const clearedDocs = bs.clearLearnedDocs();
                documents = Number(clearedDocs && clearedDocs.deleted) || 0;
                if (clearedDocs && clearedDocs.errors && clearedDocs.errors.length) {
                    persisted = false;
                    errors.push({ store: 'documents', errors: clearedDocs.errors });
                }
            } catch (e) {
                persisted = false;
                errors.push({ store: 'documents', code: (e && e.code) || null, message: (e && e.message) || String(e) });
            }
        } catch (e) {
            persisted = false;
            errors.push({ store: 'storage', code: (e && e.code) || null, message: (e && e.message) || String(e) });
        }

        // Same-process readers must not keep serving rows or documents that
        // just left the disk through brain's load cache.
        try {
            if (b && typeof b.invalidateCache === 'function') b.invalidateCache();
            if (b && typeof b.invalidateCorpusCache === 'function') b.invalidateCorpusCache();
        } catch (e) { /* cache invalidation is best-effort; the disk wipe is the truth */ }

        const result = { cleared: true, persisted, semantic, state, documents };
        if (errors.length) result.errors = errors;
        this._emit('memory:cleared', { semantic, state, documents, persisted });
        this._auditLog('memory_clear', { semantic, state, documents, persisted });

        return result;
        }, this._brainName || this._getBrainName());
    }

    /**
     * Clear specific memory type
     * @param {string} type - Type to clear
     * @returns {object} Result
     */
    async clearType(type) {
        await this._ready;
        return this._withMemoryLock(async () => {
            if (type === 'semantic') {
                this.patterns.clear();
                this.experiences = [];
            } else if (type === 'state') {
                this._cache.clear();
            }

            const saved = await this._save();
            return { cleared: type, persisted: saved.persisted !== false };
        }, this._brainName || this._getBrainName());
    }
}

// Singleton instance
const memory = new Memory();

// ==================== MULTIBRAIN STACK SUPPORT ====================

/**
 * (round 33) The brain THIS process is reading and writing. Not always
 * brain.currentBrain(): a pinned process (VANT_BRAIN / state-store) resolves a
 * different name, and Memory._load() honours that resolver. Returning only the
 * module pointer made both stack helpers miss the very brain the process was
 * writing to.
 */
function _activeBrainName() {
    try {
        const name = memory._getBrainName();
        if (name) return name;
    } catch (e) { /* fall back to the module pointer */ }
    try {
        return require('./brain').currentBrain() || 'default';
    } catch (e) {
        return 'default';
    }
}

/**
 * (round 33) The stack to walk, including the active brain.
 *
 * A pinned brain is frequently NOT in brain.getStack() (the stack is the
 * persisted multi-brain list, while VANT_BRAIN pins the process), so walking
 * the stack alone answered "no memories" for the brain the caller had just
 * written to. De-duplicated, order preserved, active brain appended when it is
 * not already there.
 */
function _stackWithActive(brainMod, active) {
    let stack = [];
    try { stack = brainMod.getStack() || []; } catch (e) { stack = []; }
    if (active && !stack.includes(active)) stack = stack.concat([active]);
    return stack;
}

/**
 * Get stats across the stack.
 *
 * (round 33) This used to push each brain name and call the SINGLETON's
 * getStats() — but pushBrain() is a no-op for a name already on the stack, so
 * every row was the current brain's numbers, and `totalNeurons` summed a key
 * getStats() does not return (it has semantic.total, not neurons), so the
 * total was always 0. The semantic store is genuinely ONE process-wide
 * instance, loaded from the active brain at construction, so per-brain rows
 * here would be a fiction: multi-brain stacks now say so (`shared: true` +
 * a note, the round-27 cron/cache precedent) and the total is the real count.
 * A single-brain stack keeps the plain row.
 * @returns {Object} Combined stats
 */
function getStackStats() {
    const brain = require('./brain');
    const active = _activeBrainName();
    const stack = _stackWithActive(brain, active);
    const stats = memory.getStats();
    const note = 'the semantic store is ONE process-wide instance loaded from the active brain (' +
        active + '); this row is not a per-brain measurement';
    const results = {
        source: 'stack',
        brains: stack,
        activeBrain: active,
        totalNeurons: Number(stats.semantic && stats.semantic.total) || 0,
        byBrain: {}
    };

    for (const brainName of stack) {
        results.byBrain[brainName] = stack.length > 1
            ? { ...stats, shared: true, note }
            : stats;
    }

    return results;
}

/**
 * Find memories across every brain in the stack.
 *
 * (round 33) ASYNC now, and genuinely per brain: the old version pushed a
 * brain name (a no-op for a stacked name) and then tested `Array.isArray()` on
 * memory.find()'s PROMISE, so it could never return a hit — and it swallowed
 * every per-brain failure with no report. Each brain gets its own Memory
 * instance pinned to that brain (the store loads that brain's experiences
 * document), and a brain whose load failed is reported in `errors` instead of
 * being silently absent.
 *
 * The returned array carries two properties: `brains` (the walked stack) and
 * `errors` ([{ brain, error, code }]). JSON.stringify of the array ignores
 * them, so an array consumer is unaffected.
 *
 * @param {string} query - Query string
 * @param {Object} options - Options
 * @returns {Promise<Array>} Combined results
 */
async function findStack(query, options = {}) {
    const brain = require('./brain');
    const stack = _stackWithActive(brain, _activeBrainName());
    const results = [];
    const errors = [];

    for (const brainName of stack) {
        let scoped;
        try {
            scoped = new Memory({ brain: brainName });
        } catch (e) {
            errors.push({ brain: brainName, error: e && e.message ? e.message : String(e), code: (e && e.code) || null });
            continue;
        }
        await scoped._ready;
        if (scoped._loadError) {
            errors.push({ brain: brainName, error: scoped._loadError.message, code: scoped._loadError.code });
            continue;
        }
        try {
            const found = await scoped.find(query, options);
            for (const hit of found) {
                results.push({ ...hit, brain: brainName });
            }
        } catch (e) {
            // A refusal (capability/RLS) or a scoring failure: REPORT it. The
            // old catch discarded the brain and answered as if it were empty.
            errors.push({ brain: brainName, error: e && e.message ? e.message : String(e), code: (e && e.code) || null });
        }
    }

    results.brains = stack;
    results.errors = errors;
    return results;
}

// Export both class and instance
module.exports = {
    Memory,
    memory,

    // State persistence (used by Habitat)
    state: (key, value, opts) => memory.state(key, value, opts),
    recall: (key, opts) => memory.recall(key, opts),

    // (B0, #249) Per-note delete with tombstone residue
    forget: (key, opts) => memory.forget(key, opts),

    // (vant#627) Conflict resolution + the learn-document revision
    resolveConflict: (key, opts) => memory.resolveConflict(key, opts),
    stateRevision: (key, opts) => memory.stateRevision(key, opts),
    learnRev: (key, opts) => memory.learnRev(key, opts),
    // (T1192-VANT-0Q2WS) Recover checked learn writes interrupted by process death
    recover: (opts) => memory.recover(opts),

    // (pass 85) Composite key builder - the single source of truth for
    // where a scoped state row lands on disk (tests + tooling).
    stateKey: (ws, key) => memory._stateKey(key, ws),

    // Semantic memory
    remember: (type, data) => memory.remember(type, data),
    find: (query, opts) => memory.find(query, opts),

    // (vant#582) Provenance at rest: where a row came from, and the operator's
    // distrust rules + the memstruct round trip for semantic rows.
    provenance: (id, opts) => memory.provenance(id, opts),
    distrust: (pattern, opts) => memory.distrust(pattern, opts),
    exportRows: () => memory.exportRows(),
    importRows: (store) => memory.importRows(store),

    // Document memory
    learn: (key, content, opts) => memory.learn(key, content, opts),
    query: (key) => memory.query(key),

    // Geometric memory
    address: (data, opts) => memory.address(data, opts),
    geoStore: (barcode, data, opts) => memory.geoStore(barcode, data, opts),
    locate: (barcode) => memory.locate(barcode),

    // Utilities
    getStats: () => memory.getStats(),
    clear: () => memory.clear(),

    // (vant#637) clock-guard seams: the TTL decision asks the guard, and a pin
    // takes a fresh baseline through this door.
    _resetMemoryClockGuard,
    clockRefusals,

    // Duality - Brain-Geometry Bridge

    // Multibrain Stack
    getStackStats,
    findStack
};
