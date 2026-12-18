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


/**
 * (vant#765) WHICH BRAIN DID THIS ARTIFACT CAPTURE?
 *
 * An artifact minted "for the active brain" derives its target from a
 * resolution that still answers a NAME when `models/state.json` is absent:
 * the default brain. In a tree that holds several brains that answer is a
 * guess, and a guess is silently wrong - the artifact verifies (the bytes are
 * real) and describes a brain the caller never named. Nothing errors, which is
 * the worst failure shape for a backup.
 *
 * So a guessed brain is allowed only when the guess cannot be wrong: no brain
 * directory yet (a genuinely fresh install, the documented first mint), or
 * exactly one (nothing to confuse). More than one, and the caller must say
 * which (`--brain=<name>`, or an env pin) or accept the default on purpose
 * (`--force`).
 *
 * `vant horcrux create` grew this policy first (vant#776); `vant snapshot`
 * named the same guess in its default sink (vant#765 round 195). It lives HERE
 * so every artifact surface shares one decision table AND one resolver: the
 * bug the second surface shipped was a sink that asked `getCurrentBrain()`
 * while its guard asked the resolver.
 *
 * @param {{brainFlag?:string|null, force?:boolean, stackPresent?:boolean,
 *          pinned?:boolean, candidates?:string[], op?:string}} opts
 * @returns {{allowed:boolean, code:(string|null), brain:(string|null),
 *            candidates:string[], message:string}}
 */
function brainAmbiguityVerdict(opts = {}) {
    const brainFlag = typeof opts.brainFlag === 'string' && opts.brainFlag ? opts.brainFlag : null;
    const force = opts.force === true;
    const stackPresent = opts.stackPresent === true;
    const pinned = opts.pinned === true;
    const candidates = Array.isArray(opts.candidates) ? opts.candidates.filter((c) => typeof c === 'string' && c) : [];
    const op = typeof opts.op === 'string' && opts.op ? opts.op : 'this artifact';
    const base = { brain: brainFlag, candidates: candidates.slice(), force, stackPresent, pinned };

    if (brainFlag) {
        return Object.assign(base, { allowed: true, code: null, message: 'named: the operator chose the brain with --brain' });
    }
    if (pinned) {
        return Object.assign(base, { allowed: true, code: null, message: 'named: an environment pin chose the brain' });
    }
    if (force) {
        return Object.assign(base, { allowed: true, code: null, message: 'forced: the operator accepted the default brain' });
    }
    if (stackPresent) {
        return Object.assign(base, { allowed: true, code: null, message: 'resolved: models/state.json named the brain' });
    }
    if (candidates.length <= 1) {
        return Object.assign(base, {
            allowed: true,
            code: null,
            message: candidates.length === 0
                ? 'fresh install: no brain exists yet, so the default is the only answer'
                : 'only one brain exists, so the default cannot be wrong'
        });
    }
    return Object.assign(base, {
        allowed: false,
        code: 'HORCRUX_BRAIN_AMBIGUOUS',
        message: 'refused: ' + op + ' would target a GUESSED brain - models/state.json is absent and '
            + candidates.length + ' brain(s) exist (' + candidates.slice(0, 6).join(', ') + '). '
            + 'The artifact would verify but describe a brain you never named. '
            + 'Name it with --brain=<name>, or accept the default on purpose with --force.'
    });
}

/**
 * What the RUNTIME says about the active brain. Every input comes from the
 * resolver or the loader's own probes - never a second filesystem read, so the
 * guard and the value it guards cannot disagree.
 */
function activeBrainContext() {
    let candidates = [];
    let stackPresent = false;
    let brain = 'vant';
    try {
        const brainMod = require('./brain');
        if (typeof brainMod.hasStackFile === 'function') stackPresent = brainMod.hasStackFile() === true;
        if (typeof brainMod.brainDirs === 'function') {
            const dirs = brainMod.brainDirs('private');
            // brainDirs('private') answers an ARRAY of names; the no-arg form
            // answers {public, private}. Accept either shape.
            const list = Array.isArray(dirs) ? dirs : (dirs && Array.isArray(dirs.private) ? dirs.private : []);
            candidates = list.slice().sort();
        }
    } catch (e) { /* conservative defaults: a guess among no candidates is allowed */ }
    try { brain = resolveBrainName(); } catch (e) { /* keep 'vant' */ }
    const pinned = !!(process.env.VANT_BRAIN || LEGACY_PATH_ENVS.some((k) => process.env[k]));
    return { brain, stackPresent, pinned, candidates, guessed: !stackPresent && !pinned };
}

/**
 * `brainAmbiguityVerdict` with the inputs read from the runtime.
 * @param {{brainFlag?:string|null, force?:boolean, op?:string}} [opts]
 */
function activeBrainVerdict(opts = {}) {
    const ctx = activeBrainContext();
    const verdict = brainAmbiguityVerdict(Object.assign({}, ctx, {
        brainFlag: opts.brainFlag,
        force: opts.force === true,
        op: opts.op
    }));
    return Object.assign({}, verdict, { brain: verdict.brain || ctx.brain, context: ctx });
}

module.exports = { resolveBrainPath, resolveBrainName, brainAmbiguityVerdict, activeBrainContext, activeBrainVerdict, LEGACY_PATH_ENVS, BRAIN_SEGMENT_RE };
