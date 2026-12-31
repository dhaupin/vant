/**
 * Vant Guests (H1 of #185) — per-identity multi-guest auth for the MCP door.
 *
 * "One authenticated boot, many concurrent guests" (issue #185, TOP item).
 * NOT a fourth permission system: roles map onto the trio that already
 * exists — lib/scope.js owner kinds, lib/sandbox.js capability vocabulary,
 * lib/trust.js trust levels.
 *
 *    tokens:   'vguest_<id>_<secret>' (random; NOT an HMAC of claims, so
 *              revocation is denylist-backed and honest)
 *    at-rest:  sha256 hash only (lib/hash.sha256, the habitat precedent);
 *              the raw secret is shown exactly once at issue time
 *    ledger:   models/private/<brain>/.guests.json — the .audit.json
 *              precedent (pass 209 containment ruling): brain-scoped,
 *              dotted, runtime JSON, inside the backup/horcrux gather walk
 *              so a restored stone keeps its guest roster; gitignored tree,
 *              zero sync traffic
 *
 * Roles (default capability maps, sandbox vocabulary):
 *    observer: canRead, canLoad, canList                          (watch only)
 *    human:    + canWrite                                         (operator UI)
 *    agent:    + canExec, canSpawn                                (working peer)
 *
 * Door gate (lib/mcp.js): guest_issue/guest_list/guest_revoke are
 * ADMIN-ONLY — a guest can never manage guests (the #185 enumeration
 * lesson: any guest-callable list-of-clients surface is an enumeration
 * vector). Unknown tool classes count as WRITE: denied to observers,
 * allowed to writer roles. Classification is a small explicit pattern
 * list, not a mirror of the 300+-tool catalog.
 *
 * Pairing: `vant headless` persists its pairing code's HASH in the ledger
 * (pendingPairing); guests.pair(code) consumes it single-use and issues
 * the default `human` guest. The code is a voucher, not a credential.
 *
 * Isolation rule (the #195/#197 precedent): module load is side-effect
 * free; a failing guest write never takes a build down; the bus never
 * blocks on guest events.
 */

const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const errors = require('./error');
const hash = require('./hash');

// (pass 253) env-tunable ONLY for test harnesses that need many identities
// per process (pass-215 budget matrix); the production default stays 100
// and the roster-cap refusal semantics are untouched.
const MAX_GUESTS = (() => {
    const v = parseInt(process.env.VANT_GUESTS_MAX || '100', 10);
    return Number.isFinite(v) && v > 0 ? v : 100;
})();
const ROLES = ['observer', 'human', 'agent'];
// Sandbox-vocabulary capability names (lib/sandbox.js) per role. Ordered
// checks ride TRUST_CAP_FLOOR below, not separate role sets.
const ROLE_CAPS = {
    observer: ['canRead', 'canLoad', 'canList'],
    // human carries canSpawn: the #185 acceptance has the operator's browser
    // SPAWN WORK (assigner = tasks + spawn composed)
    human: ['canRead', 'canLoad', 'canList', 'canWrite', 'canSpawn'],
    agent: ['canRead', 'canLoad', 'canList', 'canWrite', 'canExec', 'canSpawn']
};
// trust.js levels, permissive→restrictive. Trust caps are RESTRICTIONS, not
// extra grants — a role never exceeds its own map. The #185 acceptance says
// a remote browser (default-trust, medium) must be able to spawn work, so
// only the explicitly paranoid issuances floor:
//    none -> read-only (the doc's lakh "verifies but is capped to read")
//    low  -> read+write, no exec, no spawn
const TRUST_LEVELS = ['high', 'medium', 'low', 'none'];
const TRUST_CAP_FLOOR = {
    high: null,        // no floor: role grants stand
    medium: null,      // role grants stand (the operator default)
    low: ['canSpawn', 'canExec'],
    none: ['canSpawn', 'canExec', 'canWrite']
};

// ---------- door verb classification (small, explicit, honest) ----------

// Admin tools: guests can NEVER call these (enumeration defense). Security
// reports and pairing voucher minting are handler-guarded by `_assertNotGuest`
// too, so the door must refuse them with the same admin verdict.
const GUEST_ADMIN_TOOLS = new Set([
    'guest_issue', 'guest_list', 'guest_revoke',
    'security_pipeline_report', 'pairing_voucher_generate'
]);
// (round-4 audit, R4-5) Privilege-AUTHORITY verbs: a guest may never grant or
// revoke capabilities, scopes, roles, or tokens. These are write-class, so a
// canWrite guest (the default `human` role) passed the door gate and could
// widen its own / the door's 'default' task to `admin` or `compute:eval` via
// sudo_grant / sudo_createTask — the write→authority→exec escalation the #185
// door gate exists to stop. Classified admin here (door refuses) AND guarded
// in the handlers (lib/mcp.js `_assertNotGuestAuthority`) so every door and
// future exec path inherits one verdict.
const GUEST_AUTHORITY_TOOLS = new Set([
    'sudo_grant', 'sudo_revoke', 'sudo_escalate', 'sudo_createTask',
    'vant_sudo_grant', 'vant_sudo_revoke', 'vant_sudo_escalate', 'vant_sudo_createTask',
    'vant_habitat_mintToken', 'vant_habitat_revokeToken',
    'vant_habitat_createWorkspace', 'vant_habitat_setWorkspace',
    'vant_habitat_addRole', 'vant_habitat_setPolicy',
    'vant_scenario_crew',
    // (round-30 audit) The brain LEASE is an authorization primitive: acquire
    // returns the ownership token that release requires, and release/force end
    // another agent's write authority. The MCP door derived no identity (it
    // accepted a caller-typed agentId), so the default `human` guest could
    // acquire AS the holder, take its token, and release its lease. Classified
    // admin here (the door refuses) AND guarded in the handler.
    'vant_lock',
    // (round 434) Acknowledging a tamper record is an operator act on the
    // evidence substrate: a guest must not be able to say "an operator saw
    // this" about a torn audit trail. Classified admin here AND guarded in
    // the handler (`_assertNotGuestAuthority`), the R4-5 pattern.
    'vant_audit_tamper',
    // (round-7 audit, R7-3) TRUST + TEAMS are the same authority seam the R4-5
    // blocklist exists to close, but they were never listed. A default `human`
    // guest (canWrite+canSpawn) could call trust_record to inflate its OWN
    // score (0.5 -> 1.0 in one call; trust is the vote/tally currency and the
    // can() gate) or trust_setRequired to drop a threshold to 0, and could
    // create orgs/depts/teams/roles. Classified admin here (door refuses) AND
    // guarded in the handlers so every path inherits one verdict.
    'trust_setRequired', 'trust_record',
    'teams_createOrg', 'teams_createDept', 'teams_createTeam', 'teams_createRole', 'teams_assign',
    'teams_listRoles', 'teams_listAssignments',
    // (round-7 audit, R7-1) minting an auth credential is an operator act —
    // a guest never issues tokens (the handler also refuses to hand back the
    // live Auth instance).
    'auth_create',
    // (Round 153) object containers are operator-definable state; a guest
    // never authors or changes them (reads stay governed by the tool's tail).
    'object_define', 'object_attach', 'object_detach', 'object_delete',
    // (Round 155) moving a traveler appends to the pod's traceability ledger
    // and re-addresses the packet; it is an operator-seat action, never a
    // guest write (the door refuses and the handlers repeat the guard).
    'traveler_hop', 'traveler_carry',
    // (Round 162) operator-only agent detail and nature console requests.
    'agent_get', 'nature_flick', 'leisure_autoPursue',
    // (Round 177) the skill market gate is an authority switch: toggling it
    // changes paid-listing admission for every caller, so the whole verb
    // (read and set) is operator-only at the door and in the handler.
    'market_skill_gate',
    // (Round 366 QA) Pod runtime, compute, backup, sync, provider and escrow
    // authority verbs. A guest must never grant its own sudo scopes through
    // vant_boot_init, run host code through compute_eval/compute_invoke,
    // replace/export brain state, change sync providers or run a sync move
    // (push, pull, rebase), or change budgets/holds or move escrow funds.
    // Classified admin here AND guarded in the lib/mcp.js handlers.
    'vant_boot_init', 'vant_boot_reset',
    'vant_brain_backup', 'vant_brain_restore',
    'vant_sync_pushAll', 'vant_sync_pullAny', 'vant_sync_rebase',
    'vant_remote_addProvider', 'vant_remote_removeProvider',
    'escrow_create', 'escrow_hold', 'escrow_release', 'escrow_workspaceRecordSpend',
    'compute_eval', 'compute_invoke',
    'vant_compute_eval', 'vant_compute_invoke',
    // (T1100 pod-core review) Guest-seat escalation gaps: host config writes
    // (mcp.requireKey / sandbox posture), agent/git branch and stack control,
    // audit ledger forgery, and the workspace budget/limit setters that sit
    // beside the guarded escrow verbs.
    'vant_config_set',
    'brain_push', 'brain_remove', 'brain_switch',
    'vant_create_branch', 'vant_switch_branch', 'vant_commit', 'vant_branch_auto',
    'escrow_setWorkspaceBudget', 'escrow_setWorkspaceMemberLimit',
    'vant_audit_log',
    // (T1113 open-gap wave) Shell and cron verbs are host execution and
    // unattended authority. An agent guest carries canExec, so it could arm
    // timers or run host commands; every shell and cron verb is admin-class at
    // the door AND guarded in the lib/mcp.js handlers.
    'cron_schedule', 'cron_list', 'cron_cancel', 'cron_run',
    'vant_shell_exec', 'vant_shell_capture', 'vant_shell_spawn'
]);
// (Round 176) Storage and tmp are operator-only at the door. Every tool in
// these two families is admin-class so a guest never lists, reads, checks, or
// changes files under models/ or tmp spaces. The operator-seat allowlist still
// narrows which members an operator seat token can call.
const STORAGE_TMP_TOOL_RE = /^vant_(storage|tmp)_/;
const STORAGE_TMP_REFUSAL = 'storage and tmp tools need an operator seat — a guest cannot list, read, or change storage or tmp';
// Admin-class refusals can name the real surface instead of guest management.
const TRAVELER_MOVE_REFUSAL = 'traveler moves need an operator seat — a guest cannot hop or carry a traveler';
const AGENT_GET_REFUSAL = 'agent detail needs an operator seat — a guest cannot read capabilities, budget, or last seen';
const NATURE_FLICK_REFUSAL = 'nature flick needs an operator seat — a guest cannot add chaos to the flywheel';
const LEISURE_AUTO_REFUSAL = 'leisure auto-pursuit needs an operator seat — a guest cannot request it';
const SKILL_GATE_REFUSAL = 'changing the skill market gate needs an operator seat — a guest cannot toggle market.skillsEnabled';
const RUNTIME_AUTHORITY_REFUSAL = 'runtime boot and compute verbs need an operator seat — a guest cannot grant scopes or run host code';
const BACKUP_AUTHORITY_REFUSAL = 'brain backup and restore need an operator seat — a guest cannot export or replace brain state';
const SYNC_AUTHORITY_REFUSAL = 'sync push, pull, rebase, and provider changes need an operator seat — a guest cannot change remote sync';
const ESCROW_AUTHORITY_REFUSAL = 'escrow budgets, holds, and spends need an operator seat — a guest cannot create holds or move escrow funds';
const CONFIG_AUTHORITY_REFUSAL = 'host config writes need an operator seat — a guest cannot change config or the auth boundary';
const BRAIN_CONTROL_REFUSAL = 'brain switching, stack and branch actions need an operator seat — a guest is pinned to the active brain';
const AUDIT_WRITE_REFUSAL = 'audit ledger writes need an operator seat — a guest cannot append or forge audit entries';
const CRON_AUTHORITY_REFUSAL = 'cron timers need an operator seat — a guest cannot list, schedule, cancel, or run timers';
const SHELL_AUTHORITY_REFUSAL = 'shell commands need an operator seat — a guest cannot execute, capture, or spawn commands';
const GUEST_ADMIN_REASONS = {
    pairing_voucher_generate: 'pairing vouchers need an operator seat — a guest cannot create pairing vouchers',
    security_pipeline_report: 'security pipeline reports need an operator seat — a guest cannot read security checks',
    traveler_hop: TRAVELER_MOVE_REFUSAL,
    traveler_carry: TRAVELER_MOVE_REFUSAL,
    agent_get: AGENT_GET_REFUSAL,
    nature_flick: NATURE_FLICK_REFUSAL,
    leisure_autoPursue: LEISURE_AUTO_REFUSAL,
    market_skill_gate: SKILL_GATE_REFUSAL,
    vant_boot_init: RUNTIME_AUTHORITY_REFUSAL,
    vant_boot_reset: RUNTIME_AUTHORITY_REFUSAL,
    compute_eval: RUNTIME_AUTHORITY_REFUSAL,
    compute_invoke: RUNTIME_AUTHORITY_REFUSAL,
    vant_compute_eval: RUNTIME_AUTHORITY_REFUSAL,
    vant_compute_invoke: RUNTIME_AUTHORITY_REFUSAL,
    vant_brain_backup: BACKUP_AUTHORITY_REFUSAL,
    vant_brain_restore: BACKUP_AUTHORITY_REFUSAL,
    vant_sync_pushAll: SYNC_AUTHORITY_REFUSAL,
    vant_sync_pullAny: SYNC_AUTHORITY_REFUSAL,
    vant_sync_rebase: SYNC_AUTHORITY_REFUSAL,
    vant_remote_addProvider: SYNC_AUTHORITY_REFUSAL,
    vant_remote_removeProvider: SYNC_AUTHORITY_REFUSAL,
    escrow_create: ESCROW_AUTHORITY_REFUSAL,
    escrow_hold: ESCROW_AUTHORITY_REFUSAL,
    escrow_release: ESCROW_AUTHORITY_REFUSAL,
    escrow_workspaceRecordSpend: ESCROW_AUTHORITY_REFUSAL,
    escrow_setWorkspaceBudget: ESCROW_AUTHORITY_REFUSAL,
    escrow_setWorkspaceMemberLimit: ESCROW_AUTHORITY_REFUSAL,
    vant_config_set: CONFIG_AUTHORITY_REFUSAL,
    brain_push: BRAIN_CONTROL_REFUSAL,
    brain_remove: BRAIN_CONTROL_REFUSAL,
    brain_switch: BRAIN_CONTROL_REFUSAL,
    vant_create_branch: BRAIN_CONTROL_REFUSAL,
    vant_switch_branch: BRAIN_CONTROL_REFUSAL,
    vant_commit: BRAIN_CONTROL_REFUSAL,
    vant_branch_auto: BRAIN_CONTROL_REFUSAL,
    vant_audit_log: AUDIT_WRITE_REFUSAL,
    cron_schedule: CRON_AUTHORITY_REFUSAL,
    cron_list: CRON_AUTHORITY_REFUSAL,
    cron_cancel: CRON_AUTHORITY_REFUSAL,
    cron_run: CRON_AUTHORITY_REFUSAL,
    vant_shell_exec: SHELL_AUTHORITY_REFUSAL,
    vant_shell_capture: SHELL_AUTHORITY_REFUSAL,
    vant_shell_spawn: SHELL_AUTHORITY_REFUSAL
};
// Read-safe patterns for observer gating (applied to the FULL tool name):
const READ_TOOL_RE = /(^|_)(load|list|ls|state|status|get|read|info|inspect|verify|peek|search|rollup|summary|health|whoami|describe|replay|fetch|receipts)$/;   // (pass 261) +replay: the carrier continuity walk reports, never mutates (lib/carriers law 3) — the auditor's read  // (pass 267) +fetch: traveler_fetch serves a packet body by address — a pure read of the append-only store, the door the pointer resolve rides
// Explicit writes that read-style suffix traps would misclass (fail-closed,
// keep short; the honest default for anything unnamed here is WRITE).
// (pass 267) +fetch to the read canon brought the network proxy verbs with
// it: vant_network_fetch / fetchJson fire OUTBOUND HTTP through the pod —
// never observer read-safe (SSRF posture), so they stay pinned write-class
// exactly as the fallback default had them before the canon grew.
// (Round 163) market_skill_list ends in `_list` but CREATES a paid listing;
// pin it write-class so an observer guest cannot list through the door.
// market_list does the same for marketplace listings (lib/mcp.js
// _MCP_WRITE_OVERRIDES, REST capability, and the dashboard gate agree).
const WRITE_OVERRIDES = new Set(['vant_network_fetch', 'vant_network_fetchJson', 'vant_memory_state', 'market_skill_list', 'market_list']);
// (round-2 audit) vant_memory_state ends in `_state`, so the read canon above
// classified it READ and an observer guest (no canWrite) reached a handler
// that STORES a key/value ("Store state (key-value with TTL)"). Every other
// memory verb is write-class; this one rode the suffix. Pinned write-class.
// Exec-class verbs (run arbitrary code through the pod) — a distinct gate so
// the trust floor `low` (strip exec/spawn) actually bites.
const EXEC_TOOL_RE = /(^|_|\.)(exec|shell|run)(_|$)|^(sudo_shell|command_exec)$/;

function classifyTool(tool) {
    if (typeof tool !== 'string' || !tool) return 'admin';
    if (GUEST_ADMIN_TOOLS.has(tool)) return 'admin';
    if (GUEST_AUTHORITY_TOOLS.has(tool)) return 'admin';
    if (STORAGE_TMP_TOOL_RE.test(tool)) return 'admin';
    if (WRITE_OVERRIDES.has(tool)) return 'write';
    const tail = tool.toLowerCase().split('.').pop();
    if (READ_TOOL_RE.test(tool) || READ_TOOL_RE.test(tail.replace(/^(vant|mcp|sudo)_/, ''))) return 'read';
    // honest default: unknown = write (fail-closed for observers)
    return 'write';
}

// ---------- brain scoping (the leisure/tempo containment contract) ----------

function _brainName() {
    // (pass 287) the PATH-ACTIVE resolver like escrow/forum use — the bare
    // getCurrentBrain() here was the stale resolver pass-88 documented as
    // ignoring VANT_BRAIN, so an env-scoped process (tests, multi-runtime
    // hosts) pinned its guest ledger into the hardcoded brain instead of
    // the one the runtime is scoped to (cross-brain guest bleed).
    try {
        const stateStore = require('./state-store');
        return _brainSafe(stateStore.currentBrain()) || 'vant';
    } catch (e) {
        try {
            return _brainSafe(require('./brain').getCurrentBrain()) || 'vant';
        } catch (e2) { return 'vant'; }
    }
}

// Canonical brain name (lib/brain.js BRAIN_NAME_RE, lib/state-store.js
// BRAIN_SEGMENT_RE): case-preserving, dots allowed, max 64, no '..'. The old
// lowercasing/stripping sanitiser mapped TeamA and teama (and my.brain and
// mybrain) onto ONE ledger directory, so two valid brains shared a roster.
const BRAIN_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

function _brainSafe(brain) {
    if (typeof brain !== 'string' || !brain || brain.length > 64 || brain.includes('..')) return null;
    if (!BRAIN_NAME_RE.test(brain)) return null;
    return brain;
}

function _resolveBrain(brain) {
    if (brain === undefined || brain === null || brain === '') return _brainName();
    const clean = _brainSafe(brain);
    if (!clean) {
        throw new errors.VantError('guests: invalid brain name ' + JSON.stringify(String(brain).slice(0, 80)), { code: errors.CODES.VAF_INPUT_INVALID, retryable: false });
    }
    return clean;
}

function _privateBase() {
    try {
        const mod = require('./brain');
        if (mod.getBrainPath) return path.dirname(path.resolve(mod.getBrainPath()));
    } catch (e) { /* fallback below */ }
    return path.join('models', 'private');
}

function _ledgerPath(brain) {
    return path.join(_privateBase(), _resolveBrain(brain), '.guests.json');
}

// ---------- ledger (mtime-fresh cache, external-writer honest) ----------

let _ledgerCache = null;
let _ledgerMtime = 0;

function _freshLedger(brain) {
    return { brain: brain || _brainName(), guests: [], pendingPairing: null };
}

function _diskMtime(brain) {
    try { return fs.statSync(_ledgerPath(brain)).mtimeMs; } catch (e) { return 0; }
}

function _lockPath(brain) {
    return require('./lock').pathFor('guests', null, { brain });
}

/** Take the brain's guest-ledger lock, reload the ledger fresh, and run fn.
 *  Returns { ran:false, reason } when the lock is held/unavailable (fail-closed). */
function _withLedgerLock(brain, fn) {
    const out = require('./lock').withLockSync(_lockPath(brain), () => ({
        ran: true,
        value: fn(_readLedger(brain))
    }), { waitMs: 5000, staleMs: 10000 });
    if (out && out.aborted) return { ran: false, reason: out.reason || 'unavailable' };
    return out;
}

function _keepEvidence(ledgerPath, raw) {
    try {
        const primitives = require('./primitives');
        const digest = hash.sha256(raw).slice(0, 12);
        const prefix = path.basename(ledgerPath) + '.corrupt-';
        // The digest names the bytes, so the first copy of a given corrupt
        // roster IS the evidence: a second refusal (or twenty) must point at it,
        // not clone another 100 KB beside it on every attempt.
        for (const name of primitives.readdirSync(path.dirname(ledgerPath))) {
            if (name.startsWith(prefix) && name.endsWith('-' + digest)) {
                return path.join(path.dirname(ledgerPath), name);
            }
        }
        const stamp = new Date().toISOString().replace(/[:.]/g, '-');
        const evidence = ledgerPath + '.corrupt-' + stamp + '-' + digest;
        // Atomic temp+rename keeps a partial evidence copy from surviving a crash.
        primitives.atomicWriteFile(evidence, raw, { mode: 0o600 });
        return evidence;
    } catch (e) {
        return null;
    }
}

function _corruptLedger(ledgerPath, raw, why) {
    const evidence = _keepEvidence(ledgerPath, raw);
    throw new errors.VantError(
        'guests ledger at ' + ledgerPath + ' is corrupt (' + why + ')'
        + (evidence ? '; original bytes kept at ' + evidence : '; evidence copy failed')
        + ' — refusing to replace it with an empty roster '
        + '(run "vant guest repair --yes" to keep the evidence and start a fresh roster)',
        { code: 'E_GUESTS_LEDGER_CORRUPT', retryable: false }
    );
}

/**
 * Repair a corrupt guests ledger: keep its bytes as evidence, then start an
 * empty roster. A valid roster is never touched (a repair must not be a quiet
 * wipe), and the evidence copy is the same one the reader writes.
 */
function repairLedger(options = {}) {
    const b = _resolveBrain(options && options.brain);
    const ledgerPath = _ledgerPath(b);
    let raw;
    try {
        // Through the fs-owning primitive: this module is already on the runtime
        // fs census, and a new direct call site in it is a ratchet regression.
        raw = require('./primitives').readFileSync(ledgerPath);
    } catch (e) {
        if (e && e.code === 'ENOENT') return { repaired: false, reason: 'absent', brain: b, path: ledgerPath };
        throw new errors.VantError(
            'guests ledger at ' + ledgerPath + ' could not be read (' + ((e && e.message) || 'I/O error') + ')',
            { code: 'E_GUESTS_LEDGER_UNREADABLE', retryable: false }
        );
    }
    let why = null;
    try {
        const data = JSON.parse(_openLedgerText(raw, ledgerPath));
        if (!data || typeof data !== 'object' || Array.isArray(data) || !Array.isArray(data.guests)) {
            why = 'missing guests array';
        } else if (data.guests.some((g) => !g || typeof g !== 'object' || Array.isArray(g)
            || typeof g.id !== 'string' || !g.id
            || (g.tokenHash !== undefined && g.tokenHash !== null && typeof g.tokenHash !== 'string')
            || (g.tools !== undefined && g.tools !== null && !Array.isArray(g.tools)))) {
            why = 'malformed guest row';
        } else {
            return { repaired: false, reason: 'intact', guests: data.guests.length, brain: b, path: ledgerPath };
        }
    } catch (e) {
        if (e && e.code === 'E_GUESTS_LEDGER_UNREADABLE') throw e;
        why = 'invalid JSON';
    }
    // A plan must be readable without performing the repair, or "print the plan
    // first" is a lie the caller cannot tell from the real thing.
    if (options && options.dryRun) {
        return { repaired: false, wouldRepair: true, reason: why, guests: 0, evidence: null, brain: b, path: ledgerPath };
    }
    const evidence = _keepEvidence(ledgerPath, raw);
    _writeLedger(b, { guests: [], pendingPairing: null });
    _ledgerCache = null;
    return { repaired: true, reason: why, guests: 0, evidence, brain: b, path: ledgerPath };
}

/** Open the ledger's at-rest layers (vant#902).
 *
 *  The ledger is brain-tree state and is written SEALED under an encryption-on
 *  posture (`_writeLedger`), so this reader must strip the layers the writer
 *  applied - the store compresses then encrypts, so a reader unwraps the seal
 *  then the gzip. Without this the file could not be read back at all, and
 *  `brain.migrateAtRest()` (the remedy `vant doctor` prints) sealed the ledger
 *  into a shape this module then called CORRUPT and refused, taking every guest
 *  operation down on a healthy install.
 */
function _openLedgerText(raw, ledgerPath) {
    const shared = require('./storage/shared');
    let text = raw.toString('utf8');
    if (text.startsWith(shared.BRAIN_SEAL_PREFIX)) {
        try {
            text = shared.unsealBrainContent(text, process.env.VANT_STORAGE_KEY || null);
        } catch (e) {
            throw new errors.VantError(
                'guests ledger at ' + ledgerPath + ' is sealed but could not be opened (' + ((e && e.message) || e) + ')',
                { code: 'E_GUESTS_LEDGER_UNREADABLE', retryable: false }
            );
        }
    }
    if (text.startsWith(shared.BRAIN_GZIP_PREFIX)) {
        try {
            text = require('zlib').gunzipSync(
                Buffer.from(text.slice(shared.BRAIN_GZIP_PREFIX.length), 'base64')).toString('utf8');
        } catch (e) {
            throw new errors.VantError(
                'guests ledger at ' + ledgerPath + ' is compressed but could not be opened (' + ((e && e.message) || e) + ')',
                { code: 'E_GUESTS_LEDGER_UNREADABLE', retryable: false }
            );
        }
    }
    return text;
}

function _readLedger(brain) {
    const ledgerPath = _ledgerPath(brain);
    let raw;
    try {
        raw = fs.readFileSync(ledgerPath);
    } catch (e) {
        if (e && e.code === 'ENOENT') return _freshLedger(brain);
        throw new errors.VantError(
            'guests ledger at ' + ledgerPath + ' could not be read (' + ((e && e.message) || 'I/O error') + ')',
            { code: 'E_GUESTS_LEDGER_UNREADABLE', retryable: false }
        );
    }
    // A plaintext ledger from before this pass stays readable: the bytes are
    // already on disk in the clear, so refusing them un-discloses nothing, and
    // every guest mutation rewrites the file through `_writeLedger` (sealing it
    // on the first write). The encryption-on posture is graded by `vant doctor`,
    // which names the migration; the door is not the place to break a roster.
    let data;
    try {
        data = JSON.parse(_openLedgerText(raw, ledgerPath));
    } catch (e) {
        if (e && e.code === 'E_GUESTS_LEDGER_UNREADABLE') throw e;
        return _corruptLedger(ledgerPath, raw, 'invalid JSON');
    }
    if (!data || typeof data !== 'object' || Array.isArray(data) || !Array.isArray(data.guests)) {
        return _corruptLedger(ledgerPath, raw, 'missing guests array');
    }
    // Refuse malformed rows typed instead of crashing verify/list (a null row
    // threw a raw TypeError) or widening a bad allowlist to "no allowlist" in
    // _pub (tools must be null/undefined or an array). Original bytes are kept.
    const badRow = data.guests.some((g) => !g || typeof g !== 'object' || Array.isArray(g)
        || typeof g.id !== 'string' || !g.id
        || (g.tokenHash !== undefined && g.tokenHash !== null && typeof g.tokenHash !== 'string')
        || (g.tools !== undefined && g.tools !== null && !Array.isArray(g.tools)));
    if (badRow) return _corruptLedger(ledgerPath, raw, 'malformed guest row');
    return { guests: data.guests, pendingPairing: data.pendingPairing || null, brain: brain };
}

function _useLedger(brain) {
    const dbg = process.env.DEBUG_GUESTS;
    if (!_ledgerCache || _ledgerCache.brain !== brain) {
        _ledgerCache = _readLedger(brain);
        _ledgerMtime = _diskMtime(brain);
        if (dbg) console.error('[guests-debug] cold load for', brain);
    } else {
        const disk = _diskMtime(brain);
        if (disk !== _ledgerMtime) {
            _ledgerCache = _readLedger(brain);
            _ledgerMtime = disk;
            if (dbg) console.error('[guests-debug] external-writer reload', (_ledgerCache.guests || []).length, 'rows');
        } else if (dbg) console.error('[guests-debug] cache hit', (_ledgerCache.guests || []).length, 'rows, mtime', _ledgerMtime % 1e7);
    }
    return _ledgerCache;
}

function _writeLedger(brain, data) {
    try {
        const ledgerPath = _ledgerPath(brain);
        fs.mkdirSync(path.dirname(ledgerPath), { recursive: true });
        // The header already calls this file "the .audit.json precedent", and
        // .audit.json is sealed on an encryption-on posture. This writer did
        // not seal, so a stock install (`vant init --yes` writes
        // VANT_STORAGE_ENCRYPT=required) left the roster in the clear and
        // `vant doctor` FAILed its own hardening check after the documented
        // pod start (vant#902). Seal here, at the one write path, so the
        // posture the install promises is true for this file too.
        let text = JSON.stringify(data, null, 2);
        const shared = require('./storage/shared');
        if (shared.isStorageEncryptionEnabled()) {
            // One salt per process, like the brain store (T1250): scrypt is
            // ~45ms and `verify()` re-reads AND re-writes this ledger on every
            // authenticated request, so a random salt per write would pay a
            // fresh derivation on both halves (measured 40.5ms/request vs
            // 0.02ms). The salt rides the ciphertext, so readers still open it.
            text = shared.sealBrainContent(text, process.env.VANT_STORAGE_KEY || null,
                { salt: shared.runtimeBrainSalt() });
        }
        // 0600: the roster names guests and holds pairing vouchers. The
        // default 0644 let any local user read it.
        require('./primitives').atomicWriteFile(ledgerPath, text, { mode: 0o600 });
        _ledgerCache = data;
        _ledgerMtime = _diskMtime(brain);
        return true;
    } catch (e) {
        // isolation rule: never take a build down — but the failure is
        // AUDIBLE, never swallowed silently (a swallowed guest-write is how
        // "the token you were just handed" silently stops working).
        try { require('./audit').info('[guests] ledger write refused: ' + e.message); } catch (e2) { /* no bus */ }
        return false;
    }
}

// ---------- events (bus parity, never fatal) ----------

function _emit(event, data) {
    try { require('./event').emit(event, data); } catch (e) { /* bus never blocks */ }
}

/** Audit rows are the operator's review surface; never log token or hash. */
function _audit(action, data) {
    try { require('./audit').log(action, data); } catch (e) { /* audit never blocks */ }
}

// ---------- token shape ----------

function _tokenHash(rawToken) {
    return hash.sha256(String(rawToken));
}

function _parseGuestToken(raw) {
    if (typeof raw !== 'string' || !raw.startsWith('vguest_')) return null;
    const rest = raw.slice('vguest_'.length);
    // BOTH parts are hex: the '_' separator must be UNAMBIGUOUS. Older
    // drafting used base64url for both, which randomly produces ids/secrets
    // containing '_' — the greedy capture then swallows the separator into a
    // bogus id (verify intermittently "losing" freshly-issued tokens). Hex
    // ids/secrets make the split total and dual-parse-identical.
    const m = /^([a-f0-9]{6,32})_([a-f0-9]{24,128})$/.exec(rest);
    if (!m) return null;
    return { id: m[1], secret: m[2] };
}

function _capRole(role, trust) {
    // Own-property lookups only: a tampered/unknown role or trust value must
    // yield NO capability, never inherit Object.prototype members (e.g.
    // "constructor" used to throw a raw TypeError out of verify).
    const base = Object.prototype.hasOwnProperty.call(ROLE_CAPS, role) ? ROLE_CAPS[role] : null;
    const caps = Array.isArray(base) ? base.slice() : [];
    const floor = Object.prototype.hasOwnProperty.call(TRUST_CAP_FLOOR, trust) ? TRUST_CAP_FLOOR[trust] : null;
    if (Array.isArray(floor)) for (const cap of floor) {
        const i = caps.indexOf(cap);
        if (i !== -1) caps.splice(i, 1);
    }
    return caps;
}

// ---------- public surface ----------

/**
 * Issue a guest identity. Returns the RAW token exactly once.
 *
 * @param {string} name
 * @param {object} [opts]
 * @param {string} [opts.role] 'observer'|'human'|'agent' (default 'human')
 * @param {string} [opts.scopeOwner] lib/scope.js owner ref 'org:|dept:|team:|agent:<x>' (validates via scope.parseOwner)
 * @param {string} [opts.trustLevel] lib/trust.js level (default 'medium')
 * @param {string|number} [opts.expires] '7d' | ms deadline | null (never)
 * @param {string} [opts.brain] explicit brain scope
 * @returns {object} { token, guest: {id, name, role, scopeOwner, trustLevel, expiresAt, ...} }
 */
function issue(name, opts = {}) {
    const text = String(name || '').trim();
    if (!text || text.length > 64) {
        throw new errors.VantError('guests.issue: a guest needs a name (1-64 chars)', { code: errors.CODES.VAF_INPUT_INVALID, retryable: false });
    }
    const role = Object.prototype.hasOwnProperty.call(ROLE_CAPS, opts.role) && Array.isArray(ROLE_CAPS[opts.role]) ? opts.role : 'human';
    const trust = TRUST_LEVELS.includes(opts.trustLevel) ? opts.trustLevel : 'medium';
    let scopeOwner = null;
    if (opts.scopeOwner !== undefined && opts.scopeOwner !== null) {
        const parsed = require('./scope').parseOwner(opts.scopeOwner);
        if (!parsed || parsed.kind === null) {
            throw new errors.VantError('guests.issue: scopeOwner must be a scope owner ref (org:/dept:/team:/agent:<x>) — fail-closed by kind', { code: errors.CODES.VAF_INPUT_INVALID, retryable: false });
        }
        scopeOwner = opts.scopeOwner;
    }
    // (#600) A per-guest TOOL ALLOWLIST, narrowing what the role classifier
    // already permits. null = no narrowing (the classifier's verdict stands);
    // an array = ONLY these tools, and an empty array = nothing.
    let tools = null;
    if (opts.tools !== undefined && opts.tools !== null) {
        if (!Array.isArray(opts.tools) || opts.tools.length > 64) {
            throw new errors.VantError('guests.issue: tools must be an array of at most 64 tool names', { code: errors.CODES.VAF_INPUT_INVALID, retryable: false });
        }
        for (const t of opts.tools) {
            if (typeof t !== 'string' || !t.trim() || t.length > 128) {
                throw new errors.VantError('guests.issue: every entry in tools must be a non-empty tool name', { code: errors.CODES.VAF_INPUT_INVALID, retryable: false });
            }
        }
        tools = opts.tools.map((t) => t.trim());
    }
    const b = _resolveBrain(opts.brain);
    // '7d'-style specs, plain ms numbers, or null (never expires) — same
    // animations cron duration grammar family.
    let expiresAt = null;
    if (typeof opts.expires === 'number' && opts.expires > 0) {
        expiresAt = opts.expires > 1e9 ? opts.expires : Date.now() + opts.expires;
    } else if (typeof opts.expires === 'string') {
        const m = /^(\d+)([dhm])$/.exec(String(opts.expires).trim());
        if (!m) throw new errors.VantError('guests.issue: --expires takes "7d"/"12h"/"90m" or a ms number', { code: errors.CODES.VAF_INPUT_INVALID, retryable: false });
        expiresAt = Date.now() + Number(m[1]) * ({ d: 864e5, h: 36e5, m: 6e4 }[m[2]]);
    }
    const out = _withLedgerLock(b, (ledger) => {
        if (ledger.guests.filter(g => !g.revokedAt).length >= MAX_GUESTS) {
            // (round 117) a roster CAP, not a rate limit: E_QUOTA is the non-temporal
            // quota family, so the door names no Retry-After (waiting does not help).
            throw new errors.VantError('guests.issue: guest roster capped at ' + MAX_GUESTS + ' — revoke before issuing', { code: 'E_QUOTA', retryable: false });
        }
        // (see _parseGuestToken) hex for BOTH parts: the separator '_' then
        // never collides with token alphabets
        const id = crypto.randomBytes(9).toString('hex');
        const secret = crypto.randomBytes(32).toString('hex');
        const raw = 'vguest_' + id + '_' + secret;
        const guest = {
            id,
            name: text.slice(0, 64),
            role,
            scopeOwner,
            trustLevel: trust,
            tools,
            tokenHash: _tokenHash(raw),
            createdAt: Date.now(),
            expiresAt,
            lastSeenAt: null,
            revokedAt: null,
            brain: b
        };
        ledger.guests.push(guest);
        if (!_writeLedger(b, ledger)) {
            throw new errors.VantError('guests.issue: ledger write refused (fail-closed — NO token is issued when the roster cannot persist)', { code: errors.CODES.STORAGE_WRITE_DENIED, retryable: false });
        }
        return { token: raw, guest: _pub(guest) };
    });
    if (!out.ran) {
        throw new errors.VantError('guests.issue: ledger lock ' + out.reason + ' (fail-closed — NO token is issued)', { code: errors.CODES.STORAGE_WRITE_DENIED, retryable: false });
    }
    const issued = out.value;
    _audit('guest:issued', { id: issued.guest.id, name: issued.guest.name, role: issued.guest.role, trustLevel: issued.guest.trustLevel, scopeOwner: issued.guest.scopeOwner || null, brain: b });
    _emit('guest:issued', { id: issued.guest.id, name: issued.guest.name, role: issued.guest.role, brain: b });
    return issued;
}

/** Public projection: never the token hash, never a raw secret. */
function _pub(g) {
    return { id: g.id, name: g.name, role: g.role, scopeOwner: g.scopeOwner || null, trustLevel: g.trustLevel, tools: Array.isArray(g.tools) ? g.tools.slice() : null, createdAt: g.createdAt, expiresAt: g.expiresAt || null, lastSeenAt: g.lastSeenAt || null, revokedAt: g.revokedAt || null };
}

/**
 * Verify a raw guest token -> { guest, caps, isGuest } or null.
 * Denylist-backed: revoked/expired/deleted all fail closed. Honors
 * lastSeenAt (external-write honest via the mtime-fresh cache).
 *
 * @param {string} rawToken
 * @param {object} [opts] { brain }
 * @returns {object|null} { guest: <public projection>, caps: string[], isGuest: true }
 */
function _verifiedGuest(ledger, parsed) {
    const guest = ledger.guests.find(g => g.id === parsed.id);
    // Timing-safe across the whole hash space (wrong id == wrong hash shape):
    // compare the STORED hash against the presented-token hash; an unknown id
    // burns the same compare against a constant to keep the branch profile flat.
    const presented = _tokenHash('vguest_' + parsed.id + '_' + parsed.secret);
    const storedHash = guest ? guest.tokenHash : null;
    const ref = Buffer.from(storedHash || hash.sha256('vguest_' + parsed.id + '_' + '0' + parsed.secret), 'hex');
    const cand = Buffer.from(presented, 'hex');
    const equal = ref.length === cand.length && crypto.timingSafeEqual(ref, cand);
    if (process.env.DEBUG_GUESTS) {
        console.error('[guests-debug] verify', parsed.id, 'found:', !!guest, 'hashEq:', equal, 'revoked:', guest && !!guest.revokedAt, 'expired:', guest && guest.expiresAt ? Date.now() > guest.expiresAt : false);
    }
    if (!guest || !storedHash || !equal) return null;
    if (guest.revokedAt) return null;
    if (guest.expiresAt && Date.now() > guest.expiresAt) return null;
    return guest;
}

function verify(rawToken, opts = {}) {
    const parsed = _parseGuestToken(rawToken);
    if (!parsed) {
        if (process.env.DEBUG_GUESTS && typeof rawToken === 'string') console.error('[guests-debug] verify parse-FAIL prefix:', rawToken.slice(0, 20), 'len:', rawToken.length);
        return null;
    }
    const b = _resolveBrain(opts.brain);
    // Fast reject from the mtime-fresh cache; only a matching token takes the
    // ledger lock and re-reads from disk so lastSeenAt never clobbers a revoke.
    if (!_verifiedGuest(_useLedger(b), parsed)) return null;
    const out = _withLedgerLock(b, (ledger) => {
        const guest = _verifiedGuest(ledger, parsed);
        if (!guest) return null;
        guest.lastSeenAt = Date.now();
        _writeLedger(b, ledger); // lastSeen persists (best-effort; fails soft)
        return { guest: _pub(guest), caps: _capRole(guest.role, guest.trustLevel), isGuest: true };
    });
    if (out.ran) return out.value;
    // Lock unavailable: verify from a fresh disk read without writing lastSeenAt.
    const guest = _verifiedGuest(_readLedger(b), parsed);
    return guest ? { guest: _pub(guest), caps: _capRole(guest.role, guest.trustLevel), isGuest: true } : null;
}

/** Revoke by id (denylist: dead now, dead forever). */
function revoke(id, opts = {}) {
    const b = _resolveBrain(opts.brain);
    const out = _withLedgerLock(b, (ledger) => {
        const guest = ledger.guests.find(g => g.id === id || g.name === id);
        if (process.env.DEBUG_GUESTS) console.error('[guests-debug] revoke', id, 'brain', b, 'found:', !!guest, 'alreadyRevoked:', !!(guest && guest.revokedAt), 'rows:', ledger.guests.length, 'instance:', Math.round(Math.random() * 1e6));
        if (!guest || guest.revokedAt) return { changed: false };
        guest.revokedAt = Date.now();
        if (!_writeLedger(b, ledger)) return { changed: false };
        return { changed: true, id: guest.id, name: guest.name, role: guest.role };
    });
    if (!out.ran || !out.value.changed) return false;
    _audit('guest:revoked', { id: out.value.id, name: out.value.name, role: out.value.role, brain: b });
    _emit('guest:revoked', { id: out.value.id, name: out.value.name, role: out.value.role, brain: b });
    return true;
}

/**
 * Read model / introspection. NEVER includes hashes or raw secrets.
 */
function list(opts = {}) {
    const b = _resolveBrain(opts.brain);
    const ledger = _useLedger(b);
    return ledger.guests.map(_pub);
}

/** Access the raw pendingPairing row for introspection (module callers). */
function pendingPairing(opts = {}) {
    const b = _resolveBrain(opts.brain);
    return _useLedger(b).pendingPairing;
}

function _pairingHash(code) { return _tokenHash('vhpair::' + code); }

/**
 * Persist a pairing code's HASH for later single-use redemption (called by
 * `vant headless` at boot; cross-process truth in the guest ledger, so a
 * dashboard CLI process can redeem without talking to the pod).
 *
 * @returns {boolean} persisted
 */
function offerPairing(code, opts = {}) {
    if (typeof code !== 'string' || !/^vhpair-[A-Za-z0-9-]{6,49}$/.test(code)) return false;
    const b = _resolveBrain(opts.brain);
    const out = _withLedgerLock(b, (ledger) => {
        ledger.pendingPairing = { hash: _pairingHash(code), createdAt: Date.now(), expiresAt: Date.now() + 24 * 36e5 };
        return _writeLedger(b, ledger);
    });
    return out.ran && out.value === true;
}

/**
 * Redeem the pending pairing code: single-use, creates the default
 * `human` guest ("pairing code is a voucher, not a standing credential").
 *
 * @returns {object} { ok, token?, guest?, reason? }
 */
function pair(code, opts = {}) {
    const b = _resolveBrain(opts.brain);
    const consumed = _withLedgerLock(b, (ledger) => {
        const pending = ledger.pendingPairing;
        if (!pending) return { ok: false, reason: 'no pending pairing code' };
        if (Date.now() > pending.expiresAt) {
            ledger.pendingPairing = null;
            _writeLedger(b, ledger);
            return { ok: false, reason: 'pairing code expired' };
        }
        const expect = Buffer.from(pending.hash, 'hex');
        const got = Buffer.from(_pairingHash(String(code || '')), 'hex');
        if (expect.length !== got.length || !crypto.timingSafeEqual(expect, got)) {
            return { ok: false, reason: 'pairing code mismatch' };
        }
        ledger.pendingPairing = null; // consume FIRST (single-use even on later failure)
        if (!_writeLedger(b, ledger)) return { ok: false, reason: 'ledger write refused (fail-closed)' };
        return { ok: true, consumed: true };
    });
    if (!consumed.ran) return { ok: false, reason: 'ledger lock unavailable (fail-closed)' };
    if (!consumed.value.ok) return consumed.value;
    // The voucher becomes the operator's guest identity (role: human).
    return issue('guest-' + Date.now().toString(36), { role: 'human', brain: b, expires: '30d' });
}

/**
 * Door gate: may THIS guest call THIS tool?
 *
 * @param {string} tool
 * @param {object} verified - guests.verify() result
 * @returns {object} { allowed, reason?, reasonCode? }
 */
function authorize(tool, verified) {
    if (!verified || !verified.isGuest) return { allowed: true };
    // (round 65) A verdict must be TOTAL: a caller that hands back a record
    // without a capabilities array used to crash the door with
    // "Cannot read properties of undefined (reading 'includes')" - a gate that
    // throws is a gate that cannot say no. A missing/foreign caps value is
    // treated as NO capabilities (fail closed).
    const caps = Array.isArray(verified.caps) ? verified.caps : [];
    const cls = classifyTool(tool);
    // (#600) THE GUEST'S OWN POLICY COMES FIRST. A guest record may carry a
    // tool allowlist, which NARROWS what its role already permits - the
    // classifier answers "may a guest of this role call this class of tool",
    // the policy answers "may THIS guest call THIS tool". An allowlist can
    // never widen (it is checked before the role grant, and the role grant
    // still has to pass).
    const allowedTools = verified.guest ? verified.guest.tools : null;
    // (round 65) A malformed allowlist is NOT "no allowlist". A corrupt or
    // foreign `tools` value (a string, an object) used to be ignored, which
    // WIDENED the guest back to its whole role; it now refuses typed.
    if (allowedTools !== null && allowedTools !== undefined && !Array.isArray(allowedTools)) {
        return {
            allowed: false,
            reason: 'this guest\'s tool policy is malformed, so no tool is permitted',
            reasonCode: 'E_GUEST_POLICY'
        };
    }
    if (Array.isArray(allowedTools) && !allowedTools.includes(tool)) {
        return {
            allowed: false,
            reason: 'this guest\'s policy does not include "' + String(tool).slice(0, 80) + '"',
            reasonCode: 'E_GUEST_POLICY'
        };
    }
    if (cls === 'admin') {
        return {
            allowed: false,
            reason: GUEST_ADMIN_REASONS[tool]
                || (STORAGE_TMP_TOOL_RE.test(tool) ? STORAGE_TMP_REFUSAL : 'guest management is admin-only — a guest can never manage guests'),
            reasonCode: 'E_GUEST_ADMIN'
        };
    }
    if (cls !== 'read' && EXEC_TOOL_RE.test(String(tool))) {
        return caps.includes('canExec')
            ? { allowed: true }
            : { allowed: false, reason: 'exec-class verbs require the canExec capability', reasonCode: 'E_GUEST_CAP' };
    }
    const needs = cls === 'read' ? 0 : 1; // read verbs need NO capability; write verbs CAN WRITE
    if (needs === 0) return { allowed: true };
    // Spawn-class write verbs check canSpawn specifically (the trust floor
    // medium/low strips it: spawning is a working-peer act, not a UI act).
    if (/(^|_|\.)(spawn|delegate|kill|terminate|work_assign)(_|$)/.test(String(tool))) {
        return caps.includes('canSpawn')
            ? { allowed: true }
            : { allowed: false, reason: 'spawn-class verbs require the canSpawn capability', reasonCode: 'E_GUEST_CAP' };
    }
    if (caps.includes('canWrite')) return { allowed: true };
    return { allowed: false, reason: 'role "' + (verified.guest ? verified.guest.role : '?') + '" cannot call write-class tools', reasonCode: 'E_GUEST_CAP' };
}

// ---------- (T1275) A GUEST'S WRITE LANDS IN THE GUEST'S CONTAINER ----------
//
// Measured on the 0.8.6 artifact: a `human` guest calling `brain_write` answered
// `{"saved":true,"path":"models/private/vant/guest-note.md"}` - the operator's
// own brain root. The role gate above answers "may a guest of this role write
// at all"; it never answered "WHERE", so every brain/storage write verb was a
// door into the operator's memory.
//
// The container is the guest's own workspace inside the active brain:
// `guests/<guestId>/`. Anything outside it is refused `E_GUEST_SCOPE`, and the
// refusal names the allowed prefix (a refusal must say what WOULD work).
// A guest's container has TWO spellings, because the two stores name files
// differently: the brain accepts ONE path segment (`brain_write` refuses a
// `/`), while a storage key is path-shaped. Both are anchored on the guest id,
// so neither can address another guest's file:
//   brain    guest-<id>-<name>       (flat, one segment)
//   storage  guests/<id>/<name>      (path-shaped)
const GUEST_WRITE_ROOT = 'guest-';
const GUEST_PATH_KEYS = Object.freeze(['name', 'path', 'file', 'filePath', 'filepath', 'relPath', 'key', 'target']);
// A verb whose SUBJECT is brain content or brain storage. Reads are untouched
// (a guest already reads the active brain through the T1055 view); this is the
// write half, and an unknown verb is treated as in-scope so the gate can only
// ever tighten what the role already permits.
const BRAIN_WRITE_TOOL_RE = /(^|_)(brain|storage|memory)(_|$)/i;

function _guestWriteTarget(args) {
    if (!args || typeof args !== 'object') return null;
    for (const k of GUEST_PATH_KEYS) {
        const v = args[k];
        if (typeof v === 'string' && v.trim()) return v.trim();
    }
    return null;
}

/** Is a brain-relative path inside the guest's own container? A path with a
 *  separator or `..` never is, however it is spelled. */
function _guestPrefixes(guestId) {
    return ['guest-' + guestId + '-', 'guests/' + guestId + '/'];
}

function _inGuestRoot(p, guestId) {
    const raw = String(p || '').replace(/\\/g, '/').replace(/^\.\//, '');
    if (!raw || raw.startsWith('/') || raw.split('/').includes('..')) return false;
    return _guestPrefixes(guestId).some((prefix) => raw.startsWith(prefix) && raw.length > prefix.length);
}

/**
 * Hold a guest's write to its own scope.
 *
 * @param {string} tool
 * @param {object} args - the tool arguments
 * @param {object} guestRecord - the verified guest (`{id, role, scopeOwner}`)
 * @returns {{allowed: boolean, code?: string, reason?: string,
 *            container?: string, allowedPrefix?: string}}
 */
function guestScopeVerdict(tool, args, guestRecord) {
    const g = (guestRecord && typeof guestRecord === 'object') ? guestRecord : null;
    if (!g || !g.id) return { allowed: false, code: 'E_GUEST_SCOPE', reason: 'no guest identity on the request' };
    if (classifyTool(tool) === 'read') return { allowed: true };
    if (!BRAIN_WRITE_TOOL_RE.test(String(tool))) return { allowed: true };
    const target = _guestWriteTarget(args);
    const allowedPrefix = _guestPrefixes(String(g.id)).join(' (or) ');
    // A write-class verb that names NO path is not a FILE write (`brain_stack`
    // is write-class because it can mutate the stack, yet a bare call only
    // lists it); its own role, tier and per-guest gates hold it. The finding
    // this policy closes is a file landing in the operator's brain.
    if (target === null) return { allowed: true };
    if (_inGuestRoot(target, String(g.id))) return { allowed: true };
    return {
        allowed: false,
        code: 'E_GUEST_SCOPE',
        reason: 'a guest may only write inside its own container (' + allowedPrefix + '), not "' + String(target).slice(0, 80) + '"',
        container: allowedPrefix,
        allowedPrefix
    };
}

/** Re-run the door gate for a tool when the caller only has the stored guest
 *  record from the request ALS (the `vant_call` handler seam). Fail-closed: a
 *  malformed record has no caps, so only admin/read checks are trusted. */
function authorizeStoredGuest(tool, guestRecord) {
    const g = (guestRecord && typeof guestRecord === 'object') ? guestRecord : {};
    return authorize(tool, { isGuest: true, guest: g, caps: _capRole(g.role, g.trustLevel) });
}

// ---------- per-tenant LIST filtering (pass 213, H5 of #185) ----------
// H1 shipped the door capacity honestly (roster cap + owner-only admin) and
// DECLARED the boundary: org-wide list surfaces filtered an unscoped guest
// view nothing. This closes that runway with a fail-closed matcher using
// ONLY existing machinery (scope.parseOwner + scope.resolveMembers + the
// teams rows).

/**
 * Per-tenant visibility for a RECORD that carries an OWNER ref
 * (org:/dept:/team:/agent:<id>). Rules, fail-closed throughout:
 * - record WITHOUT owner ref = unscoped = PUBLIC (the lib/scope normalize()
 *   legacy read rule) => visible to every guest.
 * - guest WITHOUT an issued scopeOwner = the unscoped default tenant => sees
 *   ONLY unscoped records (a scoped row of another tenant never shows).
 * - both scoped => visible iff EQUAL, or the viewer's agent id resolves as a
 *   MEMBER of the record's owner set (member truth, via scope.resolveMembers),
 *   or the record's owner is an ANCESTOR CONTAINER of the viewer scope
 *   (viewer org sees its depts/teams; viewer dept sees its teams) — chain
 *   resolved through the teams rows, unavailable module => rule skipped.
 */
// (pass 287 QC) The teams accessor behind the ancestry branch was never
// DEFINED — every hit past the equality rows threw ReferenceError inside
// the try, the catch swallowed it, and the matcher answered fail-closed-BY-
// ACCIDENT: org/dept ancestry NEVER resolved (behavior that looked like a
// deliberate denial was really a crash held down).
function _teams() {
    try { return require('./teams'); } catch (e) { return null; }
}

function tenantVisible(recordOwnerRef, guestOwnerRef) {
    const scope = require('./scope');
    const r = scope.parseOwner(recordOwnerRef);
    const g = scope.parseOwner(guestOwnerRef);
    if (!r || r.kind === null) return true;              // unscoped record = public
    if (!g || g.kind === null) return false;             // scoped row vs default tenant
    if (r.kind === g.kind && r.id === g.id) return true; // same tenant row
    if (g.kind === 'agent') {
        const members = scope.resolveMembers(recordOwnerRef);
        if (members && members.has(g.id)) return true;   // member of that container
    }
    try {
        const t = _teams();
        if (t) {
            // (T1275) CONTAINMENT RESOLVES UP AS WELL AS DOWN. Before this, a
            // guest scoped `team:platform` was refused the channel owned by
            // `org:acme` - the org it belongs to - with `E_TENANT_CHANNEL`,
            // while an `org:acme` guest saw every team inside it. A member is
            // inside its dept and its org, so the parent's container is the
            // member's own space, not another tenant's.
            const findTeam = (id) => (t.listTeams ? t.listTeams() : []).find(tm => tm && tm.id === id);
            const findDept = (id) => (t.listDepts ? t.listDepts() : []).find(d => d && d.id === id);
            if (g.kind === 'team' && (r.kind === 'dept' || r.kind === 'org')) {
                const mine = findTeam(g.id);
                if (mine) {
                    if (r.kind === 'dept' && mine.dept === r.id) return true;
                    if (r.kind === 'org') {
                        if (mine.org === r.id) return true;
                        if (mine.dept) {
                            const parent = findDept(mine.dept);
                            if (parent && parent.org === r.id) return true;
                        }
                    }
                }
            }
            if (g.kind === 'dept' && r.kind === 'org') {
                const mine = findDept(g.id);
                if (mine && mine.org === r.id) return true;
            }
            const teamRow = () => (t.listTeams ? t.listTeams() : []).find(tm => tm && tm.id === r.id);
            const deptRow = () => (t.listDepts ? t.listDepts() : []).find(d => d && d.id === r.id);
            if (g.kind === 'dept' && r.kind === 'team') {
                const team = teamRow();
                if (team && team.dept === g.id) return true;
            }
            if (g.kind === 'org' && r.kind === 'dept') {
                const dept = deptRow();
                if (dept && dept.org === g.id) return true;
            }
            if (g.kind === 'org' && r.kind === 'team') {
                const team = teamRow();
                if (team) {
                    if (team.org === g.id) return true;
                    if (team.dept) {
                        const dept = (t.listDepts ? t.listDepts() : []).find(d => d && d.id === team.dept);
                        if (dept && dept.org === g.id) return true;
                    }
                }
            }
        }
    } catch (e) { /* roster module unavailable -> ancestry rules skipped (fail-closed) */ }
    return false;
}

/**
 * Roster routing: may guest ownerRef G see agent AGENT_ID on an org-wide
 * roster? The crew roster carries no owner refs of its own — the TENANT
 * rule is membership: agents assigned inside the guest's resolved container
 * are the guest's crew; everything else is another tenant's roster and is
 * WITHHELD. Fail-closed at every miss: unscoped guest -> no roster; unknown
 * container -> no roster; roster module unavailable -> no roster.
 */
function tenantAgentVisible(agentId, guestOwnerRef) {
    if (!agentId || typeof agentId !== 'string') return false;
    const scope = require('./scope');
    const g = scope.parseOwner(guestOwnerRef);
    if (!g || g.kind === null) return false;             // unscoped guest: empty roster
    if (g.kind === 'agent') return g.id === agentId;     // an agent-scoped guest sees itself
    const members = scope.resolveMembers(guestOwnerRef);
    return members ? members.has(agentId) : false;       // container miss = deny
}

// ---------- per-guest READ-VERB enumeration throttle (pass 215) ----------
// The last #185 runway item. The guest-management verbs were already
// blockable (admin-only for every guest role); the SURVEY vector is the
// read-class surface itself — a guest machine-walking agent_list/era_list/
// market lists learns shape and size of what is NOT theirs. This throttle
// admits a normal dashboard cadence and machine-walks nothing. Identity-
// keyed (NOT IP: two guests behind one NAT keep independent budgets, and
// one burned budget never affects a neighbor). Fixed window, FIFO-evicted
// map, refusals charged only by the clock (the EW4 lesson).
// The window is read PER CALL (not module-load) so runtime/test tuning
// applies even after first require; default 60s.
const BUDGET_WINDOW_DEFAULT = 60_000;
function _budgetWindowMs() {
    const envWin = parseInt(process.env.VANT_GUESTS_READ_WINDOW_MS || '0', 10);
    return Number.isFinite(envWin) && envWin > 0 ? envWin : BUDGET_WINDOW_DEFAULT;
}
const READ_BUDGET_DEFAULT = 120;     // a dashboard cadence, not a crawler
const READ_BUDGET_MAX_CLIENTS = 10_000;
const _readBudgets = new Map();      // guestId -> { windowStart, count }

/**
 * May THIS guest fire another read-class verb at the door?
 * Budget source: env VANT_GUESTS_READ_BUDGET (>=1; 0 disables), else 120
 * per 60s window. In-memory by design: the throttle bounds a live crawl,
 * not a crash-recovery ledger.
 */
function checkReadBudget(guestId) {
    if (!guestId || typeof guestId !== 'string') return { allowed: false, retryAfterMs: _budgetWindowMs() };
    const envBudget = parseInt(process.env.VANT_GUESTS_READ_BUDGET, 10);
    const budget = Number.isFinite(envBudget) && envBudget >= 0
        ? envBudget : READ_BUDGET_DEFAULT;
    if (budget === 0) return { allowed: true, budget: 0 }; // disabled
    const now = Date.now();
    const windowMs = _budgetWindowMs();
    let b = _readBudgets.get(guestId);
    if (!b || now - b.windowStart >= windowMs) {
        b = { windowStart: now, count: 0 };
        _readBudgets.set(guestId, b);
        if (_readBudgets.size > READ_BUDGET_MAX_CLIENTS) {
            let oldestKey = null, oldestStart = Infinity;
            for (const [k, v] of _readBudgets) {
                if (v.windowStart < oldestStart) { oldestStart = v.windowStart; oldestKey = k; }
            }
            if (oldestKey && oldestKey !== guestId) _readBudgets.delete(oldestKey);
        }
    }
    b.count += 1;
    if (b.count > budget) {
        _emit('guest:throttled', { guestId, tool: 'read-class', count: b.count, budget, timestamp: now });
        return {
            allowed: false,
            retryAfterMs: Math.max(1, windowMs - (now - b.windowStart)),
            budget
        };
    }
    return { allowed: true, budget, remaining: budget - b.count };
}

// ---------- per-guest policy: write budget + response cap (#600) ----------

// Defaults are generous on purpose: a working peer must not notice them, an
// exfiltration crawl must. Both are env-tunable and 0 disables (an operator
// who has measured their own traffic can raise them without a code change).
const POLICY_DEFAULTS = { ratePerMin: 60, maxResponseBytes: 262144 };

function _intOr(envName, dflt) {
    const v = parseInt(process.env[envName], 10);
    return Number.isFinite(v) && v >= 0 ? v : dflt;
}

/**
 * This guest's policy, as DATA (so it can be printed, tested, and enforced in
 * one place).
 *
 *   tools            null = the classifier's verdict stands; an array = ONLY
 *                    those tools (empty = nothing).
 *   ratePerMin       write-class calls per 60s window (0 = unlimited).
 *   maxResponseBytes the largest body this guest may receive (0 = unlimited).
 */
function policy(guestOrVerified) {
    const g = (guestOrVerified && guestOrVerified.guest) ? guestOrVerified.guest : (guestOrVerified || {});
    return {
        role: g.role || null,
        tools: Array.isArray(g.tools) ? g.tools.slice() : null,
        ratePerMin: _intOr('VANT_GUESTS_WRITE_BUDGET', POLICY_DEFAULTS.ratePerMin),
        maxResponseBytes: _intOr('VANT_GUESTS_MAX_RESPONSE_BYTES', POLICY_DEFAULTS.maxResponseBytes)
    };
}

const WRITE_BUDGET_MAX_CLIENTS = 10_000;
const _writeBudgets = new Map();      // guestId -> { windowStart, count }

/**
 * May THIS guest fire another WRITE-class verb?
 *
 * The read budget (#185 pass 215) bounds enumeration; a write-class verb is
 * the other half of the same exposure - a guest token is the most exposed
 * credential in the system, and without a write budget one valid token is a
 * cheap way to fill a ledger. Same shape as the read budget: per GUEST
 * identity (two guests behind one NAT stay independent), fixed window, and
 * refusals are charged only by the clock.
 */
function checkWriteBudget(guestId) {
    if (!guestId || typeof guestId !== 'string') return { allowed: false, retryAfterMs: _budgetWindowMs() };
    const budget = _intOr('VANT_GUESTS_WRITE_BUDGET', POLICY_DEFAULTS.ratePerMin);
    if (budget === 0) return { allowed: true, budget: 0 }; // disabled
    const now = Date.now();
    const windowMs = _budgetWindowMs();
    let b = _writeBudgets.get(guestId);
    if (!b || now - b.windowStart >= windowMs) {
        b = { windowStart: now, count: 0 };
        _writeBudgets.set(guestId, b);
        if (_writeBudgets.size > WRITE_BUDGET_MAX_CLIENTS) {
            let oldestKey = null, oldestStart = Infinity;
            for (const [k, v] of _writeBudgets) {
                if (v.windowStart < oldestStart) { oldestStart = v.windowStart; oldestKey = k; }
            }
            if (oldestKey && oldestKey !== guestId) _writeBudgets.delete(oldestKey);
        }
    }
    b.count += 1;
    if (b.count > budget) {
        _emit('guest:throttled', { guestId, tool: 'write-class', count: b.count, budget, timestamp: now });
        return { allowed: false, retryAfterMs: Math.max(1, windowMs - (now - b.windowStart)), budget };
    }
    return { allowed: true, budget, remaining: budget - b.count };
}

/**
 * Cap what a guest may RECEIVE in one response.
 *
 * A read-shaped door is only an exfiltration channel if the answer can leave
 * whole: one tool call that returns the entire brain is a full copy, however
 * carefully the call itself was authorised. Over the cap, the body is
 * replaced - never streamed and then trimmed - with a typed marker carrying
 * the size and a bounded preview, so the caller can narrow its request and
 * learn nothing it could not already ask for.
 */
function capResponse(value, guestOrVerified) {
    const pol = policy(guestOrVerified);
    if (!pol.maxResponseBytes) return { value, truncated: false };
    let body;
    try { body = JSON.stringify(value); } catch (e) { body = undefined; }
    // (round 65) An answer that cannot be MEASURED cannot be shown to be under
    // the cap. The old fallback passed the whole value through with
    // truncated:false, so a circular structure (or a throwing toJSON) skipped
    // the only exfiltration bound the door has; it then failed later in the
    // door's own serialization. Fail closed with a typed marker instead.
    if (typeof body !== 'string') {
        return {
            truncated: true,
            value: {
                truncated: true,
                code: 'E_GUEST_RESPONSE_UNMEASURABLE',
                error: 'the answer could not be measured, so it cannot be capped',
                maxBytes: pol.maxResponseBytes
            }
        };
    }
    // (round 66) The cap is in BYTES (VANT_GUESTS_MAX_RESPONSE_BYTES, default
    // 256 KiB), but it was compared against `body.length` - UTF-16 code units.
    // A CJK answer of 100k characters measured 100000 and left the door whole
    // at 300008 UTF-8 bytes; an emoji answer measured 140000 for 280008 bytes.
    // Measure the wire bytes.
    const bytes = Buffer.byteLength(body, 'utf8');
    if (bytes <= pol.maxResponseBytes) return { value, truncated: false };
    return {
        truncated: true,
        value: {
            truncated: true,
            code: 'E_GUEST_RESPONSE_CAPPED',
            bytes,
            maxBytes: pol.maxResponseBytes,
            preview: body.slice(0, Math.min(1024, pol.maxResponseBytes))
        }
    };
}

module.exports = {
    ROLES, ROLE_CAPS, TRUST_LEVELS, GUEST_ADMIN_TOOLS,
    TRAVELER_MOVE_REFUSAL, AGENT_GET_REFUSAL, NATURE_FLICK_REFUSAL, LEISURE_AUTO_REFUSAL, SKILL_GATE_REFUSAL, STORAGE_TMP_REFUSAL,
    CONFIG_AUTHORITY_REFUSAL, BRAIN_CONTROL_REFUSAL, AUDIT_WRITE_REFUSAL,
    CRON_AUTHORITY_REFUSAL, SHELL_AUTHORITY_REFUSAL,
    GUEST_ADMIN_REASONS, classifyTool,
    // (#600) per-guest policy: allowlist (in authorize), write budget, cap
    policy, checkWriteBudget, capResponse,
    issue, verify, revoke, list, pendingPairing, offerPairing, pair, authorize, authorizeStoredGuest,
    // T1280-VANT-HDNQN: the hatch a corrupt-roster refusal names (evidence kept, roster restarted)
    repairLedger,
    // pass 213 (H5): per-tenant list filtering (org-wide roster + owner-ref records)
    tenantVisible, tenantAgentVisible,
    guestScopeVerdict, GUEST_WRITE_ROOT,
    // pass 215: per-guest read-verb enumeration throttle
    checkReadBudget,
    // tests/ops seam: honest cache reset (the mtime-fresh cache honors
    // external writers on EVERY call, so resets are only needed by tests)
    _resetForTest: () => { (_ledgerCache = null), (_ledgerMtime = 0); },
    _resetReadBudgets: () => { _readBudgets.clear(); },   // pass 215 test seam (window state is in-memory)
    _resetWriteBudgets: () => { _writeBudgets.clear(); }, // #600 test seam
    // (test seam, mirror of leisure._ledgerPath) where THIS brain's guest ledger lives
    _ledgerPath: (brain) => _ledgerPath(brain),
    _ledgerFile: _ledgerPath
};
