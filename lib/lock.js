/**
 * lock — shared cross-process lockfile mutex (pass 98; renamed from lib/flock.js, pass 102)
 *
 * Every module that writes a WHOLE in-memory snapshot (lib/teams.js,
 * lib/habitat.js, lib/agents/internal.js, and the state-store family:
 * consensus / market / node-registry / settlement) needs the same short
 * advisory lock: atomic `wx` create (O_EXCL), re-read-the-disk-under-lock
 * merge, stale takeover for crashed writers, symlink guard. This is that
 * ONE implementation.
 *
 * Held locks are released SYNCHRONOUSLY on process exit. `finally` cannot
 * run when a process dies mid-await (fire-and-forget saves, abrupt CLI/test
 * teardown), which used to leak a lockfile; a leak is benign (the next
 * writer's stale takeover reclaims it after staleMs) but untidy, and under
 * a scan-happy consumer (lib/migrations sweeps arbitrary files) an
 * unmanaged lockfile can be misclassified. The exit hook removes that class.
 *
 * NOT to be confused with lib/brain-lock.js (the token-verified brain lock —
 * a long-lived authorization lease, not a write serializer).
 *
 * SEPARATION OF CONCERN (pass 106, PRD §8.3):
 *   - This module = cross-process MUTEX. It answers "not at the same time".
 *   - The lease (lib/brain-lock.js) answers "who may write". Neither
 *     substitutes for the other.
 *   - lock.mutex() is IN-PROCESS only; the cross-process guarantee comes from
 *     acquire()/withLock() on a pathFor() lockfile.
 *   - ROOT: every mutex file lives at models/private/<brain>/.locks/ via
 *     pathFor(). The lease keeps a SEPARATE, cross-brain root
 *     (models/private/.locks/) — see lib/brain-lock.js for why.
 *   - NOT a lock (must never be treated as one): lib/recursion.js `guard`
 *     (a depth/reentrancy guard) and the in-process save chains in
 *     lib/teams.js / lib/agents/internal.js (write ordering only).
 *
 * Pass 103 — explicit posture:
 *   - acquire() returns { ok, reason } with reason ∈ {acquired, held,
 *     unavailable}. Callers can now TELL contention (a live peer holds it)
 *     from an unusable filesystem, so they fail closed precisely instead of
 *     treating both as a generic boolean false.
 *   - withLock(path, fn, { failMode }) — fn receives the acquire result.
 *     'closed' (DEFAULT) never calls fn without the lock; 'open' calls fn
 *     anyway and lets the caller decide. A sync fn is released synchronously.
 *   - mutex() — the in-process promise-chain helper (pass-90 poison-proof)
 *     shared by cache/canvas/consensus instead of three hand-rolled copies.
 *   - pathFor(kind, id) — ONE lock root (models/private/<brain>/.locks/) so
 *     "which lock covers resource X?" is a deterministic, greppable answer.
 *
 * Pass 115 (live-fire) — withLockSync: the sync twin (see its docstring).
 *
 * STALE IS NOT DEAD (2026-12-04): the takeover used to fire the moment a
 * lockfile's mtime passed staleMs, so a holder whose BODY outlived that window
 * was entered alongside (measured: 1200ms body with staleMs 300 — the contender
 * wrote at ~614ms, a silent lost update). Takeover now waits staleMs + graceMs
 * (default 2000ms), so a slow-but-alive body keeps its lock through the window
 * a snapshot write can plausibly need, and a crashed holder is still reclaimed
 * ~2s later than before — bounded, predictable, no new refusal.
 *
 * WHY NOT THE TWO OBVIOUS FIXES (both were built and measured, neither shipped):
 *   - A pid probe (`process.kill(pid, 0)`) was tried in `b99ba8fb` and REVERTED
 *     (`c04bffab`): `habitat` and `agents` save with {staleMs:10000,
 *     waitMs:8000} and fail CLOSED when the lock reads as held, so a lockfile
 *     left by a running process made a legitimate peer REFUSE its own save
 *     (tests/habitat-token.test.js red on every shard). No liveness fact may
 *     turn a correct save into a refusal.
 *   - A heartbeat worker thread (refresh mtime while the holder lives) closed
 *     the window completely and passed this module's own pins, but it PERTURBED
 *     a live peer: tests/habitat-token.test.js's cross-process e2e showed a
 *     child's async save holding `habitat.lock` past the peer's 8s fail-closed
 *     window (three refusals, then "org-http workspace … got: null"), while the
 *     same body finished in ~5ms without it. The cause is outside this module,
 *     so the thread is not worth a mutex whose failure mode is a refused save.
 *
 * The grace is an OPTION (`graceMs`), and 0 restores the old instant takeover
 * for a caller that would rather have it. tests/concurrency-multiprocess.test.
 * js pins both halves (M1: a body outliving staleMs is not entered; M5a: age
 * alone no longer takes over; M5b: past the grace, it does).
 *
 * ATOMIC WITH CONTENT (round 32): creation used to be
 * `openSync(…,'wx')` then `writeSync`. A crash between the two left an EMPTY
 * lockfile that carried no owner and blocked every peer for the full
 * staleMs + grace window; the fd also leaked if the write itself threw.
 * Creation writes a unique temp file in the same directory, closes the fd in
 * a `finally`, and hard-links it into place — `linkSync` gives the same atomic
 * EEXIST arbitration as `wx` with the content already present (page cache is
 * coherent across processes), so a contender never observes a bodyless lock.
 * (T1250-VANT-0Z51Z) The temp is not fsynced: a lock is an advisory concurrency
 * fact, not durable data, and after a power loss the holder is gone too (an
 * empty lock is recovered in 1s). Skipping that fsync removed ~3 fsyncs per
 * state write and lifted the 8-process soak over its 16.7 writes/s target.
 * Where a filesystem cannot link (EPERM/EXDEV/ENOTSUP) the old exclusive-create
 * path is used and the degradation is explicit. A zero-byte lockfile older than
 * EMPTY_CORRUPT_MS (1s) is treated as ownerless and recoverable regardless of
 * the full window (it cannot be a production writer: none of ours emits one),
 * and the acquire result names it (`takeover: 'stale-empty'`).
 */

const fs = require('fs');
const path = require('path');
const primitives = require('./primitives');

const DEFAULT_STALE_MS = 5000;
const DEFAULT_WAIT_MS = 500;
// The bounded grace between "this file looks stale" and "nobody can still be
// inside it": takeover waits staleMs + GRACE, so a slow body keeps its lock
// without any liveness probe (see the header for why the two probes failed).
const DEFAULT_GRACE_MS = 2000;
// (round 32) A zero-byte lockfile has no owner. Our writers never produce one
// (creation is atomic with content), so an empty file is a torn legacy lock;
// recover it after this short threshold instead of the full stale+grace window.
const EMPTY_CORRUPT_MS = 1000;

// (pass 118, post-PRD target #5) Sleep-poll instead of busy-wait. The wait
// window used to spin in 25ms full-CPU bursts — teams' waitMs=8000 meant
// EIGHT SECONDS of a burning core per contended create*. Atomics.wait
// blocks the thread without spinning (Node allows it on the main thread,
// unlike browsers); fallback keeps the old spin only where Atomics.wait is
// unavailable. Poll granularity is small, so stale-takeover latency is
// unaffected (≤5ms vs ≤25ms before — strictly better).
const _waitArr = new Int32Array(new SharedArrayBuffer(4));
const WAIT_POLL_MS = 5;
// (round 53) withLock's wait is timer-based so the event loop keeps running.
// A blocking sleep there deadlocked the holder's own async body: measured
// 7015ms for a 50ms body, then BOTH bodies ran (the waiter took over a live
// lock after staleMs+grace). 25ms matches the pre-pass-118 spin granularity.
const ASYNC_POLL_MS = 25;
function _sleepPoll(ms) {
    if (ms <= 0) return;
    try {
        Atomics.wait(_waitArr, 0, 0, ms);
    } catch (e) {
        const end = Date.now() + ms;
        while (Date.now() < end) { /* spin fallback */ }
    }
}

// Lock paths this process currently holds. Released on exit.
const _held = new Set();
// Shared-lock reader markers this process owns (suffix `.reader-*`). Released
// on exit like exclusive lockfiles, so a normal process never leaves them.
const _heldReaders = new Set();
let _exitHookInstalled = false;

// (pass 117, post-PRD target #2) Lock observability. Pass-116 proved the
// cost of an invisible fail-closed refusal: it existed only as a stderr
// line until a live-fire probe tripped over it. These counters make
// contention and refusals a first-class, queryable fact — surfaced through
// health.getStackHealthStatus() and MCP vant_lock stats. Deltas are the
// intended read pattern (no reset API: a resettable counter is a counter
// that can lie about the past).
const _stats = {
    acquires: 0,       // successful acquire (incl. stale takeovers)
    held: 0,           // acquire refused: a live peer owns the file
    unavailable: 0,    // acquire refused: the filesystem is unusable
    takeovers: 0,      // stale takeovers performed
    releases: 0,       // lockfiles actually removed by their owner
    bodiesRun: 0,      // bodies executed while holding the lock
    bodyErrors: 0,     // bodies that threw (withLock rethrows after release)
    aborted: 0,        // fail-closed refusals (body never ran)
    holdMsTotal: 0,    // accumulated body hold time (withLock/withLockSync)
    holdMsMax: 0       // longest single hold
};
function stats() {
    return { ..._stats, heldNow: _held.size };
}

// (round 53) Per-attempt accounting. `acquire` is polled by withLock's async
// wait; a poll that finds the lock busy is not a refusal the caller ever sees,
// so only the FINAL outcome of a withLock call counts. Passing `stats:false`
// keeps one real refusal one number (lock-observability gate A).
function _bump(name, opts) {
    if (opts && opts.stats === false) return;
    if (Object.prototype.hasOwnProperty.call(_stats, name)) _stats[name]++;
}

function _installExitHook() {
    if (_exitHookInstalled) return;
    _exitHookInstalled = true;
    // Synchronous, best-effort — never throws (exit handlers that throw are
    // ignored, but keep it clean).
    process.on('exit', () => {
        for (const p of _held) {
            // (pass 108 FIX) Same ownership rule as release(): a stale takeover
            // may have replaced this file with a successor's lock — leave
            // theirs alone instead of clobbering it on our way out.
            try {
                const data = JSON.parse(fs.readFileSync(p, 'utf8'));
                if (data && data.pid === process.pid) primitives.unlinkSync(p);
            } catch (e) { /* gone or not ours */ }
        }
        _held.clear();
        for (const p of _heldReaders) {
            try { primitives.unlinkSync(p); } catch (e) { /* gone or not ours */ }
        }
        _heldReaders.clear();
    });
}

/**
 * (round 32) Is this lockfile shape recoverable, and how?
 * Returns 'symlink' | 'empty' | 'stale' | null.
 *
 * 'empty' deliberately uses a SHORTER threshold than the full stale+grace
 * window: a bodyless lockfile cannot belong to a live production writer, so
 * blocking peers for staleMs + grace over one is pure outage.
 */
function _staleShape(st, staleAfterMs) {
    if (!st) return null;
    if (st.isSymbolicLink && st.isSymbolicLink()) return 'symlink';
    const age = Date.now() - st.mtimeMs;
    if (st.isFile && st.isFile() && st.size === 0 && age > EMPTY_CORRUPT_MS) return 'empty';
    return age > staleAfterMs ? 'stale' : null;
}

/**
 * (round 32) Create the lockfile ATOMICALLY WITH ITS CONTENT.
 *
 * `openSync(lockPath,'wx')` + `writeSync` has a visible empty window and leaks
 * the fd when the write throws. Instead: write a unique temp file, fsync,
 * close (finally), then `linkSync(tmp, lockPath)` — the link is the atomic
 * arbitration (EEXIST means a peer won) and a reader can never see a bodyless
 * lock. The temp is always removed.
 *
 * A filesystem that refuses hard links (EPERM/EXDEV/ENOTSUP - some network and
 * overlay mounts) falls back to the old exclusive create, with the close in a
 * finally so a failed write cannot leak the descriptor.
 */
function _createLockFile(lockPath, extraBody) {
    // (vant#659 wiring) `extraBody` lets a caller that owns a lock FAMILY add
    // its own facts (the install lock names the install root) without a second
    // write to a file whose arbitration already happened.
    const body = JSON.stringify(Object.assign({ pid: process.pid, at: Date.now() }, extraBody || {}));
    const tmp = lockPath + '.tmp-' + process.pid + '-' +
        Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 8);
    let fd = null;
    try {
        fd = fs.openSync(tmp, 'wx', 0o600);
        try {
            // (T1250-VANT-0Z51Z) No fsync: writeSync makes the body visible in
            // the page cache before linkSync publishes it; advisory lock
            // durability is not data durability (see header).
            fs.writeSync(fd, body);
        } finally {
            try { fs.closeSync(fd); } catch (e) { /* closed */ }
            fd = null;
        }
        try {
            fs.linkSync(tmp, lockPath);
        } catch (e) {
            if (e.code === 'EEXIST') throw e;
            if (e.code !== 'EPERM' && e.code !== 'EXDEV' &&
                e.code !== 'ENOTSUP' && e.code !== 'EOPNOTSUPP') throw e;
            // Fallback: exclusive create in place. Documented degradation for
            // a filesystem without hard links.
            const fdx = fs.openSync(lockPath, 'wx', 0o600);
            try { fs.writeSync(fdx, body); }
            finally { try { fs.closeSync(fdx); } catch (e2) { /* closed */ } }
        }
    } finally {
        if (fd !== null) { try { fs.closeSync(fd); } catch (e) { /* closed */ } }
        try { primitives.unlinkSync(tmp); } catch (e) { /* never created or already gone */ }
    }
}

/**
 * Acquire the lockfile at lockPath.
 * @param {string} lockPath
 * @param {object} [opts] - { staleMs, waitMs, graceMs, stats }
 *   `stats:false` is for an internal poll (withLock's async wait): a busy
 *   attempt is not a refusal the caller sees, so it must not be counted.
 * @returns {{ok: boolean, reason: 'acquired'|'held'|'unavailable', takeover?: 'stale-empty'}}
 */
function acquire(lockPath, opts = {}) {
    const staleMs = Number(opts.staleMs) > 0 ? Number(opts.staleMs) : DEFAULT_STALE_MS;
    const waitMs = Number(opts.waitMs) >= 0 ? Number(opts.waitMs) : DEFAULT_WAIT_MS;
    const graceMs = Number(opts.graceMs) >= 0 ? Number(opts.graceMs) : DEFAULT_GRACE_MS;
    // The one staleness threshold this acquire uses, in both checks below (the
    // lstat branch and the post-rename re-verification): stale + grace.
    const staleAfterMs = staleMs + graceMs;
    const deadline = Date.now() + waitMs;
    _installExitHook();
    try {
        // (deleted-cwd, 2026-12-05) resolve BEFORE mkdir: a relative path whose
        // working directory was removed sends fs.mkdirSync(recursive) into an
        // endless retry (meaured at 100% CPU, no return), while path.resolve
        // throws ENOENT and lands in the honest `unavailable` refusal below.
        fs.mkdirSync(path.dirname(path.resolve(lockPath)), { recursive: true });
    } catch (e) {
        // A directory we cannot create means we can never write the lockfile.
        _bump('unavailable', opts);
        return { ok: false, reason: 'unavailable' };
    }
    // (pass 108) Bounded takeover retries: a hostile symlink/stale replanter
    // could otherwise spin this loop forever (the deadline check below only
    // runs on the fresh-file path).
    let takeovers = 0;
    // (round 32) Set when the sweeps removed an ownerless zero-byte lock, so
    // the successful acquire can name the decision instead of looking like a
    // normal free acquire.
    let takeoverKind = null;
    for (;;) {
        // (T1250-VANT-0Z51Z) Look before writing: a live lockfile is answered by
        // sleeping, not by creating+fsyncing a temp lockfile just to lose the
        // hard-link race. Under 8 writers polling a busy audit lock this cut
        // dozens of temp fsyncs per append and raised sustained throughput.
        // Stale/symlink shapes still fall through to _createLockFile, whose
        // EEXIST branch performs the verified takeover.
        try {
            const existing = primitives.lstatSync(lockPath);
            const shape = _staleShape(existing, staleAfterMs);
            if (!shape) {
                if (Date.now() > deadline) { _bump('held', opts); return { ok: false, reason: 'held' }; }
                _sleepPoll(Math.min(WAIT_POLL_MS, Math.max(1, deadline - Date.now())));
                continue;
            }
        } catch (e) {
            if (!e || e.code !== 'ENOENT') {
                _bump('unavailable', opts);
                return { ok: false, reason: 'unavailable' };
            }
        }
        try {
            _createLockFile(lockPath, opts.body);
            _held.add(lockPath);
            // Shared-aware exclusive lock: wait for any reader markers to drain
            // before the body runs. Readers that arrive after this exclusive
            // file exists see it and back off, so no reader overlaps the body.
            if (opts.sharedAware) {
                const remaining = _waitForReaders(lockPath, deadline, staleAfterMs);
                if (remaining.length) {
                    _held.delete(lockPath);
                    if (_ownsLock(lockPath)) { try { primitives.unlinkSync(lockPath); } catch (e) { /* already gone */ } }
                    _bump('held', opts);
                    const heldRes = { ok: false, reason: 'held' };
                    if (takeoverKind) heldRes.takeover = takeoverKind;
                    return heldRes;
                }
            }
            _stats.acquires++;
            try { require('./event').emit('lock:acquired', { lockPath, timestamp: Date.now() }); } catch (e) { /* bus never blocks */ }
            const acquired = { ok: true, reason: 'acquired' };
            if (takeoverKind) acquired.takeover = takeoverKind;
            return acquired;
        } catch (e) {
            if (e.code !== 'EEXIST') { _bump('unavailable', opts); return { ok: false, reason: 'unavailable' }; } // unusable dir/fs
            try {
                const st = primitives.lstatSync(lockPath);
                const staleShape = _staleShape(st, staleAfterMs);
                // Stale takeover (crashed writer), a planted symlink, or a
                // torn zero-byte lock (round 32: short threshold, see above).
                if (staleShape) {
                    // (pass 169, CI-caught) Take over via RENAME — never
                    // unlink by path, a peer could have won the wx already.
                    // (pass 315, CI-caught again) BUT rename only fails when
                    // the file is GONE — it happily moves a LIVE peer's fresh
                    // lock whenever one lands between our lstat (saw stale)
                    // and our rename. On a slow runner that window spans a
                    // whole peer acquire+release, mover moved the SECOND
                    // writer's lock and BOTH racers entered the mutex (live-fire
                    // gate A: iteration 1/2/10 bothWrote=true with one row ✗
                    // lost). Law: whatever the rename moved must be the file
                    // we inspected, and it must still be stale. Anything else
                    // is restored to the lock path and the loop re-reads
                    // reality; only the observed stale file is ever swept.
                    const morgue = lockPath + '.stale-' + process.pid + '-' + Date.now();
                    try {
                        primitives.renameSync(lockPath, morgue);
                        // What did the rename actually move? lstat — sync does
                        // not follow (a replanted link must be swept as one).
                        let movedSt = null;
                        try { movedSt = primitives.lstatSync(morgue); } catch (e4) { /* swept? impossible — re-verify below */ }
                        if (movedSt && movedSt.isSymbolicLink()) {
                            // (gate C law, unchanged) A replanted link is
                            // swept — the LINK, never its victim target — and
                            // the loop re-reads reality.
                            try { primitives.unlinkSync(morgue); } catch (e3) { /* swept later */ }
                            _stats.takeovers++;
                        } else {
                            // Regular file: only the stale file we lstat'ed is
                            // ever swept. A live peer's fresh lock that landed
                            // between our lstat and the rename goes BACK and
                            // the loop re-reads; we never unlink by path alone.
                            // (round 32) The moved file must be the one we
                            // inspected AND match a recoverable shape. The
                            // empty-lock threshold applies here too, or a torn
                            // lock would be restored forever by this check.
                            const movedKind = movedSt ? _staleShape(movedSt, staleAfterMs) : null;
                            const movedIsOurs = !!(movedSt && movedSt.ino === st.ino && movedKind);
                            if (!movedIsOurs) {
                                try {
                                    primitives.renameSync(morgue, lockPath);
                                } catch (e4) {
                                    if (e4.code !== 'ENOENT') { /* unavailable dir/fs — morgue still holds the file */ }
                                    try { primitives.unlinkSync(morgue); } catch (e5) { /* best effort sweep */ }
                                }
                                _stats.takeovers++; // the retry burns the bounded budget too
                            } else {
                                if (movedKind === 'empty') takeoverKind = 'stale-empty';
                                try { primitives.unlinkSync(morgue); } catch (e3) { /* swept later */ }
                                _stats.takeovers++;
                            }
                        }
                    } catch (e3) {
                        if (e3.code !== 'ENOENT') throw e3; // vanished: just retry
                    }
                    if (++takeovers > 100) return { ok: false, reason: 'held' };
                    continue;
                }
            } catch (e2) {
                // (round 14) `continue` here skipped BOTH the deadline check and
                // the poll sleep, so a lstat that keeps failing for any reason
                // other than "vanished" (EACCES on the directory, ELOOP from a
                // replanted link, a wedged FS) spun this loop at 100% CPU
                // forever — a lock that never returns and never times out.
                // Every failure now honours the wait budget and sleeps.
                const gone = e2 && e2.code === 'ENOENT';
                if (!gone) _bump('unavailable', opts);
                if (Date.now() > deadline) {
                    _bump('held', opts);
                    return { ok: false, reason: gone ? 'held' : 'unavailable' };
                }
                _sleepPoll(Math.min(WAIT_POLL_MS, Math.max(1, deadline - Date.now())));
                continue;
            }
            if (Date.now() > deadline) { _bump('held', opts); return { ok: false, reason: 'held' }; }
            _sleepPoll(Math.min(WAIT_POLL_MS, deadline - Date.now()));
        }
    }
}

/**
 * (pass 108 FIX) Does the lockfile currently belong to THIS process? A stale
 * takeover replaces the file with the successor's (different pid) — deleting
 * by path alone would clobber a live peer lock and put two writers inside the
 * mutex at once (probe: deterministic). Corrupt or vanished files are left for
 * the next acquire()'s stale sweep.
 */
function _ownsLock(lockPath) {
    try {
        const data = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
        return !!data && data.pid === process.pid;
    } catch (e) {
        return false;
    }
}

/** Release the lockfile (best-effort; never throws; ONLY our own lock). */
function release(lockPath) {
    _held.delete(lockPath);
    if (!_ownsLock(lockPath)) return;
    try { primitives.unlinkSync(lockPath); _stats.releases++; } catch (e) { /* already gone */ }
    try { require('./event').emit('lock:released', { lockPath, timestamp: Date.now() }); } catch (e) { /* bus never blocks */ }
}

/** Remove stale reader markers and return the live names still present. */
function _waitForReaders(lockPath, deadline, staleAfterMs) {
    const dir = path.dirname(path.resolve(lockPath));
    const base = path.basename(lockPath) + '.reader-';
    for (;;) {
        let names = [];
        try { names = primitives.readdirSync(dir).filter((n) => n.startsWith(base)); } catch (e) { return []; }
        const now = Date.now();
        const readerStaleMs = Math.max(staleAfterMs, 1000);
        for (const name of names) {
            const p = path.join(dir, name);
            try {
                const st = primitives.lstatSync(p);
                if (now - st.mtimeMs > readerStaleMs) {
                    try { primitives.unlinkSync(p); _stats.takeovers++; } catch (e) { /* gone */ }
                }
            } catch (e) { /* gone or unreadable: retry list */ }
        }
        try { names = primitives.readdirSync(dir).filter((n) => n.startsWith(base)); } catch (e) { names = []; }
        if (!names.length) return [];
        if (Date.now() > deadline) return names;
        _sleepPoll(Math.min(WAIT_POLL_MS, Math.max(1, deadline - Date.now())));
    }
}

/**
 * Acquire a SHARED lock: many readers may hold it together, but never while an
 * exclusive holder owns `lockPath`. Used by per-key memory state writes so
 * distinct keys do not serialize on the brain-wide gate; clear()/semantic
 * writes still take the exclusive gate and wait for readers to drain.
 * Returned `readerPath` is the marker to pass to releaseShared().
 */
function acquireShared(lockPath, opts = {}) {
    const staleMs = Number(opts.staleMs) > 0 ? Number(opts.staleMs) : DEFAULT_STALE_MS;
    const waitMs = Number(opts.waitMs) >= 0 ? Number(opts.waitMs) : DEFAULT_WAIT_MS;
    const graceMs = Number(opts.graceMs) >= 0 ? Number(opts.graceMs) : DEFAULT_GRACE_MS;
    const staleAfterMs = staleMs + graceMs;
    _installExitHook();
    try {
        fs.mkdirSync(path.dirname(path.resolve(lockPath)), { recursive: true });
    } catch (e) {
        _bump('unavailable', opts);
        return { ok: false, reason: 'unavailable' };
    }
    const deadline = Date.now() + waitMs;
    const readerPath = lockPath + '.reader-' + process.pid + '-' +
        Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 8);
    let registered = false;
    const unregister = () => {
        _heldReaders.delete(readerPath);
        try { primitives.unlinkSync(readerPath); } catch (e) { /* gone */ }
    };
    for (;;) {
        // First look for an exclusive holder. While one exists we MUST NOT
        // keep a reader marker (a shared-aware writer waits for markers to
        // drain; holding one while polling would deadlock both sides), and we
        // also avoid recreating markers on every poll tick.
        let st = null;
        try { st = primitives.lstatSync(lockPath); }
        catch (e) {
            if (!e || e.code !== 'ENOENT') {
                if (registered) unregister();
                _bump('unavailable', opts);
                return { ok: false, reason: 'unavailable' };
            }
        }
        if (st) {
            if (registered) { unregister(); registered = false; }
            const shape = _staleShape(st, staleAfterMs);
            if (shape) {
                // Sweep only the stale exclusive file observed above; a live
                // lock that landed between lstat and rename is put back.
                const morgue = lockPath + '.stale-' + process.pid + '-' + Date.now() + '-r';
                try {
                    primitives.renameSync(lockPath, morgue);
                    let movedSt = null;
                    try { movedSt = primitives.lstatSync(morgue); } catch (e2) { /* re-verify below */ }
                    if (movedSt && movedSt.isSymbolicLink()) {
                        try { primitives.unlinkSync(morgue); } catch (e2) { /* swept later */ }
                        _stats.takeovers++;
                    } else {
                        const movedKind = movedSt ? _staleShape(movedSt, staleAfterMs) : null;
                        const ours = !!(movedSt && movedSt.ino === st.ino && movedKind);
                        if (!ours) {
                            try { primitives.renameSync(morgue, lockPath); } catch (e2) {
                                try { primitives.unlinkSync(morgue); } catch (e3) { /* best effort */ }
                            }
                            _stats.takeovers++;
                        } else {
                            try { primitives.unlinkSync(morgue); } catch (e2) { /* swept later */ }
                            _stats.takeovers++;
                        }
                    }
                } catch (e) {
                    if (!e || e.code !== 'ENOENT') {
                        _bump('unavailable', opts);
                        return { ok: false, reason: 'unavailable' };
                    }
                }
                continue;
            }
            if (Date.now() > deadline) {
                _bump('held', opts);
                return { ok: false, reason: 'held' };
            }
            _sleepPoll(Math.min(WAIT_POLL_MS, Math.max(1, deadline - Date.now())));
            continue;
        }
        // No exclusive lock seen. Register the reader marker, then re-check
        // the exclusive path to close the race with a writer arriving now (the
        // writer scans markers after creating its exclusive file).
        if (!registered) {
            try {
                _createLockFile(readerPath, opts.body);
                _heldReaders.add(readerPath);
                registered = true;
            } catch (e) {
                _bump('unavailable', opts);
                return { ok: false, reason: 'unavailable' };
            }
        }
        let st2 = null;
        try { st2 = primitives.lstatSync(lockPath); }
        catch (e) {
            if (!e || e.code !== 'ENOENT') {
                unregister();
                _bump('unavailable', opts);
                return { ok: false, reason: 'unavailable' };
            }
        }
        if (!st2) {
            _stats.acquires++;
            return { ok: true, reason: 'acquired', readerPath };
        }
        unregister();
        registered = false;
        if (Date.now() > deadline) {
            _bump('held', opts);
            return { ok: false, reason: 'held' };
        }
        _sleepPoll(Math.min(WAIT_POLL_MS, Math.max(1, deadline - Date.now())));
    }
}

/** Release a shared lock marker (best-effort; never throws). */
function releaseShared(readerPath) {
    if (!readerPath) return;
    _heldReaders.delete(readerPath);
    try { primitives.unlinkSync(readerPath); _stats.releases++; } catch (e) { /* already gone */ }
}

/** Poll a shared lock acquisition with timers so the event loop stays alive. */
function _acquireSharedAsync(lockPath, opts, waitMs) {
    return new Promise((resolve) => {
        const deadline = Date.now() + waitMs;
        const attempt = () => {
            const res = acquireShared(lockPath, { ...opts, waitMs: 0, stats: false });
            if (res.ok) return resolve(res);
            const now = Date.now();
            if (now >= deadline) {
                _bump(res.reason === 'unavailable' ? 'unavailable' : 'held', opts);
                return resolve({ ok: false, reason: res.reason });
            }
            setTimeout(attempt, Math.min(ASYNC_POLL_MS, Math.max(1, deadline - now)));
        };
        attempt();
    });
}

/** Run fn under a shared lock (async body; fail-closed default). */
function withSharedLock(lockPath, fn, opts = {}) {
    const failMode = opts.failMode === 'open' ? 'open' : 'closed';
    const waitMs = Number(opts.waitMs) >= 0 ? Number(opts.waitMs) : DEFAULT_WAIT_MS;
    const runBody = (res) => {
        if (!res.ok && failMode === 'closed') {
            _stats.aborted++;
            return Promise.resolve({ ok: false, reason: res.reason, aborted: true });
        }
        const t0 = Date.now();
        // Keep a live reader marker fresh while a long body runs so an
        // exclusive writer cannot mistake it for a crashed process and yank it
        // at staleMs+grace. The timer is unref'd and cleared on completion.
        let heartbeat = null;
        if (res.ok && res.readerPath) {
            const staleMs = Number(opts.staleMs) > 0 ? Number(opts.staleMs) : DEFAULT_STALE_MS;
            const graceMs = Number(opts.graceMs) >= 0 ? Number(opts.graceMs) : DEFAULT_GRACE_MS;
            const hbMs = Math.max(150, Math.min(1000, Math.floor(Math.max(staleMs + graceMs, 1000) / 3)));
            heartbeat = setInterval(() => {
                try {
                    primitives.atomicWriteFile(res.readerPath,
                        JSON.stringify({ pid: process.pid, reader: true, at: Date.now() }));
                } catch (e) { /* gone */ }
            }, hbMs);
            if (heartbeat.unref) heartbeat.unref();
        }
        const done = () => {
            if (heartbeat) { clearInterval(heartbeat); heartbeat = null; }
            if (res.ok) releaseShared(res.readerPath);
            if (res.ok) {
                const hold = Date.now() - t0;
                _stats.holdMsTotal += hold;
                if (hold > _stats.holdMsMax) _stats.holdMsMax = hold;
            }
        };
        _stats.bodiesRun++;
        try {
            const out = fn(res);
            if (out && typeof out.then === 'function') {
                return out.then(
                    (v) => { done(); return v; },
                    (e) => { done(); _stats.bodyErrors++; throw e; }
                );
            }
            done();
            return Promise.resolve(out);
        } catch (e) {
            _stats.bodyErrors++;
            done();
            return Promise.reject(e);
        }
    };
    const first = acquireShared(lockPath, { ...opts, waitMs: 0, stats: false });
    if (first.ok) return runBody(first);
    return _acquireSharedAsync(lockPath, opts, waitMs).then(runBody);
}

/**
 * Run fn under the lock. fn receives the acquire result { ok, reason }.
 *
 * failMode 'closed' (DEFAULT): if the lock is not acquired, fn is NOT run and
 *   the result is { ok:false, reason, aborted:true } — the caller fails closed.
 * failMode 'open': fn is always run (even without the lock) and its return
 *   value is passed through — the caller opted into unlocked degradation.
 *
 * Accepts a sync OR async fn. An UNCONTENDED lock still runs a sync fn
 * synchronously (no forced await), which is what a synchronous reserve→commit
 * body wants. A CONTENDED lock is waited for with timers (round 53): the
 * synchronous wait froze the event loop, so a peer's async body could never
 * finish, and after staleMs+grace the waiter took over a LIVE lock — two
 * writers inside the mutex. Returns a Promise in every case so callers can
 * `await` uniformly.
 */
function withLock(lockPath, fn, opts = {}) {
    const failMode = opts.failMode === 'open' ? 'open' : 'closed';
    const waitMs = Number(opts.waitMs) >= 0 ? Number(opts.waitMs) : DEFAULT_WAIT_MS;

    const runBody = (res) => {
        if (!res.ok && failMode === 'closed') {
            _stats.aborted++; // (pass 117) a visible refusal
            return Promise.resolve({ ok: false, reason: res.reason, aborted: true });
        }
        const t0 = Date.now();
        const done = () => {
            if (res.ok) {
                release(lockPath);
                const hold = Date.now() - t0;
                _stats.holdMsTotal += hold;
                if (hold > _stats.holdMsMax) _stats.holdMsMax = hold;
            }
        };
        _stats.bodiesRun++;
        try {
            const out = fn(res);
            if (out && typeof out.then === 'function') {
                return out.then(
                    (v) => { done(); return v; },
                    (e) => { done(); _stats.bodyErrors++; throw e; }
                );
            }
            done();
            return Promise.resolve(out);
        } catch (e) {
            _stats.bodyErrors++;
            done();
            return Promise.reject(e);
        }
    };

    // Uncontended fast path: one non-blocking attempt. A free lock keeps the
    // old synchronous body run.
    const first = acquire(lockPath, { ...opts, waitMs: 0, stats: false });
    if (first.ok) return runBody(first);

    // (round 53) WHOSE lock is it?
    //  - Held by THIS process: only our own event loop can release it, so a
    //    blocking wait here freezes the holder and turns into a live-lock
    //    takeover. Wait with timers.
    //  - Held by a PEER process: its loop runs independently; the historical
    //    synchronous wait is safe and keeps every fire-and-forget SYNC caller
    //    (node-registry.register, consensus.create) writing before it returns.
    // Shared-aware exclusive locks wait for reader markers. Readers may live
    // in THIS process (e.g. clear() racing an in-flight state() write), so the
    // wait must use timers or it would freeze the event loop the reader needs
    // to release its marker. Poll asynchronously for every sharedAware lock.
    if (opts.sharedAware) return _acquireAsync(lockPath, opts, waitMs).then(runBody);
    const owner = _lockOwnerPid(lockPath);
    if (owner === process.pid) return _acquireAsync(lockPath, opts, waitMs).then(runBody);
    return runBody(acquire(lockPath, opts));
}

/** The pid named in a lockfile, or null when it is absent/unreadable. */
function _lockOwnerPid(lockPath) {
    try {
        const data = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
        return data && typeof data.pid === 'number' ? data.pid : null;
    } catch (e) {
        return null;
    }
}

/**
 * (round 53) The asynchronous half of withLock's wait: poll acquire() with a
 * zero wait budget and yield to the event loop between attempts. Records ONE
 * refusal for the whole call, not one per poll (lock-observability's count).
 */
function _acquireAsync(lockPath, opts, waitMs) {
    return new Promise((resolve) => {
        const deadline = Date.now() + waitMs;
        const attempt = () => {
            const res = acquire(lockPath, { ...opts, waitMs: 0, stats: false });
            if (res.ok) return resolve(res);
            const now = Date.now();
            if (now >= deadline) {
                _bump(res.reason === 'unavailable' ? 'unavailable' : 'held', opts);
                return resolve({ ok: false, reason: res.reason });
            }
            setTimeout(attempt, Math.min(ASYNC_POLL_MS, Math.max(1, deadline - now)));
        };
        attempt();
    });
}

/**
 * (pass 115, live-fire) SYNCHRONOUS twin of withLock — same acquire, same
 * body-run-and-release discipline, same failMode, but the outcome comes
 * back as a plain value instead of a Promise. Exists because the outcome
 * is decided synchronously anyway (acquire's bounded wait busy-spins
 * inside this call): the promise wrapper only HID the result, which let
 * fire-and-forget callers report success while the save was fail-closed
 * refused. Accepts a sync fn (required); a thrown fn error is re-thrown
 * after release. The async withLock remains the canonical API for async
 * bodies.
 * @param {string} lockPath
 * @param {Function} fn - sync body
 * @param {object} [opts] - { failMode, staleMs, waitMs }
 * @returns {object} fn's return value, or the abort marker
 *   { ok:false, reason, aborted:true } when fail-closed refused
 */
function withLockSync(lockPath, fn, opts = {}) {
    const failMode = opts.failMode === 'open' ? 'open' : 'closed';
    const res = acquire(lockPath, opts);
    if (!res.ok && failMode === 'closed') {
        _stats.aborted++; // (pass 117) a visible refusal
        return { ok: false, reason: res.reason, aborted: true };
    }
    const t0 = Date.now();
    _stats.bodiesRun++;
    try {
        return fn(res);
    } catch (e) {
        _stats.bodyErrors++;
        throw e;
    } finally {
        if (res.ok) {
            release(lockPath);
            const hold = Date.now() - t0;
            _stats.holdMsTotal += hold;
            if (hold > _stats.holdMsMax) _stats.holdMsMax = hold;
        }
    }
}

/**
 * In-process promise-chain mutex (single process). `run(fn)` serializes fn
 * behind everything already queued and NEVER lets a rejection poison the
 * chain (pass 90): the tail always advances on both settle paths.
 * @returns {{run: (fn:Function)=>Promise, readonly pending: number}}
 */
function mutex() {
    let tail = Promise.resolve();
    let pending = 0;
    return {
        run(fn) {
            pending++;
            const task = tail.then(() => fn());
            const settle = () => { pending--; };
            task.then(settle, settle);
            tail = task.then(() => {}, () => {});
            return task;
        },
        get pending() { return pending; }
    };
}

/**
 * (vant#640) ENUMERATE this brain's lockfiles. A scanner (the orphan reaper)
 * must never assemble a lock path of its own (scripts/audit-locks.js law 1:
 * lock paths are built only here), so the directory AND the entries are
 * answered from this module.
 * @returns {{dir: string, entries: Array<{name: string, path: string, st: object}>}}
 */
function files() {
    const dir = path.resolve('models/private', _brainName(), LOCK_DIR);
    let names = [];
    try {
        names = primitives.readdirSync(dir);
    } catch (e) {
        if (e && e.code === 'ENOENT') return { dir, entries: [] };
        throw e;
    }
    const entries = [];
    for (const name of names) {
        if (!name.endsWith(LOCK_SUFFIX)) continue;   // `.stale-*` / `.orphan-*` morgue files are not locks
        const p = path.join(dir, name);
        let st = null;
        try { st = primitives.lstatSync(p); } catch (e) { continue; }
        entries.push({ name, id: name.slice(0, -LOCK_SUFFIX.length), path: p, st });
    }
    return { dir, entries };
}

/** Active brain NAME (state-store's resolver first so locks never split-brained). */
function _brainName() {
    try {
        const ss = require('./state-store');
        if (ss && typeof ss.currentBrain === 'function') {
            const n = ss.currentBrain();
            if (typeof n === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(n)) return n;
        }
    } catch (e) { /* state-store not loadable in this context */ }
    try {
        const b = require('./brain');
        const n = b.getCurrentBrain ? b.getCurrentBrain() : null;
        if (typeof n === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(n)) return n;
    } catch (e) { /* brain not loadable */ }
    return 'vant';
}

// The per-brain mutex directory name. Owned HERE so a caller that must
// CLASSIFY a directory name never hardcodes lock's own literal a second time
// (scripts/audit-locks.js law 1: lock paths are built only in this module).
const LOCK_DIR = '.locks';
// The lockfile suffix, owned here so a scanner classifies by the same fact
// the builder appends (never a second literal).
const LOCK_SUFFIX = '.lock';

/**
 * Deterministic lockfile path under the ONE lock root:
 *   models/private/<brain>/.locks/<kind>[__<id>].lock
 *
 * `.locks/` is a brain-root dot-dir: lib/migrations' dropfiles step only
 * sweeps `<brain>/state/`, and lib/brain treats dot-dirs as infrastructure,
 * so this root is invisible to both.
 * @param {string} kind - lock family, e.g. 'state' | 'teams' | 'agents' | 'habitat' | 'market-trade'
 * @param {string|number} [id] - resource id (optional)
 * @param {object} [opts] - { brain } to force a brain name
 */
function pathFor(kind, id, opts = {}) {
    const brain = opts.brain && /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(opts.brain) ? opts.brain : _brainName();
    const raw = (id === undefined || id === null || id === '')
        ? String(kind)
        : String(kind) + '__' + String(id);
    const safe = raw.replace(/[^a-zA-Z0-9._-]/g, '_');
    return path.resolve('models/private', brain, LOCK_DIR, safe + LOCK_SUFFIX);
}

/**
 * Repo-GLOBAL mutex root (pass 111, S5/F12) for resources that are shared
 * across brains and anchored OUTSIDE any brain — auth lockouts
 * (.circuit-auth.json), VAF blocklists (.circuit-vaf.json), and the
 * cross-brain insight feed (models/public/insights.json). Those files live
 * at the repo/models root, so a per-brain lock would split-brain two
 * processes pinned to different brains. Same discipline as pathFor():
 *   models/.locks-global/<kind>[__<id>].lock
 */
function pathForGlobal(kind, id) {
    const raw = (id === undefined || id === null || id === '')
        ? String(kind)
        : String(kind) + '__' + String(id);
    const safe = raw.replace(/[^a-zA-Z0-9._-]/g, '_');
    return path.resolve('models', '.locks-global', safe + LOCK_SUFFIX);
}

/**
 * A lock that must live BESIDE a caller-owned directory — the WAL journal's own
 * `<dir>/wal.lock`, a checkpoint log's `<dir>/.checkpoint.lock`. Those
 * directories are not brain-scoped and may sit outside models/, so neither
 * pathFor() nor pathForGlobal() is the right root; but the FORMULA still
 * belongs here, not in the caller (scripts/audit-locks.js law 1 enumerated
 * three ad-hoc builders that had escaped the canonical module).
 *
 * @param {string} dir - the caller-owned directory (must be non-empty)
 * @param {string} name - lock family, e.g. 'wal' | '.checkpoint'
 */
function pathBeside(dir, name) {
    if (typeof dir !== 'string' || dir.length === 0) {
        // Lazy: ./error is a leaf, but lock.js is required by nearly everything
        // and this path only runs on a caller bug.
        const errors = require('./error');
        throw new errors.VantError('lock.pathBeside: directory required',
            { code: errors.CODES.INPUT_VALIDATION_FAILED });
    }
    const safe = String(name).replace(/[^a-zA-Z0-9._-]/g, '_');
    return path.join(dir, safe + '.lock');
}

module.exports = {
    acquire,
    acquireShared,
    release,
    releaseShared,
    withLock,
    withSharedLock,
    withLockSync,
    mutex,
    pathFor,
    files,       // (vant#640) enumerate this brain's lockfiles (a scanner's seam)
    pathForGlobal,
    pathBeside, // lock BESIDE a caller-owned dir (WAL journal, checkpoint log)
    LOCK_DIR,   // the per-brain mutex dir name (callers classify, never build)
    stats, // (pass 117) observability: acquire/held/unavailable/takeovers/releases/bodies/aborted/hold times
    DEFAULT_STALE_MS,
    DEFAULT_WAIT_MS,
    DEFAULT_GRACE_MS, // (2026-12-04) takeover waits staleMs + grace, not staleMs
    EMPTY_CORRUPT_MS  // (round 32) a zero-byte lock is recoverable after this
};
