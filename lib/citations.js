/**
 * Vant Citations - Git-Backed Grounding (v0.8.6)
 *
 * Force agent to cite sources.
 * Append [Source: commit_hash] to answers.
 *
 * Usage:
 *   const citations = require('./lib/citations');
 *   citations.addSource(commitHash, context);
 *   const receipt = citations.formatCitation(source);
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

const _path = require('path');
const errors = require('./error');
const gate = require('./gate');
const Storage = require('./storage');
const brain = require('./brain');

// Shared safe-by-default capability gate (lib/gate.js)
function _checkRead() {
    gate.requireCapability('canRead', { scope: 'citations', operation: 'read' });
}

function _checkWrite() {
    gate.requireCapability('canWrite', { scope: 'citations', operation: 'write' });
}

// All file I/O goes through the storage layer (containment + symlink + VAF
// checks) instead of raw fs. Resolve the store per call: a store pinned at
// module load keeps reading and writing the brain that was active then, even
// after switchBrain() or inside withActiveBrain().
const CITATIONS_FILE = '.citations.json';
function _store() {
    return new Storage.FileStorage({ basePath: brain.getBrainPath() });
}

/**
 * A citation store on disk is not always the store this module wrote: an
 * older schema, a hand edit, or a half-finished export can leave valid JSON
 * of another shape. Every reader below treats that shape as untrusted, so one
 * foreign file cannot turn `vant citations list` (or the MCP reads) into a
 * TypeError out of `.length` / `.filter` on undefined. Rows that are not
 * objects are dropped (a scalar is not a source); the rest are kept as-is.
 */
function _normalizeStore(parsed) {
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        return { version: '1.0', sources: [] };
    }
    const sources = Array.isArray(parsed.sources)
        ? parsed.sources.filter(s => s && typeof s === 'object' && !Array.isArray(s))
        : [];
    return { version: typeof parsed.version === 'string' ? parsed.version : '1.0', sources };
}

/**
 * Load citations
 */
function getCitations() {
    _checkRead();

    const raw = _store().read(CITATIONS_FILE);
    if (raw !== null) {
        try {
            return _normalizeStore(JSON.parse(raw));
        } catch (e) {
            return { version: '1.0', sources: [] };
        }
    }
    return { version: '1.0', sources: [] };
}

/**
 * Save citations
 */
function saveCitations(data) {
    _checkWrite();

    _store().write(CITATIONS_FILE, JSON.stringify(data, null, 2));
}

/**
 * Add a source
 * @param {string} commit - Git commit hash
 * @param {string} context - Context/note
 * @returns {object} Source
 */
function addSource(commit, context = '') {
    // Refuse BEFORE the merge-under-lock write. The old order appended the row
    // and only then called commit.substring() for the event, so a non-string
    // commit left a WRITTEN row behind a raw TypeError - and the retry
    // duplicated it. A refused call never mutates the store.
    if (typeof commit !== 'string' || commit.length === 0) {
        throw new errors.VantError('citations.addSource: commit must be a non-empty string', { code: errors.CODES.VAF_INPUT_INVALID, retryable: false });
    }
    const note = typeof context === 'string' ? context : (context == null ? '' : String(context));
    // (pass 111, S5/F12) MERGE-UNDER-LOCK: re-read under the per-brain mutex
    // and append, so two processes citing concurrently cannot drop each
    // other's source row (the old read→push→save window was unlocked).
    // Fail-closed: returns null when the lock cannot be acquired.
    const lock = require('./lock');
    let failure = null;
    let added = null;
    let sourceCount = 0;
    lock.withLock(lock.pathFor('citations'), () => {
        try {
            const data = getCitations();

            const source = {
                id: data.sources.length + 1,
                commit,
                context: note,
                timestamp: new Date().toISOString()
            };

            data.sources.push(source);
            saveCitations(data);
            added = source;
            sourceCount = data.sources.length;
        } catch (e) { failure = e; }
    }, { staleMs: 10000, waitMs: 8000 });
    if (failure) throw failure;
    if (added === null) return null; // lock unavailable — refuse, don't lose the row

    // EVENT: source cited (traceability for AI responses)
    _emit('citations:added', {
        commit: commit.substring(0, 7),
        context: note.substring(0, 100),
        sourceCount,
        timestamp: Date.now()
    });

    // Skip audit logging if module not available
    return added;
}

/**
 * Format citation for output
 *
 * A formatter is total over the row shape it prints: a row from a foreign or
 * hand-edited store (no commit, a numeric commit, no context) renders as a
 * citable line instead of crashing the CLI's list/export loop.
 *
 * @param {object} source - Source object
 * @returns {string} Formatted
 */
function formatCitation(source) {
    const row = source && typeof source === 'object' ? source : {};
    const commit = typeof row.commit === 'string' ? row.commit : (row.commit == null ? '' : String(row.commit));
    const context = typeof row.context === 'string' ? row.context : (row.context == null ? '' : String(row.context));
    return `[Source: ${commit ? commit.substring(0, 7) : 'unknown'}]` +
        (context ? ` (${context})` : '');
}

/**
 * Format multiple sources
 * @param {object[]} sources
 * @returns {string}
 */
function formatCitations(sources) {
    if (!Array.isArray(sources)) return '';
    return sources.map(s => formatCitation(s)).join(' ');
}

/**
 * Get all citations
 * @returns {object[]}
 */
function getAll() {
    return getCitations().sources;
}

/**
 * Format for commit message
 * @returns {string}
 */
function getCommitFooter() {
    const sources = getAll().slice(-3); // Last 3
    if (sources.length === 0) return '';

    const lines = ['\n\nSources:'];
    for (const s of sources) {
        lines.push(formatCitation(s));
    }
    return lines.join('\n');
}

/**
 * Clear citations
 */
function clear() {
    saveCitations({ version: '1.0', sources: [] });
}

/**
 * Generate receipts for an answer
 * @param {object[]} results - Search results
 * @returns {string} Receipt text
 */
function generateReceipts(results) {
    if (!Array.isArray(results) || results.length === 0) {
        return '\n\n_No sources_';
    }

    const lines = ['\n\n📋 Citations:'];
    for (const r of results) {
        const row = r && typeof r === 'object' ? r : {};
        const commit = row.commit == null ? '' : String(row.commit);
        const path = row.path == null ? '' : String(row.path);
        lines.push(`- ${commit ? commit.substring(0, 7) : 'unknown'}: ${path}`);
    }

    return lines.join('\n');
}

/**
 * Verify citation exists
 *
 * A verifier answers a boolean, never throws: a non-string ref (the MCP
 * `vant_citations_format` tool takes JSON, so `{"commit": 123}` arrives as a
 * number) is simply not cited.
 *
 * @param {string} commit - Commit hash
 * @returns {boolean}
 */
function verify(commit) {
    if (typeof commit !== 'string' || commit.length === 0) return false;
    const sources = getAll();
    const ref = commit.substring(0, 7);
    return sources.some(s => typeof s.commit === 'string' && s.commit.startsWith(ref));
}

// ==================== MULTIBRAIN STACK SUPPORT ====================

/**
 * Get citations from all brains in the stack
 * @returns {Object} Combined citations
 */
function getStackCitations() {
    const stack = brain.getStack();
    const results = {
        source: 'stack',
        brains: stack,
        byBrain: {}
    };

    for (const brainName of stack) {
        try {
            // Each brain is read under its own in-process context. pushBrain()
            // is a no-op for a name already on the stack, so the old loop read
            // the current brain's store for every row.
            results.byBrain[brainName] = brain.withActiveBrain(brainName, () => getAll());
        } catch (e) {
            results.byBrain[brainName] = { error: e.message };
        }
    }

    return results;
}

module.exports = {
    addSource,
    formatCitation,
    formatCitations,
    getAll,
    getCommitFooter,
    clear,
    generateReceipts,
    verify,

    // Multibrain Stack
    getStackCitations
};
