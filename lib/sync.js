/**
 * Vant Sync Manager (v0.8.6)
 * WITH EVENT EMISSIONS - sync operations emit globally
 *
 * Sync brain to multiple providers for redundancy.
 * Read from any provider, write to all.
 * Auto-failover on failure.
 * Rebase sync when providers recover.
 *
 * Usage:
 *   const sync = require('./sync');
 *   await sync.pushAll();              // Broadcast to all
 *   await sync.pullAny();             // Pull from first available
 *   await sync.rebase('github');      // Rebase stale provider
 *
 * SECURITY:
 *   - Validates all tokens before use
 *   - No sensitive data in logs
 *   - Provider-specific rate limiting
 *   - Atomic operations where possible
 *   - Recursion guards to prevent sync loops
 */

const guard = require('./recursion');  // Unified recursion guard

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

const _fs = require('fs');
const path = require('path');
const vaf = require('./vaf');
const _network = require('./network');
const remote = require('./remote');
const escrow = require('./escrow');
const errors = require('./error');
const { CircuitBreaker } = require('./qos');
const audit = require('./audit');

// (round 67) The private `_getSandbox()` helper is gone: every capability
// question here goes through lib/gate.js, which distinguishes "no sandbox in
// this install" from "the sandbox module is present but unusable" (the old
// helper answered null for both, and every caller read that as "skip the
// gate").

// (r10) Routed through the shared gate.js helper — see lib/vaf.js for the
// full rationale. The inline probe called sandbox.canRead()/canWrite() (the
// STATIC verdict) and swallowed its own refusal in `catch (e) {}`, so an
// explicit deny never fired. gate.js consults sandbox.can(), allows the
// untouched stub with one advisory, and enforces once configured.
function _checkRead() {
    const gate = require('./gate');
    const verdict = gate.checkCapability('canRead', { scope: 'sync' });
    if (!verdict.allowed) {
        throw new errors.VantError('Read permission required' + gate.refusalDetail(verdict), { code: errors.CODES.STORAGE_READ_DENIED, retryable: false });
    }
}

function _checkWrite() {
    const gate = require('./gate');
    const verdict = gate.checkCapability('canWrite', { scope: 'sync' });
    if (!verdict.allowed) {
        throw new errors.VantError('Write permission required' + gate.refusalDetail(verdict), { code: errors.CODES.STORAGE_WRITE_DENIED, retryable: false });
    }
}

/**
 * (round 67) The per-record RLS assert for provider bookkeeping.
 *
 * `saveProviderState()`/`getProviderState()` were written with a "RLS check
 * (REQUIRED)" that called `_checkWrite(options.userCtx, resource)` - and
 * `_checkWrite` takes no arguments, so the context and the resource were
 * dropped and the only check that ran was the global capability gate. A
 * policy that denied the row was never consulted, while the function
 * signature kept demanding a userCtx (the requirement read as enforcement).
 *
 * The shape here is the one rounds 61/64 established: an explicit context is
 * enforced synchronously (an async-only policy cannot be enforced on this
 * path, so it refuses instead of running after the operation), `assertSync`'s
 * throw reaches the caller, and the internal-actuator convention (no
 * userCtx) stays pass-through.
 */
function _assertRls(userCtx, resource, operation) {
    if (!userCtx) return;
    const sandbox = require('./gate').getSandbox();
    if (!sandbox) return; // genuinely absent: the documented standalone posture
    if (sandbox._sandboxUnavailable) {
        throw new errors.VantError('RLS denied: the sandbox module is present but unusable, so the policy cannot be enforced', {
            code: errors.CODES.RLS_DENIED, retryable: false
        });
    }
    const rls = sandbox.rls;
    if (!rls) return; // no policy attached: open record
    if (typeof rls.assertSync !== 'function') {
        throw new errors.VantError('RLS denied: the attached policy exposes no assertSync, so it cannot be enforced on this synchronous path', {
            code: errors.CODES.RLS_DENIED, retryable: false
        });
    }
    rls.assertSync(userCtx, resource, operation);
}

// (vant#448) `_checkNetwork` was the LAST member of the r10 swallowed-throw
// class, kept fail-open with an honest note on it: the probe swallowed its
// own refusal and `canNetwork` could never be true, so enforcing would have
// refused every sync. Both halves are real now:
//  - the capability is GRANTABLE end to end: a durable `network` grant
//    (`vant org grant --scopes ...,network --persist`), a sudo task scope, or
//    a static capability all answer `sandbox.can('canNetwork') === true`;
//  - lib/boot.js applies an explicit first-run posture that names `canNetwork`
//    from the boot scopes (false without `network`, true with it), so a boot
//    without the scope refuses by name. There is no boot-floor exception: a
//    host-configured sandbox without canNetwork refuses the same way. The only
//    allow is the untouched standalone stub, which gate.js documents and warns
//    about once per process (R10-2).
function _checkNetwork() {
    // (round 67) Ask the gate's accessor, not a private require. The local
    // `_getSandbox()` answered null for BOTH "no sandbox in this install" and
    // "the sandbox module failed to load", so an unusable module read as the
    // standalone posture and allowed the transfer. Presence without a usable
    // verdict is not absence: the gate's stand-in refuses by name.
    const sb = require('./gate').getSandbox();
    if (!sb) return; // genuinely absent: standalone usage
    if (sb._sandboxUnavailable) {
        throw new errors.VantError('Network permission cannot be judged: the sandbox module is present but unusable (' +
            (sb._sandboxUnavailable.message || sb._sandboxUnavailable.code || 'unknown') + ')', {
            code: errors.CODES.NETWORK_DENIED,
            retryable: false
        });
    }
    if (typeof sb.can !== 'function') return; // foreign export: the gate answers for it above

    const gate = require('./gate');
    const verdict = gate.checkCapability('canNetwork', { scope: 'sync' });
    if (verdict.allowed) return; // untouched standalone stub (one advisory), or a real grant

    throw new errors.VantError('Network permission required (canNetwork)' + gate.refusalDetail(verdict), {
        code: errors.CODES.NETWORK_DENIED,
        retryable: false
    });
}

// ==================== P2 #25: PROVIDER-OP WALL CLOCK ====================
// Belt-and-suspenders over the connectors' own _requestJson/_gitOpts
// timeouts: caps ANY provider op so a hung op (HTTP, git child, or an
// overridden method that never resolves) can no longer hang a sync
// broadcast/apply forever. Fails CLOSED with a coded, retryable error.
//
// (round 51) A wall clock is NOT a rollback. The race abandons the op; it
// cannot cancel a `git push` or a commit the provider already started, so a
// timed-out operation may still land after sync reported failure. The error
// and every result row built from it therefore say `timedOut:true` and
// `mayStillLand:true` instead of leaving the caller to infer a cancel that
// never happened.

// (pass 196 acceptance fix) Route the env through the config getter instead
// of a direct process.env read — the direct read was the one Wave G env
// straggler the sweep grep caught in lib/. Getter adds Number()-based
// parsing (exponent forms sane) and keeps resolution in ONE layer.
const SYNC_OP_TIMEOUT_MS = (() => {
    try {
        const v = require('./config').syncOpTimeoutMs();
        if (Number.isFinite(v) && v > 0) return v;
    } catch (e) { /* config unavailable — fall through to documented default */ }
    return 120000;
})();

function _capOp(promise, ms = SYNC_OP_TIMEOUT_MS, label = 'provider op') {
    let timer = null;
    const timeout = new Promise((_, reject) => {
        timer = setTimeout(() => {
            const err = new errors.VantError(`${label} timed out after ${ms}ms`, {
                code: errors.CODES.NETWORK_TIMEOUT,
                retryable: true,
                details: { label, timeoutMs: ms, timedOut: true, mayStillLand: true }
            });
            // Carried on the error itself so a caller that only sees `e` (the
            // bin layer, an audit trail) can tell a wall clock from a refusal.
            err.timedOut = true;
            err.mayStillLand = true;
            reject(err);
        }, ms);
    });
    return Promise.race([Promise.resolve(promise), timeout]).finally(() => clearTimeout(timer));
}

/**
 * The fields a wall-clock refusal adds to a result row: the op was ABANDONED,
 * not cancelled, so it may still land. `null` for every other failure, so a
 * spread adds nothing to an ordinary error row.
 */
function _timeoutVerdict(e) {
    if (!e || e.code !== errors.CODES.NETWORK_TIMEOUT) return null;
    return { timedOut: true, mayStillLand: true };
}

/**
 * Fold the per-row verdict onto the aggregate answer: when ANY provider op was
 * abandoned by the wall clock, the sync result itself says the failure is not
 * a rollback. Untouched for every other outcome.
 */
function _withTimeoutVerdict(out, results) {
    const rows = results && typeof results === 'object' ? Object.values(results) : [];
    if (rows.some(r => r && r.timedOut === true)) {
        out.timedOut = true;
        out.mayStillLand = true;
    }
    return out;
}

// Use brain router for paths
// (R-2: provider/privacy state JSON route through storage.atomicWrite;
// read via readJson for parse-safe null on missing. Paths resolve per call
// so pushBrain() applies — the old module-load constants froze the first
// brain's path.)
const brain = require('./brain');
const MODELS_PATH = brain.getBrainPath();
const _syncStore = new (require('./storage').FileStorage)({
    basePath: path.resolve(process.cwd(), 'models')
});
function _providersRel() {
    return path.relative(path.resolve(process.cwd(), 'models'),
        path.join(brain.getBrainPath(), '.providers.json'));
}
function _privacyRel() {
    return path.relative(path.resolve(process.cwd(), 'models'),
        path.join(brain.getBrainPath(), '.privacy.json'));
}
const _PROVIDERS_PATH = path.join(MODELS_PATH, '.providers.json');

// System user context for internal sync operations
const SYSTEM_USER_CTX = { userId: 'system', role: 'system', workspace: 'default' };

/**
 * Save provider state
 * @param {string} provider - Provider name
 * @param {string} status - Status
 * @param {number} lastSync - Last sync timestamp
 */
function saveProviderState(provider, status, lastSync, options = {}) {
    // RLS check (REQUIRED)
    if (!options.userCtx) {
        throw new errors.VantError('EINVAL: userCtx required for saveProviderState', { code: errors.CODES.VAF_REQUIRED_FIELD });
    }
    _assertRls(options.userCtx, '_sync:provider:' + provider, 'write');
    _checkWrite();

    const rel = _providersRel();
    const states = _parseProviderStates(_syncStore.read(rel));
    const previous = states[provider] || {};
    // (vant#628) The remote tips this install last synced, per branch. They
    // are EVIDENCE, not status: the next sync compares the remote against
    // them to tell an advance from a rewrite. Merged (never replaced) so a
    // status write does not erase the history the guard reads.
    const tips = Object.assign({}, previous.tips || {}, options.tips || {});
    states[provider] = Object.assign({}, previous, {
        status,
        lastSync,
        updated: new Date().toISOString(),
        ...(Object.keys(tips).length ? { tips } : {})
    });
    _syncStore.write(rel, JSON.stringify(states, null, 2));
}

/**
 * (round 43) Bookkeeping is not the operation's verdict. A denied state
 * write used to demote a push that HAD landed to `success:false`, and the
 * failure-path write could throw again and escape pushAll/pullAny entirely.
 * Run bookkeeping through this: report the bookkeeping error, never let it
 * rewrite or abort the operation's answer.
 * @returns {string|null} the bookkeeping error message, or null
 */
function _safeBookkeeping(fn, label) {
    try {
        fn();
        return null;
    } catch (e) {
        const msg = (e && e.message) ? e.message : String(e);
        audit.warn(`[Sync] ${label} bookkeeping failed: ${msg}`);
        return msg;
    }
}

/**
 * Get provider state
 * @param {string} provider - Provider name
 * @returns {object|null}
 */
function getProviderState(provider, options = {}) {
    // RLS check (REQUIRED)
    if (!options.userCtx) {
        throw new errors.VantError('EINVAL: userCtx required for getProviderState', { code: errors.CODES.VAF_REQUIRED_FIELD });
    }
    _assertRls(options.userCtx, '_sync:provider:' + provider, 'read');
    _checkRead();

    const content = _syncStore.read(_providersRel());
    if (!content) return null;
    return _parseProviderStates(content)[provider] || null;
}

/**
 * Parse .providers.json. The file is bookkeeping (last status/sync per
 * provider): a corrupt copy must not throw out of the sync path -- that
 * turned a SUCCESSFUL pull into a SyntaxError (and the catch's own
 * saveProviderState threw again). Corrupt = warn loudly, start fresh.
 */
function _parseProviderStates(content) {
    if (!content) return {};
    try {
        const parsed = JSON.parse(content);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed;
    } catch (e) { /* fall through to the loud reset below */ }
    audit.warn('[Sync] .providers.json is corrupt - provider state starts fresh');
    return {};
}

// ==================== REMOTE MOVE GUARD (vant#628) ====================
//
// THE DEFECT. `pull()` ran `git pull origin <branch>`, which on a clean local
// tip MERGES a diverged remote. A force-pushed (rewritten) remote therefore
// landed as a merge commit and the pull reported success - the local install
// accepted a wholesale replacement as "the newer truth". A push had the
// mirror-image gap: it leaned on git's non-fast-forward refusal, which says
// nothing when the remote was REWOUND, and nothing at all to a provider that
// does not speak git.
//
// THE GUARD. Every sync records the remote tip it last accepted, per branch
// (`saveProviderState(..., { tips })`). The next sync fetches the tip and asks
// one question: is the last accepted tip an ancestor of the new one? Yes =
// the remote advanced. No, in either direction = the remote was REWRITTEN (a
// rewind is the same defect pointing backwards) and the sync REFUSES typed
// `SYNC_CONFLICT`, naming both tips. The operator's explicit override is
// `force: true` (or `options.allowRewrite`) / `VANT_SYNC_ALLOW_REWRITE=1`.
//
// A provider that does not expose the git reads (a test double, a non-git
// connector) is skipped, never guessed at: the guard is additive.

/**
 * Pure classification: how did the remote tip move?
 * @param {string} prev last accepted tip
 * @param {string} next the tip the remote reports now
 * @param {boolean} prevReachesNext prev is an ancestor of next (fast-forward)
 * @param {boolean} nextReachesPrev next is an ancestor of prev (rewind)
 * @returns {'first'|'same'|'advance'|'rewind'|'rewrite'}
 */
function classifyRemoteMove(prev, next, prevReachesNext, nextReachesPrev) {
    if (!prev) return 'first';
    if (!next) return 'first';
    if (prev === next) return 'same';
    if (prevReachesNext) return 'advance';
    if (nextReachesPrev) return 'rewind';
    return 'rewrite';
}

function _syncOverride(options) {
    return !!(options && (options.force === true || options.allowRewrite === true))
        || process.env.VANT_SYNC_ALLOW_REWRITE === '1';
}

function _lastTip(name, branch) {
    try {
        const state = getProviderState(name, { userCtx: SYSTEM_USER_CTX });
        return (state && state.tips && typeof state.tips[branch] === 'string') ? state.tips[branch] : null;
    } catch (e) {
        return null;   // bookkeeping denial is not evidence of a rewrite
    }
}

function _refreshGuard(provider) {
    return typeof provider.fetchBranch === 'function'
        && typeof provider.remoteHead === 'function'
        && typeof provider.isAncestor === 'function';
}

function _rewriteRefusal(name, branch, verdict, prev, next, what) {
    const shortPrev = String(prev || '').slice(0, 12);
    const shortNext = String(next || '').slice(0, 12);
    return new errors.VantError(
        `sync ${name}: the remote branch ${branch} was REWRITTEN (${verdict}): last accepted tip ${shortPrev} -> ${shortNext}; ` +
        'refusing to ' + what + ' a rewritten remote. If this is deliberate, rerun with force: true (MCP) or VANT_SYNC_ALLOW_REWRITE=1.',
        {
            code: errors.CODES.SYNC_CONFLICT,
            retryable: false,
            details: { provider: name, branch, verdict, previous: prev, next, override: 'force' }
        });
}

/**
 * The pull-side guard: fetch the branch, compare the remote tip with the last
 * accepted one. Returns the verdict (and the tip to record); throws
 * `SYNC_CONFLICT` on a rewrite/rewind without the explicit override.
 */
async function _guardPullMove(provider, name, branch, options, opMs) {
    if (!_refreshGuard(provider)) return { ok: true, verdict: 'unsupported' };
    const branchName = branch || (typeof provider.currentBranch === 'function'
        ? await _capOp(provider.currentBranch(), opMs, `${name}:guard:branch`)
        : null);
    if (!branchName) return { ok: true, verdict: 'unsupported' };
    await _capOp(provider.fetchBranch(branchName), opMs, `${name}:guard:fetch`);
    const next = await _capOp(provider.remoteHead(branchName), opMs, `${name}:guard:head`);
    if (!next) return { ok: true, verdict: 'first', branch: branchName, tip: null };
    const prev = _lastTip(name, branchName);
    const prevReaches = prev && prev !== next ? await _capOp(provider.isAncestor(prev, next), opMs, `${name}:guard:ff`) : false;
    const nextReaches = (prev && prev !== next && !prevReaches)
        ? await _capOp(provider.isAncestor(next, prev), opMs, `${name}:guard:rewind`)
        : false;
    const verdict = classifyRemoteMove(prev, next, prevReaches, nextReaches);
    if (verdict === 'advance' || verdict === 'same' || verdict === 'first') {
        return { ok: true, verdict, branch: branchName, previous: prev, tip: next };
    }
    if (_syncOverride(options)) {
        return { ok: true, verdict, branch: branchName, previous: prev, tip: next, override: true };
    }
    throw _rewriteRefusal(name, branchName, verdict, prev, next, 'pull from');
}

/**
 * The push-side guard: a push may only fast-forward the remote. The remote
 * tip must be the last accepted one (no unseen move), behind HEAD (a normal
 * fast-forward), or absent (a genuinely new branch). A remote that advanced
 * unseen is "pull first"; a rewrite is a refusal; both are typed.
 */
async function _guardPushMove(provider, name, branch, options, opMs) {
    if (!_refreshGuard(provider) || typeof provider.headSha !== 'function') return { ok: true, verdict: 'unsupported' };
    const branchName = branch || (typeof provider.currentBranch === 'function'
        ? await _capOp(provider.currentBranch(), opMs, `${name}:guard:branch`)
        : null);
    if (!branchName) return { ok: true, verdict: 'unsupported' };
    await _capOp(provider.fetchBranch(branchName), opMs, `${name}:guard:fetch`);
    const next = await _capOp(provider.remoteHead(branchName), opMs, `${name}:guard:head`);
    if (!next) return { ok: true, verdict: 'first', branch: branchName, tip: null };
    const head = await _capOp(provider.headSha(), opMs, `${name}:guard:head-local`);
    if (!head) return { ok: true, verdict: 'unsupported', branch: branchName, tip: next };
    if (next === head) return { ok: true, verdict: 'same', branch: branchName, previous: next, tip: next };
    const remoteBehind = await _capOp(provider.isAncestor(next, head), opMs, `${name}:guard:behind`);
    if (remoteBehind) return { ok: true, verdict: 'behind', branch: branchName, tip: next };
    const remoteAhead = await _capOp(provider.isAncestor(head, next), opMs, `${name}:guard:ahead`);
    const prev = _lastTip(name, branchName);
    if (!remoteAhead && prev && next !== prev) {
        if (_syncOverride(options)) return { ok: true, verdict: 'rewrite', branch: branchName, previous: prev, tip: next, override: true };
        throw _rewriteRefusal(name, branchName, 'rewrite', prev, next, 'push over');
    }
    if (remoteAhead) {
        if (_syncOverride(options)) return { ok: true, verdict: 'ahead', branch: branchName, tip: next, override: true };
        throw new errors.VantError(
            `sync ${name}: the remote branch ${branchName} has commits this install has not seen (${String(head).slice(0, 12)} -> ${String(next).slice(0, 12)}); ` +
            'pull before pushing, or rerun with force: true (MCP) or VANT_SYNC_ALLOW_REWRITE=1 to attempt it anyway.',
            { code: errors.CODES.SYNC_CONFLICT, retryable: false, details: { provider: name, branch: branchName, verdict: 'ahead', local: head, next } });
    }
    return { ok: true, verdict: 'diverged', branch: branchName, tip: next, previous: prev };
}

function _recordTip(name, branch, tip) {
    if (!branch || !tip) return null;
    return _safeBookkeeping(() => saveProviderState(name, 'healthy', Date.now(), {
        userCtx: SYSTEM_USER_CTX, tips: { [branch]: tip }
    }), name + ':tip');
}

/**
 * Circuit Breaker Configuration
 * These are configurable via config.ini or env vars
 */

// Use qos CircuitBreaker full mode
let circuitBreaker = null;
function _getCircuitBreaker() {
    if (!circuitBreaker) {
        circuitBreaker = new CircuitBreaker({
            mode: 'full',
            file: '.circuit-sync.json',
            basePath: MODELS_PATH,
            threshold: 5,
            backoff: { base: 1000, max: 30000, multiplier: 2 },
            autoRetry: true
        });
    }
    return circuitBreaker;
}

// Backward compatible wrappers
function isCircuitClosed(provider) {
    return _getCircuitBreaker().isClosed(provider);
}

function recordFailure(provider) {
    _getCircuitBreaker().recordFailure(provider);
}

function recordSuccess(provider) {
    _getCircuitBreaker().recordSuccess(provider);
}

function getAllCircuits() {
    return _getCircuitBreaker().getAllStates();
}

function _escrowAllows(verdict) {
    return verdict && typeof verdict === 'object' ? verdict.allowed === true : verdict === true;
}

/** Debit one admitted sync operation (10 credits). Fails closed on refusal. */
function _recordSyncSpend(name, results) {
    if (typeof escrow.recordSpend !== 'function') return true;
    let spend;
    try {
        spend = escrow.recordSpend('sync', 10);
    } catch (e) {
        spend = { recorded: false, error: (e && e.message) || 'budget spend failed', code: e && e.code };
    }
    if (!spend || spend.recorded !== true) {
        const reason = (spend && (spend.reason || spend.error)) || 'budget spend refused';
        audit.info(`[Sync] ${name}: SKIPPED (budget spend refused: ${reason})`);
        results[name] = {
            success: false,
            error: 'Budget exceeded',
            code: (spend && spend.code) || 'BUDGET_EXCEEDED',
            reason
        };
        return false;
    }
    return true;
}

function getConfiguredProviders() {
    // Test DI seam (P2 #23/#24): when fakes are registered via
    // _setTestProvider the map is AUTHORITATIVE and exclusive.
    // (round-2 audit) It used to APPEND to the real providers. In a working
    // tree GITHUB_TOKEN is set and detectRepoFromRemote() resolves the
    // origin remote, so GitHubProvider.isConfigured() is true — every test
    // that injected a fake therefore ALSO drove a real `git add -A && git
    // commit` against the live repo (the "p2-25 cap test" commit landed
    // exactly this way). Exclusivity makes an injected fake hermetic: no
    // test can mutate the working tree through the real connector again.
    if (_testProviders.size > 0) {
        const fakes = [];
        for (const provider of _testProviders.values()) {
            if (provider.isConfigured()) fakes.push(provider);
        }
        return fakes;
    }

    const providers = remote.getAllProviders();

    const configured = [];
    for (const [_name, provider] of Object.entries(providers)) {
        if (provider.isConfigured()) {
            configured.push(provider);
        }
    }

    return configured;
}

// ---------- Test provider DI (test-only; empty in production) ----------
const _testProviders = new Map();
function _setTestProvider(name, fake) { _testProviders.set(name, fake); }
function _clearTestProviders() { _testProviders.clear(); }

/**
 * Push brain to all configured providers (Broadcast)
 * @param {object} options - { commitMessage, force }
 * @returns {object} Results per provider
 */
async function pushAll(options = {}) {
    // Recursion guard: prevent infinite sync loops
    const depthCheck = guard.check('sync:push');
    if (!depthCheck.allowed) {
        throw new errors.VantError('Sync recursion exceeded', { code: errors.CODES.BRAIN_LOAD_FAIL });
    }

    try {
        _checkNetwork();
        _emit('sync:push:starting', { providers: getConfiguredProviders().length, timestamp: Date.now() });

        const {
            commitMessage = 'Vant sync update',
            _force = false
        } = options;
        // `_force` is the historical alias; both spellings reach the guard.
        if (_force) options = Object.assign({}, options, { force: true });

        vaf.check(commitMessage, {
            type: 'string',
            name: 'commitMessage',
            maxLength: 100000
        });

        // (round 16) pushPublic()/pushPrivate() select a privacy-filtered
        // subset. Without this override both verbs broadcast to everything,
        // which is the opposite of what the flags say.
        const providers = Array.isArray(options.providers) ? options.providers : getConfiguredProviders();

        if (providers.length === 0) {
            return {
                success: false,
                error: 'No providers configured',
                code: 'CONFIG_MISSING',
                results: {}
            };
        }

        audit.info(`[Sync] Broadcasting to ${providers.length} providers...`);

        const results = {};
        const providerErrors = [];

        for (const provider of providers) {
            const name = provider.getType();

            // Circuit breaker check
            if (!isCircuitClosed(name)) {
                audit.info(`[Sync] ${name}: SKIPPED (circuit open)`);
                results[name] = { success: false, error: 'Circuit open' };
                continue;
            }

            // Budget check via escrow
            let budgetVerdict;
            try {
                budgetVerdict = escrow.canSpend('sync', 10);
            } catch (e) {
                budgetVerdict = { allowed: false, reason: (e && e.message) || 'budget check failed', code: e && e.code };
            }
            if (!_escrowAllows(budgetVerdict)) {
                audit.info(`[Sync] ${name}: SKIPPED (budget exceeded)`);
                results[name] = { success: false, error: 'Budget exceeded', ...(budgetVerdict && budgetVerdict.code ? { code: budgetVerdict.code } : {}) };
                continue;
            }

            try {
                audit.info(`[Sync] Pushing to ${name}...`);

                const opMs = (Number.isFinite(options.opTimeoutMs) && options.opTimeoutMs > 0)
                    ? options.opTimeoutMs : SYNC_OP_TIMEOUT_MS;
                // (vant#628) The remote must not have moved unseen. The guard
                // runs BEFORE the commit: a refusal must leave the working tree
                // unpublished, not publish and then apologize.
                const move = await _guardPushMove(provider, name, null, options, opMs);
                if (!_recordSyncSpend(name, results)) continue;
                await _capOp(provider.commit(commitMessage, { all: true }), opMs, `${name}:commit`);
                const pushedBranch = await _capOp(provider.push(), opMs, `${name}:push`);
                // Record the tip the push left behind, not the one it read:
                // the next guard must compare against the commit we published.
                const tipBranch = (move && move.branch) || (typeof pushedBranch === 'string' ? pushedBranch : null);
                if (tipBranch && typeof provider.remoteHead === 'function') {
                    const fresh = await _capOp(provider.remoteHead(tipBranch), opMs, `${name}:tip`).catch(() => null);
                    _recordTip(name, tipBranch, fresh || null);
                } else if (tipBranch) {
                    _recordTip(name, tipBranch, (move && move.tip) || null);
                }

                const stateError = _safeBookkeeping(() => saveProviderState(name, 'healthy', Date.now(), { userCtx: SYSTEM_USER_CTX }), name);
                results[name] = stateError ? { success: true, stateError } : { success: true };
                _safeBookkeeping(() => recordSuccess(name), name + ':circuit');
                audit.info(`[Sync] ${name}: ✓`);

            } catch (e) {
                results[name] = { success: false, error: e.message, code: e.code || null, ...(_timeoutVerdict(e) || {}) };
                providerErrors.push({ provider: name, error: e.message, code: e.code || null, ...(_timeoutVerdict(e) || {}) });
                _safeBookkeeping(() => saveProviderState(name, 'stale', getProviderState(name, { userCtx: SYSTEM_USER_CTX })?.lastSync || Date.now(), { userCtx: SYSTEM_USER_CTX }), name);
                _safeBookkeeping(() => recordFailure(name), name + ':circuit');
                audit.error(`[Sync] ${name}: ✗ (${e.message})`);
            }
        }

        const success = Object.values(results).some(r => r.success);

        // Events
        if (success) {
            _emit('sync:push:complete', { providers: Object.keys(results).length, successes: Object.values(results).filter(r => r.success).length, timestamp: Date.now() });
        } else {
            _emit('sync:push:failed', { error: 'All providers failed', timestamp: Date.now() });
        }

        return _withTimeoutVerdict({ success, results, errors: providerErrors }, results);
    } finally {
        // Release recursion guard
        guard.release('sync:push');
    }
}

/**
 * Pull brain updates from the first provider that succeeds.
 *
 * Symmetric with pushAll(): recursion guard, circuit breaker, escrow budget,
 * provider-state bookkeeping, events. Actually executes provider.pull() —
 * historically this function only fetched repo info and reported success
 * without pulling anything.
 *
 * @param {object} options - { provider: preferred provider type, branch }
 * @returns {object} { success, results, errors } per provider
 */
// ==================== (pass 184) WIRING candidate 3: transport verify (prd-canonicalization §7) ====================
// Wave F's RemoteTransport made verify() HONEST at the interface (base returns
// false — never a silent bless). Adoption wave 2: sync's provider stack gains
// an explicit verify step — a provider is verified when its repo is REACHABLE
// and the corpus snapshot taken THROUGH it matches the local corpus digest
// byte-for-byte (diffCorpus with zero drift). Like every verify in the codebase
// since Wave F: an unverifiable provider reports { verified: false, reason }
// — it is never silently blessed.

/**
 * Verify ONE provider: reach it, snapshot the corpus THROUGH it (a real
 * pull preview via getRepoInfo + a corpus diff before/after touching
 * NOTHING local: dryRun-style — reachability + an honest borrowed digest).
 * The honest verify here is: repo reachable + local corpus has a consistent
 * snapshot + conflict-marker scan is clean. It does NOT mutate the tree.
 *
 * @param {string} providerName - provider type (e.g. "github") or test DI key
 * @param {object} [options] - { opTimeoutMs }
 * @returns {{ provider: string, verified: boolean, reason?: string, repo?, drift? }}
 */
// (round 43) Optional remote-corpus capabilities a provider may expose so a
// verify can actually compare content. Deliberately small and documented:
//   getRemoteCorpus() / getSnapshot() -> [{ id, content }]
//   getTree('HEAD', true)             -> [{ path, type }]  (empty-repo detection)
const _REMOTE_CORPUS_METHODS = ['getRemoteCorpus', 'getSnapshot'];

function _remoteCorpusReader(provider) {
    for (const name of _REMOTE_CORPUS_METHODS) {
        if (typeof provider[name] === 'function') return name;
    }
    return null;
}

async function _compareRemoteCorpus(provider, method, opMs, localFiles, providerName) {
    const raw = await _capOp(provider[method](), opMs, `${providerName}:verify:corpus`);
    const remote = Array.isArray(raw) ? raw : (raw && Array.isArray(raw.files) ? raw.files : null);
    if (!remote) return { digestVerified: false, reason: 'remote_corpus_unavailable' };
    const after = remote
        .map(f => ({
            id: String(f && (f.id != null ? f.id : (f.name != null ? f.name : f.path)) || ''),
            content: String((f && f.content != null) ? f.content : '')
        }))
        .filter(f => f.id);
    const drift = diffCorpus(localFiles, after);
    return {
        digestVerified: true,
        drift,
        driftCount: drift.added.length + drift.updated.length + drift.removed.length
    };
}

async function _treeCoverage(provider, opMs, providerName) {
    const raw = await _capOp(provider.getTree('HEAD', true), opMs, `${providerName}:verify:tree`);
    const entries = Array.isArray(raw) ? raw : (raw && Array.isArray(raw.tree) ? raw.tree : []);
    const markdown = entries.filter(e => e && e.type !== 'tree' && /\.(md|json)$/i.test(String(e.path || '')));
    return { entries: entries.length, markdown: markdown.length };
}

/** Resolve one provider by own property (or the test map). Prototype-chain
 *  names such as `__proto__`, `constructor` and `toString` are NOT providers;
 *  they used to resolve to inherited non-provider objects and crash callers. */
function _resolveProvider(providerName) {
    const providers = remote.getAllProviders();
    let provider = null;
    if (typeof providerName === 'string' && Object.prototype.hasOwnProperty.call(providers, providerName)) {
        provider = providers[providerName];
    }
    if (!provider && _testProviders.has(providerName)) provider = _testProviders.get(providerName);
    if (!provider || typeof provider.isConfigured !== 'function') return null;
    return provider;
}

async function verifyProvider(providerName, options = {}) {
    const provider = _resolveProvider(providerName);
    if (!provider) {
        return { provider: providerName, verified: false, reason: 'not_found' };
    }
    if (!provider.isConfigured()) {
        return { provider: providerName, verified: false, reason: 'not_configured' };
    }
    try {
        _checkNetwork();
        const opMs = (Number.isFinite(options.opTimeoutMs) && options.opTimeoutMs > 0)
            ? options.opTimeoutMs : SYNC_OP_TIMEOUT_MS;
        const info = await _capOp(provider.getRepoInfo(), opMs, providerName + ':verify');
        const repo = `${info.owner}/${info.repo}`;
        // Current-branch check: a provider pointed at a branch that does not
        // exist remotely is NOT a verified mirror (a push would orphan).
        let branch = null;
        try { branch = await _capOp(provider.currentBranch(), opMs, providerName + ':verify:branch'); }
        catch (e) { /* branch probe is advisory */ }
        const snap = await _corpusSnapshotStrict();
        if (!snap.ok) {
            return {
                provider: providerName, verified: false, reason: 'snapshot_failed',
                detail: snap.error, basis: 'none', digestVerified: false, repo, branch
            };
        }
        const files = snap.files;
        const conflictMarkers = scanConflictMarkers(files.map(f => ({ name: f.id, content: f.content }))).length;

        // Honest verification: "reachable" is not "verified". When the
        // provider can expose its corpus, compare it byte-for-byte; when it
        // can only enumerate a tree, an empty repo is still caught. Only a
        // provider with NEITHER capability answers on reachability, and it
        // says so (digestVerified:false) instead of implying a match.
        const reader = _remoteCorpusReader(provider);
        if (reader) {
            const cmp = await _compareRemoteCorpus(provider, reader, opMs, files, providerName);
            const verified = cmp.digestVerified && cmp.driftCount === 0;
            return {
                provider: providerName,
                verified,
                reason: verified ? undefined : (cmp.digestVerified ? 'drift' : (cmp.reason || 'no_digest')),
                basis: cmp.digestVerified ? 'digest' : 'none',
                digestVerified: cmp.digestVerified,
                repo,
                branch,
                corpusFiles: files.length,
                remoteFiles: cmp.digestVerified ? cmp.drift.total : undefined,
                drift: cmp.digestVerified ? cmp.drift : undefined,
                conflictMarkers
            };
        }
        if (typeof provider.getTree === 'function') {
            const tree = await _treeCoverage(provider, opMs, providerName);
            if (tree.markdown === 0) {
                return {
                    provider: providerName, verified: false, reason: 'empty_remote',
                    basis: 'none', digestVerified: false, repo, branch,
                    corpusFiles: files.length, remoteEntries: tree.entries, conflictMarkers
                };
            }
            return {
                provider: providerName, verified: true, basis: 'reachability', digestVerified: false,
                repo, branch, corpusFiles: files.length, remoteEntries: tree.entries,
                remoteMarkdown: tree.markdown, conflictMarkers
            };
        }
        return {
            provider: providerName, verified: true, basis: 'reachability', digestVerified: false,
            repo, branch, corpusFiles: files.length, conflictMarkers
        };
    } catch (e) {
        // Honest: verify failed to VERIFY — not coerced into verified:true.
        return {
            provider: providerName,
            verified: false,
            reason: (e && e.message ? e.message : String(e)).slice(0, 200),
            code: (e && e.code) || null,
            ...(_timeoutVerdict(e) || {})
        };
    }
}

/**
 * Verify every configured provider in one call.
 * @returns {{ verified: number, broken: number, results: object }}
 */
async function verifyAllProviders(options = {}) {
    const names = [...new Set([
        ...Object.keys(remote.getAllProviders()),
        ..._testProviders.keys()
    ])];
    const results = {};
    let verified = 0, broken = 0;
    for (const name of names) {
        const r = await verifyProvider(name, options);
        results[name] = r;
        if (r.verified) verified++; else broken++;
    }
    return { verified, broken, results };
}

// ==================== P2 #23/#24: real pull apply + conflict handling ====================

/**
 * Diff two corpus snapshots (pure). before/after entries: {id, content}.
 * Returns {added, updated, removed, unchanged, total} with sorted name arrays.
 *
 * (round 43) There was no removal lane: it only walked `after`, so a pull
 * that DELETED a local brain file reported `{added:[],updated:[],unchanged:1}`
 * and the vanished file was never named. A mirror deletion is the one change
 * a user must see, so `removed` is part of the answer now.
 */
function diffCorpus(before, after) {
    const beforeMap = new Map((before || []).map(e => [e.id, e.content]));
    const afterMap = new Map((after || []).map(e => [e.id, e.content]));

    const added = [];
    const updated = [];
    const removed = [];
    let unchanged = 0;

    for (const [id, content] of afterMap) {
        if (!beforeMap.has(id)) {
            added.push(id);
        } else if (beforeMap.get(id) !== content) {
            updated.push(id);
        } else {
            unchanged++;
        }
    }
    for (const id of beforeMap.keys()) {
        if (!afterMap.has(id)) removed.push(id);
    }

    added.sort();
    updated.sort();
    removed.sort();
    return { added, updated, removed, unchanged, total: afterMap.size };
}

// Git conflict-marker signatures (line-start anchored, like git's own
// checkout-conflict detection). At least one of these in a brain file means
// an unresolved merge landed in the working tree.
const _CONFLICT_MARKERS = /^<{7}( |$)/m;    // <<<<<<<
const _CONFLICT_MARKERS_2 = /^={7}$/m;     // =======
const _CONFLICT_MARKERS_3 = /^>{7}( |$)/m; // >>>>>>>

/**
 * Scan brain files for unresolved conflict markers.
 * @param {Array<{name: string, content: string}>} files
 * @returns {string[]} file names carrying markers
 */
function scanConflictMarkers(files) {
    const hits = [];
    for (const f of files || []) {
        if (!f || typeof f.content !== 'string') continue;
        if (_CONFLICT_MARKERS.test(f.content) ||
            _CONFLICT_MARKERS_2.test(f.content) ||
            _CONFLICT_MARKERS_3.test(f.content)) {
            hits.push(f.name);
        }
    }
    return hits;
}

/**
 * Snapshot the current brain corpus as {id, content} pairs (async, uncached
 * read so the snapshot is honest).
 *
 * (round 43) This used to `return []` on failure — the docblock above said a
 * snapshot failure "must not fake a diff", but every caller then diffed
 * against the empty list and answered an all-zero, "nothing changed" diff
 * over a pull that had already landed files (and `loadCorpusFresh` swallowed
 * the read error too, so the catch never even fired). The strict form reports
 * the failure; a verdict surface says `snapshotFailed` instead.
 */
async function _corpusSnapshotStrict() {
    try {
        const corpus = await loadCorpusFresh();
        return { ok: true, files: corpus.map(c => ({ id: c.id, content: c.content })) };
    } catch (e) {
        audit.warn('[Sync] corpus snapshot failed: ' + e.message);
        return { ok: false, files: [], error: (e && e.message) ? e.message : String(e) };
    }
}

async function _corpusSnapshot() {
    return (await _corpusSnapshotStrict()).files;
}

// loadCorpus bypassing the module cache (invalidate first, then read).
// brain.loadCorpus() returns the WARM cache verbatim, so a stale cache would
// fake an all-unchanged diff and hide pulled/conflicted content.
// (round 43) A failed read THROWS now. The old `catch { return [] }` turned
// an unreadable brain into "the corpus is empty", which every diff read as a
// clean no-op.
async function loadCorpusFresh() {
    const brain = require('./brain');
    brain.invalidateCorpusCache();
    return await brain.loadCorpus();
}

async function pullAny(options = {}) {
    const depthCheck = guard.check('sync:pull');
    if (!depthCheck.allowed) {
        throw new errors.VantError('Sync recursion exceeded', { code: errors.CODES.BRAIN_LOAD_FAIL });
    }

    try {
        _checkNetwork();
        _emit('sync:pull:starting', { preference: options.preference, timestamp: Date.now() });

        const { provider: preference = null, branch = null } = options;

        const providers = getConfiguredProviders();

        if (providers.length === 0) {
            return {
                success: false,
                error: 'No providers configured',
                code: 'CONFIG_MISSING',
                results: {}
            };
        }

        // Reorder by preference
        if (preference) {
            providers.sort((a, b) => {
                if (a.getType() === preference) return -1;
                if (b.getType() === preference) return 1;
                return 0;
            });
        }

        const results = {};
        const providerErrors = [];
        // (vant#636) A FAILOVER MAY NOT DOWNGRADE THE POSTURE. The first
        // provider (after an explicit preference) is the posture baseline: a
        // later one that lacks a safety capability the baseline held is
        // refused BEFORE it is called, instead of serving with the #628
        // rewrite guard silently `unsupported`.
        const baselineProvider = providers[0];
        const refusedFallbacks = [];
        let servedBy = null;
        let servedFallback = false;

        for (const provider of providers) {
            const name = provider.getType();

            // Circuit breaker check
            if (!isCircuitClosed(name)) {
                audit.info(`[Sync] ${name}: SKIPPED (circuit open)`);
                results[name] = { success: false, error: 'Circuit open' };
                continue;
            }

            // Budget check via escrow
            let budgetVerdict;
            try {
                budgetVerdict = escrow.canSpend('sync', 10);
            } catch (e) {
                budgetVerdict = { allowed: false, reason: (e && e.message) || 'budget check failed', code: e && e.code };
            }
            if (!_escrowAllows(budgetVerdict)) {
                audit.info(`[Sync] ${name}: SKIPPED (budget exceeded)`);
                results[name] = { success: false, error: 'Budget exceeded', ...(budgetVerdict && budgetVerdict.code ? { code: budgetVerdict.code } : {}) };
                continue;
            }

            try {
                if (provider !== baselineProvider) {
                    const refusal = remote.failoverRefusal(baselineProvider, provider);
                    if (refusal) {
                        // Recorded, never called: a refused fallback's row says
                        // the capability that would have been lost.
                        results[name] = {
                            success: false,
                            code: refusal.code,
                            error: refusal.message,
                            capabilityRefused: true,
                            missing: refusal.missing
                        };
                        refusedFallbacks.push({ provider: name, code: refusal.code, missing: refusal.missing });
                        audit.warn(`[Sync] ${name}: SKIPPED (${refusal.code}) ${refusal.message}`);
                        continue;
                    }
                }
                audit.info(`[Sync] Pulling from ${name}...`);

                const opMs = (Number.isFinite(options.opTimeoutMs) && options.opTimeoutMs > 0)
                    ? options.opTimeoutMs : SYNC_OP_TIMEOUT_MS;
                const repoInfo = await _capOp(provider.getRepoInfo(), opMs, `${name}:repoInfo`);

                // (vant#628) Fetch + classify the remote tip BEFORE anything
                // is applied. A rewrite/rewind refuses typed here, so the pull
                // never reaches git's silent merge of a diverged remote.
                const move = await _guardPullMove(provider, name, branch, options, opMs);

                // P2 #23: honest corpus diff. Snapshot BEFORE the pull
                // (bypassing the corpus cache), pull, snapshot after.
                if (options.dryRun === true) {
                    const repo = `${repoInfo.owner}/${repoInfo.repo}`;
                    audit.info(`[Sync] ${name}: dry-run — pull skipped`);
                    // (vant#628) A dry run that lists no diff is a rumour. When
                    // the provider can read its corpus back, diff it against
                    // the local one; when it cannot, say that instead of an
                    // all-zero "nothing would change".
                    let applied = null;
                    let diffUnavailable = null;
                    const reader = _remoteCorpusReader(provider);
                    if (reader) {
                        try {
                            const cmp = await _compareRemoteCorpus(provider, reader, opMs, await _corpusSnapshot(), name);
                            if (cmp.digestVerified) applied = cmp.drift;
                            else diffUnavailable = cmp.reason || 'remote_corpus_unavailable';
                        } catch (e) {
                            diffUnavailable = 'remote corpus read failed: ' + (e && e.message ? e.message : String(e));
                        }
                    } else {
                        diffUnavailable = 'remote_corpus_unavailable';
                    }
                    results[name] = {
                        success: true, dryRun: true, repo,
                        ...(applied ? { applied } : {}),
                        ...(diffUnavailable ? { diffUnavailable } : {}),
                        remote: { verdict: move.verdict, branch: move.branch || null, previous: move.previous || null, tip: move.tip || null, ...(move.override ? { override: true } : {}) }
                    };
                    continue;
                }

                if (!_recordSyncSpend(name, results)) continue;
                const beforeSnap = await _corpusSnapshotStrict();
                const pulledBranch = await _capOp(provider.pull(branch), opMs, `${name}:pull`);
                const afterSnap = await _corpusSnapshotStrict();
                if (!beforeSnap.ok || !afterSnap.ok) {
                    // The pull may have landed files; no diff can be trusted,
                    // so the answer says exactly that instead of an all-zero
                    // "nothing changed" report.
                    const which = [!beforeSnap.ok ? 'before' : null, !afterSnap.ok ? 'after' : null].filter(Boolean).join('+');
                    const why = beforeSnap.ok ? afterSnap.error : beforeSnap.error;
                    const error = `corpus snapshot failed (${which}); the pull may have landed files but no diff can be trusted: ${why}`;
                    results[name] = {
                        success: false,
                        snapshotFailed: true,
                        branch: pulledBranch,
                        repo: `${repoInfo.owner}/${repoInfo.repo}`,
                        error
                    };
                    providerErrors.push({ provider: name, error });
                    _safeBookkeeping(() => saveProviderState(name, 'stale', getProviderState(name, { userCtx: SYSTEM_USER_CTX })?.lastSync || Date.now(), { userCtx: SYSTEM_USER_CTX }), name);
                    _safeBookkeeping(() => recordFailure(name), name + ':circuit');
                    audit.error(`[Sync] ${name}: ✗ (${error})`);
                    continue;
                }
                const applied = diffCorpus(beforeSnap.files, afterSnap.files);

                // New files landed on disk — drop the corpus cache so the
                // next read reflects the pulled state.
                try { require('./brain').invalidateCorpusCache(); } catch (e) {}

                // (vant#636) WHICH PROVIDER ACTUALLY SERVED. The answer and the
                // audit trail both name it, so "it kept working" can never hide
                // a different provider from an incident review.
                if (servedBy === null) {
                    servedBy = name;
                    servedFallback = provider !== baselineProvider;
                    const servedRow = { provider: name, fallback: servedFallback, branch: pulledBranch || null, at: Date.now() };
                    _emit('sync:pull:served', servedRow);
                    try { audit.log('sync:pull:served', servedRow); } catch (e) { /* the ledger never blocks a pull */ }
                }
                const pullStateError = _safeBookkeeping(() => saveProviderState(name, 'healthy', Date.now(), {
                    userCtx: SYSTEM_USER_CTX,
                    ...(move && move.branch && move.tip ? { tips: { [move.branch]: move.tip } } : {})
                }), name);
                results[name] = {
                    success: true,
                    branch: pulledBranch,
                    repo: `${repoInfo.owner}/${repoInfo.repo}`,
                    applied,
                    remote: { verdict: move.verdict, branch: move.branch || null, previous: move.previous || null, tip: move.tip || null, ...(move.override ? { override: true } : {}) },
                    ...(pullStateError ? { stateError: pullStateError } : {})
                };
                _safeBookkeeping(() => recordSuccess(name), name + ':circuit');
                audit.info(`[Sync] ${name}: ✓ pulled ${pulledBranch} (+${applied.added.length} ~${applied.updated.length} -${applied.removed.length})`);

            } catch (e) {
                results[name] = { success: false, error: e.message, code: e.code || null, ...(_timeoutVerdict(e) || {}) };
                providerErrors.push({ provider: name, error: e.message, code: e.code || null, ...(_timeoutVerdict(e) || {}) });
                _safeBookkeeping(() => saveProviderState(name, 'stale', getProviderState(name, { userCtx: SYSTEM_USER_CTX })?.lastSync || Date.now(), { userCtx: SYSTEM_USER_CTX }), name);
                _safeBookkeeping(() => recordFailure(name), name + ':circuit');
                audit.error(`[Sync] ${name}: ✗ (${e.message})`);
                continue;
            }
        }

        const success = Object.values(results).some(r => r.success);

        // Events
        if (success) {
            _emit('sync:pull:complete', { providers: Object.keys(results).length, successes: Object.values(results).filter(r => r.success).length, timestamp: Date.now() });
        } else {
            _emit('sync:pull:failed', { error: 'All providers failed', timestamp: Date.now() });
            // (round 43) The throw keeps its contract, but it carries the
            // per-provider rows: without them the reason a snapshot failed
            // (and whether files may have landed anyway) was unreachable for
            // the only-provider case.
            const failure = new errors.VantError('All providers failed', { code: errors.CODES.GITHUB_SYNC_FAIL, retryable: true });
            failure.results = results;
            failure.errors = providerErrors;
            // (vant#636) a refusal that left nothing to serve is part of the
            // failure's evidence, not a log line lost in the noise.
            failure.refusedFallbacks = refusedFallbacks;
            if (refusedFallbacks.length) {
                failure.message = failure.message + ' (refused fallback(s): '
                    + refusedFallbacks.map((r) => r.provider + ' lacks ' + r.missing.join(',')).join('; ') + ')';
            }
            // A timed-out pull may still have landed files; the thrown verdict
            // must say so, not just the rows it carries.
            const timedOut = Object.values(results).some(r => r.timedOut === true);
            if (timedOut) {
                failure.timedOut = true;
                failure.mayStillLand = true;
            }
            throw failure;
        }

        return _withTimeoutVerdict({
            success, results, errors: providerErrors,
            servedBy, servedFallback, refusedFallbacks
        }, results);
    } finally {
        guard.release('sync:pull');
    }
}

/**
 * Get sync status across all providers
 * @returns {object} Status per provider
 */
async function getStatus() {
    const providers = getConfiguredProviders();

    const status = {
        providers: {},
        lastSync: null,
        errors: []
    };

    for (const provider of providers) {
        const name = provider.getType();

        try {
            const branches = await _capOp(provider.listBranches(), SYNC_OP_TIMEOUT_MS, `${name}:listBranches`);
            const current = await _capOp(provider.currentBranch(), SYNC_OP_TIMEOUT_MS, `${name}:currentBranch`);

            status.providers[name] = {
                connected: true,
                branches: branches.length,
                current
            };
        } catch (e) {
            status.providers[name] = {
                connected: false,
                error: e.message,
                code: e.code || null,
                ...(_timeoutVerdict(e) || {})
            };
            status.errors.push({ provider: name, error: e.message, code: e.code || null, ...(_timeoutVerdict(e) || {}) });
        }
    }

    return status;
}

/**
 * Check if RAID mode is active
 * @returns {boolean}
 */
function isRAID() {
    const providers = getConfiguredProviders();
    return providers.length > 1;
}

/**
 * Rebase a stale provider
 * @param {string} providerName - Provider name to rebase
 * @param {object} [options] - { force, allowRewrite, opTimeoutMs }
 * @returns {object} Rebase result
 */
async function rebase(providerName, options = {}) {
    // P2 #24: structured results (callers + CLI report these); DI first so
    // test providers resolve exactly like real ones.
    options = options || {};
    const provider = _resolveProvider(providerName);

    if (!provider) {
        return {
            success: false,
            provider: providerName,
            code: 'NOT_FOUND',
            error: 'Provider ' + providerName + ' not found'
        };
    }

    if (!provider.isConfigured()) {
        return {
            success: false,
            provider: providerName,
            code: 'CONFIG_MISSING',
            error: 'Provider ' + providerName + ' not configured'
        };
    }

    _checkNetwork();

    // Escrow: admit and debit before any provider read or side effect. A
    // refused budget must leave pull/push (and the guard's remote reads)
    // untouched, and an admitted rebase charges the same 10-credit sync op.
    let budgetVerdict;
    try {
        budgetVerdict = escrow.canSpend('sync', 10);
    } catch (e) {
        budgetVerdict = { allowed: false, reason: (e && e.message) || 'budget check failed', code: e && e.code };
    }
    if (!_escrowAllows(budgetVerdict)) {
        audit.info(`[Sync] ${providerName}: SKIPPED (budget exceeded)`);
        return {
            success: false,
            provider: providerName,
            code: (budgetVerdict && budgetVerdict.code) || 'E_BUDGET_REFUSED',
            error: 'Budget exceeded'
        };
    }
    const spendResults = {};
    if (!_recordSyncSpend(providerName, spendResults)) {
        return { ...spendResults[providerName], provider: providerName };
    }

    audit.info(`[Sync] Rebasing ${providerName}...`);
    const opMs = (Number.isFinite(options.opTimeoutMs) && options.opTimeoutMs > 0)
        ? options.opTimeoutMs : SYNC_OP_TIMEOUT_MS;

    try {
        // P2 #24: real rebase semantics. Snapshot → pull → classify → scan →
        // push ONLY when the working tree is clean of conflict markers.
        // (vant#628 parity) The pull and push steps ride the same remote-move
        // guards as pullAny/pushAll, with force/allowRewrite/env override.
        const pulledMove = await _guardPullMove(provider, providerName, null, options, opMs);

        const beforeSnap = await _corpusSnapshotStrict();
        if (!beforeSnap.ok) {
            return { success: false, provider: providerName, snapshotFailed: true, code: 'BRAIN_LOAD_FAIL', error: 'corpus snapshot failed: ' + beforeSnap.error };
        }

        let pulledBranch;
        try {
            pulledBranch = await _capOp(provider.pull(), opMs, `${providerName}:pull`);
        } catch (pullErr) {
            // Classify the pull failure: git conflict text → needsManual.
            const msg = pullErr.message || '';
            if (/CONFLICT|conflict|Merge conflict|needs merge|uncommitted|would be overwritten/i.test(msg)) {
                audit.error(`[Sync] ${providerName}: pull conflict — manual resolution required`);
                return {
                    success: false,
                    provider: providerName,
                    conflict: true,
                    needsManual: true,
                    code: 'SYNC_CONFLICT',
                    error: msg.slice(0, 300)
                };
            }
            throw pullErr;
        }

        const afterSnap = await _corpusSnapshotStrict();
        if (!afterSnap.ok) {
            return { success: false, provider: providerName, snapshotFailed: true, code: 'BRAIN_LOAD_FAIL', error: 'corpus snapshot failed: ' + afterSnap.error };
        }
        const after = afterSnap.files;
        const applied = diffCorpus(beforeSnap.files, after);
        try { require('./brain').invalidateCorpusCache(); } catch (e) {}

        // Marker scan over the current brain corpus. A polluted brain file
        // must NEVER be pushed — that is how conflict soup propagates.
        const conflictedFiles = scanConflictMarkers(
            (after || []).map(c => ({ name: c.id, content: c.content }))
        );
        if (conflictedFiles.length > 0) {
            audit.error(`[Sync] ${providerName}: conflict markers in ${conflictedFiles.length} brain file(s) — push BLOCKED`);
            return {
                success: false,
                provider: providerName,
                conflict: true,
                needsManual: true,
                conflictedFiles,
                code: 'SYNC_CONFLICT',
                error: 'Unresolved conflict markers in brain files: ' + conflictedFiles.join(', ')
            };
        }

        // The pull landed an accepted remote state: record its tip before
        // guarding the push, exactly as pullAny does (_recordTip is safe).
        if (pulledMove && pulledMove.branch && pulledMove.tip) {
            _recordTip(providerName, pulledMove.branch, pulledMove.tip);
        }

        // Clean tree → push the reconciled state (wall-clock capped, P2 #25),
        // guarded so a rewritten/advanced remote refuses before publishing.
        const pushBranch = (pulledMove && pulledMove.branch) || (typeof pulledBranch === 'string' ? pulledBranch : null);
        const pushedMove = await _guardPushMove(provider, providerName, pushBranch, options, opMs);
        const pushedBranch = await _capOp(provider.push(), opMs, `${providerName}:push`);
        const tipBranch = (pushedMove && pushedMove.branch) || (typeof pushedBranch === 'string' ? pushedBranch : pushBranch);
        if (tipBranch && typeof provider.remoteHead === 'function') {
            const fresh = await _capOp(provider.remoteHead(tipBranch), opMs, `${providerName}:tip`).catch(() => null);
            _recordTip(providerName, tipBranch, fresh || (pushedMove && pushedMove.tip));
        } else if (tipBranch) {
            _recordTip(providerName, tipBranch, pushedMove && pushedMove.tip);
        }

        saveProviderState(providerName, 'healthy', Date.now(), { userCtx: SYSTEM_USER_CTX });
        audit.info(`[Sync] ${providerName}: Rebased ✓ (+${applied.added.length} ~${applied.updated.length})`);

        return { success: true, provider: providerName, branch: pulledBranch, applied, conflict: false, pushed: true };
    } catch (e) {
        audit.error(`[Sync] ${providerName}: Rebase failed (${e.message})`);
        return {
            success: false, provider: providerName, error: e.message, code: e.code || null,
            ...(_timeoutVerdict(e) || {})
        };
    }
}

/**
 * Mark provider as stale
 * @param {string} providerName - Provider name
 */
function markStale(providerName) {
    const state = getProviderState(providerName, { userCtx: SYSTEM_USER_CTX });
    saveProviderState(providerName, 'stale', state?.lastSync || Date.now(), { userCtx: SYSTEM_USER_CTX });
}

/**
 * Get provider count
 * @returns {number}
 */
function getProviderCount() {
    return getConfiguredProviders().length;
}

function getSummary() {
    // (round 16) This was hardcoded: defaultPrivacy 'dual' (no config file has
    // that value — hybrid_getPrivacyConfig defaults to 'private') and both repo
    // lists empty, so the banner never showed a repo the operator classified
    // and a successful --set looked inert.
    let privacy = null;
    try { privacy = hybrid_getPrivacyConfig(); } catch (e) { privacy = null; }
    let publicRepos = [];
    let privateRepos = [];
    try {
        publicRepos = _hybrid_getPublicRepos();
        privateRepos = _hybrid_getPrivateRepos();
    } catch (e) { /* config unreadable: report empty, never throw a banner */ }
    return {
        name: 'Sync',
        type: 'sync',
        enabled: true,
        defaultPrivacy: (privacy && privacy.defaultPrivacy) || 'private',
        publicRepos,
        privateRepos
    };
}

// ==================== MULTIBRAIN STACK SUPPORT ====================

/**
 * Get sync status from all brains in the stack
 * @returns {Object} Combined sync status
 */
function getStackSyncStatus() {
    const brain = require('./brain');
    const stack = brain.getStack();
    const results = {
        source: 'stack',
        brains: stack,
        byBrain: {}
    };

    for (const brainName of stack) {
        try {
            const summary = typeof brain.withActiveBrain === 'function'
                ? brain.withActiveBrain(brainName, () => getSummary())
                : getSummary();
            results.byBrain[brainName] = summary;
        } catch (e) {
            results.byBrain[brainName] = { error: e.message };
        }
    }

    return results;
}

/**
 * Get privacy config from all brains in the stack
 * @returns {Object} Combined privacy configs
 */
function getStackPrivacy() {
    const brain = require('./brain');
    const stack = brain.getStack();
    const results = {
        source: 'stack',
        brains: stack,
        byBrain: {}
    };

    for (const brainName of stack) {
        try {
            const privacy = typeof brain.withActiveBrain === 'function'
                ? brain.withActiveBrain(brainName, () => hybrid_getPrivacy())
                : hybrid_getPrivacy();
            results.byBrain[brainName] = privacy;
        } catch (e) {
            results.byBrain[brainName] = { error: e.message };
        }
    }

    return results;
}

module.exports = { getSummary,
    // Class
    Sync: class {
        constructor() {
            this._startTime = Date.now();
        }
        getSummary() {
            return { name: 'Sync', type: 'sync', enabled: true };
        }
        getLayerStatus() {
            return {
                name: 'Sync',
                type: 'sync',
                enabled: true,
                config: {},
                state: { uptime: Date.now() - this._startTime }
            };
        }
        isOperationAllowed(operationType, _context = {}) {
            return {allowed: true, layer: 'Sync'};
        }
        getStatus() {
            return {enabled: true};
        }
    },
    create: () => ({ getLayerStatus() { return {}; }, isOperationAllowed: () => ({allowed:true}), getStatus: () => ({enabled:true}) }),

    // Module functions
    pushAll,
    pullAny,
    getStatus,
    isRAID,
    getProviderCount,
    getConfiguredProviders,
    rebase,
    verifyProvider,
    verifyAllProviders,
    diffCorpus,
    // (vant#628) the remote-move classification, pinned as a pure function.
    classifyRemoteMove,
    scanConflictMarkers,
    _checkNetwork,
    _setTestProvider,
    _clearTestProviders,
    _capOp,
    _timeoutVerdict,
    markStale,
    getProviderState,
    saveProviderState,
    // getAllCircuits exported for bin/validate.js. isCircuitClosed /
    // recordFailure / recordSuccess stay internal (module functions) — the
    // exports were pass-through aliases, not a supported surface.
    getAllCircuits,

    // Framework hooks
    getLayerStatus() {
        return {
            name: 'Sync',
            type: 'sync',
            enabled: true,
            config: {},
            state: { providers: getProviderCount() }
        };
    },

    isOperationAllowed(_operationType, _context) {
        return {allowed: true, layer: 'Sync'};
    },

    getStatus() {
        return {enabled: true, providers: getProviderCount()};
    }
};

function hybrid_getPrivacyConfig() {
    // FIXED: referenced undefined PRIVACY_FILE - every call (and every
    // downstream hybrid_* privacy function) threw ReferenceError
    const content = _syncStore.read(_privacyRel());
    if (content) {
        try { return JSON.parse(content); } catch { /* fall through */ }
    }
    return { version: '1.0', defaultPrivacy: 'private', repos: {} };
}

function hybrid_savePrivacyConfig(config) {
    _syncStore.write(_privacyRel(), JSON.stringify(config, null, 2));
}

function _hybrid_setPrivacy(repo, privacy) {
    if (!['public', 'private'].includes(privacy)) throw new errors.VantError('Privacy must be public or private', { code: errors.CODES.INPUT_VALIDATION_FAILED, retryable: false });
    const config = hybrid_getPrivacyConfig();
    config.repos[repo] = { privacy, updated: new Date().toISOString() };
    hybrid_savePrivacyConfig(config);
}

function hybrid_getPrivacy(repo) {
    const config = hybrid_getPrivacyConfig();
    return config.repos[repo]?.privacy || config.defaultPrivacy;
}

function _hybrid_getPublicRepos() {
    const config = hybrid_getPrivacyConfig();
    return Object.entries(config.repos).filter(([, v]) => v.privacy === 'public').map(([k]) => k);
}

function _hybrid_getPrivateRepos() {
    const config = hybrid_getPrivacyConfig();
    return Object.entries(config.repos).filter(([, v]) => v.privacy === 'private').map(([k]) => k);
}

// (round 16) The CLI's --public/--private verbs named these and were
// unreachable (the parser produced 'public'/'private' while the branches
// compared '--public'/'--private'), and the functions themselves had been
// dropped from exports. These are the selection-aware push verbs the flags
// always claimed to be: push only the providers classified as public/private,
// and answer a verdict the CLI can print.
async function _pushSelected(kind) {
    const repos = kind === 'public' ? _hybrid_getPublicRepos() : _hybrid_getPrivateRepos();
    if (repos.length === 0) {
        return { success: false, error: 'no ' + kind + ' repos configured (set one: vant hybrid --set <repo> ' + kind + ')', code: 'CONFIG_MISSING', repos: [] };
    }
    // (round 43) `repos` are provider NAMES from .privacy.json; the old filter
    // compared them to provider OBJECTS (`new Set(getConfiguredProviders())`),
    // so `configured.has('github')` was never true and these verbs could never
    // push — the exact opposite of what --public/--private promise. Match by
    // getType() and hand pushAll the OBJECTS it iterates.
    const configured = getConfiguredProviders();
    const byName = new Map(configured.map(p => [p.getType(), p]));
    const missing = repos.filter(r => !byName.has(r));
    const providers = repos.map(r => byName.get(r)).filter(Boolean);
    if (providers.length === 0) {
        return { success: false, error: 'no ' + kind + ' repo is a configured sync provider (' + repos.join(', ') + ')', code: 'CONFIG_MISSING', repos, missing };
    }
    const out = await pushAll({ providers });
    return Object.assign({ repos, missing }, out || {});
}

async function pushPublic() { return _pushSelected('public'); }
async function pushPrivate() { return _pushSelected('private'); }

function setPrivacy(repo, privacy) {
    _hybrid_setPrivacy(repo, privacy);
    return true;
}

// Export hybrid functions
// (dead-export sweep round 2: hybrid_savePrivacyConfig / hybrid_setPrivacy /
// hybrid_getPublicRepos / hybrid_getPrivateRepos removed — zero external
// callers; hybrid_getPrivacyConfig + hybrid_getPrivacy retained, used
// internally by getStackPrivacy)
module.exports.hybrid_getPrivacyConfig = hybrid_getPrivacyConfig;
module.exports.hybrid_getPrivacy = hybrid_getPrivacy;
module.exports.pushPublic = pushPublic;
module.exports.pushPrivate = pushPrivate;
module.exports.setPrivacy = setPrivacy;

// Multibrain Stack
module.exports.getStackSyncStatus = getStackSyncStatus;
module.exports.getStackPrivacy = getStackPrivacy;
