'use strict';

// (T1205-VANT-Z1KKV) The gate default is now deny for untouched standalone
// library use. Suites that exercise legacy library paths opt out explicitly
// here unless they set VANT_GATE_STRICT themselves; the default-deny receipt
// tests delete/override it in fresh children.
if (process.env.VANT_GATE_STRICT === undefined) process.env.VANT_GATE_STRICT = '0';

/**
 * Per-suite scratch-brain lifecycle (pass 378).
 *
 * THE GAP: run-all's sweep-exit autoreap (tests/harness-autoreap.js, K4)
 * only reaps brains minted DURING one sweep, and only when the sweep runner
 * itself is used. A suite run directly (`node tests/x.test.js`), a suite that
 * hardcodes a fixed scratch name (qc-*, p9x-*, gstest, …), or a killed sweep
 * left its throwaway brain under models/private|public forever — the residue
 * the pass-328 heap sweep kept finding. The sweep-level janitor is the net;
 * this module is the suite's own duty: mint → point VANT_BRAIN at it →
 * remove exactly that brain on process exit.
 *
 * THE LAW:
 *   - only a name the suite DECLARES as scratch is ever deleted;
 *   - simple dir names only (`[A-Za-z0-9][A-Za-z0-9._-]{0,63}`, no
 *     separators, no dot-dirs) — hostile names are refused, never guessed;
 *   - real brains (vant, axolotl) are refused outright;
 *   - the reap is best-effort and silent: a delete that fails leaves residue
 *     the sweep's census will name next time, and must never mask the
 *     suite's own result;
 *   - both sides are swept (private first — suites may mint either).
 *
 * NOT handled here: SIGKILL/timeout deaths (no exit hook can run). That
 * residue is exactly what tests/slate.js + harness-autoreap.js sweep at the
 * next full run.
 *
 * Usage:
 *   const SCRATCH_BRAIN = require('./scratch-brain').scratchBrain(
 *       'ag-test-' + Date.now().toString(36));
 */

const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const SIDES = ['private', 'public'];
const SAFE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const REAL_BRAINS = new Set(['vant', 'axolotl']);

function _validate(name) {
    if (typeof name !== 'string' || !SAFE_NAME.test(name)) {
        throw new Error(`scratch-brain: refusing unsafe scratch name ${JSON.stringify(name)}`);
    }
    if (name === '.' || name === '..' || name.startsWith('.')) {
        throw new Error(`scratch-brain: refusing dot-dir scratch name ${JSON.stringify(name)}`);
    }
    if (REAL_BRAINS.has(name)) {
        throw new Error(`scratch-brain: refusing to treat real brain '${name}' as scratch`);
    }
    return name;
}

/**
 * (round 40) Prune the STACK entry the reaper caused.
 *
 * THE GAP this closes: reapScratchBrain removed the throwaway DIRECTORY but
 * left its name in models/state.json's stack, so every later suite inherited
 * a phantom brain — brain.getStack() answered ["memother", "r24onbm…",
 * "vant"] for two brains reaped long ago, boot.getStackBootConfigs() grew
 * {error:'Brain not found'} rows, and stack-walking suites picked the dead
 * name as the "first" brain (tests/search-answer-truth was red for exactly
 * that, and a lane had to prune the stack by hand).
 *
 * THE LAW: only a name THIS helper minted (scratchBrain) or a directory that
 * carried the .vant-scratch marker is ever removed from the stack. A brain
 * the helper never created is left alone even when its directory is reaped —
 * the persisted stack is runtime truth, and guessing at it is how a real
 * brain disappears. The mutation goes through lib/brain's own removeBrain()
 * (it persists and emits brain:popped), never a hand-edit of state.json.
 * Best effort: a failure leaves the entry, which is the pre-round-40 state,
 * never a broken one.
 */
function _persistStackSync(name) {
    // WHY A CHILD: lib/brain's removeBrain() persists through an async
    // _saveState that awaits any in-flight save first. On the exit path (where
    // most reaps run) that queued write is cut by process.exit, which is
    // exactly how this entry leaked. A one-shot child loads the disk snapshot,
    // removes the entry through the module's own API, AWAITS flushStateSave()
    // and exits — the module's lock still guards the merge, so a parent write
    // in flight cannot be clobbered.
    try {
        const script = [
            'const brain = require(' + JSON.stringify(path.join(ROOT, 'lib', 'brain')) + ');',
            'if (!brain.getStack().includes(' + JSON.stringify(name) + ')) process.exit(0);',
            'brain.removeBrain(' + JSON.stringify(name) + ');',
            'Promise.resolve(brain.flushStateSave && brain.flushStateSave())',
            '  .then(() => process.exit(0))',
            '  .catch(() => process.exit(0));'
        ].join('\n');
        const env = Object.assign({}, process.env);
        // The scratch brain is gone by now; a VANT_BRAIN pointing at it would
        // make the child's brain init resolve a missing store.
        delete env.VANT_BRAIN;
        delete env.MODEL_PATH;
        const r = require('child_process').spawnSync(process.execPath, ['-e', script], {
            cwd: ROOT, env, encoding: 'utf8', timeout: 20000, killSignal: 'SIGKILL'
        });
        return r.status === 0;
    } catch (_e) { return false; }
}

function _pruneStackEntry(name, hadMarker) {
    if (!(_minted.has(name) || hadMarker)) return false;
    try {
        const brain = require('../lib/brain');
        const had = brain.getStack().includes(name);
        if (had) brain.removeBrain(name); // in-memory + usually persists
        _persistStackSync(name);          // and guaranteed on disk, even at exit
        return had && !brain.getStack().includes(name);
    } catch (_e) { return false; }
}

/** Remove exactly `name` from models/private and models/public, and prune the
 * stack entry it left behind (minted/marked names only). Idempotent,
 * best-effort, never throws (safe on the process-exit path). Returns the
 * side-qualified ids it actually removed. */
function reapScratchBrain(name) {
    let safe;
    try { safe = _validate(name); } catch (_e) { return []; }
    const removed = [];
    let hadMarker = false;
    for (const side of SIDES) {
        const dir = path.join(ROOT, 'models', side, safe);
        try {
            if (!fs.existsSync(dir)) continue;
            // Read the marker BEFORE deleting: it is the proof that this
            // directory was a throwaway, and it gates the stack prune.
            if (!hadMarker && fs.existsSync(path.join(dir, '.vant-scratch'))) hadMarker = true;
            fs.rmSync(dir, { recursive: true, force: true });
            removed.push(`${side}/${safe}`);
        } catch (_e) { /* leave it — the sweep census will find it again */ }
    }
    _pruneStackEntry(safe, hadMarker);
    return removed;
}

const _armed = new Set();
// Names this helper minted (scratchBrain). The stack prune is gated on this
// or on an on-disk .vant-scratch marker — never on "the directory is gone".
const _minted = new Set();

/** Declare `name` as this suite's throwaway brain: point VANT_BRAIN at it and
 * arm the exit reap. Returns the name so call sites read as before. */
function scratchBrain(name) {
    _validate(name);
    process.env.VANT_BRAIN = name;
    _minted.add(name);
    // The brain must EXIST: libs that write through a target path refuse a
    // missing directory (writeTo round-trips would silently no-op), so mint
    // the tree here instead of making every suite mkdir it.
    try {
        const dir = path.join(ROOT, 'models', 'private', name);
        fs.mkdirSync(dir, { recursive: true });
        // The marker is what lets a long-lived service (bin/mcp.js, bin/node.js)
        // refuse a throwaway brain. A suite that spawns such a service is doing
        // it on purpose, so the harness is the one place the override is set.
        fs.writeFileSync(path.join(dir, '.vant-scratch'), 'scratch brain minted by tests/scratch-brain.js\n');
        process.env.VANT_ALLOW_SCRATCH_BRAIN = '1';
        // Suites are exactly where the pin banner is noise; a pin that wants
        // to read it clears this explicitly.
        process.env.VANT_BRAIN_QUIET = '1';
    } catch (_e) { /* best effort */ }
    if (!_armed.has(name)) {
        _armed.add(name);
        process.once('exit', () => { reapScratchBrain(name); });
    }
    return name;
}

module.exports = { scratchBrain, reapScratchBrain };
