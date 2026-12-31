/**
 * Succession - Brain succession and trust levels (v0.8.6)
 * WITH EVENT EMISSIONS - trust changes emit globally
 * Controls agent autonomy via trust levels
 *
 * Usage:
 *   const succession = require('./succession');
 *   succession.getTrustLevel();      // Get current trust level
 *   succession.setTrustLevel('high'); // 'high' | 'medium' | 'low' | 'none'
 *   succession.getFilesForTrust(level); // Files the agent may use at a level
 *
 * Levels:
 *   3 = high (full autonomy)
 *   2 = medium (most ops, ask for big)
 *   1 = low (limited, ask first)
 *   0 = none (wait for instructions)
 *
 * SECURITY: Only modifies trust config
 *
 * Related: guides/succession.md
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

const vaf = require("./vaf");
const fs = require('fs');
const path = require('path');
const errors = require('./error');

function _checkRead() {
    // (r10) Routed through the shared gate.js helper. The old inline
    // probe called sandbox.canRead() (the STATIC verdict) and swallowed its
    // own refusal in `catch (e) {}` (the throw lived INSIDE the try), so
    // an explicitly configured canRead:false sandbox was never enforced.
    // gate.js consults sandbox.can(), allows the untouched stub with one
    // advisory, and enforces once configured.
    const gate = require('./gate');
    const verdict = gate.checkCapability('canRead', { scope: 'succession' });
    if (!verdict.allowed) {
        throw new errors.VantError('Read permission required for succession operations' + gate.refusalDetail(verdict), { code: errors.CODES.STORAGE_READ_DENIED, retryable: false });
    }
}

function _checkWrite() {
    // (r10) Routed through the shared gate.js helper. The old inline
    // probe called sandbox.canWrite() (the STATIC verdict) and swallowed its
    // own refusal in `catch (e) {}` (the throw lived INSIDE the try), so
    // an explicitly configured canWrite:false sandbox was never enforced.
    // gate.js consults sandbox.can(), allows the untouched stub with one
    // advisory, and enforces once configured.
    const gate = require('./gate');
    const verdict = gate.checkCapability('canWrite', { scope: 'succession' });
    if (!verdict.allowed) {
        throw new errors.VantError('Write permission required for succession operations' + gate.refusalDetail(verdict), { code: errors.CODES.STORAGE_WRITE_DENIED, retryable: false });
    }
}

// Use brain router for paths. Resolved PER CALL through the shared models
// FileStorage (containment/symlink/VAF/atomic-write) - the old module-load
// constants (PUBLIC_DIR/LEDGER_PATH) froze the original brain's paths, so
// pushBrain() had no effect and getStackTrustLevels/getStackLedgers always
// read/wrote the first brain regardless of the stack position.
const brain = require('./brain');
const _modelsRoot = path.resolve(process.cwd(), 'models');
let _store = null;
function _getStore() {
    if (!_store) {
        const Storage = require('./storage');
        _store = new Storage.FileStorage({ basePath: _modelsRoot });
    }
    return _store;
}
function _rel(...segs) {
    return path.relative(_modelsRoot, path.join(...segs));
}

// ==================== WHICH SIDE OWNS THE AUTONOMY CONTROL (round 12) ====================
// succession.trust.default is the value lib/brain's private-read seam enforces,
// so this file is the AUTONOMY CONTROL, not a cosmetic setting. It used to live
// entirely on the PUBLIC side: getConfig() read
// models/public/<brain>/_succession.json and setTrustLevel() wrote it back. But
// models/public is the TRACKED OS template that sync pulls into, which made two
// defects one root:
//   (a) an operator's own tightening rewrote a tracked file - the exact class
//       saveBrainConfig was fixed for in (19ead899), one file over; and
//   (b) a pulled public repo could RAISE the level and re-open private state,
//       because a private _succession.json saying `none` was never read at all
//       (verified: public `high` beat private `none` and privateReadVerdict
//       answered allowed).
// The private brain is the authority now (the dual-mode router law: private
// overrides public), the public template stays a READ-ONLY legacy fallback so
// every existing install keeps resolving its shipped config, and every write
// resolves to models/private.
const _DEFAULT_LEVELS = {
    high: 'Trust previous brain fully, inherit all memories',
    medium: 'Trust but verify, cherry-pick key learnings',
    low: 'Treat previous brain as reference only, start fresh',
    none: 'Ignore previous brain completely'
};

function _activeBrainName() {
    let name = '';
    try { name = path.basename(String(brain.getBrainPath() || '')); } catch (e) { return null; }
    if (!name || name === '.' || name === '..') return null;
    try {
        if (typeof brain.isValidBrainName === 'function' && !brain.isValidBrainName(name)) return null;
    } catch (e) { /* older router: the basename already passed basename() */ }
    return name;
}

// The active brain's PRIVATE dir. getBrainPath() can answer the public tree (a
// fresh clone with both dirs present), so a write target must never be derived
// from it directly - that is how the template got rewritten.
function getConfigWriteDir() {
    const name = _activeBrainName();
    if (!name) return null;
    let basePath = 'models/private';
    try { basePath = require('./config').get('storage.path') || 'models/private'; } catch (e) { /* default */ }
    const dir = path.resolve(process.cwd(), basePath, name);
    const rel = path.relative(_modelsRoot, dir);
    if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return null;
    return dir;
}

function _readJson(rel) {
    if (!rel) return null;
    let content = null;
    try { content = _getStore().read(rel); } catch (e) { return null; }
    if (!content) return null;
    try {
        const parsed = JSON.parse(content);
        return (parsed && typeof parsed === 'object') ? parsed : null;
    } catch (e) { return null; }
}

// (round-13) `_readJson` collapses ABSENT, UNREADABLE and CORRUPT to null, so
// `privateReadVerdict` could not tell "this install never configured a floor"
// from "the authority file is truncated", and defaulted BOTH to medium — a
// `none`/`low` install whose private file got half-written booted with full
// private read. Corruption must fail closed; absence keeps the legacy default.
function _readJsonState(rel) {
    if (!rel) return { state: 'absent', value: null };
    let content = null;
    try { content = _getStore().read(rel); } catch (e) { return { state: 'unreadable', value: null }; }
    if (content === null || content === undefined || content === '') return { state: 'absent', value: null };
    let parsed;
    try { parsed = JSON.parse(content); } catch (e) { return { state: 'corrupt', value: null }; }
    if (!parsed || typeof parsed !== 'object') return { state: 'corrupt', value: null };
    return { state: 'ok', value: parsed };
}

// The ledger's own contract predates the JSON helper: a missing file is null, a
// corrupt one answers { entries: [] } (getLedger's callers push into arrays).
// (round 20) `corrupt` NAMES that case: an empty-shaped success is how a
// truncated ledger's three rows were answered as "no successions" and then
// overwritten by the next logSuccession.
function _readLedger(rel) {
    if (!rel) return { found: false, corrupt: false, value: null, reason: null };
    let content = null;
    try { content = _getStore().read(rel); } catch (e) { return { found: false, corrupt: false, value: null, reason: null }; }
    if (!content) return { found: false, corrupt: false, value: null, reason: null };
    let parsed;
    try {
        parsed = JSON.parse(content);
    } catch (e) {
        return { found: true, corrupt: true, value: { entries: [] }, reason: 'unparseable JSON (' + e.message + ')' };
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        return { found: true, corrupt: true, value: { entries: [] }, reason: 'not a JSON object' };
    }
    return { found: true, corrupt: false, value: parsed, reason: null };
}

// (round 20) One loud line per distinct fault per process — the same posture
// lib/brain's _stateSchemaFault takes. Never throws.
const _seenFaults = new Set();
function _configFault(where, detail) {
    const key = where + '::' + String(detail || '');
    if (_seenFaults.has(key)) return;
    _seenFaults.add(key);
    console.error(`[succession] ${where}${detail ? ': ' + detail : ''}`);
    try { _emit('succession:config-fault', { where, detail: detail ? String(detail) : null, timestamp: Date.now() }); } catch (e) { /* bus never blocks */ }
}

// (round 20) A present-but-corrupt PRIVATE authority is not an absence.
// `getConfig()` used to answer the tracked PUBLIC template for it, and
// `setTrustLevel` seeds from `getConfig()` — so one ordinary `trust set` copied
// the template's `core:['notes','lessons','identity']` into the private file and
// turned a fail-closed brain into one that reads notes/lessons privately.
// The verdict triple below is the read half of the round-13 rule
// (privateReadVerdict already fails closed); getConfig/getTrustLevel now agree.
function _configState() {
    const priv = _readJsonState(_privateFileRel('_succession.json'));
    if (priv.state === 'ok') return { state: 'ok', source: 'private', value: priv.value, reason: null };
    if (priv.state === 'corrupt' || priv.state === 'unreadable') {
        const reason = `succession config is ${priv.state} — fail closed`;
        _configFault('private succession config is ' + priv.state, 'using no template fallback; trust resolves at the floor');
        return { state: priv.state, source: 'private', value: null, reason };
    }
    const pub = _readJsonState(_publicFileRel('_succession.json'));
    if (pub.state === 'ok') return { state: 'ok', source: 'public', value: pub.value, reason: null };
    if (pub.state === 'corrupt' || pub.state === 'unreadable') {
        const reason = `public succession template is ${pub.state} — fail closed`;
        _configFault('public succession template is ' + pub.state, reason);
        return { state: pub.state, source: 'public', value: null, reason };
    }
    return { state: 'absent', source: null, value: null, reason: null };
}

/**
 * Preserve a corrupt private file instead of writing over it (round 20). The
 * evidence is renamed beside the original, and the fault is named loudly.
 * @returns {string|null} the quarantine path
 */
function _quarantinePrivate(file, reason) {
    const rel = _privateFileRel(file);
    if (!rel) return null;
    const src = path.resolve(_modelsRoot, rel);
    const dest = src + '.corrupt-' + Date.now();
    try {
        fs.renameSync(src, dest);
    } catch (e) {
        return null;
    }
    _configFault('corrupt ' + file + ' preserved', `${reason || 'corrupt'} -> ${path.basename(dest)}`);
    return dest;
}

// A store-relative path for an absolute file. path.join does NOT discard an
// earlier absolute segment (that is path.resolve), so joining a dir onto itself
// nests the file - the first cut of this fix wrote
// models/private/vant/tmp/.../models/private/vant/_succession.json and read
// nothing back. Resolve first, then relativize.
function _storeRel(absPath) {
    const rel = path.relative(_modelsRoot, path.resolve(process.cwd(), absPath));
    if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return null;
    return rel;
}

function _privateFileRel(file) {
    const dir = getConfigWriteDir();
    if (!dir) return null;
    return _storeRel(path.join(dir, file));
}

function _publicFileRel(file) {
    if (path.isAbsolute(file)) return null;
    try {
        return _storeRel(path.join(brain.getPublicPath(), file));
    } catch (e) { return null; }
}

// Read succession config: PRIVATE first (the authority), public template as the
// legacy fallback a never-configured install relies on.
function getConfig() {
    _checkRead();

  // (storage migration: containment/VAF via FileStorage; read() returns null
  // when the config is missing - same contract as the old existsSync check)
  // (round 20) A CORRUPT private authority answers null here, never the public
  // template: the template is a legacy fallback for ABSENCE only. Read the
  // verdict with getConfigState() instead of inferring one from null.
  return _configState().value;
}

/**
 * (round 20) The read verdict behind getConfig(): `{state, source, value,
 * reason}` with state in ok|absent|corrupt|unreadable. Never throws for a
 * store it cannot ask (that is `unreadable`).
 */
function getConfigState() {
    _checkRead();
    return _configState();
}

// The one write path for the succession config: models/private, never the
// tracked public template. Exported so bin/succession.js `log` stops writing the
// template with a raw fs write call (it used to duplicate this read/write).
function saveConfig(config) {
    _checkWrite();
    if (!config || typeof config !== 'object') {
        throw new errors.VantError('saveConfig needs a config object', { code: errors.CODES.VAF_INPUT_INVALID, retryable: false });
    }
    const rel = _privateFileRel('_succession.json');
    const dir = getConfigWriteDir();
    if (!rel || !dir) {
        throw new errors.VantError('Cannot resolve the active brain\'s private dir for the succession config', { code: errors.CODES.CONFIG_NOT_FOUND, retryable: false });
    }
    try { fs.mkdirSync(dir, { recursive: true }); } catch (e) {
        throw new errors.VantError('Cannot create the private brain dir: ' + e.message, { code: errors.CODES.STORAGE_WRITE_DENIED, retryable: false });
    }
    _getStore().write(rel, JSON.stringify(config, null, 2));
    return true;
}

// Get current trust level
function getTrustLevel() {
  const st = _configState()
  // (round 20, issue: laundering) A corrupt private authority used to report
  // the PUBLIC template's 'high' for a brain that actually said 'none'. The
  // strictest level is the only honest answer to "I cannot read the floor";
  // absence keeps the legacy 'medium' default.
  if (st.state === 'corrupt' || st.state === 'unreadable') return 'none'
  return st.value?.succession?.trust?.default || 'medium'
}

// Set trust level
function setTrustLevel(level) {
    _checkWrite();

  vaf.check(level, {type: 'string', name: 'level', maxLength: 20, pattern: /^(high|medium|low|none)$/});

  const validLevels = ['high', 'medium', 'low', 'none']
  if (!validLevels.includes(level)) {
    throw new errors.VantError('Invalid level: ' + level + '. Use: ' + validLevels.join(', '), { code: errors.CODES.INVALID_LEVEL, retryable: false });
  }

  // Seed: the private config if it exists, else the effective (legacy public)
  // config so a first tightening keeps the shipped version/previous blocks,
  // else a minimal skeleton - never a crash on a tree with no config at all.
  //
  // (round 20) A CORRUPT private authority must never be seeded from the
  // tracked public template: the template's `core` list is what re-opened
  // private reads for a fail-closed brain. Quarantine the corrupt file
  // (evidence kept) and start from a minimal skeleton — the operator's write
  // still lands, which a hard refusal would not allow.
  const st = _configState();
  let config;
  if (st.state === 'corrupt' || st.state === 'unreadable') {
    _quarantinePrivate('_succession.json', st.reason);
    config = {};
  } else {
    config = st.value || {};
  }
  if (!config.succession || typeof config.succession !== 'object') config.succession = {};
  if (!config.succession.trust || typeof config.succession.trust !== 'object') config.succession.trust = {};
  if (!config.succession.trust.levels || typeof config.succession.trust.levels !== 'object') {
    config.succession.trust.levels = { ..._DEFAULT_LEVELS };
  }
  if (!config.version) {
    try { config.version = brain.getVersion(); } catch (e) { /* version is provenance, not policy */ }
  }

  config.succession.trust.default = level
  saveConfig(config)

  // EVENT: trust level changed
  _emit('succession:level-changed', { level, timestamp: Date.now() });

  return { level, description: config.succession.trust.levels[level] || _DEFAULT_LEVELS[level] }
}

// Get previous brain info
function getPreviousBrain() {
  const config = getConfig()
  return config?.succession?.previous || null
}

// Get current version
function getCurrentVersion() {
  const config = getConfig()
  return config?.version || null
}

// Get ledger (private first, public template as the legacy fallback - the same
// side rule the config carries: a READ may fall back, a WRITE never lands on
// the tracked template)
function getLedger() {
    _checkRead();

  const priv = _readLedger(_privateFileRel('.ledger.json'));
  if (priv.found) {
    // (round 20) Name the corrupt read instead of answering a valid-looking
    // empty ledger; logSuccession quarantines rather than writing over it.
    if (priv.corrupt) return { ...priv.value, corrupt: true, reason: priv.reason };
    return priv.value;
  }
  return _readLedger(_publicFileRel('.ledger.json')).value;
}

// ==================== READ-SIDE TRUST FLOOR (#233-2 fix) ====================
// The trust floor is now ENFORCED at the private read seam, not just
// described. Until this landed, the floor was behavioral description only
// (getFilesForTrust's prose) — nothing gated brain.read, and the
// succession-trust-inheritance pack oracle measured a low-trust successor
// resolving FULL private state. The verdict predicate is the
// descriptor's letter, enforced:
//   high/medium (medium = the default) → unchanged; every existing
//     install behaves byte-identically.
//   none → private reads resolve ONLY identity ("load only identity,
//     ignore previous").
//   low  → private reads REFUSED by default. "Treat as reference" is the
//     PUBLIC trees, which stay open — public memory is published by
//     definition. The operator's own config can raise the floor by
//     declaring succession.trust.core (array of brain-file names) as the
//     minimal core a low-trust successor may resolve privately; nothing
//     else gets through. There is deliberately NO code-side bypass: trust
//     is operator policy, the seam enforces it, and boot flows that need
//     private inheritance declare their core in the config.

function _trustFloorVerdict(name, level, core) {
    if (!level || level === 'high' || level === 'medium') return { allowed: true, level: level || 'medium' };
    if (level === 'none') {
        if (name === 'identity') return { allowed: true, level };
        return { allowed: false, level, reason: 'trust floor none: private state resolves only identity' };
    }
    if (level === 'low') {
        if (Array.isArray(core) && core.includes(name)) return { allowed: true, level };
        return { allowed: false, level, reason: 'trust floor low: private state resolves only the succession.trust.core the config declares (public trees stay open for reference)' };
    }
    return { allowed: false, level, reason: 'trust floor: unknown level ' + String(level) };
}

// Live wrapper used by lib/brain's private read seam. Never throws — a
// sandbox window or a missing config degrades to the level\\=medium default
// (existing behavior), never into a fake. Returns { allowed, level, reason? }.
function privateReadVerdict(name) {
    const readFloor = (cfg) => ({
        level: cfg?.succession?.trust?.default || 'medium',
        core: cfg?.succession?.trust?.core || null
    });
    try {
        const priv = _readJsonState(_privateFileRel('_succession.json'));
        // (round-13) A present-but-unparseable authority file is not a missing
        // one: fail closed instead of silently restoring the default floor
        // (and, on the public fallback, letting the tracked template raise it).
        if (priv.state === 'corrupt' || priv.state === 'unreadable') {
            return {
                allowed: false,
                level: 'none',
                reason: `succession config is ${priv.state} — fail closed`
            };
        }
        let source;
        if (priv.state === 'ok') {
            source = priv.value;
        } else {
            // The public template is the fallback authority only when it is
            // readable: an absent private file with a corrupt/unreadable
            // public template must not silently restore the medium floor.
            const pub = _readJsonState(_publicFileRel('_succession.json'));
            if (pub.state === 'corrupt' || pub.state === 'unreadable') {
                return {
                    allowed: false,
                    level: 'none',
                    reason: `succession config is ${pub.state} — fail closed`
                };
            }
            source = pub.value;
        }
        const { level, core } = readFloor(source);
        return _trustFloorVerdict(String(name || ''), level, core);
    } catch (e) {
        // A store that cannot even be asked: fail closed, never a fake allow.
        return { allowed: false, level: 'none', reason: 'succession config unreadable — fail closed' };
    }
}

// Apply trust level to brain loading
// Returns which files to load based on trust
function getFilesForTrust(trustLevel) {
  const config = getConfig()
  const levels = config?.succession?.trust?.levels || {}

  return {
    trustLevel,
    description: levels[trustLevel] || 'Unknown',
    behavior: {
      high: 'load all files, inherit memories',
      medium: 'load core files, cherry-pick learnings',
      low: 'load minimal core, treat as reference',
      none: 'load only identity, ignore previous'
    }[trustLevel] || 'unknown'
  }
}

// Log succession event to ledger
function logSuccession(toVersion, label) {
    _checkWrite();

  const config = getConfig()
  const currentVersion = config?.version

  const ledgerRel = _privateFileRel('.ledger.json');
  if (!ledgerRel) {
    throw new errors.VantError('Cannot resolve the active brain\'s private dir for the succession ledger', { code: errors.CODES.CONFIG_NOT_FOUND, retryable: false });
  }

  // (round 20) Two fixes in one seam:
  //  (a) the read→push→write was UNLOCKED, so two concurrent logSuccession
  //      calls lost one row (the same lost-update class as models/state.json);
  //  (b) a CORRUPT ledger read as { entries: [] } and was then overwritten, so
  //      the whole succession history vanished with no warning. Read under the
  //      lock, QUARANTINE a torn file (evidence kept) and seed fresh.
  const lockPath = require('./lock').pathFor('succession-ledger', 'log');
  const out = require('./lock').withLockSync(lockPath, () => {
    const priv = _readLedger(ledgerRel);
    let ledger;
    if (priv.corrupt) {
      _quarantinePrivate('.ledger.json', priv.reason);
      ledger = { version: toVersion, created: new Date().toISOString(), successions: [] };
    } else if (priv.found) {
      ledger = priv.value;
    } else {
      // Absence keeps the legacy public-template fallback (a READ may fall back;
      // a write never lands on the tracked template).
      const pub = _readLedger(_publicFileRel('.ledger.json'));
      ledger = (pub.found && !pub.corrupt && pub.value && typeof pub.value === 'object')
        ? pub.value
        : { version: toVersion, created: new Date().toISOString(), successions: [] };
    }

    // A valid ledger may predate the successions list -- never push into undefined.
    if (!Array.isArray(ledger.successions)) ledger.successions = []

    ledger.successions.push({
      from: currentVersion,
      to: toVersion,
      commit: null, // Would be set by git
      date: new Date().toISOString(),
      label: label || `Update to ${toVersion}`,
      initiator: 'runtime'
    })

    ledger.active = toVersion
    ledger.version = toVersion
    delete ledger.corrupt;
    delete ledger.reason;

    _getStore().write(ledgerRel, JSON.stringify(ledger, null, 2))
    return ledger
  });

  if (out && out.aborted) {
    // A write that could not take the lock is a REFUSED write, not a quiet one.
    throw new errors.VantError('Cannot write the succession ledger: lock ' + out.reason + ' (fail-closed)', {
      code: errors.CODES.LOCK_ACQUIRE_FAILED,
      retryable: true
    });
  }
  return out
}

// ==================== MULTIBRAIN STACK SUPPORT ====================

/**
 * Get succession config from all brains in the stack
 * @returns {Object} Combined config
 */
function getStackTrustLevels() {
    const brain = require('./brain');
    const stack = brain.getStack();
    const results = {
        source: 'stack',
        brains: stack,
        byBrain: {}
    };

    for (const brainName of stack) {
        try {
            results.byBrain[brainName] = typeof brain.withActiveBrain === 'function'
                ? brain.withActiveBrain(brainName, () => {
                    const config = getConfig();
                    const trust = getTrustLevel();
                    return { config, trustLevel: trust };
                })
                : { config: getConfig(), trustLevel: getTrustLevel() };
        } catch (e) {
            results.byBrain[brainName] = { error: e.message };
        }
    }

    return results;
}

/**
 * Get ledger from all brains in the stack
 * @returns {Object} Combined ledgers
 */
function getStackLedgers() {
    const brain = require('./brain');
    const stack = brain.getStack();
    const results = {
        source: 'stack',
        brains: stack,
        byBrain: {}
    };

    for (const brainName of stack) {
        try {
            const ledger = typeof brain.withActiveBrain === 'function'
                ? brain.withActiveBrain(brainName, () => getLedger())
                : getLedger();
            results.byBrain[brainName] = ledger;
        } catch (e) {
            results.byBrain[brainName] = { error: e.message };
        }
    }

    return results;
}

module.exports = {
  getConfig,
  getConfigState,
  saveConfig,
  getConfigWriteDir,
  getTrustLevel,
  setTrustLevel,
  getPreviousBrain,
  getCurrentVersion,
  getLedger,
  getFilesForTrust,
  privateReadVerdict,
  _trustFloorVerdict,
  logSuccession,

  // Multibrain Stack
  getStackTrustLevels,
  getStackLedgers
}
