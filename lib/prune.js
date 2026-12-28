/**
 * Vant Prune Module (v0.8.6)
 * WITH EVENT EMISSIONS - brain cleanup emits globally
 *
 * Automated brain cleanup and Long Term Core (LTC) generation
 * - Removes stale entries (> 90 days)
 * - Removes fluff (repetitive/tangential content)
 * - Creates condensed LTC format
 *
 * Usage:
 *   const prune = require('./prune');
 *   const stats = await prune.prune({ dryRun: true });
 *   const ltc = prune.getCore();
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
const _vaf = require('./vaf');
const errors = require('./error');
const audit = require('./audit');
const gate = require('./gate');

// Check capability before operations (shared gate, lib/gate.js)
function _checkWrite(..._args) {
    gate.requireCapability('canWrite', { scope: 'prune', operation: 'write' });
}

function _checkRead(..._args) {
    gate.requireCapability('canRead', { scope: 'prune', operation: 'read' });
}

const brain = require('./brain');
const config = require('./config');
const Storage = require('./storage');
const MODELS_PATH = brain.getBrainPath();
// v0.8.6 fs->storage migration: ledger + LTC go through FileStorage
// (containment/symlink/VAF/atomic-write). Directory listings and stat-based
// age scans remain on fs (storage.list is pattern-glob only; mtime metadata
// is scan-specific) - but path anchoring for those reads/writes is explicit.
// Resolve the active brain per call: a stack walk wrapped in withActiveBrain
// must read each brain's own ledger/core, never the first brain's frozen path.
function _activeBrainPath() {
    try { return brain.getBrainPath(); } catch (e) { return MODELS_PATH; }
}
function _activeBrainName() {
    return path.basename(_activeBrainPath());
}
function _fileStore() {
    return _storeFor(_activeBrainPath());
}
// (T1205-VANT-Z1KKV) Resolve lazily on first read: module load must not fail
// when a standalone library sandbox is untouched and config.get() is denied.
let _defaultStaleDays = null;
function _getDefaultStaleDays() {
    if (_defaultStaleDays === null) {
        try {
            const value = config.get('prune.staleDays', 90);
            const n = Number(value);
            _defaultStaleDays = Number.isFinite(n) && n > 0 ? n : 90;
        } catch (e) {
            _defaultStaleDays = 90;
        }
    }
    return _defaultStaleDays;
}
const DEFAULT_MIN_LENGTH = 50; // Min content length to not be fluff

// 0 is a VALUE here ("everything older than today"): `x || default` silently
// turned a zero threshold into the 90-day default.
function _numOr(v, dflt) {
    if (v === undefined || v === null || v === '') return dflt;
    const n = Number(v);
    return Number.isFinite(n) ? n : dflt;
}
const LEDGER_FILE = '.prune_ledger.json';

// ==================== MULTI-BRAIN SCAN (the layout prune could not see) ====================
//
// THE GAP THIS CLOSES (recorded in labs/checkpoint-0.8.6.md, "still open"): the
// walk resolved ONE path - `<brain>/v<ver>/<category>/` - which only the
// LEGACY layout has. A multi-brain brain root holds markdown (identity.md,
// lessons.md, ...) and arbitrary subdirs, so the `v<ver>` probe found nothing,
// zero files were read, and the operator was told the tree was clean.
//
// The scan below enumerates the brains prune may touch (the ACTIVE brain
// always; every other private brain only when the caller says so), accepts both
// the legacy `v<digits>/<category>/` shape and a category dir at the brain
// root, refuses symlinks instead of following them out of the brain, and returns
// every root it walked so an empty result can NAME its reason.
//
// DELETION SAFETY (the point of the module): `models/public` is never in scope
// - it is the shipped OS template; a brain directory is never a candidate (only
// files one level inside a category dir are); every delete re-checks that its
// target still resolves inside that category dir; and a file whose content
// could not be read is never deleted (an unreadable file is not "fluff", it is
// unknown).
const CATEGORIES = ['learnings', 'memories', 'decisions', 'todos'];

// Brain-shaped dirs that are not brains. Dot-dirs (the lock roots among them)
// are excluded by the `startsWith('.')` rule in _runRoots instead of being
// named here - naming a lock root in this file would be exactly the ad-hoc
// lock path lib/lock.js owns, and scripts/audit-locks.js refuses that.
const NOT_BRAINS = new Set(['boot', 'geometry']);

const _stores = new Map();
function _storeFor(rootPath) {
    const key = path.resolve(rootPath);
    if (!_stores.has(key)) _stores.set(key, new Storage.FileStorage({ basePath: key }));
    return _stores.get(key);
}

/** Legacy `v<version>` subdirectories inside a brain (the pre-multi-brain
 *  layout the pins still use). Only `v` + a digit counts. */
function _legacyVersions(rootPath) {
    let entries = [];
    try { entries = fs.readdirSync(rootPath, { withFileTypes: true }); } catch (e) { return []; }
    return entries
        .filter((e) => e.isDirectory() && /^v\d/.test(e.name))
        .map((e) => e.name)
        .sort();
}

/** The roots in scope, and the private brains deliberately left out. */
function _runRoots(options = {}) {
    const activePath = _activeBrainPath();
    const activeName = path.basename(activePath);
    const privateRoot = path.dirname(activePath);
    const roots = [{ id: activeName, path: activePath, active: true }];
    let names = [];
    try { names = brain.brainDirs('private') || []; } catch (e) { names = []; }
    const others = names.filter((n) => n !== activeName && !NOT_BRAINS.has(n) && !String(n).startsWith('.'));
    if (options.allBrains) {
        for (const name of others) roots.push({ id: name, path: path.join(privateRoot, name), active: false });
        return { roots, skipped: [] };
    }
    return { roots, skipped: others };
}

/** Walk the roots and collect candidate FILES (never dirs, never links). */
function _scan(options = {}) {
    const staleDays = _numOr(options.staleDays, _getDefaultStaleDays());
    const removeFluff = options.removeFluff !== false;
    const { roots, skipped } = _runRoots(options);
    const files = [];
    const walked = [];
    let categoryDirs = 0;

    for (const root of roots) {
        const info = { id: root.id, path: root.path, active: root.active, exists: false, categories: [], legacyVersions: [] };
        try { info.exists = fs.lstatSync(root.path).isDirectory(); } catch (e) { info.exists = false; }
        if (info.exists) {
            const store = _storeFor(root.path);
            const buckets = CATEGORIES.map((cat) => ({ cat, dir: cat, rel: cat }));
            for (const ver of _legacyVersions(root.path)) {
                info.legacyVersions.push(ver);
                for (const cat of CATEGORIES) {
                    buckets.push({ cat, dir: path.join(ver, cat), rel: path.posix.join(ver, cat) });
                }
            }
            for (const bucket of buckets) {
                const catPath = path.join(root.path, bucket.dir);
                let st = null;
                try { st = fs.lstatSync(catPath); } catch (e) { continue; }
                if (!st.isDirectory() || st.isSymbolicLink()) continue;   // never follow a link out
                info.categories.push(bucket.dir);
                categoryDirs++;
                let names = [];
                try { names = fs.readdirSync(catPath); } catch (e) { continue; }
                for (const name of names) {
                    const filePath = path.join(catPath, name);
                    let fst = null;
                    try { fst = fs.lstatSync(filePath); } catch (e) { continue; }
                    if (!fst.isFile() || fst.isSymbolicLink()) continue;   // files only, never links
                    const rel = path.posix.join(bucket.rel, name);
                    let content = null;
                    try { content = store.read(rel); } catch (e) { content = null; }
                    files.push({
                        id: root.active ? rel : root.id + '/' + rel,
                        rel,
                        filePath,
                        rootPath: root.path,
                        cat: bucket.cat,
                        age: getAgeDays(filePath),
                        content,
                    });
                }
            }
        }
        walked.push(info);
    }
    return { roots: walked, skipped, files, categoryDirs, staleDays, removeFluff };
}

/** Why a run found nothing - the answer the old "clean" hid. */
function _whyNothing(scan) {
    const parts = [];
    parts.push('walked ' + scan.roots.length + ' brain root(s): ' + scan.roots.map((r) => r.id + ' (' + r.path + ')').join(', '));
    const missing = scan.roots.filter((r) => !r.exists);
    if (missing.length) parts.push(missing.length + ' did not exist (' + missing.map((r) => r.id).join(', ') + ')');
    if (scan.categoryDirs === 0) {
        parts.push('found 0 of the prune category dirs (' + CATEGORIES.join('/') + ') at a brain root or under a legacy v<ver>/ subdir - a multi-brain brain keeps its markdown at the root, and prune never deletes brain markdown');
    } else {
        parts.push('found ' + scan.categoryDirs + ' category dir(s) but no candidate files in them');
    }
    if (scan.skipped.length) parts.push('other private brains left out of scope (pass allBrains): ' + scan.skipped.join(', '));
    parts.push('models/public is never in scope (the shipped OS template)');
    return parts.join('; ');
}

/** Deletion safety: only a file one level inside a category dir of a walked
 *  root, still resolving there. A brain dir is never a candidate. */
function _assertCandidate(entry) {
    const root = path.resolve(entry.rootPath);
    const target = path.resolve(entry.filePath);
    const rel = path.relative(root, target);
    const refuse = (why) => {
        throw new errors.VantError('prune: refusing a delete target ' + why + ': ' + entry.id, { code: errors.CODES.VAF_PATH_BLOCKED });
    };
    if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) refuse('outside its brain root');
    const parts = rel.split(path.sep);
    if (parts.length < 2) refuse('not inside a prune category dir');
    if (parts.some((p) => p === '..' || p === '')) refuse('with a traversal segment');
    if (!CATEGORIES.includes(parts[parts.length - 2])) refuse('outside a prune category dir (' + parts.join('/') + ')');
}

function _deleteEntry(entry, stats) {
    _assertCandidate(entry);
    _storeFor(entry.rootPath).delete(entry.rel);
    if (Array.isArray(stats.removed)) stats.removed.push(entry.id);
}


/**
 * LTC Schema - Long Term Core format
 * {
 *   "version": "1.0",
 *   "updated": "ISO timestamp",
 *   "core": {
 *     "identity": { "key facts": [] },
 *     "learnings": [ { "topic": "...", "summary": "...", "date": "..." } ],
 *     "decisions": [ { "summary": "...", "outcome": "...", "date": "..." } ],
 *     "preferences": { ... }
 *   },
 *   "stats": { "pruned": 0, "kept": 0, "ltc_size": 0 }
 * }
 */

/**
 * Get entry age in days
 * @param {string} filePath - File to check
 * @returns {number} Age in days
 */
function getAgeDays(filePath) {
    try {
        const stats = fs.statSync(filePath);
        const age = Date.now() - stats.mtimeMs;
        return Math.floor(age / (1000 * 60 * 60 * 24));
    } catch (e) {
        return 0;
    }
}

/**
 * Check if content is "fluff"
 * @param {string} content - Content to check
 * @returns {boolean}
 */
function isFluff(content) {
    if (!content || content.length < DEFAULT_MIN_LENGTH) {
        return true;
    }

    const words = content.split(/\s+/);
    if (words.length < 10) {
        return true;
    }

    // Check for repetition (same word > 30% = repetitive)
    const wordCounts = {};
    words.forEach(w => {
        const cleaned = w.toLowerCase().replace(/[^a-z]/g, '');
        if (cleaned.length > 3) {
            wordCounts[cleaned] = (wordCounts[cleaned] || 0) + 1;
        }
    });

    const total = words.length;
    const repetitive = Object.values(wordCounts).some(count => count / total > 0.3);
    if (repetitive) {
        return true;
    }

    // (round-13) This block used to read
    //   `if (content.includes('test') && content.includes('test')) return true;`
    // — a tautology equal to `includes('test')`. `isFluff` is what prune's
    // DEFAULT `removeFluff` deletes on, so any note that merely mentioned a
    // test suite (or "latest", "greatest") was destroyed by
    // `vant prune --force`, the prune daemon and `vant clean`. A repetition
    // check above already catches actual test-echo spam; nothing legitimate
    // fires on the word itself, so the block is gone.

    return false;
}

/**
 * Check if content has actionable decisions
 * @param {string} content - Content to check
 * @returns {boolean}
 */
function hasDecisions(content) {
    const indicators = [
        'decided to',
        'will do',
        'action:',
        'todo:',
        'task:',
        'implement',
        'fix:',
        'change:'
    ];

    const lower = content.toLowerCase();
    return indicators.some(ind => lower.includes(ind));
}

/**
 * Extract key facts from content
 * @param {string} content - Content to analyze
 * @param {string} category - Category name
 * @returns {object} Extracted facts
 */
function extractFacts(content, category) {
    if (!content) return null;

    const facts = {
        category,
        summary: content.slice(0, 200), // First 200 chars as summary
        length: content.length,
        date: new Date().toISOString()
    };

    // Try to extract key points
    if (content.includes('===')) {
        const sections = content.split('===');
        facts.sections = sections.length - 1;
    }

    // Extract bullet points
    const bullets = content.match(/^[-*]\s+.+$/gm);
    if (bullets) {
        facts.bullets = bullets.length;
    }

    return facts;
}

/**
 * Prune brain files
 * @param {object} options - { dryRun, staleDays, removeFluff }
 * @returns {object} Prune statistics
 */
async function prune(options = {}) {
    // Auto-chain through sandbox (capability + RLS)
    if (!options.userCtx) {
        throw new errors.VantError('EINVAL: userCtx required for prune', { code: errors.CODES.VAF_REQUIRED_FIELD });
    }
    _checkWrite(options.userCtx, '_prune:run');
    _checkRead();
    const dryRun = options.dryRun !== false;
    const staleDays = _numOr(options.staleDays, _getDefaultStaleDays());
    const removeFluff = options.removeFluff !== false;

    const scan = _scan({ staleDays, removeFluff, allBrains: options.allBrains === true });

    audit.info(`[Prune] Brain: ${_activeBrainName()}`);
    audit.info(`[Prune] Brains scanned: ${scan.roots.map((r) => r.id).join(', ') || '(none)'}`);
    audit.info(`[Prune] Dry run: ${dryRun}`);
    audit.info(`[Prune] Stale days: ${staleDays}`);
    audit.info(`[Prune] Remove fluff: ${removeFluff}`);

    const stats = {
        filesScanned: 0,
        staleRemoved: 0,
        fluffRemoved: 0,
        kept: 0,
        ltcEntries: 0,
        errors: [],
        // (this round) the honesty fields: what was walked, what was left out
        // on purpose, and the ids ACTUALLY deleted - the kernel retire door
        // reads `removed` and used to fall back to the census receipt, which
        // claimed deaths it had never seen.
        brain: _activeBrainName(),
        brainsScanned: scan.roots.map((r) => r.id),
        brainsSkipped: scan.skipped,
        rootsWalked: scan.roots.map((r) => r.path),
        categoryDirs: scan.categoryDirs,
        removed: [],
        // (round-20) A PREVIEW has to name what it would delete. Round 13
        // made a dry run count into `wouldRemove` instead of `*Removed` -
        // correct, "removed" means bytes gone - but the field was never
        // initialized here, so `wouldRemove++` was NaN and every dry run
        // serialized it as null: the preview's one honest field was
        // unreadable. Count AND name, so a caller never has to guess.
        wouldRemove: 0,
        wouldRemoveIds: [],
        note: null,
    };
    if (scan.files.length === 0) stats.note = _whyNothing(scan);

    const ltcEntries = {
        identity: [],
        learnings: [],
        decisions: [],
        preferences: []
    };

    for (const entry of scan.files) {
        const cat = entry.cat;
        const content = entry.content;
        const age = entry.age;
        stats.filesScanned++;

        // An unreadable file is UNKNOWN, not fluff: isFluff(null) answers true,
        // so the old shape would have deleted a file it could not read.
        if (content === null) {
            stats.errors.push(`unreadable: ${entry.id}`);
            continue;
        }

        // Check staleness. (round-13) A dry run reported the same counters as
        // a real delete ("Stale removed: 1" with nothing removed); previews
        // count into wouldRemove, and `*Removed` means bytes actually gone.
        if (age > staleDays) {
            if (dryRun) {
                stats.wouldRemove++;
                stats.wouldRemoveIds.push(entry.id);
                audit.info(`[Prune] Would remove stale: ${entry.id} (${age} days)`);
            } else {
                _deleteEntry(entry, stats);
                stats.staleRemoved++;
                audit.info(`[Prune] Removed stale: ${entry.id}`);
            }
            continue;
        }

        // Check fluff
        if (removeFluff && isFluff(content)) {
            if (dryRun) {
                stats.wouldRemove++;
                stats.wouldRemoveIds.push(entry.id);
                audit.info(`[Prune] Would remove fluff: ${entry.id}`);
            } else {
                _deleteEntry(entry, stats);
                stats.fluffRemoved++;
                audit.info(`[Prune] Removed fluff: ${entry.id}`);
            }
            continue;
        }

        // Keep - extract facts for LTC
        const facts = extractFacts(content, cat);
        if (facts) {
            if (cat === 'learnings') {
                ltcEntries.learnings.push(facts);
            } else if (cat === 'decisions') {
                ltcEntries.decisions.push(facts);
            }
            stats.kept++;
        }
    }

    stats.ltcEntries = ltcEntries.learnings.length + ltcEntries.decisions.length;

    // Save LTC - only for a scan that actually read something (the round-11
    // lesson), and only into the ACTIVE brain's root, where lib/schema's
    // LTC_FILE lives. The legacy walk minted `<brain>/v0.5.0/_core.json`.
    const ltcGenerated = !dryRun && stats.filesScanned > 0;
    if (ltcGenerated) {
        const ltc = {
            version: '1.0',
            updated: new Date().toISOString(),
            core: ltcEntries,
            stats: stats
        };
        _storeFor(_activeBrainPath()).write('_core.json', JSON.stringify(ltc, null, 2));
        audit.info(`[Prune] Saved LTC to: ${path.join(_activeBrainPath(), '_core.json')}`);
    }

    // Record in ledger - but only a run that SAW something. A zero-file scan
    // used to write a ledger row ("a prune happened") into a brain it never
    // read, which is the same fabricated receipt as the invented `_core.json`
    // the round-11 guard closed. A no-op is not an operation.
    if (stats.filesScanned > 0 || stats.removed.length > 0) {
        recordPrune(stats, dryRun);
    }

    // EVENT: brain pruned (critical cleanup audit)
    _emit('prune:completed', {
        removed: stats.staleRemoved + stats.fluffRemoved,
        retained: stats.kept,
        ltcGenerated,
        timestamp: Date.now()
    });

    return stats;
}

/**
 * Record prune operation in ledger
 */
function recordPrune(stats, dryRun) {
    let ledger = { operations: [] };

    const existing = _fileStore().read(LEDGER_FILE);
    if (existing !== null) {
        try {
            ledger = JSON.parse(existing);
        } catch (e) {
            // ignore
        }
    }

    ledger.operations.push({
        date: new Date().toISOString(),
        dryRun,
        stats
    });

    // Keep last 100 operations
    if (ledger.operations.length > 100) {
        ledger.operations = ledger.operations.slice(-100);
    }

    _fileStore().write(LEDGER_FILE, JSON.stringify(ledger, null, 2));
}

/**
 * Get Long Term Core
 * @returns {object} LTC data
 */
function getCore(version = 'latest') {
    _checkRead();
    // storage.read blocks traversal, so an unvalidated `version` can no longer
    // escape MODELS_PATH via this entry point. 'latest' is the active brain's
    // LTC at its root (where prune writes it); an explicit version still reads
    // the legacy `<version>/_core.json` a pre-multi-brain tree holds.
    const rel = (!version || version === 'latest') ? '_core.json' : path.posix.join(String(version), '_core.json');
    const raw = _fileStore().read(rel);
    return raw === null ? null : JSON.parse(raw);
}

/**
 * Get prune statistics
 * @returns {object}
 */
function getStats() {
    _checkRead();
    const raw = _fileStore().read(LEDGER_FILE);
    if (raw === null) {
        return { operations: [] };
    }

    return JSON.parse(raw);
}

/**
 * List files that would be pruned
 * @param {object} options
 * @returns {string[]} Files that would be removed
 */
// ==================== KERNEL WITNESS (K6-row: labs/prd-kernel.md §3 wiring map row 4) ====================
// 'prune' registers with census of prunable + the retire-with-ledger door
// (registration + verb wiring only — prune()'s own flow, capability gates,
// and dryRun default are untouched). Census lists the prunable surface;
// the retire door runs the kernel-gated tide with the census receipt
// attached (invariant 1 structurally). Clerk-not-judge: registry resets
// self-heal; kernel teething surfaces on stderr; the prune contract itself
// never changes. Exported doors are for pins + a future callsite.

const kernel = require('./kernel');
const PRUNE_WIRED_VERBS = ['census', 'retire'];

function _pruneRegister() {
    try {
        kernel.register({
            name: 'prune',
            scope: 'brain cleanup (labs/prd-kernel.md §3 wiring map row 4)',
            verbs: {
                census: (detail) => {
                    const ents = listPrunable({ staleDays: detail && detail.staleDays, removeFluff: detail ? detail.removeFluff : undefined });
                    const seq = kernel.time().seq;   // kernel time at the census gate
                    return ents.map((id) => ({ id, at: seq, kind: 'prunable-entry' }));
                },
                retire: (detail) => {
                    // The gate journals AFTER this chunk runs; a flow throw
                    // lands as E_CONSUMER_REFUSED — also a journaled, typed entry.
                    return prune({
                        dryRun: false,
                        userCtx: detail.userCtx,
                        staleDays: detail.staleDays,
                        removeFluff: detail.removeFluff,
                    });
                },
            },
        });
    } catch (e) {
        if (e && e.code === 'E_DUPLICATE_NAME') return;   // already on the roster
        throw e;
    }
}

/** The kernel-gated census of the prunable surface (inspectable bill). */
function kernelCensusPrunable(opts) {
    _pruneRegister();
    const out = kernel.gate('census', 'prune', { detail: { staleDays: opts && opts.staleDays, removeFluff: opts && opts.removeFluff } });
    return { ok: out.ok, entries: out.result, time: out.time };
}

/** The retire-with-ledger door: census → receipt → tide. dryRun bills;
 * an empty tide is a quiet no-op (the K4 lesson). userCtx rides detail
 * (prune()'s own capability contract is honored, never bypassed). */
function kernelWitnessRetire(opts) {
    const dryRun = (opts && opts.dryRun) !== false;
    _pruneRegister();
    const census = kernelCensusPrunable(opts);
    if (dryRun) return { ok: true, dryRun: true, wouldRetire: census.entries.map((e) => e.id), removed: [] };
    if (census.entries.length === 0) return { ok: true, removed: [], stats: null };
    const receipt = census.entries.map((e) => ({ id: e.id, at: census.time.seq, kind: 'prunable-entry' }));
    try {
        const out = kernel.gate('retire', 'prune', {
            census: receipt,
            ids: receipt.map((r) => r.id),
            reason: 'retire-with-ledger: the prunable surface named by the census (labs/prd-kernel.md §3 wiring map row 4)',
            detail: { userCtx: opts && opts.userCtx, staleDays: opts && opts.staleDays, removeFluff: opts && opts.removeFluff },
        });
        // (this sweep) the honest-death fix: report what prune ACTUALLY
        // removed (stats.removed), never the receipt list — a file that
        // changed state between census and tide is a listed id that did
        // not die, and "never claim a death that did not happen" is the
        // same law the horcrux retire door already honors.
        const settle = (stats) => {
            const actual = stats && Array.isArray(stats.removed) ? stats.removed : null;
            return { ok: true, removed: actual || receipt.map((r) => r.id), stats, journalSeq: out.time.seq };
        };
        // prune() is async: the retire verb hands back a promise. Settle it
        // here -- reporting the receipt as removed before prune ran (or after
        // it rejected, e.g. no userCtx) was a false death claim, and the
        // un-awaited rejection was an unhandled rejection.
        if (out.result && typeof out.result.then === 'function') {
            return out.result.then(settle, (e) => ({ ok: false, code: (e && e.code) || null, message: String((e && e.message) || e).slice(0, 140) }));
        }
        return settle(out.result);
    } catch (e) {
        return { ok: false, code: (e && e.code) || null, message: String((e && e.message) || e).slice(0, 140) };
    }
}

module.exports.kernelCensusPrunable = kernelCensusPrunable;
module.exports.kernelWitnessRetire = kernelWitnessRetire;
module.exports.PRUNE_WIRED_VERBS = PRUNE_WIRED_VERBS;

function listPrunable(options = {}) {
    _checkRead();
    const scan = _scan({ staleDays: options.staleDays, removeFluff: options.removeFluff, allBrains: options.allBrains === true });
    return scan.files
        .filter((entry) => entry.content !== null &&
            (entry.age > scan.staleDays || (scan.removeFluff && isFluff(entry.content))))
        .map((entry) => `${entry.id} (age: ${entry.age} days)`);
}

/** The same walk with the why-nothing evidence the CLI prints (and a pin can
 *  grade): the ids, the roots walked, the category dirs found, the brains left
 *  out of scope, and the note explaining an empty answer. */
function scanPrunable(options = {}) {
    _checkRead();
    const scan = _scan({ staleDays: options.staleDays, removeFluff: options.removeFluff, allBrains: options.allBrains === true });
    const files = scan.files
        .filter((entry) => entry.content !== null &&
            (entry.age > scan.staleDays || (scan.removeFluff && isFluff(entry.content))))
        .map((entry) => `${entry.id} (age: ${entry.age} days)`);
    return {
        files,
        brains: scan.roots.map((r) => r.id),
        rootsWalked: scan.roots.map((r) => r.path),
        categoryDirs: scan.categoryDirs,
        brainsSkipped: scan.skipped,
        note: files.length === 0 ? _whyNothing(scan) : null,
    };
}

// ==================== AGENT PRUNING ====================

/**
 * Prune stale agents
 * @param {object} options - { dryRun, maxAge }
 * @returns {object} Prune statistics
 */
async function pruneAgents(options = {}) {
    // Get config for max age
    const cfg = require('./config');
    const maxAge = options.maxAge || cfg.get('agents.maxAge', 24 * 60 * 60 * 1000);

    // Lazy-load agents
    let agents = null;
    try {
        agents = require('./agents');
    } catch (e) {
        return { error: 'Agents module not available', agentsPruned: 0 };
    }

    // Use the agents.prune function
    try {
        const result = await agents.prune({ maxAge, dryRun: options.dryRun });
        _emit('prune:agents', { pruned: result.pruned, timestamp: Date.now() });
        return { agentsPruned: result.pruned };
    } catch (e) {
        return { error: e.message, agentsPruned: 0 };
    }
}

// ==================== MULTIBRAIN STACK SUPPORT ====================

/**
 * Get prune stats from all brains in the stack
 * @returns {Object} Combined stats
 */
function getStackPruneStats() {
    const brain = require('./brain');
    const stack = brain.getStack();
    const results = {
        source: 'stack',
        brains: stack,
        byBrain: {}
    };

    for (const brainName of stack) {
        try {
            const stats = typeof brain.withActiveBrain === 'function'
                ? brain.withActiveBrain(brainName, () => getStats())
                : getStats();
            results.byBrain[brainName] = stats;
        } catch (e) {
            results.byBrain[brainName] = { error: e.message };
        }
    }

    return results;
}

/**
 * List prunable files across all brains in the stack
 * @returns {Array} Combined prunable files
 */
function listStackPrunable() {
    const brain = require('./brain');
    const stack = brain.getStack();
    const results = [];

    for (const brainName of stack) {
        try {
            const files = typeof brain.withActiveBrain === 'function'
                ? brain.withActiveBrain(brainName, () => listPrunable())
                : listPrunable();
            if (Array.isArray(files)) {
                files.forEach(f => results.push({ ...f, brain: brainName }));
            }
        } catch (e) {
            // Skip brains that fail
        }
    }

    return results;
}

module.exports = {
    prune,
    pruneAgents,
    getCore,
    getStats,
    listPrunable,
    scanPrunable,
    isFluff,
    hasDecisions,
    extractFacts,
    getAgeDays,
    get DEFAULT_STALE_DAYS() { return _getDefaultStaleDays(); },
    CATEGORIES,

    // Multibrain Stack
    getStackPruneStats,
    listStackPrunable,

    // Kernel witness (K6 row: labs/prd-kernel.md §3 wiring map row 4)
    kernelCensusPrunable,
    kernelWitnessRetire,
    PRUNE_WIRED_VERBS,
};
