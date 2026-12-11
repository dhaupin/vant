'use strict';

/**
 * Suite isolation guard (vant#556).
 *
 * THE PROPERTY: a suite must never write the OPERATOR's brain. The wall has a
 * runner-level answer (`tests/run-all.js` hands every suite a throwaway
 * `VANT_BRAIN`), but that only holds while the suite is run BY the runner. A
 * suite run directly (`node tests/x.test.js`), a suite that spawns a child
 * with a cleaned env, or a new suite that never pins its brain all fall back to
 * `models/state.json`'s current brain - the operator's real memory.
 *
 * THE SCOPE: "the operator's brain" is exactly what a leaked write would hurt:
 *
 *   models/*.json                 the stack pointer, `state.json`, receipts
 *   models/private/<active>/**    the active brain's private tree
 *   models/public/<active>/**     the active brain's public tree
 *
 * `<active>` is resolved from `models/state.json` on DISK, never from
 * `VANT_BRAIN`: the guard grades what a suite would do to the operator's tree,
 * so the env the guard itself runs under must not move the target.
 *
 * WHAT IS NOT A LEAK: a write under another brain's directory
 * (`models/private/sw123-4/…`) is the isolation MECHANISM (`tests/scratch-brain.js`,
 * the sweep runner's per-suite brain). Those paths come back as `outside` for
 * the report and never fail a pin. Backups, `models/tmp-space` and
 * `models/audit-rotate` are in that same class.
 *
 * THE RESTORE: a guard that grades a write and leaves it behind would itself
 * be the leak. `models/state.json` is restored to its exact pre-run bytes (the
 * harness law in AGENTS.md already snapshot-and-restores that file); nothing
 * else is ever written back, moved or deleted by this module.
 */

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const MODELS = 'models';
const STATE = path.join(MODELS, 'state.json');

/** The env a suite gets on a plain operator run: no brain pin, no path escape. */
const PATH_ESCAPES = ['VANT_BRAIN', 'MODEL_PATH', 'VANT_BRAIN_PATH', 'VANT_STORAGE_PATH'];

function operatorEnv(extra) {
    const env = Object.assign({}, process.env, extra);
    for (const k of PATH_ESCAPES) delete env[k];
    delete env.VANT_SWEEP;
    env.VANT_BRAIN_QUIET = '1';
    return env;
}

/** The brain the operator is in, read from the disk pointer (never the env). */
function activeBrain(root = ROOT) {
    try {
        const state = JSON.parse(fs.readFileSync(path.join(root, STATE), 'utf8'));
        if (state && typeof state.currentBrain === 'string' && state.currentBrain) return state.currentBrain;
        if (state && Array.isArray(state.stack) && state.stack.length && typeof state.stack[0] === 'string') return state.stack[0];
    } catch (_e) { /* no pointer: the historical single-brain default */ }
    return 'vant';
}

function _fingerprint(root, rel) {
    const out = new Map();
    const start = path.join(root, rel);
    const add = (abs) => {
        try {
            const st = fs.statSync(abs);
            if (!st.isFile()) return;
            out.set(path.relative(root, abs).split(path.sep).join('/'), st.size + ':' + Math.round(st.mtimeMs));
        } catch (_e) { /* raced with the child */ }
    };
    let ents;
    try { ents = fs.readdirSync(start, { withFileTypes: true }); } catch (_e) { return out; }
    for (const e of ents) {
        const abs = path.join(start, e.name);
        if (e.isDirectory()) {
            const walk = (dir) => {
                let kids;
                try { kids = fs.readdirSync(dir, { withFileTypes: true }); } catch (_e) { return; }
                for (const k of kids) {
                    const p = path.join(dir, k.name);
                    if (k.isDirectory()) walk(p); else add(p);
                }
            };
            walk(abs);
        } else {
            add(abs);
        }
    }
    return out;
}

/**
 * Snapshot the operator surface under `root`. Throws when there is no models
 * tree at all: an absent tree is not a clean tree (a typo in the path must not
 * read as "no writes").
 */
function snapshotOperator(root = ROOT) {
    const models = path.join(root, MODELS);
    if (!fs.existsSync(models) || !fs.statSync(models).isDirectory()) {
        throw new Error(`isolation-guard: no ${MODELS}/ under ${root} - refusing to grade an absent tree`);
    }
    const brain = activeBrain(root);
    const snap = new Map();
    const merge = (m) => { for (const [k, v] of m) snap.set(k, v); };
    // Root-level JSON only (`state.json`, receipts): the brain DIRECTORIES are
    // graded below by exact scope, because a scratch brain under
    // `models/private/<scratch>/` is the isolation mechanism, not a leak.
    let roots;
    try { roots = fs.readdirSync(models, { withFileTypes: true }); } catch (_e) { roots = []; }
    for (const e of roots) {
        if (e.isDirectory()) continue;
        if (!e.name.endsWith('.json')) continue;
        merge(_fingerprintFile(root, `${MODELS}/${e.name}`));
    }
    merge(_fingerprint(root, `${MODELS}/private/${brain}`));
    merge(_fingerprint(root, `${MODELS}/public/${brain}`));
    return { brain, entries: snap };
}

function _fingerprintFile(root, rel) {
    const out = new Map();
    try {
        const st = fs.statSync(path.join(root, rel));
        if (st.isFile()) out.set(rel, st.size + ':' + Math.round(st.mtimeMs));
    } catch (_e) { /* absent */ }
    return out;
}

/** Paths under `models/` that are NOT the operator surface (scratch, backups). */
function outsideScope(root = ROOT) {
    const brain = activeBrain(root);
    const keep = `${MODELS}/private/${brain}/`;
    const keepPub = `${MODELS}/public/${brain}/`;
    const found = [];
    const walk = (dir) => {
        let ents;
        try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch (_e) { return; }
        for (const e of ents) {
            const abs = path.join(dir, e.name);
            const rel = path.relative(root, abs).split(path.sep).join('/');
            if (rel === `${MODELS}/private` || rel === `${MODELS}/public`) { if (e.isDirectory()) walk(abs); continue; }
            if (rel.startsWith(keep) || rel.startsWith(keepPub)) continue;
            if (e.isDirectory()) { found.push(rel + '/'); walk(abs); }
            else found.push(rel);
        }
    };
    walk(path.join(root, MODELS));
    return found;
}

/** added / changed / removed between two operator snapshots. */
function diffOperator(before, after) {
    const added = [];
    const changed = [];
    const removed = [];
    for (const [p, v] of after) {
        if (!before.has(p)) added.push(p);
        else if (before.get(p) !== v) changed.push(p);
    }
    for (const p of before.keys()) if (!after.has(p)) removed.push(p);
    return { added, changed, removed, total: added.length + changed.length + removed.length };
}

function describe(diff, cap = 6) {
    return [...diff.added.map((p) => '+' + p), ...diff.changed.map((p) => '~' + p), ...diff.removed.map((p) => '-' + p)]
        .slice(0, cap).join(' ');
}

/**
 * Run `argv` as a child under the operator env and grade what it did to the
 * operator's brain. `models/state.json` is restored to its exact pre-run bytes
 * when the child changed it, so grading never leaves the leak behind.
 */
function runGuarded({ root = ROOT, args, timeoutMs = 120000, env } = {}) {
    if (!Array.isArray(args) || args.length === 0) throw new Error('isolation-guard: runGuarded needs args');
    const stateFile = path.join(root, STATE);
    const stateBefore = fs.existsSync(stateFile) ? fs.readFileSync(stateFile) : null;
    const before = snapshotOperator(root).entries;
    const t0 = Date.now();
    const r = spawnSync(process.execPath, args, {
        cwd: root, env: operatorEnv(env), encoding: 'utf8', timeout: timeoutMs, input: ''
    });
    const ms = Date.now() - t0;
    const after = snapshotOperator(root);
    const diff = diffOperator(before, after.entries);
    let restored = false;
    const stateMoved = diff.changed.includes(STATE) || diff.added.includes(STATE) || diff.removed.includes(STATE);
    if (stateBefore && stateMoved) {
        try {
            fs.writeFileSync(stateFile, stateBefore);
            restored = Buffer.compare(fs.readFileSync(stateFile), stateBefore) === 0;
        } catch (_e) { restored = false; }
    }
    return {
        status: r.status === null ? `signal:${r.signal || 'unknown'}` : r.status,
        ms,
        brain: after.brain,
        diff,
        changed: diff.total,
        restored,
        stdout: r.stdout || '',
        stderr: r.stderr || ''
    };
}

/** Run one suite file from `tests/` under the guard. */
function runSuite(suite, opts = {}) {
    return runGuarded({ ...opts, args: [path.join('tests', suite)] });
}

/** Throw on any operator-surface write. Used by the pins and by any suite that
 *  wants the same rule for a child it spawns. */
function assertClean(result, what = 'child') {
    if (result.diff.total === 0) return result;
    throw new Error(`${what} wrote the operator's brain: ${describe(result.diff)}`);
}

/**
 * The documented real-tree exception, derived from the runner itself so the
 * list cannot drift from the code that actually honors it.
 */
function _runnerSource(src) {
    return typeof src === 'string' ? src : fs.readFileSync(path.join(ROOT, 'tests', 'run-all.js'), 'utf8');
}

/**
 * The documented real-tree exception, derived from the runner itself so the
 * list cannot drift from the code that actually honors it. `src` lets a pin
 * grade a MUTATED copy of the runner source: a detector that cannot see a
 * drift is a comment, not a gate.
 */
function realTreeSuites(src) {
    const m = _runnerSource(src).match(/const REAL_TREE_SUITES = new Set\(\[([\s\S]*?)\]\)/);
    if (!m) return null;
    const names = m[1].split(',').map((s) => s.trim().replace(/^['"]|['"]$/g, '')).filter(Boolean);
    return new Set(names);
}

/** Does the runner still pin a throwaway brain for the suites it runs? */
function sweepPinsBrain(src) {
    const text = _runnerSource(src);
    return /VANT_BRAIN:\s*runBrain/.test(text) && /runBrain\s*=\s*REAL_TREE_SUITES\.has/.test(text);
}

module.exports = {
    ROOT,
    operatorEnv,
    activeBrain,
    snapshotOperator,
    outsideScope,
    diffOperator,
    describe,
    runGuarded,
    runSuite,
    assertClean,
    realTreeSuites,
    sweepPinsBrain
};
