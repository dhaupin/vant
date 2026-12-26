const errors = require('./error');
/**
 * Islands (v0.8.6)
 * AI-first lazy-loadable brain components
 * WITH EVENT EMISSIONS - hydration status emits globally
 *
 * Integrates with: brain, search
 * Format: yaml, json, md, txt, ini (via format.js)
 *
 * SECURITY: Recursion guard to prevent infinite island loading
 *
 * MULTI-BRAIN: Loads from brain stack (top to bottom)
 */

const path = require('path');
const _fs = require('fs');
const _sudo = require('./sudo');
const vaf = require('./vaf');
const Storage = require('./storage');
const brain = require('./brain');
const format = require('./format');
const guard = require('./recursion');  // Unified recursion guard

// ==================== MULTI-BRAIN HELPERS ====================

/**
 * Get all brain paths from stack (top to bottom)
 * For multi-brain island loading
 */
function _getStackPaths() {
    // The ACTIVE brain comes first. createIsland() writes through
    // brain.getBrainPath() (which honors VANT_BRAIN and the stack pointer),
    // so a load() that only walked the stack could never see an island it
    // had just created on an active brain outside the stack - create+load
    // returned null on any fresh/VANT_BRAIN-pinned brain.
    const paths = [];
    const seen = new Set();
    const push = (name, p) => {
        if (!p) return;
        const abs = path.resolve(process.cwd(), p);
        if (seen.has(abs)) return;
        seen.add(abs);
        paths.push({ name, path: p });
    };
    try {
        const active = brain.getBrainPath();
        push(path.basename(active), active);
    } catch (e) { /* no active brain: stack only */ }
    const stack = brain.getStack() || ['default'];
    for (const brainName of stack) {
        try {
            const brainInfo = brain.resolveBrainPath(brainName);
            if (brainInfo && brainInfo.path) push(brainName, brainInfo.path);
        } catch (e) {
            // Brain might not exist, skip
        }
    }
    return paths;
}


function _checkRead(userCtx, resource) {
    // (round 27) Two defects lived here. `_getSandbox` is not defined in this
    // module, so ANY scoped read (getAvailable/getSummary with a userCtx)
    // threw a bare ReferenceError instead of a verdict. And the check used
    // the static `sandbox.can()` verdict, which is DENY-BY-DEFAULT until the
    // sandbox is explicitly configured — the round-10 house law is that an
    // untouched stub ALLOWS with one advisory (lib/gate.js). Route both
    // through the shared gate; an explicit deny still refuses typed.
    const gate = require('./gate');
    if (!gate.checkCapability('canRead', { scope: 'islands' }).allowed) {
        throw new errors.VantError('ECAP: read not allowed', { code: errors.CODES.CAPABILITY_NOT_ALLOWED });
    }
    // (round 61) The per-record half used to fall back to
    // `sandbox.rls.checkRead(...).catch(() => {})` when the attached rls had
    // no sync assert. That is a denial swallowed AFTER the read already ran -
    // the read keeps answering island content while the policy that refused it
    // is reduced to an orphaned rejection. A checker that cannot be enforced
    // synchronously is not a checker: refuse typed instead of proceeding.
    // `!userCtx` stays the documented internal-actuator convention (lib/rls
    // assertSync: "no userCtx, no RLS gate").
    if (!userCtx) return;
    const sandbox = gate.getSandbox();
    const rls = sandbox && sandbox.rls;
    if (!rls) return;
    if (typeof rls.assertSync !== 'function') {
        throw new errors.VantError(
            'ECAP: read not allowed - RLS could not be enforced synchronously for ' + resource
            + ' (the attached rls exposes no assertSync); refusing instead of reading past the policy',
            { code: errors.CODES.RLS_DENIED, retryable: false }
        );
    }
    rls.assertSync(userCtx, resource, 'read');
}

// ==================== ISLAND BOUNDARIES (pass 84) ====================
// The boundary policy shape promised island-level RLS (resource key
// `_island:<name>` — same convention lib/rls.js documented) but NOTHING
// consulted it at island load time. Enforcement lives here now:
//   - load()/hydrate()/save() resolve an RLS subject (explicit userCtx,
//     else the current agent's habitat identity, else anonymous) and
//     check it against the boundary policy BEFORE any content moves.
//   - Row-level policy fields apply to island DATA: filter strips fields,
//     mask redacts to '[masked]' (habitat._applyPolicy semantics).
//   - Anonymous (no ctx anywhere) may READ default-policy islands but
//     never WRITE — writes fail closed with E_ISLAND_WRITE_DENIED.
//   - NO policy at all = open island (pre-84 behavior preserved for the
//     60+ existing islands/tests; opt-in via vant habitat policy).
// Denials emit island:denied for the audit trail.

function _resolveRlsContext(options) {
    const o = options || {};
    if (o.userCtx) return o.userCtx;
    try {
        const agents = require('./agents');
        const current = agents.getCurrentAgentId ? agents.getCurrentAgentId() : null;
        if (current && current !== 'default' && agents.agentContext) {
            const ctx = agents.agentContext(current);
            if (ctx) return ctx;
        }
    } catch (e) { /* agents unavailable — fall through to anonymous */ }
    return null;  // anonymous
}

async function _islandBoundaryCheck(name, mode, options) {
    const habitat = require('./habitat');
    if (!habitat.getShared) return true;  // legacy tolerance (no habitat module)
    const h = habitat.getShared();
    if (!h || !h.boundaries) return true;

    const policy = h.boundaries['_island:' + name];
    if (!policy) return true;  // no policy = open island (pre-84 behavior)

    const userCtx = _resolveRlsContext(options);

    // Writes: anonymous is denied outright (fail closed).
    if (mode === 'write' && !userCtx) {
        _emit('island:denied', { name, mode, reason: 'anonymous_write', timestamp: Date.now() });
        throw new errors.VantError('Island write denied: ' + name + ' (no RLS context)', {
            code: 'E_ISLAND_WRITE_DENIED', retryable: false
        });
    }

    const allowed = await h.can(userCtx, '_island:' + name, mode);
    if (!allowed) {
        _emit('island:denied', {
            name, mode,
            userId: userCtx ? (userCtx.userId || userCtx.agentId) : null,
            workspace: userCtx ? userCtx.workspace : null,
            timestamp: Date.now()
        });
        throw new errors.VantError('Island access denied: cannot ' + mode + ' ' + name, {
            code: 'RLS_DENIED', retryable: false
        });
    }
    return policy;
}

/**
 * (pass 84) Sync twin of the boundary check for the synchronous save()
 * path. Same policy semantics, without async can(): container isolation +
 * _matches run inline via containerAdmits + the habitat's rule matcher.
 */
function _islandBoundaryCheckSync(name, mode, options) {
    const habitat = require('./habitat');
    if (!habitat.getShared) return true;
    const h = habitat.getShared();
    if (!h || !h.boundaries) return true;

    const policy = h.boundaries['_island:' + name];
    if (!policy) return true;

    const userCtx = _resolveRlsContext(options);

    if (mode === 'write' && !userCtx) {
        _emit('island:denied', { name, mode, reason: 'anonymous_write', timestamp: Date.now() });
        throw new errors.VantError('Island write denied: ' + name + ' (no RLS context)', {
            code: 'E_ISLAND_WRITE_DENIED', retryable: false
        });
    }

    // Sync decision: container isolation first, then rule match — mirroring
    // habitat.can() exactly, minus the async wrapper.
    if (userCtx) {
        if (!h.containerAdmits(userCtx, '_island:' + name)) {
            _emit('island:denied', { name, mode, userId: userCtx.userId || userCtx.agentId, reason: 'container', timestamp: Date.now() });
            throw new errors.VantError('Island access denied: cannot ' + mode + ' ' + name, { code: 'RLS_DENIED', retryable: false });
        }
        const rules = (mode === 'write') ? (policy.writableBy || []) : (policy.readableBy || []);
        if (!h._matches(rules, userCtx)) {
            _emit('island:denied', { name, mode, userId: userCtx.userId || userCtx.agentId, timestamp: Date.now() });
            throw new errors.VantError('Island access denied: cannot ' + mode + ' ' + name, { code: 'RLS_DENIED', retryable: false });
        }
    } else {
        // Anonymous reads still honor explicit rules when the policy is
        // stricter than public.
        const rules = (mode === 'write') ? (policy.writableBy || []) : (policy.readableBy || []);
        if (!h._matches(rules, {})) {
            _emit('island:denied', { name, mode, reason: 'anonymous', timestamp: Date.now() });
            throw new errors.VantError('Island access denied: cannot ' + mode + ' ' + name, { code: 'RLS_DENIED', retryable: false });
        }
    }
    return policy;
}

/**
 * (pass 84) Apply a boundary policy's row-level filter/mask to island
 * DATA before returning it (habitat._applyPolicy semantics).
 */
/**
 * Probe ONE island data source (the `lib/mesh-status.js` `_probe` shape).
 *
 * (round 48) `load()` used to read a store, a runtime module and its state
 * directly, so a source that REFUSES (a corrupt market answers a typed
 * E_MARKET_CORRUPT, a storage read can be capability-denied) threw out of the
 * island and out of any caller that walked several islands — one broken leg
 * took the whole gather down. Every read goes through here now; a caller that
 * asked for `{tolerate:true}` gets an `error` row naming the source and code,
 * and a direct caller still gets the original typed refusal (never a silent
 * null, which would read as "this island has no data").
 *
 * @param {Function} fn - the read
 * @returns {{ok:boolean, value?:*, error?:Error, code?:string|null}}
 */
function _probeRead(fn) {
    try {
        const value = fn();
        if (value === undefined) {
            return { ok: false, error: new Error('island source returned undefined'), code: null };
        }
        return { ok: true, value };
    } catch (e) {
        return { ok: false, error: e, code: (e && e.code) || null };
    }
}

/**
 * Build the refused row for a source that threw.
 * `tolerate` decides between the two honest answers: a gather gets the row,
 * a direct call gets the refusal it can catch by code.
 */
function _sourceRefused(name, source, read, options, type) {
    const err = read.error;
    const message = err && err.message ? err.message : String(err);
    const code = read.code || (err && err.code) || null;
    if (!options || options.tolerate !== true) throw err;
    return {
        name,
        type: type || (source === 'runtime' ? 'runtime' : (source === 'corpus' ? 'static' : 'lazy')),
        source,
        refused: true,
        code,
        error: message,
        data: null
    };
}

/**
 * The additive verdict `status()` reports when a source refuses: the island
 * still exists, but "not populated" would be a claim it cannot make.
 */
function _statusRefusal(read) {
    const err = read.error;
    return {
        populated: false,
        refused: true,
        code: read.code || (err && err.code) || null,
        error: err && err.message ? err.message : String(err)
    };
}

function _islandApplyPolicy(data, policy) {
    if (data === null || data === undefined) return data;
    if (!policy) return data;
    const habitat = require('./habitat');
    if (!policy.filter && !policy.mask) return data;
    try {
        return habitat.getShared()._applyPolicy(data, policy);
    } catch (e) {
        return data;  // habitat unavailable — return raw (policy was informational)
    }
}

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

// Static corpus-based islands load from brain router
// Lazy islands use storage for dynamic data
let _islands = null;

const DEFAULT_ISLANDS = {
    // Static: loaded from brain corpus
    identity: { name: 'Identity', type: 'static', source: 'corpus', triggers: [] },
    learnings: { name: 'Learnings', type: 'static', source: 'corpus', triggers: [] },
    decisions: { name: 'Decisions', type: 'static', source: 'corpus', triggers: [] },
    // Lazy: dynamic data in storage
    github: { name: 'GitHub', type: 'lazy', source: 'storage', triggers: ['github', 'pr', 'issue', 'push', 'repo', 'commit', 'branch'] },
    gitlab: { name: 'GitLab', type: 'lazy', source: 'storage', triggers: ['gitlab', 'merge', 'mr'] },
    bitbucket: { name: 'Bitbucket', type: 'lazy', triggers: ['bitbucket'] },
    linear: { name: 'Linear', type: 'lazy', triggers: ['linear', 'project', 'issue', 'tracker'] },
    // v0.8.6: Trust & Market
    trust: { name: 'Trust', type: 'lazy', source: 'runtime', triggers: ['trust', 'reputation', 'score'] },
    market: { name: 'Market', type: 'lazy', source: 'runtime', triggers: ['market', 'trade', 'listing', 'bid'] },
    evolution: { name: 'Evolution', type: 'lazy', source: 'runtime', triggers: ['evolution', 'session', 'insight', 'learning'] }
};

// ==================== ISLAND TAXONOMY (vant#625) ====================
//
// An island DEFINITION is brain data: the manifest is a file the brain owns,
// and a shared or imported brain brings its own. `source` decides which branch
// load() takes, and the runtime branch used to be a ternary chain
// (`name === 'trust' ? './trust' : name === 'market' ? './market' : null`), so a
// definition that named a module had no rule to meet - it fell through to
// `null`. Measured before this table existed: a manifest declaring
// `{"weird": {source: 'module'}}` loaded as `null`, and a `{source: 'runtime'}`
// name outside the chain loaded as `null` too. A data-driven branch answered
// "no data" for a value nobody had validated.
//
// The rule now: a definition may declare one of these sources, or NO source
// at all. No source is a declared slot with nothing wired - `bitbucket`,
// `linear` and the historical `evolution` load as null, which callers and the
// docs rely on, so an absent source is not an error. An UNKNOWN source, or a
// runtime island outside RUNTIME_ISLANDS, refuses typed.
//
// The runtime table is the allow-list: a module path is never read from a
// definition, only from this frozen map.
const ISLAND_SOURCES = Object.freeze(['corpus', 'storage', 'runtime']);

/**
 * The runtime allow-list. `module` is the ONLY place an island name becomes a
 * module path; `read` names the reader it exposes.
 *
 * `evolution` is declared in DEFAULT_ISLANDS but has no module. It stays a
 * listed slot that loads `null` (the pre-#625 behaviour) rather than an
 * unlisted name the taxonomy would refuse - the two states are different, and
 * only the listed one is intended.
 */
const RUNTIME_ISLANDS = Object.freeze({
    trust: Object.freeze({ module: './trust', read: 'export' }),
    market: Object.freeze({ module: './market', read: 'stats' }),
    evolution: Object.freeze({ module: null, read: null })
});

/**
 * Grade a definition's declared source. Answers a verdict and never throws, so
 * load() can name its refusal and a caller can ask without a try.
 * @param {string} name - the island name (a manifest key)
 * @param {object|undefined} def - the definition
 * @returns {{ok: boolean, code: string|null, message: string|null}}
 */
function islandTaxonomy(name, def) {
    const source = def ? def.source : undefined;
    if (source === undefined || source === null) return { ok: true, code: null, message: null };
    if (typeof source !== 'string' || !ISLAND_SOURCES.includes(source)) {
        return {
            ok: false,
            code: 'E_ISLAND_SOURCE_UNKNOWN',
            message: 'Island ' + JSON.stringify(name) + ' declares an unknown source '
                + JSON.stringify(source) + '; the allowed sources are ' + ISLAND_SOURCES.join(', ')
        };
    }
    if (source === 'runtime' && !Object.prototype.hasOwnProperty.call(RUNTIME_ISLANDS, name)) {
        return {
            ok: false,
            code: 'E_ISLAND_RUNTIME_UNKNOWN',
            message: 'Island ' + JSON.stringify(name) + ' declares source "runtime" but is not on the '
                + 'runtime allow-list (' + Object.keys(RUNTIME_ISLANDS).join(', ') + ')'
        };
    }
    return { ok: true, code: null, message: null };
}

// ==================== MANIFEST CACHE (2026-12-04) ====================
//
// This cache used to be DEFAULTS ONLY: seeded once, never read the brain's
// manifest, and it aliased DEFAULT_ISLANDS (so create/delete mutated the
// module's own default table). Every sync surface therefore answered about a
// table that had nothing to do with the install - `vant islands list` printed
// the ten defaults while `getManifest()` fetched the real file and threw it
// away - and the first MUTATION wrote that defaults-only object over the
// on-disk manifest. Measured: a manifest declaring `custom` came back as the
// ten defaults after `enableIsland('identity')`, i.e. a plain enable destroyed
// every island the brain had declared.
//
// The cache now READS the manifest (the same two candidate paths the async
// loader uses), keeps a named `_state`, and a manifest it could not read is
// never overwritten (see _manifestWritable). `_state`/`_reason` are internal:
// they never reach the file (see _manifestPayload).
let _manifestCache = null;

/** Both candidate manifest paths, private home first (see _manifestWritePath). */
function _manifestCandidates() {
    const out = [];
    try { out.push(_manifestWritePath()); } catch (e) { /* no brain: private root only */ }
    try {
        const brainPath = brain.getBrainPath();
        if (brainPath) out.push(path.join(path.dirname(path.resolve(brainPath)), MANIFEST_FILE));
    } catch (e) { /* no active brain: nothing else to try */ }
    if (!out.length) out.push(path.join(path.resolve(_islandsModelRoot, 'private'), MANIFEST_FILE));
    return out.filter((p, i) => out.indexOf(p) === i);
}

/**
 * Read the manifest without awaiting. Returns { state, raw, reason }:
 * loaded (raw is the text), absent, unreadable (EACCES/EISDIR/...), corrupt.
 * A read failure is NOT an absence - that is the whole point of the state.
 */
function _readManifestRaw() {
    let reason = null;
    const store = _getStore();
    for (const cand of _manifestCandidates()) {
        const rel = _modelsRel(cand);
        try {
            const content = store.read(rel);
            if (content === null || content === undefined) {
                // (round 185) read() answers null for a directory (round 183),
                // which is NOT the same fact as "no manifest": a path that
                // exists and answers no content is unreadable, so the write
                // must refuse rather than replace it.
                let exists = false;
                try { exists = !!(store.has && store.has(rel)); } catch (_e) { exists = false; }
                if (exists) {
                    return { state: 'unreadable', raw: null, reason: 'manifest path exists but answered no content' };
                }
                continue;
            }
            return { state: 'loaded', raw: content, reason: null };
        } catch (e) {
            reason = reason || e.message;
        }
    }
    return reason ? { state: 'unreadable', raw: null, reason } : { state: 'absent', raw: null, reason: null };
}

function _parseManifestRaw(read) {
    if (read.state !== 'loaded') return read;
    try {
        const parsed = JSON.parse(read.raw);
        const shape = _manifestShape(parsed);
        if (shape) return { state: 'corrupt', raw: read.raw, reason: shape };
        return { state: 'loaded', raw: read.raw, data: parsed, reason: null };
    } catch (e) {
        return { state: 'corrupt', raw: read.raw, reason: e.message };
    }
}

/**
 * (round 36) ISLAND DEFINITIONS ARE SCOPED BY BRAIN.
 *
 * The registry is ONE shell-wide manifest (`models/private/islands.json`), so
 * every brain in an install used to see every definition — a brain's private
 * island appeared in another brain's `getAvailable()`, `findTriggers()` and
 * `load()`, and `vant islands list` could not tell them apart. There is no
 * per-brain file here (one manifest is the documented format), so the SCOPE
 * rides the definition:
 *
 *   { name, type, source, triggers, brain: 'alpha' }   <- alpha's own
 *   { name, type, source, triggers }                   <- shared by every brain
 *
 * `scope` is accepted as an alias so callers can write either word. A scope of
 * '*' means shared. Absent = shared, which is why every existing manifest and
 * every DEFAULT_ISLANDS entry keeps its exact old behaviour.
 *
 * VISIBILITY IS NOT EXISTENCE: a scoped island another brain owns is answered
 * as ABSENT (`null` / omitted), never as a refusal that names it, matching the
 * "scoped means unseen" rule lib/scope.js documents for ledgers.
 *
 * The PERSISTED view is never filtered — filtering `m.islands` before a write
 * would delete every other brain's definitions. Only the READ-facing views
 * (`getManifest`, `getAvailable`, `findTriggers`, `getIsland`, `load`, `status`)
 * filter, and every scoped write refuses a definition it cannot see.
 */
function _activeBrainName() {
    try {
        const p = brain.getBrainPath();
        return p ? path.basename(path.resolve(process.cwd(), p)) : null;
    } catch (e) {
        return null;
    }
}

/** The brain a definition belongs to, or null when it is shared. */
function _islandBrainScope(def) {
    if (!def || typeof def !== 'object') return null;
    for (const key of ['brain', 'scope']) {
        const v = def[key];
        if (typeof v === 'string' && v.trim()) return v.trim();
    }
    return null;
}

/** Shared, '*' or this brain's own definition. */
function _islandVisible(def, brainName = _activeBrainName()) {
    const scope = _islandBrainScope(def);
    if (!scope || scope === '*') return true;
    return scope === brainName;
}

/** Own, safe-named island definition lookup. Never consult the prototype chain. */
function _ownIslandDef(table, name) {
    if (!table || typeof table !== 'object' || Array.isArray(table)) return null;
    if (!vafSafeName(name)) return null;
    if (!Object.prototype.hasOwnProperty.call(table, name)) return null;
    const def = table[name];
    return (def && typeof def === 'object' && !Array.isArray(def)) ? def : null;
}

/** Copy safe-named island rows into a null-prototype table. */
function _islandTable(...sources) {
    const out = Object.create(null);
    for (const source of sources) {
        if (!source || typeof source !== 'object' || Array.isArray(source)) continue;
        for (const name of Object.keys(source)) {
            if (!vafSafeName(name)) continue;
            const def = source[name];
            if (def && typeof def === 'object' && !Array.isArray(def)) out[name] = { ...def };
        }
    }
    return out;
}

/** A copy of the manifest table holding only what the active brain may see. */
function _visibleIslandMap(islands, brainName = _activeBrainName()) {
    const out = Object.create(null);
    for (const name of Object.keys(islands || {})) {
        const def = _ownIslandDef(islands, name);
        if (def && _islandVisible(def, brainName)) out[name] = def;
    }
    return out;
}

/** Cheap change stamp so a long-lived process cannot clobber another's write. */
function _manifestFileStamp() {
    for (const cand of _manifestCandidates()) {
        try {
            const st = _fs.statSync(cand);
            return st.mtimeMs + ':' + st.size;
        } catch (e) { /* absent or unreadable: try the next candidate */ }
    }
    return 'absent';
}

function _getManifestSync() {
    if (_manifestCache && _manifestCache._stamp === _manifestFileStamp()) return _manifestCache;
    const read = _parseManifestRaw(_readManifestRaw());
    const file = (read.state === 'loaded' && read.data) || {};
    _manifestCache = {
        version: file.version || '1.0',
        // A COPY: DEFAULT_ISLANDS is the module's own table and used to be
        // mutated through this cache (create/delete edited the defaults).
        // The PERSISTED table stays whole here: _saveManifestSync writes this
        // object back, and a filtered map would delete other brains' rows.
        islands: _islandTable(DEFAULT_ISLANDS, file.islands),
        loaded: Array.isArray(file.loaded) ? file.loaded : [],
        hydrated: Array.isArray(file.hydrated) ? file.hydrated : [],
        _state: read.state,
        _reason: read.reason || null,
        _stamp: _manifestFileStamp()
    };
    return _manifestCache;
}

/** The cache, after refusing to build on a manifest that could not be read. */
function _mutableManifestSync() {
    const m = _getManifestSync();
    _manifestWritable(m);
    return m;
}

/**
 * A manifest we could not read must never be replaced: the file is the only
 * copy of what the brain declared, so a corrupt body is recoverable by hand and
 * gone forever if we write over it. Writes refuse with a named error; reads keep
 * answering from defaults so nothing stops LOADING over a broken manifest.
 */
function _manifestWritable(m) {
    const state = (m && m._state) || 'absent';
    if (state === 'corrupt' || state === 'unreadable') {
        throw new errors.VantError(
            'islands: the islands manifest could not be read (' + state +
            (m && m._reason ? ': ' + m._reason : '') + '); refusing to overwrite it. ' +
            'Repair or move the file aside first.',
            { code: 'E_ISLAND_MANIFEST_UNREADABLE', retryable: false });
    }
}

/** The manifest as it goes to disk: internal state keys never persist. */
function _manifestPayload(m) {
    return {
        version: m.version || '1.0',
        islands: m.islands,
        loaded: m.loaded || [],
        hydrated: m.hydrated || []
    };
}

/** Sync manifest write (save()/create/enable/disable/dehydrate are sync). */
function _saveManifestSync(m) {
    _manifestWritable(m);
    _getStore().write(_modelsRel(_manifestWritePath()), JSON.stringify(_manifestPayload(m), null, 2));
    _manifestCache = null;  // next read re-reads the file we just wrote
}

const MANIFEST_FILE = 'islands.json';

// (storage migration) Manifest and static-island brain files route through the
// shared models FileStorage (containment/symlink/VAF/atomic-write). Islands
// follow the CURRENT brain (getBrainPath() resolves per call), so like
// succession/audit the store is models-rooted and paths are made
// store-relative per call - pushBrain() semantics stay intact.
// CWD-anchored like the brain runtime (see lib/brain.js _brainModelsRoot):
// package-anchoring computed '../' escapes out of the store base in any
// installed project and the containment check blocked them ('Path blocked').
const _islandsModelRoot = path.resolve(process.cwd(), 'models');
let _islandsStore = null;
function _getStore() {
    if (!_islandsStore) {
        _islandsStore = new Storage.FileStorage({ basePath: _islandsModelRoot });
    }
    return _islandsStore;
}
function _modelsRel(...segs) {
    return path.relative(_islandsModelRoot, path.join(...segs));
}

// Island names become brain-file path segments - restrict to safe charset
// (complements vaf.check's type/length check with traversal/charset safety)
function vafSafeName(name) {
    return typeof name === 'string' && name.length > 0 && name.length <= 50
        && /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(name)
        && !name.includes('..');
}

/**
 * Load manifest from file if exists (format.js - supports all 4)
 */
/**
 * The manifest's ONE write home is the PRIVATE side (`models/private/
 * islands.json`).
 *
 * (islands-write-target) The path used to be `dirname(brain.getBrainPath())`,
 * so whenever the router resolved a PUBLIC brain - a fresh clone that has no
 * private brain yet, or a session in public mode - create/enable/disable wrote
 * `models/public/islands.json`: the shipped OS template, one install/update
 * away from being overwritten and a dirty checkout in the meantime (a repo
 * suite left exactly that file behind). Same class and same ruling as
 * saveBrainConfig's public->private redirect: a RUNTIME WRITE never targets
 * the public root. READS keep the legacy public fallback below, so nothing
 * that exists today stops loading.
 */
function _manifestWritePath() {
    const dir = path.resolve(path.dirname(path.resolve(brain.getBrainPath())));
    const privateRoot = path.resolve(_islandsModelRoot, 'private');
    return (dir === privateRoot || dir.startsWith(privateRoot + path.sep))
        ? path.join(dir, MANIFEST_FILE)
        : path.join(privateRoot, MANIFEST_FILE);
}

/**
 * What a manifest body must look like. Returning a reason means "not a
 * manifest". (2026-12-04) The lenient parse made this necessary: `{broken` is
 * valid YAML as a map, so format.parse answered a data object, the corrupt file
 * read as LOADED and the write guard never fired.
 */
function _manifestShape(data) {
    if (!data || typeof data !== 'object' || Array.isArray(data)) return 'manifest is not an object';
    if (!data.islands || typeof data.islands !== 'object' || Array.isArray(data.islands)) {
        return 'manifest has no islands map';
    }
    return null;
}

/** Parse manifest text through format.js (json today; md/yaml tolerated). */
async function _parseManifestText(raw) {
    try {
        const result = await format.parse(raw, { format: 'json' });
        const data = result && result.data;
        const shape = _manifestShape(data);
        if (shape) return { state: 'corrupt', reason: shape };
        return { state: 'loaded', data, reason: null };
    } catch (e) {
        return { state: 'corrupt', reason: e.message };
    }
}

async function _loadManifestFile() {
    const read = _readManifestRaw();
    if (read.state !== 'loaded') return read;
    const parsed = await _parseManifestText(read.raw);
    return { state: parsed.state, data: parsed.data, reason: parsed.reason, raw: read.raw };
}

/**
 * Save manifest to file (format.js - auto-serialize)
 */
async function _saveManifestFile(m) {
    _saveManifestSync(m);
}

/**
 * Get islands manifest (async - uses format.js)
 *
 * (2026-12-04) A manifest that could not be read falls back to defaults for
 * READS - an install must still load - but it says so (`degraded`,
 * `manifestState`, `manifestReason`) instead of looking like a brain with no
 * islands, and every write refuses rather than replacing it.
 */
async function getManifest() {
    const file = await _loadManifestFile();
    if (file.state === 'loaded' && file.data && file.data.islands) {
        return {
            version: file.data.version || '1.0',
            islands: _visibleIslandMap(_islandTable(DEFAULT_ISLANDS, file.data.islands)),
            loaded: Array.isArray(file.data.loaded) ? file.data.loaded : [],
            hydrated: Array.isArray(file.data.hydrated) ? file.data.hydrated : [],
            manifestState: 'loaded',
            degraded: false,
            manifestReason: null
        };
    }
    const m = _getManifestSync();
    return {
        version: m.version,
        islands: _visibleIslandMap(m.islands),
        loaded: m.loaded,
        hydrated: m.hydrated,
        manifestState: file.state,
        degraded: file.state === 'corrupt' || file.state === 'unreadable',
        manifestReason: file.reason || null
    };
}

/**
 * Save manifest (async - uses format.js)
 */
async function saveManifest(m) {
    _saveManifestSync(m);
}

/**
 * Load island by name
 * Routes based on island type:
 * - 'static' (source: corpus): loads from brain router
 * - 'lazy' (source: storage): loads from storage
 * @param {string} name - Island name
 * @returns {Promise<Object|null>} Island data
 */
async function load(name, options = {}) {
    // Recursion guard: prevent infinite island loading loops
    const depthCheck = guard.check('island:' + name);
    if (!depthCheck.allowed) {
        throw new errors.VantError('Island recursion exceeded', { code: errors.CODES.BRAIN_LOAD_FAIL });
    }

    vaf.check(name, { type: 'string', maxLength: 50 });

    try {
        if (!vafSafeName(name)) {
            throw new errors.VantError('Invalid island name', {
                code: errors.CODES.VAF_INPUT_INVALID, retryable: false
            });
        }
        // (pass 84) Boundary enforcement BEFORE any content moves. Islands
        // with a habitat boundary policy (_island:<name>) are RLS-gated;
        // policy-less islands stay open (pre-84 behavior).
        const boundaryPolicy = await _islandBoundaryCheck(name, 'read', options);

        const m = await getManifest();  // FIX: getManifest is async - was missing await
        const def = _ownIslandDef(m.islands, name);

        // (2026-12-04) `enabled` was written by enableIsland/disableIsland and
        // read by NOTHING: a disabled island still loaded. A switched-off island
        // is a refusal, not an absence - null here would read as "no data yet".
        if (def && def.enabled === false) {
            throw new errors.VantError('Island is disabled: ' + name, {
                code: 'E_ISLAND_DISABLED', retryable: false
            });
        }

        // (vant#625) The definition's `source` is brain data. Grade it before
        // any branch reads it: an unknown source, or a runtime island outside
        // the allow-list, is a typed refusal instead of a silent null. An
        // ABSENT source stays a declared slot (loads null, as before).
        const taxonomy = islandTaxonomy(name, def);
        if (!taxonomy.ok) {
            throw new errors.VantError(taxonomy.message, { code: taxonomy.code, retryable: false });
        }

        // Static islands: load from brain corpus (multi-brain: try stack)
        if (def?.type === 'static' || def?.source === 'corpus') {
            // If specific brain requested, use that brain's path
            // (storage migration: raw brain-file text through the store -
            // fixes the old contract bug where the format.parse wrapper object
            // was returned as `content`; consumers expect a string per the
            // islands.load() contract)
            if (options.brain) {
                const brainInfo = brain.resolveBrainPath(options.brain);
                if (brainInfo) {
                    const read = _probeRead(() => _getStore().read(_modelsRel(brainInfo.path, name + '.md')));
                    if (!read.ok) return _sourceRefused(name, 'corpus', read, options);
                    if (read.value !== null) {
                        return { name, content: read.value, source: options.brain, type: 'corpus' };
                    }
                }
                return null;
            }

            // Otherwise try each brain in stack (top to bottom)
            const stackPaths = _getStackPaths();
            for (const { name: brainName, path: brainPath } of stackPaths) {
                const read = _probeRead(() => _getStore().read(_modelsRel(brainPath, name + '.md')));
                if (!read.ok) return _sourceRefused(name, 'corpus', read, options);
                if (read.value !== null) {
                    // (pass 84) Row-level filter/mask applies to data islands;
                    // corpus content is a string and passes through untouched.
                    return { name, content: read.value, source: brainName, type: 'corpus' };
                }
            }
            return null;
        }

        // Lazy islands: use storage
        if (def?.source === 'storage') {
            const read = _probeRead(() => {
                const island = _islands || Storage.get('island');
                return island.get(name);
            });
            if (!read.ok) return _sourceRefused(name, 'storage', read, options);
            if (read.value && !read.value.error) return _islandApplyPolicy(read.value, boundaryPolicy);
        }

        // Runtime islands: load from runtime modules (trust, market). A module
        // that refuses (round 47's E_MARKET_CORRUPT) is a refusal, not an
        // absence and not a crash for whoever walked several islands.
        if (def?.source === 'runtime') {
            // (vant#625) The module comes from the frozen allow-list, never
            // from the definition. A listed slot with no module (`evolution`)
            // is a declared absence and answers null, as it always has.
            const entry = Object.prototype.hasOwnProperty.call(RUNTIME_ISLANDS, name)
                ? RUNTIME_ISLANDS[name] : null;
            if (entry && entry.module) {
                const read = _probeRead(() => {
                    const mod = require(entry.module);
                    const value = entry.read === 'export' ? mod.export() : mod.stats();
                    return { mod, value };
                });
                if (!read.ok) return _sourceRefused(name, 'runtime', read, options, 'runtime');
                return {
                    name,
                    type: 'runtime',
                    module: read.value.mod,
                    data: _islandApplyPolicy(read.value.value, boundaryPolicy)
                };
            }
            return null;
        }

        return null;
    } finally {
        // Release recursion guard
        guard.release('island:' + name);
    }
}

/**
 * (round 54) A load answer that can say WHY there is no data.
 *
 * load() answers null for three different situations - an unknown island, a
 * known island with no content yet, and a source that answered nothing - so a
 * caller printed "Loaded <name>: empty" for a name that does not exist (the
 * corruption/denial-read-as-absence class). This wrapper keeps load()'s
 * contract for every existing caller and asks status() which null it got.
 *
 * @param {string} name
 * @param {object} [options]
 * @returns {Promise<{name: string, found: boolean, data: object|null,
 *   reason: 'not_found'|'empty'|'refused'|null, code: string|null,
 *   populated: boolean}>}
 */
async function loadVerdict(name, options = {}) {
    const data = await load(name, options);
    if (data) {
        if (data.refused === true) {
            return { name, found: true, data, reason: 'refused', code: data.code || null, populated: false };
        }
        return { name, found: true, data, reason: null, code: null, populated: true };
    }
    let info = null;
    try { info = await status(name); } catch (e) { info = null; }
    if (!info || info.exists !== true) {
        return { name, found: false, data: null, reason: 'not_found', code: 'E_ISLAND_NOT_FOUND', populated: false };
    }
    return { name, found: true, data: null, reason: 'empty', code: null, populated: info.populated === true };
}

/**
 * Honest status of an island.
 *
 * Historically load() returned null for THREE different situations: unknown
 * island, known lazy island that was never populated, and no corpus file.
 * Consumers couldn't tell "wired feature with no data yet" apart from
 * "nothing exists here". status() distinguishes them.
 *
 * @param {string} name - Island name
 * @returns {Promise<Object>} { name, exists, type, source, populated }
 */
async function status(name) {
    vaf.check(name, { type: 'string', maxLength: 50 });

    const m = await getManifest();
    const def = _ownIslandDef(m.islands, name);

    if (!def) {
        return { name, exists: false, populated: false };
    }

    const info = {
        name,
        exists: true,
        type: def.type || null,
        source: def.source || null,
        enabled: def.enabled !== false,
        populated: false
    };

    if (def.type === 'static' || def.source === 'corpus') {
        const stackPaths = _getStackPaths();
        const read = _probeRead(() => stackPaths.some(({ path: brainPath }) =>
            _getStore().has(_modelsRel(brainPath, name + '.md'))));
        if (read.ok) info.populated = read.value;
        else Object.assign(info, _statusRefusal(read));
    } else if (def.source === 'storage') {
        const read = _probeRead(() => {
            const island = _islands || Storage.get('island');
            return island.get(name);
        });
        if (read.ok) info.populated = !!(read.value && !read.value.error);
        else Object.assign(info, _statusRefusal(read));
    } else if (def.source === 'runtime') {
        // Runtime islands read live module state - always available
        info.populated = true;
    }

    return info;
}

/**
 * Save island data
 * @param {string} name - Island name
 * @param {Object} data - Island data
 */
function save(name, data, options = {}) {
    vaf.check(name, { type: 'string', maxLength: 50 });

    // (2026-12-04) A manifest we could not read is never overwritten, and the
    // manifest write is SYNC now: save() used to fire-and-forget saveManifest(),
    // so a manifest that failed to write left the island data on disk with the
    // process reporting success.
    const m = _mutableManifestSync();
    const def = _ownIslandDef(m.islands, name);
    if (!def || !_islandVisible(def)) {
        throw new errors.VantError('Unknown island', { code: errors.CODES.VAF_INPUT_INVALID });
    }

    // (pass 84) Boundary enforcement on writes: a policy'd island refuses
    // anonymous writers outright and checks writableBy for identified ones.
    _islandBoundaryCheckSync(name, 'write', options);

    // Use island storage. (pass 84 FIX) IslandStorage's API is get/set —
    // save() called island.write(...) which NEVER existed, so every
    // storage-island save threw TypeError since inception (forum.js's
    // island-save silently swallowed it). Use set() with a JSON payload
    // (IslandStorage.set writes JSON via writeJson).
    const island = _islands || Storage.get('island');
    island.set(name, data);

    if (!m.loaded.includes(name)) {
        m.loaded.push(name);
    }
    _saveManifestSync(m);
}

/**
 * Hydrate island (load into memory)
 * @param {string} name - Island name
 */
async function hydrate(name, options = {}) {
    // (pass 84) hydrate passes options through so load()'s boundary check
    // sees the caller's RLS context (or resolves the current agent's).
    const data = await load(name, options);
    if (data && data.refused) {
        // (round 48) A source that REFUSED is not a hydrated island: say why,
        // hand the reason to a gather's sink, and never record it in the
        // manifest (which would report a corrupt island as loaded).
        const reason = {
            name,
            source: data.source || null,
            code: data.code || null,
            error: data.error || null
        };
        _emit('island:hydrate:failed', {
            ...reason,
            timestamp: Date.now()
        });
        if (Array.isArray(options.errors)) options.errors.push(reason);
        return null;
    }
    if (!data) {
        _emit('island:hydrate:failed', { name, timestamp: Date.now() });
        return null;
    }

    const m = _mutableManifestSync();
    if (!m.hydrated.includes(name)) {
        m.hydrated.push(name);
    }
    await saveManifest(m);

    // EVENT: island:hydrated
    _emit('island:hydrated', { name, timestamp: Date.now() });

    return data;
}

/**
 * Dehydrate island (remove from memory)
 * @param {string} name - Island name
 */
function dehydrate(name) {
    const m = _mutableManifestSync();
    const wasThere = m.hydrated.includes(name);
    m.hydrated = m.hydrated.filter(n => n !== name);
    _saveManifestSync(m);

    if (wasThere) {
        // EVENT: island:dehydrated
        _emit('island:dehydrated', { name, timestamp: Date.now() });
    }
}

/**
 * Find islands matching prompt triggers
 * @param {string} prompt - User prompt
 * @returns {Array} Matching island names
 */
function findTriggers(prompt) {
    const p = prompt.toLowerCase();
    const m = _getManifestSync();
    const matches = [];

    for (const [name, island] of Object.entries(_visibleIslandMap(m.islands))) {
        // (2026-12-04) A disabled island must not auto-hydrate: findTriggers is
        // what autoHydrate() walks, so honouring the flag here is what makes
        // disable mean anything for prompt-driven loading.
        if (island.enabled === false) continue;
        if (island.triggers) {
            for (const trigger of island.triggers) {
                if (p.includes(trigger)) {
                    matches.push(name);
                    break;
                }
            }
        }
    }

    return matches;
}

/**
 * Auto-hydrate islands from prompt
 * @param {string} prompt - User prompt
 * @returns {Array} Hydrated island data
 */
async function autoHydrate(prompt, options = {}) {
    const triggers = findTriggers(prompt);
    const hydrated = [];
    const errors = [];
    const skipped = [];

    // (round 48) Per-island verdicts: one island whose source refuses or
    // throws contributes an error row and the rest still hydrate. Before,
    // a single throwing read aborted the whole gather (the boot/auto-hydrate
    // path had nothing to catch it). The return value stays the array of
    // hydrated NAMES so every existing `for (const name of …)` caller keeps
    // working; the verdicts ride along additively.
    for (const name of triggers) {
        try {
            const data = await hydrate(name, { ...(options || {}), tolerate: true, errors });
            if (data) hydrated.push(name);
            else if (!errors.some(e => e.name === name)) skipped.push(name);
        } catch (e) {
            const reason = {
                name,
                source: null,
                code: (e && e.code) || null,
                error: e && e.message ? e.message : String(e)
            };
            errors.push(reason);
            _emit('island:hydrate:failed', { ...reason, timestamp: Date.now() });
        }
    }

    hydrated.errors = errors;
    hydrated.skipped = skipped;
    return hydrated;
}

/**
 * Get currently hydrated islands
 * @returns {Array} Hydrated island names
 */
function getHydrated() {
    return _getManifestSync().hydrated || [];
}

/**
 * Get available islands
 * @returns {Array} Available island objects with {key, name, type}
 */
function getAvailable(userCtx) {
    if (userCtx) _checkRead(userCtx, '_islands:available');

    // Return actual island objects, not just keys
    const manifest = _getManifestSync();
    const visible = _visibleIslandMap(manifest.islands);
    return Object.keys(visible).map(key => ({
        key,
        ...visible[key]
    }));
}

/**
 * Create new island (runtime proper - not CLI workaround)
 * @param {string} name - Island name
 * @param {Object} options - {type, source, triggers}
 * @returns {Object} Created island definition
 */
function createIsland(name, options = {}) {
    // The name becomes a manifest key AND a brain-file path segment, so it is
    // validated before either. It used to reach `name.charAt` raw on a null,
    // and the vaf check lived only inside the static branch - a lazy island
    // could be created under any name at all.
    if (typeof name !== 'string' || !name) {
        throw new errors.VantError('islands.createIsland: an island name is required', {
            code: errors.CODES.VAF_INPUT_INVALID, retryable: false
        });
    }
    if (!vafSafeName(name)) {
        throw new errors.VantError('islands.createIsland: invalid island name ' + JSON.stringify(name), {
            code: errors.CODES.VAF_INPUT_INVALID, retryable: false
        });
    }
    const opts = (options && typeof options === 'object' && !Array.isArray(options)) ? options : {};
    const { type = 'static', source = 'corpus', triggers = [] } = opts;

    const m = _mutableManifestSync();

    // (round 36) A name is unique across the WHOLE manifest (it is also the
    // brain-file segment), so a collision with another brain's scoped island
    // is still a refusal - but it must not read as this brain already having it.
    const existing = _ownIslandDef(m.islands, name);
    if (existing) {
        return { error: _islandVisible(existing)
            ? 'Island already exists: ' + name
            : 'Island name is already in use: ' + name, code: 'E_DUPLICATE' };
    }

    // Add new island to manifest. A caller may pin the definition to a brain
    // ({brain|scope:'alpha'}); absent stays SHARED, the pre-round-36 behaviour.
    const scope = (typeof opts.brain === 'string' && opts.brain.trim())
        ? opts.brain.trim()
        : (typeof opts.scope === 'string' && opts.scope.trim() ? opts.scope.trim() : null);
    m.islands[name] = {
        name: name.charAt(0).toUpperCase() + name.slice(1),
        type,
        source: type === 'static' ? 'corpus' : 'storage',
        triggers: triggers.map(t => t.toLowerCase())
    };
    if (scope) m.islands[name].brain = scope;

    _saveManifestSync(m);

    // Also create brain file for static islands
    if (type === 'static' || source === 'corpus') {
        // (storage migration: name validated - island names become brain-file
        // path segments)
        if (!vafSafeName(name)) {
            throw new errors.VantError('Invalid island name', { code: errors.CODES.VAF_INPUT_INVALID });
        }
        const brainPath = brain.getBrainPath();
        const rel = _modelsRel(brainPath, name + '.md');
        if (!_getStore().has(rel)) {
            // A caller that passes content gets THAT content; the TODO stub is
            // only for a create with nothing to put in it.
            const body = typeof options.content === 'string' && options.content.length
                ? options.content
                : `# ${name}\n\nTODO: Add content for ${name} island.\n`;
            _getStore().write(rel, body);
        }
    }

    const created = { name, type, source, triggers };
    if (scope) created.brain = scope;
    return created;
}

/**
 * Update island triggers
 * @param {string} name - Island name
 * @param {Array} triggers - New triggers
 * @returns {Object} Updated island
 */
function updateTriggers(name, triggers) {
    const m = _mutableManifestSync();
    const def = _ownIslandDef(m.islands, name);

    if (!def || !_islandVisible(def)) {
        return { error: 'Island not found: ' + name, code: 'E_ISLAND_NOT_FOUND' };
    }

    // A non-array here used to throw a raw TypeError out of .map.
    if (!Array.isArray(triggers)) {
        return { error: 'triggers must be an array of strings: ' + name, code: errors.CODES.VAF_INPUT_INVALID };
    }
    def.triggers = triggers.map(t => String(t).toLowerCase());
    _saveManifestSync(m);

    return { name, triggers };
}

/**
 * Delete island
 * @param {string} name - Island name
 * @returns {Object} Result
 */
function deleteIsland(name) {
    const m = _mutableManifestSync();
    const def = _ownIslandDef(m.islands, name);

    if (!def || !_islandVisible(def)) {
        return { error: 'Island not found: ' + name, code: 'E_ISLAND_NOT_FOUND' };
    }

    delete m.islands[name];
    m.loaded = m.loaded.filter(n => n !== name);
    m.hydrated = m.hydrated.filter(n => n !== name);
    _saveManifestSync(m);

    return { name, deleted: true };
}

/**
 * Enable island
 * @param {string} name - Island name
 * @returns {Object} Result
 */
function enableIsland(name) {
    const m = _mutableManifestSync();
    const def = _ownIslandDef(m.islands, name);

    if (!def || !_islandVisible(def)) {
        return { error: 'Island not found: ' + name, code: 'E_ISLAND_NOT_FOUND' };
    }
    def.enabled = true;
    _saveManifestSync(m);

    return { name, enabled: true };
}

/**
 * Disable island
 * @param {string} name - Island name
 * @returns {Object} Result
 */
function disableIsland(name) {
    const m = _mutableManifestSync();
    const def = _ownIslandDef(m.islands, name);

    if (!def || !_islandVisible(def)) {
        return { error: 'Island not found: ' + name, code: 'E_ISLAND_NOT_FOUND' };
    }
    def.enabled = false;
    _saveManifestSync(m);

    return { name, enabled: false };
}

/**
 * Get island definition
 * @param {string} name - Island name
 * @returns {Object} Island definition
 */
function getIsland(name) {
    if (!vafSafeName(name)) return null;
    const m = _getManifestSync();
    const def = _ownIslandDef(m.islands, name);
    return def && _islandVisible(def) ? def : null;
}

/**
 * Get summary
 */
function getSummary(userCtx) {
    if (userCtx) _checkRead(userCtx, '_islands:summary');

    return {
        name: 'Islands',
        type: 'brain-islands',
        version: '0.8.6',
        enabled: true,
        count: getAvailable().length,
        hydrated: getHydrated().length
    };
}

// ==================== EXPORTS ====================

module.exports = {
    Islands: class {
        constructor() {
            this.loaded = getHydrated();
        }
        getStatus() {
            const m = _getManifestSync();
            const visible = _visibleIslandMap(m.islands);
            const keys = Object.keys(visible);
            return {
                enabled: true,
                count: keys.length,
                disabled: keys.filter((k) => visible[k].enabled === false).length,
                manifestState: m._state
            };
        }
    },

    // Core functions
    load,
    loadVerdict,
    status,
    save,
    hydrate,
    dehydrate,
    findTriggers,
    autoHydrate,
    getHydrated,
    getAvailable,
    getManifest,
    createIsland,
    updateTriggers,
    deleteIsland,
    enableIsland,
    disableIsland,
    getIsland,

    // (vant#625) The taxonomy as data: the allowed sources, the runtime
    // allow-list, and the verdict function. All frozen - a caller may
    // introspect, never edit.
    islandTaxonomy,
    ISLAND_SOURCES,
    RUNTIME_ISLANDS,

    // NEW FUNCTIONS: bulk + utility operations
    bulkCreate(islands) {
        // @param islands: [{name, type, triggers}, ...]
        // (2026-12-04) These counted ATTEMPTS: createIsland answers {error} for
        // an island that already exists (or a bad name), and `created:
        // results.length` reported those as created.
        if (!Array.isArray(islands)) {
            return { created: 0, failed: 0, results: [], error: 'bulkCreate expects an array', code: errors.CODES.VAF_INPUT_INVALID };
        }
        const results = islands.map((opts) => createIsland(opts && opts.name, opts || {}));
        const created = results.filter((r) => r && !r.error).length;
        return { created, failed: results.length - created, results };
    },

    bulkDelete(names) {
        // @param names: ['island1', 'island2', ...]
        if (!Array.isArray(names)) {
            return { deleted: 0, failed: 0, results: [], error: 'bulkDelete expects an array', code: errors.CODES.VAF_INPUT_INVALID };
        }
        const results = names.map((name) => deleteIsland(name));
        const deleted = results.filter((r) => r && !r.error).length;
        return { deleted, failed: results.length - deleted, results };
    },

    exportAll() {
        // Export all islands as JSON
        const m = _getManifestSync();
        return { islands: m.islands, exported: Date.now() };
    },

    importOne(data) {
        // Import single island from JSON: {name, type, triggers, source}
        const { name, type = 'static', triggers = [], source = 'corpus' } = data;
        if (!name) return { error: 'name required', code: errors.CODES.VAF_INPUT_INVALID };
        return createIsland(name, { type, triggers, source });
    },

    findByTrigger(trigger) {
        // Find all islands matching a trigger word
        const all = getAvailable();
        return all.filter(i => i.triggers?.includes(trigger.toLowerCase()));
    },

    // (pass 84) Boundary introspection: which islands are RLS-gated, with
    // what rules? Reads the habitat's shared boundaries.
    listBoundaries() {
        try {
            const habitat = require('./habitat');
            const h = habitat.getShared ? habitat.getShared() : null;
            if (!h || !h.boundaries) return [];
            const out = [];
            for (const [key, policy] of Object.entries(h.boundaries)) {
                if (key.startsWith('_island:')) {
                    out.push({ island: key.slice(8), readableBy: policy.readableBy || [], writableBy: policy.writableBy || [], container: policy.container || 'default' });
                }
            }
            return out;
        } catch (e) {
            return [];
        }
    },

    // (pass 84) exposed for MCP islands_canAccess context resolution
    _resolveRlsContext,

    // Framework hooks
    getSummary,
    getLayerStatus: () => ({ name: 'Islands', type: 'islands', version: require('./version'), enabled: true }),
    isOperationAllowed: () => ({ allowed: true }),
    // (2026-12-04) This answered {enabled:true} and nothing else, from a cache
    // that never read the brain's manifest. It now reports the same counts the
    // class does, plus the manifest state (loaded/absent/corrupt/unreadable).
    getStatus: () => {
        const m = _getManifestSync();
        // (round 36) the status count is the VISIBLE set, not the whole shell
        // registry - a count that includes another brain's scoped islands would
        // describe a table this brain cannot read.
        const visible = _visibleIslandMap(m.islands);
        const keys = Object.keys(visible);
        return {
            enabled: true,
            count: keys.length,
            disabled: keys.filter((k) => visible[k].enabled === false).length,
            manifestState: m._state
        };
    }
};
