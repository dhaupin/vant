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
 * Not wired into a production entry point by this module: the callers are the
 * bins and the server (a shared-file edit owned by the parent agent).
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
        unreadable: null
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
    return 'another vant install is using this models directory (' + who + held + ')'
        + ' - wait for it to finish; if it is gone, call installLock.forceReclaim()'
        + ' to take the lock and record the takeover';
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
    const waitMs = Number(opts.waitMs) >= 0 ? Number(opts.waitMs) : 0;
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

    const res = lock.acquire(before.path, { staleMs, waitMs, graceMs: opts.graceMs });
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
    if (before.present && before.stale) {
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

    return {
        ok: true,
        reason: 'acquired',
        path: before.path,
        holder: null,
        detail: 'install lock acquired',
        takeover: res.takeover || null,
        reclaimed
    };
}

/** Release the install lock. Only the process named in the file removes it. */
function release(opts = {}) {
    const file = lockPath(opts.modelRoot);
    lock.release(file);
    const after = status({ modelRoot: opts.modelRoot });
    return { released: !after.present, holder: after };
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
    LOCK_DIR,
    LOCK_NAME,
    lockPath,
    status,
    refusal,
    acquire,
    release,
    heartbeat,
    forceReclaim,
    withInstallLock
};
