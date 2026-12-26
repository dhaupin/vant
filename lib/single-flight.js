/**
 * Single flight for scheduled work (vant#641)
 *
 * THE GAP: two processes that share a brain can each hold the same cron job in
 * their own `_tasks` map, and nothing elected a leader or took a claim per
 * run. Both timers fire, both handlers run, and the duplicate side effects are
 * the default outcome in a mesh rather than an edge case. The scheduler's
 * `inFlight` flag is per PROCESS, so it cannot see the other one at all.
 *
 * THE ANSWER: a durable per-job CLAIM, held for a bounded TTL, in the brain's
 * state directory. The claim is created atomically (temp file + hard link, the
 * same arbitration lib/lock.js uses), so exactly one contender wins the link.
 * A second runner is refused with `E_JOB_LEASED` and told who holds the claim
 * and when it expires.
 *
 * A claim left by a dead holder must not wedge the job forever. Every claim
 * carries `expiresAt`; once that passes, a contender takes the claim over by
 * an atomic rename and then READS IT BACK to verify its own token landed. Two
 * takers cannot both win: the rename is atomic, the loser reads the winner's
 * token and backs off. A takeover is recorded in the audit ledger, so "the
 * claim changed hands" is evidence rather than a silent event. A running job
 * renews its own claim by heartbeat, so a long fire is not taken over.
 *
 * DELIBERATE LIMITS:
 *   - the claim coordinates processes that share a brain directory. Two
 *     installs with separate brain directories share no file, so this is not a
 *     mesh-wide election; it is the honest boundary of a file claim.
 *   - the TTL is wall-clock (Date.now), like the scheduler itself. A clock jump
 *     can expire a live claim early; #637's guard is the place that fixes that
 *     class for every caller, not a second clock here.
 *   - a claim whose record cannot be read is treated as expired once its file
 *     is older than the TTL, so a torn claim cannot wedge a job forever. It is
 *     taken over through the same audited path.
 *
 * Shape of one claim file (`<brain>/state/cron-leases/<safe-id>-<digest>.json`):
 *
 *   { version: '1.0', jobId, token, pid, host, agent, at, expiresAt, ttlMs,
 *     trigger, brain }
 */

'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

const VERSION = '1.0';
const DEFAULT_TTL_MS = 60 * 1000;
const MIN_TTL_MS = 50; // a test-scale TTL is allowed; zero and negatives are not
const DIR_NAME = 'cron-leases';
const E_LEASED = 'E_JOB_LEASED';
const E_LEASE_LOST = 'E_LEASE_LOST';
const E_LEASE_UNAVAILABLE = 'E_JOB_LEASE_UNAVAILABLE';

function _ttl(value) {
    const n = Number(value);
    if (!Number.isFinite(n)) return DEFAULT_TTL_MS;
    return Math.max(MIN_TTL_MS, Math.floor(n));
}

function _brainName(opts = {}) {
    if (typeof opts.brain === 'string' && opts.brain.length > 0) return opts.brain;
    try {
        const b = require('./brain');
        const current = typeof b.currentBrain === 'function' ? b.currentBrain() : null;
        if (current) return current;
    } catch (e) { /* no brain module in this context: the default below is honest */ }
    return 'vant';
}

/** The brain directory the claim lives under, resolved the same way the
 * scheduler resolves the brain a job is bound to. A name that does not resolve
 * to an existing dir still gets a path: the claim is a file the caller is about
 * to create, and refusing to name it would make every first fire fail. */
function _brainPath(opts = {}) {
    const name = _brainName(opts);
    try {
        const b = require('./brain');
        const found = typeof b.resolveBrainPath === 'function' ? b.resolveBrainPath(name) : null;
        if (found && found.path) return found.path;
    } catch (e) { /* fall through to the same root the brains use */ }
    return path.resolve('models', 'private', name);
}

/** One file per job id. The digest keeps two ids that sanitize alike apart. */
function _file(jobId, opts = {}) {
    const id = String(jobId);
    const safe = id.replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 80) || 'job';
    let digest = '';
    try { digest = require('./hash').sha256(id).slice(0, 8); }
    catch (e) { digest = ''; }
    return path.join(_brainPath(opts), 'state', DIR_NAME, safe + (digest ? '-' + digest : '') + '.json');
}

function _newToken() {
    try { return crypto.randomUUID(); }
    catch (e) { return crypto.randomBytes(16).toString('hex'); }
}

function _record(jobId, opts, token) {
    const ttlMs = _ttl(opts.ttlMs);
    const now = Date.now();
    return {
        version: VERSION,
        jobId: String(jobId),
        token,
        pid: process.pid,
        host: os.hostname(),
        agent: process.env.VANT_AGENT || null,
        at: now,
        expiresAt: now + ttlMs,
        ttlMs,
        trigger: typeof opts.trigger === 'string' ? opts.trigger : 'timer',
        brain: _brainName(opts)
    };
}

/**
 * Create `file` only if it does not exist, WITH its content: write a unique
 * temp file, then hard-link it into place. The link is the arbitration (EEXIST
 * means a peer won) and a reader never sees a bodyless claim. A filesystem
 * without hard links falls back to an exclusive create, with the close in a
 * finally so a failed write cannot leak the descriptor.
 *
 * @returns {boolean} true when this call created the file
 */
function _createExclusive(file, body) {
    const tmp = file + '.tmp-' + process.pid + '-' + Date.now().toString(36) + '-' +
        crypto.randomBytes(4).toString('hex');
    let fd = null;
    try {
        fd = fs.openSync(tmp, 'wx', 0o600);
        try {
            fs.writeSync(fd, body);
            // No fsync: a claim is a LEASE with a TTL, not evidence. A record
            // lost to a crash is recovered by the same expiry that handles a
            // dead holder, and the scheduler's fire path must not pay a disk
            // flush per tick (measured on a 200ms-bounded command job: the
            // extra flush moved its settle past a pin's sample window).
        } finally {
            try { fs.closeSync(fd); } catch (e) { /* closed */ }
            fd = null;
        }
        try {
            fs.linkSync(tmp, file);
            return true;
        } catch (e) {
            if (e.code === 'EEXIST') return false;
            if (e.code !== 'EPERM' && e.code !== 'EXDEV' &&
                e.code !== 'ENOTSUP' && e.code !== 'EOPNOTSUPP') throw e;
            let fdx = null;
            try {
                fdx = fs.openSync(file, 'wx', 0o600);
                fs.writeSync(fdx, body);
                return true;
            } catch (e2) {
                if (e2.code === 'EEXIST') return false;
                throw e2;
            } finally {
                if (fdx !== null) { try { fs.closeSync(fdx); } catch (e3) { /* closed */ } }
            }
        }
    } finally {
        if (fd !== null) { try { fs.closeSync(fd); } catch (e) { /* closed */ } }
        try { fs.unlinkSync(tmp); } catch (e) { /* never created or already gone */ }
    }
}

/** Replace `file` atomically with `body` (write temp, rename over). */
function _replace(file, body) {
    const tmp = file + '.take-' + process.pid + '-' + Date.now().toString(36) + '-' +
        crypto.randomBytes(4).toString('hex');
    let fd = null;
    try {
        fd = fs.openSync(tmp, 'wx', 0o600);
        try {
            fs.writeSync(fd, body);
            // No fsync here either: see _createExclusive.
        } finally {
            try { fs.closeSync(fd); } catch (e) { /* closed */ }
            fd = null;
        }
        fs.renameSync(tmp, file);
    } finally {
        if (fd !== null) { try { fs.closeSync(fd); } catch (e) { /* closed */ } }
        try { fs.unlinkSync(tmp); } catch (e) { /* renamed away */ }
    }
}

/**
 * Read one claim file. Answers the record and, when the bytes cannot be used,
 * the reason. A missing file is not an error.
 * @returns {{record: object|null, error: string|null, mtimeMs: number|null, exists: boolean}}
 */
function _readFile(file) {
    let raw;
    try { raw = fs.readFileSync(file, 'utf8'); }
    catch (e) {
        if (e.code === 'ENOENT') return { record: null, error: null, mtimeMs: null, exists: false };
        return { record: null, error: e.message, mtimeMs: null, exists: true };
    }
    let mtimeMs = null;
    try { mtimeMs = fs.statSync(file).mtimeMs; } catch (e) { mtimeMs = null; }
    try {
        const parsed = JSON.parse(raw);
        if (!parsed || typeof parsed !== 'object' || !parsed.token) {
            return { record: null, error: 'claim has no token', mtimeMs, exists: true };
        }
        return { record: parsed, error: null, mtimeMs, exists: true };
    } catch (e) {
        return { record: null, error: 'claim is not JSON: ' + e.message, mtimeMs, exists: true };
    }
}

/** The holder facts a refusal may name. Never the token: a token is a secret. */
function _holder(record) {
    if (!record) return null;
    return {
        pid: Number.isFinite(record.pid) ? record.pid : null,
        host: record.host || null,
        agent: record.agent || null,
        at: Number.isFinite(record.at) ? record.at : null,
        expiresAt: Number.isFinite(record.expiresAt) ? record.expiresAt : null,
        trigger: record.trigger || null
    };
}

function _leased(record, now, extra = {}) {
    const expiresAt = record && Number.isFinite(record.expiresAt) ? record.expiresAt : null;
    return Object.assign({
        ok: false,
        code: E_LEASED,
        holder: _holder(record),
        expiresAt,
        remainingMs: expiresAt ? Math.max(0, expiresAt - now) : null
    }, extra);
}

/** The lock beside one claim, built through lib/lock's sanctioned builder. */
function _claimLockPath(file) {
    const base = path.basename(file).replace(/\.json$/, '');
    return require('./lock').pathBeside(path.dirname(file), base + '.take');
}

/**
 * Serialize claim mutations (takeover, renewal, release) across processes.
 * Creation stays an atomic hard-link CAS. The check-then-replace paths are
 * read-modify-write: two unguarded takers could both rename and both read
 * back their own token, and a release/renew could clobber a peer's fresh
 * claim. One short lock (never held across job work) closes that window.
 * Answers the lock-refusal object when the lock cannot be taken.
 */
const _claimLocksHeld = new Set();

function _withClaimLock(file, fn) {
    const lockPath = _claimLockPath(file);
    // A same-process caller must not re-enter a claim lock the current stack
    // already holds: the file lock alone is not enough when two timers share
    // one process, and re-entering would let both rename and both read back
    // their own token. Fail closed instead; a peer process blocks on the file
    // lock through withLockSync as before.
    if (_claimLocksHeld.has(lockPath)) {
        return {
            ok: false, code: E_LEASE_UNAVAILABLE, holder: null, path: file,
            error: 'claim lock unavailable (held in this process)'
        };
    }
    _claimLocksHeld.add(lockPath);
    try {
        const r = require('./lock').withLockSync(lockPath, fn, {
            waitMs: 500, staleMs: 1000, graceMs: 500
        });
        if (r && r.ok === false && r.aborted) {
            return {
                ok: false, code: E_LEASE_UNAVAILABLE, holder: null, path: file,
                error: 'claim lock unavailable (' + (r.reason || 'held') + ')'
            };
        }
        return r;
    } catch (e) {
        return {
            ok: false, code: E_LEASE_UNAVAILABLE, holder: null, path: file,
            error: 'claim lock failed: ' + (e && e.message ? e.message : String(e))
        };
    } finally {
        _claimLocksHeld.delete(lockPath);
    }
}

/**
 * Take the claim for one job.
 *
 * @param {string} jobId
 * @param {{brain?: string, ttlMs?: number, trigger?: string}} [opts]
 * @returns {{ok: true, token, expiresAt, ttlMs, kind: 'acquired'|'takeover',
 *            path, previous?: object|null, audited?: boolean, auditError?: string|null}
 *          | {ok: false, code: 'E_JOB_LEASED'|'E_JOB_LEASE_UNAVAILABLE',
 *             holder, expiresAt, remainingMs, error?}}
 */
function claim(jobId, opts = {}) {
    const file = _file(jobId, opts);
    // (vant#641, round-46 interaction) A claim CREATES its directory, so taking
    // one for a job bound to a deleted brain would recreate that brain and turn
    // the scheduler's `E_CRON_BRAIN_MISSING` refusal into a run against a brain
    // the operator deleted. A named brain that does not resolve is refused
    // BEFORE the directory is made.
    if (opts.brain) {
        let resolved = true;
        try {
            const b = require('./brain');
            if (typeof b.resolveBrainPath === 'function') resolved = !!b.resolveBrainPath(opts.brain);
        } catch (e) { resolved = true; /* no brain module here: nothing to protect */ }
        if (!resolved) {
            return {
                ok: false,
                code: 'E_CRON_BRAIN_MISSING',
                holder: null,
                brain: opts.brain,
                error: 'brain "' + opts.brain + '" does not exist, so the job has no state directory to hold a claim',
                path: file
            };
        }
    }
    try {
        fs.mkdirSync(path.dirname(file), { recursive: true });
    } catch (e) {
        return {
            ok: false,
            code: E_LEASE_UNAVAILABLE,
            holder: null,
            error: 'claim directory is unusable: ' + e.message,
            path: file
        };
    }

    const token = _newToken();
    const record = _record(jobId, opts, token);
    let created;
    try {
        created = _createExclusive(file, JSON.stringify(record, null, 2));
    } catch (e) {
        return { ok: false, code: E_LEASE_UNAVAILABLE, holder: null, error: e.message, path: file };
    }
    if (created) {
        return {
            ok: true, token, kind: 'acquired', path: file,
            expiresAt: record.expiresAt, ttlMs: record.ttlMs
        };
    }

    // A created=false means a claim file was present. Everything below is a
    // read-check-replace over that file: serialize it across processes so two
    // expired-claim takers cannot both rename and both read back their own
    // token (measured: both returned ok under a widened window).
    return _withClaimLock(file, () => {
        const now = Date.now();
        const current = _readFile(file);
        // A live claim refuses. A claim whose record cannot be read is not
        // honour-able, but it is not free either: its file age is the only
        // clock it has, so it blocks until a TTL has passed, then is taken over
        // like an expired one. Taking it immediately would let a torn write
        // free the job.
        if (current.record) {
            if (Number.isFinite(current.record.expiresAt) && current.record.expiresAt > now) {
                return _leased(current.record, now, { path: file });
            }
        } else if (current.exists) {
            const age = current.mtimeMs === null ? null : now - current.mtimeMs;
            const ttl = _ttl(opts.ttlMs);
            if (age !== null && age < ttl) {
                return _leased(null, now, { path: file, error: current.error || 'claim unreadable' });
            }
        }

        const takeover = _record(jobId, opts, token);
        if (!current.exists) {
            // The old claim vanished before we got the lock. Creation is still
            // the atomic hard-link CAS: a fresh claimant may race us, and the
            // loser answers leased from the winner's record.
            let won = false;
            try { won = _createExclusive(file, JSON.stringify(takeover, null, 2)); }
            catch (e) {
                return { ok: false, code: E_LEASE_UNAVAILABLE, holder: null, error: e.message, path: file };
            }
            if (won) {
                return {
                    ok: true, token, kind: 'acquired', path: file,
                    expiresAt: takeover.expiresAt, ttlMs: takeover.ttlMs
                };
            }
            const again = _readFile(file);
            return _leased(again.record, Date.now(), {
                path: file,
                error: again.record ? null : (again.error || 'claim was replaced by a peer')
            });
        }

        // EXPIRED (or unreadable past its TTL): take it over under the lock,
        // then verify the token that actually landed. Only one contender is
        // inside this section at a time, so a peer cannot replace the file
        // after our read-back and also return ok.
        try {
            _replace(file, JSON.stringify(takeover, null, 2));
        } catch (e) {
            return { ok: false, code: E_LEASE_UNAVAILABLE, holder: _holder(current.record), error: e.message, path: file };
        }
        const back = _readFile(file);
        if (!back.record || back.record.token !== token) {
            return _leased(back.record, Date.now(), {
                path: file,
                error: back.record ? null : (back.error || 'claim was replaced by a peer')
            });
        }

        // The takeover is EVIDENCE, so it goes to the audit ledger. A ledger
        // that refuses the row does not undo the takeover (the claim is already
        // ours and the job must run once), but the failure is reported rather
        // than dropped.
        let audited = false;
        let auditError = null;
        try {
            const audit = require('./audit');
            audit.log('cron:lease:takeover', {
                jobId: String(jobId),
                reason: current.record ? 'expired' : 'unreadable',
                previous: _holder(current.record),
                previousReadable: !!current.record,
                holder: { pid: takeover.pid, host: takeover.host, agent: takeover.agent },
                expiresAt: takeover.expiresAt,
                trigger: takeover.trigger
            });
            audited = true;
        } catch (e) {
            auditError = e && e.message ? e.message : String(e);
            try {
                require('./event').emit('cron:lease:takeover-unaudited', {
                    jobId: String(jobId), error: auditError, timestamp: Date.now()
                });
            } catch (e2) { /* the bus never blocks a take-over */ }
        }

        return {
            ok: true,
            token,
            kind: 'takeover',
            path: file,
            expiresAt: takeover.expiresAt,
            ttlMs: takeover.ttlMs,
            previous: _holder(current.record),
            audited,
            auditError
        };
    });
}

/**
 * Extend a claim this process holds. Answers `E_LEASE_LOST` when the file has
 * moved on (a peer took over, or we released it), so a long fire can stop
 * believing it still owns the job.
 */
function renew(claim, opts = {}) {
    if (!claim || !claim.ok || !claim.path || !claim.token) {
        return { ok: false, code: E_LEASE_LOST, error: 'no claim to renew' };
    }
    const res = _withClaimLock(claim.path, () => {
        const current = _readFile(claim.path);
        if (!current.record || current.record.token !== claim.token) {
            return { ok: false, code: E_LEASE_LOST, error: 'claim is no longer ours', holder: _holder(current.record) };
        }
        const ttlMs = _ttl(opts.ttlMs !== undefined ? opts.ttlMs : current.record.ttlMs);
        const next = Object.assign({}, current.record, {
            expiresAt: Date.now() + ttlMs,
            renewedAt: Date.now(),
            ttlMs
        });
        try {
            _replace(claim.path, JSON.stringify(next, null, 2));
        } catch (e) {
            return { ok: false, code: E_LEASE_LOST, error: e.message };
        }
        const back = _readFile(claim.path);
        if (!back.record || back.record.token !== claim.token) {
            return { ok: false, code: E_LEASE_LOST, error: 'claim was taken over during renewal' };
        }
        return { ok: true, expiresAt: next.expiresAt, ttlMs };
    });
    if (res && res.code === E_LEASE_UNAVAILABLE) {
        return { ok: false, code: E_LEASE_LOST, error: res.error || 'claim lock unavailable' };
    }
    return res;
}

/** Drop the claim, but ONLY when the file still carries our token: deleting by
 * path alone would release a peer's claim after a takeover. */
function release(claim) {
    if (!claim || !claim.ok || !claim.path || !claim.token) return false;
    const res = _withClaimLock(claim.path, () => {
        const current = _readFile(claim.path);
        if (!current.record || current.record.token !== claim.token) return false;
        try { fs.unlinkSync(claim.path); return true; }
        catch (e) { return e.code === 'ENOENT'; }
    });
    return res === true;
}

/**
 * What the claim file says right now, read-only. Used by `cron.status()` and
 * `cron.list()` so the lease is visible, and by an operator who asks who holds
 * a job.
 * @returns {{held: boolean, expired: boolean, holder, expiresAt, path,
 *            remainingMs, error}}
 */
function inspect(jobId, opts = {}) {
    const file = _file(jobId, opts);
    const current = _readFile(file);
    const now = Date.now();
    if (!current.exists) {
        return { held: false, expired: false, holder: null, expiresAt: null, path: file, remainingMs: null, error: null };
    }
    const expiresAt = current.record && Number.isFinite(current.record.expiresAt) ? current.record.expiresAt : null;
    const expired = expiresAt === null ? true : expiresAt <= now;
    return {
        held: true,
        expired,
        holder: _holder(current.record),
        expiresAt,
        path: file,
        remainingMs: expiresAt === null ? null : Math.max(0, expiresAt - now),
        error: current.error || null
    };
}

/**
 * Keep a held claim alive while its job runs. The interval is half the TTL
 * (bounded to 30s) and unref'd, so a heartbeat never keeps a process alive.
 * `lost` reports the first renewal that failed; the caller can stop work.
 */
function startHeartbeat(claim, opts = {}) {
    const ttlMs = _ttl(opts.ttlMs !== undefined ? opts.ttlMs : (claim && claim.ttlMs));
    const everyMs = Math.max(25, Math.min(Math.floor(ttlMs / 2), 30000));
    let lost = null;
    const tick = () => {
        const res = renew(claim, { ttlMs });
        if (!res.ok) {
            lost = res;
            if (timer) clearInterval(timer);
        }
        return res;
    };
    const timer = setInterval(tick, everyMs);
    if (timer && typeof timer.unref === 'function') timer.unref();
    return {
        everyMs,
        renew: tick,
        stop() { if (timer) clearInterval(timer); },
        get lost() { return lost; },
        get alive() { return lost === null; }
    };
}

module.exports = {
    claim,
    renew,
    release,
    inspect,
    startHeartbeat,
    DEFAULT_TTL_MS,
    MIN_TTL_MS,
    DIR_NAME,
    E_LEASED,
    E_LEASE_LOST,
    E_LEASE_UNAVAILABLE
};
