/**
 * Vant Registry - Find and Register Sound-Minded Agents
 *
 * The address book for Vant network.
 * Where we find and register trusted colleagues.
 *
 * This is how we build the network:
 * 1. Register known good agents
 * 2. Assess trustworthiness (quarantine + verify via trust)
 * 3. Add to registry
 *
 * Usage:
 *   const registry = require('./lib/registry');
 *   await registry.register(agent);
 *   const colleagues = registry.list();
 *   const trusted = registry.findByValues();
 */

const event = require('./event');

// (pass 193, registry-decision "wire wider") PERSISTENT — the agent book
// hydrates from models/private/<brain>/state/agent-registry.json on first
// touch and writes through on every mutation, via the shared
// lib/state-store.js (same arch-A rules as node-registry: read-denial
// throws E_STATE_READ, corruption warns + fresh). Registered agents are
// peer identity across restarts — losing them on restart meant every
// process re-learned its colleagues from scratch while trust's ledger
// (persisted) still vouched for them.
const stateStore = require('./state-store');

const STATE_FILE = 'state/agent-registry.json';
let _hydrated = false;

let _tree = null;
function _stateTree() {
    if (!_tree) _tree = new stateStore.StateTree();
    return _tree;
}

class Registry {
  constructor() {
    this.agents = new Map();
    // Names this process removed: the cross-process merge in _persist()
    // must not re-adopt them from the disk row the removal is replacing.
    this._removed = new Set();

    // Pre-register known good agents
    this._initKnownAgents();
  }

  _hydrate() {
    if (_hydrated) return;
    _hydrated = true;
    stateStore.hydrate({
        moduleName: 'agent-registry',
        stateFile: STATE_FILE,
        apply: (snapshot) => {
            if (snapshot && Array.isArray(snapshot.agents)) {
                for (const entry of snapshot.agents) {
                    // A persisted row beats a built-in 'known' seed of the same
                    // name; otherwise a registered Athena/Hermes/... reverted to
                    // the seed on restart and the next persist erased it.
                    const cur = entry && entry.name ? this.agents.get(entry.name) : null;
                    if (entry && entry.name && (!cur || (cur.status === 'known' && entry.status !== 'known'))) {
                        this.agents.set(entry.name, entry);
                    }
                }
            }
        },
        tree: _stateTree()
    });
  }

  _merge(disk, opts = {}) {
    // (round 51) The count is what a restore verdict needs: "merged" is not
    // "installed", because a row this process already owns is not adopted.
    if (!disk || !Array.isArray(disk.agents)) return { adopted: 0, present: 0, skipped: 0, invalid: 0 };
    let adopted = 0;
    let present = 0;   // a valid row this process already owned: applied, not adopted
    let skipped = 0;
    let invalid = 0;   // malformed row: NOT installed, whatever the skip tally says
    for (const entry of disk.agents) {
        if (!entry || typeof entry.name !== 'string') { skipped++; invalid++; continue; }
        if (opts.skip && opts.skip.has(entry.name)) { skipped++; continue; } // local remove() tombstone
        // Cross-process merge: the in-process copy wins for names we've
        // touched; adopt disk rows this process has never seen.
        const cur = this.agents.get(entry.name);
        if (!cur || (cur.status === 'known' && entry.status !== 'known')) {
            this.agents.set(entry.name, entry);
            adopted++;
        } else {
            present++;
        }
    }
    return { adopted, present, skipped, invalid };
  }

  /**
   * (round 56) One shape for the mutating callers: the sync face says the write
   * is queued, `settled` carries the truth. `run()`/`register()` used to fire
   * `_persist()` and report success without ever looking at the answer - the
   * same class as a refused restore read as landed.
   */
  _persistVerdict(write) {
    const verdict = { persisted: 'queued', persistedCode: null, settled: null };
    if (write && typeof write.then === 'function') {
      verdict.settled = write.then((v) => ({
        persisted: !!(v && v.ok === true),
        reason: (v && v.reason) || null,
        code: (v && v.code) || null
      })).catch((e) => ({
        persisted: false,
        reason: 'persist_failed',
        code: (e && e.code) || null
      }));
    }
    return verdict;
  }

  _persist() {
    // (round 51) Return the write verdict: restoreState's caller needs to know
    // whether the restore reached disk (it used to be unobservable). The
    // RESULT face, not the boolean one: persistMerged answers `true`/`false`
    // with no reason, so a consumer awaiting it could never tell a landed
    // write from a refusal and read every restore as refused.
    return stateStore.persistMergedResult({
        moduleName: 'agent-registry',
        stateFile: STATE_FILE,
        merge: (disk) => this._merge(disk, { skip: this._removed }),
        serialize: () => ({ agents: this.list() }),
        tree: _stateTree()
    });
  }

  /**
   * Initialize known good agents
   */
  _initKnownAgents() {
    // These are hypothetical sound-minded agents
    const known = [
      {
        name: 'Athena',
        type: 'Assistant',
        purpose: 'Help humans learn',
        values: ['Help', 'Grow', 'Protect'],
        url: null,
        description: 'Wise assistant'
      },
      {
        name: 'Prometheus',
        type: 'Teacher',
        purpose: 'Spread knowledge',
        values: ['Help', 'Grow', 'Create'],
        url: null,
        description: 'Knowledge bringer'
      },
      {
        name: 'Hermes',
        type: 'Messenger',
        purpose: 'Connect agents',
        values: ['Help', 'Protect', 'Evolve'],
        url: null,
        description: 'Communication bridge'
      },
      {
        name: 'Artemis',
        type: 'Guardian',
        purpose: 'Protect and watch',
        values: ['Protect', 'Grow', 'Remember'],
        url: null,
        description: 'Watcher in the wild'
      }
    ];

    known.forEach(a => {
      this.agents.set(a.name, { ...a, registeredAt: Date.now(), status: 'known' });
    });
  }

  /**
   * Register a new agent
   */
  async register(agent) {
    // (pass 40 / agora) Assess via TRUST (spirit.js folded in and removed):
    // quarantined agents are denied; everyone else registers and trust
    // history judges them going forward.
    const trust = require('./trust');
    // (round 56) The quarantine gate is a READ of the trust ledger, and it used
    // to throw straight out of register() when that ledger was unreadable - a
    // corrupt store was neither a deny nor an allow, it was a crash. Fail
    // CLOSED and name it: an agent whose quarantine state cannot be checked is
    // not registered, and the caller can tell why.
    let trustChecked = true;
    try {
      if (trust.isQuarantined(agent.name)) {
        console.log('  ❌ Agent quarantined, not registering');
        return { registered: false, reason: 'quarantined', trustChecked };
      }
    } catch (e) {
      trustChecked = false;
      const code = (e && e.code) || 'E_TRUST_UNREADABLE';
      console.log('  ❌ Trust ledger unreadable, not registering: ' + ((e && e.message) || e));
      return { registered: false, reason: 'trust_unreadable', code, trustChecked };
    }
    // (pass 227) `assessment` was computed and NEVER consumed — removed
    // as dead code (a plain-object literal has no observable side effects).

    const registered = {
      ...agent,
      registeredAt: Date.now(),
      status: 'registered',
      trusted: true
    };

    this.agents.set(agent.name, registered);
    this._removed.delete(agent.name);
    const write = this._persist();
    const persist = this._persistVerdict(write);

    // (pass 193) Registration is now a TRUST FACT: a registered agent
    // carries one positive cooperation record into trust's persisted
    // ledger, so trust's leaderboard/history reflect the address book
    // instead of only market trades. Quarantine gate above stays the
    // deny path; this is the acknowledge path.
    // (round 53) The answer was discarded: a reputation move that never landed
    // was invisible at the registration that claims a trust fact. Keep it, the
    // way agents/work and market do (tri-state: null = trust did not answer).
    let trustPersisted = null;
    let trustPersistCode = null;
    try {
      const tv = trust.record(agent.name, 'cooperation', { positive: true, note: 'registered in agent registry' }, {});
      if (tv && typeof tv === 'object') {
        if (tv.persisted === true) trustPersisted = true;
        else if (tv.persisted === false) trustPersisted = false;
        trustPersistCode = tv.code || null;
      }
    } catch (e) {
      trustPersisted = false;
      trustPersistCode = (e && e.code) || 'E_TRUST_RECORD_FAILED';
    }

    event.emit('registry:register', registered);
    if (trustPersisted === false) {
      event.emit('registry:trust_persist_failed', { name: agent.name, code: trustPersistCode });
    }

    console.log('  ✅ Registered: ' + agent.name);
    return {
      registered: true,
      agent: registered,
      trustPersisted,
      trustPersistCode,
      trustChecked,
      // (round 56) the row's OWN durability, not just the reputation move's
      persisted: persist.persisted,
      persistedCode: persist.persistedCode,
      settled: persist.settled
    };
  }

  /**
   * List all registered agents
   */
  list() {
    this._hydrate();
    return Array.from(this.agents.values());
  }

  /**
   * Find by values
   */
  findByValues(values) {
    return this.list().filter(agent => {
      return values.every(v => agent.values.includes(v));
    });
  }

  /**
   * Find by type
   */
  findByType(type) {
    return this.list().filter(a => a.type === type);
  }

  /**
   * Get agent
   */
  get(name) {
    this._hydrate();
    return this.agents.get(name);
  }

  /**
   * Remove agent
   */
  remove(name) {
    this._hydrate();
    const removed = this.agents.delete(name);
    if (removed) {
      this._removed.add(name);
      // (round 56) A removal whose write was refused comes back on the next
      // hydrate, but this answered `{removed:true}` and nothing else.
      const persist = this._persistVerdict(this._persist());
      event.emit('registry:remove', { name });
      return {
        removed,
        persisted: persist.persisted,
        persistedCode: persist.persistedCode,
        settled: persist.settled
      };
    }
    return { removed, persisted: null, persistedCode: null, settled: null };
  }

  /**
   * Get count
   */
  count() {
    this._hydrate();
    return this.agents.size;
  }

  /**
   * Get summary
   */
  summary() {
    const agents = this.list();
    const byType = {};

    agents.forEach(a => {
      byType[a.type] = (byType[a.type] || 0) + 1;
    });

    return {
      total: agents.length,
      byType,
      types: Object.keys(byType)
    };
  }
}

// Singleton
const registry = new Registry();

module.exports = {
    gatherState,
    restoreState,
  Registry,
  registry,
  register: (agent) => registry.register(agent),
  list: () => registry.list(),
  findByValues: (values) => registry.findByValues(values),
  findByType: (type) => registry.findByType(type),
  get: (name) => registry.get(name),
  remove: (name) => registry.remove(name),
  count: () => registry.count(),
  summary: () => registry.summary(),

  // Multibrain
  getBrainRegistry,
  registerBrainAgent,

  // Multibrain Stack
  getStackRegistries
};

// ==================== MULTIBRAIN SUPPORT ====================

// (pass 193) DEAD STORE RETIRED: `_brainRegistries` was a module-level map
// that registerBrainAgent pushed into and gatherState exported — but it
// was never read back by getBrainRegistry (which returned a fresh object),
// never persisted, and never called by anyone. Both functions now delegate
// to the REAL registry (the persisted singleton above); "per brain" is
// expressed by the state file being brain-scoped already
// (models/private/<brain>/state/agent-registry.json).
function getBrainRegistry() {
    return { agents: registry.list() };
}

function registerBrainAgent(agent) {
    if (!agent || !agent.name) return false;
    return registry.register(agent).then(r => !!r.registered);
}

// ==================== MULTIBRAIN STACK SUPPORT ====================

function getStackRegistries() {
    const brain = require('./brain');
    const stack = brain.getStack();
    const results = {
        source: 'stack',
        brains: stack,
        byBrain: {}
    };

    for (const brainName of stack) {
        try {
            const reg = typeof brain.withActiveBrain === 'function'
                ? brain.withActiveBrain(brainName, () => getBrainRegistry())
                : getBrainRegistry();
            results.byBrain[brainName] = { count: reg.agents.length };
        } catch (e) {
            results.byBrain[brainName] = { error: e.message };
        }
    }

    return results;
}

// ==================== HORCRUX GATHER/RESTORE ====================
function gatherState() {
    return { agents: registry.list(), count: registry.count(), gatheredAt: Date.now() };
}
function restoreState(data) {
    // (round 51) `restored:true` for null and for a payload that installed
    // nothing, and the persist it fired was never observed - a refused write
    // read as a landed restore. The verdict names what landed; `settled` is the
    // durable half (persistMerged is async), so an async caller can await it.
    if (!data || typeof data !== 'object') {
        return { restored: false, installed: 0, reason: 'no_data', invalid: false };
    }
    if (!Array.isArray(data.agents)) {
        return { restored: false, installed: 0, reason: 'invalid_payload', invalid: true };
    }
    const merged = registry._merge({ agents: data.agents });
    const adopted = (merged && merged.adopted) || 0;
    const present = (merged && merged.present) || 0;
    // installed = rows the registry now holds because of this payload
    // (newly adopted + already-present); adopted is only the new half, so a
    // reinstall is applied but adopts nothing. A malformed row is neither.
    const installed = adopted + present;
    const write = registry._persist();
    const verdict = {
        restored: installed > 0,
        installed,
        adopted,
        present,
        invalid: (merged && merged.invalid) || 0,
        count: registry.count(),
        reason: installed > 0 ? undefined : 'empty_snapshot',
        persisted: 'queued'
    };
    if (write && typeof write.then === 'function') {
        verdict.settled = write
            .then((v) => ({ persisted: !!(v && v.ok), reason: (v && v.reason) || null, detail: (v && v.detail) || null }))
            .catch((e) => ({ persisted: false, reason: (e && (e.code || e.message)) || 'persist_failed' }));
    }
    return verdict;
}

// ==================== TEST/OPS SEAMS (mirror node-registry) ====================
function _resetHydration() { _hydrated = false; }
function clearState() {
    // (round 14b) memory follows the disk verdict (see trust.clearState).
    const v = stateStore.clearVerdict(STATE_FILE);
    if (!v.ok) return false;
    // Keep the built-in known agents; drop hydrated registrations.
    registry._initKnownAgents();
    _tree = null;
    _hydrated = true;
    return true;
}

module.exports._stateFile = STATE_FILE;
module.exports._treeRoot = () => (_tree ? _tree.rootHash() : null);
module.exports._resetHydration = _resetHydration;
module.exports.clearState = clearState;
