/**
 * Tmp - Unified temporary storage for AI-first OS (v0.8.6)
 * WITH EVENT EMISSIONS - temp operations emit globally
 *
 * Provides: workspace, shared, cache
 * SECURITY: Heavy protection layer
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

const fs = require('fs');
const path = require('path');
const _crypto = require('crypto');
const cacheModule = require('./cache');
// 0.8.6 T7: use Cache class directly instead of module-level singleton.
// Architectural goal: brand-new arch with no thin wrappers / aliases. Each
// consumer owns its own Cache instance; the `defaultCache` export in cache.js
// stays only for external backward compat.
const cache = new cacheModule.Cache();
const vaf = require('./vaf');
const sudo = require('./sudo');
const _qos = require('./qos');
const audit = require('./audit');
const errors = require('./error');

// Security: brain-lock lease (F6, pass 107). TmpSpace writes/deletes take the
// authorization lease DIRECTLY. Previously they went through an implicit
// `global._lock` that only bin/tmp.js / shell / sandbox happened to set, so any
// other caller silently skipped the lock (and a missing global read as "no
// lock needed"). Lazy + cached so a mid-cycle partial capture can never pin a
// stub forever (gate.js cached-getter doctrine).
let _brainLock = null;
function _getLock() {
    if (!_brainLock || typeof _brainLock.acquireBrainLock !== 'function') {
        try {
            const candidate = require('./brain-lock');
            if (candidate && typeof candidate.acquireBrainLock === 'function') _brainLock = candidate;
        } catch (e) { /* lock unavailable — put/delete fail closed below */ }
    }
    return _brainLock;
}

// (storage migration) Space files route through the shared models FileStorage
// (containment/symlink/VAF/atomic-write) on top of this class's own full
// security chain (sudo/sandbox/qos/escrow/lock/vaf/audit). Enumeration stays
// on fs (pattern-glob limitation) at anchored paths.
const _tmpModelsRoot = path.resolve(process.cwd(), 'models');

// The two real tmp spaces. `workspace` is the CLI scratch space; `shared` is
// the handoff area for files passed between local tools, agents, and the web.
// Unknown names fail closed instead of silently falling into a shared folder.
const TMP_SPACES = Object.freeze(['workspace', 'shared']);
function _spaceDir(name) {
    if (name === 'workspace') return 'workspace';
    if (name === 'shared') return 'shared';
    throw new errors.VantError('Unknown tmp space "' + String(name) + '" — use workspace or shared', {
        code: errors.CODES.VAF_INPUT_INVALID,
        retryable: false
    });
}

// ==================== TASK CONTEXT ====================
// Current task ID (for sudo + delegation chain)
let _currentTaskId = 'default';

function _getTaskId() {
    return _currentTaskId || 'default';
}

function setTaskId(taskId) {
    _currentTaskId = taskId;
    return { taskId: _currentTaskId };
}

function getTaskId() {
    return _currentTaskId;
}

// ==================== CLASS: TmpSpace ====================
// Unified temporary storage class

class TmpSpace {
    constructor(options = {}) {
        this.name = options.name || 'default';
        this.maxFileSize = options.maxFileSize || (1024 * 1024);  // 1MB default
        this.maxFiles = options.maxFiles || 100;
        this.secured = options.secured !== false;
    }

    // Get path for this space
    // (storage migration: getBrainStorage() returns {basePath, version} - it
    // has NO .path property, so the old expression always fell through to
    // './storage'. Spaces now anchor at the models root, matching
    // BrainStorage.basePath and brain.js's models/tmp-space APIs.)
    _getPath() {
        // VANT_TMP_ROOT pins the space away from the shared models root. Two
        // processes in one tree otherwise share models/tmp-space, so a test
        // that makes the space unusable races every other suite using it.
        const override = process.env.VANT_TMP_ROOT ? path.resolve(process.env.VANT_TMP_ROOT) : null;
        const modelsRoot = override || require('./brain').getBrainStorage?.()?.basePath || _tmpModelsRoot;
        return path.join(modelsRoot, 'tmp-space', _spaceDir(this.name));
    }

    // Shared models-rooted store (per-space instance is fine; containment is
    // basePath-relative, spaces are distinguished by their path). The store
    // and _rel MUST agree with _getPath: a path outside the store's basePath
    // is refused as 'Path blocked', so an override that only moved _getPath
    // made every write fail containment.
    _storeRoot() {
        return process.env.VANT_TMP_ROOT ? path.resolve(process.env.VANT_TMP_ROOT) : _tmpModelsRoot;
    }

    _getStore() {
        if (!this._store) {
            const Storage = require('./storage');
            this._store = new Storage.FileStorage({ basePath: this._storeRoot() });
        }
        return this._store;
    }

    _rel(absolutePath) {
        return path.relative(this._storeRoot(), absolutePath);
    }

    // Check security chain
    _checkPerm(op) {
        const taskId = _getTaskId();

        // Sudo: check permissions
        if (this.secured) {
            const scope = op === 'read' ? 'read' : 'write';
            if (!sudo.can(taskId, scope)) {
                throw new errors.VantError('EPERM: ' + scope + ' not allowed by sudo', { code: errors.CODES.SUDO_RESTRICTED, retryable: false });
            }
        }

        // Sandbox — one policy owner (round 33). This read the STATIC verdict
        // (sb.can('canWrite') is false on an untouched stub), so tmp writes and
        // deletes looked dead on a stock install — the same shape fixed in
        // msg.post (round 27). The house law is that the untouched stub ALLOWS
        // with ONE advisory and only an explicitly configured sandbox refuses.
        // When boot published a global sandbox use THAT instance (it may be a
        // configured non-default); otherwise the gate consults the default.
        const capability = op === 'write' ? 'canWrite'
            : op === 'read' ? 'canRead'
                : op === 'delete' ? 'canDelete' : null;
        if (capability) {
            const sb = global._sandbox;
            const verdict = require('./gate').checkCapability(
                capability,
                sb && typeof sb.can === 'function' ? { scope: 'tmp', sandbox: sb } : { scope: 'tmp' }
            );
            // checkCapability answers { allowed } — never truthy-test the object.
            if (verdict.allowed !== true) {
                if (op === 'write') throw new errors.VantError('EPERM: canWrite not allowed', { code: errors.CODES.STORAGE_WRITE_DENIED, retryable: false });
                if (op === 'read') throw new errors.VantError('EPERM: canRead not allowed', { code: errors.CODES.STORAGE_READ_DENIED, retryable: false });
                throw new errors.VantError('EPERM: canDelete not allowed', { code: errors.CODES.STORAGE_DELETE_DENIED, retryable: false });
            }
        }

        // QoS
        const qosMod = global._qos;
        if (qosMod?.canProceed && !qosMod.canProceed(`tmp:${this.name}:${op}`)) {
            throw new errors.VantError('E429: rate limited', { code: errors.CODES.RATE_LIMIT_EXCEEDED, retryable: true });
        }

        // Escrow
        const esc = global._escrow;
        const budget = esc?.reserve?.(`tmp:${this.name}`, 1) || 1;
        if (budget <= 0) throw new errors.VantError('EBUDGET: insufficient', { code: errors.CODES.BUDGET_INSUFFICIENT, retryable: false });

        return budget;
    }

    // Ensure directory exists
    _ensure() {
        const dir = this._getPath();
        if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
        return dir;
    }

    // Check limits
    _checkLimits() {
        const dir = this._getPath();
        if (!fs.existsSync(dir)) return true;
        if (fs.readdirSync(dir).length >= this.maxFiles) {
            throw new errors.VantError('ELIMIT: max files reached', { code: errors.CODES.STORAGE_LIMIT_EXCEEDED, retryable: false });
        }
        return true;
    }

    // Sanitize filename
    _sanitize(name) {
        if (!name || typeof name !== 'string') throw new errors.VantError('Invalid name', { code: errors.CODES.VAF_INPUT_INVALID, retryable: false });
        const safe = vaf.sanitize(name);
        if (safe.includes('..') || safe.includes('/') || safe.includes('\\')) {
            throw new errors.VantError('EPATH: path traversal blocked', { code: errors.CODES.VAF_PATH_TRAVERSAL, retryable: false });
        }
        return safe.slice(0, 255);
    }

    // Log audit
    _audit(op, data) {
        try { audit?.log?.({ component: 'tmp', space: this.name, op, data, time: Date.now(), taskId: _getTaskId() }); } catch (e) {}
    }

    // Put file
    async put(name, content) {
        const budget = this._checkPerm('write');
        // Pass-19 lock API fix: acquire() resolves to a TOKEN string and
        // release(id, token) frees it. The old code treated the token as a
        // release function and called it, crashing every put with
        // 'release is not a function' after the write had already landed.
        const lock = _getLock();
        const token = await lock?.acquireBrainLock?.(`tmp:${this.name}:write`);
        if (!token) throw new errors.VantError('ELOCK: could not acquire', { code: errors.CODES.LOCK_ACQUIRE_FAILED, retryable: true });

        try {
            // Validation runs INSIDE the try: a refused name or a full space
            // must still release the lease + escrow budget below (a leaked
            // lease blocks every other lease taker for the whole TTL).
            const safeName = this._sanitize(name);
            this._ensure();
            this._checkLimits();
            if (content.length > this.maxFileSize) throw new errors.VantError('ESIZE: too large', { code: errors.CODES.STORAGE_LIMIT_EXCEEDED, retryable: false });
            const filePath = path.join(this._getPath(), safeName);
            this._getStore().write(this._rel(filePath), content);

            // EVENT: temp file written (audit trail)
            _emit('tmp:written', {
                space: this.name,
                file: safeName,
                size: content.length,
                timestamp: Date.now()
            });

            global._escrow?.release?.(`tmp:${this.name}`, budget);
            await lock?.releaseBrainLock?.(`tmp:${this.name}:write`, token);
            this._audit('put', { name: safeName, size: content.length });
            return { saved: safeName, space: this.name };
        } catch (e) {
            global._escrow?.release?.(`tmp:${this.name}`, budget);
            await lock?.releaseBrainLock?.(`tmp:${this.name}:write`, token);
            throw e;
        }
    }

    // Get file
    async get(name) {
        this._checkPerm('read');
        const safeName = this._sanitize(name);
        const filePath = path.join(this._getPath(), safeName);
        const content = this._getStore().read(this._rel(filePath));
        if (content === null) return { error: 'not found', space: this.name, code: 'NOT_FOUND' };
        this._audit('get', { name: safeName });
        return { name: safeName, content, space: this.name };
    }

    // List files
    async list() {
        this._checkPerm('read');
        const files = fs.existsSync(this._getPath()) ? fs.readdirSync(this._getPath()) : [];
        return { files: files.map(f => ({ name: f })), space: this.name };
    }

    // Delete file
    async delete(name) {
        const budget = this._checkPerm('delete');
        // Same lock API fix as put(): acquire → token, release(id, token).
        const lock = _getLock();
        const token = await lock?.acquireBrainLock?.(`tmp:${this.name}:delete`);
        if (!token) throw new errors.VantError('ELOCK: could not acquire', { code: errors.CODES.LOCK_ACQUIRE_FAILED, retryable: true });

        try {
            // Inside the try, same as put(): a refused name must not leak the lease.
            const safeName = this._sanitize(name);
            const filePath = path.join(this._getPath(), safeName);
            this._getStore().delete(this._rel(filePath));
            this._audit('delete', { name: safeName });
            global._escrow?.release?.(`tmp:${this.name}`, budget);
            await lock?.releaseBrainLock?.(`tmp:${this.name}:delete`, token);
            return { deleted: safeName, space: this.name };
        } catch (e) {
            global._escrow?.release?.(`tmp:${this.name}`, budget);
            await lock?.releaseBrainLock?.(`tmp:${this.name}:delete`, token);
            throw e;
        }
    }

    // Clear space
    // (storage migration: deletes per-entry through the store; the space
    // namespace is flat - names are vaf-sanitized, no slashes - so no
    // recursive rm is needed. Enumeration stays on fs.)
    async clear() {
        this._checkPerm('delete');
        const dir = this._getPath();
        // (round 15) The delete verdicts were discarded, so a refused (or
        // entirely absent) space still answered { cleared: name } and the CLI
        // printed 'Temp files cleaned'. Count what actually left the disk.
        let removed = 0, refused = 0;
        if (fs.existsSync(dir)) {
            for (const f of fs.readdirSync(dir)) {
                if (this._getStore().delete(this._rel(path.join(dir, f)))) removed++;
                else refused++;
            }
        }
        this._audit('clear', { removed, refused });
        return { cleared: this.name, removed, refused };
    }
}

// ==================== MODULE LAYER ====================

// (round 14) The module face answered `{ allowed: true }` for ANY string —
// the exact fail-open verdict shape round 9 fixed in lib/system.js (unknown
// word → ALLOWED, opposite of the house law in lib/guests.js). Tmp's real
// vocabulary is the space API; anything else is refused, never guessed.
const TMP_READ_OPS = new Set(['read', 'get', 'list', 'ls', 'load', 'peek', 'cacheGet', 'cacheget']);
const TMP_WRITE_OPS = new Set(['put', 'write', 'create', 'update', 'delete', 'clear', 'cacheSet', 'cacheset', 'cacheClear', 'cacheclear']);
function _classifyOperation(op) {
    const word = typeof op === 'string' ? op.trim() : '';
    if (TMP_READ_OPS.has(word)) return { allowed: true, mode: 'read', layer: 'Tmp', operation: word };
    if (TMP_WRITE_OPS.has(word)) return { allowed: true, mode: 'write', layer: 'Tmp', operation: word };
    return { allowed: false, mode: null, layer: 'Tmp', operation: word, reason: 'unknown operation word' };
}
// Create unified Tmp instance

const Tmp = {
    // Pre-configured spaces
    _spaces: {},

    // Get or create space
    _getSpace(name) {
        _spaceDir(name);
        if (!this._spaces[name]) {
            this._spaces[name] = new TmpSpace({ name });
        }
        return this._spaces[name];
    },

    // Unified put (space, name, content)
    async put(space, name, content) {
        return this._getSpace(space).put(name, content);
    },

    // Unified get (space, name)
    async get(space, name) {
        return this._getSpace(space).get(name);
    },

    // Unified list (space)
    async list(space) {
        return this._getSpace(space).list();
    },

    // Unified delete (space, name)
    async delete(space, name) {
        return this._getSpace(space).delete(name);
    },

    // Unified clear (space)
    async clear(space) {
        return this._getSpace(space).clear();
    },

    // Task context
    setTaskId,
    getTaskId,
    _getTaskId,

    // Cache
    cacheSet(key, value, ttl) {
        // 0.8.6 T7: return the underlying promise from Cache.set
        // (which uses _withLock). Old code returned a sync stub; now callers
        // can await the actual write completion if they need it.
        const p = cache.set(key, value, { ttl });
        if (p && typeof p.then === 'function') {
            return p.then(() => ({ cached: key }));
        }
        return { cached: key };
    },
    cacheGet(key) {
        const value = cache.get(key);
        return value !== undefined ? { key, value } : { error: 'not found', code: 'NOT_FOUND' };
    },
    cacheClear() {
        cache.clear();
        return { cleared: true };
    },

    // Class for extension
    TmpSpace,

    // Layer info
    getLayerStatus: () => ({
        name: 'Tmp',
        type: 'tmp',
        version: '0.8.6',
        enabled: true,
        secured: true,
        spaces: TMP_SPACES.slice(),
        capabilities: ['put', 'get', 'list', 'delete', 'clear'],
        chain: ['sudo', 'sandbox', 'qos', 'escrow', 'lock', 'vaf', 'audit']
    }),
    getStatus: () => ({ enabled: true, taskId: _getTaskId(), spaces: TMP_SPACES.slice() }),
    isOperationAllowed: (op) => _classifyOperation(op),
    TMP_SPACES
};

module.exports = Tmp;
