/**
 * Mesh Genesis — the join ceremony (pass 57 / Wave B, labs/prd-mesh.md)
 *
 * Productizes the hand-rolled handshake from the JV/demo harnesses:
 * mutual registration, registry vetting, optional JV org-model
 * assignment, and per-pair secret distribution — as a flow, not a demo
 * script.
 *
 * Roles:
 *   HOST  — `genesis.create({ name, agentId, port, jv })`: generates the
 *           PAIR SECRET, configures + boots its bus, installs agora-sync,
 *           registers the joiner, and (optionally) builds the JV org
 *           model with BOTH principals. The secret is returned ONCE to
 *           be handed to the joiner out-of-band (the PRD: the wire never
 *           carries the secret that signs the wire).
 *   JOIN  — `genesis.join({ host, url, secret, name, agentId, port, hostAgent })`:
 *           configures + boots its bus with the pair secret, registers
 *           the host, pings genesis.hello over the signed wire. The HOST
 *           side auto-acks hello by vetting the joiner's agent into ITS
 *           node-registry (and the JV team, when a JV was created) —
 *           registry-vetted membership is real, not assumed.
 *
 * SECURITY POSTURE (per prd-mesh.md §6):
 *   - The pair secret NEVER crosses the wire (the envelope that carries
 *     it would be self-signing). It is generated host-side and handed to
 *     the joiner out-of-band (docs, ticket, env).
 *   - Secrets stay in PROCESS MEMORY (secret.set) or env
 *     (VANT_MESH_SECRET) — never in state files. Only the NON-secret
 *     topology persists: state/genesis.json (kind-marked, state-store).
 *   - Re-genesis (create/join again with a new secret) RE-KEYS the pair:
 *     rotation story in one command.
 *   - Every gate (scope, registry, quarantine) stays owner-side; genesis
 *     only adds vetted MEMBERSHIP, never bypass rights.
 *
 * The join ack is live evidence: the joiner's hello is signed with the
 * pair secret, so a successful ack PROVES both sides booted the same
 * key. The registry entry on the host is created by the host's own
 * dispatcher — the joiner never writes the host's trust anchors.
 */

const crypto = require('crypto');

// (pass 169) Backbone wiring: rites emit on the shared bus.
let _event = null;
function _emit(event, data) {
    if (!_event) { try { _event = require('./event'); } catch (e) { return; } }
    if (_event && _event.emit) { _event.emit(event, data); }
}

const GENESIS_STATE_FILE = 'state/genesis.json';
const HELLO_TIMEOUT_MS = 10000;

// ---------- persistence (NON-secret topology only) ----------

function _readTopology() {
    try {
        const store = require('./state-store');
        let out = null;
        store.hydrate({
            moduleName: 'genesis',
            stateFile: GENESIS_STATE_FILE,
            apply: (data) => { if (data && data.module === 'genesis') out = data; }
        });
        return out;
    } catch (e) { return null; }
}

function _writeTopology(record) {
    const store = require('./state-store');
    store.persist({
        moduleName: 'genesis',
        stateFile: GENESIS_STATE_FILE,
        data: record
    });
    _persistUniverseSeed();
    return record;
}

/**
 * (pass 184) WIRING candidate 2 (WIRING.md candidate #2): the FIRST WRITER
 * for the per-brain `universeSeed` config key (lib/state/seeds.js resolveUniverse
 * precedence: explicit universe > VANT_UNIVERSE_SEED env > per-brain config
 * `universeSeed` > fixed default). Genesis is the mesh ceremony — if a mesh
 * install ever wants a sharded universe, this is where the override goes:
 * derived from the SAME SeedChain resolution the spine would use, and written
 * ONLY when neither an env nor set config already pins one (never clobbers).
 * Best-effort: the default universe WITHOUT a writer was never broken — this
 * only makes the durable override REAL for installs that re-key by rotation.
 */
function _persistUniverseSeed() {
    try {
        const config = require('./config');
        if (typeof config.currentBrainName !== 'function' || typeof config.setConfig !== 'function') return;
        if (process.env.VANT_UNIVERSE_SEED) return; // env wins the resolution — nothing to write
        const brain = config.currentBrainName();
        const cfg = config.loadBrainConfig(brain);
        if (cfg && typeof cfg.universeSeed === 'string' && cfg.universeSeed) return; // already pinned — never clobber
        const { resolveUniverse } = require('./state/seeds');
        const universe = resolveUniverse({}); // the SAME constant the spine's SeedChain resolves to right now
        const hex = universe.toString('hex');
        config.setConfig('universeSeed', hex, { userCtx: null });
        try { require('./audit').info('[Genesis] persisted durable universeSeed override for brain ' + brain); } catch (e) {}
    } catch (e) { /* best-effort — the fixed default stays valid without it */ }
}

function _validName(s) { return typeof s === 'string' && /^[a-zA-Z0-9_-]{1,64}$/.test(s); }

function _assertSandboxNetwork() {
    try {
        const network = require('./network');
        const allowed = network.setAllowedDomains(['127.0.0.1', 'localhost']);
        return !!allowed;
    } catch (e) { return false; } // allowlist hardening is best-effort
}

function _bootstrapBus({ name, port, secret, agentId }) {
    const crewBus = require('./crew-bus');
    const agoraSync = require('./agora-sync');
    const cfg = crewBus.configure({ name, port, secret, agentId: agentId || null });
    agoraSync.install(crewBus.default);
    return { crewBus, agoraSync, cfg };
}

function _registerPeer(name, url, port, secret) {
    const crewBus = require('./crew-bus');
    // The PAIR secret rides the node entry: crew-bus signs each envelope
    // with the PEER's registered secret (per-node table), so both sides
    // must register each other with the SAME pair secret.
    return crewBus.registerNode({ name, url: url || ('http://127.0.0.1:' + port), secret });
}

/**
 * (round 67) Vet a peer principal into the registry (and the JV team) and
 * GRADE the result.
 *
 * Both hello handlers wrapped these writes in a try/catch that DISCARDED
 * their answers. `node-registry.register()` answers `{ error, code }` when a
 * principal is quarantined (or the trust ledger is unreadable) and
 * `teams.assign()` answers `{ error }` on a refused assignment, so the host
 * acked `acked:true` with the resolved `jv` even when NEITHER write landed:
 * the ack is the member's live proof of membership, and it claimed a team
 * and a registry row the host never granted. A throw is a refusal too.
 *
 * @returns {{ ok: boolean, errors: string[] }}
 */
function _vetMembership({ agentId, name, host, port, jv }) {
    const out = { ok: true, errors: [] };
    try {
        const registry = require('./node-registry');
        if (agentId && !registry.get(agentId)) {
            const r = registry.register({ id: agentId, name, host: host || '127.0.0.1', port });
            if (r && r.error) {
                out.ok = false;
                out.errors.push('registry: ' + r.error + (r.code ? ' (' + r.code + ')' : ''));
            }
        }
    } catch (e) {
        out.ok = false;
        out.errors.push('registry: ' + ((e && e.message) ? e.message : String(e)));
    }
    try {
        if (jv && jv.team && agentId) {
            const teams = require('./teams');
            if (!teams.getAssignment(agentId)) {
                const a = teams.assign(agentId, { org: jv.org, dept: jv.dept, team: jv.team });
                if (a && a.error) {
                    out.ok = false;
                    out.errors.push('jv: ' + a.error);
                }
            }
        }
    } catch (e) {
        out.ok = false;
        out.errors.push('jv: ' + ((e && e.message) ? e.message : String(e)));
    }
    return out;
}

// (pass 68 find) secret.js validates the secret TYPE against
// [a-zA-Z0-9_-]+ — colon keys ('mesh:a:b') were never storable. The mesh
// secret type is the two names joined by a hyphen (valid charset, and
// deterministic so both sides derive the same key).
function _secretType(a, b) {
    return 'mesh-' + a + '-' + b;
}

// admit's tolerant ring-secret lookup: any pair type this node could be
// holding (host-side or join-side ordering), newest topology peers first.
function prevSecretTypes(selfName) {
    const t = _readTopology();
    const types = [];
    if (t && Array.isArray(t.peers)) {
        for (const p of t.peers) {
            if (p && p.name) types.push(_secretType(selfName, p.name), _secretType(p.name, selfName));
        }
    }
    return types;
}

// ---------- HOST side ----------

/**
 * Host a genesis: generate the pair secret, boot the bus, install sync,
 * optionally build the JV org model, register the expected joiner.
 * The secret is returned ONCE — hand it to the joiner out-of-band.
 *
 * @param {object} opts - { name, agentId?, port?, joiner: { name, agentId }, jv?: { org?, dept?, team? } }
 * @returns {Promise<{ ok, secret, node, jv?, topology }>} or { ok: false, reason }
 */
async function create(opts = {}) {
    const { name, agentId, joiner } = opts;
    if (!_validName(name)) return { ok: false, reason: 'invalid_name' };
    if (!joiner || !_validName(joiner.name)) return { ok: false, reason: 'invalid_joiner' };
    if (joiner.name === name) return { ok: false, reason: 'joiner_must_differ' };
    const port = parseInt(opts.port, 10) || 4890;

    _assertSandboxNetwork();

    // The pair secret: generated HERE, returned ONCE, never persisted.
    const secret = crypto.randomBytes(32).toString('hex');
    // (pass 68 find) secret.js validates the secret TYPE against
    // [a-zA-Z0-9_-]+ — the old 'mesh:<a>:<b>' key could NEVER be stored
    // (the throw was swallowed by this try/catch, so the memory path has
    // been dead since it was written). Store under a valid type instead.
    try {
        const secretMod = require('./secret');
        await secretMod.set(_secretType(name, joiner.name), secret);
    } catch (e) { /* memory-cache unavailable — env/VANT_MESH_SECRET is the restart path */ }

    // Boot with the REAL pair secret and LISTEN before returning: the
    // webhook route binds to this secret, so a late re-key would orphan
    // the inbound signature check (boot-pending → 401s). The join-side
    // hello carries backoff retries to bridge the out-of-band gap.
    const boot = _bootstrapBus({ name, port, secret, agentId });
    await boot.crewBus.listen(port);
    _registerPeer(joiner.name, joiner.url, joiner.port, secret);

    // 3. Registry vetting anchors: BOTH principals go into OUR registry —
    //    consensus's requireRegistry verifies remote ballots against this.
    const registry = require('./node-registry');
    registry.register({ id: agentId || name, name, host: '127.0.0.1', port });
    if (joiner.agentId) {
        registry.register({ id: joiner.agentId, name: joiner.name, host: joiner.host || '127.0.0.1', port: parseInt(joiner.port, 10) || 4891 });
    }

    // 4. Optional JV org model FIRST: org > dept > team, BOTH principals.
    //    Built BEFORE the hello dispatcher so the ack carries the RESOLVED
    //    record (generated ids + scope), not the requested labels — the
    //    joiner's persisted topology must describe the real JV, not the
    //    wish. teams.* return { error } shapes on refusal; a half-built JV
    //    (org without team) must fail the genesis loudly, never ack.
    let jvRecord = null;
    if (opts.jv) {
        const teams = require('./teams');
        const _fail = (step, r) => ({ ok: false, reason: 'jv_' + step + '_failed: ' + (r && r.error ? r.error : 'unknown') });
        // Re-key reuse: re-genesis with the SAME JV names hits E_DUPLICATE —
        // that is rotation, not an error. Reuse the existing ids so the pair
        // re-keys while the joint org model stays stable.
        const _reuse = (kind, name, list) => {
            const found = list.find((x) => x.name === name);
            return found ? { id: found.id, reused: true } : null;
        };
        const orgName = opts.jv.org || ('mesh-' + name + '-' + joiner.name);
        let org = teams.createOrg(orgName);
        if (org && org.code === 'E_SANDBOX') return _fail('org', org);
        if (org && org.error && /already exists/i.test(org.error)) org = _reuse('org', orgName, teams.listOrgs());
        if (!org || org.error) return _fail('org', org);
        const deptName = opts.jv.dept || 'joint';
        let dept = teams.createDept(deptName, { org: org.id });
        if (dept && dept.error && /already exists/i.test(dept.error)) {
            dept = _reuse('dept', deptName, teams.listDepts().filter((d) => d.org === org.id));
        }
        if (!dept || dept.error) return _fail('dept', dept);
        const teamName = opts.jv.team || 'crew';
        let team = teams.createTeam(teamName, { dept: dept.id });
        if (team && team.error && /already exists/i.test(team.error)) {
            team = _reuse('team', teamName, teams.listTeams().filter((t) => t.dept === dept.id));
        }
        if (!team || team.error) return _fail('team', team);
        for (const a of [agentId || name, joiner.agentId].filter(Boolean)) {
            const asg = teams.assign(a, { org: org.id, dept: dept.id, team: team.id });
            if (asg && asg.error) return _fail('assign', asg);
        }
        jvRecord = { org: org.id, dept: dept.id, team: team.id, scope: { owner: 'team:' + team.id, visibility: 'scope' } };
    }

    // 5. Auto-ack the joiner's signed hello (dispatcher, host side) — now
    //    holding the RESOLVED jvRecord (ids + scope) for vetting + ack.
    _installHelloDispatcher({ self: name, selfAgent: agentId || name, joiner, jv: jvRecord });

    // 6. Persist the NON-secret topology for restart + `mesh status`.
    const topology = _writeTopology({
        role: 'host',
        self: { name, agentId: agentId || name, port },
        peers: [{ name: joiner.name, agentId: joiner.agentId || null, url: joiner.url || ('http://127.0.0.1:' + (parseInt(joiner.port, 10) || 4891)) }],
        jv: jvRecord,
        secretSource: process.env.VANT_MESH_SECRET ? 'env' : 'memory'
    });

    _emit('genesis:created', { node: name, timestamp: Date.now() });
    return { ok: true, secret, node: { name, port, agentId: agentId || null }, jv: jvRecord, topology };
}

// ---------- JOIN side ----------

/**
 * Join a host's genesis: boot with the OUT-OF-BAND pair secret, register
 * the host, and ping genesis.hello. Resolves with the host's ack
 * ({ acked: true, jv }) — the ack is the LIVE PROOF that both sides
 * booted the same key (the hello was signed with the pair secret).
 *
 * @param {object} opts - { host: <nodeName>, hostUrl, hostAgent, hostPort, secret, name, agentId?, port?, timeoutMs? }
 * @returns {Promise<{ ok, acked, jv?, node, topology }>} or { ok: false, reason }
 */
// The host acks hello by vetting us into ITS registry (and JV team).
// The hello RETRIES with backoff: the out-of-band secret handoff means
// the host may still be booting when we first send (ECONNREFUSED) —
// a lottery is not a ceremony.
const HELLO_ATTEMPTS = [0, 400, 1000, 2000, 3500];
function _waitForAck(crewBus, { host, name, agentId, timeoutMs }) {
    // (pass 388) The joiner's public key rides the hello and the host's rides
    // the ack, so both ends enroll the other's vote-signing key during the
    // SAME ceremony that already exchanges the pair secret. Private keys
    // never move; only the public half is published.
    const selfPrincipal = agentId || name;
    let selfPub = null;
    let selfChain = [];
    try {
        const agentKeys = require('./agent-keys');
        selfPub = agentKeys.ensure(selfPrincipal).publicKey;
        selfChain = agentKeys.chainFor(selfPrincipal);
    } catch (e) { selfPub = null; }
    return new Promise((resolve) => {
        let settled = false;
        const settle = (v) => { if (!settled) { settled = true; clearTimeout(timer); resolve(v); } };
        const timer = setTimeout(() => settle({ acked: false, reason: 'timeout' }), timeoutMs);
        crewBus.onDispatch('genesis.ack', (env) => {
            const ap = env && env.payload;
            // Enroll the host's vote-signing key (vetted: the ack is signed
            // with the pair secret we booted from).
            if (ap && typeof ap.publicKey === 'string' && env.from) {
                try {
                    // The ack may carry a rotation chain: a host that re-keyed
                    // since we pinned it proves the hop with signatures from
                    // the keys it replaces (agent-keys.enroll walks it).
                    require('./agent-keys').enroll(ap.agentId || env.from, ap.publicKey, { chain: ap.rotations });
                } catch (e) { /* best-effort */ }
            }
            // The ack also NAMES the host's agent principal: a member that
            // cannot resolve host node -> host agent drops every host ballot
            // at the agora's identity bind.
            // (round 67) Carry the host's vetting verdict: an acked key is not
            // the same fact as a vetted membership, and the member persists
            // the jv only when the host actually granted it. An older host
            // sends no `vetted` field - treat that as vetted (compat).
            settle({
                acked: !!(ap && ap.acked),
                vetted: !(ap && ap.vetted === false),
                vettingError: (ap && ap.vettingError) || null,
                jv: (ap && ap.jv) || null,
                from: env.from,
                agentId: (ap && ap.agentId) || null
            });
        });
        (async () => {
            let lastErr = null;
            for (const delay of HELLO_ATTEMPTS) {
                if (settled) return;
                if (delay) await new Promise((r) => setTimeout(r, delay));
                if (settled) return;
                try {
                    await crewBus.send(host, 'genesis.hello', { joiner: name, agentId: agentId || name, publicKey: selfPub, rotations: selfChain });
                    return; // delivered (ack may still arrive async)
                } catch (e) {
                    lastErr = e;
                }
            }
            if (!settled && lastErr) settle({ acked: false, reason: 'send_failed: ' + (lastErr && lastErr.message ? lastErr.message : String(lastErr)) });
        })();
    });
}

async function join(opts = {}) {
    const { host, secret, name, agentId } = opts;
    if (!_validName(host) || !_validName(name)) return { ok: false, reason: 'invalid_name' };
    if (typeof secret !== 'string' || secret.length < 16) return { ok: false, reason: 'invalid_secret' };
    if (host === name) return { ok: false, reason: 'host_must_differ' };
    const port = parseInt(opts.port, 10) || 4891;
    const hostPort = parseInt(opts.hostPort, 10) || 4890;

    _assertSandboxNetwork();

    try {
        const secretMod = require('./secret');
        await secretMod.set(_secretType(host, name), secret);
    } catch (e) { /* memory-cache unavailable — env is the restart path */ }

    const boot = _bootstrapBus({ name, port, secret, agentId });
    await boot.crewBus.listen(port);
    _registerPeer(host, opts.hostUrl, hostPort, secret);

    const registry = require('./node-registry');
    registry.register({ id: agentId || name, name, host: '127.0.0.1', port });
    if (opts.hostAgent) {
        registry.register({ id: opts.hostAgent, name: host, host: '127.0.0.1', port: hostPort });
    }

    // The host acks hello by vetting us into ITS registry (and JV team).
    // See _waitForAck: the hello retries with backoff because the
    // out-of-band secret handoff means the host may still be booting.
    const ack = await _waitForAck(boot.crewBus, {
        host, name, agentId, timeoutMs: parseInt(opts.timeoutMs, 10) || HELLO_TIMEOUT_MS
    });

    // Persist ONLY on a successful ack: a failed join (wrong secret,
    // timeout, unreachable host) must never clobber an existing genesis
    // record — the topology file describes the JOINED mesh, not attempts.
    if (!ack.acked) {
        return { ok: false, acked: false, reason: ack.reason || null, jv: null, node: { name, port, agentId: agentId || null }, topology: null };
    }

    // (round 67) A host that refused the vetting sends neither jv nor a
    // vetted:true; the joined record must not claim a team it did not get.
    const vetted = ack.vetted !== false;
    const topology = _writeTopology({
        role: 'join',
        self: { name, agentId: agentId || name, port },
        peers: [{ name: host, agentId: opts.hostAgent || null, url: opts.hostUrl || ('http://127.0.0.1:' + hostPort) }],
        jv: vetted ? (ack.jv || null) : null,
        secretSource: process.env.VANT_MESH_SECRET ? 'env' : 'memory'
    });

    _emit('genesis:joined', { host, node: name, timestamp: Date.now() });
    return {
        ok: true, acked: true, vetted, vettingError: ack.vettingError || null,
        reason: null, jv: vetted ? (ack.jv || null) : null,
        node: { name, port, agentId: agentId || null }, topology
    };
}

// ---------- host-side hello dispatcher (the vetting ack) ----------

const _helloWired = new WeakSet();
function _installHelloDispatcher({ self, selfAgent: _selfAgent, joiner, jv }) {
    const crewBus = require('./crew-bus');
    const bus = crewBus.default;
    if (_helloWired.has(bus)) return;
    _helloWired.add(bus);
    crewBus.onDispatch('genesis.hello', (env) => {
        const p = env && env.payload;
        if (!p || p.joiner !== joiner.name) return; // signed + expected joiner only
        // Vetting: the joiner's principal enters OUR registry (host-side
        // write — the joiner never touches our trust anchors), and the JV
        // team gets the assignment when a JV exists. Then we ack.
        // (round 67) GRADE it: a refused registration/assignment must not be
        // acked as membership the member did not get.
        const vetting = _vetMembership({
            agentId: p.agentId, name: p.joiner, host: '127.0.0.1',
            port: parseInt(joiner.port, 10) || 4891, jv
        });
        // (pass 388) Enroll the joiner's vote-signing key (vetted: the hello
        // is signed with the pair secret) and return OUR public key on the
        // ack so the joiner enrolls ours. Public keys only, never private.
        let selfPub = null;
        let selfChain = [];
        try {
            const agentKeys = require('./agent-keys');
            if (typeof p.publicKey === 'string') agentKeys.enroll(p.agentId || p.joiner, p.publicKey, { chain: p.rotations });
            selfPub = agentKeys.ensure(_selfAgent).publicKey;
            selfChain = agentKeys.chainFor(_selfAgent);
        } catch (e) { selfPub = null; }
        crewBus.send(p.joiner, 'genesis.ack', {
            acked: true,
            vetted: vetting.ok,
            vettingError: vetting.ok ? null : vetting.errors.join('; '),
            // The jv claim is the member's local proof of team membership:
            // never send it when the assignment was refused.
            jv: vetting.ok ? (jv || null) : null,
            from: self, agentId: _selfAgent, publicKey: selfPub, rotations: selfChain
        }).catch(() => {});
    });
}

// ---------- status / re-key ----------

/** Non-secret mesh status for `vant mesh status` / agora_sync_status. */
function status() {
    const t = _readTopology();
    return {
        genesis: t ? { role: t.role, self: t.self, peers: t.peers, jv: t.jv ? { org: t.jv.org, team: t.jv.team, scope: t.jv.scope } : null, savedAt: t.savedAt } : null,
        secretSource: t ? t.secretSource : null
    };
}

/** Rotation: re-run create/join with a fresh secret (re-genesis re-keys the pair). */
function rekeyHint() {
    return 'Re-run `vant genesis create` + `vant genesis join` with the NEW secret — the pair re-keys; old envelopes fail HMAC and are dropped.';
}

// ---------- (pass 68 / Wave H) THIRD-ORG RITES — the commons key ring ----------
// The frame's standing leg: a commons of three-plus needs a join rite
// that scales WITHOUT diluting the sovereignty line. Option A (owner-
// approved, 2026-09-28): the COMMONS KEY RING — one shared transport
// secret; admitting a member = handing them the ring secret (out-of-band,
// ONCE) + registering them + telling the standing members. What the wire
// proves is RING MEMBERSHIP, not a specific node's identity — identity is
// what the gates + registry vetting prove (the pass-50 lesson: the wire
// never carries trust; trust resolves where the state lives).
//
//   HOST (ring holder)                 NEW MEMBER
//   ------------------                 ----------------
//   genesis.admit({ member })          receives ring secret out-of-band
//     boot bus if not yet up             |
//     registry anchor                    |
//     rewire hello dispatcher →          |
//       expect THIS member               |
//     broadcast member.intro ──────────▶ (standing members adopt the
//                                        new principal, merge-only)
//     ◀────────── genesis.hello ──────  genesis.accept({ host, ring secret })
//     vet into registry (+JV opt)   ──▶ vetting ack (the live proof)
//     topology: member appended         topology: ring membership recorded
//
// Deliberate v1 scope: rotation is manual (re-genesis re-keys the ring,
// same as pairs today); there is no invite-token, no cascade automation.
// The rite is the MINIMUM standing-leg that makes the third org real.

/**
 * Resolve a JV ref set (org/dept/team names OR ids) to the real ids + the
 * team scope, exactly as create()'s JV path does. An admit ack carrying raw
 * labels leaves the member unable to scope a team payload: 'team:crew' is
 * not a real team id. Unresolvable refs pass through untouched (the JV may
 * not be built yet); never throws.
 */
function _resolveJv(jv) {
    if (!jv || typeof jv !== 'object') return null;
    try {
        const teams = require('./teams');
        const org = teams.listOrgs().find((o) => o.id === jv.org || o.name === jv.org);
        const dept = org && teams.listDepts()
            .filter((d) => d.org === org.id)
            .find((d) => d.id === jv.dept || d.name === jv.dept);
        const team = dept && teams.listTeams()
            .filter((t) => t.dept === dept.id)
            .find((t) => t.id === jv.team || t.name === jv.team);
        if (!org || !dept || !team) return jv;
        return {
            org: org.id,
            dept: dept.id,
            team: team.id,
            scope: { owner: 'team:' + team.id, visibility: 'scope' },
        };
    } catch (e) {
        return jv;
    }
}

const ADMIT_TIMEOUT_MS = 15000;

// (vant#534) RING ADMISSION IS NO LONGER ONE RITE AT A TIME.
// The host used to hold ONE slot (`_admitHelloState`): a second `admit()`
// before the first member's hello OVERWROTE it, so the dropped ceremony could
// never be acked and the surviving hello was graded against the wrong member.
// Admission is the mesh's trust boundary, so a clobberable slot is a
// denial-of-service primitive — and worse, a way to bind the wrong public key
// to the wrong joiner.
//
// Every admission is now a CEREMONY in a map keyed by JOINER NAME:
//   offered ──hello──▶ acked ──ack sent──▶ accepted (dropped from the map)
//   offered ──TTL────▶ expired  (the name is free again, the slot never pins)
// Ceremonies for DIFFERENT joiners run side by side; a second admit for the
// SAME joiner while its ceremony is open is refused with E_ADMIT_IN_PROGRESS
// instead of silently replacing it.
const ADMIT_CEREMONY_TTL_MS = ADMIT_TIMEOUT_MS;
const ADMIT_HISTORY_LIMIT = 20;
const _admitCeremonies = new Map(); // joiner name -> open ceremony
const _admitHistory = [];           // bounded closed ceremonies (observability)

function _rememberCeremony(ceremony, stage) {
    _admitHistory.push({
        id: ceremony.id, joiner: ceremony.member.name, stage,
        createdAt: ceremony.createdAt, expiresAt: ceremony.expiresAt
    });
    while (_admitHistory.length > ADMIT_HISTORY_LIMIT) _admitHistory.shift();
}

function _sweepAdmitCeremonies(now = Date.now()) {
    for (const [joiner, ceremony] of _admitCeremonies) {
        if (ceremony.expiresAt <= now) {
            _admitCeremonies.delete(joiner);
            _rememberCeremony(ceremony, 'expired');
        }
    }
}

/**
 * Observability seam: the ceremonies THIS host holds open, plus a bounded
 * history of closed ones. A ceremony is never a secret: it carries the
 * joiner name it was opened for, a local ticket id and two timestamps.
 */
function admitCeremonies() {
    _sweepAdmitCeremonies();
    return {
        open: [..._admitCeremonies.values()].map((c) => ({
            id: c.id, joiner: c.member.name, stage: c.stage,
            createdAt: c.createdAt, expiresAt: c.expiresAt
        })),
        recent: _admitHistory.slice()
    };
}

/**
 * Host side: admit a new member into an EXISTING commons (the ring).
 * Unlike a second `create`, this NEVER re-keys: the ring secret stays
 * as-is (read from memory/env), standing members keep working.
 *
 * @param {object} opts - { member: { name, agentId?, port?, host?, url?, jv?: { org, dept, team } } }
 * @returns {Promise<{ ok, secret, member, topology }>} or { ok: false, reason }
 *   (secret returned ONCE — hand it to the member out-of-band)
 */
async function admit(opts = {}) {
    const m = opts.member || {};
    if (!_validName(m.name)) return { ok: false, reason: 'invalid_member_name' };
    const crewBusMod = require('./crew-bus');
    const bus = crewBusMod.default;

    const st = (bus.status && bus.status()) || {};
    if (!st.configured) {
        return { ok: false, reason: 'bus_not_configured — boot the node first (genesis.create / crewBus.configure)' };
    }
    const selfName = st.name;
    const port = st.port;
    const agentId = st.agentId || selfName;
    if (m.name === selfName) return { ok: false, reason: 'member_must_differ' };

    // (vant#534) One ceremony per joiner, never a silent overwrite. The check
    // runs BEFORE the registry anchor and the secret handoff, so a refused
    // admit has no side effects at all.
    _sweepAdmitCeremonies();
    const openCeremony = _admitCeremonies.get(m.name);
    if (openCeremony) {
        return {
            ok: false,
            code: require('./error').CODES.ADMIT_IN_PROGRESS,
            reason: 'admit_in_progress: ' + m.name + ' already has an open ceremony (ticket '
                + openCeremony.id + ', stage ' + openCeremony.stage + ', expires '
                + new Date(openCeremony.expiresAt).toISOString()
                + ') — wait for its hello/ack or its TTL',
            ticket: {
                id: openCeremony.id, joiner: m.name, stage: openCeremony.stage,
                expiresAt: openCeremony.expiresAt
            },
            member: { name: m.name, agentId: m.agentId || null }
        };
    }

    // (round 103) CLAIM the joiner's slot here, synchronously, before the
    // first `await` below. The guard above only READS the map; the ceremony
    // used to be created after the ring-secret lookup, so two admit() calls
    // for the same joiner in one tick both passed the guard and the second
    // `set()` overwrote the first — the exact clobber #534 closed for later
    // calls, still open for two calls that start together. A reservation is
    // the claim: stage 'reserving' until the setup below has finished.
    const now = Date.now();
    const ttlMs = Number(opts.ttlMs) > 0 ? Number(opts.ttlMs) : ADMIT_CEREMONY_TTL_MS;
    const ceremony = {
        id: 'tkt_' + now.toString(36) + '_' + m.name,
        self: selfName, selfAgent: agentId, member: m, jv: null,
        stage: 'reserving', createdAt: now, expiresAt: now + ttlMs
    };
    _admitCeremonies.set(m.name, ceremony);
    // A setup that refuses must not leave the name pinned: release only the
    // reservation this call made, never a newer one.
    const releaseReservation = () => {
        if (_admitCeremonies.get(m.name) === ceremony) _admitCeremonies.delete(m.name);
        _rememberCeremony(ceremony, 'failed');
    };

    // The RING secret: reuse what this node already runs on. Never
    // generated here (that would fork the ring); never persisted anew.
    // Read tolerantly: the pair type this host created, the reverse type
    // (a join-side host), or env. First hit wins.
    let secret = null;
    try {
        const secretMod = require('./secret');
        for (const t of (prevSecretTypes(selfName))) {
            try {
                const v = await secretMod.get(t);
                if (typeof v === 'string' && v.length >= 16) { secret = v; break; }
            } catch (e2) { /* try next */ }
        }
    } catch (e) { /* fall through to env */ }
    if (!secret && process.env.VANT_MESH_SECRET) secret = process.env.VANT_MESH_SECRET;
    if (!secret) {
        releaseReservation();
        return { ok: false, reason: 'ring_secret_unavailable — no genesis pair secret in memory and no VANT_MESH_SECRET (boot a pair first, or set the env)' };
    }

    // Vetting anchor (host-side write, the same rule as create/join): BOTH
    // principals. The host's own row is the one create() writes — a host that
    // REUSED genesis state (a restart, no create() this boot) has no other
    // writer, and consensus's requireRegistry verifies the host's own ballots
    // against this table.
    const registry = require('./node-registry');
    if (!registry.get(agentId)) {
        registry.register({ id: agentId, name: selfName, host: '127.0.0.1', port });
    }
    if (m.agentId) {
        // (round 67) A refused anchor means the member can never be vetted
        // (quarantined principal, unreadable trust ledger). Handing out the
        // ring secret and reporting ok anyway is the membership half of
        // "refused read as done": refuse BEFORE the secret leaves.
        const reg = registry.register({ id: m.agentId, name: m.name, host: m.host || '127.0.0.1', port: parseInt(m.port, 10) || 4892 });
        if (reg && reg.error) {
            releaseReservation();
            return { ok: false, reason: 'member_registry_refused: ' + reg.error + (reg.code ? ' (' + reg.code + ')' : ''), member: { name: m.name, agentId: m.agentId } };
        }
    }

    // Register the member as a peer with the RING secret.
    _registerPeer(m.name, m.url, parseInt(m.port, 10) || 4892, secret);

    // (vant#534) Open THIS joiner's ceremony. The dispatcher is installed
    // ONCE per bus but reads the ceremony MAP, so a later admit for a
    // different joiner never silences an open one; the same joiner was
    // already refused above. The dispatcher is also the real production
    // path: over HTTP, verified envelopes dispatch here.
    // The reservation may have been swept (setup outlived its TTL) or replaced
    // by an operator action. Never report a ticket that is not open.
    if (_admitCeremonies.get(m.name) !== ceremony) {
        releaseReservation();
        return { ok: false, reason: 'admit_ceremony_expired — setup outlived the ticket TTL; retry' };
    }
    ceremony.jv = _resolveJv(m.jv || null);
    ceremony.stage = 'offered';
    bus.onDispatch('genesis.hello', _admitHelloHandler);

    // Tell the standing members: crew.member.intro carries NON-secret
    // topology only. Each member adopts the new principal merge-only
    // (registry entries it has never seen). The rite's standing-leg —
    // without this, only the host would know the new member.
    let introResults = null;
    let introError = null;
    try {
        introResults = await bus.broadcast('member.intro', {
            member: {
                name: m.name,
                agentId: m.agentId || null,
                url: m.url || ('http://127.0.0.1:' + (parseInt(m.port, 10) || 4892)),
                rotations: m.agentId ? require('./agent-keys').chainFor(m.agentId) : []
            },
            from: selfName
        });
    } catch (e) {
        // (round 67) Best-effort, but not silent: the caller can tell "no
        // standing members" (empty rows) from "the broadcast failed" (error).
        introResults = null;
        introError = (e && e.message) ? e.message : String(e);
    }

    // Persist topology: the member APPENDS to the peer list.
    const prev = _readTopology();
    const peers = (prev && Array.isArray(prev.peers)) ? prev.peers.filter((p) => p.name !== m.name) : [];
    peers.push({ name: m.name, agentId: m.agentId || null, url: m.url || ('http://127.0.0.1:' + (parseInt(m.port, 10) || 4892)) });
    const topology = _writeTopology({
        role: prev && prev.role === 'host' ? 'host' : 'ring-host',
        self: prev && prev.self ? prev.self : { name: selfName, agentId, port },
        peers,
        jv: (prev && prev.jv) || ceremony.jv,
        ring: true,
        secretSource: process.env.VANT_MESH_SECRET ? 'env' : 'memory'
    });

    _emit('genesis:admitted', { member: m.name, timestamp: Date.now() });
    // (round 67) The standing-members leg is graded: `introFailed` counts the
    // peers that did not take the introduction, so an admission that reached
    // nobody is visible instead of reading like a complete rite. It stays
    // ok:true - the ring secret and the host's anchor are real - and a
    // member that missed the intro learns the new principal via its hello.
    const introFailed = Array.isArray(introResults)
        ? introResults.filter((r) => r && r.ok === false).length
        : null;
    return {
        ok: true, secret,
        member: { name: m.name, agentId: m.agentId || null },
        ticket: {
            id: ceremony.id, joiner: m.name, stage: ceremony.stage,
            createdAt: ceremony.createdAt, expiresAt: ceremony.expiresAt
        },
        intro: introResults, introFailed, introError,
        topology
    };
}

// The admit-side hello handler is STATELESS with respect to any one rite: it
// looks the ceremony up by the hello's joiner name, so two open ceremonies
// never share a slot and never overwrite each other (vant#534).
function _admitHelloHandler(env) {
    const p = env && env.payload;
    if (!p || typeof p.joiner !== 'string') return;
    _sweepAdmitCeremonies();
    const state = _admitCeremonies.get(p.joiner);
    // Signed + expected joiner only: a hello with no OPEN ceremony (an unknown
    // joiner, one already accepted, or one whose TTL ran out) is ignored.
    if (!state || state.stage !== 'offered') return;
    // Claim the ceremony BEFORE the ack goes out, so a duplicate hello cannot
    // ack twice, and free the joiner name at once — the slot is held only for
    // the duration of one hello, never for the whole admission.
    state.stage = 'acked';
    _admitCeremonies.delete(state.member.name);
    const crewBusMod = require('./crew-bus');
    const bus = crewBusMod.default;
    // (round 67) Grade the vetting (see _vetMembership): the ring ack is the
    // member's proof of membership, so a refused registry row or JV
    // assignment must travel on the ack, not disappear into a catch.
    const vetting = _vetMembership({
        agentId: p.agentId, name: p.joiner, host: '127.0.0.1',
        port: parseInt(state.member.port, 10) || 4892, jv: state.jv
    });
    // (pass 388) Enroll the member's vote-signing key and return the host's
    // (public halves only). The ring hello is signed with the ring secret.
    let selfPub = null;
    let selfChain = [];
    let memberPub = (typeof p.publicKey === 'string') ? p.publicKey : null;
    try {
        const agentKeys = require('./agent-keys');
        if (memberPub) agentKeys.enroll(p.agentId || p.joiner, memberPub, { chain: p.rotations });
        selfPub = agentKeys.ensure(state.selfAgent || state.self).publicKey;
        selfChain = agentKeys.chainFor(state.selfAgent || state.self);
    } catch (e) { selfPub = null; }
    // `from` is the NODE name; `agentId` is the host's AGENT principal (the
    // same pair the join path acks at line ~401) — a member binds host node
    // -> host agent from this field alone.
    bus.send(p.joiner, 'genesis.ack', {
        acked: true,
        vetted: vetting.ok,
        vettingError: vetting.ok ? null : vetting.errors.join('; '),
        jv: vetting.ok ? (state.jv || null) : null,
        from: state.self, agentId: state.selfAgent || state.self, publicKey: selfPub, rotations: selfChain
    }).catch(() => {});
    // (pass 388) Re-broadcast the member's facts WITH its now-known public
    // key so standing members enroll it too — the first admit broadcast
    // preceded the hello, so it carried no key. Merge-only + idempotent;
    // a member that already registered this principal just enrolls the key.
    if (memberPub) {
        bus.broadcast('member.intro', {
            member: {
                name: state.member.name,
                agentId: state.member.agentId || null,
                url: state.member.url || ('http://127.0.0.1:' + (parseInt(state.member.port, 10) || 4892)),
                publicKey: memberPub,
                rotations: state.member.agentId ? require('./agent-keys').chainFor(state.member.agentId) : []
            },
            from: state.self
        }).catch(() => {});
    }
    // The ceremony is CLOSED: the ack went out, the name is free, and the
    // history row is the operator's record of the rite (vant#534).
    _rememberCeremony(state, 'accepted');
}

/**
 * Member side: accept an EXISTING commons ring (as opposed to join,
 * which closes a fresh pair). Boots with the ring secret, registers the
 * host, and hellos until the host's vetting ack arrives — the ack is
 * the live proof of ring membership.
 *
 * @param {object} opts - { host, hostUrl?, hostPort?, hostAgent?, secret, name, agentId?, port?, timeoutMs? }
 * @returns {Promise<{ ok, acked, node, topology }>} or { ok: false, reason }
 */
async function accept(opts = {}) {
    const { host, secret, name, agentId } = opts;
    if (!_validName(host) || !_validName(name)) return { ok: false, reason: 'invalid_name' };
    if (typeof secret !== 'string' || secret.length < 16) return { ok: false, reason: 'invalid_secret' };
    if (host === name) return { ok: false, reason: 'host_must_differ' };
    const port = parseInt(opts.port, 10) || 4892;
    const hostPort = parseInt(opts.hostPort, 10) || 4890;

    _assertSandboxNetwork();

    // Memory-cache the ring secret (same rule as join — never persisted).
    try {
        const secretMod = require('./secret');
        await secretMod.set(_secretType(host, name), secret);
    } catch (e) { /* env is the restart path */ }

    const boot = _bootstrapBus({ name, port, secret, agentId });
    await boot.crewBus.listen(port);
    _registerPeer(host, opts.hostUrl, hostPort, secret);

    const registry = require('./node-registry');
    registry.register({ id: agentId || name, name, host: '127.0.0.1', port });
    if (opts.hostAgent) {
        registry.register({ id: opts.hostAgent, name: host, host: '127.0.0.1', port: hostPort });
    }

    const ack = await _waitForAck(boot.crewBus, {
        host, name, agentId, timeoutMs: parseInt(opts.timeoutMs, 10) || ADMIT_TIMEOUT_MS
    });

    if (!ack.acked) {
        return { ok: false, acked: false, reason: ack.reason || null, node: { name, port, agentId: agentId || null }, topology: null };
    }

    // The ack names the host's agent principal. Register it so agora-sync's
    // identity binding can resolve host node -> host agent: a ballot from the
    // host claims the host AGENT, and without this row the member resolves the
    // sender to the node name and drops the ballot (fail-closed, silently).
    const hostAgent = opts.hostAgent || ack.agentId || null;
    if (hostAgent) {
        try {
            const reg = require('./node-registry');
            if (!reg.get(hostAgent)) {
                reg.register({ id: hostAgent, name: host, host: '127.0.0.1', port: hostPort });
            }
        } catch (e) { /* vetting is best-effort; the ack already proved the ring key */ }
    }

    // The ack carries the JV the host resolved for this member. Persist it
    // (same rule as join): a ring member that cannot name its own team from
    // `genesis status` is a member with no local proof of membership.
    const vetted = ack.vetted !== false;
    const topology = _writeTopology({
        role: 'ring-member',
        self: { name, agentId: agentId || name, port },
        peers: [{ name: host, agentId: hostAgent, url: opts.hostUrl || ('http://127.0.0.1:' + hostPort) }],
        jv: vetted ? (ack.jv || null) : null,
        ring: true,
        secretSource: process.env.VANT_MESH_SECRET ? 'env' : 'memory'
    });

    _emit('genesis:accepted', { host, node: name, timestamp: Date.now() });
    return {
        ok: true, acked: true, vetted, vettingError: ack.vettingError || null,
        jv: vetted ? (ack.jv || null) : null, hostAgent,
        node: { name, port, agentId: agentId || null }, topology
    };
}

// (vant#447) The persisted NON-secret topology, exported so the scope resolver
// can consult the locally-acked JV for self-membership under an explicit flag.
module.exports = {
    create, join, admit, accept, status, rekeyHint,
    // (vant#534) observability: open admission ceremonies + recent history
    admitCeremonies,
    topology: _readTopology, GENESIS_STATE_FILE, HELLO_TIMEOUT_MS,
    ADMIT_CEREMONY_TTL_MS,
    // test/status seam: the graded vetting helper (round 67)
    _vetMembership
};
