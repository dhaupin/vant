/**
 * Vant Escrow Layer (v0.8.6)
 * WITH EVENT EMISSIONS - budget/approval operations emit globally
 *
 * Budget tracking, condition holds, approvals, circuit breakers
 * Final validation gate before cluster execution
 *
 * Usage:
 *   const { Escrow } = require('./escrow');
 *   const escrow = new Escrow();
 *
 *   // Budget check
 *   escrow.canSpend('agent-1', 100);
 *
 *   // Hold until condition (2-arg: holdId + the condition itself)
 *   escrow.hold('task-1', condition);
 *
 *   // Approval gate
 *   escrow.requestApproval('delete', 'Delete all data');
 *
 *   // Circuit breaker
 *   escrow.isOpen('payment-svc');
 *
 *   // Execute with checks
 *   escrow.beforeExecute({ agentId: 'agent-1', operation: 'read', cost: 5, service: 'db' });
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

// ==================== CONFIG + STORAGE ====================
const _fs = require('fs');
const { numOr } = require('./num');
// (pass 251, issue #204) the module used a BARE `crypto` below — in a
// fresh runtime that resolves to Node's webcrypto global, which has no
// .randomBytes, so requestApproval crashed standalone. Bind it honestly.
const _crypto = require('crypto');
const path = require('path');
// execute() throws coded VantErrors on a denial; the module never bound
// `errors`, so every refusal surfaced as a ReferenceError instead.
const errors = require('./error');
// K3 wiring (labs/prd-kernel.md §3, escrow row): the portable kernel core has
// ZERO vant-internal imports — consumers wire it in from OUTSIDE the core
// file, the same one-way-boundary discipline web/ follows. No cycle: the
// kernel requires nothing of ours.
const kernel = require('./kernel');

let _config = null;
function _getConfig() {
    if (!_config) {
        try { _config = require('./config'); } catch (e) { _config = null; }
    }
    return _config;
}

// (pass 28) brain-scoped store is THE default (O-7 follow-up): escrow
// budgets live in the models tree — gathered, committed, horcrux-
// transported with the brain. The explicit escrow.store config override is
// the only alternative; the old .agent_tmp fallback is GONE.
function _getStorePath() {
    const cfg = _getConfig();
    if (cfg && cfg.get) {
        const override = cfg.get('escrow.store', null);
        if (override) return override;
    }
    // (pass 53 / two-install isolation) Same seam as teams.js: resolve the
    // brain through state-store (VANT_BRAIN env > currentBrain) so escrow
    // budgets land in the SAME brain as the protocol state.
    let brainName = 'vant';
    try {
        const stateStore = require('./state-store');
        brainName = stateStore.currentBrain();
    } catch (e) {
        const brainMod = require('./brain');
        brainName = brainMod.getCurrentBrain ? brainMod.getCurrentBrain() : 'vant';
    }
    if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(brainName)) {
        throw new (require('./error').VantError)('escrow: unusable current brain name: ' + JSON.stringify(brainName), { code: (require('./error').CODES.VAF_INPUT_INVALID) });
    }
    return 'models/private/' + brainName + '/orgchart/escrow.json';
}

// ==================== THE CLOCK GUARD ON EXPIRY (vant#637) ================
// Four escrow decisions compare a wall reading with a stored deadline: a hold
// is live while `now < timeout`, the load-time prune deletes holds whose
// timeout has passed, an approval window is live while `createdAt + ttl` has
// not passed, and the runaway window drops spends older than its cutoff. Each
// one inverts silently when the wall clock moves: a FORWARD step voids a live
// hold and a live approval, and a BACKWARD step re-admits an approval that had
// expired. They ask `clock-guard` before they answer, and while the clock is
// untrusted they REFUSE with the guard's own code instead of guessing.
//
// The guard is created lazily and re-created when the clock SOURCE changes, so
// a test that installs `clock.fake()` gets a fresh baseline instead of a
// one-hour apparent jump on its first decision.
let _expiryClockGuard = null;
let _expiryClockGuardSource = null;
let _expiryClockRefusals = 0;

function _expiryClockTrust(decision) {
    const clock = require('./clock');
    const clockGuard = require('./clock-guard');
    const src = clock.source();
    if (!_expiryClockGuard || src !== _expiryClockGuardSource) {
        _expiryClockGuard = clockGuard.createGuard();
        _expiryClockGuardSource = src;
    }
    try {
        _expiryClockGuard.assertTrusted(decision);
        return { trusted: true };
    } catch (e) {
        return { trusted: false, code: e.code, message: e.message, details: e.details || {} };
    }
}

/** The typed refusal, built from the guard's own verdict. Never a new code. */
function _expiryClockRefusal(decision, verdict) {
    _expiryClockRefusals++;
    const VantError = require('./error').VantError;
    return new VantError(
        verdict.message || ('escrow: refusing ' + decision + ' - the wall clock moved'),
        { code: verdict.code || 'E_CLOCK_UNTRUSTED', retryable: false, details: verdict.details }
    );
}

// (vant#639) THE MONOTONIC HALF OF A HOLD.
//
// A hold's expiry is a DURATION, and a duration read from the wall clock is a
// duration a `settimeofday` can change. Each hold therefore carries a second,
// monotonic deadline alongside its absolute one. The monotonic reading cannot
// survive a process restart (its origin is arbitrary and per process), so the
// pair is stamped with a per-process epoch: a row written by THIS process is
// readable against this process's monotonic origin, and a row written by any
// other process (or by an older binary) is not - that row falls back to the
// absolute expiry plus the `createdWall` cross-check. Stamping an origin we
// cannot vouch for would be worse than not having one: a mono offset from
// another process is a number that means nothing here.
//
// The epoch also moves when the injectable clock SOURCE changes: a fake clock
// starts its monotonic counter at zero, so a row stamped against the real
// performance.now() origin must not be read as a tiny deadline under the fake
// source (or the reverse).
let _monoSource = null;
let _monoEpoch = null;
function _currentMonoEpoch() {
    const clock = require('./clock');
    const src = clock.source();
    if (_monoEpoch === null || src !== _monoSource) {
        _monoSource = src;
        _monoEpoch = _crypto.randomBytes(8).toString('hex');
    }
    return _monoEpoch;
}

/** Holds already reported as inconsistent for a given jump, so one event names
 *  one fact instead of one event per check. */
const _reportedInconsistent = new Set();

/** Test seam: drop the guard so the next decision takes a fresh baseline. */
function _resetEscrowClockGuard() {
    _expiryClockGuard = null;
    _expiryClockGuardSource = null;
    _reportedInconsistent.clear();
}

/** How many escrow expiry decisions were refused because the clock was untrusted. */
// (T1024) `_spendHistory` is keyed by agent id and NOTHING ever removed a
// key: an id whose rows had all aged out stayed resident forever, so a process
// that saw many agents grew the table for its whole life. An empty window
// carries no information, so the row goes - and because a burst of fresh ids
// would otherwise slip under the age sweep, the table also has a ceiling,
// dropped oldest-first (Map insertion order).
const SPEND_HISTORY_MAX_AGENTS = 5000;

function _sweepSpendHistory(now, cutoff) {
    if (_spendHistory.size <= 1) return;
    for (const [id, rows] of _spendHistory) {
        if (!rows.length || rows[rows.length - 1].mono <= cutoff) _spendHistory.delete(id);
    }
    while (_spendHistory.size > SPEND_HISTORY_MAX_AGENTS) {
        const oldest = _spendHistory.keys().next();
        if (oldest.done) break;
        _spendHistory.delete(oldest.value);
    }
}

/**
 * (T1024) The spend-rate table's shape: one row per agent that spent inside
 * the hourly window. A row with an empty window is released, so this count
 * tracks ACTIVE spenders rather than every id that ever spent.
 */
function spendHistoryStats() {
    let entries = 0;
    for (const rows of _spendHistory.values()) entries += rows.length;
    return { agents: _spendHistory.size, entries };
}

function clockRefusals() {
    return _expiryClockRefusals;
}

// ==================== RUNAWAY PROTECTION ====================
// Track spend rate to detect infinite loops
const _spendHistory = new Map();  // agentId -> [{timestamp (wall), mono, amount}]

// Load from config if available. (T1205-VANT-Z1KKV) Config reads can be
// refused while the standalone sandbox is untouched; module load must not
// throw before boot configures capabilities, so each read falls back to its
// documented default and the value is resolved lazily on first use.
function _getRunawayConfig() {
    const cfg = _getConfig();
    const num = (key, fallback) => {
        if (!cfg || typeof cfg.get !== 'function') return fallback;
        try {
            const parsed = parseInt(cfg.get(key, String(fallback)), 10);
            return Number.isFinite(parsed) ? parsed : fallback;
        } catch (e) {
            return fallback;
        }
    };
    return {
        maxSpendsPerWindow: num('escrow.runaway.maxPerMinute', 30),
        windowMs: 60000,
        maxSpendsPerHour: num('escrow.runaway.maxPerHour', 1000),
        hourlyWindowMs: 3600000,
        alertThreshold: num('escrow.runaway.alertThreshold', 20)
    };
}

let _runawayConfig = null;
function _getRunawayConfigCached() {
    if (!_runawayConfig) _runawayConfig = _getRunawayConfig();
    return _runawayConfig;
}

/** (audit R6-4) A budget amount is a NUMBER — positive and finite. Anything
 * else is a typed refusal, never a silent ledger mutation. Before this gate:
 * a NEGATIVE amount DECREMENTED `spent` and re-derived `available =
 * max(0, limit - spent)` WITHOUT an upper clamp, so a negative spend minted
 * budget past the limit — free credits in the money seam; a NaN poisoned
 * the row permanently (every later comparison false). Same gate on refund
 * (nonnegative; 0 is a legal no-op). */
function _validSpendAmount(amount) {
    return typeof amount === 'number' && Number.isFinite(amount);
}

/**
 * (round 23) A budget row's numbers as the ledger must see them.
 *
 * The `spent + amount > limit` invariant is a NUMERIC comparison, and every
 * comparison against NaN is FALSE - so an un-coerced operand is a fail-OPEN
 * hole, not a strict one. A hydrated row missing `spent` (hand-edited, older
 * schema, truncated-then-merged) made `undefined + amount` NaN, walked the
 * debit straight through the guard that exists to stop it, and left both
 * `spent` and `available` NaN (every later canSpend false, "NaN available").
 * One rule, used by every debit path: a non-finite field is 0 - which fails
 * CLOSED for `limit` (an unknown cap buys nothing) and starts `spent` at
 * zero rather than poisoning it.
 */
function _budgetNumbers(row) {
    const num = (v) => (Number.isFinite(Number(v)) && Number(v) >= 0 ? Number(v) : 0);
    const spent = num(row && row.spent);
    const limit = num(row && row.limit);
    return { spent, limit, available: Math.max(0, limit - spent) };
}

// (round 36) A malformed budget row was only NAMED on the bus. The event has
// no subscriber and leaves no durable trace, so a short-lived CLI could hydrate
// a broken row, refuse the spend, exit - and nothing recorded that it happened;
// `vant health` was the only place it could ever be seen. The audit ledger is
// the house's durable trail (hash-chained, capped, rotated), so the fact is
// written there too. De-duplicated per (identity, field) PER PROCESS: a spend
// loop against a broken row must not grow the ledger by one entry per attempt.
const _malformedLogged = new Set();
const MALFORMED_LOG_CAP = 500;

function _recordMalformedBudget(key, problems, numbers) {
    let audit = null;
    try { audit = require('./audit'); } catch (e) { return; }
    if (!audit || typeof audit.log !== 'function') return;
    for (const field of problems) {
        const dedupe = String(key) + ':' + field;
        if (_malformedLogged.has(dedupe)) continue;
        if (_malformedLogged.size >= MALFORMED_LOG_CAP) return;
        try {
            audit.log('escrow:budget:malformed', {
                key: String(key),
                field,
                problems,
                spent: numbers.spent,
                limit: numbers.limit,
                timestamp: Date.now()
            });
            _malformedLogged.add(dedupe);
        } catch (e) {
            // The REFUSAL is the important half; a ledger that cannot be
            // written (read-only brain, capability deny, capped disk) must not
            // turn a malformed-row detection into a crash. The bus event was
            // already emitted above, so the signal is degraded, never lost
            // silently by this catch alone.
            return;
        }
    }
}

/** (round 23) Normalise ONE hydrated row in place of trusting it verbatim.
 * `available` is DERIVED (limit - spent); a stored value is never trusted.
 * A malformed row is NAMED (never silently zeroed into a usable identity). */
function _normaliseBudgetRow(key, row) {
    const out = (row && typeof row === 'object') ? Object.assign({}, row) : {};
    const numbers = _budgetNumbers(out);
    const problems = [];
    if (!row || typeof row !== 'object') problems.push('not_an_object');
    else {
        if (!Number.isFinite(Number(out.spent))) problems.push('spent');
        if (!Number.isFinite(Number(out.limit))) problems.push('limit');
    }
    out.spent = numbers.spent;
    out.limit = numbers.limit;
    out.available = numbers.available;
    if (problems.length) {
        _emit('escrow:budget:malformed', {
            key: String(key),
            problems,
            spent: out.spent,
            limit: out.limit,
            timestamp: Date.now()
        });
        // (round 36) durable trace, once per (identity, field) per process
        _recordMalformedBudget(key, problems, numbers);
    }
    return out;
}

/** (2026-12-04 hold truth) What a hold's `amount` IS, since the module can only
 * adjudicate one of the three kinds it sees in the tree:
 *
 *   'none'    no amount at all - a plain condition hold (settlement's
 *             spend-then-hold, mcp's work hold). Legal.
 *   'credit'  a finite nonnegative number - the reservation unit a spend is.
 *             0 is a legal no-op reservation. Legal.
 *   'asset'   a non-empty string: the market's barter convention (a listing
 *             priced 'favor:review' is paid in kind, never in credit). Legal,
 *             and LABELLED so nothing downstream mistakes it for credit.
 *   'invalid' a number that cannot be a reservation (-5, NaN, Infinity), an
 *             empty/whitespace string, or any other type. Refused.
 *
 * Before this gate every one of those was accepted silently, including NaN and
 * a negative amount, and a caller compared the result against a price. */
function _holdAmountKind(condition) {
    if (!condition || typeof condition !== 'object' || condition.amount === undefined) return 'none';
    const amount = condition.amount;
    if (typeof amount === 'number') return (_validSpendAmount(amount) && amount >= 0) ? 'credit' : 'invalid';
    if (typeof amount === 'string') return amount.trim().length ? 'asset' : 'invalid';
    return 'invalid';
}

/** Who a hold belongs to, when it says. */
function _holdOwner(condition) {
    if (!condition || typeof condition !== 'object') return null;
    const who = condition.agent || condition.owner || null;
    return typeof who === 'string' && who.length ? who : null;
}
function amountRefusal(what, amount) {
    return new (require('./error').VantError)(
        'escrow.' + what + ' needs a finite number amount (nonnegative for refund, strictly positive for spend): got ' + (typeof amount === 'number' ? String(amount) : typeof amount),
        { code: (require('./error').CODES.VAF_INPUT_INVALID), retryable: false }
    );
}

/**
 * Check for runaway spending (loop detection)
 */
function _checkRunaway(agentId, amount) {
    // A spend-rate window is a freshness decision: a forward step drops every
    // recent spend out of the window and a flood is admitted. Refuse, do not
    // answer, while the clock is untrusted.
    const trust = _expiryClockTrust('a spend-rate window check');
    if (!trust.trusted) throw _expiryClockRefusal('a spend-rate window check', trust);
    const clock = require('./clock');
    const wallNow = clock.nowWall();
    const monoNow = clock.nowMono();

    // Initialize history if needed
    if (!_spendHistory.has(agentId)) {
        _spendHistory.set(agentId, []);
    }

    const history = _spendHistory.get(agentId);

    // Add current spend. The event/row stamp is wall time; the two rate
    // windows are durations and compare only the monotonic reading.
    history.push({ timestamp: wallNow, mono: monoNow, amount });

    // Clean old entries outside both windows
    const RUNAWAY_CONFIG = _getRunawayConfigCached();
    const cutoff1min = monoNow - RUNAWAY_CONFIG.windowMs;
    const cutoff1hour = monoNow - RUNAWAY_CONFIG.hourlyWindowMs;

    // Filter to last 1 minute
    const recent1min = history.filter(h => h.mono > cutoff1min);

    // Filter to last 1 hour
    const recent1hour = history.filter(h => h.mono > cutoff1hour);

    // Update history to only keep last hour.
    _spendHistory.set(agentId, recent1hour);
    _sweepSpendHistory(monoNow, cutoff1hour);

    // Check 1-minute rate
    if (recent1min.length > RUNAWAY_CONFIG.maxSpendsPerWindow) {
        _emit('escrow:runaway', {
            agentId,
            rate: recent1min.length,
            window: '1min',
            timestamp: wallNow
        });
        return {
            runaway: true,
            reason: 'spend_rate_exceeded',
            rate: recent1min.length,
            limit: RUNAWAY_CONFIG.maxSpendsPerWindow,
            window: '1min',
            // (round 117) honest Retry-After: when the oldest spend in the
            // refusing window drops out of it. The window is monotonic.
            retryAfterSeconds: Math.max(1, Math.ceil(((recent1min[0] ? recent1min[0].mono : monoNow) + RUNAWAY_CONFIG.windowMs - monoNow) / 1000))
        };
    }

    // Check 1-hour rate
    if (recent1hour.length > RUNAWAY_CONFIG.maxSpendsPerHour) {
        _emit('escrow:runaway', {
            agentId,
            rate: recent1hour.length,
            window: '1hour',
            timestamp: wallNow
        });
        return {
            runaway: true,
            reason: 'hourly_limit_exceeded',
            rate: recent1hour.length,
            limit: RUNAWAY_CONFIG.maxSpendsPerHour,
            window: '1hour',
            retryAfterSeconds: Math.max(1, Math.ceil(((recent1hour[0] ? recent1hour[0].mono : monoNow) + RUNAWAY_CONFIG.hourlyWindowMs - monoNow) / 1000))
        };
    }

    // Alert if approaching limit
    if (recent1min.length >= RUNAWAY_CONFIG.alertThreshold) {
        _emit('escrow:spendAlert', {
            agentId,
            rate: recent1min.length,
            threshold: RUNAWAY_CONFIG.alertThreshold,
            timestamp: wallNow
        });
    }

    // K3 witness: attest of spend pairs (the escrow §4 row). ONLY on the
    // lawful path — a runaway refusal is escrow's own loud denial; the
    // kernel attests the spend pairs that actually flow.
    _kernelWitnessSpend(agentId, amount);
    return { runaway: false };
}

/**
 * Get spend rate for an agent
 */
function getSpendRate(agentId) {
    const RUNAWAY_CONFIG = _getRunawayConfigCached();
    const now = require('./clock').nowMono();
    const history = _spendHistory.get(agentId) || [];
    const cutoff1min = now - RUNAWAY_CONFIG.windowMs;
    const recent = history.filter(h => h.mono > cutoff1min);

    return {
        perMinute: recent.length,
        maxPerMinute: RUNAWAY_CONFIG.maxSpendsPerWindow,
        totalHourly: history.length,
        maxHourly: RUNAWAY_CONFIG.maxSpendsPerHour
    };
}

// ==================== DAILY SPEND CAP (vant#635) ====================
// A per-task budget bounds ONE task. It cannot bound a thousand small tasks
// that each stay under their own limit, and that loop is the expensive
// incident: "not one runaway task; a thousand well-behaved ones". This is the
// install-wide backstop. It counts every debit the store records inside one UTC
// day, wherever it came from, and refuses the debit that would cross the cap.
//
// The window lives in escrow.json (`daily`, `dailyCap`) because a cap that
// resets on restart is not a cap. Activation is explicit: the cap is 0 (off)
// until an operator sets one through setDailyCap(), which appends an audit row.
//
// (vant#635 gap A) THE MORNING COUNTS. The window used to be tracked only while
// a cap was set, so a cap set at noon bounded the afternoon only - the morning
// was already spent and no surface could say so. Every debit now adds to the
// day's total whether or not a cap exists, and the row persists, so setting a
// cap mid-day bounds the REST of the day against the WHOLE day. The residual is
// honest: debits made before this version (when no day total was written)
// cannot be reconstructed, because an escrow budget row carries a cumulative
// `spent` and no timestamps.
//
// (vant#635 gap B) THE RESET BOUNDARY. "Today" was fixed to UTC midnight. It is
// now `escrow.dayReset` / `VANT_ESCROW_DAY_RESET`, a UTC offset written as
// `±HH:MM` (default `+00:00`). The day key is `(wall clock + offset)`'s date,
// so it is a pure function of the clock and the configured offset - the same in
// every process. An unusable value REFUSES the window (`E_ESCROW_DAY_RESET_INVALID`)
// instead of quietly falling back to UTC: a boundary the operator did not choose
// is a cap that rolls at the wrong hour.
const DAY_RESET_DEFAULT = '+00:00';

/**
 * Parse a reset boundary (`±HH:MM`, at most ±14:00).
 * @returns {{ok:true, boundary:string, offsetMs:number}|{ok:false, value:(string|null), reason:string}}
 */
function _parseDayReset(value) {
    const raw = typeof value === 'string' ? value.trim() : '';
    if (!raw) return { ok: false, value: value === undefined || value === null ? null : raw, reason: 'empty' };
    const m = /^([+-])(\d{2}):(\d{2})$/.exec(raw);
    if (!m) return { ok: false, value: raw, reason: 'expected a UTC offset like +05:30' };
    const hours = Number(m[2]);
    const minutes = Number(m[3]);
    if (hours > 14 || minutes > 59) {
        return { ok: false, value: raw, reason: 'the range is -14:00 .. +14:00' };
    }
    const sign = m[1] === '-' ? -1 : 1;
    return { ok: true, boundary: raw, offsetMs: sign * ((hours * 60) + minutes) * 60000 };
}

/**
 * The configured reset boundary.
 *
 * The env var wins so a test (or an operator running one command) can move the
 * boundary without rewriting config.ini; `escrow.dayReset` is the durable knob.
 */
function _dayReset() {
    const env = process.env.VANT_ESCROW_DAY_RESET;
    if (env !== undefined && String(env).trim() !== '') return _parseDayReset(String(env));
    try {
        const cfg = _getConfig();
        const v = cfg && cfg.get ? cfg.get('escrow.dayReset', undefined) : undefined;
        if (v !== undefined && v !== null && String(v).trim() !== '') return _parseDayReset(String(v));
    } catch (e) { /* config absent: the UTC default below */ }
    return _parseDayReset(DAY_RESET_DEFAULT);
}

/** The spend day `ms` falls in, for a reset boundary given as a ms offset. */
function _spendDay(ms, offsetMs) {
    return new Date(ms + (offsetMs || 0)).toISOString().slice(0, 10);
}

/** The next reset instant (ms) after `ms` under a boundary offset (ms). */
function _nextResetAt(ms, offsetMs) {
    const day = _spendDay(ms, offsetMs);
    return Date.parse(day + 'T00:00:00Z') + 86400000 - (offsetMs || 0);
}

/**
 * (round 116) Seconds until the next daily reset (>= 1), for an honest
 * Retry-After on E_DAILY_CAP_EXCEEDED. Null when the boundary is unusable.
 * The same clock and boundary dailyWindow() uses, so the hint cannot drift.
 */
function secondsUntilDailyReset(ms) {
    const reset = _dayReset();
    if (!reset.ok) return null;
    const now = Number.isFinite(ms) ? ms : require('./clock').nowWall();
    return Math.max(1, Math.ceil((_nextResetAt(now, reset.offsetMs) - now) / 1000));
}

/** The cap a fresh instance starts with: config `escrow.dailyCap`, else env, else off. */
function _configuredDailyCap() {
    try {
        const cfg = _getConfig();
        const v = cfg && cfg.get ? cfg.get('escrow.dailyCap', undefined) : undefined;
        const n = Number(v);
        if (v !== undefined && v !== null && v !== '' && Number.isFinite(n) && n >= 0) return n;
    } catch (e) { /* config absent: fall through to the env/off default */ }
    const env = parseInt(process.env.VANT_ESCROW_DAILY_CAP || '0', 10);
    return Number.isFinite(env) && env >= 0 ? env : 0;
}

// ==================== USAGE RECONCILIATION (vant#634) ====================
// A budget debit is a LOCAL ESTIMATE. The provider reports what it actually
// used, and nothing compared the two, so a provider (or a retry loop) could
// consume more than the ledger charged and every surface still read healthy.
//
// The record per call is an audit row, because the audit ledger is the one
// durable trail and `lib/posture-metrics.js` already aggregates it. A variance
// above the threshold writes a SECOND row carrying a typed code, so posture
// metrics counts it by code, module and actor with no second log to sync.
const USAGE_ACTION = 'escrow:usage';
const USAGE_VARIANCE_ACTION = 'escrow:usage:variance';
const USAGE_VARIANCE_CODE = 'E_ESCROW_USAGE_VARIANCE';
const USAGE_VARIANCE_DEFAULT = 0.10;   // 10% relative delta

/** The variance threshold: explicit option, env, config, then 10%. */
function _usageThreshold(options = {}) {
    const sources = [
        ['option', options.threshold],
        ['env', process.env.VANT_ESCROW_VARIANCE_THRESHOLD]
    ];
    try {
        const cfg = _getConfig();
        const c = cfg && cfg.get ? cfg.get('escrow.usage.varianceThreshold', undefined) : undefined;
        if (c !== undefined && c !== null && c !== '') sources.push(['config', c]);
    } catch (e) { /* config absent: the default below */ }
    for (const [where, raw] of sources) {
        if (raw === undefined || raw === null || raw === '') continue;
        const n = Number(raw);
        if (!Number.isFinite(n) || n < 0) {
            throw new errors.VantError('escrow: the usage variance threshold from ' + where +
                ' must be a finite number >= 0: got ' + JSON.stringify(raw),
                { code: 'E_ESCROW_VARIANCE_THRESHOLD', retryable: false, details: { where, value: String(raw) } });
        }
        return n;
    }
    return USAGE_VARIANCE_DEFAULT;
}

/** A retry count is a whole number in 0..1000 - anything else is a typed refusal. */
function _retryCount(value) {
    if (value === undefined || value === null || value === '') return 0;
    const n = Number(value);
    if (!Number.isInteger(n) || n < 0 || n > 1000) {
        throw new errors.VantError('escrow: a retry count must be a whole number in 0..1000: got ' +
            (typeof value === 'number' ? String(value) : typeof value),
            { code: 'E_ESCROW_RETRIES_INVALID', retryable: false, details: { retries: String(value) } });
    }
    return n;
}

function _usageAmount(value, field) {
    if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
        throw new errors.VantError('escrow.recordUsage: ' + field + ' must be a finite number >= 0',
            { code: 'E_ESCROW_USAGE_INVALID', retryable: false, details: { field } });
    }
    return value;
}

/**
 * Record one call's local estimate and provider-reported usage.
 *
 * @param {string} agentId
 * @param {object} spec  { estimate, actual, retries?, operation?, provider?, threshold? }
 * @returns {{recorded:boolean, estimate:number, actual:number, delta:number,
 *            variance:(number|null), threshold:number, over:boolean,
 *            code:(string|null), audited:boolean}}
 */
function recordUsage(agentId, spec) {
    spec = (spec && typeof spec === 'object') ? spec : {};
    if (typeof agentId !== 'string' || !agentId.trim()) {
        throw new errors.VantError('escrow.recordUsage needs a non-empty agent identity',
            { code: 'E_ESCROW_USAGE_INVALID', retryable: false, details: { field: 'agentId' } });
    }
    const estimate = _usageAmount(spec.estimate, 'estimate');
    const actual = _usageAmount(spec.actual, 'actual');
    const retries = _retryCount(spec.retries);
    const threshold = _usageThreshold(spec);
    const delta = actual - estimate;
    // An estimate of 0 with a real cost is UNBOUNDED variance, not zero: a
    // percentage would divide by zero, and calling it 0 would hide the one
    // case where the local meter never saw the call at all.
    const variance = estimate > 0 ? delta / estimate : (actual === 0 ? 0 : null);
    const over = variance === null ? actual > 0 : Math.abs(variance) > threshold;
    const ts = Date.now();
    const agent = agentId.trim();
    const row = {
        agent,
        estimate,
        actual,
        delta,
        variance,
        threshold,
        retries,
        operation: spec.operation ? String(spec.operation).slice(0, 80) : null,
        provider: spec.provider ? String(spec.provider).slice(0, 80) : null,
        over,
        timestamp: ts
    };

    // Every call is recorded, not only the deviating ones: a meter with no rows
    // is indistinguishable from a meter that is not called.
    let audited = false;
    try {
        require('./audit').log(USAGE_ACTION, row);
        audited = true;
    } catch (e) { /* the return value names the degraded signal */ }

    let varianceRow = null;
    if (over) {
        varianceRow = {
            ...row,
            code: USAGE_VARIANCE_CODE,
            module: 'lib/escrow',
            actor: 'agent:' + agent
        };
        try {
            require('./audit').log(USAGE_VARIANCE_ACTION, varianceRow);
            audited = true;
        } catch (e) { /* the event below is the second signal */ }
        _emit('escrow:usage:variance', { ...varianceRow });
    }
    _emit('escrow:usage:recorded', { ...row, audited });

    return {
        recorded: true,
        estimate,
        actual,
        delta,
        variance,
        threshold,
        over,
        code: over ? USAGE_VARIANCE_CODE : null,
        retries,
        audited
    };
}

/**
 * Reconcile recorded usage into per-agent variance for a window.
 *
 * Reads ONLY the audit ledger (the same source posture metrics counts), so
 * there is no second store to drift. `since` accepts the posture-metrics
 * window grammar: 1d, 24h, 30m, 90s or an ISO instant.
 */
function reconcile(options) {
    options = (options && typeof options === 'object') ? options : {};
    const pm = require('./posture-metrics');
    const window = pm.parseWindow(options.since || '1d', options.now);
    const sinceMs = Date.parse(window.since);
    const untilMs = Date.parse(window.until);
    let entries = [];
    try { entries = (require('./audit').getLedger() || {}).entries || []; } catch (e) {
        throw new errors.VantError('escrow.reconcile: the audit ledger could not be read: ' + e.message,
            { code: 'E_ESCROW_LEDGER_UNREADABLE', retryable: false });
    }

    const byAgent = new Map();
    for (const row of entries) {
        if (!row || row.action !== USAGE_ACTION) continue;
        const at = Date.parse(row.timestamp);
        if (Number.isNaN(at) || at < sinceMs || at > untilMs) continue;
        const d = row.data && typeof row.data === 'object' ? row.data : {};
        const agent = typeof d.agent === 'string' && d.agent ? d.agent : 'unknown';
        const acc = byAgent.get(agent) || {
            agent, calls: 0, retries: 0, estimate: 0, actual: 0, delta: 0,
            over: 0, variance: 0, unbounded: false
        };
        acc.calls += 1;
        acc.retries += Number.isFinite(Number(d.retries)) ? Number(d.retries) : 0;
        acc.estimate += Number.isFinite(Number(d.estimate)) ? Number(d.estimate) : 0;
        acc.actual += Number.isFinite(Number(d.actual)) ? Number(d.actual) : 0;
        if (d.over === true) acc.over += 1;
        byAgent.set(agent, acc);
    }

    const agents = [];
    for (const acc of byAgent.values()) {
        acc.delta = acc.actual - acc.estimate;
        if (acc.estimate > 0) acc.variance = acc.delta / acc.estimate;
        else if (acc.actual > 0) { acc.variance = null; acc.unbounded = true; }
        else acc.variance = 0;
        agents.push(acc);
    }
    agents.sort((a, b) => String(a.agent).localeCompare(String(b.agent)));

    const totals = agents.reduce((t, a) => ({
        agents: t.agents + 1,
        calls: t.calls + a.calls,
        retries: t.retries + a.retries,
        estimate: t.estimate + a.estimate,
        actual: t.actual + a.actual,
        over: t.over + a.over
    }), { agents: 0, calls: 0, retries: 0, estimate: 0, actual: 0, over: 0 });
    totals.delta = totals.actual - totals.estimate;
    totals.variance = totals.estimate > 0 ? totals.delta / totals.estimate : (totals.actual > 0 ? null : 0);

    return {
        spec: window.spec,
        since: window.since,
        until: window.until,
        agents,
        totals
    };
}

// Load escrow state from file
// (pass 22) Store access — teams.js-style anchor. The store path is
// cwd-anchored BY DESIGN (the dispatcher runs subcommands in the user's
// project), but the old code resolved the path against cwd and then joined it
// against the INSTALL ROOT — two disagreeing anchors. From a foreign cwd the
// relative computation produced an escape-shaped path ('../../tmp/...') and
// path.join silently collapsed it back into the caller's directory, bypassing
// containment. Anchoring FileStorage's basePath at the resolved store DIR
// with the basename as the file makes containment hold by construction,
// whatever cwd is.
function _getStore() {
    const storePath = _getStorePath();
    return new (require('./storage').FileStorage)({ basePath: path.resolve(path.dirname(storePath)) });
}
function _getStoreFile() {
    return path.basename(_getStorePath());
}

// ==================== STORE LOCK (2026-12-05) ====================
// escrow.json is ONE file holding four maps, and every mutation is a
// read-modify-write: a caller loads a snapshot, changes one key, writes the
// whole file back. `_saveEscrow`'s per-key union stops DIFFERENT keys from
// destroying each other, but it cannot make `load -> mutate -> save` atomic.
// Measured with two real processes spending from the same store: `budgets.alice`
// is a single key, so the later writer's STALE total wins and 20 of 50, then 5
// of 50, spends vanished from the ledger. A stale snapshot also re-adds a hold
// that a peer had just released (the tombstone is applied by the writer that
// holds it, not by the one that never saw the release).
//
// The lock is the one the audit ledger already uses (`lib/audit.js`:
// `lock.withLockSync(lock.pathFor(...))`). Its path is derived from the STORE,
// not from the brain: `escrow.store` can point outside the brain tree, and two
// processes pointed at the same file must serialize whatever brain each one
// believes it is in.
function _getLockModule() {
    try { return require('./lock'); } catch (e) { return null; }
}

function _storeLockPath() {
    // `lock.pathFor` is the house seam (lint:locks refuses a lock path built
    // anywhere else): models/private/<brain>/.locks/escrow__store.lock. The
    // default store IS models/private/<brain>/orgchart/escrow.json, so two
    // processes writing that file are by definition on the same brain and take
    // the same lock. Caveat, documented rather than worked around: with
    // `escrow.store` overridden the lock still follows the BRAIN, so two
    // installs pointed at one overridden file would not serialize - that knob is
    // a single-install override (its own comment says so), not a shared store.
    return _getLockModule().pathFor('escrow', 'store');
}

// 10s stale / 8s wait: the body is a read, one map edit and one file write
// (measured single-digit ms), so a holder this old is a dead process, and a
// waiter that gives up after 8s is answering a real contention refusal.
const STORE_LOCK_OPTS = { staleMs: 10000, waitMs: 8000 };

// A mutation that could not take the store lock. Callers translate it into
// their own refusal shape; nothing is written when this is returned.
const _LOCK_REFUSED = Symbol('escrow-store-lock-refused');
function _lockRefusal(reason) {
    return { [_LOCK_REFUSED]: true, reason };
}
function _isLockRefusal(v) {
    return !!(v && typeof v === 'object' && v[_LOCK_REFUSED] === true);
}

/**
 * (round 48) The code a store refusal owes its caller.
 *
 * Every mutation translated a `_lockRefusal` into `E_ESCROW_LOCKED`, including
 * the ones that were not lock failures at all: a torn or unreadable store is
 * refused by the RELOAD under the lock, and calling that "locked" hid the
 * corruption from the caller (measured: hold() on a torn store answered
 * `{held:false, reason:'store-corrupt', code:'E_ESCROW_LOCKED'}`).
 */
function _refusalCode(reason) {
    return String(reason || '').startsWith('store-') ? 'E_ESCROW_STORE_CORRUPT' : 'E_ESCROW_LOCKED';
}

/** One sentence for a lock refusal, so a caller printing the refusal says WHY. */
function _lockRefusalText(reason) {
    if (reason === 'lock_held') return 'escrow store is locked by another process';
    if (reason === 'lock_unavailable' || reason === 'unavailable') return 'escrow store lock is unavailable';
    return 'escrow store ' + String(reason).replace(/^store-/, 'is ') + ' (nothing was written)';
}

/**
 * The one reader. `_loadEscrow()` collapses four facts into `null` (absent,
 * unreadable, unparseable, empty) which the load path is allowed to treat the
 * same way - but a RELOAD inside a mutation is not: writing over a store that
 * exists and cannot be read would destroy a peer's rows, so it needs to tell
 * "fresh store" from "unreadable store".
 */
function _readEscrowResult() {
    const store = _getStore();
    let raw;
    try {
        raw = store.read(_getStoreFile());
    } catch (e) {
        _emit('escrow:loadError', { error: e.message, timestamp: Date.now() });
        return { state: 'unreadable', error: e.message };
    }
    if (raw === null || raw === undefined) {
        // (round 185) FileStorage.read() answers null for a directory (the
        // Files UI's convenience, round 183), which collapsed "exists and
        // cannot be read" into "fresh store" HERE - an unreadable escrow store
        // then handed out the DEFAULT budget over rows nobody could read. A
        // path that exists and answers no content is unreadable, not absent.
        let exists = false;
        try { exists = !!(store.has && store.has(_getStoreFile())); } catch (_e) { exists = false; }
        if (exists) {
            _emit('escrow:loadError', { error: 'path exists but answered no content', timestamp: Date.now() });
            return { state: 'unreadable', error: 'path exists but answered no content' };
        }
        return { state: 'absent' };
    }
    try {
        return { state: 'ok', data: JSON.parse(raw) };
    } catch (e) {
        _emit('escrow:loadError', { error: e.message, timestamp: Date.now() });
        return { state: 'corrupt', error: e.message };
    }
}

function _loadEscrow() {
    const r = _readEscrowResult();
    if (r.state !== 'ok') return null;
    _emit('escrow:loaded', { path: _getStorePath(), timestamp: Date.now() });
    return r.data;
}

// Save escrow state to file
// pass 79: MERGE save. escrow.json is last-write-wins on the whole file -
// market's trade path interleaves async hold-saves with the settlement
// debit-save, and a stale-view hold-save was clobbering the debit
// (buyer's budget silently reverted; market-debit pins caught it). The
// fresh-instance-per-call pattern is disk-coherent ONLY if each save
// merges into what is currently on disk: a budget map merged PER KEY,
// holds/approvals/quotas merged per key too. Same-key last-writer still
// wins; different keys never destroy each other.
// (round 47) A torn store is EVIDENCE, not permission to overwrite. The
// check below used to catch a parse failure and "fall through to plain
// overwrite", which replaced whatever a peer (or a human) had written with
// this caller's defaults - and with it the only copy of a spent budget. Keep
// the bytes beside the store, once per process per tear, before refusing.
const _corruptEvidenceWritten = new Set();
function _preserveCorruptStore(raw) {
    try {
        // Key by the RESOLVED store (cwd-anchored), not the relative path: two
        // installs in different directories must each keep their own evidence.
        const key = path.resolve(_getStorePath()) + '|' + String(raw).length;
        if (_corruptEvidenceWritten.has(key)) return null;
        const evidence = _getStorePath() + '.corrupt-' + Date.now();
        _getStore().write(path.basename(evidence), raw);
        _corruptEvidenceWritten.add(key);
        return evidence;
    } catch (e) {
        return null;
    }
}

// (round 51) A TEAR IS A PROPERTY OF THE STORE, not of the instance that
// happened to notice it. `_readEscrowResult()` answers per read, so a
// long-lived singleton that hydrated BEFORE the tear kept serving its cached
// rows while a fresh instance in the same process (settlement's _freshEscrow)
// refused the same file (measured: torn store -> fresh `corrupt:true`,
// singleton `{limit:1000, available:1000}`). Key the verdict by the RESOLVED
// store path so every instance in this process inherits it, and let a store
// that reads cleanly again clear it (a repaired file is usable without a
// restart). An absent file clears it too: the verdict was about content that
// no longer exists.
const _tornStores = new Map();
function _storeKey() {
    try { return path.resolve(_getStorePath()); } catch (e) { return null; }
}
function _rememberTorn(torn) {
    const key = _storeKey();
    if (!key) return;
    if (torn) _tornStores.set(key, torn);
    else _tornStores.delete(key);
}

function _saveEscrow(data) {
    try {
        const store = _getStore();
        const file = _getStoreFile();
        let merged = data;
        let raw = null;
        try {
            raw = store.read(file);
        } catch (e) {
            // Unreadable is the same class as corrupt: writing over it would
            // destroy rows we could not read. Refuse and say which.
            return { ok: false, reason: 'store-unreadable', error: e.message };
        }
        if (raw === null || raw === undefined) {
            // (round 185) same distinction as _readEscrowResult: read() answers
            // null for a directory, and writing over an existing path we could
            // not read would destroy rows (the EISDIR rename is the tell).
            let exists = false;
            try { exists = !!(store.has && store.has(file)); } catch (_e) { exists = false; }
            if (exists) return { ok: false, reason: 'store-unreadable', error: 'path exists but answered no content' };
        }
        if (raw) {
            let disk;
            try {
                disk = JSON.parse(raw);
            } catch (e) {
                const evidence = _preserveCorruptStore(raw);
                _emit('escrow:saveError', { error: 'store corrupt: ' + e.message, evidence, timestamp: Date.now() });
                return { ok: false, reason: 'store-corrupt', error: e.message, evidence };
            }
            if (disk) {
                merged = {
                    budgets: { ...(disk.budgets || {}), ...(data.budgets || {}) },
                    holds: { ...(disk.holds || {}), ...(data.holds || {}) },
                    approvals: { ...(disk.approvals || {}), ...(data.approvals || {}) },
                    quotas: { ...(disk.quotas || {}), ...(data.quotas || {}) },
                    // (vant#564) burn records only ACCRETE: a burn is a fact
                    // about the past, so the union can never lose one.
                    burnedApprovals: { ...(disk.burnedApprovals || {}), ...(data.burnedApprovals || {}) },
                    // (vant#635) the daily window and cap are single scalar
                    // rows, not maps: the last writer under the store lock wins.
                    daily: data.daily !== undefined ? data.daily : (disk.daily || null),
                    dailyCap: data.dailyCap !== undefined ? data.dailyCap : (disk.dailyCap !== undefined ? disk.dailyCap : null),
                    saved: Date.now()
                };
            }
        }
        // (pass 101) Deletions cannot ride an additive union: a RELEASED hold
        // is simply absent from the writer's snapshot, so `{...disk, ...data}`
        // re-adds the disk copy and the hold leaks FOREVER. Observed live:
        // escrow.release() left the persisted hold in place, so every market
        // trade's hold accumulated toward escrow.maxHolds and then ALL later
        // trades failed with max_holds_exceeded. Apply the writer's explicit
        // deletions AFTER the union (and never persist the deletion list).
        const out = {
            budgets: merged.budgets || {},
            holds: { ...(merged.holds || {}) },
            approvals: merged.approvals || {},
            quotas: merged.quotas || {},
            saved: merged.saved || Date.now()
        };
        // (vant#635) an absent daily row stays absent, so a cap-off install's
        // store keeps its exact pre-635 shape. 0 IS a value: a cap lowered to 0
        // must persist as "off", not vanish into the default.
        if (merged.daily && typeof merged.daily === 'object' && typeof merged.daily.day === 'string') {
            out.daily = merged.daily;
        }
        if (merged.dailyCap !== undefined && merged.dailyCap !== null) {
            out.dailyCap = merged.dailyCap;
        }
        // (vant#564) an install with no burns keeps its exact pre-564 store
        // shape: the row is written only when there is a burn to record.
        if (merged.burnedApprovals && Object.keys(merged.burnedApprovals).length) {
            out.burnedApprovals = merged.burnedApprovals;
        }
        if (Array.isArray(data.deletedHolds)) {
            for (const id of data.deletedHolds) delete out.holds[id];
        }
        // (pass 257) same tombstone contract for approvals: a burn (consume/
        // expire) is a deletion from the writer's snapshot — without this the
        // union resurrects the disk row and the single-use law leaks on-disk.
        if (Array.isArray(data.deletedApprovals)) {
            for (const id of data.deletedApprovals) delete out.approvals[id];
        }
        // models-tree store → FileStorage atomic write (dir auto-created)
        store.write(file, JSON.stringify(out, null, 2));
        _emit('escrow:saved', { path: _getStorePath(), timestamp: Date.now() });
        return { ok: true };
    } catch (e) {
        _emit('escrow:saveError', { error: e.message, timestamp: Date.now() });
        return { ok: false, reason: 'store-write-failed', error: e.message };
    }
}

// QoS CircuitBreaker (lazy loaded to avoid circular deps)
let _CircuitBreaker = null;
let _legal = null;

function _getCircuitBreaker() {
    if (!_CircuitBreaker) {
        const { CircuitBreaker } = require('./qos');
        _CircuitBreaker = CircuitBreaker;
    }
    return _CircuitBreaker;
}

function _getLegal() {
    if (!_legal) {
        try { _legal = require('./legal'); } catch (e) { _legal = null; }
    }
    return _legal;
}

class Escrow {
    constructor(options = {}) {
        // 0 is a VALUE, not an absence: `defaultBudget: 0` is the "only
        // explicitly funded identities may spend" posture (lib/leisure.js's
        // token-play gate depends on it), and a 0 per-agent row is a freeze.
        // `||` silently turned both into the 1000-unit default, so a freeze
        // granted budget. Resolve each knob by presence, then finite-ness.
        const _numOr = (v, dflt) => {
            if (v === undefined || v === null || v === '') return dflt;
            const n = Number(v);
            return Number.isFinite(n) ? n : dflt;
        };
        // The operator's freeze knob: `VANT_ESCROW_DEFAULT_BUDGET=0` (or
        // `vant config set escrow.defaultBudget 0`) was declared in config but
        // never reached this class, so setting it changed nothing.
        const _cfgDefaultBudget = (() => {
            try {
                const cfg = _getConfig();
                return cfg && cfg.get ? cfg.get('escrow.defaultBudget', undefined) : undefined;
            } catch (e) { return undefined; }
        })();
        // Same class, same miss: `escrow.persistBudgets` (VANT_ESCROW_PERSIST)
        // was declared, defaulted and documented, and the constructor ignored
        // it - an operator running an ephemeral or read-only install still got
        // a disk write on every spend. Presence-checked like the freeze knob
        // above so an explicit `false` is a posture, not an absence.
        const _cfgPersistBudgets = (() => {
            try {
                const cfg = _getConfig();
                return cfg && cfg.get ? cfg.get('escrow.persistBudgets', undefined) : undefined;
            } catch (e) { return undefined; }
        })();
        const _persistDefault = (_cfgPersistBudgets === undefined || _cfgPersistBudgets === null || _cfgPersistBudgets === '')
            ? true
            : !!_cfgPersistBudgets;
        this.options = {
            defaultBudget: _numOr(options.defaultBudget, _numOr(_cfgDefaultBudget, 1000)),
            perAgentBudget: (options.perAgentBudget && typeof options.perAgentBudget === 'object') ? options.perAgentBudget : {},
            holdTimeout: _numOr(options.holdTimeout, 300000),
            maxHolds: _numOr(options.maxHolds, 100),
            // `traveler *` is load-bearing: lib/traveler approvalFor() demands a
            // consumed approval for EVERY privileged hop, and its op family is
            // `traveler <op>`. Without this pattern the default posture never
            // matched that family, so requestApproval() auto-approved with no id
            // and the hop could only ever REFUSE — an authorization gate that
            // could not authorize (found by the ISO 9001 carrier exercise).
            approvalRequired: options.approvalRequired || ['delete', 'admin', 'write:critical', 'traveler *'],
            // (pass 251, issue #204) approvals EXPIRE at consume time — the
            // recorded createdAt finally means something. Default 5 min;
            // ttl 0 disables expiry explicitly (the pass guard handles it).
            approvalTtlMs: options.approvalTtlMs !== undefined ? options.approvalTtlMs : 300000,
            // (B0 two-key law, issue #249) How many DISTINCT approvedBy keys
            // a release needs before the approval can be consumed. Default 1
            // keeps every existing caller's posture; a sensitive escrowed
            // operation (release-class) is where the crate's "two independent
            // approvals, self-signing twice never releases" discipline lives.
            // Distinctness is IDENTHS mattering, not rows: one principal
            // listed twice still counts as one key.
            requireApprovals: options.requireApprovals !== undefined ? options.requireApprovals : 1,
            circuitThreshold: numOr(options.circuitThreshold, 5),
            circuitTimeout: options.circuitTimeout ?? 60000,
            defaultQuota: numOr(options.defaultQuota, 1000),
            quotaWindow: options.quotaWindow ?? 3600000,
            handlerEnabled: true,
            // A caller's explicit value always wins over the declared knob.
            persistBudgets: options.persistBudgets !== undefined ? options.persistBudgets !== false : _persistDefault
        };

        this._budgets = new Map();
        this._holds = new Map();
        this._approvals = new Map();
        this._quotas = new Map();   // (pass 257) seed the quota plan; disk hydrates it below if saved.quotas exists
        // (vant#635) the install-wide daily spend window and its cap. Off
        // (cap 0) until an operator sets one through setDailyCap(). The window
        // is tracked on EVERY debit whether or not a cap is set (gap A): a cap
        // set at noon can only bound the rest of the day if the morning was
        // already written down. The row costs one small key in a store the
        // debit already rewrites.
        this._daily = { day: null, spent: 0, boundary: null };
        this._dailyDirty = false;
        this._dailyCap = _configuredDailyCap();
        this._dailyCapPersisted = false;
        this._deletedApprovals = new Set();   // PASS257-SEED (approvals burned by this instance, applied in _saveEscrow)
        // (vant#564) WHAT a burn spent: approvalId -> {operation, travelerId,
        // station, at}. A second consume of the same id is refused with
        // E_APPROVAL_SPENT and names the traveler the approval was minted for.
        // Persisted beside the approvals so a FRESH consumer instance (the
        // approvalFor lane) can answer honestly, not with a bare not_found.
        this._burnedApprovals = new Map();
        // (pass 257) Approvals BURNED by this instance, applied to the
        // persisted union in _saveEscrow — the same tombstone contract
        // released holds got in pass 101. Without it, a consumed approval's
        // disk row is resurrected by the {disk, data} union on the next
        // save and the single-use guarantee (issue #204) leaks on-disk:
        // a "burned" approval authorizes a second execution forever.
        // First observed through the traveler escalation lane (I5b pin).
        this._breakers = new Map();
        // (pass 101) Holds released by THIS instance, applied to the persisted
        // union in _saveEscrow so a release actually removes the disk row.
        this._deletedHolds = new Set();
        // (2026-12-05) depth of the store lock held by THIS instance: a nested
        // save() from inside a mutation must not re-acquire (it would spin out
        // the wait and then refuse its own lock).
        this._lockDepth = 0;
        // (2026-12-05) budget keys seeded with {persist:false}: the caller's
        // memory-only state, which a reload inside a mutation must not undo.
        this._localOnlyBudgetKeys = new Set();
        this._costs = { read: 1, write: 5, delete: 10, admin: 50, 'default': 1 };
        this._startTime = require('./clock').nowMono();

        // (pass 83) RLS admission gate for workspace budget draws: a spend
        // scoped to a workspace the habitat has never heard of is refused
        // (same fail-closed rule sandbox.generateCaps got in pass 82). The
        // habitat is consulted lazily and tolerated absent — unit tests and
        // bare-node use keep working; a LIVE habitat always enforces.
        this.options.enforceWorkspaceRLS = options.enforceWorkspaceRLS !== false;

        // (pass 83) Workspace pool summary for status/tools: enumerate the
        // org-pool keys without exposing internals.
        this.listWorkspacePools = () => {
            const pools = [];
            for (const [key, b] of this._budgets) {
                const parsed = Escrow.parseBudgetKey(key);
                if (parsed && parsed.org) {
                    pools.push({ workspace: parsed.workspace, spent: b.spent, limit: b.limit, available: b.available });
                }
            }
            return pools;
        };

        // Load persisted state if enabled.
        // (round 47) This used to collapse corrupt/unreadable into `null`, so a
        // torn store looked exactly like a fresh install and getBudget() handed
        // out the DEFAULT limit (measured: a torn row holding spent 100 answered
        // {spent:0, limit:1000} and canSpend(450) allowed). Remember the tear:
        // an unreadable store grants no budget and is never written over.
        this._storeTorn = null;
        if (this.options.persistBudgets) {
            const r = _readEscrowResult();
            if (r.state === 'ok') {
                _rememberTorn(null);
                _emit('escrow:loaded', { path: _getStorePath(), timestamp: Date.now() });
                this._hydrateSaved(r.data, { prune: true });
            } else if (r.state === 'corrupt' || r.state === 'unreadable') {
                this._storeTorn = { state: r.state, error: r.error || null };
                _rememberTorn(this._storeTorn);
                _emit('escrow:storeTorn', { state: r.state, error: r.error || null, timestamp: Date.now() });
            } else {
                _rememberTorn(null);
            }
        }
    }

    /**
     * Adopt a disk snapshot into this instance.
     *
     * `prune` is the LOAD path's job (drop expired holds and persist the drop,
     * so a stale hold cannot re-hydrate in every future process). A reload
     * inside a mutation passes `prune:false`: `checkHold` already tombstones the
     * row it removes, and a reload must never write on its own.
     */
    _hydrateSaved(saved, { prune = false } = {}) {
        if (!saved || typeof saved !== 'object') return;
        if (saved.budgets) {
            // (round 23) A ROW'S SHAPE MUST NOT DECIDE ITS LIMIT. Rows were
            // adopted verbatim; getBudget() seeds {spent, limit, available}
            // only for an ABSENT row, so a present-but-partial row reached the
            // debit invariant as `undefined` - and `NaN > limit` is false.
            // Normalise every row on the way in (see _normaliseBudgetRow).
            this._budgets = new Map();
            for (const [key, row] of Object.entries(saved.budgets)) {
                this._budgets.set(key, _normaliseBudgetRow(key, row));
            }
        }
        if (saved.holds) {
            // (QC pass-204 fix — the max-holds starvation) Expired holds
            // were never pruned at load: they hydrated into every fresh
            // instance and counted toward maxHolds, so a store with 100
            // stale holds made hold() fail closed FOREVER (skill buys
            // and market trades alike refused with max_holds_exceeded).
            // checkHold already treats a past-timeout hold as dead and
            // deletes it lazily — apply the same semantics at load.
            const now = require('./clock').nowWall();
            const originalCount = Object.keys(saved.holds).length;
            // (2026-12-05) the prune is the LOAD path's, not a reload's: a reload
            // inside checkHold() must keep the expired row so checkHold can answer
            // `expired` (and tombstone it) instead of `not_found`.
            //
            // (vant#637) A forward clock step would make every live hold look
            // expired and this prune would DELETE them, silently and permanently.
            // An untrusted clock therefore refuses the prune: the rows stay, the
            // refusal is named, and checkHold refuses too while the guard is
            // untrusted, so nothing is answered from a moved clock either way.
            //
            // (vant#639) ...and once the guard is trusted again the prune must
            // not re-open the hole: it asks the SAME liveness rule checkHold
            // asks, so a live hold with a monotonic deadline (this process
            // wrote it) survives a forward step, and a row whose wall stamp is
            // in the future (another process wrote it, the clock stepped back)
            // is KEPT rather than deleted - a refusal, not a silent loss.
            const pruneTrust = prune ? _expiryClockTrust('a hold-expiry prune') : { trusted: true };
            if (prune && pruneTrust.trusted) {
                const monoSample = require('./clock').nowMono();
                for (const [id, h] of Object.entries(saved.holds)) {
                    if (!h || typeof h !== 'object') { delete saved.holds[id]; continue; }
                    if (!this._holdLiveness(h, now, monoSample).live) delete saved.holds[id];
                }
            } else if (prune && !pruneTrust.trusted) {
                _emit('escrow:holds_prune_refused', {
                    holds: originalCount,
                    code: pruneTrust.code || 'E_CLOCK_UNTRUSTED',
                    reason: 'clock untrusted: a live hold cannot be told from an expired one',
                    timestamp: now
                });
            }
            this._holds = new Map(Object.entries(saved.holds));
            const pruned = originalCount - this._holds.size;
            if (pruned > 0 && prune) {
                // Persist the prune so it does not re-hydrate in the next
                // process (expired holds die silently — no tombstone list;
                // the plain overwrite in save() drops them from disk).
                this.save();
                _emit('escrow:holds_pruned', { pruned, timestamp: now });
            }
        }
        if (saved.approvals) {
            this._approvals = new Map(Object.entries(saved.approvals));
        }
        if (saved.quotas) {
            this._quotas = new Map(Object.entries(saved.quotas));
        }
        // (vant#564) the burn record the store carries: a reused approval is
        // named as SPENT (with the object it was minted for), never as an
        // approval that never existed.
        if (saved.burnedApprovals && typeof saved.burnedApprovals === 'object') {
            this._burnedApprovals = new Map(Object.entries(saved.burnedApprovals));
        }
        // (vant#635) the persisted window and the operator-set cap. A cap of 0
        // on disk is a deliberate "off" and overrides the env default.
        if (saved.daily && typeof saved.daily === 'object' && typeof saved.daily.day === 'string') {
            const spent = Number(saved.daily.spent);
            // A row written before gap B carries no boundary: it was written
            // under the UTC contract, so absent means `+00:00`. Writing that
            // default in avoids a spurious roll on the first read.
            const boundary = typeof saved.daily.boundary === 'string' && saved.daily.boundary
                ? saved.daily.boundary : DAY_RESET_DEFAULT;
            this._daily = { day: saved.daily.day, spent: Number.isFinite(spent) && spent >= 0 ? spent : 0, boundary };
            this._dailyDirty = false;
        }
        if (saved.dailyCap !== undefined && saved.dailyCap !== null) {
            const cap = Number(saved.dailyCap);
            if (Number.isFinite(cap) && cap >= 0) {
                this._dailyCap = cap;
                this._dailyCapPersisted = true;
            }
        }
        _emit('escrow:restored', { budgets: this._budgets.size, timestamp: Date.now() });
    }


    /**
     * Run ONE store mutation under the escrow store lock.
     *
     * Acquire -> RELOAD the disk snapshot -> body -> release. The reload is the
     * half that matters: the documented caller shape is a fresh instance per
     * operation, so by the time a mutation runs its in-memory maps are a
     * snapshot from BEFORE a peer's write. Applying a delta (a spend, a hold, a
     * release tombstone) to that stale snapshot and writing it back is exactly
     * the lost update this lock exists to stop.
     *
     * A lock that cannot be taken returns a refusal marker and writes NOTHING;
     * every caller translates it into its own named refusal shape.
     */
    _locked(body, { reload = true } = {}) {
        if (!this.options.persistBudgets) return body();   // nothing reaches disk
        if (this._lockDepth > 0) return body();            // already inside (nested save())
        const lock = _getLockModule();
        if (!lock || typeof lock.withLockSync !== 'function') return _lockRefusal('unavailable');
        let lockPath;
        try {
            lockPath = _storeLockPath();
        } catch (e) {
            return _lockRefusal('unavailable');
        }
        this._lockDepth += 1;
        let reloadRefusal = null;
        try {
            const out = lock.withLockSync(lockPath, () => {
                if (reload) {
                    const fresh = this._reloadFromDisk();
                    if (!fresh.ok) { reloadRefusal = fresh.reason; return null; }
                }
                return body();
            }, STORE_LOCK_OPTS);
            if (reloadRefusal) return _lockRefusal(reloadRefusal);
            if (out && out.ok === false && out.aborted) {
                return _lockRefusal(out.reason === 'held' ? 'lock_held' : 'unavailable');
            }
            return out;
        } finally {
            this._lockDepth -= 1;
        }
    }

    /**
     * Adopt what is on disk now. Absent store = the in-memory maps are the only
     * copy (a fresh install). Unreadable or torn = REFUSE the mutation rather
     * than write over a peer's rows through a store we could not read.
     */
    _reloadFromDisk() {
        const r = _readEscrowResult();
        if (r.state === 'absent') return { ok: true };
        if (r.state !== 'ok') return { ok: false, reason: 'store-' + r.state };
        const localOnly = new Map();
        for (const k of this._localOnlyBudgetKeys) {
            if (this._budgets.has(k)) localOnly.set(k, this._budgets.get(k));
        }
        this._hydrateSaved(r.data, { prune: false });
        // A budget seeded with {persist:false} is the caller's deliberate
        // memory-only state (the default sandbox seeds that way so a read-only
        // command never creates a models/ tree). A reload must not silently
        // hand the identity back its default limit.
        for (const [k, v] of localOnly) this._budgets.set(k, v);
        return { ok: true };
    }

    /**
     * Persist escrow state to file.
     *
     * Locked, but deliberately NOT reloaded: this writes what the caller already
     * holds, and a reload here would discard an in-memory mutation the caller is
     * saving on purpose (`approve()` then `save()`, the approval flow). The
     * delta methods above reload because THEY compute from current state.
     */
    save() {
        // reload:false - this writes what the caller holds on purpose (setBudget(),
        // approve()+save(), the constructor's prune); a reload here would undo the
        // change being saved.
        const out = this._locked(() => this._saveUnlocked(), { reload: false });
        if (_isLockRefusal(out)) {
            let storePath = null;
            try { storePath = _getStorePath(); } catch (e) { storePath = null; }
            _emit('escrow:saveError', { error: 'store lock ' + out.reason, timestamp: Date.now() });
            return { saved: false, reason: out.reason, path: storePath };
        }
        return out;
    }

    _saveUnlocked() {
        if (!this.options.persistBudgets) return { saved: false, reason: 'disabled' };

        const data = {
            budgets: Object.fromEntries(this._budgets),
            holds: Object.fromEntries(this._holds),
            approvals: Object.fromEntries(this._approvals),
            quotas: Object.fromEntries(this._quotas),
            deletedHolds: Array.from(this._deletedHolds || []),
            deletedApprovals: Array.from(this._deletedApprovals || []),   // (pass 257) burn tombstones
            burnedApprovals: Object.fromEntries(this._burnedApprovals || []),   // (vant#564) what each burn spent
            saved: Date.now()
        };
        // (vant#635) only a writer that touched the window or the cap puts them
        // in the payload - a stale snapshot must not revert a peer's day total.
        if (this._dailyDirty && this._daily && this._daily.day) data.daily = this._daily;
        if (this._dailyCapPersisted) data.dailyCap = this._dailyCap;

        const out = _saveEscrow(data);
        if (out && out.ok === true) this._dailyDirty = false;
        if (!out || out.ok !== true) {
            const reason = (out && out.reason) || 'store-write-failed';
            return {
                saved: false,
                reason,
                code: reason === 'store-corrupt' || reason === 'store-unreadable' ? 'E_ESCROW_STORE_CORRUPT' : 'E_ESCROW_SAVE_FAILED',
                error: out && out.error ? out.error : undefined,
                evidence: out && out.evidence ? out.evidence : undefined,
                path: _getStorePath()
            };
        }
        return { saved: true, path: _getStorePath() };
    }

    // ==================== BUDGET ====================
    setCost(o, c) { this._costs[o] = c; return this; }
    getCost(o) { return this._costs[o] || this._costs.default; }

    // ---------- WORKSPACE BUDGET PROTOCOL (pass 83) ----------
    // Budget keys may be namespaced by habitat workspace so agents, orgs,
    // and teams draw from per-workspace pools instead of one flat global:
    //   ws:<workspaceId>:<agentId>   member budget (draws from the org pool)
    //   ws:<workspaceId>::org        the workspace's own pooled budget
    // Bare keys (no prefix) remain the pre-existing global budgets, so
    // every pre-83 caller/ledger keeps working byte-for-byte.
    static WORKSPACE_KEY(workspaceId, agentId) {
        return agentId ? 'ws:' + workspaceId + ':' + agentId : 'ws:' + workspaceId + '::org';
    }
    static parseBudgetKey(key) {
        if (typeof key !== 'string' || !key.startsWith('ws:')) return null;
        const rest = key.slice(3);
        const orgIdx = rest.indexOf('::org');
        if (orgIdx !== -1) return { workspace: rest.slice(0, orgIdx), agentId: null, org: true };
        const sep = rest.indexOf(':');
        if (sep === -1) return null;  // malformed — treat as global, not workspace
        return { workspace: rest.slice(0, sep), agentId: rest.slice(sep + 1), org: false };
    }
    static isWorkspaceKey(key) {
        if (typeof key !== 'string' || !key.startsWith('ws:')) return false;
        return Escrow.parseBudgetKey(key) !== null;
    }

    /**
     * (pass 83) RLS admission for a workspace budget draw. Fail-closed when
     * a live habitat exists and the workspace is unknown to it — mirrors
     * sandbox.generateCaps' pass-82 rule. No habitat anywhere = pass (bare
     * library use; there is no tenancy to violate).
     */
    _workspaceAdmitted(workspaceId) {
        return this._workspaceAdmission(workspaceId).admitted === true;
    }

    /**
     * (round 67) The RLS admission VERDICT, not just its boolean.
     *
     * The old `_workspaceAdmitted()` was one try/catch around the whole check
     * and answered `true` on ANY throw, so a habitat module that was PRESENT
     * but unusable (a broken load, a `getShared()` that threw) read exactly
     * like "this install has no tenancy at all" - and an unregistered
     * workspace drew a budget (measured: SyntaxError on './habitat' ->
     * canSpend allowed, recordSpend recorded). Presence without a usable
     * verdict is not absence (round 60's law): only the habitat module's own
     * absence, or a habitat with no tenancy seam, keeps the bare-library
     * posture. Anything else refuses, typed, and says why.
     */
    _workspaceAdmission(workspaceId) {
        if (!this.options.enforceWorkspaceRLS) return { admitted: true, reason: 'rls_disabled' };
        let habitat;
        try {
            habitat = require('./habitat');
        } catch (e) {
            const message = String((e && e.message) || '');
            const absent = !!e && e.code === 'MODULE_NOT_FOUND' && /^Cannot find module '\.\/habitat'/.test(message);
            if (absent) return { admitted: true, reason: 'habitat_absent' };  // bare library use: no tenancy to violate
            _emit('escrow:workspace:rlsUnavailable', {
                workspace: workspaceId,
                error: message.slice(0, 300),
                code: (e && e.code) || 'E_ESCROW_RLS_UNAVAILABLE',
                timestamp: Date.now()
            });
            return { admitted: false, reason: 'workspace_policy_unavailable', code: 'E_ESCROW_RLS_UNAVAILABLE' };
        }
        if (!habitat || typeof habitat.getShared !== 'function') return { admitted: true, reason: 'no_tenancy_seam' };
        let h;
        try {
            h = habitat.getShared();
        } catch (e) {
            _emit('escrow:workspace:rlsUnavailable', { workspace: workspaceId, error: String((e && e.message) || e).slice(0, 300), code: 'E_ESCROW_RLS_UNAVAILABLE', timestamp: Date.now() });
            return { admitted: false, reason: 'workspace_policy_unavailable', code: 'E_ESCROW_RLS_UNAVAILABLE' };
        }
        if (!h) return { admitted: true, reason: 'no_habitat' };
        if (h.workspaces && h.workspaces[workspaceId]) return { admitted: true, reason: 'admitted' };
        return { admitted: false, reason: 'unknown_workspace', code: 'E_UNKNOWN_WORKSPACE' };
    }

    // ==================== DAILY SPEND CAP (vant#635) ====================
    /**
     * Today's window, as data: `{ day, spent, cap, enforced, headroom }`.
     *
     * The day boundary is a FRESHNESS decision (a forward clock step would
     * empty the window and admit a flood), so an untrusted clock answers
     * `{ refused: true, code }` instead of a fresh day.
     */
    dailyWindow() {
        // (gap B) An unusable boundary is a refusal, not a silent UTC fallback:
        // the operator asked for a reset at an hour this binary cannot read, and
        // a cap that rolls at a different hour than the operator chose is worse
        // than an unmeasured one.
        const reset = _dayReset();
        if (!reset.ok) {
            return {
                refused: true,
                code: 'E_ESCROW_DAY_RESET_INVALID',
                reason: 'day_reset_invalid',
                message: 'the daily reset boundary ' + (reset.value === null ? '(empty)' : JSON.stringify(reset.value))
                    + ' is unusable: ' + reset.reason + ' (escrow.dayReset / VANT_ESCROW_DAY_RESET)',
                boundary: null,
                cap: this._dailyCap
            };
        }
        const trust = _expiryClockTrust('a daily spend-cap window');
        if (!trust.trusted) {
            return {
                refused: true,
                code: trust.code || 'E_CLOCK_UNTRUSTED',
                reason: 'clock_untrusted',
                message: trust.message || 'the clock is not trusted, so the daily window cannot be measured',
                boundary: reset.boundary,
                cap: this._dailyCap
            };
        }
        const now = require('./clock').nowWall();
        const day = _spendDay(now, reset.offsetMs);
        const rowBoundary = this._daily.boundary || DAY_RESET_DEFAULT;
        if (this._daily.day !== day || rowBoundary !== reset.boundary) {
            // A new spend day (or a boundary the operator changed): the window
            // starts empty. The roll is written down on the next save so a
            // restart cannot resurrect the old day.
            this._daily = { day, spent: 0, boundary: reset.boundary };
            this._dailyDirty = true;
        }
        const cap = this._dailyCap;
        const raw = Number(this._daily.spent);
        // The total is reported even while the cap is off (gap A): "spent today"
        // is the fact a cap set later has to bound.
        const spent = Number.isFinite(raw) && raw >= 0 ? raw : 0;
        const resetAt = _nextResetAt(now, reset.offsetMs);
        return {
            refused: false,
            day,
            boundary: reset.boundary,
            spent,
            cap,
            enforced: cap > 0,
            headroom: cap > 0 ? Math.max(0, cap - spent) : null,
            // (round 116) the reset instant and the honest Retry-After hint
            resetAt,
            retryAfterSeconds: Math.max(1, Math.ceil((resetAt - now) / 1000))
        };
    }

    /**
     * Add a debit to today's window.
     *
     * Runs on EVERY recorded debit, cap or no cap (gap A): the whole point is
     * that the day total exists before a cap does.
     */
    _recordDailySpend(amount) {
        const w = this.dailyWindow();
        if (w.refused) return;   // the debit was refused before this call
        this._daily = { day: w.day, spent: w.spent + amount, boundary: w.boundary };
        this._dailyDirty = true;
    }

    /** The refusal the next debit owes, or null when it fits under the cap. */
    _dailyCapRefusal(agentId, amount) {
        if (!(this._dailyCap > 0)) return null;
        const w = this.dailyWindow();
        if (w.refused) {
            const why = w.reason || 'clock_untrusted';
            _emit('escrow:daily-cap:refused', { agentId, amount, code: w.code, reason: why, timestamp: Date.now() });
            return {
                recorded: false,
                persisted: false,
                error: 'daily spend cap cannot be measured: ' + w.message,
                code: w.code || 'E_CLOCK_UNTRUSTED',
                reason: why,
                cap: w.cap
            };
        }
        if (w.spent + amount > w.cap) {
            _emit('escrow:daily-cap:blocked', { agentId, amount, spent: w.spent, cap: w.cap, day: w.day, timestamp: Date.now() });
            return {
                recorded: false,
                persisted: false,
                error: 'daily spend cap reached: ' + w.spent + ' of ' + w.cap + ' already spent today (day ' + w.day
                    + ', reset ' + w.boundary + '); raising the cap is an audited operator action (vant escrow daily <n>)',
                code: 'E_DAILY_CAP_EXCEEDED',
                reason: 'daily_cap_exceeded',
                spent: w.spent,
                cap: w.cap,
                headroom: w.headroom,
                day: w.day,
                // (round 116) the honest Retry-After: seconds to the reset
                resetAt: w.resetAt,
                retryAfterSeconds: w.retryAfterSeconds
            };
        }
        return null;
    }

    /**
     * Set (or raise, or lower) the install-wide daily cap. 0 disables it.
     *
     * Raising the cap is a privileged act, so it is AUDITED: the row is
     * appended BEFORE the new value is accepted, and a row that cannot be
     * written refuses the change (`E_ESCROW_CAP_UNAUDITED`). The operator
     * identity is required for the same reason.
     */
    setDailyCap(cap, options = {}) {
        const n = Number(cap);
        if (cap === '' || cap === null || cap === undefined || !Number.isFinite(n) || n < 0) {
            throw new (errors.VantError || Error)('escrow.setDailyCap needs a finite number of credits >= 0 (0 disables the cap): got '
                + (typeof cap === 'number' ? String(cap) : typeof cap),
                { code: errors.CODES.VAF_INPUT_INVALID, retryable: false });
        }
        const by = options && typeof options.by === 'string' ? options.by.trim() : '';
        if (!by) {
            throw new (errors.VantError || Error)('escrow.setDailyCap needs the operator identity (options.by): setting the cap is an audited action',
                { code: errors.CODES.ESCROW_DENIED, retryable: false });
        }
        const previous = this._dailyCap;
        const capWasPersisted = this._dailyCapPersisted;
        this._dailyCap = n;
        this._dailyCapPersisted = true;
        let audited = false;
        if (n !== previous) {
            try {
                require('./audit').log('escrow:daily-cap', { previous, cap: n, by });
                audited = true;
            } catch (e) {
                this._dailyCap = previous;
                this._dailyCapPersisted = capWasPersisted;
                const message = String((e && e.message) || e);
                _emit('escrow:daily-cap:refused', { previous, cap: n, by, code: 'E_ESCROW_CAP_UNAUDITED', error: message, timestamp: Date.now() });
                return {
                    changed: false, cap: previous, previous, by, audited: false, persisted: false,
                    code: 'E_ESCROW_CAP_UNAUDITED',
                    error: 'the cap was not changed: its audit row could not be appended (' + message + ')'
                };
            }
        }
        const saved = this.options.persistBudgets ? this.save() : { saved: true, memoryOnly: true };
        const persisted = !(saved && saved.saved === false);
        if (!persisted) {
            this._dailyCap = previous;
            this._dailyCapPersisted = capWasPersisted;
            _emit('escrow:daily-cap:refused', { previous, cap: n, by, reason: saved && saved.reason, timestamp: Date.now() });
            return {
                changed: false, cap: previous, previous, by, audited, persisted: false,
                code: (saved && saved.code) || 'E_ESCROW_SAVE_FAILED',
                error: (saved && saved.error) || 'the cap was not persisted',
                reason: saved && saved.reason
            };
        }
        return { changed: n !== previous, cap: n, previous, by, audited, persisted, memoryOnly: !!(saved && saved.memoryOnly) };
    }

    canSpend(agentId, amount, options = {}) {
        // (pass 83) Workspace draw: the spend must fit BOTH the member's own
        // cap (when one is set) AND the org pool. Two gates, one answer.
        if (options && options.workspace) {
            const admission = this._workspaceAdmission(options.workspace);
            if (!admission.admitted) {
                _emit('escrow:budget:check', { agentId, amount, allowed: false, workspace: options.workspace, denied: admission.reason, timestamp: Date.now() });
                return { allowed: false, reason: admission.reason, code: admission.code, layer: 'Escrow', available: 0 };
            }
            const member = this.getBudget(agentId, { workspace: options.workspace, memberLimit: options.memberLimit, orgLimit: options.orgLimit });
            const pool = this.getBudget(null, { workspace: options.workspace, orgLimit: options.orgLimit });
            if (member.corrupt || pool.corrupt) {
                _emit('escrow:budget:check', { agentId, amount, allowed: false, workspace: options.workspace, denied: 'store_corrupt', timestamp: Date.now() });
                return { allowed: false, reason: 'store_corrupt', layer: 'Escrow', available: 0, code: 'E_ESCROW_STORE_CORRUPT' };
            }
            // Member gate ALWAYS consults the member row's availability — a
            // persisted cap (setWorkspaceMemberLimit) bites on every later
            // call, not just when memberLimit is passed in one-shot. For a
            // fresh member (limit inherited from the pool) this equals the
            // pool gate, so it adds no friction.
            const memberGate = member.available >= amount;
            const poolGate = pool.available >= amount;
            const can = memberGate && poolGate;
            _emit('escrow:budget:check', { agentId, amount, allowed: can, workspace: options.workspace, timestamp: Date.now() });
            return {
                allowed: can,
                reason: can ? 'budget_available' : (memberGate ? 'workspace_pool_exceeded' : 'member_limit_exceeded'),
                layer: 'Escrow',
                available: member.available,
                poolAvailable: pool.available
            };
        }

        const budget = this.getBudget(agentId, options);
        if (budget.corrupt) {
            _emit('escrow:budget:check', { agentId, amount, allowed: false, denied: 'store_corrupt', timestamp: Date.now() });
            return { allowed: false, reason: 'store_corrupt', layer: 'Escrow', available: 0, code: 'E_ESCROW_STORE_CORRUPT' };
        }
        const can = budget.available >= amount;

        // Emit budget check event
        _emit('escrow:budget:check', { agentId, amount, allowed: can, workspace: options.workspace || null, timestamp: Date.now() });

        return { allowed: can, reason: can ? 'budget_available' : 'budget_exceeded', layer: 'Escrow', available: budget.available };
    }

    recordSpend(agentId, amount, options = {}) {
        const out = this._locked(() => this._recordSpend(agentId, amount, options));
        if (_isLockRefusal(out)) {
            _emit('escrow:spend:refused', { agentId, amount, why: out.reason, timestamp: Date.now() });
            return {
                recorded: false,
                persisted: false,
                error: 'escrow store ' + (out.reason === 'lock_held' ? 'is locked by another process' : 'lock is unavailable'),
                code: _refusalCode(out.reason),
                reason: out.reason
            };
        }
        return out;
    }

    _recordSpend(agentId, amount, options) {
        // (audit R6-4) the amount gate BEFORE anything is read or mutated —
        // a negative amount was free budget (available unclamped above the
        // limit), a NaN amount poisoned the row into permanent denial.
        if (!_validSpendAmount(amount) || amount <= 0) {
            _emit('escrow:spend:refused', { agentId, amount, why: 'invalid_amount', timestamp: Date.now() });
            throw amountRefusal('recordSpend', amount);
        }

        // (vant#634) A RETRY IS NOT FREE. The provider charges again for a
        // second attempt, so the ledger must too. `charged` is what every gate
        // below sees and what the row is debited by; `retries` is kept for the
        // answer so a caller can see why the debit is larger than `cost`.
        const retries = _retryCount(options && options.retries);
        const charged = amount * (1 + retries);
        amount = charged;

        // (vant#635) THE GLOBAL BACKSTOP runs before the rate window: a capped
        // install must report the cap as its reason, not a runaway rate.
        const capRefusal = this._dailyCapRefusal(agentId, amount);
        if (capRefusal) return capRefusal;

        // SECURITY: Check for runaway spending BEFORE recording.
        // Metered door accounting (`{ meter: true }`) is bounded by its own
        // request budget, daily cap and QoS cadence; it must not be rejected by
        // the per-agent loop window. Normal spends always run the check.
        const metered = !!(options && options.meter === true);
        const runawayCheck = metered ? { runaway: false } : _checkRunaway(agentId, amount);
        if (runawayCheck.runaway) {
            _emit('escrow:runaway:blocked', { agentId, amount, ...runawayCheck, timestamp: Date.now() });
            return {
                recorded: false,
                error: 'Runaway spending detected',
                code: 'E_RUNAWAY',
                ...runawayCheck
            };
        }

        // (pass 83) Workspace draw debits TWO rows from ONE amount: the
        // member's tracking row and the org pool. The pool row is what makes
        // "org budgets" real — an org with 500 credits cannot fund 600 of
        // member spends no matter how many members there are.
        if (options && options.workspace) {
            const admission = this._workspaceAdmission(options.workspace);
            if (!admission.admitted) {
                return {
                    recorded: false,
                    persisted: false,
                    error: admission.reason === 'workspace_policy_unavailable'
                        ? 'Workspace policy unavailable: ' + options.workspace
                        : 'Unknown workspace: ' + options.workspace,
                    code: admission.code || 'E_UNKNOWN_WORKSPACE',
                    reason: admission.reason
                };
            }
            const member = this.getBudget(agentId, { workspace: options.workspace, memberLimit: options.memberLimit, orgLimit: options.orgLimit });
            const pool = this.getBudget(null, { workspace: options.workspace, orgLimit: options.orgLimit });
            // (round 20) THE LEDGER OWNS `spent <= limit`, workspace edition.
            // Both rows are debited by one amount, so BOTH caps must admit it.
            const memberN = _budgetNumbers(member);
            const poolN = _budgetNumbers(pool);
            if (memberN.spent + amount > memberN.limit) {
                _emit('escrow:spend:refused', { agentId, amount, why: 'member_limit_exceeded', workspace: options.workspace, timestamp: Date.now() });
                return {
                    recorded: false,
                    persisted: false,
                    error: 'insufficient member budget: ' + amount + ' requested, ' + Math.max(0, memberN.limit - memberN.spent) + ' available',
                    code: 'E_BUDGET_EXCEEDED',
                    reason: 'member_limit_exceeded',
                    available: Math.max(0, memberN.limit - memberN.spent)
                };
            }
            if (poolN.spent + amount > poolN.limit) {
                _emit('escrow:spend:refused', { agentId, amount, why: 'workspace_pool_exceeded', workspace: options.workspace, timestamp: Date.now() });
                return {
                    recorded: false,
                    persisted: false,
                    error: 'insufficient workspace pool: ' + amount + ' requested, ' + Math.max(0, poolN.limit - poolN.spent) + ' available',
                    code: 'E_BUDGET_EXCEEDED',
                    reason: 'workspace_pool_exceeded',
                    available: Math.max(0, poolN.limit - poolN.spent)
                };
            }
            member.spent = memberN.spent + amount;
            member.limit = memberN.limit;
            member.available = Math.max(0, memberN.limit - member.spent);
            pool.spent = poolN.spent + amount;
            pool.limit = poolN.limit;
            pool.available = Math.max(0, poolN.limit - pool.spent);
            this._recordDailySpend(amount);
            _emit('escrow:spend:recorded', { agentId, amount, totalSpent: member.spent, workspace: options.workspace, timestamp: Date.now() });
            // (hold truth) a debit that never reached disk must not read as a
            // clean record; `persisted` names it without changing `recorded`
            // (callers that only branch on `recorded` keep working).
            // (round 48) `recorded` stays true (the debit did happen in memory,
            // the documented round-20 contract); the reason/code name WHY it is
            // not durable, which a bare `persisted:false` could not.
            const saved = this.options.persistBudgets ? this.save() : null;
            const persisted = saved ? !!saved.saved : true;
            if (!persisted) {
                _emit('escrow:spend:unpersisted', { agentId, amount, workspace: options.workspace, reason: saved && saved.reason, timestamp: Date.now() });
                return { recorded: true, spent: member.spent, poolSpent: pool.spent, persisted: false, retries, charged, ...this._persistDetail(saved) };
            }
            return { recorded: true, spent: member.spent, poolSpent: pool.spent, persisted, retries, charged };
        }

        const budget = this.getBudget(agentId, options);
        // (round 51) A torn store is UNKNOWN budget, not insufficient budget:
        // the frozen row's limit 0 would otherwise answer E_BUDGET_EXCEEDED and
        // hide the corruption behind a believable "you are out of money".
        if (budget && budget.corrupt) {
            _emit('escrow:spend:refused', { agentId, amount, why: 'store_corrupt', timestamp: Date.now() });
            return {
                recorded: false,
                persisted: false,
                error: 'escrow store is corrupt; spend refused',
                code: 'E_ESCROW_STORE_CORRUPT',
                reason: 'store_corrupt',
                available: 0
            };
        }
        // (round 20) THE LEDGER OWNS THE INVARIANT `spent <= limit`.
        //
        // Every money path was supposed to check canSpend() first, but a
        // pre-flight check cannot bind a debit that lands later:
        //   - settleSkill('confirm') debited after the fact, so a buyer whose
        //     credit went elsewhere between buy and confirm ended at
        //     {spent:20, limit:10} with a "clean" settle (measured);
        //   - market.trade() awaits the check, the hold, trust and governance
        //     before it debits, so two parallel trades both passed the same
        //     `available >= cost` read (measured {spent:20, limit:10}).
        // This comparison runs under the store lock, against the RELOADED row
        // (`_locked` reloads by default), so it is the atomic reserve the
        // callers could not build themselves. The invariant is the ledger's,
        // not the caller's.
        const budgetN = _budgetNumbers(budget);
        if (budgetN.spent + amount > budgetN.limit) {
            _emit('escrow:spend:refused', { agentId, amount, why: 'budget_exceeded', spent: budgetN.spent, limit: budgetN.limit, timestamp: Date.now() });
            return {
                recorded: false,
                persisted: false,
                error: 'insufficient budget: ' + amount + ' requested, ' + Math.max(0, budgetN.limit - budgetN.spent) + ' available',
                code: 'E_BUDGET_EXCEEDED',
                reason: 'budget_exceeded',
                available: Math.max(0, budgetN.limit - budgetN.spent)
            };
        }
        budget.spent = budgetN.spent + amount;
        budget.limit = budgetN.limit;
        budget.available = Math.max(0, budgetN.limit - budget.spent);
        this._recordDailySpend(amount);

        // Emit spend recorded event
        _emit('escrow:spend:recorded', { agentId, amount, totalSpent: budget.spent, workspace: options.workspace || null, timestamp: Date.now() });

        // Auto-persist (hold truth: report whether it landed)
        const saved = this.options.persistBudgets ? this.save() : null;
        const persisted = saved ? !!saved.saved : true;
        if (!persisted) {
            _emit('escrow:spend:unpersisted', { agentId, amount, reason: saved && saved.reason, timestamp: Date.now() });
            return { recorded: true, spent: budget.spent, persisted: false, retries, charged, ...this._persistDetail(saved) };
        }

        return { recorded: true, spent: budget.spent, persisted, retries, charged };
    }

    refund(agentId, amount, options = {}) {
        const out = this._locked(() => this._refund(agentId, amount, options));
        if (_isLockRefusal(out)) {
            _emit('escrow:refund:refused', { agentId, amount, why: out.reason, timestamp: Date.now() });
            return {
                refunded: false,
                persisted: false,
                error: 'escrow store ' + (out.reason === 'lock_held' ? 'is locked by another process' : 'lock is unavailable'),
                code: _refusalCode(out.reason),
                reason: out.reason
            };
        }
        return out;
    }

    _refund(agentId, amount, options) {
        // (audit R6-4) refund is the inverse channel of spend; it gets the
        // same totality gate (nonnegative finite — 0 is a legal no-op).
        if (!_validSpendAmount(amount) || amount < 0) {
            throw amountRefusal('refund', amount);
        }
        // (pass 83) Workspace refunds restore member AND pool rows.
        if (options && options.workspace) {
            const member = this.getBudget(agentId, { workspace: options.workspace, memberLimit: options.memberLimit, orgLimit: options.orgLimit });
            const pool = this.getBudget(null, { workspace: options.workspace, orgLimit: options.orgLimit });
            member.spent = Math.max(0, member.spent - amount);
            member.available = Math.min(member.limit, member.available + amount);
            pool.spent = Math.max(0, pool.spent - amount);
            pool.available = Math.min(pool.limit, pool.available + amount);
            const saved = this.options.persistBudgets ? this.save() : null;
            const persisted = saved ? !!saved.saved : true;
            if (!persisted) return { refunded: true, persisted: false, ...this._persistDetail(saved) };
            return { refunded: true, persisted };
        }

        const budget = this.getBudget(agentId, options);
        budget.spent = Math.max(0, budget.spent - amount);
        budget.available = Math.min(budget.limit, budget.available + amount);

        // Auto-persist (hold truth: report whether it landed)
        const saved = this.options.persistBudgets ? this.save() : null;
        const persisted = saved ? !!saved.saved : true;
        if (!persisted) return { refunded: true, persisted: false, ...this._persistDetail(saved) };

        return { refunded: true, persisted };
    }

    /**
     * (pass 83) Budget resolution with workspace scoping.
     *
     * options.workspace present:
     *   - agentId given -> member key ws:<ws>:<agent>; if the caller did not
     *     explicitly set a member limit (options.memberLimit) the member
     *     budget INHERITS the workspace's org-pool limit, then debits the
     *     org pool by the same amount (two rows, one pool).
     *   - agentId falsy -> the workspace's own org pool key ws:<ws>::org.
     * options.workspace absent -> legacy flat budget for agentId exactly as
     *   before (pre-83 ledgers and callers are untouched).
     */
    /**
     * (round 47) The row for a budget we cannot read.
     *
     * A torn store is UNKNOWN budget, not zero spend: the old load path treated
     * it as absent and getBudget() seeded the DEFAULT limit, so corruption
     * handed a spent agent its allowance back. This row claims neither a limit
     * nor a spend total (`available: 0` so nothing can draw), and names the
     * tear so a caller can say why rather than reporting a defaulted number.
     */
    /**
     * (round 51) The tear THIS instance must honor: its own observation, or
     * another instance's observation of the SAME store in this process.
     *
     * The cached rows are deliberately NOT handed out while torn (getBudget
     * answers the frozen row first), and they are not deleted either: a state
     * that is torn is also re-checked here, so a REPAIRED store rehydrates this
     * instance instead of leaving it to seed defaults — corruption handed out
     * defaults once already (round 47), and a repair must not hand them out the
     * same way.
     */
    _tornState() {
        if (this._storeTorn) {
            const r = _readEscrowResult();
            if (r.state === 'ok') {
                this._storeTorn = null;
                _rememberTorn(null);
                // Rows SEEDED while torn are not restored state: drop them
                // before adopting the repaired file (the flat path caches its
                // frozen row, so a repair would otherwise leave it behind).
                for (const [k, row] of Array.from(this._budgets)) {
                    if (row && row.corrupt) this._budgets.delete(k);
                }
                this._hydrateSaved(r.data, { prune: false });
                _emit('escrow:storeRepaired', { path: _getStorePath(), timestamp: Date.now() });
                return null;
            }
            return this._storeTorn;
        }
        const key = _storeKey();
        const seen = key ? _tornStores.get(key) : null;
        if (!seen) return null;
        this._storeTorn = seen;
        _emit('escrow:storeTorn', { state: seen.state, error: seen.error || null, adopted: true, timestamp: Date.now() });
        return seen;
    }

    _tornBudgetRow(workspace) {
        const row = {
            spent: 0,
            limit: 0,
            available: 0,
            unknown: true,
            corrupt: true,
            code: 'E_ESCROW_STORE_CORRUPT',
            reason: 'store_' + ((this._storeTorn && this._storeTorn.state) || 'corrupt')
        };
        if (workspace) row.workspace = workspace;
        return row;
    }

    getBudget(agentId, options = {}) {
        if (!options || !options.workspace) {
            // Adopt a tear another instance saw BEFORE reading the cache. A
            // CACHED row is not an exception: it came from the file we can no
            // longer read, so it answers the frozen row too. Deliberate
            // memory-only seeds ({persist:false}) are the one exception - they
            // never came from that file.
            const torn = this._tornState();
            if (torn && !(this._localOnlyBudgetKeys && this._localOnlyBudgetKeys.has(agentId))) {
                const frozen = this._tornBudgetRow();
                this._budgets.set(agentId, frozen);
                return frozen;
            }
            let budget = this._budgets.get(agentId);
            if (!budget) {
                // A per-agent row of 0 is a FREEZE; `||` read it as "unset"
                // and handed the identity the default budget instead.
                const per = this.options.perAgentBudget[agentId];
                const limit = (per !== undefined && per !== null && Number.isFinite(Number(per)))
                    ? Number(per)
                    : this.options.defaultBudget;
                budget = { spent: 0, limit, available: limit };
                this._budgets.set(agentId, budget);
            }
            return budget;
        }

        const ws = options.workspace;

        // A torn store cannot tell us what a workspace has drawn; answer the
        // frozen row instead of seeding a pool with the default limit.
        if (this._tornState()) return this._tornBudgetRow(ws);

        // Workspace pool (agentId falsy): plain budget at the org key.
        if (!agentId) {
            const orgKey = Escrow.WORKSPACE_KEY(ws, null);
            let orgBudget = this._budgets.get(orgKey);
            if (!orgBudget) {
                const limit = (options.orgLimit !== undefined) ? options.orgLimit : this.options.defaultBudget;
                orgBudget = { spent: 0, limit, available: limit, workspace: ws };
                this._budgets.set(orgKey, orgBudget);
            }
            return orgBudget;
        }

        // Member budget: explicit memberLimit wins, else inherit the org
        // pool's limit (the member row then tracks what the member drew).
        const memberKey = Escrow.WORKSPACE_KEY(ws, agentId);
        let member = this._budgets.get(memberKey);
        if (!member) {
            const orgBudget = this.getBudget(null, { workspace: ws, orgLimit: options.orgLimit });
            const limit = (options.memberLimit !== undefined)
                ? options.memberLimit
                : orgBudget.limit;
            member = { spent: 0, limit, available: limit, workspace: ws };
            this._budgets.set(memberKey, member);
            // Creating the member row with an inherited limit does NOT move
            // pool money; only the debit below does.
        }

        if (options.memberLimit !== undefined) {
            // Explicit member cap: re-derive availability from the limit.
            member.limit = options.memberLimit;
            member.available = Math.max(0, options.memberLimit - member.spent);
        }

        return member;
    }

    /**
     * (round 48) Why a write that returned `saved:false` did so.
     *
     * `recordSpend`/`refund` already carried `persisted` (the round-20 hold
     * truth), but a bare boolean cannot tell a torn store from a read-only FS
     * from a held lock — the reason was emitted on the bus and dropped from the
     * answer a caller reads.
     */
    _persistDetail(saved) {
        const detail = {
            reason: (saved && saved.reason) || 'store-write-failed',
            code: (saved && saved.code) || 'E_ESCROW_SAVE_FAILED'
        };
        if (saved && saved.error) detail.error = saved.error;
        if (saved && saved.evidence) detail.evidence = saved.evidence;
        return detail;
    }

    /**
     * (round 48) The answer every budget mutation owes its caller.
     *
     * `setBudget`/`setBudgetLimit` used to `return this`, so a REFUSED write
     * (a torn store, a read-only FS, a lock it could not take) was
     * indistinguishable from a durable one: the row existed in memory, the disk
     * held nothing, and the caller read an instance. The answer names the row a
     * caller should read plus the persist verdict; `memoryOnly` separates
     * "deliberately not on disk" (options.persist:false / persistBudgets off,
     * the default-sandbox seed) from "could not be written".
     */
    _budgetWriteAnswer(key, row, saved, { memoryOnly = false } = {}) {
        if (memoryOnly) {
            return { budget: row, key, persisted: false, memoryOnly: true, reason: 'memory-only' };
        }
        const out = { budget: row, key, persisted: true };
        if (!saved || saved.saved === false) {
            out.persisted = false;
            out.reason = (saved && saved.reason) || 'store-write-failed';
            out.code = (saved && saved.code) || 'E_ESCROW_SAVE_FAILED';
            if (saved && saved.error) out.error = saved.error;
            if (saved && saved.evidence) out.evidence = saved.evidence;
        }
        return out;
    }

    setBudgetLimit(agentId, limit, options = {}) {
        // pass 83: workspace form. setBudgetLimit(ws-pool-key semantics):
        // setBudgetLimit(null, 500, { workspace: 'org-acme' }) resizes the
        // org pool; member caps go through options.memberLimit on getBudget.
        if (options && options.workspace) {
            const key = Escrow.WORKSPACE_KEY(options.workspace, agentId || null);
            const prev = this._budgets.get(key);   // getBudget() below may seed it
            const row = this.getBudget(agentId, {
                workspace: options.workspace,
                memberLimit: agentId ? limit : undefined,
                orgLimit: agentId ? undefined : limit
            });
            if (!this.options.persistBudgets) {
                return this._budgetWriteAnswer(key, row, null, { memoryOnly: true });
            }
            const saved = this.save();
            if (!saved || saved.saved === false) {
                // A refused write must not leave a mutation the disk never took.
                if (prev === undefined) this._budgets.delete(key);
                else this._budgets.set(key, prev);
                _emit('escrow:budget:refused', { key, workspace: options.workspace, why: 'setBudgetLimit', reason: saved && saved.reason, timestamp: Date.now() });
                return this._budgetWriteAnswer(key, prev || null, saved);
            }
            return this._budgetWriteAnswer(key, row, saved);
        }

        const budget = this.getBudget(agentId);
        const before = { limit: budget.limit, available: budget.available };
        budget.limit = limit;
        budget.available = Math.max(0, limit - budget.spent);

        if (!this.options.persistBudgets) {
            return this._budgetWriteAnswer(agentId, budget, null, { memoryOnly: true });
        }

        // Auto-persist
        const saved = this.save();
        if (!saved || saved.saved === false) {
            budget.limit = before.limit;
            budget.available = before.available;
            _emit('escrow:budget:refused', { key: agentId, why: 'setBudgetLimit', reason: saved && saved.reason, timestamp: Date.now() });
            return this._budgetWriteAnswer(agentId, budget, saved);
        }

        return this._budgetWriteAnswer(agentId, budget, saved);
    }

    // Set budget (resets spent to 0 — use setBudgetLimit to preserve metrics)
    setBudget(agentId, budget, options = {}) {
        // pass 83: workspace form. agentId falsy sets the ORG POOL;
        // agentId truthy resets a MEMBER row to full limit.
        if (options && options.workspace) {
            const key = Escrow.WORKSPACE_KEY(options.workspace, agentId || null);
            const prev = this._budgets.get(key);
            const row = { spent: 0, limit: budget, available: budget, workspace: options.workspace };
            this._budgets.set(key, row);
            if (!this.options.persistBudgets) {
                this._localOnlyBudgetKeys.add(key);
                return this._budgetWriteAnswer(key, row, null, { memoryOnly: true });
            }
            const saved = this.save();
            if (!saved || saved.saved === false) {
                if (prev === undefined) this._budgets.delete(key);
                else this._budgets.set(key, prev);
                _emit('escrow:budget:refused', { key, workspace: options.workspace, why: 'setBudget', reason: saved && saved.reason, timestamp: Date.now() });
                return this._budgetWriteAnswer(key, prev || null, saved);
            }
            return this._budgetWriteAnswer(key, row, saved);
        }

        const budgetObj = {
            spent: 0,
            limit: budget,
            available: budget
        };
        const prev = this._budgets.get(agentId);
        this._budgets.set(agentId, budgetObj);
        if (options && options.persist === false) this._localOnlyBudgetKeys.add(agentId);

        // Auto-persist
        // (pass 290, issue #225) A caller can seed a budget WITHOUT touching
        // disk (options.persist:false) — the default-sandbox module-load seed
        // used to auto-persist here, so ANY vant command (even read-only
        // ones like horcrux inspect) instantiated the sandbox, wrote the
        // seed, and created a models/<brain>/orgchart/ tree in the INVOKING
        // cwd. The seed carries no state (a fresh process re-seeds the same
        // defaults), so nothing has to hit disk for it; real escrow ops
        // (spend/hold/release) persist exactly as before.
        if (!this.options.persistBudgets) {
            return this._budgetWriteAnswer(agentId, budgetObj, null, { memoryOnly: true });
        }
        if (options && options.persist === false) {
            // Deliberate memory-only seed (the default sandbox): nothing to write.
            return this._budgetWriteAnswer(agentId, budgetObj, null, { memoryOnly: true });
        }

        const saved = this.save();
        if (!saved || saved.saved === false) {
            // Roll the row back so memory agrees with the disk that refused it.
            if (prev === undefined) this._budgets.delete(agentId);
            else this._budgets.set(agentId, prev);
            _emit('escrow:budget:refused', { key: agentId, why: 'setBudget', reason: saved && saved.reason, timestamp: Date.now() });
            return this._budgetWriteAnswer(agentId, prev || null, saved);
        }
        return this._budgetWriteAnswer(agentId, budgetObj, saved);
    }

    // ==================== HOLDS ====================
    /**
     * (2026-12-04 hold truth) Persist, and ANSWER what happened. `true` when
     * nothing needed writing. The market lane checks the budget in one call and
     * holds in another, and its settle now refuses when a release fails - so
     * "I wrote it" has to be a fact this module can report, not an assumption.
     */
    _persist() {
        return this._persistVerdict().saved !== false;
    }

    /**
     * (round 51) The persist VERDICT, not just its boolean. `_persist()` threw
     * away the reason and code, so a hold whose write failed because the store
     * was corrupt could only answer `state_write_failed` with no code while the
     * reload path named the tear.
     */
    _persistVerdict() {
        if (!this.options.persistBudgets) return { saved: true, memoryOnly: true };
        const r = this.save();
        return (r && typeof r === 'object') ? r : { saved: false, reason: 'store-write-failed' };
    }

    hold(holdId, condition, opts = {}) {
        const out = this._locked(() => this._hold(holdId, condition, opts));
        if (_isLockRefusal(out)) {
            _emit('escrow:hold:refused', { holdId, why: out.reason, timestamp: Date.now() });
            // `error`/`code` are additive: callers that print `holdResult.error`
            // (market's trade path) used to read "unknown" whenever a hold was
            // refused without one, and a lock refusal must name itself.
            return { held: false, reason: out.reason, error: _lockRefusalText(out.reason), code: _refusalCode(out.reason) };
        }
        return out;
    }

    _hold(holdId, condition, opts) {
        if (typeof holdId !== 'string' || !holdId) return { held: false, reason: 'invalid_hold_id' };
        // A credit reservation amount is a finite nonnegative number; a string
        // amount is the market's barter label (recorded, never priced); a hold
        // with NO amount is a condition hold (settlement, mcp work holds).
        const amountKind = _holdAmountKind(condition);
        if (amountKind === 'invalid') {
            _emit('escrow:hold:refused', { holdId, why: 'invalid_amount', timestamp: Date.now() });
            return { held: false, reason: 'invalid_amount' };
        }
        const owner = _holdOwner(condition);
        const existing = this._holds.get(holdId);
        // One id, one owner: a second agent's hold on the same id used to
        // overwrite the first reservation silently (measured {held:true} for
        // both), and then a release by either cleared it.
        const existingOwner = existing ? (_holdOwner(existing.condition) || existing.agent || null) : null;
        if (existing && owner && existingOwner && existingOwner !== owner && !opts.replace) {
            _emit('escrow:hold:refused', { holdId, why: 'held_by_other_agent', timestamp: Date.now() });
            return { held: false, reason: 'held_by_other_agent', heldBy: existingOwner };
        }
        // A re-hold of an id this store already holds is not a new slot.
        if (!existing && this._holds.size >= this.options.maxHolds) return { held: false, reason: 'max_holds_exceeded' };
        // (vant#640) `ownerPid` is the reservation's OWNER, recorded so a
        // reaper can tell a dead process's hold from a live one. Additive: an
        // older row without it stays readable and expires on its timeout.
        //
        // (vant#639) `timeout` (absolute, cross-process) AND the monotonic pair
        // (in-process) are both recorded, from ONE pair of samples so the two
        // deadlines start at the same instant. `createdWall` is what lets a row
        // read by another process notice that the wall has moved backwards
        // since it was written. The deadline comes from the INJECTABLE clock now
        // (`Date.now()` here made a hold immune to `clock.fake()`, so the very
        // injection the #637 guard is built on could not move a hold).
        const clock = require('./clock');
        const wallNow = clock.nowWall();
        const monoNow = clock.nowMono();
        this._holds.set(holdId, {
            condition,
            timeout: wallNow + this.options.holdTimeout,
            createdWall: wallNow,
            monoEpoch: _currentMonoEpoch(),
            monoOrigin: monoNow,
            monoDeadline: monoNow + this.options.holdTimeout,
            agent: owner,
            amountKind,
            ownerPid: process.pid
        });
        if (this._deletedHolds) this._deletedHolds.delete(holdId); // re-hold cancels a pending deletion
        // A reservation nothing recorded is not a reservation: the hold used to
        // live only in memory, so a crashed process left no trace of what it had
        // claimed and a peer never saw the claim at all.
        const pv = this._persistVerdict();
        if (pv.saved === false) {
            if (existing) this._holds.set(holdId, existing); else this._holds.delete(holdId);
            _emit('escrow:hold:refused', { holdId, why: 'state_write_failed', reason: pv.reason, timestamp: Date.now() });
            // (round 48) name WHY the reservation did not land: a torn store is
            // not the same refusal as a held lock, and `_persist()`'s boolean
            // dropped that distinction.
            // (round 51) the verdict itself carries the reason and code now, so a
            // write failure that is NOT a tear names its own code too.
            const storeReason = String(pv.reason || '');
            return {
                held: false,
                reason: 'state_write_failed',
                persist: storeReason || 'store-write-failed',
                ...(pv.code ? { code: pv.code } : {}),
                ...(storeReason.startsWith('store-') ? { store: storeReason.replace(/^store-/, '') } : {})
            };
        }
        return { held: true, holdId, amountKind };
    }

    release(holdId, opts = {}) {
        const out = this._locked(() => this._release(holdId, opts));
        if (_isLockRefusal(out)) {
            _emit('escrow:release:refused', { holdId, why: out.reason, timestamp: Date.now() });
            return { released: false, reason: out.reason, error: _lockRefusalText(out.reason), code: _refusalCode(out.reason) };
        }
        return out;
    }

    _release(holdId, opts) {
        const hold = this._holds.get(holdId);
        if (!hold) return { released: false, reason: 'not_found' };
        const owner = _holdOwner(hold.condition) || hold.agent || null;
        const who = opts && typeof opts.agent === 'string' && opts.agent ? opts.agent : null;
        if (who && owner && who !== owner) {
            _emit('escrow:release:refused', { holdId, why: 'held_by_other_agent', timestamp: Date.now() });
            return { released: false, reason: 'held_by_other_agent', heldBy: owner };
        }
        this._holds.delete(holdId);
        // (pass 101) record the deletion so the merge-save removes the disk row
        if (this._deletedHolds) this._deletedHolds.add(holdId);
        // (2026-12-04) ...and then actually do that save. The tombstone only
        // applies on SOME later save() in this process, so release() used to
        // answer {released:true} while the row stayed on disk and any peer that
        // saved first resurrected the hold (measured: a second process still
        // held 'trade:1:buyer'). A release that could not be written is not a
        // release: the hold is restored and the answer is the refusal.
        if (this._persist() === false) {
            this._holds.set(holdId, hold);
            if (this._deletedHolds) this._deletedHolds.delete(holdId);
            _emit('escrow:release:refused', { holdId, why: 'state_write_failed', timestamp: Date.now() });
            return { released: false, reason: 'state_write_failed' };
        }
        return { released: true, persisted: true };
    }

    checkHold(holdId) {
        const out = this._locked(() => this._checkHold(holdId));
        if (_isLockRefusal(out)) {
            _emit('escrow:check:refused', { holdId, why: out.reason, timestamp: Date.now() });
            return { held: false, reason: out.reason, error: _lockRefusalText(out.reason), code: _refusalCode(out.reason) };
        }
        return out;
    }

    /**
     * (vant#639) IS THIS HOLD LIVE, and do its two readings agree?
     *
     * The wall-clock comparison alone gets both directions wrong after a step:
     * a forward step expired every live hold at once (measured: a hold with
     * 300s left answered `expired` 61s after a +1h step), and a backward step
     * resurrected a dead one (measured: a hold 301s past its window answered
     * `held: true` after a -2h step).
     *
     * The rule, in order:
     *   1. A row written by THIS process carries a monotonic deadline, and a
     *      monotonic clock cannot be moved by a `settimeofday`, so it decides.
     *      `inconsistent` is true when the two readings disagree by more than
     *      the clock guard's skew budget - the hold is still answered (the
     *      monotonic reading is the honest one) and the disagreement is
     *      reported, never swallowed.
     *   2. A row written by another process has no monotonic origin we can use
     *      (see `_currentMonoEpoch`). It answers from its absolute expiry - but a
     *      `createdWall` in the future beyond the budget means the wall stepped
     *      back since the row was written, and then the absolute reading would
     *      resurrect a dead hold, so the caller must refuse rather than answer.
     *   3. An older row with neither falls back to the absolute expiry, exactly
     *      as before.
     *
     * The honest limit: a restart loses the monotonic baseline, so a forward
     * step across a restart is indistinguishable from the row simply being old.
     * That is why case 2 can only REFUSE the backward direction.
     */
    _holdLiveness(hold, nowWall, nowMono) {
        const budget = require('./clock').SKEW_BUDGET_MS;
        const wallLive = Number.isFinite(hold && hold.timeout) ? nowWall < hold.timeout : true;
        const ours = hold && hold.monoEpoch === _currentMonoEpoch()
            && Number.isFinite(hold.monoDeadline) && Number.isFinite(hold.monoOrigin)
            && Number.isFinite(hold.createdWall);
        if (ours) {
            const monoLive = nowMono < hold.monoDeadline;
            const skewMs = (nowWall - hold.createdWall) - (nowMono - hold.monoOrigin);
            return {
                live: monoLive,
                source: 'monotonic',
                wallLive,
                monoLive,
                inconsistent: Math.abs(skewMs) > budget,
                skewMs: Math.round(skewMs)
            };
        }
        if (hold && Number.isFinite(hold.createdWall)) {
            const elapsed = nowWall - hold.createdWall;
            if (elapsed < -budget) {
                return {
                    live: wallLive,
                    source: 'absolute',
                    wallLive,
                    monoLive: null,
                    inconsistent: true,
                    skewMs: Math.round(elapsed)
                };
            }
        }
        return { live: wallLive, source: 'absolute', wallLive, monoLive: null, inconsistent: false, skewMs: null };
    }

    _checkHold(holdId) {
        const hold = this._holds.get(holdId);
        if (!hold) return { held: false, reason: 'not_found' };
        // (vant#637) A hold-liveness answer is a freshness decision: a forward
        // step expires a live hold at once. Refuse while the clock is untrusted.
        const trust = _expiryClockTrust('a hold-liveness check');
        if (!trust.trusted) throw _expiryClockRefusal('a hold-liveness check', trust);
        const clock = require('./clock');
        const liveness = this._holdLiveness(hold, clock.nowWall(), clock.nowMono());
        if (liveness.inconsistent) {
            const key = holdId + '|' + liveness.skewMs;
            if (!_reportedInconsistent.has(key)) {
                _reportedInconsistent.add(key);
                _emit('escrow:hold:inconsistent', {
                    holdId,
                    source: liveness.source,
                    skewMs: liveness.skewMs,
                    wallLive: liveness.wallLive,
                    monoLive: liveness.monoLive,
                    reason: 'the hold\'s absolute and monotonic readings disagree by more than the clock budget',
                    timestamp: clock.nowWall()
                });
            }
            // A row we cannot read against a monotonic origin, written 'in the
            // future': the wall stepped back since it was written, so its
            // absolute expiry would keep a dead hold alive. Refuse; never answer.
            if (liveness.source === 'absolute') {
                throw _expiryClockRefusal('a hold-liveness check', {
                    code: 'E_CLOCK_UNTRUSTED',
                    message: 'escrow: refusing a hold-liveness check for ' + holdId + ' - the hold was written '
                        + Math.round(-liveness.skewMs) + 'ms in the future of this clock, so the wall stepped back'
                        + ' since; its absolute expiry cannot tell a live hold from a resurrected one',
                    details: { holdId, skewMs: liveness.skewMs, source: 'absolute' }
                });
            }
        }
        if (!liveness.live) {
            this._holds.delete(holdId);
            // (2026-12-04) An expiry is a deletion like a release: without the
            // tombstone the next save's union re-wrote the dead row (measured:
            // the expired id was still on disk after a later spend). The
            // tombstone is kept even if this write fails, so the next save
            // applies it - an expired hold is never resurrected on purpose.
            if (this._deletedHolds) this._deletedHolds.add(holdId);
            this._persist();
            return { held: false, reason: 'expired', clock: liveness.source };
        }
        const answer = { held: true, condition: hold.condition, clock: liveness.source };
        if (liveness.inconsistent) {
            answer.inconsistent = true;
            answer.skewMs = liveness.skewMs;
        }
        return answer;
    }

    // ==================== APPROVALS ====================
    // (pass 251, issue #204) exact op-family matching replaces substring
    // matching: pattern `delete` matched `note_delete_typo` before, so one
    // approved string approved every op containing it. Now: exact equality,
    // or an anchored family glob `family:*` that matches the family prefix.
    static _matchesApprovalPattern(pattern, operation) {
        if (pattern === '*') return true;
        if (pattern === operation) return true;
        if (typeof pattern === 'string' && pattern.endsWith(':*')) {
            // family glob `write:*` covers the whole family: the bare name
            // (`write`) and every colon-qualified member (`write:critical`).
            return operation === pattern.slice(0, -2) || operation.startsWith(pattern.slice(0, -1));
        }
        if (typeof pattern === 'string' && pattern.endsWith('*')) {
            // trailing glob: `traveler *` covers every traveler op family
            // (`traveler carry`, `traveler inspect`), never the bare word.
            return operation.startsWith(pattern.slice(0, -1));
        }
        return false;
    }

    needsApproval(operation) {
        return this.options.approvalRequired.some((a) => Escrow._matchesApprovalPattern(a, operation));
    }

    /**
     * (vant#564) THE BINDING ON AN APPROVAL. An approval may be minted for ONE
     * specific object (a traveler id) and ONE specific hop (a station). Without
     * it, "a traveler carry" approves every traveler carry: measured on the
     * pre-fix tree, an approval minted for traveler A authorized traveler B and
     * was never refused.
     *
     * The binding is OPTIONAL on the record so an approval minted by an older
     * operator lane (and every ordinary non-traveler flow) keeps working; a
     * record that CARRIES a binding is only spendable by that exact pair.
     * @param {*} value {travelerId?, station?}
     * @returns {{travelerId?:string,station?:string}|null}
     */
    static _approvalScope(value) {
        if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
        const out = {};
        if (typeof value.travelerId === 'string' && value.travelerId) out.travelerId = value.travelerId.slice(0, 200);
        if (typeof value.station === 'string' && value.station) out.station = value.station.slice(0, 200);
        return Object.keys(out).length ? out : null;
    }

    _approvalLivenessExpired(a, ttl, decision) {
        // (vant#637) An approval window is a freshness decision in both
        // directions: a forward step voids a live approval, and a backward step
        // re-admits one that had ended. Refuse while the clock is untrusted.
        const trust = _expiryClockTrust(decision);
        if (!trust.trusted) throw _expiryClockRefusal(decision, trust);
        const clock = require('./clock');
        // A row minted by THIS process carries a monotonic stamp (stamped with
        // the source-bound epoch): the window is a duration, so a wall step
        // cannot extend or shorten it. Rows from another process (or an older
        // binary) have no usable monotonic origin and fall back to wall time.
        if (a && a.monoEpoch === _currentMonoEpoch() && Number.isFinite(a.monoCreatedAt)) {
            return clock.nowMono() > a.monoCreatedAt + ttl;
        }
        return clock.nowWall() > a.createdAt + ttl;
    }

    _approvalExpired(a) {
        const ttl = this.options.approvalTtlMs;
        if (ttl === 0) return false;   // no window: the clock decides nothing
        return this._approvalLivenessExpired(a, ttl, 'an approval-expiry check');
    }

    // (B0, issue #249) Record-level expiry: a per-approval ttl (opts.ttlMs)
    // rides ON THE APPROVAL, so an escrow request can carry its own window
    // without touching the instance convention (where ttl 0 means "no
    // expiry window" — explicit, documented, and left intact for existing
    // callers). Per-approval ttl 0 is the opposite reading on purpose: an
    // escrow whose window is zero is born expired — fail-closed, typed.
    _approvalRecordExpired(a) {
        if (a.ttl === undefined) return this._approvalExpired(a);
        // ttl 0 is born expired without a clock comparison: a zero window is
        // expired AT BIRTH, deterministically — a same-millisecond consume
        // must not scrape through (pin-caught).
        if (a.ttl === 0) return true;
        return this._approvalLivenessExpired(a, a.ttl, 'an approval-record expiry check');
    }

    requestApproval(operation, reason, opts = {}) {
        if (!this.needsApproval(operation)) return { approved: true, reason: 'auto_approved' };
        const id = _crypto.randomBytes(32).toString('hex');
        this._approvals.set(id, {
            operation,
            reason,
            approved: false,
            // (vant#639 follow-up) The stamp and the window must come from the
            // SAME clock. `_approvalExpired()` reads `clock.nowWall()`; a
            // `Date.now()` stamp here made a mint under an injected clock (a
            // test, a replay drill) disagree with its own expiry check by the
            // offset between them - a live approval read expired, or an expired
            // one read live, depending on the sign.
            ...(() => {
                const clock = require('./clock');
                return {
                    createdAt: clock.nowWall(),
                    monoEpoch: _currentMonoEpoch(),
                    monoCreatedAt: clock.nowMono()
                };
            })(),
            // (B0) per-approval window + the DISTINCT-key ledger the two-key
            // discipline grades. `ttl` rides the record; `approvers` is the
            // de-duplicated who-list (self-signing twice is still one key).
            ttl: opts && opts.ttlMs !== undefined ? Number(opts.ttlMs) : undefined,
            // (round-13) The requirement rides the RECORD. It used to live
            // only on the minting instance's options, while the consumer lane
            // (`escrow.consumeApproval` → `new Escrow()`) enforced 1 — so an
            // operator who set two keys got one-key enforcement at the gate
            // that matters, with no error. A consumer may tighten, never loosen.
            need: Math.max(1, Number(this.options.requireApprovals) || 1),
            approvers: [],
            // (vant#564) THE BINDING: which traveler, which station. Absent
            // when the caller names none (an ordinary approval flow).
            scope: Escrow._approvalScope(opts && opts.scope) || undefined
        });
        // (round 20) A mint that never reaches disk cannot be consumed
        // cross-process: consumeApproval reloads the store under its lock, so
        // an unsaved row would vanish between the mint and the burn. Persist
        // here (the export helpers already did) and say whether it landed.
        let persisted = true;
        if (this.options.persistBudgets) {
            const saved = this.save();
            persisted = !!(saved && saved.saved !== false);
        }
        return { approvalId: id, approved: false, persisted };
    }

    approve(approvalId, approvedBy) {
        const a = this._approvals.get(approvalId);
        if (!a) return { approved: false, reason: 'not_found' };
        a.approved = true;
        a.approvedBy = approvedBy == null ? 'anonymous' : approvedBy;
        // (B0 two-key) record the DISTINCT key: same principal listing twice
        // keeps one entry, so a `<requireApprovals` count cannot be gamed by
        // repetition.
        // (round-13) An ABSENT approver was pushed as 'anonymous' and COUNTED,
        // so `requireApprovals: 2` released on one signature plus silence.
        // Silence is not a key: only a named principal enters the ledger.
        if (!Array.isArray(a.approvers)) a.approvers = [];
        const key = typeof approvedBy === 'string' ? approvedBy.trim() : '';
        if (key && !a.approvers.includes(key)) {
            a.approvers.push(key);
        }
        // (round 20) The GRANT is what has to survive to the consumer lane;
        // consumeApproval reloads the store under its lock, so an unsaved
        // approve() would be read back as not_approved. Persist and report.
        let persisted = true;
        if (this.options.persistBudgets) {
            const saved = this.save();
            persisted = !!(saved && saved.saved !== false);
        }
        return { approved: true, persisted };
    }

    // (round-13) The posture a record must meet: the record's own `need` (a
    // consumer may raise it) and the instance's option, whichever is STRICTER.
    _approvalNeed(a) {
        const onRecord = Number(a && a.need);
        const onInstance = Number(this.options && this.options.requireApprovals);
        return Math.max(1,
            Number.isFinite(onRecord) ? onRecord : 1,
            Number.isFinite(onInstance) ? onInstance : 1);
    }

    // (B0 two-key) Has this approval gathered its distinct-key posture?
    _approvalSatisfied(a) {
        const need = this._approvalNeed(a);
        const named = Array.isArray(a.approvers)
            ? new Set(a.approvers.filter((k) => typeof k === 'string' && k.trim() !== '')).size
            : 0;
        if (named >= need) return true;
        // Legacy default posture (one key): a single approval released without
        // an identity is still one human approval — the traveler route lane's
        // self-mint (`e.approve(id, undefined)`) depends on this, so it stays
        // exactly as it was at requireApprovals 1.
        return need === 1 && a.approved === true;
    }

    checkApproval(approvalId) {
        const a = this._approvals.get(approvalId);
        if (!a) return { approved: false, reason: 'not_found' };
        // (pass 251, issue #204) TTL is surfaced honestly — an approval past
        // its window reports expired so callers cannot read stale state.
        if (a.approved && this._approvalRecordExpired(a)) return { approved: false, reason: 'expired', operation: a.operation };
        // (B0 two-key) an approval short of its distinct-key posture is not
        // released — unsatisfied reads as not yet approved, typed refusal.
        if (!this._approvalSatisfied(a)) return { approved: false, reason: 'not_satisfied', operation: a.operation };
        return { approved: a.approved, operation: a.operation };
    }

    /**
     * (pass 251, issue #204) SINGLE-USE consume. The approval is burned on
     * the first successful check — one approve can never authorize unlimited
     * repeat executions. expectedOp (when given) must match the approved
     * operation family, so an approval minted for one op cannot be spent on
     * another.
     *
     * (round 20) ATOMIC. The burn used to be a read, a delete and an answer in
     * memory, with the caller's save() writing it afterwards — two lock
     * sections. Two holders that both hydrated the row before the first save
     * landed each burned it (measured: two instances answered {approved:true}
     * for ONE approval, so one operator approval authorized two privileged
     * executions). Now the reload, the check, the delete and the write are ONE
     * store-lock section: a peer that takes the lock after the first burn
     * reloads a store with the row already gone and answers `not_found`. A
     * burn whose write is refused is UNDONE — a burn nobody persisted is not a
     * burn, and the approval must stay available to the next signer.
     */
    consumeApproval(approvalId, expectedOp, opts) {
        const out = this._locked(() => {
            const before = this._approvals.get(approvalId);
            const verdict = this._consumeApproval(approvalId, expectedOp, opts);
            if (!verdict || (verdict.approved !== true && verdict.reason !== 'expired')) return verdict;
            if (!this.options.persistBudgets) return verdict;
            const saved = this._saveUnlocked();
            if (saved && saved.saved === true) return verdict;
            if (verdict.approved === true) {
                // Put the burned record back (and drop its tombstone): nothing
                // reached disk, so the refusal must not read as a spend.
                if (before) this._approvals.set(approvalId, before);
                if (this._deletedApprovals) this._deletedApprovals.delete(approvalId);
                _emit('escrow:approval:refused', { approvalId, why: 'state_write_failed', timestamp: Date.now() });
                return { approved: false, reason: 'state_write_failed', operation: verdict.operation };
            }
            return verdict;   // expiry: the burn did not land, but it is spent anyway
        });
        if (_isLockRefusal(out)) {
            _emit('escrow:approval:refused', { approvalId, why: out.reason, timestamp: Date.now() });
            return { approved: false, reason: out.reason, error: _lockRefusalText(out.reason), code: _refusalCode(out.reason) };
        }
        return out;
    }

    _consumeApproval(approvalId, expectedOp, opts) {
        const a = this._approvals.get(approvalId);
        if (!a) {
            // (vant#564) A REUSED approval is a spend, not a stranger. The
            // tombstone names the operation and the traveler it authorized so
            // the audit trail ties approval -> hop -> object.
            const spent = this._burnedApprovals && this._burnedApprovals.get(approvalId);
            if (spent) {
                return {
                    approved: false,
                    reason: 'spent',
                    code: 'E_APPROVAL_SPENT',
                    operation: spent.operation,
                    spentBy: spent.travelerId || null,
                    spentFor: spent
                };
            }
            return { approved: false, reason: 'not_found' };
        }
        if (!a.approved) return { approved: false, reason: 'not_approved' };
        // (B0 two-key) the distinct-key posture gates the BURN too: an
        // under-keyed approval gets a typed refusal and SURVIVES — burning it
        // on an unsatisfied consume would let the second signer's arrival
        // find an empty slot.
        if (!this._approvalSatisfied(a)) return { approved: false, reason: 'not_satisfied', operation: a.operation };
        if (this._approvalRecordExpired(a)) {
            this._approvals.delete(approvalId);
            if (this._deletedApprovals) this._deletedApprovals.add(approvalId);   // (pass 257) expired burn tombstoned
            return { approved: false, reason: 'expired' };
        }
        if (expectedOp !== undefined && !Escrow._matchesApprovalPattern(a.operation, expectedOp)
            && !Escrow._matchesApprovalPattern(expectedOp, a.operation)) {
            return { approved: false, reason: 'operation_mismatch', operation: a.operation };
        }
        // (vant#564) A BOUND approval authorizes ONE object and ONE hop. The
        // record's own pair is the law: a consumer that names a different
        // traveler/station is refused BEFORE the burn, so the approval stays
        // available to the hop it was minted for. An unbound record (minted by
        // an older lane) keeps the pre-564 posture.
        const bound = Escrow._approvalScope(a.scope);
        if (bound) {
            const want = Escrow._approvalScope(opts && opts.scope);
            const mismatch = !want
                || (bound.travelerId !== undefined && bound.travelerId !== want.travelerId)
                || (bound.station !== undefined && bound.station !== want.station);
            if (mismatch) {
                _emit('escrow:approval:refused', { approvalId, why: 'scope_mismatch', timestamp: Date.now() });
                return {
                    approved: false,
                    reason: 'scope_mismatch',
                    code: 'E_APPROVAL_SCOPE_MISMATCH',
                    operation: a.operation,
                    bound
                };
            }
        }
        this._approvals.delete(approvalId);   // burned: single-use
        // (vant#564) record WHAT the burn spent, so a reuse answers SPENT with
        // the object named instead of a bare not_found.
        if (this._burnedApprovals) {
            this._burnedApprovals.set(approvalId, {
                operation: a.operation,
                travelerId: (bound && bound.travelerId) || null,
                station: (bound && bound.station) || null,
                at: require('./clock').nowWall()
            });
        }
        if (this._deletedApprovals) this._deletedApprovals.add(approvalId);   // (pass 257) union can't resurrect the burn
        return { approved: true, operation: a.operation };
    }

    // ==================== QUOTAS ====================
    checkQuota(agentId, operation = 'default') {
        const quota = this.getQuota(agentId, operation);
        const can = quota.count < quota.limit;
        const out = { allowed: can, used: quota.count, limit: quota.limit };
        if (!can) {
            // (round 117) the quota window rolls after quotaWindow: an honest
            // Retry-After is the seconds until this quota's window resets.
            const clock = require('./clock');
            const remaining = quota.monoEpoch === _currentMonoEpoch() && Number.isFinite(quota.monoWindowStart)
                ? (quota.monoWindowStart + this.options.quotaWindow) - clock.nowMono()
                : (quota.windowStart + this.options.quotaWindow) - clock.nowWall();
            out.retryAfterSeconds = Math.max(1, Math.ceil(remaining / 1000));
        }
        return out;
    }

    incrementQuota(agentId, operation = 'default') {
        const quota = this.getQuota(agentId, operation);
        quota.count++;
        return { count: quota.count };
    }

    getQuota(agentId, operation = 'default') {
        const key = `${agentId}:${operation}`;
        const trust = _expiryClockTrust('a quota-window check');
        if (!trust.trusted) throw _expiryClockRefusal('a quota-window check', trust);
        const clock = require('./clock');
        const wallNow = clock.nowWall();
        const monoNow = clock.nowMono();
        let quota = this._quotas.get(key);
        if (!quota) {
            quota = {
                count: 0, limit: this.options.defaultQuota, windowStart: wallNow,
                monoEpoch: _currentMonoEpoch(), monoWindowStart: monoNow
            };
            this._quotas.set(key, quota);
        } else if (quota.monoEpoch === _currentMonoEpoch() && Number.isFinite(quota.monoWindowStart)) {
            // A duration: a wall step cannot roll the quota window open early
            // (fail-open) or keep a spent window alive past its reset.
            if (monoNow - quota.monoWindowStart > this.options.quotaWindow) {
                quota.count = 0;
                quota.windowStart = wallNow;
                quota.monoWindowStart = monoNow;
            }
        } else {
            // Row from another process/older binary: wall stamp is the only
            // origin; clamp elapsed to 0 for a backward step and anchor the
            // monotonic baseline for subsequent checks in this process.
            const elapsedWall = wallNow - quota.windowStart;
            if (elapsedWall > this.options.quotaWindow) {
                quota.count = 0;
                quota.windowStart = wallNow;
            }
            quota.monoEpoch = _currentMonoEpoch();
            quota.monoWindowStart = monoNow - Math.max(0, elapsedWall);
        }
        return quota;
    }

    // ==================== CIRCUIT ====================
    getBreaker(serviceName) {
        let breaker = this._breakers.get(serviceName);
        if (!breaker) {
            // The class lives in qos.js; escrow never imported it, so every
            // context carrying a `service` crashed beforeExecute with a
            // ReferenceError. Lazy require: qos pulls in vaf at load time.
            const { CircuitBreaker } = require('./qos');
            breaker = new CircuitBreaker({
                mode: 'full',
                file: '.circuit-escrow.json',
                threshold: this.options.circuitThreshold,
                backoff: { base: 1000, max: 30000, multiplier: 2 },
                autoRetry: true
            });
            this._breakers.set(serviceName, breaker);
        }
        return breaker;
    }

    isOpen(serviceName) { return this.getBreaker(serviceName).getState()?.providers?.[serviceName]?.open === true; }
    recordFailure(serviceName) { this.getBreaker(serviceName).recordFailure(serviceName); }
    recordSuccess(serviceName) { this.getBreaker(serviceName).recordSuccess(serviceName); }

    // ==================== INTEGRATION ====================
    async beforeExecute(context = {}) {
        const { agentId, operation, service, cost, userCtx } = context;
        // (pass 83) Workspace scoping flows in through context.workspace OR
        // the RLS subject (userCtx.workspace) — an agent carrying habitat
        // identity spends its org pool without any special wiring.
        const workspace = context.workspace || (userCtx && userCtx.workspace) || undefined;
        const results = {};

        // Emit execute:before event
        _emit('escrow:execute:before', { agentId, operation, workspace, timestamp: Date.now() });

        // Budget
        if (agentId && cost) results.budget = this.canSpend(agentId, cost, { workspace });

        // Quota
        if (agentId && operation) results.quota = this.checkQuota(agentId, operation);

        // Circuit
        if (service) results.circuit = { open: this.isOpen(service) };

        // ⚖️ LEGAL INTEGRATION - Check if allowed
        const legal = _getLegal();
        if (legal?.checkGate) {
            results.legal = { allowed: legal.checkGate('escrow', context) };
            if (!results.legal.allowed) {
                legal.notice('warn', `Escrow legal block: ${JSON.stringify(context)}`);
            }
        }

        // Note: RLS is handled by sandbox.rls in calling modules
        // Escrow provides budget/quota/circuit/legal gates

        const allowed = (results.budget?.allowed !== false) &&
                     (results.quota?.allowed !== false) &&
                     (results.circuit?.open !== true) &&
                     (results.legal?.allowed !== false);

        // Emit result
        _emit('escrow:execute:check', { allowed, timestamp: Date.now() });

        return { allowed, results };
    }

    afterExecute(context = {}) {
        const { agentId, operation, service, cost, success, userCtx } = context;
        const workspace = context.workspace || (userCtx && userCtx.workspace) || undefined;
        // (round 67) The spend verdict is the ANSWER. This method used to
        // discard recordSpend()'s result and return `{recorded:true}` - so a
        // refused debit (budget_exceeded, runaway, a torn store, a held lock)
        // read to the caller as a recorded spend, with the ledger unchanged
        // (measured: cost 5 against limit 0 -> recordSpend `recorded:false,
        // E_BUDGET_EXCEEDED`, afterExecute `recorded:true`). `recorded` now
        // says whether a debit actually landed; `executed` says the hook ran.
        const out = { executed: true, recorded: false, spend: null };
        if (agentId && cost && success) {
            const spend = this.recordSpend(agentId, cost, { workspace, retries: context.retries });
            out.spend = spend;
            out.retries = spend && spend.retries !== undefined ? spend.retries : 0;
            out.recorded = !!(spend && spend.recorded === true);
            if (!out.recorded) {
                out.code = (spend && spend.code) || 'E_ESCROW_SPEND_REFUSED';
                out.reason = (spend && spend.reason) || 'spend_refused';
                if (spend && spend.error) out.error = spend.error;
            }
        } else if (agentId && cost && !success) {
            out.reason = 'not_successful';
        } else {
            out.reason = 'no_spend';
        }
        if (agentId && operation) out.quota = this.incrementQuota(agentId, operation);
        if (service) success ? this.recordSuccess(service) : this.recordFailure(service);

        // Emit execute:after event
        _emit('escrow:execute:after', { success, workspace, recorded: out.recorded, timestamp: Date.now() });

        return out;
    }

    // ==================== STATUS ====================
    getLayerStatus() {
        return { name: 'Escrow', type: 'budget_holds', enabled: this.options.handlerEnabled,
            config: { defaultBudget: this.options.defaultBudget, defaultQuota: this.options.defaultQuota },
            state: { budgets: this._budgets.size, holds: this._holds.size, approvals: this._approvals.size, quotas: this._quotas.size } };
    }

    isOperationAllowed(op, ctx) { return this.beforeExecute(ctx); }

    // canWrite: Check if write operation is allowed (used by withSecurity)
    async canWrite(userCtx = {}, options = {}) {
        const ctx = {
            agentId: userCtx.agentId || 'default',
            operation: 'write',
            key: options.key || options.args?.key || 'unknown',
            ...options.args
        };
        return this.beforeExecute(ctx);
    }

    getStatus() { return { enabled: this.options.handlerEnabled, budgets: this._budgets.size }; }

    // Brain pipeline integration: execute middleware
    async execute(ctx) {
        const result = await this.beforeExecute(ctx);
        if (!result.allowed) {
            throw new errors.VantError('Escrow denied', { code: errors.CODES.ESCROW_DENIED });
        }
        return result;
    }
}

module.exports = { Escrow, secondsUntilDailyReset, create: (o) => new Escrow(o),
    // (vant#640) THE ONE STORE-PATH AUTHORITY. A reaper that must READ the
    // store without hydrating (a hydrate prunes and writes) asks here instead
    // of rebuilding the brain-scoped formula a second time.
    storePath: () => _getStorePath(),
    // pass 79 NOTE: budget helpers (canSpend, checkQuota, recordSpend via
    // market, beforeExecute...) stay FRESH-INSTANCE-BY-DESIGN: every budget
    // mutation auto-persists and every fresh instance reloads the store, so
    // budget state stays disk-coherent across callers (market.js's debit
    // path depends on this - see market-debit.test.js). hold/release stay
    // on the shared singleton (pass 77: holds must persist). Gate
    // allowlisting: each helper carries its HELPER-MODEL tag below.
    canSpend: (id, a, o) => new Escrow().canSpend(id, a, o),   // HELPER-MODEL: fresh = disk-coherent budgets (market debit path depends on it); o={workspace} for org pools (pass 83)
    recordSpend: (id, a, o) => new Escrow().recordSpend(id, a, o),   // HELPER-MODEL: fresh = disk-coherent budgets
    // (vant#635) the daily cap: a fresh instance reads the persisted window and
    // writes the change under the same store lock as every other budget write.
    setDailyCap: (cap, o) => new Escrow().setDailyCap(cap, o),   // HELPER-MODEL: fresh = the cap persists for fresh consumers
    getDailyCap: () => new Escrow().dailyWindow(),   // HELPER-MODEL: fresh = disk-coherent window
    // (pass 83 FIX) hold/release/reserveIsland/releaseIsland: were the lazy
    // SINGLETON + save. The singleton loads disk ONCE and lives forever, so
    // after any concurrent fresh-instance write (the market debit) its
    // stale rows won the pass-79 merge on its next save — stale pool row
    // clobbered the debit (ws:org-acme::org reverted to spent:0, observed
    // by the pass-83 probes). Merge-save only protects keys the writer's
    // snapshot DOESN'T have; a stale snapshot that HAS the key always wins.
    // Fresh instance + the existing explicit save() is disk-coherent by
    // construction (loads current disk, mutates, merges).
    hold: (id, c) => { const e = new Escrow(); const r = e.hold(id, c); e.save(); return r; },   // pass 83: fresh + persist (stale singleton clobbered concurrent writes); pass 77: holds must persist
    release: (id) => { const e = new Escrow(); const r = e.release(id); e.save(); return r; },
    checkHold: (id) => new Escrow().checkHold(id),   // HELPER-MODEL: fresh = disk-coherent holds
    // (pass 259, round 20) the MINT persists itself inside the store lock; a
    // shared instance's stale snapshot would clobber a concurrent mint.
    requestApproval: (op, reason) => new Escrow().requestApproval(op, reason),   // HELPER-MODEL: fresh = mint persists inside the store lock
    // (pass 259, round 20) the GRANTED state must reach disk for the
    // fresh-instance consumer lane, so approve() persists.
    approve: (id, by) => new Escrow().approve(id, by),   // HELPER-MODEL: fresh = the grant persists for fresh consumers
    checkApproval: (id) => new Escrow().checkApproval(id),   // HELPER-MODEL: fresh = disk-coherent
    // (pass 251, issue #204 / round 20) single-use burn, persisted INSIDE the
    // store lock.
    consumeApproval: (id, expectedOp, opts) => new Escrow().consumeApproval(id, expectedOp, opts),   // HELPER-MODEL: fresh = the burn persists inside the store lock
    checkQuota: (id, op) => new Escrow().checkQuota(id, op),   // HELPER-MODEL: fresh = disk-coherent quotas
    isOpen: (svc) => new Escrow().isOpen(svc),   // HELPER-MODEL: circuit breaker is per-process; fresh is correct
    getSpendRate: (id) => getSpendRate(id),
    resetBudget: (id, b, o) => { const e = new Escrow(); e.setBudget(id, b, o); return e.getBudget(id, o); },   // HELPER-MODEL: fresh = disk-coherent; pass 77 fixed the phantom method; pass 83 workspace options
    beforeExecute: (ctx) => new Escrow().beforeExecute(ctx),   // HELPER-MODEL: fresh = disk-coherent gates
    afterExecute: (ctx) => new Escrow().afterExecute(ctx),   // HELPER-MODEL: fresh = disk-coherent spends
    getLayerStatus: () => ({ name: 'Escrow', type: 'budget_holds', enabled: true }),
    isOperationAllowed: (_op, _ctx) => ({ allowed: true }),
    getStatus: () => ({ enabled: true }),

    // Brain pipeline integration: execute middleware
    execute: async (ctx) => {
        const e = new Escrow();   // HELPER-MODEL: fresh = disk-coherent gates
        const result = await e.beforeExecute(ctx);
        if (!result.allowed) {
            throw new errors.VantError('Escrow denied', { code: errors.CODES.ESCROW_DENIED });
        }
        // (pass 251, issue #204) THE APPROVAL LANE IS NOW WIRED: when the
        // operation carries an op name that sits in approvalRequired, the
        // stage DENIES unless ctx.approvalId points at a live, unexpired,
        // matching approval — and CONSUMES it (single-use). Ops without an
        // op name (brain file loads) are unaffected. Persistence: the
        // consume is a disk-coherent mutation via this helper's save().
        if (ctx && typeof ctx.op === 'string' && e.needsApproval(ctx.op)) {
            const verdict = e.consumeApproval(ctx.approvalId, ctx.op);
            if (!verdict.approved) {
                throw new errors.VantError('Escrow approval required (' + (verdict.reason || 'refused') + ')',
                    { code: errors.CODES.ESCROW_DENIED, retryable: false, reason: 'E_ESCROW_APPROVAL_REQUIRED' });
            }
            // (round 20) no save() here: consumeApproval persisted the burn
            // together with the delete, inside one store-lock section.
        }
        return result;
    },

    // NEW: Island escrow (budget protection)
    gatherState,
    restoreState,
    reserveIsland: (island, cost = 10) => { const e = new Escrow(); const r = e.hold(`island:${island}`, cost); e.save(); return r; },   // fresh + persist (pass 83 fix, see hold/release)
    releaseIsland: (island) => { const e = new Escrow(); const r = e.release(`island:${island}`); e.save(); return r; },
    checkIslandQuota: () => new Escrow().checkQuota('islands', 'create'),   // HELPER-MODEL: fresh = disk-coherent quotas

    // Multibrain
    getBrainEscrowStatus,
    setBrainQuota,

    // ==================== WORKSPACE BUDGETS (pass 83) ====================
    // Org-pool + member-cap primitives over habitat workspaces. Every
    // helper builds a FRESH instance: disk-coherent, same HELPER-MODEL
    // contract as the budget helpers above (mutate -> auto-persist -> read
    // merges what is currently on disk). No stale process-resident state.
    setWorkspaceBudget: (ws, amount) => { const e = new Escrow(); e.setBudget(null, amount, { workspace: ws }); return e.getBudget(null, { workspace: ws }); },   // HELPER-MODEL: fresh = disk-coherent budgets
    // (Wave U3) Idempotent pool creation for scenario crews: set the size
    // ONLY when the pool row does not exist yet — a re-assembled crew never
    // silently refills a pool the governance drills already drained.
    ensureWorkspaceBudget: (ws, amount) => {
        const e = new Escrow();
        const existing = e.getBudget(null, { workspace: ws });
        if (existing.spent === 0 && existing.limit !== amount) {
            e.setBudget(null, amount, { workspace: ws });
            return e.getBudget(null, { workspace: ws });
        }
        return existing;
    },   // HELPER-MODEL: fresh = disk-coherent budgets (U3: idempotent create)
    getWorkspacePool: (ws) => new Escrow().getBudget(null, { workspace: ws }),   // HELPER-MODEL: fresh = disk-coherent budgets
    listWorkspacePools: () => new Escrow().listWorkspacePools(),   // HELPER-MODEL: fresh = disk-coherent budgets
    setWorkspaceMemberLimit: (ws, agentId, limit) => { const e = new Escrow(); e.setBudgetLimit(agentId, limit, { workspace: ws }); return e.getBudget(agentId, { workspace: ws }); },   // HELPER-MODEL: fresh = disk-coherent budgets
    workspaceCanSpend: (ws, agentId, amount) => new Escrow().canSpend(agentId, amount, { workspace: ws }),   // HELPER-MODEL: fresh = disk-coherent budgets
    workspaceRecordSpend: (ws, agentId, amount) => new Escrow().recordSpend(agentId, amount, { workspace: ws }),   // HELPER-MODEL: fresh = disk-coherent budgets

    // Multibrain Stack
    getStackEscrowStatus,

    // ==================== K3 KERNEL WITNESS (reference consumer) ====================
    // Pins + the vant-kernel conformance pack's adoption row consume these.
    kernelWitnessStatus,
    kernelWitnessSpend: _kernelWitnessSpend,   // deterministic pin door: attest a spend pair directly

    // ==================== CLOCK GUARD SEAMS (vant#637) ====================
    _resetEscrowClockGuard,
    clockRefusals,
    spendHistoryStats,

    // ==================== USAGE RECONCILIATION (vant#634) ====================
    // Module-level because the record is an audit row, not instance state: a
    // fresh consumer reads the same ledger posture metrics reads.
    recordUsage,
    reconcile,
    usageThreshold: _usageThreshold,
};

// ==================== MULTIBRAIN SUPPORT ====================

const _brainQuotas = {};

function getBrainEscrowStatus() {
    const brain = require('./brain');
    const brainName = brain.getCurrentBrain();
    return _brainQuotas[brainName] || { budget: 100, used: 0 };
}

function setBrainQuota(budget) {
    const brain = require('./brain');
    const brainName = brain.getCurrentBrain();
    _brainQuotas[brainName] = _brainQuotas[brainName] || { budget: 100, used: 0 };
    _brainQuotas[brainName].budget = budget;
    return true;
}

// ==================== MULTIBRAIN STACK SUPPORT ====================

/** Count persisted budget rows for one brain's escrow store (read-only). */
function _stackEscrowBudgetCount(brainName) {
    const Storage = require('./storage');
    const store = new Storage.FileStorage({
        basePath: path.resolve('models', 'private', brainName, 'orgchart')
    });
    if (!store.has('escrow.json')) return 0;
    const raw = store.read('escrow.json');
    if (raw === null || raw === undefined) return 0;
    const data = JSON.parse(raw);
    const budgets = data && data.budgets && typeof data.budgets === 'object' && !Array.isArray(data.budgets)
        ? data.budgets
        : null;
    return budgets ? Object.keys(budgets).length : 0;
}

function getStackEscrowStatus() {
    const brain = require('./brain');
    const stack = brain.getStack();
    const results = {
        source: 'stack',
        brains: stack,
        byBrain: {}
    };

    for (const brainName of stack) {
        try {
            results.byBrain[brainName] = brain.withActiveBrain(brainName, () => {
                const quota = getBrainEscrowStatus();
                return {
                    enabled: true,
                    budgets: _stackEscrowBudgetCount(brainName),
                    ...quota
                };
            });
        } catch (e) {
            results.byBrain[brainName] = { error: e.message };
        }
    }

    return results;
}

// ==================== HORCRUX GATHER/RESTORE ====================
let _singleton = null;
function _getEscrow() {
    if (!_singleton) {
        _singleton = new Escrow();
    }
    return _singleton;
}
function gatherState() {
    const e = _getEscrow();
    // (vant#635) the daily window is ONE disk row, not a map: answer it from a
    // fresh instance so a long-lived singleton cannot report a stale day.
    let daily;
    try {
        daily = new Escrow().dailyWindow();
    } catch (err) {
        daily = { refused: true, code: (err && err.code) || 'E_ESCROW_READ_FAILED', message: String((err && err.message) || err) };
    }
    return {
        budgets: Object.fromEntries(e._budgets),
        holds: Object.fromEntries(e._holds),
        approvals: Object.fromEntries(e._approvals),
        quotas: Object.fromEntries(e._quotas),
        // (vant#635) the daily window is operator surface: `vant escrow status`
        // prints its headroom, and a refused (untrusted-clock) read names why.
        // Spelled as an explicit key, not shorthand: the bin-truthfulness gate
        // reads return-object keys statically, and shorthand is invisible to it.
        daily: daily,
        count: e._budgets.size,
        gatheredAt: Date.now()
    };
}
/**
 * (round 51) Restore a gathered snapshot — validated, persisted, and ANSWERED.
 *
 * The old body installed every map it was handed and returned
 * `{restored:true}` unconditionally. Measured: `restoreState(null)` answered
 * `{restored:true,budgets:1}` having restored nothing; `restoreState({budgets:
 * 'zz'})` iterated a STRING with Object.entries and installed per-character
 * "budgets" (`{'0':'z','1':'z'}`), answered success, and never wrote to disk.
 * A restore is a durable claim, so: refuse a non-object payload, refuse a
 * field that is not a plain object (and install NOTHING — half a ledger is
 * worse than none and the caller cannot see which half), normalise budget
 * rows on the way in, persist, and report `persisted`. On a refused write the
 * prior maps come back, because a restore the disk refused did not happen.
 */
function restoreState(data) {
    const e = _getEscrow();
    if (!data || typeof data !== 'object' || Array.isArray(data)) {
        return { restored: false, reason: 'no_data', budgets: e._budgets.size, persisted: false };
    }
    const FIELDS = { budgets: '_budgets', holds: '_holds', approvals: '_approvals', quotas: '_quotas' };
    const accepted = {};
    const refused = [];
    for (const [field, prop] of Object.entries(FIELDS)) {
        if (data[field] === undefined || data[field] === null) continue;
        const value = data[field];
        if (typeof value !== 'object' || Array.isArray(value)) {
            refused.push({ field, reason: 'not_an_object', saw: Array.isArray(value) ? 'array' : typeof value });
            continue;
        }
        if (field === 'budgets') {
            const rows = {};
            for (const [key, row] of Object.entries(value)) {
                if (!row || typeof row !== 'object' || Array.isArray(row)) {
                    refused.push({ field, key, reason: 'not_an_object', saw: Array.isArray(row) ? 'array' : typeof row });
                    continue;
                }
                rows[key] = _normaliseBudgetRow(key, row);
            }
            accepted[prop] = rows;
            continue;
        }
        accepted[prop] = value;
    }
    if (refused.length) {
        return { restored: false, reason: 'invalid_payload', refused, budgets: e._budgets.size, persisted: false };
    }
    const props = Object.keys(accepted);
    if (!props.length) {
        return { restored: false, reason: 'no_data', budgets: e._budgets.size, persisted: false };
    }
    const before = {};
    for (const prop of props) before[prop] = e[prop];
    const beforeDeleted = { holds: e._deletedHolds, approvals: e._deletedApprovals };
    for (const prop of props) e[prop] = new Map(Object.entries(accepted[prop]));
    e._deletedHolds = new Set();
    e._deletedApprovals = new Set();   // (pass 257) the burn record rides home with the approvals

    const saved = e._persistVerdict();
    if (saved.saved === false) {
        for (const prop of props) e[prop] = before[prop];
        e._deletedHolds = beforeDeleted.holds;
        e._deletedApprovals = beforeDeleted.approvals;
        _emit('escrow:restore:refused', { reason: saved.reason, code: saved.code, timestamp: Date.now() });
        return {
            restored: false,
            reason: 'persist_failed',
            persist: saved.reason || 'store-write-failed',
            code: saved.code || 'E_ESCROW_SAVE_FAILED',
            budgets: e._budgets.size,
            persisted: false
        };
    }
    return {
        restored: true,
        fields: props.map((p) => p.replace(/^_/, '')),
        budgets: e._budgets.size,
        persisted: saved.saved !== false && !saved.memoryOnly,
        ...(saved.memoryOnly ? { memoryOnly: true } : {})
    };
}

// ==================== K3 — KERNEL WITNESS (labs/prd-kernel.md §3 wiring map, escrow row) ====================
// The REFERENCE CONSUMER. Adoption shape per §4: "register as the reference
// consumer (smallest lift)" — registers as 'escrow' with the two verbs the
// map wires first: census of budgets; attest of spend pairs. Registration +
// verb wiring ONLY — escrow's budget/hold/approval semantics are untouched
// (the §8 verification law: no consumer rewritten during adoption).
//
// Clerk-not-judge (§2 Q8): the kernel is the clerk of the record with
// refusal teeth, NOT escrow's judge. A kernel refusal journals itself (the
// kernel's own invariant) and surfaces through escrow's event bus — but it
// NEVER mutates escrow's spend verdicts or blocks its flows.
//
// Kernel-time honesty (§6d #1): every basis is a JOURNAL SEQ the kernel can
// verify. Wall clock enters the journal only as caller-supplied decoration
// and escrow never supplies one — determinism is structural, not tested.
//
// Deliberate census-visible gap (invariant 3, the law that makes it work):
// escrow does NOT wire retire or succeed — the gap names itself in every
// kernel.census() until those verbs land, which is the contract working
// exactly as specified (visible absence, never silent partial adoption).

const KERNEL_WITNESS_VERBS = ['census', 'attest'];
let _kernelBasis = null;   // the dated census seq all spend attests inherit (invariant 2)

/** census of budgets (the escrow §4 row: "already ~census — budgets are
 * enumerated"). Lists the OBSERVABLE budget surfaces: the singleton's live
 * budget map + the per-brain quotas, each entry { id, at, kind } with a
 * dated `at` (journal position, never a wall clock). An unobservable
 * surface degrades to a partial listing — the census stays an honest
 * enumeration, never a silent pretend. */
function _kernelCensusListing() {
    const seq = kernel.time().seq;   // dated at the census gate itself
    const entries = [];
    try {
        for (const key of _getEscrow()._budgets.keys()) {
            entries.push({ id: `budget:${key}`, at: seq, kind: 'budget' });
        }
    } catch (_e) { /* the list shows what is observable; the store's own failure is escrow's loud path */ }
    for (const brainName of Object.keys(_brainQuotas)) {
        entries.push({ id: `brain-quota:${brainName}`, at: seq, kind: 'brain-quota' });
    }
    return entries;
}

/** Registration (idempotent — the seed's register refuses duplicates, and a
 * re-register after an external reset is EXACTLY the healing this needs). */
function _witnessRegister() {
    kernel.register({
        name: 'escrow',
        scope: 'budgets + spend tracking (reference consumer, labs/prd-kernel.md §3 wiring map row 1)',
        verbs: {
            census: _kernelCensusListing,
            attest: () => ({ witnessed: true }),   // the record IS the journal entry; the chunk returns a witness token
        },
    });
}

/** attest of spend pairs (escrow's row): claim = the spend pair, basis = a
 * dated census entry behind it (invariant 2, enforced by the gate). The
 * first witness runs a KERNEL-GATED census — the verb entry the census
 * journals IS the dated basis. A kernel refusal (external reset, shrunken
 * journal) self-heals once (re-register + re-basis + retry); a second
 * failure emits the refusal on escrow's event bus and steps aside —
 * fail-closed in the KERNEL's ledger, never-silent in escrow's record.
 * Escrow's own spend verdicts return untouched either way. */
function _kernelWitnessSpend(agentId, amount) {
    for (let attempt = 0; attempt < 2; attempt++) {
        try {
            const journalLen = kernel.journal().length;
            const basisStale = _kernelBasis === null || _kernelBasis < 1 || _kernelBasis > journalLen;
            if (journalLen === 0) {
                _witnessRegister();   // fresh kernel ledger: roster first, then the census that dates
            }
            if (basisStale) {
                _kernelBasis = kernel.gate('census', 'escrow', {}).time.seq;
            }
            const out = kernel.gate('attest', 'escrow', {
                claim: `spend:${agentId}:${amount}`,
                basis: { at: _kernelBasis },
                detail: { agentId: String(agentId), amount: String(amount), pair: 'spend' },
            });
            return { witnessed: true, seq: out.time.seq };
        } catch (e) {
            if (attempt === 0) {
                _kernelBasis = null;
                try {
                    _witnessRegister();
                    continue;
                } catch (_regErr) { /* fall through to the honest event */ }
            }
            _emit('escrow:kernelWitnessRefused', {
                code: (e && e.code) || null,
                message: String((e && e.message) || e).slice(0, 140),
            });
            return { witnessed: false, code: (e && e.code) || null };
        }
    }
}

/** Honest status for the pins + the conformance pack's adoption row:
 * computes from the LIVE census (never a cached flag) and heals first. */
function kernelWitnessStatus() {
    try {
        _witnessRegister();
    } catch (_e) { /* registered already, or the seed refused: the live census read below is the truth either way */ }
    const c = kernel.census();
    const mine = c.consumers.find((x) => x.name === 'escrow') || null;
    return {
        registered: !!mine,
        verbs: mine ? mine.verbs : [],
        missingVerbs: mine ? mine.missingVerbs : ['retire', 'succeed'],
        wiredVerbs: KERNEL_WITNESS_VERBS,
        journalEntries: c.entries,
        kernelTime: c.time,
    };
}
