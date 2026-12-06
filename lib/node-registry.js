/**
 * Node Registry (v0.8.6)
 * WITH EVENT EMISSIONS - peer events emit globally
 * Peer discovery for distributed agents
 *
 * Usage:
 *   const registry = require('./registry');
 *   registry.register({ host: 'localhost', port: 3100 });
 *   const peers = registry.discover();
 *
 * (pass 36, refactored pass 37 / prd-vant-os) PERSISTENT — the peer
 * table hydrates from models/private/<brain>/state/node-registry.json
 * on first touch and writes through on every mutation, via the shared
 * lib/state-store.js (arch A rules: read-denial throws E_STATE_READ,
 * corruption warns + fresh). This file is consensus's vote-verification
 * anchor, so losing it on restart broke the whole protocol layer.
 */

const stateStore = require('./state-store');
const errors = require('./error');

const STATE_FILE = 'state/node-registry.json';
let _hydrated = false;

// (pass 173) TREE TIER — node-registry is the SECOND live consumer of the
// state spine's tree tier (WIRING.md step ②; trust went first, pass 172).
// The peer table mirrors into one StateTree on hydrate and on every
// merged persist; the root hash rides state:saved/state:hydrated + audit,
// so consensus (the vote-verification anchor on this file) can answer
// "same peer table?" across processes with one string comparison. The
// tree is a mirror — disk state stays in state/node-registry.json.
let _tree = null;
function _stateTree() {
    if (!_tree) _tree = new stateStore.StateTree();
    return _tree;
}

function _hydrate() {
    if (_hydrated) return;
    _hydrated = true;
    stateStore.hydrate({
        moduleName: 'node-registry',
        stateFile: STATE_FILE,
        apply: (snapshot) => {
            if (snapshot && Array.isArray(snapshot.nodes)) {
                let n = 0;
                for (const entry of snapshot.nodes) {
                    if (entry && entry.id && !_nodes.has(entry.id)) {
                        _nodes.set(entry.id, entry);
                        _seenNodes.add(entry.id);
                        n++;
                    }
                }
                if (n > 0) {
                    try { require('./audit').info('[node-registry] Hydrated ' + n + ' peers from state'); } catch (e) { /* audit is optional at hydrate time; the peer table is already merged */ }
                }
            }
        },
        tree: _stateTree()
    });
}

// (pass 98) Cross-process merge: ids this process has ever held (hydrated,
// registered, or adopted). A disk row for a seen-but-absent id is a local
// `unregister` tombstone and is NOT re-adopted; an unseen id is a peer's
// newcomer and IS. This closes the whole-snapshot race (peers that hydrated
// before either wrote clobbered each other).
const _seenNodes = new Set();
function _mergeNodes(disk) {
    if (!disk || !Array.isArray(disk.nodes)) return;
    for (const entry of disk.nodes) {
        if (!entry || typeof entry.id !== 'string') continue;
        if (_nodes.has(entry.id)) { _seenNodes.add(entry.id); continue; }
        if (_seenNodes.has(entry.id)) continue; // locally unregistered
        _nodes.set(entry.id, entry);
        _seenNodes.add(entry.id);
    }
}

// (round 47) The write's VERDICT, not fire-and-forget. persistMerged() answers
// a Promise<boolean> whose refusal path used to be visible only as a console
// line: `register()` answered a complete `{id, host, port, status:'alive'}`
// while nothing was on disk (measured with sandbox.setScopes(['read']): the
// node listed, no state file, only `Merged persist refused` logged). A caller
// could not tell a durable peer from a phantom one — the exact class rounds
// 41/43 fixed for restore() and pushAll().
let _lastPersist = null;

/**
 * The last merged-write verdict in this process, for status surfaces and pins:
 * `{ok, reason, detail, at}` (null before the first write).
 */
function _persist() {
    const p = stateStore.persistMergedResult({
        moduleName: 'node-registry',
        stateFile: STATE_FILE,
        merge: _mergeNodes,
        serialize: () => ({ nodes: Array.from(_nodes.values()) }),
        tree: _stateTree()
    }).then((out) => {
        _lastPersist = {
            ok: !!(out && out.ok === true),
            reason: (out && out.reason) || 'unavailable',
            detail: (out && out.detail) || null,
            at: Date.now()
        };
        return _lastPersist;
    }).catch((e) => {
        // persistMergedResult maps its own failures; this is the belt-and-
        // braces path so a refusal can never become an unhandled rejection.
        _lastPersist = {
            ok: false, reason: 'write-failed',
            detail: String((e && e.message) || e).slice(0, 200), at: Date.now()
        };
        return _lastPersist;
    });
    return p;
}

/**
 * A SYNCHRONOUS pre-flight: can this process write the peer table at all? The
 * capability gate already knows, and asking it before the row enters memory is
 * what stops a phantom: a denied write used to insert the node, log the
 * refusal, and list the node as alive for the rest of the process.
 *
 * `null` = no refusal (allowed, or no sandbox in process — gate's documented
 * allow-by-default posture).
 */
function _writeRefusal() {
    let gate;
    try {
        gate = require('./gate');
    } catch (e) {
        return null; // gate unavailable: fall through to the real write
    }
    try {
        const verdict = gate.checkCapability('canWrite', { scope: 'node-registry' });
        if (verdict && verdict.allowed === false) {
            return { reason: 'capability-denied', detail: verdict.error || 'canWrite denied' };
        }
    } catch (e) {
        return null; // a broken gate is not a refusal it declared
    }
    return null;
}

// In-flight write per entry (WeakMap: never serialized into the state file).
const _pendingPersist = new WeakMap();

/**
 * Write the table and, if the write REFUSED, take the row back out of memory —
 * a node that is not durable must not be listed as a peer. `_seenNodes` is
 * cleared with it so a re-hydrate does not treat the id as a tombstone.
 */
function _persistEntry(id, entry) {
    const p = _persist().then((verdict) => {
        if (!verdict.ok && _nodes.get(id) === entry) {
            _nodes.delete(id);
            _seenNodes.delete(id);
            _emit('node-registry:persist:failed', {
                id, reason: verdict.reason, detail: verdict.detail, timestamp: Date.now()
            });
            try {
                require('./audit').warn('[node-registry] Persist refused (' + verdict.reason +
                    ') — node ' + id + ' was NOT registered');
            } catch (e) { /* audit optional at this point */ }
        }
        return verdict;
    });
    _pendingPersist.set(entry, p);
    return p;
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

const _nodes = new Map();
let _nodeId = 0;

// Register this node
function register(node) {
    // Total on a hostile caller: a peer row is an OBJECT, and a null used to
    // reach `node.id` raw (TypeError) out of a write surface.
    if (!node || typeof node !== 'object' || Array.isArray(node)) {
        throw new errors.VantError('node-registry.register: a node object is required', {
            code: errors.CODES.VAF_REQUIRED_FIELD, retryable: false
        });
    }
    _hydrate();
    // The generated-id counter restarts at 0 in every process, so it must
    // skip ids the hydrated table already holds -- otherwise an id-less
    // register in a new process silently REPLACES the persisted node_1.
    let id = node.id;
    if (!id) {
        do { id = `node_${++_nodeId}`; } while (_nodes.has(id) || _seenNodes.has(id));
    }

    // (pass 41 live-fire find) QUARANTINE GATE — the half of the pass-40
    // spirit fold-in that never landed here. lib/registry.js (module
    // registry) got the gate, but this is the PEER registry — the one
    // consensus's requireRegistry check anchors on. Without it, a
    // quarantined agent registers as alive and their vote COUNTS (verified
    // by live probe: quarantine -> register -> vote on a requireRegistry
    // ledger -> vote accepted). Deny-by-default on trust state, same rule
    // as lib/registry.js: quarantined = no peer identity.
    // (finding, 2026-12-04) The catch here used to wrap the REQUIRE and the READ
    // together, so a trust LEDGER that could not be read (E_STATE_READ) fell
    // through to registration — i.e. a denial admitted the peer it was meant to
    // refuse. Only a module that cannot load may fall through now; a denied read
    // refuses, the same shape lib/scenario.js uses for this exact module.
    let trust = null;
    try {
        trust = require('./trust');
    } catch (e) {
        trust = null; // trust unavailable — fall through to registration (same posture as lib/registry.js)
    }
    if (trust) {
        const agentId = node.id || node.name;
        try {
            if (agentId && trust.isQuarantined(agentId)) {
                _emit('node-registry:rejected', { id, reason: 'quarantined', timestamp: Date.now() });
                return { error: 'Agent quarantined', code: 'E_QUARANTINED', id: agentId };
            }
        } catch (e) {
            _emit('node-registry:rejected', { id, reason: 'trust_unreadable', timestamp: Date.now() });
            return {
                error: 'Trust ledger unreadable — peer registration refused (fail-closed): ' + String((e && e.message) || e).slice(0, 160),
                code: 'E_TRUST_UNREADABLE',
                id: agentId || id
            };
        }
    }

    const entry = {
        id,
        host: node.host || 'localhost',
        port: node.port || 3457,
        name: node.name || id,
        status: node.status || 'joining',
        lastSeen: Date.now(),
        metadata: node.metadata || {},
        // (pass 87 — #6) Peer tenancy: which habitat workspace this runtime
        // speaks for. Additive + optional — peers that never set it stay
        // null (pre-87 shape) and every consumer treats null as unknown.
        workspace: (typeof node.workspace === 'string' && node.workspace) ? node.workspace : null
    };
    // (round 47) Ask before claiming. A read-only sandbox refuses the write, so
    // a row inserted here would be a phantom: listed as alive, absent on disk.
    const refusal = _writeRefusal();
    if (refusal) {
        _emit('node-registry:rejected', {
            id, reason: 'state-unwritable', timestamp: Date.now()
        });
        return {
            error: 'Node registration refused — the peer table is not writable (' +
                refusal.reason + '); nothing was registered',
            code: 'E_SAVE_REFUSED',
            persisted: false,
            reason: refusal.reason,
            id
        };
    }
    _nodes.set(id, entry);
    _seenNodes.add(id);
    _persistEntry(id, entry);

    // Auto-heartbeat: mark as alive on register
    heartbeat(id);

    // EVENT: node registered
    _emit('node-registry:registered', { id, host: entry.host, port: entry.port, timestamp: Date.now() });

    return entry;
}

/**
 * (round 47) The same registration, answering the DURABLE verdict: resolves
 * after the merged write settles, with `persisted:false` + `code` when the
 * refusal was asynchronous (lock held, disk corrupt, write failed) rather than
 * a capability denial the synchronous pre-flight already caught.
 */
async function registerAsync(node) {
    const entry = register(node);
    if (!entry || entry.error) return entry;
    const pending = _pendingPersist.get(entry);
    const verdict = pending ? await pending : { ok: false, reason: 'unavailable' };
    if (!verdict.ok) {
        return {
            ...entry,
            persisted: false,
            code: 'E_SAVE_REFUSED',
            reason: verdict.reason,
            error: 'Node registration could not be persisted (' + verdict.reason + ')'
        };
    }
    return { ...entry, persisted: true };
}

// Discover peers
function discover(filters = {}) {
    const peers = [];
    const now = Date.now();
    const timeout = filters.timeout || 30000; // 30s default

    for (const node of _nodes.values()) {
        if (now - node.lastSeen > timeout) continue;
        if (filters.status && node.status !== filters.status) continue;
        if (filters.name && node.name !== filters.name) continue;
        peers.push(node);
    }

    return peers;
}

// Heartbeat
function heartbeat(nodeId) {
    _hydrate();
    const node = _nodes.get(nodeId);
    if (node) {
        // (round 47) Same honesty rule: the in-memory status is not a fact on
        // disk. A refused write answers the row with persisted:false instead of
        // a silent 'alive'.
        const refusal = _writeRefusal();
        if (refusal) {
            _emit('node-registry:heartbeat:refused', {
                id: nodeId, reason: refusal.reason, timestamp: Date.now()
            });
            return { ...node, persisted: false, code: 'E_SAVE_REFUSED', reason: refusal.reason };
        }
        node.lastSeen = Date.now();
        node.status = 'alive';
        _persistEntry(nodeId, node);
    }
    return node;
}

// (pass 65 / star exercise) RE-HYDRATE for long-lived observers — the
// teams-refresh-seam rule applied to the PEER registry. A node that
// hydrated at boot (the coordination hub) never saw peers registered by
// other processes afterwards: its mesh-status view counted 1 peer while
// two orgs stood registered on the same store, and its liveness answers
// went stale. refresh() re-reads the store and MERGES unknown ids only
// (in-memory wins on conflict — the multi-process rule everywhere else).
// Throttled so a status poller cannot hammer the disk; force bypasses.
const REFRESH_MIN_MS = 2000;
let _lastRefresh = 0;
function refresh(options = {}) {
    const force = options && options.force === true;
    const now = Date.now();
    if (!force && now - _lastRefresh < REFRESH_MIN_MS) {
        return { refreshed: false, throttled: true, merged: 0 };
    }
    _lastRefresh = now;
    let merged = 0;
    try {
        // Re-run the SAME hydration apply() the boot path uses (kind-marker
        // verified, merge-only) — hand-rolled re-reads would bypass the
        // marker check. _resetHydration + hydrate = merge-only re-read:
        // unknown ids adopted, in-memory wins on conflict.
        stateStore.hydrate({
            moduleName: 'node-registry',
            stateFile: STATE_FILE,
            apply: (snapshot) => {
                if (snapshot && Array.isArray(snapshot.nodes)) {
                    for (const entry of snapshot.nodes) {
                        if (entry && entry.id && !_nodes.has(entry.id)) {
                            _nodes.set(entry.id, entry);
                            _seenNodes.add(entry.id);
                            merged++;
                        }
                    }
                }
            }
        });
    } catch (e) {
        return { refreshed: true, merged, error: e.message };
    }
    return { refreshed: true, merged };
}

// Unregister
function unregister(nodeId) {
    _hydrate();
    const entry = _nodes.get(nodeId);
    if (!entry) return false;
    // (round 47) A delete that cannot be written is not an unregister: the row
    // stays on disk and would resurrect on the next hydrate, so the honest
    // answer is `false` with the row still in memory.
    const refusal = _writeRefusal();
    if (refusal) {
        _emit('node-registry:unregister:refused', {
            id: nodeId, reason: refusal.reason, timestamp: Date.now()
        });
        return false;
    }
    _nodes.delete(nodeId);
    _persistEntry(nodeId, entry).then((verdict) => {
        if (!verdict.ok && _nodes.get(nodeId) === undefined) {
            // Disk still holds the row: restore the memory row so the process
            // matches what a restart would read.
            _nodes.set(nodeId, entry);
            _seenNodes.add(nodeId);
            _emit('node-registry:unregister:refused', {
                id: nodeId, reason: verdict.reason, timestamp: Date.now()
            });
        }
    });
    return true;
}

// Get node
function get(nodeId) {
    _hydrate();
    return _nodes.get(nodeId);
}

// All nodes
function list() {
    _hydrate();
    return Array.from(_nodes.values());
}

// (pass 59 / Wave D) NAME → PRINCIPAL resolution — the single answer to
// "which agent identity does this node name speak for?" A node name can
// carry TWO registry entries: the crew-bus transport self-registration
// ('crew_<name>', written by listen()) and the vetted agent identity
// written by genesis vetting (or any real onboarding). A first-match
// name lookup silently picks whichever hydrated first — the JV standup
// live-fire caught the wire's owner-side scope gate resolving the HOST
// to its crew_ transport id, fail-closing every scoped request.
//
// Precedence: a vetted agent identity (any id that is NOT a crew_
// transport id, i.e. a real principal) always wins; the crew_ transport
// id is the fallback when no agent identity was ever vetted for the
// name (the pass-40 convention: node name = principal when nothing
// better exists). Deterministic regardless of insertion order.
function resolvePrincipal(name) {
    _hydrate();
    if (typeof name !== 'string' || name.length === 0) return null;
    let fallback = null;
    for (const entry of _nodes.values()) {
        if (!entry || entry.name !== name) continue;
        const id = typeof entry.id === 'string' ? entry.id : '';
        if (!id) continue;
        const isTransport = id.indexOf('crew_') === 0 || (entry.metadata && entry.metadata.kind === 'crew-node');
        if (isTransport) {
            if (!fallback) fallback = id; // lowest precedence: keep as fallback
        } else {
            return id;                    // vetted agent identity WINS
        }
    }
    return fallback;
}

// Stats
// One canonical row per NODE NAME. A node can carry TWO rows: the crew-bus
// transport self-registration ('crew_<name>', written by bus.listen()) and the
// vetted identity written by genesis vetting or an explicit register(). Presence
// surfaces (stats, mesh status, the nodes door) must count NODES, not rows —
// counting rows showed three pods as six peers. Precedence matches
// resolvePrincipal(): a real principal id beats the crew_ transport id, then the
// freshest lastSeen wins.
function listNodes() {
    _hydrate();
    const byName = new Map();
    for (const entry of _nodes.values()) {
        if (!entry || typeof entry.name !== 'string') continue;
        const prev = byName.get(entry.name);
        if (!prev) { byName.set(entry.name, entry); continue; }
        const prevTransport = String(prev.id || '').startsWith('crew_');
        const nextTransport = String(entry.id || '').startsWith('crew_');
        if (prevTransport !== nextTransport) {
            if (prevTransport) byName.set(entry.name, entry);
            continue;
        }
        if ((entry.lastSeen || 0) > (prev.lastSeen || 0)) byName.set(entry.name, entry);
    }
    return Array.from(byName.values());
}

function getStats() {
    _hydrate();
    const nodes = listNodes();
    const now = Date.now();
    return {
        total: nodes.length,
        alive: nodes.filter(n => n.status === 'alive').length,
        joining: nodes.filter(n => n.status === 'joining').length,
        dead: nodes.filter(n => now - n.lastSeen > 60000).length
    };
}

module.exports = {
    register,
    registerAsync,
    discover,
    heartbeat,
    refresh,
    unregister,
    get,
    list,
    listNodes,
    resolvePrincipal,
    getStats,
    getLayerStatus: () => ({ name: 'Registry', type: 'discovery', version: require('./version'), enabled: true }),
    isOperationAllowed: () => ({ allowed: true }),
    getStatus: () => ({ enabled: true, nodes: _nodes.size }),
    // (pass 36/37) Test/ops seams: reset hydration state, and drop the
    // persisted state file for the CURRENT brain (sandbox-gated).
    // (pass 98) _resetHydration keeps _seenNodes — tombstones must survive a
    // re-hydrate or a locally unregistered peer would resurrect.
    _resetHydration: () => { _hydrated = false; },
    _stateFile: STATE_FILE,
    // (pass 173) Tree-tier seams (mirror of trust.js): root hash of the
    // live mirror (null before first touch); clearState drops it so no
    // hash survives state that no longer exists.
    _treeRoot: () => (_tree ? _tree.rootHash() : null),
    _stateTree,
    // (round 47) The verdict of the last merged write in this process, so a
    // status surface can say whether the peer table is durable.
    _lastPersist: () => (_lastPersist ? { ..._lastPersist } : null),
    clearState: () => {
        // (round 14b) memory follows the disk verdict (see trust.clearState)
        const v = stateStore.clearVerdict(STATE_FILE);
        if (!v.ok) return false;
        _nodes.clear();
        _seenNodes.clear();
        _tree = null;
        _hydrated = true;
        return true;
    }
};
