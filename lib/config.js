const errors = require('./error');
/**
 * Vant Config (v0.8.6)
 * Unified config registry + environment
 * WITH EVENT EMISSIONS - config changes emit for reactivity
 *
 * Usage:
 *   const config = require('./config');
 *   config.get('github.repo')      // Static config
 *   config.set('debug', true)      // Runtime flag
 *   config.apiKey()           // Environment retrieval
 *   config.mcpPort()          // MCP config
 */

const fs = require('fs');
const path = require('path');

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

// Lazy-load sandbox for capability check
let _sandbox = null;
function _getSandbox() {
    // (pass 90) cache-resilient (gate.js F-2 doctrine): config.js loads early
    // in the boot require-cycle, so a naive cache can pin the PARTIAL early
    // sandbox export (pre-final module.exports) that lacks defaultSandbox and
    // the rls accessor — permanently skipping every RLS gate here. Verify the
    // member we rely on before caching; retry until sandbox finishes init.
    if (!_sandbox || !_sandbox.defaultSandbox) {
        try {
            const candidate = require('./sandbox');
            if (candidate && candidate.defaultSandbox) _sandbox = candidate;
        } catch (e) {}
    }
    return _sandbox;
}

// Lazy-load logger (audit) for optional logging
let _logger = null;
function _getLogger() {
    if (!_logger) {
        try { _logger = require('./audit'); } catch (e) {
            _logger = { warn: () => {} };
        }
    }
    return _logger;
}

function _checkRead() {
    // (r10b) Routed through the shared gate.js helper. The old inline probe
    // called sandbox.canRead() (the STATIC verdict) and swallowed its own
    // refusal in a catch that only logged — so a configured canRead:false
    // never blocked config loading, which hands out github.token and other
    // secrets via getAll()/getGithub(). gate.js consults sandbox.can(),
    // allows the untouched stub with one advisory, and enforces once
    // configured.
    const verdict = require('./gate').checkCapability('canRead', { scope: 'config' });
    if (!verdict.allowed) {
        // (round 64) Name the gate's cause. This refusal is the first thing many
        // CLIs hit, and it used to answer the same sentence for an explicit
        // denial, an unusable sandbox module, and a gate that could not load -
        // the operator had no way to tell which policy refused.
        const why = verdict.error ? ' (' + verdict.error + ')' : '';
        throw new errors.VantError('Read permission denied by sandbox for config loading' + why, {
            code: errors.CODES.CAPABILITY_NOT_ALLOWED,
            cause: verdict.code || null,
            retryable: false
        });
    }
}

let _config = null;
let _flags = new Map();
let _brainConfigs = new Map();  // Per-brain config cache
let _resolveAuthKeyWarned = null; // (#189-R1) deprecated-alias warn-once state
let _startTime = Date.now();

// ==================== SECRET FILES ON DISK (vant#599) ====================
/**
 * A file that carries secrets (the brain config: mcp.apiKey, github.token) is
 * only a secret while nobody else can read it. `config set` already writes it
 * at 0600, but a file made by hand, restored from a backup, or written by an
 * older build can sit at 0644 and every reader accepted it in silence.
 *
 * This is the READ-side half: a group/other-readable secret file now WARNS,
 * naming the exact fix. It does not rewrite the mode here - a read that
 * chmods the operator's file is a write in disguise (and it would mutate a
 * tracked template). Enforcement of 0600 stays on the write path, where the
 * storage layer pins it.
 *
 * Owner-only is the whole test: 0400 and 0600 pass, 0640/0664/0644 warn.
 */
const _secretFileWarned = new Set();
// Bounded on purpose: one entry per path, and a runaway caller cannot grow the
// set past this many. Past the cap the warning prints again (the safe
// direction: a repeated warning is noise, a missing one is a silence).
const _SECRET_FILE_WARNED_MAX = 32;
// The latch is keyed by path AND mode, so a file whose mode changed is a NEW
// warning, and only a repeat of the same one is noise. The key list also rides
// VANT_SECRET_MODE_WARNED so a dispatched child - which re-reads the same config
// in its own process - does not print it a second time. Every other warning,
// every other file and every changed mode still gets through: the child is
// muted per reported key, never wholesale.
// Read as a literal, not through a computed key: the env inventory derives its
// census from `process.env.VANT_*` text, and a dynamic read made this var look
// declared-but-never-read (the round-308 law).
function _envWarnedKeys() {
    const raw = process.env.VANT_SECRET_MODE_WARNED || '';
    return raw ? raw.split('\n').filter(Boolean) : [];
}
function _alreadyWarned(key) {
    return _secretFileWarned.has(key) || _envWarnedKeys().indexOf(key) !== -1;
}
function _markWarned(key) {
    _secretFileWarned.add(key);
    if (key.indexOf('\n') !== -1) return;      // cannot ride the newline list
    const keys = _envWarnedKeys();
    if (keys.indexOf(key) !== -1) return;
    keys.push(key);
    while (keys.length > _SECRET_FILE_WARNED_MAX) keys.shift();
    process.env.VANT_SECRET_MODE_WARNED = keys.join('\n');
}
function warnLooseSecretFile(filePath, opts = {}) {
    const out = { checked: false, mode: null, loose: false };
    if (typeof filePath !== 'string' || !filePath) return out;
    try {
        const st = fs.statSync(filePath);
        if (!st.isFile()) return out;
        out.checked = true;
        out.mode = st.mode & 0o777;
    } catch (e) {
        return out;                                  // missing file: nothing to grade
    }
    if ((out.mode & 0o077) === 0) return out;        // owner-only already
    out.loose = true;
    const key = path.resolve(filePath) + '|' + out.mode.toString(8);
    if (_alreadyWarned(key)) {
        out.suppressed = 'already-warned';
        return out;
    }
    if (_secretFileWarned.size >= _SECRET_FILE_WARNED_MAX) return out;
    _markWarned(key);
    try {
        const name = opts.label || path.basename(filePath);
        // The command must be runnable from anywhere: an absolute path, not the
        // relative one the brain resolver hands back.
        _getLogger().warn('[config] ' + name + ' carries secrets but is mode 0' + out.mode.toString(8)
            + ' (group/other can read it) - fix: chmod 600 ' + path.resolve(filePath)
            + ' (vant writes its own secret files 0600; this one was made by hand or by an older build)');
    } catch (e) { /* logging must never block a config read */ }
    return out;
}

// ==================== OPTIONAL OS KEYCHAIN (vant#599) ====================
/**
 * An OS keychain is a BETTER place for the transport key than a file or an
 * exported env var: the secret is unlocked per user and never lands in
 * scrollback, a CI log, or `/proc/<pid>/environ`. This is an OPTIONAL backend,
 * off by default, and it adds no dependency: it asks the platform's own tool.
 *
 *   macOS  security find-generic-password -s <service> -a <account> -w
 *   Linux  secret-tool lookup service <service> account <account>
 *
 * Store the value with the same tool (`security add-generic-password -w` /
 * `secret-tool store`), then export `VANT_KEYCHAIN=1`. A missing tool, a
 * locked keychain, or no entry answers null: the resolver falls through to
 * its other sources, exactly as if the feature were off.
 */
function keychainEnabled() {
    const v = process.env.VANT_KEYCHAIN;
    if (v === undefined || v === '') return false;
    const s = String(v).trim().toLowerCase();
    return s === '1' || s === 'true';
}

function keychainSecret(service = 'vant', account = 'auth') {
    const ok = (x) => typeof x === 'string' && /^[A-Za-z0-9._:-]{1,64}$/.test(x);
    if (!ok(service) || !ok(account)) return null;
    const mac = process.platform === 'darwin';
    const bin = mac ? 'security' : 'secret-tool';
    const args = mac
        ? ['find-generic-password', '-s', service, '-a', account, '-w']
        : ['lookup', 'service', service, 'account', account];
    try {
        const out = require('child_process').execFileSync(bin, args, {
            encoding: 'utf8', timeout: 1500, stdio: ['ignore', 'pipe', 'ignore']
        });
        const value = String(out || '').trim();
        return value || null;
    } catch (e) {
        return null;                                  // absent tool/entry/locked: not an error
    }
}

// A door resolves its key on every request; a keychain spawn per request is
// too much. 30s is short enough that a rotation is picked up in one window.
let _keychainCache = { at: 0, key: null };
function _keychainAuthKey() {
    const now = Date.now();
    if (now - _keychainCache.at < 30000) return _keychainCache.key;
    const key = keychainSecret('vant', 'auth');
    _keychainCache = { at: now, key };
    return key;
}

// ==================== BRAIN CONFIG ====================
/**
 * Load brain-specific config from brain directory
 * @param {string} brain - Brain name
 * @returns {Object} Brain config object
 */
function loadBrainConfig(brain) {
    if (_brainConfigs.has(brain)) {
        return _brainConfigs.get(brain);
    }

    const brainInfo = _resolveBrainPath(brain);
    if (!brainInfo) {
        return {};
    }

    const configPath = path.join(brainInfo.path, 'config.json');
    // (vant#599) A secret-bearing config that group/other can read is named,
    // not silently accepted. Warn only: a read never rewrites the file.
    warnLooseSecretFile(configPath, { label: 'config.json (' + brain + ')' });
    let brainConfig = {};

    // (F-2) brain config read through the models FileStorage (containment +
    // read contract: null on missing) instead of raw fs
    try {
        const Storage = require('./storage');
        const modelsRoot = path.resolve(process.cwd(), 'models');
        // `wal: false` breaks the construction cycle: this reader is what the
        // `wal.enabled` knob itself consults, so the store it builds must not
        // ask the knob again (it is a read-only config probe; it has nothing
        // to journal).
        const store = new Storage.FileStorage({ basePath: modelsRoot, wal: false });
        const rel = path.relative(modelsRoot, path.resolve(configPath));
        const content = store.read(rel);
        if (content !== null) {
            brainConfig = JSON.parse(content);
        }
    } catch (e) {
        // A storage-layer refusal (for example STORAGE_BRAIN_PLAINTEXT_
        // MIGRATION_REQUIRED under encryption-on) must reach the caller: an
        // empty {} here would hide the refusal and let callers act on a
        // config they never read. Only an invalid config file falls back to
        // the legacy empty object.
        if (!(e instanceof SyntaxError)) throw e;
    }

    _brainConfigs.set(brain, brainConfig);
    return brainConfig;
}

/**
 * Save brain-specific config to brain directory
 * @param {string} brain - Brain name
 * @param {Object} config - Config object to save
 */
function saveBrainConfig(brain, config, options = {}) {
    // SECURITY: RLS check for config write.
    // (pass 90) This gate was vapor: it passed an empty {} context into an
    // async checkWrite whose promise was dropped on the floor, so the catch
    // below could never fire and the E_RLS branch was dead code — every
    // config write sailed through. Now an explicit userCtx enforces INLINE
    // via rls.assertSync; anonymous internal writes stay allowed
    // (explicit-ctx convention, see lib/audit.js this pass).
    const sandbox = _getSandbox();
    if (options.userCtx && sandbox && sandbox.rls) {
        try {
            sandbox.rls.assertSync(options.userCtx, 'config', 'write');
        } catch (e) {
            return { error: 'RLS denied: ' + e.message, code: 'E_RLS' };
        }
    }

    let brainInfo = _resolveBrainPath(brain);
    // (config-write-target) A WRITE is a runtime write: the private brain is
    // the write target and models/public/<brain> is the shipped OS template.
    // `resolveBrainPath` falls back to the public root whenever no private
    // brain exists yet (a fresh clone), so `vant config set` persisted the
    // operator's value into a TRACKED template file — dirtying the checkout,
    // and one install/update away from being overwritten. A public resolution
    // now bootstraps the private brain exactly like the unresolvable case
    // below. READS are untouched: loadBrainConfig / brain.read keep their
    // public fallback.
    if (!brainInfo || brainInfo.type === 'public') {
        // (live-fire fix) A brand-new or wiped brain dir is a NORMAL state
        // for `vant config set` on a fresh install or an env-scoped agent's
        // first set — resolveBrainPath only finds EXISTING dirs, so the save
        // refused while the CLI reported success that never landed. Bootstrap
        // the PRIVATE brain dir for valid safe-charset names (the same law
        // teams._getStorePath applies before a name becomes a path segment);
        // hostile names still fail closed exactly as before.
        if (typeof brain !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(brain)) {
            return false;
        }
        const freshPath = path.resolve(process.cwd(), 'models', 'private', brain);
        try {
            fs.mkdirSync(freshPath, { recursive: true });
        } catch (e) {
            return false;
        }
        brainInfo = { path: freshPath, type: 'private' };
    }

    const configPath = path.join(brainInfo.path, 'config.json');

    try {
        // (F-2) brain config write through the models FileStorage (atomic +
        // containment) instead of raw fs
        // (pass 111, S5/F12) MERGE-UNDER-LOCK: `config set` in one process
        // used to clobber keys a peer process had set (whole-snapshot
        // last-writer-wins on an authoritative file). Re-read the disk
        // config under the per-brain mutex and preserve disk-only TOP-LEVEL
        // keys; the writer wins keys it explicitly carries.
        const Storage = require('./storage');
        const lock = require('./lock');
        const modelsRoot = path.resolve(process.cwd(), 'models');
        const store = new Storage.FileStorage({ basePath: modelsRoot });
        const rel = path.relative(modelsRoot, path.resolve(configPath));
        // SYNC CALLER CONTRACT (pass 111): saveBrainConfig stays synchronous
        // (bin/org.js and operator-caps.test.js consume the boolean inline).
        // withLock runs this sync body synchronously when the lock is
        // available; `wrote` tells us it ran, `failure` rethrows body errors
        // synchronously into the catch below. The withLock promise itself is
        // never inspected (it is always a Promise — pass-110 lesson).
        let wrote = false;
        let failure = null;
        lock.withLock(lock.pathFor('config', brain, { brain }), () => {
            wrote = true;
            try {
                let disk = {};
                try {
                    const raw = store.read(rel);
                    if (raw) disk = JSON.parse(raw) || {};
                } catch (e) {
                    // Invalid JSON keeps the legacy writer-wins merge, but a
                    // storage refusal (encryption-on plaintext, path/symlink or
                    // decrypt failure) must not be overwritten with a partial
                    // config: propagate it so the outer catch returns false
                    // and the existing file stays intact.
                    if (!(e instanceof SyntaxError)) throw e;
                }
                const merged = { ...disk, ...config };
                // config.json can hold raw secrets (mcp.apiKey, github.token).
                // Pin 0600 so the persisted credential is not world-readable
                // on a shared host.
                store.write(rel, JSON.stringify(merged, null, 2), { mode: 0o600 });
            } catch (e) { failure = e; }
        }, { staleMs: 10000, waitMs: 8000 });
        if (failure) throw failure;
        if (!wrote) {
            console.error('[config] Brain lock unavailable — refusing unlocked write (fail-closed). Another process holds the config lock; wait for it to finish, or run `vant lock status`, then retry.');
            return false;
        }
        _brainConfigs.set(brain, config);
        _emit('config:brain:saved', { brain, config });
        return true;
    } catch (e) {
        return false;
    }
}

/**
 * Resolve brain path (lazy-load to avoid circular deps)
 */
function _resolveBrainPath(brainName) {
    const brain = require('./brain');
    return brain.resolveBrainPath(brainName);
}

/**
 * Push the declared depth limits into the recursion guard.
 *
 * The guard cannot require this module (guard.check runs inside the config-load
 * cycle: audit -> event -> guard.check -> config.load -> _checkRead -> event),
 * so config pushes instead. Before this push every `recursion.*` row — and the
 * `event`/`agents` depth rows — was a table entry nothing consulted:
 * getMaxDepth() answered its hardcoded 10 whatever the operator declared.
 */
function _pushRecursionLimits(cfg) {
    if (!cfg) return;
    const limits = { ...(cfg.recursion || {}) };
    // A subsystem row wins only when the operator SET it; its own default must
    // not shadow a recursion.emit the operator chose.
    if (process.env.VANT_EVENT_MAX_EMIT_DEPTH !== undefined && cfg.event) limits.emit = cfg.event.maxEmitDepth;
    if (process.env.VANT_AGENTS_MAX_DELEGATE_DEPTH !== undefined && cfg.agents) limits.delegate = cfg.agents.maxDelegateDepth;
    try {
        const guard = require('./recursion');
        if (guard && guard.setLimits) guard.setLimits(limits);
    } catch (e) { /* the guard's own defaults stand */ }
}

function load() {
    _checkRead();
    if (_config) return _config;
    _config = {
        github: { token: process.env.GITHUB_TOKEN || null, repo: null },
        // (pass 186) Typo fix: this key was `steveframe` (visible only as a
        // dead object key; getStegoframe() reads `_config.stegoframe`, so the
        // getter ALWAYS returned {url:null, version:null}). Renamed to
        // stegoframe so the getter finds it. GET/SET shape unchanged.
        stegoframe: { url: 'https://app.all-hands.dev', version: require('./version') },
        linear: { apiKey: process.env.LINEAR_API_KEY || null, teamId: null },
        anthropic: { apiKey: process.env.ANTHROPIC_API_KEY || null },
        openai: { apiKey: process.env.OPENAI_API_KEY || null },
        elevenlabs: { apiKey: process.env.ELEVENLABS_API_KEY || null },
        notion: { apiKey: process.env.NOTION_API_KEY || null },
        slack: { token: process.env.SLACK_TOKEN || null, webhook: null },
        datadog: { apiKey: process.env.DATADOG_API_KEY || null, appKey: process.env.DATADOG_APP_KEY || null },
        database: { url: process.env.DATABASE_URL || 'sqlite::memory:' },
        storage: { type: 'file', path: process.env.VANT_STORAGE_PATH || 'models/private' },
        log: { level: process.env.VANT_LOG_LEVEL || 'info' },
        // (pass 186) The duplicate `msg:` literal later in this object used to
        // shadow this block — msg.encrypted/autoEncrypt were silently dead
        // config (last object key wins). One msg object now holds BOTH the
        // message-encryption defaults and the publish-depth cap.
        msg: {
            encrypted: process.env.VANT_MSG_ENCRYPTED !== 'false', // Default: true (enabled)
            autoEncrypt: process.env.VANT_MSG_AUTO_ENCRYPT !== 'false',
            maxPublishDepth: parseInt(process.env.VANT_MSG_MAX_PUBLISH_DEPTH || '10')
        },
        sync: { branch: null },
        prune: {
            staleDays: parseInt(process.env.VANT_PRUNE_STALE_DAYS || '90'),
            autoClean: process.env.VANT_PRUNE_AUTO_CLEAN === 'true'
        },
        clean: {
            logs: process.env.VANT_CLEAN_LOGS !== 'false',
            tmp: process.env.VANT_CLEAN_TMP !== 'false',
            cache: process.env.VANT_CLEAN_CACHE !== 'false',
            maxLogSize: parseInt(process.env.VANT_CLEAN_MAX_LOG_MB || '10'),
            maxLogAge: parseInt(process.env.VANT_CLEAN_MAX_LOG_AGE_DAYS || '7')
        },
        mcp: { port: parseInt(process.env.VANT_MCP_PORT || '3457'), bind: process.env.VANT_MCP_BIND || '127.0.0.1', requireKey: process.env.VANT_MCP_REQUIRE_KEY || 'false', apiKey: process.env.VANT_MCP_API_KEY || null },
        // cloudflare config removed (0.8.6): R2 goes through the
        // S3 connector directly (provider 'r2' / VANT_REMOTE_* env) — no
        // CF-specific config or connector exists anymore.
        server: { port: parseInt(process.env.VANT_SERVER_PORT || '3456'), bind: process.env.VANT_SERVER_BIND || '127.0.0.1', cert: process.env.VANT_SERVER_CERT || null, key: process.env.VANT_SERVER_KEY || null, insecure: process.env.VANT_SERVER_INSECURE === '1', authRequired: process.env.VANT_SERVER_AUTH_REQUIRED === '1' },
        brain: {
            // Brain password timeout (like sudo) - 15 min default
            passwordTimeout: parseInt(process.env.VANT_BRAIN_PASSWORD_TIMEOUT || (15 * 60 * 1000))
        },
        escrow: {
            // Budget settings
            defaultBudget: parseInt(process.env.VANT_ESCROW_DEFAULT_BUDGET || '1000'),
            persistBudgets: process.env.VANT_ESCROW_PERSIST !== 'false',
            // (vant#635) the install-wide daily spend cap, in credits. 0 = off;
            // an operator sets it with `vant escrow daily <n>` (audited) too.
            dailyCap: parseInt(process.env.VANT_ESCROW_DAILY_CAP || '0'),
            // (vant#635 gap B) the daily window's reset boundary, as a UTC
            // offset `±HH:MM` (default +00:00 = UTC midnight). An unusable
            // value REFUSES the window; it never falls back silently.
            dayReset: process.env.VANT_ESCROW_DAY_RESET || '+00:00',
            // Runaway protection (prevents infinite loops)
            runaway: {
                maxPerMinute: parseInt(process.env.VANT_ESCROW_RUNAWAY_MAX_PER_MINUTE || '30'),
                maxPerHour: parseInt(process.env.VANT_ESCROW_RUNAWAY_MAX_PER_HOUR || '1000'),
                alertThreshold: parseInt(process.env.VANT_ESCROW_RUNAWAY_ALERT_THRESHOLD || '20')
            }
        },
        agents: {
            // Agent limits
            maxAgents: parseInt(process.env.VANT_AGENTS_MAX || '10'),
            spawnRateLimit: parseInt(process.env.VANT_AGENTS_SPAWN_RATE || '10'),
            maxDelegateDepth: parseInt(process.env.VANT_AGENTS_MAX_DELEGATE_DEPTH || '10')
        },
        event: {
            // Event recursion protection
            maxEmitDepth: parseInt(process.env.VANT_EVENT_MAX_EMIT_DEPTH || '10')
        },
        recursion: {
            // Unified recursion protection (used by all modules)
            maxDepth: parseInt(process.env.VANT_RECURSION_MAX_DEPTH || '10'),
            // Per-operation overrides
            emit: parseInt(process.env.VANT_RECURSION_EMIT || '10'),
            publish: parseInt(process.env.VANT_RECURSION_PUBLISH || '10'),
            delegate: parseInt(process.env.VANT_RECURSION_DELEGATE || '10'),
            search: parseInt(process.env.VANT_RECURSION_SEARCH || '10'),
            sync: parseInt(process.env.VANT_RECURSION_SYNC || '10'),
            island: parseInt(process.env.VANT_RECURSION_ISLAND || '10'),
            compute: parseInt(process.env.VANT_RECURSION_COMPUTE || '10'),
            brain: parseInt(process.env.VANT_RECURSION_BRAIN || '10'),
            mcp: parseInt(process.env.VANT_RECURSION_MCP || '10')
        },
        market: {
            // (U6.5 productize) Skills gate — OFF by default; the env alias
            // (VANT_MARKET_SKILLS_ENABLED, ENV_REGISTRY) or an explicit
            // config set widens it. lib/market.js is the reader of record.
            skillsEnabled: process.env.VANT_MARKET_SKILLS_ENABLED === 'true' || process.env.VANT_MARKET_SKILLS_ENABLED === '1',
            // (U6.6) Sweep TTL for stale skill trades in ms — parse + clamp
            // [60s, 30d] so a hostile env cannot make the sweep insta-timeout
            // (a stealth refute) or effectively-disable it. Default 72h.
            skillsTradeTtlMs: (function () {
                const raw = process.env.VANT_MARKET_SKILLS_TRADE_TTL_MS;
                const n = raw === undefined ? NaN : parseInt(raw, 10);
                if (!Number.isFinite(n)) return 72 * 60 * 60 * 1000;
                return Math.min(Math.max(n, 60 * 1000), 30 * 24 * 60 * 60 * 1000);
            })()
        }
    };
    const configPath = process.env.VANT_CONFIG || path.join(process.cwd(), 'vant.config.js');
    if (fs.existsSync(configPath)) {
        try {
            // SECURITY: configs are DATA, not code. The context root is a
            // null-prototype object and codeGeneration is disabled; the
            // module shim lives INSIDE the context so no host object — and
            // thus no host Function constructor — is reachable. The old
            // `{ module: { exports: {} } }` sandbox was escapable via
            // `module.constructor.constructor('return process')()`
            // (pinned in tests/audit-round4.test.js).
            const vm = require('vm');
            const context = vm.createContext(Object.create(null), {
                codeGeneration: { strings: false, wasm: false }
            });
            const source = fs.readFileSync(configPath, 'utf8');
            const wrapped = '(function(){ var module = { exports: {} };\n' + source + '\n;return module.exports; })()';
            const exported = vm.runInContext(wrapped, context, {
                filename: configPath,
                timeout: 1000
            });
            _config = { ..._config, ...(exported || {}) };
        } catch (e) { /* ignore */ }
    }
    _pushRecursionLimits(_config);
    return _config;
}

/**
 * Get config value
 * @param {string} key - Config key (dot notation)
 * @param {Object} options - Options including brain name
 * @param {string} options.brain - Brain name for brain-specific config
 * @param {*} defaultValue - Default if not found
 * @returns {*} Config value
 */
// Boolean config keys that do not have a VANT_* env registry row still use
// the registry's bool contract when written through `vant config set`.
const _EXTRA_BOOL_KEYS = new Set(['storage.autoSync']);

function _isBooleanConfigKey(key) {
    if (_EXTRA_BOOL_KEYS.has(key)) return true;
    try {
        const row = ENV_REGISTRY.find((r) => r.key === key);
        return !!(row && row.type === 'bool');
    } catch (e) {
        return false;
    }
}

function _parseBooleanValue(value) {
    if (typeof value === 'boolean') return value;
    if (typeof value === 'string') {
        const v = value.trim().toLowerCase();
        if (v === 'true' || v === '1') return true;
        if (v === 'false' || v === '0') return false;
    }
    return null;
}

// The registry's declared type is the write contract: `config set
// prune.staleDays 1` used to persist the STRING "1", so a reader comparing
// numbers silently coerced. Coerce once, at both ends of the store.
function _coerceByRegistry(key, value) {
    if (value === null || value === undefined || value === '') return value;
    let row = null;
    try { row = ENV_REGISTRY.find((r) => r.key === key); } catch (e) { return value; }
    if (row && row.type === 'number') {
        const n = Number(value);
        return Number.isFinite(n) ? n : value;
    }
    if (_isBooleanConfigKey(key)) {
        const parsed = _parseBooleanValue(value);
        return parsed === null ? value : parsed;
    }
    return value;
}

// Does the operator actually export this key's env var? Env beats the
// persisted brain config (the mcpApiKey convention); an unset env var does not
// get a vote. Built once: get() is hot and envRegistry() copies every row.
let _keyToEnv = null;
function _envSetForKey(key) {
    if (!_keyToEnv) {
        _keyToEnv = new Map();
        for (const r of ENV_REGISTRY) if (!_keyToEnv.has(r.key)) _keyToEnv.set(r.key, r.env);
    }
    const env = _keyToEnv.get(key);
    if (!env) return false;
    const v = process.env[env];
    return v !== undefined && v !== '';
}

/** Own-property dotted read. Inherited keys are not config values:
 *  `get('constructor')` returned Object and `get('github.toString')` returned a
 *  function; both are absent, the same as a key setConfig refuses to write. */
function _ownDotted(obj, key) {
    let value = obj;
    for (const part of String(key).split('.')) {
        if (value === null || typeof value !== 'object'
            || !Object.prototype.hasOwnProperty.call(value, part)) return undefined;
        value = value[part];
        if (value === undefined || value === null) return undefined;
    }
    return value;
}

/** The registry row that owns a dotted key (first row wins: `api.key` has two
 *  env aliases and the canonical one is listed first). */
function _registryRow(key) {
    try { return ENV_REGISTRY.find((r) => r.key === key) || null; } catch (e) { return null; }
}

/** A value coerced by the registry row's declared type - the write contract. */
function _coerceRow(row, raw) {
    if (raw === undefined || raw === null || raw === '') return undefined;
    if (row && row.type === 'number') {
        const n = Number(raw);
        return Number.isFinite(n) ? n : undefined;
    }
    if (row && row.type === 'bool') {
        const parsed = _parseBooleanValue(raw);
        return parsed === null ? undefined : parsed;
    }
    return String(raw);
}

/**
 * The env channel for a declared key: `VANT_GITHUB_REPO` answers
 * `github.repo`. This is what `docs/reference/config.md` has always claimed
 * ("vant config also recognizes VANT_GITHUB_REPO") and what `get()` could not
 * do, because `load()` only populates the keys it happens to build - `github`
 * carries a hardcoded `repo: null`, so the documented channel read as "no such
 * key". Coerced by the row's declared type, never a raw string for a number.
 */
function _registryEnvValue(key) {
    const row = _registryRow(key);
    if (!row || !row.env) return undefined;
    return _coerceRow(row, process.env[row.env]);
}

// The operator's flat config.ini, read once. Memoized like _config: a CLI
// process reads it at most once, and a long-lived pod sees the file it booted
// with (editing config.ini mid-process is the same contract vant.config.js has).
let _iniCache = null;
let _iniCachePath = null;
function _iniConfig() {
    const { readIniConfig, iniPath } = require('./ini');
    const file = iniPath();
    if (_iniCache && _iniCachePath === file) return _iniCache;
    // No _checkRead() here: every path to this reader runs load() first, and
    // load() is where the capability gate lives. A second probe would re-enter
    // the gate (which may itself ask config a question) for no gain.
    _iniCache = readIniConfig(file);
    _iniCachePath = file;
    return _iniCache;
}

/**
 * The dotted key as the operator writes it in config.ini: `github.repo` ->
 * `GITHUB_REPO`. The registry env name is the same value with a VANT_ prefix
 * (`VANT_GITHUB_REPO`), so both spellings are accepted, plus the literal dotted
 * key for a file that copies the registry.
 */
function _iniCandidates(key) {
    const row = _registryRow(key);
    const upper = String(key).toUpperCase().replace(/[^A-Z0-9]+/g, '_');
    const names = [];
    if (row && row.env) {
        names.push(row.env);
        if (row.env.startsWith('VANT_')) names.push(row.env.slice(5));
    }
    names.push(upper, key);
    return names;
}

function _iniValue(key) {
    const ini = _iniConfig();
    for (const name of _iniCandidates(key)) {
        if (Object.prototype.hasOwnProperty.call(ini, name)) {
            return _coerceRow(_registryRow(key), ini[name]);
        }
    }
    return undefined;
}

/**
 * A SECTION read (`github`, `webhook`, `qos`) is the union of what the object
 * carries and what every declared leaf under it resolves to. Reading the
 * section used to disagree with reading its leaves: `config get github`
 * answered `{token, repo: null}` while `config get github.repo` answered the
 * configured repo, because load() builds only the leaves it happens to know.
 * The overlay asks each declared leaf through get(), so the two reads cannot
 * disagree. A key with no declared leaves under it is not a section.
 */
function _sectionView(key, base) {
    const prefix = String(key) + '.';
    let leaves = null;
    try { leaves = ENV_REGISTRY.filter((r) => r.key.startsWith(prefix)); } catch (e) { return undefined; }
    if (!leaves || !leaves.length) return undefined;
    const out = Object.assign({}, base && typeof base === 'object' && !Array.isArray(base) ? base : {});
    for (const row of leaves) {
        const leaf = row.key.slice(prefix.length);
        if (!leaf || leaf.includes('.')) continue;      // one level: the section's own fields
        const value = get(row.key);
        if (value !== null && value !== undefined) out[leaf] = value;
        else if (!(leaf in out)) out[leaf] = null;
    }
    return out;
}

function get(key, defaultValue = null, options = {}) {
    if (!key || typeof key !== 'string') return defaultValue;

    // Check runtime flags first (highest priority)
    if (_flags.has(key)) return _flags.get(key).value;

    // Check brain-specific config if brain option provided
    if (options.brain) {
        const v = _ownDotted(loadBrainConfig(options.brain), key);
        if (v !== undefined && v !== null) {
            return v;
        }
        // Fall through to global config
    }

    // The persisted brain config is the operator's explicit intent. `vant
    // config set` writes here, and it used to be invisible to every reader
    // (only get(k, {brain}) looked) - a set nothing could ever see. An env var
    // the operator has actually exported still wins.
    if (!options.brain && !_envSetForKey(key)) {
        // The persisted store is a READ of operator config: it must pass the
        // same capability gate load() passes. Without this the first key that
        // resolved from the store returned before load() ran, so the read gate
        // (and its untouched-sandbox advisory) was skipped entirely.
        _checkRead();
        const persisted = _brainConfigValue(key);
        if (persisted !== undefined && persisted !== null) return _coerceByRegistry(key, persisted);
    }

    // Global config
    const cfg = load();
    const v = _ownDotted(cfg, key);
    if (v !== undefined && v !== null && typeof v === 'object' && !Array.isArray(v)) {
        const section = _sectionView(key, v);
        if (section !== undefined) return section;
        return v;
    }
    if (v !== undefined && v !== null) return v;

    // A section that load() does not build (webhook, qos, ...) is still a
    // section when the registry declares leaves under it.
    if (_registryRow(key) === null) {
        const section = _sectionView(key);
        if (section !== undefined) return section;
    }

    // (pass 196 live-fire fix) Domain getters next: the pass-194 RAG keys (and
    // pass-195 transport timeouts) resolve through dedicated getters (env
    // aliases + clamps), but the generic get() walk above only knows the global
    // config object — so `vant config get rag.rehydrateMaxSize` printed null
    // while the actual runtime value was 51200. The getter is authoritative
    // (it owns the clamp), so it answers BEFORE the raw channels below.
    const viaGetter = _domainGetterValue(key);
    if (viaGetter !== undefined && viaGetter !== null) return viaGetter;

    // The env channel a declared key owns, then the operator's config.ini. A
    // key with neither answers the default, which is what `has()` reads as
    // absent. Both are the SAME value the runtime resolves: a declared key
    // whose env var is set is configured, whether or not `load()` happens to
    // build that leaf.
    const viaEnv = _registryEnvValue(key);
    if (viaEnv !== undefined) return viaEnv;
    const viaIni = _iniValue(key);
    if (viaIni !== undefined) return viaIni;

    return defaultValue;
}

// Dotted key → live getter table (no defaults invented: the getters own them).
/**
 * A numeric knob: flag -> env -> persisted brain config -> fallback, in that
 * order. Zero is a VALUE (a threshold of 0 fires every tick; a decay of 0
 * freezes the flywheel), so presence is checked rather than truthiness.
 */
function _numKnob(envVar, dottedKey, fallback) {
    const coerce = (v) => {
        if (v === null || v === undefined || v === '') return null;
        const n = Number(v);
        return Number.isFinite(n) ? n : null;
    };
    const flagValue = coerce(getFlag(dottedKey));
    if (flagValue !== null) return flagValue;
    const envValue = coerce(process.env[envVar]);
    if (envValue !== null) return envValue;
    const persisted = coerce(_brainConfigValue(dottedKey));
    if (persisted !== null) return persisted;
    return fallback;
}

function natureThreshold() { return _numKnob('VANT_NATURE_THRESHOLD', 'nature.threshold', 100); }
function natureDecay() { return _numKnob('VANT_NATURE_DECAY', 'nature.decay', 0.5); }
function natureTickIntervalMs() { return _numKnob('VANT_NATURE_TICK_MS', 'nature.tickIntervalMs', 60000); }

/**
 * Cosmic entropy switch (`entropy.cosmic`). Default OFF: the entropy
 * connector is an outbound fetch and nobody should get network I/O from a
 * spark timer they never asked for. Resolves flag -> env -> persisted config,
 * returning 'true'/'false' like mcpRequireKey so a CLI read matches what the
 * runtime enforces.
 */
function cosmicEntropy() {
    const flagValue = getFlag('entropy.cosmic');
    if (flagValue !== null && flagValue !== undefined) return flagValue ? 'true' : 'false';
    const env = process.env.VANT_ENTROPY_COSMIC;
    if (env !== undefined && env !== '') {
        const v = String(env).trim().toLowerCase();
        return (v === '1' || v === 'true') ? 'true' : 'false';
    }
    const persisted = _brainConfigValue('entropy.cosmic');
    if (persisted !== undefined) return persisted ? 'true' : 'false';
    return 'false';
}

const _DOMAIN_GETTERS = {
    'rag.rehydrateMaxSize': () => ragRehydrateMaxSize(),
    'rag.compressionThreshold': () => ragCompressionThreshold(),
    'rag.limitMax': () => ragLimitMax(),
    'vector.mode': () => vectorMode(),
    'vector.path': () => vectorPath(),
    'vector.url': () => vectorUrl(),
    'sync.opTimeoutMs': () => syncOpTimeoutMs(),
    'sync.gitTimeoutMs': () => gitTimeoutMs(),
    'sync.httpTimeoutMs': () => httpTimeoutMs(),
    'entropy.cosmic': () => cosmicEntropy(),
    'nature.threshold': () => natureThreshold(),
    'nature.decay': () => natureDecay(),
    'nature.tickIntervalMs': () => natureTickIntervalMs(),
    'wal.enabled': () => walEnabled(),
};
function _domainGetterValue(key) {
    if (!Object.prototype.hasOwnProperty.call(_DOMAIN_GETTERS, key)) return undefined;
    const fn = _DOMAIN_GETTERS[key];
    if (!fn) return undefined;
    try { return fn(); } catch (e) { return undefined; }
}
function getAll() { return load(); }
// (leftovers) PRESENCE, NOT VALUE. get() answers `null` both for "this key is
// not configured" and for "this key resolves to null", so `vant config get
// <typo>` printed `key=null` with exit 0 and a typo read as a configured
// value. has() asks the SAME resolver (flags -> brain config -> persisted
// store -> global config -> domain getters, in that order) with a sentinel
// default, so it tells the two apart without changing get()'s contract for
// any existing caller. A key whose stored value is an empty string is
// present; a key whose stored value is literally null reads as absent,
// because get() cannot represent that difference either.
const _ABSENT = Symbol('config-absent');
function has(key, options = {}) {
    return get(key, _ABSENT, options) !== _ABSENT;
}

// (pass 186) _config was read directly — null when load() hadn't run yet
// (bin/auth.js' `config.getGithub()` on a fresh process reported a session
// even when the token env var was set). Both route through load() now.
function getGithub() { const c = load(); return { token: c?.github?.token, repo: c?.github?.repo }; }
function getStegoframe() { const c = load(); return { url: c?.stegoframe?.url, version: c?.stegoframe?.version }; }

function setFlag(name, value) {
    const oldValue = _flags.get(name)?.value;
    _flags.set(name, { value, timestamp: Date.now() });

    // EVENT: config:changed
    if (oldValue !== value) {
        _emit('config:changed', { key: name, oldValue, newValue: value });
    }
}
function getFlag(name, defaultValue = null) { return _flags.get(name)?.value ?? defaultValue; }

// (pass 95) PERSISTENT config set. The old story: bin/config.js called
// config.set() which is setFlag() — an in-memory Map that dies with the
// process — while printing "✓ Set k v". Every `vant config set` CLI run is
// its own process, so the value evaporated instantly (live-fire verified:
// set → fresh get = null). MCP vant_config_set was worse: a pure stub
// returning {status:'set'} without touching anything. setConfig keeps the
// flag round-trip (in-process callers unaffected) AND persists into the
// CURRENT brain's config file — the same file loadBrainConfig reads and
// get(options.brain) consults — so cross-process round-trips work.
function _currentBrainName() {
    try { const ss = require('./state-store'); if (ss.currentBrain) return ss.currentBrain(); } catch (e) {}
    try { const b = require('./brain'); if (b.getCurrentBrain) return b.getCurrentBrain() || 'vant'; } catch (e) {}
    return 'vant';
}
// (pass 95) Read a dotted key from the CURRENT brain's persisted config, or
// undefined when the key is absent. This is the bridge that makes the
// documented `vant config set mcp.requireKey true` / `mcp.apiKey …` flows
// actually reach the MCP auth gate: those commands run in their own process,
// and the DEDICATED accessors (mcpRequireKey/mcpApiKey) never consulted
// loadBrainConfig — so the persisted value had no reader. Generic `get()`
// still works as before; this is only for the accessors.
//
// A storage refusal is NOT absence. Under encryption-on, loadBrainConfig
// throws STORAGE_BRAIN_PLAINTEXT_MIGRATION_REQUIRED for a plaintext config;
// swallowing that here made the auth accessors read an unreadable keyed
// install as OPEN. Let the typed refusal reach each caller.
function _brainConfigValue(dottedKey) {
    return _ownDotted(loadBrainConfig(_currentBrainName()), dottedKey);
}
function setConfig(key, value, options = {}) {
    if (!key || typeof key !== 'string') {
        return { error: 'config key required', code: 'E_KEY_REQUIRED' };
    }
    // (pass 100) Reject prototype-polluting key segments. The dotted walk below
    // (`node = node[part]`) makes `__proto__` resolve to Object.prototype, so
    // set('__proto__.x', v) polluted EVERY object in the process — live-fire
    // repro through the MCP vant_config_set tool, which runs in a long-lived
    // server (the CLI path shares setConfig too). constructor/prototype are the
    // sibling gadget keys. Refuse all three before touching any state.
    const parts = String(key).split('.');
    for (const p of parts) {
        if (p === '__proto__' || p === 'constructor' || p === 'prototype') {
            return { error: 'Invalid config key segment: ' + p, code: 'E_KEY_SEGMENT' };
        }
    }
    // (pass 295, deep pass) EMPTY segments are the same gadget-class hole:
    // 'a..b', '.x', 'x.' walk to empty-string OBJECT keys (config.json
    // grows "a": {"": …}) that no reader convention understands, and the
    // dotted walk then depends on unnamed tree levels forever. Refuse
    // typed exactly like the prototype keys — a whitespace-only segment
    // is the same refusal (it mangles into a name later tooling under-
    // stands differently than the caller typed it).
    for (const p of parts) {
        if (p === '' || p.trim() === '') {
            return { error: 'Empty config key segment (a..b / .x / x. shapes are refused) — code E_KEY_SEGMENT', code: 'E_KEY_SEGMENT' };
        }
    }
    if (_isBooleanConfigKey(key)) {
        const parsed = _parseBooleanValue(value);
        if (parsed === null) {
            return {
                error: `${key} must be a boolean (true/false or 1/0), got ${JSON.stringify(value)}`,
                code: errors.CODES.CONFIG_INVALID
            };
        }
        value = parsed;
    } else {
        value = _coerceByRegistry(key, value);
    }
    setFlag(key, value); // in-process reads stay instant (flags checked first in get())
    try {
        const brainName = _currentBrainName();
        const cfg = loadBrainConfig(brainName);
        let node = cfg;
        for (let i = 0; i < parts.length - 1; i++) {
            if (typeof node[parts[i]] !== 'object' || node[parts[i]] === null) node[parts[i]] = {};
            node = node[parts[i]];
        }
        node[parts[parts.length - 1]] = value;
        // (live-fire fix) saveBrainConfig returns false on refusal (brain
        // path unresolvable, lock unavailable) — the old `if (res && res.error)`
        // check treated `false` as success and the CLI reported a persisted
        // write that never landed (set in a fresh process -> fresh get = null).
        // Falsy res is now an explicit refusal, errored res keeps its error.
        const res = saveBrainConfig(brainName, cfg, options);
        if (!res) return { key, value, status: 'set', persisted: false, error: 'config save refused (brain path unresolvable or lock unavailable)', code: 'E_CONFIG_SAVE' };
        if (res.error) return { error: res.error, code: res.code || 'E_CONFIG_SAVE' };
        return { key, value, status: 'set', persisted: true, brain: brainName };
    } catch (e) {
        return { key, value, status: 'set', persisted: false, error: e.message };
    }
}
function isEnabled(name) { return !!getFlag(name); }
function enable(name) { setFlag(name, true); }
function disable(name) { setFlag(name, false); }
function toggle(name) { setFlag(name, !isEnabled(name)); }

function getLayerStatus() { return { name: 'Config', type: 'registry', enabled: true, state: { flags: _flags.size, uptime: Date.now() - _startTime } }; }
function isOperationAllowed(_operationType) { return { allowed: true, layer: 'Config' }; }
function getStatus() { return { enabled: true, flags: _flags.size }; }

function getSecretKeys() {
    return [
        'github.token', 'linear.apiKey', 'anthropic.apiKey', 'openai.apiKey',
        'elevenlabs.apiKey', 'notion.apiKey', 'slack.token', 'datadog.apiKey',
        'vant.tokenSecret', 'vant.apiKey', 'vant.mcpApiKey',
        'relay.gateKey', 'relay.channelKey'
    ];
}
// One predicate family for masking and for the MCP config write door's secret
// immutability check. `gateKey` / `channelKey` have no token/apikey/secret
// substring, so matching by those suffixes alone leaked relay secrets (both
// as scalar keys and as `gateKey`/`channelKey` leaves inside a section read).
const SECRET_KEY_RE = /token|apikey|secret|gatekey|channelkey/i;
function isSecretKey(key) {
    if (key === null || key === undefined) return false;
    const k = String(key);
    return getSecretKeys().includes(k) || SECRET_KEY_RE.test(k);
}
function maskIfSecret(key, value) {
    if (value === null || value === undefined || value === '') return null;
    // (round-2 audit) Case-insensitive, the SAME predicate family the config
    // door's immutability check uses (isSecretKey). The old case-sensitive
    // `key.includes('token')` let `Slack.Token` / `github.TOKEN` through
    // unmasked: immutable at the door yet echoed in cleartext.
    if (isSecretKey(key)) {
        // (vant#599) NO PREFIX. The old mask kept the first four characters
        // (`sk-l****`), which still printed a usable-length fragment of the
        // credential to a terminal, a CI log or a shared screen. The masked
        // form now says only "a value is set"; the reveal path is the explicit
        // `vant config get --reveal`, which needs an interactive confirm.
        // Non-string values (numbers, booleans, objects) must not throw here
        // (`value.substring is not a function` was the old crash).
        return '****';
    }
    return value;
}

function clearCache() { _config = null; }

// (round-2 audit) Redact the values of secret-looking keys in a RAW config
// object before it crosses a door. The masker above handles a single
// key/value; this walks the nested shape a config.json actually has
// (github.token, mcp.apiKey, …) and rewrites every secret leaf. The object
// is copied, never mutated in place — the caller's live config is untouched.
function redactSecrets(obj) {
    if (obj === null || typeof obj !== 'object') return obj;
    if (Array.isArray(obj)) return obj.map(redactSecrets);
    const out = {};
    for (const k of Object.keys(obj)) {
        const v = obj[k];
        if (v !== null && typeof v === 'object') {
            out[k] = redactSecrets(v);
        } else {
            const masked = maskIfSecret(k, v);
            out[k] = masked === null ? v : masked;
        }
    }
    return out;
}

// Env-style functions
function apiKey(options = {}) { return options?.secret || process.env.VANT_API_KEY || null; }
function hasApiKey() {
    // (EW5, #190 then #189-R1) Honest transport-auth check = the R1 resolver's
    // verdict: hasApiKey() is true iff resolveAuthKey() resolves a key from
    // one of the canon sources. Provider keys (ANTHROPIC_API_KEY) were never
    // auth keys and never enter the resolver.
    return !!resolveAuthKey();
}

/**
 * (Wave 2, #189/R1) THE auth-key resolver — the single place that decides
 * what "the configured transport key" means. Order is the canon:
 *
 *   1. explicit argument (a key the caller already holds)
 *   2. VANT_AUTH_KEY          (the canonical env; new)
 *   3. VANT_API_KEY           (deprecated alias — warn-once)
 *   4. VANT_MCP_API_KEY       (deprecated alias — warn-once)
 *   5. persisted brain config ('mcp.apiKey' via vant config set — the ONE
 *      legacy persisted slot, honoring no new parallel)
 *   6. null                   (caller decides: no key → dev posture or boot
 *                              refusal under an explicit authRequired)
 *
 * Provider keys (ANTHROPIC_API_KEY / OPENAI_API_KEY) are NOT auth keys and
 * are never consulted. One function; auth-path callers route through this
 * instead of OR-ing individual env terms.
 *
 * @param {object} opts - { explicit?: string }
 * @returns {string|null} the configured key or null
 */
function resolveAuthKey(opts = {}) {
    const warned = (_resolveAuthKeyWarned = _resolveAuthKeyWarned || {});
    if (typeof opts.explicit === 'string' && opts.explicit.length) return opts.explicit;
    if (process.env.VANT_AUTH_KEY) return process.env.VANT_AUTH_KEY;
    // (vant#599) OPTIONAL OS keychain, opt-in with VANT_KEYCHAIN=1. It sits
    // after the explicit env canon (an exported key always wins) and before the
    // persisted file, so an operator can move off config.json without changing
    // every door. Off by default: nothing is spawned.
    if (keychainEnabled()) {
        const fromKeychain = _keychainAuthKey();
        if (fromKeychain) return fromKeychain;
    }
    for (const alias of ['VANT_API_KEY', 'VANT_MCP_API_KEY']) {
        if (process.env[alias]) {
            if (!warned[alias]) {
                warned[alias] = true;
                try {
                    const audit = require('./audit');
                    audit.warn('[auth] ' + alias + ' is a deprecated alias for VANT_AUTH_KEY — it still works this release; move the secret to VANT_AUTH_KEY.', {});
                } catch (e) { /* audit unavailable — resolve silently */ }
            }
            return process.env[alias];
        }
    }
    const persisted = _brainConfigValue('mcp.apiKey');
    if (persisted) return persisted;
    return null;
}

/**
 * (Battery item 4, #189 door sweep) Auth posture — the ONE truthful one-line
 * statement every key door prints on startup (HTTP server, MCP door, headless
 * boot) and honors via --verbose flags. Derived from the R1 resolver's own
 * view, so the printed posture IS the enforcing posture (no second truth: the
 * line can't say KEYED while the resolver returns null, or the reverse).
 *
 * `keyed` is NOT `enforced`. A resolved key does nothing until a door asks for
 * it (`server.authRequired` for REST, `mcp.requireKey` for MCP), so
 * `restRequired`/`mcpRequired` ride along and the line says which door is
 * actually closed. Originally this returned key presence alone, and both the
 * line and `vant doctor`'s `auth-door` row read that as "doors require a key"
 * while `POST /call` answered unauthenticated requests (T1272-VANT-M5XBJ).
 *
 * @returns {{keyed: boolean, source: string|null, restRequired: boolean,
 *            mcpRequired: boolean, line: string}}
 *
 * (#902) `transportAuthPosture()` below is the ENFORCEMENT answer every door
 * asks: either knob (`server.authRequired`, `mcp.requireKey`) keys the whole
 * tool surface, and an unreadable knob fails CLOSED rather than reading as off.
 */
function authPosture() {
    const key = resolveAuthKey();
    let source = null;
    if (key) {
        if (process.env.VANT_AUTH_KEY) source = 'VANT_AUTH_KEY';
        else if (process.env.VANT_API_KEY || process.env.VANT_MCP_API_KEY) source = 'deprecated alias (move the secret to VANT_AUTH_KEY)';
        else if (keychainEnabled() && _keychainAuthKey()) source = 'OS keychain (VANT_KEYCHAIN)';
        else source = 'persisted brain config mcp.apiKey';
    }
    // A KEY IS NOT ENFORCEMENT. `lib/server.js` authenticates only when
    // server.authRequired is set, and the MCP door only when mcp.requireKey is:
    // with neither, a resolvable key changes nothing and POST /call answers
    // anyone who can reach it (measured on the 0.8.6 image, T1272-VANT-M5XBJ).
    // Both flags ride the posture so a caller can say which door is actually
    // closed instead of inferring it from key presence.
    let restRequired = false;
    let mcpRequired = false;
    try { restRequired = serverAuthRequired() === true; } catch (e) { /* unknown stays false */ }
    try { mcpRequired = String(mcpRequireKey()) === 'true'; } catch (e) { /* unknown stays false */ }
    const enforced = [];
    if (restRequired) enforced.push('REST');
    if (mcpRequired) enforced.push('MCP');
    const line = key
        ? '[auth] KEYED via ' + source + ' — '
            + (enforced.length
                ? enforced.join(' and ') + (enforced.length > 1 ? ' doors require' : ' door requires') + ' it (x-api-key / Bearer).'
                : 'BUT no door requires it: the REST door answers anyone who can reach it until VANT_SERVER_AUTH_REQUIRED=1 (the MCP door: VANT_MCP_REQUIRE_KEY=1).')
        : '[auth] OPEN — no auth key resolvable (consulted: VANT_AUTH_KEY, VANT_API_KEY/VANT_MCP_API_KEY aliases, persisted mcp.apiKey); doors run the local dev companion posture.';
    return { keyed: !!key, source, restRequired, mcpRequired, line };
}

/**
 * (#902) Read both posture knobs, and never throw doing it. `mcpRequireKey()`
 * and `serverAuthRequired()` each consult the persisted brain config as their
 * last source, and that read is capability-gated: a banner printed before the
 * sandbox is configured (or on a brain that refuses a read) used to have no
 * opinion here at all. A refusal is returned, not swallowed, so the posture can
 * fail closed and name why.
 *
 * @returns {{enforcing: string[], unreadable: Error|null}}
 */
function _postureKnobs() {
    const enforcing = [];
    let unreadable = null;
    try {
        if (mcpRequireKey() === 'true') enforcing.push('mcp.requireKey');
    } catch (e) { unreadable = e; }
    try {
        // serverAuthRequired() answers a BOOLEAN and mcpRequireKey() a
        // 'true'/'false' STRING (its callers compare the literal); compare each
        // in its own shape rather than trusting truthiness on a string.
        if (serverAuthRequired() === true) enforcing.push('server.authRequired');
    } catch (e) { unreadable = unreadable || e; }
    return { enforcing, unreadable };
}

/**
 * (#902) THE TRANSPORT POSTURE - one answer to "does this process require a
 * credential on its doors?", asked by every door instead of each reading its
 * own knob.
 *
 * Two knobs carried one meaning and they disagreed:
 *   - `mcp.requireKey`      (VANT_MCP_REQUIRE_KEY) gated /mcp/exec, /mcp/tools,
 *     the event tap and lib/vant's authenticate().
 *   - `server.authRequired` (VANT_SERVER_AUTH_REQUIRED, `vant server --auth`)
 *     gated the REST door's chain - and nothing else.
 * Measured before this, with `VANT_MCP_REQUIRE_KEY=true VANT_AUTH_KEY=...`:
 * `POST :3456/call {"tool":"vant_memory_state",...}` carrying NO credential
 * answered `200 {"stored":true}` (and `vant memory recall` read it back), while
 * `POST :3457/mcp/exec` on the same process answered `401 no_api_key_provided`.
 * Same tool surface, two faces, one of them open.
 *
 * Either knob now means "the tool surface is keyed on every face". A door may
 * TIGHTEN this with its own explicit option (`vant server --auth`); it may
 * never loosen it, so no door can be constructed that quietly ignores the
 * operator's posture.
 *
 * @returns {{required: boolean, sources: string[], keyed: boolean,
 *            source: string|null, unreadable: string|null, line: string}}
 */
function transportAuthPosture() {
    const knobs = _postureKnobs();
    let keyed = false;
    let source = null;
    let banner = null;
    try {
        const posture = authPosture();
        keyed = posture.keyed === true;
        source = posture.source || null;
        banner = posture.line;
    } catch (e) {
        // A posture that cannot be read is not "off". The key resolver and the
        // persisted knobs live behind the capability gate, so a door asked
        // before the sandbox is configured gets a refusal - and a refusal here
        // must fail CLOSED with a name, never 500 the door and never open it.
        return {
            required: true,
            sources: ['unreadable posture'],
            keyed: false,
            source: null,
            unreadable: (e && e.code) || 'POSTURE_UNREADABLE',
            line: '[auth] UNKNOWN - the transport posture could not be read (' + String((e && e.code) || 'read refused') + '); doors fail closed until it can.'
        };
    }
    const required = knobs.enforcing.length > 0 || !!knobs.unreadable;
    const by = knobs.enforcing.length
        ? knobs.enforcing.join(' + ')
        : (knobs.unreadable ? 'an unreadable posture (' + String(knobs.unreadable.code || 'read refused') + ')' : null);
    let line = banner;
    if (keyed && required) {
        line = '[auth] KEYED via ' + source + ' - transport doors REQUIRE x-api-key / Bearer (' + by + ') on every path, /health included.';
    } else if (!keyed && required) {
        line = '[auth] ENFORCING WITH NO KEY (' + by + ') - every path is refused, because a keyed posture with nothing to compare against fails closed. Fix: export VANT_AUTH_KEY (or run `vant init`), or turn the posture off.';
    }
    return {
        required,
        sources: knobs.enforcing,
        keyed,
        source,
        unreadable: required && !knobs.enforcing.length ? 'POSTURE_UNREADABLE' : null,
        line
    };
}

/**
 * WAL switch (`wal.enabled`). Tri-state on purpose: true/false when the
 * operator has said so (flag, env, persisted brain config), null when nobody
 * has - then FileStorage keeps its own default (off; VANT_WAL=1 is the legacy
 * alias). A plain boolean here would silently journal every store.
 */
function walEnabled() {
    const flagValue = getFlag('wal.enabled');
    if (flagValue !== null && flagValue !== undefined) return flagValue ? true : false;
    const env = process.env.VANT_WAL_ENABLED;
    if (env !== undefined && env !== '') {
        const v = String(env).trim().toLowerCase();
        return (v === '1' || v === 'true');
    }
    const persisted = _brainConfigValue('wal.enabled');
    if (persisted !== undefined && persisted !== null) return persisted ? true : false;
    return null;
}

function mcpApiKey(options = {}) { return options?.secret || process.env.VANT_MCP_API_KEY || _brainConfigValue('mcp.apiKey') || null; }
function hasMcpApiKey() { return !!mcpApiKey() || !!process.env.VANT_MCP_API_KEY; }
function tokenSecret() { return process.env.VANT_TOKEN_SECRET || null; }

// (vant#597) KEY SEPARATION AS A CONFIG VERDICT, on the config module because
// this is where an install's secrets resolve. One secret must not do two jobs:
// a leak of the MAC key would become a token forgery, and a flaw in one use
// would contaminate the other. `lib/keys` owns the rule; this is the wiring
// that puts the live environment through it.
//
// The records are the ENV-SOURCED purposes only (`VANT_TOKEN_SECRET`,
// `VANT_STORAGE_KEY`). A runtime secret (the crew-bus HMAC key, a signing key
// file) is not an env var, so a caller that holds one passes it through
// `extra` - no boot path invents one it does not have.
function _keyRecords(extra) {
    const keys = require('./keys');
    return keys.fromEnv().concat(keys.normalize(extra));
}

/** The audit record: `{ok, checked, keys, collisions}`, never secret material. */
function keyPosture(extra) { return require('./keys').audit(_keyRecords(extra)); }

/**
 * Refuse a configuration where one material serves two purposes. Called at
 * BOTH boot doors (`lib/vant.js` init and `lib/boot.js` init) before any state
 * changes, and read by the health report. A stock install (one key, or none)
 * passes: an absent key is skipped, not a collision.
 *
 * @throws {VantError} ENCRYPT_KEY_INVALID, naming the colliding purposes
 */
function assertKeySeparation(extra) {
    const keys = require('./keys');
    const verdict = keys.assertSeparated(_keyRecords(extra));
    // The record health reads. A kid is one-way, so this is safe to expose.
    setFlag('keys.separation', {
        ok: verdict.ok,
        checked: verdict.checked,
        kids: verdict.keys.map((k) => ({ purpose: k.purpose, kid: k.kid }))
    });
    return verdict;
}
function mcpPort() { return parseInt(process.env.VANT_MCP_PORT || '3457'); }

// (P4, prd-web.md 3.1 Mode B) The pod's SAME-ORIGIN static serve: a value
// names a frontend directory (relative to the repo root, e.g.
// 'web/dashboard') whose dist/ build gets served at / by the MCP door, so
// the browser calls /mcp/* directly (zero CORS, zero Worker hop). Null =
// OFF, the honest default - Mode A (the Pages Worker bridge) stays the
// primary reach; Mode B is the local-ops fallback.
function mcpServeWeb() { return process.env.VANT_MCP_SERVE_WEB || _brainConfigValue('mcp.serveWeb') || null; }
function mcpBindAddress() { return process.env.VANT_MCP_BIND || '127.0.0.1'; }
function mcpRequireKey() {
    // Check config flags first (set via vant config set), then env var.
    // (pass 42 live-fire) getFlag() returns NULL for an unset flag, not
    // undefined — the old `!== undefined` check was always true, so the
    // VANT_MCP_REQUIRE_KEY env var was dead code and the gate could never
    // be enabled from the environment. Null (unset) now falls through.
    const flagValue = getFlag('mcp.requireKey');
    if (flagValue !== null && flagValue !== undefined) {
        // (#902) A persisted value is a STRING when it came from
        // `vant config set mcp.requireKey false`, and a non-empty string is
        // truthy - so the old `flagValue ? 'true' : 'false'` turned the knob ON
        // when the operator turned it OFF. Compare the value, the way
        // serverAuthRequired() does, so the two posture knobs agree on what a
        // spelling means.
        const on = flagValue === true || flagValue === 1 || flagValue === '1' || flagValue === 'true';
        return on ? 'true' : 'false';
    }
    // The env value is a registry 'bool' ('1' | 'true'): callers compare
    // against the literal 'true', so returning the raw string left the
    // documented `VANT_MCP_REQUIRE_KEY=1` (docs/runtime/mcp.md) silently
    // OPEN. Normalize to the same 'true'/'false' the other branches return.
    if (process.env.VANT_MCP_REQUIRE_KEY) {
        const v = String(process.env.VANT_MCP_REQUIRE_KEY).trim().toLowerCase();
        return (v === '1' || v === 'true') ? 'true' : 'false';
    }
    // (pass 95) then the CURRENT brain's persisted config — `vant config set
    // mcp.requireKey true` is a separate process whose runtime flag dies with
    // it, so without this read the documented command never armed the gate in
    // a later MCP server (see _brainConfigValue).
    const persisted = _brainConfigValue('mcp.requireKey');
    if (persisted !== undefined) return persisted ? 'true' : 'false';
    return 'false';
}
function serverPort() { return parseInt(process.env.VANT_SERVER_PORT || '3456'); }
function serverBind() { return process.env.VANT_SERVER_BIND || '127.0.0.1'; }
function serverCert() { return process.env.VANT_SERVER_CERT || null; }
function serverKey() { return process.env.VANT_SERVER_KEY || null; }
function serverInsecure() { return process.env.VANT_SERVER_INSECURE === '1'; }
// (#902) Flag, then env, then the persisted brain config - the same three
// sources `mcpRequireKey()` reads. The env read alone meant
// `vant config set server.authRequired true` persisted a value this accessor
// could not see, while `config.get('server.authRequired')` (which the REST door
// read) could: two readers of one knob, disagreeing about whether the door was
// keyed.
function serverAuthRequired() {
    const flagValue = getFlag('server.authRequired');
    if (flagValue !== null && flagValue !== undefined) return flagValue === true || flagValue === 'true' || flagValue === 1 || flagValue === '1';
    const env = String(process.env.VANT_SERVER_AUTH_REQUIRED || '').trim().toLowerCase();
    if (env) return env === '1' || env === 'true';
    const persisted = _brainConfigValue('server.authRequired');
    return persisted === true || persisted === 'true' || persisted === 1 || persisted === '1';
}
function githubToken() { return process.env.GITHUB_TOKEN || process.env.VANT_GITHUB_TOKEN || null; }
// No invented default: the old `|| 'dhaupin/vant'` answered a repo no other
// install owns, so a fresh install looked configured against upstream. The
// resolver is get(), which covers env, config.ini, vant.config.js and the
// persisted brain config; null means NOT CONFIGURED and the sync door says so.
function githubRepo() { return get('github.repo'); }
function agreeAutoSync() { return process.env.VANT_AGREE_AUTO_SYNC || 'false'; }

// (pass 186) cfR2Bucket() removed: grep-proved zero consumers, and its own
// neighboring comment said the Cloudflare connector was deleted in 0.8.6 —
// this getter outlived the feature it read config for.

// Use brain router for paths
const brain = require('./brain');

// ==================== ENV REGISTRY (pass 179 Wave B, prd-canonicalization §3) ====================
// Truthful single inventory of every VANT_* env var the codebase reads.
// Before: ~22 vars read directly off process.env in scattered modules and
// nothing could answer "what env vars does vant consume?" or detect typos.
// The registry powers `vant config list` + a health section; direct
// process.env reads outside config.js/secret.js are flagged by test pins.
const ENV_REGISTRY = [
    { env: 'VANT_SERVER_PORT', key: 'server.port', type: 'number', fallback: 3456, secret: false },
    { env: 'VANT_SERVER_BIND', key: 'server.bind', type: 'string', fallback: '127.0.0.1', secret: false },
    { env: 'VANT_SERVER_CERT', key: 'server.cert', type: 'path', fallback: null, secret: false },
    { env: 'VANT_SERVER_KEY', key: 'server.key', type: 'path', fallback: null, secret: true },
    { env: 'VANT_SERVER_INSECURE', key: 'server.insecure', type: 'bool', fallback: false, secret: false },
    { env: 'VANT_SERVER_AUTH_REQUIRED', key: 'server.authRequired', type: 'bool', fallback: false, secret: false },
    { env: 'VANT_MCP_PORT', key: 'mcp.port', type: 'number', fallback: 3457, secret: false },
    { env: 'VANT_MCP_BIND', key: 'mcp.bind', type: 'string', fallback: '127.0.0.1', secret: false },
    { env: 'VANT_MCP_REQUIRE_KEY', key: 'mcp.requireKey', type: 'bool', fallback: false, secret: false },
    { env: 'VANT_MCP_API_KEY', key: 'mcp.apiKey', type: 'string', fallback: null, secret: true },
    { env: 'VANT_MCP_SERVE_WEB', key: 'mcp.serveWeb', type: 'string', fallback: null, secret: false },
    { env: 'VANT_API_KEY', key: 'api.key', type: 'string', fallback: null, secret: true },
    // (#189-R1 canon) The transport-auth resolver (resolveAuthKey) reads this
    // FIRST among envs — deprecated VANT_API_KEY is the warn-once alias.
    // Registered so the truthful inventory names the canon var, not just
    // its legacy alias.
    { env: 'VANT_AUTH_KEY', key: 'api.key', type: 'string', fallback: null, secret: true },
    { env: 'VANT_TOKEN_SECRET', key: 'token.secret', type: 'string', fallback: null, secret: true },
    // (vant#599) opt-in OS keychain lookup for the transport key ('vant'/'auth')
    { env: 'VANT_KEYCHAIN', key: 'keychain.enabled', type: 'bool', fallback: false, secret: false },
    { env: 'VANT_WEBHOOK_PORT', key: 'webhook.port', type: 'number', fallback: 3467, secret: false },
    { env: 'VANT_WEBHOOK_BIND', key: 'webhook.bind', type: 'string', fallback: '127.0.0.1', secret: false },
    { env: 'VANT_WEBHOOK_SECRET', key: 'webhook.secret', type: 'string', fallback: null, secret: true },
    { env: 'VANT_WEBHOOK_URL', key: 'webhook.url', type: 'string', fallback: null, secret: false },
    { env: 'VANT_HEALTH_PORT', key: 'health.port', type: 'number', fallback: 3468, secret: false },
    { env: 'VANT_HEALTH_BIND', key: 'health.bind', type: 'string', fallback: '127.0.0.1', secret: false },
    { env: 'VANT_LOG_LEVEL', key: 'log.level', type: 'string', fallback: 'info', secret: false },
    { env: 'VANT_AGENTS_MAX', key: 'agents.maxAgents', type: 'number', fallback: 10, secret: false },
    { env: 'VANT_BRAIN', key: 'brain.name', type: 'string', fallback: null, secret: false },
    { env: 'VANT_GITHUB_TOKEN', key: 'github.token', type: 'string', fallback: null, secret: true },
    { env: 'VANT_GITHUB_REPO', key: 'github.repo', type: 'string', fallback: 'dhaupin/vant', secret: false },
    { env: 'VANT_AGREE_AUTO_SYNC', key: 'sync.agreeAutoSync', type: 'bool', fallback: false, secret: false },
    // (pass 186) Wave-B completion: the vars load()/module getters already
    // consume but that were absent from this registry — `vant config list env`
    // used to omit them, so the truthful inventory was short by 19.
    { env: 'VANT_STORAGE_PATH', key: 'storage.path', type: 'path', fallback: 'models/private', secret: false },
    { env: 'VANT_MSG_ENCRYPTED', key: 'msg.encrypted', type: 'bool', fallback: true, secret: false },
    { env: 'VANT_MSG_AUTO_ENCRYPT', key: 'msg.autoEncrypt', type: 'bool', fallback: true, secret: false },
    { env: 'VANT_MSG_MAX_PUBLISH_DEPTH', key: 'msg.maxPublishDepth', type: 'number', fallback: 10, secret: false },
    { env: 'VANT_PRUNE_STALE_DAYS', key: 'prune.staleDays', type: 'number', fallback: 90, secret: false },
    { env: 'VANT_PRUNE_AUTO_CLEAN', key: 'prune.autoClean', type: 'bool', fallback: false, secret: false },
    { env: 'VANT_CLEAN_LOGS', key: 'clean.logs', type: 'bool', fallback: true, secret: false },
    { env: 'VANT_CLEAN_TMP', key: 'clean.tmp', type: 'bool', fallback: true, secret: false },
    { env: 'VANT_CLEAN_CACHE', key: 'clean.cache', type: 'bool', fallback: true, secret: false },
    { env: 'VANT_CLEAN_MAX_LOG_MB', key: 'clean.maxLogSize', type: 'number', fallback: 10, secret: false },
    { env: 'VANT_CLEAN_MAX_LOG_AGE_DAYS', key: 'clean.maxLogAge', type: 'number', fallback: 7, secret: false },
    { env: 'VANT_CLEAN_TMP_AGE_HOURS', key: 'clean.tmpAgeHours', type: 'number', fallback: 24, secret: false },
    { env: 'VANT_BRAIN_PASSWORD_TIMEOUT', key: 'brain.passwordTimeout', type: 'number', fallback: 900000, secret: false },
    { env: 'VANT_ESCROW_DEFAULT_BUDGET', key: 'escrow.defaultBudget', type: 'number', fallback: 1000, secret: false },
    { env: 'VANT_ESCROW_DAILY_CAP', key: 'escrow.dailyCap', type: 'number', fallback: 0, secret: false },
    { env: 'VANT_ESCROW_DAY_RESET', key: 'escrow.dayReset', type: 'string', fallback: '+00:00', secret: false },
    { env: 'VANT_AGENT_ID', key: 'agent.id', type: 'string', fallback: null, secret: false },
    { env: 'VANT_QOS_MAX_PER_MINUTE', key: 'qos.maxPerMinute', type: 'number', fallback: null, secret: false },
    { env: 'VANT_QOS_MAX_PER_HOUR', key: 'qos.maxPerHour', type: 'number', fallback: null, secret: false },
    { env: 'VANT_WAL_ENABLED', key: 'wal.enabled', type: 'bool', fallback: null, secret: false },
    // Cosmic entropy is an OUTBOUND fetch (lib/connectors/entropy.js); default OFF.
    { env: 'VANT_ENTROPY_COSMIC', key: 'entropy.cosmic', type: 'bool', fallback: false, secret: false },
    // Nature engine (lib/nature.js): the flywheel threshold, its decay per
    // tick, and the tick interval. Defaults reproduce the historical
    // constructor values (100 / 0.5 / 60s).
    { env: 'VANT_NATURE_THRESHOLD', key: 'nature.threshold', type: 'number', fallback: 100, secret: false },
    { env: 'VANT_NATURE_DECAY', key: 'nature.decay', type: 'number', fallback: 0.5, secret: false },
    { env: 'VANT_NATURE_TICK_MS', key: 'nature.tickIntervalMs', type: 'number', fallback: 60000, secret: false },
    // (pass 194) RAG tuning — implemented (lib/search.js getSettings());
    // the legacy bare REHYDRATE_MAX_SIZE/RAG_LIMIT_MAX/COMPRESSION_THRESHOLD
    // names from settings.example.ini stay accepted as aliases.
    { env: 'VANT_RAG_REHYDRATE_MAX_SIZE', key: 'rag.rehydrateMaxSize', type: 'number', fallback: 51200, secret: false },
    { env: 'VANT_RAG_COMPRESSION_THRESHOLD', key: 'rag.compressionThreshold', type: 'number', fallback: 5120, secret: false },
    { env: 'VANT_RAG_LIMIT_MAX', key: 'rag.limitMax', type: 'number', fallback: 20, secret: false },
    // (git lane) the retrieval lane mode. Three peers — 'git' (a git-tracked
    // MYCS3 snapshot + append-only MYCD3 delta, no daemon), 'vector' (a vector
    // service, e.g. the mycelium sidecar), 'local' (the in-process
    // VectorStorage). lib/vector-modes.js owns the resolver and refuses an
    // unknown value; this row is the env inventory entry for the knob.
    { env: 'VANT_VECTOR_MODE', key: 'vector.mode', type: 'string', fallback: 'local', secret: false },
    // (git lane) where each lane's store lives. `path` is the committed MYCS3
    // snapshot for git mode; `url` is the vector service for vector mode.
    // Neither has a default: a lane with no store must refuse by name, never
    // read a path or a host the operator did not choose.
    { env: 'VANT_VECTOR_PATH', key: 'vector.path', type: 'string', fallback: null, secret: false },
    { env: 'VANT_VECTOR_URL', key: 'vector.url', type: 'string', fallback: null, secret: false },
    // (pass 195 Wave G) transport family — sync/provider ops. The provider
    // tokens are registered (secret:true) so `vant config list env` shows
    // them as KNOWN vars; the connectors keep their own reader of record
    // (auth() door in lib/remote-transport.js terms).
    { env: 'VANT_SYNC_OP_TIMEOUT_MS', key: 'sync.opTimeoutMs', type: 'number', fallback: 120000, secret: false },
    // (vant#628) the explicit rewrite override: an operator's opt-in, read by
    // lib/sync.js on every guarded pull/push.
    { env: 'VANT_SYNC_ALLOW_REWRITE', key: 'sync.allowRewrite', type: 'bool', fallback: false, secret: false },
    // (vant#626) the brain growth policy: the soft ceiling warns, the hard one
    // refuses GROWTH (lib/brain-quota.js is the reader; lib/brain.js asks it
    // before every write lands).
    { env: 'VANT_BRAIN_SOFT_BYTES', key: 'brain.softBytes', type: 'number', fallback: 8388608, secret: false },
    { env: 'VANT_BRAIN_HARD_BYTES', key: 'brain.hardBytes', type: 'number', fallback: 67108864, secret: false },
    { env: 'VANT_GIT_TIMEOUT_MS', key: 'sync.gitTimeoutMs', type: 'number', fallback: 60000, secret: false },
    { env: 'VANT_HTTP_TIMEOUT_MS', key: 'sync.httpTimeoutMs', type: 'number', fallback: 15000, secret: false },
    { env: 'GITLAB_TOKEN', key: 'gitlab.token', type: 'string', fallback: null, secret: true },
    { env: 'GITLAB_URL', key: 'gitlab.url', type: 'string', fallback: 'https://gitlab.com', secret: false },
    { env: 'GITEA_TOKEN', key: 'gitea.token', type: 'string', fallback: null, secret: true },
    { env: 'GITEA_URL', key: 'gitea.url', type: 'string', fallback: 'https://gitea.com', secret: false },
    { env: 'BITBUCKET_TOKEN', key: 'bitbucket.token', type: 'string', fallback: null, secret: true },
    { env: 'GIT_TOKEN', key: 'git.token', type: 'string', fallback: null, secret: true },
    // (U6.5 productize) Skills marketplace gate — OFF by default; the env
    // alias lets an operator widen without a config edit (parity with
    // mcp.requireKey etc.). lib/market.js is the reader of record.
    { env: 'VANT_MARKET_SKILLS_ENABLED', key: 'market.skillsEnabled', type: 'bool', fallback: false, secret: false },
    { env: 'VANT_MARKET_SKILLS_TRADE_TTL_MS', key: 'market.skillsTradeTtlMs', type: 'number', fallback: 72 * 60 * 60 * 1000, secret: false },

    // (round 7) The knobs lib/config.js DECLARES and READS were absent from its
    // own inventory: `vant config list env` omitted them, and the typo detector
    // (unknownEnvVars) called every correctly-spelled one a typo. The recursion
    // family is the one round 6 made live — registering it is what makes the
    // inventory truthful about the caps an operator can actually set.
    { env: 'VANT_RECURSION_MAX_DEPTH', key: 'recursion.maxDepth', type: 'number', fallback: 10, secret: false },
    { env: 'VANT_RECURSION_EMIT', key: 'recursion.emit', type: 'number', fallback: 10, secret: false },
    { env: 'VANT_RECURSION_PUBLISH', key: 'recursion.publish', type: 'number', fallback: 10, secret: false },
    { env: 'VANT_RECURSION_DELEGATE', key: 'recursion.delegate', type: 'number', fallback: 10, secret: false },
    { env: 'VANT_RECURSION_SEARCH', key: 'recursion.search', type: 'number', fallback: 10, secret: false },
    { env: 'VANT_RECURSION_SYNC', key: 'recursion.sync', type: 'number', fallback: 10, secret: false },
    { env: 'VANT_RECURSION_ISLAND', key: 'recursion.island', type: 'number', fallback: 10, secret: false },
    { env: 'VANT_RECURSION_COMPUTE', key: 'recursion.compute', type: 'number', fallback: 10, secret: false },
    { env: 'VANT_RECURSION_BRAIN', key: 'recursion.brain', type: 'number', fallback: 10, secret: false },
    { env: 'VANT_RECURSION_MCP', key: 'recursion.mcp', type: 'number', fallback: 10, secret: false },
    { env: 'VANT_EVENT_MAX_EMIT_DEPTH', key: 'event.maxEmitDepth', type: 'number', fallback: 10, secret: false },
    { env: 'VANT_AGENTS_MAX_DELEGATE_DEPTH', key: 'agents.maxDelegateDepth', type: 'number', fallback: 10, secret: false },
    { env: 'VANT_AGENTS_SPAWN_RATE', key: 'agents.spawnRateLimit', type: 'number', fallback: 10, secret: false },
    { env: 'VANT_ESCROW_PERSIST', key: 'escrow.persistBudgets', type: 'bool', fallback: true, secret: false },
    { env: 'VANT_ESCROW_RUNAWAY_MAX_PER_MINUTE', key: 'escrow.runaway.maxPerMinute', type: 'number', fallback: 30, secret: false },
    { env: 'VANT_ESCROW_RUNAWAY_MAX_PER_HOUR', key: 'escrow.runaway.maxPerHour', type: 'number', fallback: 1000, secret: false },
    { env: 'VANT_ESCROW_RUNAWAY_ALERT_THRESHOLD', key: 'escrow.runaway.alertThreshold', type: 'number', fallback: 20, secret: false },
    { env: 'VANT_WEBHOOK_CORS_ORIGINS', key: 'webhook.corsOrigins', type: 'string', fallback: '', secret: false },
    { env: 'VANT_SERVER_CORS_ORIGINS', key: 'server.corsOrigins', type: 'string', fallback: '', secret: false },
    { env: 'VANT_MCP_CORS_ORIGINS', key: 'mcp.corsOrigins', type: 'string', fallback: '', secret: false },
    { env: 'VANT_WEBHOOK_REPLAY_LEDGER', key: 'webhook.replayLedger', type: 'path', fallback: null, secret: false },
    { env: 'VANT_WEBHOOK_REPLAY_TTL_MS', key: 'webhook.replayTtlMs', type: 'number', fallback: 24 * 60 * 60 * 1000, secret: false },
    { env: 'VANT_WEBHOOK_WATERMARK_LEDGER', key: 'webhook.watermarkLedger', type: 'path', fallback: null, secret: false },
    { env: 'VANT_WEBHOOK_TSLESS_ALLOW', key: 'webhook.tslessAllow', type: 'string', fallback: '', secret: false },
    { env: 'VANT_CONFIG', key: 'config.path', type: 'path', fallback: null, secret: false },
];
// NOTE (pass 186): vars whose MODULES read them directly and stay registered
// elsewhere are deliberately NOT in this list — VANT_UNIVERSE_SEED/
// VANT_MESH_SECRET/VANT_SUDO_*/VANT_REMOTE_*/VANT_STORAGE_* family beyond
// the path above are PER-DOMAIN dialed (spine seeds, genesis, sudo policies,
// the s3 connector) and have their own modules as the reader of record. This
// registry covers the GENERAL runtime surface; per-domain inventories live
// in their domain modules.

/** The registry (read-only copies). */
function envRegistry() { return ENV_REGISTRY.map(e => ({ ...e })); }

/**
 * (C5) THE TWO DOCUMENTED EXCEPTION FAMILIES, AS DATA.
 *
 * A pin that grades a note is only a gate while the note is data, not prose.
 * `tests/config-mcp-truth.test.js` C8 reads these two lists and fails when a
 * member is added or dropped without the note (and the docs) moving with it.
 *
 * 1. DOMAIN GETTERS answer before the raw channels, because the getter owns the
 *    clamp/coercion (`rag.limitMax` reports what the runtime enforces, not the
 *    raw env text). `docs/reference/config.md` rule 7 names the same set.
 * 2. BESPOKE DEFAULTS are rows whose dedicated accessor answers a value with
 *    nothing configured while `get(key)` answers null: the accessor owns the
 *    default. Routing one through the generic channel would double-source it -
 *    the round-394 "declared knob with no reader" defect in reverse. The rule
 *    is reproducible: `tests/config-mcp-truth.test.js` C8 re-measures it.
 */
function domainGetterKeys() {
    return Object.freeze(Object.keys(_DOMAIN_GETTERS).sort());
}

/** See domainGetterKeys(). Measured, not hand-typed: C8 re-derives this set. */
function bespokeDefaultRows() {
    return Object.freeze([
        'keychain.enabled',
        'webhook.port',
        'webhook.bind',
        'health.port',
        'health.bind',
        'brain.softBytes',
        'brain.hardBytes',
        'webhook.corsOrigins',
        'server.corsOrigins',
        'mcp.corsOrigins',
        'webhook.replayTtlMs',
        'webhook.tslessAllow'
    ]);
}

/**
 * List registered env config with resolved values (masked secrets unless
 * options.maskSecrets === false; options.includeUnset === false drops
 * keys still at their fallback).
 */
function listEnvConfig(options = {}) {
    const maskSecrets = options.maskSecrets !== false;
    const includeUnset = options.includeUnset !== false;
    return ENV_REGISTRY.map((e) => {
        const raw = process.env[e.env];
        const source = raw === undefined ? 'fallback' : 'env';
        let value = raw !== undefined ? raw : e.fallback;
        if (e.type === 'number' && raw !== undefined) {
            const n = parseInt(raw, 10);
            value = Number.isFinite(n) ? n : e.fallback;
        } else if (e.type === 'bool' && raw !== undefined) {
            value = raw === '1' || raw === 'true';
        }
        if (maskSecrets && e.secret && value) value = String(value).substring(0, 4) + '****';
        if (!includeUnset && source === 'fallback') return null;
        return { env: e.env, key: e.key, type: e.type, source, value: value === undefined ? null : value, fallback: e.fallback, secret: e.secret };
    }).filter(Boolean);
}

/**
 * Vars a DOMAIN MODULE reads directly (`process.env.X`), deliberately not in
 * ENV_REGISTRY: they are dialed by their owning module, not by `config set`, so
 * registering them would promise a write path that does not exist. They are
 * still KNOWN — the typo detector must not call a correctly-spelled one a typo,
 * which is exactly what it did for every var here (setting VANT_SUDO_RATE_MAX
 * answered "unknown VANT_* var (typo)").
 *
 * The gate (tests/env-inventory-truth.test.js) keeps this list honest in both
 * directions: every direct read is registered or listed here, and every entry
 * here is still read somewhere.
 */
const PER_DOMAIN_ENV = {
    'VANT_ADMIN_ID': 'bin/escrow.js',
    // (T1028) the connector-load diagnostic's opt-in; read by lib/compute.js
    // so the load line stays out of every CLI's stdout by default.
    'VANT_COMPUTE_VERBOSE': 'lib/compute.js',
    // (T1029) the per-process nonce-tracking cap; a suite sets it low to
    // prove the refusal without minting 4096 pinned-salt keys.
    'VANT_GCM_NONCE_TRACK_MAX': 'lib/encrypt.js',
    'VANT_AGENT': 'lib/traveler.js',
    // the legacy spelling of the same identity (lib/objects.js reads it as a fallback)
    'VANT_USER': 'lib/objects.js',
    // (security round 56) dialed directly by their owning module, so they are
    // KNOWN but not settable: setting one correctly used to answer "unknown
    // VANT_* var (typo)" from `vant health`, which trains an operator to
    // ignore the typo detector - the one that matters for a security knob.
    'VANT_MCP_TRUST_PROXY': 'lib/mcp.js',
    // (round 348, T1070) the shared proxy-trust decision. Read by lib/vaf.js
    // (the embedded middleware) and lib/mcp.js (the door limiter) through ONE
    // helper, so the two surfaces cannot disagree about who the client is.
    'VANT_TRUST_PROXY': 'lib/vaf.js',
    'VANT_START_HEALTH_BIN': 'bin/start.js',
    'VANT_START_SYNC_BIN': 'bin/start.js',
    'VANT_ALLOW_FILENAME_PW': 'lib/secret.js',
    'VANT_ALLOW_KEY_REINIT': 'lib/agent-keys.js',
    'VANT_ALLOW_SCRATCH_BRAIN': 'lib/brain.js',
    'VANT_TMP_ROOT': 'lib/tmp.js',
    // (round 299) the install root the path wall exempts from its system-prefix
    // list: a checkout under /home is the tree, not a system location. Read by
    // lib/vaf.js; a process-level fact about the install, not a `config set`
    // knob, so it is KNOWN and not settable.
    'VANT_ROOT': 'lib/vaf.js',
    // (#582) the session id a taint record carries, read by lib/taint.js
    // directly; the env-inventory gate names it if it is not registered here.
    'VANT_SESSION_ID': 'lib/taint.js',
    // (#596) the GCM nonce budget is read by lib/encrypt.js directly.
    'VANT_GCM_NONCE_BUDGET': 'lib/encrypt.js',
    // (#667) the erasure subject salt: read directly by lib/erasure.js, so a
    // low-entropy subject digest is not guessable. Setting it must not answer
    // "unknown VANT_* var (typo)".
    'VANT_ERASE_SALT': 'lib/erasure.js',
    // (#584) the egress verdict override, read by lib/egress-filter.js directly.
    'VANT_EGRESS_MODE': 'lib/egress-filter.js',
    // (#593) the audit anchor sink: a head published outside the brain, plus
    // its sink list and rotation cap, read by lib/audit-anchor.js.
    'VANT_AUDIT_ANCHOR_DIR': 'lib/audit-anchor.js',
    'VANT_AUDIT_ANCHOR_SINKS': 'lib/audit-anchor.js',
    'VANT_AUDIT_ANCHOR_MAX_BYTES': 'lib/audit-anchor.js',
    // (wave v9) dedicated audit-head/offsite-anchor HMAC key; unset keeps the
    // legacy token fallback, malformed explicit values fail closed. Resolved
    // by lib/keys.js and read directly by audit/doctor, so KNOWN not settable.
    'VANT_AUDIT_HEAD_SECRET': 'lib/keys.js',
    // (wave v11) strict audit-head policy refuses the shared token fallback;
    // signed brain-history gate knobs are read by lib/brain-history.js and
    // the strict memory checked-write policy by lib/memory.js.
    'VANT_AUDIT_HEAD_REQUIRE_DEDICATED': 'lib/keys.js',
    'VANT_BRAIN_HISTORY_REQUIRED': 'lib/brain-history.js',
    'VANT_BRAIN_TRUSTED_SIGNERS': 'lib/brain-history.js',
    'VANT_BRAIN_HISTORY_BASE': 'lib/brain-history.js',
    'VANT_MEMORY_REQUIRE_EXPECT_REV': 'lib/memory.js',
    // (#631) the model provenance a caller declares for an audit row, read by
    // lib/model-provenance.js directly; setting one must not answer "typo".
    'VANT_MODEL_PROVIDER': 'lib/model-provenance.js',
    'VANT_MODEL': 'lib/model-provenance.js',
    'VANT_MODEL_VERSION': 'lib/model-provenance.js',
    'VANT_PROMPT_TEMPLATE_ID': 'lib/model-provenance.js',
    // (#631 gateway channel) the shared HMAC key that verifies a gateway-stamped
    // provenance (source: 'gateway'), the optional key id the stamp must name,
    // and the JSON kid-to-secret ring for rotation (takes precedence over the
    // single key when set); read directly by lib/model-provenance.js.
    'VANT_MODEL_GATEWAY_KEY': 'lib/model-provenance.js',
    'VANT_MODEL_GATEWAY_KID': 'lib/model-provenance.js',
    'VANT_MODEL_GATEWAY_KEYS': 'lib/model-provenance.js',
    // (wave v8) pinned Ed25519 gateway public keys, JSON kid -> base64 raw
    // 32-byte key or PEM SPKI; read directly by lib/model-provenance.js.
    'VANT_MODEL_GATEWAY_PUBLIC_KEYS': 'lib/model-provenance.js',
    // (wave v9) provider-signed response verification: pinned Ed25519 public
    // keys (JSON kid -> base64 raw 32-byte or PEM SPKI) and optional pinned
    // accepted kid; read directly by lib/model-provenance.js.
    'VANT_MODEL_PROVIDER_PUBLIC_KEYS': 'lib/model-provenance.js',
    'VANT_MODEL_PROVIDER_KID': 'lib/model-provenance.js',
    // (wave v6, wave v13) strict provenance policy, default on: caller/declared
    // self-attestation is refused when unset/enabled; explicit 0/false opts
    // into the legacy policy; a verified response-bound gateway or provider-signed
    // attestation passes; read by lib/model-provenance.js.
    'VANT_MODEL_GATEWAY_REQUIRED': 'lib/model-provenance.js',
    // (#663) the outbound CA bundle: read directly by lib/network.js, so a peer
    // signed by a private CA is verifiable without ever disabling verification.
    'VANT_CA_BUNDLE': 'lib/network.js',
    // (2026-12-04 transport truth) the provider transport's response-body cap,
    // read directly by lib/remote.js; declared here so the inventory gate sees
    // the read instead of calling it undeclared.
    'VANT_HTTP_MAX_BODY_CHARS': 'lib/remote.js',
    'VANT_AUTH_LOCKOUT_CAP': 'lib/auth.js',
    'VANT_BRAIN_CIRCUIT_RESET_MS': 'lib/brain.js',
    'VANT_BRAIN_CIRCUIT_THRESHOLD': 'lib/brain.js',
    'VANT_BRAIN_PASSWORD': 'bin/horcrux.js bin/snapshot.js lib/backup.js lib/transform.js',
    'VANT_BRAIN_PATH': 'bin/health.js bin/horcrux.js bin/node.js',
    'VANT_BRAIN_QUIET': 'lib/brain.js',
    'VANT_BRAIN_SOURCE': 'bin/brain.js bin/health.js bin/vant.js lib/brain.js',
    'VANT_BRAIN_STRICT': 'lib/brain.js',
    'VANT_BRANCH': 'bin/resolution.js',
    'VANT_GATE_QUIET': 'lib/gate.js',
    // (wave v6, wave v13) strict sandbox posture, default on: untouched/absent
    // standalone library sandboxes deny unless explicitly opted out with
    // 0/false (operator bin entrypoints keep the legacy advisory when unset);
    // read by lib/gate.js.
    'VANT_GATE_STRICT': 'lib/gate.js',
    'VANT_FRESH_STATE_QUIET': 'lib/brain.js',
    // Written by lib/config.js's secret-mode latch so a dispatched child stays
    // quiet about a loose config the parent already reported (read back here).
    'VANT_SECRET_MODE_WARNED': 'lib/config.js',
    'VANT_GEOMETRY_PATH': 'lib/brain.js',
    'VANT_GUESTS_MAX': 'lib/guests.js',
    'VANT_GUESTS_READ_BUDGET': 'lib/guests.js',
    'VANT_GUESTS_READ_WINDOW_MS': 'lib/guests.js',
    'VANT_MCP_RATE_LIMIT': 'lib/mcp.js',
    // (round 59) three knobs the code had been reading unregistered: the MCP
    // trusted-proxy opt-in and the start sequence's two bin overrides.
    'VANT_MCP_TRUST_PROXY': 'lib/mcp.js',
    // (round 348, T1070) the shared proxy-trust decision. Read by lib/vaf.js
    // (the embedded middleware) and lib/mcp.js (the door limiter) through ONE
    // helper, so the two surfaces cannot disagree about who the client is.
    'VANT_TRUST_PROXY': 'lib/vaf.js',
    // (vant#531) the crew-bus signature posture: `legacy` keeps HMAC only,
    // `auto` accepts both, `required` refuses an unsigned envelope.
    'VANT_CREW_SIGNATURES': 'lib/crew-bus.js',
    // (vant#588) the compute sandbox ceilings: memory, young generation, stack
    // and the execution deadline. An operator may tighten them per install;
    // a non-number or a value of 0 falls back to the documented default.
    'VANT_SANDBOX_MEMORY_MB': 'lib/connectors/node.js',
    'VANT_SANDBOX_YOUNG_MB': 'lib/connectors/node.js',
    'VANT_SANDBOX_STACK_MB': 'lib/connectors/node.js',
    'VANT_SANDBOX_TIMEOUT_MS': 'lib/connectors/node.js',
    // (vant#595/#578) record algorithms: the documented legacy window for a
    // record that carries no `alg`, and the deliberate switch that lets a
    // hybrid (ed25519 + ML-DSA-65) record be minted.
    'VANT_ALG_LEGACY_UNTIL': 'lib/record-alg.js',
    'VANT_ALG_HYBRID': 'lib/record-alg.js',
    'VANT_MESH_SECRET': 'bin/mesh-status.js bin/notices.js lib/genesis.js',
    'VANT_MESH_TIMEOUT': 'bin/mesh-status.js bin/notices.js',
    'VANT_MODE': 'lib/api.js',
    'VANT_NODE_AGENT': 'bin/mesh-status.js bin/notices.js',
    'VANT_NODE_NAME': 'bin/mesh-status.js bin/notices.js',
    'VANT_NODE_PORT': 'bin/mesh-status.js bin/notices.js',
    'VANT_PUBLIC_PIN': 'lib/brain.js',
    'VANT_QOS_FAILURE_WINDOW_MS': 'lib/qos.js',
    'VANT_QOS_WINDOW_MS': 'lib/qos.js',
    'VANT_REPO_ROOT': 'lib/anchor.js',
    'VANT_SEED': 'bin/start.js',
    'VANT_SELFHOSTED': 'lib/connectors/selfhosted.js',
    'VANT_SELFHOSTED_REMOTE': 'lib/connectors/selfhosted.js',
    'VANT_SIDECAR_HOST': 'lib/sidecar.js',
    'VANT_START_HEALTH_BIN': 'bin/start.js',
    'VANT_START_SYNC_BIN': 'bin/start.js',
    'VANT_STATION': 'bin/traveler.js',
    'VANT_STORAGE_COMPRESS_ABOVE': 'lib/storage/file.js',
    'VANT_STORAGE_ENCRYPT': 'lib/storage/file.js',
    'VANT_STORAGE_KEY': 'lib/storage/file.js',
    'VANT_STORAGE_MAX_SNAPSHOTS': 'lib/storage/file.js',
    'VANT_STORAGE_MIRROR': 'bin/mirror.js lib/storage/file.js',
    'VANT_SUDO_AUDIT_MAX': 'lib/sudo.js',
    'VANT_SUDO_HEALTH_TIMEOUT': 'lib/sudo.js',
    'VANT_SUDO_POLICIES_PATH': 'lib/sudo.js',
    'VANT_SUDO_RATE_MAX': 'lib/sudo.js',
    'VANT_SUDO_RATE_WINDOW_MS': 'lib/sudo.js',
    'VANT_SUDO_REVALIDATE_INTERVAL_MS': 'lib/sudo.js',
    'VANT_SUDO_TEMPLATES_PATH': 'lib/sudo.js',
    'VANT_TRAVELER_RATE': 'lib/traveler.js',
    'VANT_UNIVERSE_SEED': 'bin/universe.js lib/genesis.js lib/mcp.js lib/state/seeds.js',
    'VANT_WAL': 'lib/storage/file.js',
    // (vant#684) the operator's tier override, read directly by lib/mcp.js.
    'VANT_TOOL_TIER': 'lib/mcp.js',
    // (vant#634) the escrow usage variance threshold, read by lib/escrow.js.
    'VANT_ESCROW_VARIANCE_THRESHOLD': 'lib/escrow.js',
};

/** The domain-dialed vars (copy): env name -> owning module. */
function perDomainEnv() { return { ...PER_DOMAIN_ENV }; }

/** VANT_* vars SET in this process but unknown to the registry (typos). */
function unknownEnvVars() {
    const known = new Set([...ENV_REGISTRY.map(e => e.env), ...Object.keys(PER_DOMAIN_ENV)]);
    return Object.keys(process.env)
        .filter(k => k.startsWith('VANT_') && !known.has(k))
        .map(k => ({ env: k, masked: process.env[k] ? String(process.env[k]).substring(0, 4) + '****' : '' }));
}

// ── Straggler getters (Wave B): vars modules still read directly ──────
function webhookPort() { return parseInt(process.env.VANT_WEBHOOK_PORT || '3467', 10); }
function webhookBind() { return process.env.VANT_WEBHOOK_BIND || '127.0.0.1'; }
function webhookSecret() { return process.env.VANT_WEBHOOK_SECRET || null; }
function webhookUrl() { return process.env.VANT_WEBHOOK_URL || null; }
// (round-4b, R4-7) Explicit opt-in CORS origin allowlist for the webhook
// intake. Default empty = no browser cross-origin access (the intake is a
// server-to-server surface). Comma-separated in VANT_WEBHOOK_CORS_ORIGINS.
function webhookCorsOrigins() {
    const raw = process.env.VANT_WEBHOOK_CORS_ORIGINS || '';
    return raw.split(',').map(s => s.trim()).filter(Boolean);
}
// (R12) Cross-origin browser access to the REST door (lib/server.js). Same
// shape as the webhook intake's list (R4-7): an explicit allowlist, and an
// empty default means NO origin is echoed, so a browser cannot read or POST
// the door from a page the operator happens to visit.
function serverCorsOrigins() {
    const raw = process.env.VANT_SERVER_CORS_ORIGINS || get('server.corsOrigins', '') || '';
    return String(raw).split(',').map(s => s.trim()).filter(Boolean);
}
// (T1279) Cross-origin browser access to the MCP door (lib/mcp.js) - the
// "direct pod address" lane the dashboard docs promise. Same rule as the REST
// door and the webhook intake: an EXACT-origin allowlist, and an empty default
// echoes nothing, so no page can read or drive a pod door until the operator
// names it. Not authentication: mcp.requireKey and the guest ledger still gate
// /mcp/exec and /mcp/events.
function mcpCorsOrigins() {
    const raw = process.env.VANT_MCP_CORS_ORIGINS || get('mcp.corsOrigins', '') || '';
    return String(raw).split(',').map(s => s.trim()).filter(Boolean);
}
// (R8) Durable replay-dedupe ledger path for the webhook intake. Explicit
// override; unset = resolved dynamically in lib/webhooks.js to the current
// brain's orgchart state (the escrow/teams seam), which is why it is not a
// fixed constant here. Module reader of record: lib/webhooks.js.
function webhookReplayLedger() {
    const raw = process.env.VANT_WEBHOOK_REPLAY_LEDGER || '';
    return raw.trim() ? raw.trim() : null;
}
// (R8) Replay-dedupe retention for ts-less webhook sources, in ms. A captured
// signature is remembered — and RE-refused — this long from FIRST delivery;
// beyond the TTL it is forgotten and a replay can pass again (the bounded
// freshness horizon of HMAC-over-bytes with source-less payloads, now
// TTL-bound instead of pool-bound). Default 24h (the GitHub redelivery
// horizon, comfortably past the 5-min freshness window); <=0 or garbage
// falls back to the default rather than de-aging the dedupe.
function webhookReplayTtlMs() {
    const n = parseInt(process.env.VANT_WEBHOOK_REPLAY_TTL_MS || '', 10);
    if (!Number.isFinite(n) || n <= 0) return 24 * 60 * 60 * 1000;
    return Math.min(n, 7 * 24 * 60 * 60 * 1000); // hard ceiling: one week
}
// (stability/mesh #536) Monotonic replay watermark path. Unset = resolved in
// lib/webhooks.js next to the replay ledger (`<ledger>.watermark.json`), which
// keeps both stores in the same brain-scoped directory. Module reader of
// record: lib/webhooks.js.
function webhookWatermarkLedger() {
    const raw = process.env.VANT_WEBHOOK_WATERMARK_LEDGER || '';
    return raw.trim() ? raw.trim() : null;
}
// (stability/mesh #536) The ts-less exception list. A route whose envelopes
// carry no usable freshness stamp (no numeric `ts`, no declared
// `timestampHeader`) is REFUSED by default, because a signature over bytes
// with no timestamp has no ordering and its only defense is a set that
// forgets. Sources that cannot stamp (GitHub-shaped bodies) are named here —
// comma-separated route names, or `*` for every route. Empty = refuse all.
function webhookTslessAllow() {
    const raw = process.env.VANT_WEBHOOK_TSLESS_ALLOW || '';
    return String(raw).split(',').map(s => s.trim()).filter(Boolean);
}
function healthPort() { return parseInt(process.env.VANT_HEALTH_PORT || '3468', 10); }

// (pass 194) RAG tuning keys — the former spec-only settings.example.ini
// rows. lib/search.js reads these through getSettings(); env wins, brain
// config (rag.* keys, `vant config set rag.rehydrateMaxSize ...`) next,
// then the search defaults. Values clamp to sane bounds (rehydrate max
// 1MB per the original spec row; results cap 100).
function _ragInt(envVar, brainKey, fallback, min, max, envAlias) {
    const raw = process.env[envVar] || (envAlias ? process.env[envAlias] : undefined);
    let v = raw !== undefined ? parseInt(raw, 10) : parseInt(_brainConfigValue(brainKey) ?? fallback, 10);
    if (!Number.isFinite(v)) v = fallback;
    return Math.min(max, Math.max(min, v));
}
function ragRehydrateMaxSize() {
    return _ragInt('VANT_RAG_REHYDRATE_MAX_SIZE', 'rag.rehydrateMaxSize', 51200, 256, 1048576, 'REHYDRATE_MAX_SIZE');
}
function ragCompressionThreshold() {
    return _ragInt('VANT_RAG_COMPRESSION_THRESHOLD', 'rag.compressionThreshold', 5120, 512, 262144, 'COMPRESSION_THRESHOLD');
}
function ragLimitMax() {
    return _ragInt('VANT_RAG_LIMIT_MAX', 'rag.limitMax', 20, 1, 100, 'RAG_LIMIT_MAX');
}

// (git lane) The retrieval lane mode. 'git' and 'vector' are EQUAL first-class
// modes; 'local' is the in-process VectorStorage this install has always used,
// so it stays the default and this getter changes nothing until an operator
// asks for a mode. The resolver (lib/vector-modes.js) owns validation and the
// precedence statement; this module owns the VALUE and env/brain precedence:
// VANT_VECTOR_MODE > brain `vector.mode` > 'local'.
function brainVectorMode() {
    const persisted = _brainConfigValue('vector.mode');
    if (persisted === undefined || persisted === null) return undefined;
    const text = String(persisted).trim();
    return text === '' ? undefined : text;
}
function vectorMode() {
    const env = process.env.VANT_VECTOR_MODE;
    if (env !== undefined && String(env).trim() !== '') return String(env).trim();
    return brainVectorMode() || 'local';
}
// (git lane) The store each mode reads. git mode needs the committed MYCS3
// snapshot path; vector mode takes the service URL (the mycelium connector
// falls back to MYCELIUM_URL when this is null). One reader for both, so the
// resolver, `vant config get` and the health row cannot disagree.
function vectorPath() {
    const env = process.env.VANT_VECTOR_PATH;
    if (env !== undefined && String(env).trim() !== '') return String(env).trim();
    const persisted = _brainConfigValue('vector.path');
    if (persisted === undefined || persisted === null) return null;
    const text = String(persisted).trim();
    return text === '' ? null : text;
}
function vectorUrl() {
    const env = process.env.VANT_VECTOR_URL;
    if (env !== undefined && String(env).trim() !== '') return String(env).trim();
    const persisted = _brainConfigValue('vector.url');
    if (persisted === undefined || persisted === null) return null;
    const text = String(persisted).trim();
    return text === '' ? null : text;
}
// (pass 195 Wave G) transport tuning getters — the values sync.js and
// remote.js previously parsed inline off process.env.
// (pass 196 acceptance fix) Number.parseInt MIDBEHAVED on exponent forms:
// parseInt('1e5') stopped at 'e' and yielded 1 — a "one millisecond" timeout
// instead of 100000. Number() rejects '1e5-NotNumber' noise as NaN and parses
// exponent forms sanely (1e5 → 100000), so the getter uses it and falls
// back on anything non-finite/non-positive.
function _msInt(envVar, fallback) {
    const n = Number(process.env[envVar] || NaN);
    return Number.isFinite(n) && n > 0 ? n : fallback;
}
function syncOpTimeoutMs() { return _msInt('VANT_SYNC_OP_TIMEOUT_MS', 120000); }
function gitTimeoutMs() { return _msInt('VANT_GIT_TIMEOUT_MS', 60000); }
function httpTimeoutMs() { return _msInt('VANT_HTTP_TIMEOUT_MS', 15000); }
function healthBind() { return process.env.VANT_HEALTH_BIND || '127.0.0.1'; }
function agentsMax() { const n = parseInt(process.env.VANT_AGENTS_MAX || '', 10); return Number.isFinite(n) && n > 0 ? n : 10; }
// (vant#626) brain growth ceilings. A byte count, not a duration: Number()
// keeps '1e6' working and rejects noise, and a non-positive value falls back
// to the shipped default rather than pinning a zero-byte brain.
function _bytesInt(envVar, fallback) {
    const n = Number(process.env[envVar] || NaN);
    return Number.isFinite(n) && n > 0 ? Math.floor(n) : fallback;
}
function brainSoftBytes() { return _bytesInt('VANT_BRAIN_SOFT_BYTES', 8388608); }
function brainHardBytes() { return _bytesInt('VANT_BRAIN_HARD_BYTES', 67108864); }

// Write path (agents write here - keeps their brain separate from user's public brain)
function storagePath() { return brain.getBrainPath(); }

// Read path (user's runtime brain - agent loads from private)
function brainPath() { return brain.getBrainPath(); }

// Public path (user's template for fresh installs - read only)
function publicPath() { return brain.getPublicPath(); }
const LOG_LEVELS = ['debug', 'info', 'warn', 'error'];

function logLevel() {
    // The flag (persisted brain config) wins over the env, like every other
    // knob; an unrecognized value falls back to 'info' rather than silencing
    // the log or letting a typo through as a level.
    const flagValue = getFlag('log.level');
    if (typeof flagValue === 'string' && LOG_LEVELS.includes(flagValue.trim().toLowerCase())) {
        return flagValue.trim().toLowerCase();
    }
    const env = process.env.VANT_LOG_LEVEL;
    if (typeof env === 'string' && LOG_LEVELS.includes(env.trim().toLowerCase())) {
        return env.trim().toLowerCase();
    }
    return 'info';
}
function isProduction() { return process.env.NODE_ENV === 'production'; }
function isDevelopment() { return process.env.NODE_ENV === 'development'; }

// ==================== MULTIBRAIN STACK SUPPORT ====================

/**
 * Get config from all brains in the stack
 * @returns {Object} Combined config
 */
function getStackConfig() {
    const brain = require('./brain');
    const stack = brain.getStack();
    const results = {
        source: 'stack',
        brains: stack,
        byBrain: {}
    };

    for (const brainName of stack) {
        try {
            const conf = typeof brain.withActiveBrain === 'function'
                ? brain.withActiveBrain(brainName, () => getAll())
                : getAll();
            results.byBrain[brainName] = conf;
        } catch (e) {
            results.byBrain[brainName] = { error: e.message };
        }
    }

    return results;
}

/**
 * Get a specific flag from all brains in the stack
 * @param {string} flag - Flag name
 * @returns {Object} Combined flag values
 */
function getStackFlag(flag) {
    const brain = require('./brain');
    const stack = brain.getStack();
    const results = {
        source: 'stack',
        brains: stack,
        flag,
        byBrain: {}
    };

    for (const brainName of stack) {
        try {
            const value = typeof brain.withActiveBrain === 'function'
                ? brain.withActiveBrain(brainName, () => getFlag(flag))
                : getFlag(flag);
            results.byBrain[brainName] = value;
        } catch (e) {
            results.byBrain[brainName] = { error: e.message };
        }
    }

    return results;
}

module.exports = {
    get, getAll, has, getGithub, getStegoframe, clearCache,
    set: setFlag, setConfig, getFlag, isEnabled, enable, disable, toggle,
    // (pass 95) active-brain resolver of record (VANT_BRAIN env > state store)
    // — shared by the config CLI and the MCP config tools.
    currentBrainName: _currentBrainName,
    getSecretKeys, isSecretKey, maskIfSecret, redactSecrets,
    // (vant#599) secret-file posture: read-side mode warning + optional keychain
    warnLooseSecretFile, keychainEnabled, keychainSecret,
    getLayerStatus, isOperationAllowed, getStatus,
    apiKey, hasApiKey, mcpApiKey, hasMcpApiKey, tokenSecret,
    // (vant#597) purpose-key records, audit verdict and the boot refusal
    keyPosture, assertKeySeparation,
    authPosture,
    transportAuthPosture,
    resolveAuthKey,
    mcpPort, mcpBindAddress, mcpRequireKey, mcpServeWeb, cosmicEntropy,
    natureThreshold, natureDecay, natureTickIntervalMs,
    serverPort, serverBind, serverCert, serverKey, serverInsecure, serverAuthRequired,
    githubToken, githubRepo, agreeAutoSync,
    storagePath, brainPath, publicPath, logLevel, isProduction, isDevelopment,
    // Brain config
    loadBrainConfig, saveBrainConfig,

    // Multibrain Stack
    getStackConfig,
    getStackFlag,

    // (pass 179 Wave B) env registry
    envRegistry, listEnvConfig, unknownEnvVars, perDomainEnv,
    domainGetterKeys, bespokeDefaultRows,
    webhookPort, webhookBind, webhookSecret, webhookUrl, webhookCorsOrigins,
    serverCorsOrigins,
    mcpCorsOrigins,
    webhookReplayLedger, webhookReplayTtlMs, webhookWatermarkLedger, webhookTslessAllow,
    healthPort, healthBind, agentsMax, brainSoftBytes, brainHardBytes,

    // (pass 195 Wave G) transport tuning
    syncOpTimeoutMs, gitTimeoutMs, httpTimeoutMs,

    // (pass 194) RAG tuning (lib/search.js consumer)
    ragRehydrateMaxSize, ragCompressionThreshold, ragLimitMax,

    // (git lane) retrieval lane mode (lib/vector-modes.js consumer)
    vectorMode, brainVectorMode, vectorPath, vectorUrl,

    // WAL switch (lib/storage/file.js consumer)
    walEnabled
};

/**
 * Adjust lock timeout settings
 * @param {object} options - Lock configuration
 * @param {number} options.maxAttempts - Max retry attempts
 * @param {number} options.baseBackoffMs - Base backoff in ms
 * @param {number} options.maxBackoffMs - Max backoff in ms
 */
function setLockOptions(options = {}) {
    try {
        const lock = require('./brain-lock');
        if (lock && lock.BRAIN_LOCK_CONFIG) {
            if (typeof options.maxAttempts === 'number') {
                lock.BRAIN_LOCK_CONFIG.MAX_ATTEMPTS = options.maxAttempts;
            }
            if (typeof options.baseBackoffMs === 'number') {
                lock.BRAIN_LOCK_CONFIG.BASE_BACKOFF_MS = options.baseBackoffMs;
            }
            if (typeof options.maxBackoffMs === 'number') {
                lock.BRAIN_LOCK_CONFIG.MAX_BACKOFF_MS = options.maxBackoffMs;
            }
            return { success: true, config: lock.BRAIN_LOCK_CONFIG };
        }
    } catch (e) {
        return { success: false, error: e.message };
    }
    return { success: false, error: 'Lock module not available' };
}

module.exports.setLockOptions = setLockOptions;
