const errors = require('./error');
/**
 * Lineage (v0.8.6)
 * WITH EVENT EMISSIONS - lineage recording emits globally
 * Track object origins + relationships
 *
 * Usage:
 *   const lineage = require('./lineage');
 *   lineage.record('doc_123', { source: 'brain', type: 'note' });
 *   const trace = lineage.trace('doc_123');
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

const _lineage = new Map();

function _checkWrite(userCtx, resource) {
    // (round 27) The static `sandbox.can()` verdict is DENY-BY-DEFAULT until
    // the sandbox is explicitly configured, so a stock install refused every
    // lineage write — and neither helper was ever CALLED, so the gate was
    // dead code while the refusal it would have produced stayed latent.
    // Route through the shared gate (untouched stub allows with one advisory,
    // explicit deny still refuses) and wire record()/trace() to it below.
    const gate = require('./gate');
    if (!gate.checkCapability('canWrite', { scope: 'lineage' }).allowed) {
        throw new errors.VantError('ECAP: write not allowed', { code: errors.CODES.CAPABILITY_NOT_ALLOWED });
    }
    _assertRls(userCtx, resource, 'write');
}

/**
 * (round 61) The per-record half of the chain, in ONE place for both
 * directions. It used to be an inline `if (userCtx && sandbox && sandbox.rls)`
 * whose fallback fired the ASYNC check and swallowed it
 * (`.catch(() => {})`) - a denial arrived as an orphaned rejection after the
 * operation had already run, so the policy read as "nothing to check". The
 * async-only case now REFUSES typed: a checker that cannot be enforced
 * synchronously must not let the protected operation through.
 *
 * `!userCtx` is the documented internal-actuator convention (lib/rls.js
 * assertSync: "no userCtx, no RLS gate") and stays a pass-through. A sandbox
 * that is present but unusable never reaches here as a silent pass: the
 * capability check above names it (round 60's refusing stand-in denies every
 * can*()).
 */
function _assertRls(userCtx, resource, operation) {
    if (!userCtx) return true;
    const rls = (require('./gate').getSandbox() || {}).rls;
    if (!rls) return true;
    if (typeof rls.assertSync !== 'function') {
        throw new errors.VantError(
            'ECAP: ' + operation + ' not allowed - RLS could not be enforced synchronously for ' + resource
            + ' (the attached rls exposes no assertSync); refusing instead of continuing past the policy',
            { code: errors.CODES.RLS_DENIED, retryable: false }
        );
    }
    rls.assertSync(userCtx, resource, operation);
    return true;
}

function _checkRead(userCtx, resource) {
    const gate = require('./gate');
    if (!gate.checkCapability('canRead', { scope: 'lineage' }).allowed) {
        throw new errors.VantError('ECAP: read not allowed', { code: errors.CODES.CAPABILITY_NOT_ALLOWED });
    }
    _assertRls(userCtx, resource, 'read');
}

const _traces = new Map();
let _idCounter = 0;

/**
 * Record lineage for an object
 * @param {string} id - Object ID
 * @param {Object} options - { source, type, parent, metadata, workspace }
 */
function record(id, { source, type, parent, metadata = {}, workspace = null, userCtx = null }) {
    // (round 27) The capability helpers existed but nothing called them, so an
    // explicitly configured deny never applied. (round 61) The ctx was ALSO
    // never part of this signature, so the per-record half of the chain could
    // not run even for a caller that held one: an optional `userCtx` now
    // reaches _checkWrite, and the no-ctx call stays the documented
    // internal-actuator pass-through.
    _checkWrite(userCtx, 'lineage:' + id);

    // Get workspace from habitat if not provided
    if (!workspace) {
        try {
            const habitat = require('./habitat');
            if (habitat?.getCurrentWorkspace) {
                workspace = habitat.getCurrentWorkspace();
            }
        } catch (e) {
            // Habitat not available
        }
    }

    const entry = {
        id,
        source,
        type,
        parent: parent || null,
        metadata,
        workspace,  // Workspace context for multi-tenant isolation
        created: Date.now(),
        lineageId: ++_idCounter
    };
    _lineage.set(id, entry);

    // EVENT: lineage recorded
    _emit('lineage:recorded', { id, source, type, workspace, timestamp: Date.now() });

    // Build trace tree
    if (parent) {
        const parentEntry = _lineage.get(parent);
        if (parentEntry) {
            const trace = _traces.get(id) || [];
            trace.push(parentEntry);
            _traces.set(id, trace);
        }
    }

    return entry;
}

/**
 * Trace ancestry of an object
 */
function trace(id, options = {}) {
    _checkRead(options.userCtx || null, 'lineage:' + id);

    const entry = _lineage.get(id);
    if (!entry) return null;

    const ancestors = [];
    let current = entry;
    // Parents are caller-supplied ids: a self-parent or an a<->b cycle used
    // to spin this walk forever (heap exhaustion). Each node is visited once.
    const visited = new Set([id]);
    while (current && current.parent) {
        if (visited.has(current.parent)) break;
        visited.add(current.parent);
        const parentEntry = _lineage.get(current.parent);
        if (parentEntry) {
            ancestors.push(parentEntry);
            current = parentEntry;
        } else {
            break;
        }
    }

    return { entry, ancestors };
}

/**
 * Get all children of an object
 */
function children(id) {
    const kids = [];
    for (const [_key, entry] of _lineage) {
        if (entry.parent === id) {
            kids.push(entry);
        }
    }
    return kids;
}

/**
 * Get lineage stats
 */
function getStats() {
    // Count by type and source
    const types = {};
    const sources = {};
    const workspaces = {};

    for (const entry of _lineage.values()) {
        types[entry.type] = (types[entry.type] || 0) + 1;
        sources[entry.source] = (sources[entry.source] || 0) + 1;
        if (entry.workspace) {
            workspaces[entry.workspace] = (workspaces[entry.workspace] || 0) + 1;
        }
    }

    return {
        total: _lineage.size,
        traces: _traces.size,
        types,
        sources,
        workspaces
    };
}

/**
 * Trace lineage for objects in a specific workspace
 * Filters lineage by workspace for multi-tenant isolation
 */
function traceForWorkspace(workspaceId) {
    const results = [];

    for (const entry of _lineage.values()) {
        if (entry.workspace === workspaceId) {
            results.push(entry);
        }
    }

    return results;
}

// ==================== MULTIBRAIN STACK SUPPORT ====================

/**
 * Get lineage stats from all brains in the stack
 * @returns {Object} Combined stats
 */
function getStackLineageStats() {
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
 * Trace lineage across all brains in the stack
 * @param {string} id - Lineage ID
 * @returns {Array} Combined traces
 */
function stackTrace(id) {
    const brain = require('./brain');
    const stack = brain.getStack();
    const results = [];

    for (const brainName of stack) {
        try {
            const entries = typeof brain.withActiveBrain === 'function'
                ? brain.withActiveBrain(brainName, () => trace(id))
                : trace(id);
            if (Array.isArray(entries)) {
                entries.forEach(e => results.push({ ...e, brain: brainName }));
            }
        } catch (e) {
            // Skip brains that fail
        }
    }

    return results;
}

module.exports = {
    record,
    trace,
    children,
    getStats,
    traceForWorkspace,
    getLayerStatus: () => ({ name: 'Lineage', type: 'tracking', version: require('./version'), enabled: true }),
    isOperationAllowed: () => ({ allowed: true }),
    getStatus: () => ({ enabled: true, total: _lineage.size }),

    // Multibrain Stack
    getStackLineageStats,
    stackTrace,

    // Horcrux state
    gatherState,
    restoreState
};

// ==================== HORCRUX GATHER/RESTORE ====================
function gatherState() {
    return {
        lineage: Array.from(_lineage.entries()),
        traces: Array.from(_traces.entries()),
        count: _lineage.size,
        gatheredAt: Date.now()
    };
}
function restoreState(data) {
    // (round 51) An absent or unusable payload used to clear both maps and
    // answer `restored:true`, so a restore that installed nothing destroyed the
    // live lineage and reported success. Validate first, then clear.
    if (!data || typeof data !== 'object') {
        return { restored: false, installed: 0, reason: 'no_data', invalid: false };
    }
    if (!Array.isArray(data.lineage) && !Array.isArray(data.traces)) {
        return { restored: false, installed: 0, reason: 'invalid_payload', invalid: true };
    }
    _lineage.clear();
    _traces.clear();
    let installed = 0;
    const refused = [];
    const load = (rows, target, label) => {
        if (!Array.isArray(rows)) return;
        for (const entry of rows) {
            if (!Array.isArray(entry) || entry.length !== 2) {
                refused.push(label);
                continue;
            }
            target.set(entry[0], entry[1]);
            installed++;
        }
    };
    load(data.lineage, _lineage, 'lineage');
    load(data.traces, _traces, 'traces');
    return {
        restored: installed > 0,
        installed,
        lineage: _lineage.size,
        traces: _traces.size,
        cleared: true,
        reason: installed > 0 ? undefined : 'empty_snapshot',
        refused: refused.length ? refused : undefined
    };
}
