/**
 * RLS Middleware (v0.8.6)
 * Row-Level Security integration for Vant OS
 *
 * This wraps habitat RLS around Vant operations:
 * - sandbox: capability gates
 * - brain: memory read/write
 * - islands: island loading
 * - storage: file access
 * - escrow: operation approval
 *
 * Usage:
 *   const rls = require('./rls');
 *   rls.init(habitat);
 *
 *   // Then in operations:
 *   rls.checkRead(userCtx, 'brain', 'memory-key');
 *   rls.checkWrite(userCtx, 'island', 'my-island');
 */

let _habitat = null;
let _event = null;
function _getEvent() {
    if (!_event) {
        try { _event = require('./event'); } catch (e) {}
    }
    return _event;
}
function _emit(event, data) {
    const ev = _getEvent();
    if (ev && ev.emit) {
        ev.emit(event, data);
    }
}

/**
 * Initialize RLS with habitat instance
 * Call this once at boot
 */
function init(habitat) {
    _habitat = habitat;
    return rls;
}

/**
 * (pass 82) Auto-claim the shared habitat when no instance was injected.
 * Previously getHabitat() returned null and every checkRead/checkWrite
 * silently returned true whenever boot had not called initRLS() — RLS was
 * "configured" but asleep. With habitat.getShared() (pass 81) there is no
 * reason to stay asleep: claim the singleton and enforce.
 */
function _ensureHabitat() {
    if (_habitat) return _habitat;
    try {
        const habitat = require('./habitat');
        if (habitat.getShared) _habitat = habitat.getShared();
    } catch (e) {
        // Habitat unavailable — checks stay pass-through (documented behavior)
    }
    return _habitat;
}

/**
 * Get current habitat (auto-claims the shared instance when possible)
 */
function getHabitat() {
    return _ensureHabitat();
}

/**
 * Set workspace context
 *
 * (round 67) Auto-claim the shared habitat like every CHECK path does. The
 * old body only switched when initRLS() had already run, so in a fresh CLI
 * process `rls.setWorkspace('ten-b')` silently did nothing and `bin/rls.js`
 * still printed "Workspace set: ten-b". Returns the habitat's verdict (false
 * for an unknown/forbidden workspace) so a caller can see the refusal.
 */
function setWorkspace(workspaceId) {
    const habitat = _ensureHabitat();
    if (!habitat || typeof habitat.setWorkspace !== 'function') return false;
    return habitat.setWorkspace(workspaceId);
}

/**
 * Get workspace context
 *
 * (round 67) Ask the shared habitat before falling back to 'default'. The
 * old accessor answered 'default' whenever initRLS() had not run, even while
 * the shared habitat sat in another workspace - and `forWorkspace()` captures
 * `getWorkspace()` as the scope to RESTORE, so a scoped call handed the
 * process back to 'default' instead of the tenant it came from.
 */
function getWorkspace() {
    const habitat = _ensureHabitat();
    if (habitat && typeof habitat.getCurrentWorkspace === 'function') {
        return habitat.getCurrentWorkspace();
    }
    return 'default';
}

/**
 * Get user context from token
 *
 * (round 67) Same auto-claim: without it a VALID signed token resolved to
 * anonymous in any process that had not called initRLS() (the CLI, an MCP
 * probe before boot), so a legitimate identity was lost to the denial side.
 */
async function context(token) {
    const habitat = _ensureHabitat();
    if (!habitat) {
        return { userId: 'anonymous', roles: [], workspace: 'default' };
    }
    return habitat.context(token);
}

/**
 * Check if user can READ a resource
 * Throws on denial
 */
async function checkRead(userCtx, resource, operation = 'read') {
    _ensureHabitat();
    if (!_habitat) {
        return true; // No RLS configured (no habitat anywhere)
    }

    // (pass 82) Delegate to the habitat's own throwing check so the denial
    // contract (RLS_DENIED) has ONE source. Events preserved.
    try {
        await _habitat.check(userCtx, resource, 'read');
        _emit('rls:allowed', { resource, operation });
        return true;
    } catch (e) {
        _emit('rls:denied', { resource, operation });
        throw e;
    }
}

/**
 * Check if user can WRITE a resource
 * Throws on denial
 */
async function checkWrite(userCtx, resource, operation = 'write') {
    _ensureHabitat();
    if (!_habitat) {
        return true; // No RLS configured (no habitat anywhere)
    }

    try {
        await _habitat.check(userCtx, resource, 'write');
        return true;
    } catch (e) {
        _emit('rls:denied', { resource, operation });
        throw e;
    }
}

/**
 * (pass 90) Synchronous throw-on-deny check. The missing link that made
 * the carrier sites' "RLS chain" vapor: checkRead/checkWrite are async,
 * but brain/storage/islands/lineage/msg/teams called them fire-and-forget
 * from sync code — denials became unhandled rejections AFTER the operation
 * already ran. Carrier checkers now use this when they hold an EXPLICIT
 * user context, so denial throws before the protected operation.
 *
 * No habitat anywhere -> allow (standalone usage, same as checkRead).
 * Anonymous/internal actuator ops should NOT route here — the explicit-ctx
 * convention is: no userCtx, no RLS gate (audited at the emit level).
 */
function assertSync(userCtx, resource, operation = 'read') {
    _ensureHabitat();
    if (!_habitat || !_habitat.canSync) {
        return true; // No RLS configured (no habitat anywhere)
    }
    if (_habitat.canSync(userCtx, resource, operation)) {
        _emit('rls:allowed', { resource, operation });
        return true;
    }
    _emit('rls:denied', { resource, operation });
    const error = require('./error');
    throw new error.VantError(
        `RLS: ${operation} denied for ${resource}`,
        { code: error.CODES.RLS_DENIED, retryable: false }
    );
}

/**
 * (pass 82) Non-throwing allow/deny for CLI/diagnostics. Maps an operation
 * word to a read/write mode and asks the habitat. This was already called
 * by bin/rls.js but never exported — the subcommand could only crash.
 *
 * (round-9 audit, R9-1) FAIL-CLOSED op classification. The old map
 *   `['write','create','update','delete','commit'].includes(op) ? 'write' : 'read'`
 * made EVERY unlisted word — a typo, an unnamed write verb like `mint`/
 * `grant`/`set`/`record`, or a future verb — resolve to the LOOSER `read`
 * policy. `vant rls allow grant <resource>` then printed ALLOWED while the
 * identical write verb `delete` printed DENIED. The READ canon is now
 * explicit and everything else is WRITE: the same "unknown = write"
 * default the guest door takes (lib/guests.js classifyTool). A verdict
 * surface that fails OPEN on an unclassified verb is not a gate.
 */
// (T1059) The canon lives in lib/op-vocab.js: `lib/system.js` answers the same
// question for the same words, and two copies of a security classification is a
// drift waiting for one verb to be added to one side.
const _vocab = require('./op-vocab');
const READ_OPS = new Set(_vocab.READ_OPS);
async function isOperationAllowed(op, resource, userCtx = {}) {
    _ensureHabitat();
    if (!_habitat) return true;
    const word = typeof op === 'string' ? op.trim().toLowerCase() : '';
    const mode = READ_OPS.has(word) ? 'read' : 'write';
    return _habitat.can(userCtx, resource, mode);
}

/**
 * Create sandbox capabilities from user context
 * DELEGATED to sandbox.generateCaps - single source of truth
 */
function createSandboxCaps(userCtx, baseCaps = {}) {
    // Delegate to sandbox (single source of truth for caps)
    const sandbox = require('./sandbox');
    return sandbox.generateCaps(userCtx, baseCaps);
}

/**
 * Check brain access
 * Wraps brain.remember() and brain.learn()
 */
async function checkBrain(userCtx, key, mode = 'read') {
    // Brain keys are namespaced by workspace
    const resource = `_brain:${key}`;

    if (mode === 'read') {
        return checkRead(userCtx, resource);
    } else {
        return checkWrite(userCtx, resource);
    }
}

/**
 * Check island access
 * Wraps islands loading
 */
async function checkIsland(userCtx, islandName, mode = 'read') {
    return mode === 'read'
        ? checkRead(userCtx, `_island:${islandName}`)
        : checkWrite(userCtx, `_island:${islandName}`);
}

/**
 * Check storage access
 * Wraps file operations
 */
async function checkStorage(userCtx, path, mode = 'read') {
    // Storage paths are namespaced by container
    const resource = `_storage:${path}`;

    return mode === 'read'
        ? checkRead(userCtx, resource)
        : checkWrite(userCtx, resource);
}

/**
 * Middleware for API handlers
 * Use in express/vanilla routes
 */
function middleware(options = {}) {
    const resource = options.resource || 'api';
    const mode = options.mode || 'read';

    return async (req, res, next) => {
        try {
            const auth = req.headers.authorization;
            // (pass 82) Pass the token (or null for anonymous) — context()
            // was previously called with NO argument, so even valid Bearer
            // tokens always resolved to the anonymous context.
            // (round-5, R5-4) Strict scheme parse: the old `.replace('Bearer ',
            // '')` stripped the scheme ANYWHERE in the string (so `Basic
            // <tok>` yielded `<tok>`), and on a scheme-less header left the
            // value whole. Accept only the exact `Bearer <token>` form.
            let token = null;
            if (typeof auth === 'string') {
                const m = auth.match(/^Bearer\s+(.+)$/i);
                token = m ? m[1].trim() : null;
            }
            const userCtx = await context(token);

            // (pass 91) The x-workspace header no longer mutates the
            // PROCESS-GLOBAL session workspace: any unauthenticated request
            // (or a forged header next to a valid token) could pivot every
            // later anonymous context in the process onto another tenant.
            // The requested workspace rides the request instead; handlers
            // that genuinely need the switch use rls.forWorkspace(), which
            // validates and restores.
            const requested = req.headers['x-workspace'] || userCtx.workspace;
            if (requested) req.rlsWorkspace = requested;

            // Attach user context to request
            req.userCtx = userCtx;

            // Check access
            await (mode === 'read'
                ? checkRead(userCtx, resource)
                : checkWrite(userCtx, resource)
            );

            next();
        } catch (e) {
            if (e.code === 'RLS_DENIED') {
                res.status(403).json({ error: e.message });
            } else {
                next(e);
            }
        }
    };
}

/**
 * Workspace-scoped operations helper.
 *
 * (round 37) The old body was `try { setWorkspace(id); return fn(); } finally
 * { setWorkspace(original); }`. For an ASYNC fn the finally ran as soon as the
 * promise was CREATED, so the body after its first await executed under the
 * PREVIOUS workspace: the helper silently did nothing for the common case and
 * failed open toward whatever tenant the process was last in.
 *
 * The workspace is PROCESS-GLOBAL session state (`habitat.currentWorkspace`),
 * so a promise cannot be scoped on its own: two overlapping scoped bodies would
 * interleave. Contract now:
 *   - an `async` function is QUEUED behind a per-module chain and runs with the
 *     workspace held until settlement (restored on fulfilment AND rejection);
 *   - a synchronous function keeps its old synchronous switch/restore, and runs
 *     atomically, so it cannot interleave;
 *   - a non-async function that RETURNS a thenable keeps the scope until that
 *     thenable settles (an improvement over the old silent no-op), but it is
 *     not serialized — one receipt (`rls:for-workspace:unserialized`) says so
 *     once per process. Pass an `async` function to serialize.
 *   - an unknown/forbidden workspace REFUSES typed (`RLS_WORKSPACE_UNKNOWN`)
 *     before the body runs; habitat.setWorkspace already validates and does not
 *     switch in that case, so nothing is left half-entered.
 */
let _asyncScopeChain = Promise.resolve();
let _warnedUnserializedScope = false;

function _enterWorkspace(workspaceId) {
    const habitat = _ensureHabitat();
    if (!habitat || typeof habitat.setWorkspace !== 'function') {
        return { ok: true }; // no habitat: checks are pass-through by contract
    }
    // habitat.setWorkspace VALIDATES (string, non-forbidden key, created
    // workspace) and answers false WITHOUT switching. Never trust the call's
    // silence: a refusal must not leave the body in the previous tenant.
    const switched = habitat.setWorkspace(workspaceId);
    if (switched === false) return { ok: false };
    _habitat = habitat;
    return { ok: true };
}

function _leaveWorkspace(previous) {
    try { setWorkspace(previous); } catch (e) { /* habitat gone: nothing to restore */ }
}

function _unknownWorkspace(workspaceId) {
    const e = new Error('Unknown workspace `' + workspaceId +
        '` — forWorkspace refuses rather than running the body in the previous scope');
    e.code = 'RLS_WORKSPACE_UNKNOWN';
    return e;
}

function forWorkspace(workspaceId, fn) {
    if (typeof fn !== 'function') {
        const e = new Error('forWorkspace(workspaceId, fn) requires a function');
        e.code = 'VAF_INPUT_INVALID';
        throw e;
    }

    const isAsyncFn = !!(fn.constructor && fn.constructor.name === 'AsyncFunction');
    if (isAsyncFn) {
        const run = async () => {
            const previous = getWorkspace();
            const entered = _enterWorkspace(workspaceId);
            if (!entered.ok) throw _unknownWorkspace(workspaceId);
            try {
                return await fn();
            } finally {
                _leaveWorkspace(previous);
            }
        };
        // Queue, never race: process-global state means only one scoped body may
        // be active at a time. A rejected body must not poison the chain.
        const chained = _asyncScopeChain.then(run, run);
        _asyncScopeChain = chained.then(() => undefined, () => undefined);
        return chained;
    }

    const previous = getWorkspace();
    const entered = _enterWorkspace(workspaceId);
    if (!entered.ok) throw _unknownWorkspace(workspaceId);

    let result;
    try {
        result = fn();
    } catch (e) {
        _leaveWorkspace(previous);
        throw e;
    }

    if (result && typeof result.then === 'function') {
        if (!_warnedUnserializedScope) {
            _warnedUnserializedScope = true;
            _emit('rls:for-workspace:unserialized', {
                workspaceId,
                effect: 'scope held until settlement but NOT serialized against ' +
                    'another non-async scoped call; pass an async function to serialize'
            });
        }
        return Promise.resolve(result).finally(() => _leaveWorkspace(previous));
    }

    _leaveWorkspace(previous);
    return result;
}

const rls = {
    init,
    getHabitat,
    setWorkspace,
    getWorkspace,
    context,
    checkRead,
    checkWrite,
    assertSync,
    createSandboxCaps,
    checkBrain,
    checkIsland,
    checkStorage,
    middleware,
    forWorkspace,
    isOperationAllowed
};

module.exports = rls;
