'use strict';

/**
 * The CLI's brain-path resolver (issue #451 shape, finished for the horcrux
 * surface).
 *
 * The LIBRARIES resolve the active brain through `brain.getBrainPath()` /
 * `state-store.currentBrain()`: `VANT_BRAIN` > `models/state.json` >
 * default, resolved per call. Three LEGACY path escapes (`MODEL_PATH`,
 * `VANT_BRAIN_PATH`, `VANT_STORAGE_PATH`) are still read by a handful of old
 * bins; the libraries ignore them. A bin that prefers a legacy escape over
 * the resolver therefore reports/measures one brain while every read looks at
 * another — the split-brain class. `vant horcrux anchor` was exactly that: it
 * anchored `MODEL_PATH`'s tree under an ambient `VANT_BRAIN` pin, so the
 * ledger it wrote was one no read would ever consult.
 *
 * The rule (unchanged from `bin/health.js`, which keeps its own copy of this
 * logic until the two can be merged):
 *
 *   - the resolver decides by default;
 *   - a legacy escape is obeyed ONLY when no ambient `VANT_BRAIN` contradicts
 *     it, so old scripts keep working on an unpinned tree;
 *   - a legacy value that disagrees with the resolved brain is REPORTED as a
 *     conflict, never obeyed silently;
 *   - an invalid `VANT_BRAIN` segment is ignored by the resolver itself.
 *
 * @returns {{path: string, source: string, detail: string|null,
 *            conflicts: Array<{key: string, value: string}>, pinned: boolean}}
 *   `source` names WHY the path won: `VANT_BRAIN` / `--brain` /
 *   `models/state.json` / `default`, or the legacy key that pinned it.
 */

const path = require('path');

// (round 14) Canon: lib/brain.js isValidBrainName — including the 64-char
// bound. Unbounded here, a 65-char VANT_BRAIN still resolved a path while
// state-store.currentBrain() fell back to 'vant': two answers to one name.
const BRAIN_SEGMENT_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;
const LEGACY_PATH_ENVS = ['MODEL_PATH', 'VANT_BRAIN_PATH', 'VANT_STORAGE_PATH'];

function _validSegment(name) {
    return typeof name === 'string' && BRAIN_SEGMENT_RE.test(name) && !name.includes('..');
}

function resolveBrainPath() {
    let resolvedPath = null;
    let source = 'default';
    let detail = null;
    try {
        const brain = require('./brain');
        const resolved = typeof brain.getBrainPathSource === 'function'
            ? brain.getBrainPathSource()
            : { path: brain.getBrainPath(), source: 'default', detail: null };
        resolvedPath = resolved.path;
        source = resolved.source || 'default';
        detail = resolved.detail || null;
    } catch (e) {
        resolvedPath = 'models/private';
        source = 'fallback';
        detail = e.message;
    }

    let pinned = false;
    if (!process.env.VANT_BRAIN) {
        for (const key of LEGACY_PATH_ENVS) {
            if (process.env[key]) {
                resolvedPath = process.env[key];
                source = key;
                detail = key + '=' + process.env[key];
                pinned = true;
                break;
            }
        }
    }

    const conflicts = [];
    for (const key of LEGACY_PATH_ENVS) {
        const v = process.env[key];
        if (v && path.resolve(v) !== path.resolve(resolvedPath)) conflicts.push({ key, value: v });
    }

    return { path: resolvedPath, source, detail, conflicts, pinned };
}

/**
 * The active brain's NAME, for the surfaces that derive a path from it (e.g.
 * `vant horcrux create`'s default stone under `models/public/<brain>/boot/`).
 *
 * Read from the RESOLVER's answer, never `brain.getCurrentBrain()`: that
 * pointer freezes when brain.js loads, so a process pinned with
 * `VANT_BRAIN=<brain>` still answered the operator's default and minted the
 * stone in the wrong brain's boot dir.
 *
 * @returns {string} a valid brain segment; 'vant' only as a last resort
 */
function resolveBrainName() {
    const resolved = resolveBrainPath();
    const name = path.basename(path.resolve(resolved.path));
    if (_validSegment(name)) return name;
    try {
        const current = require('./state-store').currentBrain();
        if (_validSegment(current)) return current;
    } catch (e) { /* fall through */ }
    return 'vant';
}

module.exports = { resolveBrainPath, resolveBrainName, LEGACY_PATH_ENVS, BRAIN_SEGMENT_RE };
