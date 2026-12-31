/**
 * Market - Knowledge & Insight Trading (v0.8.6)
 * WITH EVENT EMISSIONS - market operations emit globally
 *
 * A marketplace where agents can trade knowledge, insights, and memories.
 * Protected by Vant OS security chains.
 *
 * SECURITY CHAIN INTEGRATION:
 * - VAF: Input validation and sanitization
 * - Sandbox: Capability checks
 * - QoS: Rate limiting
 * - Escrow: Budget checks
 * - Governance: Ethics checks
 *
 * Concepts:
 * - Listings: Knowledge/insights offered for trade
 * - Bids: Requests for specific knowledge
 * - Exchange: Swap knowledge for knowledge, or knowledge for favors
 * - Reputation: Trust score affects trade success
 *
 * Usage:
 *   const market = require('./market');
 *
 *   // List knowledge
 *   await market.list('insight', {
 *     title: 'How to fix X',
 *     summary: 'The root cause is...',
 *     tags: ['bug', 'fix', 'security']
 *   });
 *
 *   // Request knowledge
 *   await market.bid('Looking for Y', {
 *     reward: 'knowledge:how_to_fix_x'
 *   });
 *
 *   // Trade
 *   await market.trade(listingId, agentId);
 *
 *   // Browse
 *   const listings = await market.search({ tags: ['security'] });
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

// Escrow - Budget
let _escrow = null;
function _getEscrow() {
    if (!_escrow) {
        try { _escrow = require('./escrow'); } catch (e) { return null; }
    }
    return _escrow;
}

// Governance - Ethics
let _governance = null;
function _getGovernance() {
    if (!_governance) {
        try { _governance = require('./governance'); } catch (e) {}
    }
    return _governance;
}

// Trust - Reputation
let _trust = null;
function _getTrust() {
    if (!_trust) {
        try { _trust = require('./trust'); } catch (e) { return null; }
    }
    return _trust;
}

// Config
let _config = null;
function _getConfig() {
    if (!_config) {
        try { _config = require('./config'); } catch (e) {}
    }
    return _config;
}

// ==================== SECURITY HELPERS ====================

/**
 * Validate and sanitize input using VAF
 */
async function _validateInput(input, operation) {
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
    return gate.checkCapability(capability, { scope: 'market', sandbox: gate.getSandbox() });
}

function _checkCapabilitySafe(capability) {
    return _checkCapability(capability);
}

/**
 * Rate limit check using QoS
 */
function _checkRateLimit(key, limit) {
    return gate.checkRateLimit(key, limit, { scope: 'market' });
}

/**
 * (round 118) Return the gate's rate refusal instead of swallowing it: the
 * code the status table knows (RATE_LIMIT_EXCEEDED -> 429, Retry-After rule
 * 'limiter') and the wait gate.checkRateLimit measured in retryAfterMs as
 * retryAfterSeconds (ceil to at least 1s). No hint when the gate named none
 * (GATE_RATE_LIMIT_UNAVAILABLE / _INPUT_INVALID carry no retryAfterMs).
 */
function _rateRefusal(rateLimit) {
    const out = { error: 'Rate limit exceeded', code: rateLimit.code || 'RATE_LIMIT_EXCEEDED' };
    const ms = Number(rateLimit.retryAfterMs);
    if (Number.isFinite(ms) && ms > 0) out.retryAfterSeconds = Math.max(1, Math.ceil(ms / 1000));
    return out;
}

/**
 * Budget check using Escrow - just checks if can spend.
 * (pass 38) Barter prices ('favor:review', 'knowledge:xyz') are not numeric
 * amounts: escrow.canSpend compares available >= amount, and a string price
 * made that NaN (1000 >= 'favor:review' === false), so EVERY barter trade
 * was denied with 'Insufficient budget'. Non-numeric prices carry no escrow
 * cost — skip the budget check; trust/governance/sandbox still gate the
 * trade. Numeric amounts (credit-mode) flow through escrow unchanged.
 */
function _checkBudget(cost, agentId, workspace) {
    if (typeof cost !== 'number' || !Number.isFinite(cost)) {
        return { allowed: true };
    }
    const escrow = _getEscrow();
    if (!escrow || !escrow.canSpend) {
        return { allowed: true };
    }

    try {
        // (pass 83) context.workspace present -> the buyer draws from its
        // habitat workspace's org pool (workspace budgets); absent -> legacy
        // flat agent budget, untouched.
        return escrow.canSpend(agentId, cost, workspace ? { workspace } : undefined);
    } catch (e) {
        return { allowed: false, error: e.message };
    }
}

/**
 * (2026-12-05) Name a refusal by the field the REFUSER filled.
 *
 * Escrow answers a refused hold with `{held:false, reason, heldBy?}` and a
 * refused spend with `{recorded:false, error, code}`; market's own envelopes
 * use `error` plus `code`. Reading only `.error` printed "unknown" for every
 * escrow hold refusal - including `held_by_other_agent`, which is the one an
 * operator can actually act on (release it, or buy as the holder). Measured:
 * a trade refused this way answered `Could not hold budget: unknown`.
 */
function _refusalDetail(result) {
    if (!result || typeof result !== 'object') return null;
    if (typeof result.error === 'string' && result.error) return result.error;
    if (typeof result.reason === 'string' && result.reason) return result.reason;
    if (result.detail !== undefined && result.detail !== null) return String(result.detail);
    return null;
}

function _refusalText(result, fallback = 'unknown') {
    let text = _refusalDetail(result) || fallback;
    // An ownership refusal is actionable only with the owner's name.
    if (result && typeof result === 'object' && result.heldBy) text += ' (held by ' + result.heldBy + ')';
    return text;
}

/**
 * The budget refusal message, naming the reason when it is NOT plain
 * insufficiency. `canSpend` answers `{allowed:false, reason:'budget_exceeded'}`
 * for an empty wallet and `'unknown_workspace'` / `'workspace_pool_exceeded'` /
 * `'member_limit_exceeded'` for facts an operator has to act on differently;
 * all of them used to print "Insufficient budget".
 */
function _budgetRefusalDetail(budget) {
    const detail = _refusalDetail(budget);
    if (!detail || detail === 'budget_exceeded') return null;
    return detail;
}

/**
 * Hold budget in Escrow when trade is initiated
 */
async function _holdBudget(holdId, cost, agentId) {
    const escrow = _getEscrow();
    if (!escrow || !escrow.hold) {
        return { held: true }; // No escrow, allow
    }

    try {
        // escrow.hold(holdId, { amount: cost, agent: agentId, type: 'market_trade' })
        return escrow.hold(holdId, { amount: cost, agent: agentId, type: 'market_trade' });
    } catch (e) {
        return { held: false, error: e.message };
    }
}

/**
 * Release held budget from Escrow
 */
function _releaseBudget(holdId) {
    const escrow = _getEscrow();
    if (!escrow || !escrow.release) {
        return { released: true };
    }

    try {
        return escrow.release(holdId);
    } catch (e) {
        return { released: false, error: e.message };
    }
}

// Storage
const _listings = new Map();  // listingId -> listing
const _bids = new Map();       // bidId -> bid
const _trades = new Map();     // tradeId -> trade
// (pass 99) Ids this process has ever SEEN (hydrated, adopted, or created).
// Append-only today (no market op hard-deletes an id), so these mirror the
// live maps — but they make the merge tombstone-ready BY CONSTRUCTION: the
// moment a delete path lands (drop a listing/bid/trade) it just removes the
// row from the live map and the id stays here, so adopt-unseen can never
// resurrect it from a peer's stale snapshot. Insurance, not dead code.
const _seenListings = new Set();
const _seenBids = new Set();
const _seenTrades = new Set();

/** Mint a trade id that is not already live or remembered in this process. */
function _mintTradeId() {
    let id;
    do {
        id = 'trade_' + crypto.randomBytes(4).toString('hex');
    } while (_trades.has(id) || _seenTrades.has(id));
    return id;
}

const _index = {               // Search index
    byType: new Map(),         // type -> [listingIds]
    byTags: new Map(),         // tag -> [listingIds]
    byAgent: new Map()         // agentId -> [listingIds]
};

// ==================== PERSISTENCE (pass 38 / prd-vant-os Wave 3) ====================
// The knowledge market's ledgers survive restarts. Serialization deltas:
//   - supply: Infinity ⇄ null (JSON has no Infinity; the scarcity opt-out
//     must round-trip or a restored open listing would silently cap at 1)
//   - _reserved: NEVER persists — it is in-flight reserve accounting from
//     the atomic trade path; a crash mid-trade must NOT resurrect a
//     phantom reservation (hydrate resets it to 0; the supply check then
//     reflects only committed trades).
// Persist points: list/bid (creation), trade commit + cancelTrade (the
// settle points AFTER the reserve/rollback dance completes), and
// restoreState (so the horcrux seam keeps disk in sync). Rules live in
// lib/state-store.js (E_STATE_READ on denial, warn+fresh on corruption).
const stateStore = require('./state-store');
const lock = require('./lock');
const MARKET_STATE_FILE = 'state/market.json';

// ==================== (round 47) CORRUPTION IS NOT ABSENCE ================
// A torn state/market.json used to hydrate as an EMPTY market: stats()
// answered {trades:0}, getTrade('t9') answered null and getBids([]) answered
// [] for rows that were still on disk, with only a console warn. On a money
// surface that is the worst answer available — "no such trade" and "I could
// not read the ledger" must never be the same sentence. stateStore.hydrate()
// already names the verdict ('corrupt' | 'unmarked' | 'apply-failed'); this
// module now keeps it and refuses to serve or mutate state it could not read,
// leaving the bytes untouched for inspection. Resolution is the module's own
// clearState() (delete the torn file) or a horcrux restoreState() (wholesale
// replace) — never a silent write over evidence.
const MARKET_CORRUPT_CODE = 'E_MARKET_CORRUPT';
let _hydrateHealth = { corrupt: false, reason: null, error: null };
let _restoreInProgress = false;

function _corruptError(action) {
    const { VantError } = require('./error');
    return new VantError(
        'market state is unreadable (' + _hydrateHealth.reason + '): refusing to ' + action +
        ' from a market that could not be hydrated — inspect ' + MARKET_STATE_FILE +
        ' (bytes are left untouched; recover with market.clearState() or a horcrux restore)',
        { code: MARKET_CORRUPT_CODE, retryable: false, reason: _hydrateHealth.reason, stateFile: MARKET_STATE_FILE });
}

function _assertReadable(what) {
    if (_hydrateHealth.corrupt) throw _corruptError('answer "' + what + '"');
}

function _assertWritable(what) {
    if (_hydrateHealth.corrupt) throw _corruptError('write ' + what);
}

function _noteCorrupt(reason, error) {
    _hydrateHealth = { corrupt: true, reason: reason || 'corrupt', error: error || null };
    try {
        _emit('market:state:corrupt', {
            reason: _hydrateHealth.reason,
            error: _hydrateHealth.error,
            stateFile: MARKET_STATE_FILE
        });
    } catch (e) { /* the event bus is optional in unit tests */ }
}


// (pass 174) TREE TIER — market is the FOURTH live consumer of the state
// spine's tree tier (WIRING.md step ③; trust 172, node-registry 173,
// consensus 174). Listings/bids/trades mirror into one StateTree on
// hydrate and every merged persist; the root hash rides
// state:saved/state:hydrated + audit, so "same market state?" across
// processes is one string comparison. Mirror only — disk state stays in
// state/market.json.
let _tree = null;
function _stateTree() {
    if (!_tree) _tree = new stateStore.StateTree();
    return _tree;
}

/**
 * (round 53) One payload builder for both persist faces: the sanitized market
 * snapshot, in the same shape the JSON mirror has always written.
 */
function _persistPayload() {
    return _jsonSafe({
        listings: _serializeListings(),
        bids: Array.from(_bids.values()),
        trades: Array.from(_trades.values())
    });
}

/**
 * (round 53) The durable face of the same write, with the reason it refused.
 * Used where a caller can report (or await) durability - restoreState's
 * `settled`, and the _persistNow seam. Never throws into a caller.
 */
function _persistDurable() {
    if (_hydrateHealth.corrupt && !_restoreInProgress) throw _corruptError('persist market state');
    return stateStore.persistMergedResult({
        moduleName: 'market',
        stateFile: MARKET_STATE_FILE,
        merge: _applyMarket,
        serialize: _persistPayload,
        tree: _stateTree()
    });
}

/**
 * (round 53) The JSON face of a state row.
 *
 * The JSON file simply omits an undefined field; canonical.encode REFUSES it.
 * A row that came from a restore (or any hot-state field left at undefined)
 * therefore made every market persist refuse at the tree tier - the ledger was
 * memory-only while the JSON mirror looked written and the restore reported
 * success. The encoder's strictness is right for HASHING (a silently dropped
 * value would make two different states hash the same and poison dedupe), so
 * the boundary that owns persistence mirrors JSON semantics instead:
 *   - undefined / function / symbol: absent in an object, null in an array;
 *   - a non-finite number: null (what JSON.stringify writes);
 *   - a non-plain object (Date, Map, Buffer): left ALONE, so canonical still
 *     refuses it loudly rather than coercing a value whose meaning is unclear.
 */
function _jsonSafe(value) {
    if (value === undefined || typeof value === 'function' || typeof value === 'symbol') return undefined;
    if (typeof value === 'number') return Number.isFinite(value) ? value : null;
    if (value === null || typeof value !== 'object') return value; // bigint included: canonical refuses it
    if (Array.isArray(value)) {
        return value.map((item) => {
            const safe = _jsonSafe(item);
            return safe === undefined ? null : safe;
        });
    }
    const proto = Object.getPrototypeOf(value);
    if (proto !== Object.prototype && proto !== null) return value; // canonical refuses it, loudly
    const out = {};
    for (const key of Object.keys(value)) {
        const safe = _jsonSafe(value[key]);
        if (safe !== undefined) out[key] = safe;
    }
    return out;
}

function _serializeListings() {
    return Array.from(_listings.values()).map((l) => {
        const out = { ...l, supply: l.supply === Infinity ? null : l.supply };
        // (live-fire fix) _reserved is a HOT-state field (in-memory reservation
        // counts) — it rode as `_reserved: undefined`, which fine for the
        // JSON file (stringify drops undefined) but POISONED the tree tier:
        // canonical.encode refuses undefined → persistMerged failed, the
        // .state-anchor.jsonl row never landed, and the tier read as
        // 'never anchored'. Omit the key instead — _applyMarket resets it.
        delete out._reserved;
        return out;
    });
}

function _applyMarket(data) {
    if (!data || typeof data !== 'object') return;
    if (Array.isArray(data.listings)) {
        for (const l of data.listings) {
            if (!l || typeof l.id !== 'string' || !l.type) continue;
            if (_listings.has(l.id)) { _seenListings.add(l.id); continue; } // in-memory wins (hot state)
            if (_seenListings.has(l.id)) continue; // seen-but-absent = local delete tombstone — never resurrect
            const restored = { ...l, _reserved: 0 };
            restored.supply = (l.supply === null || l.supply === undefined) ? Infinity : l.supply;
            _listings.set(l.id, restored);
            _seenListings.add(l.id);
            // Rebuild the search index for restored listings
            if (!_index.byType.has(l.type)) _index.byType.set(l.type, []);
            _index.byType.get(l.type).push(l.id);
            if (Array.isArray(l.tags)) {
                for (const tag of l.tags) {
                    if (!_index.byTags.has(tag)) _index.byTags.set(tag, []);
                    _index.byTags.get(tag).push(l.id);
                }
            }
            if (!_index.byAgent.has(l.seller)) _index.byAgent.set(l.seller, []);
            _index.byAgent.get(l.seller).push(l.id);
        }
    }
    if (Array.isArray(data.bids)) {
        for (const b of data.bids) {
            if (!b || typeof b.id !== 'string') continue;
            if (_bids.has(b.id)) { _seenBids.add(b.id); continue; }
            if (_seenBids.has(b.id)) continue; // local delete tombstone
            _bids.set(b.id, b);
            _seenBids.add(b.id);
        }
    }
    if (Array.isArray(data.trades)) {
        for (const t of data.trades) {
            if (!t || typeof t.id !== 'string') continue;
            if (_trades.has(t.id)) { _seenTrades.add(t.id); continue; }
            if (_seenTrades.has(t.id)) continue; // local delete tombstone
            _trades.set(t.id, t);
            _seenTrades.add(t.id);
        }
    }
}

/**
 * (pass 100) Adopt a peer's committed trade count from disk for a listing we
 * already hold. `_applyMarket` skips held listings (in-memory wins), so a
 * peer's committed `trades` never reached us — the scarcity reserve then saw
 * a stale count and two processes could each sell a supply-1 listing.
 * Called under the per-listing trade lock, immediately before the reserve, so
 * the check sees every committed sale.
 */
function _adoptCommittedTrades(listingId) {
    const local = _listings.get(listingId);
    if (!local) return;
    try {
        const { store, file } = stateStore.getStore(MARKET_STATE_FILE);
        if (!store.has(file)) return;
        const disk = JSON.parse(store.read(file));
        if (!disk || !Array.isArray(disk.listings)) return;
        const row = disk.listings.find((l) => l && l.id === listingId);
        if (row && Number.isFinite(row.trades) && row.trades > (local.trades || 0)) {
            local.trades = row.trades;
        }
    } catch (e) { /* best-effort: a read failure degrades to the in-memory count */ }
}

let _marketHydrated = false;
function _hydrate() {
    if (_marketHydrated) return;
    _marketHydrated = true;
    let verdict;
    try {
        verdict = stateStore.hydrate({ moduleName: 'market', stateFile: MARKET_STATE_FILE, apply: _applyMarket, tree: _stateTree() });
    } catch (e) {
        // A DENIED read is a refusal too, not an empty market. hydrate() throws
        // its own typed E_STATE_READ for the capability case; keep that throw,
        // but remember that this process never saw the state (the ensure-
        // nothing-is-written guard still applies to it).
        _marketHydrated = false;
        _noteCorrupt('unreadable', (e && e.message) || 'read failed');
        throw e;
    }
    // `absent` (no file) is a genuinely fresh market and stays that way.
    // `applied:true` is the only verdict that means "this process holds the
    // real rows". `corrupt`/`unmarked`/`apply-failed` all mean a file existed
    // and its content did NOT reach the maps.
    if (verdict && verdict.applied !== true && verdict.reason && verdict.reason !== 'absent') {
        const reason = verdict.reason === 'unmarked' ? 'unmarked' : verdict.reason;
        _noteCorrupt(reason, verdict.error || null);
    }
}

/**
 * (2026-12-04) A write whose failure the CALLER has to know about.
 *
 * _persist() is fire-and-forget, and stateStore.persistMerged can throw (a
 * denied state read, a refused write). Every caller in this file moves money or
 * a reservation BEFORE calling it: a throw therefore reached the caller as an
 * exception, with a real debit or a real escrow hold already in place and no
 * durable row naming it. This answers instead of throwing, so the money paths
 * can decide (and say) what happened.
 */
async function _persistChecked() {
    // (round 55) `persistMerged` is ASYNC: a refused write resolves `false` (or
    // rejects) long after this returned `{ok:true}`, so the money paths declared
    // a settle over a ledger that never landed. Await the same boolean face the
    // fault-injection pins target, and name the refusal from the store's own
    // record (the boolean carries no reason).
    let wrote;
    try {
        wrote = await _persist();
    } catch (e) {
        return { ok: false, error: e.message, code: e.code || 'E_MARKET_PERSIST' };
    }
    if (wrote === true) return { ok: true };
    let reason = null;
    let detail = null;
    try {
        const rows = typeof stateStore.stateRefusals === 'function' ? stateStore.stateRefusals() : [];
        const row = rows.find((r) => r && r.stateFile === MARKET_STATE_FILE);
        if (row) { reason = row.reason || null; detail = row.detail || null; }
    } catch (e) { /* no refusal record: the boolean answer is still a refusal */ }
    return {
        ok: false,
        error: detail || reason || 'state write refused',
        reason,
        code: 'E_MARKET_PERSIST'
    };
}

/**
 * (2026-12-04) Read a trade row AS A PEER PERSISTED IT.
 *
 * _hydrate() is one-shot per process, so a process that hydrated before a peer
 * settled still believes the trade is deliverable - and the settle used to move
 * the money a second time (measured: two children, two settled:true). Adopting
 * the committed row inside the trade lock is the same trick _adoptCommittedTrades
 * already uses for a listing count.
 *
 * @returns {{state:'absent'|'ok'|'unreadable', error?:string}}
 */
function _readCommittedTrade(tradeId) {
    const local = _trades.get(tradeId);
    if (!local) return { state: 'absent' };
    try {
        const { store, file } = stateStore.getStore(MARKET_STATE_FILE);
        if (!store.has(file)) return { state: 'absent' };
        const disk = JSON.parse(store.read(file));
        if (!disk || !Array.isArray(disk.trades)) return { state: 'absent' };
        const row = disk.trades.find((t) => t && t.id === tradeId);
        if (!row) return { state: 'absent' };
        for (const k of ['skillState', 'settledAt', 'settleDecision', 'debit', 'settleIntent',
            'skillPayload', 'skillPayloadHash', 'holdReleased', 'holdReleaseError']) {
            if (row[k] !== undefined) local[k] = row[k];
        }
        return { state: 'ok' };
    } catch (e) {
        // A state read we could not complete is NOT "nothing was settled": the
        // settle paths refuse on this rather than debit against stale memory.
        return { state: 'unreadable', error: e.message };
    }
}

function _persist() {
    // (round 47) Never write over state this process could not read: the merge
    // would start from an empty in-memory market. restoreState() replaces the
    // state wholesale (and clears the verdict), so it is exempt.
    if (_hydrateHealth.corrupt && !_restoreInProgress) throw _corruptError('persist market state');
    // (pass 98) Cross-process merge: re-read the on-disk snapshot and adopt
    // unseen rows before writing the union. (pass 99) Listing/bid/trade ids
    // are append-only TODAY, but _applyMarket now tombstones seen-but-absent
    // ids, so a peer's stale snapshot cannot resurrect anything a future
    // delete path removes.
    // (round 55) RETURN the boolean verdict. `persistMerged` is async, so the
    // caller that cares (_persistChecked) must await it; the fire-and-forget
    // call sites simply ignore the promise, exactly as they ignored the write.
    return stateStore.persistMerged({
        moduleName: 'market',
        stateFile: MARKET_STATE_FILE,
        merge: _applyMarket,
        // (round 53) The whole payload through _jsonSafe: a row carrying
        // undefined used to refuse the tier write while the JSON mirror looked
        // written. The money path's synchronous face stays exactly as it was
        // (the money pins inject a throw here); the durable verdict lives in
        // _persistDurable below.
        serialize: _persistPayload,
        tree: _stateTree()
    });
}

try {
    _hydrate();
} catch (err) {
    if (process.env.VANT_GATE_QUIET !== '1') {
        try { console.warn('[market] Load-time hydration deferred:', (err && err.message) || err); } catch (_) { /* warning must never fail import */ }
    }
}

const crypto = require('crypto');
const hash = require('./hash'); // (Wave U6) payload hashing — ONE hash source only

// (Wave A stage 2, pass 193) Private EventEmitter base RETIRED: every
// market event was already dual-emitted onto the shared bus through _emit()
// above — the instance's .on() surface had zero consumers, so the base
// class was dead weight. All market events ride _emit() → lib/event.js.
class Market {
    constructor(options = {}) {
        this.marketId = 'market_' + crypto.randomBytes(4).toString('hex');
        this.name = options.name || 'Vant Knowledge Market';
        this.fee = options.fee || 0;  // Trade fee (0 = free)

        _emit('market:created', { marketId: this.marketId, name: this.name });
    }

    /**
     * List knowledge or insight for trade
     * SECURITY: VAF → Sandbox → QoS → Governance
     */
    async list(type, data, context = {}) {
        _assertWritable('a listing');
        const { agentId } = context;

        // 1. VAF: Validate input
        const validation = await _validateInput({ type, ...data }, 'market:list');
        if (!validation.valid) {
            _emit('market:blocked', { reason: 'vaf', operation: 'list', error: validation.error });
            return { error: 'Validation failed: ' + validation.error, code: 'VALIDATION_FAILED' };
        }

        // 2. Sandbox: Check capability (safe-by-default)
        const capability = _checkCapabilitySafe('canWrite');
        if (!capability.allowed) {
            _emit('market:blocked', { reason: 'sandbox', operation: 'list' });
            // (round 118) carry the gate's code (a broken sandbox names itself);
            // a plain denial is CAPABILITY_NOT_ALLOWED (403).
            return { error: 'Capability denied', code: capability.code || 'CAPABILITY_NOT_ALLOWED' };
        }

        // 3. QoS: Rate limit
        const rateLimit = _checkRateLimit('market:list:' + (agentId || 'anonymous'), 10);
        if (!rateLimit.allowed) {
            _emit('market:blocked', { reason: 'qos', operation: 'list' });
            return _rateRefusal(rateLimit);
        }

        // 4. Governance: Ethics check
        // (pass 38) Pass the caller's consent context through: the flag was
        // hardcoded `true`, so no caller could ever satisfy the consent gate.
        // (round 108) NAME THE FLAG. The only refusal this gate reaches is the
        // consent check, and the old copy ("Governance: listing not allowed")
        // blamed the module for a field the CALLER left out.
        const gov = _getGovernance();
        if (gov && gov.isAllowed) {
            const consentRequired = context.requiresConsent !== undefined ? context.requiresConsent : true;
            const consentGiven = context.consentGiven === true;
            const allowed = await gov.isAllowed('market:list', {
                requiresConsent: consentRequired,
                consentGiven,
                benefitScore: 0.7
            });
            if (!allowed) {
                if (consentRequired && !consentGiven) {
                    _emit('market:blocked', { reason: 'consent', operation: 'list' });
                    return { error: 'consent flag missing: market_list needs context.consentGiven: true', code: 'E_MARKET_CONSENT' };
                }
                _emit('market:blocked', { reason: 'governance', operation: 'list' });
                return { error: 'Governance: listing not allowed', code: 'PERMISSION_DENIED' };
            }
        }

        // (#333, wave C) a settle contract is a SKILL-surface template. Any
        // other listing type carrying one is refused fail-closed here - the
        // shape gate is generic, the wiring is skill-only.
        let contractValue;
        if (data.contract !== undefined) {
            if (type !== 'skill') {
                return { error: 'a settle contract applies to skill listings only', code: 'E_SKILL_CONTRACT' };
            }
            const shapeBad = _validateSkillContract(data.contract);
            if (shapeBad) return shapeBad;
            contractValue = data.contract;
        }

        const listing = {
            id: 'listing_' + crypto.randomBytes(4).toString('hex'),
            type, // 'knowledge', 'insight', 'memory', 'favor'
            title: data.title,
            // (live-fire fix) summary rides only when given: an undefined
            // value makes the persisted listing non-JSON (canonical.encode
            // refuses undefined) — persist failed and the listing was lost
            // on restart (caught live in cross-process fire). Absent key ≡
            // nowhere (search reads l.summary via optional chaining).
            ...(data.summary !== undefined ? { summary: String(data.summary) } : {}),
            tags: data.tags || [],
            price: data.price || null,  // What they want in return
            // (pass 31, stress A3) Supply: how many trades this listing
            // supports. Default 1 — a listing IS a scarce artifact by
            // default; parallel trades on the last unit race, and the old
            // unbounded default double-sold scarce listings under load.
            // Pass supply: Infinity explicitly for open-ended listings.
            supply: data.supply === Infinity ? Infinity :
                (Number.isFinite(Number(data.supply)) && Number(data.supply) > 0 ? Math.floor(Number(data.supply)) : 1),
            // (round 123) The seller of record falls back to the caller's
            // identity from context (the MCP door and the CLI carry it there);
            // an explicit data.seller still wins for library callers.
            seller: data.seller || agentId || 'anonymous',
            created: Date.now(),
            views: 0,
            trades: 0,
            // (U6.5 productize) Skill-listing fields PERSIST now: payloadKind
            // (delivery validation reads it off the stored listing),
            // capabilityTag + attestation (buyer-visible). The prototype
            // passed them through listingData but list() dropped everything
            // it didn't name — skillStatus reported payloadKind:null and
            // deliverSkill validated against a silent 'text' default.
            ...(data.payloadKind !== undefined ? { payloadKind: String(data.payloadKind) } : {}),
            ...(data.capabilityTag ? { capabilityTag: String(data.capabilityTag) } : {}),
            ...(data.attestation ? { attestation: data.attestation } : {}),
            // (#333, wave C) the vend-able settle contract rides the listing
            // (validated above; persisted so settle's judge is the store).
            ...(contractValue !== undefined ? { contract: contractValue } : {})
        };

        // (pass 40 / agora) Scope: optional, malformed REJECTED (fail-closed).
        // Scoped listings are invisible to non-members in search/get and
        // untradable by them. Persists with the listing (state-store).
        if (data.scope !== undefined) {
            // (census live-fire find) CREATE-PATH VALIDATION: this gate used
            // only normalize()+null-check, but scope's documented rule is
            // "create paths REJECT" (lib/scope isValid). An owner-less object
            // ({visibility:'private'} with no owner field) normalized to
            // {owner:null, visibility:'public'}: a private-intent listing
            // SILENTLY WIDENED to public. isValid() refuses the malformed
            // shape typed (fail-closed); every legit agent/org/dept/team
            // shape still stores exactly as before.
            //
            // (vant#902 review) The refusal NAMES the facts. "Invalid scope"
            // named neither the field nor the value nor the accepted forms, so
            // {visibility:'owner'} and {owner:'team:T1/x'} read identically and
            // neither said which half was wrong. The vocabulary lives in
            // lib/scope (KINDS/VISIBILITIES/parseOwner) and `refusal()` renders
            // it once, so a caller that adds a kind or a tier moves one table.
            const verdict = require('./scope').refusal(data.scope);
            if (!verdict.ok) {
                _emit('market:blocked', { reason: 'scope', operation: 'list', field: verdict.field });
                return {
                    error: verdict.error,
                    code: verdict.code,
                    field: verdict.field,
                    value: verdict.value,
                    accepted: verdict.accepted
                };
            }
            listing.scope = verdict.scope;
        }

        // Store
        _listings.set(listing.id, listing);
        _seenListings.add(listing.id);
        _persist();

        // Index
        if (!_index.byType.has(type)) {
            _index.byType.set(type, []);
        }
        _index.byType.get(type).push(listing.id);

        for (const tag of listing.tags) {
            if (!_index.byTags.has(tag)) {
                _index.byTags.set(tag, []);
            }
            _index.byTags.get(tag).push(listing.id);
        }

        if (!_index.byAgent.has(listing.seller)) {
            _index.byAgent.set(listing.seller, []);
        }
        _index.byAgent.get(listing.seller).push(listing.id);

        _emit('market:listed', { listing });

        return listing;
    }

    /**
     * Bid on knowledge (request something)
     * SECURITY: VAF → QoS → Governance
     */
    async bid(title, data, context = {}) {
        _assertWritable('a bid');
        const { agentId } = context;

        // 1. VAF: Validate input
        const validation = await _validateInput({ title, ...data }, 'market:bid');
        if (!validation.valid) {
            _emit('market:blocked', { reason: 'vaf', operation: 'bid', error: validation.error });
            return { error: 'Validation failed: ' + validation.error, code: 'VALIDATION_FAILED' };
        }

        // 2. QoS: Rate limit
        const rateLimit = _checkRateLimit('market:bid:' + (agentId || 'anonymous'), 5);
        if (!rateLimit.allowed) {
            _emit('market:blocked', { reason: 'qos', operation: 'bid' });
            return _rateRefusal(rateLimit);
        }

        // 3. Governance: Ethics check
        // (pass 38) Same consent passthrough as list(): the flag was
        // hardcoded `true` (ignored the caller's context entirely).
        // (round 108) Same named refusal as list(): the missing caller field
        // is the reason, not the bid policy.
        const gov = _getGovernance();
        if (gov && gov.isAllowed) {
            const consentGiven = context.consentGiven === true;
            const allowed = await gov.isAllowed('market:bid', {
                requiresConsent: true,
                consentGiven,
                benefitScore: 0.6
            });
            if (!allowed) {
                if (!consentGiven) {
                    _emit('market:blocked', { reason: 'consent', operation: 'bid' });
                    return { error: 'consent flag missing: market_bid needs context.consentGiven: true', code: 'E_MARKET_CONSENT' };
                }
                _emit('market:blocked', { reason: 'governance', operation: 'bid' });
                return { error: 'Governance: bid not allowed', code: 'PERMISSION_DENIED' };
            }
        }

        const bid = {
            id: 'bid_' + crypto.randomBytes(4).toString('hex'),
            title,
            // (census live-fire find) the twin of the market.list summary
            // bug this file already fixed: an undefined description made the
            // persisted state non-JSON (canonical.encode refuses undefined),
            // so _persist failed and the WHOLE market map was lost on
            // restart — the disk file never existed after a description-less
            // bid. Absent key = nowhere, exactly like list()'s summary law.
            ...(data.description !== undefined ? { description: String(data.description) } : {}),
            tags: data.tags || [],
            // (census live-fire find, same law) reward was the third
            // undefined-prone field: a reward-less bid re-found the persist
            // failure after the description fix. What they'll give:
            // 'knowledge:xyz' or 'favor:...' — absent key = nowhere.
            ...(data.reward !== undefined ? { reward: String(data.reward) } : {}),
            bidder: data.bidder || 'anonymous',
            created: Date.now(),
            fulfilled: false
        };

        _bids.set(bid.id, bid);
        _seenBids.add(bid.id);
        _persist();

        _emit('market:bid', { bid });

        return bid;
    }

    /**
     * Execute a trade
     * SECURITY: VAF → Sandbox → Escrow → Trust → Governance
     */
    async trade(listingId, buyerId, context = {}) {
        _assertWritable('a trade');
        const { agentId } = context;

        // 1. VAF: Validate input
        const validation = await _validateInput({ listingId, buyerId }, 'market:trade');
        if (!validation.valid) {
            _emit('market:blocked', { reason: 'vaf', operation: 'trade', error: validation.error });
            return { error: 'Validation failed: ' + validation.error, code: 'VALIDATION_FAILED' };
        }

        // 2. Sandbox: Check capability
        const capability = _checkCapability('canTrade');
        if (!capability.allowed) {
            _emit('market:blocked', { reason: 'sandbox', operation: 'trade' });
            // (round 118) same code carry as list's canWrite refusal
            return { error: 'Capability denied', code: capability.code || 'CAPABILITY_NOT_ALLOWED' };
        }

        const listing = _listings.get(listingId);
        if (!listing) {
            return { error: 'Listing not found', code: 'NOT_FOUND' };
        }

        // (pass 40 / agora) Scope gate on trade: a scoped listing is only
        // tradable by its member set (the buyer context carries agentId).
        if (listing.scope && !require('./scope').canAccess(listing, agentId || buyerId)) {
            _emit('market:blocked', { reason: 'scope', operation: 'trade', listingId });
            return { error: 'Scope denied', code: 'E_SCOPE' };
        }

        // (round 20) SELF-TRADE. A seller buying their own listing is a wash
        // trade: it manufactures a settled sale that feeds the reputation
        // ledger while no value changes hands. buySkill() has refused this
        // since QC pass-204 ("the seller buying their own listing is a wash
        // trade"); the generic trade path never did, so `market_trade` was the
        // open door to the same currency. Refuse at the START, before a hold.
        const buyerIdentity = agentId || buyerId;
        if (listing.seller && (buyerIdentity === listing.seller || buyerId === listing.seller)) {
            _emit('market:blocked', { reason: 'self_trade', operation: 'trade', listingId });
            return { error: 'the seller cannot buy their own listing', code: 'E_MARKET_SELF_TRADE' };
        }

        // (pass 101) Pre-flight gates run OUTSIDE any lock: budget, escrow
        // hold, trust, and governance touch the BUYER's budget/reputation and
        // the trade's ethics — never the listing's scarcity accounting — so
        // they need no cross-process serialization and must not lengthen the
        // critical section below. Hoisting the awaits here is what lets the
        // lock (when taken) span a fully synchronous reserve→commit body.

        // 3. Escrow: Budget check + hold funds
        // (pass 83) context.workspace scopes the spend to the buyer's
        // habitat workspace org pool (workspace budgets).
        const budget = await _checkBudget(listing.price || 1, agentId || buyerId, context.workspace);
        if (!budget.allowed) {
            _emit('market:blocked', { reason: 'escrow', operation: 'trade', detail: _budgetRefusalDetail(budget) });
            const budgetDetail = _budgetRefusalDetail(budget);
            return { error: 'Insufficient budget' + (budgetDetail ? ' (' + budgetDetail + ')' : ''), code: (budget && budget.code) || 'BUDGET_INSUFFICIENT' };
        }

        // 3b. Escrow: Hold buyer's funds (atomic commitment). Mint the trade
        // id first and derive the hold id from it: two concurrent trades by
        // the same buyer must not share one escrow hold.
        const tradeId = _mintTradeId();
        const holdId = 'trade:' + tradeId;
        const holdResult = await _holdBudget(holdId, listing.price || 1, agentId || buyerId);
        if (!holdResult.held) {
            _emit('market:blocked', { reason: 'escrow_hold', operation: 'trade', detail: _refusalDetail(holdResult) });
            return { error: 'Could not hold budget: ' + _refusalText(holdResult), code: (holdResult && holdResult.code) || 'E_HOLD_REFUSED' };
        }

        // 4. Trust: Reputation check
        // (#334, wave C) trustMode 'off': no reputation writes or reads on
        // the trade path either (holds, scarcity counts, sweeps unchanged).
        const trust = _getTrust();
        // (round 20) The reputation WRITE moved to the settle body below: it
        // used to run here, BEFORE the governance verdict and before the
        // debit, so a REFUSED trade still paid the seller trust and docked the
        // buyer (measured: 20 governance-refused trades moved the caller
        // 0.5 -> 0.9 and the named victim 0.5 -> 0.3, flipping
        // trust.can(victim,'trade') to false). Reputation is the vote currency,
        // so it may only move for a trade that actually completed.
        const trustWritable = !!(trust && typeof trust.recordTrade === 'function' && _marketTrustMode() !== 'off');
        if (trust && trust.getScore && _marketTrustMode() !== 'off') {
            let sellerTrust;
            let _buyerTrust;
            try {
                sellerTrust = trust.getScore(listing.seller);
                _buyerTrust = trust.getScore(buyerId);
            } catch (e) {
                // (finding, 2026-12-04) The trust ledger refuses to answer (a
                // denied read, never a missing agent - getScore mints the default
                // for those). Refuse the trade AND release the escrow hold: this
                // return sits AFTER the hold, so leaking it here would eat one of
                // escrow.maxHolds and eventually fail every later trade (pass 101's
                // rule, now covering the throw path too).
                _releaseBudget(holdId);
                _emit('market:blocked', { reason: 'trust_unreadable', operation: 'trade' });
                return { error: 'Trust ledger unreadable — trade refused (fail-closed): ' + String((e && e.message) || e).slice(0, 160), code: (e && typeof e.code === 'string' && e.code) || 'STORAGE_ERROR' };
            }

            if (sellerTrust < 0.3) {
                // (pass 101) release the hold — every early return after the
                // hold must not leak a persisted escrow hold (leaks accumulate
                // to escrow.maxHolds and then fail ALL later trades).
                _releaseBudget(holdId);
                _emit('market:blocked', { reason: 'trust', operation: 'trade', sellerTrust });
                return { error: 'Seller trust too low', code: 'PERMISSION_DENIED' };
            }

        }

        // 5. Governance: Final ethics check
        const gov = _getGovernance();
        if (gov && gov.isAllowed) {
            const consentGiven = context.consentGiven === true;
            const allowed = await gov.isAllowed('market:trade', {
                requiresConsent: true,
                consentGiven,
                benefitScore: 0.8
            });
            if (!allowed) {
                // (round 108) Name the missing flag, and release the hold
                // first exactly as the generic refusal does.
                _releaseBudget(holdId);
                if (!consentGiven) {
                    _emit('market:blocked', { reason: 'consent', operation: 'trade' });
                    return { error: 'consent flag missing: market_trade needs context.consentGiven: true', code: 'E_MARKET_CONSENT' };
                }
                _emit('market:blocked', { reason: 'governance', operation: 'trade' });
                return { error: 'Governance: trade not allowed', code: 'PERMISSION_DENIED' };
            }
        }

        // ---- Cross-process critical section (SYNCHRONOUS) ----
        // (pass 31, stress A3) ATOMIC scarcity reserve + (pass 48) escrow
        // debit + settle. (pass 100) added cross-process serialization;
        // (pass 101) restructured so the lock spans ONLY this synchronous
        // body — every await moved above. Reserving and committing the
        // `trades` counter now happen with no interleaving await, so the
        // reservation cannot outlive the lock and a peer always re-reads a
        // settled counter. `_reserved` still covers same-process in-flight
        // reservations (JS single-thread), the file lock covers peers.
        const _commit = () => {
            const scarce = listing.supply !== Infinity;

            // (pass 100) Re-read the committed `trades` counter from disk.
            // Under the per-listing lock (scarce path) this makes the supply
            // check see every peer sale; for open-ended listings it is a
            // best-effort stat refresh (no scarcity to protect).
            _adoptCommittedTrades(listingId);

            if (scarce) {
                const open = listing.supply - listing.trades - (listing._reserved || 0);
                if (open <= 0) {
                    _releaseBudget(holdId);
                    _emit('market:blocked', { reason: 'sold_out', operation: 'trade', listingId });
                    return { error: 'Listing sold out', code: 'CONFLICT' };
                }
                listing._reserved = (listing._reserved || 0) + 1;
            }

            // (pass 48 / next-wave 1) Escrow DEBIT at the settle point. The
            // hold never moved budget (escrow.hold records a condition entry;
            // release deletes it) — trades "paid" nothing, so market credit
            // was reserved, never spent. Debit the buyer now that every gate
            // has passed, mirroring _checkBudget's price normalization:
            // missing/zero price costs the default 1; barter strings carry no
            // escrow cost. recordSpend is instance-level (module exports spin
            // fresh persisted instances per call), so build one here.
            const debitPrice = listing.price || 1;
            const debitIdentity = agentId || buyerId;
            // (pass 83) workspace draw on settle: same scoping as the check.
            const debitWorkspace = context.workspace;
            let debitResult = null;
            if (typeof debitPrice === 'number' && Number.isFinite(debitPrice)) {
                const escrowMod = _getEscrow();
                if (escrowMod) {
                    const escrowInstance = escrowMod.create
                        ? escrowMod.create()
                        : new escrowMod.Escrow();
                    debitResult = escrowInstance.recordSpend(debitIdentity, debitPrice, debitWorkspace ? { workspace: debitWorkspace } : undefined);
                    if (!debitResult || debitResult.recorded !== true) {
                        // Debit refused (runaway guard or budget anomaly):
                        // no partial settlement — unwind reservation + hold.
                        if (scarce) listing._reserved = Math.max(0, (listing._reserved || 0) - 1);
                        _releaseBudget(holdId);
                        _emit('market:blocked', { reason: 'escrow_debit', operation: 'trade', error: debitResult && debitResult.error });
                        return { error: 'Could not debit budget: ' + ((debitResult && debitResult.error) || 'unknown'), code: (debitResult && debitResult.code) || 'E_DEBIT' };
                    }
                }
            }

            const trade = {
                id: tradeId,
                listingId,
                seller: listing.seller,
                buyer: buyerId,
                price: listing.price,
                holdId: holdId,  // Escrow hold ID
                debit: debitResult ? { agent: debitIdentity, amount: debitPrice } : null, // (pass 48) actual escrow debit
                timestamp: Date.now(),
                completed: true  // Trade completed - funds released to seller
            };

            // 6. Escrow: Release held funds to seller
            const releaseResult = _releaseBudget(holdId);

            // Mark listing as traded — consumes the atomic reservation.
            listing.trades++;
            if (scarce) listing._reserved = Math.max(0, (listing._reserved || 0) - 1);

            // (round 20) REPUTATION MOVES ONLY HERE - after every gate passed
            // and the debit was taken. A closed-over `trustWritable` keeps the
            // trustMode 'off' posture and the ledger-unavailable case exactly
            // as they were. A trust failure must not fail a paid trade, so it
            // is reported, never thrown.
            // (round 52) The verdict was discarded too: a trade whose
            // reputation write was refused looked the same as one that landed.
            // The trade still completes (money already moved), but the refusal
            // is on the record and on the event stream.
            if (trustWritable) {
                try {
                    const trustVerdict = trust.recordTrade(listing.seller, buyerId, listing.price);
                    trade.trustPersisted = trustVerdict && typeof trustVerdict.persisted === 'boolean'
                        ? trustVerdict.persisted
                        : null;
                    if (trade.trustPersisted === false) {
                        trade.trustPersistCode = trustVerdict.code || 'E_TRUST_PERSIST_REFUSED';
                        _emit('market:blocked', {
                            reason: 'trust_persist',
                            operation: 'trade',
                            listingId,
                            tradeId: trade.id,
                            code: trade.trustPersistCode,
                            codes: trustVerdict.codes || null
                        });
                    }
                } catch (e) {
                    trade.trustPersisted = false;
                    trade.trustPersistCode = 'E_TRUST_THROW';
                    _emit('market:blocked', { reason: 'trust_write', operation: 'trade', error: String((e && e.message) || e).slice(0, 160) });
                }
            }

            _trades.set(trade.id, trade);
            _seenTrades.add(trade.id);
            _persist();

            _emit('market:trade', { trade, listing, escrowRelease: releaseResult });
            return trade;
        };

        // (pass 101) Open-ended listings have no scarcity to protect: skip
        // the per-listing cross-process lock entirely, so concurrent trades
        // are not serialized. The lock exists ONLY to make the supply check
        // and counter commit atomic across processes.
        if (listing.supply === Infinity) {
            return _commit();
        }

        // (pass 100/101) CROSS-PROCESS scarcity serialization for scarce
        // listings: hold a per-listing lock across the synchronous
        // reserve→commit body. FAIL-CLOSED — if the lock cannot be taken we
        // refuse the trade instead of degrading to unlocked (an unlocked
        // reserve can double-sell a supply-1 listing: the exact pass-100 bug).
        // The buyer's held budget is released on refusal.
        const tradeLock = lock.pathFor('market-trade', listingId);
        const res = await lock.withLock(tradeLock, () => _commit(), { staleMs: 10000, waitMs: 8000, failMode: 'closed' });
        if (res && res.ok === false && res.aborted) {
            _releaseBudget(holdId);
            _emit('market:blocked', { reason: 'trade_lock', operation: 'trade', listingId });
            return { error: 'Listing busy — could not acquire trade lock', code: 'E_TRADE_LOCK' };
        }
        return res;
    }

    /**
     * Search listings
     * (pass 40 / agora) Scoped listings are filtered by the caller's agentId:
     * a scoped listing is visible to its member set only (visibility rules
     * in lib/scope.js); unscoped/legacy listings stay public.
     */
    async search(filters = {}) {
        _assertReadable('market.search');
        let results = Array.from(_listings.values()).filter((l) => {
            if (!l.scope) return true; // legacy/unscoped = public
            return filters.agentId
                ? require('./scope').canAccess(l, filters.agentId)
                : false; // scoped listing, anonymous search = invisible
        });

        if (filters.type) {
            results = results.filter(l => l.type === filters.type);
        }

        if (filters.tags && filters.tags.length > 0) {
            results = results.filter(l =>
                filters.tags.some(t => l.tags.includes(t))
            );
        }

        if (filters.seller) {
            results = results.filter(l => l.seller === filters.seller);
        }

        if (filters.query) {
            const q = filters.query.toLowerCase();
            // (pass 386) a listing may carry no title/summary (mesh-created
            // listings, e.g. crew pins, set neither) — search reads them as
            // empty, never throws on the absent field.
            const has = (v) => typeof v === 'string' && v.toLowerCase().includes(q);
            results = results.filter(l => has(l.title) || has(l.summary));
        }

        // Update views
        for (const listing of results) {
            listing.views++;
        }

        return results;
    }

    /**
     * Get listing by ID
     * (pass 40 / agora) Scoped listings need canAccess; pass options.agentId
     * (second arg, optional). Unscoped listings behave as before.
     */
    get(listingId, options = {}) {
        _assertReadable('market.get');
        const listing = _listings.get(listingId) || null;
        if (!listing) return null;
        if (listing.scope && !require('./scope').canAccess(listing, options.agentId)) {
            return null; // invisible, not 404-vs-403 — scoped means unseen
        }
        return listing;
    }

    /**
     * Get bids
     */
    getBids(filters = {}) {
        _assertReadable('market.getBids');
        let results = Array.from(_bids.values());

        if (filters.fulfilled !== undefined) {
            results = results.filter(b => b.fulfilled === filters.fulfilled);
        }

        if (filters.tags && filters.tags.length > 0) {
            results = results.filter(b =>
                filters.tags.some(t => b.tags.includes(t))
            );
        }

        return results;
    }

    /**
     * Get market stats
     */
    stats(agentId = null) {
        _assertReadable('market.stats');
        // (pass 41 live-fire fix) The byType/byTags indexes expose LISTING IDS
        // — a scoped listing showed up in the tags index of any caller, so
        // "scoped means unseen" leaked through the stats door. Non-member
        // callers get COUNTS ONLY; members (or admin/tool contexts with an
        // agentId that can see the listing) keep the useful index views.
        const scope = require('./scope');
        const canSee = (l) => !l.scope || (agentId && scope.canAccess(l, agentId));
        const visibleListings = [..._listings.values()].filter(canSee);
        const byType = {};
        const byTags = {};
        for (const l of visibleListings) {
            (byType[l.type] = byType[l.type] || []).push(l.id);
            for (const t of l.tags || []) {
                (byTags[t] = byTags[t] || []).push(l.id);
            }
        }
        return {
            listings: _listings.size,
            visible: visibleListings.length,
            bids: _bids.size,
            trades: _trades.size,
            types: byType,
            tags: byTags
        };
    }
    /**
     * Cancel a trade and release escrow hold
     */
    cancelTrade(tradeId, agentId) {
        _assertWritable('a trade cancellation');
        const trade = _trades.get(tradeId);
        if (!trade) {
            return { error: 'Trade not found', code: 'NOT_FOUND' };
        }

        // Only buyer or seller can cancel
        if (trade.buyer !== agentId && trade.seller !== agentId) {
            return { error: 'Not authorized to cancel this trade', code: 'PERMISSION_DENIED' };
        }

        if (trade.completed) {
            return { error: 'Trade already completed', code: 'CONFLICT' };
        }

        // Release escrow hold
        if (trade.holdId) {
            const releaseResult = _releaseBudget(trade.holdId);
            trade.cancelled = true;
            trade.cancelledAt = Date.now();
            _persist();

            _emit('market:trade:cancelled', { trade, escrowRelease: releaseResult });
            return { cancelled: true, trade, escrowRelease: releaseResult };
        }

        return { error: 'No escrow hold to release', code: 'CONFLICT' };
    }

    /**
     * Get trade by ID
     */
    getTrade(tradeId) {
        _assertReadable('market.getTrade');
        return _trades.get(tradeId) || null;
    }

    /**
     * (round 47) The hydration verdict, as data — a caller that must DISPLAY
     * market health can ask without triggering a read that would refuse.
     */
    stateHealth() {
        return { ..._hydrateHealth, stateFile: MARKET_STATE_FILE, code: _hydrateHealth.corrupt ? MARKET_CORRUPT_CODE : null };
    }
}

// Singleton
let _market = null;

function getMarket() {
    _hydrate();
    if (!_market) {
        _market = new Market();
    }
    return _market;
}

// Export both class and singleton methods
// ==================== (Wave U6, prd-universe.md) SKILLS PROTOTYPE ============
// Credentialed marketplace: skills are paid digital labor. Buyers pay
// BEFORE seeing the payload, so the contract is: escrow holds the money,
// delivery must be verifiable, trust punishes mis-delivery. FULL DESIGN:
// labs/prototype-marketplace.md (schema, reputation, delivery contract,
// failure modes). GATE: market.skillsEnabled — OFF by default; every op
// returns typed E_SKILLS_DISABLED when the gate is off (inert, not absent).

const SKILLS_ENABLED_KEY = 'market.skillsEnabled';

function _skillsEnabled() {
    try {
        const config = require('./config');
        if (typeof config.get !== 'function') return false;
        // (U6.5 wiring) Consult BOTH layers: runtime flags/global config AND
        // the current brain's persisted config.json — `vant market skill-gate
        // on` writes the brain config (setConfig, pass-95 precedent), and a
        // brainless get() could not see it (the same gap config's own CLI
        // fixed). Precedence: runtime setFlag > env > brain config > off.
        let v = config.get(SKILLS_ENABLED_KEY);
        if (v === undefined || v === null || v === false) {
            const brainCfg = typeof config._currentBrainName === 'function' ? config._currentBrainName() : null;
            const brainName = brainCfg || process.env.VANT_BRAIN || 'vant';
            v = config.get(SKILLS_ENABLED_KEY, null, { brain: brainName });
        }
        return v === true || v === 'true' || v === 1;
    } catch (e) { return false; }
}
function _skillsDisabled() {
    return { error: 'skills prototype disabled (set ' + SKILLS_ENABLED_KEY + ' true)', code: 'E_SKILLS_DISABLED' };
}

function _validateSkillPayload(payloadKind, payload) {
    // (U6.6 disposition) The KIND check comes first and never inspects the
    // payload — listing-time validation has no payload yet (payloads are
    // validated at delivery), so a listing-time call passes payload=undefined
    // and still reads as a pure kind check. The whole credentialed-execution
    // class ('launch', 'eval', 'exec', anything not text|code) is one
    // documented boundary with one threat model that does not exist; the
    // refusal carries the WHY.
    if (payloadKind !== 'text' && payloadKind !== 'code') {
        return { error: 'unsupported payloadKind ' + JSON.stringify(payloadKind) + ' (supported: text|code; anything executed is a documented boundary — credentialed execution needs a sandboxed eval surface and a threat model that does not exist yet)', code: 'E_SKILL_PAYLOAD_KIND' };
    }
    if (typeof payload === 'undefined') return null; // kind-only probe (listing time)
    if (typeof payload !== 'string' || payload.trim().length === 0) {
        return { error: 'payload must be a non-empty string', code: 'E_SKILL_PAYLOAD' };
    }
    if (payload.length > 65536) {
        return { error: 'payload exceeds 64KB (prototype cap)', code: 'E_SKILL_PAYLOAD' };
    }
    return null;
}

// ==================== (#333/#334, wave C) SETTLE-BY-THE-RECORD ====================
// The Synmergia port review claimed the buyer's confirm hand should not be
// the only verifier a vend can lean on. Three additive seams, no break:
//   1. vend-able settle contracts - a listing may carry a deterministic
//      settle contract whose typed clauses the DELIVERY PROOF must match;
//      the buyer's confirm key only triggers the re-verification, the record
//      decides (a refusal keeps the escrow semantics: the hold releases,
//      no debit, no penalty).
//   2. the settle-verifier seam - a per-trade registered verifier whose
//      deterministic verdict (confirm | release) the settle honors.
//   3. the trust layer as a per-tenant opt-out - the market.trustMode
//      config key (off | record (default) | full) consulted at every
//      trust write/read site inside the market.

function _marketTrustMode() {
    // A stray config must not silently disable the watchdog writes: any
    // non-'off' value reads as 'record' (today 'full' and 'record' behave
    // identically - 'full' is the future seat for score-bearing endpoints).
    try {
        const v = require('./config').get('market.trustMode', 'record');
        return v === 'off' ? 'off' : 'record';
    } catch (e) { return 'record'; }
}

// Template fields only - no free text typed at render time: the contract
// declares TOKENS/BOUNDS the delivered record must match, and the settle
// evaluates them against the proof bytes. Nothing else is accepted.
function _validateSkillContract(contract) {
    if (!contract || typeof contract !== 'object' || Array.isArray(contract)) {
        return { error: 'contract must be a template object', code: 'E_SKILL_CONTRACT' };
    }
    const allowed = ['payloadIncludes', 'payloadLength'];
    for (const k of Object.keys(contract)) {
        if (!allowed.includes(k)) {
            return { error: "contract clause '" + k + "' is not a template field (payloadIncludes | payloadLength)", code: 'E_SKILL_CONTRACT' };
        }
    }
    if (contract.payloadIncludes != null) {
        if (!Array.isArray(contract.payloadIncludes) || contract.payloadIncludes.length === 0
            || contract.payloadIncludes.length > 32
            || !contract.payloadIncludes.every((t) => typeof t === 'string' && t.length > 0 && t.length <= 200)) {
            return { error: 'contract.payloadIncludes must be 1-32 non-empty strings of at most 200 chars', code: 'E_SKILL_CONTRACT' };
        }
    }
    if (contract.payloadLength != null) {
        const L = contract.payloadLength;
        if (typeof L !== 'object' || Array.isArray(L)) {
            return { error: 'contract.payloadLength must be { gte?, lte? } (numbers)', code: 'E_SKILL_CONTRACT' };
        }
        const g = L.gte != null ? Number(L.gte) : null;
        const l = L.lte != null ? Number(L.lte) : null;
        if ((L.gte != null && (!Number.isFinite(g) || g < 0))
            || (L.lte != null && (!Number.isFinite(l) || l < 0))
            || (g != null && l != null && g > l)) {
            return { error: 'contract.payloadLength bounds must be non-negative numbers with gte <= lte', code: 'E_SKILL_CONTRACT' };
        }
    }
    return null;
}

// The deterministic verdict the delivered record earns. The delivered KIND
// is already the listing's payloadKind (delivery validated it) - a contract
// declares content tokens and/or size bounds against the proof bytes.
function _contractVerdict(listing, trade) {
    if (!listing || !listing.contract) return { mode: false };
    const payload = typeof trade.skillPayload === 'string' ? trade.skillPayload : null;
    const c = listing.contract;
    const unmet = [];
    if (c.payloadIncludes) {
        for (const t of c.payloadIncludes) {
            if (payload === null || !payload.includes(String(t))) {
                unmet.push('payloadIncludes:' + String(t).slice(0, 24));
            }
        }
    }
    if (c.payloadLength) {
        const len = payload === null ? null : payload.length;
        if (c.payloadLength.gte != null && (len === null || len < Number(c.payloadLength.gte))) unmet.push('payloadLength.gte');
        if (c.payloadLength.lte != null && (len === null || len > Number(c.payloadLength.lte))) unmet.push('payloadLength.lte');
    }
    return { mode: true, ok: unmet.length === 0, unmet };
}

// The per-trade verifier registry (the seam itself).
const _settleVerifiers = new Map();

function registerSettleVerifier(tradeId, verifier) {
    if (!tradeId || typeof tradeId !== 'string') return { error: 'tradeId required', code: 'E_SKILL_TRADE' };
    if (!verifier || typeof verifier !== 'function') {
        return { error: 'verifier must be a function returning { verdict: "confirm" | "release" }', code: 'E_SKILL_VERIFIER' };
    }
    if (!_trades.get(tradeId)) return { error: 'Trade not found', code: 'E_SKILL_ABSENT' };
    _settleVerifiers.set(tradeId, verifier);
    _emit('market:settle:verifier-registered', { tradeId });
    return { registered: true, tradeId };
}

function clearSettleVerifier(tradeId) {
    if (!tradeId || typeof tradeId !== 'string') return { error: 'tradeId required', code: 'E_SKILL_TRADE' };
    const gone = _settleVerifiers.delete(tradeId);
    return { cleared: gone, tradeId };
}

// (#333, wave C) contractCheck - the deterministic verdict a buyer can READ
// before spending the settle key (evidence, not the decision itself).
function contractCheck(tradeId) {
    if (!tradeId || typeof tradeId !== 'string') return { error: 'tradeId required', code: 'E_SKILL_TRADE' };
    const trade = _trades.get(tradeId);
    if (!trade) return { error: 'Trade not found', code: 'E_SKILL_ABSENT' };
    const listing = _listings.get(trade.listingId);
    const verdict = _contractVerdict(listing, trade);
    if (!verdict.mode) return { mode: false, tradeId };
    return { mode: true, tradeId, ok: verdict.ok, unmet: verdict.unmet };
}

/**
 * (U6.2) listSkill — list a skill listing. Rides market.list's gates by
 * delegating to it, then stamps the skill-specific REQUIRED fields.
 */
async function listSkill(data = {}, context = {}) {
    if (!_skillsEnabled()) return _skillsDisabled();
    const payloadKind = data.payloadKind || 'text';
    // (U6.6 disposition) ANY unsupported payloadKind is refused at listing
    // time — not just 'launch'. The whole class of credentialed/execute
    // kinds (launch, eval, exec, ...) shares one threat model that does
    // not exist; text|code is the complete supported surface. Getting here
    // with anything else is a typed refusal, never accepted-and-ignored.
    const kindCheck = _validateSkillPayload(payloadKind, undefined);
    if (kindCheck) return kindCheck;
    if (!data || !data.title || typeof data.title !== 'string') {
        return { error: 'title required', code: 'E_SKILL_TITLE' };
    }
    if (data.price !== undefined && (typeof data.price !== 'number' || !Number.isFinite(data.price) || data.price < 0)) {
        return { error: 'price must be a non-negative number', code: 'E_SKILL_PRICE' };
    }
    // (#333, wave C) the vend-able settle contract: template-shape gate before
    // anything stores it.
    if (data.contract !== undefined) {
        const contractBad = _validateSkillContract(data.contract);
        if (contractBad) return contractBad;
    }

    const listingData = {
        title: data.title,
        // market.list carries the seller in DATA (seller: data.seller ||
        // 'anonymous') — pass the CONTEXT identity through so skills credit
        // the real seller (reputation + delivery scoping anchor on it).
        seller: context.agentId || context.userId || data.seller || undefined,
        summary: data.description ? String(data.description).slice(0, 300) : '',
        price: typeof data.price === 'number' ? data.price : 1,
        payloadKind,
        capabilityTag: data.capabilityTag || null,
        attestation: data.attestation || null,
        tags: Array.isArray(data.tags) ? data.tags.slice(0, 8) : ['skill'],
        // (QC pass-204 — supply semantics) market.list defaults a listing to
        // supply 1 (a listing IS a scarce artifact). A SKILL is labor — the
        // contract's refute/timeout paths restore supply so the same unit
        // resells, and the settle flow re-delivers per trade — so the DEfault
        // here is unlimited, and scarcity applies ONLY when the seller
        // explicitly passes a finite supply. (QC live-fire caught this: the
        // shill-rep pins listed a re-subscribable service with no supply and
        // my new enforcement refused every buy after the first.)
        supply: data.supply === undefined ? Infinity : data.supply,
        ...(data.contract !== undefined ? { contract: data.contract } : {})
    };
    const market = getMarket();
    // market.list returns the LISTING itself on success (shape: {id, ...},
    // an error envelope on refusal).
    const listing = await market.list('skill', listingData, context);
    if (listing && listing.error) return listing;
    if (!listing || !listing.id) return { error: 'listing create returned no id', code: 'E_SKILL_LISTING' };
    return { listed: true, listingId: listing.id, listing };
}

/**
 * (U6.2) buySkill — buyer opens a delivery trade: escrow hold (NOT a
 * debit yet), trade row skill_pending_delivery. Debit happens ONLY on
 * the buyer's confirm (hold→deliver→release; the pass-48/198 insight).
 */
async function buySkill(listingId, buyerId, context = {}) {
    if (!_skillsEnabled()) return _skillsDisabled();
    if (!listingId || typeof listingId !== 'string') return { error: 'listingId required', code: 'E_SKILL_LISTING' };
    const listing = _listings.get(listingId);
    if (!listing) return { error: 'Listing not found', code: 'E_SKILL_ABSENT' };
    if (listing.type !== 'skill') return { error: 'not a skill listing', code: 'E_SKILL_LISTING' };
    if (!buyerId) return { error: 'buyerId required', code: 'E_SKILL_BUYER' };
    if (listing.revoked) return { error: 'listing revoked — unsold supply cannot sell', code: 'E_SKILL_REVOKED' };

    // (QC pass-204 fix — the self-dealing hole) The seller buying their own
    // listing is a wash trade: it manufactures settled sales that feed
    // _shillResistantReputation AND let the seller refund-poll a buyer trust
    // leg (E_SKILL_NOT_BUYER used to be the ONLY guard, at settle — after
    // the hold + reservation already moved). Refuse at the START, where the
    // listing is the authoritative seller of record.
    const selfSeller = listing.seller || null;
    if (selfSeller && buyerId === selfSeller) {
        return { error: 'the seller cannot buy their own listing', code: 'E_SKILL_SELF_BUY' };
    }

    // (U6.5 productize fix — the double-charge) buySkill previously
    // delegated to market.trade(), whose pass-48 settle path DEBITS AT
    // TRADE TIME — then settleSkill('confirm') debited AGAIN: a buyer paid
    // twice for one skill. The skill flow now implements its own
    // hold-first contract directly (labs/prototype-marketplace.md §3):
    //   buy    → canSpend check + escrow HOLD (an audit entry, no money
    //            moved) + scarcity-reserving trade row 'pending_delivery'
    //   settle → confirm DEBITS + releases the hold; refute releases
    //            the hold ONLY (and restores the reservation).
    // No market.trade call: the debit point belongs to delivery-verified
    // settlement, not to purchase.
    const price = (typeof listing.price === 'number' && Number.isFinite(listing.price)) ? listing.price : 1;
    // (QC pass-204 fix — SCARCITY) buySkill reserved a trade row but never
    // checked the listing's open supply: a supply-1 skill was resellable
    // forever (two buyers held the same scarce unit; settlement then races
    // who owns the deliverable). Mirror the market.trade reserve contract:
    // re-read the committed `trades` counter (peers' settled sales), check
    // open supply, and serialize the reserve→commit through the SAME
    // per-listing trade lock, fail-closed.
    const _reserveAndCommit = () => {
        if (listing.supply !== Infinity) {
            _adoptCommittedTrades(listingId);
            const open = listing.supply - listing.trades - (listing._reserved || 0);
            if (open <= 0) {
                _emit('market:blocked', { reason: 'sold_out', operation: 'skill_buy', listingId });
                return { error: 'skill sold out — no open supply', code: 'E_SKILL_SOLD_OUT' };
            }
            // Reserve synchronously (single-threaded here, lock held).
            listing._reserved = (listing._reserved || 0) + 1;
        }
        return null;
    };
    const budget = await _checkBudget(price, buyerId, context.workspace);
    if (!budget.allowed) {
        const budgetDetail = _budgetRefusalDetail(budget);
        return { error: 'buyer budget cannot cover the price (' + price + ')' + (budgetDetail ? ': ' + budgetDetail : ''), code: 'E_SKILL_BUDGET' };
    }
    // (QC pass-204 fix — HOLD COLLISION) the hold id was
    // 'skill:<listing>:<buyer>' regardless of concurrent opens: a second buy
    // by the same buyer of the SAME listing overwrote the first hold's escrow
    // row, so one release path (settle/refute) in one trade could strand both.
    // Mint the unique trade id BEFORE the hold and derive the hold id from it.
    const tradeId = _mintTradeId();
    const holdId = 'skill:' + tradeId;
    // (QC pass-204 fix — THE AWAIT) lock.withLock returns a PROMISE; the
    // un-awaited IIFE handed the guards a live promise object — truthy,
    // with no .held/.error — so a sold-out envelope skipped every guard
    // and the buy proceeded to trade creation anyway (scarce listings
    // were still double-sellable). Await the IIFE so the guards see the
    // real result (envelope | hold receipt).
    const holdResult = await (async function () {
        if (listing.supply === Infinity) {
            const r = _reserveAndCommit();
            if (r) return r;
            return _holdBudget(holdId, price, buyerId);
        }
        // (round 55) async body: the durable write is awaited before `bought:true`.
        return await lock.withLock(lock.pathFor('market-trade', listingId), async () => {
            const r = _reserveAndCommit();
            if (r) return r;
            return _holdBudget(holdId, price, buyerId);
        }, { staleMs: 10000, waitMs: 8000, failMode: 'closed' });
    })();
    if (holdResult && (holdResult.error || (holdResult.ok === false && holdResult.aborted))) {
        // (QC pass-204 fix) A typed refusal from the reserve/hold body —
        // sold-out or a busy trade lock — must SURFACE, never fall through
        // to trade creation. (The old guard checked `held === false`, but a
        // refusal envelope is truthy with `held` undefined, so a sold-out
        // buy silently proceeded.) Unwind any reservation first.
        if (listing.supply !== Infinity) listing._reserved = Math.max(0, (listing._reserved || 0) - 1);
        if (holdResult.ok === false && holdResult.aborted) {
            _emit('market:blocked', { reason: 'trade_lock', operation: 'skill_buy', listingId });
            return { error: 'listing busy — could not acquire trade lock', code: 'E_SKILL_TRADE_LOCK' };
        }
        return { error: holdResult.error, code: holdResult.code || 'E_SKILL_BUDGET' };
    }
    if (!holdResult || holdResult.held === false) {
        // Unwind the reservation: the hold failed or was refused — never
        // strand a reserve without its hold (the pass-49 leak class).
        if (listing.supply !== Infinity) listing._reserved = Math.max(0, (listing._reserved || 0) - 1);
        return { error: 'could not hold budget: ' + _refusalText(holdResult), code: 'E_SKILL_BUDGET' };
    }

    const trade = {
        id: tradeId,
        listingId,
        seller: listing.seller,
        buyer: buyerId,
        price: listing.price,
        holdId,           // escrow hold (no money moved yet)
        debit: null,      // set ONLY by the buyer's confirm
        timestamp: Date.now(),
        completed: false, // settled != bought; completion is the confirm
        skillState: 'pending_delivery'
    };
    // Commit the atomic reserve into the committed counter (the synchronous
    // `_reserved` unit is exchanged for a permanent `trades` row here — the
    // refute/sweep paths refund the row on release).
    if (listing.supply !== Infinity) {
        listing._reserved = Math.max(0, (listing._reserved || 0) - 1);
        listing.trades = (listing.trades || 0) + 1;
    } else {
        listing.trades = (listing.trades || 0) + 1;
    }
    _trades.set(trade.id, trade);
    _seenTrades.add(trade.id);
    // (2026-12-04) A refused state write here used to THROW with the escrow hold
    // already standing and no trade row the caller could name: the buyer's credit
    // was locked to a trade that did not exist. Undo the hold and the supply
    // reservation and answer, so a failure to remember is not a silent debit.
    const buyWrite = await _persistChecked();
    if (!buyWrite.ok) {
        _trades.delete(trade.id);
        _seenTrades.delete(trade.id);
        _releaseBudget(holdId);
        listing.trades = Math.max(0, (listing.trades || 1) - 1);
        return {
            error: 'buy not recorded — state write refused (' + buyWrite.error + '), escrow hold released, no trade created',
            code: 'E_MARKET_PERSIST',
            holdReleased: true
        };
    }
    _emit('market:skill:bought', { tradeId: trade.id, listingId, buyerId, holdId });
    return { bought: true, tradeId: trade.id, state: 'pending_delivery', escrowHold: holdId };
}

/**
 * (U6.2) deliverSkill — the SELLER delivers the payload: validated
 * against payloadKind, hashed (lib/hash.js), stored WITH the trade.
 * Delivery never blesses an unverified payload (bytes + hash only; the
 * buyer decides confirm/refute).
 */
async function deliverSkill(tradeId, payload, context = {}) {
    if (!_skillsEnabled()) return _skillsDisabled();
    if (!tradeId || typeof tradeId !== 'string') return { error: 'tradeId required', code: 'E_SKILL_TRADE' };
    const trade = _trades.get(tradeId);
    if (!trade) return { error: 'Trade not found', code: 'E_SKILL_ABSENT' };
    if ((trade.skillState || 'pending_delivery') !== 'pending_delivery') {
        return { error: 'trade not awaiting delivery', code: 'E_SKILL_STATE' };
    }
    const agentId = context.agentId || context.userId || null;
    const lockListing = _listings.get(trade.listingId);
    // The seller of record is the LISTING's seller — the trade row's own
    // `seller` field can be 'anonymous' when market.trade() was not handed
    // the identity (skills list with an explicit agentId; the listing is
    // the authoritative who-made-it).
    const _skillSellerId = (lockListing && lockListing.seller) || trade.seller || null;
    // Trade rows carry the buyer as `buyer` (market.trade shape), not buyerId.
    if (agentId && trade.buyer && agentId === trade.buyer) {
        return { error: 'seller-side delivery refused: caller is the buyer', code: 'E_SKILL_NOT_SELLER' };
    }
    const kindCheck = _validateSkillPayload(lockListing ? (lockListing.payloadKind || 'text') : 'text', payload);
    if (kindCheck) return kindCheck;

    trade.skillPayload = payload;
    trade.skillPayloadHash = hash.sha256(payload);
    trade.skillState = 'delivered';
    trade.deliveredAt = Date.now();
    _persist();
    _emit('market:skill:delivered', { tradeId, listingId: trade.listingId, payloadHash: trade.skillPayloadHash });
    return { delivered: true, tradeId, payloadHash: trade.skillPayloadHash };
}

/**
 * (U6.2) settleSkill — buyer confirm or refute (the ONLY release paths;
 * the seller cannot settle their own sale). Confirm DEBITS (escrow
 * real-money semantics) + records the positive trust feed; refute
 * releases the hold with NO debit + records the negative feed.
 */
async function settleSkill(tradeId, decision, context = {}) {
    if (!_skillsEnabled()) return _skillsDisabled();
    if (!tradeId || typeof tradeId !== 'string') return { error: 'tradeId required', code: 'E_SKILL_TRADE' };
    if (decision !== 'confirm' && decision !== 'refute') {
        return { error: "decision must be 'confirm' or 'refute'", code: 'E_SKILL_DECISION' };
    }
    const trade = _trades.get(tradeId);
    if (!trade) return { error: 'Trade not found', code: 'E_SKILL_ABSENT' };
    if (trade.skillState === 'settled' || trade.skillState === 'refuted') {
        return { error: 'trade already settled (' + trade.skillState + ') — double settlement refused', code: 'E_SKILL_ALREADY_SETTLED' };
    }
    if (trade.skillState !== 'delivered' || !trade.skillPayload) {
        return { error: 'no deliverable payload on this trade yet', code: 'E_SKILL_STATE' };
    }
    const agentId = context.agentId || context.userId || null;
    const settleListing = _listings.get(trade.listingId);
    const skillSellerId = (settleListing && settleListing.seller) || trade.seller || null;
    if (agentId && skillSellerId && agentId === skillSellerId) {
        return { error: 'the seller cannot decide their own sale', code: 'E_SKILL_NOT_BUYER' };
    }
    // (QC pass-204 fix — BUYER-ONLY SETTLE) The settle decision moves REAL
    // money (confirm debits) or releases a hold (refute) — it must belong to
    // the BUYER of record, the way delivery belongs to the seller. The old
    // check only excluded the seller: any third party (or an identity-less
    // MCP call) could settle/confirm someone else's trade and steer the
    // debit. With no caller identity, an identity-anchored trade row
    // (skill flow always writes trade.buyer at buy time) still refuses:
    // "who is settling" is unknowable, and an unknowable settle of a real
    // debit is not a settle.
    const tradeBuyerId = trade.buyer || null;
    if (skillSellerId && tradeBuyerId && skillSellerId === tradeBuyerId) {
        // A wash-used trade row (should be impossible to reach via buySkill
        // post-self-buy guard; defense in depth for restored legacy rows).
        return { error: 'trade row is self-dealing (buyer == seller) — settlement refused', code: 'E_SKILL_SELF_DEAL' };
    }
    if (agentId && tradeBuyerId && agentId !== tradeBuyerId) {
        return { error: 'only the buyer of record (' + tradeBuyerId + ') can settle this trade (caller: ' + agentId + ')', code: 'E_SKILL_NOT_BUYER' };
    }
    if (!agentId && tradeBuyerId) {
        return { error: 'settle requires the buyer identity — this trade was bought as ' + tradeBuyerId, code: 'E_SKILL_IDENTITY_REQUIRED' };
    }

    const buyerName = tradeBuyerId || agentId;
    const price = (typeof trade.price === 'number' && Number.isFinite(trade.price)) ? trade.price : 1;
    const trustMod = _getTrust();
    const trustMode = _marketTrustMode();

    // (#333, wave C) CONTRACT MODE - settle judged by the record. The buyer's
    // confirm key triggers the deterministic re-verification; the template
    // clauses must match the delivered proof or the confirm refuses typed.
    // Refute never consults the record: the release path stays the buyer's
    // own hand, exactly as before.
    let contractMode = Boolean(settleListing && settleListing.contract);
    let verifierRuled = false;
    let seamRuledRelease = false;
    if (decision === 'confirm') {
        const contractCheck = _contractVerdict(settleListing, trade);
        if (contractCheck.mode) {
            contractMode = true;
            if (!contractCheck.ok) {
                return {
                    error: 'settle contract unmet - deterministic confirm refused (the record is the judge; refute releases the hold)',
                    code: 'E_SKILL_CONTRACT',
                    unmet: contractCheck.unmet
                };
            }
        }
        verifierRuled = false;
        const verifier = _settleVerifiers.get(tradeId);
        if (verifier) {
            verifierRuled = true;
            let verdict = null;
            try {
                const v = verifier({
                    tradeId,
                    skillState: trade.skillState,
                    payloadHash: trade.skillPayloadHash || null,
                    price,
                    buyer: buyerName
                });
                verdict = (v && (v.verdict === 'confirm' || v.verdict === 'release')) ? v.verdict : null;
            } catch (e) { verdict = null; }
            if (verdict === 'release') {
                // The seam releases; it can never DEBIT after a confirm key.
                seamRuledRelease = true;
                decision = 'refute';
            } else if (verdict !== 'confirm') {
                return { error: 'settle verifier gave no deterministic verdict - settlement withheld', code: 'E_SKILL_VERIFIER' };
            }
        }
    }

    // (2026-12-04) THE MONEY BLOCK, UNDER THE TRADE LOCK, IN TWO PHASES.
    //
    // Three things were true at once before this:
    //   - _persist() was fire-and-forget, so a refused state write reached the
    //     caller as an EXCEPTION after recordSpend had already debited (measured:
    //     available 175 of 200 after the throw) and the durable row still said
    //     'delivered' - a restart could settle the same trade again.
    //   - _releaseBudget()'s answer was dropped, so a refute whose release was
    //     refused still reported {settled:true} and marked the row 'refuted' with
    //     the buyer's credit still held (measured), and a confirm whose release
    //     was refused reported a clean settle with the debit AND the hold both
    //     standing.
    //   - the settle was decided from process memory, so two processes that both
    //     hydrated a delivered trade each settled it (measured: two settled:true).
    //
    // Now: the trade lock serialises settle against buy and against a peer; the
    // peer's committed row is ADOPTED inside it (an unreadable row refuses); the
    // INTENT is made durable before money moves, so a crash mid-settle leaves a
    // durable "someone started this" that a second process refuses to replay;
    // and a final write that fails is reported as uncommitted with the debit
    // named, never as a clean settle.
    let trustError = null;
    // (round 55) async body: both settlement phases await the durable verdict.
    const settleOutcome = await lock.withLock(lock.pathFor('market-trade', tradeId), async () => {
        const adopted = _readCommittedTrade(tradeId);
        if (adopted.state === 'unreadable') {
            return {
                error: 'could not read the committed trade row (' + (adopted.error || 'state read failed') +
                    ') — settlement withheld rather than debited against stale memory',
                code: 'E_SKILL_STATE_UNREADABLE'
            };
        }
        if (trade.skillState === 'settled' || trade.skillState === 'refuted') {
            return { error: 'trade already settled (' + trade.skillState + ') — double settlement refused', code: 'E_SKILL_ALREADY_SETTLED' };
        }
        if (trade.settleIntent) {
            return {
                error: 'a settlement was already started by ' + (trade.settleIntent.by || 'an unnamed caller') +
                    ' at ' + trade.settleIntent.at + ' and never recorded — refusing to move money twice ' +
                    '(reconcile that attempt before settling again)',
                code: 'E_SKILL_SETTLE_UNCOMMITTED',
                debitApplied: trade.settleIntent.debitApplied === true
            };
        }

        // Phase 1: the INTENT is durable before any money moves.
        trade.settleIntent = { decision, by: buyerName, at: Date.now() };
        const intentWrite = await _persistChecked();
        if (!intentWrite.ok) {
            delete trade.settleIntent;
            return {
                error: 'settlement not recorded — state write refused (' + intentWrite.error + '), no money moved',
                code: 'E_MARKET_PERSIST',
                debitApplied: false
            };
        }

        if (decision === 'confirm') {
            // DEBIT — money moves only on buyer confirmation (once).
            const escrowMod = _getEscrow();
            if (escrowMod) {
                let debit = null;
                try {
                    const escrowInstance = escrowMod.create ? escrowMod.create() : new escrowMod.Escrow();
                    debit = escrowInstance.recordSpend(buyerName, price);
                } catch (e) {
                    // recordSpend THROWS on an invalid amount; a settle must answer.
                    debit = { recorded: false, error: e.message, code: e.code };
                }
                if (!debit || debit.recorded !== true) {
                    // Debit refused: the hold stays (no partial settlement), and
                    // the intent is withdrawn so the trade is not half-marked.
                    delete trade.settleIntent;
                    await _persistChecked();
                    return { error: 'could not debit buyer (' + ((debit && debit.error) || 'unknown') + ') — no settlement', code: (debit && debit.code) || 'E_DEBIT' };
                }
                trade.debit = { agent: buyerName, amount: price };
                // The hold is now converted into a real debit — release it, and
                // say so when the release did not happen (the debit is real and
                // the hold is still standing: that is double exposure, not a
                // clean settle).
                const released = _releaseBudget(trade.holdId);
                trade.holdReleased = !!(released && released.released !== false);
                if (!trade.holdReleased) trade.holdReleaseError = (released && released.error) || 'release refused';
            } else {
                trade.holdReleased = true;
            }
            trade.skillState = 'settled';
            trade.settledAt = Date.now();
            trade.settleDecision = 'confirm';
        } else {
            // Refute RELEASES THE HOLD ONLY — no debit ever moved. If the release
            // is refused the hold is STILL LIVE, so the trade is not refuted and
            // its supply is not restored: refusing here leaves the buyer able to
            // retry, instead of reporting a settle over locked credit.
            const released = _releaseBudget(trade.holdId);
            if (!released || released.released === false) {
                delete trade.settleIntent;
                await _persistChecked();
                return {
                    error: 'could not release the escrow hold (' + ((released && released.error) || 'release refused') +
                        ') — trade NOT refuted, the hold is still live',
                    code: 'E_HOLD_RELEASE',
                    holdReleased: false,
                    releaseError: (released && released.error) || 'release refused'
                };
            }
            trade.skillState = 'refuted';
            trade.settledAt = Date.now();
            trade.settleDecision = 'refute';
            trade.holdReleased = true;
            if (settleListing) settleListing.trades = Math.max(0, (settleListing.trades || 1) - 1);
        }

        // Phase 2: the OUTCOME. A failed write here does not undo the money, so
        // it must not read as a clean settle either: keep a durable intent that
        // says what already moved, so a peer refuses instead of replaying it.
        delete trade.settleIntent;
        const finalWrite = await _persistChecked();
        if (!finalWrite.ok) {
            trade.settleIntent = {
                decision,
                by: buyerName,
                at: Date.now(),
                committed: true,
                debitApplied: decision === 'confirm'
            };
            trade.uncommitted = true;
            await _persistChecked();
            return {
                error: 'settlement applied but NOT recorded (' + finalWrite.error + ') — ' +
                    (decision === 'confirm' ? 'the debit is real' : 'the hold was released') +
                    '; reconcile before retrying',
                code: 'E_MARKET_UNCOMMITTED',
                debitApplied: decision === 'confirm',
                holdReleased: trade.holdReleased === true,
                tradeId
            };
        }
        return { settled: true, decision, tradeId, holdReleased: trade.holdReleased !== false };
    }, { staleMs: 10000, waitMs: 8000, failMode: 'closed' });

    if (!settleOutcome || settleOutcome.aborted || settleOutcome.ok === false) {
        return { error: 'trade busy — could not acquire the settlement lock', code: 'E_SKILL_TRADE_LOCK' };
    }
    if (!settleOutcome.settled) return settleOutcome;

    if (settleOutcome.decision === 'confirm') {
        // (U6.3) reputation: positive cooperation record scaled by deal size.
        if (trustMode !== 'off' && trustMod && typeof trustMod.record === 'function' && skillSellerId) {
            try {
                trustMod.record(skillSellerId, 'market_skill_delivery', {
                    positive: true,
                    value: Math.min(0.2, price / 50),
                    note: 'skill settled by buyer',
                    tradeId
                }, { agentId: buyerName });
            } catch (e) { trustError = e.message; }
        }
    } else if (trustMode !== 'off' && !seamRuledRelease && trustMod && typeof trustMod.record === 'function' && skillSellerId) {
        // (U6.3) refute negative feed runs unless the SETTLE VERIFIER ruled
        // the release (the seam's release is not a buyer complaint - a
        // negative feed against the seller would punish a deterministic
        // verdict the buyer's own record called for), and unless trust is off.
        try {
            trustMod.record(skillSellerId, 'market_skill_delivery', {
                positive: false,
                note: 'skill delivery refuted by buyer',
                tradeId
            }, { agentId: buyerName });
        } catch (e) { trustError = e.message; }
    }
    _emit('market:skill:settled', { tradeId, decision: settleOutcome.decision, trustError, holdReleased: settleOutcome.holdReleased });
    // (wave C) trustWritten tells the truth about an ATTEMPT: under 'off'
    // no attempt happened, so it is false, not accidentally-true.
    return {
        settled: true,
        decision: settleOutcome.decision,
        tradeId,
        payloadHash: trade.skillPayloadHash,
        trustWritten: trustMode !== 'off' ? !trustError : false,
        contractMode,
        verifierRuled,
        holdReleased: settleOutcome.holdReleased === true,
        ...(settleOutcome.holdReleased === false ? { holdReleaseError: trade.holdReleaseError } : {})
    };
}

/**
 * (U6.2 aid) skillStatus — buyer-visible pre-trade snapshot: listing
 * health + seller reputation (so reputation is visible BEFORE paying).
 */
async function skillStatus(listingId) {
    if (!_skillsEnabled()) return _skillsDisabled();
    const listing = _listings.get(listingId);
    if (!listing) return { error: 'Listing not found', code: 'E_SKILL_ABSENT' };
    // (#334, wave C) trustMode 'off' hides the reputation READS too: a
    // tenant whose contract forbids reputation surfaces reads null, while
    // holds/trades/sweeps behave identically.
    let sellerRep = null;
    if (_marketTrustMode() !== 'off') {
        try {
            const trustMod = _getTrust();
            const trustInst = trustMod && trustMod.getTrust ? trustMod.getTrust() : null;
            if (trustInst && typeof trustInst.getScore === 'function') sellerRep = trustInst.getScore(listing.seller);
        } catch (e) { sellerRep = null; }
    }
    const awaitingConfirmation = Array.from(_trades.values()).filter(t => t.listingId === listingId && t.skillState === 'delivered').length;
    return {
        listingId,
        title: listing.title,
        description: listing.summary || null,
        price: listing.price || 1,
        payloadKind: listing.payloadKind || null,
        capabilityTag: listing.capabilityTag || null,
        revoked: !!listing.revoked,
        seller: listing.seller,
        sellerReputation: sellerRep,
        awaitingConfirmation,
        // (U6.6) reputation is shill-resistant — surfaced pre-trade.
        reputation: _shillResistantReputation(listing.seller),
        // (#333, wave C) the vend-able settle contract is buyer-visible.
        settleContract: listing.contract || null
    };
}

// ==================== (Wave U6.6) TIMEOUT + EVIDENCE RULES ============
// An unsettled skill trade never resolves on its own: the buyer's escrow
// hold would sit open forever. The playbook said "no automated timeout
// penalty (no evidence)" — the sweep closes that by sweeping ONLY WITH
// typed evidence of what actually happened, never by guessing:
//
//   skillState           age > TTL      resolution
//   -------------------- -------------- -------------------------------
//   pending_delivery     exceeded       hold RELEASED, no debit, supply
//                                       restored, NO trust record — the
//                                       seller may still be slow, that is
//                                       not actionable evidence
//   delivered            exceeded       left ALONE: the buyer owes the
//                                       settle decision; taking it away
//                                       would let ambivalent buyers bury
//                                       confirmations (clock favoring the
//                                       side that never reacts is the
//                                       BLUNT verdict the sweep refuses)
//   settled/refuted      any            left ALONE (terminal)
//
// TTL comes from market.skillsTradeTtlMs (runtime > env alias
// VANT_MARKET_SKILLS_TRADE_TTL_MS > brain config; default 72h). The sweep
// runs ON-DEMAND (explicit call — CLI/MCP/cron `vant market skill-sweep`),
// never a background timer that penalizes a quiet process.
const SKILLS_TTL_KEY = 'market.skillsTradeTtlMs';
function _skillsTtlMs() {
    try {
        const config = require('./config');
        let v = config.get(SKILLS_TTL_KEY);
        if (v === undefined || v === null) {
            const brainName = (typeof config._currentBrainName === 'function' && config._currentBrainName()) || process.env.VANT_BRAIN || 'vant';
            v = config.get(SKILLS_TTL_KEY, null, { brain: brainName });
        }
        const n = typeof v === 'string' ? parseInt(v, 10) : v;
        if (!(typeof n === 'number' && Number.isFinite(n) && n > 0)) return 72 * 60 * 60 * 1000;
        // (QC pass-204 fix) The ENV path clamps in lib/config.js (60s–30d);
        // the brain-config path never did — a 1ms TTL insta-swept fresh
        // trades (a stealth refute). Clamp BOTH paths to the same window.
        return Math.min(Math.max(n, 60 * 1000), 30 * 24 * 60 * 60 * 1000);
    } catch (e) { return 72 * 60 * 60 * 1000; }
}

async function skillSweep(_context = {}) {
    if (!_skillsEnabled()) return _skillsDisabled();
    const ttl = _skillsTtlMs();
    const now = Date.now();
    const expired = [];
    // (2026-12-04) A trade whose hold could NOT be released is not timed out: the
    // escrow still holds the buyer's credit, and marking the row timed_out (and
    // restoring its supply) reported a settled timeout over money still locked.
    const stuck = [];
    for (const trade of _trades.values()) {
        if (trade.skillState !== 'pending_delivery') continue;
        const age = now - (trade.timestamp || 0);
        if (age <= ttl) continue;
        // Same invariants as a refute — but with the seller-side evidence
        // note instead of a buyer accusation. The listing row may already
        // be gone (revoked + pruned); _releaseBudget tolerates a dead id.
        const released = _releaseBudget(trade.holdId);
        if (!released || released.released === false) {
            stuck.push({
                tradeId: trade.id,
                listingId: trade.listingId,
                agedMs: age,
                holdId: trade.holdId,
                reason: (released && released.error) || 'release refused'
            });
            continue;
        }
        const listing = _listings.get(trade.listingId);
        if (listing) listing.trades = Math.max(0, (listing.trades || 1) - 1);
        trade.skillState = 'timed_out';
        trade.settledAt = now;
        trade.settleDecision = 'timeout';
        trade.evidence = { ttlMs: ttl, agedMs: age, stage: 'pending_delivery' };
        expired.push({ tradeId: trade.id, listingId: trade.listingId, agedMs: age, ttlMs: ttl, stage: 'pending_delivery' });
        _emit('market:skill:timeout', expired[expired.length - 1]);
    }
    if (expired.length) await _persistChecked();
    return {
        swept: true,
        ttlMs: ttl,
        timedOut: expired.length,
        trades: expired,
        ...(stuck.length ? { stuck } : {})
    };
}

// ==================== (Wave U6.6) SHILL-RESISTANT REPUTATION ==========
// The U6.3 feed writes one trust record per settle outcome. A shill ring
// defeats a raw sum: one buyer confirms a fake listing twenty times →
// sky-high score. The aggregation here re-computes the seller's market
// reputation FROM THE MARKET'S OWN trade legs with three teeth:
//
//   1. Per-buyer cap: a single buyer contributes at most MIN(3, half the
//      seller's sales) MINIMALLY-WEIGHTED settles — burst-pumping is capped
//      even by a whale who honestly pays.
//   2. Distinct-buyer weighting: score is scaled by distinct/total so a
//      seller needs real, separate counterparties for a high score.
//   3. Concentration flag: one buyer owning MOST of the sales is
//      surfaced to the buyer BEFORE paying (refusals stay invisible in
//      the score — that is the tool's honest "we suspect, cannot prove").
function _shillResistantReputation(sellerId) {
    if (!sellerId) return null;
    const settled = [];
    for (const t of _trades.values()) {
        if (t.listingId == null || t.seller !== sellerId) continue;
        if (t.skillState !== 'settled') continue;
        const listing = _listings.get(t.listingId);
        if (!listing) continue;
        settled.push({ buyer: t.buyer, price: t.price, skillSellerId: (listing && listing.seller) || t.seller });
    }
    // Only settles credited to THIS seller key (the listing's seller) count.
    const mine = settled.filter(s => s.skillSellerId === sellerId);
    const transactions = mine.length;
    if (transactions === 0) return { sellerId, transactions: 0, score: 0, distinctBuyers: 0, shillSuspicion: null };
    const byBuyer = new Map();
    for (const s of mine) {
        const b = s.buyer || 'anonymous';
        byBuyer.set(b, (byBuyer.get(b) || 0) + 1);
    }
    const distinctBuyers = byBuyer.size;
    // Weighted sum: a buyer's pull is capped (per tooth 1) and each unit
    // they do contribute is scaled by distinct/total (tooth 2).
    const cap = Math.min(3, Math.ceil(transactions / 2));
    let weighted = 0;
    const scale = distinctBuyers / transactions;
    for (const [, count] of byBuyer) weighted += Math.min(count, cap) * scale;
    const score = Math.min(1, weighted / transactions);
    // Concentration signal: max share owned by a single buyer.
    let maxCount = 0;
    for (const [, c] of byBuyer) maxCount = Math.max(maxCount, c);
    return {
        sellerId,
        transactions,
        distinctBuyers,
        score: Math.round(score * 1000) / 1000,
        maxBuyerShare: transactions ? Math.round((maxCount / transactions) * 100) / 100 : 0,
        shillSuspicion: maxCount / transactions >= 0.5 && transactions >= 3 ? 'concentrated' : null
    };
}

module.exports = {
    Market,
    getMarket,

    // Convenience methods
    list: (...args) => getMarket().list(...args),
    bid: (...args) => getMarket().bid(...args),
    trade: (...args) => getMarket().trade(...args),
    search: (...args) => getMarket().search(...args),
    get: (...args) => getMarket().get(...args),
    getBids: (...args) => getMarket().getBids(...args),
    getTrade: (...args) => getMarket().getTrade(...args),
    cancelTrade: (...args) => getMarket().cancelTrade(...args),
    stats: (...args) => getMarket().stats(...args),

    // (Wave U6, prd-universe.md) Skills prototype — GATED (market.skillsEnabled):
    listSkill,
    buySkill,
    deliverSkill,
    settleSkill,
    skillStatus,
    skillSweep,
    // (#333/#334, wave C) settle-by-the-record surfaces
    registerSettleVerifier,
    clearSettleVerifier,
    contractCheck,
    SKILLS_ENABLED_KEY,
    SKILLS_TTL_KEY,
    _shillResistantReputation,

    // Multibrain Stack
    getStackMarketStats,
    gatherState,
    restoreState,

    // (pass 38) Persistence seams (tests/ops)
    _persistNow: () => _persistDurable(),
    _resetHydration: () => { _marketHydrated = false; _hydrateHealth = { corrupt: false, reason: null, error: null }; },
    // (round 47) The hydration verdict as data (see the header block).
    stateHealth: () => getMarket().stateHealth(),
    MARKET_CORRUPT_CODE,
    // (pass 99) Test seam: drop a row from the live map WITHOUT clearing its
    // seen-set entry — models the hard-delete path that does not exist yet,
    // so the tombstone-aware merge ("seen-but-absent is never re-adopted")
    // can be regression-locked before the delete lands.
    _deleteForTest: (kind, id) => {
        if (kind === 'listing') {
            const l = _listings.get(id);
            if (l) {
                const t = _index.byType.get(l.type); if (t) _index.byType.set(l.type, t.filter((x) => x !== id));
                for (const tag of (l.tags || [])) { const a = _index.byTags.get(tag); if (a) _index.byTags.set(tag, a.filter((x) => x !== id)); }
                const ag = _index.byAgent.get(l.seller); if (ag) _index.byAgent.set(l.seller, ag.filter((x) => x !== id));
            }
            _listings.delete(id);
        } else if (kind === 'bid') { _bids.delete(id); }
        else if (kind === 'trade') { _trades.delete(id); }
        return true;
    },
    clearState: () => {
        // (round 14b) memory follows the disk verdict (see trust.clearState)
        const v = stateStore.clearVerdict(MARKET_STATE_FILE);
        if (!v.ok) return false;
        _listings.clear(); _bids.clear(); _trades.clear();
        _seenListings.clear(); _seenBids.clear(); _seenTrades.clear();
        _index.byType.clear(); _index.byTags.clear(); _index.byAgent.clear();
        _tree = null; _marketHydrated = true;
        _hydrateHealth = { corrupt: false, reason: null, error: null };
        return true;
    },
    // (pass 174) Tree-tier seams (mirror of trust/registry/consensus): root
    // hash of the live mirror (null before first touch).
    _treeRoot: () => (_tree ? _tree.rootHash() : null),
    _stateTree,
    _stateFile: MARKET_STATE_FILE,
};

// ==================== MULTIBRAIN STACK SUPPORT ====================

function _emptyStackMarketStats() {
    return { listings: 0, visible: 0, bids: 0, trades: 0, types: {}, tags: {} };
}

/** Pure stats over one persisted market snapshot; same shape as Market#stats(). */
function _stackMarketStatsFromData(data) {
    const listings = new Map();
    for (const row of Array.isArray(data && data.listings) ? data.listings : []) {
        if (!row || typeof row.id !== 'string' || !row.type || listings.has(row.id)) continue;
        listings.set(row.id, row);
    }
    const bids = new Set();
    for (const row of Array.isArray(data && data.bids) ? data.bids : []) {
        if (row && typeof row.id === 'string') bids.add(row.id);
    }
    const trades = new Set();
    for (const row of Array.isArray(data && data.trades) ? data.trades : []) {
        if (row && typeof row.id === 'string') trades.add(row.id);
    }
    // Stack stats are anonymous (stats() called with no agent), so scoped
    // listings count in the total but stay out of the visible index views.
    const visible = [];
    for (const listing of listings.values()) {
        if (!listing.scope) visible.push(listing);
    }
    const types = {};
    const tags = {};
    for (const listing of visible) {
        (types[listing.type] = types[listing.type] || []).push(listing.id);
        for (const tag of listing.tags || []) {
            (tags[tag] = tags[tag] || []).push(listing.id);
        }
    }
    return {
        listings: listings.size,
        visible: visible.length,
        bids: bids.size,
        trades: trades.size,
        types,
        tags
    };
}

/**
 * Get market stats from all brains in the stack. The active brain keeps its
 * in-memory view; every other brain is read from its own persisted snapshot
 * inside withActiveBrain() so pushBrain()/removeBrain() side effects (and the
 * current-brain-only singleton maps) cannot leak across rows.
 * @returns {Object} Combined market info
 */
function getStackMarketStats() {
    const brain = require('./brain');
    const stack = brain.getStack();
    const activeBrain = brain.currentBrain();
    const stateStore = require('./state-store');
    const results = {
        source: 'stack',
        brains: stack,
        byBrain: {}
    };

    for (const brainName of stack) {
        try {
            results.byBrain[brainName] = brain.withActiveBrain(brainName, () => {
                if (brainName === activeBrain) return getMarket().stats();
                const { store, file } = stateStore.getStore(MARKET_STATE_FILE, brainName);
                let raw;
                try {
                    raw = store.read(file);
                } catch (e) {
                    throw new (require('./error').VantError)('market state unreadable: ' + ((e && e.message) || e), { code: MARKET_CORRUPT_CODE });
                }
                if (raw === null || raw === undefined) return _emptyStackMarketStats();
                let data;
                try {
                    data = JSON.parse(raw);
                } catch (e) {
                    throw new (require('./error').VantError)('market state corrupt: ' + e.message, { code: MARKET_CORRUPT_CODE });
                }
                if (!data || typeof data !== 'object') throw new (require('./error').VantError)('market state corrupt', { code: MARKET_CORRUPT_CODE });
                if (data.kind && data.kind !== 'vant-protocol-state') {
                    throw new (require('./error').VantError)('market state unmarked', { code: MARKET_CORRUPT_CODE });
                }
                return _stackMarketStatsFromData(data);
            });
        } catch (e) {
            results.byBrain[brainName] = { error: e.message };
        }
    }

    return results;
}

// ==================== HORCRUX GATHER/RESTORE ====================
function gatherState() {
    return {
        listings: Array.from(_listings.entries()),
        bids: Array.from(_bids.entries()),
        trades: Array.from(_trades.entries()),
        count: _listings.size,
        gatheredAt: Date.now()
    };
}
function restoreState(data) {
    // (round 51) An absent or unusable snapshot cleared every ledger and then
    // answered `restored:true` - a wipe reported as a restore. Validate first.
    if (!data || typeof data !== 'object') {
        return { restored: false, installed: 0, reason: 'no_data', invalid: false };
    }
    const usable = Array.isArray(data.listings) || Array.isArray(data.bids) || Array.isArray(data.trades);
    if (!usable) {
        return { restored: false, installed: 0, reason: 'invalid_payload', invalid: true };
    }
    _listings.clear();
    _bids.clear();
    _trades.clear();
    // (pass 99) Wholesale horcrux restore replaces state — drop tombstones
    // with it and re-mark everything the restore installs as seen.
    _seenListings.clear();
    _seenBids.clear();
    _seenTrades.clear();
    let installed = 0;
    const refused = [];
    if (Array.isArray(data.listings)) {
        for (const entry of data.listings) {
            if (!Array.isArray(entry) || entry.length !== 2) { refused.push('listings'); continue; }
            const [id, listing] = entry;
            _listings.set(id, { ...listing, _reserved: 0 });
            _seenListings.add(id);
            installed++;
        }
    }
    if (Array.isArray(data.bids)) {
        for (const entry of data.bids) {
            if (!Array.isArray(entry) || entry.length !== 2) { refused.push('bids'); continue; }
            const [id, bid] = entry;
            _bids.set(id, bid);
            _seenBids.add(id);
            installed++;
        }
    }
    if (Array.isArray(data.trades)) {
        for (const entry of data.trades) {
            if (!Array.isArray(entry) || entry.length !== 2) { refused.push('trades'); continue; }
            const [id, trade] = entry;
            _trades.set(id, trade);
            _seenTrades.add(id);
            installed++;
        }
    }
    // (round 47) A horcrux restore REPLACES the state wholesale, so it is the
    // documented way out of a corrupt local ledger: it must not be blocked by
    // the read verdict, and once it lands the verdict describes a state that no
    // longer exists.
    _restoreInProgress = true;
    let write = null;
    try {
        write = _persistDurable();
    } finally {
        _restoreInProgress = false;
    }
    _hydrateHealth = { corrupt: false, reason: null, error: null };
    const verdict = {
        restored: installed > 0,
        installed,
        listings: _listings.size,
        bids: _bids.size,
        trades: _trades.size,
        // (round 54) `cleared` used to be `true` here while the persist's
        // cross-process merge re-adopted the disk rows the clear had just
        // removed (measured: `cleared:true` next to `listings:2`). Whether the
        // clear stuck is only knowable after the merge, so the sync face says
        // `pending` and `settled.cleared`/`adoptedFromDisk` carry the truth.
        cleared: 'pending',
        reason: installed > 0 ? undefined : 'empty_snapshot',
        refused: refused.length ? refused : undefined,
        // The durable half cannot be known synchronously (the write is async),
        // so the sync face says `queued` - the registry precedent - instead of
        // leaving a caller to assume it landed.
        persisted: 'queued'
    };
    // (round 53/54) The durable half, for an async caller: `restored` says rows
    // entered memory, `settled.persisted` says the ledger reached disk, and
    // `settled.cleared`/`adoptedFromDisk` say whether the replace actually
    // stuck (a peer's row adopted by the merge is reported, not hidden).
    if (write && typeof write.then === 'function') {
        verdict.settled = write
            .then((v) => {
                const live = _listings.size + _bids.size + _trades.size;
                const adopted = live - installed;
                return {
                    persisted: !!(v && v.ok),
                    reason: (v && v.reason) || null,
                    detail: (v && v.detail) || null,
                    listings: _listings.size,
                    bids: _bids.size,
                    trades: _trades.size,
                    adoptedFromDisk: adopted > 0 ? adopted : 0,
                    cleared: adopted <= 0
                };
            })
            .catch((e) => ({
                persisted: false,
                reason: (e && (e.code || e.message)) || 'persist_failed',
                detail: null,
                listings: _listings.size,
                bids: _bids.size,
                trades: _trades.size,
                adoptedFromDisk: 0,
                cleared: false
            }));
    }
    return verdict;
}
