/**
 * THE ORPHAN REAPER (vant#640): work a dead process left behind.
 *
 * THE LEAK, MEASURED ON THIS TREE BEFORE THIS MODULE EXISTED. A child process
 * took an escrow hold (`escrow.hold`), opened a traveler send and acquired a
 * `lib/lock` mutex, then was SIGKILLed. Nothing removed anything:
 *
 *   - the hold stayed in `models/private/<brain>/orgchart/escrow.json` for its
 *     full `holdTimeout` (300000 ms by default) and counted against
 *     `escrow.maxHolds` the whole time. Its row named no process at all, so a
 *     peer could not tell a dead owner's reservation from a live one.
 *   - the traveler send left NOTHING durable: the promise the sender held
 *     lived in a Map, so the packet it put on the wire was invisible, and
 *     nothing could ever mark it abandoned.
 *   - the lockfile stayed on disk with a dead pid in its body until some
 *     later `acquire()` happened to contend for it. A lock nobody contends
 *     for again (a one-shot job's mutex) is never swept.
 *
 * The existing rules still hold and are unchanged: an expired hold is pruned
 * at load, a contended stale lock is taken over by `acquire()` after
 * `staleMs + graceMs`, and the install lock reclaims its own holder. This
 * module is the missing half: a PASS that looks at the records nobody is
 * waiting on.
 *
 * THE VERDICT IS LIVENESS, NOT AGE. A dead pid (`process.kill(pid, 0)` answers
 * ESRCH) is an orphan. A live pid is never reclaimed here, however old its
 * record is; its own timeout (holds) or its own takeover (locks) still bounds
 * it. `heartbeatAt` is recorded and reported on traveler claims, but it never
 * overrides liveness: a heartbeat that stopped says nothing a dead pid does
 * not already prove, and a stale heartbeat on a LIVE owner must not take work
 * away from a process that is still running.
 *
 * COMPATIBILITY (a law, not a hope). Records written before this module carry
 * no owner pid. They are REPORTED as `ownerUnknown` and never reclaimed: the
 * hold timeout, the lock takeover and the traveler timeout are their bounds,
 * exactly as before.
 *
 * WHAT THIS DOES NOT DO. It does not run on a schedule (the caller decides;
 * `vant doctor` reports, and an operator or a session-start hook reaps). It
 * does not reap the repo-global `.locks-global` mutexes (auth, VAF, insights):
 * those are shared across brains, and a sweep there needs its own review. It
 * does not touch the audit ledger's own lock (reading evidence must not
 * become a write).
 *
 * @example
 *   const reaper = require('./lib/orphan-reaper');
 *   reaper.scan();          // read only: what is orphaned right now
 *   reaper.reap();          // reclaim, one audit row per reclamation
 */

'use strict';

const fs = require('fs');

const audit = require('./audit');
const lock = require('./lock');
const escrow = require('./escrow');
const traveler = require('./traveler');

// A lockfile is only a candidate after the SAME window a contending acquirer
// would wait: `staleMs + graceMs`. A reaper that sweeps earlier is a reaper
// that steals a live writer's lock (the round-32 law).
const LOCK_GRACE_MS = lock.DEFAULT_STALE_MS + lock.DEFAULT_GRACE_MS;

// Reported, not enforced: a claim whose heartbeat is older than this is named
// `quiet` so an operator can see a stuck-but-alive sender. Liveness decides
// reclamation by itself.
const HEARTBEAT_QUIET_MS = 60000;

/**
 * Is this pid a live process?
 * @param {number} pid
 * @returns {boolean|null} true alive, false dead, null "no usable pid"
 */
function _alive(pid) {
    const n = Number(pid);
    if (!Number.isInteger(n) || n <= 0) return null;
    if (n === process.pid) return true;
    try {
        process.kill(n, 0);
        return true;
    } catch (e) {
        // ESRCH = no such process (dead). EPERM = it exists, we may not signal it.
        return e && e.code === 'EPERM';
    }
}

/** Read a JSON file, answering the THREE states a reader must not confuse. */
function _readJson(file) {
    let raw;
    try {
        raw = fs.readFileSync(file, 'utf8');
    } catch (e) {
        if (e && e.code === 'ENOENT') return { state: 'absent' };
        return { state: 'unreadable', error: String((e && e.message) || e).slice(0, 160) };
    }
    let text = raw;
    // (T1238-VANT-XZ9ET) An encrypted brain seals the escrow ledger too.
    // Unseal in memory only, like health-report; raw PARSE of a sealed file
    // reported "Unexpected token 'v'" and made doctor think orphans could not
    // be measured on a healthy encrypted install.
    if (text.startsWith('vant-enc:v1:')) {
        try {
            text = require('./storage/shared').unsealBrainContent(text, process.env.VANT_STORAGE_KEY || null);
        } catch (e) {
            return { state: 'unreadable', code: 'E_DECRYPT_FAILED', error: String((e && e.message) || e).slice(0, 160) };
        }
    }
    try {
        const data = JSON.parse(text);
        if (!data || typeof data !== 'object' || Array.isArray(data)) {
            return { state: 'damaged', error: 'not an object' };
        }
        return { state: 'ok', data };
    } catch (e) {
        return { state: 'damaged', error: String((e && e.message) || e).slice(0, 160) };
    }
}

// ==================== LANE: ESCROW HOLDS ====================

/**
 * The holds a store file names, with each owner's verdict.
 * A damaged store answers `problem`; it is never read as "no holds".
 */
function _holdsLane() {
    let storePath;
    try {
        storePath = escrow.storePath();
    } catch (e) {
        return { path: null, holds: [], problem: { lane: 'holds', reason: 'store-path', error: String((e && e.message) || e).slice(0, 160) } };
    }
    const read = _readJson(storePath);
    if (read.state === 'absent') return { path: storePath, holds: [] };
    if (read.state !== 'ok') {
        return { path: storePath, holds: [], problem: { lane: 'holds', reason: 'store-' + read.state, error: read.error || null } };
    }
    const raw = (read.data && read.data.holds && typeof read.data.holds === 'object') ? read.data.holds : {};
    const holds = Object.keys(raw).map((id) => {
        const row = raw[id] && typeof raw[id] === 'object' ? raw[id] : {};
        const alive = _alive(row.ownerPid);
        return {
            kind: 'hold',
            id,
            ownerPid: Number.isInteger(row.ownerPid) ? row.ownerPid : null,
            agent: typeof row.agent === 'string' ? row.agent : null,
            timeout: typeof row.timeout === 'number' ? row.timeout : null,
            alive,
            ownerUnknown: alive === null,
            orphan: alive === false
        };
    });
    return { path: storePath, holds };
}

// ==================== LANE: TRAVELER IN-FLIGHT CLAIMS ====================

function _travelersLane() {
    const rows = traveler.inflight();
    const now = Date.now();
    const claims = rows.map((row) => {
        const alive = _alive(row.pid);
        const hb = Number(row.heartbeatAt || row.at || 0);
        return {
            kind: 'traveler',
            id: row.id || null,
            reqId: row.reqId || null,
            file: row.file || null,
            pid: Number.isInteger(row.pid) ? row.pid : null,
            state: row.state || 'inflight',
            alive,
            ownerUnknown: alive === null,
            quiet: hb > 0 ? (now - hb) > HEARTBEAT_QUIET_MS : false,
            unreadable: row.unreadable === true,
            // An already-abandoned claim is a RECORD, not a leak: it stays.
            orphan: alive === false && row.state !== 'abandoned' && row.unreadable !== true
        };
    });
    return { dir: (() => { try { return traveler._inflightDir(); } catch (e) { return null; } })(), claims };
}

// ==================== LANE: LOCKFILES ====================

function _locksLane() {
    // `lock.files()` owns both the directory and the entries: a scanner never
    // assembles a lock path of its own (scripts/audit-locks.js law 1).
    let listing;
    try {
        listing = lock.files();
    } catch (e) {
        return { dir: null, locks: [], problem: { lane: 'locks', reason: 'readdir', error: String((e && e.message) || e).slice(0, 160) } };
    }
    const dir = listing.dir;
    const now = Date.now();
    const locks = [];
    for (const entry of listing.entries) {
        const file = entry.path;
        const st = entry.st;
        if (!st || !st.isFile()) continue;
        const read = _readJson(file);
        const body = read.state === 'ok' ? read.data : null;
        const pid = body && Number.isInteger(body.pid) ? body.pid : null;
        const alive = _alive(pid);
        const ageMs = now - st.mtimeMs;
        locks.push({
            kind: 'lock',
            id: entry.id,
            path: file,
            pid,
            alive,
            ownerUnknown: alive === null,
            ageMs,
            stale: ageMs > LOCK_GRACE_MS,
            ino: st.ino,
            // Both halves are required: a dead owner AND the window a
            // contending acquirer would already have waited.
            orphan: alive === false && ageMs > LOCK_GRACE_MS
        });
    }
    return { dir, locks };
}

// ==================== SCAN ====================

/**
 * Read-only: what is orphaned right now.
 * @returns {{at: number, orphans: Array<object>, holds: Array, claims: Array,
 *            locks: Array, paths: object, problems: Array, ok: boolean}}
 */
function scan() {
    const holds = _holdsLane();
    const travelers = _travelersLane();
    const locks = _locksLane();
    const problems = [holds.problem, locks.problem].filter(Boolean);
    const orphans = []
        .concat(holds.holds.filter((h) => h.orphan))
        .concat(travelers.claims.filter((c) => c.orphan))
        .concat(locks.locks.filter((l) => l.orphan))
        .map((row) => {
            const out = { kind: row.kind, id: row.id, ownerPid: row.ownerPid !== undefined ? row.ownerPid : row.pid };
            if (row.reqId) out.reqId = row.reqId;
            if (row.agent) out.agent = row.agent;
            if (row.timeout) out.timeout = row.timeout;
            if (row.path) out.path = row.path;
            return out;
        });
    return {
        at: Date.now(),
        ok: problems.length === 0,
        orphans,
        holds: holds.holds,
        claims: travelers.claims,
        locks: locks.locks,
        paths: { escrow: holds.path, inflight: travelers.dir, locks: locks.dir },
        problems
    };
}

// ==================== REAP ====================

/**
 * Reclaim one orphaned hold. The release rides the escrow module's own
 * helper (fresh instance, store lock, tombstone), so a reaper and a live
 * writer cannot disagree about the store.
 * @returns {{reclaimed: boolean, via?: string, reason?: string}}
 */
function _reapHold(row) {
    let out;
    try {
        out = escrow.release(row.id);
    } catch (e) {
        return { reclaimed: false, reason: 'release_threw: ' + String((e && e.message) || e).slice(0, 120) };
    }
    // A release that answered `not_found` still counts ONLY when the row is
    // gone from disk: the load path prunes an expired hold and persists the
    // drop, which is exactly the reclamation this pass wanted.
    const after = _holdsLane();
    const stillThere = after.holds.some((h) => h.id === row.id);
    if (stillThere) return { reclaimed: false, reason: (out && out.reason) || 'still_held' };
    return { reclaimed: true, via: out && out.released === true ? 'release' : 'prune' };
}

/**
 * Sweep one orphaned lockfile. The file is moved aside FIRST and the moved file
 * is verified: same inode as the one inspected, same dead owner, still past the
 * grace window. Only then is it removed. Anything else goes back untouched
 * (the round-32 rename-and-verify law).
 * @returns {{reclaimed: boolean, reason?: string}}
 */
function _reapLock(row) {
    const morgue = row.path + '.orphan-' + process.pid + '-' + Date.now();
    try {
        fs.renameSync(row.path, morgue);
    } catch (e) {
        return { reclaimed: false, reason: 'rename: ' + String((e && e.code) || e).slice(0, 60) };
    }
    const restore = (why) => {
        try { fs.renameSync(morgue, row.path); } catch (e) { try { fs.unlinkSync(morgue); } catch (e2) { /* best effort */ } }
        return { reclaimed: false, reason: why };
    };
    let st = null;
    try { st = fs.lstatSync(morgue); } catch (e) { return restore('moved_file_missing'); }
    if (!st.isFile() || st.ino !== row.ino) return restore('moved_a_different_file');
    const read = _readJson(morgue);
    const body = read.state === 'ok' ? read.data : null;
    if (!body || body.pid !== row.pid) return restore('owner_changed');
    if (_alive(body.pid) !== false) return restore('owner_alive');
    if ((Date.now() - st.mtimeMs) <= LOCK_GRACE_MS) return restore('inside_grace');
    try {
        fs.unlinkSync(morgue);
    } catch (e) {
        return restore('unlink: ' + String((e && e.code) || e).slice(0, 60));
    }
    return { reclaimed: true };
}

/**
 * Reclaim every orphan `scan()` found, one audit row per reclamation.
 *
 * @param {{dryRun?: boolean}} [opts]
 * @returns {{at: number, dryRun: boolean, reclaimed: object, left: Array,
 *            orphans: Array, problems: Array}}
 */
function reap(opts = {}) {
    const dryRun = opts.dryRun === true;
    const found = scan();
    const reclaimed = { holds: [], travelers: [], locks: [] };
    const left = [];
    if (dryRun) return { at: Date.now(), dryRun: true, reclaimed, left: found.orphans.map((o) => ({ kind: o.kind, id: o.id, reason: 'dry_run' })), orphans: found.orphans, problems: found.problems };

    for (const orphan of found.orphans) {
        if (orphan.kind === 'hold') {
            const res = _reapHold(orphan);
            if (!res.reclaimed) { left.push({ kind: 'hold', id: orphan.id, reason: res.reason }); continue; }
            reclaimed.holds.push(orphan.id);
            try {
                audit.log('orphan:hold-reclaimed', {
                    module: 'orphan-reaper', holdId: orphan.id, ownerPid: orphan.ownerPid,
                    agent: orphan.agent || null, via: res.via
                });
            } catch (e) { /* best effort: the release already happened */ }
        } else if (orphan.kind === 'traveler') {
            const why = 'owner process gone (pid ' + orphan.ownerPid + ')';
            let res;
            try {
                res = traveler.abandonInflight(orphan.reqId, why);
            } catch (e) {
                left.push({ kind: 'traveler', id: orphan.id, reason: 'abandon_threw: ' + String((e && e.message) || e).slice(0, 120) });
                continue;
            }
            if (!res || res.changed !== true) { left.push({ kind: 'traveler', id: orphan.id, reason: (res && res.reason) || 'not_changed' }); continue; }
            reclaimed.travelers.push(orphan.reqId);
            try {
                audit.log('orphan:traveler-abandoned', {
                    module: 'orphan-reaper', travelerId: orphan.id, reqId: orphan.reqId,
                    ownerPid: orphan.ownerPid, reason: why
                });
            } catch (e) { /* best effort */ }
        } else if (orphan.kind === 'lock') {
            const row = found.locks.find((l) => l.path === orphan.path) || null;
            if (!row) { left.push({ kind: 'lock', id: orphan.id, reason: 'row_gone' }); continue; }
            const res = _reapLock(row);
            if (!res.reclaimed) { left.push({ kind: 'lock', id: orphan.id, reason: res.reason }); continue; }
            reclaimed.locks.push(orphan.id);
            try {
                audit.log('orphan:lock-reclaimed', {
                    module: 'orphan-reaper', lockId: orphan.id, ownerPid: orphan.ownerPid, path: orphan.path
                });
            } catch (e) { /* best effort */ }
        }
    }
    return { at: Date.now(), dryRun: false, reclaimed, left, orphans: found.orphans, problems: found.problems };
}

module.exports = {
    scan,
    reap,
    HEARTBEAT_QUIET_MS,
    LOCK_GRACE_MS,
    _alive,
    _holdsLane,
    _locksLane
};
