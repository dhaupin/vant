/**
 * Scope (pass 40 / labs/prd-agora.md) — the agora membership rule.
 *
 * Every agora entity (forum thread/publication, consensus ledger, market
 * listing, crew-bus envelope payload, and any future system that joins
 * the loop) carries:
 *
 *   scope: { owner: 'team:backend', visibility: 'scope' }
 *
 *   owner       'org:<x>' | 'dept:<x>' | 'team:<x>' | 'agent:<x>' | null
 *   visibility  'private' (owner entity only) | 'scope' (owner + its
 *               members) | 'public'
 *
 * Resolution is backed by lib/teams.js — the ONE org model (orgs ⊃ depts
 * ⊃ teams, assignments with multibrain awareness). Owner refs accept IDs
 * or unique names via teams' own resolvers; 'agent:<x>' members are just
 * x. Rules:
 *   - unknown owner kind or unknown entity  -> DENY (fail-closed)
 *   - missing/legacy scope field            -> { owner: null, visibility: 'public' }
 *   - owner null                            -> public-equivalent (unscoped)
 *   - a scope'd entity is visible to its owner entity + members when
 *     visibility is 'scope', to the owner entity only when 'private', and
 *     to EVERY agent when 'public' (an owned entity can still be published;
 *     prd-agora §7.1: "invisible to non-members, visible when 'public'")
 *
 * Usage:
 *   const scope = require('./scope');
 *   const s = scope.normalize({ owner: 'team:backend', visibility: 'scope' });
 *   scope.canAccess({ scope: s }, 'aria');   // -> true/false
 *   scope.assertOwner(entity, 'aria');       // throws E_SCOPE_FORBIDDEN
 */

const KINDS = ['org', 'dept', 'team', 'agent'];
const VISIBILITIES = ['private', 'scope', 'public'];

function _teams() {
    try { return require('./teams'); } catch (e) { return null; }
}

/** Parse an owner ref into { kind, id } or null. Strict charset on the id. */
function parseOwner(owner) {
    if (owner === null || owner === undefined || owner === '') return { kind: null, id: null };
    if (typeof owner !== 'string') return null;
    const m = /^(org|dept|team|agent):([A-Za-z0-9_-]{1,64})$/.exec(owner);
    if (!m) return null;
    return { kind: m[1], id: m[2] };
}

/**
 * Normalize any scope-ish input into the canonical shape, or null when
 * unparseable (callers decide: create paths reject, read paths treat as
 * deny). Missing/legacy input -> public/unscoped (lenient read rule).
 */
function normalize(input) {
    if (input === null || input === undefined) {
        return { owner: null, visibility: 'public' };
    }
    if (typeof input !== 'object') return null;
    const parsed = parseOwner(input.owner);
    if (!parsed) return null;
    let visibility = input.visibility === undefined || input.visibility === null
        ? 'scope'
        : input.visibility;
    if (!VISIBILITIES.includes(visibility)) return null;
    // owner null forces public (nothing to scope to)
    if (parsed.kind === null) {
        return { owner: null, visibility: 'public' };
    }
    return { owner: parsed.kind + ':' + parsed.id, visibility };
}

/** Is this scope record canonical-valid? (for create-path validation) */
function isValid(scope) {
    if (!scope || typeof scope !== 'object') return false;
    if (!('owner' in scope) || !('visibility' in scope)) return false;
    return normalize(scope) !== null;
}

/**
 * Resolve the member set of an owner ref. Returns Set of agentIds (empty
 * for 'agent:' — the member is the agent itself, added by callers via
 * _memberSet below), or null when the entity doesn't exist in teams.
 * Fail-closed: unknown org/dept/team => null (deny), NOT empty.
 */
function _resolveMembersFresh(ownerRef) {
    const parsed = parseOwner(ownerRef);
    if (!parsed || parsed.kind === null) return null;
    const t = _teams();
    if (!t || !t.listAssignments) return null;

    if (parsed.kind === 'agent') {
        const a = t.getAssignment(parsed.id);
        return a ? new Set([parsed.id]) : null; // unknown agent -> deny
    }

    // Org/dept/team refs: resolve id-or-name through teams first so an
    // unknown entity is a DENY, not an empty member set.
    let list = null;
    if (parsed.kind === 'org') {
        const orgs = (t.listOrgs ? t.listOrgs() : []).filter((o) => o.id === parsed.id || o.name === parsed.id);
        if (orgs.length !== 1) return null;
        list = t.listAssignments({ org: orgs[0].id });
    } else if (parsed.kind === 'dept') {
        const depts = (t.listDepts ? t.listDepts() : []).filter((d) => d.id === parsed.id || d.name === parsed.id);
        if (depts.length !== 1) return null;
        list = t.listAssignments({ dept: depts[0].id });
    } else { // team
        const teams = (t.listTeams ? t.listTeams() : []).filter((tm) => tm.id === parsed.id || tm.name === parsed.id);
        if (teams.length !== 1) return null;
        list = t.listAssignments({ team: teams[0].id });
    }
    return new Set(list.map((a) => a.agentId));
}

/**
 * (pass 53) Member resolution with a STALE-VIEW RESCUE: on a miss, one
 * throttled synchronous refresh of the org model from the shared store,
 * then a single retry. The two-org JV exercise (pass 52) caught why: a
 * long-lived node hydrates teams ONCE at boot, so org-model writes made
 * by another process after that boot were invisible — receiving-side
 * scope gates denied real members forever (boot-race-dependent, correct
 * by luck of timing). The refresh is MERGE-ONLY (adopts unknown ids, never
 * overwrites local state) and the retry still fails closed: an entity
 * that does not exist in the shared store is DENY before and after.
 * Throttling (2s) bounds disk reads on adversarial miss floods.
 *
 * (pass 68 / Wave J) On a THIRD miss, the org-sync provider gets a
 * turn: the replica of the STEWARD's group org model (see lib/org-sync.js
 * — frame §4's group-pattern decision). LOCAL-FIRST is the load-bearing
 * order: the sovereign org model always wins, the cache answers only
 * what local resolution has already missed. The provider THROWS on
 * anything it cannot resolve honestly (no replica, entity absent,
 * ambiguous name) — a throw is treated as the miss it is, and the
 * overall result stays fail-closed (null = deny). The cache therefore
 * can only ever WIDEN resolution to members the steward's signed model
 * actually contains — never bypass a local denial the local model
 * itself made.
 */
function resolveMembers(ownerRef) {
    const fresh = _resolveMembersFresh(ownerRef);
    if (fresh) return fresh;
    try {
        const t = _teams();
        if (t && typeof t._refreshSync === 'function') {
            const r = t._refreshSync();
            if (r && r.refreshed) {
                const second = _resolveMembersFresh(ownerRef);
                if (second) return second;
            }
        }
    } catch (e) { /* refresh unavailable — the miss stands (fail-closed) */ }
    // (Wave J) Replica turn — only for refs the local model missed.
    try {
        const orgSync = require('./org-sync');
        const p = orgSync.provider();
        if (p) return p(ownerRef); // throws = miss (fail-closed)
    } catch (e) { /* replica miss or org-sync unavailable — deny */ }
    return null;
}

/**
 * (pass 68 / Wave J) ROUTED resolution for callers that know which
 * authority a ref belongs to: 'local' (teams.js only — the default
 * resolver's first turn), 'replica' (the org-sync provider only —
 * steward-cache resolution), or 'auto' (local → refresh → replica,
 * identical to resolveMembers). Returns the member Set or null
 * (fail-closed). Used by tests and by hosts that want an explicit
 * answer from one book; the gates keep using resolveMembers.
 */
function resolveMembersRouted(ownerRef, route) {
    const mode = route === 'replica' ? 'replica' : route === 'local' ? 'local' : 'auto';
    if (mode === 'replica') {
        try {
            const p = require('./org-sync').provider();
            return p ? p(ownerRef) : null;
        } catch (e) { return null; }
    }
    if (mode === 'local') return _resolveMembersFresh(ownerRef);
    return resolveMembers(ownerRef);
}

// ==================== (vant#447) LOCAL-JV SELF-MEMBERSHIP ====================
//
// A member install of a mesh has neither
// the org record nor the assignment in its own teams store; its only proof of
// membership is the JV it was vetted into during genesis, which lives in its
// own topology (`state/genesis.json` → `jv` + `self`). So `canAccess` could
// never see that the local principal belongs to the team, and a team-scoped
// crew-bus envelope was received by every member and dispatched by none.
//
// The widening is deliberately NARROW:
//   - only when the local org model cannot resolve the owner AT ALL (a miss,
//     not a denial — an owner the local model knows is authoritative),
//   - only for `team:` owners, matched against the locally-acked `jv.team` id,
//   - only for the node's OWN principal (`self.agentId`, falling back to the
//     node name). It never admits another agent, so it cannot be used to
//     enumerate a team's members.
//
// (vant#769) ON BY DEFAULT. The widening used to need `VANT_SCOPE_LOCAL_JV=1`,
// which made the ring's scoped traffic a silent no-op out of the box: the host
// broadcast, every member acked `{received:true, dispatched:0}`, and only an
// operator who knew the variable saw the payload. A JV in the topology is
// itself the proof — `genesis accept`/`admit` persist it only after vetting the
// host's ack — so the ARTIFACT turns the widening on and the env var is a kill
// switch (`VANT_SCOPE_LOCAL_JV=0`), not a prerequisite. A tree with no genesis
// topology (every single-install) is unaffected: there is no JV to match.
//
// FAILURE MODE (accepted): a member trusts its own genesis record rather than
// LIVE membership. If the host removes the member from the team without
// re-keying the mesh, the member keeps seeing team-scoped payloads until the
// topology is re-minted. That is the cost of design 1; design 2 (federate
// membership with a cache + invalidation) is the follow-up, not this change.
const LOCAL_JV_ENV = 'VANT_SCOPE_LOCAL_JV';
const LOCAL_JV_OFF = new Set(['0', 'false', 'off', 'no']);

function _localTopology() {
    try {
        const genesis = require('./genesis');
        const read = genesis && (genesis.topology || genesis._readTopology);
        return typeof read === 'function' ? read() : null;
    } catch (e) { return null; } // no genesis/topology readable = no widening
}

/** True when the local genesis JV proves THIS principal is in the owner team. */
function _localJvAdmits(ownerRef, agentId) {
    const setting = String(process.env[LOCAL_JV_ENV] === undefined ? '' : process.env[LOCAL_JV_ENV]).trim().toLowerCase();
    if (LOCAL_JV_OFF.has(setting)) return false;
    const parsed = parseOwner(ownerRef);
    if (!parsed || parsed.kind !== 'team') return false;
    const t = _localTopology();
    const jv = t && t.jv;
    if (!jv || typeof jv.team !== 'string' || parsed.id !== jv.team) return false;
    const self = t.self || {};
    const principal = typeof self.agentId === 'string' && self.agentId
        ? self.agentId
        : (typeof self.name === 'string' && self.name ? self.name : null);
    return !!principal && principal === agentId;
}

function _memberSet(ownerRef) {
    const parsed = parseOwner(ownerRef);
    if (!parsed) return null;
    if (parsed.kind === null) return null; // unscoped has no member set
    if (parsed.kind === 'agent') return new Set([parsed.id]);
    return resolveMembers(ownerRef);
}

/**
 * (vant#535) The verified member set held from a host-signed membership
 * snapshot. Only `team:` refs carry one; a null answer means "no snapshot",
 * never "not a member" — the caller keeps its fail-closed miss.
 */
function _snapshotMembers(ownerRef) {
    const parsed = parseOwner(ownerRef);
    if (!parsed || parsed.kind !== 'team') return null;
    try { return require('./team-snapshot').members(ownerRef); } catch (e) { return null; }
}

/** Local resolver first (sovereign org model), verified snapshot on a miss. */
function _resolvedMembers(ownerRef) {
    const local = _memberSet(ownerRef);
    if (local) return { members: local, source: 'local' };
    const snap = _snapshotMembers(ownerRef);
    if (snap) return { members: snap, source: 'snapshot' };
    return { members: null, source: null };
}

const ACCESS_REASONS = [
    'unscoped', 'public', 'member',            // allows
    'unknown-member', 'malformed-scope', 'unknown-entity',
    'no-snapshot', 'not-a-member'
];

/**
 * The full verdict, with a typed refusal reason (vant#535). `canAccess` is
 * the boolean projection; the reasons let a door log WHY it dropped a
 * scoped envelope instead of "not a member" for three different causes.
 *
 * @returns {{allowed:boolean, reason:string, source:'local'|'snapshot'|'local-jv'|null}}
 */
function explain(entity, agentId) {
    if (!entity || typeof entity !== 'object') return { allowed: false, reason: 'malformed-scope', source: null };
    if (agentId === null || agentId === undefined || typeof agentId !== 'string' || !agentId) {
        return { allowed: false, reason: 'unknown-member', source: null };
    }
    const s = normalize(entity.scope);
    if (!s) return { allowed: false, reason: 'malformed-scope', source: null };
    if (s.owner === null) return { allowed: true, reason: 'unscoped', source: null };

    const parsed = parseOwner(s.owner);
    if (!parsed || parsed.kind === null) return { allowed: false, reason: 'malformed-scope', source: null };
    // (round-12 keys) 'public' is the documented third tier, and its branch was
    // MISSING: both remaining tiers returned members.has(agentId), so an entity
    // that named an owner and published itself was invisible to every
    // non-member — a team's public listing untradable by anyone outside the
    // team, the opposite of the PRD's acceptance line. Deny-first is unchanged
    // for every malformed/unknown shape above this line; only an explicitly
    // published entity widens, and its owner asked for that.
    if (s.visibility === 'public') return { allowed: true, reason: 'public', source: null };

    const resolved = _resolvedMembers(s.owner);
    // (vant#447) A local RESOLVE MISS is a member install that cannot see the
    // host's org model — the only place the local JV may widen. An owner the
    // local model DOES resolve stays authoritative, so a real local denial is
    // never overridden by a snapshot either.
    if (resolved.members === null) {
        if (_localJvAdmits(s.owner, agentId)) return { allowed: true, reason: 'member', source: 'local-jv' };
        return {
            allowed: false,
            reason: parsed.kind === 'team' ? 'no-snapshot' : 'unknown-entity',
            source: null
        };
    }
    // 'private' and 'scope' share the same member test: the owner entity's
    // members ONLY — a team-owned entity does not leak to the whole org;
    // hierarchy applies via owner-kind choice (org:<x> to org members,
    // team:<x> to team members).
    const allowed = resolved.members.has(agentId);
    return { allowed, reason: allowed ? 'member' : 'not-a-member', source: resolved.source };
}

/**
 * Can agentId access this entity? entity must carry a `scope` field
 * (missing/legacy scope = public/unscoped, the lenient-read rule).
 * Deny-first on every malformed or unknown shape.
 */
function canAccess(entity, agentId) {
    return explain(entity, agentId).allowed;
}

// ==================== (vant#902 review) REFUSALS THAT NAME THE FACTS ==========
//
// `{"error":"Invalid scope"}` is a refusal nobody can act on: it names neither
// the field, the value that failed, nor the forms the rule accepts. The
// vocabulary already lives here (KINDS, VISIBILITIES, parseOwner's charset), so
// the refusal is built from it rather than re-typed at each caller - a caller
// that invents its own copy of "accepted forms" is a second decision that
// drifts the first time the canon moves.
//
// Measured before this existed (scratch org, `team:T1` owner):
//   {owner:'team:T1', visibility:'owner'}   -> {"error":"Invalid scope"}
//   {owner:'team:T1/x', visibility:'scope'} -> {"error":"Invalid scope"}
// Both are refusals a caller cannot tell apart, and neither says which half of
// the object was wrong.
const OWNER_FORMS = 'org:<id>, dept:<id>, team:<id>, agent:<id>, or null (public)';

/**
 * Why a scope input is not canonical, in the rule's own words.
 * @param {*} input a scope-ish value from a create path or a CLI
 * @returns {{ok:boolean, scope?:object, field?:string, value?:*, accepted?:string, error?:string}}
 */
function refusal(input) {
    if (input === null || input === undefined) {
        return { ok: false, code: 'E_SCOPE', field: 'scope', value: String(input), accepted: 'an object { owner, visibility }',
            error: 'scope is required when one is given at all: accepted form is { owner: ' + OWNER_FORMS + '; visibility: ' + VISIBILITIES.join('|') + ' }' };
    }
    if (typeof input !== 'object' || Array.isArray(input)) {
        return { ok: false, code: 'E_SCOPE', field: 'scope', value: Array.isArray(input) ? 'array' : typeof input,
            accepted: 'an object { owner, visibility }',
            error: 'scope must be an object: got ' + (Array.isArray(input) ? 'an array' : 'a ' + typeof input)
                + ' — accepted form is { owner: ' + OWNER_FORMS + '; visibility: ' + VISIBILITIES.join('|') + ' }' };
    }
    if (!('owner' in input)) {
        return { ok: false, code: 'E_SCOPE', field: 'scope.owner', value: 'absent', accepted: OWNER_FORMS,
            error: 'scope.owner is required: accepted forms are ' + OWNER_FORMS
                + ' (an owner-less scope is public, so write no scope at all rather than one with no owner)' };
    }
    const parsed = parseOwner(input.owner);
    if (!parsed) {
        const shown = typeof input.owner === 'string' ? '"' + input.owner.slice(0, 80) + '"' : String(input.owner);
        return { ok: false, code: 'E_SCOPE', field: 'scope.owner', value: input.owner, accepted: OWNER_FORMS,
            error: 'scope.owner ' + shown + ' is not an owner ref: accepted forms are ' + OWNER_FORMS
                + ' (one "kind:id", id characters A-Za-z0-9_- up to 64, no nested "/" path)' };
    }
    if (!('visibility' in input)) {
        return { ok: false, code: 'E_SCOPE', field: 'scope.visibility', value: 'absent', accepted: VISIBILITIES.join('|'),
            error: 'scope.visibility is required: accepted values are ' + VISIBILITIES.join('|') };
    }
    const vis = input.visibility;
    if (!VISIBILITIES.includes(vis)) {
        const shown = typeof vis === 'string' ? '"' + vis.slice(0, 40) + '"' : String(vis);
        return { ok: false, code: 'E_SCOPE', field: 'scope.visibility', value: vis, accepted: VISIBILITIES.join('|'),
            error: 'scope.visibility ' + shown + ' is not a visibility: accepted values are '
                + VISIBILITIES.join('|') + ' (private = the owner entity only, scope = the owner and its members, public = every agent)' };
    }
    const canonical = normalize(input);
    if (!canonical) {
        return { ok: false, code: 'E_SCOPE', field: 'scope', value: 'unparseable', accepted: 'a canonical scope',
            error: 'scope could not be normalized: accepted form is { owner: ' + OWNER_FORMS + '; visibility: ' + VISIBILITIES.join('|') + ' }' };
    }
    return { ok: true, scope: canonical };
}

// ==================== (vant#902 review) THE ACTOR'S IDENTITY SHAPES ===========
//
// The gates take an agentId; a person is handed a NAME. Measured before this
// existed: a `team:T1` traveler landed for Alice's agent id and was refused for
// "Alice" — a member, refused because the gate only spoke one dialect. The
// resolution order is the org model's own: an assignment id, an agent id, then
// a UNIQUE agent name. An ambiguous name is a refusal, never a guess.
//
// `matchedBy` is reported so a refusal can say which dialect was tried, and a
// caller that passed a name can see the id it resolved to.
function resolveActor(actor) {
    if (typeof actor !== 'string' || !actor) return null;
    const t = _teams();
    try {
        if (t && typeof t.getAssignment === 'function' && t.getAssignment(actor)) {
            return { agentId: actor, matchedBy: 'assignment-id', source: 'local' };
        }
    } catch (e) { /* no org model — try the roster */ }
    let roster = null;
    try {
        const agents = require('./agents');
        roster = typeof agents.roster === 'function' ? agents.roster() : null;
    } catch (e) { roster = null; }
    if (!Array.isArray(roster)) roster = [];
    const byId = roster.find((a) => a && a.id === actor);
    if (byId) return { agentId: byId.id, matchedBy: 'agent-id', source: 'roster' };
    const byName = roster.filter((a) => a && a.name === actor);
    if (byName.length === 1) return { agentId: byName[0].id, matchedBy: 'agent-name', source: 'roster' };
    if (byName.length > 1) return { agentId: null, matchedBy: 'ambiguous-name', source: 'roster', candidates: byName.map((a) => a.id) };
    return null;
}

/** Owner-only action guard. Throws E_SCOPE_FORBIDDEN on any denial. */
function assertOwner(entity, agentId) {
    const errors = require('./error');
    if (!entity || typeof entity !== 'object' || !agentId) {
        throw new errors.VantError('Scope check failed: bad entity or agent', { code: 'E_SCOPE_FORBIDDEN' });
    }
    const s = normalize(entity.scope);
    const parsed = s ? parseOwner(s.owner) : null;
    const members = parsed && parsed.kind ? _resolvedMembers(s.owner).members : null;
    const isOwner = !!(members && members.has(agentId));
    if (!isOwner) {
        throw new errors.VantError('Scope: agent ' + String(agentId).slice(0, 40) + ' is not an owner of this entity',
            { code: 'E_SCOPE_FORBIDDEN' });
    }
    return true;
}

module.exports = {
    KINDS,
    VISIBILITIES,
    LOCAL_JV_ENV,
    parseOwner,
    normalize,
    isValid,
    resolveMembers,
    resolveMembersRouted,
    ACCESS_REASONS,
    explain,
    canAccess,
    assertOwner,
    // (vant#902 review) the refusal's facts, and the actor's identity shapes
    refusal,
    resolveActor,
    OWNER_FORMS,
    // test seam: the design-1 widening on its own (vant#447)
    _localJvAdmits,
};
