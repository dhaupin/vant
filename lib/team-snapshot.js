'use strict';

/**
 * Team membership snapshot (vant#535) — the member-side proof of a team's
 * members, signed by the HOST that vetted it.
 *
 * THE GAP
 * -------
 * `scope.canAccess` resolves a `team:<id>` owner through the LOCAL teams
 * store. A member install has neither the org record nor the assignment, so a
 * `scope:{owner:'team:<id>', visibility:'scope'}` payload reached it and
 * dispatched to nobody (`received:true, handlers:1, dispatched:0`). The only
 * local proof of membership was the JV the member acked at genesis, and that
 * proves ONE principal, not the member set — it cannot answer "is this other
 * agent in the team?" and it cannot name a non-member.
 *
 * THE FIX (Option A of the issue)
 * -------------------------------
 * The host publishes a signed membership snapshot: `{team, members[],
 * generation, signer, sig}`. A member adopts it ONLY when all of these hold:
 *
 *   1. the signer is the host that vetted this node (`genesis` topology's
 *      `peers[0].agentId`) — a fellow member cannot rewrite the roster;
 *   2. the signature verifies against the host's ENROLLED ed25519 key (the
 *      same key `agent-keys` pins at genesis hello/ack), so the shared crew
 *      HMAC secret is not the authority here;
 *   3. the snapshot's team is the team in the JV this node already acked —
 *      a snapshot cannot widen a node into a team it never joined;
 *   4. the generation is NEWER than the one held (older/equal is a replay;
 *      restarts converge on the persisted record).
 *
 * A refused snapshot changes nothing. An adopted one is persisted through
 * `state-store`; a persist that fails REVERTS the adoption, because a roster
 * that a restart forgets would silently re-deny real members (the org-sync
 * lesson: an adoption the state file never received is not durability).
 *
 * `scope.canAccess` consults this store only on a LOCAL resolve MISS, so the
 * sovereign org model still wins (`scope.js` shadowing rule, org-sync §4).
 */

const errors = require('./error');

const STATE_FILE = 'state/team-snapshot.json';
const WIRE_TYPE = 'team.membership';
const KIND = 'vant-team-snapshot';
const MAX_MEMBERS = 1000;
const PRINCIPAL_RE = /^[a-zA-Z0-9_-]{1,64}$/;
const TEAM_RE = /^[A-Za-z0-9_-]{1,100}$/;

const _state = {
    hydrated: false,
    readable: true,
    reason: null,
    teams: new Map() // teamId -> { team, members, generation, signer, sig, at, adoptedAt }
};

function _topology() {
    try {
        const genesis = require('./genesis');
        return typeof genesis.topology === 'function' ? genesis.topology() : null;
    } catch (e) { return null; }
}

/** The locally-acked JV team id, or null when this node acked no team. */
function jvTeam() {
    const t = _topology();
    const jv = t && t.jv;
    return jv && typeof jv.team === 'string' && jv.team ? jv.team : null;
}

/** The host NODE name this node joined (the only transport allowed to
 *  deliver a roster; a relayed snapshot is a v2 question, not a silent yes). */
function hostNodeName() {
    const t = _topology();
    const p = t && Array.isArray(t.peers) ? t.peers[0] : null;
    return p && typeof p.name === 'string' && p.name ? p.name : null;
}

/** The host principal this node joined (the ONLY allowed snapshot signer). */
function hostSigner() {
    const t = _topology();
    if (!t || !Array.isArray(t.peers) || !t.peers[0]) return null;
    const p = t.peers[0];
    const id = typeof p.agentId === 'string' && p.agentId ? p.agentId : p.name;
    return typeof id === 'string' && PRINCIPAL_RE.test(id) ? id : null;
}

/** This node's own principal — the signer of a snapshot it publishes. */
function selfSigner(bus) {
    const t = _topology();
    const self = t && t.self;
    if (self) {
        const id = typeof self.agentId === 'string' && self.agentId ? self.agentId
            : (typeof self.name === 'string' ? self.name : null);
        if (id && PRINCIPAL_RE.test(id)) return id;
    }
    let status = null;
    try { status = bus && typeof bus.status === 'function' ? bus.status() : null; } catch (e) { status = null; }
    if (status && typeof status.agentId === 'string' && PRINCIPAL_RE.test(status.agentId)) return status.agentId;
    return null;
}

/** Run a best-effort side effect: a fault must not break the caller, and the
 *  caller gets the verdict back instead of an empty catch. */
function _bestEffort(fn) {
    try { fn(); return true; } catch (e) { return false; }
}

function _hydrate() {
    if (_state.hydrated) return _state;
    _state.hydrated = true;
    try {
        const store = require('./state-store');
        store.hydrate({
            moduleName: 'team-snapshot',
            stateFile: STATE_FILE,
            apply: (data) => {
                if (!data || data.module !== 'team-snapshot') return;
                if (!data.teams || typeof data.teams !== 'object') return;
                for (const [team, rec] of Object.entries(data.teams)) {
                    // The persisted row is keyed by team and may predate the
                    // `kind`/`alg`/`kid` fields. Supply the kind for the shape
                    // check so a restart does not drop a roster it adopted.
                    const candidate = rec && typeof rec === 'object' && !Array.isArray(rec)
                        ? { kind: KIND, ...rec }
                        : rec;
                    const norm = _normalize(candidate);
                    if (!norm || norm.team !== team) continue;
                    _state.teams.set(team, { ...norm, adoptedAt: Number(rec.adoptedAt) || 0 });
                }
            }
        });
        _state.readable = true;
        _state.reason = null;
    } catch (e) {
        // A denied/broken read is retryable, and it must NOT let an adoption
        // overwrite a record we could not read (org-sync's rule).
        _state.readable = false;
        _state.reason = (e && e.message) || String(e);
        _state.hydrated = false;
    }
    return _state;
}

function _persist() {
    const store = require('./state-store');
    const teams = {};
    for (const [team, rec] of _state.teams) {
        teams[team] = {
            kind: KIND,
            team: rec.team, members: rec.members.slice(), generation: rec.generation,
            signer: rec.signer, sig: rec.sig, at: rec.at, adoptedAt: rec.adoptedAt,
            ...(typeof rec.alg === 'string' && rec.alg ? { alg: rec.alg } : {}),
            ...(typeof rec.kid === 'string' && rec.kid ? { kid: rec.kid } : {})
        };
    }
    return store.persist({ moduleName: 'team-snapshot', stateFile: STATE_FILE, data: { teams } }) === true;
}

/** The bytes the host signs (canonicalised again by lib/agent-keys.sign). */
function _body(rec) {
    return { kind: KIND, team: rec.team, members: rec.members, generation: rec.generation, at: rec.at };
}

/** Shape-normalise untrusted wire data, or null. Members are sorted+deduped,
 *  because a set has no order and a re-encoded list must sign the same bytes. */
function _normalize(input) {
    if (!input || typeof input !== 'object' || Array.isArray(input)) return null;
    if (input.kind !== KIND) return null;
    const team = input.team;
    if (typeof team !== 'string' || !TEAM_RE.test(team)) return null;
    const gen = Number(input.generation);
    if (!Number.isInteger(gen) || gen <= 0) return null;
    if (!Array.isArray(input.members)) return null;
    const members = [...new Set(input.members.filter((m) => typeof m === 'string' && PRINCIPAL_RE.test(m)))].sort();
    if (members.length === 0 || members.length > MAX_MEMBERS) return null;
    if (typeof input.signer !== 'string' || !PRINCIPAL_RE.test(input.signer)) return null;
    if (typeof input.sig !== 'string' || !input.sig) return null;
    const at = Number(input.at);
    if (!Number.isFinite(at) || at <= 0) return null;
    const out = { team, members, generation: gen, signer: input.signer, sig: input.sig, at };
    // (vant#595) Carry the record's algorithm stamp. Absent means a record
    // written before the stamp existed: it verifies only inside the
    // documented legacy window (lib/record-alg.js).
    if (typeof input.alg === 'string' && input.alg) out.alg = input.alg;
    if (typeof input.kid === 'string' && input.kid) out.kid = input.kid;
    return out;
}

/**
 * Verify a snapshot's signature against the signer's ENROLLED key.
 * @returns {{ok:boolean, reason:string|null, snapshot:object|null}}
 */
function verify(snapshot, opts = {}) {
    const rec = _normalize(snapshot);
    if (!rec) return { ok: false, reason: 'malformed', snapshot: null };
    if (opts.signer && rec.signer !== opts.signer) return { ok: false, reason: 'signer-mismatch', snapshot: null };
    let agentKeys;
    try { agentKeys = require('./agent-keys'); } catch (e) {
        return { ok: false, reason: 'no-keys', snapshot: null };
    }
    const pem = agentKeys.enrolledKey(rec.signer);
    if (!pem) return { ok: false, reason: 'unknown-signer', snapshot: null };
    // (vant#595) Dispatch on the record's `alg`; unknown/unsupported/absent
    // outside the legacy window is a refusal, not a weaker check.
    const verdict = require('./record-alg').verifySealed({ record: rec, body: _body(rec), pem });
    if (!verdict.ok) {
        const reason = verdict.code === 'E_ALG_UNKNOWN' || verdict.code === 'E_ALG_UNAVAILABLE' ? 'unknown-alg'
            : verdict.code === 'E_ALG_REQUIRED' ? 'alg-required'
                : verdict.code === 'E_ALG_KID_MISMATCH' ? 'wrong-key'
                    : 'bad-signature';
        return { ok: false, reason, snapshot: null };
    }
    return { ok: true, reason: null, snapshot: rec };
}

/**
 * Build a signed snapshot. `signer` must hold a LOCAL key (the host).
 * A build failure returns null — callers must not publish an unsigned roster.
 */
function build({ team, members, generation, signer } = {}) {
    if (typeof team !== 'string' || !TEAM_RE.test(team)) return null;
    if (typeof signer !== 'string' || !PRINCIPAL_RE.test(signer)) return null;
    const gen = Number(generation);
    if (!Number.isInteger(gen) || gen <= 0) return null;
    if (!Array.isArray(members)) return null;
    const list = [...new Set(members.filter((m) => typeof m === 'string' && PRINCIPAL_RE.test(m)))].sort();
    if (list.length === 0 || list.length > MAX_MEMBERS) return null;
    const rec = { kind: KIND, team, members: list, generation: gen, signer, at: Date.now(), sig: null };
    let sealed;
    // (vant#595) The roster names its algorithm and key id, and the signature
    // covers both.
    try { sealed = require('./record-alg').seal(signer, _body(rec)); } catch (e) { return null; }
    if (!sealed || typeof sealed.sig !== 'string' || !sealed.sig) return null;
    rec.alg = sealed.alg;
    rec.kid = sealed.kid;
    rec.sig = sealed.sig;
    return rec;
}

/** Adopt a verified snapshot when it is NEWER. Persist is part of the
 *  adoption: a write that failed reverts it. */
function _adopt(rec) {
    const prev = _state.teams.get(rec.team);
    _state.teams.set(rec.team, { ...rec, adoptedAt: Date.now() });
    if (!_persist()) {
        if (prev) _state.teams.set(rec.team, prev);
        else _state.teams.delete(rec.team);
        return { ok: false, adopted: false, reason: 'persist-failed' };
    }
    _bestEffort(() => require('./audit').info('[TeamSnapshot] adopted team ' + rec.team + ' gen ' + rec.generation + ' (' + rec.members.length + ' members)'));
    return { ok: true, adopted: true, reason: null };
}

/**
 * Grade an inbound snapshot against this node's own facts, then adopt.
 * @param {object} snapshot raw wire object
 * @param {object} [opts] - { expectedSigner?, requireJv? (default true) }
 * @returns {{ok:boolean, adopted:boolean, reason:string|null}}
 */
function accept(snapshot, opts = {}) {
    _hydrate();
    const expected = opts.expectedSigner !== undefined ? opts.expectedSigner : hostSigner();
    if (!expected) return { ok: false, adopted: false, reason: 'no-host' }; // never joined a host: no authority
    const v = verify(snapshot, { signer: expected });
    if (!v.ok) return { ok: false, adopted: false, reason: v.reason };
    const rec = v.snapshot;
    if (opts.requireJv !== false) {
        const team = jvTeam();
        if (!team) return { ok: false, adopted: false, reason: 'no-jv' };
        if (rec.team !== team) return { ok: false, adopted: false, reason: 'jv-mismatch' };
    }
    if (!_state.readable) return { ok: false, adopted: false, reason: 'unreadable' };
    const held = _state.teams.get(rec.team);
    if (held && rec.generation <= held.generation) return { ok: false, adopted: false, reason: 'stale' };
    return _adopt(rec);
}

const _installed = new WeakSet();

/**
 * Wire the snapshot receiver onto a bus. Idempotent per bus.
 * A snapshot from a node other than the host, or signed by a key this node
 * never enrolled, is DROPPED (fail-closed) — nothing about it is persisted.
 */
function install(bus) {
    if (!bus || typeof bus.onDispatch !== 'function') {
        throw new errors.VantError('team-snapshot.install: bus required', { code: errors.CODES.INPUT_VALIDATION_FAILED });
    }
    if (_installed.has(bus)) return { installed: true, already: true };
    _installed.add(bus);
    bus.onDispatch(WIRE_TYPE, (env) => {
        const from = env && env.from;
        const p = env && env.payload;
        if (!p || !p.snapshot) return;
        let peers = [];
        try { peers = bus.nodes(); } catch (e) { peers = []; }
        if (peers.length > 0 && !peers.some((n) => n.name === from)) return;
        // Only the HOST delivers a roster. A fellow member holding a valid
        // host-signed snapshot is a relay, not an authority: refuse it and
        // leave the transport question to a later design.
        const hostNode = hostNodeName();
        if (hostNode && from !== hostNode) {
            _bestEffort(() => require('./audit').warn('[TeamSnapshot] refused relayed snapshot from ' + String(from).slice(0, 64)));
            return;
        }
        const out = accept(p.snapshot);
        if (!out.ok && out.reason !== 'stale') {
            _bestEffort(() => require('./audit').warn('[TeamSnapshot] refused snapshot from ' + String(from).slice(0, 64) + ': ' + out.reason));
        }
    });
    return { installed: true, already: false };
}

/**
 * HOST SIDE: publish the current member set for a team to every peer.
 * Members default to the local teams store's assignments; the signing
 * principal defaults to this node's own genesis principal.
 *
 * @returns {Promise<{ok:boolean, published:boolean, snapshot:object|null, acks:object[], reason?:string}>}
 */
async function publish(bus, opts = {}) {
    if (!bus || typeof bus.broadcast !== 'function') {
        throw new errors.VantError('team-snapshot.publish: bus required', { code: errors.CODES.INPUT_VALIDATION_FAILED });
    }
    const team = opts.team || jvTeam();
    if (!team) return { ok: false, published: false, snapshot: null, acks: [], reason: 'no-team' };
    let members = Array.isArray(opts.members) ? opts.members.slice() : null;
    if (!members) {
        try {
            const teams = require('./teams');
            members = (teams.listAssignments({ team }) || []).map((a) => a.agentId);
        } catch (e) { members = []; }
    }
    const signer = opts.signer || selfSigner(bus);
    if (!signer) return { ok: false, published: false, snapshot: null, acks: [], reason: 'no-signer' };
    _hydrate();
    const held = _state.teams.get(team);
    const generation = Number.isFinite(opts.generation) ? opts.generation
        : Math.max(Date.now(), (held ? held.generation : 0) + 1);
    const snap = build({ team, members, generation, signer });
    if (!snap) return { ok: false, published: false, snapshot: null, acks: [], reason: 'build-failed' };
    if (!_installed.has(bus)) install(bus);
    let acks = [];
    try {
        acks = await bus.broadcast(WIRE_TYPE, { snapshot: snap });
    } catch (e) {
        return { ok: false, published: false, snapshot: snap, acks: [], reason: 'send-failed: ' + ((e && e.message) || String(e)) };
    }
    return { ok: true, published: true, snapshot: snap, acks };
}

function _teamId(ownerRef) {
    const id = typeof ownerRef === 'string' && ownerRef.startsWith('team:') ? ownerRef.slice(5) : null;
    return id && TEAM_RE.test(id) ? id : null;
}

/** The verified member set for a team, or null when no snapshot is held. */
function members(ownerRef) {
    _hydrate();
    const team = _teamId(ownerRef);
    if (!team) return null;
    const rec = _state.teams.get(team);
    return rec ? new Set(rec.members) : null;
}

/** Bounded operator surface. */
function status() {
    _hydrate();
    return {
        readable: _state.readable,
        reason: _state.reason,
        jvTeam: jvTeam(),
        host: hostSigner(),
        teams: [..._state.teams.values()].map((r) => ({
            team: r.team, generation: r.generation, signer: r.signer,
            members: r.members.length, adoptedAt: r.adoptedAt
        }))
    };
}

/** Test/ops reset. */
function _reset() {
    _state.hydrated = false;
    _state.readable = true;
    _state.reason = null;
    _state.teams.clear();
}

module.exports = {
    STATE_FILE, WIRE_TYPE, KIND,
    jvTeam, hostSigner, hostNodeName, build, verify, accept, install, publish,
    members, status, _reset
};
