/**
 * Vant Sandbox Layer (v0.8.6)
 * WITH EVENT EMISSIONS - sandbox operations emit globally
 *
 * Execution isolation layer - "Keeper" for agents/nodes
 * Provides read/write separation, quotas, network restrictions
 * Delegates to qos, escrow, lock, network for core functionality
 *
 * Usage:
 *   const sandbox = require('./sandbox');
 *   const s = sandbox.create({maxConcurrent: 3});
 *
 *   // Read operation (picking up)
 *   await s.read(() => brain.get('learnings', 'lesson-1'));
 *
 *   // Write operation (doing)
 *   await s.write(() => brain.write('lessons', 'new', 'content'));
 *
 * CONFIGURATION:
 *   - maxConcurrent: Max simultaneous operations (uses qos Bulkhead)
 *   - readQuota: Read operations per minute (uses qos RateLimiter)
 *   - writeQuota: Write operations per minute (uses qos RateLimiter)
 *   - budget: Budget limit for agent (uses escrow)
 *   - allowedDomains: Network domain whitelist (via network)
 *   - requireLock: Require lock for write operations
 *   - agentId: Unique agent identifier for budget/isolation
 *   - capabilities: What this agent can do
 *   - scopes: Which operation scopes are allowed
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

// RLS Integration
let _rls = null;
let _habitat = null;

/**
 * Initialize sandbox with RLS
 * Call at boot with habitat instance
 * Uses sandbox as carrier for RLS (called everywhere)
 */
function initRLS(habitat) {
    _habitat = habitat;
    // Lazy load rls to avoid circular deps
    _rls = require('./rls');
    _rls.init(habitat);

    // Add RLS reference to default sandbox
    if (defaultSandbox) {
        defaultSandbox.rls = _rls;
        defaultSandbox._habitat = _habitat;
    }

    return true;
}

/**
 * Generate capabilities from RLS context
 * Key: sandbox carries RLS, generates caps from workspace/role
 */
function generateCaps(userCtx, baseCaps = {}) {
    // (pass 82) Auto-claim the shared habitat when boot never ran initRLS —
    // same fix lib/rls.js got this pass. generateCaps previously returned
    // baseCaps UNCHANGED whenever initRLS() had not been called, i.e. RLS
    // cap generation was asleep in every non-booted process (CLI, tests,
    // early MCP). With habitat.getShared() there is no reason to stay
    // asleep: claim the singleton and generate for real.
    if ((!_rls || !_habitat)) {
        try {
            const habitat = require('./habitat');
            if (habitat.getShared) {
                _habitat = habitat.getShared();
                if (!_rls) _rls = require('./rls');
                _rls.init(_habitat);
            }
        } catch (e) {
            // Habitat genuinely unavailable — pass baseCaps through (legacy)
        }
    }
    if (!_rls || !_habitat) {
        return baseCaps;
    }

    // (pass 82) Normalize once — sparse contexts previously hit undefined
    // derefs below instead of resolving to the anonymous defaults.
    const ctx = userCtx || {};

    // (pass 82) Fail-closed tenancy: a context that CLAIMS a workspace the
    // habitat has never heard of gets NO capabilities. Caps were previously
    // minted purely from role-name matching, so a fabricated ctx carrying
    // role:'admin' rode straight through. Known workspaces only — the RLS
    // identity proviso (agents register via habitat.provisionAgent, humans
    // via vant habitat init/grant) is what makes the registry trustworthy.
    // Own-property lookup: inherited Object.prototype names ('toString',
    // '__proto__', ...) are not workspaces and must not pass the tenancy guard.
    const knownWorkspace = typeof ctx.workspace === 'string' &&
        Object.prototype.hasOwnProperty.call(_habitat.workspaces, ctx.workspace) &&
        !!_habitat.workspaces[ctx.workspace];
    if (ctx.workspace && !knownWorkspace) {
        return {
            canRead: false,
            canWrite: false,
            canNetwork: false,
            canExec: false,
            canSpawn: false,
            canRecurse: false,
            canAdmin: false,
            canDelete: false
        };
    }

    const workspace = ctx.workspace || _habitat.getCurrentWorkspace();
    // (pass 82) Only an ARRAY of roles counts — a string ctx.roles would
    // fall through to substring .includes() matching below.
    const roles = Array.isArray(ctx.roles) ? ctx.roles : _habitat.getUserRoles(workspace, ctx.userId);

    const caps = {...baseCaps};

    if (roles.includes('viewer')) {
        caps.canRead = true;
        caps.canWrite = false;
    }
    if (roles.includes('editor')) {
        caps.canRead = true;
        caps.canWrite = true;
    }
    if (roles.includes('admin')) {
        caps.canRead = true;
        caps.canWrite = true;
        caps.canAdmin = true;
        caps.canDelete = true;
    }

    return caps;
}

// Legal Integration - module-level reference
let _legalRef = null;

/**
 * Initialize legal module (compliance layer)
 * Call to activate legal gate (default: dormant)
 * @param {string} level - 'warn' | 'block'
 */
function initLegal(level = 'warn') {
    _legalRef = require('./legal');
    _legalRef.activate(level);

    // Add to default sandbox
    if (defaultSandbox) {
        defaultSandbox._legal = _legalRef;
    }

    return true;
}

// Early exports to prevent circular dependency warnings at require time
// SECURITY: DENY BY DEFAULT - all capability functions return false
// These are the FIRST exports; final exports at bottom override with defaultSandbox
// If sandbox module loads but defaultSandbox isn't initialized, these deny-by-default stubs are used

module.exports = {
    initRLS,
    initLegal,    // Legal compliance gate
    generateCaps,  // RLS cap generation via sandbox (carrier pattern)
    canRead: () => false,   // DENY by default
    canWrite: () => false,  // DENY by default
    canNetwork: () => false,
    canExec: () => false,   // shell exec - DENY
    canSpawn: () => false,  // spawn agents - DENY
    canRecurse: () => true,  // ALLOW by default - recursion is safe with guard

    // Helper to create allowed sandbox
    createAllowed: () => ({
        canRead: () => true,
        canWrite: () => true,
        canNetwork: () => true,
        canExec: () => true,
        canSpawn: () => true,
        canRecurse: () => true
    }),

    // Create sandbox with custom capabilities
    create: (caps = {}) => ({
        canRead: () => caps.canRead ?? false,
        canWrite: () => caps.canWrite ?? false,
        canNetwork: () => caps.canNetwork ?? false,
        canExec: () => caps.canExec ?? false,
        canSpawn: () => caps.canSpawn ?? false,
        canRecurse: () => caps.canRecurse ?? true  // Default allow
    })
};

const _crypto = require('crypto');
const { numOr } = require('./num');
const Encrypt = require('./encrypt');
const errors = require('./error');
const vaf = require('./vaf');

// Capability (sandbox) → scope (sudo) mapping (prd-sudo.md capability table)
const CAP_TO_SCOPE = {
    canRead: 'read',
    canWrite: 'write',
    canNetwork: 'network',
    canExec: 'exec',
    canSpawn: 'spawn',
    canCommit: 'commit',
    canCreateBranch: 'createBranch',
    canDelete: 'delete',
    canAdmin: 'admin'
};

// Lazy sudo accessor - sudo.js requires nothing from sandbox, safe to lazy-load
let _sudo = null;
function _getSudoSafe() {
    if (!_sudo) {
        try { _sudo = require('./sudo'); } catch (e) { return null; }
    }
    return _sudo;
}

// Lazy load to avoid circular deps
let _qos = null;
function _getQoS() {
    if (!_qos) _qos = require('./qos');
    return _qos;
}

let _escrow = null;
function _getEscrow() {
    if (!_escrow) {
        const { Escrow } = require('./escrow');
        _escrow = new Escrow();
    }
    return _escrow;
}

let _lock = null;
function _getLock() {
    if (!_lock) _lock = require('./brain-lock');
    return _lock;
}

let _network = null;
function _getNetwork() {
    if (!_network) _network = require('./network');
    return _network;
}

function _getLegal() {
    // Uses _legalRef from initLegal() closure
    return _legalRef;
}

// ==================== BRAIN HANDLER REGISTRY ====================
// brain.js wires through these for file operations
// Allows sandbox to control + gate brain file access
let _brainHandlers = {};

function registerBrainHandler(operation, handler) {
    _brainHandlers[operation] = handler;
}

function getBrainHandler(operation) {
    return _brainHandlers[operation];
}

function canBrain(operation) {
    // Map operation to capability
    const capMap = {
        read: 'canRead',
        write: 'canWrite',
        list: 'canRead',
        exists: 'canRead'
    };
    const cap = capMap[operation] || 'canRead';
    // (round 60) The verdict came from the STATIC table
    // (`DEFAULT_CAPABILITIES[cap] !== false`), never from the instance, so an
    // operator who locked the sandbox with canRead:false still got
    // canBrain('read') === true - and a host that granted canWrite:true got
    // false. Ask the INSTANCE through can(): the same union of static
    // capabilities, sudo task scopes and durable grants that the module-level
    // canX() helpers use. A sandbox that throws answers DENIED.
    let allowed = false;
    try {
        allowed = defaultSandbox.can(cap) === true;
    } catch (e) {
        allowed = false;
    }

    // EVENT: capability check (real auth decision)
    _emit('auth:check', {
        capability: cap,
        operation,
        allowed,
        timestamp: Date.now()
    });

    return allowed;
}

// Export brain registry
module.exports.registerBrainHandler = registerBrainHandler;
module.exports.getBrainHandler = getBrainHandler;
module.exports.canBrain = canBrain;

// ==================== DEFAULT CAPABILITIES ====================
// SECURITY: DENY BY DEFAULT - all dangerous capabilities explicitly set to false
// These are used by defaultSandbox (created at line 309) and sandbox.create() fallbacks
// Agents must explicitly opt-in by passing capabilities when creating a sandbox
// Early exports (lines 124-129) also return false for consistency

// Per-process cache for the operator grant read (see declaredCapability).
const _declaredGrant = { loaded: false, pending: false, brain: null, caps: null, reason: null };

const DEFAULT_CAPABILITIES = {
    // Brain operations
    read: true,         // brain.get(), search()
    write: false,       // brain.write(), commit() - DENY by default
    load: true,         // brain.load()
    list: true,        // brain.list()
    exists: true,       // brain.exists()
    search: true,       // search operations
    // File operations
    canRead: true,      // sandbox read files
    canWrite: false,    // write files - DENY by default
    canNetwork: false,  // fetch() to external APIs - DENY by default
    canExec: false,     // shell exec - DENY by default
    canSpawn: false,    // create sub-agents - DENY by default
    canCommit: false,   // commit to git - DENY by default
    canCreateBranch: false, // create git branches
    canDelete: false,   // delete files/branches
    canAdmin: false,    // admin operations
    // (pass 38) Market trade capability: market.trade() asks the gate for
    // 'canTrade' but the Sandbox model never declared it, so an explicitly
    // configured sandbox always denied (undefined !== true) and no caller
    // could grant it. Declared DENY-by-default like its siblings; host
    // environments opt in via setCapabilities({ canTrade: true }).
    canTrade: false,    // knowledge market trades - DENY by default
    // Brain files
    identity: true,     // load identity
    start: true,       // load start
    goals: true,      // load goals
    learnings: true   // load learnings
};

// ==================== DEFAULT SCOPES ====================

const DEFAULT_SCOPES = ['read', 'write', 'execute'];

/**
 * Sandbox Class
 * Agent/Node execution isolation - Keeper layer
 */
class Sandbox {
    /**
     * Create sandbox instance
     * @param {object} options - Sandbox configuration
     */
    constructor(options = {}) {
        // Agent identity (for budget/isolation)
        this.agentId = options.agentId || 'default';

        // Core limits
        this.maxConcurrent = numOr(options.maxConcurrent, 3);
        this.maxMemory = options.maxMemory || '100MB';

        // Store options for lazy initialization
        this._readQuota = numOr(options.readQuota, 100);
        this._writeQuota = numOr(options.writeQuota, 20);
        this._failureThreshold = numOr(options.failureThreshold, 5);
        this._successThreshold = numOr(options.successThreshold, 3);
        this._circuitTimeout = options.circuitTimeout ?? 30000;

        // Lazy-loaded limiters (avoid circular dep at module load time)
        this._readLimiter = null;
        this._writeLimiter = null;
        this._circuitBreaker = null;

        // Budget delegate (use Escrow for budget tracking)
        this._escrow = _getEscrow();
        this.budget = numOr(options.budget, 10000);
        // Defer setBudget to after full initialization
        // (pass 290, issue #225) The seed is MEMORY-ONLY: persisting it meant
        // every vant command (even read-only ones like horcrux inspect) that
        // constructed the default sandbox wrote models/<brain>/orgchart/
        // escrow.json into the INVOKING cwd — a foreign repo got a surprise
        // models tree from a one-shot CLI read. Same defaults re-seed on the
        // next process; the first REAL escrow op persists as before.
        if (this._escrow && this._escrow.setBudget) {
            this._escrow.setBudget(this.agentId, this.budget, { persist: false });
        }

        // Network - delegate to network module for domain whitelist
        this._network = _getNetwork();
        this.allowedDomains = options.allowedDomains || [];
        if (this.allowedDomains.length) {
            this._network.setAllowedDomains(this.allowedDomains);
        }

        // Legal - compliance layer (optional, dormant by default)
        this._legal = _getLegal();

        // Capabilities - what can this agent do?
        // DENY BY DEFAULT: DEFAULT_CAPABILITIES has dangerous ops = false
        // Agents must explicitly opt-in via options.capabilities
        this.capabilities = {...DEFAULT_CAPABILITIES, ...options.capabilities};

        // Scopes - which operation types are allowed?
        this.scopes = options.scopes || [...DEFAULT_SCOPES];

        // Tracks whether this sandbox was explicitly configured (constructor
        // options or later setScopes/setCapabilities). Lets middleware treat
        // "fresh default sandbox" (allow with warning) differently from
        // "explicitly locked down" (enforce denial).
        this._explicitlyConfigured = !!(options.capabilities || options.scopes);

        // Behavior
        this.requireLock = options.requireLock || false;
        this.timeout = options.timeout ?? 30000;

        // State
        this._activeOps = 0;
        this._readCount = 0;
        this._writeCount = 0;
        this._startTime = Date.now();

        // Operation tracking
        this._ops = [];
        this._maxOps = 1000;

        // Error tracking
        this._errors = [];
        this._maxErrors = 100;
    }

    /**
     * Check if operation is allowed (delegate to QoS)
     */
    async _canExecute(type) {
        // Check scope allowed
        if (!this.scopes.includes(type)) {
            return {allowed: false, reason: 'scope_not_allowed', scope: type};
        }

        // Check capability based on operation type
        const capMap = {
            read: 'canRead',
            write: 'canWrite',
            network: 'canNetwork',
            spawn: 'canSpawn',
            commit: 'canCommit',
            createBranch: 'canCreateBranch',
            delete: 'canDelete',
            admin: 'canAdmin'
        };

        const requiredCap = capMap[type];
        if (requiredCap && !this.capabilities[requiredCap]) {
            return {allowed: false, reason: 'capability_not_allowed', capability: requiredCap};
        }

        // Lazy init limiters on first use (avoid circular dep at module load)
        if (!this._readLimiter) {
            const QoS = _getQoS();
            this._readLimiter = new QoS.RateLimiter({ windowMs: 60000, maxPerMinute: this._readQuota });
            this._writeLimiter = new QoS.RateLimiter({ windowMs: 60000, maxPerMinute: this._writeQuota });
        }

        const limiter = type === 'read' ? this._readLimiter : this._writeLimiter;

        // Check QoS rate limiter. RateLimiter.check() is ASYNC: the bare
        // `!limiter.check()` tested a Promise (always truthy), so the
        // read/write quotas never refused anything.
        if (!(await limiter.check(this.agentId, type))) {
            return {allowed: false, reason: 'quota_limit', limit: limiter.maxPerMinute};
        }

        // Check concurrency
        if (this._activeOps >= this.maxConcurrent) {
            return {allowed: false, reason: 'concurrency_limit', limit: this.maxConcurrent};
        }

        return {allowed: true};
    }

    /**
     * Execute operation in sandbox
     * @param {Function} operation - Operation to execute
     * @param {object} context - { type: 'read'|'write'|'network'|'spawn' }
     */
    async execute(operation, context = {}) {
        const type = context.type || 'execute';

        // SECURITY PIPELINE (order matters!):

        // 1. VAF - Input validation/sanitization (FIRST)
        if (context.input) {
            vaf.sanitize(context.input);
        }

        // 2. RLS - Workspace/role capability check (via sandbox caps)
        const canExec = await this._canExecute(type);
        if (!canExec.allowed) {
            this._recordError(type, canExec.reason, 'blocked');
            const err = require('./error');
            throw new err.VantError(`Sandbox: ${canExec.reason} for ${type}`, { code: err.CODES.SANDBOX_EXEC_DENIED, retryable: false });
        }

        // 3. Escrow - Budget check
        const cost = context.cost || 1;
        const budgetCheck = this._escrow.canSpend(this.agentId, cost);
        if (!budgetCheck || budgetCheck.allowed !== true) {
            this._recordError(type, budgetCheck && budgetCheck.reason, 'budget_exceeded');
            const err = require('./error');
            throw new err.VantError(`Sandbox: budget exceeded for ${this.agentId}`, { code: err.CODES.SANDBOX_BUDGET_EXCEEDED, retryable: true });
        }

        // 4. Legal - Compliance check (if activated)
        if (this._legal && this._legal.checkGate) {
            const legalCheck = this._legal.checkGate('execute', { type, context });
            if (!legalCheck.allowed) {
                this._recordError(type, legalCheck.reason, 'legal_blocked');
                const err = require('./error');
                throw new err.VantError(`Sandbox: ${legalCheck.reason}`, { code: err.CODES.SANDBOX_EXEC_DENIED, retryable: false });
            }
        }

        // Increment active. The concurrency gate is re-checked HERE, with no
        // await between check and increment: _canExecute's check sits
        // behind awaits, so N calls started together all saw the same
        // count and every one was admitted.
        if (this._activeOps >= this.maxConcurrent) {
            this._recordError(type, 'concurrency_limit', 'blocked');
            const err = require('./error');
            throw new err.VantError(`Sandbox: concurrency_limit for ${type}`, { code: err.CODES.SANDBOX_EXEC_DENIED, retryable: false });
        }

        // Debit BEFORE the operation runs. canSpend() only checks the budget
        // row; daily-cap and runaway refusals happen inside recordSpend(). The
        // old code ignored recordSpend() in finally, so operations succeeded
        // without a debit. Fail closed and keep the operation callback unrun.
        let spendVerdict;
        try {
            spendVerdict = this._escrow.recordSpend(this.agentId, cost);
        } catch (e) {
            spendVerdict = { recorded: false, reason: (e && e.message) || 'budget spend failed', code: e && e.code };
        }
        if (!spendVerdict || spendVerdict.recorded !== true) {
            this._recordError(type, (spendVerdict && spendVerdict.reason) || 'budget_spend_refused', 'budget_exceeded');
            const err = require('./error');
            throw new err.VantError(`Sandbox: budget refused for ${this.agentId}`, {
                code: err.CODES.SANDBOX_BUDGET_EXCEEDED,
                retryable: true,
                ...(spendVerdict && spendVerdict.code ? { cause: spendVerdict.code } : {})
            });
        }
        this._activeOps++;
        const op = {
            type,
            timestamp: Date.now(),
            id: Encrypt.generateShortId(8),
            cost
        };
        this._ops.push(op);

        // Trim old ops
        if (this._ops.length > this._maxOps) {
            this._ops = this._ops.slice(-this._maxOps);
        }

        // Lazy init CircuitBreaker on first use (avoid circular dep at module load)
        if (!this._circuitBreaker) {
            const QoS = _getQoS();
            this._circuitBreaker = new QoS.CircuitBreaker({
                failureThreshold: this._failureThreshold,
                successThreshold: this._successThreshold,
                timeout: this._circuitTimeout
            });
        }

        try {
            // Execute with CircuitBreaker (trips if too many failures).
            // AWAITED: a bare `return <promise>` left this try at once, so
            // the finally below released the concurrency slot (and booked
            // the spend) before the operation ran - maxConcurrent never
            // bit - and the catch never saw an async failure.
            return await this._circuitBreaker.execute(async () => {
                const timeout = this.timeout;

                return new Promise((resolve, reject) => {
                    const timer = setTimeout(() => reject(new Error('Sandbox timeout')), timeout);

                    Promise.resolve(operation()).then(result => {
                        clearTimeout(timer);
                        resolve(result);
                    }).catch(err => {
                        clearTimeout(timer);
                        reject(err);
                    });
                });
            });
        } catch (err) {
            // Circuit breaker is open - block all operations. Only the
            // breaker's own refusal maps here; the operation's own errors
            // propagate unchanged (as they always reached the caller).
            if (err && err.code === errors.CODES.SANDBOX_CIRCUIT_OPEN) {
                this._recordError(type, err.message, 'circuit_open');
                throw new errors.VantError(`Sandbox: circuit open - too many failures, try again later`, { code: errors.CODES.SANDBOX_CIRCUIT_OPEN, retryable: true });
            }
            throw err;
        } finally {
            this._activeOps--;

            // Count read/write
            if (type === 'read') this._readCount++;
            if (type === 'write') this._writeCount++;
        }
    }

    /**
     * Execute read operation (picking up)
     * More lenient: higher quotas, more concurrent
     */
    async read(operation) {
        return this.execute(operation, {type: 'read'});
    }

    /**
     * Execute write operation (doing)
     * Stricter: requires lock, serialized
     */
    async write(operation) {
        // Require lock if configured
        if (this.requireLock) {
            const lock = _getLock();
            const token = await lock.acquireBrainLock('sandbox-write');
            if (!token) {
                throw new errors.VantError('Sandbox: Could not acquire lock for write', { code: errors.CODES.LOCK_FAILED, retryable: true });
            }

            try {
                return await this.execute(operation, {type: 'write'});
            } finally {
                await lock.releaseBrainLock('sandbox-write', token);
            }
        }

        return this.execute(operation, {type: 'write'});
    }

    /**
     * Execute network operation (external API calls)
     * Checks canNetwork capability + domain whitelist
     * @param {Function} operation - Network operation to execute
     */
    async network(operation) {
        return this.execute(operation, {type: 'network', cost: 5});
    }

    /**
     * Execute spawn operation (create sub-agents)
     * @param {Function} operation - Spawn operation
     */
    async spawn(operation) {
        return this.execute(operation, {type: 'spawn', cost: 10});
    }

    /**
     * Execute git commit operation
     * @param {Function} operation - Git operation
     */
    async commit(operation) {
        return this.execute(operation, {type: 'commit', cost: 2});
    }

    /**
     * Check if domain is allowed (delegate to network)
     * @param {string} url - URL to check
     */
    isDomainAllowed(url) {
        return this._network.isDomainAllowed(url);
    }

    /**
     * Set allowed domains (delegate to network)
     * @param {string[]} domains - Domain whitelist
     */
    setAllowedDomains(domains) {
        this.allowedDomains = domains;
        this._network.setAllowedDomains(domains);
    }

    // ==================== NEW KEEPER METHODS ====================

    /**
     * Record error for tracking
     * @private
     */
    _recordError(operation, reason, type) {
        const error = {
            operation,
            reason,
            type,
            timestamp: Date.now(),
            id: Encrypt.generateShortId(8)
        };
        this._errors.push(error);
        if (this._errors.length > this._maxErrors) {
            this._errors = this._errors.slice(-this._maxErrors);
        }
    }

    /**
     * Get budget status (delegate to escrow)
     */
    getBudgetStatus() {
        try {
            if (!this._escrow || !this._escrow.getBudget) {
                return { agentId: this.agentId, available: true, message: 'no escrow configured' };
            }
            const budget = this._escrow.getBudget(this.agentId);
            const _status = this._escrow.getStatus ? this._escrow.getStatus(this.agentId) : null;
            return {
                agentId: this.agentId,
                // (T1022) an escrow limit of 0 is a FREEZE; `||` reported the
                // sandbox budget instead, so the status hid it.
                limit: budget?.limit ?? this.budget,
                spent: budget?.spent || 0,
                available: budget?.available || this.budget,
                utilization: budget?.limit ? (budget.spent / budget.limit) * 100 : 0
            };
        } catch(e) {
            return { agentId: this.agentId, error: e.message };
        }
    }

    /**
     * Set capabilities for this sandbox
     * @param {object} caps - Capabilities to set
     */
    setCapabilities(caps) {
        this.capabilities = {...this.capabilities, ...caps};
        this._explicitlyConfigured = true;
    }

    /**
     * Get current capabilities
     */
    getCapabilities() {
        return {...this.capabilities};
    }

    /**
     * Check if capability is allowed
     * @param {string} cap - Capability to check (e.g., 'canCommit')
     *
     * Delegates to sudo when the task is known (prd-sudo.md: can(cap) →
     * sudo.can(taskId, scope)). Falls back to static capabilities when the
     * task has no sudo state, so standalone sandboxes keep working.
     */
    can(cap) {
        const scope = CAP_TO_SCOPE[cap] || null;
        if (scope && this.agentId) {
            const sudo = _getSudoSafe();
            if (sudo && sudo.getTask(this.agentId)) {
                // Scope-level sudo verdict wins when the task exists in sudo,
                // BUT never below the static capability floor: an explicit
                // capability grant on this sandbox must stay honored even if
                // the linked task lacks the scope (test harnesses grant caps
                // directly; vant.init later links a narrower boot task). The
                // effective answer is the UNION of task scope and capability,
                // preserving "widening only" semantics in both directions.
                if (sudo.can(this.agentId, scope)) return true;
            }
        }
        if (this.capabilities[cap] === true) return true;
        // (#162) DURABLE TIER: a persistent grant (org grant --persist)
        // re-hydrates across processes. Fail-closed preserved: only an
        // active, unexpired, non-revoked ledger grant widens the verdict;
        // an unreadable ledger denies; no persistent grant → unchanged
        // E_SANDBOX behavior for every existing caller.
        try {
            const grants = new (require('./persistent-grants').PersistentGrants)();
            return grants.allows(cap).allowed === true;
        } catch (e) {
            return false; // ledger unreadable = DENIED, never a silent allow
        }
    }

    /**
     * What the OPERATOR declared for a capability, if anything.
     *
     * `capabilities` is this sandbox's table and `can()` is the effective
     * union of it, sudo scope and the durable ledger. Neither can say "the
     * operator wrote canWrite:false down": a fresh CLI process hydrates only
     * the TRUE values of the persisted grant (widen-only), so a declared deny
     * never reached the sandbox and the capability gate read it as "no
     * posture" - the advisory then let the write through while
     * `vant sandbox status` printed `canWrite: denied`.
     *
     * Answers { declared: true|false|undefined, brain, source }. An ABSENT key
     * is not a declaration (`undefined`); an unreadable config is also
     * `undefined` - this reports what was written, it does not enforce.
     */
    declaredCapability(cap) {
        // ONE read per process. The grant lives in the brain config, and
        // reading that config runs the capability gate for the read - which
        // would call back into this method. A re-entry answers "no statement"
        // (the gate's own posture still applies) and the result is cached for
        // the process, so a gate call costs nothing after the first.
        const cache = _declaredGrant;
        if (cache.pending) return { declared: undefined, brain: null, source: 'pending' };
        if (!cache.loaded) {
            cache.pending = true;
            try {
                const config = require('./config');
                cache.brain = typeof config.currentBrainName === 'function' ? config.currentBrainName() : null;
                const caps = config.get('orgchart.operatorCapabilities', null, cache.brain ? { brain: cache.brain } : {});
                cache.caps = (caps && typeof caps === 'object' && !Array.isArray(caps)) ? caps : null;
            } catch (e) {
                cache.caps = null;
                cache.reason = e && e.message ? String(e.message).slice(0, 200) : 'unreadable';
            } finally {
                cache.pending = false;
                cache.loaded = true;
            }
        }
        if (!cache.caps) return { declared: undefined, brain: cache.brain, source: cache.reason ? 'unreadable' : 'none' };
        if (!Object.prototype.hasOwnProperty.call(cache.caps, cap)) {
            return { declared: undefined, brain: cache.brain, source: 'operator-grant' };
        }
        const value = cache.caps[cap];
        return {
            declared: value === true ? true : (value === false ? false : undefined),
            brain: cache.brain,
            source: 'operator-grant'
        };
    }

    /**
     * Set operation scopes
     * @param {string[]} scopes - Array of allowed scopes
     * @param {Object} options - { merge: true } widens the existing set
     *   instead of replacing it. Boot uses merge so initializing the runtime
     *   never narrows authority a host (test harness, embedded runtime) had
     *   already granted. Replace remains available for intentional lockdown.
     */
    setScopes(scopes, options = {}) {
        // (round 62) A SCOPE LIST IS AN ARRAY OF STRINGS. `setScopes` used to
        // store whatever it was given, so a caller that reached for the OTHER
        // configuration vocabulary - `setScopes({ canRead: false })` - left
        // `this.scopes` an object: the next `hasScope()` threw
        // `scopes.includes is not a function` and `getScopes()` threw on the
        // spread. A misuse corrupted state that blew up later instead of
        // refusing here. Validate BEFORE mutating, so a refused call leaves
        // the previous list (and the enforcement flag) untouched.
        const junk = !Array.isArray(scopes)
            ? 'got ' + typeof scopes
            : scopes.map((s, i) => (typeof s === 'string' && s.trim() !== '') ? null : i).filter(i => i !== null)
                .map(i => 'entry ' + i + ' (' + typeof scopes[i] + ')').join(', ');
        if (junk) {
            throw new errors.VantError(
                'sandbox.setScopes: scopes must be an array of non-empty strings (' + junk +
                '); use setCapabilities() for capability flags',
                { code: errors.CODES.CONFIG_INVALID, retryable: false }
            );
        }
        if (options.merge) {
            this.scopes = [...new Set([...this.scopes, ...scopes])];
        } else {
            this.scopes = scopes.slice();
        }
        this._explicitlyConfigured = true;
    }

    /**
     * Get allowed operation scopes
     */
    getScopes() {
        return [...this.scopes];
    }

    /**
     * Check if scope is allowed
     * @param {string} scope - Scope to check
     */
    hasScope(scope) {
        // A query must be total: a corrupted list answers "not allowed".
        return Array.isArray(this.scopes) && this.scopes.includes(scope);
    }

    /**
     * Get operation history
     * @param {object} options - { limit, since }
     */
    getOperationHistory(options = {}) {
        const limit = numOr(options.limit, 100);
        const since = numOr(options.since, 0);

        let ops = this._ops.filter(op => op.timestamp > since);
        if (options.errors) {
            ops = ops.concat(this._errors);
        }
        return ops.slice(-limit).reverse();
    }

    /**
     * Get error history
     */
    getErrors() {
        return [...this._errors].reverse();
    }

    /**
     * Get circuit breaker status
     */
    getCircuitStatus() {
        // Lazy init if needed
        if (!this._circuitBreaker) {
            const QoS = _getQoS();
            this._circuitBreaker = new QoS.CircuitBreaker({
                failureThreshold: this._failureThreshold,
                successThreshold: this._successThreshold,
                timeout: this._circuitTimeout
            });
        }
        return this._circuitBreaker.getStatus();
    }

    /**
     * Check if circuit is closed (normal operation)
     */
    isCircuitClosed() {
        // Lazy init if needed
        if (!this._circuitBreaker) {
            const QoS = _getQoS();
            this._circuitBreaker = new QoS.CircuitBreaker({
                failureThreshold: this._failureThreshold,
                successThreshold: this._successThreshold,
                timeout: this._circuitTimeout
            });
        }
        return this._circuitBreaker.isClosed();
    }

    /**
     * Reset circuit breaker (manual reset)
     */
    resetCircuit() {
        // Lazy init if needed
        if (!this._circuitBreaker) {
            const QoS = _getQoS();
            this._circuitBreaker = new QoS.CircuitBreaker({
                failureThreshold: this._failureThreshold,
                successThreshold: this._successThreshold,
                timeout: this._circuitTimeout
            });
        }
        this._circuitBreaker.reset();
    }

    /**
     * Create isolated sub-sandbox for untrusted code
     * @param {object} options - Options for sub-sandbox
     */
    isolate(options = {}) {
        // (no `sandbox` binding exists in this module - construct directly,
        // exactly what the exported create() does)
        return new Sandbox({
            agentId: `${this.agentId}-${Encrypt.generateShortId(6)}`,
            maxConcurrent: numOr(options.maxConcurrent, 1),
            readQuota: numOr(options.readQuota, 50),
            writeQuota: numOr(options.writeQuota, 10),
            budget: numOr(options.budget, 100),
            scopes: options.scopes || ['read'],
            capabilities: {
                canRead: true,
                canWrite: false,
                canNetwork: false,
                canSpawn: false,
                canCommit: false,
                canCreateBranch: false,
                canDelete: false,
                canAdmin: false
            }
        });
    }

    // ==================== LAYER STATUS ====================

    /**
     * Get layer status for framework
     */
    getLayerStatus() {
        const now = Date.now();
        const lastMinute = this._ops.filter(op => now - op.timestamp < 60000);

        return {
            name: 'Sandbox',
            type: 'execution_isolation',
            enabled: true,
            agentId: this.agentId,
            config: {
                maxConcurrent: this.maxConcurrent,
                maxMemory: this.maxMemory,
                budget: this.budget,
                scopes: this.scopes,
                capabilities: this.capabilities,
                allowedDomains: this.allowedDomains,
                requireLock: this.requireLock
            },
            state: {
                activeOps: this._activeOps,
                readCount: this._readCount,
                writeCount: this._writeCount,
                opsLastMinute: lastMinute.length,
                errorCount: this._errors.length,
                uptime: now - this._startTime
            },
            budget: this.getBudgetStatus()
        };
    }

    /**
     * Check if operation type is allowed
     */
    isOperationAllowed(operationType) {
        if (operationType === 'write' && this.requireLock) {
            return {allowed: true, reason: 'lock_required', layer: 'Sandbox'};
        }
        return {allowed: true, layer: 'Sandbox'};
    }

    /**
     * Get status
     */
    getStatus() {
        return {
            active: this._activeOps,
            reads: this._readCount,
            writes: this._writeCount,
            uptime: Date.now() - this._startTime
        };
    }

    /**
     * Reset counters
     */
    reset() {
        this._readCount = 0;
        this._writeCount = 0;
        this._ops = [];
    }
}

/**
 * (issue #443) WHAT POSTURE IS THIS INSTALL IN, RIGHT NOW?
 *
 * lib/gate.js decides ENFORCEMENT: an untouched default sandbox allows with a
 * one-time advisory, an explicitly configured one enforces. That decision was
 * invisible to the person asking - `vant health` - so a silently
 * allow-by-default install looked exactly like an enforcing one.
 *
 * This reports the SAME inputs gate.js reads (the instance's own
 * `_explicitlyConfigured`, its scope list, and `can()` - the union of static
 * capabilities, sudo task scopes and durable grants). Nothing here changes
 * enforcement; it is a read-only posture.
 *
 * @param {object} [options] - { sandbox: instance override (default: defaultSandbox) }
 * @returns {{configured: boolean, enforcing: boolean, capabilities: object,
 *            scopes: string[], grants: number, source: string}}
 */
function capabilityPosture(options = {}) {
    const sandbox = options.sandbox || defaultSandbox;
    const capNames = { read: 'canRead', write: 'canWrite', network: 'canNetwork', exec: 'canExec', spawn: 'canSpawn' };
    const verdicts = {};
    let scopes = [];
    let inMemoryConfigured = false;
    try {
        inMemoryConfigured = sandbox._explicitlyConfigured === true;
        scopes = Array.isArray(sandbox.scopes) ? [...sandbox.scopes] : [];
        for (const [name, cap] of Object.entries(capNames)) {
            verdicts[name] = typeof sandbox.can === 'function' ? sandbox.can(cap) === true : false;
        }
    } catch (e) {
        return { configured: false, enforcing: false, capabilities: verdicts, scopes, grants: 0, source: 'unknown', error: e.message };
    }
    let grants = 0;
    try {
        const pg = new (require('./persistent-grants').PersistentGrants)();
        const rows = pg.list({ activeOnly: true });
        if (Array.isArray(rows)) grants = rows.length;
    } catch (e) { /* an unreadable ledger is a deny - and a posture line, never a crash */ }
    const declared = {};
    for (const cap of Object.values(capNames)) {
        const d = typeof sandbox.declaredCapability === 'function' ? sandbox.declaredCapability(cap) : null;
        if (d && d.declared !== undefined) declared[cap] = d.declared;
    }
    const declaredDeny = Object.keys(declared).filter((k) => declared[k] === false);
    const declaredGrant = Object.keys(declared).filter((k) => declared[k] === true);
    const enforcementFromConfig = inMemoryConfigured || (declaredGrant.length > 0 && declaredDeny.length === 0);
    if (!inMemoryConfigured && declaredGrant.length > 0 && declaredDeny.length === 0) {
        for (const [name, cap] of Object.entries(capNames)) {
            if (declared[cap] === true) verdicts[name] = true;
        }
    }
    const widenedByGrants = !enforcementFromConfig && grants > 0 && Object.values(verdicts).some(Boolean);
    return {
        configured: enforcementFromConfig,
        enforcing: enforcementFromConfig,
        capabilities: verdicts,
        scopes,
        grants,
        declared,
        declaredDeny,
        source: declaredDeny.length ? 'declared-deny'
            : (inMemoryConfigured ? 'config'
            : (declaredGrant.length > 0 ? 'operator-grant'
            : (widenedByGrants ? 'durable-grants' : 'allow-by-default')))
    };
}

/**
 * Default sandbox instance
 */
const defaultSandbox = new Sandbox();

// Add convenience methods to defaultSandbox (delegate to capabilities + scopes)
defaultSandbox.canNetwork = () => {
    return defaultSandbox.scopes.includes('network') &&
           defaultSandbox.capabilities.canNetwork !== false;
};
defaultSandbox.canRead = () => {
    return defaultSandbox.scopes.includes('read') &&
           defaultSandbox.capabilities.canRead !== false;
};
defaultSandbox.canWrite = () => {
    return defaultSandbox.scopes.includes('write') &&
           defaultSandbox.capabilities.canWrite !== false;
};

// Keep reference to early exports (DENY by default stubs)
const _earlyExports = {
    canRead: () => false,
    canWrite: () => false,
    canNetwork: () => false,
    canExec: () => false,
    canSpawn: () => false,
    createAllowed: () => ({})
};

// Merge all exports - keep early stubs plus add full implementation
module.exports = {
    // Export defaultSandbox instance for direct access
    defaultSandbox,

    // (pass 118) The capability→scope table (prd-sudo.md) — exported so
    // surfaces that grant CAPABILITIES (e.g. MCP sudo_grant) store the
    // grant under the SCOPE name the sandbox verdicts actually consult.
    // Without this mapping a sudo_grant('x', 'canSpawn') and a
    // sandbox.can('canSpawn') → sudo.can('x', 'spawn') never meet.
    CAP_TO_SCOPE,

    // Module-level capability checks — ROUTED THROUGH can(cap) so sudo
    // escalation (prd-sudo.md: time-bounded, audited grants) is honored by
    // every caller, not just call sites that use can() directly. Static
    // capability/scopes verdict remains the fallback when no sudo task
    // exists. (prd-security.md migration checklist item: unify canX()/can().)
    canRead: () => defaultSandbox.can('canRead'),
    canWrite: () => defaultSandbox.can('canWrite'),
    declaredCapability: (cap) => defaultSandbox.declaredCapability(cap),
    // The grant writer changed the declaration in this process: drop the cache.
    resetDeclaredCapabilities: () => {
        _declaredGrant.loaded = false;
        _declaredGrant.pending = false;
        _declaredGrant.caps = null;
        _declaredGrant.reason = null;
    },
    canNetwork: () => defaultSandbox.can('canNetwork'),
    canExec: () => defaultSandbox.can('canExec'),
    canSpawn: () => defaultSandbox.can('canSpawn'),
    createAllowed: _earlyExports.createAllowed,

    // RLS Integration
    initRLS,
    generateCaps,

    // Legal Integration
    initLegal,

    // RLS accessor (convenience - same as defaultSandbox.rls)
    // (pass 90) Auto-claim the shared habitat on first access — same doctrine
    // generateCaps got in pass 82: a CLI one-shot or early-MCP process that
    // never finished vant.init() previously saw sandbox.rls === undefined and
    // silently skipped every RLS chain. With habitat.getShared() available
    // there is no reason to stay asleep. Guarded: genuinely habitat-less
    // environments keep returning undefined (checks stay pass-through).
    get rls() {
        if (!defaultSandbox.rls) {
            try {
                const habitat = require('./habitat');
                if (habitat.getShared) initRLS(habitat.getShared());
            } catch (e) { /* habitat unavailable — stay unwired */ }
        }
        return defaultSandbox.rls;
    },

    // Class for custom instances
    Sandbox,

    /**
     * Create sandbox instance
     * @param {object} options - Custom configuration
     */
    create(options = {}) {
        return new Sandbox(options);
    },

    /**
     * Execute in default sandbox
     */
    async execute(operation, context = {}) {
        return defaultSandbox.execute(operation, context);
    },

    /**
     * Execute read (picking up)
     */
    async read(operation) {
        return defaultSandbox.read(operation);
    },

    /**
     * Execute write (doing)
     */
    async write(operation) {
        return defaultSandbox.write(operation);
    },

    /**
     * Execute network (external API)
     */
    async network(operation) {
        return defaultSandbox.network(operation);
    },

    /**
     * Execute spawn (sub-agent)
     */
    async spawn(operation) {
        return defaultSandbox.spawn(operation);
    },

    /**
     * Execute commit (git)
     */
    async commit(operation) {
        return defaultSandbox.commit(operation);
    },

    /**
     * Check domain allowed (delegate to network)
     */
    isDomainAllowed(url) {
        return defaultSandbox.isDomainAllowed(url);
    },

    /**
     * Get layer status
     */
    getLayerStatus() {
        return defaultSandbox.getLayerStatus();
    },

    /**
     * Check operation allowed
     */
    isOperationAllowed(operationType) {
        return defaultSandbox.isOperationAllowed(operationType);
    },

    /**
     * Get status
     */
    getStatus() {
        return defaultSandbox.getStatus();
    },

    // (issue #443) Which posture is in force (config vs allow-by-default).
    capabilityPosture,

    // NEW KEEPER METHODS

    /**
     * Get budget status (delegate to escrow)
     */
    getBudgetStatus() {
        return defaultSandbox.getBudgetStatus();
    },

    /**
     * Set capabilities
     */
    setCapabilities(caps) {
        return defaultSandbox.setCapabilities(caps);
    },

    /**
     * Get capabilities
     */
    getCapabilities() {
        return defaultSandbox.getCapabilities();
    },

    /**
     * Check capability
     */
    can(cap) {
        return defaultSandbox.can(cap);
    },

    /**
     * Set scopes
     */
    setScopes(scopes, options) {
        // (round 62) Forward the options: the wrapper dropped them, so
        // `sandbox.setScopes(x, { merge: true })` (the boot path in
        // lib/boot.js:210) silently REPLACED the host's scopes instead of
        // widening them.
        return defaultSandbox.setScopes(scopes, options);
    },

    /**
     * Get scopes
     */
    getScopes() {
        return defaultSandbox.getScopes();
    },

    /**
     * Has scope
     */
    hasScope(scope) {
        return defaultSandbox.hasScope(scope);
    },

    /**
     * Get operation history
     */
    getOperationHistory(options) {
        return defaultSandbox.getOperationHistory(options);
    },

    /**
     * Get errors
     */
    getErrors() {
        return defaultSandbox.getErrors();
    },

    /**
     * Create isolated sub-sandbox
     */
    isolate(options) {
        return defaultSandbox.isolate(options);
    },

    // Constants
    DEFAULT_CONCURRENT: 3,
    DEFAULT_READ_QUOTA: 100,
    DEFAULT_WRITE_QUOTA: 20,
    DEFAULT_BUDGET: 10000,
    DEFAULT_CAPABILITIES,
    DEFAULT_SCOPES,

    // NEW: Island protection
    canIsland(operation, options = {}) {
        // Check if island operation is allowed via sandbox
        const { allowCreate = false, allowDelete = false, allowUpdate = true } = options;

        // DefaultSandbox has getScopes method
        const scopes = defaultSandbox.getScopes ? defaultSandbox.getScopes() : [];
        const hasAdmin = scopes.includes('admin');
        const hasIslandScope = scopes.includes('islands:admin') || scopes.includes('islands:all');

        if (hasAdmin || hasIslandScope) return true;

        // Check specific operations
        if (operation === 'create' && allowCreate) return true;
        if (operation === 'delete' && allowDelete) return true;
        if (operation === 'update' && allowUpdate) return true;

        return false;
    },

    getIslandLimit() {
        // Get max islands allowed
        const caps = defaultSandbox.getCapabilities ? defaultSandbox.getCapabilities() : {};
        return numOr(caps.islands, 50);
    },

    getIslandCount() {
        const islands = require('./islands');
        return islands.getAvailable().length;
    },

    canCreateIsland() {
        const limit = this.getIslandLimit();
        const count = this.getIslandCount();
        return count < limit;
    },

    // Brain Handler Registry - wire brain.js to sandbox
    registerBrainHandler(operation, handler) {
        _brainHandlers[operation] = handler;
    },

    getBrainHandler(operation) {
        return _brainHandlers[operation];
    },

    // (round 60) One implementation, not two. This export used to carry an
    // inline COPY of the static-table canBrain, so fixing the top-level
    // function left the exported one answering from DEFAULT_CAPABILITIES.
    canBrain,

    // Multibrain
    getBrainSandboxConfig,
    setBrainSandboxConfig,

    // Multibrain Stack
    getStackSandboxConfigs
};

// ==================== MULTIBRAIN SUPPORT ====================

const _brainConfigs = {};

function getBrainSandboxConfig() {
    const brain = require('./brain');
    const brainName = brain.getCurrentBrain();
    return _brainConfigs[brainName] || defaultSandbox;
}

function setBrainSandboxConfig(config) {
    const brain = require('./brain');
    const brainName = brain.getCurrentBrain();
    _brainConfigs[brainName] = config;
    return true;
}

// ==================== MULTIBRAIN STACK SUPPORT ====================

function getStackSandboxConfigs() {
    const brain = require('./brain');
    const stack = brain.getStack();
    const results = {
        source: 'stack',
        brains: stack,
        byBrain: {}
    };

    for (const brainName of stack) {
        try {
            const config = typeof brain.withActiveBrain === 'function'
                ? brain.withActiveBrain(brainName, () => getBrainSandboxConfig())
                : getBrainSandboxConfig();
            results.byBrain[brainName] = { scopes: config.scopes, capabilities: config.capabilities };
        } catch (e) {
            results.byBrain[brainName] = { error: e.message };
        }
    }

    return results;
}
