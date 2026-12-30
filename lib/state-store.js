/**
 * State Store (pass 37 / prd-vant-os Architecture A)
 *
 * The ONE implementation of protocol-state persistence rules. Every
 * module that keeps live protocol state (node-registry, trust, msg,
 * later consensus/market) hydrates and writes through here — never via
 * raw fs, never with module-local copies of these rules drifting apart.
 *
 * Where: models/private/<brain>/<stateFile>  (brain-scoped, gitignored)
 *
 * Rules (prd-vant-os §4):
 *   - Store resolved PER CALL: pushBrain/currentBrain moves state with
 *     the active brain (same pattern as lib/teams.js orgchart store).
 *   - All IO through FileStorage: containment/symlink/VAF gates and
 *     atomic writes (tmp+rename) wrap every read/write.
 *   - READ DENIAL IS NOT CORRUPTION (pass-31 rule): a sandbox denial
 *     throws E_STATE_READ so callers surface it — state is never
 *     silently wiped. Parse failures may reset (loudly).
 *   - Missing file = fresh start. Corrupt file = warn + fresh.
 *
 * State files are DATA, not trust: stateFile must be a relative,
 * charset-guarded path segment (no traversal, no absolute, no symlink
 * games — FileStorage enforces again below us, belt and suspenders).
 */

const path = require('path');
const lock = require('./lock');
// (pass 177) §3 debt closure: the tree tier now ANCHORS. Every persist that
// carries a rootHash appends it to the brain's StateAnchor ledger (#152), so
// a tampered or partially-written state file is detectable against the last
// known-good root — not just against an in-process mirror that dies with the
// process. See anchorStateRoot()/verifyStateRoot() below.
const { StateAnchor } = require('./state/anchor');
// (pass 171) Opt-in tree tier: protocol state can mirror into the ONE
// content-addressed state spine (#145) — root hash for free, diff/snapshot
// semantics shared with mesh/raid/brains.
const { StateTree } = require('./state/tree');
// (pass 184) WIRING candidate 1: the #153 HotSet backs the tree tier's
// repeated disk reads (treeFor/verifyStateRoot — health and anchor checks
// re-read the SAME state files every pass). See _treeDiskHot below.
const { HotSet } = require('./state/hotset');

// metadata keys that ride every persisted payload but are NOT state
const META_KEYS = new Set(['kind', 'module', 'savedAt']);

// (pass 169) Backbone wiring: lifecycle events on the shared bus.
let _event = null;
function _emit(event, data) {
    if (!_event) { try { _event = require('./event'); } catch (e) { return; } }
    if (_event && _event.emit) { _event.emit(event, data); }
}

// (pass 169) Backbone wiring: state mutations land in the audit ledger.
// state-store is the ONE choke point for protocol-state writes (prd-vant-os
// Architecture A), so auditing here covers every consumer (teams, agents,
// consensus, market, settlement, org-sync, notices...) without each module
// needing its own audit call.
function _audit(action, data) {
    try { require('./audit').log(action, data); } catch (e) { /* audit never blocks state */ }
}

// (pass 177) Per-brain anchor ledger for the tree tier. A dot-file at the
// brain root: invisible to the brain corpus and migrations (same posture as
// brain-verify's .brain-anchor.jsonl), NOT a .locks path (it is a state
// ledger, not a lock — the lock-path authority and the audit gate stay
// untouched). Re-resolved when the active brain moves (VANT_BRAIN wins).
let _stateAnchor = null;
let _anchorBrain = null;

function stateAnchor() {
    const brain = currentBrain();
    if (!_stateAnchor || _anchorBrain !== brain) {
        _stateAnchor = new StateAnchor(
            path.join('models', 'private', brain, '.state-anchor.jsonl'));
        _anchorBrain = brain;
    }
    return _stateAnchor;
}

/** Last anchor entry recorded for ONE state file ({ state: 'ABSENT' } if none). */
function lastAnchorFor(stateFile) {
    // (perf) incremental: the ledger is append-only and grows with every
    // tree-tier persist, so a full re-read per call made each persist O(ledger).
    return stateAnchor().lastFor(stateFile);
}

/**
 * (pass 177) Anchor a tree-tier root hash. Called by persist/persistMerged
 * after a successful write + mirror. Dedupe: an unchanged root is NOT
 * re-anchored (in-process cache first, then a ledger check for the
 * first call in a process), so the chain stays an event history, not a
 * heartbeat log. NEVER throws — a failed anchor must not fail a state
 * write; it warns and moves on (the next persist re-anchors).
 */
function anchorStateRoot(stateFile, rootHash, cause) {
    try {
        if (!rootHash) return null; // no tree tier → nothing to anchor
        const anchor = stateAnchor();
        const last = lastAnchorFor(stateFile);
        // Dedupe against the LEDGER, not an in-process map: a peer process may
        // have anchored a different root since our last write, so a cached
        // "we already anchored this" would skip re-anchoring root A after the
        // peer anchored B and leave the disk root permanently flagged as
        // diverged from the anchor. lastFor() is incremental (byte offset +
        // inode guard), so this stays cheap across repeated persists.
        if (last.state === 'PRESENT' && last.entry.root_hash === rootHash) {
            return null; // ledger already knows this root
        }
        const entry = anchor.anchor(rootHash, String(cause || 'state:persist').slice(0, 200), stateFile);
        _emit('state:anchored', { stateFile, rootHash, timestamp: entry.timestamp });
        return entry;
    } catch (e) {
        console.warn('[state-store] Root anchor failed (state write unaffected):', e.message);
        return null;
    }
}

/**
 * (pass 177) Verify a state file's CURRENT disk root against its last
 * anchor (#152 verify semantics, per file). hydrate() deliberately does
 * NOT anchor — otherwise every restart would re-bless whatever is on
 * disk and this check would launder its own divergences. Returns:
 *   { state: 'ABSENT' }                                  — nothing on disk
 *   { state: 'CORRUPT' | 'UNMARKED' | 'UNREADABLE', reason } — bytes exist but cannot be trusted (round 58)
 *   { state: 'PRESENT', ok: false, anchored: false, … }   — tree tier used but never anchored
 *   { state: 'PRESENT', ok, current, lastAnchored, firstDivergence }
 */
function verifyStateRoot(stateFile) {
    const disk = treeFor(stateFile);
    if (disk.state !== 'PRESENT') return { state: disk.state, ok: false, reason: disk.reason };
    const last = lastAnchorFor(stateFile);
    if (last.state === 'ABSENT') {
        return { state: 'PRESENT', ok: false, anchored: false, current: disk.rootHash,
            firstDivergence: 'no anchors recorded for ' + stateFile };
    }
    const ok = last.entry.root_hash === disk.rootHash;
    return {
        state: 'PRESENT',
        ok,
        anchored: true,
        current: disk.rootHash,
        lastAnchored: last.entry,
        firstDivergence: ok ? null :
            'state diverged since anchor at ' + new Date(last.entry.timestamp).toISOString() +
            ' (cause: ' + (last.entry.cause || 'unspecified') + ')'
    };
}

// Canon: lib/brain.js isValidBrainName (first char alnum, then [._-], max 64).
// The bound matters here: currentBrain() falls back to 'vant' for anything the
// regex rejects, and an unbounded pattern accepted a 10k-char VANT_BRAIN.
const BRAIN_SEGMENT_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;
const STATE_FILE_RE = /^[a-zA-Z0-9][a-zA-Z0-9./_-]*$/; // may include 'state/' subdir
const STATE_READ_CODE = 'E_STATE_READ';

/** Path-active brain: VANT_BRAIN env override wins (getBrainPath semantics), then currentBrain. */
function currentBrain() {
    const envBrain = process.env.VANT_BRAIN;
    if (envBrain && BRAIN_SEGMENT_RE.test(envBrain)) return envBrain;
    try {
        const brain = require('./brain');
        const name = brain.getCurrentBrain ? brain.getCurrentBrain() : 'vant';
        return BRAIN_SEGMENT_RE.test(name) ? name : 'vant';
    } catch (e) {
        return 'vant';
    }
}

/**
 * Store cache. getStore() still RESOLVES the path PER CALL (brain moves
 * state with the active brain), but the FileStorage instance per resolved
 * basePath is cached: a fresh store per call replayed the WHOLE WAL journal
 * on every hydrate/persist (O(journal) per op — the profiler showed Wal
 * replay + readFileSync at ~19% of a 520-publish loop). Cache key is the
 * resolved basePath, so a pushBrain/currentBrain move still lands on its
 * own (fresh) store — per-call resolution semantics preserved.
 */
const _storeCache = new Map();
function _cachedStore(basePath) {
    let store = _storeCache.get(basePath);
    if (!store) {
        const Storage = require('./storage');
        // (pass 169) WAL unification: protocol state is the exact data class
        // the WAL was built for (prd-storage crash recovery) — opt IN here so
        // every state-store consumer (teams, agents, consensus, market,
        // settlement, org-sync, notices...) gets write-ahead durability
        // without env flags. Other FileStorage users stay opt-in.
        store = new Storage.FileStorage({ basePath, wal: true });
        _storeCache.set(basePath, store);
    }
    return store;
}

/** Validate + split a state file into { store, file } with FileStorage. Resolved PER CALL. */
function getStore(stateFile, brain) {
    if (typeof stateFile !== 'string' || !STATE_FILE_RE.test(stateFile) ||
        stateFile.includes('..') || path.isAbsolute(stateFile)) {
        throw new (require('./error').VantError)('Invalid state file path: ' + JSON.stringify(stateFile).slice(0, 60),
            { code: 'E_STATE_PATH', retryable: false });
    }
    const brainName = typeof brain === 'string' && BRAIN_SEGMENT_RE.test(brain) ? brain : currentBrain();
    const storePath = 'models/private/' + brainName + '/' + stateFile;
    return {
        store: _cachedStore(path.resolve(path.dirname(storePath))),
        file: path.basename(storePath)
    };
}

/** Test seam: drop cached stores (restart simulation evicts lib modules). */
function _resetStoreCache() { _storeCache.clear(); }

/**
 * (pass 171) TREE TIER — opt-in mirror of protocol state into a StateTree.
 *
 * `toTree(moduleName, data)`: fold a protocol-state payload into a fresh
 * StateTree, one node per top-level key (metadata excluded), path
 * /<moduleName>/<key>. Deterministic: the same payload in a fresh tree
 * yields the same rootHash — "same state?" is one string comparison.
 *
 * `fromTree(moduleName, tree)`: the inverse (unwraps the tree's _scope
 * stamps). Roundtrip law: fromTree(m, toTree(m, data)) deep-equals the
 * state-bearing part of data.
 */
function toTree(moduleName, data) {
    if (typeof moduleName !== 'string' || !moduleName) {
        throw new (require('./error').VantError)('state-store.toTree: moduleName required', { code: 'E_STATE_PATH', retryable: false });
    }
    if (!data || typeof data !== 'object') {
        throw new (require('./error').VantError)('state-store.toTree: data must be an object', { code: 'VAF_INPUT_INVALID', retryable: false });
    }
    const tree = new StateTree();
    for (const [k, v] of Object.entries(data)) {
        if (META_KEYS.has(k)) continue;
        tree.put('/' + moduleName + '/' + k, v);
    }
    return tree;
}

function fromTree(moduleName, tree) {
    if (!(tree instanceof StateTree)) {
        throw new (require('./error').VantError)('state-store.fromTree: StateTree required', { code: 'VAF_INPUT_INVALID', retryable: false });
    }
    const prefix = '/' + moduleName + '/';
    const out = {};
    for (const p of tree.paths()) {
        if (!p.startsWith(prefix)) continue;
        const key = p.slice(prefix.length);
        let v = tree.get(p).value;
        // unwrap stampScope: scalars ride as {_scope, value}; objects carry _scope
        if (v !== null && typeof v === 'object' && !Array.isArray(v)) {
            const keys = Object.keys(v);
            if (keys.length === 2 && keys.includes('_scope') && keys.includes('value')) v = v.value;
            else { v = { ...v }; delete v._scope; }
        }
        out[key] = v;
    }
    return out;
}

/**
 * (pass 184) #153 WIRING — the bounded HotSet backs the tree tier's disk
 * reads. `treeFor` re-parses a state file on EVERY call; verifyStateRoot
 * and health's brain-integrity pass call it repeatedly for the same few
 * files. The hot set caches the parsed payload keyed by a CORRECTNESS
 * fingerprint (`file:mtime:size`); any disk change (including external
 * tamper) changes the fingerprint → miss → fresh honest read. Hot-set
 * eviction touches ONLY the cache — durability is untouched by #153's own
 * law, and store reads are unconditional fall-through.
 *
 * cap 64: state files per brain are few (trust/consensus/market/teams/…);
 * the fingerprint rotation (every write) means entries churn — LRU keeps
 * the verified-working set warm.
 */
const TREE_HOT_CAP = 64;
const _treeDiskHot = new HotSet({
    // Backing = the honest disk read (typed absence for missing/corrupt).
    // Called ONLY on hot-set miss with a fingerprint that just changed.
    get(fingerprintWithRaw) {
        // Key layout: stateFile \u0000 fp \u0000 raw (the file content itself
        // never contains a NUL — it is a JSON protocol-state payload).
        const sep1 = fingerprintWithRaw.indexOf('\u0000');
        const sep2 = fingerprintWithRaw.indexOf('\u0000', sep1 + 1);
        const raw = sep2 === -1 ? '' : fingerprintWithRaw.slice(sep2 + 1);
        let data;
        try { data = JSON.parse(raw); } catch (e) {
            return { state: 'PRESENT', value: null }; // corrupt stays corrupt
        }
        if (!data || data.kind !== 'vant-protocol-state') {
            return { state: 'PRESENT', value: null }; // unmarked stays unmarked
        }
        return { state: 'PRESENT', value: data };
    }
}, TREE_HOT_CAP);

function _diskFingerprint(store, file) {
    try {
        const st = require('fs').statSync(require('path').join(store.basePath, file));
        return st.mtimeMs + ':' + st.size;
    } catch (e) { return 'gone:' + Date.now(); }
}

/**
 * (pass 171) Opt-in tier read: build the StateTree for a state file's
 * CURRENT disk content. Typed absence: missing file → { state: 'ABSENT' }.
 * (round 58) Corruption is NOT absence: a file that fails to parse answers
 * { state: 'CORRUPT' }, a parseable payload without the protocol marker
 * answers { state: 'UNMARKED' }, and an unreadable store answers
 * { state: 'UNREADABLE' }. Branching on `state === 'ABSENT'` to mean "start
 * fresh" therefore no longer silently includes corruption. Present →
 * { state: 'PRESENT', tree, rootHash }. Read-only — never writes.
 *
 * (pass 184) Backed by the #153 hot set: repeated reads of an UNCHANGED
 * file reuse the parsed payload (metrics: _treeDiskHot.metrics()); the
 * fingerprint guard keeps external tamper honest.
 */
function treeFor(stateFile) {
    try {
        const { store, file } = getStore(stateFile);
        if (!store.has(file)) return { state: 'ABSENT', reason: 'missing' };
        const raw = store.read(file);
        const fp = _diskFingerprint(store, file);
        const hot = _treeDiskHot.get(stateFile + '\u0000' + fp + '\u0000' + raw);
        if (hot.state === 'PRESENT' && hot.value !== undefined) {
            const data = hot.value;
            if (data === null) {
                const reason = hotCacheReason(raw);
                return { state: reason === 'corrupt' ? 'CORRUPT' : 'UNMARKED', reason };
            }
            const tree = toTree(data.module || moduleNameFromFile(stateFile), data);
            return { state: 'PRESENT', tree, rootHash: tree.rootHash() };
        }
        // miss: parse fresh, then warm the hot set for the next pass
        let data;
        try { data = JSON.parse(raw); } catch (e) {
            _treeDiskHot.put(stateFile + '\u0000' + fp + '\u0000' + raw, null);
            return { state: 'CORRUPT', reason: 'corrupt' };
        }
        if (!data || data.kind !== 'vant-protocol-state') {
            _treeDiskHot.put(stateFile + '\u0000' + fp + '\u0000' + raw, null);
            return { state: 'UNMARKED', reason: 'unmarked' };
        }
        _treeDiskHot.put(stateFile + '\u0000' + fp + '\u0000' + raw, data);
        const tree = toTree(data.module || moduleNameFromFile(stateFile), data);
        return { state: 'PRESENT', tree, rootHash: tree.rootHash() };
    } catch (e) {
        if (e && e.code === STATE_READ_CODE) throw e;
        return { state: 'UNREADABLE', reason: 'error', error: e && e.message };
    }
}

/** Corrupt vs unmarked re-check for a hot-cached null (the raw is in hand; classify without a re-parse penalty). */
function hotCacheReason(raw) {
    // A null is cached only for payloads that failed to parse (corrupt) or
    // parsed without the protocol-state marker (unmarked) — so parseable
    // means unmarked.
    try { JSON.parse(raw); return 'unmarked'; }
    catch (e) { return 'corrupt'; }
}

/** Derive a module name from a state file path (fallback for unmarked legacy payloads). */
function moduleNameFromFile(stateFile) {
    return String(stateFile || 'state').replace(/\.json$/, '').split('/').pop() || 'state';
}

/**
 * Hydrate state for a module. `apply(data)` runs only when a parseable
 * file exists. Throws E_STATE_READ on read denial; warns + fresh on
 * corruption. Returns { loaded, applied }.
 *
 * (pass 37) Hydration verifies the kind marker: a file missing it is
 * not ours (legacy dropfile relocated here, hand-planted junk) and is
 * ignored — treated like corruption (warn + fresh), never applied.
 *
 * (pass 171) `opts.tree` (StateTree): when provided AND state applied,
 * the disk payload is mirrored into the caller's tree in place
 * (opt-in tier); the root hash rides the state:hydrated event.
 */
function hydrate({ moduleName, stateFile, apply, tree }) {
    let raw;
    try {
        const { store, file } = getStore(stateFile);
        // READ FIRST, then decide absence. `store.has()` is an existence probe
        // that answers BEFORE the capability gate, so a locked-down sandbox
        // learned whether the file existed and got an early return instead of
        // the documented E_STATE_READ denial. read() runs the gate.
        raw = store.read(file);
        if (raw === null || raw === undefined) return { loaded: false, applied: false, reason: 'absent' };
    } catch (e) {
        if (e && (e.code === 'STORAGE_READ_DENIED' || e.code === 'E_STATE_PATH')) {
            throw new (require('./error').VantError)(moduleName + ' state unreadable: ' + e.message,
                { code: STATE_READ_CODE, retryable: false });
        }
        throw e;
    }
    let data;
    try {
        data = JSON.parse(raw);
    } catch (e) {
        console.warn('[' + moduleName + '] State file corrupted, starting fresh:', e.message);
        // (2026-12-04) The reason is named: "a parseable file existed but its
        // content was not ours" and "this is a fresh install" used to be the same
        // answer, so a consumer could not tell its own unreadable state from an
        // empty one (the same null-null class trust/org-sync fixed above us).
        _noteStateRefusal(moduleName, stateFile, 'corrupt');
        return { loaded: true, applied: false, reason: 'corrupt' };
    }
    if (!data || data.kind !== 'vant-protocol-state') {
        console.warn('[' + moduleName + '] State file lacks protocol-state marker, ignoring:', stateFile);
        _noteStateRefusal(moduleName, stateFile, 'unmarked');
        return { loaded: true, applied: false, reason: 'unmarked' };
    }
    try {
        apply(data);
        let rootHash = null;
        if (tree instanceof StateTree) {
            const mirrored = toTree(moduleName, data);
            for (const p of mirrored.paths()) {
                tree.put(p, mirrored.get(p).value);
            }
            rootHash = tree.rootHash();
        }
        _emit('state:hydrated', { moduleName, stateFile, rootHash, timestamp: Date.now() });
        return { loaded: true, applied: true, rootHash };
    } catch (e) {
        console.warn('[' + moduleName + '] State apply failed, starting fresh:', e.message);
        // (2026-12-04) An apply() that threw is NOT a corrupt file and NOT a fresh
        // install: the data was readable and this process rejected it. Anything
        // that then persists will overwrite it, so the caller has to be able to
        // see which of the three happened.
        _noteStateRefusal(moduleName, stateFile, 'apply-failed', e.message);
        return { loaded: true, applied: false, reason: 'apply-failed', error: e.message };
    }
}

/**
 * Write-through a state snapshot (atomic via the storage chain). Never throws.
 *
 * (pass 171) `opts.tree` (StateTree): when provided, the snapshot is ALSO
 * mirrored into the caller's tree in place and the tree's root hash rides
 * the state:saved event + the audit entry — cross-process "same state?"
 * becomes one string comparison on the shared spine.
 */
function persist({ moduleName, stateFile, data, tree }) {
    try {
        const { store, file } = getStore(stateFile);
        // (pass 37) kind marker: state/<file> must be RECOGNIZABLE as live
        // arch-A state, or lib/migrations' legacy-dropfile step would eat it
        // (its detector treats any non-.json.md file in <brain>/state/ as
        // legacy drop content — that bit us: migrate() relocated trust.json
        // and killed the idempotency pin). Read-denial is tolerated here:
        // marker-less files fall back to the legacy detector, never the
        // other way around.
        store.write(file, JSON.stringify({
            // (2026-12-04) Markers LAST. These three keys are reserved (META_KEYS)
            // and the spread used to win over them: a payload carrying its own
            // `kind` wrote an UNMARKED file, which hydrate() then ignores as "not
            // ours" - the rows were silently dropped on the next start.
            ...data,
            kind: 'vant-protocol-state',
            module: moduleName,
            savedAt: Date.now()
        }, null, 2));
        let rootHash = null;
        if (tree instanceof StateTree) {
            const mirrored = toTree(moduleName, { ...data });
            for (const p of mirrored.paths()) {
                tree.put(p, mirrored.get(p).value);
            }
            rootHash = tree.rootHash();
        }
        _emit('state:saved', { moduleName, stateFile, rootHash, timestamp: Date.now() });
        if (rootHash) anchorStateRoot(stateFile, rootHash, 'persist:' + moduleName);
        _audit('state:persist', { moduleName, stateFile, rootHash });
        return true;
    } catch (e) {
        // A failed persist used to leave only a console line, and ~10 of the 30
        // consumers ignore the boolean (msg, forum, notices, trust, ledger,
        // governance, era, genesis, bus-durable, trace) - so a lost write was
        // invisible to every remote observer (an MCP door, a peer node) and to
        // the audit ledger. The verdict stays (never throws), but the failure
        // now leaves a receipt on the bus and in the ledger.
        const code = (e && e.code) || 'STATE_PERSIST_FAILED';
        console.error('[' + moduleName + '] Persist failed:', e.message);
        _emit('state:persist:failed', { moduleName, stateFile, code, message: e.message, timestamp: Date.now() });
        _audit('state:persist_failed', { moduleName, stateFile, code });
        return false;
    }
}

/**
 * Drop the state file for the current brain (sandbox-gated). Never throws.
 *
 * (2026-12-04) READ FIRST, like hydrate(): `store.has()` answers BEFORE the
 * capability gate, and the unconditional event + audit row announced a
 * `state:cleared` for a file that was never there (a ledger row saying a delete
 * happened when nothing did). It now returns false unless something was
 * actually removed, and emits/audits only then.
 */
/**
 * (round 58) What are these bytes, before a CLEAR deletes their only copy?
 * 'ok' is a vant protocol-state payload; 'corrupt' is unparseable; 'unmarked'
 * is parseable but a foreign format. The last two are evidence, not garbage:
 * every other detection path in this tree keeps a `.corrupt-*` copy, and the
 * deliberate escape hatch from a torn file must not be the one place that
 * silently destroys it.
 */
function _classifyStateBytes(raw) {
    let data;
    try { data = JSON.parse(raw); } catch (e) { return 'corrupt'; }
    if (!data || data.kind !== 'vant-protocol-state') return 'unmarked';
    return 'ok';
}

function clearVerdict(stateFile) {
    // (round 14) This read-then-delete ran OUTSIDE the merged-write lock and
    // threw away delete()'s verdict. Two lies came out of that: a peer's
    // persist landing between the read and the delete made a "cleared" state
    // that immediately reappeared, and a REFUSED delete (sandbox/no-capability)
    // still emitted state:cleared plus an audit row saying a delete happened.
    // clear() is the deliberate escape hatch from a torn file (see
    // _persistMergedRun's disk-corrupt refusal), so it must not report a
    // deletion it did not make. Sync API kept: acquire with waitMs 0 (a
    // contended lock is a refusal, not a wait — a sync caller cannot sleep).
    //
    // (round 14b) The BOOLEAN is not enough for the state seams. Its documented
    // law is "true only when something was removed", which makes ABSENT and
    // REFUSED indistinguishable — so every seam (registry, forum, msg, trust,
    // market, ledger, settlement, node-registry, consensus) reset its in-memory
    // maps and answered true even when the disk refused: a wipe that the next
    // hydrate resurrects. `ok` is the seam-facing question — do memory and disk
    // agree? — and it is true for "removed" and for "nothing there".
    //
    // @returns {{ok, removed, reason: 'removed'|'absent'|'locked'|'delete-refused'|'evidence-failed'|'error', code, corrupt, evidence}}
    //   (round 58) `corrupt` says the deleted bytes did not parse as state and
    //   `evidence` names the `.corrupt-*` copy kept before the delete.
    let held = null;
    try {
        const lockPath = lockPathFor(stateFile);
        held = lock.acquire(lockPath, { waitMs: 0 });
        if (!held.ok) {
            const code = 'STATE_LOCK_' + String(held.reason || 'held').toUpperCase();
            _emit('state:clear:failed', { stateFile, code, reason: held.reason, timestamp: Date.now() });
            _audit('state:clear_failed', { stateFile, code });
            return { ok: false, removed: false, reason: 'locked', code };
        }
        const { store, file } = getStore(stateFile);
        const raw = store.read(file);
        if (raw === null || raw === undefined) {
            return { ok: true, removed: false, reason: 'absent', code: null, corrupt: false, evidence: null };
        }
        // (round 58) Evidence FIRST for bytes that do not parse as our state:
        // a clear is the deliberate escape hatch from a torn file, so it must
        // not be the one path that deletes the only copy without a receipt.
        const format = _classifyStateBytes(raw);
        let evidence = null;
        if (format !== 'ok') {
            const stamp = new Date().toISOString().replace(/[:.]/g, '-');
            const evidenceFile = file + '.corrupt-' + stamp;
            let kept = false;
            try { kept = store.write(evidenceFile, raw) !== false; } catch (e) { kept = false; }
            if (!kept) {
                _emit('state:clear:failed', { stateFile, code: 'STATE_EVIDENCE_FAILED', timestamp: Date.now() });
                _audit('state:clear_failed', { stateFile, code: 'STATE_EVIDENCE_FAILED' });
                return { ok: false, removed: false, reason: 'evidence-failed', code: 'STATE_EVIDENCE_FAILED', corrupt: true, evidence: null };
            }
            evidence = evidenceFile;
        }
        const removed = store.delete(file);
        if (!removed) {
            // The store refused (capability/vaf/containment): nothing left the
            // disk, so nothing may be announced as cleared.
            _emit('state:clear:failed', { stateFile, code: 'STATE_DELETE_REFUSED', timestamp: Date.now() });
            _audit('state:clear_failed', { stateFile, code: 'STATE_DELETE_REFUSED' });
            return { ok: false, removed: false, reason: 'delete-refused', code: 'STATE_DELETE_REFUSED', corrupt: format !== 'ok', evidence };
        }
        _emit('state:cleared', { stateFile, corrupt: format !== 'ok', timestamp: Date.now() });
        _audit('state:clear', { stateFile });
        return { ok: true, removed: true, reason: 'removed', code: null, corrupt: format !== 'ok', evidence };
    } catch (e) {
        // The only fully silent verdict in this module: no log, no event, no
        // audit row - a refused clear looked identical to "there was nothing
        // to clear".
        const code = (e && e.code) || 'STATE_CLEAR_FAILED';
        _emit('state:clear:failed', { stateFile, code, message: e.message, timestamp: Date.now() });
        _audit('state:clear_failed', { stateFile, code });
        return { ok: false, removed: false, reason: 'error', code };
    } finally {
        if (held && held.ok) {
            try { lock.release(lockPathFor(stateFile)); } catch (e2) { /* exit hook covers it */ }
        }
    }
}

/** Boolean face: true ONLY when bytes were removed (the documented contract). */
function clear(stateFile) {
    return clearVerdict(stateFile).removed;
}

/**
 * Lockfile path for a state file — under the BRAIN's single lock root
 * (`models/private/<brain>/.locks/`, via lib/lock.pathFor). NOT under state/:
 * lib/migrations' dropfiles.tmp-space step sweeps any non-`.json.md` file in
 * `<brain>/state/` as legacy drop content, so a lock there would be
 * misclassified and relocated (that bug shipped and was fixed in pass 97).
 * `.locks/` is a brain-root dot-dir, invisible to both migrations and the
 * brain corpus.
 */
function lockPathFor(stateFile) {
    return lock.pathFor('state', stateFile);
}

/**
 * (pass 98) Cross-process safe persist: take the brain-root lock, re-read the
 * on-disk snapshot, let the caller merge unseen rows into its in-memory maps
 * (`merge(diskSnapshot)`), then write the union. Without this, two processes
 * that hydrated before either wrote clobbered each other (whole-snapshot
 * last-writer-wins — the agents/teams/habitat class). `merge` should adopt
 * only ids this process has never seen so local deletes stay tombstoned.
 * Never throws (mirrors persist()); FAILS CLOSED with a loud warn when the
 * lock is unavailable — the write is refused, not degraded (pass 103).
 *
 * @param {object} opts
 * @param {string} opts.moduleName
 * @param {string} opts.stateFile
 * @param {(snapshot:object)=>void} opts.merge
 * @param {()=>object} opts.serialize
 * @param {StateTree} [opts.tree] - (pass 173) opt-in tree tier: the merged
 *   snapshot mirrors into the caller's tree inside the lock, and the root
 *   hash rides the state:saved event + audit entry — same contract as
 *   persist(), so consumers get one wiring shape across both paths.
 */
/** Named outcome for one merged-write attempt. */
function _refusal(reason, detail) {
    return { ok: false, reason, detail: detail === undefined ? null : detail };
}

// ---------------------------------------------------------------------------
// (state-refusal surface, 2026-12-05) A refused merged write used to leave a
// console line and nothing else - the reason existed, but no operator and no
// healthcheck could read it. This is the LAST refusal per state file, kept in
// memory, bounded, read-only: nothing here writes to disk, throws, or grows
// without limit (a watcher that retries every second against a torn file must
// not leak a row per attempt).
//
// It is per PROCESS on purpose: a refusal is an event, not a fact about the
// disk, and persisting it would mean a write on a path that just refused to
// write. So `vant health` in a fresh process starts with none, and the row
// becomes meaningful in the process that actually refused - the long-lived
// server whose /health?deep=1 is what an operator watches.
const STATE_REFUSAL_MAX = 50;
const _stateRefusals = new Map(); // stateFile -> { module, stateFile, reason, detail, at }

function _noteStateRefusal(moduleName, stateFile, reason, detail) {
    if (typeof stateFile !== 'string' || !stateFile || !reason) return;
    try {
        // Refresh recency: the map's insertion order is the bound's eviction
        // order, and "last refusal per state file" has to mean the last one.
        if (_stateRefusals.has(stateFile)) _stateRefusals.delete(stateFile);
        _stateRefusals.set(stateFile, {
            module: moduleName === undefined ? null : moduleName,
            stateFile,
            reason,
            detail: detail === undefined ? null : detail,
            at: Date.now(),
        });
        while (_stateRefusals.size > STATE_REFUSAL_MAX) {
            _stateRefusals.delete(_stateRefusals.keys().next().value);
        }
    } catch (e) { /* a reporting side-channel must never break the write path */ }
}

/** The same refusal, recorded. Every refusal return goes through this so a
 *  new refusal reason cannot be added without becoming visible. */
function _refused(moduleName, stateFile, reason, detail) {
    _noteStateRefusal(moduleName, stateFile, reason, detail);
    // (round 26) The registry above is per PROCESS and in memory: a remote
    // observer (an MCP door, a peer node) and the audit ledger saw nothing.
    // Every refusal also leaves a receipt on the bus and in the ledger. Never
    // throws - a reporting side-channel must not break the write path.
    try {
        const head = typeof detail === 'string' ? /^([A-Z][A-Z0-9_]{2,}):/.exec(detail) : null;
        const code = head ? head[1] : 'STATE_' + String(reason).toUpperCase().replace(/[^A-Z0-9]+/g, '_');
        _emit('state:persist:failed', {
            moduleName, stateFile, reason, code,
            detail: detail === undefined ? null : detail,
            timestamp: Date.now(),
        });
        _audit('state:persist_failed', { moduleName, stateFile, reason, code });
    } catch (e) { /* side-channel */ }
    return _refusal(reason, detail);
}

/**
 * Read-only: the last merged-write (and hydrate) refusal per state file, oldest
 * first. Copies, so a caller cannot mutate the registry.
 *
 * @returns {Array<{module: string|null, stateFile: string, reason: string,
 *                  detail: string|null, at: number}>}
 */
function stateRefusals() {
    const rows = [];
    for (const row of _stateRefusals.values()) rows.push({ ...row });
    return rows;
}

async function _persistMergedRun({ moduleName, stateFile, merge, serialize, tree }) {
    // (pass 103) FAIL CLOSED. Lock failure used to degrade to an unlocked
    // whole-snapshot write (last-writer-wins) — but that unlocked write is
    // exactly what clobbers a peer's rows. Refuse the write and say why;
    // `reason` distinguishes contention ('held') from a broken FS
    // ('unavailable'). acquire() has already waited waitOpts, so 'held'
    // means real, sustained contention.
    // (pass 109, F7) One implementation: withLock wraps acquire+release
    // (failMode 'closed' — the body NEVER runs without the lock) and the
    // exit hook still covers abrupt teardown.
    const out = await lock.withLock(lockPathFor(stateFile), () => {
        try {
            const { store, file } = getStore(stateFile);
            // (2026-12-04) READ FIRST, the same lesson hydrate() already carries:
            // `store.has()` answers BEFORE the capability gate, so under a
            // read-denying sandbox it said "absent" and the merged write then
            // replaced a file this process had never read (measurable: a peer's
            // rows gone, the call answering true). Every way the disk can fail to
            // give us a mergeable snapshot is now named and refuses the write.
            if (typeof merge === 'function') {
                let raw;
                try {
                    raw = store.read(file);
                } catch (e) {
                    if (e && (e.code === 'STORAGE_READ_DENIED' || e.code === STATE_READ_CODE)) {
                        return _refused(moduleName, stateFile, 'read-denied', e.message);
                    }
                    throw e;
                }
                if (raw !== null && raw !== undefined) {
                    let disk;
                    try {
                        disk = JSON.parse(raw);
                    } catch (e) {
                        // A torn file is the one thing a merged write must never
                        // destroy: the local snapshot would replace the only copy
                        // of whatever the peer wrote, and the evidence of the tear
                        // with it. Refuse; clear() is the deliberate way out.
                        return _refused(moduleName, stateFile, 'disk-corrupt', e.message);
                    }
                    if (disk && disk.kind === 'vant-protocol-state') {
                        try {
                            merge(disk);
                        } catch (e) {
                            // "merge is best-effort; the write still proceeds" meant
                            // the PEER's rows were dropped when a caller's merge
                            // threw. Its own rows are still in memory; the disk's
                            // are unreachable, so this refuses.
                            return _refused(moduleName, stateFile, 'merge-failed', e.message);
                        }
                    }
                }
            }
            const snapshot = {
                // (2026-12-04) Markers LAST: they are reserved keys (META_KEYS), and
                // a serializer returning its own `kind` used to write an unmarked
                // file that hydrate() then ignores.
                ...serialize(),
                kind: 'vant-protocol-state',
                module: moduleName,
                savedAt: Date.now()
            };
            store.write(file, JSON.stringify(snapshot, null, 2));
            let rootHash = null;
            if (tree instanceof StateTree) {
                const mirrored = toTree(moduleName, snapshot);
                for (const p of mirrored.paths()) {
                    tree.put(p, mirrored.get(p).value);
                }
                rootHash = tree.rootHash();
            }
            _emit('state:saved', { moduleName, stateFile, rootHash, timestamp: Date.now() });
            if (rootHash) anchorStateRoot(stateFile, rootHash, 'persistMerged:' + moduleName);
            _audit('state:persist', { moduleName, stateFile, rootHash });
            return { ok: true, reason: 'persisted', rootHash };
        } catch (e) {
            console.error('[' + moduleName + '] Persist failed:', e.message);
            // (2026-12-05) A CAPABILITY refusal is not a generic write failure:
            // it is the sandbox saying no, and a caller reading only the boolean
            // could not tell "try again" from "you may not". Named here, never
            // rethrown - this path's contract is a refusal object, and throwing
            // would hand `persist()`'s callers an exception they never had to
            // catch. (Answering is not swallowing: the reason names the gate.)
            if (e && (e.code === 'CAPABILITY_NOT_ALLOWED' || e.code === 'STORAGE_WRITE_DENIED'
                || e.code === 'STORAGE_READ_DENIED' || e.code === 'PERMISSION_REQUIRED')) {
                return _refused(moduleName, stateFile, 'capability-denied', e.code + ': ' + e.message);
            }
            return _refused(moduleName, stateFile, 'write-failed', e.message);
        }
    });
    if (out && out.aborted) {
        // A lock refusal is a REFUSED write, not a quiet one: the same receipt
        // as a write failure, tagged with the lock's reason ('held' vs a broken
        // filesystem).
        console.error('[' + moduleName + '] State lock ' + out.reason + ' — refusing unlocked write (fail-closed). Run `vant lock status` to inspect the holder, then retry when it finishes.');
        return _refused(moduleName, stateFile, out.reason === 'held' ? 'locked' : 'unavailable', out.reason);
    }
    if (out && typeof out === 'object' && typeof out.ok === 'boolean') return out;
    return _refused(moduleName, stateFile, 'unavailable', 'the lock body returned no verdict');
}

/**
 * The SAME merged write, answering WHY it did or did not land.
 *
 * `persistMerged()` collapsed four different outcomes into `false` - lock
 * contention, an unreadable disk, a throwing merge and a refused write - so no
 * caller could tell "try again" from "your data is unsafe" (the market lane had
 * to build its own settle-intent to work around exactly this). Reason values:
 * `persisted`, `locked`, `read-denied`, `disk-corrupt`, `merge-failed`,
 * `write-failed`, `unavailable`.
 */
async function persistMergedResult({ moduleName, stateFile, merge, serialize, tree }) {
    let out;
    try {
        // _persistMergedRun already holds the brain lock and maps a lock refusal
        // (contention / unavailable) to a named refusal itself.
        out = await _persistMergedRun({ moduleName, stateFile, merge, serialize, tree });
    } catch (e) {
        console.error('[' + moduleName + '] Persist failed:', e.message);
        return _refused(moduleName, stateFile, 'write-failed', e.message);
    }
    if (out && typeof out === 'object' && typeof out.ok === 'boolean') {
        if (!out.ok) {
            console.error('[' + moduleName + '] Merged persist refused (' + out.reason + ')' +
                (out.detail ? ': ' + out.detail : ''));
        }
        return out;
    }
    return _refused(moduleName, stateFile, 'unavailable', 'the lock body returned no verdict');
}

/**
 * Boolean face of the merged write (the contract every caller already uses).
 * The refusal path leaves the same `false`; use persistMergedResult() when the
 * caller needs to know WHY.
 */
async function persistMerged(opts) {
    const r = await persistMergedResult(opts);
    return r.ok === true;
}

module.exports = {
    currentBrain,
    getStore,
    hydrate,
    persist,
    persistMerged,
    persistMergedResult, // (2026-12-04) the same write, with the reason it refused
    stateRefusals, // (2026-12-05) read-only: the last refusal per state file (in this process)
    lockPathFor,
    clear,
    clearVerdict,
    toTree,
    fromTree,
    treeFor,
    /** (pass 184) #153 wiring: the tree-tier disk-read HotSet + metrics. */
    treeHot: { get: (k) => _treeDiskHot.get(k), metrics: () => _treeDiskHot.metrics(), clear: () => { for (const k of [..._treeDiskHot._map.keys()]) _treeDiskHot._map.delete(k); } },
    anchorStateRoot,
    verifyStateRoot,
    lastAnchorFor,
    StateTree,
    STATE_READ_CODE,
    BRAIN_SEGMENT_RE,
    STATE_FILE_RE
};
