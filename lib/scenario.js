'use strict';

/**
 * Vant Scenario Governance Playbook (Wave U3 — labs/prd-universe.md)
 * =================================================================
 *
 * An UNTRUSTED multi-agent scenario with escrow + consensus as the REAL
 * gate (PRD: "Demo product, not new math"). One PRF / one encoder still
 * holds — every hash rides lib/state/canonical.js; persistence rides the
 * ONE arch-A state store (WAL included); nothing here hand-rolls fs.
 *
 * The playbook, honestly:
 *
 *   1. crew   — spawn N agents into one shared-budget workspace pool
 *               (escrow workspace budgets are the live gate: an agent
 *               draws from the pool, the pool is finite).
 *   2. task   — delegate ONE task end-to-end: trust quarantine gate →
 *               escrow budget hold → delegation → consensus voted
 *               closeout (no single-agent bless) → resolution delta.
 *
 * Governance properties (each pinned by tests/scenario-crew.test.js):
 *   - Quarantine has teeth AT THE POINT OF DELEGATION (U3.2): a
 *     quarantined crew agent is refused before any escrow debit, and the
 *     refusal is recorded in the scenario ledger (who refused, why).
 *   - Closeout requires a VOTED outcome (U3.3): the task verdict is
 *     written by the crew's consensus tally, never a single agent —
 *     and the decision rides resolution.logDelta so it survives restart.
 *   - Escrow gates the work (U3.1): the task draw fails closed when the
 *     shared pool cannot cover the cost — the pool is the budget, not a
 *     per-agent free lunch.
 */

const _crypto = require('crypto');

const canonical = require('./state/canonical');
const { atomicWriteFile } = require('./primitives');
const stateStore = require('./state-store');

/** Ledger schema version. Bump ONLY when the on-disk shape changes. */
const SCENARIO_V = 1;
/** Brain-scoped state file holding the scenario ledger. */
const SCENARIO_STATE_FILE = 'state/universe-scenarios.json';

function _vantErr(msg, code) {
    return new (require('./error').VantError)(msg, { code, retryable: false });
}

/** Crew/task name grammar: shared with the spine-world hygiene bar. */
const NAME_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;

/** Task description cap (hard bound; hostile input fails closed typed). */
const MAX_TASK_LEN = 512;
/** Crew size bound (agents.maxAgents is the runtime cap; this is the playbook's). */
const MAX_CREW = 10;

// ==================== LEDGER (arch-A store, WAL included) ====================

/** Reasons a state file exists but could not be applied — never "fresh". */
const UNREAD_STATES = new Set(['corrupt', 'unmarked', 'apply-failed']);

/** Last ledger health seen by this process (ops/test surface, no write path). */
let _ledgerHealth = { state: 'unknown', file: null, evidence: null, at: null };

/**
 * (round 49) Preserve the exact unread bytes before anything can replace them.
 *
 * The house pattern (trust round 47, escrow, persistent-grants): a torn store
 * is EVIDENCE, not an absence. A ledger that hydrated `corrupt` used to read as
 * `{scenarios:{}}` and the next mutation overwrote it — so a scenario roster and
 * every recorded verdict vanished with no copy anywhere.
 */
function _keepEvidence(file) {
    let raw = null;
    try {
        const { store, file: base } = stateStore.getStore(file);
        raw = store.read(base);
    } catch (e) { raw = null; }
    if (typeof raw !== 'string' || !raw) return null;
    try {
        const fs = require('fs');
        const path = require('path');
        const target = path.resolve('models', 'private', stateStore.currentBrain(), file);
        fs.mkdirSync(path.dirname(target), { recursive: true });
        const stamp = new Date().toISOString().replace(/[:.]/g, '-');
        const evidence = target + '.corrupt-' + stamp;
        atomicWriteFile(evidence, raw, { mode: 0o600 });
        return evidence;
    } catch (e) { return null; }
}

/**
 * Load the ledger and its hydration verdict.
 *
 * `health.state` is `ok` (applied), `absent` (no file — a fresh install), or
 * one of UNREAD_STATES (the file exists and this process could not use it).
 * A read DENIAL still throws E_STATE_READ (denied is not absent).
 */
function _loadLedger(file) {
    const out = { scenarios: {}, health: { state: 'absent', file, evidence: null } };
    let res = null;
    try {
        res = stateStore.hydrate({
            moduleName: 'scenario',
            stateFile: file,
            apply: (data) => {
                if (data && typeof data === 'object' && data.scenarios && typeof data.scenarios === 'object') {
                    out.scenarios = data.scenarios;
                }
            }
        });
    } catch (e) {
        if (e && e.code === stateStore.STATE_READ_CODE) {
            throw _vantErr('scenario: ledger unreadable — denied, not absent: ' + e.message, 'E_STATE_READ');
        }
        throw e;
    }
    const reason = (res && res.reason) || null;
    if (res && res.applied) {
        out.health = { state: 'ok', file, evidence: null };
    } else if (UNREAD_STATES.has(reason)) {
        // The rows we could not read are NOT an empty ledger: keep the bytes, and
        // report the state so a caller refuses instead of serving `{}` as truth.
        const evidence = _keepEvidence(file);
        out.health = { state: reason, file, evidence, at: Date.now() };
        _ledgerHealth = out.health;
    } else {
        out.health = { state: 'absent', file, evidence: null };
    }
    return out;
}

/** True when the ledger exists but could not be read (never "no crews yet"). */
function _unreadLedger(ledger) {
    return !!(ledger && ledger.health && UNREAD_STATES.has(ledger.health.state));
}

function _unreadRefusal(ledger) {
    const h = ledger.health;
    return {
        ok: false,
        error: 'scenario ledger ' + h.state + ' — refusing to serve or replace it (evidence: ' + (h.evidence || 'NOT PRESERVED') + ')',
        code: 'E_STATE_CORRUPT',
        state: h.state,
        evidence: h.evidence || null,
        ledgerPersisted: false
    };
}

/**
 * Scenario record. CONTENT-ADDRESSED like everything in this PRD: the
 * scenarioId is derived from its deterministic core (name, crew, universe
 * tag, task text) — same crew + same task in a fresh process is the same
 * scenario row (updates to the MUTABLE fields ride inside the stored body,
 * the id stays stable for its lifetime).
 */
function _scenarioId(name, task, universeTag) {
    return canonical.hash({ kind: 'universe-scenario', v: SCENARIO_V, name, task, universeTag });
}

// ==================== TEST SEAMS (no test-only public APIs: U1/U2 shape) ====
// The seams are plain documented options accepted on every entry point and
// consumed in production paths too (env-driven callers can override).

function _opt(options, key, fallback) {
    const v = options ? options[key] : undefined;
    return v === undefined ? fallback : v;
}

/**
 * (QC pass-202) Integer option parse that DISTINGUISHES absent from garbage:
 * absent → fallback; present but unparseable (NaN, empty string — an
 * explicitly-empty flag value is caller garbage, not absence) → null (the
 * caller refuses typed rather than defaulting).
 */
function _explicitInt(raw, fallback) {
    if (raw === undefined || raw === null) return fallback;
    // (round 13) STRICT, because parseInt reads a numeric PREFIX and calls it
    // a number: '2abc' parsed as 2, '1e3' as 1 (a caller asking for a 1000-credit
    // budget silently got one), '1.9' as 1. A value that is not an integer in
    // full is caller garbage and refuses typed (null) instead of becoming a
    // plausible-smaller number — the same success mask this helper exists to
    // close, one axis further out.
    if (typeof raw === 'number') return Number.isInteger(raw) ? raw : null;
    if (typeof raw === 'string') {
        const s = raw.trim();
        if (!/^-?\d+$/.test(s)) return null;
        const n = Number(s);
        return Number.isSafeInteger(n) ? n : null;
    }
    return null;
}

// ==================== 1. CREW (U3.1) ====================

/**
 * Spawn a scenario crew: N agents over ONE shared escrow workspace pool.
 *
 * Mirrors the genesis ceremony shape: the crew is a fresh namespace with a
 * deterministic identity; the shared budget is REAL (an escrow workspace
 * pool the live Escrow helper gates draws against).
 *
 * @param {object} options
 * @param {string} options.name - crew name
 * @param {number} [options.agents=3] - crew size (2–MAX_CREW)
 * @param {number} [options.budget=120] - shared pool budget (credits)
 * @param {string} [options.universe] - universe constant (for the tag + manifest linkage)
 * @param {string} [options.ledgerFile] - ledger state-file override (seam)
 * @returns {{ ok: true, crew, workspace, pool, agentsAdded, ledger } |
 *            { ok: false, error, code }}
 */
function assembleCrew(options = {}) {
    try {
        const name = String(_opt(options, 'name', ''));
        if (!name || !NAME_RE.test(name)) {
            throw _vantErr('scenario: crew name required (alnum, ._- , ≤64)', 'E_SCENARIO_NAME');
        }
        // (QC pass-202 fix) An EXPLICIT but invalid value must refuse typed,
        // never silently fall back to the default: `parseInt(x) || 3` turned
        // `--agents 0` and `--agents notanumber` into a 3-agent crew — a
        // caller error wearing a success mask. Defaults apply only to
        // ABSENT options.
        const size = _explicitInt(options.agents, 3);
        if (size === null || !Number.isFinite(size) || size < 2 || size > MAX_CREW) {
            throw _vantErr('scenario: agents must be 2–' + MAX_CREW, 'E_SCENARIO_CREW');
        }
        const budget = _explicitInt(options.budget, 120);
        if (budget === null || !Number.isFinite(budget) || budget < size || budget > 100000) {
            throw _vantErr('scenario: budget must be ≥ crew size and ≤ 100000', 'E_SCENARIO_BUDGET');
        }

        // (round 49) Read the ledger BEFORE any side effect. A torn ledger used
        // to be discovered only after the escrow pool existed and N agents had
        // been spawned, so a doomed write still mutated the mesh — and the
        // corruption itself surfaced as a spawn error or, worse, was overwritten.
        const file = _opt(options, 'ledgerFile', SCENARIO_STATE_FILE);
        const ledger = _loadLedger(file);
        if (_unreadLedger(ledger)) return _unreadRefusal(ledger);

        // Universe tag: ride the U2 carrier so a scenario roster is
        // diffable against manifest identity (same-universe contract).
        const gs = require('./state/genesis-snapshot');
        const universeTag = gs.universeTag(options.universe);

        // Workspace pool: the escrow "org pool" is the LIVE shared budget.
        // New helper in lib/escrow.js (this wave): ensures the pool exists.
        const escrowMod = require('./escrow');
        const workspace = 'scenario-' + name;
        const pool = escrowMod.ensureWorkspaceBudget(workspace, budget);

        // RLS admission is DEFERRED to the task path (see runScenarioTask):
        // habitat.getShared()'s restore runs async and wholesale-replaces the
        // workspaces map, so a workspace registered synchronously here would
        // be clobbered before any draw. Do it after getSharedReady() instead.

        // Crew spawn: production agents.spawn (quota + rate + sandbox gated).
        // (vant#830) `gates.agents` is the seam its siblings already have: every
        // other dependency here is injectable, so a test could only reach the
        // real agents module through a Module._load monkey-patch. Defaulting to
        // the real module keeps production identical.
        const agentsMod = (options.gates && options.gates.agents) || require('./agents');
        const crew = [];
        for (let i = 0; i < size; i++) {
            const perm = i === 0 ? 'lead' : (i % 2 === 0 ? 'critic' : 'worker');
            const spawned = agentsMod.spawn({ name: name + '-agent-' + (i + 1), role: 'Scenario ' + perm, type: 'scenario' });
            if (spawned.error) {
                throw _vantErr('scenario: crew spawn failed: ' + spawned.error, 'E_SCENARIO_SPAWN');
            }
            crew.push({ id: spawned.id, name: spawned.name, perm });
        }
        if (agentsMod.flush) agentsMod.flush();

        const id = _scenarioId(name, 'crew', universeTag);
        const crewRecord = {
            kind: 'universe-scenario',
            v: SCENARIO_V,
            scenario: name,
            phase: 'crew',
            workspace,
            budget,
            crew,
            universeTag,
            assembledAt: Date.now()
        };

        // (round 49) The ledger was loaded before any side effect above; the
        // row is added only to a ledger this process could actually read.
        ledger.scenarios[id] = crewRecord;
        const wrote = stateStore.persist({
            moduleName: 'scenario',
            stateFile: file,
            data: { scenarios: ledger.scenarios }
        });
        if (!wrote) {
            // Nothing is durable, so nothing else was claimed: the crew's agents
            // still exist, and the caller is told the ledger row did not land.
            return {
                ok: false,
                error: 'scenario ledger write denied by the state store',
                code: 'E_STATE_WRITE',
                crewId: id,
                crew,
                workspace,
                pool,
                budget,
                ledgerPersisted: false
            };
        }

        return { ok: true, crewId: id, crew, workspace, pool, budget, ledgerPersisted: true };
    } catch (e) {
        return { ok: false, error: e.message, code: e.code || 'E_SCENARIO' };
    }
}

// ==================== 2. TASK (U3.1–U3.3: escrow is the REAL gate) ========

/**
 * Run one delegated task end-to-end under the governance playbook:
 *
 *   gate 1 — trust quarantine (U3.2): every crew agent is checked; the
 *           leader is refused FIRST so the refusal is recorded before any
 *           escrow draw.
 *   gate 2 — escrow budget hold against the SHARED pool (the live gate;
 *           refusal fails closed before any work happens).
 *   work  — the delegated task runs through agents-core delegation.
 *   close — consensus voted outcome (U3.3): every available crew agent
 *           votes; closeout rides the tally quorum, never one bless, and
 *           the decision is logged via resolution.logDelta.
 *
 * @param {object} options
 * @param {string} options.crew - crew name (as passed to assembleCrew)
 * @param {string} options.task - task description (≤512 chars)
 * @param {number} [options.cost] - budget cost of the task (default: half the pool)
 * @param {string} [options.universe]
 * @param {string} [options.ledgerFile] - ledger state-file override (seam)
 * @param {object} [options.gates] - test-only gate injection:
 *   { trust, escrow, consensus, resolution } module stubs
 * @returns result envelope { ok, ... } with typed error codes
 */
async function runScenarioTask(options = {}) {
    const gates = options.gates || {};
    const trust = gates.trust || require('./trust');
    const escrowMod = gates.escrow || require('./escrow');
    const consensus = gates.consensus || require('./consensus');
    const resolution = gates.resolution || require('./resolution');

    try {
        // (vant#830) String(null) is 'null' and String({}) is '[object Object]':
        // a caller's MISSING value used to become a task (or crew) with that
        // literal name and pass validation. A non-string is absent, not coerced.
        const rawCrew = _opt(options, 'crew', '');
        const crewName = typeof rawCrew === 'string' ? rawCrew : '';
        if (!crewName || !NAME_RE.test(crewName)) {
            throw _vantErr('scenario: crew name required', 'E_SCENARIO_NAME');
        }
        const rawTask = _opt(options, 'task', '');
        const task = typeof rawTask === 'string' ? rawTask : '';
        if (!task || !task.trim() || task.length > MAX_TASK_LEN) {
            throw _vantErr('scenario: task description required (≤' + MAX_TASK_LEN + ' chars)', 'E_SCENARIO_TASK');
        }
        const universeTag = require('./state/genesis-snapshot').universeTag(options.universe);
        const id = _scenarioId(crewName, task, universeTag);

        // Hydrate the crew roster from the ledger (crew before task).
        const file = _opt(options, 'ledgerFile', SCENARIO_STATE_FILE);
        const ledger = _loadLedger(file);
        // (round 49) `{scenarios:{}}` from a torn file is not "no crew": refuse
        // before any escrow draw so corruption cannot masquerade as absence.
        if (_unreadLedger(ledger)) throw _vantErr(_unreadRefusal(ledger).error, 'E_STATE_CORRUPT');
        const crewId = _scenarioId(crewName, 'crew', universeTag);
        const crewRecord = ledger.scenarios[crewId];
        if (!crewRecord || crewRecord.phase !== 'crew') {
            throw _vantErr('scenario: no assembled crew ' + JSON.stringify(crewName) + ' — run `vant scenario crew` first', 'E_SCENARIO_ABSENT');
        }
        const workspace = crewRecord.workspace;
        const budget = crewRecord.budget;

        // Cost: explicit > half the pool (min 1). The pool caps the task.
        let cost = _explicitInt(options.cost, Math.max(1, Math.floor(budget / 2)));
        if (cost === null || !Number.isFinite(cost) || cost < 1 || cost > budget) {
            throw _vantErr('scenario: cost must be 1–' + budget + ' (pool cap)', 'E_SCENARIO_COST');
        }

        // ---- GATE 1: quarantine (U3.2) — fail closed, record the refusal.
        const quarantined = [];
        const refusals = [];
        for (const member of [...crewRecord.crew]) {
            // (round 13) A DENIAL is not an absence. The old catch read any
            // trust failure as "not quarantined", so a ledger that could not
            // be read waved a quarantined agent straight through the gate this
            // block's own comment says has teeth — the house posture everywhere
            // else is denied-not-absent (lib/state, genesis-snapshot, the
            // scenario ledger above). A failed read refuses the member.
            let isQ = false;
            let denial = null;
            try { isQ = trust.isQuarantined(member.id); } catch (e) { denial = (e && e.message) ? e.message : String(e); }
            if (denial !== null) {
                const reason = 'trust read denied — delegation refused (fail-closed): ' + String(denial).slice(0, 120);
                quarantined.push({ agentId: member.id, reason });
                refusals.push({ agentId: member.id, stage: 'quarantine', reason, at: Date.now() });
                continue;
            }
            if (isQ) {
                quarantined.push({ agentId: member.id, reason: _safeReason(trust, member.id) });
                refusals.push({ agentId: member.id, stage: 'quarantine', reason: 'agent quarantined — delegation refused (fail-closed)', at: Date.now() });
            }
        }
        // A crew where EVERY voter is quarantined cannot close — refuse the
        // task outright (a voted outcome needs at least one live voice).
        if (quarantined.length === crewRecord.crew.length) {
            const verdict = {
                ok: false,
                error: 'task refused: every crew member is quarantined (delegation fail-closed)',
                code: 'E_SCENARIO_QUARANTINED',
                quarantined,
                refusals
            };
            return _recordRun(file, ledger, id, crewName, crewRecord, task, { refused: true, stage: 'quarantine', quarantined, refusals }, verdict);
        }

        // ---- GATE 2: escrow budget against the SHARED pool (the REAL gate).
        // RLS admission first (pass-83 gate): escrow refuses a draw scoped to
        // a workspace the habitat has never heard of (fail-closed). A scenario
        // crew owns its workspace — register it with the SHARED habitat, and
        // AFTER getSharedReady(): habitat restore runs async and wholesale-
        // replaces the workspaces map (a sync registration would be clobbered).
        try {
            const habitat = require('./habitat');
            if (habitat.getSharedReady) {
                const h = await habitat.getSharedReady();
                if (h && !h.workspaces[workspace]) h.createWorkspace(workspace, { name: 'scenario crew ' + crewName, owner: null, skipPersist: false });
            }
        } catch (e) { /* habitat absent (bare library use) — escrow legacy-tolerates */ }
        // ---- ESCROW NOTE (pass-198 audit): the draw check must see the
        // orgLimit cap, which the module-level workspaceCanSpend helper
        // drops (its signature is (ws, agentId, amount)). A fresh Escrow
        // instance is disk-coherent (helper-model); pass the ONE-SHOT cap
        // through it directly.
        const EscrowCls = escrowMod.Escrow;
        const escrowAgent = new EscrowCls();
        const draw = escrowAgent.canSpend(crewRecord.crew[0].id, cost, { workspace, orgLimit: budget });
        if (!draw || draw.allowed !== true) {
            const refusal = { agentId: crewRecord.crew[0].id, stage: 'escrow', reason: (draw && draw.reason) || 'budget refused', at: Date.now() };
            refusals.push(refusal);
            const verdict = {
                ok: false,
                error: 'task refused: escrow draw denied (' + ((draw && draw.reason) || 'unknown') + ')',
                code: 'E_SCENARIO_BUDGET',
                available: draw ? draw.available : null,
                refusals
            };
            return _recordRun(file, ledger, id, crewName, crewRecord, task, { refused: true, stage: 'escrow', refusals, quarantined }, verdict);
        }
        // Hold the money until closeout releases it — a hold is how "the
        // gate was real" becomes auditable state, not just a boolean.
        const holdId = 'scenario:' + id.slice(0, 16);
        escrowMod.hold(holdId, { scenario: crewName, workspace, cost });

        // (pass-198 audit fix) DEBIT the shared pool for real: the hold is
        // bookkeeping only — without this workspace debit the pool never
        // drained and "the budget is the REAL gate" was a claim the
        // ledger didn't keep (live-fire: 3 draws left the pool at
        // 100/100). recordSpend is workspace-scoped AND auto-persists.
        const spend = escrowAgent.recordSpend(crewRecord.crew[0].id, cost, { workspace });
        if (!spend || spend.recorded !== true) {
            escrowMod.release(holdId);
            const refusal = { agentId: crewRecord.crew[0].id, stage: 'escrow-debit', reason: (spend && spend.reason) || 'workspace debit denied', at: Date.now() };
            refusals.push(refusal);
            const verdict = {
                ok: false,
                error: 'task refused: escrow debit denied (' + ((spend && spend.reason) || 'unknown') + ')',
                code: 'E_SCENARIO_BUDGET',
                refusals
            };
            return _recordRun(file, ledger, id, crewName, crewRecord, task, { refused: true, stage: 'escrow', refusals, quarantined }, verdict);
        }
        // Every refusal path below refunds this debit (pool AND member rows
        // restored via Escrow.refund) so a refused task never eats credits.

        // Quota: the task counts against BOTH the escrow quota and the width
        // of the refusal record (orientation for the postmortem).
        try { escrowMod.checkQuota(crewRecord.crew[0].id, 'scenario'); } catch (e) { /* quota never blocks the drill */ }

        // ---- WORK: delegate through the production agent pipeline.
        const workers = crewRecord.crew.filter(m => !quarantined.some(q => q.agentId === m.id));
        const leader = workers[0];
        const agentsMod = gates.agents || require('./agents');
        // Hydrate the roster BEFORE delegate: every fresh process starts with
        // an empty in-memory map (the agents module loads async at require
        // time and has lost the race by now) — delegate would refuse
        // 'Agent not found' for a perfectly real crew member.
        if (typeof agentsMod.list === 'function') {
            try { await agentsMod.list(); } catch (e) { /* roster read denial surfaces at delegate */ }
        }
        const delegated = await agentsMod.delegate(leader.id, {
            operation: 'speak',
            options: { message: task }
        });
        if (delegated && delegated.error) {
            escrowMod.release(holdId); // work never happened — return the hold
            escrowAgent.refund(crewRecord.crew[0].id, cost, { workspace }); // and the debit
            const refusal = { agentId: leader.id, stage: 'delegate', reason: delegated.error, at: Date.now() };
            refusals.push(refusal);
            const verdict = {
                ok: false,
                error: 'task refused: delegation failed (' + delegated.error + ')',
                code: 'E_SCENARIO_DELEGATE',
                refusals,
                quarantined
            };
            return _recordRun(file, ledger, id, crewName, crewRecord, task, { refused: true, stage: 'delegate', refusals, quarantined }, verdict);
        }

        // ---- CLOSE: consensus voted outcome (U3.3). No single-agent bless:
        //      the task is complete only when a quorum of LIVE crew voices
        //      passes the verdict ballot.
        const topic = ('scn_' + id.slice(0, 24)); // consensus topic grammar: A-Za-z0-9_- ≤100
        const created = await consensus.create(topic, {
            ballot: ['complete', 'incomplete'],
            minQuorum: Math.max(2, workers.length),
            useTrustWeight: false,
            deadline: Date.now() + 60000,
            requireRegistry: false
        });
        if (created && created.error) {
            escrowMod.release(holdId);
            escrowAgent.refund(crewRecord.crew[0].id, cost, { workspace });
            const verdict = {
                ok: false,
                error: 'closeout refused: consensus ledger unavailable (' + (created.code || created.error) + ')',
                code: 'E_SCENARIO_CONSENSUS',
                refusals,
                quarantined
            };
            return _recordRun(file, ledger, id, crewName, crewRecord, task, { refused: true, stage: 'consensus', refusals, quarantined }, verdict);
        }

        const votes = [];
        for (const member of workers) {
            // The task RESULT drives the ballot: escrow gates the work, the
            // delegated result decides the outcome. A (fresh) crew votes by
            // what actually happened, not by optimism.
            // (await: consensus methods return _lockTopic PROMISES — the
            // live-fire round caught the un-awaited reads reporting dry.)
            const vote = await consensus.vote(topic, delegated && delegated.ok !== false ? 'complete' : 'incomplete', member.id);
            if (!vote.error) votes.push({ agentId: member.id, outcome: vote.winner || 'pending' });
        }
        const tally = await consensus.tally(topic);

        // Refuse single-agent bless: a one-vote quorum can never pass a
        // minQuorum ≥ 2 ballot built above — belt-and-suspenders pinned.
        if (!tally || tally.error || tally.status !== 'passed') {
            escrowMod.release(holdId);
            escrowAgent.refund(crewRecord.crew[0].id, cost, { workspace });
            const verdict = {
                ok: false,
                error: 'closeout refused: no quorum pass (voted outcome required — no single-agent bless)',
                code: 'E_SCENARIO_NO_QUORUM',
                tally: tally && !tally.error ? { status: tally.status, total: tally.totalVotes, winner: tally.winner } : null,
                refusals,
                quarantined
            };
            return _recordRun(file, ledger, id, crewName, crewRecord, task, { refused: true, stage: 'consensus-close', refusals, quarantined }, verdict);
        }

        // (pass-198 audit) The WORK GENERALLY SUCCEEDED — the debit stays
        // charged (a completed task consumes budget); only refusal paths
        // refund. The hold ledger row still marks the auditable gate event.
        escrowMod.release(holdId);

        // ---- Decision artifact: resolution.logDelta (U3.3)— survive restart.
        const delta = resolution.logDelta(
            'scenario:' + crewName,
            'scenario task ' + (tally.winner || 'complete') + ' via consensus topic ' + topic,
            {
                changed_by: 'scenario-crew:' + crewName,
                branch: 'main',
                metadata: {
                    scenario: crewName,
                    topic,
                    tallyHash: tally.hash || tally.checksum || null,
                    votes: votes.length,
                    cost,
                    workspace
                }
            }
        );
        if (delta && delta.error) {
            // The delta line is a persistence failure, not a task failure —
            // surface it honestly without undoing the voted closeout.
            refusals.push({ stage: 'delta', reason: delta.error, code: delta.code, at: Date.now() });
        }

        const verdict = {
            ok: true,
            crew: crewName,
            task: task.slice(0, 80),
            workspace,
            cost,
            holdId,
            topic,
            tally: { status: tally.status, winner: tally.winner, total: tally.totalVotes, hash: tally.hash || tally.checksum || null },
            votes: votes.length,
            deltaPersisted: !(delta && delta.error),
            refusals,
            quarantined
        };
        return _recordRun(file, ledger, id, crewName, crewRecord, task, { refused: false, topic, tally: verdict.tally, votes: votes.length, cost, workspace }, verdict);
    } catch (e) {
        return { ok: false, error: e.message, code: e.code || 'E_SCENARIO' };
    }
}

function _safeReason(trust, agentId) {
    try {
        const q = trust.getQuarantined().find(x => x.agentId === agentId);
        return (q && q.reason) || 'unspecified';
    } catch (e) { return 'unspecified'; }
}

/** Persist one task run into the scenario ledger (typed on write denial). */
function _recordRun(file, ledger, id, crewName, crewRecord, task, run, verdict) {
    ledger.scenarios[id] = {
        kind: 'universe-scenario',
        v: SCENARIO_V,
        scenario: crewName,
        phase: 'task',
        task: task.slice(0, 200),
        run,
        verdict: {
            ok: !!verdict.ok,
            error: verdict.error || null,
            code: verdict.code || null,
            tally: verdict.tally || null,
            at: Date.now()
        },
        universeTag: crewRecord.universeTag,
        recordedAt: Date.now()
    };
    // (round 49) A torn ledger is refused before the row is added: the task
    // verdict still returns (the work happened), but nothing claims it was
    // recorded over bytes this process could not read.
    if (_unreadLedger(ledger)) {
        verdict.ledgerPersisted = false;
        verdict.ledgerError = 'E_STATE_CORRUPT';
        verdict.ledgerState = ledger.health.state;
        verdict.ledgerEvidence = ledger.health.evidence || null;
        return verdict;
    }
    const wrote = stateStore.persist({ moduleName: 'scenario', stateFile: file, data: { scenarios: ledger.scenarios } });
    if (!wrote) {
        // Honest output: write denial surfaces, never silently dropped.
        verdict.ledgerPersisted = false;
        verdict.ledgerError = 'E_STATE_WRITE';
        return verdict;
    }
    verdict.ledgerPersisted = true;
    return verdict;
}

/**
 * Inspect a scenario crew: ledger row, crew roster, pool state.
 */
function describeCrew(options = {}) {
    try {
        const crewName = String(_opt(options, 'crew', ''));
        if (!crewName || !NAME_RE.test(crewName)) {
            throw _vantErr('scenario: crew name required', 'E_SCENARIO_NAME');
        }
        const universeTag = require('./state/genesis-snapshot').universeTag(options.universe);
        const file = _opt(options, 'ledgerFile', SCENARIO_STATE_FILE);
        const ledger = _loadLedger(file);
        // (round 49) Corruption is not absence: `E_SCENARIO_ABSENT` here would
        // tell the caller "no such crew" for a crew that is on disk.
        if (_unreadLedger(ledger)) return _unreadRefusal(ledger);
        const crewId = _scenarioId(crewName, 'crew', universeTag);
        const record = ledger.scenarios[crewId];
        if (!record) {
            return { ok: false, error: 'no assembled crew ' + JSON.stringify(crewName), code: 'E_SCENARIO_ABSENT' };
        }
        let pool = null;
        try { pool = require('./escrow').getWorkspacePool(record.workspace); } catch (e) { /* escrow absent */ }
        return { ok: true, crewId, scenario: record, pool };
    } catch (e) {
        return { ok: false, error: e.message, code: e.code || 'E_SCENARIO' };
    }
}

module.exports = {
    // Wave U3 surface
    assembleCrew,
    runScenarioTask,
    describeCrew,
    /** (round 49) Last ledger hydration verdict — ops/test surface, never writes. */
    ledgerHealth: () => ({ ..._ledgerHealth }),
    /** Test hook (house shape): forget the remembered health so a re-read is fresh. */
    _resetLedgerHealth: () => { _ledgerHealth = { state: 'unknown', file: null, evidence: null, at: null }; },
    MAX_CREW,
    MAX_TASK_LEN,
    SCENARIO_V,
    SCENARIO_STATE_FILE
};
