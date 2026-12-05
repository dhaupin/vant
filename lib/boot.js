/**
 * Vant Boot - Core Boot System (v0.8.6)
 * WITH EVENT EMISSIONS - layer initialization emits for observability
 *
 * Replaces monolithic brain with islands (lazy-loaded components)
 * Used by vant.js, api.js, mcp.js
 *
 * SECURITY LAYER BOOT ORDER (defense in depth):
 * 1. sudo    - Task permissions (must be first - others depend on it)
 * 2. sandbox - Capabilities
 * 3. qos     - Rate limits
 * 4. escrow  - Budget
 * 5. lock    - Concurrency
 * 6. audit   - Logging
 * 7. brain   - Memory (uses above layers)
 * 8. islands - Lazy components (uses brain)
 * 9. trust   - Reputation system (uses security layers)
 * 10. market - Knowledge trading (uses trust + security)
 */

const islands = require('./islands');
const state = require('./storage').get('state');
const sudo = require('./sudo');
const shell = require('./shell');
const tmp = require('./tmp');
const _secret = require('./secret');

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

// ==================== BOOT SEQUENCE ====================

const _bootState = {
    initialized: false,
    layers: [],
    error: null,
    startTime: null,
    taskId: null
};

// ==================== TIMER LIFECYCLE REGISTRY (0.8.6) ====================
// Unified ownership for background intervals. Modules register instead of
// calling bare setInterval, so boot can account for every timer, and
// shutdown (reset) clears them - previously 9 intervals ran with no
// lifecycle and kept handles alive after boot reset.
const _timers = new Map(); // name -> { id, intervalMs, unrefed, started }

/**
 * Register a named background interval. Re-registering the same name
 * replaces the previous timer (idempotent startup).
 * @param {string} name - Unique timer name (e.g. 'brain.metabolize')
 * @param {Function} fn - Tick handler
 * @param {number} intervalMs - Tick interval in ms
 * @param {Object} [opts] - { unref: true } to not hold the process open
 * @returns {number|string} Timer id
 */
function registerTimer(name, fn, intervalMs, opts = {}) {
    if (typeof name !== 'string' || !name) {
        throw new (require('./error').VantError)('EINVAL: timer name required', { code: (require('./error').CODES.VAF_INPUT_INVALID) });
    }
    if (typeof fn !== 'function' || !Number.isFinite(intervalMs) || intervalMs <= 0) {
        throw new (require('./error').VantError)('EINVAL: timer handler and positive intervalMs required', { code: (require('./error').CODES.VAF_INPUT_INVALID) });
    }
    unregisterTimer(name); // idempotent re-registration
    const id = setInterval(fn, intervalMs);
    const unrefed = opts.unref === true;
    if (unrefed && id.unref) id.unref();
    _timers.set(name, { id, intervalMs, unrefed, started: Date.now() });
    return id;
}

/**
 * Stop and remove a named timer. Safe to call for unknown names.
 * @param {string} name - Timer name
 * @returns {boolean} True if a timer was cleared
 */
function unregisterTimer(name) {
    const entry = _timers.get(name);
    if (!entry) return false;
    clearInterval(entry.id);
    _timers.delete(name);
    return true;
}

/**
 * Stop all registered timers (shutdown path).
 * @returns {number} Count of timers cleared
 */
function stopAllTimers() {
    const count = _timers.size;
    for (const [_name, entry] of _timers) {
        clearInterval(entry.id);
    }
    _timers.clear();
    return count;
}

/**
 * Get registered timers (for system.js visibility / diagnostics)
 * @returns {Object} name -> { intervalMs, unrefed, started }
 */
function getTimers() {
    const out = {};
    for (const [name, entry] of _timers) {
        out[name] = { intervalMs: entry.intervalMs, unrefed: entry.unrefed, started: entry.started };
    }
    return out;
}

/**
 * Initialize runtime - boot all security layers in correct order
 * @param {Object} options - { taskId, scopes, debug }
 * @returns {Promise<Object>} Boot result
 */
async function init(options = {}) {
    const { taskId = 'default', scopes = ['read'], debug = false } = options;

    // EVENT: boot:starting
    _emit('boot:starting', { taskId, scopes });

    if (_bootState.initialized && _bootState.taskId === taskId) {
        _emit('boot:already', { taskId, layers: _bootState.layers });
        return { alreadyInitialized: true, taskId, layers: _bootState.layers };
    }

    _bootState.startTime = Date.now();
    _bootState.taskId = taskId;
    _bootState.layers = [];
    _bootState.error = null;

    try {
        // 1. Create sudo task (foundation - others check sudo).
        // MERGE, don't clobber: if a task with this id already exists (test
        // harness grant, prior init), its scopes survive and the boot scopes
        // widen it. createTask here would silently NARROW already-granted
        // authority mid-session.
        if (sudo.getTask(taskId)) {
            for (const s of scopes) sudo.grant(taskId, s);
        } else {
            sudo.createTask(taskId, scopes);
        }
        // Policies-as-code (prd-sudo.md): tighten the escalation whitelist
        // from the versioned overrides file before anything can escalate.
        // Optional file — refusal here must not block boot, so log loudly and
        // continue with built-ins rather than leaving the boot half-done.
        try {
            const pol = sudo.loadPolicies({ source: 'boot' });
            if (pol.applied) _emit('layer:loaded', { layer: 'sudo-policies', order: 1, count: 0 });
        } catch (e) {
            console.error('[boot] sudo policies refused:', e.message);
        }
        // Start TTL revalidation loop (prd-sudo.md §5): auto-extends
        // revalidatable grants, revokes expired non-revalidatable ones.
        sudo.startRevalidationLoop();
        _bootState.layers.push('sudo');
        _emit('layer:loaded', { layer: 'sudo', order: 1, count: _bootState.layers.length });

        // 2. Brain module (loaded early so downstream layers can register handlers
        //    on its pipeline; the real init+layer push happens at step 7 below)
        if (debug) console.log('[boot] Loading brain module...');
        const brain = require('./brain');

        // 3. Sandbox (capabilities)
        if (debug) console.log('[boot] Init sandbox...');
        const sandbox = require('./sandbox');
        if (sandbox.init) await sandbox.init();
        // Capture whether the host configured the sandbox BEFORE boot touches
        // it. An explicitly configured sandbox (test harness, embedded runtime)
        // owns its own authority: boot must not re-point its identity, or the
        // boot task's scopes silently override every later capability check -
        // deny-by-default flips (canWrite=false) would be swallowed by the
        // linked task's write scope (smoke-tested: delegateAsync gate denial
        // became a phantom 'queued').
        const hostConfigured = !!(sandbox.defaultSandbox && sandbox.defaultSandbox._explicitlyConfigured);
        // Wire sudo scopes to sandbox capabilities.
        // WIDEN, don't replace: setScopes historically overwrote the scope
        // list, which silently narrowed any authority the host had already
        // granted (test harnesses, embedded runtimes) once this boot ran.
        if (sandbox.setScopes) sandbox.setScopes(scopes, { merge: true });
        // Link the sandbox identity to the boot task so capability checks
        // resolve through the sudo task created above. Without this, the
        // defaultSandbox keeps agentId 'default', sudo.getTask('default')
        // misses, and can('canWrite') falls through to the deny-by-default
        // capability - a freshly booted session could not write anywhere
        // (smoke-tested: `vant learn` threw ECAP on a clean checkout).
        // Only for unconfigured sandboxes: a host that configured its own
        // authority keeps its identity and its own verdicts.
        if (!hostConfigured && sandbox.defaultSandbox && sandbox.defaultSandbox.agentId === 'default') {
            sandbox.defaultSandbox.agentId = taskId;
        }
        // (pass 88 — prime #108/#105) Hydrate PERSISTED operator capabilities.
        // `vant org grant` / `vant org config --set-operator-caps` persist
        // orgchart.operatorCapabilities in the current brain's config; boot
        // applies them here so a FRESH PROCESS inherits the operator grant.
        // This closes the F-1 two-layer grant trap at the root: scopes
        // persisted since pass 87-adjacent work, capabilities did not — so
        // `vant org grant && vant agents spawn` could never work (every CLI
        // invocation is a new process; canSpawn flipped back to false).
        // WIDEN-ONLY: only explicit `true` values apply — a persisted grant
        // can never NARROW a host's authority, and an absent key changes
        // nothing (deny-by-default intact for clean installs). Skipped for
        // host-configured sandboxes (they own their authority — same guard
        // as the identity link above).
        if (!hostConfigured && sandbox.defaultSandbox && typeof sandbox.defaultSandbox.setCapabilities === 'function') {
            try {
                const configMod = require('./config');
                // (pass 123) Resolve the ACTIVE brain: config.currentBrainName()
                // honors VANT_BRAIN, while brain.getCurrentBrain() reads only
                // models/state.json (stack[0]) and defaults to 'vant'. A
                // VANT_BRAIN-scoped child therefore hydrated the DEFAULT
                // brain's operator caps — cross-brain privilege leak: in CI,
                // tests/ci.js's bare bin smoke ran `node bin/org.js` (old
                // default subcommand 'grant'), which persisted canSpawn into
                // models/private/vant/config.json, and the operator-caps
                // suite's scratch-brain negative control then saw spawn:true
                // hydrate through the 'vant' side door. state-store
                // semantics (VANT_BRAIN wins) match where `vant org grant`
                // and `config set` persist, so writer and reader now agree.
                const brainName = configMod.currentBrainName ? configMod.currentBrainName()
                    : (brain.getCurrentBrain ? brain.getCurrentBrain() : null);
                const caps = configMod.get('orgchart.operatorCapabilities', null, brainName ? { brain: brainName } : {});
                if (caps && typeof caps === 'object' && !Array.isArray(caps)) {
                    const WIDENABLE = ['canRead', 'canWrite', 'canSpawn', 'canNetwork', 'canExec', 'canCommit', 'canCreateBranch', 'canDelete', 'canAdmin', 'canTrade'];
                    const widen = {};
                    for (const k of WIDENABLE) {
                        if (caps[k] === true) widen[k] = true;
                    }
                    if (Object.keys(widen).length) {
                        sandbox.defaultSandbox.setCapabilities(widen);
                        if (debug) console.log('[boot] operator capabilities applied:', JSON.stringify(widen));
                    }
                }
            } catch (e) {
                if (debug) console.log('[boot] operator caps not applied:', e.message);
            }
        }
        // (vant#448) Provenance for the network gate: the scopes/caps boot just
        // applied are vant's own floor, not an operator network posture. A
        // stock install (no host configuration) therefore keeps syncing, while
        // a sandbox the HOST configured without canNetwork enforces. Set LAST so
        // boot's own setScopes/setCapabilities above cannot clear it.
        if (sandbox.defaultSandbox) sandbox.defaultSandbox._bootConfigured = !hostConfigured;
        _bootState.layers.push('sandbox');
        _emit('layer:loaded', { layer: 'sandbox', order: 2, count: _bootState.layers.length });

        // 4. QoS (rate limits)
        if (debug) console.log('[boot] Init qos...');
        const qos = require('./qos');
        if (qos.init) await qos.init();
        _bootState.layers.push('qos');
        // Register with brain pipeline
        if (brain.register) brain.register('qos', qos);
        _emit('layer:loaded', { layer: 'qos', order: 3, count: _bootState.layers.length });

        // 5. Escrow (budget)
        if (debug) console.log('[boot] Init escrow...');
        const { Escrow } = require('./escrow');
        const esc = new Escrow();
        global._escrow = esc;
        _bootState.layers.push('escrow');
        // Register with brain pipeline
        if (brain.register) brain.register('escrow', esc);
        _emit('layer:loaded', { layer: 'escrow', order: 4, count: _bootState.layers.length });

        // 6. Lock (concurrency) — the brain-lock AUTHORIZATION LEASE (who may
        // write), not the cross-process mutex. There is no init() (it is a
        // stateless-over-disk lease); the dead `if (lock.init)` branch was
        // removed in pass 107. Loading the module here is what lets
        // boot.getLayerStatus().lock report real data instead of a fallback.
        if (debug) console.log('[boot] Init lock...');
        require('./brain-lock');
        _bootState.layers.push('lock');
        _emit('layer:loaded', { layer: 'lock', order: 5, count: _bootState.layers.length });

        // 6. Audit (logging)
        if (debug) console.log('[boot] Init audit...');
        const audit = require('./audit');
        if (audit.init) await audit.init();
        _bootState.layers.push('audit');
        _emit('layer:loaded', { layer: 'audit', order: 6, count: _bootState.layers.length });

        // 7. Brain (memory - uses security layers below)
        if (debug) console.log('[boot] Init brain...');
        // brain already loaded earlier for handler registration
        if (brain.init) await brain.init();
        _bootState.layers.push('brain');
        _emit('layer:loaded', { layer: 'brain', order: 7, count: _bootState.layers.length });

        // 8. Islands (lazy components)
        if (debug) console.log('[boot] Init islands...');
        _bootState.layers.push('islands');
        _emit('layer:loaded', { layer: 'islands', order: 8, count: _bootState.layers.length });

        // 9. Trust (reputation system - after security layers)
        if (debug) console.log('[boot] Init trust...');
        const trust = require('./trust');
        _bootState.layers.push('trust');
        if (brain.register) brain.register('trust', trust);
        _emit('layer:loaded', { layer: 'trust', order: 9, count: _bootState.layers.length });

        // 10. Market (knowledge trading - after trust)
        if (debug) console.log('[boot] Init market...');
        const market = require('./market');
        _bootState.layers.push('market');
        if (brain.register) brain.register('market', market);
        _emit('layer:loaded', { layer: 'market', order: 10, count: _bootState.layers.length });

        // (pass 179 Wave A3) Event wiring: attach the security/integrity
        // listeners (denials → audit, sync failures → health) once the
        // layers they react for exist. Idempotent; failures never block boot.
        try {
            require('./event-wiring').wire();
            _bootState.layers.push('event-wiring');
            _emit('layer:loaded', { layer: 'event-wiring', order: 10.5, count: _bootState.layers.length });
        } catch (e) {
            if (debug) console.log('[boot] event-wiring skipped:', e.message);
        }

        // 11. Check for horcrux restore (fresh agent boot)
        const hasPrivateBrain = _checkPrivateBrain();
        if (!hasPrivateBrain && !options.skipHorcrux) {
            if (debug) console.log('[boot] No private brain found, checking for horcrux...');
            const horcruxResult = await _tryHorcruxRestore(options);
            if (horcruxResult.restored) {
                _bootState.horcruxRestored = true;
                _bootState.horcruxSource = horcruxResult.source;
            }
            if (horcruxResult.attempts) {
                _bootState.horcruxAttempts = horcruxResult.attempts;
            }
        }

        // 10. Sync task context to modules
        shell.setTaskId(taskId);
        tmp.setTaskId(taskId);

        _bootState.initialized = true;

        // EVENT: boot:complete
        _emit('boot:complete', { taskId, layers: _bootState.layers.length, uptime: Date.now() - _bootState.startTime });

        return {
            success: true,
            taskId,
            layers: _bootState.layers,
            uptime: Date.now() - _bootState.startTime
        };

    } catch (e) {
        _bootState.error = e.message;
        // 0.8.6 T5: surface which layer failed so callers can
        // react programmatically instead of guessing from layers.length.
        const failedLayer = _bootState.layers[_bootState.layers.length - 1] || 'unknown';
        return {
            error: e.message,
            failedLayer,
            taskId,
            layers: _bootState.layers,
            success: false
        };
    }
}

// ==================== HORCRUX RESTORE ====================

/**
 * Check if private brain exists
 */
function _checkPrivateBrain() {
    const path = require('path');
    const fs = require('fs');
    const privatePath = path.join(process.cwd(), 'models', 'private');

    try {
        return fs.existsSync(privatePath) && fs.readdirSync(privatePath).length > 0;
    } catch (e) {
        return false;
    }
}

/**
 * Discover boot-time horcrux candidates across the brain stack.
 * Multibrain-aware: scans models/public/<stack-entry>/boot/ for any
 * <agent>-p_*.svg. Returns an array of { brain, path, filename } in
 * stack order (current brain wins).
 */
function _discoverBootHorcruxes() {
    const path = require('path');
    const fs = require('fs');
    const brain = require('./brain');

    // (pass 24) anchor: boot horcruxes ship with the INSTALL tree; a host
    // embedding vant elsewhere (VANT_REPO_ROOT) must find its own boot dir.
    const repoRoot = require('./anchor').getRepoRoot();
    const stack = brain.getStack ? brain.getStack() : ['vant'];
    const candidates = [];

    for (const brainName of stack) {
        const bootDir = path.join(repoRoot, 'models', 'public', brainName, 'boot');
        if (!fs.existsSync(bootDir)) continue;
        try {
            for (const f of fs.readdirSync(bootDir)) {
                // Match <anything>-p_<password>.svg (the convention)
                // (pass 23) skip tmp files — snapshot/refresh encode to
                // <name>.tmp.svg before replacing, and a crashed run must
                // not leave a decode candidate pointing at a partial file.
                if (f.endsWith('.tmp.svg')) continue;
                if (f.endsWith('.svg') && /-p_[^.]+/.test(f)) {
                    candidates.push({
                        brain: brainName,
                        path: path.join(bootDir, f),
                        filename: f
                    });
                } else if (f.endsWith('.svg') && /-horcrux\.svg$/.test(f)) {
                    // (pass 246, issue #201) constant-label horcruxes carry
                    // NO password in the name — same discovery contract.
                    candidates.push({
                        brain: brainName,
                        path: path.join(bootDir, f),
                        filename: f
                    });
                }
            }
        } catch (e) { /* skip unreadable dirs */ }
    }
    return candidates;
}

/**
 * Try to restore from a horcrux found in the brain stack's boot dirs.
 * Multibrain-aware: walks every <brain>/boot/ in the stack and tries
 * each <agent>-p_*.svg in order. The first one that decrypts AND
 * restores wins. Failures (no password, wrong password, corrupted
 * file) are recorded but not fatal.
 */
async function _tryHorcruxRestore(options = {}) {
    const transform = require('./transform');

    const candidates = _discoverBootHorcruxes();

    if (candidates.length === 0) {
        return { restored: false, reason: 'no-horcrux' };
    }

    const attempts = [];
    for (const c of candidates) {
        try {
            // (pass 246, issue #201 / pass 290, issue #223) fromHorcrux
            // resolves: options.password, then env, then the secret store,
            // then the boot-convention p_<pw> filename (the convention is
            // honored by default inside boot dirs; VANT_ALLOW_FILENAME_PW
            // =false opts out, =true widens to any p_-named path — a
            // filename is still world-readable metadata, not a credential
            // holder for non-convention files).
            const data = await transform.fromHorcrux(c.path, options);

            // Restore the data
            const result = await transform.restore(data);

            return {
                restored: true,
                source: c.path,
                sourceBrain: c.brain,
                sourceFilename: c.filename,
                timestamp: data.timestamp,
                version: data.version,
                restored: result.restored,
                attempts
            };
        } catch (e) {
            attempts.push({ path: c.path, brain: c.brain, error: e.message });
            // try next candidate
        }
    }

    return {
        restored: false,
        reason: 'restore-failed',
        attempts
    };
}

/**
 * Explicit horcrux restore - for CLI or manual restore
 * @param {string} horcruxPath - Path to horcrux file
 * @param {string} password - Password for decryption
 * @param {Object} options - { merge: true } to merge instead of replace
 */
async function restoreFromHorcrux(horcruxPath, options = {}) {
    const transform = require('./transform');

    // Extract data
    const data = await transform.fromHorcrux(horcruxPath, options);

    // Use restore() - now does full restore by default
    const result = await transform.restore(data);

    return {
        success: true,
        source: horcruxPath,
        timestamp: data.timestamp,
        version: data.version,
        restored: result.restored,
        errors: result.errors,
        merged: options.merge || false
    };
}

/**
 * Inspect horcrux without restoring
 */
async function inspectHorcrux(horcruxPath, options = {}) {
    const transform = require('./transform');
    return transform.inspectHorcrux(horcruxPath, options);
}

/**
 * Get boot status
 */
function getStatus() {
    return {
        initialized: _bootState.initialized,
        taskId: _bootState.taskId,
        layers: _bootState.layers,
        error: _bootState.error,
        uptime: _bootState.startTime ? Date.now() - _bootState.startTime : 0
    };
}

/**
 * Check if initialized
 */
function isInitialized() {
    return _bootState.initialized;
}

/**
 * Reset boot state
 */
async function reset() {
    stopAllTimers();
    _bootState.initialized = false;
    _bootState.layers = [];
    _bootState.error = null;
    _bootState.startTime = null;
    _bootState.taskId = null;

    sudo.reset();

    return { reset: true };
}

/**
 * Get layer status for all layers
 */
function getLayerStatus() {
    // pass 80: `(obj.method || fallback)()` DETACHES the method - `this`
    // is undefined inside, so any layer reading this.options threw
    // (escrow's instance getLayerStatus after vant_boot_init created
    // global._escrow). Bind via ?.() optional-call so `this` stays.
    const _escrowMod = require('./escrow');
    return {
        sudo: sudo.getLayerStatus(),
        sandbox: require('./sandbox').getLayerStatus?.() || { name: 'Sandbox', enabled: true },
        qos: require('./qos').getLayerStatus?.() || { name: 'QoS', enabled: true },
        escrow: (global._escrow ? global._escrow.getLayerStatus() : _escrowMod.getLayerStatus()) || { name: 'Escrow', enabled: true },
        lock: require('./brain-lock').getLayerStatus?.() || { name: 'Lock', enabled: true },
        audit: require('./audit').getLayerStatus?.() || { name: 'Audit', enabled: true },
        brain: require('./brain').getLayerStatus?.() || { name: 'Brain', enabled: true },
        islands: islands.getLayerStatus?.() || { name: 'Islands', enabled: true },
        shell: shell.getLayerStatus(),
        tmp: tmp.getLayerStatus()
    };
}

/**
 * Boot from prompt (auto-hydrate islands)
 * @param {string} prompt - User prompt
 * @returns {Promise<Object>} Boot result
 */
async function boot(prompt) {
    // islands.autoHydrate/hydrate are ASYNC. Unawaited, toHydrate was a
    // Promise and `for..of` threw "toHydrate is not iterable" on EVERY call
    // (bin/islands-boot.js carried the same shape - round 14).
    const toHydrate = await islands.autoHydrate(prompt || 'identity');
    const hydrated = [];
    for (const name of toHydrate) {
        if (await islands.hydrate(name)) hydrated.push(name);
    }
    return {
        mode: 'islands',
        hydrated,
        available: islands.getAvailable(),
        state: state.get('current')
    };
}

/**
 * Boot specific island
 * @param {string} name - Island name
 * @returns {string[]} Hydrated files
 */
async function hydrate(name) {
    return islands.hydrate(name);
}

/**
 * Get available islands
 * @returns {string[]} Island names
 */
function getAvailable() {
    return islands.getAvailable();
}

/**
 * Get boot state (for system.js visibility)
 */
function getBootState() {
    return {
        initialized: _bootState.initialized,
        layers: _bootState.layers,
        error: _bootState.error,
        startTime: _bootState.startTime,
        taskId: _bootState.taskId,
        horcruxRestored: _bootState.horcruxRestored || false,
        horcruxSource: _bootState.horcruxSource || null,
        horcruxAttempts: _bootState.horcruxAttempts || []
    };
}

/**
 * Get hydrated islands
 * @returns {string[]} Hydrated island names
 */
function getHydrated() {
    return islands.getHydrated();
}

/**
 * Get islands manifest
 * @returns {Object} Manifest
 */
async function getManifest() {
    return islands.getManifest();
}

/**
 * Boot with prompt (CLI compatible)
 * @param {string} prompt - User prompt
 * @returns {Promise<Object>} Boot result
 */
async function main(prompt) {
    audit.info('[Boot] Componentized Brain');
    audit.info('[Boot] =====================\n');

    const result = await boot(prompt);

    audit.info('\n[Boot] Ready');
    return result;
}

module.exports = {
    // Boot sequence
    init,
    getStatus,
    isInitialized,
    reset,
    getLayerStatus,
    getBootState,  // NEW: for system.js visibility

    // Islands boot (original)
    boot,
    hydrate,
    getAvailable,
    getHydrated,
    getManifest,
    main,

    // Horcrux restore
    restoreFromHorcrux,
    inspectHorcrux,

    // Timer lifecycle registry
    registerTimer,
    unregisterTimer,
    stopAllTimers,
    getTimers,

    // Multibrain
    getBrainBootConfig,
    setBrainBootConfig,

    // Multibrain Stack
    getStackBootConfigs
};

// ==================== MULTIBRAIN SUPPORT ====================

const _brainBootConfigs = {};

function getBrainBootConfig() {
    const brain = require('./brain');
    const brainName = brain.getCurrentBrain();
    return _brainBootConfigs[brainName] || { phase: 'ready' };
}

function setBrainBootConfig(config) {
    const brain = require('./brain');
    const brainName = brain.getCurrentBrain();
    _brainBootConfigs[brainName] = config;
    return true;
}

// ==================== MULTIBRAIN STACK SUPPORT ====================

function getStackBootConfigs() {
    const brain = require('./brain');
    const stack = brain.getStack();
    const results = { source: 'stack', brains: stack, byBrain: {} };

    for (const brainName of stack) {
        try {
            brain.pushBrain(brainName);
            results.byBrain[brainName] = getBrainBootConfig();
        } catch (e) {
            results.byBrain[brainName] = { error: e.message };
        } finally {
            brain.removeBrain();
        }
    }
    return results;
}
