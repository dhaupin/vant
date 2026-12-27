/**
 * Trust - Reputation & Trust Score System (v0.8.6)
 * WITH EVENT EMISSIONS - trust operations emit globally
 *
 * Unified trust system across agents, teams, and orgs.
 * Integrates with succession, teams, and market.
 *
 * SECURITY CHAIN INTEGRATION:
 * - VAF: Input validation
 * - Sandbox: Capability checks
 * - QoS: Rate limiting
 * - Governance: Ethics checks
 *
 * Concepts:
 * - Trust Score: 0-1 float (0 = untrusted, 1 = fully trusted)
 * - History: Record of all interactions
 * - Karma: Cumulative trust over time
 * - Roles: Trust requirements per role
 *
 * LEDGER READ CONTRACT (finding, 2026-12-04):
 * Every public surface here either answers from a READABLE ledger or throws
 * `E_STATE_READ`. A denial is never answered as an absence - no "nobody is
 * quarantined", no neutral 0.5 for an unknown id, no empty leaderboard. Three
 * rules follow from that, and the module header above `_hydrate` spells out
 * why:
 *
 *   1. Import is TOTAL. Requiring this module under a read-denying sandbox
 *      succeeds; the refusal lands on the first ledger touch, where a caller
 *      can act on it.
 *   2. RETRYABLE. A denied hydrate is not banked as success: the next touch
 *      re-attempts the read, so a sandbox that unblocks heals the process.
 *   3. NO BLIND WRITES. `_persist()` refuses while the ledger was never read,
 *      so a transient denial can never replace the real ledger (scores, karma
 *      and QUARANTINES) with empty maps on disk.
 *
 * Call sites may catch the throw, but only to REFUSE (lib/scenario.js's shape).
 * A catch that falls through to "allow" is the bug this contract exists for -
 * it was live in lib/node-registry.js, lib/consensus.js and
 * lib/security/gates.js until this round. Pins: tests/trust-hydrate-poison.test.js.
 *
 * Usage:
 *   const trust = require('./trust');
 *
 *   // Get trust score
 *   const score = trust.getScore(agentId);
 *
 *   // Record positive interaction
 *   trust.record(agentId, 'help', { positive: true, value: 0.1 });
 *
 *   // Record trade
 *   trust.recordTrade(sellerId, buyerId, price);
 *
 *   // Check if trusted enough
 *   trust.can(agentId, 'write_brain');
 *
 *   // Get trust chain
 *   const chain = trust.getChain(agentId);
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

// ==================== SECURITY CHAIN ====================

// VAF - Input validation
let _vaf = null;
function _getVAF() {
    if (!_vaf) {
        try { _vaf = require('./vaf'); } catch (e) { return null; }
    }
    return _vaf;
}

// Sandbox - Capability checks now via shared gate (lib/gate.js).
// QoS - Rate limiting via shared gate.
let _sandbox = null;
function _getSandbox() {
    if (!_sandbox) {
        try { _sandbox = require('./sandbox'); } catch (e) { return null; }
    }
    return _sandbox;
}

const gate = require('./gate');
const { atomicWriteFile } = require('./primitives');

// Governance - Ethics
let _governance = null;
function _getGovernance() {
    if (!_governance) {
        try { _governance = require('./governance'); } catch (e) { return null; }
    }
    return _governance;
}

// ==================== SECURITY HELPERS ====================

function _validateInput(input, operation) {
    const vaf = _getVAF();
    if (!vaf || typeof vaf.check !== 'function') {
        return { valid: true };
    }
    try {
        vaf.check(input, { type: 'object', name: operation });
        return { valid: true };
    } catch (e) {
        return { valid: false, error: (e && e.message) || 'validation_failed' };
    }
}

// Capability/rate-limit gates delegate to the shared safe-by-default gate
// (lib/gate.js) - single implementation shared by trust, market, memory.
function _checkCapability(capability) {
    return gate.checkCapability(capability, { scope: 'trust', sandbox: gate.getSandbox() });
}

function _checkCapabilitySafe(capability) {
    return _checkCapability(capability);
}

function _checkRateLimit(key, limit) {
    return gate.checkRateLimit(key, limit, { scope: 'trust' });
}

/**
 * (round 118) Return the gate's rate refusal instead of swallowing it: the
 * code the status table knows (RATE_LIMIT_EXCEEDED -> 429, Retry-After rule
 * 'limiter') and the wait gate.checkRateLimit measured in retryAfterMs as
 * retryAfterSeconds (ceil to at least 1s). No hint when the gate named none.
 */
function _rateRefusal(rateLimit) {
    const out = { error: 'Rate limit exceeded', code: rateLimit.code || 'RATE_LIMIT_EXCEEDED' };
    const ms = Number(rateLimit.retryAfterMs);
    if (Number.isFinite(ms) && ms > 0) out.retryAfterSeconds = Math.max(1, Math.ceil(ms / 1000));
    return out;
}

const _crypto = require('crypto');

// Trust storage
const _trustScores = new Map();     // agentId -> score
const _histories = new Map();        // agentId -> [{type, delta, note, timestamp}]
const _karma = new Map();            // agentId -> karma points
const _roleTrust = new Map();        // roleId -> required score
// (pass 40 / agora) Quarantine + verification — folded from spirit.js
// (removed). These are trust-ledger concerns and they PERSIST now: a
// quarantined bad actor must stay quarantined across restarts.
const _quarantined = new Map();      // agentId -> { reason, quarantinedAt }
const _verifications = new Map();    // agentId -> [{ verified, ts, ... }]

// ==================== PERSISTENCE (pass 37 / prd-vant-os arch A) ====================
// Scores are consensus/market's currency (tally() is trust-weighted) — they
// must survive restarts. Rules live in lib/state-store.js (single
// implementation: read-denial throws E_STATE_READ, corruption warns+fresh).
const stateStore = require('./state-store');
const TRUST_STATE_FILE = 'state/trust.json';

// (pass 172) TREE TIER — trust is the FIRST live consumer of the state
// spine's opt-in tree tier (WIRING.md step ①). Every hydrate/persist
// mirrors the ledger into one StateTree; the root hash rides the
// state:saved/state:hydrated events and the audit entry, so
// cross-process "same trust ledger?" is one string comparison. Content
// lives where it always did (state/trust.json) — the tree is a mirror,
// not a second source of truth.
let _tree = null;
function _stateTree() {
    if (!_tree) _tree = new stateStore.StateTree();
    return _tree;
}

function _applyState(data) {
    if (!data || typeof data !== 'object') return;
    if (data.scores) for (const [k, v] of Object.entries(data.scores)) _trustScores.set(k, v);
    if (data.karma) for (const [k, v] of Object.entries(data.karma)) _karma.set(k, v);
    if (data.roleTrust) for (const [k, v] of Object.entries(data.roleTrust)) _roleTrust.set(k, v);
    if (data.histories) for (const [k, v] of Object.entries(data.histories)) {
        _histories.set(k, Array.isArray(v) ? v.slice(-100) : []); // bound history on disk too
    }
    if (data.quarantined) for (const [k, v] of Object.entries(data.quarantined)) _quarantined.set(k, v);
    if (data.verifications) for (const [k, v] of Object.entries(data.verifications)) {
        _verifications.set(k, Array.isArray(v) ? v.slice(-50) : []);
    }
}

// (finding, 2026-12-04) A DENIED HYDRATE IS NOT A SUCCESSFUL ONE.
//
// The old shape was a single boolean (`_trustHydrated`) set BEFORE the read:
//
//     if (_trustHydrated) return;
//     _trustHydrated = true;                      // <- banked before the read
//     stateStore.hydrate({...});                  // <- throws E_STATE_READ
//
// so a read-denying sandbox produced exactly one honest failure and then a
// process lifetime of silence: the first `isQuarantined()` threw, every call
// after it answered from the still-empty maps, and a governance gate read a
// ledger it could not open as "nobody is quarantined". The maps are only ever
// filled by `_applyState`, so nothing could heal it - not even after the
// denial lifted.
//
// The state machine below replaces the boolean. The law it enforces is the one
// lib/scenario.js already carries for this exact module (round 13): a DENIAL is
// not an ABSENCE.
//
//   pending -> the load-time attempt has not landed yet (retry on next touch)
//   loaded  -> the file was read and applied (the maps are the ledger)
//   absent  -> no state file: an EMPTY ledger is TRUE
//   corrupt -> the file exists but does not parse. (round 47) This used to be
//              folded into `absent`, so a torn ledger read as "nobody is
//              quarantined", every score fell back to the default, and the
//              next mutation OVERWROTE the torn bytes with that fresh state -
//              un-quarantining a quarantined agent with no evidence left. The
//              torn bytes are kept as `<file>.corrupt-<stamp>` evidence and the
//              complete quarantine entries still in the payload are salvaged
//              (fail-closed direction only); a ledger whose bytes could not be
//              preserved refuses to be replaced.
//   denied  -> the read was refused: the maps are EMPTY BUT NOT TRUSTWORTHY
//
// `loaded`/`absent` are terminal (a hydrate is a one-shot restore). `denied`
// is retryable: the next ledger touch re-attempts the read, so a sandbox that
// unblocks heals the process instead of poisoning it.
//
// THE READ CONTRACT (documented for the nine call sites: registry, teams,
// market, consensus, security/gates, node-registry, mcp, scenario, mcp'agora):
// every ledger touch either answers from a readable ledger or THROWS
// `E_STATE_READ`. Nothing answers "no quarantines" / "neutral score" from a
// ledger it could not open - that is clearance manufactured out of a denial.
// Call sites may catch the throw, but only to REFUSE (lib/scenario.js's
// pattern); a catch that falls through to "allow" is the bug, not the guard.
const HYDRATE = {
    PENDING: 'pending', LOADED: 'loaded', ABSENT: 'absent', CORRUPT: 'corrupt', DENIED: 'denied'
};
let _hydrateState = HYDRATE.PENDING;
let _hydrateError = null;
// (round 47) What was found when a torn ledger was repaired: the evidence copy
// (null when it could not be written) and how many quarantine entries the
// salvage recovered. Surfaced through `ledgerVerdict()`.
let _corruptLedger = null;

function _hydrate() {
    if (_hydrateState === HYDRATE.LOADED || _hydrateState === HYDRATE.ABSENT) return;
    // NOTE the assignment order: the outcome is recorded AFTER the read, and
    // only the non-throwing outcomes are recorded as progress. A throw leaves
    // the state at DENIED, which the guard above deliberately does NOT short-
    // circuit, so the next touch retries.
    try {
        const result = stateStore.hydrate({
            moduleName: 'trust',
            stateFile: TRUST_STATE_FILE,
            apply: _applyState,
            tree: _stateTree()
        });
        const reason = result && result.reason;
        if (result && result.applied) {
            _hydrateState = HYDRATE.LOADED;
        } else if (reason === 'corrupt') {
            // (round 47) A torn ledger is its own verdict. Keep the bytes, keep
            // every quarantine entry that still parses, and never answer it as
            // "fresh" (that is how a quarantine was lost).
            _hydrateState = HYDRATE.CORRUPT;
            _repairCorruptLedger();
        } else {
            _hydrateState = HYDRATE.ABSENT;
        }
        _hydrateError = null;
    } catch (e) {
        _hydrateState = HYDRATE.DENIED;
        _hydrateError = e;
        throw e;
    }
}

/**
 * Open the ledger for `operation`, or refuse.
 *
 * Every public surface that reads or mutates the ledger calls this first. On a
 * denial it throws a typed E_STATE_READ naming the operation; the underlying
 * storage code rides along in the message so the operator can tell a sandbox
 * refusal from a corrupt file (state-store already whispers about the latter).
 */
function _requireLedger(operation) {
    _hydrate();
    // A corrupt ledger is READABLE-but-damaged: the salvage below is what is
    // known, and `ledgerVerdict()` says so. Only a denial refuses reads.
    if (_hydrateState === HYDRATE.DENIED) throw _ledgerDenied(operation);
}

function _ledgerDenied(operation) {
    const cause = _hydrateError && _hydrateError.message ? _hydrateError.message : 'read denied';
    const VantError = require('./error').VantError;
    return new VantError(
        'trust: ' + operation + ' needs a readable trust ledger and the read was refused (' + cause + ')' +
        ' - refusing instead of answering from empty maps (a denial is not an absence)',
        { code: 'E_STATE_READ', retryable: true }
    );
}

/** Absolute path of the live trust ledger (for evidence copies). */
function _ledgerFilePath() {
    const path = require('path');
    return path.resolve('models', 'private', stateStore.currentBrain(), TRUST_STATE_FILE);
}

/**
 * (round 47) Quarantine entries that still parse out of a torn ledger payload.
 *
 * Only the fail-closed half is salvaged: a quarantine that is recovered keeps
 * an agent DENIED, while a partially-parsed score could hand out clearance. An
 * incomplete entry stays in the evidence copy, not in the live maps.
 */
function _salvageQuarantines(raw) {
    const out = { count: 0, ids: [] };
    if (typeof raw !== 'string' || !raw || raw.length > 4 * 1024 * 1024) return out;
    const anchor = raw.indexOf('"quarantined"');
    if (anchor === -1) return out;
    const open = raw.indexOf('{', anchor);
    if (open === -1) return out;
    let i = open + 1;
    while (i < raw.length) {
        while (i < raw.length && /[\s,]/.test(raw[i])) i++;
        if (i >= raw.length || raw[i] !== '"') break;
        const keyStart = i;
        i++;
        let esc = false;
        while (i < raw.length) {
            const c = raw[i];
            if (esc) { esc = false; i++; continue; }
            if (c === '\\') { esc = true; i++; continue; }
            if (c === '"') break;
            i++;
        }
        if (i >= raw.length) break;
        const keyRaw = raw.slice(keyStart, i + 1);
        i++;
        while (i < raw.length && /\s/.test(raw[i])) i++;
        if (raw[i] !== ':') break;
        i++;
        while (i < raw.length && /\s/.test(raw[i])) i++;
        if (raw[i] !== '{') break;
        const valStart = i;
        let depth = 0;
        let inStr = false;
        let esc2 = false;
        let end = -1;
        for (; i < raw.length; i++) {
            const c = raw[i];
            if (inStr) {
                if (esc2) esc2 = false;
                else if (c === '\\') esc2 = true;
                else if (c === '"') inStr = false;
                continue;
            }
            if (c === '"') { inStr = true; continue; }
            if (c === '{') depth++;
            else if (c === '}') { depth--; if (depth === 0) { end = i; break; } }
        }
        if (end === -1) break;
        try {
            const key = JSON.parse(keyRaw);
            const row = JSON.parse(raw.slice(valStart, end + 1));
            if (typeof key === 'string' && key && row && typeof row === 'object' && !_quarantined.has(key)) {
                _quarantined.set(key, row);
                out.count++;
                out.ids.push(key);
            }
        } catch (e) { /* an incomplete entry is evidence, not state */ }
        i = end + 1;
    }
    return out;
}

/**
 * (round 47) Corrupt-ledger repair: evidence first, salvage second.
 *
 * The torn bytes are copied next to the ledger before anything else touches
 * it, and the salvaged quarantines are adopted in memory. The repaired file is
 * written by the next real mutation (never from a read path), which is why
 * `_persist()` refuses while `_corruptLedger.evidence` is null: replacing a
 * ledger we could not preserve would be data loss with no receipt.
 */
function _repairCorruptLedger() {
    let raw = null;
    try {
        const { store, file } = stateStore.getStore(TRUST_STATE_FILE);
        raw = store.read(file);
    } catch (e) { raw = null; }
    let evidence = null;
    if (typeof raw === 'string' && raw) {
        try {
            const fs = require('fs');
            const path = require('path');
            const target = _ledgerFilePath();
            fs.mkdirSync(path.dirname(target), { recursive: true });
            const stamp = new Date().toISOString().replace(/[:.]/g, '-');
            evidence = target + '.corrupt-' + stamp;
            atomicWriteFile(evidence, raw);
        } catch (e) { evidence = null; }
    }
    const salvaged = _salvageQuarantines(raw);
    _corruptLedger = { evidence, salvaged: salvaged.count, ids: salvaged.ids, at: Date.now() };
    _emit('trust:ledger-corrupt', {
        stateFile: TRUST_STATE_FILE, evidence, salvaged: salvaged.count, ids: salvaged.ids
    });
    return _corruptLedger;
}

// (round 52) The boolean was all a caller got from a refused write, so
// `persisted:false` never said WHY. This is the last write's answer; the
// mutators below ride its code back on every unlanded verdict.
let _lastPersist = { persisted: true, reason: null, code: null };

/** The code half of a `persisted:false` answer; empty for a landed write. */
function _persistReason() {
    return _lastPersist.persisted ? {} : { code: _lastPersist.code, persistReason: _lastPersist.reason };
}

function _persist() {
    // (finding, 2026-12-04) NEVER WRITE A LEDGER WE COULD NOT READ.
    // A denied read leaves the maps empty; persisting them would replace the
    // real ledger - scores, karma, and QUARANTINES - with {} on disk, turning a
    // transient denial into durable data loss. `_requireLedger` already refuses
    // at each mutator's entry; this second guard exists because `_persist` is
    // reachable from module seams (_persistNow) and must stay honest on its own.
    if (_hydrateState === HYDRATE.DENIED || _hydrateState === HYDRATE.PENDING) {
        _emit('trust:persist:skipped', {
            reason: 'ledger unreadable',
            detail: _hydrateError && _hydrateError.message ? _hydrateError.message : null
        });
        _lastPersist = { persisted: false, reason: 'ledger-unreadable', code: 'E_TRUST_LEDGER_UNREADABLE' };
        return false;
    }
    // (round 47) A torn ledger may only be replaced once its bytes are kept as
    // evidence. Without the copy, writing would be the same silent loss with an
    // extra step - so the refusal stands and the caller sees it.
    if (_hydrateState === HYDRATE.CORRUPT && !(_corruptLedger && _corruptLedger.evidence)) {
        _emit('trust:persist:skipped', {
            reason: 'ledger corrupt and its bytes could not be preserved',
            detail: TRUST_STATE_FILE
        });
        _lastPersist = { persisted: false, reason: 'ledger-corrupt', code: 'E_TRUST_LEDGER_CORRUPT' };
        return false;
    }
    const persisted = stateStore.persist({
        moduleName: 'trust',
        stateFile: TRUST_STATE_FILE,
        data: {
            scores: Object.fromEntries(_trustScores),
            karma: Object.fromEntries(_karma),
            roleTrust: Object.fromEntries(_roleTrust),
            histories: Object.fromEntries(_histories),
            quarantined: Object.fromEntries(_quarantined),
            verifications: Object.fromEntries(_verifications)
        },
        tree: _stateTree()
    });
    _lastPersist = persisted
        ? { persisted: true, reason: null, code: null }
        : { persisted: false, reason: 'write-refused', code: 'E_TRUST_PERSIST_REFUSED' };
    return persisted;
}

// Hydrate on module load (first import restores the ledger). The attempt is
// deliberately NON-FATAL: requiring the module under a read-denying sandbox
// used to throw out of `require()` (the flag was already banked, so the module
// looked hydrated to nobody). Import stays total; the refusal lands on the
// first ledger touch, which is where a caller can actually act on it.
try {
    _hydrate();
} catch (e) {
    _emit('trust:hydrate:denied', { error: e.message, state: _hydrateState });
}

// Defaults
const _defaults = {
    initialScore: 0.5,               // Start at 0.5 (neutral)
    maxScore: 1.0,
    minScore: 0.0,
    decayRate: 0.01,                // Trust decays over time if inactive
    positiveBoost: 0.05,            // Boost for positive interactions
    negativePenalty: 0.1,           // Penalty for negative
    tradeWeight: 0.02,              // Weight per trade
    helpWeight: 0.05                // Weight per help
};

// (Wave A stage 2, pass 193) Private EventEmitter base RETIRED: every
// trust event was already dual-emitted onto the shared bus through _emit()
// above — the instance's .on() surface had zero consumers, so the base
// class was dead weight. All trust events ride _emit() → lib/event.js.
class Trust {
    constructor(options = {}) {
        this.config = { ..._defaults, ...options };

        _emit('trust:initialized', { config: this.config });
    }

    /**
     * Get trust score for an agent/team/org
     */
    getScore(entityId) {
        // A default 0.5 minted for an unknown id under an unreadable ledger is
        // CLEARANCE, not a score: refuse before the map is touched.
        _requireLedger('getScore');
        if (_trustScores.has(entityId)) {
            return _trustScores.get(entityId);
        }

        // Initialize with default
        const initial = this.config.initialScore;
        _trustScores.set(entityId, initial);
        _histories.set(entityId, []);
        _karma.set(entityId, 0);

        return initial;
    }

    /**
     * Record an interaction
     * SECURITY: VAF → Sandbox → QoS → Governance
     */
    record(entityId, type, data = {}, context = {}) {
        _requireLedger('record');
        const { agentId } = context;

        // 1. VAF: Validate input
        const validation = _validateInput({ entityId, type, ...data }, 'trust:record');
        if (!validation.valid) {
            _emit('trust:blocked', { reason: 'vaf', operation: 'record', error: validation.error });
            return { error: 'Validation failed: ' + validation.error, code: 'VALIDATION_FAILED' };
        }

        // 2. Sandbox: Check capability (only agents can record trust)
        // Safe-by-default: allow under unconfigured stub, enforce when configured
        const capability = _checkCapabilitySafe('canWrite');
        if (!capability.allowed) {
            _emit('trust:blocked', { reason: 'sandbox', operation: 'record' });
            // (round 118) carry the gate's code (a broken sandbox names itself);
            // a plain denial is CAPABILITY_NOT_ALLOWED (403).
            return { error: 'Capability denied', code: capability.code || 'CAPABILITY_NOT_ALLOWED' };
        }

        // 3. QoS: Rate limit
        const rateLimit = _checkRateLimit('trust:record:' + (agentId || 'system'), 20);
        if (!rateLimit.allowed) {
            _emit('trust:blocked', { reason: 'qos', operation: 'record' });
            return _rateRefusal(rateLimit);
        }

        // 4. Governance: Ethics check
        // (round-13) `record` is SYNCHRONOUS and `isAllowed` is async, so the
        // old line held a Promise — always truthy — and this gate could never
        // refuse. The score it guards gates teams.canDeploy (0.6) / canAdmin
        // (0.8) and is the WEIGHT of a consensus vote, so a dead gate was a
        // self-service clearance gate. Grade the synchronous verdict.
        // `requiresConsent` is dropped: no caller of record() supplies
        // `consentGiven`, so wiring the old flag verbatim would have silently
        // stopped every positive record. Scoring an interaction is not a
        // consent-taking act; the benefit/harm checks are now live.
        const gov = _getGovernance();
        if (gov && typeof gov.decideSync === 'function') {
            let verdict;
            try {
                verdict = gov.decideSync('trust:record', {
                    requiresConsent: false,
                    benefitScore: data.positive ? 0.6 : 0.3,
                    harmPotential: typeof data.harmPotential === 'number' ? data.harmPotential : undefined
                });
            } catch (e) {
                verdict = null;
            }
            if (!verdict || verdict.allowed !== true) {
                _emit('trust:blocked', { reason: 'governance', operation: 'record' });
                return { error: 'Governance: recording not allowed', code: 'PERMISSION_DENIED' };
            }
        }

        const current = this.getScore(entityId);
        let delta = 0;

        if (data.positive) {
            delta = data.value || this.config.positiveBoost;
        } else {
            delta = -(data.value || this.config.negativePenalty);
        }

        // Calculate new score
        let newScore = Math.max(
            this.config.minScore,
            Math.min(this.config.maxScore, current + delta)
        );

        // Apply decay if inactive
        const history = _histories.get(entityId) || [];
        const daysSinceLast = history.length > 0
            ? (Date.now() - history[history.length - 1].timestamp) / (1000 * 60 * 60 * 24)
            : 30;

        if (daysSinceLast > 30) {
            const decay = this.config.decayRate * Math.floor(daysSinceLast / 30);
            newScore = Math.max(this.config.minScore, newScore - decay);
        }

        // Update
        _trustScores.set(entityId, newScore);

        // Record history
        history.push({
            type,
            delta,
            note: data.note || '',
            timestamp: Date.now()
        });
        _histories.set(entityId, history);

        // Update karma
        const currentKarma = _karma.get(entityId) || 0;
        _karma.set(entityId, currentKarma + (delta > 0 ? 1 : -1));
        // (round 47) The verdict rides back to the caller. It used to be dropped,
        // so record() answered success while a refused write lost the score.
        const persisted = _persist();

        _emit('trust:record', { entityId, type, delta, newScore });

        return { score: newScore, delta, persisted, ..._persistReason() };
    }

    /**
     * Record a trade (for market)
     */
    recordTrade(sellerId, buyerId, price) {
        // Seller gains trust
        const seller = this.record(sellerId, 'trade', {
            positive: true,
            value: this.config.tradeWeight
        });

        // Buyer loses a bit (they got value)
        const buyer = this.record(buyerId, 'trade', {
            positive: false,
            value: this.config.tradeWeight * 0.5
        });

        _emit('trust:trade', { sellerId, buyerId, price });

        // (round 47) Both halves write; a trade claimed as landed when either
        // write was refused is the same lie one level up.
        // (round 52) And the refusal names which half failed.
        const landed = seller.persisted !== false && buyer.persisted !== false;
        return {
            sellerId,
            buyerId,
            price,
            persisted: landed,
            ...(landed ? {} : {
                code: 'E_TRUST_TRADE_PERSIST',
                codes: {
                    seller: seller.persisted === false ? (seller.code || 'E_TRUST_PERSIST_REFUSED') : null,
                    buyer: buyer.persisted === false ? (buyer.code || 'E_TRUST_PERSIST_REFUSED') : null
                }
            })
        };
    }

    /**
     * Check if entity can perform action (based on role trust)
     */
    can(entityId, action) {
        // (finding, 2026-12-04) The quarantine half of this gate is a ledger
        // READ, so an unreadable ledger must refuse - `false` here would be a
        // coin flip, `true` would be clearance from a denial.
        _requireLedger('can');
        // (pass 40 / agora) Quarantine has teeth: a quarantined agent is
        // denied everything, regardless of score.
        if (_quarantined.has(entityId)) return false;

        const score = this.getScore(entityId);

        // Get required trust for this action
        // Default 0.3 only when NO requirement is set: an explicit 0 is a
        // value (setRequired(action, 0) = open to every non-quarantined
        // agent), but `|| 0.3` silently turned it back into 0.3.
        const required = _roleTrust.has(action) ? _roleTrust.get(action) : 0.3;

        return score >= required;
    }

    /**
     * Set trust requirement for role/action
     */
    setRequired(action, score) {
        _requireLedger('setRequired');
        _roleTrust.set(action, score);
        const persisted = _persist();
        _emit('trust:required', { action, score });
        return { action, score, persisted, ..._persistReason() };
    }

    /**
     * Get trust history
     */
    getHistory(entityId, limit = 10) {
        _requireLedger('getHistory');
        const history = _histories.get(entityId) || [];
        return history.slice(-limit).reverse();
    }

    /**
     * Get karma
     */
    getKarma(entityId) {
        _requireLedger('getKarma');
        return _karma.get(entityId) || 0;
    }

    /**
     * Get trust chain (who trusts whom)
     */
    getChain(entityId) {
        _requireLedger('getChain');
        const history = _histories.get(entityId) || [];

        // Analyze interactions
        const interactions = {
            helped: history.filter(h => h.delta > 0).length,
            hurt: history.filter(h => h.delta < 0).length,
            total: history.length
        };

        // Calculate chain
        const chain = {
            score: this.getScore(entityId),
            karma: this.getKarma(entityId),
            interactions,
            history: history.slice(-5)
        };

        return chain;
    }

    /**
     * Get leaderboard
     */
    leaderboard(limit = 10) {
        _requireLedger('leaderboard');
        const all = Array.from(_trustScores.entries())
            .map(([id, score]) => ({ id, score, karma: _karma.get(id) || 0 }))
            .sort((a, b) => b.score - a.score);

        return all.slice(0, limit);
    }

    /**
     * Reset trust for entity
     */
    reset(entityId) {
        _requireLedger('reset');
        _trustScores.delete(entityId);
        _histories.delete(entityId);
        _karma.delete(entityId);
        const persisted = _persist();

        _emit('trust:reset', { entityId });
        return { entityId, reset: true, persisted, ..._persistReason() };
    }

    // ==================== QUARANTINE + VERIFICATION (pass 40 / agora) ====================
    // Folded from spirit.js (removed). Governance still gates the decision;
    // trust is the durable record. A quarantined agent is denied by can()
    // below — quarantine has teeth, not just a list.

    async quarantine(agentId, reason = 'unspecified') {
        // (finding, 2026-12-04) Before the sync-first set: a quarantine written
        // into an unreadable ledger would be lost on the next persist (or, worse,
        // reported as landed while `_persist` refused). Refuse loudly instead -
        // a caller that cannot record a quarantine must not believe it did.
        _requireLedger('quarantine');
        // (pass 194) SYNC-FIRST, roll back on denial. The old shape awaited
        // governance BEFORE setting _quarantined, but the whole chain under
        // it (governance.decide → audit.log → storage write) is effectively
        // synchronous — the await only manufactured a microtask gap in
        // which a fire-and-forget caller could call isQuarantined() and get
        // FALSE, then act on a quarantined agent (registry.register's
        // quarantine gate reads isQuarantined). Now the state lands FIRST
        // (same tick, before any await), and a governance denial ROLLS IT
        // BACK. Callers that await still get the authoritative verdict;
        // callers that don't get the safe-by-default state.
        //
        // Idempotent re-quarantine of the same agent without await-visible
        // state changes: keep the earlier quarantinedAt on re-entry.
        const prev = _quarantined.get(agentId);
        if (prev) return { quarantined: true, agent: agentId, reason: prev.reason, persisted: true };

        _quarantined.set(agentId, { reason, quarantinedAt: Date.now() });
        // (round 47) A quarantine that did not reach disk is not durable; the
        // caller has to be able to see that (quarantine is a security action).
        // (round 52) Snapshot the refusal code now: record() below writes again
        // and would otherwise overwrite the answer this return is about.
        let persisted = _persist();
        const quarantineRefusal = persisted ? {} : _persistReason();

        // Governance check (same posture spirit had)
        let gov = null;
        try { gov = require('./governance'); } catch (e) { gov = null; }
        if (gov && gov.isAllowed) {
            try {
                const approved = await gov.isAllowed('quarantine', {
                    requiresConsent: true,
                    consentGiven: true,
                    benefitScore: 0.9,
                    harmPotential: 0.1
                });
                if (!approved) {
                    // Roll back the sync-first set (compensating write).
                    _quarantined.delete(agentId);
                    const rolledBack = _persist();
                    const rollbackRefusal = rolledBack ? {} : _persistReason();
                    _emit('trust:quarantine:denied', { agent: agentId, reason });
                    return { quarantined: false, reason: 'governance_denied', persisted: rolledBack, ...rollbackRefusal };
                }
            } catch (e) {
                // governance itself failed: keep the quarantine (deny-by-
                // default on the AGENT, the defensive direction) and surface.
                _emit('trust:quarantine:governance_error', { agent: agentId, error: e.message });
            }
        }

        // Quarantine is also a trust event: score it like a violation.
        this.record(agentId, 'violation', { positive: false, note: 'quarantined: ' + reason });

        _emit('trust:quarantined', { agent: agentId, reason });
        return { quarantined: true, agent: agentId, reason, persisted, ...quarantineRefusal };
    }

    release(agentId) {
        _requireLedger('release');
        const removed = _quarantined.delete(agentId);
        const persisted = removed ? _persist() : true;
        const refusal = persisted ? {} : _persistReason();
        _emit('trust:released', { agent: agentId });
        return { released: removed, agent: agentId, persisted, ...refusal };
    }

    isQuarantined(agentId) {
        // The governance gate that reads this line is exactly the one the finding
        // was about: an unreadable ledger must say "I cannot answer", never
        // "no". Every call refuses, not just the first one.
        _requireLedger('isQuarantined');
        return _quarantined.has(agentId);
    }

    getQuarantined() {
        _requireLedger('getQuarantined');
        return Array.from(_quarantined.entries()).map(([agentId, q]) => ({ agentId, ...q }));
    }

    async verifyAgent(agentId) {
        _requireLedger('verifyAgent');
        const score = this.getScore(agentId);
        const quarantined = this.isQuarantined(agentId);
        const verified = !quarantined && score >= (_roleTrust.get('default') || 0.3);
        const record = { verified, score, quarantined, ts: Date.now() };
        const history = _verifications.get(agentId) || [];
        history.push(record);
        _verifications.set(agentId, history.slice(-50));
        const persisted = _persist();
        const refusal = persisted ? {} : _persistReason();
        _emit('trust:verified', { agent: agentId, verified });
        return { ...record, persisted, ...refusal };
    }

    getVerifications(agentId) {
        _requireLedger('getVerifications');
        return _verifications.get(agentId) || [];
    }

    /**
     * Import/export trust data
     */
    export() {
        _requireLedger('export');
        return {
            scores: Object.fromEntries(_trustScores),
            karma: Object.fromEntries(_karma),
            roleTrust: Object.fromEntries(_roleTrust)
        };
    }

    import(data) {
        _requireLedger('import');
        if (data.scores) {
            for (const [id, score] of Object.entries(data.scores)) {
                _trustScores.set(id, score);
            }
        }
        if (data.karma) {
            for (const [id, karma] of Object.entries(data.karma)) {
                _karma.set(id, karma);
            }
        }
        if (data.roleTrust) {
            for (const [action, score] of Object.entries(data.roleTrust)) {
                _roleTrust.set(action, score);
            }
        }

        _emit('trust:imported', { count: Object.keys(data.scores || {}).length });
        const persisted = _persist();
        return { imported: Object.keys(data.scores || {}).length, persisted, ...(persisted ? {} : _persistReason()) };
    }
}

// Singleton
let _trust = null;

function getTrust() {
    if (!_trust) {
        _trust = new Trust();
    }
    return _trust;
}

// ==================== MULTIBRAIN STACK SUPPORT ====================

/**
 * Fold one brain's persisted trust payload into stack stats. Only finite
 * numbers count, and history rows use the same per-agent bound as _applyState.
 */
function _trustStackSnapshot(data) {
    let karma = 0;
    let historyCount = 0;
    if (data && typeof data === 'object') {
        if (data.karma && typeof data.karma === 'object' && !Array.isArray(data.karma)) {
            for (const value of Object.values(data.karma)) {
                if (typeof value === 'number' && Number.isFinite(value)) karma += value;
            }
        }
        if (data.histories && typeof data.histories === 'object' && !Array.isArray(data.histories)) {
            for (const rows of Object.values(data.histories)) {
                if (Array.isArray(rows)) historyCount += Math.min(rows.length, 100);
            }
        }
    }
    return { karma, historyCount };
}

/**
 * Read one brain's trust ledger in an isolated hydrate. The module-level maps
 * and _hydrateState stay bound to the process brain: switching brains during a
 * stack walk must not leak one brain's ledger into the live one or answer from
 * the first brain's hydrate.
 */
function _readBrainTrustStats() {
    let snapshot = { karma: 0, historyCount: 0 };
    const result = stateStore.hydrate({
        moduleName: 'trust',
        stateFile: TRUST_STATE_FILE,
        apply: (data) => { snapshot = _trustStackSnapshot(data); }
    });
    if (result && result.applied) return snapshot;
    if (result && result.reason === 'absent') return snapshot;
    return { code: 'E_TRUST_STATE_UNREADABLE', error: 'trust state ' + ((result && result.reason) || 'unreadable') };
}

/**
 * Get trust stats from all brains in the stack
 * @returns {Object} Combined trust stats
 */
function getStackTrustStats() {
    const brain = require('./brain');
    const stack = brain.getStack();
    const results = {
        source: 'stack',
        brains: stack,
        byBrain: {}
    };

    for (const brainName of stack) {
        try {
            results.byBrain[brainName] = typeof brain.withActiveBrain === 'function'
                ? brain.withActiveBrain(brainName, _readBrainTrustStats)
                : _readBrainTrustStats();
        } catch (e) {
            results.byBrain[brainName] = { error: e.message };
        }
    }

    return results;
}

// Export
module.exports = {
    Trust,
    getTrust,
    gatherState,
    restoreState,

    // (pass 37) Persistence seams (tests/ops)
    _persistNow: () => _persist(),
    // Tests/ops seam: forget the outcome so the next touch re-attempts the read.
    // (finding, 2026-12-04) It used to clear a boolean; the state machine has to
    // be returned to `pending`, including the remembered denial, or a retry would
    // answer from the stale error instead of re-reading.
    _resetHydration: () => {
        _hydrateState = HYDRATE.PENDING;
        _hydrateError = null;
        _corruptLedger = null;
    },
    _hydrateState: () => _hydrateState,
    // (pass 172) Tree-tier seams: root hash of the live mirror (null before
    // first touch), and a reset for tests — the mirror must never outlive
    // clearState or it would serve a hash for state that no longer exists.
    _treeRoot: () => (_tree ? _tree.rootHash() : null),
    _stateTree,
    // An intentional clear leaves an intentionally EMPTY ledger: `absent` is the
    // honest state (there is no file to preserve), not `loaded`.
    clearState: () => {
        // (round 14b) Reset the live maps ONLY when the disk agrees. A refused
        // clear (lock held by a peer, capability denial) used to wipe memory
        // and answer true, so the next hydrate resurrected the rows the
        // operator believed were gone — the resurrected-delete class again.
        // ok is true for `removed` and for `absent` (memory already matches disk).
        const v = stateStore.clearVerdict(TRUST_STATE_FILE);
        if (!v.ok) return false;
        _trustScores.clear(); _histories.clear(); _karma.clear(); _roleTrust.clear();
        _quarantined.clear(); _verifications.clear(); _tree = null;
        _hydrateState = HYDRATE.ABSENT; _hydrateError = null;
        _corruptLedger = null;
        return true;
    },
    _stateFile: TRUST_STATE_FILE,
    /**
     * (round 47) The ledger's health in one object: the hydrate state plus,
     * after a torn read, the evidence copy and what the salvage recovered.
     */
    ledgerVerdict: () => ({
        state: _hydrateState,
        corrupt: _corruptLedger
            ? { evidence: _corruptLedger.evidence, salvaged: _corruptLedger.salvaged, ids: _corruptLedger.ids.slice(0, 20) }
            : null,
        stateFile: TRUST_STATE_FILE
    }),

    // Convenience methods
    getScore: (...args) => getTrust().getScore(...args),
    record: (...args) => getTrust().record(...args),
    recordTrade: (...args) => getTrust().recordTrade(...args),
    can: (...args) => getTrust().can(...args),
    setRequired: (...args) => getTrust().setRequired(...args),
    getHistory: (...args) => getTrust().getHistory(...args),
    getKarma: (...args) => getTrust().getKarma(...args),
    getChain: (...args) => getTrust().getChain(...args),
    leaderboard: (...args) => getTrust().leaderboard(...args),
    reset: (...args) => getTrust().reset(...args),
    export: (...args) => getTrust().export(...args),
    import: (...args) => getTrust().import(...args),

    // (pass 40 / agora) Quarantine + verification — folded from spirit.js
    // (removed): these are trust-ledger concerns, and now they PERSIST via
    // the trust state file instead of dying with the process.
    quarantine: (...args) => getTrust().quarantine(...args),
    release: (...args) => getTrust().release(...args),
    isQuarantined: (...args) => getTrust().isQuarantined(...args),
    getQuarantined: (...args) => getTrust().getQuarantined(...args),
    verifyAgent: (...args) => getTrust().verifyAgent(...args),
    getVerifications: (...args) => getTrust().getVerifications(...args),

    // Multibrain Stack
    getStackTrustStats
};

// ==================== HORCRUX GATHER/RESTORE ====================
function gatherState() {
    _requireLedger('gatherState');
    return {
        trustScores: Array.from(_trustScores.entries()),
        histories: Array.from(_histories.entries()),
        karma: Array.from(_karma.entries()),
        roleTrust: Array.from(_roleTrust.entries()),
        count: _trustScores.size,
        gatheredAt: Date.now()
    };
}
const TRUST_RESTORE_SECTIONS = ['trustScores', 'histories', 'karma', 'roleTrust'];

function restoreState(data) {
    // (round 54) VALIDATE BEFORE MUTATING. This used to clear every map and
    // then answer `restored:true` for any payload - so an ABSENT snapshot
    // (null) wiped the whole ledger and reported the wipe as a restore. That is
    // the round-51 family defect, in the one module the family pass skipped.
    if (!data || typeof data !== 'object' || Array.isArray(data)) {
        return { restored: false, installed: 0, reason: 'no_data', invalid: false };
    }
    const present = TRUST_RESTORE_SECTIONS.filter((k) => data[k] !== undefined);
    if (!present.length) {
        return { restored: false, installed: 0, reason: 'invalid_payload', invalid: true };
    }
    // A section that is present but not an array cannot be read as data: refuse
    // the whole payload before touching the live maps.
    for (const k of present) {
        if (!Array.isArray(data[k])) {
            return { restored: false, installed: 0, reason: 'invalid_payload', invalid: true, refused: [k] };
        }
    }
    // Rows are installed only after the payload proved usable. A malformed ROW
    // is named (never silently dropped) while its valid siblings still land -
    // the market/registry precedent.
    const rows = {};
    const refused = [];
    for (const k of present) {
        rows[k] = [];
        for (const entry of data[k]) {
            if (!Array.isArray(entry) || entry.length !== 2 || typeof entry[0] !== 'string') {
                refused.push(k);
                continue;
            }
            rows[k].push(entry);
        }
    }
    // A restore REPLACES the ledger wholesale (the documented horcrux law):
    // sections absent from the payload are cleared, not merged with.
    _trustScores.clear();
    _histories.clear();
    _karma.clear();
    _roleTrust.clear();
    const target = { trustScores: _trustScores, histories: _histories, karma: _karma, roleTrust: _roleTrust };
    let installed = 0;
    for (const k of present) {
        for (const [key, value] of rows[k]) { target[k].set(key, value); installed++; }
    }
    // (round 47) This used to answer `restored: true` without ever writing - a
    // restore that the next hydrate silently undid. It persists now and reports
    // the verdict.
    const persisted = _persist();
    return {
        restored: installed > 0,
        installed,
        trustScores: _trustScores.size,
        histories: _histories.size,
        karma: _karma.size,
        roleTrust: _roleTrust.size,
        cleared: true,
        reason: installed > 0 ? undefined : 'empty_snapshot',
        refused: refused.length ? refused : undefined,
        persisted,
        ...(persisted ? {} : _persistReason())
    };
}
