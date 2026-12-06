#!/usr/bin/env node
/**
 * Lock-surface audit (pass 103, labs/archives/audits/LOCKS.md §4 item 6)
 *
 * "Scattered" becomes "listed". Asserts the invariants the locks canonicalization
 * set, so the four-formula spaghetti cannot quietly come back:
 *
 *   1. Lock path strings are built ONLY in lib/lock.js (mutex) and
 *      lib/brain-lock.js (lease) — no ad-hoc `<x> + '.lock'` / `'.locks'`
 *      formulas anywhere else in lib/ or bin/.
 *   2. Every mutex consumer requires ./lock (or ../lock); the brain-lock
 *      lease module exists and the old flat filename lib/flock.js is gone.
 *   3. No lockfile is left behind under any `.locks/` directory - except a
 *      `.vant-scratch`-marked test brain's, which is residue, not a leak.
 *   4. Separation of concern (pass 106, §8.3 / F8-F11): the mutex and the
 *      lease keep separate roots and modules; lib/recursion.js (a depth
 *      guard) requires neither; the whole-snapshot writers take the mutex.
 *
 * Prints the enumerated call sites; exits 1 on any violation.
 */

const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');

// The only files allowed to construct lock paths.
const PATH_LITERAL_OK = new Set(['lib/lock.js', 'lib/brain-lock.js',
    // (pass 120) migrations._runtimeOnlyDir CLASSIFIES runtime scaffold dirs
    // (orgchart, .locks, state/*.json.md) to keep them out of the legacy
    // import plan. It never constructs or touches a lock path; the .locks
    // literal here is a membership test, not a path builder.
    'lib/migrations.js']);

function collectJs(dir) {
    const out = [];
    if (!fs.existsSync(dir)) return out;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) out.push(...collectJs(full));
        else if (entry.name.endsWith('.js')) out.push(full);
    }
    return out;
}

const files = [...collectJs(path.join(ROOT, 'lib')), ...collectJs(path.join(ROOT, 'bin'))];
const rel = (f) => path.relative(ROOT, f).split(path.sep).join('/');

const problems = [];
const mutexRequires = [];
const leaseRequires = [];

// Ad-hoc lock-path formulas (code, not prose): string concat of a `.lock`
// literal, a bare `'.locks'` root literal, or any quoted string ENDING in
// `.lock` (catches path.resolve(base, '.habitat.lock')).
const CONCAT_LOCK = /\+\s*['"`]\.lock/;
const DOTLOCKS = /['"`]\.locks['"`]/;
const QUOTED_LOCK = /['"`][^'"`]*\.lock['"`]/;

for (const file of files) {
    const r = rel(file);
    const src = fs.readFileSync(file, 'utf8');
    const lines = src.split('\n');

    lines.forEach((line, i) => {
        if (/require\(['"](\.\.?\/)*lock['"]\)/.test(line)) mutexRequires.push(`${r}:${i + 1}`);
        if (/require\(['"](\.\.?\/)*brain-lock['"]\)/.test(line)) leaseRequires.push(`${r}:${i + 1}`);
    });

    if (!PATH_LITERAL_OK.has(r)) {
        lines.forEach((line, i) => {
            if (CONCAT_LOCK.test(line) || DOTLOCKS.test(line) || QUOTED_LOCK.test(line)) {
                problems.push(`${r}:${i + 1} builds a lock path outside lib/lock.js — use lock.pathFor()\n      ${line.trim()}`);
            }
        });
    }
}

// 2. rename invariants
if (fs.existsSync(path.join(ROOT, 'lib', 'flock.js'))) {
    problems.push('lib/flock.js exists — it was renamed to lib/lock.js (pass 102)');
}
if (!fs.existsSync(path.join(ROOT, 'lib', 'lock.js'))) {
    problems.push('lib/lock.js (the mutex) is missing');
}
if (!fs.existsSync(path.join(ROOT, 'lib', 'brain-lock.js'))) {
    problems.push('lib/brain-lock.js (the authorization lease) is missing');
}
if (mutexRequires.length === 0) {
    problems.push('no module requires lib/lock.js — the mutex primitive is unwired?');
}

// 2b. separation-of-concern contract (pass 106, labs/archives/audits/LOCKS.md §8.3 / F8-F11).
// The mutex and the lease keep SEPARATE roots and mechanisms ON PURPOSE; this
// asserts they are not folded together and that the non-locks stay non-locks.
const srcCache = {};
function source(relPath) {
    if (!(relPath in srcCache)) {
        const full = path.join(ROOT, relPath);
        srcCache[relPath] = fs.existsSync(full) ? fs.readFileSync(full, 'utf8') : null;
    }
    return srcCache[relPath];
}
function requires(text, mod) {
    return new RegExp(`require\\(['\"](\\.\\.?\\/)*${mod}['\"]\\)`).test(text);
}

const mutexSrc = source('lib/lock.js') || '';
const leaseSrc = source('lib/brain-lock.js') || '';

// F8 — two distinct roots, by design.
if (!/models\/private[\s\S]{0,40}\.locks/.test(mutexSrc)) {
    problems.push('lib/lock.js no longer builds the per-brain mutex root models/private/<brain>/.locks/');
}
if (!/LOCK_DIR = '\.locks'/.test(leaseSrc)) {
    problems.push("lib/brain-lock.js no longer defines LOCK_DIR = '.locks'");
}
if (!/getBrainPath\(\)[\s\S]{0,120}'\.\.'/.test(leaseSrc)) {
    problems.push('lib/brain-lock.js lease root is no longer one dir above the per-brain dirs (models/private/.locks/)');
}
if (requires(leaseSrc, 'lock')) {
    problems.push('lib/brain-lock.js requires lib/lock.js — the lease must NOT depend on the mutex (roots differ on purpose, PRD §8.3 F8)');
}
if (requires(mutexSrc, 'brain-lock')) {
    problems.push('lib/lock.js requires lib/brain-lock.js — the mutex must NOT depend on the lease (roots differ on purpose, PRD §8.3 F8)');
}

// F11 — explicitly NOT locks; must not pull in a lock module.
for (const f of ['lib/recursion.js']) {
    const s = source(f);
    if (s && (requires(s, 'lock') || requires(s, 'brain-lock'))) {
        problems.push(`${f} is classified as a NON-lock (PRD §8.3 F11) but now requires a lock module`);
    }
}

// F10/F7 — whole-snapshot writers must take the cross-process mutex THROUGH
// withLock (pass 109: the ONE acquire/release implementation, failMode
// 'closed'); their in-process save chains are write ordering, not the
// concurrency control.
for (const f of ['lib/state-store.js', 'lib/teams.js', 'lib/agents/internal.js', 'lib/habitat.js']) {
    const s = source(f);
    if (s && !requires(s, 'lock')) {
        problems.push(`${f} writes a whole snapshot but no longer requires lib/lock.js — a save chain is not a lock (PRD §8.3 F10)`);
    }
    // (pass 115) withLockSync counts: identical primitive, sync surface —
    // callers that must stay synchronous (teams create*/restoreState) read
    // the honest outcome directly instead of through the promise wrapper.
    if (s && !/withLock(?:Sync)?\(/.test(s)) {
        problems.push(`${f} writes a whole snapshot but no longer goes through lock.withLock — hand-rolled acquire/release is the F7 regression (PRD §8.6 S4)`);
    }
}

// F12 (pass 111, S5) — the five writers that adopted merge-under-lock
// guards in the unguarded-writer triage must KEEP them; hand-rolled
// acquire/release sneaking back is a regression (labs/archives/audits/LOCKS.md §8.5).
for (const f of ['lib/auth.js', 'lib/vaf.js', 'lib/config.js', 'lib/mcp.js', 'lib/citations.js']) {
    const s = source(f);    // (pass 116) withLockSync counts here too — sync bodies in sync
    // functions (auth/vaf) read the fail-closed outcome directly; the async
    // wrapper only HIDES it (the parity-sweep finding).
    if (s && !/withLock(?:Sync)?\(/.test(s)) {
        problems.push(`${f} adopted a withLock guard in S5 (§8.5 decision (a)) but no longer uses it — the merge-under-lock regressed`);
    }
}

// 3. no leaked lockfiles under any .locks/ or .locks-global/ root.
//
// (round 58) A SCRATCH brain is not production state: tests/scratch-brain.js
// mints it, marks it with .vant-scratch, and reaps it on exit - but a killed
// suite (SIGKILL, runner restart) leaves the directory behind with its locks.
// That residue made this audit fail with `code=1 .locks/stream__forum_pub.lock`
// under models/private/forum-dec-* after the forum suite was killed: a gate
// reporting a test's corpse as a code defect, and one that blocked every
// following run of tests/audit-round50-ledger P7.
//
// The tolerance is the MARKER, not a name pattern or a blanket `models/private`
// exception: a directory is scratch only when it carries `.vant-scratch`, which
// the helper writes and no production brain ever has. A lock under any other
// brain (models/private/vant, a second real brain, an unmarked directory) and
// under the global roots still fails. Tolerated locks are printed so the
// residue stays visible and sweepable.
const leaked = [];
const toleratedScratch = [];
function _isScratchBrain(dir) {
    // `dir` is the brain directory that CONTAINS .locks (or a plain dir above it).
    return fs.existsSync(path.join(dir, '.vant-scratch'));
}
function findLocks(dir) {
    if (!fs.existsSync(dir)) return;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
            if (entry.name === '.locks' || entry.name === '.locks-global') {
                const scratch = entry.name === '.locks' && _isScratchBrain(dir);
                for (const lf of fs.readdirSync(full)) {
                    if (!lf.endsWith('.lock')) continue;
                    const p = path.relative(ROOT, path.join(full, lf));
                    (scratch ? toleratedScratch : leaked).push(p);
                }
            } else {
                findLocks(full);
            }
        }
    }
}
findLocks(path.join(ROOT, 'models'));
if (leaked.length) problems.push(`${leaked.length} leaked lockfile(s): ${leaked.join(', ')}`);

// 4. (pass 118, small fry #6b) GLOBAL-lock coverage: every pathForGlobal()
// caller must genuinely be a CROSS-BRAIN resource. A per-brain pathFor()
// used for a shared file split-brains two processes pinned to different
// brains (the exact S5 reason pathForGlobal exists); a pathForGlobal() on a
// brain-scoped file silently serializes unrelated brains against each
// other. The allowlist is the §8.5 set; a new global kind is a deliberate
// decision — add it here WITH its justification, like auth/vaf/insights.
const GLOBAL_KINDS = new Set([
    'auth-lockout',   // .circuit-auth.json at repo root — security state, all brains
    'vaf-blocked',    // .circuit-vaf.json at repo root — security state, all brains
    'mcp-insights',   // models/public/insights.json — cross-brain knowledge feed
    // (round 50) Both added WITH the justification this list asks for. Each is
    // one file at a repo/models root shared by every brain, so a per-brain lock
    // would let two processes pinned to different brains write it concurrently:
    'brain-state',    //  models/state.json — the brain stack + current pointer
    'qos-circuit'     //  the circuit snapshot, which may live outside models/ (network's .circuit-network.json)
]);
const globalCallers = [];
for (const dir of ['lib', 'bin']) {
    for (const f of fs.readdirSync(path.join(ROOT, dir))) {
        if (!f.endsWith('.js')) continue;
        const s = fs.readFileSync(path.join(ROOT, dir, f), 'utf8');
        const re = /pathForGlobal\(\s*['"]([a-zA-Z0-9._-]+)['"]/g;
        let m;
        while ((m = re.exec(s)) !== null) {
            globalCallers.push({ file: `${dir}/${f}`, kind: m[1] });
            if (!GLOBAL_KINDS.has(m[1])) {
                problems.push(`${dir}/${f} takes pathForGlobal('${m[1]}') but '${m[1]}' is not in the §8.5 global-kind allowlist — a global lock on a brain-scoped resource serializes unrelated brains (add it to scripts/audit-locks.js GLOBAL_KINDS with justification if this is truly cross-brain)`);
            }
        }
    }
}
// And the inverse: the three §8.5 global writers must still be on the
// global root (a quiet swap to per-brain pathFor would split-brain them).
for (const [f, kind] of [
    ['lib/auth.js', 'auth-lockout'], ['lib/vaf.js', 'vaf-blocked'], ['lib/mcp.js', 'mcp-insights'],
    ['lib/brain.js', 'brain-state'], ['lib/qos.js', 'qos-circuit']
]) {
    const s = fs.readFileSync(path.join(ROOT, f), 'utf8');
    // Match the call, not one spelling of it: some kinds are taken with an id
    // (`pathForGlobal('brain-state', 'state.json')`), so a literal
    // `pathForGlobal('<kind>')` test would report a live guard as regressed.
    if (!new RegExp("pathForGlobal\\(\\s*['\"]" + kind + "['\"]").test(s)) {
        problems.push(`${f} no longer locks '${kind}' via pathForGlobal — the §8.5 repo-scoped guard regressed (a per-brain lock would split-brain two processes pinned to different brains)`);
    }
}

// ---- report ----
console.log('\n🔐 LOCK SURFACE\n');
console.log(`  mutex requires (lib/lock.js):        ${mutexRequires.length}`);
for (const c of mutexRequires) console.log(`    - ${c}`);
console.log(`  lease requires (lib/brain-lock.js):  ${leaseRequires.length}`);
for (const c of leaseRequires) console.log(`    - ${c}`);
console.log(`  path-formula owners:                 lib/lock.js, lib/brain-lock.js`);
console.log(`  mutex root:                          models/private/<brain>/.locks/  (per-brain)`);
console.log(`  global mutex root:                   models/.locks-global/            (repo-scoped resources, S5)`);
console.log(`  global kinds (allowlist):            ${[...GLOBAL_KINDS].join(', ')}`);
console.log(`  global-lock callers:                 ${globalCallers.length}`);
console.log(`  lease root:                          models/private/.locks/           (cross-brain, separate by design)`);
console.log(`  non-locks (must require neither):    lib/recursion.js`);
console.log(`  guarded whole-snapshot writers:      lib/state-store.js, lib/teams.js, lib/agents/internal.js, lib/habitat.js (withLock, F7)`);
console.log(`  guarded repo-scoped writers (S5):    lib/auth.js, lib/vaf.js, lib/config.js, lib/mcp.js, lib/citations.js`);
console.log(`  leaked lockfiles:                    ${leaked.length}`);
if (toleratedScratch.length) {
    console.log(`  tolerated scratch locks:             ${toleratedScratch.length} (test residue, .vant-scratch marked - safe to sweep)`);
    for (const p of toleratedScratch) console.log(`    ~ ${p}`);
}

if (problems.length) {
    console.log('\n✗ LOCK-AUDIT FAILED:');
    for (const p of problems) console.log('  - ' + p);
    process.exit(1);
}
console.log('\n✓ LOCK-AUDIT PASS — every lock path goes through lock.pathFor, no leaks.\n');
