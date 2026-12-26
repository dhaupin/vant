/**
 * Agent isolation (vant#587)
 *
 * THE GAP: row-level security (lib/rls.js) scopes resources for USERS. A crew
 * agent is a separate principal, but nothing at the storage boundary compared
 * the caller to the brain it was naming: any code that could construct a path
 * under `models/private/<other-brain>/` read another agent's private state.
 * The brain layout implies isolation; this module makes it a refusal.
 *
 * THE LAW (one place, both storage directions):
 *   - A caller is resolved from, in order: an explicit `principal` option,
 *     `VANT_AGENT_ID`, the agents registry's current id, else `default`.
 *   - The STORAGE SEAM enforces only when the process carries an identity
 *     (`VANT_AGENT_ID`, or a caller that passes `principal` explicitly). A
 *     process with neither is the operator seat, and the check costs one env
 *     read - it never loads the registry or the brain module for it. The
 *     registry fallback exists for direct API callers.
 *   - `default` (and the operator aliases) is the HUMAN seat: it owns every
 *     brain, so it is never isolated. This is the honest limit - a process
 *     that runs without an agent id is the operator, not a crew member.
 *   - Any other caller may read/write a path under
 *     `models/private/<brain>/` only when `<brain>` is its own brain
 *     (its registry `brain`, else the active brain) or a live SHARE grants
 *     it that brain.
 *   - A refusal is typed (`E_AGENT_ISOLATED`) and audited
 *     (`agents:isolated`), and a grant is audited (`agents:share:grant`).
 *
 * SHARES: an explicit, dated grant from the owner to the grantee, persisted
 * in the brain's protocol state (`state/agent-shares.json`) and listed by
 * `vant agents share --list`. A share can name a brain (all files) or one
 * path under it. Grants expire when they carry `expiresAt`.
 *
 * NOT claimed: this is not a privilege boundary against a process that can
 * set `VANT_AGENT_ID` or run raw `fs` calls. It closes the NAMED hole - the
 * storage seam a tool reaches through - and the threat model says so.
 *
 * Pins: tests/agent-isolation.test.js
 */

'use strict';

const path = require('path');
const errors = require('./error');

const STATE_FILE = 'state/agent-shares.json';
const PRINCIPAL_RE = /^[a-zA-Z0-9_.-]{1,64}$/;
const BRAIN_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;

// The human/local seat. These own every brain on the install; they are the
// operator, not a member of a crew.
const OPERATOR_PRINCIPALS = new Set(['default', 'operator', 'cli', 'system', 'human']);

let _hydrated = false;
let _shares = []; // [{ owner, grantee, scope, path, at, by, reason, expiresAt }]
// A grant table, not a log: one live row per (owner, grantee, scope, path),
// so the cap is a ceiling on the crew an install can carry. Past it the
// oldest row is dropped (fail-closed: sharing stops, it never widens).
const MAX_SHARES = 1024;
// (vant#587) Re-entrancy guard. Filing the `agents:isolated` row itself goes
// through the storage seam; if that write were refused, audit would refuse and
// the refusal would file another row. While a row is being written the seam
// stays open - the audit trail can never be the thing isolation blocks.
let _auditDepth = 0;

function _stateStore() {
    return require('./state-store');
}

function _audit(action, data) {
    try { require('./audit').log(action, data); } catch (e) { /* audit never blocks a read */ }
}

/**
 * Resolve the calling principal. Explicit option wins, then the process
 * identity (`VANT_AGENT_ID`), then the agents registry's current id, then the
 * human seat.
 */
function principal(opts = {}) {
    const explicit = opts.principal || opts.agentId;
    if (typeof explicit === 'string' && explicit.trim()) return explicit.trim();
    const env = process.env.VANT_AGENT_ID;
    if (typeof env === 'string' && env.trim()) return env.trim();
    try {
        const agents = require('./agents');
        if (agents && typeof agents.getCurrentAgentId === 'function') {
            const id = agents.getCurrentAgentId();
            if (typeof id === 'string' && id.trim() && id !== 'default') return id.trim();
        }
    } catch (e) { /* agents subsystem unavailable: human seat */ }
    return 'default';
}

function isOperator(id) {
    return !id || OPERATOR_PRINCIPALS.has(String(id).toLowerCase());
}

/**
 * The brain directories a principal may reach WITHOUT a share:
 *   1. its registry `brain` (a per-agent private brain), and
 *   2. its own name (a crew agent whose brain directory is its principal), and
 *   3. the install's ACTIVE brain - the shared working brain every agent on
 *      this install boots on - but ONLY when the registry names no brain for
 *      this principal.
 *
 * (vant#587 follow-up) The active brain is a FALLBACK, not an extra grant.
 * Measured before this: an agent whose registry row named brain 'x' still read
 * the active brain 'y' with no share, because the active brain was added
 * unconditionally. A spawned agent is normally bound to the brain it booted
 * on, so that row already names the active brain - the fallback only serves a
 * caller the registry cannot describe.
 */
function brainsFor(id) {
    const out = new Set();
    let registered = null;
    try {
        const agents = require('./agents');
        const row = agents && typeof agents.get === 'function' ? agents.get(id) : null;
        if (row && typeof row.brain === 'string' && BRAIN_RE.test(row.brain) && row.brain !== '.') {
            registered = row.brain;
            out.add(registered);
        }
    } catch (e) { /* no registry: the active brain is the fallback below */ }
    if (BRAIN_RE.test(String(id))) out.add(String(id));
    if (!registered) {
        try {
            const brain = require('./brain');
            if (brain && typeof brain.getCurrentBrain === 'function') out.add(brain.getCurrentBrain());
        } catch (e) { /* no brain subsystem: nothing to compare against */ }
    }
    // The env pin is where the protocol state store writes (state-store reads
    // VANT_BRAIN first), so the caller's own audit rows must be writable some
    // times before the brain module agrees with the env.
    if (process.env.VANT_BRAIN && BRAIN_RE.test(process.env.VANT_BRAIN)) out.add(process.env.VANT_BRAIN);
    out.delete('');
    return [...out];
}

/** The first brain directory a principal claims (kept for callers/reporting). */
function brainDirFor(id) {
    const list = brainsFor(id);
    return list.length ? list[0] : null;
}

/**
 * Classify an absolute (or repo-relative) path: when it lives under
 * `<...>/models/private/<brain>/`, answer `<brain>`; otherwise null.
 * Segment-based on purpose - it holds for the repo tree, a tarball install,
 * and a test fixture under os.tmpdir().
 */
function privateBrainOf(filePath) {
    if (typeof filePath !== 'string' || !filePath) return null;
    const parts = filePath.split(/[\\/]+/).filter(Boolean);
    for (let i = 0; i + 2 < parts.length; i++) {
        if (parts[i] === 'models' && parts[i + 1] === 'private') {
            const name = parts[i + 2];
            if (BRAIN_RE.test(name)) return name;
        }
    }
    return null;
}

function _apply(data) {
    if (!data || typeof data !== 'object' || !Array.isArray(data.shares)) return;
    _shares = data.shares.filter((s) => s && typeof s === 'object'
        && typeof s.owner === 'string' && typeof s.grantee === 'string'
        && (s.scope === 'brain' || s.scope === 'path'));
}

function _hydrate() {
    if (_hydrated) return;
    _hydrated = true;
    try {
        const { store, file } = _stateStore().getStore(STATE_FILE);
        if (!store.has(file)) return;
        const raw = store.read(file);
        if (!raw) return;
        _apply(JSON.parse(raw));
    } catch (e) {
        // An unreadable share store is NOT "no shares": that would fail open.
        // Keep the in-memory list (empty) but remember the doubt, so a check
        // refuses nothing it can name and the caller can see the state.
        _hydrateError = e.message || String(e);
    }
}
let _hydrateError = null;

/** Re-read the share store (tests and a long-lived CLI want a fresh view). */
function reload() {
    _hydrated = false;
    _shares = [];
    _hydrateError = null;
    _hydrate();
    return { shares: _shares.length, error: _hydrateError };
}

function _persist() {
    const { store, file } = _stateStore().getStore(STATE_FILE);
    store.write(file, JSON.stringify({
        kind: 'vant-protocol-state',
        module: 'agent-isolation',
        shares: _shares,
        savedAt: Date.now()
    }, null, 2), { mode: 0o600 });
}

function _normPath(p) {
    return String(p).replace(/\\/g, '/');
}

/**
 * ONE form for a share path: brain-relative, POSIX, no './', no trailing '/'.
 * Answers null when the value cannot be a share path (absolute, a drive
 * letter, or a '..' segment). A share and a file must be compared in the same
 * space; the old code compared the STORED relative path with a full path.
 */
function _sharePath(p) {
    const norm = _normPath(p).trim();
    if (norm.startsWith('/')) return null;                 // absolute
    const parts = norm.split('/').filter((s) => s && s !== '.');
    if (!parts.length || parts.includes('..') || /^[a-zA-Z]:$/.test(parts[0])) return null;
    return parts.join('/');
}

/**
 * The part of `filePath` under `<...>/models/private/<owner>/`, POSIX, or null
 * when the path is not inside that brain. Segment-based, like
 * `privateBrainOf`, so it holds for the repo tree, a tarball install and a
 * test fixture under os.tmpdir().
 */
function _relInBrain(filePath, owner) {
    const parts = _normPath(filePath).split('/').filter(Boolean);
    for (let i = 0; i + 3 < parts.length; i++) {
        if (parts[i] === 'models' && parts[i + 1] === 'private' && parts[i + 2] === owner) {
            return parts.slice(i + 3).join('/');
        }
    }
    return null;
}

/**
 * Does a live share let `grantee` reach `owner`'s brain (or one path in it)?
 */
function shareFor(owner, grantee, filePath = null) {
    _hydrate();
    const now = Date.now();
    const target = filePath ? _relInBrain(filePath, owner) : null;
    return _shares.find((s) => {
        if (s.owner !== owner || s.grantee !== grantee) return false;
        if (Number(s.expiresAt) > 0 && Number(s.expiresAt) <= now) return false;
        if (s.scope === 'brain') return true;
        if (!target || typeof s.path !== 'string' || !s.path) return false;
        const sharePath = _sharePath(s.path);
        if (!sharePath) return false;
        return target === sharePath || target.startsWith(sharePath + '/');
    }) || null;
}

/**
 * The one enforcement point. Throws `E_AGENT_ISOLATED` when `caller` names a
 * private brain that is not its own and no live share grants it.
 *
 * @param {string} filePath  the path about to be read/written
 * @param {object} [opts]    { op: 'read'|'write'|'delete', principal }
 * @returns {{ allowed: true, brain: string|null, shared: boolean }}
 */
function checkPath(filePath, opts = {}) {
    const owner = privateBrainOf(filePath);
    if (!owner) return { allowed: true, brain: null, shared: false };

    // The operator seat: no explicit principal and no process identity. Keep
    // this branch require-free - it runs on every brain read on a stock
    // install, and loading the registry here would re-enter modules that are
    // mid-init during boot.
    if (!opts.principal && !opts.agentId && !process.env.VANT_AGENT_ID) {
        return { allowed: true, brain: owner, shared: false };
    }

    const caller = principal(opts);
    if (isOperator(caller)) return { allowed: true, brain: owner, shared: false };

    if (brainsFor(caller).includes(owner)) return { allowed: true, brain: owner, shared: false };

    const share = shareFor(owner, caller, filePath);
    if (share) return { allowed: true, brain: owner, shared: true, share };

    // The row is being written right now: never refuse the audit write itself.
    if (_auditDepth > 0) return { allowed: true, brain: owner, shared: false, auditBypass: true };

    const op = opts.op === 'write' ? 'write' : (opts.op === 'delete' ? 'delete' : 'read');
    _auditDepth++;
    try {
        _audit('agents:isolated', {
            principal: caller,
            brain: owner,
            op,
            path: _normPath(filePath).slice(0, 240)
        });
    } finally {
        _auditDepth--;
    }
    throw new errors.VantError(
        `Agent isolation: ${caller} may not ${op} brain '${owner}' (no share grants it)`,
        { code: 'E_AGENT_ISOLATED', retryable: false }
    );
}

function _validBrain(name) {
    return typeof name === 'string' && BRAIN_RE.test(name);
}

/**
 * Grant `grantee` access to `owner`'s private brain (scope 'brain') or to one
 * path under it (scope 'path'). Audited. Idempotent on an identical grant.
 */
function grant(owner, grantee, opts = {}) {
    _hydrate();
    if (!_validBrain(owner)) {
        throw new errors.VantError(`Invalid brain/owner name ${JSON.stringify(owner)}`, { code: 'VAF_INPUT_INVALID', retryable: false });
    }
    if (typeof grantee !== 'string' || !PRINCIPAL_RE.test(grantee) || isOperator(grantee)) {
        throw new errors.VantError(`Invalid grantee ${JSON.stringify(grantee)}`, { code: 'VAF_INPUT_INVALID', retryable: false });
    }
    const scope = opts.path ? 'path' : 'brain';
    let sharePath = null;
    if (scope === 'path') {
        sharePath = _sharePath(opts.path);
        if (!sharePath || path.isAbsolute(sharePath)) {
            throw new errors.VantError('A path share must be a relative path under the brain', { code: 'VAF_INPUT_INVALID', retryable: false });
        }
    }
    const row = {
        owner,
        grantee,
        scope,
        ...(sharePath ? { path: sharePath } : {}),
        at: new Date().toISOString(),
        by: opts.by || principal({ principal: opts.byPrincipal }),
        ...(opts.reason ? { reason: String(opts.reason).slice(0, 200) } : {}),
        ...(Number(opts.ttlMs) > 0 ? { expiresAt: Date.now() + Number(opts.ttlMs) } : {})
    };
    _shares = _shares.filter((s) => !(s.owner === row.owner && s.grantee === row.grantee && s.scope === row.scope && s.path === row.path));
    _shares.push(row);
    _sweep(MAX_SHARES);
    try { _persist(); } catch (e) { /* the grant still applies in-process */ }
    _audit('agents:share:grant', { owner, grantee, scope, path: sharePath || null, by: row.by });
    return { ...row };
}

/** Remove a grant (all grants between the pair when no scope is given). */
function revoke(owner, grantee, opts = {}) {
    _hydrate();
    let wantPath = null;
    if (opts.path) {
        wantPath = _sharePath(opts.path);
        if (!wantPath) {
            // An invalid path names no share. Refuse it instead of letting a
            // null comparison drop the pair's brain-wide grants.
            return { removed: 0, reason: 'invalid_path', code: errors.CODES.VAF_INPUT_INVALID };
        }
    }
    const before = _shares.length;
    _shares = _shares.filter((s) => {
        if (s.owner !== owner || s.grantee !== grantee) return true;
        if (wantPath) return s.scope !== 'path' || _sharePath(s.path || '') !== wantPath;
        return false;
    });
    const removed = before - _shares.length;
    if (removed > 0) {
        try { _persist(); } catch (e) { /* revoked in-process either way */ }
        _audit('agents:share:revoke', { owner, grantee, removed, path: wantPath, by: principal(opts) });
    }
    return { removed };
}

/**
 * Drop expired rows, then hold the table at or below `cap` newest rows.
 * Called on every grant so module memory cannot grow with traffic.
 */
function _sweep(cap) {
    const now = Date.now();
    if (_shares.some((s) => Number(s.expiresAt) > 0 && Number(s.expiresAt) <= now)) {
        _shares = _shares.filter((s) => !(Number(s.expiresAt) > 0 && Number(s.expiresAt) <= now));
    }
    if (_shares.length > cap) _shares = _shares.slice(_shares.length - cap);
}

/** List live grants, optionally for one owner. */
function list(owner = null) {
    _hydrate();
    const now = Date.now();
    return _shares
        .filter((s) => !(Number(s.expiresAt) > 0 && Number(s.expiresAt) <= now))
        .filter((s) => !owner || s.owner === owner)
        .map((s) => ({ ...s }));
}

module.exports = {
    principal,
    isOperator,
    brainsFor,
    brainDirFor,
    privateBrainOf,
    checkPath,
    shareFor,
    grant,
    revoke,
    list,
    reload,
    STATE_FILE,
    OPERATOR_PRINCIPALS
};
