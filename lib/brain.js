/**
 * Brain Router v2 (v0.8.6)
 * WITH EVENT EMISSIONS - brain loading/saving emits globally
 *
 * Single source of truth for brain loading with:
 * - Registry: register handlers dynamically
 * - Pipeline: composable chains per brain type
 * - Hooks: beforeLoad, afterLoad, onMiss handlers
 * - Aliases: brain name mappings
 * - Transformers: content transformations on load/save
 * - Lazy middleware: dynamically add to chain
 *
 * All modules should require this, not manage paths themselves.
 *
 * SECURITY: Recursion guard to prevent brain load loops
 */

// ==================== EVENT SYSTEM ====================
// Re-use lazy-loaded _event from brain.js internal state

// Known bootstrap-window circular requires (storage <-> brain <-> vaf/sandbox
// retry loaders) emit Node's 'Accessing non-existent property ... inside
// circular dependency' warning on every CLI run. All cycle accessors here are
// guarded and self-heal post-boot (see _getVaf/_getSandboxMod/_getBrainFileStore),
// so the warning is noise for users. Take over the warning channel: drop only
// that class, reprint every other warning exactly as Node's default printer did.
process.removeAllListeners('warning');
process.on('warning', (w) => {
    const msg = w && w.message || '';
    if (msg.includes('inside circular dependency')) return;
    console.error(`(node:${process.pid}) [${w && w.name || 'Warning'}] ${msg}`);
    if (w && w.stack) console.error(w.stack.split('\n').slice(1).join('\n'));
});

const fs = require('fs');
const primitives = require('./primitives');
require('./sudo');
const errors = require('./error');
const path = require('path');
const guard = require('./recursion');  // Unified recursion guard

// Format handler for multi-format brain files
let _format = null;
function _getFormat() {
    if (!_format) {
        try { _format = require('./format'); } catch (e) {}
    }
    return _format;
}


// Write lock to prevent concurrent writes

// VAF for security validation
let _vaf = null;
function _getVaf() {
    if (!_vaf) {
        try { _vaf = require('./vaf'); } catch (e) {}
    }
    return _vaf;
}

// v0.8.6 fs->storage migration (slices 1-4): state persistence, brain-file
// read/write helpers, tmp-space APIs, sandbox brain handlers, brain-tree
// reads (read/hasBrain/_loadBrain) and existence checks
// (switchBrain/getPublicPath) route through FileStorage
// (containment/symlink/VAF/atomic-write). Directory enumeration stays on fs
// (pattern-glob limitation) with paths anchored to brain roots.
// NOTE: lazily initialized - storage.js itself reads brain.getBrainPath() at
// its module load, so a top-level require here would be circular (see B-3).
// During that window the _bfs* helpers fall back to anchored fs (fixed
// models/<...> paths only); once boot completes every call hits the store.
// Runtime brain root is CWD-anchored ('models/' in the project Vant runs
// in), matching getBrainPath()/getPublicPath() and the seeder in bin/start.js.
// Package-anchoring here made every store read compute '../' escapes out of
// its own base - fine in the vant repo itself (CWD == package), silently
// blocked as VAF_PATH_BLOCKED everywhere else (fresh installs, MCP, agents).
const _brainModelsRoot = path.resolve(process.cwd(), 'models');
let _brainFileStore = null;
function _getBrainFileStore() {
    if (!_brainFileStore) {
        try {
            const Storage = require('./storage');
            if (typeof Storage.FileStorage === 'function') {
                _brainFileStore = new Storage.FileStorage({
                    basePath: _brainModelsRoot
                });
            }
            // else: circular bootstrap window - storage module not fully
            // loaded yet; helpers above fall back to anchored fs until the
            // next call after boot completes.
        } catch (e) {
            // storage unavailable - anchored fs fallback (fixed paths only)
        }
    }
    return _brainFileStore;
}

// Slice 2: tmp-space handler registry. These used getBrainStorage().path which
// is undefined, silently landing in ./storage. Now anchored at models/tmp-space
// via FileStorage. File handoff lives in lib/tmp.js (workspace/shared).
let _tmpSpaceStore = null;
function _getTmpSpaceStore() {
    if (!_tmpSpaceStore) {
        const Storage = require('./storage');
        _tmpSpaceStore = new Storage.FileStorage({
            basePath: path.resolve(process.cwd(), 'models', 'tmp-space')
        });
    }
    return _tmpSpaceStore;
}

// Names that become path segments are validated before interpolation.
function _validBrainSegment(seg) {
    if (typeof seg !== 'string' || !seg || seg.length > 100) return false;
    if (!/^[A-Za-z0-9][A-Za-z0-9._ -]*$/.test(seg)) return false;
    if (seg.includes('..')) return false;
    return true;
}

/**
 * (round 14) THE BRAIN-NAME CANON. Four validators disagreed on what a brain
 * name may be: this module accepted SPACES (and 100 chars), lib/transform
 * rejected spaces, lib/context rejected DOTS, lib/horcrux-census accepted a
 * leading dot or dash, lib/state-store had no length bound. A name accepted
 * at creation and refused by the backup lane is a brain that cannot be saved;
 * a name the census will delete is one the rest of the tree cannot read.
 *
 * Canon = the STRICTEST of the four (lib/transform's payload gate):
 *   [A-Za-z0-9] first, then [A-Za-z0-9._-], max 64 chars, no '..'.
 *
 * `_validBrainSegment` stays LOOSER on purpose and is only for FILE segments
 * inside a brain tree (a legacy file named with a space must stay readable);
 * every brain-NAME site validates with this.
 */
const BRAIN_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
function _validBrainName(name) {
    return typeof name === 'string' && name.length > 0 && name.length <= 64
        && !name.includes('..') && BRAIN_NAME_RE.test(name);
}

// A brain-relative path (a key may carry a subdirectory, e.g. geometry/x.json):
// every segment must be a valid brain segment, and no segment may climb.
function _validBrainRelPath(rel) {
    if (typeof rel !== 'string' || !rel || rel.length > 300) return false;
    if (rel.startsWith('/') || rel.includes('\\') || rel.includes('\0')) return false;
    return rel.split('/').every((seg) => _validBrainSegment(seg));
}

// Slice 4: brain-tree I/O routes through the brain FileStore (containment,
// symlink, VAF, atomic write). _brainRel converts an absolute brain-tree path
// into a store-relative one. Directory enumeration stays on fs (pattern-glob
// limitation, per the prune.js precedent) with paths anchored to brain roots.
//
// CIRCULAR BOOTSTRAP WINDOW: storage.js requires brain.js and calls
// getBrainPath()/getPublicPath() during its own module load, so constructing
// the store there (which needs storage.FileStorage) can deadlock on the
// half-initialized module. During that window these helpers fall back to
// direct fs on the same anchored paths — every fallback call site is a fixed
// models/<...> path, never caller-supplied input.
let _circularWindowWarned = false;
function _warnCircularOnce() {
    if (!_circularWindowWarned) {
        _circularWindowWarned = true;
        console.warn('[brain] storage bootstrap window: fs fallback for fixed brain path');
    }
}
function _bfsRead(relPath) {
    const store = _getBrainFileStore();
    if (store) return store.read(relPath);
    _warnCircularOnce();
    const full = path.resolve(_brainModelsRoot, relPath);
    try { return fs.readFileSync(full, 'utf8'); } catch (e) { return null; }
}
function _bfsReadRaw(relPath) {
    const store = _getBrainFileStore();
    if (store) return store.readRaw(relPath);
    _warnCircularOnce();
    const full = path.resolve(_brainModelsRoot, relPath);
    try { return fs.readFileSync(full, 'utf8'); } catch (e) { return null; }
}
function _bfsHas(relPath) {
    const store = _getBrainFileStore();
    if (store) {
        // (round 31) PATH RESOLUTION MUST NOT REQUIRE READ PERMISSION. This is
        // an existence probe on a models-relative path, used by
        // getPublicPath(), which lib/onboard.js calls at MODULE LOAD. With
        // `canRead:false` configured, store.has() throws STORAGE_READ_DENIED,
        // so `require('./lib/onboard')` itself crashed with an uncaught
        // exception - no caller could handle it, and onboard's own typed gate
        // never got to answer (tests/audit-round10 R10-13 caught it). A
        // refusal here means "cannot prove it exists", which is exactly what
        // an absent path means to a resolver. Content READS still fail closed
        // (_bfsReadRaw is untouched).
        try {
            return store.has(relPath);
        } catch (e) {
            if (e && (e.code === errors.CODES.STORAGE_READ_DENIED ||
                e.code === errors.CODES.CAPABILITY_NOT_ALLOWED ||
                e.code === 'STORAGE_READ_DENIED' || e.code === 'CAPABILITY_NOT_ALLOWED')) {
                return false;
            }
            throw e;
        }
    }
    _warnCircularOnce();
    return fs.existsSync(path.resolve(_brainModelsRoot, relPath));
}
function _bfsWrite(relPath, content) {
    const store = _getBrainFileStore();
    if (store) return store.write(relPath, content);
    _warnCircularOnce();
    // (P2 #27) bootstrap-window fallback — atomic so a crash mid-write can
    // never leave a truncated brain file. atomicWriteFile mkdirs its own dir
    // and needs no storage dep (cycle-safe by construction).
    const full = path.resolve(_brainModelsRoot, relPath);
    require('./primitives').atomicWriteFile(full, content);
    return true;
}
function _brainRel(root, ...segs) {
    return path.relative(_brainModelsRoot, path.join(root, ...segs));
}
let _saveStatePromise = null;

// ==================== (round 20) LOCKED state.json WRITES ====================
// `models/state.json` holds the brain stack, the current pointer and the
// evolution/neuron map, and every writer used to run its own unlocked
// read→merge→write. Two processes that both read before either wrote lost one
// another's rows (measured: two children saving 40 distinct neuron keys each
// landed 43 of 80, both exit 0, no event, no audit row), and a torn file was
// read as "empty" and then overwritten by the caller's merge — the operator's
// lastSession / recentInsights / custom keys gone with no receipt (issue #232
// faults loudly at BOOT; this was the WRITE half).
//
// The house rule for a whole-snapshot write is one cross-process lock around
// read→merge→write (lib/state-store.js persistMerged). This is that seam for
// the GLOBAL state file: it lives at the models root, outside any brain tree,
// so it takes the repo-global lock root (pathForGlobal), not a per-brain one.
function _stateFileLockPath() {
    return require('./lock').pathForGlobal('brain-state', 'state.json');
}

/** Read state.json for a locked write. @returns {{state, corrupt, denied}} */
function _readStateFileForWrite() {
    let content;
    try {
        content = _bfsRead('state.json');
    } catch (e) {
        // A capability/VAF refusal is NOT a torn file: refuse the write, never
        // quarantine a file this process was not allowed to look at.
        return { state: null, corrupt: null, denied: e };
    }
    if (content === null || content === undefined || content === '') {
        return { state: null, corrupt: null, denied: null };
    }
    let parsed;
    try {
        parsed = JSON.parse(content);
    } catch (e) {
        return { state: null, corrupt: 'unparseable JSON (' + e.message + ')', denied: null };
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        return { state: null, corrupt: 'not a JSON object', denied: null };
    }
    return { state: parsed, corrupt: null, denied: null };
}

/**
 * A corrupt state.json is not an empty one. Preserve the only copy (renamed
 * beside it) and say so loudly before a fresh base is used; the alternative is
 * silently replacing the operator's keys with the caller's merge.
 * @returns {string|null} the quarantine path, or null when it could not move
 */
function _quarantineStateFile(reason) {
    const src = path.resolve(_brainModelsRoot, 'state.json');
    const dest = src + '.corrupt-' + Date.now();
    try {
        fs.renameSync(src, dest);
    } catch (e) {
        return null;
    }
    console.error(`[brain] state.json is corrupt at write (${reason}) — preserved as ${path.basename(dest)}; starting a fresh state (previous keys are NOT merged)`);
    try {
        require('./event').emit('brain:state-fault', {
            where: 'state.json corrupt at write',
            offender: String(reason),
            quarantinedAs: path.basename(dest),
            timestamp: Date.now()
        });
    } catch (e) { /* bus never blocks */ }
    return dest;
}

/**
 * The ONE locked read→merge→write for models/state.json. Fails CLOSED: a held
 * lock, an unusable filesystem, a read denial or a torn file never degrades to
 * an unlocked whole-snapshot write.
 *
 * @param {(current: object) => void} mutator - mutate `current` in place
 * @param {string} where - caller name, for the refusal receipt
 * @returns {{ok: true, state: object} | {ok: false, reason: string, detail: string|null}}
 */
function _mergeStateFileLocked(mutator, where) {
    // (vant#656) A tree written by a NEWER binary is read-only to this one.
    // state.json is the file every writer rewrites lossily (the stack, the
    // pointer, the neuron map), so the refusal sits here, before the lock and
    // before the read: nothing is touched, and each caller turns the verdict
    // into its own loud receipt.
    let newer = null;
    try {
        newer = require('./migrations').writeRefusal();
    } catch (e) {
        // A broken guard module must not brick every write; the migration gate
        // still refuses to migrate a newer tree, and health reports the marker.
        newer = null;
    }
    if (newer) {
        return { ok: false, reason: 'layout-downgrade', detail: newer.message, code: newer.code };
    }

    let out;
    try {
        out = require('./lock').withLockSync(_stateFileLockPath(), () => {
            const read = _readStateFileForWrite();
            if (read.denied) {
                return {
                    ok: false,
                    reason: 'read-denied',
                    detail: String((read.denied && read.denied.code) || '') + ': ' + (read.denied && read.denied.message)
                };
            }
            if (read.corrupt && !_quarantineStateFile(read.corrupt)) {
                return { ok: false, reason: 'disk-corrupt', detail: read.corrupt };
            }
            const current = read.state || { neurons: {}, stack: [] };
            if (!current.neurons || typeof current.neurons !== 'object' || Array.isArray(current.neurons)) {
                current.neurons = {};
            }
            mutator(current);
            try {
                _bfsWrite('state.json', JSON.stringify(current, null, 2));
            } catch (e) {
                return { ok: false, reason: 'write-failed', detail: e.message };
            }
            return { ok: true, state: current };
        });
    } catch (e) {
        return { ok: false, reason: 'write-failed', detail: e && e.message };
    }
    if (out && out.aborted) {
        // A lock refusal is a REFUSED write, not a quiet one.
        return { ok: false, reason: out.reason === 'held' ? 'locked' : 'unavailable', detail: String(out.reason || '') };
    }
    if (out && typeof out.ok === 'boolean') return out;
    return { ok: false, reason: 'unavailable', detail: 'the lock body returned no verdict (' + where + ')' };
}

/** Loud, non-throwing receipt for a refused state write. */
function _stateRefused(where, res) {
    console.error(`[brain] state.json write refused in ${where} (${res.reason})` + (res.detail ? ': ' + res.detail : ''));
    try {
        require('./event').emit('brain:state-save-refused', {
            where,
            reason: res.reason,
            detail: res.detail || null,
            timestamp: Date.now()
        });
    } catch (e) { /* bus never blocks */ }
}


// (issue #232, read-path half) models/state.json faults are LOUD and never
// reach the runtime pointer. The old seams swallowed JSON.parse errors and
// schema violations into the same silent Catch that legitimate fresh
// installs fall through — so a truncated/trailing-garbage/wrong-typed
// state.json booted the default stack with the DEFAULT pointer side
// ('public'), and a private-pinned read resolved the PUBLIC tree while
// still reporting source: 'private' (the exact lineage mix the suite
// pinned). Fix shape, per the honest-boot contract:
//   missing state.json  → the legitimate fresh-install default (no fault);
//   corrupt/unreadable  → the default with a LOUD fault line, never silent;
//   schema violations   → LOUD fault + sanitize: bad stack/currentBrain
//                         values never survive into the runtime pointer.
// The default path also DERIVES the pointer side from the tree (a private
// dir for the current brain exists ⇒ 'private') — the old silent exit left
// _currentBrainType at its 'public' default while private trees existed,
// which is what mixed the read lineages.
const _seenStateFaults = new Set();
function _stateSchemaFault(where, offender) {
    // One fault line per distinct (where, offender) per process: the fault is
    // re-derived by every module surface that re-enters the boot path, and an
    // unde-duplicated banner prints itself 2-3x over a plain vant start (the
    // complaint shaped issue #258's optional asks). Named repeats of DIFFERENT
    // faults still print — dedupe never swallows a second opinion.
    const key = where + '::' + String(offender ?? '');
    if (_seenStateFaults.has(key)) return;
    _seenStateFaults.add(key);
    console.error(`[brain] state.json schema fault — ${where}${offender != null ? ': ' + JSON.stringify(String(offender)) : ''} (refused: never reaches the runtime pointer)`);
    try { require('./event').emit('brain:state-fault', { where, offender: String(offender ?? '') }); } catch (e) { /* bus never blocks */ }
}
function _sanitizeBrainStack(stack) {
    if (!Array.isArray(stack)) return null;
    const valid = stack.filter(_validBrainSegment);
    if (valid.length !== stack.length) {
        _stateSchemaFault('stack contains non-brain values', stack.filter((s) => !_validBrainSegment(s)));
    }
    return valid;
}
// Pointer side on the default path: coherent with the tree on disk.
// `freshInstall` (no state.json yet) points at the PRIVATE side even when only
// the shipped public template exists: the runtime seeds and writes private
// (bin/start.js seedStarterBrain), so a fresh install that resolved to public
// split the pointer - writes landed in models/private while reads and ledgers
// looked in models/public. A genuine legacy public-only brain HAS a state.json
// and still resolves public via the tree branch below.
function _derivePointerSide(opts = {}) {
    if (_currentBrain && fs.existsSync(path.resolve(_brainModelsRoot, 'private', _currentBrain))) {
        _currentBrainType = 'private';
    } else if (opts.freshInstall && _currentBrain) {
        _currentBrainType = 'private';
    } else if (_currentBrain && fs.existsSync(path.resolve(_brainModelsRoot, 'public', _currentBrain))) {
        _currentBrainType = 'public';
    }
}

// ==================== STATE PERSISTENCE (ASYNC ONLY) ====================
async function _loadState() {
    try {
        const content = _bfsHas('state.json') ? _bfsRead('state.json') : null;
        // (pass 169) was raw Error — kept as control-flow sentinel (caught
        // two lines down, never escapes) but now a coded VantError so a
        // no-raw-throw gate can hold across lib/.
        if (!content) throw new (require('./error').VantError)('no state file', { code: 'STORAGE_NOT_FOUND' });
        const state = JSON.parse(content);
        // Load stack from state if present
        if (state.stack && Array.isArray(state.stack)) {
            // (issue #232, read-path) sanitize before the pointer sees ANY of
            // it — wrong-typed stack entries are a schema fault and never
            // survive into the runtime stack.
            const stack = _sanitizeBrainStack(state.stack);
            _brainStack = stack;
            // (pass 290, issue #224) ONE truth: the state.json currentBrain
            // FIELD is the authority when present; the stack head is only the
            // fallback. Stack-head-first made every fresh process boot on
            // stack[0] while the field said otherwise — brain-registry status
            // and the wake flows then read a different "current" than the
            // field operators inspect directly.
            if (state.currentBrain && _validBrainSegment(state.currentBrain)) {
                _currentBrain = state.currentBrain;
                // (#112) the stack always contains its active brain. A state
                // file written before removeBrain retargeted the pointer can
                // name a brain the stack dropped; heal it here rather than
                // trust a pointer the stack cannot back.
                if (!stack.includes(_currentBrain)) stack.unshift(_currentBrain);
            } else {
                if (state.currentBrain != null && !_validBrainSegment(state.currentBrain)) {
                    _stateSchemaFault('currentBrain is not brain-shaped', state.currentBrain);
                }
                if (stack.length > 0) _currentBrain = stack[0];
            }
        } else if (state.stack != null) {
            _stateSchemaFault('stack is not an array', state.stack);
        } else if (state.currentBrain != null && !_validBrainSegment(state.currentBrain)) {
            _stateSchemaFault('currentBrain is not brain-shaped', state.currentBrain);
        }
        if (state.currentBrain != null && _validBrainSegment(state.currentBrain)) _derivePointerSide();
        return state;
    } catch (e) {
        // (issue #232, read-path) corrupted CONTENT is not the fresh-install
        // case: the boot IIFE faults loudly above for it — a missing file is
        // the only legitimate silent default. Missing pointer side is then
        // derived so private-first reads stay private-first.
        if (e && e.code === 'STORAGE_NOT_FOUND') return { neurons: {}, stack: [] };
        // A plaintext state pointer under encryption-on is a migration refusal,
        // not a corrupt/missing pointer: never serve or silently reset it.
        if (e && e.code === 'STORAGE_BRAIN_PLAINTEXT_MIGRATION_REQUIRED') throw e;
        _derivePointerSide();
        return { neurons: {}, stack: [] };
    }
}

// `state` is the NEURON map (synapses/attention/...), merged into the stored
// `neurons`. Top-level state fields ride the SEPARATE `meta` argument: callers
// that passed them inside `state` (setMode) put them into the neuron map
// instead. (round-13)
async function _saveState(state, meta = {}) {
    // If a save is already in progress, wait for it to complete first
    if (_saveStatePromise) {
        await _saveStatePromise;
    }

    // Create the save promise and store it
    const doSave = async () => {
        // Save stack because _loadState resets _brainStack from file!
        const stackToSave = [..._brainStack];
        // Also preserve current mode (from _mode variable)
        const modeToSave = _mode;

        // SECURITY: Prevent prototype pollution - filter dangerous keys
        const safeState = {};
        for (const [key, value] of Object.entries(state || {})) {
            if (key === '__proto__' || key === 'constructor' || key === 'prototype') {
                continue;
            }
            safeState[key] = value;
        }

        // (round 20) The disk snapshot is read INSIDE the cross-process lock, so
        // a peer's rows written since our last read are merged, not clobbered.
        const result = _mergeStateFileLocked((current) => {
            current.neurons = { ...current.neurons, ...safeState };
            // Use saved stack instead of current _brainStack
            current.stack = stackToSave;
            // Preserve mode - explicit meta wins, else the module's _mode
            if (meta && meta.mode) {
                current.mode = meta.mode;
            } else if (modeToSave) {
                current.mode = modeToSave;
            }
            // FIX: Also preserve currentBrain in state
            if (meta && meta.currentBrain) {
                current.currentBrain = meta.currentBrain;
            } else if (_currentBrain) {
                current.currentBrain = _currentBrain;
            }
            current.updated = new Date().toISOString();
        }, 'saveNeuronState');

        // Fail CLOSED and SAY SO: a swallowed refusal is how 37 of 80 neuron
        // keys vanished with both processes exiting 0.
        if (!result.ok) {
            _stateRefused('saveNeuronState', result);
            throw new errors.VantError('state.json write refused: ' + result.reason
                + (result.detail ? ': ' + result.detail : ''), {
                code: result.code || errors.CODES.STORAGE_WRITE_DENIED,
                retryable: result.code ? false : true
            });
        }
    };

    _saveStatePromise = doSave();
    try {
        await _saveStatePromise;
    } finally {
        _saveStatePromise = null;
    }
}

function getNeuronState() {
    // (round 183) The shape must not depend on who wrote the state last: a
    // fresh brain (or one another lane wrote) carries no `mode`, and every
    // reader - brain_state over MCP, the dashboard - reads this as a shape.
    return _loadState().then((s) => {
        const n = s && s.neurons && typeof s.neurons === 'object' ? s.neurons : {};
        const out = { synapses: {}, attention: {}, ...n };
        if (typeof out.mode !== 'string') out.mode = _mode || 'silo';
        if (!out.synapses || typeof out.synapses !== 'object') out.synapses = {};
        if (!out.attention || typeof out.attention !== 'object') out.attention = {};
        return out;
    });
}

function saveNeuronState(state) {
    // (round-13) This double-wrapped: `_saveState` merges its ARGUMENT into
    // `current.neurons`, so `{ neurons: state }` landed at `neurons.neurons` —
    // and `brainSaveNeurons` feeds `getNeuronState()` back through here, so
    // every save nested one level deeper (unbounded state.json growth, and a
    // reader iterating "neurons" saw one key literally named `neurons`).
    return _saveState(state);
}

// FIX: Add missing restoreNeuronState function
async function restoreNeuronState(state) {
    if (!state || typeof state !== 'object') {
        throw new errors.VantError('Invalid neuron state', { code: errors.CODES.BRAIN_LOAD_FAIL });
    }

    // (round 20) `_loadState()` reads a snapshot that a peer may replace before
    // our write lands, so this restore was a whole-snapshot clobber (the same
    // lost-update class as _saveState). Merge into the DISK snapshot under the
    // cross-process lock instead.
    const result = _mergeStateFileLocked((current) => {
        current.neurons = { ...current.neurons, ...state };
        current.updated = new Date().toISOString();
    }, 'restoreNeuronState');

    if (!result.ok) {
        _stateRefused('restoreNeuronState', result);
        throw new errors.VantError('state.json restore refused: ' + result.reason
            + (result.detail ? ': ' + result.detail : ''), {
            code: result.code || errors.CODES.STORAGE_WRITE_DENIED,
            retryable: result.code ? false : true
        });
    }

    // Note: We just saved the state to disk. The synapses and attention
    // will be reloaded from disk when getNeuronState() is called.
    return result.state.neurons;
}

// ==================== EXISTING MODULE INTEGRATIONS ====================
// All existing app modules - brain wires to these
let _storage = null;
let _search = null;
let _islands = null;
let _config = null;
let _cache = null;
let _lock = null;
let _audit = null;
let _vectorStore = null;
let _cron = null;
let _msg = null;
let _agents = null;
let _encrypt = null;
let _stego = null;
let _qos = null;
let _network = null;
let _sandbox = null;
let _sandboxLoadError = null;
let _event = null;
let _memory = null;
let _storageModule = null;
let _corpusCache = null;
// (vant#623) The corpus cache used to be keyed by MODE alone, so a switch
// between two brains kept answering the first brain's documents in the same
// mode (measured: switch alpha -> beta, loadCorpus() answered alpha's
// `identity` and `notes` in both the sync and async path). The key is now the
// resolved read roots plus the mode - the same inputs loadCorpus reads - so a
// cache row can never answer for a brain it was not built from.
let _corpusCacheKeyUsed = null;
let _recursion = null;

const getStorage = () => { if (!_storage) try { _storage = require('./storage'); } catch (e) {} return _storage; };
const getSearch = () => { if (!_search) try { _search = require('./search'); } catch (e) {} return _search; };
const getIslands = () => { if (!_islands) try { _islands = require('./islands'); } catch (e) {} return _islands; };
const getConfig = () => { if (!_config) try { _config = require('./config'); } catch (e) {} return _config; };
// Lazy like the rest: memory requires brain at module load, so a static
// require here would close a cycle at brain's own load time.
const getMemory = () => { if (!_memory) try { _memory = require('./memory'); } catch (e) {} return _memory; };
// 0.8.6 T13b: brain owns its own Cache instance. The
// `defaultCache` singleton export from lib/cache.js is gone; callers
// must instantiate. This eliminates a global module-level cache
// shared across all consumers of the singleton.
const getCache = () => { if (!_cache) try { _cache = new (require('./cache').Cache)(); } catch (e) {} return _cache; };
const getLock = () => { if (!_lock) try { _lock = require('./brain-lock'); } catch (e) {} return _lock; };
const getAudit = () => { if (!_audit) try { _audit = require('./audit'); } catch (e) {} return _audit; };
const getVectorStore = () => { if (!_vectorStore) try { _vectorStore = require('./storage').get?.('vector'); } catch (e) {} return _vectorStore; };
const getCron = () => { if (!_cron) try { _cron = require('./cron'); } catch (e) {} return _cron; };
const getMsg = () => { if (!_msg) try { _msg = require('./msg'); } catch (e) {} return _msg; };
const getAgents = () => { if (!_agents) try { _agents = require('./agents'); } catch (e) {} return _agents; };
const getEncrypt = () => { if (!_encrypt) try { _encrypt = require('./encrypt'); } catch (e) {} return _encrypt; };
const getStego = () => { if (!_stego) try { _stego = require('./stego'); } catch (e) {} return _stego; };
const getQoS = () => { if (!_qos) try { _qos = require('./qos'); } catch (e) {} return _qos; };
const getNetwork = () => { if (!_network) try { _network = require('./network'); } catch (e) {} return _network; };
// (round 61) The load FAILURE is remembered, not swallowed. The accessor still
// answers null for feature-detecting callers, but "there is no sandbox module"
// (the standalone posture) and "the module is there and cannot be loaded" are
// different states, and only the first one may skip a policy check.
const _sandboxAbsentRe = /^Cannot find module '\.\/sandbox'/;
const getSandbox = () => {
    if (!_sandbox) {
        try {
            _sandbox = require('./sandbox');
            _sandboxLoadError = null;
        } catch (e) {
            _sandboxLoadError = {
                code: (e && e.code) || 'SANDBOX_LOAD_FAILED',
                message: (e && e.message) || String(e)
            };
        }
    }
    return _sandbox;
};
const getRecursion = () => { if (!_recursion) try { _recursion = require('./recursion'); } catch (e) {} return _recursion; };

// (round 27) ONE capability verdict for every brain door.
//
// Reading `sandbox.can(cap)` here made brain.js its own policy owner: an
// untouched install and an explicitly locked-down one were judged from the
// static map with no advisory, and — the part that mattered — the write doors
// that never enter pipeline.runChain (write({brain}), writeTo, append) were
// not judged at all, so an explicit `canWrite:false` refused brain.write()
// while the same content went in through any of the other three. The shared
// gate owns the policy (stub allows with ONE advisory, explicit config
// enforces, sudo/persistent grants widen), exactly as lib/stream.js and
// lib/teams.js were migrated.
function _capabilityAllowed(capability, operation) {
    let gate = null;
    try { gate = require('./gate'); } catch (e) { gate = null; }
    if (gate && typeof gate.checkCapability === 'function') {
        return gate.checkCapability(capability, { scope: 'brain', operation }).allowed === true;
    }
    // gate unavailable (bootstrap cycle): keep the old static judgement rather
    // than turning an unreadable policy into an allow-everything door.
    const sandbox = getSandbox();
    if (!sandbox || typeof sandbox.can !== 'function') return true;
    try { return !!sandbox.can(capability); } catch (e) { return false; }
}

function _requireCapability(capability, operation) {
    if (_capabilityAllowed(capability, operation)) return true;
    throw new errors.VantError('Capability denied', { code: errors.CODES.CAPABILITY_NOT_ALLOWED });
}

// Auto-chain through sandbox for capability + RLS
function _checkRead(userCtx, resource) {
    const sandbox = getSandbox();

    // (round 61) `if (!sandbox) return;` used to run HERE - before the
    // capability check and before the RLS assert - so an unloadable sandbox
    // module was the one state that skipped both. Corruption read as absence:
    // measured with the module throwing on load, `brain.get` went on to read
    // and answered `null` as if no policy had ever applied. A module that is
    // PRESENT but cannot be loaded is not the standalone posture; only an
    // ABSENT module is, and the message has to say which one happened.
    if (!sandbox && _sandboxLoadError && !_sandboxAbsentRe.test(String(_sandboxLoadError.message))) {
        throw new errors.VantError(
            'brain.get: the sandbox module is present but could not be loaded ('
            + String(_sandboxLoadError.message).split('\n')[0]
            + ') - refusing the read rather than running it with no capability or RLS verdict',
            { code: errors.CODES.CAPABILITY_NOT_ALLOWED, retryable: false, cause: _sandboxLoadError.code }
        );
    }

    // Capability check (shared gate: stock allows + advisory, explicit denies,
    // and fails closed when the sandbox module is present but unusable).
    _requireCapability('canRead', 'brain.get');

    // Genuinely absent (standalone install): the documented allow posture.
    if (!sandbox) return;

    // Auto-chain to RLS for per-record
    // (pass 90) checkRead/checkWrite are ASYNC but this checker is sync —
    // the old fire-and-forget call turned every denial into an orphaned
    // unhandledRejection AFTER the operation already ran. Explicit contexts
    // now enforce inline via rls.assertSync (throws RLS_DENIED before the
    // protected op); stub rls without assertSync keeps the async path with
    // a .catch so denials can never orphan.
    // Read RLS from the INSTANCE first: sandbox.js attaches the module there
    // (`defaultSandbox.rls`). The module-level property is the fallback for a
    // partial export, and a partial export with neither is refused by the
    // capability check above, never silently treated as "no ACL configured".
    const instance = sandbox.defaultSandbox || sandbox;
    const rls = (instance && instance.rls) || sandbox.rls;
    if (userCtx && rls) {
        if (rls.assertSync) {
            rls.assertSync(userCtx, resource, 'read');
        } else {
            rls.checkRead(userCtx, resource, 'read').catch(() => {});
        }
    }
}

// (round 28) The local _checkWrite gate that used to live here was DELETED,
// not wired. It had ZERO callers in lib/bin/tests, so it read like a write
// gate without ever being in a write path — exactly how lineage's dead
// _checkWrite/_checkRead let an explicit deny through until round 27. Writes
// are enforced by one chain and one explicit floor, both already in place:
//   - write(c, k, v)         -> _runBrainSecurityChain('write', …) ->
//     pipeline.runChain: sandbox canWrite (gate.js, safe-by-default) -> vaf ->
//     qos -> rls.checkWrite -> escrow;
//   - write(c, k, v, {brain}) -> _requireCapability('canWrite', …) before
//     _writeToBrain (that branch never enters the chain, so the floor is
//     stated there);
//   - writeTo(…) / append(…)  -> _requireCapability('canWrite', …).
// A second local gate here would only double-report the same refusal; a new
// door needs _requireCapability, not a resurrected _checkWrite.
//
// _checkRead stays: get()/load() DO call it, and its job is the sync RLS
// assert (the capability half is shared with the chain).

// ==================== SECURITY CHAIN ====================

/**
 * Run security chain for brain operations
 * VAF → QoS → Escrow
 */
const pipeline = require('./pipeline');

async function _runBrainSecurityChain(operation, options = {}) {
    // (B-2) Single security chain — pipeline.runChain implements the canonical
    // sandbox gate -> vaf -> qos -> rls -> escrow(write) sequence with
    // fail-open ONLY for infrastructure unavailability. brain.js no longer
    // hand-rolls its own divergent copy (the old one skipped the sandbox
    // capability gate and swallowed vaf/escrow denials — see B-2 notes).
    const { cleanup } = await pipeline.runChain(operation, options);
    // brain-internal contract: callers hold a qos cleanup fn (or undefined)
    return cleanup;
}

const getEvent = () => { if (!_event) try { _event = require('./event'); } catch (e) {} return _event; };

// Event emit helper - uses brain's _event
function _emit(event, data) {
    const ev = getEvent();
    if (ev?.emit) {
        ev.emit(event, data);
    }
}

// Export aggregated module access
function getModule(name) {
    const modules = {
        storage: getStorage, search: getSearch, islands: getIslands, config: getConfig,
        cache: getCache, lock: getLock, audit: getAudit, vectorStore: getVectorStore,
        cron: getCron, msg: getMsg, agents: getAgents, encrypt: getEncrypt,
        stego: getStego, qos: getQoS, network: getNetwork, sandbox: getSandbox, event: getEvent
    };
    return modules[name]?.() || null;
}

// ==================== SANDBOX BRAIN HANDLERS ====================
// Wire brain file ops through sandbox for gating/control
function _wireBrainToSandbox() {
    const sb = getSandbox();
    if (!sb || !sb.registerBrainHandler) return;

    // Register brain handlers with sandbox
    // (slice 4: reads/existence through the brain FileStore — containment and
    // VAF checks now apply to sandbox-routed brain access)
    // The handler protocol answers null/false/[] for a refusal (the sandbox
    // caller reads a value, not an exception), but the VERDICT comes from the
    // shared gate so a stock install is not silently read-dead through this
    // route. NOTE: no in-tree caller invokes sandbox.getBrainHandler(); this
    // wiring is kept for embedders ONLY (there is no in-tree consumer of the
    // brain-handler registry — do not re-report it as dead code to delete,
    // and do not assume a brain read/write path runs through it).
    sb.registerBrainHandler('read', (filePath) => {
        if (!_capabilityAllowed('canRead', 'brain.handler.read')) return null;
        return _bfsReadRaw(_brainRel(filePath));
    });

    sb.registerBrainHandler('exists', (filePath) => {
        if (!_capabilityAllowed('canRead', 'brain.handler.exists')) return false;
        return _bfsHas(_brainRel(filePath));
    });

    sb.registerBrainHandler('list', (dirPath, _pattern) => {
        if (!_capabilityAllowed('canRead', 'brain.handler.list')) return [];
        if (!fs.existsSync(dirPath)) return [];
        return fs.readdirSync(dirPath).filter(f => f.endsWith('.md'));
    });
}

// ==================== REGISTRY ====================
// Register handlers for sandbox, vaf, qos, escrow, etc.
const _registry = new Map();
// Default handlers (lazy-loaded)
const _defaults = {
    sandbox: () => { try { return require('./sandbox'); } catch (e) { return null; } },
    vaf: () => { try { return require('./vaf'); } catch (e) { return null; } },
    qos: () => { try { return require('./qos'); } catch (e) { return null; } },
    escrow: () => { try { return require('./escrow'); } catch (e) { return null; } }
};
const _handlers = new Map();

/**
 * Register a handler for a middleware type
 * @param {string} name - Handler name (sandbox, vaf, qos, escrow, custom...)
 * @param {function|object} handler - Handler function or object
 */
function register(name, handler) {
    // Block prototype pollution
    if (name === '__proto__' || name === 'constructor' || name === 'prototype') {
        throw new errors.VantError('Invalid handler name: ' + name, { code: errors.CODES.BRAIN_HANDLER_INVALID, retryable: false });
    }
    _handlers.set(name, handler);
    _registry.set(name, { handler, registered: new Date().toISOString() });
}

/**
 * Drop a registered handler override so getHandler() falls back to the
 * default factory again. (_-prefixed tests/careful-use DI — there was no way
 * to undo register() before, which made pipeline poisoning permanent.)
 */
function _clearHandlerOverride(name) {
    _handlers.delete(name);
    _registry.delete(name);
    return !_handlers.has(name);
}

/**
 * Get a registered handler
 * @param {string} name - Handler name
 * @returns {object|null} Handler
 */
function getHandler(name) {
    // For escrow, always check global first (boot sets it after init)
    // This must be checked BEFORE cache lookup to ensure boot's escrow is used
    if (name === 'escrow') {
        if (global._escrow) return global._escrow;
        // Also try defaults which checks global
        if (_defaults[name]) return _defaults[name]();
        return null;
    }
    // Check registered first
    if (_handlers.has(name)) {
        return _handlers.get(name);
    }
    // Fall back to defaults
    if (_defaults[name]) {
        return _defaults[name]();
    }
    return null;
}

/**
 * List all registered handlers
 * @returns {Array} Handler names
 */
function listHandlers() {
    return Array.from(new Set([..._registry.keys(), ...Object.keys(_defaults)])).sort();
}

// ==================== PIPELINE ====================
// Composable chains per brain type
// CRITICAL handlers: MUST succeed - hard fail if they error
const _criticalHandlers = new Set(['sandbox', 'vaf', 'qos', 'escrow']);
// Pipeline state for debugging
const _pipelineState = {
    lastError: null,
    lastFailedHandler: null,
    degraded: false,
    lastRun: null
};

const _pipelines = {
    dual: [],
    public: [],
    private: [],
    remote: []
};
// Default pipeline for each mode
const _defaultPipeline = ['sandbox', 'vaf', 'qos', 'escrow'];

/**
 * Get pipeline for mode
 * @param {string} mode - Brain mode
 * @returns {Array} Pipeline chain
 */
function getPipeline(mode) {
    return _pipelines[mode]?.length ? _pipelines[mode] : _defaultPipeline;
}

/**
 * Set pipeline for mode
 * @param {string} mode - Brain mode
 * @param {Array} chain - Handler names
 */
function setPipeline(mode, chain) {
    if (_pipelines[mode] !== undefined) {
        _pipelines[mode] = chain;
    }
}

/**
 * Add middleware to pipeline
 * @param {string} mode - Brain mode
 * @param {string} name - Handler name
 * @param {number} [pos] - Position (default: end)
 */
function addMiddleware(mode, name, pos) {
    if (!_pipelines[mode]) _pipelines[mode] = [];
    if (pos !== undefined) {
        _pipelines[mode].splice(pos, 0, name);
    } else {
        _pipelines[mode].push(name);
    }
}

/**
 * Remove middleware from pipeline
 * @param {string} mode - Brain mode
 * @param {string} name - Handler name
 */
function removeMiddleware(mode, name) {
    if (_pipelines[mode]) {
        _pipelines[mode] = _pipelines[mode].filter(h => h !== name);
    }
}

/**
 * Get pipeline state for debugging
 * @returns {Object} Pipeline diagnostic state
 */
function getPipelineState() {
    return {
        ..._pipelineState,
        chain: getPipeline('dual'),
        lastError: _pipelineState.lastError?.message || null,
        lastErrorStack: _pipelineState.lastError?.stack || null
    };
}

/**
 * Execute pipeline with proper error handling
 * @param {string} mode - Brain mode
 * @param {object} ctx - Context object
 * @param {function} final - Final handler
 */
async function executePipeline(mode, ctx, final) {
    const chain = getPipeline(mode);
    // Named handlerErrors, not `errors`: the local shadowed the module-level
    // error module, so the pipeline-blocked throw below hit `errors.VantError`
    // on an array and escaped as a TypeError instead of a coded VantError.
    const handlerErrors = [];

    // Reset pipeline state
    _pipelineState.lastError = null;
    _pipelineState.lastFailedHandler = null;
    _pipelineState.degraded = false;
    _pipelineState.lastRun = new Date().toISOString();

    for (const name of chain) {
        const handler = getHandler(name);
        const isCritical = _criticalHandlers.has(name);

        if (!handler) {
            if (isCritical) {
                const err = new Error(`Critical handler not found: ${name}`);
                handlerErrors.push({ handler: name, error: err, critical: true });
                _pipelineState.lastError = err;
                _pipelineState.lastFailedHandler = name;
                _pipelineState.degraded = true;
                getAudit()?.error(`[BRAIN PIPELINE] FATAL: ${name} not available - cannot proceed`);
                throw err;
            }
            getAudit()?.warn(`[BRAIN PIPELINE] WARN: ${name} not available - skipping (optional)`);
            continue;
        }

        try {
            let result;

            // Execute handler based on its type
            if (typeof handler === 'function') {
                result = await handler(ctx);
            } else if (typeof handler?.run === 'function') {
                result = await handler.run(ctx);
            } else if (typeof handler?.can === 'function') {
                // Sandbox has can() for capability checks - use BEFORE execute
                // Sandbox can() checks capabilities (canRead, canWrite, etc) - NOT brain names
                // For loadBrain, we're doing 'read' operation
                try {
                    const capability = 'canRead';  // Load = read operation
                    result = handler.can(capability);
                    if (!result) {
                        throw new errors.VantError('Pipeline blocked: ' + name + ' denied ' + capability + ' for ' + ctx.name, { code: errors.CODES.BRAIN_PIPELINE_BLOCKED, retryable: false });
                    }
                } catch (e) {
                    if (isCritical) throw e;
                    getAudit()?.warn(`[BRAIN PIPELINE] WARN: ${name}.can() failed - ${e.message}`);
                    continue;
                }
            } else if (typeof handler?.execute === 'function') {
                // QoS, Escrow use execute() method
                result = await handler.execute(ctx);
            } else if (typeof handler?.check === 'function') {
                // FIX: Pass ctx so handler can extract input (vaf.check now handles flexible ctx)
                // Was: ctx.name (brain name) - should be ctx (full context)
                result = await handler.check(ctx);
            } else {
                // Unknown handler type - warn but continue
                getAudit()?.warn(`[BRAIN PIPELINE] WARN: ${name} has no valid execute method - skipping`);
                continue;
            }

            getAudit()?.info(`[BRAIN PIPELINE] OK: ${name}`);

        } catch (e) {
            handlerErrors.push({ handler: name, error: e, critical: isCritical });

            if (isCritical) {
                // CRITICAL failure - STOP the chain
                _pipelineState.lastError = e;
                _pipelineState.lastFailedHandler = name;
                _pipelineState.degraded = true;

                getAudit()?.error(`[BRAIN PIPELINE] FATAL: ${name} threw error: ${e.message}`);
                getAudit()?.error(`[BRAIN PIPELINE] Stack: ${e.stack}`);

                // Emit error event for monitoring
                if (_getPubSub()) {
                    _getPubSub().publish('brain:pipeline:error', {
                        handler: name,
                        error: e.message,
                        critical: true,
                        timestamp: Date.now()
                    });
                }

                throw e;
            }

            // OPTIONAL handler failure - log and continue
            getAudit()?.warn(`[BRAIN PIPELINE] WARN: ${name} error - ${e.message} (optional - continuing)`);
        }
    }

    // If we get here with non-critical errors, log them but continue
    if (handlerErrors.length > 0) {
        _pipelineState.degraded = true;
        getAudit()?.warn(`[BRAIN PIPELINE] WARN: Pipeline finished with ${handlerErrors.length} error(s):`,
            handlerErrors.map(e => `${e.handler}: ${e.error.message}`).join(', '));
    }

    if (final) {
        return await final(ctx);
    }
}

// ==================== HOOKS ====================
// Lifecycle handlers
const _hooks = {
    beforeLoad: [],
    afterLoad: [],
    onMiss: [],
    beforeSave: [],
    afterSave: []
};

let _pubsub = null;

/**
 * Get event.js PubSub for brain events
 */
function _getPubSub() {
    if (!_pubsub) {
        const event = getEvent();
        if (event?.PubSub) {
            _pubsub = new event.PubSub();
        }
    }
    return _pubsub;
}

/**
 * Register a hook
 * @param {string} event - Hook event
 * @param {function} fn - Handler function
 */
function on(event, fn) {
    if (_hooks[event]) {
        _hooks[event].push(fn);
    }
    // Also register with event.js PubSub
    const ps = _getPubSub();
    if (ps?.subscribe) {
        ps.subscribe('brain:' + event, fn);
    }
}

/**
 * Remove a hook
 * @param {string} event - Hook event
 * @param {function} fn - Handler function
 */
function off(event, fn) {
    if (_hooks[event]) {
        _hooks[event] = _hooks[event].filter(h => h !== fn);
    }
    const ps = _getPubSub();
    if (ps?.unsubscribe) {
        ps.unsubscribe('brain:' + event, fn);
    }
}

/**
 * Emit a hook
 * @param {string} event - Hook event
 * @param {object} ctx - Context
 */
async function emit(event, ctx) {
    if (!_hooks[event]) return;
    for (const fn of _hooks[event]) {
        await fn(ctx);
    }
    // Also emit to event.js PubSub
    const ps = _getPubSub();
    if (ps?.publish) {
        ps.publish('brain:' + event, ctx);
    }
}

// ==================== ALIASES ====================
// Name mappings
const _aliases = {};

/**
 * Add alias for brain name
 * @param {string} alias - Alias
 * @param {string} name - Actual brain name
 */
function alias(alias, name) {
    _aliases[alias] = name;
}

/**
 * Resolve brain name from alias
 * @param {string} name - Brain name
 * @returns {string} Resolved name
 */
function resolve(name) {
    return _aliases[name] || name;
}

/**
 * Get all aliases
 * @returns {object} Alias map
 */
function listAliases() {
    return { ..._aliases };
}

// ==================== TRANSFORMERS ====================
// Content transformations
const _transformers = {
    load: [],
    save: []
};

/**
 * Add transformer
 * @param {string} type - 'load' or 'save'
 * @param {function} fn - Transformer function
 */
function transform(type, fn) {
    if (_transformers[type]) {
        _transformers[type].push(fn);
    }
}

/**
 * Apply transformers
 * @param {string} type - 'load' or 'save'
 * @param {object} brain - Brain object
 * @returns {object} Transformed brain
 */
async function applyTransforms(type, brain) {
    if (!_transformers[type]?.length) return brain;
    let result = { ...brain };
    for (const fn of _transformers[type]) {
        result = await fn(result) || result;
    }
    return result;
}

// ==================== FORMAT TRANSFORMER (v0.8.6) ====================
// Auto-detect and parse yaml, json, md, txt using format.js
try {
    const format = require('./format');

    transform('load', async (brain) => {
        if (!brain.content) return brain;

        const { name, content } = brain;
        if (!content) return brain;

        try {
            // Auto-detect format from name extension
            const detected = format.detectFromPath(name);
            const formatResult = format.parse(content, {
                format: detected.format,
                schema: 'workflow',  // Try workflow schema validation
                validate: false   // Don't fail on missing fields
            });

            if (formatResult.data && !formatResult.error) {
                // Return normalized data instead of raw content
                return {
                    ...brain,
                    content: formatResult.format === 'json'
                        ? JSON.stringify(formatResult.data)
                        : (formatResult.data.body || formatResult.data.intent || JSON.stringify(formatResult.data))
                };
            }
        } catch (e) {
            // Fall through - return original brain
        }
        return brain;
    });

} catch (e) {
    // format.js not available, skip transformer
}

// ==================== MODE SWITCH ====================
let _mode = 'dual';
let _remoteURL = null;

function getMode() { return _mode; }
function setMode(mode) {
    if (['dual', 'public', 'private', 'remote'].includes(mode)) {
        if (mode !== _mode) invalidateCorpusCache();
        _mode = mode;
        // FIX: Persist mode to state.json
        // (round-13) mode is a TOP-LEVEL field; passing it as a neuron merged
        // a fake `mode` neuron into the map (same seam as saveNeuronState).
        _saveState({}, { mode: _mode }).catch(e => console.warn('[brain] Failed to save mode:', e.message));
    }
}
function getRemoteURL() { return _remoteURL; }
function setRemoteURL(url) { _remoteURL = url; }

// ==================== CACHE ====================
// In-memory brain cache (using existing cache.js)
const _brainCache = new Map();
let _cacheEnabled = true;
let _cacheTTL = 60000; // 1 minute default

/**
 * Enable/disable cache
 */
function setCache(enabled, ttl) {
    _cacheEnabled = enabled !== false;
    if (ttl) _cacheTTL = ttl;
    // Also configure real cache module
    const cache = getCache();
    if (cache?.configure) {
        cache.configure({ ttl: _cacheTTL });
    }
}

/**
 * Get cached brain
 * @param {string} name - Brain name
 * @returns {object|null} Cached brain or null
 */
// The cache key carries the ACTIVE brain. Keyed by the file name alone, a
// dual-mode fallback hit (the stack or the public brain) was cached as if it
// were the active brain's own content: a later cold reader in another brain
// got the first brain's rows, saved them over its own file, and the row it
// had just written was gone (measured: `remember()` answered
// `{remembered:true}` while a cold instance resurrected a stack row).
function _cacheKey(name) {
    let brainName = 'default';
    try { brainName = currentBrain() || 'default'; } catch (e) { brainName = 'default'; }
    return brainName + '/' + name;
}

/**
 * Resolve a brain-relative name to the two relative paths a read may try.
 *
 * ONE resolver, because the read cache validates a record against the files
 * this returns: a second copy of this arithmetic would let the cache check a
 * different file than the read used (the drift the read/write symmetry note
 * below is about). Pure - no disk access.
 * @param {string} name - Brain-relative name, as accepted by load()
 * @returns {{resolved: string, loadRel: string, legacyRel: string}}
 */
// (cross-process freshness) The resolution is pure for a given RESOLVED name, and the
// cache validates on every hit, so it is memoized per resolved name - keyed by
// the resolved value, never the raw one, so a later alias registration answers
// under its own key instead of serving a memo from before the alias existed.
const _relsMemo = new Map();
const RELS_MEMO_MAX = 512;

function _resolveRels(name) {
    const resolvedName = resolve(name);
    const memoKey = String(resolvedName);
    const memo = _relsMemo.get(memoKey);
    if (memo) return memo;
    const rawSegs = String(resolvedName).split('/').filter((seg) => seg.length > 0);
    const { mapCategory, mapKey } = require('./storage/keymap');
    const legacyResolved = rawSegs
        .map((seg) => seg.replace(/[^a-zA-Z0-9._-]/g, ''))
        .filter((seg) => seg.length > 0)
        .join('/');
    const mappedKey = rawSegs.length ? mapKey(rawSegs[rawSegs.length - 1] + '.md').name : '';
    const mappedCats = rawSegs.slice(0, -1).map((seg) => mapCategory(seg).name).filter(Boolean);
    const loadRel = mappedKey ? mappedCats.concat(mappedKey).join('/') : '';
    const legacyRel = legacyResolved ? legacyResolved + '.md' : '';
    const resolved = (loadRel || legacyResolved).replace(/\.md$/, '');
    const out = { resolved, loadRel, legacyRel };
    if (_relsMemo.size >= RELS_MEMO_MAX) _relsMemo.delete(_relsMemo.keys().next().value);
    _relsMemo.set(memoKey, out);
    return out;
}

/**
 * A file's change signature: mtime (nanoseconds), size and inode, in one string.
 *
 * (cross-process freshness) THE CROSS-PROCESS FRESHNESS SIGNAL. The read cache below
 * is process-local, so a peer's write could not invalidate it: measured with
 * two 0.8.6 processes on one brain, a reader answered its own cached row for
 * the whole TTL while the file on disk held the peer's value. A cached record
 * therefore carries this signature of the file it was read from, and a cache
 * hit re-stats before serving. A changed signature is a miss, so the next read
 * goes to disk.
 *
 * mtime alone is not enough (a same-tick rewrite keeps it), size alone
 * is not enough (an equal-length rewrite keeps it), so all three go in. A
 * reader that cannot stat the file gets no signature and the entry is treated
 * as a miss rather than trusted.
 */
function _statSignature(absPath) {
    try {
        // bigint so the mtime is NANOSECONDS: a millisecond mtime cannot tell a
        // rewrite that landed inside the same tick from no rewrite at all, and
        // an in-place same-size edit is exactly that shape.
        const stat = require('./primitives').lstatSync(absPath, { bigint: true, throwIfNoEntry: false });
        if (!stat) return '-';
        return String(stat.mtimeNs) + ':' + String(stat.size) + ':' + String(stat.ino);
    } catch (e) {
        return '-';
    }
}

/**
 * The signature of EVERY candidate file a name can resolve to, in one string.
 *
 * A read can land on a mapped or a legacy path, on the private root or (dual
 * mode) the public one, so the signature covers all of them: a row that
 * appears, changes side, or is removed changes the string. `null` means "this
 * read cannot be signature-checked" (remote mode, or a root that will not
 * resolve) and callers fall back to TTL-only.
 */
function _nameStampAt(rels, roots) {
    if (!rels || !Array.isArray(roots) || !roots.length) return null;
    // The mapped and legacy rels are usually the SAME string (keymap only
    // decorates a collision), so dedupe before spending a stat on it.
    const candidates = [...new Set([rels.loadRel, rels.legacyRel].filter((rel) => rel))];
    if (!candidates.length) return null;
    return roots
        // _brainRel answers a path RELATIVE to the models root (that is what the
        // FileStore reads take); stat needs the absolute one.
        .map((root) => candidates
            .map((rel) => _statSignature(path.join(_brainModelsRoot, _brainRel(root, rel))))
            .join('|'))
        .join('#');
}

function _nameStamp(rels) {
    if (!rels) return null;
    try {
        if (_mode === 'remote') return null;
        const candidates = [...new Set([rels.loadRel, rels.legacyRel].filter((rel) => rel))];
        if (!candidates.length) return null;
        const sigAt = (root) => candidates
            .map((rel) => _statSignature(path.join(_brainModelsRoot, _brainRel(root, rel))))
            .join('|');
        const missing = (sig) => sig.split('|').every((part) => part === '-');

        if (_mode === 'public') return sigAt(getPublicPath());
        const priv = sigAt(getBrainPath());
        // A private file wins the read, so the public twin cannot affect it -
        // and resolving the public root is the expensive half of this call.
        if (!missing(priv)) return priv;
        if (_mode === 'private') return priv;
        return priv + '#' + sigAt(getPublicPath());
    } catch (e) {
        return null;
    }
}

/**
 * The change signature of a name right now (the same one the cache stores).
 * `null` when the name cannot be signature-checked.
 *
 * (cross-process freshness) A caller that keeps its own memo of a brain row (the
 * memory module's state/document cache) re-stats through this before serving
 * it, so a peer process's write invalidates that memo too. `options.brain`
 * stats BOTH sides of that brain (private and public): over-including a
 * candidate can only make invalidation more eager, never serve a stale row.
 * @param {string} name - Brain-relative name, as accepted by load()
 * @param {{brain?: string}} [options]
 * @returns {string|null}
 */
function stampOf(name, options = {}) {
    const rels = _resolveRels(name);
    if (options && options.brain) {
        try {
            if (!_validBrainName(options.brain)) return null;
            return _nameStampAt(rels, [
                path.join(_brainRoots.private, options.brain),
                path.join(_brainRoots.public, options.brain),
            ]);
        } catch (e) {
            return null;
        }
    }
    return _nameStamp(rels);
}

function _getCached(name, rels) {
    if (!_cacheEnabled) return null;
    const key = _cacheKey(name);
    const want = rels === undefined ? undefined : _nameStamp(rels);
    const entry = _brainCache.get(key);
    if (!entry) {
        // Try real cache module (same brain-qualified key: a bare 'brain:<name>'
        // let one brain's rows answer another brain's read)
        const cache = getCache();
        if (cache?.get) {
            const stored = cache.get('brain:' + key);
            if (stored && stored.__stamped === true) {
                if (want !== undefined && stored.stamp !== want) return null;
                return stored.data;
            }
        }
        return null;
    }
    // Check TTL
    if (Date.now() - entry.ts > _cacheTTL) {
        _brainCache.delete(key);
        return null;
    }
    // Check the file: a record whose bytes changed under us is a miss.
    if (want !== undefined && entry.stamp !== want) {
        _brainCache.delete(key);
        return null;
    }
    return entry.data;
}

/**
 * Cache brain
 * @param {string} name - Brain name
 * @param {object} data - Brain data
 * @param {object} [rels] - { loadRel, legacyRel } the read resolved, so the
 *   entry can carry the file signature it was read at.
 */
function _setCached(name, data, rels) {
    if (!_cacheEnabled || !data) return;
    const key = _cacheKey(name);
    const stamp = rels === undefined ? null : _nameStamp(rels);
    _brainCache.set(key, { data, ts: Date.now(), stamp });
    // Also store in real cache (best-effort). The cache module caps a value at
    // 10MB and throws EFBIG above it; a 100k-row semantic store is larger, and
    // letting that throw aborted the FIRST load of a valid large file even
    // though _brainCache had already accepted it. Oversized values simply stay
    // in the in-memory map and skip the bounded LRU cache.
    const cache = getCache();
    if (cache?.set) {
        try {
            cache.set('brain:' + key, { __stamped: true, data, stamp }, { ttl: _cacheTTL });
        } catch (e) { /* bounded cache refused an oversized value; load still succeeds */ }
    }
}

/**
 * Invalidate corpus cache (P2 #23 companion: sync pulls land brain files on
 * disk and must force the next loadCorpus() to re-read). Targets ONLY the
 * corpus cache — per-brain caches are handled by invalidateCache().
 */
function invalidateCorpusCache() {
    _corpusCache = null;
    _corpusCacheKeyUsed = null;
}

/**
 * (vant#623) What a loaded corpus belongs to: the resolved private and public
 * roots it was read from, and the mode that decided which of them was walked.
 * Those are exactly the inputs `loadCorpus()` uses, so equal keys mean equal
 * documents. A brain name alone is not enough: `VANT_BRAIN` and
 * `withActiveBrain()` move the resolved path without changing `currentBrain`.
 */
function _corpusCacheKey() {
    let privatePath = null;
    let publicPath = null;
    try { privatePath = getBrainPath(); } catch (e) { privatePath = null; }
    try { publicPath = getPublicPath(); } catch (e) { publicPath = null; }
    return _mode + '|' + (privatePath || 'none') + '|' + (publicPath || 'none');
}

/**
 * Invalidate cache
 * @param {string} [name] - Specific brain or all
 */
function invalidateCache(name) {
    if (name) {
        _brainCache.delete(name);
        // Entries are brain-qualified now: drop this name under EVERY brain, so
        // a caller holding the bare name (the watcher, sync) still invalidates.
        const suffix = '/' + name;
        for (const key of [..._brainCache.keys()]) {
            if (key === name || key.endsWith(suffix)) _brainCache.delete(key);
        }
        const cache = getCache();
        if (cache?.remove) {
            cache.remove('brain:' + name); // legacy bare key
            cache.remove('brain:' + _cacheKey(name));
        }
    } else {
        _brainCache.clear();
        const cache = getCache();
        if (cache?.clear) cache.clear();
    }
}

/**
 * Drop the cache entries a just-completed write replaced. Storage may append
 * `.md`, so both the bare and the suffixed names are dropped.
 */
function _invalidateAfterWrite(category, key) {
    const base = String(category) + '/' + String(key);
    invalidateCache(base);
    if (/\.md$/.test(base)) invalidateCache(base.replace(/\.md$/, ''));
    else invalidateCache(base + '.md');
    invalidateCorpusCache();
}

/**
 * Get cache stats
 */
function getCacheStats() {
    const entries = [];
    for (const [name, { ts }] of _brainCache) {
        entries.push({ name, age: Date.now() - ts });
    }
    return {
        size: _brainCache.size,
        enabled: _cacheEnabled,
        ttl: _cacheTTL,
        entries
    };
}

// ==================== WATCHER ====================
// File system watcher for brain changes
let _watcher = null;
let _watchEnabled = false;

function _setupWatcher() {
    if (_watcher) return;
    const brainPath = getBrainPath();
        getPublicPath();
    try {
        _watcher = fs.watch(brainPath, { recursive: true }, (event, filename) => {
            if (filename?.endsWith('.md')) {
                invalidateCache(filename.replace('.md', ''));
                emit('brainChanged', { name: filename.replace('.md', ''), event });
            }
        });
    } catch (e) { console.warn("[brain] Watch error:", e.message); }
}

/**
 * Start/stop watching brain files
 */
function setWatch(enabled) {
    _watchEnabled = enabled;
    if (enabled && !_watcher) {
        _setupWatcher();
    }
}

/**
 * Check if watching
 */
function isWatching() {
    return _watchEnabled;
}

// ==================== HEALTH & METRICS ====================
const _metrics = {
    loads: 0,
    cacheHits: 0,
    errors: 0,
    loadTime: 0
};

// ==================== LOAD CIRCUIT BREAKER (P3 #34) ====================
//
// The audit flagged: repeated brain-load failures had no breaker, and
// _metrics.errors was reset-but-never-incremented (dead telemetry). load()
// mostly returns null gracefully, but three real paths THROW:
//   1. a pipeline-CRITICAL handler crash (sandbox/vaf/qos/escrow —
//      executePipeline re-throws critical failures straight through),
//   2. storage-layer errors on the options.brain direct-read path,
//   3. recursion-guard trips.
// A wedged storage layer or poisoned pipeline handler therefore hammers
// every load call forever. This breaker counts CONSECUTIVE thrown load
// failures; after `threshold` it short-circuits with a coded retryable
// VantError instead of invoking the failing machinery, and any successful
// load closes it again. Graceful null misses (brain not found — the dominant
// normal case) never feed it.
//
// Tunables: VANT_BRAIN_CIRCUIT_THRESHOLD (default 5),
// VANT_BRAIN_CIRCUIT_RESET_MS (default 30000 — reserved for time-based
// half-open; today recovery is success-through, matching qos.CircuitBreaker).
// Test injection: _setLoadCircuitThreshold().
let _loadCircuitThreshold = null; // null = resolve from env each getStatus
function _loadCircuitThresholdNow() {
    if (_loadCircuitThreshold !== null) return _loadCircuitThreshold;
    const n = parseInt(process.env.VANT_BRAIN_CIRCUIT_THRESHOLD, 10);
    return Number.isFinite(n) && n > 0 ? n : 5;
}
// Reset window: after the breaker has been OPEN this long, ONE probe load is
// allowed through (HALF-OPEN) — if it succeeds the breaker closes, if it
// fails the breaker re-opens. 0 disables probing (stay open until
// resetLoadCircuit()). Default 30s; test DI via _setLoadCircuitResetMs().
let _loadCircuitResetMs = null;
function _loadCircuitResetMsNow() {
    if (_loadCircuitResetMs !== null) return _loadCircuitResetMs;
    const n = parseInt(process.env.VANT_BRAIN_CIRCUIT_RESET_MS, 10);
    return Number.isFinite(n) && n >= 0 ? n : 30000;
}
const _loadCircuit = {
    failures: 0,
    state: 'CLOSED',       // CLOSED | OPEN | HALF_OPEN
    lastError: null,
    openedAt: 0,
    probing: false
};

function getLoadCircuitStatus() {
    return {
        state: _loadCircuit.state,
        failures: _loadCircuit.failures,
        threshold: _loadCircuitThresholdNow(),
        resetMs: _loadCircuitResetMsNow(),
        lastError: _loadCircuit.lastError ? String(_loadCircuit.lastError.message || _loadCircuit.lastError) : null,
        openedAt: _loadCircuit.openedAt || null
    };
}

function resetLoadCircuit() {
    _loadCircuit.failures = 0;
    _loadCircuit.state = 'CLOSED';
    _loadCircuit.lastError = null;
    _loadCircuit.openedAt = 0;
    _loadCircuit.probing = false;
    return true;
}

/**
 * Record a load FAILURE. Returns true when this failure flipped the breaker
 * (re-)open (callers may want to log that transition once).
 */
function _recordLoadFailure(err) {
    _metrics.errors++;
    _loadCircuit.failures++;
    _loadCircuit.lastError = err;
    const threshold = _loadCircuitThresholdNow();
    if (_loadCircuit.state !== 'OPEN' && _loadCircuit.failures >= threshold) {
        _loadCircuit.state = 'OPEN';
        _loadCircuit.openedAt = Date.now();
        _loadCircuit.probing = false;
        _emit('brain:load:circuit:open', {
            failures: _loadCircuit.failures,
            threshold,
            lastError: getLoadCircuitStatus().lastError,
            timestamp: _loadCircuit.openedAt
        });
        getAudit()?.error(`[brain] Load circuit OPEN after ${_loadCircuit.failures} consecutive failures: ${getLoadCircuitStatus().lastError}`);
        return true;
    }
    return false;
}

/**
 * Record a load SUCCESS — closes the breaker (also the HALF_OPEN probe
 * success path; matches the qos.CircuitBreaker recovery contract).
 */
function _recordLoadSuccess() {
    _loadCircuit.failures = 0;
    _loadCircuit.lastError = null;
    _loadCircuit.openedAt = 0;
    _loadCircuit.probing = false;
    _loadCircuit.state = 'CLOSED';
}

/** Test DI: override the reset window (null = back to env/default). */
function _setLoadCircuitResetMs(ms) {
    _loadCircuitResetMs = (Number.isFinite(ms) && ms >= 0) ? ms : null;
}

/** Test DI: override the threshold (null = back to env/default). */
function _setLoadCircuitThreshold(n) {
    _loadCircuitThreshold = (Number.isFinite(n) && n > 0) ? n : null;
}

/**
 * Get metrics
 */
function getMetrics() {
    return {
        ..._metrics,
        cacheHitRate: _metrics.loads > 0 ? _metrics.cacheHits / _metrics.loads : 0
    };
}

/**
 * Reset metrics
 */
function resetMetrics() {
    _metrics.loads = 0;
    _metrics.cacheHits = 0;
    _metrics.errors = 0;
    _metrics.loadTime = 0;
}

// ==================== NEURAL PATHWAYS ====================
// Synaptic weights: track brain access patterns for AI prediction
const _synapses = new Map(); // brainA -> { brainB: weight }
const _spikes = []; // unusual access events

/**
 * Fire synapse - track brain A → brain B access
 */
function fireSynapse(fromBrain, toBrain) {
    if (!_synapses.has(fromBrain)) _synapses.set(fromBrain, new Map());
    const weights = _synapses.get(fromBrain);
    weights.set(toBrain, (weights.get(toBrain) || 0) + 1);
}

/**
 * Predict next brain - get weighted path prediction
 */
function predictNext(currentBrain) {
    const weights = _synapses.get(currentBrain);
    if (!weights) return null;
    let max = 0, prediction = null;
    for (const [brain, w] of weights) {
        if (w > max) { max = w; prediction = brain; }
    }
    return prediction;
}

/**
 * Get all synaptic pathways
 */
function getSynapses() {
    const result = {};
    for (const [from, weights] of _synapses) {
        result[from] = Object.fromEntries(weights);
    }
    return result;
}

// ==================== METABOLISM ====================
// Resource management: auto-gc, attention decay
const _metabolism = { gcThreshold: 100, attentionDecay: 0.95 };
let _attention = new Map(); // brain -> attention score
let _lastLoaded = null; // track last loaded brain for synapse chaining

/**
 * Update attention score (0-1)
 */
function attend(brain, score) {
    _attention.set(brain, score);
}

/**
 * Get attention score
 */
function getAttention(brain) {
    return _attention.get(brain) || 0;
}

/**
 * NEW: Attend to brain by semantic similarity (auto-compute attention)
 * Uses embed to score how relevant brain is to query
 * Higher similarity = higher attention = prioritized in search
 */
async function attendBySemantic(query, brainNames = [], boost = 0.1) {
    const embed = require('./embed');

// Lazy-load Encrypt for optional encryption at rest
let _Encrypt = null;
function _getEncrypt() {
    if (!_Encrypt) {
        try { _Encrypt = require('./encrypt'); } catch (e) {}
    }
    return _Encrypt;
}
    const queryVec = await embed.generate(query);

    for (const name of brainNames) {
        // Get brain content
        const b = await load(name);
        const content = b?.content || b?.title || '';

        if (content) {
            const docVec = await embed.generate(content);
            const score = embed.cosineSimilarity(queryVec, docVec);

            // Boost existing attention by semantic score
            const current = getAttention(name);
            const newScore = Math.min(1, current + (score * boost));
            attend(name, newScore);
        }
    }

    return { boosted: brainNames.length };
}

/**
 * Metabolize - decay attention, gc stale cache
 */
function metabolize() {
    // Decay attention
    for (const [brain, score] of _attention) {
        const decayed = (score || 0) * _metabolism.attentionDecay;
        if (decayed < 0.01) _attention.delete(brain);
        else _attention.set(brain, decayed);
    }
    // GC brain cache if over threshold
    if (_brainCache.size > _metabolism.gcThreshold) {
        for (const [name, { ts }] of _brainCache) {
            if (Date.now() - ts > _cacheTTL) {
                _brainCache.delete(name);
            }
        }
    }
}

// ==================== DREAMING ====================
// Background consolidation using cron.JobWorker
let _dreamState = null;
let _dreamEnabled = false;
let _dreamHour = 3;
let _dreamWorker = null;

/**
 * Enable dreaming - schedule via cron.JobWorker
 * Consolidation: merge learnings, extract insights, update brain
 * @param {boolean} enabled - Enable/disable dreaming
 * @param {number} hour - Hour of day to run dream (0-23)
 * @param {boolean} runNow - If true, run immediately instead of scheduling
 */
async function dream(enabled, hour = 3, runNow = false) {
    _dreamEnabled = enabled;
    _dreamHour = hour;
    if (enabled) {
        // If runNow, execute immediately
        if (runNow) {
            const result = await _processDream({ manual: true });
            return { enabled, hour, runNow: true, result };
        }

        // Otherwise schedule via cron
        const cron = getCron();
        if (cron?.JobWorker) {
            _dreamWorker = new cron.JobWorker({ concurrency: 1 });
            _dreamWorker.add('dream', _processDream, { hour });
        }
    }
    return { enabled, hour };
}

/**
 * Process dream job - consolidate corpus learnings
 * Nova Style: Flat brain files at root (reflection.md, errors.md, patterns.md)
 *
 * Full Vant Security Stack:
 * - Recursion guard: prevent infinite dreaming
 * - QoS: rate limiting
 * - RLS: access control
 * - VAF: input validation
 * - Escrow: write approval
 * - Events: lifecycle monitoring
 */
async function _processDream(_payload) {
    // 1. RECURSION GUARD - prevent infinite dreaming loops
    const recursion = getRecursion();
    let qos = null;

    if (recursion) {
        const depthCheck = recursion.check('dream', 3);  // Max 3 nested dreams
        if (!depthCheck.allowed) {
            _emit('dream:blocked', { reason: 'max recursion depth', depth: depthCheck.depth });
            return { error: 'Recursion depth exceeded', code: 'MAX_DEPTH' };
        }
    }

    try {
        // 2. QoS CHECK - rate limiting for dream operations
        qos = getQoS();
        if (qos) {
            if (!qos.canProceed()) {
                _emit('dream:blocked', { reason: 'circuit breaker open' });
                return { error: 'QoS: Circuit breaker open', code: 'QOS_BLOCKED' };
            }
            qos.incrementActive();
        }

        // 3. EMIT START EVENT
        _emit('dream:start', {
            brain: _currentBrain,
            type: _currentBrainType,
            timestamp: Date.now()
        });

        // 4. RLS CHECK - can this user/brain dream?
        // Now with habitat RLS policies configured for _dream:*
        const sandbox = getSandbox();
        if (sandbox && sandbox.rls && sandbox.rls.getHabitat && sandbox.rls.getHabitat()) {
            try {
                await sandbox.rls.checkWrite(
                    { brain: _currentBrain, role: 'dream', roles: ['dream'] },
                    `_dream:${_currentBrain}`,
                    'write'
                );
            } catch (e) {
                _emit('dream:blocked', { reason: 'RLS denied', brain: _currentBrain, error: e.message });
                return { error: 'RLS: Access denied', code: 'RLS_DENIED' };
            }
        }

        // Continue with consolidation...
        const corpus = await loadCorpus();
        const consolidated = { insights: 0, errors: 0, patterns: 0 };

        // Get evolution insights from session
        const evolutionHistory = await getEvolutionHistory();
        const sessionInsights = evolutionHistory.recentInsights || [];

        if (sessionInsights.length === 0) {
            _emit('dream:complete', { reason: 'no insights', consolidated });
            return { consolidated: 0, reason: 'no insights' };
        }

        const timestamp = new Date().toISOString().split('T')[0];

        // VAF: Sanitize insights (input validation)
        const sanitize = (text) => {
            // Remove potential injection patterns
            return text
                .replace(/`/g, "'")
                .replace(/\*/g, '+')
                .replace(/\{\{/g, '{{')
                .replace(/<script/gi, '&lt;script')
                .slice(0, 5000);  // Max insight length
        };

        // Helper: append a section to a ROOT brain file, under a lock.
        //
        // (round 33) Three defects lived in the old single-line call here.
        //   1. `write(filename, filename, body)` composed `<filename>/<filename>.md`
        //      - a NEW nested file - while the dream had read the ROOT
        //      `<filename>.md` from the corpus. The consolidation never landed
        //      in the file it consolidated, and the corpus then listed BOTH
        //      (`reflection` and `reflection/reflection`).
        //   2. The body was `${corpusSnapshot}${section}` - a whole-file rewrite
        //      from a read taken at dream START - with no lock, so two
        //      concurrent dreams both exit 0 and one section vanishes
        //      (measured hasA:false hasB:true), and a peer agent's write made
        //      while the dream ran was reverted the same way.
        //   3. A refused write was still counted as consolidated.
        // The append re-reads the CURRENT body inside lib/lock's mutex, writes
        // only after that read, and reports a verdict the caller counts.
        const appendRootSection = async (filename, section, corpusBody) => {
            const lock = require('./lock');
            // (round 50) The dream appends to ONE brain's file, so the lock is
            // that brain's: a repo-global lock here serialized every unrelated
            // brain's dream behind one another (audit-locks caught the kind
            // outside the §8.5 allowlist, which is what that list is for).
            const lockPath = lock.pathFor('brain-dream', filename);
            const root = _currentBrainType === 'public' ? _brainRoots.public : _brainRoots.private;
            const rel = _brainRel(root, _currentBrain, filename + '.md');
            const out = await lock.withLock(lockPath, async () => {
                const onDisk = _bfsReadRaw(rel);
                // A private copy wins; a public-template row is the fallback so
                // a fresh install consolidates template + section privately.
                const base = typeof onDisk === 'string' ? onDisk
                    : (typeof corpusBody === 'string' ? corpusBody : '');
                const body = base + section;
                let qosCleanup = null;
                try {
                    qosCleanup = await _runBrainSecurityChain('write', {
                        type: 'write',
                        category: filename,
                        key: filename,
                        content: body,
                        userCtx: { brain: _currentBrain, role: 'dream' },
                        habitat: 'default'
                    });
                    _bfsWrite(rel, body);
                    _invalidateAfterWrite(filename, filename);
                    await _piggybackAfterBrainWrite([_currentBrain]);
                    return { success: true, path: rel, bytes: body.length, baseBytes: base.length };
                } catch (e) {
                    _emit('dream:error', { file: filename, error: e.message });
                    return { error: e.message, path: rel, code: (e && typeof e.code === 'string' && e.code) || 'BRAIN_SAVE_FAIL' };
                } finally {
                    if (qosCleanup) qosCleanup();
                }
            }, { waitMs: 10000 });
            if (out && out.aborted) {
                _emit('dream:error', { file: filename, error: 'dream lock held', reason: out.reason });
                return { error: 'dream lock held: ' + out.reason, path: rel, code: 'ELOCKED' };
            }
            return out || { error: 'no verdict', path: rel };
        };

        // Count a file only when its write answered success; name the rest.
        // (round 39) Also count ATTEMPTS and LANDINGS. The three files are
        // locked PER FILE (round 33), so an interruption between them leaves
        // each file individually consistent while the SET is half-written, and
        // a per-file counter alone cannot tell `dream:complete` that. The set
        // verdict is computed below from these two numbers.
        const noteOutcome = (counter, filename, verdict, count) => {
            consolidated.attempted = (consolidated.attempted || 0) + 1;
            if (verdict && verdict.success) {
                consolidated[counter] = count;
                consolidated.landed = (consolidated.landed || 0) + 1;
                return;
            }
            consolidated.failed = consolidated.failed || [];
            consolidated.failed.push(filename);
        };

        // 5. CONSOLIDATE TO reflection.md
        const reflection = corpus.find(c => c.id === 'reflection');
        if (reflection) {
            const insightText = sessionInsights.map(i =>
                `- ${timestamp}: ${sanitize(i.insight)}`
            ).join('\n');

            const newSection = `\n\n---\n\n## Dream Consolidation\n${insightText}\n`;

            const wroteReflection = await appendRootSection('reflection', newSection, reflection.content);
            noteOutcome('insights', 'reflection', wroteReflection, sessionInsights.length);
        }

        // 6. CONSOLIDATE TO errors.md
        const errors = corpus.find(c => c.id === 'errors');
        if (errors) {
            const errorInsights = sessionInsights.filter(i =>
                i.insight.toLowerCase().includes('error') ||
                i.insight.toLowerCase().includes('bug') ||
                i.insight.toLowerCase().includes('fix') ||
                i.insight.toLowerCase().includes('fail')
            );

            if (errorInsights.length > 0) {
                const errorText = errorInsights.map(i =>
                    `- ${timestamp}: ${sanitize(i.insight)}`
                ).join('\n');

                const newErrors = `\n\n---\n\n## Dream Errors\n${errorText}\n`;

                const wroteErrors = await appendRootSection('errors', newErrors, errors.content);
                noteOutcome('errors', 'errors', wroteErrors, errorInsights.length);
            }
        }

        // 7. CONSOLIDATE TO patterns.md
        const patterns = corpus.find(c => c.id === 'patterns');
        if (patterns) {
            const patternInsights = sessionInsights.filter(i =>
                i.insight.toLowerCase().includes('pattern') ||
                i.insight.toLowerCase().includes('approach') ||
                i.insight.toLowerCase().includes('strategy') ||
                i.insight.toLowerCase().includes('learned')
            );

            if (patternInsights.length > 0) {
                const patternText = patternInsights.map(i =>
                    `- ${timestamp}: ${sanitize(i.insight)}`
                ).join('\n');

                const newPatterns = `\n\n---\n\n## Dream Patterns\n${patternText}\n`;

                const wrotePatterns = await appendRootSection('patterns', newPatterns, patterns.content);
                noteOutcome('patterns', 'patterns', wrotePatterns, patternInsights.length);
            }
        }

        // 7.5 (round 39) THE SET VERDICT. Round 33 made each append correct in
        // isolation and stopped counting a refused write, but the three files
        // are locked per file: a dream interrupted between them could report a
        // clean `dream:complete` over a partial set. `complete` is true only
        // when EVERY attempted file landed; `partial` names the middle case
        // (some landed, some did not) so a caller cannot mistake it for either
        // a clean run or a total failure. An empty target set is NOT a clean
        // consolidation, so it answers complete:false / verdict 'empty'.
        {
            const attemptedFiles = consolidated.attempted || 0;
            const landedFiles = consolidated.landed || 0;
            const failedFiles = consolidated.failed || [];
            if (attemptedFiles > 0) {
                consolidated.complete = failedFiles.length === 0;
                consolidated.verdict = failedFiles.length === 0
                    ? 'complete'
                    : (landedFiles > 0 ? 'partial' : 'failed');
                if (landedFiles > 0 && failedFiles.length > 0) consolidated.partial = true;
            } else {
                consolidated.complete = false;
                consolidated.verdict = 'empty';
            }
        }

        // 8. EMIT COMPLETE EVENT
        // (#196 leisure seam) Dream also reviews the want-list: play that is
        // held but untouched ages, and the dream is the one cycle that sees
        // between invocations. Read-only consult — leisure never writes into
        // dream's corpus text and dream never gates on it (isolation rule).
        let leisureReview = null;
        try {
            leisureReview = require('./leisure').dreamReview();
            if (leisureReview && leisureReview.open > 0) {
                consolidated.leisure = { open: leisureReview.open, aging: leisureReview.aging };
            }
        } catch (e) { _emit('dream:error', { file: 'leisure', error: e.message }); }

        _emit('dream:complete', {
            consolidated,
            leisure: leisureReview,
            brain: _currentBrain,
            timestamp: Date.now()
        });

        return consolidated;

    } finally {
        // 9. RELEASE RECURSION & QoS
        if (recursion) {
            recursion.release('dream');
        }
        if (qos) {
            qos.decrementActive();
        }
    }
}

// ==================== SELF-HEALING ====================
// Auto-retry with fallback on failure
const _fallbacks = new Map(); // brain -> fallback brain

/**
 * Register fallback brain for failed loads
 * Usage: brain.onFail('missing', 'identity') // fallback to identity if missing not found
 */
function onFail(brain, fallback) {
    _fallbacks.set(brain, fallback);
    return { brain, fallback };
}

/**
 * Get fallback brain
 */
function _getFallback(brain) {
    return _fallbacks.get(brain);
}

/**
 * Auto-heal - retry with fallback
 */
async function _heal(brain) {
    const fallback = _fallbacks.get(brain);
    if (fallback) {
        getAudit()?.info(`[brain] ${brain} missing, falling back to ${fallback}`);
        return load(fallback);
    }
    return null;
}

// ==================== PRELOAD ====================
// Speculative loading of related brains
const _preloadQueue = [];

/**
 * Preload related brains - adds to queue for async processing
 * Does NOT load directly to avoid recursion depth issues
 */
async function preload(brain) {
    const prediction = predictNext(brain);
    if (prediction) {
        // Only add to queue if not already cached
        const cached = _getCached(prediction);
        if (!cached) {
            _preloadQueue.push(prediction);
        }
    }
    return null;
}

/**
 * Process preload queue
 */
async function _processPreload() {
    while (_preloadQueue.length > 0) {
        const brain = _preloadQueue.shift();
        const cached = _getCached(brain);
        if (!cached) load(brain).catch(() => {});
    }
}

// ==================== FORGETTING ====================
// Synaptic pruning
const _forgetThreshold = 1000; // forget if weight below threshold

/**
 * Prune synapses
 */
function forget(brain) {
    _attention.delete(brain);
    _brainCache.delete(brain);
    // Prune incoming synapses
    for (const [_from, weights] of _synapses) {
        weights.delete(brain);
    }
    // Delete brain's outgoing synapses
    _synapses.delete(brain);
}

// ==================== LIFECYCLE ====================
// Bootstrap and shutdown
const _lifecycle = {
    bootstrap: [],
    shutdown: []
};

/**
 * Register bootstrap hook
 */
function onBootstrap(fn) {
    _lifecycle.bootstrap.push(fn);
}

/**
 * Run bootstrap
 */
async function bootstrap() {
    // Restore neuron state from disk
    const saved = getNeuronState();
    if (saved.synapses) {
        for (const [from, weights] of Object.entries(saved.synapses)) {
            for (const [to, weight] of Object.entries(weights)) {
                _synapses.set(from, new Map([[to, weight]]));
            }
        }
    }
    if (saved.attention) {
        for (const [brain, score] of Object.entries(saved.attention)) {
            _attention.set(brain, score);
        }
    }

    // Run bootstrap hooks (includes lessons restore via onBootstrap)
    for (const fn of _lifecycle.bootstrap) {
        await fn();
    }
    // Start metabolism tick every minute (saves state)
    // 0.8.6: registered with boot's timer lifecycle (was bare setInterval)
    const _bootMod = (() => { try { return require('./boot'); } catch (e) { return null; } })();
    const _tick = () => {
        metabolize();
        _saveState({ synapses: Object.fromEntries([..._synapses].map(([k, v]) => [k, Object.fromEntries(v)])),
                  attention: Object.fromEntries(_attention) });
    };
    if (_bootMod && _bootMod.registerTimer) {
        _bootMod.registerTimer('brain.metabolize', _tick, 60000);
    } else {
        setInterval(_tick, 60000);
    }
}

/**
 * Restore reflection.md from brain state on boot
 * Nova Style: Flat brain files - restore to reflection.md
 */
async function _restoreLessonsFromState(state) {
    try {
        const corpus = await loadCorpus();
        const reflection = corpus.find(c => c.id === 'reflection');

        // If reflection.md exists, nothing to restore (user may have manually edited)
        if (reflection && reflection.content && reflection.content.length > 10) {
            // Check if already has Dream Consolidation section
            if (reflection.content.includes('## Dream Consolidation')) {
                return { restored: false, reason: 'has_dream_content' };
            }
        }

        // Get recent insights from state
        const insights = state?.recentInsights || [];

        // If no recentInsights in state, just ensure reflection exists (it already does)
        if (insights.length === 0) {
            return { restored: false, reason: 'no_insights' };
        }

        // Convert recentInsights to reflection format
        const insightText = insights.map(i =>
            `- Boot restore: ${i.insight}`
        ).join('\n');

        const restoreSection = `\n---\n\n## Boot Restore\n${insightText}\n`;
        const updatedReflection = reflection ? `${reflection.content}${restoreSection}` :
            `# Reflection\n\nLooking back at work done.\n\n## Boot Restore\n${insightText}\n`;

        await write('reflection', 'restored', updatedReflection);
        return { restored: true, insights: insights.length };

    } catch (e) {
        return { restored: false, error: e.message, code: (e && typeof e.code === 'string' && e.code) || 'BRAIN_LOAD_FAIL' };
    }
}

/**
 * Register shutdown hook
 */
function onShutdown(fn) {
    _lifecycle.shutdown.push(fn);
}

/**
 * Run shutdown
 */
async function shutdown() {
    // Save neuron state
    _saveState({ synapses: Object.fromEntries([..._synapses].map(([k, v]) => [k, Object.fromEntries(v)])),
                attention: Object.fromEntries(_attention) });

    // Stop watcher
    if (_watcher) {
        _watcher.close();
        _watcher = null;
    }
    // Clear cache
    // (remote/watch/cache census, 2026-10-27) _cache is LAZY — null until
    // getCache() ever ran, and a fresh-module shutdown() crashed here with
    // 'Cannot read properties of null'. Guard it; an unused cache has
    // nothing to clear.
    if (_cache) _cache.clear();
    // Run shutdown hooks
    for (const fn of _lifecycle.shutdown) {
        await fn();
    }
}

// ==================== REMOTE TUNNEL ====================
// (vant#814) The remote brain read used the GLOBAL fetch: no deadline, no
// SSRF/redirect wall, and EVERY failure folded into `null` - so a stuck remote
// held the read forever and a refused one was indistinguishable from a brain
// that has no such document. It rides `lib/network.fetchJson` now (deadline,
// the internal-IP wall, the breaker), a 404/410 stays an ABSENCE (the old
// `!res.ok` shape), and any other failure is EMITTED before answering null.
const REMOTE_FETCH_TIMEOUT_MS = 10000;

// A remote brain URL is the OPERATOR's trust decision (setRemoteURL /
// VANT_REMOTE_URL), and a literal loopback door is the documented dev/test
// case. The SSRF wall's domain check refuses every loopback origin, so the
// fetch opts out of THAT check for a literal loopback host only - never for a
// name that merely resolves to one, and never for the internal-IP wall
// (metadata, private ranges) which stays on for every other URL.
function _isLiteralLoopback(hostname) {
    const h = String(hostname || '').replace(/^\[|\]$/g, '').toLowerCase();
    return h === 'localhost' || h === '::1' || /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(h);
}

async function _fetchRemote(name, opts = {}) {
    if (!_remoteURL) return null;
    const url = _remoteURL.replace(/\/$/, '') + '/brain/' + encodeURIComponent(name) + '.json';
    const network = getNetwork();
    if (!network || typeof network.fetchJson !== 'function') {
        // `reason`, not `code`: this is a diagnostic payload, not a refusal a
        // caller receives (the read answers null). A `code:` here reads as an
        // unmapped wire code to the status census (T1023 follow-up).
        _emit('brain:remote:failed', { url, reason: 'network-unavailable', message: 'lib/network is not loadable', timestamp: Date.now() });
        return null;
    }
    let loopback = false;
    try { loopback = _isLiteralLoopback(new URL(url).hostname); } catch (eUrl) { loopback = false; }
    try {
        const data = await network.fetchJson(url, loopback
            ? { timeout: REMOTE_FETCH_TIMEOUT_MS, skipDomainCheck: true }
            : { timeout: REMOTE_FETCH_TIMEOUT_MS });
        return data && typeof data === 'object' ? data : null;
    } catch (e) {
        const status = e && e.status;
        if (status === 404 || status === 410) return null;   // absent, not broken
        const code = (e && e.code) || 'NETWORK_ERROR';
        _emit('brain:remote:failed', {
            url,
            code,
            status: status === undefined ? null : status,
            message: (e && e.message) || String(e),
            timestamp: Date.now()
        });
        // `strict` (remote MODE) separates an OUTAGE from an ABSENCE: a brain
        // the operator pointed at a remote cannot answer "no such document"
        // when the remote is down, and answering null there reads as an empty
        // brain - the fail-open shape (round 18's law: a refusal must not share
        // a shape with an empty success). Dual/private/public mode keeps the
        // total `null` contract, because there the remote is not the source.
        if (opts.strict) {
            throw new errors.VantError(
                'Brain: the configured remote is unreachable - ' + url + ' (' + code + ')',
                { code: errors.CODES.BRAIN_REMOTE_UNREACHABLE, retryable: true,
                  details: { url, status: status === undefined ? null : status, cause: code } });
        }
        return null;
    }
}

// ==================== MULTI-BRAIN REGISTRY ====================
// Lazy-load brain registry for multi-brain support
let _brainRegistry = null;
// ==================== MULTI-BRAIN STATE ====================
// Multi-brain support: stack-based loading of multiple brains
let _currentBrain = 'vant';  // Current active brain name
let _currentBrainType = 'public';  // 'private' or 'public'
// (round-26) IN-PROCESS ACTIVE-BRAIN OVERRIDE (see withActiveBrain). Deliberately
// NOT the stack: the stack is persisted state (`brain.pushBrain` writes
// models/state.json), so a read-only aggregator that wants "now this brain"
// must never ride it. A stack member pushed again is a no-op by design, which
// is exactly why the old push/collect/pop loops in cron and consensus never
// changed the active brain at all.
let _activeBrainOverride = null;
let _brainMode = 'shared';    // Default isolation mode: silo|shared|governance
let _brainRoots = {
    private: 'models/private',
    public: 'models/public'
};
// Initialize stack from state file synchronously on module load
// (slice 4: through the brain FileStore — containment/symlink checks apply)
// Module-load IIFE: plain fs on the fixed state.json path. Do NOT construct
// the brain FileStore here - storage.js requires brain.js during its own
// load (see note above), so any storage require at module-load time deadlocks.
// The fresh-install advisory is printed at most once per process. Declared
// with the module's top-level state: the loader that emits it runs at load
// time, so a `let` further down the file is in its temporal dead zone.
let _freshInstallNoticed = false;

/**
 * Decode the raw state.json bytes for the boot IIFE. With encryption off the
 * stock plaintext path is unchanged. With encryption on a sealed pointer is
 * unsealed (including the FileStorage compress-then-encrypt pipeline), and a
 * plaintext pointer fails closed with the shared migration refusal instead of
 * being parsed in the clear.
 */
function _decodeStatePointerRaw(raw, fullPath) {
    const shared = require('./storage/shared');
    if (!shared.assertStorageEncryptConfig().enabled) return raw;
    let text = raw;
    if (text.startsWith(shared.BRAIN_SEAL_PREFIX)) {
        text = shared.unsealBrainContent(text, process.env.VANT_STORAGE_KEY || null);
    } else if (text.trim() !== '') {
        throw shared.brainPlaintextMigrationError(fullPath);
    }
    if (text.startsWith('vant-gz:v1:')) {
        const zlib = require('zlib');
        text = zlib.gunzipSync(Buffer.from(text.slice('vant-gz:v1:'.length), 'base64')).toString('utf8');
    }
    return text;
}

let _brainStack = (function() {
    // (issue #232, read-path) three honest exits at boot: missing state.json
    // is the legitimate fresh-install default; corrupt/unreadable content is
    // the SAME default but faults loudly; schema violations are sanitied
    // loudly (bad stack/currentBrain values never reach the pointer). The
    // pointer side is DERIVED from the tree on every default path — the old
    // silent exit kept _currentBrainType='public' while private trees
    // existed, which is the lineage mix #232's read rows measure.
    try {
        const statePath = path.resolve(_brainModelsRoot, 'state.json');
        const raw = _decodeStatePointerRaw(fs.readFileSync(statePath, 'utf8'), statePath);
        // An EMPTY state.json is the fresh-install shape (the container image
        // ships a touched file, and operators touch it by hand), not
        // corruption: same default, same pointer side, no fault banner.
        if (!raw.trim()) {
            console.error(`[brain] state.json empty (fresh install) — starting with defaults (${path.basename(_brainModelsRoot)}${path.sep}state.json will be written on first save)`);
            _derivePointerSide({ freshInstall: true });
            return ['vant'];
        }
        const state = JSON.parse(raw);
        if (state.stack !== undefined || state.currentBrain !== undefined) _derivePointerSide();
        if (state.stack && Array.isArray(state.stack)) {
            // (pass 290, issue #224) ONE truth (same law as _loadState):
            // state.currentBrain is the authority, the stack head only the
            // fallback. Stack-head-first booted fresh processes on stack[0]
            // even when the field disagreed (brain-registry status vs
            // models/state.json read two different currents).
            const stack = _sanitizeBrainStack(state.stack);
            if (stack.length === 0) {
                _stateSchemaFault('no valid brain names left in stack', state.stack);
                _derivePointerSide();
                return ['vant'];
            }
            if (state.currentBrain && _validBrainSegment(state.currentBrain)) {
                _currentBrain = state.currentBrain;
                // (#112) same heal as _loadState: the stack must contain its
                // active brain, so a pointer the stack dropped is restored.
                if (!stack.includes(_currentBrain)) stack.unshift(_currentBrain);
            } else {
                if (state.currentBrain != null) {
                    _stateSchemaFault('currentBrain is not brain-shaped', state.currentBrain);
                }
                _currentBrain = stack[0];
            }
            // Pointer side: derived for the current brain (kept probe-then-set
            // with the silent 'public' exit before — the same wrong-shape).
            _derivePointerSide();
            return stack;
        }
        if (state.stack != null) {
            _stateSchemaFault('stack is not an array', state.stack);
            _derivePointerSide();
            return ['vant'];
        }
    } catch (e) {
        if (e && e.code === 'ENOENT') {
            // (issues #244) missing state.json is the legitimate FRESH-INSTALL
            // default — it has a friendly path and is NOT a data-loss case, so
            // it gets an informational line, never the schema-fault banner that
            // suggests truncated/corrupt content. Named with the basename so
            // the operator knows exactly which file would be created.
            // stderr, not stdout (vant#275 release lane): machine-parsed
            // stdout must stay pure - `vant --version` answered with the
            // notice riding the real version; the ladder caught it.
            // Once per process: the loader runs more than once per command
            // (two stack reads), and the same advisory twice reads as two
            // problems. The round-397 latch-by-message rule.
            if (!_freshInstallNoticed && process.env.VANT_FRESH_STATE_QUIET !== '1') {
                _freshInstallNoticed = true;
                console.error(`[brain] state.json missing (fresh install) — starting with defaults (${path.basename(_brainModelsRoot)}${path.sep}state.json will be created on first save)`);
            }
            _derivePointerSide({ freshInstall: true });
            return ['vant'];
        }
        if (e && e.code === 'STORAGE_BRAIN_PLAINTEXT_MIGRATION_REQUIRED') {
            // Boot does not serve a plaintext pointer under encryption-on, but
            // the module still loads so brain.migrateAtRest() can seal it.
            console.error('[brain] ' + e.message);
            try {
                require('./event').emit('brain:state-fault', {
                    where: 'state.json encryption-at-rest migration required',
                    offender: String(e.code),
                    timestamp: Date.now()
                });
            } catch (err) { /* bus never blocks */ }
            _derivePointerSide();
            return ['vant'];
        }
        // content/input faults stay LOUD, but honest about the cause: the
        // underlying message is named in FULL — never a mid-path truncation
        // that turns a fixable cause into an unfixable mystery (issue #244
        // sighting: "open '<brain-root>/models/state.json" with no filename,
        // quote open).
        const why = e && e.name === 'SyntaxError' ? 'invalid JSON' : `${(e && e.code) || (e && e.name) || 'unknown'}: ${String((e && e.message) || e)}`;
        _stateSchemaFault('unreadable (truncated/corrupt)', why);
    }
    _derivePointerSide();
    return ['vant'];
})();

// Load a stack of brains (e.g., ['vant', 'my-research'])
/**
 * NEW (v0.8.6): Unified brain read - reads any brain file by name
 * Supports all extensions via format.js
 * @param {string} name - Brain name (without extension)
 * @param {object} opts - { type: 'private'|'public', format: true }
 * @returns {object} { data, content, format, source }
 */
async function read(name, opts = {}) {
    // Name is interpolated into the store path - validate first (slice 4)
    if (!_validBrainSegment(name)) return null;
    const type = opts.type || 'private';
    // (read-side trust gate, #233-2 fix) the succession trust floor is
    // ENFORCED here, on every PRIVATE-scope resolution (default reads are
    // private-pinned). high/medium — the default for every existing
    // install — is unchanged; low refuses private state (config may name
    // its minimal core via succession.trust.core; public trees stay open
    // for reference); none keeps only identity. Refusal shape is the
    // seam's own honest one: null, with the floor named loudly. There is
    // deliberately no code-side bypass — trust is operator policy.
    if (type === 'private') {
        let verdict = null;
        try { verdict = require('./succession').privateReadVerdict(name); } catch (e) { verdict = null; }
        if (verdict && verdict.allowed === false) {
            console.warn(`[brain] trust floor refuses private read "${name}" (level ${verdict.level}): ${verdict.reason}`);
            try { require('./event').emit('brain:trust-floor-refusal', { name, level: verdict.level, reason: verdict.reason, timestamp: Date.now() }); } catch (e2) { console.warn('[brain] trust-floor refusal event failed:', e2 && e2.message); }
            return null;
        }
    }
    const brain = opts.brain;  // Optional: specify a specific brain
    const format = _getFormat();
    const extensions = format?.DEFAULT_EXTENSIONS || ['.md'];

    // Get brain path - support specific brain via opts.brain
    let root;
    if (brain && type === 'private') {
        // Read from a specific private brain (e.g., 'nova', 'vant')
        if (!_validBrainName(brain)) return null;
        root = path.join(_brainRoots.private, brain);
    } else if (brain) {
        // (pass 72, issue #96) opts.brain now targets PUBLIC trees too -
        // restore/read drills need to read another agent's public memory
        // explicitly. Mirrors the private branch above.
        if (!_validBrainName(brain)) return null;
        root = path.join(_brainRoots.public, brain);
    } else {
        root = type === 'private' ? getBrainPath() : getPublicPath();
    }

    // Try each extension (slice 4: reads through the brain FileStore)
    for (const ext of extensions) {
        const rel = _brainRel(root, name + ext);
        if (_bfsHas(rel)) {
            const content = _bfsRead(rel);
            const formatName = ext === '.md' ? 'md' :
                             ext === '.json' ? 'json' :
                             ext === '.yaml' || ext === '.yml' ? 'yaml' : 'txt';

            // Parse content based on format
            let data = content;
            if (format?.parse && formatName !== 'txt') {
                const parsed = format.parse(content, { format: formatName });
                data = parsed.data || content;
            }

            return {
                data,
                content,
                format: formatName,
                source: type,
                // The label names the brain whose ROOT was read, never the
                // module-load pointer: `_currentBrain` ignores a VANT_BRAIN pin
                // (round 195), so a pinned read labelled its answer with the
                // default brain (measured: VANT_BRAIN=cap-probe read identity.md
                // from cap-probe and answered brain:'vant' - the path beside it
                // was right, the name was not).
                brain: brain || path.basename(root),
                path: path.join(root, name + ext)
            };
        }
    }

    // Dual-mode public fallback (0.8.6 migration compat): main's
    // _loadBrain fell back private→public in dual mode; axolotl's read()
    // lost that. A migrated legacy user's whole brain lives in public —
    // without this, plain read() misses files that corpus/older versions
    // returned. Only when the caller did NOT pin an explicit type.
    // (round 14) `!brain` is load-bearing: a PINNED read that missed returned
    // the ACTIVE brain's public file while labelling it with the pinned name
    // (source:'public', brain:'nova') — a read of one brain answered with
    // another brain's content. A pinned read is targeted; it never resolves
    // through the active tree.
    if (!opts.type && !brain && _mode !== 'private' && _mode !== 'public') {
        const publicRoot = getPublicPath();
        for (const ext of extensions) {
            const rel = _brainRel(publicRoot, name + ext);
            if (_bfsHas(rel)) {
                const content = _bfsRead(rel);
                const formatName = ext === '.md' ? 'md' :
                                 ext === '.json' ? 'json' :
                                 ext === '.yaml' || ext === '.yml' ? 'yaml' : 'txt';
                let data = content;
                if (format?.parse && formatName !== 'txt') {
                    const parsed = format.parse(content, { format: formatName });
                    data = parsed.data || content;
                }
                return {
                    data,
                    content,
                    format: formatName,
                    source: 'public',
                    brain: brain || path.basename(publicRoot),
                    path: path.join(publicRoot, name + ext)
                };
            }
        }
    }

    // (pass 75, issue #99 — owner ruling) OPT-IN cross-brain stack fallback:
    // a key missing from the active brain's trees can resolve from the brain
    // BELOW it on the stack — the 'dialect stacked on a baseline' semantic
    // for the pub-baseline route. NOT default-on: it would change precedence
    // for every consumer. Skipped when the caller pinned an explicit brain
    // or type (that is a targeted read, not a resolution request).
    if (opts.stackFallback && !brain && !opts.type && Array.isArray(_brainStack) && _brainStack.length > 1) {
        for (const lower of _brainStack.slice(1)) {
            if (!_validBrainSegment(lower) || lower === _currentBrain) continue;
            const lowerPrivateRoot = path.join(_brainRoots.private, lower);
            const lowerPublicRoot = path.join(_brainRoots.public, lower);
            for (const [lowerRoot, lowerType] of [[lowerPrivateRoot, 'private'], [lowerPublicRoot, 'public']]) {
                for (const ext of extensions) {
                    const rel = _brainRel(lowerRoot, name + ext);
                    if (_bfsHas(rel)) {
                        const content = _bfsRead(rel);
                        const formatName = ext === '.md' ? 'md' :
                                         ext === '.json' ? 'json' :
                                         ext === '.yaml' || ext === '.yml' ? 'yaml' : 'txt';
                        let data = content;
                        if (format?.parse && formatName !== 'txt') {
                            const parsed = format.parse(content, { format: formatName });
                            data = parsed.data || content;
                        }
                        return {
                            data,
                            content,
                            format: formatName,
                            source: lowerType,
                            brain: lower,
                            viaStack: true,
                            viaStackPosition: _brainStack.indexOf(lower),
                            path: path.join(lowerRoot, name + ext)
                        };
                    }
                }
            }
        }
    }

    return null;  // Not found
}

/**
 * Load a file using format.js
 * @param {string} filePath - Path to file
 * @param {object} opts - format options
 * @returns {object} { data, content, format, error }
 */
async function loadFile(filePath, opts = {}) {
    const format = _getFormat();
    if (!format?.loadFile) {
        return { error: 'format.js not available' };
    }
    return format.loadFile(filePath, opts);
}

/**
 * Save a file using format.js
 * @param {string} filePath - Path to file
 * @param {object} data - Data to save
 * @param {object} opts - format options
 * @returns {object} { success, error }
 */
async function saveFile(filePath, data, opts = {}) {
    const format = _getFormat();
    if (!format?.saveFile) {
        return { error: 'format.js not available' };
    }
    const result = await format.saveFile(filePath, data, opts);
    // T1245-VANT-HD72M: a successful save through this facade must be visible
    // to a following loadCorpus()/search in the same process. Handlers that
    // call format.saveFile directly still own their own invalidation.
    if (!result || !result.error) invalidateCorpusCache();
    return result;
}

/**
 * Seal a brain tree in place (vant#591).
 *
 * Idempotent: a file already carrying `vant-enc:v1:` is decrypted to verify it
 * and left alone, so a second run seals 0 and never double-encrypts. A
 * plaintext file is sealed, decrypted back, compared to the original, and only
 * then atomically replaced. Any failure lands in `errors` and makes `ok:false`;
 * a partial migration is never reported as clean.
 *
 * Text files only. A brain can hold images (stego artifacts) and other binary
 * payloads; sealing those as if they were UTF-8 would corrupt them.
 */
/**
 * When encryption-on made the boot IIFE refuse a plaintext state.json, derive
 * the active brain root from that raw pointer only for the migration pass.
 * Migration is the authorized reader of plaintext (it is about to seal it).
 */
function _migrationRootFromPlaintextPointer(modelsRoot) {
    const shared = require('./storage/shared');
    if (!modelsRoot || !shared.isStorageEncryptionEnabled()) return null;
    const primitives = require('./primitives');
    let raw;
    try {
        raw = primitives.readFileSync(path.join(modelsRoot, 'state.json'), 'utf8');
    } catch (e) {
        return null;
    }
    if (!raw || raw.startsWith(shared.BRAIN_SEAL_PREFIX)) return null;
    let parsed;
    try { parsed = JSON.parse(raw); } catch (e) { return null; }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    let name = _validBrainSegment(parsed.currentBrain) ? parsed.currentBrain : null;
    if (!name && Array.isArray(parsed.stack)) {
        const found = parsed.stack.find((entry) => _validBrainSegment(entry));
        if (found) name = found;
    }
    if (!name) return null;
    const priv = path.join(modelsRoot, 'private', name);
    if (primitives.isDirectoryPath(priv)) return priv;
    const pub = path.join(modelsRoot, 'public', name);
    if (primitives.isDirectoryPath(pub)) return pub;
    return null;
}

const _SEALABLE = /\.(md|txt|json|ya?ml|ini|svg|cjs|js|mjs|ts)$/i;

/**
 * Scrub legacy plaintext WAL records and blob shadows inside one `.wal` dir.
 * Records re-journaled sealed by Wal.scrubPlaintext(); unreferenced plaintext
 * blobs are removed. Anything that still cannot be proven sealed lands in
 * report.errors so a partial migration is never reported clean.
 */
function _scrubMigrationWal(walDir, enc, shared, report, doneWalDirs) {
    const resolved = path.resolve(walDir);
    if (doneWalDirs.has(resolved)) return;
    doneWalDirs.add(resolved);
    const base = path.dirname(resolved);
    const logPath = path.join(resolved, 'wal.log');
    const blobsDir = path.join(resolved, 'blobs');
    let logStat = null;
    try {
        logStat = primitives.lstatSync(logPath);
    } catch (e) {
        if (e && e.code !== 'ENOENT') report.errors.push(logPath + ': ' + (e.code || e.message));
    }
    if (logStat && !logStat.isFile()) {
        report.errors.push(logPath + ': WAL log is not a regular file');
        return;
    }
    const { Wal } = require('./wal');
    const wal = new Wal(base, {
        enabled: true,
        seal: (value) => shared.sealBrainContent(value, enc.key),
        open: (value) => shared.unsealBrainContent(value, enc.key)
    });
    let scrub = null;
    try {
        scrub = wal.scrubPlaintext();
    } catch (e) {
        report.errors.push(logPath + ': plaintext WAL scrub failed: ' + (e && (e.message || e)));
    }
    if (scrub && scrub.scrubbed > 0) report.walScrubbed += scrub.scrubbed;
    if (scrub && scrub.reason && scrub.reason !== 'missing' && scrub.reason !== 'already-sealed') {
        report.errors.push(logPath + ': plaintext WAL scrub ' + scrub.reason);
    }

    const referenced = new Set();
    if (logStat) {
        {
            let raw = null;
            try {
                raw = primitives.readFileSync(logPath, 'utf8');
            } catch (e) {
                report.errors.push(logPath + ': ' + (e && (e.code || e.message)));
            }
            if (raw !== null) {
                for (const line of raw.split('\n').filter(Boolean)) {
                    let rec = null;
                    try {
                        rec = JSON.parse(line);
                    } catch (e) {
                        report.errors.push(logPath + ': unparseable WAL record cannot be proven sealed');
                        continue;
                    }
                    if (!rec || typeof rec !== 'object') {
                        report.errors.push(logPath + ': malformed WAL record cannot be proven sealed');
                        continue;
                    }
                    if (typeof rec.inline === 'string') {
                        if (rec.sealed !== true || !rec.inline.startsWith(shared.BRAIN_SEAL_PREFIX)) {
                            report.errors.push(logPath + ': plaintext inline WAL record remains');
                        } else {
                            try {
                                shared.unsealBrainContent(rec.inline, enc.key);
                            } catch (e) {
                                report.errors.push(logPath + ': unopenable sealed inline WAL record remains');
                            }
                        }
                    }
                    if (rec.blob !== undefined) {
                        const name = String(rec.blob);
                        if (!/^[0-9a-f]{64}$/.test(name)) {
                            report.errors.push(logPath + ': invalid WAL blob name ' + name.slice(0, 80));
                            continue;
                        }
                        referenced.add(name);
                        const blobPath = path.join(blobsDir, name);
                        let blobStat = null;
                        try {
                            blobStat = primitives.lstatSync(blobPath);
                        } catch (e) {
                            if (e && e.code !== 'ENOENT') report.errors.push(blobPath + ': ' + (e.code || e.message));
                        }
                        if (!blobStat) continue; // no blob bytes remain to leak
                        if (!blobStat.isFile()) {
                            report.errors.push(blobPath + ': WAL blob is not a regular file');
                            continue;
                        }
                        let blobRaw = null;
                        try {
                            blobRaw = primitives.readFileSync(blobPath, 'utf8');
                        } catch (e) {
                            report.errors.push(blobPath + ': ' + (e && (e.code || e.message)));
                        }
                        if (blobRaw === null) continue;
                        if (!blobRaw.startsWith(shared.BRAIN_SEAL_PREFIX)) {
                            report.errors.push(blobPath + ': plaintext WAL blob remains');
                            continue;
                        }
                        try {
                            shared.unsealBrainContent(blobRaw, enc.key);
                        } catch (e) {
                            report.errors.push(blobPath + ': unopenable sealed WAL blob remains');
                        }
                    }
                }
            }
        }
    }

    let blobEntries = null;
    try {
        blobEntries = primitives.readdirSync(blobsDir, { withFileTypes: true });
    } catch (e) {
        if (e && e.code !== 'ENOENT') report.errors.push(blobsDir + ': ' + (e.code || e.message));
    }
    if (blobEntries) {
        for (const ent of blobEntries) {
            const full = path.join(blobsDir, ent.name);
            if (ent.isSymbolicLink() || !ent.isFile()) {
                report.skipped++;
                continue;
            }
            let raw = null;
            try {
                raw = primitives.readFileSync(full, 'utf8');
            } catch (e) {
                report.errors.push(full + ': ' + (e && (e.code || e.message)));
                continue;
            }
            if (raw.startsWith(shared.BRAIN_SEAL_PREFIX)) continue;
            if (referenced.has(ent.name)) {
                report.errors.push(full + ': referenced plaintext WAL blob remains');
                continue;
            }
            try {
                primitives.unlinkSync(full);
                report.walBlobsRemoved++;
            } catch (e) {
                report.errors.push(full + ': could not remove orphan plaintext WAL blob');
            }
        }
    }

    let walEntries = null;
    try {
        walEntries = primitives.readdirSync(resolved, { withFileTypes: true });
    } catch (e) {
        if (e && e.code !== 'ENOENT') report.errors.push(resolved + ': ' + (e.code || e.message));
    }
    if (walEntries) {
        for (const ent of walEntries) {
            if (ent.name !== 'wal.log' && ent.name !== 'blobs') report.skipped++;
        }
    }
}

function migrateAtRest(options = {}) {
    const shared = require('./storage/shared');
    const enc = shared.brainEncryptionConfig(options);
    if (!enc.enabled) {
        throw new errors.VantError(
            'migrateAtRest: encryption is not enabled (set VANT_STORAGE_KEY and VANT_STORAGE_ENCRYPT=1 or required)',
            { code: 'E_BRAIN_ENCRYPT_DISABLED', retryable: false }
        );
    }
    const explicitRoot = options.root !== undefined && options.root !== null;
    // Default call covers the active brain tree, the models-root state pointer
    // and the audit-rotate family/receipt. A specific { root } stays scoped to
    // that tree; pass modelsRoot explicitly when sealing a tree elsewhere and
    // its models files.
    const modelsRoot = options.modelsRoot
        ? path.resolve(options.modelsRoot)
        : (explicitRoot ? null : path.resolve(process.cwd(), 'models'));
    const root = path.resolve(options.root
        || _migrationRootFromPlaintextPointer(modelsRoot)
        || getBrainPath());
    const atomicWriteFile = require('./primitives').atomicWriteFile;
    const report = { root, scanned: 0, sealed: 0, alreadySealed: 0, verified: 0, skipped: 0, walScrubbed: 0, walBlobsRemoved: 0, errors: [], ok: true };
    const doneWalDirs = new Set();

    const sealOne = (full, optional = false) => {
        report.scanned++;
        let raw;
        try {
            raw = primitives.readFileSync(full, 'utf8');
        } catch (e) {
            if (optional && e && e.code === 'ENOENT') { report.scanned--; return; }
            report.errors.push(full + ': ' + (e && (e.code || e.message)));
            return;
        }
        try {
            if (raw.startsWith(shared.BRAIN_SEAL_PREFIX)) {
                shared.unsealBrainContent(raw, enc.key);
                report.alreadySealed++;
                report.verified++;
            } else {
                const sealed = shared.sealBrainContent(raw, enc.key);
                if (shared.unsealBrainContent(sealed, enc.key) !== raw) {
                    throw new errors.VantError('round-trip mismatch; file left untouched', {
                        code: 'E_BRAIN_SEAL_ROUNDTRIP', retryable: false
                    });
                }
                atomicWriteFile(full, sealed);
                report.sealed++;
                report.verified++;
            }
        } catch (e) {
            report.errors.push(full + ': ' + (e && e.message));
        }
    };

    const walk = (dir) => {
        for (const ent of primitives.readdirSync(dir, { withFileTypes: true })) {
            const full = path.join(dir, ent.name);
            if (ent.isSymbolicLink()) { report.skipped++; continue; }
            if (ent.name === '.wal') {
                if (ent.isDirectory()) _scrubMigrationWal(full, enc, shared, report, doneWalDirs);
                else report.skipped++;
                continue;
            }
            if (ent.isDirectory()) { walk(full); continue; }
            if (!ent.isFile()) { report.skipped++; continue; }
            if (!_SEALABLE.test(ent.name)) { report.skipped++; continue; }
            sealOne(full);
        }
    };
    if (primitives.lstatSync(root, { throwIfNoEntry: false })) walk(root);

    if (modelsRoot) {
        const auditDir = path.join(modelsRoot, 'audit-rotate');
        try {
            // readdirSync answers [] on ENOENT and throws on other errors, so
            // missing archives stay quiet while unreadable ones fail closed.
            const entries = require('./primitives').readdirSync(auditDir, { withFileTypes: true });
            for (const ent of entries) {
                if (!ent.isFile() || !/^(?:audit-\d+\.json|\.audit-pruned\.json)$/.test(ent.name)) continue;
                sealOne(path.join(auditDir, ent.name));
            }
        } catch (e) {
            report.errors.push(auditDir + ': ' + (e && (e.code || e.message)));
        }
        // The state pointer has no audit archive name pattern; a missing
        // state.json is a fresh install, not a migration error.
        sealOne(path.join(modelsRoot, 'state.json'), true);
        const modelsWal = path.join(modelsRoot, '.wal');
        try {
            const walStat = primitives.lstatSync(modelsWal, { throwIfNoEntry: false });
            if (walStat && walStat.isDirectory()) {
                _scrubMigrationWal(modelsWal, enc, shared, report, doneWalDirs);
            } else if (walStat) {
                report.skipped++;
            }
        } catch (e) {
            if (!e || e.code !== 'ENOENT') report.errors.push(modelsWal + ': ' + (e && (e.code || e.message)));
        }
        const modelsSnapshots = path.join(modelsRoot, '.snapshots');
        if (path.resolve(modelsSnapshots) !== path.resolve(root, '.snapshots') && primitives.lstatSync(modelsSnapshots, { throwIfNoEntry: false })) {
            try {
                walk(modelsSnapshots);
            } catch (e) {
                report.errors.push(modelsSnapshots + ': ' + (e && (e.code || e.message)));
            }
        }
    }
    report.ok = report.errors.length === 0;
    return report;
}

// Merge content across brains in layer stack
// Returns merged view of keys across all brains in stack
async function merge(keys, options = {}) {
    const stack = getStack();
    const results = {};
    const errors = [];

    // Save current brain state
    const originalBrain = currentBrain();
    const originalType = _currentBrainType;

    try {
        for (const key of (Array.isArray(keys) ? keys : [keys])) {
            const values = [];

            // Check each brain in stack order (top to bottom)
            for (const brainName of stack) {
                try {
                    // Switch to this brain temporarily
                    switchBrain(brainName, 'private');

                    // Load the key from this brain
                    const result = await load(key, options);
                    if (result && !result.error) {
                        values.push({ brain: brainName, content: result.content || result.data });
                    }
                } catch (e) {
                    // Skip errors, continue to next brain
                }
            }

            if (values.length > 0) {
                results[key] = values;
            } else if (options.requireAll) {
                errors.push({ key, error: 'not found in any brain' });
            }
        }
    } finally {
        // Restore original brain
        switchBrain(originalBrain, originalType);
    }

    return { results, errors, stack };
}

// Write to specific brain in stack
async function writeTo(brain, key, data, options = {}) {
    // (pass 41 live-fire fix) This was BORN BROKEN in the multibrain commit:
    // it called storage.set(), which exists on StateStorage only -
    // BrainStorage has get/write but no set - so every call threw
    // 'storage.set is not a function'. Zero callers existed (why nothing
    // noticed), but the export advertised a working API. Route through the
    // same write() security chain as every other brain write
    // (VAF->QoS->Escrow), pinning the target brain via options.brain -
    // which write() has supported all along.
    if (!brain || typeof brain.name !== 'string' || !brain.name) {
        throw new errors.VantError('writeTo: brain { name, type } required', { code: errors.CODES.VAF_INPUT_INVALID });
    }
    if (brain.type !== undefined && brain.type !== 'private' && brain.type !== 'public') {
        throw new errors.VantError('writeTo: brain.type must be private or public', { code: errors.CODES.VAF_INPUT_INVALID });
    }
    if (typeof key !== 'string' || !key) {
        throw new errors.VantError('writeTo: key required', { code: errors.CODES.VAF_INPUT_INVALID });
    }
    // The name and the key are PATH SEGMENTS, not labels: path.join(root,
    // brain.name, key) with a '../..' in either walked out of models/. The
    // storage layer refused it, but answered `{ error: 'Security: Path
    // blocked' }` - a refusal the caller reads as a value, so a hostile (or
    // merely mistaken) target looked like a completed write. Validate here,
    // and refuse typed.
    if (!_validBrainSegment(brain.name)) {
        throw new errors.VantError('writeTo: unsafe brain name', { code: errors.CODES.VAF_PATH_BLOCKED, retryable: false });
    }
    if (!_validBrainRelPath(key)) {
        throw new errors.VantError('writeTo: unsafe key path', { code: errors.CODES.VAF_PATH_BLOCKED, retryable: false });
    }
    // (round 27) The comment history above says 'route through the same write()
    // security chain', but the code below delegates to format.saveFile — it
    // does not. Rather than leave a security claim that is not true, apply the
    // capability gate here (the floor) and say so: the full VAF/QoS/escrow
    // chain is the default write() path, this door is gated but not chained.
    _requireCapability('canWrite', 'brain.writeTo');
    // Delegate to format.saveFile (same mechanism as the MCP brain_write
    // tool) resolved against the target brain's root, so the file lands
    // FLAT in models/<type>/<brain>/<key>.<ext> - the layout brain.read()
    // can read back. The earlier draft of this fix delegated to write(),
    // but write(category, key, content, ...) would have treated the data
    // arg as the CATEGORY and the options object as content - arg-order rot.
    const format = require('./format');
    const chosenFormat = options.format || (typeof data === 'object' && data !== null ? 'json' : 'md');
    // read() probes name+extension, so append the format extension when the
    // key carries none of the known ones.
    const hasKnownExt = /\.(md|json|yaml|yml|txt|ini)$/i.test(key);
    const keyWithExt = hasKnownExt ? key : key + '.' + chosenFormat;
    const root = brain.type === 'public' ? _brainRoots.public : _brainRoots.private;
    const saved = await format.saveFile(path.join(root, brain.name, keyWithExt), data, {
        ...options,
        format: chosenFormat
    });
    // saveFile answers { error } rather than throwing (it is also a CLI/format
    // helper). writeTo is the brain API: a refused write must be a throw, or
    // `await writeTo(...)` resolves on failure.
    if (saved && saved.error) {
        throw new errors.VantError('writeTo: ' + saved.error, {
            code: saved.code || errors.CODES.STORAGE_WRITE_DENIED,
            retryable: false
        });
    }
    return saved;
}

// ==================== BRAIN WRITER ======================
// Helper to write directly to specific brain path
// (through storage layer - validates brain/category/key, atomic write)
function _writeToBrain(brainName, brainType, category, key, content) {
    if (!_validBrainSegment(brainName) || !_validBrainSegment(category) || !_validBrainSegment(key)) {
        throw new errors.VantError('Invalid brain path segment', { code: errors.CODES.VAF_PATH_BLOCKED });
    }
    const root = brainType === 'private' ? _brainRoots.private : _brainRoots.public;
    // (pass 70) Extension handling mirrors BrainStorage.write ("add
    // extension if not present"): memory.learn hands over pre-suffixed
    // keys like 'default.md' and the old unconditional append produced
    // default.md.md on the options.brain route - a file the matching
    // read could never find. .md-suffixed keys pass through as-is;
    // anything else (e.g. state keys ending in .json) keeps the .md
    // sidecar convention BrainStorage has always used.
    const fileName = key.endsWith('.md') ? key : key + '.md';
    _bfsWrite(_brainRel(root, brainName, category, fileName), content);

    return { success: true, path: path.join(root, brainName, category, fileName) };
}

// ==================== BRAIN READER ======================
// Helper to read directly from specific brain path
// (through storage layer - validates brain/category/key)
function _readFromBrain(brainName, brainType, category, key) {
    if (!_validBrainSegment(brainName) || !_validBrainSegment(category) || !_validBrainSegment(key)) {
        return null;
    }
    const root = brainType === 'private' ? _brainRoots.private : _brainRoots.public;
    const brainPath = root + '/' + brainName;

    // Handle category/key format (e.g., 'tests/learn' -> category='test', key='learn')
    const rel = _brainRel(brainPath, category, key + '.md');
    if (_bfsHas(rel)) {
        return _bfsRead(rel);
    }
    // Try without .md extension in key
    const altRel = _brainRel(brainPath, category, key);
    if (_bfsHas(altRel)) {
        return _bfsRead(altRel);
    }
    return null;
}

// ==================== GEOMETRY BRAIN ====================
// Per-brain geometric addressing using quasicrystal coordinates
// Each brain has its own NSC9 address space

/**
 * Get geometry path for a brain (per-brain geometry storage)
 * @param {string} brainName - Name of the brain
 * @param {string} type - 'private' or 'public'
 * @returns {string} Full path to brain's geometry storage
 */
// (secopps) Brain-scoped storage must honour VANT_BRAIN. `currentBrain()` is
// the module-load pointer (state.json only), so a pinned process
// (VANT_BRAIN=agent-x) addressed and stored geometry in the DEFAULT brain
// while the rest of the tree resolved the pinned one. state-store is the
// resolver that honours the env; fall back to the pointer if it is
// unavailable (bootstrap window).
function _pinnedBrain(options = {}) {
    if (options.brain) return options.brain;
    try {
        const ss = require('./state-store');
        if (ss && typeof ss.currentBrain === 'function') return ss.currentBrain();
    } catch (e) { /* fall through to the module pointer */ }
    return currentBrain();
}

function getGeometryPath(brainName, type = 'private') {
    const root = type === 'private' ? _brainRoots.private : _brainRoots.public;
    return process.env.VANT_GEOMETRY_PATH || `${root}/${brainName}/geometry`;
}

// Load from geometry brain (by barcode)
async function geoLoad(barcode, options = {}) {
    const geometry = require('./geometry');
    const brain = _pinnedBrain(options);
    const type = options.type || 'private';
    const basePath = getGeometryPath(brain, type);

    try {
        const data = await geometry.retrieve(barcode, basePath);
        return { barcode, data, source: 'geometry', brain };
    } catch (e) {
        return { error: e.message, barcode, brain };
    }
}

// Store in geometry brain (generates barcode)
// Uses NSC9 address space for collision-free private storage
async function geoStore(key, data, options = {}) {
    const geometry = require('./geometry');
        require('./memory');
    const brain = _pinnedBrain(options);
    const type = options.type || 'private';
    const basePath = getGeometryPath(brain, type);

    // Generate NSC9 barcode - brain-specific facility code
    // NSC9 = New private Space per brain
    // Each brain gets unique facility based on brain name hash
    const brainHash = brain.split('').reduce((a, c) => ((a << 5) - a + c.charCodeAt(0)) | 0, 0);
    const facility = String(Math.abs(brainHash) % 99999).padStart(5, '0');

    // Generate sequence from key hash (deterministic)
    const keyHash = key.split('').reduce((a, c) => ((a << 5) - a + c.charCodeAt(0)) | 0, 0);
    const sequence = String(Math.abs(keyHash) % 99999).padStart(5, '0');
    const checksum = Math.abs(keyHash) % 10;
    const barcode = `9-${facility}-${sequence}-${checksum}`;  // 9 = NSC9 prefix

    try {
        await geometry.store(barcode, data, basePath);
        return { barcode, key, stored: true, brain };
    } catch (e) {
        return { error: e.message, brain };
    }
}

// List geometry brain contents
// (enumeration stays on fs - pattern-glob limitation - path anchored to the
// geometry root via getGeometryPath)
function geoList(options = {}) {
    const brain = _pinnedBrain(options);
    const type = options.type || 'private';
    const basePath = getGeometryPath(brain, type);

    if (!fs.existsSync(basePath)) {
        return [];
    }

    const dirs = fs.readdirSync(basePath, { withFileTypes: true })
        .filter(e => e.isDirectory())
        .map(e => e.name);

    return dirs;
}

// List all brains with geometry storage
// (enumeration stays on fs - pattern-glob limitation - path anchored to
// _brainRoots.private)
function geoBrains() {
    const privateRoot = _brainRoots.private;
    const brains = [];

    if (!fs.existsSync(privateRoot)) {
        return brains;
    }

    const entries = fs.readdirSync(privateRoot, { withFileTypes: true });
    for (const entry of entries) {
        if (entry.isDirectory()) {
            const geoPath = `${privateRoot}/${entry.name}/geometry`;
            if (fs.existsSync(geoPath)) {
                brains.push({ name: entry.name, type: 'private', geometry: true });
            }
        }
    }

    return brains;
}

function loadStack(brains) {
    if (!Array.isArray(brains)) {
        brains = [brains];
    }
    _brainStack = brains;
    _emit('brain:stack', { stack: _brainStack });

    // Persist stack to state.json (skip if in bulk restore mode)
    if (!_skipSave) {
        _saveState({}).catch(e => console.warn('[brain] Failed to save stack:', e.message));
    }

    return _brainStack;
}

// Flag to track if state has been loaded
let _stateLoaded = false;
let _stateLoadPromise = null;

// FIX: Flag to skip saving during bulk operations (like restore)
let _skipSave = false;
function _setSkipSave(val) {
    _skipSave = val;
}

// Get current brain stack
// Note: Does NOT reload from state - use loadStack() to persist changes
function getStack() {
    // Return current stack without reloading
    // State is only loaded once at module init
    return [..._brainStack];
}


// Get stack (async - waits for state load)
async function _getStackAsync() {
    // Ensure state is loaded
    if (!_stateLoaded && !_stateLoadPromise) {
        _stateLoadPromise = _loadState().then(() => {
            _stateLoaded = true;
            _stateLoadPromise = null;
        }).catch(() => {
            _stateLoadPromise = null;
        });
    }
    // Wait for load if pending
    if (_stateLoadPromise) {
        await _stateLoadPromise;
    }
    return [..._brainStack];
}
/**
 * (round-26) Run `fn` with `name` as the active brain, then restore exactly.
 *
 * The ONE correct primitive for per-brain aggregation. It does NOT touch the
 * persisted stack (pushBrain writes models/state.json; a re-push of an already
 * stacked brain is also a silent no-op, which is why the old push/pop loops
 * attributed every brain's data to the current process brain). Here the
 * override is purely in-process: getBrainPath()/currentBrain() answer for
 * `name` inside the call, nothing is written, and the previous context is
 * restored even when `fn` throws or returns a rejecting promise.
 *
 * An absent brain REFUSES - a stack entry whose directory vanished must never
 * be silently attributed to some other brain.
 *
 * @param {string} name validated brain segment
 * @param {Function} fn sync or async body
 * @returns {*} fn's answer (or a promise of it)
 */
function withActiveBrain(name, fn) {
    if (typeof fn !== 'function') {
        throw new errors.VantError('withActiveBrain requires a function', { code: errors.CODES.VAF_REQUIRED_FIELD });
    }
    if (!_validBrainSegment(name)) {
        throw new errors.VantError('Invalid brain name', { code: errors.CODES.VAF_PATH_BLOCKED });
    }
    const found = resolveBrainPath(name);
    if (!found) {
        throw new errors.VantError('Brain not found: ' + name, { code: errors.CODES.BRAIN_NOT_FOUND });
    }
    const prev = _activeBrainOverride;
    _activeBrainOverride = { name, type: found.type, path: found.path };
    // (vant#623) The override moves the resolved read roots, so the resident
    // corpus belongs to another brain now. The key would catch it; dropping it
    // keeps one brain's rows from sitting in memory under another's pointer.
    invalidateCorpusCache();
    let out;
    try {
        out = fn();
    } catch (e) {
        _activeBrainOverride = prev;
        throw e;
    }
    if (out && typeof out.then === 'function') {
        // (round-26) An ASYNC body cannot be supported by an in-process
        // override: the context would stay switched across every await, so a
        // second caller (or any other code that runs while the promise is in
        // flight) would read the wrong brain - the exact attribution bug this
        // primitive exists to kill. Restore now and REFUSE, swallowing the
        // body's own rejection so it cannot become an unhandledRejection.
        _activeBrainOverride = prev;
        try { out.catch(() => { /* the caller gets the typed refusal below */ }); } catch (e) { /* thenable without catch */ }
        throw new errors.VantError(
            'withActiveBrain is synchronous: an async body would leave the process context switched across awaits (switch explicitly or do the async work outside)',
            { code: 'E_WITH_ACTIVE_ASYNC', retryable: false });
    }
    _activeBrainOverride = prev;
    invalidateCorpusCache();
    return out;
}

// Add brain to top of stack
function pushBrain(name, type = 'private') {
    // Validate brain exists (slice 3: name validated before path interpolation)
    if (!_validBrainSegment(name)) {
        throw new errors.VantError('Invalid brain name', { code: errors.CODES.VAF_PATH_BLOCKED });
    }
    const root = type === 'private' ? _brainRoots.private : _brainRoots.public;
    const path = root + '/' + name;
    if (!fs.existsSync(path)) {
        throw new errors.VantError('Brain not found: ' + name, { code: errors.CODES.BRAIN_NOT_FOUND });
    }
    if (!_brainStack.includes(name)) {
        _brainStack.unshift(name);  // Add to top (checked first)
        // (issues #243, fix 2026-10-25) PERSIST like switchBrain does: the old
        // push path only mutated the in-memory stack — `vant brain push` printed
        // "Pushed to stack" while models/state.json never wrote, so every other
        // reader (brain-registry status, next boot) saw the OLD stack. Same
        // persistence mechanics, same honest warning on write failure.
        loadStack(_brainStack);
        _emit('brain:pushed', { brain: name, stack: _brainStack });
        // (issues #243) an already-stacked push was already a persistence
        // no-op BY DEFINITION (nothing changed) — and stays one. An order
        // move is switchBrain's verb, not push's.
    }
    return _brainStack;
}

// Remove brain from stack
function removeBrain(name) {
    const idx = _brainStack.indexOf(name);
    if (idx > -1) {
        _brainStack.splice(idx, 1);
        // (#112) popping the ACTIVE brain used to leave the pointer dangling:
        // state.json kept `currentBrain` = the popped name while the stack no
        // longer held it, so the next boot resolved a brain that was not on the
        // stack and every "the stack contains its active brain" probe failed.
        // The pointer follows the new head (set BEFORE loadStack persists it -
        // the same order law as switchBrain, #227/#228).
        if (_currentBrain === name) {
            _currentBrain = _brainStack[0] || 'vant';
            _derivePointerSide();
        }
        // (same class as #243's push) PERSIST the removal: the old path only
        // mutated the in-memory stack, so `vant brain pop` printed "Popped"
        // while models/state.json kept the entry and the next boot put the
        // removed brain back.
        loadStack(_brainStack);
        _emit('brain:popped', { brain: name, stack: _brainStack });
    }
    return _brainStack;
}

// Resolve a brain name to its full path (checking both private and public)
// (slice 3: name validated before path interpolation; existence checks are
// anchored containment probes against the two brain roots)
function resolveBrainPath(name) {
    if (!_validBrainSegment(name)) return null;
    // Check private first
    let path = _brainRoots.private + '/' + name;
    if (fs.existsSync(path)) {
        return { path, type: 'private' };
    }
    // Then public
    path = _brainRoots.public + '/' + name;
    if (fs.existsSync(path)) {
        return { path, type: 'public' };
    }
    return null;
}

// ==================== EVOLUTION CONTEXT ====================
// Session tracking for evolution (vertical learning across sessions)
// Stack is vertical (layered), Chain is horizontal (sequential)

let _evolutionSession = null;
let _evolutionChanges = [];
let _evolutionInsights = [];
// (T1024) An evolution session is a RECORD of one pass, not a log that
// outlives the process, and nothing trimmed these: a long-running brain
// accumulated one row per change and per insight forever, twice over (the
// module arrays and the session's own copies hold the same objects). The cap
// is per session, and `getEvolutionSession()` reports what it dropped.
const EVOLUTION_BUFFER_MAX = 500;
let _evolutionDropped = 0;

function startEvolutionSession(sessionId = null) {
    const id = sessionId || 'session-' + Date.now();
    _evolutionSession = {
        id,
        startTime: Date.now(),
        brains: [..._brainStack],
        changes: [],
        insights: []
    };
    _evolutionChanges = [];
    _evolutionInsights = [];
    _emit('evolution:session:start', { sessionId: id, stack: _brainStack });
    return _evolutionSession;
}

function recordChange(type, data) {
    if (!_evolutionSession) {
        startEvolutionSession();
    }
    const change = { type, data, timestamp: Date.now() };
    _evolutionChanges.push(change);
    _evolutionSession.changes.push(change);
    while (_evolutionChanges.length > EVOLUTION_BUFFER_MAX) { _evolutionChanges.shift(); _evolutionDropped++; }
    while (_evolutionSession.changes.length > EVOLUTION_BUFFER_MAX) _evolutionSession.changes.shift();
    _emit('evolution:change', change);
}

function recordInsight(insight, metadata = {}) {
    if (!_evolutionSession) {
        startEvolutionSession();
    }
    const rec = { insight, metadata, timestamp: Date.now() };
    _evolutionInsights.push(rec);
    _evolutionSession.insights.push(rec);
    while (_evolutionInsights.length > EVOLUTION_BUFFER_MAX) { _evolutionInsights.shift(); _evolutionDropped++; }
    while (_evolutionSession.insights.length > EVOLUTION_BUFFER_MAX) _evolutionSession.insights.shift();
    _emit('evolution:insight', rec);
}

function getEvolutionSession() {
    if (!_evolutionSession) return null;
    // (T1024) the ring's shape travels with the session, so a caller can see
    // that the record was trimmed instead of assuming it is complete.
    return { ..._evolutionSession, dropped: _evolutionDropped, max: EVOLUTION_BUFFER_MAX };
}

function getEvolutionChanges() {
    return [..._evolutionChanges];
}

function getEvolutionInsights() {
    return [..._evolutionInsights];
}

async function endEvolutionSession() {
    if (!_evolutionSession) {
        return null;
    }
    _evolutionSession.endTime = Date.now();
    _evolutionSession.duration = _evolutionSession.endTime - _evolutionSession.startTime;

    // Save evolution data at top level (not in neurons)
    // (round 20) Locked read→merge→write: this used to snapshot with
    // `_loadState()` and then rewrite the WHOLE file, so a peer's concurrent
    // neuron/stack save was silently reverted (and a torn file replaced).
    const endedSession = _evolutionSession;
    const endedInsights = _evolutionInsights.slice(-10);
    const saved = _mergeStateFileLocked((current) => {
        current.lastSession = endedSession;
        current.recentInsights = endedInsights;
        current.updated = new Date().toISOString();
    }, 'endEvolutionSession');
    if (!saved.ok) _stateRefused('endEvolutionSession', saved);

    // NEW: Also persist to memory for semantic search
    try {
        const memory = getMemory();
        if (memory?.learn) {
            const sessionKey = 'evolution/session-' + _evolutionSession.id;
            await memory.learn(sessionKey, JSON.stringify(_evolutionSession), { ttl: 86400 * 30 }); // 30 days
        }
    } catch (e) {
        console.warn('[brain] Memory integration failed:', e.message);
    }

    const summary = { ..._evolutionSession };
    _emit('evolution:session:end', summary);
    _evolutionSession = null;
    _evolutionChanges = [];
    _evolutionInsights = [];
    return summary;
}

async function getEvolutionHistory() {
    const state = await _loadState();
    return {
        lastSession: state.lastSession || null,
        recentInsights: state.recentInsights || []
    };
}

// Get/set current brain name
function currentBrain(name) {
    if (name) {
        const changed = name !== (_activeBrainOverride ? _activeBrainOverride.name : _currentBrain);
        _currentBrain = name;
        // (vant#623) A pointer change is a corpus change. The raw setter is the
        // path sync callers take, so it must invalidate as `switchBrain` does;
        // the key alone would keep the old brain's rows resident here.
        if (changed) invalidateCorpusCache();
        _emit('brain:switched', { brain: name, type: _currentBrainType, mode: _brainMode });
    }
    // (round-26) Inside withActiveBrain the override IS the active brain: every
    // caller that resolves state by name (stateStore.getStore keys its file on
    // currentBrain(), for one) must see the brain being walked.
    return _activeBrainOverride ? _activeBrainOverride.name : _currentBrain;
}

// Get/set brain isolation mode
function brainMode(mode) {
    if (mode) {
        if (!['silo', 'shared', 'governance'].includes(mode)) {
            throw new errors.VantError('Invalid brain mode', { code: errors.CODES.CONFIG_INVALID });
        }
        _brainMode = mode;
        _emit('brain:mode', { brain: _currentBrain, mode });
    }
    return _brainMode;
}

// List available brain directories
function brainDirs(type = 'all') {
    const brains = { public: [], private: [] };

    // Scan public brains (enumeration on fs - pattern-glob limitation;
    // directory-type filtering stays on fs, per the prune.js precedent)
    // (pass 95) Dot-dirs are infrastructure, not brains — models/private/.locks
    // was surfacing in brain_list/listBrains output (live-fire OK-bucket
    // spot-check) and transform.gather would sweep its contents as brain data.
    const publicRoot = _brainRoots.public;
    if (fs.existsSync(publicRoot)) {
        const entries = fs.readdirSync(publicRoot, { withFileTypes: true });
        brains.public = entries.filter(e => e.isDirectory() && !e.name.startsWith('.')).map(e => e.name);
    }

    // Check for geometry brain (special quasicrystal-addressed storage;
    // anchored fixed path via _bfsHas)
    if (_bfsHas(path.join('private', 'geometry'))) {
        brains.geometry = true;  // Geometry brain available
    }

    // Scan private brains (dot-dirs excluded — see public scan above)
    const privateRoot = _brainRoots.private;
    if (fs.existsSync(privateRoot)) {
        const entries = fs.readdirSync(privateRoot, { withFileTypes: true });
        brains.private = entries.filter(e => e.isDirectory() && !e.name.startsWith('.')).map(e => e.name);
    }

    if (type === 'public') return brains.public;
    if (type === 'private') return brains.private;
    return brains;
}

// Switch to a different brain
// This also adds the brain to top of stack for dual mode fallback
function switchBrain(name, type = 'private') {
    if (!name) {
        throw new errors.VantError('Brain name required', { code: errors.CODES.VAF_REQUIRED_FIELD });
    }
    if (!_validBrainSegment(name)) {
        throw new errors.VantError('Invalid brain name', { code: errors.CODES.VAF_PATH_BLOCKED });
    }

    // Auto-detect type if not specified
    // (name already validated by _validBrainSegment above; existence probes
    // via _bfsHas/_brainRel - correct models-root-relative math with a safe
    // anchored-fs fallback during the storage bootstrap window)
    if (type === 'private') {
        if (_bfsHas(_brainRel(_brainRoots.private, name))) {
            type = 'private';
        } else {
            if (_bfsHas(_brainRel(_brainRoots.public, name))) {
                type = 'public';
            } else {
                throw new errors.VantError('Brain not found: ' + name, { code: errors.CODES.BRAIN_LOAD_FAIL });
            }
        }
    }

    const root = type === 'private' ? _brainRoots.private : _brainRoots.public;

    if (!_bfsHas(_brainRel(root, name))) {
        throw new errors.VantError('Brain not found: ' + name, { code: errors.CODES.BRAIN_LOAD_FAIL });
    }

    // Use loadStack to properly update the stack
    // This ensures the change persists
    // (issues #227/#228, measured 2026-10-22) Set the pointer BEFORE the
    // persistence call: loadStack() fires _saveState({}) which captures
    // _currentBrain synchronously — set-after meant state.json always
    // recorded the PREVIOUS brain, so `switchBrain` printed "switched" and
    // the file still pointed at the old one. Same-order bug as the
    // brain-pointer opacity class.
    _currentBrain = name;
    _currentBrainType = type;

    let newStack;
    if (!_brainStack.includes(name)) {
        // Add to top
        newStack = [name, ..._brainStack];
    } else {
        // Move to top
        const idx = _brainStack.indexOf(name);
        newStack = [name, ..._brainStack.slice(0, idx), ..._brainStack.slice(idx + 1)];
    }
    loadStack(newStack);

    // Clear brain cache when switching brains
    // This ensures fresh loading from the new brain
    _brainCache.clear();
    // (vant#623) The CORPUS cache is the third memo: it outlived a switch and
    // answered the previous brain's documents. Cleared here, and re-keyed by the
    // resolved roots so a row from A can never satisfy a B read even if this
    // line is ever removed.
    invalidateCorpusCache();
    // Also clear external cache module
    const cache = getCache();
    if (cache?.clear) {
        cache.clear();
    }

    _emit('brain:switched', { brain: name, type, mode: _brainMode });

    return { brain: name, type, mode: _brainMode, stack: getStack() };
}

// ==================== PATH CONSISTENCY ====================
const SCRATCH_MARKER = '.vant-scratch';
let _envBrainAnnounced = null;   // the env pin already reported this process

/** One line, once, when the ambient pin is in force. stderr on purpose: the
 *  env var is the machine channel and must never pollute a JSON contract. */
function _announceEnvBrain(name, brainPath) {
    if (_envBrainAnnounced === name) return;
    _envBrainAnnounced = name;
    if (process.env.VANT_BRAIN_QUIET === '1') return;
    try {
        const source = process.env.VANT_BRAIN_SOURCE === '--brain' ? '--brain' : 'VANT_BRAIN';
        process.stderr.write('[brain] ' + name + ' (' + brainPath + ') via ' + source + '\n');
    } catch (e) { /* a missing stderr never blocks resolution */ }
}

function _envBrainStrict() {
    return process.env.VANT_BRAIN_STRICT === '1';
}

/** True when `name` (default: the active brain) is a test/demo brain: the
 *  scratch harness drops a marker, so a long-lived service can refuse it. */
function isScratchBrain(name) {
    try {
        const brainPath = name ? _brainRoots.private + '/' + name : getBrainPath();
        return fs.existsSync(path.resolve(brainPath, SCRATCH_MARKER));
    } catch (e) {
        return false;
    }
}

/** Service-entry guard (mesh host, MCP door, headless pod): a throwaway brain
 *  is a fine place to run a test and a terrible place to run a node, because
 *  its identity is minted on demand and deleted on exit. */
function assertServiceBrain(surface) {
    if (process.env.VANT_ALLOW_SCRATCH_BRAIN === '1') return;
    if (!isScratchBrain()) return;
    throw new errors.VantError(
        'Refusing to run ' + (surface || 'a service') + ' on a scratch brain (' + getBrainPath() + '). ' +
        'Scratch brains are minted by tests and deleted on exit. Point at a real brain ' +
        '(`--brain <name>` or unset VANT_BRAIN), or set VANT_ALLOW_SCRATCH_BRAIN=1 to override.',
        { code: 'E_BRAIN_SCRATCH', retryable: false }
    );
}

function getBrainPath() {
    // (round-26) An explicit in-process override wins over every other source:
    // it is a caller saying "answer for THIS brain" for the duration of one
    // call, and without this branch every per-brain aggregation reads the same
    // brain (the cron/consensus hollow-loop bug).
    if (_activeBrainOverride) return _activeBrainOverride.path;

    // Check for VANT_BRAIN env override first. The segment is validated with
    // the SAME rule the public resolver and state-store use: an unvalidated
    // env string would let `VANT_BRAIN=../../etc` escape the brain root.
    const envBrain = process.env.VANT_BRAIN;
    if (envBrain) {
        if (!_validBrainSegment(envBrain)) {
            try {
                process.stderr.write('[brain] ignoring VANT_BRAIN=' + JSON.stringify(String(envBrain).slice(0, 60)) +
                    ' (not a plain brain name); using the active brain\n');
            } catch (e) { /* ignore */ }
        } else {
            const pinned = _brainRoots.private + '/' + envBrain;
            _announceEnvBrain(envBrain, pinned);
            if (_envBrainStrict() && !fs.existsSync(path.resolve(pinned))) {
                throw new errors.VantError(
                    'VANT_BRAIN pins brain "' + envBrain + '" but ' + pinned + ' does not exist. ' +
                    'Refusing to create it implicitly (a typo or a stale pin should not mint an empty brain). ' +
                    'Create it deliberately (`vant start --brain-name ' + envBrain + '`) or unset VANT_BRAIN_STRICT.',
                    { code: 'E_BRAIN_MISSING', retryable: false }
                );
            }
            return pinned;
        }
    }

    // Skip registry - use our multi-brain system directly
    // (registry has its own DEFAULT_BRAIN that conflicts)

    // Use config system base path
    let basePath = 'models/private';
    try {
        const config = require('./config');
        basePath = config.get('storage.path') || 'models/private';
    } catch (e) {}

    // FRESH-INSTALL GUARD: a new project has no state.json, so _currentBrainType
    // keeps its module-load default of 'public' - pointing the runtime at the
    // (nonexistent) packaged template instead of the seeded private brain.
    // When only the private brain exists, prefer it.
    if (_currentBrainType !== 'private' && _validBrainSegment(_currentBrain)) {
        const publicExists = fs.existsSync(path.resolve(_brainRoots.public, _currentBrain));
        const privateExists = fs.existsSync(path.resolve(basePath, _currentBrain));
        if (privateExists && !publicExists) _currentBrainType = 'private';
    }
    const brainRoot = _currentBrainType === 'public' ? _brainRoots.public : basePath;
    let brainPath = brainRoot + '/' + _currentBrain;

    // SECURITY: Use vaf for path validation
    const vaf = _getVaf();
    if (vaf?.checkPathTraversal) {
        const check = vaf.checkPathTraversal(brainPath);
        if (check.blocked) {
            brainPath = 'models/private/' + _currentBrain;
        }
    }
    return brainPath;
}

/**
 * (issue #451) WHICH input chose the active brain path - the resolver's own
 * answer, not a re-derivation by the caller.
 *
 * health (and any other surface) used to keep a private precedence list while
 * every library consults VANT_BRAIN first, so with both an ambient pin and a
 * path escape set the CLI reported one brain while the libs wrote to another.
 * The fix is an accessor, not a second list: the SAME precedence, reported.
 *
 * @returns {{path: string, source: string, detail: string|null}}
 */
// (vant#765) Does models/state.json exist? The resolver's `source` reports
// `models/state.json` even for its fallback (the pointer is always set), so
// the FILE's existence is the only honest signal. `_bfsHas` is the same probe
// the loader itself runs, so this adds no new filesystem call site.
function hasStackFile() {
    try { return _bfsHas('state.json') === true; } catch (e) { return false; }
}

function getBrainPathSource() {
    const resolvedPath = getBrainPath();
    if (_activeBrainOverride) {
        return { path: resolvedPath, source: 'withActiveBrain', detail: 'activeBrain=' + _activeBrainOverride.name };
    }
    const envBrain = process.env.VANT_BRAIN;
    if (envBrain && _validBrainSegment(envBrain)) {
        const source = process.env.VANT_BRAIN_SOURCE === '--brain' ? '--brain' : 'VANT_BRAIN';
        return { path: resolvedPath, source, detail: source + '=' + envBrain };
    }
    if (_validBrainSegment(_currentBrain)) {
        return { path: resolvedPath, source: 'models/state.json', detail: 'currentBrain=' + _currentBrain };
    }
    return { path: resolvedPath, source: 'default', detail: null };
}

function getPublicPath() {
    // FIX: Return public brain path with smart defaults
    // Priority: 1) Config default  2) vant (if exists)  3) First public brain in stack
        _brainRoots.private;
    const publicRoot = _brainRoots.public;

    // FULL PIN (opt-in): VANT_BRAIN pins the private half; VANT_PUBLIC_PIN=1
    // pins the public half to the SAME brain. A suite that declares its own
    // scratch brain wants both halves isolated, or it still reads the
    // operator's active public tree and the answer depends on whose brain is
    // active. Opt-in, never implicit: install-level flows (migration,
    // onboarding, succession) legitimately read the OS template while a
    // private brain is pinned. The path is returned even when the directory
    // is missing - readDir answers [] for a missing dir, like a fresh brain.
    const envBrain = process.env.VANT_BRAIN;
    if (envBrain && process.env.VANT_PUBLIC_PIN === '1' && _validBrainSegment(envBrain)) {
        return publicRoot + '/' + envBrain;
    }

    // 1. Check config for default public brain
    // (pass 72, issue #96) null, not 'vant': the baked-in default made
    // rule 2 return the vant template before the active-brain probe (2.5)
    // could run, shadowing a restored agent's public tree. Explicit
    // config still wins; the unconfigured vant case is rule 3.
    let defaultPublicBrain = null;
    try {
        const config = require('./config');
        const configured = config.get('brain.defaultPublic');
        if (configured && typeof configured === 'string') {
            defaultPublicBrain = configured;
        }
    } catch(e) { /* config not available, use default */ }

    // 2. Check if configured/default brain exists
    // (existence via _bfsHas/_brainRel: correct models-root-relative math;
    // during the storage bootstrap window _bfsHas falls back to anchored fs.
    // Configured names come from config; stack names are validated segments.)
    if (_validBrainSegment(defaultPublicBrain) && _bfsHas(_brainRel(publicRoot, defaultPublicBrain))) {
        return publicRoot + '/' + defaultPublicBrain;
    }


    // 2.5 (pass 72, issue #96) The active brain's OWN public tree wins over
    // the hardcoded vant template. After a horcrux restore (or any
    // multi-agent install), models/public/vant is just the fresh-install
    // OS template - a restored cairn must read models/public/cairn, not
    // the template, or its public identity/lessons are invisible through
    // the documented read API.
    if (_validBrainSegment(_currentBrain) && _bfsHas(_brainRel(publicRoot, _currentBrain))) {
        return publicRoot + '/' + _currentBrain;
    }

    // 3. Look for vant specifically (common default)
    if (_bfsHas(_brainRel(publicRoot, 'vant'))) {
        return publicRoot + '/vant';
    }

    // 4. Find first public brain in stack
    for (const brainName of _brainStack) {
        if (_validBrainSegment(brainName) && _bfsHas(_brainRel(publicRoot, brainName))) {
            return publicRoot + '/' + brainName;
        }
    }

    // 5. Last resort: return public root
    return publicRoot;
}

// ==================== CORE LOADING ====================

/**
 * Load a single brain file
 * @param {string} name - Brain name (without .md)
 * @param {object} [options] - Optional options (for future extensibility)
 * @returns {Promise<Object|null>} Brain object or null
 */
async function _loadBrain(name, options) {
    // Guard against null/undefined - return null gracefully
    if (!name || typeof name !== 'string') {
        return null;
    }

    const start = Date.now();
    // Resolve alias
    let resolvedName = resolve(name);

    // (B0 fix, issue #253 + wave v15) WRITE/READ PATH SYMMETRY. brain.write
    // lands a category/key through BrainStorage._getFilePath, which maps each
    // segment to a collision-free stored name. The direct read path builds the
    // same mapped relative path here (last segment is the file key, with the
    // same `.md` suffix BrainStorage writes), and falls back to the pre-v15
    // lossy sanitized path so rows written before that change stay readable.
    const { resolved, loadRel, legacyRel } = _resolveRels(resolvedName);
    const _readResolved = (root) => {
        if (loadRel) {
            const hit = _bfsRead(_brainRel(root, loadRel));
            if (hit !== null) return hit;
        }
        if (legacyRel && legacyRel !== loadRel) return _bfsRead(_brainRel(root, legacyRel));
        return null;
    };

    // Check cache first
    // (pass 97) fresh: bypass the in-process brain cache so a cross-process
    // reader (habitat save-merge) sees a PEER's latest on-disk write instead
    // of this process's stale cached copy.
    const cached = options && options.fresh ? null : _getCached(resolved, { loadRel, legacyRel });
    if (cached) {
        _metrics.cacheHits++;
        _metrics.loads++;

        // EVENT: brain cache hit
        _emit('brain:cache:hit', { name: resolved, timestamp: Date.now() });

        return cached;
    }

    // EVENT: brain loading
    _emit('brain:loading', { name: resolved, source: _mode, timestamp: Date.now() });

    _metrics.loads++;
    await emit('beforeLoad', { name: resolved, original: name });

    // Pipeline execution via context
    const ctx = { name: resolved, original: name };
    await executePipeline(_mode, ctx, async () => {
        // Mode switch: routing
        if (_mode === 'public') {
            // (slice 4: through the brain FileStore)
            const content = _readResolved(getPublicPath());
            if (content !== null) {
                ctx.result = { name: resolved, content, source: 'public', brain: _currentBrain };
            }
        } else if (_mode === 'private') {
            const content = _readResolved(getBrainPath());
            if (content !== null) {
                ctx.result = { name: resolved, content, source: 'private', brain: _currentBrain };
            }
        } else if (_mode === 'remote' && _remoteURL) {
            try {
                const remote = await _fetchRemote(resolved, { strict: true });
                if (remote) {
                    ctx.result = { name: resolved, content: remote.content, source: 'remote' };
                }
            } catch (e) {
                // The typed OUTAGE escapes (an unreachable remote is not an
                // empty brain); anything else stays a warned absence.
                if (e && e.code === errors.CODES.BRAIN_REMOTE_UNREACHABLE) throw e;
                console.warn("[brain] Remote fetch failed:", e.message);
            }
        } else {
            // Dual mode: check current brain first, then fall back to stack
            // (slice 4: reads through the brain FileStore)
            let found = null;


            // (pass 70) Path-active brain: VANT_BRAIN env override wins over
            // _currentBrain for dual-mode reads. Writes already honor the env
            // (getBrainPath) and so do state files (state-store currentBrain);
            // without this, a `VANT_BRAIN=other` process writes to
            // models/private/other but reads scan models/private/vant and
            // miss - the write/read asymmetry from the funnel audit. The
            // override applies only when the env brain actually exists on
            // disk, so an unset or stale env var cannot shadow the current
            // brain. The stack fallback below is unchanged: base-personality
            // inheritance still applies when the env brain misses a key.
            let activeBrain = _currentBrain;
            const _envBrain = process.env.VANT_BRAIN;
            if (_envBrain && _envBrain !== _currentBrain &&
                _validBrainSegment(_envBrain) && resolveBrainPath(_envBrain)) {
                activeBrain = _envBrain;
            }

            // First, check the active brain (if set)
            if (activeBrain) {
                const currentPath = resolveBrainPath(activeBrain);
                if (currentPath) {
                    let content = _readResolved(currentPath.path);
                    let contentSource = currentPath.type;
                    // (dual read law) A private miss falls back to the PUBLIC
                    // tree of the same brain — the documented reread order
                    // (current root first, then public root). Without it, a
                    // bare private/<brain>/ dir — exactly the scratch residue
                    // CI's pre-sweep steps leave behind — flips type detection
                    // to 'private' and blackholes reads that the OS stone
                    // answers fine, which starved the load-circuit half-open
                    // probe (brain-circuit) into a 2s waitFor deadline.
                    if (content === null && currentPath.type === 'private') {
                        const pubContent = _readResolved(_brainRoots.public + '/' + activeBrain);
                        if (pubContent !== null) {
                            content = pubContent;
                            contentSource = 'public';
                        }
                    }
                    if (content !== null) {
                        found = {
                            name: resolved,
                            content,
                            source: contentSource,
                            brain: activeBrain
                        };
                    }
                }
            }
            // If not found in current brain, check stack (fallback)
            if (!found) {
                const stack = getStack();
                for (const brainName of stack) {
                    const resolvedPath = resolveBrainPath(brainName);
                    if (!resolvedPath) continue;

                    const content = _readResolved(resolvedPath.path);
                    if (content !== null) {
                        found = {
                            name: resolved,
                            content,
                            source: resolvedPath.type,
                            brain: brainName
                        };
                        break;
                    }
                }
            }

            if (found) {
                ctx.result = found;
            }
        }
    });
    // Check result
    let brain = ctx.result || null;

    if (!brain) {
        // Emit onMiss hooks
        await emit('onMiss', { name: resolved, original: name });
        // Try fallback
        return _heal(resolved);
    }

    // Cache result
    _setCached(resolved, brain, { loadRel, legacyRel });

    // Apply load transformers
    brain = await applyTransforms('load', brain);

    // Emit afterLoad hooks
    await emit('afterLoad', { brain, name: resolved });

    // EVENT: brain loaded
    _emit('brain:loaded', { name: resolved, source: brain?.source, timestamp: Date.now() });

// === FIRE NEURONS: track access, boost attention, preload ===
    const _lastBrain = _lastLoaded || null;
    if (_lastBrain && _lastBrain !== resolved) {
        fireSynapse(_lastBrain, resolved);
    }
    _lastLoaded = resolved;
    // Boost attention on access
    const currentAttention = getAttention(resolved) || 0;
    attend(resolved, Math.min(1, currentAttention + 0.2));
    // Preload next predicted brain
    const predicted = predictNext(resolved);
    if (predicted) {
        // Queue preload (don't call load directly to avoid recursion)
        _preloadQueue.push(predicted);
        _processPreload().catch(e => console.warn("[brain] Preload failed:", e.message));
    }

    // Track load time
    _metrics.loadTime += Date.now() - start;

    // Save state on each load
    await _saveState({ synapses: Object.fromEntries([..._synapses].map(([k, v]) => [k, Object.fromEntries(v)])),
                attention: Object.fromEntries(_attention) });

    return brain;
}

/**
 * Load all brains as merged corpus (ASYNC)
 * @returns {Array} Array of brain objects
 */
// Runtime state/config files live at the brain root and are not notes. They
// can hold token hashes, nonces, or raw secrets, so never list them in the
// corpus/search/context, even when their names lack a leading dot.
const RUNTIME_STATE_FILES = new Set([
    'config', 'operator-seats', 'nonce-ledger', 'nonce-offsite',
    'brain', '_core', 'skills', 'islands',
]);

function isRuntimeStateFile(name) {
    if (typeof name !== 'string' || !name) return false;
    const clean = name.replace(/\\/g, '/').trim();
    if (clean.includes('/')) return false;
    const base = clean.toLowerCase().replace(/\.(md|json|ya?ml|txt|ini)$/, '');
    return RUNTIME_STATE_FILES.has(base);
}

/**
 * Unified readDir - reads directory for brain files
 * @param {string} dirPath - Directory path to read
 * @param {string} source - Source name (public/private/brainName)
 * @param {object} opts - Options: { sync: boolean, onFile: function }
 * @returns {Promise<Array>|Array} Array of file entries
 */
function readDir(dirPath, source, opts = {}) {
    const format = _getFormat();
    const extensions = format?.DEFAULT_EXTENSIONS || ['.md'];
    const results = [];

    const processFile = (file, fullPath) => {
        // Runtime dotfiles (.audit.json, .guests.json, ...) are not brain
        // documents; keep them out of the searchable corpus/context.
        if (!file || file.startsWith('.') || isRuntimeStateFile(file)) return null;
        const ext = path.extname(file).toLowerCase();
        if (!extensions.includes(ext)) return null;

        const name = format?.getBrainName ? format.getBrainName(file) : file.replace('.md', '');
        const formatName = ext === '.md' ? 'md' :
                         ext === '.json' ? 'json' :
                         ext === '.yaml' || ext === '.yml' ? 'yaml' : 'txt';

        if (opts.onFile) {
            // Callback mode for loadCorpus
            return opts.onFile({ name, content: null, source, format: formatName, ext, fullPath });
        }

        return { name, format: formatName, source, ext };
    };

    // (slice 4: file reads through the brain FileStore; enumeration on fs)
    if (opts.sync) {
        // SYNC MODE
        try {
            if (!fs.existsSync(dirPath)) return results;
            const files = fs.readdirSync(dirPath);
            for (const file of files) {
                const fullPath = path.join(dirPath, file);
                const result = processFile(file, fullPath);
                if (result) {
                    result.content = _bfsRead(_brainRel(dirPath, file));
                    results.push(result);
                }
            }
        } catch (e) { /* ignore errors */ }
        return results;
    } else {
        // ASYNC MODE (default)
        return (async () => {
            try {
                const files = await fs.promises.readdir(dirPath);
                for (const file of files) {
                    const fullPath = path.join(dirPath, file);
                    const result = processFile(file, fullPath);
                    if (result) {
                        result.content = _bfsRead(_brainRel(dirPath, file));
                        results.push(result);
                    }
                }
            } catch (e) {
                if (e.code !== 'ENOENT' && e.code !== 'ENOTDIR') throw e;
            }
            return results;
        })();
    }
}

/**
 * Unified loadCorpus - load all brain files
 * @param {object} opts - Options: { sync: boolean }
 * @returns {Promise<Array>|Array} Array of brain objects
 *
 * Pattern: Single function, async default, {sync:true} for sync mode
 */
function loadCorpus(opts = {}) {
    const isSync = opts.sync === true;

    // Return cached synchronously if available, for THIS brain and mode
    // (vant#623: the mode-only guard served the previous brain's documents
    // after a switch).
    if (_corpusCache && _corpusCacheKeyUsed === _corpusCacheKey()) {
        return isSync ? _corpusCache : Promise.resolve(_corpusCache);
    }

    const brainPath = getBrainPath();
    const publicPath = getPublicPath();

    // Rate limit (async only)
    if (!isSync) {
        const qos = getHandler('qos');
        if (qos?.check) qos.check('brain').catch(() => {});
    }

    // SYNC version - synchronous execution
    if (isSync) {
        const brain = {};

        const processDir = (dirPath, source) => {
            const files = readDir(dirPath, source, { sync: true });
            for (const { name, content, format, ext } of files) {
                if (source === 'private' || !brain[name]) {
                    brain[name] = { content, source, format, ext };
                }
            }
            try {
                const { isSystemBrainDir } = require('./storage/brain');
                for (const entry of fs.readdirSync(dirPath)) {
                    const catDir = path.join(dirPath, entry);
                    if (entry.startsWith('.') || isSystemBrainDir(entry) || !fs.statSync(catDir).isDirectory()) continue;
                    const catFiles = readDir(catDir, source, { sync: true });
                    for (const { name, content, format, ext } of catFiles) {
                        if (format !== 'md' || name.endsWith('.json')) continue;
                        const id = entry + '/' + name;
                        if (source === 'private' || !brain[id]) {
                            brain[id] = { content, source, format, ext };
                        }
                    }
                }
            } catch (e) { /* best-effort corpus walk: an unreadable category dir is skipped, never a corpus-wide failure */ }
        };

        if (_mode === 'public') {
            processDir(publicPath, 'public');
        } else if (_mode === 'private') {
            processDir(brainPath, 'private');
        } else {
            processDir(publicPath, 'public');
            processDir(brainPath, 'private');
        }

        _corpusCache = Object.entries(brain).map(([name, { content, source, format, ext }]) => ({
            id: name, title: name, content, format, ext, source, type: 'brain'
        }));
        _corpusCacheKeyUsed = _corpusCacheKey();

        return _corpusCache;
    }

    // ASYNC version - await the promises properly
    return (async () => {
        const brain = {};

        const processDir = async (dirPath, source) => {
            const files = await readDir(dirPath, source, { sync: false });
            for (const { name, content, format, ext } of files) {
                if (source === 'private' || !brain[name]) {
                    brain[name] = { content, source, format, ext };
                }
            }
            try {
                const { isSystemBrainDir } = require('./storage/brain');
                for (const entry of fs.readdirSync(dirPath)) {
                    const catDir = path.join(dirPath, entry);
                    if (entry.startsWith('.') || isSystemBrainDir(entry) || !fs.statSync(catDir).isDirectory()) continue;
                    const catFiles = await readDir(catDir, source, { sync: false });
                    for (const { name, content, format, ext } of catFiles) {
                        if (format !== 'md' || name.endsWith('.json')) continue;
                        const id = entry + '/' + name;
                        if (source === 'private' || !brain[id]) {
                            brain[id] = { content, source, format, ext };
                        }
                    }
                }
            } catch (e) { /* best-effort corpus walk: an unreadable category dir is skipped, never a corpus-wide failure */ }
        };

        if (_mode === 'public') {
            await processDir(publicPath, 'public');
        } else if (_mode === 'private') {
            await processDir(brainPath, 'private');
        } else {
            await processDir(publicPath, 'public');
            await processDir(brainPath, 'private');
        }

        _corpusCache = Object.entries(brain).map(([name, { content, source, format, ext }]) => ({
            id: name, title: name, content, format, ext, source, type: 'brain'
        }));
        _corpusCacheKeyUsed = _corpusCacheKey();

        return _corpusCache;
    })();
}

/**
 * The directories a stack brain's documents live in, in dual-mode precedence
 * order (private first, then public).
 *
 * Per FILE, not per directory. A private brain dir that exists but carries no
 * documents - which is every install that has only ever been STARTED, because
 * `models/private/<brain>/` then holds config.json/state/stream and nothing
 * else - used to hide the public brain completely: `resolveBrainPath` stops at
 * the first existing directory, so `loadStackCorpus` returned [] and
 * `stackSearch` answered "0 results" for a corpus `queryBrain` read five hits
 * from (measured on a seeded tree, tests/search-answer-truth.test.js S2).
 * `brain.read()` resolves private then public per file; the stack walk must
 * apply the same law, with a private document shadowing its public namesake.
 */
function _stackBrainDirs(brainName) {
    if (!_validBrainSegment(brainName)) return [];
    return [_brainRoots.private + '/' + brainName, _brainRoots.public + '/' + brainName]
        .filter((dir) => fs.existsSync(dir));
}

/**
 * MULTIBRAIN: Unified loadStackCorpus - Load corpus from ALL brains in stack
 * Returns merged corpus with source tracking per brain
 * @param {object} opts - Options: { sync: boolean }
 * @returns {Promise<Array>|Array} Array of brain objects with brain name tracking
 */
function loadStackCorpus(opts = {}) {
    const isSync = opts.sync === true;
    const stack = getStack();
    const format = _getFormat();
    const extensions = format?.DEFAULT_EXTENSIONS || ['.md'];

    // Dead closure removed (slice 4): referenced an undefined dirPath and was
    // never called - the real logic is the sync/async branches below.
    if (isSync) {
        const results = [];
        for (const brainName of stack) {
            const seen = new Set();
            for (const dirPath of _stackBrainDirs(brainName)) {
                try {
                    const files = fs.readdirSync(dirPath);
                    for (const file of files) {
                        const ext = path.extname(file).toLowerCase();
                        if (!extensions.includes(ext)) continue;

                        const name = format?.getBrainName ? format.getBrainName(file) : file.replace('.md', '');
                        if (seen.has(name)) continue;
                        seen.add(name);
                        const formatName = ext === '.md' ? 'md' : ext === '.json' ? 'json' : 'txt';
                        const content = _bfsRead(_brainRel(dirPath, file));
                        results.push({
                            id: name + '|' + brainName,
                            title: name,
                            content,
                            format: formatName,
                            source: brainName,
                            brain: brainName,
                            type: 'brain'
                        });
                    }
                } catch (e) { /* ignore */ }
            }
        }
        return results;
    } else {
        return (async () => {
            const results = [];
            for (const brainName of stack) {
                const seen = new Set();
                for (const dirPath of _stackBrainDirs(brainName)) {
                    try {
                        const files = await fs.promises.readdir(dirPath);
                        for (const file of files) {
                            const ext = path.extname(file).toLowerCase();
                            if (!extensions.includes(ext)) continue;

                            const name = format?.getBrainName ? format.getBrainName(file) : file.replace('.md', '');
                            if (seen.has(name)) continue;
                            seen.add(name);
                            const formatName = ext === '.md' ? 'md' : ext === '.json' ? 'json' : 'txt';
                            const content = _bfsRead(_brainRel(dirPath, file));
                            results.push({
                                id: name + '|' + brainName,
                                title: name,
                                content,
                                format: formatName,
                                source: brainName,
                                brain: brainName,
                                type: 'brain'
                            });
                        }
                    } catch (e) { /* ignore */ }
                }
            }
            return results;
        })();
    }
}

/**
 * Check if brain exists (ASYNC)
 * @param {string} name - Brain name
 * @returns {Promise<string|null>} Source
 */
async function hasBrain(name) {
    // Guard against null/undefined
    if (!name || typeof name !== 'string') {
        return null;
    }

    const resolved = resolve(name);
    const brainPath = getBrainPath();
    const publicPath = getPublicPath();

    // Slice 4: existence through the brain FileStore (resolved names come
    // from the alias registry and are treated as trusted internal input)
    const _bfs = _getBrainFileStore();
    if (resolved.includes('..') || !_validBrainSegment(resolved)) return null;
    if (_bfs.has(_brainRel(brainPath, resolved + '.md'))) return 'private';
    if (_bfs.has(_brainRel(publicPath, resolved + '.md'))) return 'public';
    return null;
}

/**
 * Get list of available brains (ASYNC)
 * @param {string} [type] - Filter
 * @returns {Promise<Array>} Brain names
 */
async function brainFiles(type) {
    const brainPath = getBrainPath();
    const publicPath = getPublicPath();
    const names = new Set();

    async function addBrains(dirPath) {
        try {
            const files = await fs.promises.readdir(dirPath);
            for (const f of files) {
                if (f.endsWith('.md')) names.add(f.replace('.md', ''));
            }
        } catch (e) {
            if (e.code !== 'ENOENT' && e.code !== 'ENOTDIR') throw e;
        }
    }

    if (!type || type === 'public') {
        await addBrains(publicPath);
    }

    if (!type || type === 'private') {
        await addBrains(brainPath);
    }

    return Array.from(names).sort();
}

/**
 * Get brain version
 */
function getVersion() {
    // Single source of truth (lib/version.js reads package.json) - a
    // hardcoded literal here would drift from package on every bump.
    return require('./version');
}

/**
 * Get identity from corpus
 */
async function getIdentity() {
    const item = await load('identity');
    if (item) {
        const content = item.content || '';
        const nameMatch = content.match(/NAME:\s*(\w+)/);
        const roleMatch = content.match(/ROLE:\s*([^\n]+)/);
        return {
            name: nameMatch?.[1] || 'Agent',
            role: roleMatch?.[1] || 'AI Agent',
            source: item.source
        };
    }
    return { name: 'Agent', role: 'AI Agent', source: 'default' };
}

// ==================== STORAGE FORWARDERS ====================
let _storageRef = null;
function _getStorageRef() {
    if (!_storageRef) _storageRef = require('./storage');
    return _storageRef;
}

function getBrainStorage() {
    return _getStorageRef().get('brain');
}

/**
 * Write with security chain (VAF → QoS → Escrow)
 * All writes go through security by default
 */
// ==================== BACKUP PIGGYBACK (issues #252 follow-up) ==================
// The write-moment half of "using brain must imply recent backup": after
// a successful brain write, ask the backup scheduler to piggyback ONE
// watchdog-style push when the ledger says the landing is stale (STALE
// past the freshness window, or NEVER — exactly a fresh install's first
// write). The receipt is the rate-limiter (at most one push per window);
// under a long-lived runtime the watchdog cadence covers it and this is a
// no-op. AWAITED, not fire-and-forget: a CLI process must not exit mid-push.
// A backup failure NEVER corrupts the save — this is wrapped in a bare catch.
async function _piggybackAfterBrainWrite(brains, options = {}) {
    try {
        // T1245-VANT-HD72M: a write that left the logical payload identical
        // (the write seam compared the target plaintext before/after) must not
        // trigger a full gather/serialize. A changed write still reaches the
        // #252 piggyback path unchanged.
        if (options.unchanged) return;
        await require('./backup').getInstance().piggybackPush({ brains });
    } catch (e) { /* backup never breaks a save */ }
}

// ==================== GROWTH QUOTA (vant#626) ====================
// The write path is the one place every append passes, so the ceiling is
// enforced there (lib/brain-quota.js holds the policy). The order is
// deliberate: the quota runs BEFORE the security chain and before a write,
// because a refused growth must not spend an escrow approval or leave a
// partial file. A measurement fault never blocks a write - the policy module
// says so itself, and `status()` carries the reason.
function _contentBytes(content) {
    if (typeof content === 'string') return Buffer.byteLength(content);
    if (Buffer.isBuffer(content)) return content.length;
    try { return Buffer.byteLength(JSON.stringify(content) || ''); } catch (e) { return 0; }
}

function _quotaModule() {
    try { return require('./brain-quota'); } catch (e) { return null; }
}

/** Refuse growth over the hard ceiling; log the soft crossing once per root. */
function _enforceBrainQuota(rootPath, content) {
    const quota = _quotaModule();
    if (!quota) return;
    let verdict;
    try { verdict = quota.checkWrite({ root: rootPath, incomingBytes: _contentBytes(content) }); } catch (e) { return; }
    if (verdict && verdict.ok === false) {
        throw new errors.VantError(verdict.message, { code: verdict.code || 'E_BRAIN_QUOTA', retryable: false, details: verdict.details });
    }
    if (verdict && verdict.warn) {
        _emit('brain:quota:soft', Object.assign({ at: Date.now() }, verdict.details || {}));
        try { require('./audit').warn('[Brain] ' + verdict.message); } catch (e) { /* the log is advisory */ }
    }
}

function _noteBrainWrite(rootPath, content) {
    const quota = _quotaModule();
    if (!quota) return;
    try { quota.noteWrite(rootPath, _contentBytes(content)); } catch (e) { /* cache only */ }
}

async function write(category, key, content, options = {}) {
    // Support writing to specific brain via options.brain
    if (options.brain) {
        // (round 27) This branch never enters _runBrainSecurityChain, so before
        // it was the one brain-write door an explicit canWrite:false did not
        // close: brain.write(c,k,v) refused, brain.write(c,k,v,{brain}) wrote.
        // The capability gate is the floor every door shares.
        _requireCapability('canWrite', 'brain.write:other-brain');
        const brainType = options.type || 'private';
        const targetRoot = path.join(brainType === 'public' ? _brainRoots.public : _brainRoots.private, options.brain);
        _enforceBrainQuota(targetRoot, content);
        // T1245-VANT-HD72M: compare the target plaintext before the write so an
        // idempotent write can skip the piggyback backup without a full digest.
        let unchanged = false;
        try {
            const fileName = String(key).endsWith('.md') ? key : key + '.md';
            const existing = _bfsRead(_brainRel(brainType === 'public' ? _brainRoots.public : _brainRoots.private, options.brain, category, fileName));
            if (typeof existing === 'string' && typeof content === 'string' && existing === content) unchanged = true;
        } catch (e) { /* unknown prior content -> not proven unchanged */ }
        const result = _writeToBrain(options.brain, brainType, category, key, content);
        _noteBrainWrite(targetRoot, content);
        _invalidateAfterWrite(category, key);
        await _piggybackAfterBrainWrite([options.brain], { unchanged });
        return result;
    }

    // (vant#626) growth ceiling FIRST: a refused growth spends no approval.
    _enforceBrainQuota(getBrainPath(), content);

    // SECURITY: Run VAF → QoS → Escrow chain
    const qosCleanup = await _runBrainSecurityChain('write', {
        type: 'write',
        category,
        key,
        content: content || '',
        userCtx: options.userCtx,
        habitat: options.habitat
    });
    try {
        // T1245-VANT-HD72M: compare the target plaintext before the write so an
        // idempotent write can skip the piggyback backup without a full digest.
        let unchanged = false;
        try {
            const store = _getStorageRef().get('brain');
            const readKey = String(key).endsWith('.md') ? key : key + '.md';
            const existing = store.get(category, readKey);
            if (typeof existing === 'string' && typeof content === 'string' && existing === content) unchanged = true;
        } catch (e) { /* unknown prior content -> not proven unchanged */ }
        // Emit beforeSave hooks
        emit('beforeSave', { category, key, content });
        const result = _getStorageRef().get('brain').write(category, key, content);
        _noteBrainWrite(getBrainPath(), content);
        // Emit afterSave hooks
        emit('afterSave', { category, key, content });
        if (qosCleanup) qosCleanup();
        // (issues #252 follow-up) the write-moment stale-guard push (see
        // _piggybackAfterBrainWrite): never throws into the save.
        await _piggybackAfterBrainWrite([currentBrain()], { unchanged });
        // A write makes every in-process cached copy of this key stale: without
        // this the next load returned the PRE-write content and a cold saver
        // wrote it back over the new row (silent history loss).
        _invalidateAfterWrite(category, key);
        return result;
    } catch (e) {
        if (qosCleanup) qosCleanup();
        throw e;
    }
}

/**
 * (fit-check #2 finding 2) Read ONE row by (category, key) - the mirror of
 * write(category, key, content).
 *
 * THE DEFECT. write() maps the KEY to exactly one file name through
 * lib/storage/keymap, so a key is opaque: `state('shift/status')` landed in
 * `state/shiftstatus.json~<hash>.md`. The read side took a slash COMPOSITE
 * (`load('state/shift/status.json')`), which _loadBrain splits into path
 * SEGMENTS - category `state`, category `shift`, key `status.json` - so it
 * looked in a `state/shift/` directory that never existed and answered "not
 * found" for bytes that were on disk the whole time. One key, two mappings:
 * a key that contains '/' could be written and never read back.
 *
 * THE RULE. A caller that holds a (category, key) PAIR - memory state rows,
 * learn documents, any opaque key - reads through this function, which applies
 * the same mapping and the same ".md sidecar" extension rule write() applies,
 * on the same storage instance. A caller that holds a real brain NAME (a
 * slash path like 'memory/notes', where the slashes are categories by design)
 * keeps using load(). BrainStorage.get also carries the pre-v15 lossy-name
 * fallback, so rows written before collision-free names stay readable.
 *
 * Active brain only, like the write path it mirrors; `options.brain` writes go
 * through _writeToBrain, which refuses a key that is not a single path segment
 * (typed), so those rows cannot be lost the same way.
 *
 * @param {string} category - storage category (e.g. 'state')
 * @param {string} key - opaque key (may contain '/', may be long)
 * @param {object} [options] - reserved
 * @returns {Promise<string|null>} stored content, or null when the row is absent
 */
async function readRow(category, key, options = {}) { // eslint-disable-line no-unused-vars
    if (typeof category !== 'string' || !category || typeof key !== 'string' || !key) {
        return null;
    }
    const store = getBrainStorage();
    if (!store || typeof store.get !== 'function') return null;
    // Mirror write()'s extension rule exactly: the sidecar is what the key is
    // stored under, so the read must ask for the same name or it misses.
    const storedKey = key.endsWith('.md') ? key : key + '.md';
    const out = store.get(category, storedKey);
    if (out && typeof out === 'object' && out.error) {
        // A refusal is a throw at the API boundary, never a "not found".
        throw new errors.VantError('brain.readRow: ' + out.error, {
            code: out.code || errors.CODES.STORAGE_READ_DENIED,
            retryable: false
        });
    }
    return typeof out === 'string' ? out : null;
}

/**
 * Load with security chain (VAF → QoS)
 * All reads go through security by default
 */
async function load(name, options = {}) {
    // (P3 #34) Short-circuit when the load circuit is OPEN — fast-fail with a
    // coded retryable error instead of hammering the wedged machinery.
    // HALF-OPEN probe: after the reset window elapses, allow ONE load through
    // to test whether the wedge cleared (success → close, failure → re-open).
    if (_loadCircuit.state === 'OPEN') {
        const resetMs = _loadCircuitResetMsNow();
        const windowElapsed = resetMs > 0 && (Date.now() - _loadCircuit.openedAt) >= resetMs;
        if (windowElapsed && !_loadCircuit.probing) {
            _loadCircuit.state = 'HALF_OPEN';
            _loadCircuit.probing = true;
            _emit('brain:load:circuit:halfOpen', { failures: _loadCircuit.failures, timestamp: Date.now() });
        } else {
            throw new errors.VantError(`Brain load circuit open after ${_loadCircuit.failures} consecutive failures`, {
                code: 'BRAIN_CIRCUIT_OPEN',
                retryable: true,
                details: { failures: _loadCircuit.failures, openedAt: _loadCircuit.openedAt, lastError: getLoadCircuitStatus().lastError }
            });
        }
    }

    // Support loading from specific brain via options.brain
    if (options.brain) {
        const brainType = options.type || 'private';
        const root = brainType === 'private' ? _brainRoots.private : _brainRoots.public;
        const brainPath = root + '/' + options.brain;

        // Use BrainStorage for the target brain (proper architecture)
        const { BrainStorage } = require('./storage');
        const targetStorage = new BrainStorage({ basePath: brainPath });

        // Support category/key format
        const parts = name.includes('/') ? name.split('/') : ['learnings', name];
        const category = parts[0];
        const key = parts[1];

        try {
            // (pass 70) Mirror the fixed _writeToBrain extension rule:
            // .md-suffixed keys are read as-is, others get .md appended.
            const fileName = key.endsWith('.md') ? key : key + '.md';
            const result = await targetStorage.get(category, fileName);
            if (result) {
                _recordLoadSuccess();
                return { name, content: result, source: options.brain };
            }
            return null;
        } catch (e) {
            // (P3 #34) failure path #2: storage-layer error on the direct path
            _recordLoadFailure(e);
            throw e;
        }
    }

    // Recursion guard: prevent infinite brain load loops
    const depthCheck = guard.check('brain:load:' + name);
    if (!depthCheck.allowed) {
        // (P3 #34) failure path #3: recursion-guard trip feeds the breaker
        const guardErr = new errors.VantError('Recursion depth exceeded', { code: errors.CODES.BRAIN_LOAD_FAIL });
        _recordLoadFailure(guardErr);
        throw guardErr;
    }

    // SECURITY: Run VAF → QoS chain
    const qosCleanup = await _runBrainSecurityChain('load', {
        type: 'read',
        category: '',
        key: name,
        userCtx: options.userCtx,
        habitat: options.habitat
    });
    try {
        const result = await _loadBrain(name, options);

        // Auto-track brain loads in evolution session
        if (result && result.name) {
            recordChange('load', {
                name: result.name,
                source: result.source,
                brain: result.brain
            });
        }

        if (qosCleanup) qosCleanup();
        // (P3 #34) a load that returned (result or graceful null) is not a
        // failure: success closes the breaker, null misses never feed it.
        if (result === null || result === undefined) {
            return result;
        }
        _recordLoadSuccess();
        return result;
    } catch (e) {
        if (qosCleanup) qosCleanup();
        // (P3 #34) failure path #1: pipeline-critical handler crash (or any
        // thrown load error) feeds the breaker.
        _recordLoadFailure(e);
        throw e;
    } finally {
        guard.release('brain:load:' + name);
    }
}

function append(category, key, content) {
    // (round 27) Two defects in one line. First, append is a write and had NO
    // verdict check at all (no chain, no sandbox read), so an explicit
    // canWrite:false did not stop it. Second, the export was written as
    // (key, content) over a store whose signature is (category, key, content),
    // so the advertised 2-arg call handed `content` in as the KEY and left the
    // body undefined - it wrote a file named after the payload containing the
    // string "undefined". Nothing in-tree called it, which is why neither
    // showed up. The storage shape is the real one; a 2-arg call is refused
    // rather than guessed (there is no defensible default category).
    if (typeof content !== 'string') {
        throw new errors.VantError('append(category, key, content) requires three arguments', {
            code: errors.CODES.VAF_INPUT_INVALID,
            retryable: false
        });
    }
    _requireCapability('canWrite', 'brain.append');
    return _getStorageRef().get('brain').append(category, key, content);
}

function get(category, key, options = {}) {
    // RLS per-record ACL check (REQUIRED)
    if (!options.userCtx) {
        throw new errors.VantError('userCtx required', { code: errors.CODES.VAF_REQUIRED_FIELD });
    }
    _checkRead(options.userCtx, '_brain:' + category + ':' + key);

    const store = _getStorageRef().get('brain');
    const readOpts = {
        userCtx: options.userCtx,
        decryptKey: options.decryptKey
    };
    let result = store.get(category, key, readOpts);
    // (round 27) WRITE ACCEPTS A BARE KEY, GET DID NOT. storage.write stores the
    // bare key as <key>.md, while storage.get resolves the literal key — so
    // brain.get(category, key) after brain.write(category, key, body) answered
    // null for the row it had just written. Every read-after-write that used
    // the same arguments lied. Probe the formats write() can choose when the
    // caller gave no extension; the first hit wins in write's own default
    // order (md first).
    if ((result === null || result === undefined) &&
        !/\.(md|json|yaml|yml|txt|ini)$/i.test(String(key))) {
        for (const ext of ['md', 'json', 'yaml', 'yml', 'txt', 'ini']) {
            const hit = store.get(category, key + '.' + ext, readOpts);
            if (hit !== null && hit !== undefined) { result = hit; break; }
        }
    }

    // OPTIONAL: Decrypt at rest
    if (result && result._encrypted && options.decryptKey) {
        const Encrypt = _getEncrypt();
        if (Encrypt) {
            try {
                result.data = Encrypt.decrypt(result.data, options.decryptKey);
            } catch (e) {
                return { error: 'decryption failed', category, key };
            }
        }
    }

    return result;
}

// ==================== PRELOAD CORPUS ====================
// Pre-load corpus on startup for sync access (fire and forget)
setImmediate(() => {
    // loadCorpus is NOT async, so a strict-pin refusal throws synchronously
    // here - before .catch exists to swallow it - and would surface as a raw
    // stack trace at boot. The refusal belongs to the command that asked for
    // the brain, not to a warm-up; stay quiet and let that call speak.
    try { loadCorpus().catch(() => {}); } catch (e) { /* cache stays empty */ }
});

// Auto-start evolution session on first brain interaction
setImmediate(() => {
    try {
        if (!_evolutionSession) startEvolutionSession('auto-' + Date.now());
    } catch (e) { /* warm-up only: module load must not throw before a caller exists, and an explicit startEvolutionSession() call is the path that reports */ }
});

// ==================== AUTO-REGISTER LIFECYCLE HOOKS ====================
// Register hooks on load so dream system works automatically
// Bootstrap: Restore lessons.md from state
onBootstrap(async () => {
    const state = await _loadState();
    return _restoreLessonsFromState(state);
});

// Shutdown: End evolution session + run dream consolidation NOW
onShutdown(async () => {
    // End evolution session (saves recentInsights to state)
    await endEvolutionSession();
    // Run dream consolidation immediately (don't wait for cron)
    await dream(true, 3, true);
});

// ==================== MULTIBRAIN FRAMEWORK CONFIG ====================
// Absorbed from framework.js (v0.9.6)

const _brainFrameworkConfigs = Object.create(null);

function getBrainFrameworkConfig() {
    const brainName = currentBrain();
    return _brainFrameworkConfigs[brainName] || { mode: 'dual' };
}

function setBrainFrameworkConfig(config) {
    const brainName = currentBrain();
    _brainFrameworkConfigs[brainName] = config;
    return true;
}

function getStackFrameworkConfigs() {
    const stack = getStack();
    const results = { source: 'stack', brains: stack, byBrain: {} };

    for (const brainName of stack) {
        try {
            results.byBrain[brainName] = withActiveBrain(brainName, () => getBrainFrameworkConfig());
        } catch (e) {
            results.byBrain[brainName] = { error: e.message };
        }
    }
    return results;
}

// ==================== EXPORTS ====================
module.exports = {
    // Brain-pin safety (the VANT_BRAIN ergonomics lane)
    SCRATCH_MARKER,
    isValidBrainName: _validBrainName,
    isValidBrainSegment: _validBrainSegment,
    isScratchBrain,
    assertServiceBrain,

    // Registry
    register,
    getHandler,
    listHandlers,

    // Pipeline
    getPipeline,
    setPipeline,
    addMiddleware,
    removeMiddleware,
    executePipeline,
    getPipelineState,

    // Hooks
    on,
    off,
    emit,

    // Aliases
    alias,
    resolve,
    listAliases,

    // Transformers
    transform,
    applyTransforms,

    // Cache
    setCache,
    invalidateCache,
    // (cross-process freshness) the change signature a read cache validates against:
    // a caller that keeps its own memo of a brain row re-stats through this.
    stampOf,
    invalidateCorpusCache,
    getCacheStats,

    // Watcher
    setWatch,
    isWatching,

    // Metrics
    getMetrics,
    resetMetrics,

    // Load circuit breaker (P3 #34)
    getLoadCircuitStatus,
    resetLoadCircuit,
    _setLoadCircuitThreshold,
    _setLoadCircuitResetMs,
    _clearHandlerOverride,

    // Lifecycle
    onBootstrap,
    bootstrap,
    onShutdown,
    shutdown,

    // Neurons
    fireSynapse,
    predictNext,
    getSynapses,
    attend,
    getAttention,
    attendBySemantic,  // NEW: semantic attention boost
    metabolize,
    dream,
    onFail,
    preload,
    forget,

    // State persistence
    getNeuronState,
    saveNeuronState,
    restoreNeuronState,
    _setSkipSave,

    // (issues #227/#228) CLI seam: switchBrain() schedules the state.json
    // save as a debounce (ASYNC ONLY, see _saveState) — a short-lived CLI
    // process must await the pending save before it can honestly print
    // "current brain set". Await-free is a race with process exit.
    flushStateSave: async () => { if (_saveStatePromise) await _saveStatePromise; },

    // Paths
    getBrainPath,
    getBrainPathSource,
    hasStackFile,
    getPublicPath,
    currentBrain,
    brainMode,
    brainDirs,
    switchBrain,
    loadStack,
    getStack,
    pushBrain,
    removeBrain,
    withActiveBrain,

    merge,
    writeTo,
    read,              // v0.8.6: Unified read - reads any brain file by name
    _loadBrain,        // Internal: load brain by name
    geoLoad,
    geoStore,
    geoList,
    geoBrains,
    getGeometryPath,
    resolveBrainPath,

    // Evolution (vertical learning)
    startEvolutionSession,
    endEvolutionSession,
    getEvolutionSession,
    recordChange,
    recordInsight,
    getEvolutionChanges,
    getEvolutionInsights,
    getEvolutionHistory,

    // Multi-brain helpers (v0.8.6)
    listBrains: () => {
        // Return array of all brain names (public + private).
        // A brain that exists on both sides is ONE brain — the default `vant`
        // lives in both, so this used to answer ["vant", "vant"] and the
        // brain_list door rendered the roster twice. Dedupe in first-seen
        // order so a caller can print the answer as-is.
        const dirs = brainDirs();
        return [...new Set([...dirs.public, ...dirs.private])];
    },
    currentBrain,  // Get/set current brain
    getCurrentBrain: () => currentBrain(),  // Convenience getter
    brainNeurons: () => {
        // Return per-brain neuron state
        const synapses = getSynapses();
        // Get attention for all brains in stack
        const attention = {};
        const stack = getStack();
        for (const brain of stack) {
            attention[brain] = getAttention(brain);
        }
        // Predict next brain for each brain in stack
        const predictions = {};
        for (const brain of stack) {
            const next = predictNext(brain);
            if (next) predictions[brain] = next;
        }
        return { synapses, attention, predictions };
    },
    brainSaveNeurons: (data) => {
        // Save neuron state back to state.json
        // Data should have: { synapses?, attention?, predictions? }
        if (!data || typeof data !== 'object') {
            return { error: 'data required', code: 'VALIDATION_FAILED' };
        }
        const current = getNeuronState().then(neurons => {
            const updated = { ...neurons };
            if (data.synapses) updated.synapses = data.synapses;
            if (data.attention) updated.attention = data.attention;
            return saveNeuronState(updated);
        });
        return { saving: true, promise: current };
    },

    // Core loading
    load,
    loadContent: async (name, options = {}) => {
        // Convenience: return just content string instead of {name, content, source, brain}
        const result = await load(name, options);
        return result?.content || null;
    },
    read,  // NEW (v0.8.6): Unified read with format support
    readRow,  // (fit-check #2) read ONE row by (category, key): mirrors write()
    loadFile,  // NEW (v0.8.6): File load via format.js
    saveFile,  // NEW (v0.8.6): File save via format.js
    migrateAtRest,  // (vant#591) seal a brain tree in place
    loadCorpus,  // v0.8.6: use {sync:true} for sync mode
    loadStackCorpus,  // v0.8.6: use {sync:true} for sync mode
    isRuntimeStateFile,
    hasBrain,
    brainFiles,

    // Mode switch
    getMode,
    setMode,
    getRemoteURL,
    setRemoteURL,

    // Version & identity
    getVersion,
    getIdentity,

    // Storage forwarders
    getBrainStorage,
    write,
    append,
    get,

    // Module access
    getModule,

    // Sandbox brain handlers
    _wireBrainToSandbox,

    // NEW: Stego backup/restore (like brain-horcrux)
    //
    // (round 14) These called stego.encodeBrain(imagePath) / decodeBrain(path)
    // — ONE argument into encode(message, inputPath, outputPath): every call
    // threw E_VAF_REQUIRED_FIELD ('Input and output paths are required'), so
    // the `vant_brain_backup` / `vant_brain_restore` MCP doors could never
    // succeed. They also had no CARRIER image to hide bytes in, which is why
    // the arity could not simply be "fixed". The horcrux lane (SVG, password
    // gated, round-trip checked) is the one-path backup that actually lands
    // bytes, and it is the same codepath `vant backup create` uses.
    async backupToImage(imagePath, options = {}) {
        const backup = require('./backup');
        const result = await backup.create({
            type: 'horcrux',
            outputPath: imagePath,
            password: options.password,
            quiet: true
        });
        return { path: result.path, size: result.size, format: result.format || 'steganography' };
    },

    async restoreFromImage(imagePath, options = {}) {
        const backup = require('./backup');
        const verdict = await backup.validate(imagePath, { password: options.password });
        if (!verdict || verdict.valid === false) {
            // (round 58) typed refusal on the backbone sweep, carrying the
            // validator's own class when it names one: an ABSENT image is a
            // typed miss (STORAGE_NOT_FOUND), a present-but-broken one is a
            // format refusal - never both read as "corrupt".
            const named = verdict && verdict.code;
            throw new errors.VantError('Brain image is not a valid horcrux: ' +
                ((verdict && (verdict.error || (verdict.errors || []).join('; '))) || 'unreadable'),
            { code: named || errors.CODES.STORAGE_FORMAT_INVALID, retryable: false });
        }
        return backup.restore(imagePath, { password: options.password });
    },

    listBackups() {
        // List available backup images (enumeration on fs - anchored to the
        // brain storage backups dir; getBrainStorage() has no .path property,
        // so the old path.join(storage, 'backups') silently pointed at ./backups)
        const dir = path.join(getBrainStorage().basePath, 'backups');
        if (!fs.existsSync(dir)) return [];
        return fs.readdirSync(dir).filter(f => f.endsWith('.png'));
    },

    // Brain handler registry (stream, msg events).
    // (slice 2: through storage layer at models/tmp-space/handlers.json)
    onStream(handler) {
        const _ts = _getTmpSpaceStore();
        const handlers = _ts.has('handlers.json') ? JSON.parse(_ts.read('handlers.json')) : {};
        handlers.stream = handler.toString();
        _ts.write('handlers.json', JSON.stringify(handlers, null, 2));
        return { registered: 'stream', success: true };
    },

    onMessage(handler) {
        const _ts = _getTmpSpaceStore();
        const handlers = _ts.has('handlers.json') ? JSON.parse(_ts.read('handlers.json')) : {};
        handlers.message = handler.toString();
        _ts.write('handlers.json', JSON.stringify(handlers, null, 2));
        return { registered: 'message', success: true };
    },

    getHandlers() {
        const _ts = _getTmpSpaceStore();
        if (!_ts.has('handlers.json')) return { stream: null, message: null };
        return JSON.parse(_ts.read('handlers.json'));
    },

    clearHandlers() {
        const _ts = _getTmpSpaceStore();
        if (_ts.has('handlers.json')) _ts.delete('handlers.json');
        return { cleared: true };
    },

    // Framework config (from framework.js, v0.9.6)
    getBrainFrameworkConfig,
    setBrainFrameworkConfig,
    getStackFrameworkConfigs
};
