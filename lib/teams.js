/**
 * Teams Module (v0.8.6)
 * WITH EVENT EMISSIONS - team events emit globally
 * Organization, Department, Team, Role hierarchy for agent management
 *
 * Flexible structure: users define their own org/team/role hierarchies
 * Different industries can model differently:
 * - Software: Engineering > Frontend/Backend/DevOps > Team
 * - Logistics: Operations > Warehouse/Shipping > Team
 * - Math: Research > Applied/Pure > Team
 *
 * Usage:
 *   const teams = require('./teams');
 *   await teams.createOrg('Acme Corp');
 *   await teams.createDept('Engineering', { org: 'Acme Corp' });
 *   await teams.createTeam('Frontend', { dept: 'Engineering' });
 *   await teams.addRole('Senior Engineer', { team: 'Frontend', chain: ['Engineer'] });
 *   await teams.assign('agent_123', { team: 'Frontend', role: 'Senior Engineer' });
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

const path = require('path');
const lock = require('./lock');
const Storage = require('./storage');
const Encrypt = require('./encrypt');
const errors = require('./error');  // (pass 169) backbone wiring: coded errors
const _vaf = require('./vaf');

// Name validation config
const NAME_CONFIG = {
    minLength: 1,
    maxLength: 100,
    // Only allow alphanumeric, spaces, hyphens, underscores
    pattern: /^[a-zA-Z0-9][a-zA-Z0-9\s\-_]{0,98}[a-zA-Z0-9]$/,
    trim: true
};

/**
 * Validate name input
 */
function _validateName(name, fieldName = 'name') {
    if (!name || typeof name !== 'string') {
        return { error: fieldName + ' is required', code: 'E_INVALID_NAME' };
    }

    // Trim whitespace
    const trimmed = NAME_CONFIG.trim ? name.trim() : name;

    if (trimmed.length < NAME_CONFIG.minLength) {
        return { error: fieldName + ' too short (min ' + NAME_CONFIG.minLength + ' chars)', code: 'E_INVALID_NAME' };
    }

    if (trimmed.length > NAME_CONFIG.maxLength) {
        return { error: fieldName + ' too long (max ' + NAME_CONFIG.maxLength + ' chars)', code: 'E_INVALID_NAME' };
    }

    if (NAME_CONFIG.pattern && !NAME_CONFIG.pattern.test(trimmed)) {
        return { error: fieldName + ' contains invalid characters', code: 'E_INVALID_NAME' };
    }

    return { valid: true, value: trimmed };
}

// Lazy-load OS modules
let _sandbox = null;
let _config = null;
let _audit = null;
let _rules = null;
let _escrow = null;

function _getSandbox() {
    // (pass 90) cache-resilient (gate.js F-2 doctrine) — same partial-export
    // hazard as lib/config.js this pass: verify defaultSandbox exists before
    // caching so a mid-cycle capture can't pin the early stub forever.
    if (!_sandbox || !_sandbox.defaultSandbox) {
        try {
            const candidate = require('./sandbox');
            if (candidate && candidate.defaultSandbox) _sandbox = candidate;
        } catch (e) {}
    }
    return _sandbox;
}

function _getEscrow() {
    if (!_escrow) {
        try {
            const escrowModule = require('./escrow');
            // Create an escrow instance
            _escrow = escrowModule.create ? escrowModule.create({ persistBudgets: false }) : null;
        } catch (e) {
            _escrow = null;
        }
    }
    return _escrow;
}

function _getConfig() {
    if (!_config) {
        try { _config = require('./config'); } catch (e) {}
    }
    return _config;
}

function _getAudit() {
    if (!_audit) {
        _audit = require('./audit');
    }
    return _audit;
}

function _getRules() {
    if (!_rules) {
        try { _rules = require('./rules'); } catch (e) {}
    }
    return _rules;
}

// Capability checks
// (round-26) THE STATIC VERDICT IS NOT THE GATE. This read `sandbox.can(cap)`
// straight off the default sandbox, which is FALSE until capabilities are
// explicitly configured - so a stock install refused every org/dept/team/
// role/assignment write with "Capability denied: canWrite required - grants
// are per-process…", while ten other modules had already moved to
// lib/gate.js. The shared gate allows the untouched stub with ONE advisory,
// enforces once the sandbox is explicitly configured, and consults the sudo
// task scope + durable grants the static check never sees.
// The helper keeps answering a BOOLEAN on purpose: every call site below is
// `if (!_checkCapability('canWrite'))`, and the gate's verdict is an OBJECT
// that is truthy even when `allowed` is false - returning it would silently
// delete the check.
function _checkCapability(cap) {
    const verdict = require('./gate').checkCapability(cap, { scope: 'teams' });
    return verdict.allowed === true;
}

// RLS check for teams
// (pass 90) Explicit contexts now enforce INLINE via rls.assertSync. The old
// body RETURNED the async check promise, which every caller discarded — a
// denial became an orphaned unhandledRejection after the mutation already
// landed. Anonymous (no explicit ctx) = internal actuator op -> allowed,
// same convention as lib/audit.js this pass.
function _checkRLS(userCtx, resource, operation = 'read') {
    if (!userCtx) return true;
    const sandbox = _getSandbox();
    if (sandbox && sandbox.rls && sandbox.rls.assertSync) {
        sandbox.rls.assertSync(userCtx, resource, operation);
    }
    return true; // No RLS configured -> allow (standalone usage)
}

// Rule check
function _checkRule(ruleName, context) {
    const rules = _getRules();
    if (rules && rules.check) {
        // (finding 2026-10-28) rules.check returns a VERDICT OBJECT
        // ({ allowed, rule, reason }) - returning it verbatim made every
        // denial truthy, so `if (!_checkRule(...))` never fired and a
        // registered deny rule could not block a teams create. The gate
        // reads the verdict: a false or allowed:false verdict denies.
        const verdict = rules.check(ruleName, context);
        if (verdict === false) return false;
        if (verdict && typeof verdict === 'object' && verdict.allowed === false) return false;
        return true;
    }
    return true; // Default allow if no rules
}

// Team persistence - configurable path
// (pass 28) brain-scoped store is THE default — orgchart data must be
// gathered, committed, and horcrux-transported with the brain (O-7/F-10).
// The explicit teams.store config override is the only alternative; the
// old .agent_tmp fallback is GONE (no silent legacy writes outside the
// models tree). brain.js always yields a usable name ('vant' default); an
// unusable one throws rather than silently scattering orgchart state.
function _getStorePath() {
    const cfg = _getConfig();
    if (cfg && cfg.get) {
        const override = cfg.get('teams.store', null);
        if (override) return override;
    }
    // (pass 53 / two-install isolation) Brain resolution goes through
    // state-store's path-active resolver (VANT_BRAIN env > currentBrain),
    // the SAME seam consensus/market/trust/node-registry use. A bare
    // getCurrentBrain() ignores VANT_BRAIN, which split-brained an
    // env-scoped process: protocol state in one brain, the org model in
    // another.
    let brainName = 'vant';
    try {
        const stateStore = require('./state-store');
        brainName = stateStore.currentBrain();
    } catch (e) {
        const brainMod = require('./brain');
        brainName = brainMod.getCurrentBrain ? brainMod.getCurrentBrain() : 'vant';
    }
    // safe-charset guard: brain name becomes a path segment (R-6 pattern)
    if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(brainName)) {
        throw new errors.VantError('teams: unusable current brain name: ' + JSON.stringify(brainName), { code: errors.CODES.VAF_INPUT_INVALID });
    }
    return 'models/private/' + brainName + '/orgchart/teams.json';
}

// ==================== REFERENCE RESOLUTION (D-1) ====================
// Every cross-reference in the orgchart accepts a NAME or an ID.
// IDs are stored internally; names are resolved to IDs at every boundary.
// Resolution is exact-ID first, then case-insensitive unique name match.

function _resolveOrgRef(ref) {
    if (!ref) return null;
    if (_orgs.has(ref)) return ref;                       // exact ID
    const lower = String(ref).toLowerCase();
    const matches = Array.from(_orgs.values()).filter(o => o.name.toLowerCase() === lower);
    return matches.length === 1 ? matches[0].id : null;   // unique name
}

function _resolveDeptRef(ref) {
    if (!ref) return null;
    if (_depts.has(ref)) return ref;
    const lower = String(ref).toLowerCase();
    const matches = Array.from(_depts.values()).filter(d => d.name.toLowerCase() === lower);
    return matches.length === 1 ? matches[0].id : null;
}

function _resolveTeamRef(ref) {
    if (!ref) return null;
    if (_teams.has(ref)) return ref;
    const lower = String(ref).toLowerCase();
    const matches = Array.from(_teams.values()).filter(t => t.name.toLowerCase() === lower);
    return matches.length === 1 ? matches[0].id : null;
}

// (pass 206, issue #120) Tolerant reordering for the parent-ref-first
// positional calling convention. The documented signature is
// createDept(name, { org }) / createTeam(name, { dept }) - name first.
// A caller using the parent-first positional form
// (createDept(orgId, 'engineering')) had the PARENT ID silently stored
// as the dept name and their chosen name used as a bogus options object
// (parent id in the name field, 'engineering' ignored). When arg0
// resolves to an existing parent record and arg1 is a string, treat the
// call as parent-first and swap it into the documented shape. Nothing
// fires when arg0 is actually a name (names never resolve to IDs), so
// this is additive, not a signature change.
function _reorderParentFirst(arg0, arg1, resolve) {
    if (typeof arg0 !== 'string' || typeof arg1 !== 'string') return null;
    // Exact-ID parent hit only: unique-name resolution stays reserved for
    // the NAME argument, so a dept literally named like an existing org id
    // can't flip the call around.
    return resolve(arg0) ? { parent: arg0, name: arg1 } : null;
}

function _resolveRoleRef(ref, teamId) {
    if (!ref) return null;
    if (_roles.has(ref)) return ref;
    const lower = String(ref).toLowerCase();
    let matches = Array.from(_roles.values()).filter(r => r.name.toLowerCase() === lower);
    // Context-scoped: when a team is known, prefer roles within that team
    if (teamId) {
        const scoped = matches.filter(r => r.team === teamId);
        if (scoped.length) matches = scoped;
    }
    return matches.length === 1 ? matches[0].id : null;
}

// Configurable limits - prevent spam attacks
function _getMaxOrgs() {
    const cfg = _getConfig();
    return cfg && cfg.get ? cfg.get('teams.maxOrgs', 10) : 10;
}

function _getMaxDepts() {
    const cfg = _getConfig();
    return cfg && cfg.get ? cfg.get('teams.maxDepts', 50) : 50;
}

function _getMaxTeams() {
    const cfg = _getConfig();
    return cfg && cfg.get ? cfg.get('teams.maxTeams', 100) : 100;
}

function _getMaxRoles() {
    const cfg = _getConfig();
    return cfg && cfg.get ? cfg.get('teams.maxRoles', 200) : 200;
}

// ==================== QOS RATE LIMITING ====================
const _teamRateLimit = new Map();

/**
 * Check rate limit for team operations
 * @param {string} identifier - Org, dept, or team ID
 * @param {number} window - Time window in ms
 * @param {number} max - Max operations per window
 */
function _checkTeamRate(identifier, window = 60000, max = 30) {
    const now = Date.now();
    if (!_teamRateLimit.has(identifier)) {
        _teamRateLimit.set(identifier, { count: 1, reset: now + window });
        return true;
    }

    const rl = _teamRateLimit.get(identifier);

    // Reset if window expired
    if (now > rl.reset) {
        _teamRateLimit.set(identifier, { count: 1, reset: now + window });
        return true;
    }

    // Check limit
    if (rl.count >= max) {
        _emit('team:rateLimited', { identifier, count: rl.count, max, timestamp: now });
        return false;
    }

    rl.count++;
    return true;
}

/**
 * Check rate limit for an operation, returns error object if limited
 */
function _checkTeamRateSafe(identifier, window, max) {
    if (!_checkTeamRate(identifier, window, max)) {
        // (round 117) the window reset instant is in the map: name the wait.
        const rl = _teamRateLimit.get(identifier);
        const wait = rl ? Math.max(1, Math.ceil((rl.reset - Date.now()) / 1000)) : null;
        return Object.assign({ error: 'Team operation rate limit exceeded', code: 'E_RATE_LIMIT' },
            wait ? { retryAfterSeconds: wait } : {});
    }
    return null;
}

// Hierarchical agent limits
function _getMaxAgentsPerOrg() {
    const cfg = _getConfig();
    return cfg && cfg.get ? cfg.get('teams.maxAgentsPerOrg', 50) : 50;
}

function _getMaxAgentsPerDept() {
    const cfg = _getConfig();
    return cfg && cfg.get ? cfg.get('teams.maxAgentsPerDept', 50) : 50;
}

function _getMaxAgentsPerTeam() {
    const cfg = _getConfig();
    return cfg && cfg.get ? cfg.get('teams.maxAgentsPerTeam', 20) : 20;
}

function _getMaxReportsPerAgent() {
    const cfg = _getConfig();
    return cfg && cfg.get ? cfg.get('teams.maxReportsPerAgent', 5) : 5;
}

// Lazy load trust for permission checks (v0.8.6)
let _trust = null;
function _getTrust() {
    if (!_trust) {
        try { _trust = require('./trust'); } catch (e) { return null; }
    }
    return _trust;
}

// Count agents in org/dept/team
function _countAgentsInOrg(orgId) {
    return Array.from(_assignments.values()).filter(a => a.org === orgId).length;
}

function _countAgentsInDept(deptId) {
    return Array.from(_assignments.values()).filter(a => a.dept === deptId).length;
}

function _countAgentsInTeam(teamId) {
    return Array.from(_assignments.values()).filter(a => a.team === teamId).length;
}

// Count reports to an agent (span of control)
function _countReportsTo(agentId) {
    return Array.from(_assignments.values()).filter(a => a.reportsTo === agentId).length;
}

// In-memory state
const _orgs = new Map();      // orgId -> { id, name, desc, depts, created }
const _depts = new Map();     // deptId -> { id, name, org, teams, created }
const _teams = new Map();     // teamId -> { id, name, dept, roles, members, created }
const _roles = new Map();     // roleId -> { id, name, team, chain, permissions, created }
const _assignments = new Map(); // agentId -> { agentId, org, dept, team, role, brain, assigned }

// (pass 96) Tombstones for the cross-process org-model merge (see _saveTeams).
// Every id this process has ever held (created, adopted from disk, or deleted).
// A disk row for a seen-but-absent id is a local delete we must NOT resurrect;
// an unseen id is a concurrent writer's newcomer and IS adopted.
const _seenKeys = new Set();
function _noteSeen(kind, id) { if (id) _seenKeys.add(kind + ':' + id); }

// v0.8.6 fs->storage migration + (O-7): the teams JSON store goes through
// FileStorage (containment/symlink/VAF/atomic-write). The store path is
// resolved PER CALL (pushBrain moves it with the active brain); dirname
// becomes the store's basePath.
function _getStore() {
    const storePath = _getStorePath();
    return new Storage.FileStorage({ basePath: path.resolve(path.dirname(storePath)) });
}
function _getStoreFile() {
    return path.basename(_getStorePath());
}

// Load on init; a denied read must not fail package import.
(async () => {
    await _loadTeams();
})().catch((err) => {
    if (process.env.VANT_GATE_QUIET !== '1') {
        try { console.warn('[teams] Load-time hydration deferred:', (err && err.message) || err); } catch (_) { /* warning must never fail import */ }
    }
});

// (pass 53 / teams refresh seam) Cross-node scope consistency: teams.js
// hydrated ONCE at module init — a long-lived process could never see
// org-model writes made by another process after its boot (the two-org JV
// exercise caught this: receiving-side scope gates were boot-race-dependent,
// correct by luck of timing, not design). refresh() re-reads the store and
// MERGES unknown ids only — in-memory wins on conflict, the same rule as
// consensus hydrate. Throttled so scope-miss retries (scope.resolveMembers)
// cannot hammer the disk; force=true bypasses the throttle (tests/ops).
const REFRESH_MIN_MS = 2000;
let _lastRefresh = 0;

function _hydrateTeams(options = {}) {
    const store = _getStore();
    const storeFile = _getStoreFile();
    if (!store.has(storeFile)) return { merged: 0 };
    try {
        const data = JSON.parse(store.read(storeFile));
        let merged = 0;
        // (pass 96) Adopt unknown ids only, and never re-adopt a tombstoned id
        // (in-memory wins on conflict — same rule as before, now delete-safe).
        const _adopt = (map, kind, list, keyOf) => {
            if (!Array.isArray(list)) return;
            for (const a of list) {
                const id = keyOf(a);
                if (!id || map.has(id) || _seenKeys.has(kind + ':' + id)) continue;
                map.set(id, a);
                _seenKeys.add(kind + ':' + id);
                merged++;
            }
        };
        _adopt(_orgs, 'org', data.orgs, a => a.id);
        _adopt(_depts, 'dept', data.depts, a => a.id);
        _adopt(_teams, 'team', data.teams, a => a.id);
        _adopt(_roles, 'role', data.roles, a => a.id);
        _adopt(_assignments, 'asg', data.assignments, a => a.agentId);
        if (!options.silent) {
            try { _getAudit().info('[teams] Hydrated ' + (_orgs.size + _depts.size + _teams.size) + ' entities (+' + merged + ' merged)'); } catch (e) { /* audit is best-effort; hydration already succeeded */ }
        }
        return { merged };
    } catch (e) {
        console.warn('[teams] Store corrupted:', e.message);
        return { merged: 0, corrupted: true };
    }
}

async function _loadTeams() {
    _hydrateTeams();
}

/**
 * (pass 53) Re-read the org model from disk. Non-destructive: adopt only
 * unknown ids; local state never overwritten (multi-process rule).
 * Resolves { refreshed, merged } — refreshed:false means throttled.
 */
async function refresh(options = {}) {
    const force = options && options.force === true;
    const now = Date.now();
    if (!force && now - _lastRefresh < REFRESH_MIN_MS) {
        return { refreshed: false, throttled: true, merged: 0 };
    }
    _lastRefresh = now;
    const r = _hydrateTeams();
    return { refreshed: true, merged: r.merged || 0 };
}

/** Test/ops reset: drop all in-memory org state (fresh hydrate next touch). */
function _resetHydration() {
    _orgs.clear();
    _depts.clear();
    _teams.clear();
    _roles.clear();
    _assignments.clear();
    _seenKeys.clear(); // (pass 96) a reset means "forget everything", tombstones included
    _lastRefresh = 0;
}

/**
 * (pass 53) SYNCHRONOUS refresh for scope-gate miss paths. The scope
 * gates (canAccess/resolveMembers and every consensus/market/crew-bus
 * call site) are synchronous, so a scope-miss retry must be able to
 * re-read the store without an await. Same throttle + merge rules as
 * refresh(); force=true bypasses the throttle.
 */
function _refreshSync(options = {}) {
    const force = options && options.force === true;
    const now = Date.now();
    if (!force && now - _lastRefresh < REFRESH_MIN_MS) {
        return { refreshed: false, throttled: true, merged: 0 };
    }
    _lastRefresh = now;
    const r = _hydrateTeams();
    return { refreshed: true, merged: r.merged || 0 };
}

// (pass 89 — prime #101) Save chain + flush for exit safety. store.write
// is SYNCHRONOUS and withLockSync runs the save body synchronously when the
// lock is available, so a save lands on disk during the _saveTeams()
// call — callers (and tests) rely on that. (pass 115: _saveTeams is sync
// and returns the honest {ok, reason} outcome — refusals roll the caller's
// mutation back instead of reporting a success that would vanish.) What
// actually raced the horcrux-restore exit was the UNAWAITED async
// teams.restoreState(): the CLI returned before its save ran and
// cold-restored brains woke with an empty org. transform.restore now
// awaits restoreState + flush(); the chain records the last completed
// save so flush() is a real drain, not a no-op guess.
// NOT A LOCK (pass 106, PRD §8.3 F10): `_teamsSaveChain` is an IN-PROCESS
// write-ordering chain only. It serializes this process's own saves so they
// land in order; it provides NO cross-process guarantee and must never be
// cited as the concurrency control for teams.json. That job belongs to the
// lockfiles taken in _saveTeams() below (lock.pathFor('teams')).
let _teamsSaveChain = Promise.resolve();

// (pass 96) Cross-process org-model merge. Pass 95 fixed this class for the
// agent roster; teams.json had it too — proven live: 4 concurrent `createOrg`
// processes persisted only 1 org. _saveTeams writes the WHOLE in-memory
// snapshot while the adopt-on-hydrate merge only runs at module load, so a
// process that hydrated before a peer's write clobbered it. Every save now
// takes a short-lived lockfile in the orgchart dir and re-reads the disk
// roster (adopt unknown, tombstone seen) before writing the union.
// (pass 103) Every lock lives under the brain's single lock root
// (models/private/<brain>/.locks/) via lock.pathFor — not ad hoc next to the
// store file.
function _teamsLockPath() { return lock.pathFor('teams'); }
// (pass 109, F7) The writer below goes through lock.withLock — the ONE
// acquire/release implementation (failMode 'closed' refuses the write when
// the lock cannot be taken, plus the process-exit release hook for abrupt
// teardown). A failed acquire FAILS CLOSED at the write instead of
// degrading to unlocked last-writer-wins (the exact row-loss bug class).
//
// (pass 115, live-fire) _saveTeams is now SYNCHRONOUS and returns the
// honest outcome. withLock's acquire — including its bounded wait — already
// completed synchronously inside the call; the promise wrapper only HID the
// result, which let fire-and-forget callers report success while the save
// was fail-closed refused (a row that existed in memory but would vanish on
// restart — the live-fire gate caught createOrg doing exactly that).
// Callers check `save.ok` and roll back their in-memory mutation on refusal
// (_snapshotOrgModel/_restoreOrgModel), returning
// { error, code: 'E_SAVE_REFUSED' } instead of a success that lies.
function _saveTeams() {
    let out;
    try {
        out = lock.withLockSync(_teamsLockPath(), () => {
            try {
                _hydrateTeams({ silent: true }); // adopt concurrent newcomers before writing the union
                const store = _getStore();
                store.write(_getStoreFile(), JSON.stringify({
                    orgs: Array.from(_orgs.values()),
                    depts: Array.from(_depts.values()),
                    teams: Array.from(_teams.values()),
                    roles: Array.from(_roles.values()),
                    assignments: Array.from(_assignments.values())
                }, null, 2));
                _teamsSaveChain = Promise.resolve();
                // (pass 115) The body OWNS its outcome: withLockSync returns
                // the fn's value, so a swallowed store.write failure would
                // otherwise come back as {ok:true} — a lying success of a
                // second flavor. Report the write failure honestly instead.
                return { ok: true };
            } catch (e) {
                console.error('[teams] Save failed:', e.message);
                return { ok: false, reason: 'write-failed: ' + e.message }; // not aborted — the lock was held
            }
        }, { staleMs: 10000, waitMs: 8000 });
    } catch (e) {
        // withLockSync rethrows body errors after releasing; the body's own
        // try/catch handles expected failures — this is a last resort.
        console.error('[teams] Save failed:', e.message);
        return { ok: false, reason: 'save-failed: ' + e.message, aborted: true };
    }
    if (out && out.aborted) {
        console.error('[teams] Orgchart lock ' + out.reason + ' — refusing unlocked write (fail-closed)');
        return { ok: false, reason: out.reason, aborted: true };
    }
    if (!out || !out.ok) {
        return { ok: false, reason: (out && out.reason) || 'write-failed: unknown withLockSync outcome' };
    }
    return { ok: true };
}

/**
 * (pass 115) Full-model snapshot/restore for mutator rollback. The maps are
 * quota-bounded and small; a full snapshot per mutation is trivial and makes
 * cascading deletes (deleteOrg → depts → teams → roles/assignments) exactly
 * reversible when the save is fail-closed refused. Values are shallow-copied
 * so in-place updates (updateOrg's Object.assign) restore to the prior state.
 */
function _snapshotOrgModel() {
    const cp = (map) => Array.from(map.entries()).map(([k, v]) => [k, { ...v }]);
    return {
        orgs: cp(_orgs), depts: cp(_depts), teams: cp(_teams),
        roles: cp(_roles), assignments: cp(_assignments),
        seen: Array.from(_seenKeys)
    };
}
function _restoreOrgModel(snap) {
    const fill = (map, entries) => { map.clear(); for (const [k, v] of entries) map.set(k, v); };
    fill(_orgs, snap.orgs); fill(_depts, snap.depts); fill(_teams, snap.teams);
    fill(_roles, snap.roles); fill(_assignments, snap.assignments);
    _seenKeys.clear();
    for (const k of snap.seen) _seenKeys.add(k);
}
/** Uniform refusal return for every mutator (the existing {error, code} contract). */
function _saveRefused(save, what) {
    return { error: 'Orgchart lock unavailable - ' + what + ' not persisted', code: 'E_SAVE_REFUSED', reason: save.reason };
}

/**
 * (pass 89 — prime #101) Drain pending org-model persistence. Await
 * before process exit in CLI/restore flows (transform.restore does).
 */
async function flush() {
    try {
        await _teamsSaveChain;
    } catch (e) {
        // tail is never rejected (failures log in place); defensive only
    }
}

// ==================== ORGANIZATIONS ====================

/**
 * Create organization (top-level container)
 * Sync version - saves asynchronously in background
 */
function createOrg(name, options = {}) {
    // SECURITY: Validate name
    const nameCheck = _validateName(name, 'Org name');
    if (nameCheck.error) return nameCheck;
    name = nameCheck.value;

    // SECURITY: Capability check
    if (!_checkCapability('canWrite')) {
        return { error: 'Capability denied: canWrite required - grants are per-process; run vant org grant in the SAME process as this write (see lib/sandbox.js setScopes)', code: 'E_SANDBOX' };
    }

    // SECURITY: RLS check for teams
    const userCtx = options.userCtx;
    try {
        _checkRLS(userCtx, 'team:org', 'write');
    } catch (e) {
        return { error: 'RLS denied: ' + e.message, code: 'E_RLS' };
    }

    // SECURITY: Duplicate name check (case-insensitive, trimmed)
    for (const [_id, org] of _orgs) {
        if (org.name.toLowerCase() === name.toLowerCase()) {
            return { error: 'Org already exists: ' + name, code: 'E_DUPLICATE' };
        }
    }

    // QoS: Rate limit org creation.
    // (round 60) This, createDept and createTeam all metered the SAME 'global'
    // counter while passing DIFFERENT maxima (10/20/30). One shared bucket with
    // three ceilings means ten dept creates exhaust the org budget: a
    // legitimate `createOrg` was refused "Team operation rate limit exceeded"
    // on a fresh minute with zero orgs made. Each kind now owns its bucket, so
    // a max means that operation's rate.
    const rateErr = _checkTeamRateSafe('org:create', 60000, 10);
    if (rateErr) return rateErr;

    // SECURITY: Quota check - prevent spam
    const maxOrgs = _getMaxOrgs();
    if (_orgs.size >= maxOrgs) {
        return { error: 'Org quota reached (max ' + maxOrgs + ')', code: 'E_QUOTA' };
    }

    // SECURITY: Rule check
    if (!_checkRule('team:create', { name, type: 'org' })) {
        return { error: 'Rule denied: team:create', code: 'E_RULE' };
    }

    const audit = _getAudit();
    const id = 'org_' + Date.now().toString(36) + Encrypt.key(8);
    const org = {
        id,
        name,
        desc: options.desc || '',
        metadata: options.metadata || {},
        created: Date.now()
    };
    const snap = _snapshotOrgModel();
    _orgs.set(id, org);
    _noteSeen('org', id);
    // (pass 115) Save outcome enforced: a fail-closed refusal rolls the
    // memory-only row back and surfaces an error instead of a success that
    // would vanish on restart.
    const save = _saveTeams();
    if (!save.ok) {
        _restoreOrgModel(snap);
        return _saveRefused(save, 'org');
    }
    audit.info(`[teams] Org created: ${name} (${id})`);
    _emit('team:orgCreated', { id, name, timestamp: Date.now() });
    return org;
}

/**
 * List organizations
 */
function listOrgs() {
    return Array.from(_orgs.values());
}

/**
 * Get organization
 */
function getOrg(orgId) {
    return _orgs.get(orgId);
}

/**
 * Update organization
 */
async function updateOrg(orgId, updates) {
    const org = _orgs.get(orgId);
    if (!org) return { error: 'Org not found', code: 'E_NOT_FOUND' };
    if (!updates || typeof updates !== 'object' || Array.isArray(updates)) {
        return { error: 'updateOrg: an updates object is required', code: 'E_INVALID_UPDATE' };
    }
    // (round 60) A partial payload used to be Object.assign'd verbatim, so it
    // could rewrite the record's IDENTITY (id/created) or blank the name. The
    // map keeps the key while the entity claims another id, and the next
    // hydrate then adopts the payload's id as a SECOND org (the store's
    // _adopt keys on a.id). Identity belongs to the map, not to the payload;
    // a name that IS supplied goes through the same validator as createOrg.
    const patch = { ...updates };
    delete patch.id;
    delete patch.created;
    if (patch.name !== undefined) {
        const nameCheck = _validateName(patch.name, 'Org name');
        if (nameCheck.error) return nameCheck;
        patch.name = nameCheck.value;
    }
    const snap = _snapshotOrgModel();
    Object.assign(org, patch, { updated: Date.now() });
    const save = _saveTeams();
    if (!save.ok) {
        _restoreOrgModel(snap);
        return _saveRefused(save, 'org update');
    }
    _emit('team:orgUpdated', { id: orgId, timestamp: Date.now() });
    return org;
}

/**
 * Delete organization (cascades to depts/teams)
 */
async function deleteOrg(orgId, options = {}) {
    // (D-5) dryRun: report what WOULD cascade without touching anything
    if (options.dryRun) {
        const depts = Array.from(_depts.values()).filter(d => d.org === orgId).map(d => d.id);
        const teams = depts.flatMap(did => Array.from(_teams.values()).filter(t => t.dept === did).map(t => t.id));
        return { dryRun: true, cascade: { orgs: [orgId], depts, teams } };
    }
    if (!_orgs.has(orgId)) return { error: 'Org not found', code: 'E_NOT_FOUND' };

    // Collect dept IDs first (can't modify while iterating)
    const deptIds = [];
    for (const [deptId, dept] of _depts) {
        if (dept.org === orgId) {
            deptIds.push(deptId);
        }
    }

    // Delete all depts in org.
    // (round 61) Each child delete owns its OWN fail-closed save, and the
    // answer was DISCARDED: a child whose save was refused stayed on disk while
    // the parent went on to delete itself and answered
    // `{deleted:true, cascaded:{depts}}` over a cascade that never landed. A
    // cascade is only a success when every child answered `deleted:true`; a
    // partial one names what refused and leaves the parent in place so the
    // caller can retry.
    const cascadedDepts = [];
    const refusedDepts = [];
    for (const deptId of deptIds) {
        const out = await deleteDept(deptId);
        if (out && out.deleted === true) {
            cascadedDepts.push(deptId);
        } else {
            refusedDepts.push({
                id: deptId,
                code: (out && out.code) || 'E_CASCADE_REFUSED',
                error: (out && out.error) || 'dept delete answered no success'
            });
        }
    }
    if (refusedDepts.length) {
        _emit('team:orgDeleteRefused', { id: orgId, refused: refusedDepts.length, timestamp: Date.now() });
        return {
            error: 'Org NOT deleted: ' + refusedDepts.length + ' of ' + deptIds.length
                + ' department(s) refused to delete ('
                + refusedDepts.map(r => r.id + ': ' + r.error).join('; ') + ')'
                + (cascadedDepts.length
                    ? ' - ' + cascadedDepts.length + ' department(s) already deleted and NOT restored' : ''),
            code: 'E_CASCADE_REFUSED',
            deleted: false,
            cascaded: { depts: cascadedDepts },
            refused: { depts: refusedDepts }
        };
    }

    // (round 61) The snapshot now covers the parent's OWN assignment cleanup.
    // It used to be taken after it, so a fail-closed save restored the org row
    // only and every matching assignment stayed deleted in memory - which the
    // next save then persisted as fact.
    const snap = _snapshotOrgModel();

    // CLEANUP: Remove assignments referencing this org
    const assignKeys = [];
    for (const [agentId, assign] of _assignments) {
        if (assign.org === orgId) {
            assignKeys.push(agentId);
        }
    }
    for (const agentId of assignKeys) {
        _assignments.delete(agentId);
    }

    _orgs.delete(orgId);
    const save = _saveTeams();
    if (!save.ok) {
        _restoreOrgModel(snap);
        return _saveRefused(save, 'org delete');
    }
    _emit('team:orgDeleted', { id: orgId, cascaded: { depts: cascadedDepts.length }, timestamp: Date.now() });
    return { deleted: true, cascaded: { depts: cascadedDepts } };
}

// ==================== DEPARTMENTS ====================

/**
 * Create department (subdivision of org)
 * Sync version - saves asynchronously in background
 */
function createDept(name, options = {}) {
    // (pass 206, issue #120) Accept the parent-first positional convention:
    // createDept(orgRef, 'engineering') === createDept('engineering', { org: orgRef })
    const reordered = _reorderParentFirst(name, options, _resolveOrgRef);
    if (reordered) { name = reordered.name; options = { org: reordered.parent }; }

    // SECURITY: Validate name
    const nameCheck = _validateName(name, 'Dept name');
    if (nameCheck.error) return nameCheck;
    name = nameCheck.value;

    // SECURITY: Capability check
    if (!_checkCapability('canWrite')) {
        return { error: 'Capability denied: canWrite required - grants are per-process; run vant org grant in the SAME process as this write (see lib/sandbox.js setScopes)', code: 'E_SANDBOX' };
    }

    // SECURITY: RLS check for teams
    const userCtx = options.userCtx;
    try {
        _checkRLS(userCtx, 'team:dept', 'write');
    } catch (e) {
        return { error: 'RLS denied: ' + e.message, code: 'E_RLS' };
    }

    // QoS: Rate limit dept creation
    const rateErr = _checkTeamRateSafe('dept:create', 60000, 20);
    if (rateErr) return rateErr;

    // SECURITY: Quota check - prevent spam
    const maxDepts = _getMaxDepts();
    if (_depts.size >= maxDepts) {
        return { error: 'Dept quota reached (max ' + maxDepts + ')', code: 'E_QUOTA' };
    }

    // SECURITY: Duplicate name check within same org (case-insensitive, trimmed)
    // (D-1) options.org accepts name or ID; resolved ID is what gets stored.
    // An explicit-but-unresolvable ref is E_NOT_FOUND — only an ABSENT ref
    // falls back to the first org.
    const orgId = options.org !== undefined && options.org !== null
        ? _resolveOrgRef(options.org)
        : (Array.from(_orgs.values())[0]?.id);
    if (options.org && !orgId) return { error: 'Org not found: ' + options.org, code: 'E_NOT_FOUND' };
    if (!orgId) return { error: 'No organization found', code: 'E_NOT_FOUND' };
    for (const [_id, dept] of _depts) {
        if (dept.name.toLowerCase() === name.toLowerCase() && dept.org === orgId) {
            return { error: 'Dept already exists in this org: ' + name, code: 'E_DUPLICATE' };
        }
    }

    const org = orgId;

    const audit = _getAudit();
    const id = 'dept_' + Date.now().toString(36) + Encrypt.key(8);
    const dept = {
        id,
        name,
        org,
        desc: options.desc || '',
        metadata: options.metadata || {},
        created: Date.now()
    };
    const snap = _snapshotOrgModel();
    _depts.set(id, dept);
    _noteSeen('dept', id);
    // (pass 115) Save outcome enforced — see createOrg.
    const save = _saveTeams();
    if (!save.ok) {
        _restoreOrgModel(snap);
        return _saveRefused(save, 'dept');
    }
    audit.info(`[teams] Dept created: ${name} (${id}) in org ${org}`);
    _emit('team:deptCreated', { id, name, org, timestamp: Date.now() });
    return dept;
}

/**
 * List departments (by org or all)
 * @param {string|object} filter - org ID string or {org: 'id'} object
 */
function listDepts(filter) {
    const all = Array.from(_depts.values());
    // Handle both: listDepts('org_id_or_name') and listDepts({org: '...'})
    const orgRef = typeof filter === 'object' ? filter?.org : filter;
    if (orgRef) {
        const orgId = _resolveOrgRef(orgRef) || orgRef;
        return all.filter(d => d.org === orgId);
    }
    return all;
}

/**
 * Get department
 */
function getDept(deptId) {
    return _depts.get(deptId);
}

/**
 * Delete department (cascades to teams)
 */
async function deleteDept(deptId, options = {}) {
    // (D-5) dryRun: report what WOULD cascade without touching anything
    if (options.dryRun) {
        const teams = Array.from(_teams.values()).filter(t => t.dept === deptId).map(t => t.id);
        return { dryRun: true, cascade: { depts: [deptId], teams } };
    }
    if (!_depts.has(deptId)) return { error: 'Dept not found', code: 'E_NOT_FOUND' };

    // Collect team IDs first
    const teamIds = [];
    for (const [teamId, team] of _teams) {
        if (team.dept === deptId) {
            teamIds.push(teamId);
        }
    }

    // Delete all teams in dept.
    // (round 61) Same law as deleteOrg: a child's refusal used to be discarded,
    // so the dept reported a completed cascade over teams that were still
    // there. Every child must answer `deleted:true`, or the dept reports the
    // partial cascade by name and stays put.
    const cascadedTeams = [];
    const refusedTeams = [];
    for (const teamId of teamIds) {
        const out = await deleteTeam(teamId);
        if (out && out.deleted === true) {
            cascadedTeams.push(teamId);
        } else {
            refusedTeams.push({
                id: teamId,
                code: (out && out.code) || 'E_CASCADE_REFUSED',
                error: (out && out.error) || 'team delete answered no success'
            });
        }
    }
    if (refusedTeams.length) {
        _emit('team:deptDeleteRefused', { id: deptId, refused: refusedTeams.length, timestamp: Date.now() });
        return {
            error: 'Dept NOT deleted: ' + refusedTeams.length + ' of ' + teamIds.length
                + ' team(s) refused to delete ('
                + refusedTeams.map(r => r.id + ': ' + r.error).join('; ') + ')'
                + (cascadedTeams.length
                    ? ' - ' + cascadedTeams.length + ' team(s) already deleted and NOT restored' : ''),
            code: 'E_CASCADE_REFUSED',
            deleted: false,
            cascaded: { teams: cascadedTeams },
            refused: { teams: refusedTeams }
        };
    }

    // (round 61) Snapshot BEFORE the parent's own assignment cleanup (see
    // deleteOrg): taken after it, a refusal restored the dept and lost the
    // assignments.
    const snap = _snapshotOrgModel();

    // Collect assignment keys first
    const assignKeys = [];
    for (const [agentId, assign] of _assignments) {
        if (assign.dept === deptId) {
            assignKeys.push(agentId);
        }
    }
    for (const agentId of assignKeys) {
        _assignments.delete(agentId);
    }

    _depts.delete(deptId);
    const save = _saveTeams();
    if (!save.ok) {
        _restoreOrgModel(snap);
        return _saveRefused(save, 'dept delete');
    }
    _emit('team:deptDeleted', { id: deptId, cascaded: { teams: cascadedTeams.length }, timestamp: Date.now() });
    return { deleted: true, cascaded: { teams: cascadedTeams } };
}

// ==================== TEAMS ====================

/**
 * Create team (group within dept)
 * Sync version - saves asynchronously in background
 */
function createTeam(name, options = {}) {
    // (pass 206, issue #120) Accept the parent-first positional convention:
    // createTeam(deptRef, 'gistory-core') === createTeam('gistory-core', { dept: deptRef })
    const reordered = _reorderParentFirst(name, options, _resolveDeptRef);
    if (reordered) { name = reordered.name; options = { dept: reordered.parent }; }

    // SECURITY: Validate name
    const nameCheck = _validateName(name, 'Team name');
    if (nameCheck.error) return nameCheck;
    name = nameCheck.value;

    // SECURITY: Capability check
    if (!_checkCapability('canWrite')) {
        return { error: 'Capability denied: canWrite required - grants are per-process; run vant org grant in the SAME process as this write (see lib/sandbox.js setScopes)', code: 'E_SANDBOX' };
    }

    // SECURITY: RLS check for teams
    const userCtx = options.userCtx;
    try {
        _checkRLS(userCtx, 'team:team', 'write');
    } catch (e) {
        return { error: 'RLS denied: ' + e.message, code: 'E_RLS' };
    }

    // QoS: Rate limit team creation
    const rateErr = _checkTeamRateSafe('team:create', 60000, 30);
    if (rateErr) return rateErr;

    // SECURITY: Quota check - prevent spam
    const maxTeams = _getMaxTeams();
    if (_teams.size >= maxTeams) {
        return { error: 'Team quota reached (max ' + maxTeams + ')', code: 'E_QUOTA' };
    }

    // SECURITY: Duplicate name check within same dept (case-insensitive, trimmed)
    // (D-1) options.dept accepts name or ID; org context inherited from the dept
    // record. Explicit-but-unresolvable ref = E_NOT_FOUND (no silent fallback).
    const deptId = options.dept !== undefined && options.dept !== null
        ? _resolveDeptRef(options.dept)
        : (Array.from(_depts.values())[0]?.id);
    if (options.dept && !deptId) return { error: 'Dept not found: ' + options.dept, code: 'E_NOT_FOUND' };
    if (!deptId) return { error: 'No department found', code: 'E_NOT_FOUND' };
    for (const [_id, team] of _teams) {
        if (team.name.toLowerCase() === name.toLowerCase() && team.dept === deptId) {
            return { error: 'Team already exists in this dept: ' + name, code: 'E_DUPLICATE' };
        }
    }

    const dept = deptId;

    const audit = _getAudit();
    const id = 'team_' + Date.now().toString(36) + Encrypt.key(8);
    const team = {
        id,
        name,
        dept,
        desc: options.desc || '',
        metadata: options.metadata || {},
        created: Date.now()
    };
    const snap = _snapshotOrgModel();
    _teams.set(id, team);
    _noteSeen('team', id);
    // (pass 115) Save outcome enforced — see createOrg.
    const save = _saveTeams();
    if (!save.ok) {
        _restoreOrgModel(snap);
        return _saveRefused(save, 'team');
    }
    audit.info(`[teams] Team created: ${name} (${id}) in dept ${dept}`);
    _emit('team:created', { id, name, dept, timestamp: Date.now() });
    return team;
}

/**
 * List teams (by dept or all)
 * @param {string|object} filter - dept ID string or {dept: 'id'} object
 */
function listTeams(filter) {
    const all = Array.from(_teams.values());
    // Handle both: listTeams('dept_id_or_name') and listTeams({dept: '...'})
    const deptRef = typeof filter === 'object' ? filter?.dept : filter;
    if (deptRef) {
        const deptId = _resolveDeptRef(deptRef) || deptRef;
        return all.filter(t => t.dept === deptId);
    }
    return all;
}

/**
 * Get team
 */
function getTeam(teamId) {
    return _teams.get(teamId);
}

/**
 * Delete team (cascades to roles/members)
 */
async function deleteTeam(teamId, options = {}) {
    // (D-5) dryRun: report what WOULD cascade without touching anything
    if (options.dryRun) {
        const roles = Array.from(_roles.values()).filter(r => r.team === teamId).map(r => r.id);
        const agents = Array.from(_assignments.values()).filter(a => a.team === teamId).map(a => a.agentId);
        return { dryRun: true, cascade: { teams: [teamId], roles, agents } };
    }
    if (!_teams.has(teamId)) return { error: 'Team not found', code: 'E_NOT_FOUND' };

    // (round 60) The snapshot is taken BEFORE the cascade. It used to be taken
    // AFTER the roles and assignments were already deleted, so a fail-closed
    // save refusal rolled back the TEAM only: the caller got
    // E_SAVE_REFUSED and was told nothing landed, while the team's roles and
    // every member assignment were already gone from memory (the next save
    // then persisted that silent loss).
    const snap = _snapshotOrgModel();

    // Delete all roles in team
    for (const [roleId, role] of _roles) {
        if (role.team === teamId) {
            _roles.delete(roleId);
        }
    }

    // Remove members from team
    for (const [agentId, assign] of _assignments) {
        if (assign.team === teamId) {
            _assignments.delete(agentId);
        }
    }

    _teams.delete(teamId);
    const save = _saveTeams();
    if (!save.ok) {
        _restoreOrgModel(snap);
        return _saveRefused(save, 'team delete');
    }
    _emit('team:deleted', { id: teamId, timestamp: Date.now() });
    return { deleted: true };  // roles/assignments removed above are implicit (team-scope)
}

// ==================== ROLES ====================

/**
 * Create role within team
 * Chain defines hierarchy: ['Engineer', 'Senior', 'Lead'] means Lead > Senior > Engineer
 * (D-4) sync like its create* siblings — callers must not need to await this
 * (D-1) options.team accepts name or ID; resolved ID is what gets stored
 */
function createRole(name, options = {}) {
    // SECURITY: Validate name (createRole previously skipped _validateName entirely)
    const nameCheck = _validateName(name, 'Role name');
    if (nameCheck.error) return nameCheck;
    name = nameCheck.value;

    // SECURITY: Capability check
    if (!_checkCapability('canWrite')) {
        return { error: 'Capability denied: canWrite required - grants are per-process; run vant org grant in the SAME process as this write (see lib/sandbox.js setScopes)', code: 'E_SANDBOX' };
    }

    // SECURITY: RLS check - parity with createOrg/createDept/createTeam.
    // (round 61) A configured RLS policy that denied `team:role` was never
    // consulted for a role create, so roles were the one orgchart entity a
    // per-context policy could not stop.
    const userCtx = options.userCtx;
    try {
        _checkRLS(userCtx, 'team:role', 'write');
    } catch (e) {
        return { error: 'RLS denied: ' + e.message, code: 'E_RLS' };
    }

    // SECURITY: Quota check - prevent spam
    const maxRoles = _getMaxRoles();
    if (_roles.size >= maxRoles) {
        return { error: 'Role quota reached (max ' + maxRoles + ')', code: 'E_QUOTA' };
    }

    const teamId = options.team !== undefined && options.team !== null
        ? _resolveTeamRef(options.team)
        : (Array.from(_teams.values())[0]?.id);
    if (options.team && !teamId) return { error: 'Team not found: ' + options.team, code: 'E_NOT_FOUND' };
    if (!teamId) return { error: 'No team found', code: 'E_NOT_FOUND' };

    // SECURITY: Duplicate name check within same team
    for (const [_id, role] of _roles) {
        if (role.name.toLowerCase() === name.toLowerCase() && role.team === teamId) {
            return { error: 'Role already exists in this team: ' + name, code: 'E_DUPLICATE' };
        }
    }

    const audit = _getAudit();
    const id = 'role_' + Date.now().toString(36) + Encrypt.key(8);
    const role = {
        id,
        name,
        team: teamId,
        chain: options.chain || [], // e.g., ['Engineer', 'Senior'] - Engineer reports to Senior
        // (round-13) Stored shape-unchecked: a string ""canRead"" was kept
        // as-is, and every `.includes` below then substring-matched (
        // `Read`, `nRea` all granted). Only exact strings are permissions.
        permissions: Array.isArray(options.permissions)
            ? options.permissions.filter((p) => typeof p === 'string')
            : [], // e.g., ['canWrite', 'canDeploy']
        metadata: options.metadata || {},
        created: Date.now()
    };
    const snap = _snapshotOrgModel();
    _roles.set(id, role);
    _noteSeen('role', id);
    // (pass 115) Save outcome enforced — see createOrg.
    const save = _saveTeams();
    if (!save.ok) {
        _restoreOrgModel(snap);
        return _saveRefused(save, 'role');
    }
    audit.info(`[teams] Role created: ${name} (${id}) in team ${teamId}`);
    _emit('team:roleCreated', { id, name, team: teamId, timestamp: Date.now() });
    return role;
}

/**
 * List roles (optionally by team)
 */
function listRoles(teamId) {
    const all = Array.from(_roles.values());
    if (teamId) return all.filter(r => r.team === teamId);
    return all;
}

/**
 * Get role
 */
function getRole(roleId) {
    return _roles.get(roleId);
}

/**
 * Get role chain (all roles this role reports to)
 */
function getRoleChain(roleId) {
    const role = _roles.get(roleId);
    if (!role) return [];
    return role.chain || [];
}

/**
 * Check if role has permission
 */
// (round-13) One shape-checked predicate for every permission read. A stored
// role whose `permissions` is a STRING substring-granted ("Read" matched
// "canRead"), and one whose permissions is an OBJECT threw out of the check —
// an availability denial at best, an accidental allow for any caller that
// catches and continues. Exact, string-only, fail-closed.
function _roleHasPermission(role, permission) {
    if (!role || typeof permission !== 'string') return false;
    const perms = Array.isArray(role.permissions) ? role.permissions : [];
    return perms.some((p) => typeof p === 'string' && p === permission);
}

function hasPermission(roleId, permission) {
    const role = _roles.get(roleId);
    if (!role) return false;
    return _roleHasPermission(role, permission);
}

// ==================== ASSIGNMENTS ====================

/**
 * Assign agent to team with role
 * Sync version - saves asynchronously in background
 * @param {string} agentId - Agent ID to assign
 * @param {object} options - { team, role, dept, org, reportsTo, brain }
 */
function assign(agentId, options = {}) {
    // VALIDATE: agentId must be a string ID (F-7 — objects/undefined produced
    // "Assigned agent [object Object]" nonsense records)
    if (!agentId || typeof agentId !== 'string') {
        return { error: 'agentId must be a string agent ID', code: 'E_INVALID_AGENT' };
    }

    // SECURITY: Capability check
    if (!_checkCapability('canWrite')) {
        return { error: 'Capability denied: canWrite required - grants are per-process; run vant org grant in the SAME process as this write (see lib/sandbox.js setScopes)', code: 'E_SANDBOX' };
    }

    // SECURITY: RLS check - parity with the create* siblings.
    // (round 61) `assign` was the other orgchart write with no per-context
    // policy check: an RLS rule that denied `team:assign` never saw it.
    const userCtx = options.userCtx;
    try {
        _checkRLS(userCtx, 'team:assign', 'write');
    } catch (e) {
        return { error: 'RLS denied: ' + e.message, code: 'E_RLS' };
    }

    // QoS: Rate limit assignments
    const rateLimitKey = options.org || options.dept || options.team || 'global';
    const rateErr = _checkTeamRateSafe(rateLimitKey, 60000, 30);
    if (rateErr) return rateErr;

    const audit = _getAudit();
    // (pass 89 — prime #104) Stored binding, read BEFORE resolution: a
    // partial re-assign must PRESERVE unspecified identity-scoping fields
    // (brain/org/dept/team/role) instead of smearing the caller's context
    // into them. {} on a first assign — nothing to preserve.
    const prev = _assignments.get(agentId) || {};
    const orgGiven = options.org !== undefined && options.org !== null;
    const deptGiven = options.dept !== undefined && options.dept !== null;
    const teamGiven = options.team !== undefined && options.team !== null;
    const roleGiven = options.role !== undefined && options.role !== null;

    // (D-1) every ref accepts name or ID; resolution order: role→team→dept→org so
    // partial context (e.g. just org+team) still resolves upward correctly
    let team = _resolveTeamRef(options.team);
    let dept = _resolveDeptRef(options.dept) || (team ? _teams.get(team)?.dept : null);
    let org = _resolveOrgRef(options.org) || (dept ? _depts.get(dept)?.org : null);
    let role = _resolveRoleRef(options.role, team);
    const reportsTo = options.reportsTo; // Agent ID this agent reports to

    // MULTIBRAIN: Get brain - explicit `brain:` wins; a re-assign WITHOUT
    // one KEEPS the stored brain (prime #104: the caller's current brain
    // smeared an explicitly-set field on partial updates). Only a first
    // assign falls back to the caller's current brain — checked via
    // options.brain PRESENCE, never via the already-resolved value.
    let brain;
    if (options.brain) {
        brain = options.brain;
    } else if (prev.brain !== undefined && prev.brain !== null) {
        brain = prev.brain;
    } else {
        // (pass 93) First-assign fallback resolves via state-store's
        // path-active resolver (VANT_BRAIN env > currentBrain) — the bare
        // currentBrain() bound first-assigns to 'vant' even under an env
        // brain (same seam as the agents spawn binding, this pass).
        try {
            const stateStore = require('./state-store');
            brain = stateStore.currentBrain();
        } catch (e) {
            try {
                const brainMod = require('./brain');
                brain = brainMod.currentBrain ? brainMod.currentBrain() : null;
            } catch (e2) {
                brain = null;
            }
        }
    }

    // VALIDATE: Entity existence — distinguish "given but unresolvable" from "not given"
    if (options.org && !org) {
        return { error: 'Org not found: ' + options.org, code: 'E_NOT_FOUND' };
    }
    if (options.dept && !dept) {
        return { error: 'Dept not found: ' + options.dept, code: 'E_NOT_FOUND' };
    }
    if (options.team && !team) {
        return { error: 'Team not found: ' + options.team, code: 'E_NOT_FOUND' };
    }
    if (options.role && !role) {
        return { error: 'Role not found: ' + options.role, code: 'E_NOT_FOUND' };
    }

    // VALIDATE: reportsTo agent exists in assignments (if specified)
    if (reportsTo && !_assignments.has(reportsTo)) {
        return { error: 'reportsTo agent not found: ' + reportsTo, code: 'E_NOT_FOUND' };
    }

    // (pass 89 — prime #104) PRESERVE unspecified fields: absent = "keep",
    // not "clear". Consistency guards drop a stale child when this call
    // introduced a NEW parent (old role under a new team, old team under
    // a new dept, old dept under a new org).
    if (org === null && !orgGiven && prev.org != null) org = prev.org;
    if (dept === null && !deptGiven && prev.dept != null &&
        (org === null || _depts.get(prev.dept)?.org === org)) dept = prev.dept;
    if (team === null && !teamGiven && prev.team != null &&
        (dept === null || _teams.get(prev.team)?.dept === dept)) team = prev.team;
    if (role === null && !roleGiven && prev.role != null &&
        (team === null || _roles.get(prev.role)?.team === team)) role = prev.role;

    // SECURITY: Hierarchical quota checks — SELF-EXCLUDED: an agent
    // re-assigned inside its own current org/dept/team must not consume a
    // slot against itself (a full org would reject its own member).
    if (org) {
        const maxPerOrg = _getMaxAgentsPerOrg();
        const usedInOrg = _countAgentsInOrg(org) - (prev.org === org ? 1 : 0);
        if (usedInOrg >= maxPerOrg) {
            return { error: 'Org agent quota reached (max ' + maxPerOrg + ')', code: 'E_QUOTA' };
        }
    }

    if (dept) {
        const maxPerDept = _getMaxAgentsPerDept();
        const usedInDept = _countAgentsInDept(dept) - (prev.dept === dept ? 1 : 0);
        if (usedInDept >= maxPerDept) {
            return { error: 'Dept agent quota reached (max ' + maxPerDept + ')', code: 'E_QUOTA' };
        }
    }

    if (team) {
        const maxPerTeam = _getMaxAgentsPerTeam();
        const usedInTeam = _countAgentsInTeam(team) - (prev.team === team ? 1 : 0);
        if (usedInTeam >= maxPerTeam) {
            return { error: 'Team agent quota reached (max ' + maxPerTeam + ')', code: 'E_QUOTA' };
        }
    }

    // SECURITY: Span of control check
    if (reportsTo) {
        const maxReports = _getMaxReportsPerAgent();
        if (_countReportsTo(reportsTo) >= maxReports) {
            return { error: 'Span of control exceeded (max ' + maxReports + ' reports per agent)', code: 'E_QUOTA' };
        }
    }

    // ESCROW: Check org budget (if escrow available). placement=false for
    // a pure partial re-assign that merely re-confirms the stored org —
    // re-confirming is not a spend (and must not be blocked by budget).
    const escrow = _getEscrow();
    const placement = org !== null && (orgGiven || deptGiven || teamGiven || prev.org !== org);
    if (escrow && placement) {
        const budgetCheck = escrow.canSpend(org, 1);
        if (!budgetCheck.allowed) {
            return { error: 'Org budget exceeded: ' + budgetCheck.reason, code: 'E_BUDGET' };
        }
    }

    const assignment = {
        agentId,
        org,
        dept,
        team,
        role,
        brain,  // MULTIBRAIN: Track which brain owns this agent
        reportsTo,
        assigned: Date.now()
    };

    const snap = _snapshotOrgModel();
    _assignments.set(agentId, assignment);
    _noteSeen('asg', agentId);
    // (pass 115) Save outcome enforced — see createOrg.
    const save = _saveTeams();
    if (!save.ok) {
        _restoreOrgModel(snap);
        return _saveRefused(save, 'assignment');
    }

    // ESCROW: Record spend (if escrow available) — placement ops only
    if (escrow && placement) {
        escrow.recordSpend(org, 1);
    }

    audit.info(`[teams] Assigned agent ${agentId} to org ${org}, dept ${dept}, team ${team}, brain ${brain}, reportsTo ${reportsTo}`);
    _emit('team:assigned', { agentId, org, dept, team, role, brain, reportsTo, timestamp: Date.now() });
    return assignment;
}

/**
 * Get agent's assignment
 */
function getAssignment(agentId) {
    return _assignments.get(agentId);
}

/**
 * List all assignments (optionally by team/org/brain)
 */
function listAssignments(options = {}) {
    let all = Array.from(_assignments.values());
    if (options.org) all = all.filter(a => a.org === options.org);
    if (options.dept) all = all.filter(a => a.dept === options.dept);
    if (options.team) all = all.filter(a => a.team === options.team);
    if (options.brain) all = all.filter(a => a.brain === options.brain);  // MULTIBRAIN
    return all;
}

/**
 * MULTIBRAIN: Get brain for an agent
 * @param {string} agentId - Agent ID
 * @returns {string|null} Brain name or null
 */
function getAgentBrain(agentId) {
    const assign = _assignments.get(agentId);
    return assign ? assign.brain : null;
}

/**
 * MULTIBRAIN: List agents by brain
 * @param {string} brain - Brain name
 * @returns {Array} Array of agent IDs
 */
function listAgentsByBrain(brain) {
    const all = Array.from(_assignments.values());
    return all.filter(a => a.brain === brain).map(a => a.agentId);
}

/**
 * Remove agent from team
 */
async function unassign(agentId) {
    const snap = _snapshotOrgModel();
    const removed = _assignments.delete(agentId);
    if (removed) {
        const save = _saveTeams();
        if (!save.ok) {
            _restoreOrgModel(snap);
            return _saveRefused(save, 'unassign');
        }
        _emit('team:unassigned', { agentId, timestamp: Date.now() });
    }
    return { removed };
}

// ==================== PERMISSIONS & FLOW ====================

/**
 * Check if agent can perform action (based on role chain + trust)
 */
function can(agentId, permission) {
    const assign = _assignments.get(agentId);
    if (!assign || !assign.role) return false;

    // Check role and all roles in chain
    const role = _roles.get(assign.role);
    if (!role) return false;

    // Direct permission
    if (_roleHasPermission(role, permission)) {
        // TRUST: If role grants permission, also check trust minimum
        return _checkTrustThreshold(agentId, permission);
    }

    // Check chain
    for (const chainRoleName of role.chain || []) {
        const chainRole = Array.from(_roles.values()).find(r =>
            r.team === role.team && r.name === chainRoleName
        );
        if (chainRole && _roleHasPermission(chainRole, permission)) {
            return _checkTrustThreshold(agentId, permission);
        }
    }

    return false;
}

/**
 * Check trust threshold for permission (v0.8.6)
 * Low trust can be a security risk regardless of role
 */
function _checkTrustThreshold(agentId, permission) {
    const trust = _getTrust();
    if (!trust || !trust.getScore) return true; // No trust, allow

    const score = trust.getScore(agentId);

    // Critical permissions require minimum trust
    const CRITICAL_PERMS = {
        'canDeploy': 0.6,
        'canExecute': 0.6,
        'canDelete': 0.7,
        'canWrite': 0.5,
        'canAdmin': 0.8
    };

    const minTrust = CRITICAL_PERMS[permission];
    if (minTrust !== undefined) {
        return score >= minTrust;
    }

    // Default: trust below 0.3 is suspicious
    return score >= 0.3;
}

/**
 * Get delegation path (who can delegate to whom)
 */
function getDelegationPath(fromAgentId, toAgentId) {
    const fromAssign = _assignments.get(fromAgentId);
    const toAssign = _assignments.get(toAgentId);

    if (!fromAssign || !toAssign) return null;

    // Same team - can delegate
    if (fromAssign.team === toAssign.team) return ['same_team'];

    // Check role hierarchy
    const fromRole = fromAssign.role ? _roles.get(fromAssign.role) : null;
    const toRole = toAssign.role ? _roles.get(toAssign.role) : null;

    if (fromRole && toRole) {
        // fromRole is higher in chain than toRole
        if (toRole.chain.includes(fromRole.name)) return ['role_hierarchy'];
    }

    // Check dept hierarchy
    if (fromAssign.dept === toAssign.dept) return ['same_dept'];
    if (fromAssign.org === toAssign.org) return ['same_org'];

    return null;
}

/**
 * Get accountability chain (who is responsible for agent)
 */
function getAccountabilityChain(agentId) {
    const assign = _assignments.get(agentId);
    if (!assign) return [];

    const chain = [assign.agentId];

    // Find supervisor (role higher in chain)
    if (assign.role) {
        const role = _roles.get(assign.role);
        if (role && role.chain.length > 0) {
            const supervisorRole = Array.from(_roles.values()).find(r =>
                r.team === role.team && r.name === role.chain[role.chain.length - 1]
            );
            if (supervisorRole) {
                // Find agent with this role
                for (const [aId, a] of _assignments) {
                    if (a.role === supervisorRole.id && aId !== agentId) {
                        chain.push(aId);
                        break;
                    }
                }
            }
        }
    }

    return chain;
}

// ==================== HIERARCHY TRAVERSAL ====================

/**
 * Get full hierarchy for an agent
 */
function getHierarchy(agentId) {
    const assign = _assignments.get(agentId);
    if (!assign) return null;

    return {
        org: assign.org ? _orgs.get(assign.org) : null,
        dept: assign.dept ? _depts.get(assign.dept) : null,
        team: assign.team ? _teams.get(assign.team) : null,
        role: assign.role ? _roles.get(assign.role) : null,
        assignment: assign
    };
}

/**
 * Get team members
 */
function getTeamMembers(teamId) {
    const members = [];
    for (const [agentId, assign] of _assignments) {
        if (assign.team === teamId) {
            members.push({ agentId, ...assign });
        }
    }
    return members;
}

/**
 * Get department members
 */
function getDeptMembers(deptId) {
    const members = [];
    for (const [agentId, assign] of _assignments) {
        if (assign.dept === deptId) {
            members.push({ agentId, ...assign });
        }
    }
    return members;
}

/**
 * Get organization members
 */
function getOrgMembers(orgId) {
    const members = [];
    for (const [agentId, assign] of _assignments) {
        if (assign.org === orgId) {
            members.push({ agentId, ...assign });
        }
    }
    return members;
}

// ==================== MULTIBRAIN STACK SUPPORT ====================

/**
 * Read one brain's persisted org model inside its own active context.
 * The stack walk must not rely on the process-wide in-memory maps: those hold
 * the active brain only, and pushBrain()/removeBrain() are no-ops for a name
 * already on the stack. Read the store per brain and never mutate the stack.
 */
function _stackBrainModel(brain, brainName) {
    return brain.withActiveBrain(brainName, () => {
        const Storage = require('./storage');
        const cfg = _getConfig();
        const override = cfg && cfg.get ? cfg.get('teams.store', null) : null;
        const store = override
            ? _getStore()
            : new Storage.FileStorage({ basePath: path.resolve('models', 'private', brainName, 'orgchart') });
        const file = override ? _getStoreFile() : 'teams.json';
        if (!store.has(file)) {
            return { orgs: [], depts: [], teams: [], roles: [], assignments: [] };
        }
        const raw = store.read(file);
        if (raw === null || raw === undefined) {
            return { orgs: [], depts: [], teams: [], roles: [], assignments: [] };
        }
        const parsed = JSON.parse(raw);
        const rows = (value) => (Array.isArray(value)
            ? value.filter((row) => row && typeof row === 'object')
            : []);
        return {
            orgs: rows(parsed && parsed.orgs),
            depts: rows(parsed && parsed.depts),
            teams: rows(parsed && parsed.teams),
            roles: rows(parsed && parsed.roles),
            assignments: rows(parsed && parsed.assignments)
        };
    });
}

/**
 * List organizations from all brains in the stack
 * @param {Object} _options - Filter options (reserved)
 * @returns {Array} Combined orgs from all brains
 */
function listStackOrgs(_options = {}) {
    const brain = require('./brain');
    const stack = brain.getStack();
    const results = [];

    for (const brainName of stack) {
        try {
            const model = _stackBrainModel(brain, brainName);
            for (const org of model.orgs) {
                results.push({ ...org, brain: brainName });
            }
        } catch (e) {
            // Skip brains that fail
        }
    }

    return results;
}

/**
 * Get organization by ID from all brains in stack
 * @param {string} orgId - Organization ID
 * @param {Object} _options - Options
 * @returns {Object} Org if found
 */
function getStackOrg(orgId, _options = {}) {
    const brain = require('./brain');
    const stack = brain.getStack();

    for (const brainName of stack) {
        try {
            const model = _stackBrainModel(brain, brainName);
            const org = model.orgs.find((row) => row && row.id === orgId);
            if (org) return { ...org, brain: brainName };
        } catch (e) {
            // Try next brain
        }
    }

    return null;
}

/**
 * List teams from all brains in the stack
 * @param {Object} options - Filter options
 * @returns {Array} Combined teams from all brains
 */
function listStackTeams(options = {}) {
    const brain = require('./brain');
    const stack = brain.getStack();
    const results = [];
    const deptRef = typeof options === 'object' ? (options && options.dept) : options;

    for (const brainName of stack) {
        try {
            const model = _stackBrainModel(brain, brainName);
            let teams = model.teams;
            if (deptRef) {
                let deptId = model.depts.some((d) => d && d.id === deptRef) ? deptRef : null;
                if (!deptId) {
                    const lower = String(deptRef).toLowerCase();
                    const matches = model.depts.filter((d) => d && typeof d.name === 'string' && d.name.toLowerCase() === lower);
                    deptId = matches.length === 1 ? matches[0].id : deptRef;
                }
                teams = teams.filter((team) => team && team.dept === deptId);
            }
            for (const team of teams) {
                results.push({ ...team, brain: brainName });
            }
        } catch (e) {
            // Skip brains that fail
        }
    }

    return results;
}

/**
 * Get team by ID from all brains in stack
 * @param {string} teamId - Team ID
 * @param {Object} _options - Options
 * @returns {Object} Team if found
 */
function getStackTeam(teamId, _options = {}) {
    const brain = require('./brain');
    const stack = brain.getStack();

    for (const brainName of stack) {
        try {
            const model = _stackBrainModel(brain, brainName);
            const team = model.teams.find((row) => row && row.id === teamId);
            if (team) return { ...team, brain: brainName };
        } catch (e) {
            // Try next brain
        }
    }

    return null;
}

/**
 * Get full hierarchy across all brains in stack
 * @returns {Object} Combined hierarchy
 */
function getStackHierarchy() {
    const brain = require('./brain');
    const stack = brain.getStack();
    const results = {
        source: 'stack',
        brains: stack,
        orgs: [],
        teams: [],
        agents: []
    };

    for (const brainName of stack) {
        try {
            const model = _stackBrainModel(brain, brainName);
            for (const org of model.orgs) results.orgs.push({ ...org, brain: brainName });
            for (const team of model.teams) results.teams.push({ ...team, brain: brainName });
            for (const assignment of model.assignments) results.agents.push({ ...assignment, brain: brainName });
        } catch (e) {
            // Skip brains that fail
        }
    }

    return results;
}

// ==================== EXPORTS ====================

module.exports = {
    // Organizations
    createOrg,
    listOrgs,
    getOrg,
    updateOrg,
    deleteOrg,

    // (pass 89 — prime #101) Drain pending org-model persistence.
    flush,

    // Departments
    createDept,
    listDepts,
    getDept,
    deleteDept,

    // Teams
    createTeam,
    listTeams,
    getTeam,
    deleteTeam,

    // Roles
    createRole,
    listRoles,
    getRole,
    getRoleChain,
    hasPermission,

    // Assignments
    assign,
    getAssignment,
    listAssignments,
    unassign,

    // MULTIBRAIN
    getAgentBrain,  // Get brain for an agent
    listAgentsByBrain,  // List agents by brain

    // MULTIBRAIN STACK
    listStackOrgs,
    getStackOrg,
    listStackTeams,
    getStackTeam,
    getStackHierarchy,

    // Permissions & Flow
    can,
    getDelegationPath,
    getAccountabilityChain,

    // Hierarchy
    getHierarchy,
    getTeamMembers,
    getDeptMembers,
    getOrgMembers,

    // Config
    getStorePath: _getStorePath,
    getMaxOrgs: _getMaxOrgs,
    getMaxDepts: _getMaxDepts,
    getMaxTeams: _getMaxTeams,
    getMaxRoles: _getMaxRoles,
    // Hierarchical agent limits
    getMaxAgentsPerOrg: _getMaxAgentsPerOrg,
    getMaxAgentsPerDept: _getMaxAgentsPerDept,
    getMaxAgentsPerTeam: _getMaxAgentsPerTeam,
    getMaxReportsPerAgent: _getMaxReportsPerAgent,
    // Count helpers
    getOrgAgentCount: _countAgentsInOrg,
    getDeptAgentCount: _countAgentsInDept,
    getTeamAgentCount: _countAgentsInTeam,
    getAgentReportsCount: _countReportsTo,

    // Horcrux state
    gatherState,
    restoreState,
    migrateLegacyState,

    // (pass 53) Cross-node refresh seam: re-read the org model from disk
    // (merge-only) so a long-lived process sees other processes' writes.
    // _resetHydration is the tests/ops reset (consensus/market naming).
    refresh,
    _resetHydration,
    _refreshSync
};

// ==================== HORCRUX GATHER/RESTORE ====================
function gatherState() {
    return {
        orgs: Array.from(_orgs.entries()),
        depts: Array.from(_depts.entries()),
        teams: Array.from(_teams.entries()),
        roles: Array.from(_roles.entries()),
        assignments: Array.from(_assignments.entries()),
        count: _orgs.size,
        gatheredAt: Date.now()
    };
}
// (pass 89 — prime #101) Stays SYNC, and now GUARANTEED to persist:
// _saveTeams() writes synchronously (store.write is sync; withLockSync runs
// the body synchronously when the lock is available), so by the time
// restoreState returns the store file is on disk — callers awaiting it
// (transform.restore) or not both see the write land before any exit.
// (The earlier async variant broke sync consumers: restoreState's result
// object and its synchronous E_LEGACY_FORMAT throw.)
// (pass 115) The return reports `persisted` honestly: under a fail-closed
// lock refusal the write is refused (and logged); restoreState runs at boot
// before any peer contention, so the refusal path is defensive only.
function restoreState(data) {
    // (pass 27) STRICT single format: gatherState()'s Map-entries form
    // ([k, v] pairs) is the ONLY accepted input. The legacy store-file array
    // form (plain entity objects) is rejected — migrate it first with
    // teams.migrateLegacyState(). Per the no-legacy-code policy: no dual
    // parsing. Validation runs BEFORE the maps are cleared, so a rejected
    // payload leaves current state untouched.
    const COLLECTIONS = [
        ['orgs', _orgs, 'id'], ['depts', _depts, 'id'], ['teams', _teams, 'id'],
        ['roles', _roles, 'id'], ['assignments', _assignments, 'agentId']
    ];
    const sizes = () => ({ orgs: _orgs.size, depts: _depts.size, teams: _teams.size, roles: _roles.size, assignments: _assignments.size });
    const KINDS = { orgs: 'org', depts: 'dept', teams: 'team', roles: 'role', assignments: 'asg' };
    // (round 53) An absent payload, or an object carrying NONE of our sections,
    // used to clear every map, persist the wipe, and answer `restored:true`.
    // Presence is validated before anything is touched - the round-51 contract
    // the rest of the restoreState family already follows.
    if (!data || typeof data !== 'object') {
        return { restored: false, installed: 0, reason: 'no_data', invalid: false, ...sizes() };
    }
    const sections = COLLECTIONS.filter(([name]) => data[name] !== undefined);
    if (sections.length === 0) {
        return { restored: false, installed: 0, reason: 'invalid_payload', invalid: true, ...sizes() };
    }
    const problems = [];
    for (const [name] of COLLECTIONS) {
        const arr = data[name];
        if (arr === undefined) continue;
        if (!Array.isArray(arr)) { problems.push(name + ': not an array'); continue; }
        arr.forEach((o, i) => {
            const keyField = COLLECTIONS.find(c => c[0] === name)[2];
            if (!Array.isArray(o) || o.length !== 2 || !o[0] || !o[1] || o[0] !== o[1][keyField]) {
                problems.push(name + '[' + i + ']: not a [key, entity] entries pair with matching ' + keyField);
            }
        });
    }
    if (problems.length) {
        const err = new Error('teams.restoreState: legacy/invalid format rejected — ' +
            problems.slice(0, 3).join('; ') + '. Convert with teams.migrateLegacyState(legacyData) first.');
        err.code = 'E_LEGACY_FORMAT';
        throw err;
    }

    const count = (arr) => (Array.isArray(arr) ? arr.length : 0);
    const input = { orgs: count(data.orgs), depts: count(data.depts), teams: count(data.teams) };
    const installed = COLLECTIONS.reduce((n, [name]) => n + count(data[name]), 0);
    // (round 53) An all-empty snapshot is NOT a wipe here. The state store's
    // merged write only ADOPTS rows (the round-43 merge-only rule), so clearing
    // memory and saving resurrects every row from disk on the next hydrate -
    // the old code cleared memory, persisted the wipe it never made, and called
    // it a restore. Say what actually happens: nothing landed, nothing cleared.
    if (installed === 0) {
        return {
            restored: false,
            installed: 0,
            reason: 'empty_snapshot',
            invalid: false,
            cleared: false,
            persisted: true,
            ...sizes(),
            input
        };
    }

    // Valid: wipe + rehydrate + persist
    _orgs.clear();
    _depts.clear();
    _teams.clear();
    _roles.clear();
    _assignments.clear();
    for (const [name, map] of COLLECTIONS) {
        const arr = data[name];
        if (!arr) continue;
        arr.forEach((o) => { map.set(o[0], o[1]); });
        // keep assignment key shape: entries are [agentId, assignment]
        // (round 60) A restored row is a row this process HAS, so it must be
        // noted in the tombstone set. Without it the very next _saveTeams()
        // hydrates the store, sees an id it never saw and not in memory (the
        // row was JUST deleted), and re-adopts it: a removal answered
        // {deleted:true} and the row came back in memory AND on disk. Same
        // fix the agent roster got for terminate (lib/agents, pass 116).
        for (const entry of arr) _noteSeen(KINDS[name], entry[0]);
    }
    // Persist the rehydrated state to the (brain-scoped) store — the save
    // is synchronous, so this line is the durability guarantee (pass 89,
    // prime #101). (pass 115) _saveTeams is sync now; the outcome is logged
    // inside it. restoreState stays best-effort by contract (exit path).
    const save = _saveTeams();
    // `restored` means rows LANDED and were adopted by the store.
    return {
        restored: true,
        installed,
        reason: undefined,
        invalid: false,
        persisted: !!(save && save.ok),
        ...sizes(),
        input
    };
}

/**
 * (pass 27) Migrate a legacy store-file shaped payload (plain entity
 * objects) into the strict gatherState() entries format. The bridge for
 * old horcruxes: migrateLegacyState(legacy).orgs etc. feed restoreState.
 * Pure — validates and converts without touching live state.
 *
 * @param {Object} legacy - { orgs?, depts?, teams?, roles?, assignments? }
 *        where each is an array of plain entity objects (or entries, which
 *        pass through unchanged)
 * @returns {{ converted: Object, counts: Object }} entries-shaped payload
 * @throws when a payload section is neither entries nor entity objects with ids
 */
function migrateLegacyState(legacy) {
    if (!legacy || typeof legacy !== 'object') {
        throw new errors.VantError('teams.migrateLegacyState: payload object required', { code: errors.CODES.VAF_INPUT_INVALID });
    }
    const KEY_BY_SECTION = { orgs: 'id', depts: 'id', teams: 'id', roles: 'id', assignments: 'agentId' };
    const converted = {};
    const counts = {};
    for (const [name, keyField] of Object.entries(KEY_BY_SECTION)) {
        const arr = legacy[name];
        if (arr === undefined) continue;
        if (!Array.isArray(arr)) throw new errors.VantError('migrateLegacyState: ' + name + ' must be an array', { code: errors.CODES.VAF_INPUT_INVALID });
        converted[name] = arr.map((o) => {
            if (Array.isArray(o) && o.length === 2 && o[0] && o[1] && o[0] === o[1].id) return o; // already entries
            const key = o && o[keyField];
            if (!key || typeof o !== 'object') {
                throw new errors.VantError('migrateLegacyState: ' + name + ' entry missing ' + keyField, { code: errors.CODES.VAF_INPUT_INVALID });
            }
            return [key, o];
        });
        counts[name] = converted[name].length;
    }
    return { converted, counts };
}
