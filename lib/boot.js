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

// (round 40) What the private brain looked like BEFORE boot wrote anything.
// The restore decision used to count directory ENTRIES, and step 11 runs AFTER
// the steps that create models/private/<brain>/ — so boot's own side effect
// satisfied its own "there is already a brain" test and a fresh install with a
// booby-trapped stone never attempted the restore. Snapshotting content at
// entry (and refusing to recount for the rest of the boot) makes the decision
// about the tree the user handed us, not about what boot just made.
let _privateBrainAtEntry = null;

// Directories under models/private that boot/infra creates for their own
// bookkeeping. They are NOT evidence of a real brain: a tree holding only
// state/, orgchart/ or stream/ is still a fresh install for restore purposes.
// Dot-dirs (.locks, the mutex root) are already skipped by the walk's
// `startsWith('.')` rule, so lock's directory name does not need a second
// hardcoded copy here (scripts/audit-locks.js law 1).
const _PRIVATE_INFRA_DIRS = new Set(['state', 'orgchart', 'bus', 'boot', 'stream', 'sessions', 'tmp', 'cache']);

// First-run capability posture: boot names every capability explicitly when the
// host did not configure the sandbox itself. The scope names are boot's own
// vocabulary; `execute` is kept as the legacy spelling of `exec`.
const BOOT_CAPABILITY_FLAGS = [
    'canRead', 'canWrite', 'canNetwork', 'canExec', 'canSpawn',
    'canCommit', 'canCreateBranch', 'canDelete', 'canAdmin', 'canTrade'
];
const BOOT_SCOPE_CAPABILITIES = {
    read: 'canRead',
    write: 'canWrite',
    network: 'canNetwork',
    exec: 'canExec',
    execute: 'canExec',
    spawn: 'canSpawn',
    commit: 'canCommit',
    createBranch: 'canCreateBranch',
    delete: 'canDelete',
    admin: 'canAdmin',
    trade: 'canTrade'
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

    // (vant#597) Key separation is a CONFIGURATION law, not a layer: refuse it
    // before the first layer is created and before any state moves, so a
    // shared secret (VANT_TOKEN_SECRET === VANT_STORAGE_KEY) cannot boot. The
    // call is OUTSIDE the try below on purpose - that catch turns every other
    // failure into `{ success: false }`, and a configuration refusal must
    // propagate to the caller, not be reported as a failed layer.
    require('./config').assertKeySeparation();
    // (known-gaps encryption-required) A strict encryption posture refuses a
    // missing key before the first boot step can write any state.
    require('./storage/shared').assertStorageEncryptionReady();
    // (T1198-VANT-1FZZ5) A strict brain-history posture refuses unsigned or
    // untrusted commits touching models/ before boot can write any state. Off
    // by default; an install that sets nothing never touches git.
    require('./brain-history').assertBrainHistoryRequired();

    // EVENT: boot:starting
    _emit('boot:starting', { taskId, scopes });

    if (_bootState.initialized && _bootState.taskId === taskId) {
        _emit('boot:already', { taskId, layers: _bootState.layers });
        return { alreadyInitialized: true, taskId, layers: _bootState.layers };
    }

    // (round 40) Take the restore decision's evidence BEFORE any step writes:
    // a re-entry keeps the first snapshot (the tree the user handed us).
    if (_privateBrainAtEntry === null) {
        _privateBrainAtEntry = _privateBrainHasContent();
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
        // Boot always configures an explicit posture when the host did not: name
        // every capability, including network, from the boot scopes instead of
        // leaving an implicit no-network floor for sync.js to reinterpret.
        if (!hostConfigured && sandbox.defaultSandbox && typeof sandbox.defaultSandbox.setCapabilities === 'function') {
            const current = typeof sandbox.defaultSandbox.getCapabilities === 'function'
                ? sandbox.defaultSandbox.getCapabilities() : {};
            const explicit = {};
            for (const cap of BOOT_CAPABILITY_FLAGS) explicit[cap] = current[cap] === true;
            for (const scope of scopes) {
                if (typeof scope !== 'string') continue;
                const cap = Object.prototype.hasOwnProperty.call(BOOT_SCOPE_CAPABILITIES, scope)
                    ? BOOT_SCOPE_CAPABILITIES[scope] : null;
                if (cap) explicit[cap] = true;
            }
            sandbox.defaultSandbox.setCapabilities(explicit);
        }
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
        // WIDEN-ONLY: explicit `true` values apply — a persisted grant can
        // never NARROW a host's authority, and an absent key changes nothing
        // (deny-by-default intact for clean installs), except the Round 177
        // upgrade rule below: legacy installs persisted canWrite without
        // canDelete, so missing canDelete hydrates true alongside canWrite.
        // An explicit canDelete:false is preserved. Skipped for host-configured
        // sandboxes (they own their authority — same guard as the identity
        // link above).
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
                    // Round 177 upgrade path: existing installs persisted
                    // canRead/canWrite/canSpawn without canDelete, which left
                    // vant_tmp_delete/clear refusing STORAGE_DELETE_DENIED.
                    // The shared helper hydrates canDelete for that legacy
                    // shape only; an explicit canDelete:false stays denied.
                    const migrated = require('./operator-capabilities').migrateOperatorCapabilities(caps).capabilities;
                    const widen = {};
                    for (const k of WIDENABLE) {
                        if (migrated[k] === true) widen[k] = true;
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
        // The explicit first-run posture above names canNetwork directly; a
        // boot without the network scope therefore enforces a real deny, and a
        // host-configured sandbox keeps its own verdict with no boot-floor
        // exception in sync.js.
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
            // (round 44) Decide from the POSTURE before the first byte. A
            // read-scoped boot used to attempt the restore anyway: every file
            // was refused (993 of them on this checkout), boot answered
            // `verdict:partial`, queued write chains rejected after init()
            // returned (measured: an unhandled `VantError: Write permission
            // required`) and the attempt cost minutes. The restore cannot land
            // where lib/gate.js denies canWrite, so it is skipped by name and
            // the operator is told how to do it deliberately.
            const posture = _restoreWritePosture();
            if (!posture.allowed) {
                _bootState.horcruxSkipped = posture.reason;
                console.warn(`[boot] Horcrux restore skipped: this boot has no write capability (${posture.reason}). ` +
                    'Restore deliberately with: vant horcrux restore <stone>');
            } else {
                if (debug) console.log('[boot] No private brain found, checking for horcrux...');
                const horcruxResult = await _tryHorcruxRestore(options);
                // (round 42) `restored` is transform's LABEL LIST; an empty
                // array is truthy, so this used to claim a restore that landed
                // nothing. restoredAny is the measured answer and the verdict
                // travels with it.
                if (horcruxResult.restoredAny) {
                    _bootState.horcruxRestored = true;
                    _bootState.horcruxSource = horcruxResult.source;
                }
                if (horcruxResult.verdict) {
                    _bootState.horcruxVerdict = horcruxResult.verdict;
                    _bootState.horcruxPartial = !!horcruxResult.partial;
                    if (horcruxResult.partial) {
                        console.warn(`[boot] Horcrux restore was PARTIAL (${horcruxResult.refused.length} file(s) refused) — run: vant horcrux restore <path> to inspect`);
                    }
                }
                if (horcruxResult.attempts) {
                    _bootState.horcruxAttempts = horcruxResult.attempts;
                }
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
 * Does models/private hold REAL brain content (as opposed to directories boot
 * just created)? Bounded walk, infra dirs excluded, dotfiles ignored.
 *
 * ROOT NOTE (round 40): this is brain CONTENT, so it stays cwd-anchored, the
 * same as lib/brain.js getBrainPath() — lib/anchor.js documents that split
 * explicitly ("this is deliberately NOT used for brain content paths — those
 * stay cwd-anchored BY DESIGN"). The HORCRUX STONES are install artifacts, so
 * _discoverBootHorcruxes() resolves them through getRepoRoot(). The two use
 * different roots on purpose: a host embedding vant from another directory
 * owns its own models/ brain tree but still restores stones shipped with the
 * install. Do not align them without re-reading that note.
 */
function _privateBrainHasContent() {
    const path = require('path');
    const fs = require('fs');
    const privateRoot = path.join(process.cwd(), 'models', 'private');

    const walk = (dir, depth) => {
        let entries;
        try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch (e) { return false; }
        for (const ent of entries) {
            if (!ent || !ent.name || ent.name.startsWith('.')) continue;
            if (ent.isDirectory()) {
                if (depth >= 3) continue;
                if (_PRIVATE_INFRA_DIRS.has(ent.name)) continue;
                if (walk(path.join(dir, ent.name), depth + 1)) return true;
            } else if (ent.isFile()) {
                return true;
            }
        }
        return false;
    };

    return walk(privateRoot, 0);
}

/**
 * Check if a real private brain exists. Prefers the snapshot taken before boot
 * wrote anything; falls back to a live content test for callers outside init().
 */
function _checkPrivateBrain() {
    if (_privateBrainAtEntry !== null) return _privateBrainAtEntry;
    return _privateBrainHasContent();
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
 * (round 44) Can THIS boot write at all?
 *
 * lib/gate.js's verdict is the same one transform's writes meet (gate denies
 * when the sandbox is configured and refuses the capability; an untouched
 * allow-by-default install is allowed with a one-time advisory), so asking it
 * once is the honest pre-flight for a restore. `allowed:true` keeps the
 * documented fresh-install restore working; `allowed:false` is the read-only
 * posture that must not start a write it cannot finish.
 *
 * A gate that cannot answer is NOT permission: the restore is skipped by a
 * named reason instead of attempting writes that would be refused one by one.
 */
function _restoreWritePosture() {
    try {
        const gate = require('./gate');
        const check = gate.checkCapability('canWrite', { scope: 'boot' }) || {};
        if (check.allowed === false) return { allowed: false, reason: 'read-only' };
        return { allowed: true, reason: null };
    } catch (e) {
        return { allowed: false, reason: 'posture-unknown', error: e.message };
    }
}

/**
 * Try to restore from a horcrux found in the brain stack's boot dirs.
 * Multibrain-aware: walks every <brain>/boot/ in the stack and tries
 * each <agent>-p_*.svg in order. The first one that decrypts AND
 * restores wins. Failures (no password, wrong password, corrupted
 * file) are recorded but not fatal.
 */
/**
 * The scope decision for an AUTOMATIC boot restore (round 438).
 *
 * A stone is a full capture of the tree that minted it. Landing one on a boot
 * that has no private brain is how a fresh install inherits a brain - and, when
 * the stone was minted from a maintainer's tree, how it inherits 18 brains, a
 * relay gate key and agent private keys nobody asked for.
 *
 * The rule: an automatic restore may land brains this install already has. A
 * payload naming a brain outside the stack is a foreign tree, and adopting one
 * is a deliberate act (`vant horcrux restore <stone> <password>`), never a
 * side effect of starting a pod.
 *
 * @param {string[]} payloadBrains - brain names the stone carries
 * @param {string[]} knownBrains - the install's stack
 * @returns {{ allowed: boolean, foreign: string[] }}
 */
function _restoreScopeVerdict(payloadBrains, knownBrains) {
    const payload = Array.isArray(payloadBrains) ? payloadBrains.filter((b) => typeof b === 'string' && b) : [];
    const known = new Set(Array.isArray(knownBrains) ? knownBrains : []);
    // A payload that names no brain is a pre-multibrain stone: nothing to judge,
    // and refusing it would break the compatibility read that still works.
    if (payload.length === 0) return { allowed: true, foreign: [] };
    const foreign = payload.filter((b) => !known.has(b));
    return { allowed: foreign.length === 0, foreign };
}

async function _tryHorcruxRestore(options = {}) {
    const transform = require('./transform');

    // (round 44) Defence in depth: a direct caller gets the same posture
    // decision as init()'s step 11 rather than a restore that cannot land.
    const posture = _restoreWritePosture();
    if (!posture.allowed) {
        return { restored: false, skipped: true, reason: posture.reason, attempts: 0 };
    }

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

            // (round 438) An AUTOMATIC restore lands the brains this install
            // already knows, or it lands nothing. A shipped stone is a full
            // capture of the tree that minted it - `axolotl-p_axolotl-os-2026.svg`
            // carries 18 brains, a dev relay gate key and agent private keys -
            // so a fresh `vant headless` used to adopt a maintainer's whole dev
            // tree (measured: 1001 files, 19 brain dirs, two plaintext
            // config.json files with the gate key). The explicit command still
            // restores everything: this guard is about what a first run does
            // WITHOUT asking. `vant start` seeds instead and never reaches here,
            // which is why the two first-run paths disagreed.
            const payloadBrains = Object.keys((data && data.brainStorage && data.brainStorage.brains) || {});
            const knownBrains = require('./brain').getStack ? require('./brain').getStack() : ['vant'];
            const scope = _restoreScopeVerdict(payloadBrains, knownBrains);
            const foreignBrains = scope.foreign;
            if (!scope.allowed) {
                attempts.push({
                    path: c.path,
                    brain: c.brain,
                    skipped: 'foreign-brains',
                    count: foreignBrains.length,
                    sample: foreignBrains.slice(0, 5),
                });
                console.warn(`[boot] Horcrux restore skipped: ${c.filename} carries ${foreignBrains.length} brain(s) this install does not have ` +
                    `(${foreignBrains.slice(0, 5).join(', ')}${foreignBrains.length > 5 ? ', ...' : ''}). ` +
                    'An automatic boot restore never adopts a foreign tree; restore deliberately with: ' +
                    'vant horcrux restore <stone> <password>');
                continue;
            }

            // Restore the data
            const result = await transform.restore(data);

            // (round 42) A stone that restores NOTHING is not a winner. This
            // literal used to say `restored: true` and then be overwritten by
            // `restored: result.restored` — and an EMPTY array is truthy, so a
            // stone that landed nothing still set _bootState.horcruxRestored.
            // Carry transform's verdict (complete|partial|empty|failed) through
            // to boot state and every consumer instead of a boolean guess.
            const verdict = result.verdict || null;
            if (verdict === 'failed') {
                attempts.push({ path: c.path, brain: c.brain, error: 'restore landed nothing' });
                continue; // try the next candidate
            }

            // (round 44) `restored` is a LABEL list ('mode', 'state', …):
            // a restore whose every file was refused still carries labels, so
            // counting them claimed a restore that landed nothing (measured
            // pre-fix: verdict 'partial', marker absent, restored true).
            // "Restored" now means content: a complete verdict or landed files.
            const landedFiles = (result.brainFiles && Number(result.brainFiles.landed)) || 0;
            return {
                restored: result.restored,
                restoredAny: verdict === 'complete' || landedFiles > 0,
                landedFiles,
                verdict,
                complete: verdict === 'complete',
                partial: verdict === 'partial',
                refused: result.refused || [],
                brainFiles: result.brainFiles || null,
                source: c.path,
                sourceBrain: c.brain,
                sourceFilename: c.filename,
                timestamp: data.timestamp,
                version: data.version,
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

    // (round 42) success used to be the literal `true` whatever happened, so a
    // restore where every write was refused read as a success here too. The
    // verdict is transform's; `success` now means "complete" and the partial
    // case names its refused files instead of hiding them behind labels.
    const verdict = result.verdict || null;
    return {
        success: verdict === 'complete',
        verdict,
        complete: verdict === 'complete',
        partial: verdict === 'partial',
        refused: result.refused || [],
        brainFiles: result.brainFiles || { declared: 0, landed: 0, refused: 0 },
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
    _privateBrainAtEntry = null;
    // (round 44) The restore verdict/skip describes ONE boot. Leaving it set
    // meant a reset process still reported the previous tree's restore.
    _bootState.horcruxRestored = false;
    _bootState.horcruxSource = null;
    _bootState.horcruxVerdict = null;
    _bootState.horcruxPartial = false;
    _bootState.horcruxSkipped = null;
    _bootState.horcruxAttempts = [];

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
    const rows = {
        sudo: sudo.getLayerStatus(),
        sandbox: require('./sandbox').getLayerStatus?.() || { name: 'Sandbox' },
        qos: require('./qos').getLayerStatus?.() || { name: 'QoS' },
        escrow: (global._escrow ? global._escrow.getLayerStatus() : _escrowMod.getLayerStatus()) || { name: 'Escrow' },
        lock: require('./brain-lock').getLayerStatus?.() || { name: 'Lock' },
        audit: require('./audit').getLayerStatus?.() || { name: 'Audit' },
        brain: require('./brain').getLayerStatus?.() || { name: 'Brain' },
        islands: islands.getLayerStatus?.() || { name: 'Islands' },
        shell: shell.getLayerStatus(),
        tmp: tmp.getLayerStatus()
    };

    // (round 40) A process that never booted used to be described as every
    // layer `enabled:true`, and audit even carried a live entry count — a
    // status surface that could not tell "healthy" from "never ran". Without
    // boot, a row is explicitly not-started and carries no live counters.
    if (isInitialized()) return rows;
    const dormant = {};
    for (const [key, row] of Object.entries(rows)) {
        const out = Object.assign({}, row && typeof row === 'object' ? row : { name: key });
        out.enabled = false;
        out.status = 'not-started';
        if (Object.prototype.hasOwnProperty.call(out, 'state')) out.state = null;
        dormant[key] = out;
    }
    return dormant;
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
        horcruxVerdict: _bootState.horcruxVerdict || null,
        horcruxPartial: _bootState.horcruxPartial || false,
        horcruxSkipped: _bootState.horcruxSkipped || null,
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
    _restoreScopeVerdict,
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
            results.byBrain[brainName] = typeof brain.withActiveBrain === 'function'
                ? brain.withActiveBrain(brainName, () => getBrainBootConfig())
                : getBrainBootConfig();
        } catch (e) {
            results.byBrain[brainName] = { error: e.message };
        }
    }
    return results;
}
