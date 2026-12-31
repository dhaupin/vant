/**
 * Health - Express health check endpoint (v0.8.6)
 * WITH EVENT EMISSIONS - health checks emit globally
 *
 * Usage:
 *   const health = require('./health');
 *   health.start(3468);
 *
 * Endpoints:
 *   GET /health - Basic health check
 *   GET /health/ready - Readiness probe
 *   GET /health/live - Liveness probe
 */

const errors = require('./error');

// ==================== EVENT SYSTEM ====================
let _event = null;
function _emit(event, data) {
    if (!_event) {
        try { _event = require('./event'); } catch (e) { return; }
    }
    if (_event && _event.emit) {
        _event.emit(event, data);
    }
}

// Lazy-load express (optional - returns null if not installed)
let _express = null;
function _getExpress() {
    if (!_express) {
        try { _express = require('express'); }
        catch (e) { _express = null; }
    }
    return _express;
}

const _os = require('os');
// (wave-2 health doors) `vaf` was required only for the port check below, and
// `vaf.check` has no numeric type — see that call site.
const network = require('./network');
const fs = require('fs');
const pipeline = require('./pipeline');

// (pass 179) runChecks() called a non-existent _checkRead() — every call
// crashed with a ReferenceError (dentz: the sandbox read-gate helper was
// removed during a prior refactor but the call site survived). Restored
// here as a coded denial.
// (r62) Routed through the shared gate.js helper — the one policy owner.
// The restored probe lazy-required './sandbox' inside a try/catch, so a
// sandbox module that failed to load (or resolved to a partial/foreign
// export with no usable verdict) was read as "no sandbox in this process"
// and the health read check allowed. gate.js refuses for that state by name
// and still allows the untouched default stub (the documented standalone
// posture).
function _checkRead() {
    const gate = require('./gate');
    const verdict = gate.checkCapability('canRead', { scope: 'health' });
    if (!verdict.allowed) {
        throw new errors.VantError('Read permission required for health checks' + gate.refusalDetail(verdict), { code: errors.CODES.STORAGE_READ_DENIED, retryable: false });
    }
}

// (health lane, 2026-12-04) THE LISTEN CALLBACK CALLED `audit` WITH NO BINDING.
// `start()`'s success path ran `audit.info(...)` and this file never required
// lib/audit, so every successful bind threw a ReferenceError inside the listen
// callback: the promise never settled and the process took the throw instead of
// answering a healthcheck. The audit line is a courtesy on this path - failing
// to write it must never take the listener down - so it is attempted through a
// guard that warns once.
let _auditWarned = false;
function _auditInfo(line) {
    try {
        require('./audit').info(line);
    } catch (e) {
        if (!_auditWarned) {
            _auditWarned = true;
            try { console.error('[health] audit unavailable: ' + e.message); } catch (e2) { /* no console */ }
        }
    }
}

let server = null;

/**
 * Start health server
 * @param {number} port - Port (default: VANT_HEALTH_PORT or 3468)
 * @param {object} options - Additional options
 */
function start(port, options = {}) {
    // (pass 179 Wave B) port routes through the config registry (health.port)
    if (port === undefined || port === null) port = require('./config').healthPort();
    // (wave-2 health doors) This was `vaf.check(port, {type: 'number', ...})`,
    // and lib/vaf.js's validator switch has NO `number` case: every start()
    // died with `VantError: Unknown type: number` before reaching the express
    // lookup below. The numeric range is checked here instead of teaching vaf
    // a type in a health-door lane.
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
        // (backbone gate) lib/ may not throw a RAW Error: a typed verdict is
        // the house shape, and the raw-throw scan fails the wall otherwise.
        throw new errors.VantError('lib/health: port must be an integer in 1..65535 (got ' + port + ')',
            { code: 'HEALTH_PORT_INVALID', retryable: false });
    }
    // (wave-2 health doors) `express` was a BARE identifier: _getExpress()
    // existed but this line called `express()`, so start() threw
    // `ReferenceError: express is not defined` on every install that got this
    // far (express is not a dependency). A door is either the real app or an
    // explicit refusal - never a ReferenceError that looks like a live probe.
    const express = _getExpress();
    if (typeof express !== 'function') {
        throw new errors.VantError('lib/health: the express health app is unavailable (express is not installed). Use lib/server.js GET /health?deep=1 for the shared verdict.',
            { code: 'HEALTH_EXPRESS_UNAVAILABLE', retryable: false });
    }
    const app = express();
    app.disable('x-powered-by');

    // Basic health - am I alive?
    app.get('/health', (req, res) => {
        res.json({
            status: 'ok',
            timestamp: new Date().toISOString(),
            uptime: process.uptime(),
            version: require('../package.json').version
        });
    });

    // Readiness - can I serve requests?
    app.get('/health/ready', async (req, res) => {
        // (wave-2 health doors) The aggregate is the SHARED verdict. This
        // route used to reduce its OWN probe list (`every(c => c.status ===
        // 'ok')`), so a diverged brain answered 200 "ready" while
        // `vant health --json` exited 1 on the same tree - two opinions, one
        // install. `checks` keeps its old shape; `verdict` is additive.
        const r = await readinessVerdict();
        res.status(r.ready ? 200 : 503).json({
            status: r.ready ? 'ready' : 'not_ready',
            checks: r.probes,
            verdict: {
                status: r.verdict.status,
                exitCode: r.verdict.exitCode,
                fails: r.verdict.fails,
                warns: r.verdict.warns,
                unknowns: r.verdict.unknowns
            },
            health: r.health
                ? { status: r.health.status, exitCode: r.health.exitCode, brainPath: r.health.brainPath }
                : { error: r.healthError },
            timestamp: new Date().toISOString()
        });
    });

    // Liveness - do you need to restart me?
    app.get('/health/live', (req, res) => {
        // Check if we're not stuck in a loop
        const memUsage = process.memoryUsage();
        const heapUsedMB = Math.round(memUsage.heapUsed / 1024 / 1024);

        // Restart if using > 1GB heap (likely memory leak)
        if (heapUsedMB > 1024) {
            res.status(503).json({
                status: 'restart',
                reason: 'high_memory',
                heap_mb: heapUsedMB
            });
        } else {
            res.json({
                status: 'alive',
                heap_mb: heapUsedMB,
                timestamp: new Date().toISOString()
            });
        }
    });

    // Metrics endpoint
    if (options.metrics) {
        app.get('/metrics', (req, res) => {
            const mem = process.memoryUsage();
            const cpu = process.cpuUsage();

            res.set('Content-Type', 'text/plain');
            res.send(`
vant_heap_used_bytes ${mem.heapUsed}
vant_heap_total_bytes ${mem.heapTotal}
vant_rss_bytes ${mem.rss}
vant_cpu_user_ms ${cpu.user}
vant_cpu_system_ms ${cpu.system}
vant_uptime_seconds ${process.uptime()}
`.trim());
        });
    }

    // Systems endpoint - use centralized system.js (DRY)
    app.get('/systems', (req, res) => {
        const system = require('./system');
        res.json(system.status());
    });

    // Start server
    // (pass 127) Bind was missing entirely, so this was the one Vant
    // listener defaulting to 0.0.0.0 (exposed on every interface). Bind
    // like the others: loopback unless explicitly widened.
    const healthBind = process.env.VANT_HEALTH_BIND || '127.0.0.1';
    return new Promise((resolve, reject) => {
        server = app.listen(port, healthBind, () => {
            _auditInfo(`[Health] Server listening on ${healthBind}:${port}`);

            // EVENT: health server started
            _emit('health:started', { port, timestamp: Date.now() });

            resolve({ app, server });
        });
        server.on('error', reject);
    });
}

/** Every probe's default budget. A probe that has not answered by then is
 *  `unknown`, not `ok` - the issue's whole point (vant#609): a green light
 *  that cannot go red trains the operator to trust it. */
const DEFAULT_PROBE_DEADLINE_MS = 5000;

/**
 * Run ONE probe under a deadline (vant#609).
 *
 * Three ways a probe fails to answer, and all three are `unknown`:
 *   - it never settles (a hang)      -> the timer fires first
 *   - it throws past its own catch   -> the rejection path
 *   - it resolves without a row      -> the shape check
 *
 * A probe that answers "I cannot reach GitHub" or "this node cannot measure
 * disk" still ANSWERS: those stay `warn`, which the existing pins grade
 * (health-truth H2). Only silence is unknown.
 *
 * @param {string} name
 * @param {Function} run  () => row | Promise<row>
 * @param {number} ms
 * @returns {Promise<{name: string, status: string, message?: string}>}
 */
function _withDeadline(name, run, ms) {
    return new Promise((resolve) => {
        let settled = false;
        const finish = (row) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            resolve(row);
        };
        const timer = setTimeout(() => {
            finish({ name, status: 'unknown', message: 'probe did not answer within ' + ms + 'ms' });
        }, ms);
        // NOT unref'd: a hung probe leaves this promise (and the caller) waiting
        // on the timer, and an unref'd timer lets Node drain the loop and exit
        // with NO verdict - the exact silence this deadline exists to name.
        // The timer is cleared the moment the probe answers.
        Promise.resolve()
            .then(run)
            .then((row) => finish(row && row.name
                ? row
                : { name, status: 'unknown', message: 'probe answered no row' }),
            (e) => finish({ name, status: 'unknown', message: 'probe failed: ' + (e && e.message ? e.message : String(e)) }));
    });
}

/**
 * The live process probes, as `{name, run}` pairs. `options.probes` replaces
 * the list (the pins use it so a hang costs a millisecond, not a network call).
 *
 * @param {object} [options] { probes }
 * @returns {Array<{name: string, run: Function}>}
 */
function _probes(options = {}) {
    if (Array.isArray(options.probes)) return options.probes;
    return [
        { name: 'github', run: async () => {
            // Check GitHub connectivity. A refusal or an offline host is an
            // ANSWER ("not reachable"), not silence: it stays a warn.
            try {
                await network.fetchJson('https://api.github.com', { timeout: 5000 });
                return { name: 'github', status: 'ok' };
            } catch (e) {
                return { name: 'github', status: 'warn', message: e.message };
            }
        } },
        { name: 'vaf-blocks', run: () => {
            // (round 349, T1071) The refusal names `vant vaf unblock <ip>`, and
            // health - the operator's first stop - could not name the address it
            // was refusing. A live block is a WARN with the address and the wait;
            // an unreadable store is `unknown`, never `ok` (round 74).
            try {
                const vafMod = require('./vaf');
                const list = typeof vafMod.blockedList === 'function' ? vafMod.blockedList() : [];
                if (!list.length) return { name: 'vaf-blocks', status: 'ok', blocked: 0 };
                return {
                    name: 'vaf-blocks',
                    status: 'warn',
                    blocked: list.length,
                    addresses: list.map((b) => b.ip),
                    message: list.map((b) => b.ip + ' for ' + b.secondsLeft + 's (' + b.reason + ')').join('; ')
                        + ' - lift with `vant vaf unblock <ip>`'
                };
            } catch (e) {
                return { name: 'vaf-blocks', status: 'unknown', message: 'block state unreadable: ' + e.message };
            }
        } },
        { name: 'disk', run: () => {
            // (health lane) A probe that CANNOT RUN used to push no row at all:
            // on a node without fs.statfsSync (or when the call threw) the disk
            // check simply vanished from the list, and the readiness aggregate
            // then had one fewer row - an unmeasured fact reading as nothing to
            // report. Every branch pushes a row now, and an unmeasurable disk is
            // a named warn.
            try {
                const stats = typeof fs.statfsSync === 'function' ? fs.statfsSync('.') : null;
                if (!stats) {
                    return { name: 'disk', status: 'warn', message: 'disk space not measurable on this node (fs.statfsSync unavailable)' };
                }
                const freeGB = (stats.bsize * stats.bfree) / 1e9;
                return { name: 'disk', status: freeGB > 1 ? 'ok' : 'warn', free_gb: freeGB.toFixed(2) };
            } catch (e) {
                return { name: 'disk', status: 'warn', message: 'disk space probe failed: ' + e.message };
            }
        } },
        { name: 'memory', run: () => {
            const mem = process.memoryUsage();
            const heapUsedMB = Math.round(mem.heapUsed / 1024 / 1024);
            return { name: 'memory', status: heapUsedMB < 512 ? 'ok' : 'warn', heap_mb: heapUsedMB };
        } },
        { name: 'storage', run: () => {
            // (health lane) Same class as the disk probe: a storage module that
            // answered no version used to contribute NO row, which read as
            // "nothing to report" rather than "this probe did not run".
            try {
                const storage = require('./storage');
                if (storage.version) return { name: 'storage', status: 'ok', version: storage.version };
                return { name: 'storage', status: 'warn', message: 'storage module answered no version - the probe did not run' };
            } catch (e) {
                return { name: 'storage', status: 'warn', message: e.message };
            }
        } },
        { name: 'config-env', run: () => {
            // (pass 179 Wave B) config-registry section: detect env var typos
            // (VANT_* vars set in this process but unknown to the registry)
            try {
                const unknown = require('./config').unknownEnvVars();
                return {
                    name: 'config-env',
                    status: unknown.length === 0 ? 'ok' : 'warn',
                    unknown: unknown.map(u => u.env),
                    message: unknown.length ? 'Set VANT_* env vars not in the config registry (typo?): ' + unknown.map(u => u.env).join(', ') : undefined
                };
            } catch (e) {
                return { name: 'config-env', status: 'warn', message: e.message };
            }
        } },
        { name: 'vector-mode', run: () => {
            // (vector mode) The retrieval lane is a fact the operator selects:
            // `git` files, a `vector` service, or the in-process `local` store.
            // It contributed no row before this pass, so a mode that refused to
            // resolve read as "nothing to report". The resolver owns the
            // wording and the refusal; this pushes its verdict as one row.
            try {
                const row = require('./vector-modes').healthRow();
                return { name: row.id, status: row.status, message: row.detail };
            } catch (e) {
                return { name: 'vector-mode', status: 'warn', message: 'vector mode probe failed: ' + e.message };
            }
        } }
    ];
}

/**
 * Run health checks.
 *
 * Every probe runs under a deadline (vant#609). The rows are returned in the
 * order the probe list names them, and a probe that does not answer is an
 * `unknown` row naming why - never a missing row, never a silent `ok`.
 *
 * @param {object} [options] { probes, deadlineMs }
 * @returns {Promise<Array<{name: string, status: string, message?: string}>>}
 */
async function runChecks(options = {}) {
    // Run through unified pipeline
    return pipeline.run(
        { name: 'health:runChecks', operation: 'check' },
        async () => {
            _checkRead();
            const deadline = Number.isFinite(options.deadlineMs) && options.deadlineMs > 0
                ? options.deadlineMs
                : DEFAULT_PROBE_DEADLINE_MS;
            const probes = _probes(options);
            const rows = await Promise.all(probes.map((p) => _withDeadline(p.name, p.run, deadline)));
            return rows;
        },
        { mode: pipeline.PUBLIC }
    );
}

/**
 * The readiness AGGREGATE, through the one verdict (wave-2 health doors).
 *
 * Two families meet here: the live process probes (`runChecks`: network,
 * disk, memory, storage, config-env) and the install report
 * (`lib/health-report.collect`: brain, dirs, integrity, backup staleness).
 * Both are reduced to `{id, status}` rows and classified by
 * `lib/health-verdict.classify()`, the same mapping `vant health` and
 * `vant health --json` exit from - so this door cannot answer "ready" for a
 * tree the CLI calls failing.
 *
 * SEMANTICS: `warn` is non-fatal here, exactly as in the verdict (a fresh
 * install has no .env and has never backed up). The old code required every
 * probe to be `ok`, which turned those first-run findings into 503s.
 *
 * `options.probes` injects the live rows (the pin uses `[]` so it never
 * touches the network).
 *
 * @param {{probes?: Array<{name: string, status: string}>}} [options]
 * @returns {Promise<{probes: Array, health: object|null, healthError: string|null,
 *                    verdict: object, ready: boolean}>}
 */
async function readinessVerdict(options = {}) {
    // (vant#609) `probes` may be injected (the pins do), and the live rows run
    // under the same per-probe deadline as `runChecks`.
    const probes = Array.isArray(options.probes)
        ? options.probes
        : await runChecks({ deadlineMs: options.deadlineMs });
    const rows = probes.map((p) => ({ id: 'probe:' + (p && p.name ? p.name : 'unknown'), status: p && p.status }));
    let health = null;
    let healthError = null;
    // The install report may be injected, or turned OFF with `health: null`, so
    // a pin can grade the probe side against a known list instead of whatever
    // tree it happens to run in.
    const injected = Object.prototype.hasOwnProperty.call(options, 'health');
    if (injected && options.health === null) {
        // no install rows by request
    } else if (injected && options.health && typeof options.health === 'object') {
        health = options.health;
        for (const row of health.checks || []) rows.push({ id: row.id, status: row.status });
    } else {
        try {
            health = require('./health-report').collect({ strict: !!options.strict });
            for (const row of health.checks || []) rows.push({ id: row.id, status: row.status });
        } catch (e) {
            healthError = e.message;
            // A report that could not be built measured NOTHING: unknown, not
            // fail (we do not know the install is broken) and never a pass.
            rows.push({ id: 'health-report', status: 'unknown' });
        }
    }
    // `unknown` is never ready: an unanswered probe is not a green light.
    const verdict = require('./health-verdict').classify(rows, { strict: !!options.strict });
    return { probes, health, healthError, verdict, ready: verdict.exitCode === 0 };
}

/**
 * Stop health server
 */
function stop() {
    return new Promise((resolve) => {
        if (server) {
            server.close(resolve);
            server = null;
        } else {
            resolve();
        }
    });
}

module.exports = {
    start,
    stop,
    runChecks,
    readinessVerdict,

    // Multibrain Stack
    getStackHealthStatus
};

// ==================== MULTIBRAIN STACK SUPPORT ====================

/**
 * Get health status from all brains in the stack
 * @returns {Object} Combined health info
 */
function getStackHealthStatus() {
    const brain = require('./brain');
    const stack = brain.getStack();
    const results = {
        source: 'stack',
        brains: stack,
        byBrain: {}
    };

    for (const brainName of stack) {
        try {
            results.byBrain[brainName] = typeof brain.withActiveBrain === 'function'
                ? brain.withActiveBrain(brainName, () => ({ status: 'ok' }))
                : { status: 'ok' };
        } catch (e) {
            results.byBrain[brainName] = { error: e.message };
        }
    }

    // (pass 107, S3) Surface the lock layer in stack health. The brain-lock
    // stack helpers read each brain's lease WITHOUT mutating the process-active
    // brain (they pass the brain explicitly since pass 105), so this is a
    // read-only probe of "who may write" per brain plus the currently-held
    // leases. Failures here must not break the rest of the health report.
    try {
        const brainLock = require('./brain-lock');
        results.lock = {
            layer: brainLock.getLayerStatus(),
            byBrain: brainLock.getStackLockStatus().byBrain,
            held: brainLock.listStackLocks()
        };
        // (pass 117, target #2) Observability: contention + fail-closed
        // refusals are a queryable fact, not just stderr lines. Mutex from
        // lib/lock.stats(), lease from brain-lock.leaseStats(). In-process
        // counters by design (cross-process aggregation would need a shared
        // sink — the audit ledger is the durable trail).
        try { results.lock.mutex = require('./lock').stats(); } catch (e2) { /* counters unavailable */ }
        try { results.lock.lease = brainLock.leaseStats(); } catch (e2) { /* counters unavailable */ }
    } catch (e) {
        results.lock = { error: e.message };
    }

    // (pass 117, target #3) Debris janitor REPORT (read path — never
    // mutates): how many crash-stranded <file>.<uuid> temps are on disk.
    // Real removal is operator intent: `vant health --sweep`.
    try {
        const d = require('./storage').sweepTemps({ dryRun: true });
        results.debris = {
            scanned: d.scanned,
            found: d.found.length,
            oldestAgeMs: d.found.reduce((m, f) => Math.max(m, f.ageMs), 0),
            bytes: d.found.reduce((s, f) => s + f.bytes, 0),
            files: d.found.map(f => f.file).slice(0, 10)
        };
    } catch (e) {
        results.debris = { error: e.message };
    }

    return results;
}
