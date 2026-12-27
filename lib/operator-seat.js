/**
 * Short-lived, tool-scoped operator seat tokens for the dashboard admin seat.
 *
 * A seat token is NOT a guest identity and never gets a guest role. It is a
 * separate non-guest credential (`vopcap_<id>_<secret>`) stored hashed at rest
 * in a brain-scoped ledger. The pod door accepts it as a host credential but
 * enforces a fixed allowlist of admin-dashboard tools, so a leaked conference
 * laptop token cannot call host shell, config writes, storage, arbitrary host
 * tools, or the sudo/habitat authority verbs. A seat can read sudo and habitat
 * status, but it cannot grant a sudo scope, mint a `vant_` habitat bearer
 * (which would bypass this allowlist), or change workspace roles and policies.
 *
 * Token:   vopcap_<18-hex id>_<64-hex secret>
 * At rest: sha256 hash only; raw secret is shown once at issue time
 * TTL:     default 1h, max 24h (d/h/m grammar, same as guests)
 * Ledger:  models/private/<brain>/operator-seats.json (through state-store)
 */

'use strict';

const path = require('path');
const crypto = require('crypto');
const errors = require('./error');
const hash = require('./hash');

const PREFIX = 'vopcap_';
const DEFAULT_TTL_MS = 60 * 60 * 1000;
const MAX_TTL_MS = 24 * 60 * 60 * 1000;
const MAX_SEATS = 100;

// Dashboard admin tools PLUS the browser-lane tools every dashboard module
// uses (chat, forum, brain notes/search, carriers, market, budgets, and the
// read-only sudo/habitat status views). Authority verbs are deliberately NOT
// on this list: a seat token cannot mint a `vant_` habitat bearer, change
// workspace roles or policies, or create/grant/revoke/escalate sudo scopes.
// The operator seat still refuses host/config writes and every unlisted tool;
// `vant_config_get` is the one config read, limited below to the dashboard's
// fixed safe non-secret key allowlist.
const OPERATOR_TOOLS = Object.freeze([
    'guest_issue',
    'guest_list',
    'guest_revoke',
    'pairing_voucher_generate',
    'pairing_voucher_redeem',
    'security_pipeline_report',
    'context_heartbeat',
    'vant_config_get',
    'brain_current',
    'brain_write',
    'brain_corpus',
    'brain_read',
    'brain_list',
    'brain_load',
    'brain_save',
    'brain_remove',
    // Round 164-165 C3 Brains, memory, and search guided controls.
    // Round 177 removed the duplicate tmp-space brain tools; shared handoff
    // files use the unified vant_tmp_* tools (four reads plus reviewed
    // put/delete/clear handoff writes on /files; cache stays explorer-only).
    'vant_brain_backup', 'vant_brain_backups', 'vant_brain_restore',
    'vant_brain_handlers', 'vant_brain_clear_handlers',
    'brain_stack', 'brain_state', 'brain_migration_status',
    'brain_geo_brains', 'brain_geo_list', 'brain_geo_load', 'brain_geo_store',
    'brain_evolution_start', 'brain_evolution_status', 'brain_evolution_history',
    'brain_evolution_insight', 'brain_evolution_end',
    'brain_discover', 'brain_link', 'brain_push', 'brain_share',
    'brain_synapses', 'brain_connections', 'brain_attend', 'brain_switch',
    'vant_memory_learn', 'vant_memory_recall', 'vant_memory_query',
    'vant_memory_address', 'vant_memory_state', 'vant_memory_stats', 'vant_memory_clear',
    'vant_search', 'vant_search_hybrid', 'vant_search_hyde', 'vant_search_multiquery',
    'vant_embed', 'vant_embed_similarity', 'vant_rerank',
    'vant_search_semantic',
    'vant_geometry_recall',
    'vant_geometry_knows',
    'vant_memory_locate',
    'relay_ride',
    'work_assign',
    'agent_list',
    // Round 173 C5 workbench branch/sync reads.
    'vant_list_branches', 'vant_branch_is_dirty', 'vant_branch_changed_brains', 'vant_sync_status',
    // Round 174 guided /connections and /context read-only pages.
    'vant_remote_listProviders', 'vant_connector_list',
    'context_inspect', 'context_layers', 'vant_get_islands',
    // Round 175 operator-only /files page (storage reads, tmp list/get, and
    // reviewed tmp handoff writes put/delete/clear).
    'vant_storage_list', 'vant_storage_read', 'vant_tmp_list', 'vant_tmp_get',
    'vant_tmp_put', 'vant_tmp_delete', 'vant_tmp_clear',
    'agent_spawn',
    'agent_kill',
    'agent_proto_list',
    'agent_proto_load',
    'msg_send',
    'msg_list',
    'forum_status',
    'forum_list',
    'forum_publish',
    'forum_vote',
    'forum_castVote',
    'forum_decisions',
    'forum_message',
    'forum_enter',
    'forum_thread_links',
    'carrier_lane_list',
    'carrier_encode',
    'traveler_list',
    'traveler_status',
    'traveler_audit',
    'traveler_stamp',
    'traveler_hop',
    'traveler_carry',
    'market_list',
    'market_bid',
    'market_search',
    'market_trade',
    'market_stats',
    'market_get',
    'market_getTrade',
    'market_getBids',
    'market_cancelTrade',
    'market_skill_list',
    'market_skill_buy',
    'market_skill_deliver',
    'market_skill_settle',
    'market_skill_status',
    'market_skill_sweep',
    'market_skill_gate',
    'escrow_create',
    'escrow_canSpend',
    'escrow_hold',
    'escrow_release',
    'escrow_status',
    'escrow_setWorkspaceBudget',
    'escrow_getWorkspacePool',
    'escrow_listWorkspacePools',
    'escrow_setWorkspaceMemberLimit',
    'escrow_workspaceCanSpend',
    'escrow_workspaceRecordSpend',
    'teams_listOrgs',
    'teams_listDepts',
    'teams_listTeams',
    'teams_listRoles',
    'teams_listAssignments',
    'teams_createOrg',
    'teams_createDept',
    'teams_createTeam',
    'teams_createRole',
    'teams_assign',
    'teams_hasPermission',
    'consensus_list',
    'consensus_get',
    'consensus_tally',
    'consensus_create',
    'consensus_vote',
    'nodes_list',
    'agora_nodes',
    'agora_sync_status',
    'agora_pull',
    'agora_push',
    'agora_vote',
    'vant_audit_list',
    'vant_audit_log',
    'governance_stats',
    'governance_history',
    'era_current',
    'era_list',
    'era_trace',
    'era_start',
    'era_close',
    'vant_succession_info',
    // Read-only dashboard expansion: trust/lineage, schedules, streams,
    // decision sources, security posture, habitats, and origins.
    'trust_leaderboard',
    'trust_getScore',
    'trust_can',
    'lineage_stats',
    'lineage_trace',
    'cron_list',
    'cron_schedule',
    'cron_cancel',
    'cron_run',
    'stream_stats',
    'stream_list',
    'stream_info',
    'stream_peek',
    'stream_create',
    'stream_enqueue',
    'stream_poll',
    'stream_lease',
    'stream_complete',
    'stream_fail',
    'stream_release',
    'stream_delete',
    'stream_watch',
    'vant_citations_list',
    'vant_citations_format',
    'vant_resolution_list',
    'vant_sandbox_status',
    'vant_framework_status',
    'vant_sudo_getLayerStatus',
    'vant_sudo_getScopes',
    'vant_sudo_listTasks',
    'vant_sudo_getTask',
    'vant_sudo_can',
    'vant_habitat_status',
    'vant_habitat_listWorkspaces',
    'vant_habitat_getBoundaries',
    'vant_habitat_can',
    'vant_boot_status',
    'vant_universe_status',
    'world_status',
    // (Round 153) VAF/QoS/rules posture, compute runtime reads, and the
    // objects container reads + operator writes.
    'vant_vaf_status',
    'qos_status',
    'rules_list',
    'rules_evaluate',
    'compute_status',
    'compute_list',
    'object_list',
    'object_get',
    'object_define',
    'object_attach',
    'object_detach',
    'object_delete',
    // (Round 154) Resolution + settlements reads, the RLS agent-context read,
    // and the traveler write-half verbs (explicit UI actions).
    'resolution_status',
    'settlements_list',
    'vant_habitat_agentContext',
    // (Round 160) Habitat read-only views and token checks. Authority verbs
    // (createWorkspace/setWorkspace/addRole/setPolicy/mintToken/revokeToken)
    // are deliberately absent: a seat token must never mint a `vant_` habitat
    // bearer that bypasses this allowlist, or change workspace roles/policies.
    'vant_habitat_getUserRoles',
    'vant_habitat_verifyToken',
    'vant_habitat_check',
    // (Round 160) Security, trust, lineage, and governance controls.
    // Sudo is read-only here: createTask/grant/revoke/escalate are absent so a
    // seat token cannot widen sudo scopes or the sandbox capability gate.
    'vant_sudo_suggest',
    'trust_record',
    'trust_setRequired',
    'lineage_record',
    'governance_decide',
    'governance_isAllowed',
    // (Round 161) Resolution/Sources writes and the organization detail read.
    'vant_citations_add',
    'vant_resolution_track',
    'teams_getOrg',
    // (Round 162) Agent detail and the nature console reads/writes.
    'agent_get',
    'nature_status',
    'nature_flick',
    'leisure_status',
    'leisure_autoPursue',
    'tempo_status',
    'tempo_receipts',
    'consciousness_status'
]);
const _ALLOWED = new Set(OPERATOR_TOOLS);

// Read-only non-secret keys the dashboard Config page shows. The operator seat
// may call `vant_config_get` ONLY for these exact keys; every other key
// (relay secrets, provider tokens, host paths, section reads) is refused with
// E_OPERATOR_TOOL_DENIED, including through `vant_call` pivots.
const OPERATOR_CONFIG_READ_KEYS = Object.freeze([
    'server.port',
    'mcp.port',
    'mcp.requireKey',
    'log.level',
    'storage.type',
    'agents.maxAgents',
    'market.skillsEnabled',
    'msg.encrypted',
    'escrow.dailyCap',
    'escrow.defaultBudget'
]);

function _brainName() {
    // Same path-active resolver as lib/guests.js: VANT_BRAIN/env-scoped
    // processes pin their own ledger instead of the stack-head brain.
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
// mybrain) onto ONE ledger directory, so two valid brains shared seats.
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
        throw new errors.VantError('operator-seat: invalid brain name ' + JSON.stringify(String(brain).slice(0, 80)), { code: errors.CODES.VAF_INPUT_INVALID, retryable: false });
    }
    return clean;
}

const STATE_FILE = 'operator-seats.json';

function _ledgerPath(brain) {
    return path.join('models', 'private', _resolveBrain(brain), STATE_FILE);
}

function _freshLedger(brain) {
    return { brain: brain || _brainName(), seats: [] };
}

function _lockPath(brain) {
    return require('./lock').pathFor('operator-seat', null, { brain });
}

/** Take the seat-ledger lock, reload fresh, and run fn. Fail-closed on lock refusal. */
function _withSeatLock(brain, fn) {
    const out = require('./lock').withLockSync(_lockPath(brain), () => ({
        ran: true,
        value: fn(_readLedger(brain))
    }), { waitMs: 5000, staleMs: 10000 });
    if (out && out.aborted) return { ran: false, reason: out.reason || 'unavailable' };
    return out;
}

function _corruptLedger(ledgerPath, store, file, raw, why) {
    let evidence = null;
    try {
        const stamp = new Date().toISOString().replace(/[:.]/g, '-');
        const digest = hash.sha256(raw).slice(0, 12);
        const evidenceFile = file + '.corrupt-' + stamp + '-' + digest;
        const wrote = store.write(evidenceFile, raw);
        if (wrote !== false) evidence = path.join(path.dirname(ledgerPath), evidenceFile);
    } catch (e) {
        evidence = null;
    }
    throw new errors.VantError(
        'operator-seat ledger at ' + ledgerPath + ' is corrupt (' + why + ')'
        + (evidence ? '; original bytes kept at ' + evidence : '; evidence copy failed')
        + ' — refusing to replace it with an empty roster',
        { code: 'E_OPERATOR_SEATS_LEDGER_CORRUPT', retryable: false }
    );
}

function _readLedger(brain) {
    const b = _resolveBrain(brain);
    const { store, file } = require('./state-store').getStore(STATE_FILE, b);
    const ledgerPath = _ledgerPath(b);
    let present;
    try {
        present = store.has(file);
    } catch (e) {
        throw new errors.VantError(
            'operator-seat ledger at ' + ledgerPath + ' could not be checked (' + ((e && e.message) || 'I/O error') + ')',
            { code: 'E_OPERATOR_SEATS_LEDGER_UNREADABLE', retryable: false }
        );
    }
    if (!present) return _freshLedger(b);
    let raw;
    try {
        raw = store.read(file);
    } catch (e) {
        throw new errors.VantError(
            'operator-seat ledger at ' + ledgerPath + ' could not be read (' + ((e && e.message) || 'I/O error') + ')',
            { code: 'E_OPERATOR_SEATS_LEDGER_UNREADABLE', retryable: false }
        );
    }
    if (raw === null || raw === undefined) {
        throw new errors.VantError(
            'operator-seat ledger at ' + ledgerPath + ' is present but unreadable — refusing to replace it with an empty roster',
            { code: 'E_OPERATOR_SEATS_LEDGER_UNREADABLE', retryable: false }
        );
    }
    let data;
    try {
        data = JSON.parse(raw);
    } catch (_e) {
        return _corruptLedger(ledgerPath, store, file, raw, 'invalid JSON');
    }
    if (!data || typeof data !== 'object' || Array.isArray(data) || !Array.isArray(data.seats)) {
        return _corruptLedger(ledgerPath, store, file, raw, 'missing seats array');
    }
    // Refuse malformed rows typed instead of crashing verify/list/issue (a
    // null row threw a raw TypeError), silently counting phantom seats, or
    // losing expiry enforcement (a non-numeric expiresAt never expires).
    // Original bytes are kept, like the invalid-JSON path above.
    const badRow = data.seats.some((s) => !s || typeof s !== 'object' || Array.isArray(s)
        || typeof s.id !== 'string' || !s.id
        || typeof s.name !== 'string' || !s.name
        || typeof s.tokenHash !== 'string' || !s.tokenHash
        || !Number.isFinite(s.createdAt)
        || !Number.isFinite(s.expiresAt)
        || (s.revokedAt !== undefined && s.revokedAt !== null
            && !(typeof s.revokedAt === 'number' && Number.isFinite(s.revokedAt))));
    if (badRow) return _corruptLedger(ledgerPath, store, file, raw, 'malformed seat row');
    return { brain: data.brain || b, seats: data.seats };
}

function _writeLedger(brain, data) {
    try {
        const b = _resolveBrain(brain);
        const { store, file } = require('./state-store').getStore(STATE_FILE, b);
        store.write(file, JSON.stringify(data, null, 2));
        return true;
    } catch (e) {
        try { require('./audit').info('[operator-seat] ledger write refused: ' + e.message); } catch (e2) { /* no bus */ }
        return false;
    }
}

function _parseToken(raw) {
    if (typeof raw !== 'string' || !raw.startsWith(PREFIX)) return null;
    const m = /^([a-f0-9]{18})_([a-f0-9]{64})$/.exec(raw.slice(PREFIX.length));
    if (!m) return null;
    return { id: m[1], secret: m[2] };
}

function _tokenHash(raw) {
    return hash.sha256(String(raw));
}

function _ttlMs(value) {
    if (value === undefined || value === null || value === '') return DEFAULT_TTL_MS;
    let ms = NaN;
    if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
        ms = value;
    } else if (typeof value === 'string') {
        const m = /^(\d+)([dhm])$/.exec(String(value).trim());
        if (m) ms = Number(m[1]) * ({ d: 86400000, h: 3600000, m: 60000 }[m[2]]);
    }
    if (!Number.isFinite(ms) || ms <= 0) {
        throw new errors.VantError('operator-seat: expires takes "1h"/"30m"/"1d" or a positive ms number', { code: errors.CODES.VAF_INPUT_INVALID, retryable: false });
    }
    if (ms > MAX_TTL_MS) {
        throw new errors.VantError('operator-seat: expires is capped at 24h (short-lived seat required)', { code: errors.CODES.VAF_INPUT_INVALID, retryable: false });
    }
    return ms;
}

function _pub(seat) {
    return {
        id: seat.id,
        name: seat.name,
        createdAt: seat.createdAt,
        expiresAt: seat.expiresAt,
        revokedAt: seat.revokedAt || null,
        tools: OPERATOR_TOOLS.slice()
    };
}

/**
 * Mint a short-lived operator seat token. The raw token is shown once.
 * @returns {{ token: string, seat: object }}
 */
function issue(name, opts = {}) {
    const text = String(name || '').trim();
    if (!text || text.length > 64) {
        throw new errors.VantError('operator-seat: a seat needs a name (1-64 chars)', { code: errors.CODES.VAF_INPUT_INVALID, retryable: false });
    }
    const b = _resolveBrain(opts.brain);
    const ttlMs = _ttlMs(opts.expires);
    const out = _withSeatLock(b, (ledger) => {
        if (ledger.seats.filter(s => !s.revokedAt && !(s.expiresAt && s.expiresAt <= Date.now())).length >= MAX_SEATS) {
            throw new errors.VantError('operator-seat: seat ledger capped at ' + MAX_SEATS + ' active seats — revoke before issuing', { code: 'E_QUOTA', retryable: false });
        }
        const id = crypto.randomBytes(9).toString('hex');
        const secret = crypto.randomBytes(32).toString('hex');
        const raw = PREFIX + id + '_' + secret;
        const now = Date.now();
        const seat = {
            id,
            name: text.slice(0, 64),
            tokenHash: _tokenHash(raw),
            createdAt: now,
            expiresAt: now + ttlMs,
            revokedAt: null,
            brain: b
        };
        ledger.seats.push(seat);
        if (!_writeLedger(b, ledger)) {
            throw new errors.VantError('operator-seat: ledger write refused (fail-closed — NO token is issued when the seat cannot persist)', { code: errors.CODES.STORAGE_WRITE_DENIED, retryable: false });
        }
        return { token: raw, seat: _pub(seat) };
    });
    if (!out.ran) {
        throw new errors.VantError('operator-seat: ledger lock ' + out.reason + ' (fail-closed — NO token is issued)', { code: errors.CODES.STORAGE_WRITE_DENIED, retryable: false });
    }
    return out.value;
}

/**
 * Verify a raw operator seat token. Expired/revoked/unknown all fail closed.
 * @returns {{ seat: object, tools: string[], isOperatorSeat: true } | null}
 */
function verify(rawToken, opts = {}) {
    const parsed = _parseToken(rawToken);
    if (!parsed) return null;
    const b = _resolveBrain(opts.brain);
    const ledger = _readLedger(b);
    const seat = ledger.seats.find(s => s.id === parsed.id);
    const presented = _tokenHash(PREFIX + parsed.id + '_' + parsed.secret);
    const storedHash = seat ? seat.tokenHash : null;
    const ref = Buffer.from(storedHash || hash.sha256(PREFIX + parsed.id + '_' + '0' + parsed.secret), 'hex');
    const cand = Buffer.from(presented, 'hex');
    const equal = ref.length === cand.length && crypto.timingSafeEqual(ref, cand);
    if (!seat || !storedHash || !equal) return null;
    if (seat.revokedAt) return null;
    if (seat.expiresAt && Date.now() > seat.expiresAt) return null;
    return { seat: _pub(seat), tools: OPERATOR_TOOLS.slice(), isOperatorSeat: true };
}

/** Fixed allowlist gate for the door. */
function authorize(tool, verified, args = {}) {
    if (!verified || !verified.isOperatorSeat) {
        return { allowed: false, reason: 'not a valid operator seat', reasonCode: 'E_OPERATOR_INVALID' };
    }
    const name = String(tool || '');
    if (name === 'vant_config_get') {
        const key = args && typeof args === 'object' ? args.key : undefined;
        if (typeof key !== 'string' || !OPERATOR_CONFIG_READ_KEYS.includes(key)) {
            return {
                allowed: false,
                reason: 'operator seat can read only safe config keys, not "' + String(key ?? '').slice(0, 80) + '"',
                reasonCode: 'E_OPERATOR_TOOL_DENIED'
            };
        }
        return { allowed: true };
    }
    if (!_ALLOWED.has(name)) {
        return {
            allowed: false,
            reason: 'operator seat does not allow "' + name.slice(0, 80) + '"',
            reasonCode: 'E_OPERATOR_TOOL_DENIED'
        };
    }
    return { allowed: true };
}

function revoke(idOrName, opts = {}) {
    const b = _resolveBrain(opts.brain);
    const out = _withSeatLock(b, (ledger) => {
        const seat = ledger.seats.find(s => s.id === idOrName || s.name === idOrName);
        if (!seat || seat.revokedAt) return false;
        seat.revokedAt = Date.now();
        return _writeLedger(b, ledger);
    });
    return out.ran && out.value === true;
}

function list(opts = {}) {
    const b = _resolveBrain(opts.brain);
    return _readLedger(b).seats.map(_pub);
}

module.exports = {
    PREFIX,
    OPERATOR_TOOLS,
    OPERATOR_CONFIG_READ_KEYS,
    DEFAULT_TTL_MS,
    MAX_TTL_MS,
    issue,
    verify,
    authorize,
    revoke,
    list,
    _ledgerPath
};
