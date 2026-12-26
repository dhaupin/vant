/**
 * install-lock - the install-level writer lock (vant#659).
 *
 * THE GAP. Two installs can point at one `models/` directory: a CLI and a
 * server, two checkouts, a container and its host. `lib/lock.js` serializes
 * writes to one RESOURCE inside one brain, and `lib/brain-lock.js` answers "who
 * may write this brain", but nothing answers "is another process using this
 * models directory at all". Two writers then interleave whole-file rewrites and
 * produce exactly the torn reads and lost updates every ledger fix exists to
 * prevent, with no refusal and no row that says two writers were there.
 *
 * WHAT THIS IS. One lockfile per models root, taken by any mutating entry point
 * before it writes: models/.locks-global/install-root.lock (written without
 * backticks here because scripts/audit-locks.js scans a quoted string that ends
 * in that extension even in prose). It is NOT a replacement for the mutex or
 * the lease. The mutex says "not at the same
 * time" for one resource; the lease says "who may write"; this says "one install
 * at a time over this tree".
 *
 * MEASURED. `lib/lock.js` handles the arbitration (atomic create with content,
 * a stale takeover that re-verifies what it moved), so this module adds only
 * the three facts the issue asks for:
 *
 *   1. a REFUSAL that names the holder. `acquire()` answers
 *      `{ ok:false, reason:'held', holder }` and a `detail` line that names the
 *      pid, the age, and how to override.
 *   2. a HEARTBEAT. A long holder calls `heartbeat()` so its lockfile's mtime
 *      stays fresh and the stale window never expires under a healthy process.
 *      The window is age-based on purpose: a pid probe was tried in
 *      `lib/lock.js` and reverted, because a lockfile from a running process
 *      must never turn a correct write into a refusal.
 *   3. a STALE RECLAIM WITH A ROW. A holder that died leaves the file. A peer
 *      may take it, and the takeover writes `install-lock:stale-reclaimed` to
 *      the audit ledger with the dead pid, so a displaced owner is visible
 *      evidence instead of a silent steal. `forceReclaim()` is the deliberate
 *      override for a live-but-wrong holder; it writes `install-lock:forced`.
 *
 * The path comes from `lock.pathBeside()` (the sanctioned builder for a lock
 * beside a caller-owned directory) rather than `pathForGlobal()`, because the
 * file must follow the models root the CALLER names: a health report about a
 * copied or restored tree must read that tree's lock, not this process's. That
 * is the round 83 law the archive row learned.
 *
 * Usage:
 *   const installLock = require('./lib/install-lock');
 *   const res = installLock.acquire();          // { ok, reason, holder, detail }
 *   if (!res.ok) return refuse(res.detail);
 *   try { ...mutate... } finally { installLock.release(); }
 *
 *   // or the sync wrapper, which always releases:
 *   const out = installLock.withInstallLock(() => mutate());
 *   if (out && out.aborted) { ...refused, out.detail names the holder... }
 *
 * WIRED (vant#659 follow-through). Every production WRITE entry point takes it
 * before it mutates and releases it after:
 *
 *   - lib/mcp.js `_executeTool` - every write-class tool (the server, the REST
 *     door and the MCP client all answer through it); a read-class tool never
 *     touches it.
 *   - lib/migrations.js `migrate({apply:true})` and `rollback()` - the two
 *     verbs that rewrite a whole tree; a preview takes nothing.
 *   - bin/erase.js `--apply` - the destructive verb; a plan takes nothing.
 *
 * RE-ENTRANT PER PROCESS, STRICT ACROSS PROCESSES. A nested acquire in one
 * process is free (the module counts depth and only the outer release unlinks),
 * so an entry point that calls another one - a write tool that runs a
 * migration, a script that erases after a migrate - does not refuse itself. Any
 * OTHER process is refused after `HOLD_WAIT_MS`, whether or not it belongs to
 * the same install: "same install" cannot be proven from a shared directory,
 * and a wait long enough to hide a peer's write is a wait long enough to hide a
 * peer's crash. The refusal names the holder's pid and, when the lockfile says,
 * the other install root.
 *
 * `vant lock install --status|--force|--release` is the operator door for the
 * refusal line's advice.
 */

'use strict';

const fs = require('fs');
const path = require('path');
const lock = require('./lock');

// How long a holder may stay silent before a peer treats it as gone. Long on
// purpose: a wrong takeover means two writers in one tree, and a heartbeat
// keeps a healthy holder inside the window. HEARTBEAT_MS is the prompt.
const DEFAULT_STALE_MS = 5 * 60 * 1000;
const HEARTBEAT_MS = 30 * 1000;
const LOCK_DIR = '.locks-global';
const LOCK_NAME = 'install-root';

// How long an entry point rides a peer's short write before it refuses. Long
// enough to cover a normal brain save, short enough that a caller waiting on a
// terminal is told the truth instead of appearing to hang.
const HOLD_WAIT_MS = 1500;

// In-process depth per models root. A process that holds the lock may take it
// again for free; only the outermost release removes the file.
let _heldDepth = new Map();

/** The install this process belongs to, for the refusal line only. */
function _installRoot() {
    try {
        const root = require('./anchor').getRepoRoot();
        if (root) return path.resolve(root);
    } catch (e) { /* fall through to cwd */ }
    return path.resolve(process.cwd());
}

function _modelsRoot(modelRoot) {
    return path.resolve(modelRoot || path.join(process.cwd(), 'models'));
}

/** The lockfile for a models root. Read-only. */
function lockPath(modelRoot) {
    return lock.pathBeside(path.join(_modelsRoot(modelRoot), LOCK_DIR), LOCK_NAME);
}

/** Pid liveness, ADVISORY only: 'unknown' when the OS refuses the probe. */
function _alive(pid) {
    try {
        process.kill(pid, 0);
        return true;
    } catch (e) {
        if (e && e.code === 'EPERM') return null;
        return false;
    }
}

function _age(ms) {
    if (!Number.isFinite(ms) || ms < 0) return 'an unknown time';
    const s = Math.floor(ms / 1000);
    if (s < 60) return s + 's';
    const m = Math.floor(s / 60);
    if (m < 60) return m + 'm ' + (s % 60) + 's';
    const h = Math.floor(m / 60);
    return h + 'h ' + (m % 60) + 'm';
}

/**
 * What the lockfile says right now. READ-ONLY.
 *
 * A denial is not an absence: an unreadable file is `present:true` with
 * `unreadable` set, never "nobody holds it". `stale` is age-based (the rule the
 * mutex uses); `holderAlive` is advisory and may be `null`.
 *
 * @param {{modelRoot?: string, staleMs?: number}} [opts]
 * @returns {{path, modelRoot, present, readable, pid, ino, heldMs, stale,
 *            staleAfterMs, holderAlive, unreadable}}
 */
function status(opts = {}) {
    const modelRoot = _modelsRoot(opts.modelRoot);
    const file = lockPath(modelRoot);
    const staleMs = Number(opts.staleMs) > 0 ? Number(opts.staleMs) : DEFAULT_STALE_MS;
    const out = {
        path: file,
        modelRoot,
        present: false,
        readable: null,
        pid: null,
        ino: null,
        heldMs: null,
        stale: false,
        staleAfterMs: staleMs,
        holderAlive: null,
        unreadable: null,
        installRoot: null
    };
    let st;
    try {
        st = fs.lstatSync(file);
    } catch (e) {
        if (e && e.code === 'ENOENT') return out; // nobody holds it
        out.unreadable = (e && e.message) || String(e);
        return out;
    }
    out.present = true;
    out.ino = st.ino;
    out.heldMs = Math.max(0, Date.now() - st.mtimeMs);
    out.stale = out.heldMs > staleMs;
    try {
        const body = JSON.parse(fs.readFileSync(file, 'utf8'));
        if (body && typeof body.pid === 'number') out.pid = body.pid;
        if (body && typeof body.installRoot === 'string' && body.installRoot) out.installRoot = body.installRoot;
        out.readable = true;
    } catch (e) {
        out.readable = false;
        out.unreadable = (e && e.message) || String(e);
    }
    if (out.pid !== null) out.holderAlive = _alive(out.pid);
    return out;
}

/** The operator line for a holder. Names the pid, the age and the override. */
function refusal(holder) {
    const h = holder || {};
    const who = h.pid === null || h.pid === undefined
        ? 'pid unknown (the lock file cannot be read)'
        : 'pid ' + h.pid + (h.holderAlive === false ? ', whose process is gone' : '');
    const held = h.heldMs === null || h.heldMs === undefined ? '' : ', held ' + _age(h.heldMs);
    // Name the other install when the lockfile says which one it is. A holder
    // from the same tree (a server and a CLI) says nothing extra: the pid and
    // the age are the whole story there.
    const other = h.installRoot && h.installRoot !== _installRoot()
        ? ' from install ' + h.installRoot
        : '';
    return 'another vant install is using this models directory (' + who + held + other + ')'
        + ' - wait for it to finish; if it is gone, call installLock.forceReclaim()'
        + ' (in a shell: vant lock install --force) to take the lock and record the takeover';
}

/** Append the evidence row. THROWS nowhere: a failed audit write is reported. */
function _audit(action, data) {
    try {
        require('./audit').log(action, data);
        return null;
    } catch (e) {
        return (e && e.message) || String(e);
    }
}

/**
 * Take the install lock for a models root.
 *
 * @param {{modelRoot?: string, staleMs?: number, waitMs?: number, graceMs?: number}} [opts]
 * @returns {{ok, reason: 'acquired'|'held'|'unavailable', path, holder,
 *            detail, takeover, reclaimed}}
 *   `reclaimed` names the holder a successful acquire displaced, and the audit
 *   row it wrote (or the error that stopped the row).
 */
function acquire(opts = {}) {
    const staleMs = Number(opts.staleMs) > 0 ? Number(opts.staleMs) : DEFAULT_STALE_MS;
    const waitMs = Number(opts.waitMs) >= 0 ? Number(opts.waitMs) : HOLD_WAIT_MS;
    const modelRoot = _modelsRoot(opts.modelRoot);

    // RE-ENTRANT: this process already holds it. Free, and the outer release is
    // the only one that unlinks - an inner release must not open the tree to a
    // peer while the outer call is still writing.
    const depth = _heldDepth.get(modelRoot) || 0;
    if (depth > 0) {
        _heldDepth.set(modelRoot, depth + 1);
        return {
            ok: true,
            reason: 'acquired',
            path: lockPath(modelRoot),
            holder: null,
            detail: 'install lock already held by this process',
            takeover: null,
            reclaimed: null,
            reentrant: true
        };
    }

    const before = status({ modelRoot: opts.modelRoot, staleMs });

    // A DENIAL is not an absence: a lockfile that cannot be stat'ed means the
    // directory is unusable, so the write is refused, not allowed. A CORRUPT
    // body is different: it is present, and the mutex's age-based takeover can
    // reclaim it (a health row names it meanwhile), so it never wedges the
    // tree forever.
    if (before.unreadable && !before.present) {
        return {
            ok: false,
            reason: 'unavailable',
            path: before.path,
            holder: before,
            detail: 'the install lock could not be read: ' + before.unreadable
        };
    }

    // The body names the install, so a peer's refusal can say WHICH tree holds
    // the directory. It rides the atomic create: never a second write to a file
    // whose arbitration is already decided.
    const res = lock.acquire(before.path, {
        staleMs, waitMs, graceMs: opts.graceMs, body: { installRoot: _installRoot() }
    });
    if (!res.ok) {
        const holder = status({ modelRoot: opts.modelRoot, staleMs });
        return {
            ok: false,
            reason: res.reason,
            path: before.path,
            holder,
            detail: res.reason === 'unavailable'
                ? 'the install lock could not be taken (the lock directory is unusable)'
                : refusal(holder)
        };
    }

    let reclaimed = null;
    // A regular stale lock (age past staleMs), a torn zero-byte lock the
    // mutex reclaims after EMPTY_CORRUPT_MS, or a planted symlink takeover
    // are all takeovers that must leave the evidence row. Checking only
    // before.stale missed the short-threshold empty/symlink shapes even
    // though res.takeover named one.
    if (res.takeover || (before.present && before.stale)) {
        const deadPid = before.pid;
        reclaimed = {
            pid: deadPid,
            heldMs: before.heldMs,
            shape: res.takeover || 'stale',
            auditError: null
        };
        reclaimed.auditError = _audit('install-lock:stale-reclaimed', {
            deadPid,
            heldMs: before.heldMs,
            pid: process.pid,
            path: before.path,
            at: new Date().toISOString()
        });
    }

    _heldDepth.set(modelRoot, 1);
    return {
        ok: true,
        reason: 'acquired',
        path: before.path,
        holder: null,
        detail: 'install lock acquired',
        takeover: res.takeover || null,
        reclaimed,
        reentrant: false
    };
}

/** Release the install lock. Only the process named in the file removes it. */
function release(opts = {}) {
    const modelRoot = _modelsRoot(opts.modelRoot);
    const file = lockPath(modelRoot);
    const depth = _heldDepth.get(modelRoot) || 0;
    // An INNER release is a depth step, never an unlink: the outer call is still
    // writing, and dropping the file here would let a peer in mid-change.
    if (depth > 1) {
        _heldDepth.set(modelRoot, depth - 1);
        return { released: false, reentrant: true, holder: status({ modelRoot }) };
    }
    if (depth === 1) _heldDepth.delete(modelRoot);
    lock.release(file);
    const after = status({ modelRoot });
    return { released: !after.present, holder: after };
}

/** Test seam: forget in-process holds (a real child process does this by exiting). */
function _resetHeld() {
    _heldDepth = new Map();
}

/**
 * Refresh the lockfile's mtime, so a live holder never looks stale to a peer.
 * Answers false when this process does not hold the lock.
 */
function heartbeat(opts = {}) {
    const file = lockPath(opts.modelRoot);
    let body;
    try {
        body = JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch (e) {
        return { beat: false, reason: 'unreadable' };
    }
    if (!body || body.pid !== process.pid) return { beat: false, reason: 'not-holder' };
    const now = new Date();
    try {
        fs.utimesSync(file, now, now);
        return { beat: true, at: now.toISOString() };
    } catch (e) {
        return { beat: false, reason: (e && e.message) || String(e) };
    }
}

/**
 * Take a LIVE lock on purpose and record it. Only the file that was inspected is
 * removed: a lockfile a peer replaced between the read and the rename goes back,
 * because deleting a fresh peer lock puts two writers inside one tree.
 *
 * @returns {{reclaimed, reason?: 'absent'|'unreadable'|'changed'|'unavailable',
 *            holder, auditError?}}
 */
function forceReclaim(opts = {}) {
    const before = status({ modelRoot: opts.modelRoot });
    if (!before.present) return { reclaimed: false, reason: 'absent', holder: before };
    if (!before.readable) return { reclaimed: false, reason: 'unreadable', holder: before };

    const morgue = before.path + '.reclaim-' + process.pid + '-' + Date.now();
    try {
        fs.renameSync(before.path, morgue);
    } catch (e) {
        if (e && e.code === 'ENOENT') return { reclaimed: false, reason: 'absent', holder: before };
        return { reclaimed: false, reason: 'unavailable', holder: before };
    }
    let moved = null;
    try {
        moved = fs.lstatSync(morgue);
    } catch (e) {
        // The file vanished between the rename and the stat. It is in the morgue
        // by name, so sweep it and tell the caller the state changed.
        try { fs.unlinkSync(morgue); } catch (e2) { /* best effort */ }
        return { reclaimed: false, reason: 'changed', holder: before };
    }
    if (moved.ino !== before.ino) {
        // Not the file we inspected: put the peer's lock back.
        try { fs.renameSync(morgue, before.path); } catch (e) { /* morgue keeps it */ }
        return { reclaimed: false, reason: 'changed', holder: before };
    }
    try {
        fs.unlinkSync(morgue);
    } catch (e) {
        return { reclaimed: false, reason: 'unavailable', holder: before };
    }
    const auditError = _audit('install-lock:forced', {
        displacedPid: before.pid,
        heldMs: before.heldMs,
        pid: process.pid,
        path: before.path,
        at: new Date().toISOString()
    });
    return { reclaimed: true, holder: before, auditError };
}

/**
 * Sync wrapper: acquire, run fn, release. On a refusal fn does NOT run and the
 * result carries `aborted:true` and the holder line.
 */
function withInstallLock(fn, opts = {}) {
    const res = acquire(opts);
    if (!res.ok) {
        return { ok: false, reason: res.reason, aborted: true, holder: res.holder, detail: res.detail };
    }
    try {
        return fn(res);
    } finally {
        release(opts);
    }
}

module.exports = {
    DEFAULT_STALE_MS,
    HEARTBEAT_MS,
    HOLD_WAIT_MS,
    LOCK_DIR,
    LOCK_NAME,
    _resetHeld,
    lockPath,
    status,
    refusal,
    acquire,
    release,
    heartbeat,
    forceReclaim,
    withInstallLock
};
