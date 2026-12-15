/**
 * Cron (v0.8.6)
 * Task scheduling - fires on triggers/events
 * WITH EVENT EMISSIONS - job lifecycle emits globally
 * Includes: schedule, run, JobWorker
 */

// (Wave A stage 2, pass 193) Private EventEmitter retired: the module
// `_scheduler` emitter (and its on/emit/once/off surface) is GONE — every
// task-lifecycle event rides ONLY the shared bus via _emit() above. The
// module's on/emit exports previously bridged this private emitter; they
// now flow to the shared bus instead (same signatures, one emitter).
const vaf = require('./vaf');
const errors = require('./error');
// (vant#641) The cross-process claim behind a fire. See lib/single-flight.js.
const flight = require('./single-flight');

// ==================== GLOBAL EVENT BRIDGE ====================
let _event = null;
function _emit(event, data) {
    if (!_event) {
        try { _event = require('./event'); } catch (e) { return; }
    }
    if (_event && _event.emit) {
        _event.emit(event, data);
    }
}

const _tasks = new Map();

// QoS rate limiting for task scheduling (max 100 tasks/minute).
//
// `RateLimiter.check()` is ASYNC (lib/qos.js:170): the old
// `if (!_rateLimit.check(id))` tested the returned Promise - always truthy -
// so the documented cap never refused anything (measured: 130 distinct ids
// scheduled, 0 refused). `schedule()` is SYNCHRONOUS by contract (bin/clean.js
// calls it inline; tests/advertised-option-truth.test.js reads cron.status()
// on the very next line; lib/mcp.js awaits whichever shape), so the gate is a
// synchronous sliding window over the same policy rather than an unread
// Promise. The async call sites elsewhere (lib/vant.js, lib/msg.js, lib/zen.js)
// await their limiter instead - see the round-20 notes there.
const SCHEDULE_WINDOW_MS = 60000;
const SCHEDULE_MAX_PER_WINDOW = 100;
const _scheduleHits = [];

function _scheduleGateRefused(now = Date.now()) {
    const cutoff = now - SCHEDULE_WINDOW_MS;
    while (_scheduleHits.length && _scheduleHits[0] <= cutoff) _scheduleHits.shift();
    if (_scheduleHits.length >= SCHEDULE_MAX_PER_WINDOW) return true;
    _scheduleHits.push(now);
    return false;
}

// ==================== JOB WORKER ====================
// (round 51) A background job has a deadline and a bounded memory.
//
// Measured before this: `_process()` awaited `job.handler(payload)` with no
// deadline, so ONE never-resolving handler blocked every later job forever
// (`secondRan:false` 300ms after a second job was added) and `_running` never
// came back down; `_jobs` was never pruned, so 200 completed jobs left 200
// rows in a worker that lives as long as the process (the dreaming worker is
// created once and reused).
//
// The deadline is a RECORD, never a cancellation: a handler still running past
// it is marked failed/timed_out and the queue moves on. 5 minutes, not 60s,
// because the only production caller is dream consolidation (lib/brain.js),
// which legitimately takes minutes on a large brain; a job overrides it with
// `add(name, handler, payload, { timeoutMs })`, and 0 or Infinity means no
// deadline for that job.
const DEFAULT_JOB_TIMEOUT_MS = 5 * 60 * 1000;
const DEFAULT_JOB_RETENTION = 100;

/**
 * JobWorker - Background job processing with queue
 */
class JobWorker {
    constructor(options = {}) {
        const timeoutMs = options.timeoutMs === 0 || options.timeoutMs === Infinity
            ? 0
            : (Number.isFinite(options.timeoutMs) && options.timeoutMs > 0 ? options.timeoutMs : DEFAULT_JOB_TIMEOUT_MS);
        const maxCompleted = Number.isFinite(options.maxCompleted) && options.maxCompleted >= 0
            ? options.maxCompleted
            : DEFAULT_JOB_RETENTION;
        this.options = {
            concurrency: options.concurrency || 1,
            ...options,
            timeoutMs,
            maxCompleted
        };
        this._jobs = [];
        this._running = 0;
        this._pruned = 0;
        this._startTime = Date.now();
    }

    /**
     * Add job to queue
     */
    add(name, handler, payload = {}, options = {}) {
        let timeoutMs = this.options.timeoutMs;
        if (options.timeoutMs !== undefined) {
            timeoutMs = options.timeoutMs === 0 || options.timeoutMs === Infinity
                ? 0
                : (Number.isFinite(options.timeoutMs) && options.timeoutMs > 0 ? options.timeoutMs : 0);
        }
        this._jobs.push({ name, handler, payload, status: 'pending', addedAt: Date.now(), timeoutMs });
        this._process();
        return this;
    }

    /**
     * Process jobs
     */
    async _process() {
        while (this._running < this.options.concurrency && this._jobs.some(j => j.status === 'pending')) {
            const job = this._jobs.find(j => j.status === 'pending');
            if (!job) break;

            job.status = 'running';
            job.startedAt = Date.now();
            this._running++;

            // EVENT: job:started (global)
            _emit('job:started', { name: job.name, payload: job.payload, timestamp: job.startedAt });

            try {
                await this._runJob(job);
            } finally {
                job.finishedAt = Date.now();
                this._running--;
                this._prune();
            }
        }
    }

    /** Await one job with its deadline; settle the row either way. */
    async _runJob(job) {
        const deadline = Number.isFinite(job.timeoutMs) && job.timeoutMs > 0 ? job.timeoutMs : 0;
        try {
            const result = await new Promise((resolve, reject) => {
                let timer = null;
                const settle = (fn) => (value) => {
                    if (timer) { clearTimeout(timer); timer = null; }
                    fn(value);
                };
                if (deadline) {
                    timer = setTimeout(() => {
                        timer = null;
                        const e = new errors.VantError(
                            'Job "' + job.name + '" timed out after ' + deadline + 'ms',
                            { code: 'E_JOB_TIMEOUT', retryable: false });
                        e.timedOut = true;
                        reject(e);
                    }, deadline);
                    // A deadline must never be the only thing keeping the
                    // process alive.
                    if (timer && typeof timer.unref === 'function') timer.unref();
                }
                // `Promise.resolve().then(...)` also contains a handler that
                // throws SYNCHRONOUSLY, and the rejection handler stays attached
                // after a timeout so a late rejection is never unhandled.
                Promise.resolve().then(() => job.handler(job.payload)).then(settle(resolve), settle(reject));
            });
            job.status = 'completed';
            job.result = result;
            // EVENT: job:completed (global)
            _emit('job:completed', { name: job.name, payload: job.payload, timestamp: Date.now() });
        } catch (e) {
            job.status = 'failed';
            job.error = (e && e.message) || String(e);
            job.code = (e && e.code) || null;
            job.timedOut = (e && e.timedOut === true) || job.code === 'E_JOB_TIMEOUT';
            // EVENT: job:failed (global)
            _emit('job:failed', {
                name: job.name, error: job.error, code: job.code,
                timedOut: job.timedOut, timestamp: Date.now()
            });
        }
    }

    /** Keep only the newest `maxCompleted` settled rows; report how many went. */
    _prune() {
        const max = this.options.maxCompleted;
        const settled = this._jobs.filter(j => j.status === 'completed' || j.status === 'failed');
        const excess = settled.length - max;
        if (excess <= 0) return 0;
        const drop = new Set(settled.slice(0, excess));
        this._jobs = this._jobs.filter(j => !drop.has(j));
        this._pruned += excess;
        return excess;
    }

    /**
     * Get job stats
     */
    stats() {
        return {
            total: this._jobs.length,
            pending: this._jobs.filter(j => j.status === 'pending').length,
            running: this._running,
            completed: this._jobs.filter(j => j.status === 'completed').length,
            failed: this._jobs.filter(j => j.status === 'failed').length,
            timedOut: this._jobs.filter(j => j.timedOut === true).length,
            pruned: this._pruned,
            uptime: Date.now() - this._startTime
        };
    }

    getLayerStatus() {
        return { name: 'JobWorker', type: 'cron', enabled: true, state: this.stats() };
    }

    isOperationAllowed(_op) {
        return { allowed: true, layer: 'JobWorker' };
    }
}

// 0.8.6: timers registered with boot's lifecycle (was bare setInterval).
// `schedule` is a marker string when boot owns the timer, a Timeout otherwise.
const _bootTimers = () => { try { return require('./boot'); } catch (e) { return null; } };

// (round 46) A timer FIRE is a run, and it has a brain.
//
// T1 - measured: `_cronTick` called the handler and, on success, touched
// NOTHING: `status()` before and after two ticks was identical ({runs:0,
// nextRun: a past timestamp}) and no task:run/task:completed was emitted. Only
// manual `run()` went through a settle path, so every observer of
// `cron.status()`/`list()` (`vant cron status`, the dashboard, QoS) saw a job
// that had never run with a `nextRun` frozen in the past. A fire is recorded
// here exactly the way `run()` records one (runs + task:run/task:completed on
// success, task:failed on error) and `nextRun` is recomputed from the schedule
// instead of staying at its schedule()-time value.
//
// T2 - measured: a job has no brain identity. Schedule `brainwriter` on
// leakA, switch to leakB, and both fires ran against leakB (fire-time brains
// ['leakB','leakB']) - so scheduleEmbed's storage.recent() and
// scheduleCompute's writes land on whatever brain the user switched to. The
// task now carries the brain it was scheduled ON and fires against it.
//
// `brain.withActiveBrain` cannot wrap this work: it REFUSES an async body
// (E_WITH_ACTIVE_ASYNC, round 26) because an in-process override held across
// an await is the attribution bug it exists to prevent. The honest option left
// is the explicit switch: set the process's ambient brain for the duration and
// restore it in a finally. To keep two jobs on different brains from
// interleaving their ambient switches, every brain-switching fire is
// SERIALISED through `_brainFireChain`; a job already on the current brain
// pays none of this. The residual trade-off is documented rather than hidden:
// while such a fire is in flight, other code in this process reads the job's
// brain as the current one - better than the measured alternative, where the
// job wrote to the user's brain.
let _brainFireChain = Promise.resolve();

/** Resolve the brain a fire must run against: { brain, needsSwitch, missing }. */
function _fireScope(task) {
    const brain = require('./brain');
    const pinned = task.brain || null;
    if (!pinned) return { brain: null, needsSwitch: false, missing: false };
    let found = null;
    try { found = typeof brain.resolveBrainPath === 'function' ? brain.resolveBrainPath(pinned) : null; } catch (e) { found = null; }
    // A job scheduled on a brain that has since been deleted must NOT silently
    // run against the current one (the measured bug) - refuse by name.
    if (!found) return { brain: pinned, needsSwitch: false, missing: true };
    let current = null;
    try { current = brain.currentBrain(); } catch (e) { current = null; }
    return { brain: pinned, needsSwitch: current !== pinned, missing: false };
}

function _fireSucceeded(task, result) {
    const now = Date.now();
    task.runs = (task.runs || 0) + 1;
    task.lastRun = now;
    task.lastOutcome = 'ok';
    task.lastError = null;
    task.nextRun = now + (task.interval || 0);
    _emit('task:run', { id: task.id, result, brain: task.brain || null, timestamp: now });
    _emit('task:completed', { id: task.id, runs: task.runs, outcome: 'ok', brain: task.brain || null, timestamp: now });
    return { id: task.id, result, runs: task.runs };
}

function _fireFailed(task, e) {
    const now = Date.now();
    const message = (e && e.message) || String(e);
    const code = (e && e.code) || null;
    // `runs` is executions that produced an answer, matching run()'s long-
    // standing contract (a refused run is not a run); the failure is visible
    // on its own counter and in lastOutcome/lastError.
    task.failures = (task.failures || 0) + 1;
    task.lastRun = now;
    task.lastOutcome = 'error';
    task.lastError = message;
    task.nextRun = now + (task.interval || 0);
    // (round 55) A bounded command child that hit its deadline is a FAILURE of
    // its own kind: counted, timestamped and named, so "it never finished" is
    // never confused with "it exited non-zero".
    if (e && e.timedOut === true) {
        task.timeouts = (task.timeouts || 0) + 1;
        task.lastTimedOut = now;
    }
    _emit('task:failed', { id: task.id, error: message, code, brain: task.brain || null, timestamp: now });
    return { id: task.id, error: message, code };
}

function _fireRefused(task, message, code) {
    const now = Date.now();
    task.refusals = (task.refusals || 0) + 1;
    task.lastRun = now;
    task.lastOutcome = 'refused';
    task.lastError = message;
    task.lastRefusal = message;
    task.nextRun = now + (task.interval || 0);
    _emit('task:failed', { id: task.id, error: message, code, brain: task.brain || null, timestamp: now });
    return { id: task.id, error: message, code };
}

/**
 * (vant#641) Take the durable claim for one run, or name why it cannot be
 * taken. A throw is a refusal too: running without a claim is the duplicate
 * side effect this exists to stop, so a broken claim store fails CLOSED.
 */
function _claimFor(task, trigger) {
    try {
        return flight.claim(task.id, {
            brain: task.brain,
            trigger,
            ttlMs: task.leaseTtlMs
        });
    } catch (e) {
        return {
            ok: false,
            code: (e && e.code) || flight.E_LEASE_UNAVAILABLE,
            holder: null,
            error: (e && e.message) || String(e)
        };
    }
}

/**
 * (vant#641) A fire that could not take the claim ran NOTHING. Recorded on its
 * own counter (`skips`) and its own skip reason, so a refused run is never
 * mistaken for an execution: `runs`, `lastOutcome` and `failures` keep
 * describing real fires.
 */
function _fireLeased(task, refusal) {
    // (vant#641) A claim that could not be taken because the job's brain is
    // GONE is the round-46 refusal, not a lease skip: say so with the same code
    // and the same refusal counters the scheduler has always used.
    if (refusal && refusal.code === 'E_CRON_BRAIN_MISSING') {
        return _fireRefused(
            task,
            'Cron task "' + task.id + '" is bound to brain "' + task.brain + '", which no longer exists - re-register it against an existing brain',
            'E_CRON_BRAIN_MISSING');
    }
    const now = Date.now();
    const holder = refusal && refusal.holder ? refusal.holder : null;
    task.skips = (task.skips || 0) + 1;
    task.lastSkip = 'leased';
    task.lastSkippedAt = now;
    task.lastLease = holder
        ? { pid: holder.pid, host: holder.host, at: holder.at, expiresAt: holder.expiresAt }
        : null;
    const code = (refusal && refusal.code) || flight.E_LEASED;
    _emit('task:skipped', {
        id: task.id,
        reason: 'leased',
        code,
        holder,
        expiresAt: refusal && refusal.expiresAt ? refusal.expiresAt : null,
        error: refusal && refusal.error ? refusal.error : null,
        brain: task.brain || null,
        timestamp: now
    });
    return {
        id: task.id,
        skipped: true,
        reason: 'leased',
        code,
        holder,
        expiresAt: refusal && refusal.expiresAt ? refusal.expiresAt : null,
        error: refusal && refusal.error ? refusal.error : null
    };
}

/**
 * (round 51) A tick that arrived while the previous one was still running.
 * Recorded on its own counter and its own fields, so a skip is never mistaken
 * for a fire: `lastOutcome` keeps describing the last fire that really ran.
 */
function _fireOverlap(task) {
    const now = Date.now();
    task.overlaps = (task.overlaps || 0) + 1;
    task.lastSkip = 'overlap';
    task.lastSkippedAt = now;
    _emit('task:skipped', {
        id: task.id, reason: 'overlap', overlaps: task.overlaps,
        brain: task.brain || null, timestamp: now
    });
    return { id: task.id, skipped: true, reason: 'overlap', overlaps: task.overlaps };
}

/** Call the handler and settle it; `restore` runs before the outcome is noted. */
function _invoke(task, restore) {
    const done = typeof restore === 'function' ? restore : () => {};
    let out;
    try {
        out = task.handler();
    } catch (e) {
        done();
        return _fireFailed(task, e);
    }
    if (out && typeof out.then === 'function') {
        // A rejecting async handler used to escape as an unhandledRejection
        // (fatal under node's default) and leave the fire unrecorded.
        return Promise.resolve(out).then(
            (result) => { done(); return _fireSucceeded(task, result); },
            (e) => { done(); return _fireFailed(task, e); }
        );
    }
    done();
    return _fireSucceeded(task, out);
}

/** Run a fire with the process's ambient brain set to the job's, then restore. */
function _invokeOnTaskBrain(task) {
    const brain = require('./brain');
    let prev = null;
    try { prev = brain.currentBrain(); } catch (e) { prev = null; }
    if (prev === task.brain) return _invoke(task);
    try {
        brain.currentBrain(task.brain);
    } catch (e) {
        return _fireFailed(task, e);
    }
    const restore = () => {
        if (!prev || prev === task.brain) return;
        try { brain.currentBrain(prev); } catch (e) { /* the brain vanished mid-fire */ }
    };
    return _invoke(task, restore);
}

// A timer must never leak a rejection. Async handlers (scheduleCompute /
// scheduleEmbed, and any caller's handler) rejected straight out of
// setInterval / boot's timer, which is fatal under node's default
// --unhandled-rejections=throw.
function _timerBody(task) {
    const tick = function _cronTick() {
        let scope;
        try {
            scope = _fireScope(task);
        } catch (e) {
            scope = { brain: null, needsSwitch: false, missing: false };
        }

        if (scope.missing) {
            return _fireRefused(
                task,
                'Cron task "' + task.id + '" is bound to brain "' + task.brain + '", which no longer exists - re-register it against an existing brain',
                'E_CRON_BRAIN_MISSING');
        }

        _emit('task:running', {
            id: task.id,
            runs: (task.runs || 0) + 1,
            brain: task.brain || null,
            timestamp: Date.now()
        });

        if (!scope.needsSwitch) return _invoke(task);

        // Serialise brain-switching fires: two jobs on different brains must
        // not interleave their ambient switches (see the T2 note above).
        const run = () => {
            try {
                const again = _fireScope(task);
                if (again.missing) {
                    return _fireRefused(
                        task,
                        'Cron task "' + task.id + '" is bound to brain "' + task.brain + '", which no longer exists - re-register it against an existing brain',
                        'E_CRON_BRAIN_MISSING');
                }
                return _invokeOnTaskBrain(task);
            } catch (e) {
                return _fireFailed(task, e);
            }
        };
        _brainFireChain = _brainFireChain.then(run, run);
        return _brainFireChain;
    };

    // (round 51) One tick at a time. Measured before this: an interval shorter
    // than the handler ran three copies of the same job at once
    // (`maxConcurrent:3`) and `status()` said nothing about it. A tick that
    // arrives while the previous one is still in flight is RECORDED as a skip,
    // never silently dropped.
    return function _cronTickGuarded() {
        if (task.inFlight) return _fireOverlap(task);
        // (vant#641) The brain check comes BEFORE the claim. A claim creates its
        // directory, so claiming first would recreate a brain the operator
        // deleted and turn `E_CRON_BRAIN_MISSING` into a run (measured: that is
        // exactly what the round-46 timer pin caught).
        let scope = null;
        try { scope = _fireScope(task); }
        catch (e) { scope = { brain: null, needsSwitch: false, missing: false }; }
        if (scope.missing) {
            return _fireRefused(
                task,
                'Cron task "' + task.id + '" is bound to brain "' + task.brain + '", which no longer exists - re-register it against an existing brain',
                'E_CRON_BRAIN_MISSING');
        }
        // (vant#638) The grant is graded BEFORE the claim: taking a claim
        // creates its directory, and a job that may not run has no business
        // taking one. A grant that cannot be READ is refused (fail closed) -
        // a broken set is not permission.
        let authority = null;
        try {
            authority = _authorityRefusal(task, Date.now());
        } catch (e) {
            authority = {
                code: errors.CODES.CRON_AUTHORITY_DENIED,
                message: 'Cron task "' + task.id + '" has a grant that could not be read (' +
                    (((e && e.message) || String(e)).slice(0, 200)) + ') - nothing ran'
            };
        }
        if (authority) return _fireAuthorityRefused(task, authority, 'timer');
        task.inFlight = true;
        // (vant#641) `inFlight` is per PROCESS, so two schedulers sharing a
        // brain both passed it and both ran the job. The durable claim is the
        // cross-process half: a fire that cannot take it runs nothing.
        const claim = _claimFor(task, 'timer');
        if (!claim.ok) {
            task.inFlight = false;
            return _fireLeased(task, claim);
        }
        const lease = flight.startHeartbeat(claim);
        const settle = (value) => {
            try { lease.stop(); } finally { flight.release(claim); task.inFlight = false; }
            return value;
        };
        let out;
        try {
            out = tick();
        } catch (e) {
            return settle(_fireFailed(task, e));
        }
        if (out && typeof out.then === 'function') {
            return Promise.resolve(out).then(
                (value) => settle(value),
                (e) => settle(_fireFailed(task, e)));
        }
        return settle(out);
    };
}

function _registerTaskTimer(task) {
    if (!task || !task.interval || task.schedule) return task && task.schedule;
    if (typeof task.handler !== 'function') return null;
    const boot = _bootTimers();
    const timerName = 'cron.' + task.id;
    const body = _timerBody(task);
    if (boot && boot.registerTimer) {
        boot.registerTimer(timerName, body, task.interval);
        task.schedule = timerName;
    } else {
        task.schedule = setInterval(body, task.interval);
    }
    return task.schedule;
}

function _clearTaskTimer(task) {
    if (!task || !task.schedule) return false;
    if (typeof task.schedule === 'string') {
        const boot = _bootTimers();
        if (boot && boot.unregisterTimer) boot.unregisterTimer(task.schedule);
    } else {
        clearInterval(task.schedule);
    }
    task.schedule = null;
    return true;
}

// ==================== SCHEDULED AUTHORITY (vant#638) ====================
//
// A timer is unattended authority. The handler runs LATER, with whatever the
// process holds then, and nobody is present to authorise it - so a job minted
// by a narrow agent could do broader work on a delay (the deputy problem, on a
// timer). Measured before this (probe on 10b3824e): `schedule()` dropped an
// `authority` option on the floor, `status()`/`list()` carried no creator key
// at all, and a job minted by a canRead-only agent still fired after that
// agent's set was emptied (`ran:1, runs:1, lastOutcome:'ok', refusals:0`).
//
// A schedule record now carries WHO minted it, the SET it was granted, the
// CAPABILITY the job needs, and WHEN the grant lapses. Two verdicts use it:
//
//   schedule()  a creator cannot hand a job a capability it does not hold
//               (`E_CRON_AUTHORITY_DENIED`, and nothing is scheduled)
//   a fire      the job cannot exceed its creation-time grant, and a lapsed
//               grant REFUSES (`E_CRON_AUTHORITY_EXPIRED`) - counted on
//               `refusals`, emitted as `task:authority-refused`, and written
//               to the audit ledger as `cron:authority-refused`
//
// The set is the delegation canon (`lib/delegation.js`, #583): `null` is ROOT -
// the operator / the process posture, exactly as before - and an array is an
// explicit set. A fire is graded against the INTERSECTION of the creation-time
// snapshot and the creator's CURRENT set, so a revoked capability stops biting
// after the fact and a widened one never widens the job.
//
// Honest limits, stated rather than hidden:
//   - the verdict grades the JOB's declared capability. The handler's own lib
//     calls are still gated by the process posture and the sandbox: an ambient
//     identity held across an await is the attribution bug
//     `brain.withActiveBrain` refuses (see the T2 note above), so a job is
//     graded at the boundary, not given a per-call capability context.
//   - a record with NO authority block (minted by an older binary, or restored
//     by horcrux) keeps firing as it always did, and `list()` marks it
//     `legacy: true`. Refusing them would stop every backup a stock install
//     already armed, which is not the safe direction.
//   - an operator-minted job (ROOT) carries no default expiry; the operator is
//     the process that owns the timer. An AGENT-minted grant lapses after 30
//     days unless it is renewed, because nobody is watching an agent's job.

/** Default lifetime of a grant minted by a crew agent. */
const AGENT_GRANT_TTL_MS = 30 * 24 * 60 * 60 * 1000;

/** A capability set as an operator reads it. `null` is ROOT, never "none". */
function _capsLabel(caps) {
    if (caps === null || caps === undefined) return 'root (the process posture)';
    return caps.length ? '[' + caps.join(',') + ']' : 'no capabilities';
}

/** Who is minting the job: an explicit name, the current agent, or 'operator'. */
function _creatorId(explicit) {
    if (typeof explicit === 'string' && explicit.trim().length > 0) return explicit.trim().slice(0, 100);
    try {
        const internal = require('./agents/internal');
        const id = internal.getCurrentAgentId();
        if (typeof id === 'string' && id.length > 0) return id.slice(0, 100);
    } catch (e) {
        // No crew registry in this process: the operator, whose limits are the
        // process posture (delegation.capsOf's own rule for an unknown id).
    }
    return 'operator';
}

/**
 * The capability a job needs. An undeclared job runs code, so the honest
 * require is the generic execute power - the same default delegation uses.
 */
function _jobCapability(explicit) {
    if (typeof explicit === 'string' && explicit.trim().length > 0) return explicit.trim().slice(0, 64);
    return require('./delegation').capabilityFor({});
}

/** "30d" -> the epoch ms 30 days from now. A bare integer is already epoch ms. */
function _grantDeadline(spec) {
    if (typeof spec === 'number') return Number.isFinite(spec) ? Math.floor(spec) : null;
    const s = String(spec).trim();
    if (/^\d+$/.test(s)) return parseInt(s, 10);
    const m = s.match(/^(\d+)([smhd])$/i);
    if (!m) return null;
    const n = parseInt(m[1], 10);
    if (!Number.isFinite(n) || n < 1) return null;
    const unit = m[2].toLowerCase();
    const span = unit === 's' ? 1000 : unit === 'm' ? 60000 : unit === 'h' ? 3600000 : 86400000;
    return Date.now() + n * span;
}

/**
 * Turn a deadline request into a number, or refuse typed. `null` means "no
 * deadline", which is only ever the operator's default - an agent-minted grant
 * always gets one.
 */
function _grantExpiry(explicit, creatorKnown) {
    if (explicit === undefined || explicit === null) {
        return creatorKnown ? Date.now() + AGENT_GRANT_TTL_MS : null;
    }
    const at = _grantDeadline(explicit);
    if (!Number.isFinite(at) || at <= Date.now()) {
        throw new errors.VantError(
            'cron: a grant expiry must be a future epoch-ms timestamp or a duration like "30d", got ' +
                JSON.stringify(typeof explicit === 'string' ? explicit.slice(0, 40) : explicit),
            { code: errors.CODES.CRON_AUTHORITY_INVALID, retryable: false,
              details: { expiresAt: typeof explicit === 'string' ? explicit.slice(0, 40) : null } });
    }
    return at;
}

/**
 * The grant a schedule() call is minting. Throws when the creator cannot make
 * it; a malformed capability request is `E_DELEGATION_INPUT_INVALID` from the
 * delegation canon, so there is one vocabulary for a bad set.
 */
function _authorityFor(options = {}) {
    const delegation = require('./delegation');
    const raw = (options.authority && typeof options.authority === 'object' && !Array.isArray(options.authority))
        ? options.authority
        : {};
    const requested = raw.capabilities !== undefined ? raw.capabilities : options.capabilities;
    const explicitCreator = raw.creator !== undefined ? raw.creator : options.creator;
    const named = typeof explicitCreator === 'string' && explicitCreator.trim().length > 0;
    const creator = _creatorId(explicitCreator);
    const who = delegation.capsOf(creator);
    // (vant#638) A caller the door NAMED is not the operator. `capsOf` answers
    // ROOT for an id it does not know - the right rule for "the process
    // posture" that no caller named, and the wrong one for the guest the door
    // verified: it would hand that guest the operator's whole set on a timer.
    // A named creator the registry cannot resolve holds NOTHING, so the
    // attenuation check below refuses the job (E_CRON_AUTHORITY_DENIED) and
    // nothing is armed.
    const base = (named && !who.known) ? [] : who.caps;
    // No request: the creator's own set is the grant. An explicit request is
    // attenuated by the creator, never trusted on its own.
    const caps = (requested === undefined || requested === null)
        ? base
        : delegation.attenuate(base, requested);
    const capability = _jobCapability(raw.capability !== undefined ? raw.capability : options.capability);
    if (!delegation.allows(caps, capability)) {
        throw new errors.VantError(
            'cron: ' + creator + ' holds ' + _capsLabel(caps) + ' and job ' + JSON.stringify(String(options.id || '?')) +
                ' needs ' + capability + ' - a scheduled job cannot be granted a capability its creator does not hold',
            { code: errors.CODES.CRON_AUTHORITY_DENIED, retryable: false,
              details: { creator, capabilities: caps, capability, known: who.known } });
    }
    const expiresAt = _grantExpiry(raw.expiresAt !== undefined ? raw.expiresAt : options.expiresAt, who.known);
    return { creator, known: who.known, capabilities: caps, capability, grantedAt: Date.now(), expiresAt };
}

/**
 * Write a grant or refusal row. Best effort and REPORTED, never thrown from a
 * fire: a refused fire that could not be logged is still refused, and the
 * record says so (`recorded: false`) instead of claiming evidence it lacks.
 */
function _recordAuthority(task, event, row) {
    try {
        const audit = require('./audit');
        if (!audit || typeof audit.log !== 'function') return { recorded: false, code: 'E_AUDIT_UNAVAILABLE' };
        const write = () => { audit.log(event, row); return { recorded: true }; };
        // The row belongs in the brain the JOB belongs to, not whichever brain
        // the process happens to be on when the timer fires. `audit.log` is
        // synchronous, so this body is sync (the async refusal does not apply).
        const brain = require('./brain');
        if (task && task.brain && typeof brain.withActiveBrain === 'function') {
            return brain.withActiveBrain(task.brain, write);
        }
        return write();
    } catch (e) {
        return { recorded: false, code: (e && e.code) || 'E_AUDIT_THROW',
            error: String((e && e.message) || e).slice(0, 200) };
    }
}

/**
 * The fire-time verdict: null when the job may run, or a named refusal. A
 * record with no authority block is a legacy job and answers null (see the
 * section note); everything else is graded against its grant.
 */
function _authorityRefusal(task, now) {
    const auth = task && task.authority;
    if (!auth) return null;
    const at = Number.isFinite(now) ? now : Date.now();
    if (auth.expiresAt !== null && auth.expiresAt !== undefined) {
        if (!Number.isFinite(auth.expiresAt) || at >= auth.expiresAt) {
            const until = Number.isFinite(auth.expiresAt) ? new Date(auth.expiresAt).toISOString() : 'an unreadable deadline';
            return {
                code: errors.CODES.CRON_AUTHORITY_EXPIRED,
                message: 'Cron task "' + task.id + '" was granted by ' + (auth.creator || 'an unnamed creator') +
                    ' until ' + until + ', which has passed - nothing ran; renew it with `vant cron grant ' +
                    task.id + ' --for 30d`'
            };
        }
    }
    const delegation = require('./delegation');
    // A stored set is read TOLERANTLY (a disk that predates this field, or a
    // tampered record, must not become ROOT by accident).
    let caps = auth.capabilities === undefined ? delegation.ROOT : delegation.readCaps(auth.capabilities);
    if (Array.isArray(caps)) {
        // Revocation bites. A creator that is gone leaves the snapshot: a set
        // is never upgraded to ROOT because its owner left the registry.
        const who = delegation.capsOf(auth.creator);
        if (who.known) caps = delegation.attenuate(caps, who.caps);
    }
    const capability = (typeof auth.capability === 'string' && auth.capability.length)
        ? auth.capability
        : 'canExecute';
    if (!delegation.allows(caps, capability)) {
        return {
            code: errors.CODES.CRON_AUTHORITY_DENIED,
            message: 'Cron task "' + task.id + '" needs ' + capability + ' and ' +
                (auth.creator || 'its creator') + ' now holds ' + _capsLabel(caps) + ' - nothing ran'
        };
    }
    return null;
}

/** A refused-by-authority fire: recorded, emitted, then settled as a refusal. */
function _fireAuthorityRefused(task, refusal, trigger) {
    const auth = task.authority || {};
    const recorded = _recordAuthority(task, 'cron:authority-refused', {
        id: task.id,
        trigger: trigger || 'timer',
        code: refusal.code,
        creator: auth.creator || null,
        capabilities: auth.capabilities === undefined ? null : auth.capabilities,
        capability: auth.capability || null,
        expiresAt: auth.expiresAt === undefined ? null : auth.expiresAt,
        brain: task.brain || null
    });
    task.lastAuthorityRefusal = refusal.code;
    task.lastAuthorityRecorded = recorded.recorded === true;
    if (recorded.recorded !== true && recorded.code) task.lastAuthorityAuditError = recorded.code;
    _emit('task:authority-refused', {
        id: task.id, code: refusal.code, trigger: trigger || 'timer',
        creator: auth.creator || null, capability: auth.capability || null,
        brain: task.brain || null, audit: recorded, timestamp: Date.now()
    });
    const out = _fireRefused(task, refusal.message, refusal.code);
    return Object.assign(out, { authority: refusal.code, authorityRecorded: recorded.recorded === true });
}

/** The authority as data, for status()/list() - the operator surface. */
function _authorityView(task) {
    const a = task && task.authority;
    if (!a) {
        return {
            creator: null, known: null, capabilities: null, capability: null,
            grantedAt: null, expiresAt: null, expired: false, legacy: true,
            lastRefusal: (task && task.lastAuthorityRefusal) || null
        };
    }
    return {
        creator: a.creator || null,
        known: a.known === true,
        capabilities: a.capabilities === undefined ? null : a.capabilities,
        capability: a.capability || null,
        grantedAt: a.grantedAt || null,
        expiresAt: a.expiresAt === undefined ? null : a.expiresAt,
        expired: Number.isFinite(a.expiresAt) ? Date.now() >= a.expiresAt : false,
        renewedBy: a.renewedBy || null,
        // Did the GRANT row land? `false` is a fact about the ledger, not
        // permission - the job is armed either way for an operator grant.
        recorded: a.recorded === true,
        auditError: a.auditError || null,
        lastRefusal: task.lastAuthorityRefusal || null,
        // Did the refusal's evidence land? `false` is a fact about the LEDGER,
        // not permission (the fire was refused either way), so it is published
        // instead of being the silent half of "recorded".
        lastRefusalRecorded: typeof task.lastAuthorityRecorded === 'boolean' ? task.lastAuthorityRecorded : null,
        lastRefusalAuditError: task.lastAuthorityAuditError || null,
        legacy: false
    };
}

/** A restored record's grant, read tolerantly and never widened. */
function _authorityFromRecord(raw) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
    const delegation = require('./delegation');
    const creator = (typeof raw.creator === 'string' && raw.creator.length)
        ? raw.creator.slice(0, 100)
        : null;
    if (!creator) return null;
    // An expiry we cannot read is NOT "never": NaN grades as expired in
    // _authorityRefusal, so a tampered record cannot buy itself a free grant.
    let expiresAt = null;
    if (raw.expiresAt !== undefined && raw.expiresAt !== null) {
        expiresAt = Number.isFinite(raw.expiresAt) ? raw.expiresAt : NaN;
    }
    return {
        creator,
        known: raw.known === true,
        capabilities: raw.capabilities === undefined ? delegation.ROOT : delegation.readCaps(raw.capabilities),
        capability: (typeof raw.capability === 'string' && raw.capability.length) ? raw.capability : 'canExecute',
        grantedAt: Number.isFinite(raw.grantedAt) ? raw.grantedAt : null,
        expiresAt
    };
}

/**
 * Schedule task
 */
function schedule(options = {}) {
    // scheduleShell/scheduleJs pass `enabled` through, and cron_schedule advertises it:
    // dropping it here scheduled a task the caller explicitly asked to keep paused.
    const { id, interval, handler, enabled = true } = options;

    // VAF validation
    vaf.check(id, { name: 'task id', minLength: 1, maxLength: 100 });

    // (round 46) The brain this job belongs to, captured NOW rather than read
    // from whatever the process happens to be on when the timer fires.
    let taskBrain = null;
    try {
        const brain = require('./brain');
        taskBrain = options.brain || (typeof brain.currentBrain === 'function' ? brain.currentBrain() : null);
    } catch (e) {
        taskBrain = null;
    }

    // QoS rate limiting (synchronous gate - see SCHEDULE_MAX_PER_WINDOW)
    if (_scheduleGateRefused()) {
        // (round 117) the sliding window is 60s: the oldest hit in it says the wait.
        const hint = Math.max(1, Math.ceil((_scheduleHits[0] + SCHEDULE_WINDOW_MS - Date.now()) / 1000));
        throw new errors.VantError('Rate limit exceeded for task scheduling', { code: errors.CODES.RATE_LIMIT_EXCEEDED, retryable: true, details: { retryAfterSeconds: hint } });
    }

    // Validate interval (if provided)
    if (interval !== undefined) {
        if (typeof interval !== 'number' || interval < 1000 || interval > 86400000) {
            throw new errors.VantError('interval must be 1000-86400000ms (1 day max)', { code: errors.CODES.VAF_INPUT_INVALID, retryable: false });
        }
    }

    if (!id || !handler) {
        throw new errors.VantError('id and handler required', { code: errors.CODES.VAF_INPUT_INVALID, retryable: false });
    }

    // (vant#638) The grant is decided BEFORE the task exists, so a creator that
    // cannot make it leaves no half-made job behind. An agent-minted grant must
    // be auditable: a delegation nobody recorded is the unattended authority
    // this closes, so it refuses instead of arming the timer.
    const authority = _authorityFor(Object.assign({}, options, { id }));
    // Every grant is offered to the ledger; only an AGENT-minted one depends on
    // it. An operator job that cannot be recorded still schedules (the operator
    // is the process that owns the timer, and a ledger hiccup must not stop a
    // backup), but `recorded: false` is published so the gap is visible.
    const grant = _recordAuthority({ brain: taskBrain }, 'cron:grant', {
        id, creator: authority.creator, capabilities: authority.capabilities,
        capability: authority.capability, grantedAt: authority.grantedAt,
        expiresAt: authority.expiresAt, brain: taskBrain
    });
    if (authority.known && grant.recorded !== true) {
        throw new errors.VantError(
            'cron: the grant for ' + id + ' by ' + authority.creator + ' could not be written to the audit ledger (' +
                (grant.code || 'unknown') + ') - an agent-minted timer is not armed without its evidence',
            { code: errors.CODES.CRON_AUTHORITY_UNAUDITED, retryable: false,
              details: { id, creator: authority.creator, audit: grant } });
    }
    authority.recorded = grant.recorded === true;
    if (grant.recorded !== true) authority.auditError = grant.code || 'unknown';

    const task = {
        id,
        interval,
        handler,
        schedule: null,
        nextRun: Date.now() + (interval || 0),
        runs: 0,
        failures: 0,
        brain: taskBrain,
        // (vant#638) Who minted the job, what it was granted, and until when.
        authority,
        // (vant#641) How long one run's claim stays valid without a renewal.
        // A job that outlives it keeps the claim alive by heartbeat; a job
        // whose process dies releases it by expiry.
        leaseTtlMs: Number.isFinite(options.leaseTtlMs) && options.leaseTtlMs > 0
            ? Math.max(flight.MIN_TTL_MS, Math.floor(options.leaseTtlMs))
            : flight.DEFAULT_TTL_MS,
        lastRun: 0,
        lastOutcome: null,
        lastError: null,
        enabled: enabled !== false
    };

    // A paused task must not tick: registering the timer and merely flagging the
    // record would fire a handler the caller asked to keep stopped.
    if (task.enabled) _registerTaskTimer(task);

    _tasks.set(id, task);

    // EVENT: task:scheduled (global)
    _emit('task:scheduled', { id, interval, timestamp: Date.now() });

    return { id, scheduled: !!task.schedule, authority: _authorityView(task) };
}

/**
 * (R4-F1, #194) add(spec, cmd) — the CLI verb bin/cron.js advertised.
 * Accepts interval-style specs only (the lib's own grammar: "60s", "10m",
 * "2h", or a plain ms integer). Cron expressions are still NOT parsed
 * (operations/cron.md is the contract; bin/clean.js's local parseCronToMs
 * bounds its common fixed patterns the same way). The command string runs
 * through child_process per fire.
 */
function add(spec, cmd, options = {}) {
    vaf.check(spec, { name: 'cron spec', type: 'string', minLength: 1, maxLength: 40 });
    vaf.check(cmd, { name: 'cron command', type: 'string', minLength: 1, maxLength: 400 });
    const ms = _specToMs(spec);
    if (!ms) {
        throw new errors.VantError(
            'cron spec must be an interval: "<N>s", "<N>m", "<N>h", or ms integer (cron expressions are not parsed — see docs/operations/cron.md)',
            { code: errors.CODES.VAF_INPUT_INVALID, retryable: false }
        );
    }
    const id = 'cli.' + cmd.replace(/[^a-zA-Z0-9]+/g, '-').slice(0, 40).toLowerCase() + '.' + Date.now().toString(36);
    // (round 51) `cmd.split(' ')` cut a quoted argument in half, and the catch
    // RETURNED `{error}`, so a command that never executed counted as a clean
    // run ({runs:1, failures:0}). The command is now split quote-aware (no
    // shell: `shell:true` would hand the string back to a shell, which is the
    // injection surface this avoids) and a failure THROWS into the settle path.
    const parsed = _splitCommand(cmd);
    if (!parsed.argv) {
        throw new errors.VantError('cron command is not runnable: ' + parsed.reason, { code: errors.CODES.VAF_INPUT_INVALID, retryable: false });
    }
    // (round 55) The command used to run through execFileSync, which BLOCKS the
    // event loop for its whole runtime (up to the 60s exec cap): while a cron
    // command ran, no other timer fired, no lease renewed and no lock released.
    // It now runs through a promisified execFile with the same argv shape and a
    // bounded child, so the fire settles like any other async handler and a
    // hung command cannot hold the in-flight guard forever.
    const timeoutMs = _commandTimeout(options);
    return schedule({ id, interval: ms, handler: () => _runCommand(parsed.argv, timeoutMs) });
}

/** Bound for a cron command child: 60s by default, overridable for tests/ops. */
function _commandTimeout(options) {
    const raw = options && options.timeoutMs;
    if (Number.isFinite(raw) && raw > 0) return Math.min(raw, 600000);
    return 60000;
}

/**
 * Run an argv through child_process.execFile (never a shell) and settle it.
 * Rejects on a non-zero exit, a missing binary, or the timeout - naming which,
 * so `_fireFailed` can record it instead of turning it into a clean run.
 */
function _runCommand(argv, timeoutMs) {
    const { execFile } = require('child_process');
    return new Promise((resolve, reject) => {
        execFile(argv[0], argv.slice(1), {
            encoding: 'utf8',
            timeout: timeoutMs,
            killSignal: 'SIGKILL',
            maxBuffer: 1024 * 1024
        }, (e, stdout, stderr) => {
            const out = String(stdout === undefined || stdout === null ? '' : stdout).slice(0, 400);
            if (!e) return resolve({ out, err: String(stderr || '').slice(0, 400) });
            const timedOut = e.killed === true || e.signal === 'SIGKILL' || e.code === 'ETIMEDOUT';
            const message = timedOut
                ? 'cron command timed out after ' + timeoutMs + 'ms'
                : 'cron command failed: ' + ((e && e.message) || String(e));
            const err = new Error(message);
            if (timedOut) { err.timedOut = true; err.code = 'E_CRON_COMMAND_TIMEOUT'; }
            else if (e && e.code) err.code = e.code;
            err.out = out;
            err.err = String(stderr || '').slice(0, 400);
            reject(err);
        });
    });
}

/**
 * Split a command string into argv without a shell: whitespace separates
 * arguments, single or double quotes group them, and an unterminated quote is
 * refused by name instead of running something the caller did not write.
 * Returns { argv, reason } - argv is null on a refusal.
 */
function _splitCommand(cmd) {
    const out = [];
    let cur = '';
    let quote = null;
    let started = false;
    for (const ch of String(cmd)) {
        if (quote) {
            if (ch === quote) quote = null;
            else cur += ch;
            continue;
        }
        if (ch === '"' || ch === "'") { quote = ch; started = true; continue; }
        if (ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r') {
            if (started) { out.push(cur); cur = ''; started = false; }
            continue;
        }
        cur += ch;
        started = true;
    }
    if (quote) return { argv: null, reason: 'unterminated ' + quote + ' quote' };
    if (started) out.push(cur);
    if (out.length === 0 || !out[0]) return { argv: null, reason: 'no command word' };
    return { argv: out, reason: null };
}

/** Interval-spec resolver for add(): returns ms or null. */
function _specToMs(spec) {
    const s = String(spec).trim();
    const m = s.match(/^(\d+)([smh])$/);
    if (m) {
        const n = parseInt(m[1], 10);
        if (n < 1) return null;
        return m[2] === 's' ? n * 1000 : m[2] === 'm' ? n * 60000 : n * 3600000;
    }
    if (/^\d+$/.test(s)) {
        const n = parseInt(s, 10);
        return n >= 1000 && n <= 86400000 ? n : null;
    }
    return null;
}

/** (R4-F1) remove(id) — the CLI verb bin/cron.js advertised. */
function remove(id) {
    vaf.check(id, { name: 'cron task id', type: 'string', minLength: 1, maxLength: 100 });
    const existed = cancel(id);
    _emit('task:removed', { id, existed, timestamp: Date.now() });
    return existed;
}

/**
 * Cancel task
 */
function cancel(id) {
    const task = _tasks.get(id);
    if (!task) return false;
    _clearTaskTimer(task);
    _tasks.delete(id);
    return true;
}

/**
 * Run task now
 */
function run(id) {
    const task = _tasks.get(id);
    if (!task || !task.enabled) return { error: 'Task not found or disabled', code: 'NOT_FOUND' };

    // A restored job carries no handler (JSON cannot hold a function). Refuse
    // typed instead of handing the caller a raw `task.handler is not a
    // function` TypeError from the call below.
    if (typeof task.handler !== 'function') {
        return {
            id,
            error: 'Task "' + id + '" has no handler in this process (restored from state) - re-register it with schedule()',
            code: 'E_CRON_NO_HANDLER'
        };
    }

    // (vant#638) A manual run takes the same authority verdict a timer fire
    // does - a lapsed grant is lapsed, whoever asks. `vant cron grant <id>`
    // renews it; the refusal names that remedy.
    const authority = _authorityRefusal(task, Date.now());
    if (authority) return _fireAuthorityRefused(task, authority, 'manual');

    // (vant#641) A manual run takes the SAME durable claim a timer fire does.
    // `vant cron run <id>` from a second process used to run the job beside the
    // timer that was already running it.
    const claim = _claimFor(task, 'manual');
    if (!claim.ok) return _fireLeased(task, claim);
    const lease = flight.startHeartbeat(claim);
    const settle = (value) => {
        try { lease.stop(); } finally { flight.release(claim); }
        return value;
    };

    // EVENT: task:running (global)
    _emit('task:running', { id, runs: task.runs + 1, timestamp: Date.now() });

    // (round 51) A manual run settles through the SAME two functions a timer
    // fire does. Before this, `run()` bumped `runs` but left lastRun,
    // lastOutcome, lastError and nextRun untouched, so `vant cron status` said
    // "never ran" after a manual run (`lastRun:0, lastOutcome:null, runs:1`).
    // `runs` still counts only executions that produced an answer (a failure
    // is not a run - the round-26 contract), while the failure gets its own
    // counter, outcome and error.
    try {
        const result = task.handler();
        // A rejecting async handler used to be counted as a SUCCESS while its
        // rejection escaped as an unhandledRejection (fatal under node's
        // default). Stay synchronous for sync handlers; settle the promise for
        // async ones (`await cron.run(id)` works for both).
        if (result && typeof result.then === 'function') {
            return Promise.resolve(result).then(
                (value) => settle(_fireSucceeded(task, value)),
                (e) => settle(_fireFailed(task, e)));
        }
        return settle(_fireSucceeded(task, result));
    } catch (e) {
        return settle(_fireFailed(task, e));
    }
}

/**
 * Get task status
 */
function status(id) {
    const task = _tasks.get(id);
    if (!task) return null;
    // (round 46) A timer fire used to leave every one of these at their
    // schedule()-time values, so "has this job ever run?" was unanswerable.
    return {
        id,
        enabled: task.enabled,
        runs: task.runs,
        failures: task.failures || 0,
        timeouts: task.timeouts || 0,
        refusals: task.refusals || 0,
        overlaps: task.overlaps || 0,
        // (vant#641) A fire skipped because another process held the claim.
        skips: task.skips || 0,
        inFlight: !!task.inFlight,
        // (vant#641) The lease as data, so "who holds this job" is answerable
        // without a lock file hunt. `null` when nobody holds it.
        lease: _leaseView(task),
        leaseTtlMs: task.leaseTtlMs || null,
        lastLease: task.lastLease || null,
        nextRun: task.nextRun,
        interval: task.interval,
        brain: task.brain || null,
        lastRun: task.lastRun || 0,
        lastOutcome: task.lastOutcome || null,
        lastError: task.lastError || null,
        lastTimedOut: task.lastTimedOut || 0,
        lastSkip: task.lastSkip || null,
        // (vant#638) who may fire this job, with what, and until when.
        authority: _authorityView(task)
    };
}

/**
 * List tasks
 */
/** (vant#641) The held claim for a task, read-only, or null. */
function _leaseView(task) {
    let lease = null;
    try { lease = flight.inspect(task.id, { brain: task.brain }); }
    catch (e) { return { held: false, error: e.message }; }
    if (!lease || !lease.held) return null;
    return {
        held: true,
        expired: lease.expired === true,
        holder: lease.holder,
        expiresAt: lease.expiresAt,
        remainingMs: lease.remainingMs,
        error: lease.error || null
    };
}

function list() {
    return Array.from(_tasks.values()).map(t => ({
        id: t.id,
        enabled: t.enabled,
        runs: t.runs,
        overlaps: t.overlaps || 0,
        // (vant#641) acceptance: the lease is visible in `vant cron list`.
        skips: t.skips || 0,
        lease: _leaseView(t),
        brain: t.brain || null,
        lastRun: t.lastRun || 0,
        lastOutcome: t.lastOutcome || null,
        lastSkip: t.lastSkip || null,
        // (vant#638) acceptance: `vant cron list` shows authority and expiry.
        authority: _authorityView(t)
    }));
}

/**
 * Enable/disable
 */
function enable(id, value = true) {
    const task = _tasks.get(id);
    if (!task) return false;
    task.enabled = value !== false;
    // The flag has to reach the clock, or a "disabled" task keeps firing.
    if (task.enabled) _registerTaskTimer(task);
    else _clearTaskTimer(task);
    return true;
}

/**
 * (vant#638) Renew a job's grant: a new expiry, and optionally a NARROWER set.
 *
 * An expiry with no way back is a dead end, and the fire-time refusal names
 * this call as the remedy. Three laws, all of them the delegation canon's:
 *   - a renewal must name WHO made it (`by`), because the row is evidence of
 *     an attended decision rather than another anonymous timer;
 *   - a set can only ever narrow (`attenuate`, never a union), so a renewal is
 *     not a way to widen a job past its creation-time grant;
 *   - the row is written BEFORE the record changes, and a row that cannot be
 *     written rolls the change back (`E_CRON_AUTHORITY_UNAUDITED`).
 *
 * @returns {{id:string, granted:boolean, authority:object, audit:object}} or
 *          `{id, error}` when the job is not in this process.
 */
function grant(id, options = {}) {
    const task = _tasks.get(id);
    if (!task) {
        // Same shape as run(): a job in ANOTHER process is not this one's to
        // renew, and saying so is better than a phantom success.
        return { id, error: 'Task not found in this process: ' + id, code: 'NOT_FOUND' };
    }
    const delegation = require('./delegation');
    const by = (typeof options.by === 'string' && options.by.trim().length)
        ? options.by.trim().slice(0, 100)
        : (typeof process.env.VANT_AGENT === 'string' && process.env.VANT_AGENT.trim().length
            ? process.env.VANT_AGENT.trim().slice(0, 100)
            : null);
    if (!by) {
        throw new errors.VantError(
            'cron: a renewal of "' + id + '" must name who made it (by: "<operator>")',
            { code: errors.CODES.CRON_AUTHORITY_INVALID, retryable: false, details: { id } });
    }

    const before = task.authority || null;
    const creator = before ? before.creator : _creatorId(null);
    const who = delegation.capsOf(creator);
    const currentCaps = before
        ? (before.capabilities === undefined ? delegation.ROOT : delegation.readCaps(before.capabilities))
        : who.caps;
    const requested = options.capabilities !== undefined ? options.capabilities : undefined;
    const caps = requested === undefined ? currentCaps : delegation.attenuate(currentCaps, requested);
    const capability = _jobCapability(options.capability !== undefined ? options.capability : (before && before.capability));
    if (!delegation.allows(caps, capability)) {
        throw new errors.VantError(
            'cron: a renewal cannot widen "' + id + '": the job needs ' + capability + ' and the grant is ' +
                _capsLabel(caps),
            { code: errors.CODES.CRON_AUTHORITY_DENIED, retryable: false,
              details: { id, capabilities: caps, capability } });
    }
    const expiresAt = _grantExpiry(options.expiresAt !== undefined ? options.expiresAt : options.for, true);

    const next = {
        creator,
        known: before ? before.known === true : who.known,
        capabilities: caps,
        capability,
        grantedAt: before && before.grantedAt ? before.grantedAt : Date.now(),
        expiresAt,
        renewedBy: by,
        renewedAt: Date.now()
    };
    task.authority = next;
    const recorded = _recordAuthority(task, 'cron:grant', {
        id, creator, capabilities: caps, capability, grantedAt: next.grantedAt,
        expiresAt, by, renewed: true, brain: task.brain || null
    });
    if (recorded.recorded !== true) {
        task.authority = before;
        throw new errors.VantError(
            'cron: the renewal of "' + id + '" by ' + by + ' could not be written to the audit ledger (' +
                (recorded.code || 'unknown') + ') - the old grant is unchanged',
            { code: errors.CODES.CRON_AUTHORITY_UNAUDITED, retryable: false,
              details: { id, by, audit: recorded } });
    }
    task.lastAuthorityRefusal = null;
    _emit('task:granted', { id, creator, expiresAt, by, timestamp: Date.now() });
    return { id, granted: true, authority: _authorityView(task), audit: recorded };
}

/**
 * NEW: Schedule compute code to run on interval
 * Uses compute.js polyglot FFI for execution
 * Security: Goes through QOS + sandbox checks
 *
 * Usage:
 *   cron.scheduleCompute('add-stats', 'stats += 1', { interval: 60000 })
 *   cron.scheduleCompute('ping-service', 'curl -s https://api.example.com/ping', { interval: 300000, lang: 'bash' })
 */
function scheduleCompute(id, code, options = {}) {
    const { interval = 60000, lang = 'node', enabled = true } = options;

    // Wrap code with compute execution.
    // (round 52) Two defects in one line: `compute.eval` does not exist (the
    // module exports evaluate/invoke/run), so every scheduled compute job threw
    // `compute.eval is not a function` - and the catch RETURNED that as
    // `{error}`, which the settle path recorded as a clean run ({runs:1,
    // failures:0, lastOutcome:'ok'}). Call the real API and let a refusal
    // reject into _fireFailed, the way add() now does.
    const wrappedHandler = async () => {
        const compute = require('./compute');
        return await compute.evaluate(code, { lang });
    };

    // schedule() uses destructured options!
    return schedule({ id, handler: wrappedHandler, interval, enabled });
}

/**
 * NEW: Schedule embed tasks to run on interval
 * Useful for batch vectorizing cache on schedules
 *
 * Usage:
 *   cron.scheduleEmbed('vectorize-cache', { interval: 300000 })
 */
function scheduleEmbed(id, options = {}) {
    const { interval = 60000, enabled = true } = options;

    // (round 52) The catch returned `{error}`, so a provider failure was
    // recorded as a clean run with the failure hidden in the payload. A pass
    // that stopped early is a FAILED fire: reject into _fireFailed, naming how
    // far it got and preserving the provider's own code.
    const wrappedHandler = async () => {
        const embed = require('./embed');
        const storage = require('./storage');

        // Vectorize recent storage entries
        const recent = await storage.recent?.(100) || [];
        const results = [];
        for (const item of recent) {
            const text = item?.content || item?.title || '';
            if (!text) continue;
            try {
                await embed.generate(text);
            } catch (e) {
                const err = new Error('embed vectorize failed after ' + results.length +
                    ' of ' + recent.length + ' item(s)' +
                    (item && item.id ? ' (at ' + item.id + ')' : '') + ': ' +
                    ((e && e.message) || e));
                if (e && e.code) err.code = e.code;
                throw err;
            }
            results.push({ id: item.id, vectorized: true });
        }
        return { vectorized: results.length };
    };

    return schedule({ id, handler: wrappedHandler, interval, enabled });
}

/**
 * Events
 */
function on(event, handler) { _eventLocal().on(event, handler); }
function emit(event, data) { _eventLocal().emit(event, data); }

function _eventLocal() {
    if (!_event) {
        try { _event = require('./event'); } catch (e) { return { on() {}, emit() {}, once() {}, off() {} }; }
    }
    return _event;
}

/**
 * Clean up
 */
function stop() {
    for (const [id] of _tasks) cancel(id);
    _brainFireChain = Promise.resolve();
}

module.exports = {
    schedule, cancel, run, status, list, enable, on, emit, stop,
    // (vant#638) renew a job's grant; the CLI's `vant cron grant`.
    grant,
    // (vant#641) the claim behind a fire, for an operator or another runner
    inspectLease: (id) => {
        const task = _tasks.get(id);
        return flight.inspect(id, { brain: task ? task.brain : null });
    },
    add, remove,  // (R4-F1, #194) the CLI-verb pair bin/cron.js calls
    scheduleCompute,  // NEW: schedule compute code intervals
    scheduleEmbed,    // NEW: schedule vectorization
    once: (event, handler) => _eventLocal().once(event, handler),
    off: (event, handler) => _eventLocal().off(event, handler),
    JobWorker,
    getLayerStatus: () => ({ name: 'Cron', type: 'scheduler', version: require('./version'), enabled: true }),
    isOperationAllowed: () => ({ allowed: true }),
    getStatus: () => ({ enabled: true, tasks: _tasks.size }),

    // Multibrain Stack
    getStackCronJobs,

    // Context Heartbeat
    startContextHeartbeat,
    stopContextHeartbeat,
    gatherState,
    restoreState,
};

// ==================== MULTIBRAIN STACK SUPPORT ====================

/**
 * Get cron jobs from all brains in the stack
 * @returns {Object} Combined cron jobs
 */
function getStackCronJobs() {
    const brain = require('./brain');
    const stack = brain.getStack();
    const results = {
        source: 'stack',
        brains: stack,
        byBrain: {}
    };

    // (round-26) The old loop called pushBrain (a NO-OP for a brain already in
    // the stack) and removeBrain() with no argument (also a no-op), so the
    // active brain never changed and every row was the current process's table
    // - presented as if that brain owned it. Two honest facts now:
    //   1. the brain context really switches (brain.withActiveBrain), and an
    //      absent brain is REFUSED instead of attributed elsewhere;
    //   2. cron's job table is PROCESS-GLOBAL (there is no per-brain cron
    //      store), so a multi-brain stack is marked `shared` and says so -
    //      the single-brain answer is unchanged, byte for byte.
    const shared = stack.length > 1;
    if (shared) {
        results.note = 'cron jobs are process-global: every brain in the stack sees the same table';
    }

    for (const brainName of stack) {
        try {
            const jobs = brain.withActiveBrain(brainName, () => list());
            results.byBrain[brainName] = shared
                ? { jobs: jobs || [], shared: true }
                : { jobs: jobs || [] };
        } catch (e) {
            results.byBrain[brainName] = { error: e.message };
        }
    }

    return results;
}

// ==================== CONTEXT HEARTBEAT ====================

/**
 * Start context heartbeat (keep prompt cache warm)
 * @param {Object} opts - Options
 * @param {number} opts.interval - Interval in ms (default: 4 min)
 * @returns {Object} Scheduled task
 */
function startContextHeartbeat(opts = {}) {
    const interval = opts.interval || (4 * 60 * 1000); // 4 min default

    const handler = async () => {
        try {
            const context = require('./context');
            await context.ping();
            _emit('context:heartbeat', { timestamp: Date.now() });
        } catch (e) {
            // (round 68) Measured: a refused ping emitted `context:error` and
            // then RESOLVED, so the fire recorded `lastOutcome:'ok'`, `runs:1`
            // and `failures:0` - a failed pulse read as a healthy one. The
            // event is for observers; the verdict belongs to the fire.
            _emit('context:error', { error: e.message });
            throw e;
        }
    };

    return schedule({
        id: 'context-heartbeat',
        handler,
        interval,
        enabled: true
    });
}

/**
 * Stop context heartbeat
 * @returns {Object} Result
 */
function stopContextHeartbeat() {
    const task = _tasks.get('context-heartbeat');
    if (task?.schedule) {
        // 0.8.6: schedule may be a boot-registry timer name (string)
        if (typeof task.schedule === 'string') {
            const _bootMod = (() => { try { return require('./boot'); } catch (e) { return null; } })();
            if (_bootMod && _bootMod.unregisterTimer) _bootMod.unregisterTimer(task.schedule);
        } else {
            clearInterval(task.schedule);
        }
        _tasks.delete('context-heartbeat');
        _emit('context:heartbeat:stopped', { timestamp: Date.now() });
    }
    return { stopped: true };
}

// ==================== HORCRUX GATHER/RESTORE ====================
function gatherState() {
    // Serializable records only. A live entry holds the handler FUNCTION and a
    // boot timer NAME; JSON strips both, so the old `Array.from(entries())`
    // gathered jobs that could never fire again.
    const jobs = [];
    for (const [id, t] of _tasks) {
        jobs.push({
            id,
            interval: t.interval,
            enabled: !!t.enabled,
            runs: t.runs || 0,
            failures: t.failures || 0,
            nextRun: t.nextRun || 0,
            brain: t.brain || null,
            lastRun: t.lastRun || 0,
            lastOutcome: t.lastOutcome || null,
            // (vant#638) the grant travels with the record, or a restored job
            // would come back with whatever the restoring process holds.
            authority: t.authority ? {
                creator: t.authority.creator,
                known: t.authority.known === true,
                capabilities: t.authority.capabilities === undefined ? null : t.authority.capabilities,
                capability: t.authority.capability || null,
                grantedAt: t.authority.grantedAt || null,
                expiresAt: t.authority.expiresAt === undefined ? null : t.authority.expiresAt
            } : null,
            handlerless: typeof t.handler !== 'function'
        });
    }
    return { jobs, count: jobs.length, gatheredAt: Date.now() };
}

function restoreState(data) {
    if (!data || !Array.isArray(data.jobs)) {
        return { restored: false, jobs: 0, dormant: 0, reason: 'no jobs payload' };
    }
    // Replacing the roster must also retire the old clocks, or a cleared task
    // keeps ticking its stale record.
    for (const t of _tasks.values()) _clearTaskTimer(t);
    _tasks.clear();

    let dormant = 0;
    for (const entry of data.jobs) {
        // Legacy gather shape was [id, task] pairs; accept both.
        const rec = Array.isArray(entry) ? (entry[1] || {}) : (entry || {});
        const id = Array.isArray(entry) ? entry[0] : rec.id;
        if (!id) continue;

        const handler = typeof rec.handler === 'function' ? rec.handler : null;
        if (!handler) dormant++;

        const task = {
            id,
            interval: rec.interval,
            handler,
            schedule: null,
            nextRun: rec.nextRun || 0,
            runs: rec.runs || 0,
            failures: rec.failures || 0,
            // A restored job keeps the brain it was scheduled on; a record that
            // predates the field inherits the current brain at restore time.
            brain: rec.brain || (() => {
                try { return require('./brain').currentBrain(); } catch (e) { return null; }
            })(),
            lastRun: rec.lastRun || 0,
            lastOutcome: rec.lastOutcome || null,
            // (vant#638) A restored job keeps its grant; a record that predates
            // the field reads as a legacy job (no authority block), which
            // `list()` marks rather than silently granting the restorer's
            // posture. This is the path where an edited record is met.
            authority: _authorityFromRecord(rec.authority),
            // A record with no handler cannot run: restore it DISABLED instead
            // of listing it as enabled with no way to fire.
            enabled: !!rec.enabled && !!handler
        };
        _tasks.set(id, task);
        if (task.enabled) _registerTaskTimer(task);
    }

    return { restored: true, jobs: _tasks.size, dormant };
}
