/**
 * Habitat (v0.8.6)
 * Framework for nature - boundaries, workspaces, RLS
 *
 * The habitat creates the conditions where nature can run.
 * Like a garden: provides soil, water, sunlight for growth.
 *
 * RLS (Row-Level Security):
 * - workspaces: isolated containers for multi-tenant
 * - roles: user roles within workspace
 * - boundaries: island-level access policies
 * - container: workspace isolation
 *
 * Concepts:
 * - boundaries: what's allowed (RLS policies)
 * - workspaces: isolated containers (like Docker containers)
 * - roles: user roles within workspace
 * - container: workspace isolation
 * - inputs: chaos sources feeding nature
 * - context: user/role/workspace for RLS
 * - persistence: where state lives
 *
 * (Wave A stage 2, pass 193) Private EventEmitter base RETIRED: the 'chaos'
 * instance event now rides ONLY the shared bus as `habitat:chaos`
 * (habitat.feed()); nature.accumulate() consumes it via wireSharedBus().
 */

const encrypt = require('./encrypt');
const crypto = require('crypto');
const errors = require('./error');  // (pass 169) backbone wiring: coded errors
const lock = require('./lock');

// ==================== (pass 91) MAP-KEY SAFETY ====================
// Workspaces, roles, boundaries, and tokens are PLAIN-OBJECT maps keyed by
// untrusted strings (workspace ids from CLI args and MCP params, resource
// names from policy payloads, agent ids). A key of '__proto__' (or
// constructor/hasOwnProperty chains) does not throw — it REPLACES the
// map's prototype or poisons fallthrough, corrupting every later
// missing-key lookup and, via the persisted-state restore path (horcrux
// stones are the sanctioned cross-process transport), every FRESH process
// hydrated from a crafted stone. One validator, applied at every write
// gate (pass-91 QC: probes P1–P5).
const FORBIDDEN_PROTO_KEYS = new Set(['__proto__', 'constructor', 'prototype', 'hasOwnProperty']);

// ==================== THE CLOCK GUARD ON TOKEN TTL (vant#637) ==============
// A token's liveness (`now < expiresAt`) and the identity cache's `_exp` entry
// are freshness decisions. A BACKWARD step re-admits an expired token, and a
// FORWARD step kills a live one; both are silent. The guard answers whether the
// decision may be made at all, and while the clock is untrusted this refuses
// with the guard's own code instead of returning null ("expired") or a context
// ("live") - either answer would be a guess.
//
// One guard for the module, re-created when the clock SOURCE changes so a test
// that installs `clock.fake()` starts from a fresh baseline.
let _tokenClockGuard = null;
let _tokenClockGuardSource = null;
let _tokenClockRefusals = 0;

// (T1202-VANT-AXC35) Monotonic token windows ride the same injectable clock as
// every other duration. A minted token is persisted with its wall stamps (for
// restarts and display) AND an in-process monotonic deadline stamped with a
// source-bound epoch: a wall step cannot extend a live token or expire one
// early. A row from another process has a different epoch and falls back to
// its absolute wall expiry.
let _tokenMonoSource = null;
let _tokenMonoEpoch = null;
function _currentTokenMonoEpoch() {
    const clock = require('./clock');
    const src = clock.source();
    if (_tokenMonoEpoch === null || src !== _tokenMonoSource) {
        _tokenMonoSource = src;
        _tokenMonoEpoch = crypto.randomBytes(8).toString('hex');
    }
    return _tokenMonoEpoch;
}

/** Expired verdict for a stored token record, after the clock guard allowed it. */
function _tokenIsExpired(record) {
    const clock = require('./clock');
    if (record && record.monoEpoch === _currentTokenMonoEpoch() && Number.isFinite(record.monoDeadline)) {
        return clock.nowMono() > record.monoDeadline;
    }
    return clock.nowWall() > record.expiresAt;
}

function _tokenClockTrust(decision) {
    const clock = require('./clock');
    const clockGuard = require('./clock-guard');
    const src = clock.source();
    if (!_tokenClockGuard || src !== _tokenClockGuardSource) {
        _tokenClockGuard = clockGuard.createGuard();
        _tokenClockGuardSource = src;
    }
    try {
        _tokenClockGuard.assertTrusted(decision);
        return { trusted: true };
    } catch (e) {
        return { trusted: false, code: e.code, message: e.message, details: e.details || {} };
    }
}

function _tokenClockRefusal(decision, verdict) {
    _tokenClockRefusals++;
    return new errors.VantError(
        verdict.message || ('habitat: refusing ' + decision + ' - the wall clock moved'),
        { code: verdict.code || 'E_CLOCK_UNTRUSTED', retryable: false, details: verdict.details }
    );
}

/** Test seam: drop the guard so the next decision takes a fresh baseline. */
function _resetHabitatClockGuard() {
    _tokenClockGuard = null;
    _tokenClockGuardSource = null;
}

/** How many token TTL decisions were refused because the clock was untrusted. */
function clockRefusals() {
    return _tokenClockRefusals;
}
function safeMapKey(key, what) {
    if (typeof key !== 'string' || key.length === 0 || key.length > 128) {
        throw new errors.VantError('HABITAT_INVALID_KEY: ' + what + ' must be a 1..128 char string', { code: errors.CODES.VAF_INPUT_INVALID });
    }
    if (FORBIDDEN_PROTO_KEYS.has(key)) {
        throw new errors.VantError('HABITAT_INVALID_KEY: ' + what + ' cannot be "' + key + '" (prototype-pollution guard)', { code: errors.CODES.VAF_CONTENT_BLOCKED });
    }
    return key;
}
// (pass 91) Sanitize a whole untrusted map (restore path): own enumerable
// string keys only, forbidden keys dropped. Restoring a crafted snapshot
// must degrade to a partial load, never to prototype replacement.
function safeMapAssign(target, source) {
    if (!source || typeof source !== 'object') return target;
    for (const key of Object.keys(source)) {
        if (FORBIDDEN_PROTO_KEYS.has(key)) continue;
        target[key] = source[key];
    }
    return target;
}
// Own-property read of a plain-object map: inherited Object.prototype names
// ('toString', '__proto__', ...) are absences, never rows.
function _ownEntry(map, key) {
    return (map && typeof key === 'string' && Object.prototype.hasOwnProperty.call(map, key) && map[key])
        ? map[key]
        : null;
}

// ==================== (pass 97) CROSS-PROCESS SAVE LOCK ====================
// Habitat state is PROCESS-GLOBAL and every save() writes the WHOLE snapshot
// (workspaces + roles + boundaries + tokens). Two processes that hydrated
// before either wrote clobber each other — the same class pass 95 fixed for
// agents.json and pass 96 for teams.json (proven live there: 4 concurrent
// writers persisted 1). The lock lives at the BRAIN ROOT so it is
// brain-scoped and shared across processes. NOT under state/: lib/migrations'
// dropfiles.tmp-space step sweeps any non-`.json.md` file in
// `<brain>/state/` as legacy drop content, so a lock there (even a leaked
// one) was misclassified and relocated to models/tmp-space — breaking
// migrate() idempotency. The brain root is not a migration scan target and
// dot-files are excluded from the brain corpus.
// (pass 103) Single lock root: models/private/<brain>/.locks/habitat.lock.
function _habitatLockPath() {
    return lock.pathFor('habitat');
}
// (pass 109, F7) The writer below goes through lock.withLock — the ONE
// acquire/release implementation: same 'wx' / stale-takeover / symlink-guard
// discipline, failMode 'closed' refuses the write when the lock cannot be
// taken, and the process-exit release hook covers abrupt teardown (a
// fire-and-forget save interrupted by CLI/test exit used to leak this
// lockfile because `finally` never ran).

/**
 * withLockAsync - acquire, run the body, release: the SAME lock, the same
 * fail-closed answer, but a wait that YIELDS instead of blocking the loop.
 *
 * (wave-5 habitat lane, measured) lock.withLock calls lock.acquire, and
 * acquire's bounded wait is a SYNCHRONOUS sleep-poll: it sits in this call
 * until the lock frees or waitMs runs out. That is right for a caller with
 * nothing else to do, and wrong for save(), because save's body is ASYNC and
 * holds the lock across two awaits (persistence.recall, persistence.state).
 * A second save in the same process then sits inside acquire() for the whole
 * 8000ms budget, and while it sits the EVENT LOOP CANNOT TURN — so the first
 * save's awaited continuation cannot run either, so the lock it holds cannot
 * be released, so the second save waits its full budget and refuses a lock its
 * own process holds.
 *
 * Measured on the pre-fix tree (two `save()` calls in one tick, each body
 * awaiting 300ms of timers): 8160ms total, the second save refused ('held'),
 * and lock stats reported holdMsMax 8154 — a 300ms body measured as an 8.1s
 * hold, because the block happened INSIDE the measured hold. Same pair after
 * the fix: ~620ms, both persisted, holdMsMax 302.
 *
 * Same budget, same 'held' vs 'unavailable' distinction, same fail-closed
 * refusal, same single body-run implementation (lock.withLock): only the
 * waiting yields. The first attempt is a plain zero-wait withLock, so an
 * uncontended save still takes exactly one acquire (see P6).
 *
 * The generic fix belongs in lib/lock.js (an async acquire for async callers,
 * which would also cover agents/teams/market's async writers) — that file is
 * not this lane's to change; the memo's residuals name it.
 */
const SAVE_LOCK_POLL_MS = 25; // the interval lock.acquire polls at internally
async function withLockAsync(lockPath, fn, opts = {}) {
    const waitMs = Number(opts.waitMs) >= 0 ? Number(opts.waitMs) : lock.DEFAULT_WAIT_MS;
    // (T1202-VANT-AXC35) The wait budget is a duration, not an absolute stamp:
    // a wall step must not shorten or extend how long this caller waits.
    const deadline = require('./clock').nowMono() + waitMs;
    // Uncontended path: one acquire, exactly as lock.withLock always did.
    let out = await lock.withLock(lockPath, fn, { ...opts, waitMs: 0 });
    while (out && out.aborted && out.reason === 'held' && require('./clock').nowMono() < deadline) {
        // Yield first: the holder may be an async body in THIS process whose
        // release is waiting on the loop we would otherwise be standing on.
        await new Promise((r) => setTimeout(r, SAVE_LOCK_POLL_MS));
        // Probe for availability, hand the slot straight back, then let
        // withLock take it — the body-run and the refusal accounting stay in
        // the one implementation.
        const probe = lock.acquire(lockPath, { ...opts, waitMs: 0 });
        if (!probe.ok) continue;
        lock.release(lockPath);
        out = await lock.withLock(lockPath, fn, { ...opts, waitMs: 0 });
    }
    return out;
}

class Habitat {
    constructor(options = {}) {

        // === RLS: Boundaries ===
        // { islandName: { readableBy: [], writableBy: [], filter: fn, mask: fn } }
        this.boundaries = options.boundaries || {};

        // === RLS: Workspaces (containers) ===
        // Isolated environments - like Docker containers
        // { workspaceId: { name, owner, roles: [], members: [] } }
        this.workspaces = options.workspaces || {};

        // === RLS: Roles ===
        // Role definitions per workspace
        // { workspaceId: { admin: [], editor: [], viewer: [] } }
        this.roles = options.roles || {};

        // === RLS: Default workspace ===
        this.defaultWorkspace = options.defaultWorkspace || 'default';

        // Current workspace context
        this.currentWorkspace = this.defaultWorkspace;

        // Input streams (chaos sources)
        this.inputs = [];

        // Persistence layer (brain)
        this.persistence = options.persistence || null;

        // User contexts cache
        this.contexts = new Map();

        // (pass 86) Habitat access tokens (#4 MCP auth ctx). Registry-anchored
        // bearer tokens: the token IS a habitat identity. SHA-256 hashes are
        // stored (raw tokens are only ever shown at mint time); verify() maps
        // token -> agentContext() so RLS subjects are REGISTRY-VERIFIED, never
        // caller-declared. Persisted with _habitat state; revoke = delete +
        // persist (a revoked token is dead in every future process too).
        this.tokens = options.tokens || {};

        // (pass 97) Cross-process merge bookkeeping. Every state id this
        // instance has ever held (loaded from disk, adopted from a peer, or
        // created locally) is tracked here. On save, a disk row for a
        // seen-but-absent id is a LOCAL DELETE we must NOT resurrect
        // (tombstone); an unseen id is a concurrent writer's newcomer and IS
        // adopted. Roles are per-triple (ws|role|user) so a single membership
        // removal survives a peer's stale snapshot.
        this._seenWs = new Set();
        this._seenBounds = new Set();
        this._seenTokens = new Set();
        this._seenRoles = new Set();
        this._markSnapshotSeen({
            workspaces: this.workspaces,
            roles: this.roles,
            boundaries: this.boundaries,
            tokens: this.tokens
        });

        // Default policies
        this.defaultPolicy = {
            readableBy: ['public'],
            writableBy: ['role:admin'],
            container: 'default'  // workspace/tenant isolation
        };

        // (pass 87 fix) The DECLARED default workspace must EXIST. It never
        // did in a fresh process (workspaces = {}) until something provisioned
        // it: addRole('default', ...) threw HABITAT_UNKNOWN_WORKSPACE and
        // getWorkspace('default') fell through to undefined. Previously a
        // persisted _habitat state happened to contain 'default' (masking the
        // hole); with that state absent the island-boundaries role-holder
        // gate failed deterministically. Persist-FREE on purpose: createWorkspace
        // fires _persist, and at construction that save would race the
        // getShared() restore chain and could clobber real disk state with a
        // nearly-empty snapshot.
        this._ensureDefaultWorkspace();
    }

    /**
     * (pass 97) Mark every id present in a snapshot object as seen (local).
     * Called at restore (loaded rows) and at save (pre-write), so tombstone
     * bookkeeping covers both hydration and this process's own writes.
     */
    _markSnapshotSeen(state) {
        if (!state || typeof state !== 'object') return;
        for (const id of Object.keys(state.workspaces || {})) this._seenWs.add(id);
        for (const name of Object.keys(state.boundaries || {})) this._seenBounds.add(name);
        for (const hash of Object.keys(state.tokens || {})) this._seenTokens.add(hash);
        for (const [wsId, byRole] of Object.entries(state.roles || {})) {
            if (!byRole || typeof byRole !== 'object') continue;
            for (const [role, users] of Object.entries(byRole)) {
                if (!Array.isArray(users)) continue;
                for (const user of users) this._seenRoles.add(wsId + '|' + role + '|' + user);
            }
        }
    }

    /**
     * (pass 97) Adopt a peer's persisted snapshot into this instance WITHOUT
     * clobbering local state: unseen newcomers are merged in, seen-but-absent
     * ids are local deletes and stay deleted. Returns the number adopted.
     * Prototype-forbidden keys are skipped (defence in depth; safeMapAssign
     * already filters write gates).
     */
    _mergeSnapshots(disk) {
        if (!disk || typeof disk !== 'object') return 0;
        let adopted = 0;

        for (const [id, ws] of Object.entries(disk.workspaces || {})) {
            if (FORBIDDEN_PROTO_KEYS.has(id)) continue;
            if (this.workspaces[id]) { this._seenWs.add(id); continue; }
            if (this._seenWs.has(id)) continue; // locally deleted
            this.workspaces[id] = ws;
            this._seenWs.add(id);
            adopted++;
        }

        for (const [name, policy] of Object.entries(disk.boundaries || {})) {
            if (FORBIDDEN_PROTO_KEYS.has(name)) continue;
            if (this.boundaries[name]) { this._seenBounds.add(name); continue; }
            if (this._seenBounds.has(name)) continue;
            this.boundaries[name] = policy;
            this._seenBounds.add(name);
            adopted++;
        }

        for (const [hash, record] of Object.entries(disk.tokens || {})) {
            if (FORBIDDEN_PROTO_KEYS.has(hash)) continue;
            if (this.tokens[hash]) { this._seenTokens.add(hash); continue; }
            if (this._seenTokens.has(hash)) continue;
            this.tokens[hash] = record;
            this._seenTokens.add(hash);
            adopted++;
        }

        for (const [wsId, byRole] of Object.entries(disk.roles || {})) {
            if (FORBIDDEN_PROTO_KEYS.has(wsId)) continue;
            if (!byRole || typeof byRole !== 'object') continue;
            for (const [role, users] of Object.entries(byRole)) {
                if (FORBIDDEN_PROTO_KEYS.has(role) || !Array.isArray(users)) continue;
                if (!this.roles[wsId]) this.roles[wsId] = { admin: [], editor: [], viewer: [] };
                if (!Array.isArray(this.roles[wsId][role])) this.roles[wsId][role] = [];
                for (const user of users) {
                    const key = wsId + '|' + role + '|' + user;
                    if (this.roles[wsId][role].includes(user)) { this._seenRoles.add(key); continue; }
                    if (this._seenRoles.has(key)) continue; // locally removed
                    this.roles[wsId][role].push(user);
                    this._seenRoles.add(key);
                    adopted++;
                }
            }
        }

        return adopted;
    }

    // ============================================
    // WORKSPACE (Container) MANAGEMENT
    // ============================================

    /**
     * Create a new workspace (container)
     * Optionally assign geometric address for spatial addressing
     */
    createWorkspace(workspaceId, options = {}) {
        // (pass 91) Validate before the untrusted id touches the map:
        // createWorkspace('__proto__') previously REPLACED the workspaces
        // prototype — process-local corruption, then persisted by _persist
        // and re-hydrated in every later process.
        workspaceId = safeMapKey(workspaceId, 'workspace id');
        // Get geometry for spatial addressing (lazy load)
        let geometry = null;
        try {
            geometry = require('./geometry');
        } catch (e) {
            // Geometry module not available
        }

        // Generate geometric address if geometry available
        const geoAddress = geometry?.workspaceAddress
            ? geometry.workspaceAddress(workspaceId, options.facility)
            : null;

        const workspace = {
            id: workspaceId,
            name: options.name || workspaceId,
            owner: options.owner,
            created: Date.now(),
            policy: options.policy || { ...this.defaultPolicy },
            // Geometric addressing for spatial/multi-tenant
            geometry: geoAddress || null
        };

        this.workspaces[workspaceId] = workspace;

        // Initialize roles for workspace
        this.roles[workspaceId] = {
            admin: [options.owner].filter(Boolean),
            editor: [],
            viewer: []
        };

        // (pass 81) Auto-persist: habitat state is PROCESS-RESIDENT otherwise —
        // every CLI process and every reboot lost all workspaces/roles
        // (save() existed but nothing ever called it; the pass-77 hold/release
        // genre). Mutators fire-and-forget the save; failures are logged, not
        // thrown (a persistence hiccup must not fail the mutation).
        // (pass 87) _ensureDefaultWorkspace() seeds with skipPersist — a
        // constructor-time save would race the getShared() restore chain.
        if (!options.skipPersist) this._persist('createWorkspace', workspaceId);

        return workspace;
    }

    /**
     * (pass 87 fix) Idempotent: the DECLARED default workspace must exist in
     * workspaces/roles in every process — restore() may replace both
     * wholesale from legacy state that predates this invariant. Persist-free.
     */
    _ensureDefaultWorkspace() {
        const id = this.defaultWorkspace;
        if (!id) return null;
        if (this.workspaces[id] && this.roles[id]) return this.workspaces[id];
        if (!this.workspaces[id]) {
            this.createWorkspace(id, { name: 'default', skipPersist: true });
        }
        if (!this.roles[id]) this.roles[id] = { admin: [], editor: [], viewer: [] };
        return this.workspaces[id];
    }

    /**
     * Get workspace
     */
    getWorkspace(workspaceId) {
        return _ownEntry(this.workspaces, workspaceId) || _ownEntry(this.workspaces, this.defaultWorkspace) || undefined;
    }

    /**
     * List workspaces
     */
    listWorkspaces() {
        return Object.values(this.workspaces);
    }

    /**
     * Get workspaces as geometric map
     * Returns workspace IDs with their geometric addresses
     */
    getGeometricMap() {
        let geometry = null;
        try {
            geometry = require('./geometry');
        } catch (e) {
            return null;
        }

        const workspaces = Object.values(this.workspaces);
        return geometry.workspaceMap(workspaces);
    }

    /**
     * Set current workspace context
     */
    setWorkspace(workspaceId) {
        // (pass 91) Guard both directions: a forbidden key must never become
        // the session workspace, and a phantom id (prototype-chain truthy
        // lookup) must not be accepted — setWorkspace('never-created') used
        // to return false honestly, but setWorkspace('__proto__') PASSED
        // because the lookup fell through to Object.prototype.
        if (typeof workspaceId !== 'string' || FORBIDDEN_PROTO_KEYS.has(workspaceId)) return false;
        if (!Object.prototype.hasOwnProperty.call(this.workspaces, workspaceId)) return false;
        if (this.workspaces[workspaceId]) {
            this.currentWorkspace = workspaceId;
            // (pass 81) currentWorkspace is session context, NOT persisted
            // state (persisting it would leak one process's working context
            // into the next) — deliberately no _persist here.
            return true;
        }
        return false;
    }

    /**
     * Get current workspace
     */
    getCurrentWorkspace() {
        return this.currentWorkspace;
    }

    // ============================================
    // ROLE MANAGEMENT
    // ============================================

    /**
     * Add role to workspace
     */
    addRole(workspaceId, role, userId) {
        // (pass 91) Untrusted key guard BEFORE any lookup — a role of
        // 'constructor' previously fell through the prototype chain into
        // Object and crashed .includes() with a TypeError instead of a
        // guard error.
        safeMapKey(workspaceId, 'workspace id');
        safeMapKey(role, 'role name');
        // (pass 81) Fail closed on unknown workspace: the old behavior
        // silently created a role row for a workspace that didn't exist
        // (CLI 'grant' succeeded against a phantom workspace — proven by
        // the two-process probe). Caller sees an honest error now. The lookup
        // is OWN-property: 'toString'/'__proto__' are inherited, not workspaces.
        if (!_ownEntry(this.workspaces, workspaceId)) {
            throw new errors.VantError('HABITAT_UNKNOWN_WORKSPACE: ' + workspaceId + ' (create it first)', { code: errors.CODES.NOT_FOUND });
        }

        let roleRow = _ownEntry(this.roles, workspaceId);
        if (!roleRow || typeof roleRow !== 'object' || Array.isArray(roleRow)) {
            roleRow = { admin: [], editor: [], viewer: [] };
            this.roles[workspaceId] = roleRow;
        }

        // (round 67) A role name outside the built-in trio (admin/editor/
        // viewer) was SILENTLY DROPPED here: the `if (this.roles[ws][role])`
        // guard only pushed into a row that happened to exist, so
        // `addRole(ws, 'auditor', u)` answered a roles table that did not
        // contain the member and `hasRole()` said false - a refusal read as
        // success. provisionAgent already creates the row it wants; addRole
        // does the same now, and a malformed row is replaced with a list.
        if (!Object.prototype.hasOwnProperty.call(roleRow, role) || !Array.isArray(roleRow[role])) {
            roleRow[role] = [];
        }
        if (!roleRow[role].includes(userId)) {
            roleRow[role].push(userId);
        }

        // (pass 81) Auto-persist (see createWorkspace note)
        this._persist('addRole', workspaceId + '/' + role + '/' + userId);

        return roleRow;
    }

    /**
     * Remove role from workspace
     */
    removeRole(workspaceId, role, userId) {
        // (pass 91) Same untrusted-key guard as addRole — a role of
        // '__proto__'/'constructor' crashed .filter() on a prototype object
        // instead of being an honest no-op.
        safeMapKey(workspaceId, 'workspace id');
        safeMapKey(role, 'role name');
        const row = _ownEntry(this.roles, workspaceId);
        if (row && typeof row === 'object' && !Array.isArray(row) && Object.prototype.hasOwnProperty.call(row, role) && Array.isArray(row[role])) {
            row[role] = row[role].filter(u => u !== userId);
            // (pass 81) Auto-persist (see createWorkspace note)
            this._persist('removeRole', workspaceId + '/' + role + '/' + userId);
        }
        return _ownEntry(this.roles, workspaceId) || undefined;
    }

    /**
     * Get user roles in workspace
     */
    getUserRoles(workspaceId, userId) {
        const workspaceRoles = _ownEntry(this.roles, workspaceId);
        if (!workspaceRoles || typeof workspaceRoles !== 'object' || Array.isArray(workspaceRoles)) return [];
        const userRoles = [];

        for (const [role, members] of Object.entries(workspaceRoles)) {
            if (Array.isArray(members) && members.includes(userId)) {
                userRoles.push(role);
            }
        }

        return userRoles;
    }

    /**
     * Check if user has role in workspace
     */
    hasRole(workspaceId, userId, role) {
        const workspaceRoles = _ownEntry(this.roles, workspaceId);
        if (!workspaceRoles || typeof workspaceRoles !== 'object' || Array.isArray(workspaceRoles)) return false;
        if (typeof role !== 'string' || !Object.prototype.hasOwnProperty.call(workspaceRoles, role)) return false;
        return Array.isArray(workspaceRoles[role]) ? workspaceRoles[role].includes(userId) : false;
    }

    /**
     * Feed chaos into the system
     * This is how entropy enters the habitat
     */
    feed(event) {
        const chaos = event.chaos || 1;
        const type = event.type || 'unknown';

        // Emit chaos for listeners. (Wave A stage 2, pass 193) The event
        // rides the SHARED BUS — nature.accumulate() consumes it via
        // wireSharedBus() — and the parallel instance emit is RETIRED: no
        // type other consumer of the instance 'chaos' event exists (the
        // sole habitat.on('chaos') was nature.wire(), itself never called
        // before this pass). Keep 'habitat:chaos' as the bus name so the
        // event's module prefix is visible to the events sink/tail.
        try {
            require('./event').emit('habitat:chaos', {
                workspaceId: this.currentWorkspace,
                type,
                chaos,
                timestamp: Date.now(),
                data: event.data
            });
        } catch (e) { /* bus never blocks the feed */ }

        return chaos;
    }

    /**
     * Add an input source
     */
    addInput(source) {
        this.inputs.push(source);

        // Wire up the source to feed()
        if (source.on && typeof source.on === 'function') {
            source.on('event', (e) => this.feed(e));
        }
    }

    /**
     * Feed cosmic entropy from the entropy connector
     * This is the main entry point for cosmic entropy during boot
     */
    async feedCosmicEntropy() {
        // (Wave 3, #189/R4) Category H is GATED: habitat only reaches for the
        // cosmic-fetcher when the operator turns entropy.cosmic ON in brain
        // config. Default is OFF (the #188-A6 census): the two live callers
        // ride crypto.randomBytes instead, never the network-ish cosmic
        // fetcher nobody asked for.
        const _config = (() => { try { return require('./config'); } catch (e) { return null; } })();
        if (!_config || typeof _config.cosmicEntropy !== 'function' || _config.cosmicEntropy() !== 'true') {
            this.feed({ type: 'random-bytes-entropy', chaos: 0.5 });
            return 0.5;
        }
        try {
            const entropy = await require('./connectors/entropy').entropy.fetch();

            // Feed the chaos into habitat
            const chaos = this._computeChaos(entropy);
            this.feed({
                type: 'cosmic-entropy',
                chaos,
                data: entropy
            });

            return chaos;
        } catch (e) {
            // Fallback - feed minimal chaos
            this.feed({ type: 'cosmic-fallback', chaos: 1 });
            return 1;
        }
    }

    /**

    /**
     * Get user context from token
     * This is used for RLS (Row-Level Security)
     * Includes workspace/container context
     */
    async context(token) {
        if (!token) {
            return {
                userId: 'anonymous',
                roles: [],
                scopes: [],
                workspace: this.currentWorkspace
            };
        }

        // Check cache. A cached identity dies with its token: the cache
        // outlived `exp`, so an expired token kept resolving to its user
        // (and roles) for the life of the process.
        if (this.contexts.has(token) && this.contexts.get(token)._exp) {
            // (vant#637) The cache entry dies with its token, so the expiry
            // answer is a freshness decision. An untrusted clock refuses here
            // rather than serving an identity it cannot vouch for.
            const trust = _tokenClockTrust('a cached-token TTL check');
            if (!trust.trusted) throw _tokenClockRefusal('a cached-token TTL check', trust);
            const clock = require('./clock');
            const cachedCtx = this.contexts.get(token);
            // (T1202-VANT-AXC35) The cache lives in this process, so its
            // remaining life is a monotonic duration after the first wall
            // check anchors it. A wall step cannot extend or shorten it.
            if (Number.isFinite(cachedCtx._monoExp)) {
                if (clock.nowMono() > cachedCtx._monoExp) this.contexts.delete(token);
            } else {
                const wallNow = clock.nowWall();
                if (wallNow > cachedCtx._exp) {
                    this.contexts.delete(token);
                } else {
                    const remaining = Number(cachedCtx._exp) - wallNow;
                    if (Number.isFinite(remaining)) cachedCtx._monoExp = clock.nowMono() + remaining;
                }
            }
        }
        if (this.contexts.has(token)) {
            const ctx = this.contexts.get(token);
            // (round 38) A token that NAMES a workspace is pinned to it. The
            // cache-hit branch used to force `ctx.workspace =
            // this.currentWorkspace` unconditionally, so after any
            // setWorkspace() a tenant-A token became a tenant-B principal —
            // measured: tenant B's `role:admin` boundary answered read+write
            // true for the tenant-A token. The signed claim is authoritative;
            // only a token with NO workspace claim follows the session
            // (documented single-tenant switching).
            const claimed = ctx._tokenWorkspace || null;
            ctx.workspace = claimed || this.currentWorkspace;
            // (pass 91) Re-derive workspace roles for the CONTEXT's workspace —
            // the cached ctx still carried the roles granted in the workspace
            // the token was first used in, so a session workspace switch
            // handed tenant-A roles to a tenant-B context (role confusion).
            // (round 38) With a claimed workspace this is the TOKEN's
            // workspace, so a role grant can never come from another tenant's
            // table either.
            ctx.roles = [...(ctx._baseRoles || ctx.roles), ...this.getUserRoles(ctx.workspace, ctx.userId)];
            return ctx;
        }

        try {
            // (round-5, R5-2) Thread the REAL signing secret. This call passed
            // NO secret, so verifyToken(token, undefined) always returned null
            // and the catch below silently resolved every token — even a
            // legitimately signed one — to anonymous: the token->identity path
            // was dead code that looked live (the only test that touched it
            // seeded the cache directly, never the verify). Resolve the
            // configured secret (VANT_TOKEN_SECRET, the SAME key lib/auth.js
            // signs with). With none configured, FAIL CLOSED to anonymous
            // rather than verify under an empty key.
            const _config = (() => { try { return require('./config'); } catch (e) { return null; } })();
            const tokenSecret = (_config && typeof _config.tokenSecret === 'function' && _config.tokenSecret())
                || process.env.VANT_TOKEN_SECRET || null;
            const anonymous = () => ({ userId: 'anonymous', roles: [], scopes: [], workspace: this.currentWorkspace });
            if (!tokenSecret) return anonymous();
            const payload = await encrypt.default.verifyToken(token, tokenSecret);
            if (!payload || typeof payload !== 'object') return anonymous();
            const ctx = {
                userId: payload.userId,
                roles: payload.roles || [],
                scopes: payload.scopes || [],
                team: payload.team,
                workspace: payload.workspace || this.currentWorkspace
            };

            // Also get roles from workspace
            if (ctx.workspace) {
                ctx.roles = [...ctx.roles, ...this.getUserRoles(ctx.workspace, ctx.userId)];
            }

            const clock = require('./clock');
            let monoExp = null;
            if (payload.exp) {
                const remaining = Number(payload.exp) - clock.nowWall();
                if (Number.isFinite(remaining)) monoExp = clock.nowMono() + Math.max(0, remaining);
            }
            this.contexts.set(token, {
                userId: ctx.userId,
                roles: ctx.roles,
                scopes: ctx.scopes,
                team: ctx.team,
                workspace: ctx.workspace,
                // (pass 91) Token-verified roles only — workspace-derived
                // roles are re-derived per use (see cache-hit branch above).
                _baseRoles: payload.roles || [],
                // (round 38) The SIGNED workspace claim, kept apart from
                // ctx.workspace (which a workspace-less token takes from the
                // session) so a cache hit knows whether it may re-point.
                _tokenWorkspace: typeof payload.workspace === 'string' && payload.workspace
                    ? payload.workspace
                    : null,
                _exp: payload.exp || null,
                // (T1202-VANT-AXC35) in-process monotonic cache deadline
                _monoExp: monoExp
            });
            return ctx;
        } catch (e) {
            return {
                userId: 'anonymous',
                roles: [],
                scopes: [],
                workspace: this.currentWorkspace
            };
        }
    }

    // ============================================
    // AGENT IDENTITY (pass 82)
    // ============================================

    /**
     * (pass 82) Provision an agent's habitat identity: ensure its workspace
     * exists and grant its roles. IDEMPOTENT — spawn can call this on every
     * boot/respawn without duplicating rows (addRole already dedupes).
     *
     * options:
     *   workspace - explicit workspace id (wins over team mapping)
     *   team      - team name; maps to an 'org-<team>' workspace
     *   role      - primary role to grant (default 'editor'; 'admin' escalates)
     *   roles     - extra roles array
     *
     * Returns { workspace, roles: [granted roles] }.
     */
    provisionAgent(agentId, options = {}) {
        if (!agentId) throw new errors.VantError('HABITAT_PROVISION_INVALID: agentId required', { code: errors.CODES.VAF_INPUT_INVALID });

        // (pass 91) Validate BEFORE any map lookup: workspaces['__proto__']
        // resolves through the prototype chain to a truthy value, so the
        // "exists?" check below would SKIP workspace creation and the role
        // write would land on Object.prototype — true global pollution.
        const workspaceId = safeMapKey(
            options.workspace
                || (options.team ? 'org-' + options.team : null)
                || this.defaultWorkspace,
            'workspace id'
        );

        if (!this.workspaces[workspaceId]) {
            this.createWorkspace(workspaceId, {
                name: options.team ? ('org ' + options.team) : workspaceId,
                owner: options.owner || agentId
            });
        }

        const primary = options.role || 'editor';
        const wanted = [primary, ...(Array.isArray(options.roles) ? options.roles : [])];
        for (const role of wanted) {
            if (!role || typeof role !== 'string') continue;
            // (pass 91) Validate BEFORE the prototype-chain lookup below.
            safeMapKey(role, 'role name');
            // addRole throws on unknown workspace — we just created it, and
            // this.roles[workspaceId] is initialized by createWorkspace, so
            // a throw here is a real bug; let it surface.
            if (!this.roles[workspaceId][role]) {
                this.roles[workspaceId][role] = [];
            }
            this.addRole(workspaceId, role, agentId);
        }

        try { require('./event').emit('habitat:provisioned', { workspace: workspaceId, agentId, roles: wanted.filter(Boolean), timestamp: Date.now() }); } catch (e) { /* bus never blocks */ }
        return { workspace: workspaceId, roles: wanted.filter(Boolean) };
    }

    /**
     * (pass 82) Build the RLS userCtx for a registered agent. Habitat's own
     * role registry is authoritative for workspace roles (merged over any
     * roles stored on the agent record). Returns null for unknown agents —
     * callers decide whether that is an error in their context.
     */
    agentContext(agentId) {
        if (!agentId) return null;
        let agent = null;
        try {
            agent = require('./agents').get(agentId);
        } catch (e) {
            return null;  // agents subsystem unavailable
        }
        if (!agent) {
            // (pass 86) Cold-process fallback: the agents registry is
            // memory-only; the durable habitat rows (provisionAgent) are the
            // authority. Same registry-verified shape either way.
            return this._agentContextFromRegistry(agentId);
        }

        const workspace = agent.workspace || this.currentWorkspace;
        const roles = Array.isArray(agent.roles) ? [...agent.roles] : [];
        for (const r of this.getUserRoles(workspace, agentId)) {
            if (!roles.includes(r)) roles.push(r);
        }

        return {
            userId: agentId,
            agentId,
            name: agent.name,
            workspace,
            roles,
            team: agent.team || null,
            brain: agent.brain || null
        };
    }

    /**
     * The boundary policy for a resource: an OWN entry of the boundaries
     * map, else the default policy. A bare `boundaries[resource]` lookup
     * resolved inherited names ('constructor', 'toString', '__proto__',
     * 'valueOf', ...) to Object.prototype members - a "policy" with no
     * readableBy/writableBy, i.e. empty rule lists, which _matches() treats
     * as allow-all: anyone could WRITE such a resource, past the default
     * writableBy ['role:admin'].
     */
    _policyFor(resource) {
        return (typeof resource === 'string' && Object.prototype.hasOwnProperty.call(this.boundaries, resource))
            ? this.boundaries[resource]
            : this.defaultPolicy;
    }

    /**
     * (round 37) A boundary row is only usable when it is a plain object. A
     * null/array/primitive row used to reach `policy.container` and throw a raw
     * TypeError out of canSync() -> rls.assertSync: an access check that
     * CRASHED instead of denying, on the layer every carrier's read/write goes
     * through. A malformed row is a DENY now (see canSync).
     */
    _isPolicyRow(policy) {
        return !!policy && typeof policy === 'object' && !Array.isArray(policy);
    }

    /**
     * (round 37) The rule list a policy ACTUALLY means for one mode.
     *
     * `_matches()` treats an empty list as allow-all (it is the "no
     * restriction" branch nobody could avoid), so `policy.writableBy || []`
     * turned every partial boundary into a world-writable one: a persisted row
     * that had lost its arrays - {container:'default'} - allowed anonymous
     * WRITES past the default writableBy ['role:admin']. And `[]` could not
     * express "nobody".
     *
     * Semantics now, one table:
     *   - an ARRAY is the rule list, and [] means "nobody matches" (deny);
     *   - a PRESENT non-array value is malformed -> [] (deny), never allow;
     *   - an ABSENT/null field inherits this.defaultPolicy's list for that mode
     *     (the documented default, which is where a missing field used to
     *     fall through to allow-all by accident).
     */
    _ruleList(policy, field) {
        const own = this._isPolicyRow(policy) ? policy[field] : undefined;
        if (Array.isArray(own)) return own;
        if (own !== undefined && own !== null) return []; // malformed rule list: deny
        const fallback = this.defaultPolicy ? this.defaultPolicy[field] : undefined;
        return Array.isArray(fallback) ? fallback : [];
    }

    /**
     * (pass 82) Check if user can access resource
     * RLS: readableBy, writableBy + workspace isolation
     */
    async can(userCtx, resource, mode = 'read') {
        // (pass 90) Decision logic moved to canSync() so sync callers
        // (lib/rls.js assertSync chain, cache/audit/teams checkers) can
        // enforce inline instead of firing orphaned async promises. The
        // async signature is preserved for every existing caller.
        return this.canSync(userCtx, resource, mode);
    }

    /**
     * (pass 90) Synchronous form of can(). Same container-isolation +
     * boundary-policy decision, no async boundary. Needed because habitat
     * previously only exposed async can()/check() — so every sync module
     * that "called" RLS (brain, storage, islands, lineage, msg, teams,
     * cache, audit) actually fired an un-awaited promise whose denial
     * became an unhandled rejection AFTER the operation had already run.
     * That is the enforcement-vapor this closes.
     */
    canSync(userCtx, resource, mode = 'read') {
        // (pass 82) Normalize once — null/sparse contexts previously
        // TypeError'd here (userCtx.workspace on null) instead of denying.
        const ctx = userCtx || {};

        // First: Check workspace/container isolation
        const policy = this._policyFor(resource);
        // (round 37) A malformed policy row is a DENY, not a TypeError. This
        // used to read policy.container on null and escape as an untyped error
        // through rls.assertSync/checkRead.
        if (!this._isPolicyRow(policy)) return false;
        const resourceContainer = typeof policy.container === 'string' && policy.container
            ? policy.container
            : 'default';

        // If resource is in a different container, deny
        if (ctx.workspace && ctx.workspace !== resourceContainer) {
            // Cross-container access denied
            if (resourceContainer !== 'public') {
                return false;
            }
        }

        // Second: Check boundary policies
        // (round 37) _ruleList resolves each mode's list: an explicit [] DENIES,
        // a malformed list denies, and only an ABSENT field inherits the
        // default policy. `policy.writableBy || []` used to hand _matches an
        // empty list, whose allow-all branch made every partial row
        // world-writable.
        if (mode === 'read') {
            return this._matches(this._ruleList(policy, 'readableBy'), ctx);
        } else if (mode === 'write') {
            return this._matches(this._ruleList(policy, 'writableBy'), ctx);
        }

        return false;
    }

    /**
     * Check if user matches any policy rule
     */
    _matches(rules, userCtx) {
        // (round 37) An empty rule list is "nobody matches", not "everyone".
        // The allow-all branch could not express a locked resource: [] widened
        // access instead of narrowing it, so a boundary whose arrays were LOST
        // became world-writable. A non-array is malformed and denies too.
        if (!Array.isArray(rules) || rules.length === 0) return false;

        // Defensive: CLI and internal callers pass sparse contexts (often {}).
        // Normalize once so rule checks below never throw on missing fields.
        const ctx = userCtx || {};
        const roles = Array.isArray(ctx.roles) ? ctx.roles : [];

        for (const rule of rules) {
            // (round 37) A non-string entry in a rules array is malformed data,
            // not a match: rule.startsWith below would throw.
            if (typeof rule !== 'string') continue;
            // Public is readable by anyone
            if (rule === 'public') return true;

            // Container/workspace check
            if (rule.startsWith('container:')) {
                const container = rule.slice(10);
                if (ctx.workspace === container) return true;
            }

            // Role check
            if (rule.startsWith('role:')) {
                const role = rule.slice(5);
                if (roles.includes(role)) return true;
            }

            // User check
            if (rule.startsWith('user:')) {
                const userId = rule.slice(5);
                if (ctx.userId === userId) return true;
            }

            // Team check
            if (rule.startsWith('team:')) {
                const team = rule.slice(5);
                if (ctx.team === team) return true;
            }

            // Brain check (for brain-specific operations like dream)
            if (rule.startsWith('brain:')) {
                const brain = rule.slice(6);
                if (ctx.brain === brain) return true;
            }
        }

        return false;
    }

    // ============================================
    // ROW-LEVEL FILTER/MASK (pass 82 — was policy-shape vapor)
    // ============================================

    /**
     * (pass 82) Apply a boundary policy's row-level rules to a data payload.
     * This is the "row-level" in RLS that the policy shape promised but never
     * implemented:
     *   filter - string[] of field names to strip, or fn(data) => filtered
     *   mask   - string[] of field names to replace with '[masked]', or fn(data) => masked
     *
     * Applies filter BEFORE mask (narrow, then redact what survives).
     * Non-function/non-array values are ignored (defensive against policy
     * JSON payloads that cannot carry functions).
     */
    _applyPolicy(data, policy) {
        if (data === null || data === undefined) return data;
        if (!policy) return data;

        let out = data;

        const filter = policy.filter;
        if (typeof filter === 'function') {
            out = filter(out);
        } else if (Array.isArray(filter) && out && typeof out === 'object') {
            out = { ...out };
            for (const field of filter) delete out[field];
        }

        const mask = policy.mask;
        if (typeof mask === 'function') {
            out = mask(out);
        } else if (Array.isArray(mask) && out && typeof out === 'object') {
            out = { ...out };
            for (const field of mask) {
                if (field in out) out[field] = '[masked]';
            }
        }

        return out;
    }

    /**
     * (pass 82) Evaluate access AND row-level transform in one call.
     * Returns { allowed, data } — data is the policy-filtered/masked payload
     * when allowed and data was provided, else undefined. can() stays a pure
     * boolean decision; this is the enforcement entry point.
     */
    async evaluate(userCtx, resource, mode = 'read', data = undefined) {
        const allowed = await this.can(userCtx, resource, mode);
        if (!allowed) return { allowed: false, data: undefined };
        const policy = this._policyFor(resource);
        return { allowed: true, data: this._applyPolicy(data, policy) };
    }

    /**
     * (pass 82) Throwing form of can() — the decision API surfaces call.
     * Throws VantError with code RLS_DENIED (same code lib/rls.js has always
     * thrown) so callers get one denial contract across the stack.
     */
    async check(userCtx, resource, mode = 'read') {
        const allowed = await this.can(userCtx, resource, mode);
        if (!allowed) {
            const error = require('./error');
            throw new error.VantError(
                'Access denied: cannot ' + mode + ' ' + resource,
                { code: error.CODES.RLS_DENIED, retryable: false }
            );
        }
        return true;
    }

    /**
     * (pass 82) Container-isolation gate WITHOUT an async boundary — mirrors
     * the first check inside can() so sync callers (sandbox.generateCaps)
     * get fail-closed cross-workspace denial. Returns true when the context
     * is admitted to the resource's container (or no context/overlay says
     * otherwise); policy rules still apply upstream via can().
     */
    containerAdmits(userCtx, resource) {
        const policy = this._policyFor(resource);
        // (round 37) total, like canSync: a corrupt row denies, never throws.
        if (!this._isPolicyRow(policy)) return false;
        const resourceContainer = typeof policy.container === 'string' && policy.container
            ? policy.container
            : 'default';
        const ctx = userCtx || {};
        if (ctx.workspace && ctx.workspace !== resourceContainer && resourceContainer !== 'public') {
            return false;
        }
        return true;
    }

    /**
     * Set boundary policy for a resource
     */
    setPolicy(resource, policy) {
        // (pass 91) Resource keys face the same prototype hazard as
        // workspace ids. Worse: a boundary map polluted with a
        // 'readableBy'/'writableBy' KEY would be consulted as a POLICY in
        // canSync() (boundaries[resource] || defaultPolicy), i.e. a policy
        // object whose rule lists are the poisoned map entries — a direct
        // RLS bypass shape. Validate the key; validate the policy payload
        // so rule lists stay rule lists.
        resource = safeMapKey(resource, 'resource name');
        if (policy && typeof policy === 'object') {
            for (const k of Object.keys(policy)) {
                safeMapKey(k, 'policy field');
            }
        }
        this.boundaries[resource] = { ...this.defaultPolicy, ...policy };
        // (pass 81) Auto-persist (see createWorkspace note)
        this._persist('setPolicy', resource);
    }

    /**
     * Get all boundaries
     */
    getBoundaries() {
        return this.boundaries;
    }

    // ============================================
    // PERSISTENCE (save/load workspace state)
    // ============================================

    /**
     * (pass 81) Fire-and-forget persistence hook for mutators. Serializes
     * on the instance's _readyPromise so an in-flight restore() can never
     * clobber fresh state with the pre-restore snapshot. Failures are
     * logged, never thrown — a persistence hiccup must not fail the
     * mutation that triggered it.
     */
    _persist(op, detail) {
        if (!this.persistence) return;
        // (pass 82 fix) The chain MUST resolve to the instance. It used to
        // resolve to undefined (the last .then/.catch returned nothing), so
        // the FIRST mutation swapped _readyPromise for an undefined-resolving
        // promise and every subsequent getSharedReady()/await _sharedHabitat()
        // handed callers undefined (h.can -> TypeError). Latent since pass 81;
        // single-call probes never mutated-then-read, multi-step probes hit it
        // immediately.
        const prev = this._readyPromise || Promise.resolve();
        const run = prev
            .then(() => this.save())
            .then(() => { if (process.env.DEBUG) console.log('[habitat] persisted', op, detail); })
            .catch(e => console.error('[habitat] persist failed after', op, ':', e.message))
            .then(() => this);
        // Keep a handle so concurrent mutations serialize instead of racing
        this._readyPromise = run;
    }

    /**
     * (pass 86) Mint an access token for a registered agent (#4 MCP auth
     * ctx). The token's RLS subject is ALWAYS rebuilt from the agent/habitat
     * registries at verify time (agentContext), so roles granted/revoked
     * after minting apply immediately - tokens carry authority, not a
     * snapshot. Raw token shown ONCE here; only the SHA-256 hash persists.
     *
     * @param {string} agentId - the identity to anchor the token to
     * @param {object} opts - { ttlMs } (default 24h)
     * @returns {object} { token, tokenHash, agentId, workspace, roles, expiresAt }
     */
    mintToken(agentId, opts = {}) {
        const ctx = this.agentContext(agentId);
        if (!ctx) {
            const error = require('./error');
            throw new error.VantError(
                'AGENT_NOT_FOUND: ' + agentId + ' (spawn it first) — tokens anchor to habitat identities, never to declared claims',
                { code: 'AGENT_NOT_FOUND', retryable: false }
            );
        }
        const raw = 'vant_' + crypto.randomBytes(32).toString('hex');
        // (vant#637) ONE reading for both stamps: two `Date.now()` calls let a
        // clock step land between them, so `expiresAt` was derived from a
        // different instant than `mintedAt`.
        const clock = require('./clock');
        const mintedAt = clock.nowWall();
        const monoMintedAt = clock.nowMono();
        const ttlMs = Number(opts.ttlMs) > 0 ? Number(opts.ttlMs) : 24 * 60 * 60 * 1000;
        const record = {
            hash: this._tokenHash(raw),
            agentId,
            mintedAt,
            expiresAt: mintedAt + ttlMs,
            // (T1202-VANT-AXC35) the persisted wall stamps survive restarts;
            // the monotonic deadline protects this process from wall steps.
            monoEpoch: _currentTokenMonoEpoch(),
            monoMintedAt,
            monoDeadline: monoMintedAt + ttlMs
        };
        this.tokens[record.hash] = record;
        // Role changes after minting apply immediately (subject is rebuilt at
        // verify time) — but token lifecycle rows still need to persist.
        this._persist('mintToken', agentId);
        return {
            token: raw,
            tokenHash: record.hash,
            agentId,
            workspace: ctx.workspace,
            roles: ctx.roles,
            expiresAt: record.expiresAt
        }; 
    }

    /**
     * (pass 86) Verify a bearer token -> registry-verified RLS subject.
     * Fail closed: unknown/expired/revoked tokens all return null. The
     * returned subject is agentContext() of the anchored agent — the SAME
     * shape islands/memory/spawn resolve, so every pass-82/85 consumer
     * accepts it unchanged.
     *
     * @param {string} rawToken
     * @returns {object|null} RLS context (registry-verified) or null
     */
    verifyToken(rawToken) {
        if (!rawToken || typeof rawToken !== 'string') return null;
        const record = this.tokens[this._tokenHash(rawToken)];
        if (!record) return null;              // unknown
        // (vant#637) Expiry is a freshness decision: a backward step re-admits
        // an expired token. Refuse while the clock is untrusted; an unknown
        // token is still plain null (that answer needs no clock).
        const trust = _tokenClockTrust('a token TTL check');
        if (!trust.trusted) throw _tokenClockRefusal('a token TTL check', trust);
        if (_tokenIsExpired(record)) return null;  // expired (monotonic when ours)
        let ctx = this.agentContext(record.agentId);
        if (!ctx) {
            // (pass 86) Cold-process fallback: the agents registry is
            // memory-only, but the habitat rows provisionAgent wrote are
            // DURABLE (_habitat state). Rebuild the subject from the registry
            // so verification works in a fresh process — still
            // registry-verified, never caller-declared.
            ctx = this._agentContextFromRegistry(record.agentId);
        }
        return ctx || null;                    // agent deregistered + no durable rows
    }

    /**
     * (pass 86) Subject from the durable habitat registry alone (no agents
     * registry). An identity "exists" iff it still holds at least one role
     * row in some workspace. First workspace wins (agents normally live in
     * exactly one — the provisioning contract from pass 82).
     */
    _agentContextFromRegistry(agentId) {
        if (!agentId) return null;
        let workspace = null;
        const roles = [];
        for (const [wsId, byRole] of Object.entries(this.roles || {})) {
            for (const [role, users] of Object.entries(byRole || {})) {
                if (Array.isArray(users) && users.includes(agentId)) {
                    if (!workspace) workspace = wsId;
                    if (!roles.includes(role)) roles.push(role);
                }
            }
        }
        if (!workspace) return null;
        return { userId: agentId, agentId, name: null, workspace, roles, team: null, brain: null };
    }

    /**
     * (pass 86) Revoke a token by its hash (or by the raw token itself).
     * Revocation persists — dead in this process AND every future one.
     */
    revokeToken(hashOrToken) {
        if (!hashOrToken) return false;
        const hash = hashOrToken.startsWith('vant_')
            ? this._tokenHash(hashOrToken)
            : hashOrToken;
        if (!this.tokens[hash]) return false;
        delete this.tokens[hash];
        this._persist('revokeToken', hash.slice(0, 12));
        return true;
    }

    /**
     * (pass 86) Token lifecycle rows for introspection (hash-prefixed,
     * agentId, expiry) — never the raw secrets.
     */
    listTokens() {
        const entries = Object.entries(this.tokens);
        if (entries.some(([, t]) => t && t.expiresAt !== undefined && t.expiresAt !== null)) {
            const trust = _tokenClockTrust('a token-list TTL check');
            if (!trust.trusted) throw _tokenClockRefusal('a token-list TTL check', trust);
        }
        return entries.map(([hash, t]) => ({
            hash: hash.slice(0, 12) + '...',
            agentId: t.agentId,
            mintedAt: t.mintedAt,
            expiresAt: t.expiresAt,
            expired: _tokenIsExpired(t)
        }));
    }

    _tokenHash(raw) {
        return require('./hash').sha256(String(raw)); // (Wave C)
    }

    /**
     * Save state to brain
     */
    async save(options = {}) {
        if (!this.persistence) return null;

        // (pass 97) Cross-process merge. Without a lock, a peer that hydrated
        // before our write is clobbered by our whole-snapshot save (the
        // agents.json / teams.json class). Lock, re-read the persisted row
        // FRESH (bypass the in-process cache, which would serve our own
        // snapshot), adopt unseen newcomers tombstone-safely, then write the
        // union. Lock/save failures degrade to last-writer-wins with a loud
        // warn - never a failed mutation.
        // (pass 103) FAIL CLOSED: a lock failure no longer degrades to an
        // unlocked whole-snapshot write; refuse the save and report why.
        const out = await withLockAsync(_habitatLockPath(), async () => {
            try {
                if (this.persistence.recall) {
                    const disk = await this.persistence.recall('_habitat', {
                        brain: options.brain,
                        workspace: null,
                        fresh: true
                    });
                    if (disk) this._mergeSnapshots(disk);
                }
            } catch (e) {
                // Merge is best-effort; the write below still proceeds.
            }

            const state = {
                workspaces: this.workspaces,
                roles: this.roles,
                boundaries: this.boundaries,
                defaultWorkspace: this.defaultWorkspace,
                tokens: this.tokens,
                savedAt: Date.now()
            };
            // Mark our own rows seen so a later delete stays authoritative.
            this._markSnapshotSeen(state);

            if (this.persistence.state) {
                await this.persistence.state('_habitat', state, {
                    ttl: 100 * 365 * 24 * 60 * 60 * 1000,
                    brain: options.brain,
                    // (pass 85) Habitat state is PROCESS-GLOBAL - pin it out of
                    // per-workspace memory namespacing so save/restore stay on
                    // the same flat row no matter which agent is current.
                    workspace: null
                });
            }

            return state;
        }, { staleMs: 10000, waitMs: 8000 });
        if (out && out.aborted) {
            console.error('[habitat] Save lock ' + out.reason + ' — refusing unlocked write (fail-closed)');
            return null;
        }
        return out;
    }

    /**
     * Restore state from brain
     * @param {Object} options - Options including brain name
     */
    async restore(options = {}) {
        if (!this.persistence) return null;

        try {
            if (this.persistence.recall) {
                // (pass 85) workspace: null - see save(); flat row, always.
                const state = await this.persistence.recall('_habitat', { brain: options.brain, workspace: null });
                if (state) {
                    // (pass 91) Persisted state is UNTRUSTED — horcrux
                    // stones are the sanctioned cross-process transport for
                    // this snapshot (gather → restore), so a crafted stone
                    // previously prototype-replaced every RLS map at boot
                    // in each fresh process. Own-keys only; forbidden keys
                    // degrade to a partial load instead of a corruption.
                    this.workspaces = safeMapAssign({}, state.workspaces);
                    this.roles = safeMapAssign({}, state.roles);
                    this.boundaries = safeMapAssign({}, state.boundaries);
                    this.tokens = safeMapAssign({}, state.tokens);
                    // (pass 97) Everything loaded is "seen" - a later local
                    // delete must stay deleted against a peer's stale snapshot.
                    this._markSnapshotSeen({
                        workspaces: this.workspaces,
                        roles: this.roles,
                        boundaries: this.boundaries,
                        tokens: this.tokens
                    });
                this.defaultWorkspace = (typeof state.defaultWorkspace === 'string'
                    && !FORBIDDEN_PROTO_KEYS.has(state.defaultWorkspace)
                    && state.defaultWorkspace.length > 0)
                    ? state.defaultWorkspace : 'default';
                // (pass 87 fix) Legacy/foreign state may lack the declared
                // default workspace — restore replaces wholesale, so re-assert
                // the invariant AFTER the replace (constructor seed is gone).
                this._ensureDefaultWorkspace();
                return state;
                }
            }
        } catch (e) {
            // No saved state
        }

        return null;
    }

    /**
     * (pass 88 — prime #109) Drain pending persistence. _persist() chains
     * every save on _readyPromise (serialized after restore), so awaiting
     * that chain after a mutation IS awaiting the save. CLI mutating
     * subcommands flush before process exit — the fire-and-forget save used
     * to race the exit (same data-loss class as agents.json, #109).
     */
    async flush() {
        return this._readyPromise || Promise.resolve(this);
    }

    /**
     * Get entropy from cosmic sources
     * Uses connectors/entropy.fetch() when entropy.cosmic is ON
     */
    async getEntropy() {
        // (Wave 3, #189/R4) same Category H gate as feedCosmicEntropy():
        // cosmic fetch only under entropy.cosmic=true; default path is
        // crypto.randomBytes (real randomness, no fetcher, no network).
        const _config = (() => { try { return require('./config'); } catch (e) { return null; } })();
        if (!_config || typeof _config.cosmicEntropy !== 'function' || _config.cosmicEntropy() !== 'true') {
            return {
                source: 'random-bytes',
                timestamp: Date.now(),
                chaos: 0.5
            };
        }
        try {
            const cosmic = await require('./connectors/entropy').entropy.fetch();
            return {
                source: cosmic.source,
                timestamp: cosmic.timestamp,
                chaos: this._computeChaos(cosmic)
            };
        } catch (e) {
            // Fallback to crypto
            return {
                source: 'fallback',
                timestamp: Date.now(),
                chaos: 1
            };
        }
    }

    /**
     * Compute chaos weight from entropy
     */
    _computeChaos(entropy) {
        // Use entropy data as chaos seed
        const str = JSON.stringify(entropy.data);
        let hash = 0;
        for (let i = 0; i < str.length; i++) {
            const char = str.charCodeAt(i);
            hash = ((hash << 5) - hash) + char;
            hash = hash & hash;
        }
        // Normalize to 1-10 range
        return Math.abs(hash % 10) + 1;
    }

    /**
     * Status
     */
    status() {
        return {
            inputs: this.inputs.length,
            boundaries: Object.keys(this.boundaries).length,
            contexts: this.contexts.size
        };
    }
}

// ==================== MULTIBRAIN SUPPORT ====================

const _brainHabitatConfigs = {};

function getBrainHabitatConfig() {
    const brain = require('./brain');
    const brainName = brain.getCurrentBrain();
    return _brainHabitatConfigs[brainName] || { environment: 'development' };
}

function setBrainHabitatConfig(config) {
    const brain = require('./brain');
    const brainName = brain.getCurrentBrain();
    _brainHabitatConfigs[brainName] = config;
    return true;
}

function getStackHabitatConfigs() {
    const brain = require('./brain');
    const stack = brain.getStack();
    const results = { source: 'stack', brains: stack, byBrain: {} };

    for (const brainName of stack) {
        try {
            results.byBrain[brainName] = typeof brain.withActiveBrain === 'function'
                ? brain.withActiveBrain(brainName, () => getBrainHabitatConfig())
                : getBrainHabitatConfig();
        } catch (e) {
            results.byBrain[brainName] = { error: e.message };
        }
    }
    return results;
}

module.exports = Habitat;
module.exports.getBrainHabitatConfig = getBrainHabitatConfig;
module.exports.setBrainHabitatConfig = setBrainHabitatConfig;
module.exports.getStackHabitatConfigs = getStackHabitatConfigs;
// (vant#637) clock-guard seams: the token TTL decision asks the guard, and a
// pin takes a fresh baseline through this door.
module.exports._resetHabitatClockGuard = _resetHabitatClockGuard;
module.exports.clockRefusals = clockRefusals;
module.exports.gatherState = gatherState;
module.exports.restoreState = restoreState;

/**
 * (pass 81) Shared-instance accessor — the ONE way surfaces (MCP tools,
 * CLI, boot) get the habitat. Boot (lib/vant.js) stores the boot-built
 * instance on global.__vant_habitat; if a surface runs BEFORE boot (e.g.
 * habitat MCP tools probed without vant_boot_init), this lazily builds an
 * identical instance (memory persistence) and claims the same global, so
 * boot then ADOPTS it instead of clobbering — no dual-instance state loss
 * (the pass 77/78 throwaway-helper discipline, applied to habitat).
 */
module.exports.getShared = function () {
    if (global.__vant_habitat) return global.__vant_habitat;
    const memory = require('./memory');
    const instance = new Habitat({ persistence: memory });
    global.__vant_habitat = instance;
    // (pass 81) Restore persisted workspace/role/boundary state BEFORE the
    // instance is handed out — restore() REPLACES this.workspaces/roles/
    // boundaries wholesale, so a fire-and-forget restore could clobber a
    // workspace created on the defaults in the interim (race). Callers
    // await getSharedReady(); non-awaiting callers still get a consistent
    // instance because the swap happens before any state can be written.
    instance._readyPromise = Promise.resolve()
        .then(() => instance.restore())
        .catch(() => null)
        .then(() => instance);
    return instance;
};

/**
 * Awaitable form of getShared for surfaces that need restored state before
 * first use (MCP handlers are async anyway). Resolves to the instance.
 */
module.exports.getSharedReady = function () {
    const h = module.exports.getShared();
    return h._readyPromise || Promise.resolve(h);
};

// ==================== HORCRUX GATHER/RESTORE ====================
function gatherState() {
    return {
        configs: Object.assign({}, _brainHabitatConfigs),
        count: Object.keys(_brainHabitatConfigs).length,
        gatheredAt: Date.now()
    };
}
function restoreState(data) {
    // (pass 91) configs ride gathered snapshots (horcrux stones) — the
    // raw Object.assign previously let a '__proto__' key replace the
    // config map's prototype in every restoring process. Own safe keys
    // only; forbidden keys are dropped (partial load, never corruption).
    // (round 51) ...and the verdict says so: absent/unusable is not a restore,
    // and the count is the rows THIS call installed, not the map's size.
    if (!data || typeof data !== 'object') {
        return { restored: false, installed: 0, reason: 'no_data', invalid: false };
    }
    if (!data.configs || typeof data.configs !== 'object' || Array.isArray(data.configs)) {
        return { restored: false, installed: 0, reason: 'invalid_payload', invalid: true };
    }
    const keys = Object.keys(data.configs);
    const refused = keys.filter((k) => FORBIDDEN_PROTO_KEYS.has(k));
    safeMapAssign(_brainHabitatConfigs, data.configs);
    let installed = 0;
    for (const key of keys) {
        if (FORBIDDEN_PROTO_KEYS.has(key)) continue;
        if (_brainHabitatConfigs[key] === data.configs[key]) installed++;
    }
    return {
        restored: installed > 0,
        installed,
        configs: Object.keys(_brainHabitatConfigs).length,
        reason: installed > 0 ? undefined : 'empty_snapshot',
        refused: refused.length ? refused : undefined
    };
}
