const errors = require('./error');
const os = require('os');
/**
 * Backup Scheduler (v0.8.6)
 * Intelligent backup system supporting multiple formats and strategies
 *
 * Features:
 * - Multiple backup types: horcrux (SVG), json, incremental
 * - Cron-based scheduled backups
 * - Entropy-based trigger (Nature hit-and-miss engine)
 * - Rotation/retention policies
 * - Horcrux validation before restore
 * - Encryption verification
 *
 * Backup Types:
 * - horcrux: SVG steganography (default, most secure)
 * - json: Plain JSON backup
 * - incremental: Delta from last backup
 *
 * Usage:
 *   const backup = require('./lib/backup');
 *
 *   // Create backup
 *   await backup.create({ type: 'horcrux', outputPath: 'backup.svg' });
 *
 *   // Validate
 *   await backup.validate('backup.svg');
 *
 *   // Restore
 *   await backup.restore('backup.svg');
 *
 *   // Start scheduler
 *   backup.start();
 */

const fs = require('fs');
const path = require('path');

// (Wave A stage 2, pass 193) Private EventEmitter retired: every lifecycle
// event (started/stopped/backup-start/-complete/-error) now rides ONLY the
// shared bus (lib/event.js) as backup:start/backup:complete/backup:error —
// no private emitter had a listener, and the dual-emit stage-1 bridge is
// fully adopted.

// (R-2 assessment) Backup artifacts are mixed: SVG horcrux images are BINARY
// (stego pixel data — FileStorage.read is utf8-only, so those stay on fs per
// prd-storage.md standard #7); JSON artifacts (delta packages, plain JSON
// backups) route through storage.atomicWrite. Scheduled backups anchor at
// config.backupPath (models/backup); all caller-supplied paths pass
// vaf.checkPathTraversal. List/info use fs stat (metadata limitation).
const _backupModelsRoot = path.resolve(process.cwd(), 'models');

/**
 * (round 14) Resolve a configured backup directory ONCE, honestly.
 * `config.backupPath` defaults to 'models/backup' — already models-rooted —
 * and _ensureBackupDir anchored every relative value to the models root
 * again, so the scheduler wrote models/models/backup: a directory the CLI
 * never listed and retention never pruned. A value that already names the
 * models root is cwd-relative; anything else is models-relative (or
 * absolute, passed through).
 */
function _resolveBackupDir(configured) {
    const raw = typeof configured === 'string' && configured ? configured : 'models/backup';
    if (path.isAbsolute(raw)) return raw;
    const rel = raw.replace(/\\/g, '/');
    return rel.startsWith('models/')
        ? path.resolve(process.cwd(), rel)
        : path.resolve(_backupModelsRoot, rel);
}

/**
 * Default sink for `vant backup create` with no outputPath: under the
 * scheduler's backup dir, in the repo-relative form toHorcrux and
 * storage.atomicWrite require (vaf blocks absolute sinks).
 */
function _defaultOutputPath(type) {
    // No mkdir here: a REFUSED create (bad password, vaf, unknown type) must
    // not leave a directory behind, and `vant backup list` is a read.
    const dir = _instance ? _instance.backupDir() : _resolveBackupDir('models/backup');
    const ext = type === 'horcrux' ? '.svg' : '.json';
    const name = `backup-${type}-${Date.now()}${ext}`;
    let target = path.join(dir, name);
    const rel = path.relative(process.cwd(), target);
    if (rel === '..' || rel.startsWith('..' + path.sep) || path.isAbsolute(rel)) {
        // A configured backupPath OUTSIDE the tree (the watchdog's durable
        // zone) cannot be the DEFAULT sink: toHorcrux/atomicWrite refuse
        // escaping paths. Fall back in-tree so the verb still works; an
        // explicit outputPath (what the watchdog passes) is untouched.
        target = path.join(_resolveBackupDir('models/backup'), name);
    }
    return path.relative(process.cwd(), target);
}

/**
 * Backup artifacts on DISK — the real index. `_backups` is process-local, so
 * a fresh `vant backup list` (or a scheduler restarted after a deploy) saw an
 * empty map while the files sat there, and retention (which reads the list)
 * could never prune a previous run's artifacts.
 */
function _listOnDisk() {
    // Enumerate only — a listing must not create the directory it lists.
    const dir = _instance ? _instance.backupDir() : _resolveBackupDir('models/backup');
    let names = [];
    try { names = fs.readdirSync(dir); } catch (e) { return []; }
    const rows = [];
    for (const name of names) {
        const m = /^backup-(.+?)-(\d{13})\.(svg|json)$/.exec(name);
        if (!m) continue;
        const filepath = path.join(dir, name);
        let size = 0;
        try { size = fs.statSync(filepath).size; } catch (e) { continue; }
        rows.push({
            id: m[1], timestamp: Number(m[2]), filepath, path: filepath, size,
            type: m[3] === 'svg' ? 'horcrux' : 'json',
            validated: m[3] === 'svg', encrypted: m[3] === 'svg'
        });
    }
    return rows;
}

/** One identity per artifact regardless of the path form the row carries. */
function _rowKey(row) {
    const where = row.filepath || row.path;
    return where
        ? path.resolve(process.cwd(), String(where))
        : String(row.type) + ':' + row.timestamp;
}

/**
 * Disk + in-process rows, one row per artifact, newest first.
 *
 * (round 14, review) The first cut deduped on the raw path string, and the
 * two sources spell the SAME artifact differently: create() stores the
 * caller's relative form, the disk walker an absolute one — so a single
 * backup listed twice, and a memory row whose file had been deleted kept
 * answering after the artifact was gone. One row per resolved path here, and
 * a memory row is dropped once its file is no longer on disk (the disk walk
 * already reports the truth).
 */
function _mergeBackupRows(memoryRows, diskRows) {
    const seen = new Set();
    const out = [];
    for (const row of diskRows) {
        const key = _rowKey(row);
        if (seen.has(key)) continue;
        seen.add(key);
        out.push(row);
    }
    for (const row of memoryRows) {
        const where = row.filepath || row.path;
        if (where && !fs.existsSync(path.resolve(process.cwd(), String(where)))) continue; // phantom
        const key = _rowKey(row);
        if (seen.has(key)) continue;
        seen.add(key);
        out.push(row);
    }
    return out.sort((a, b) => b.timestamp - a.timestamp);
}

const BACKUP_TYPES = {
    HORCRUX: 'horcrux',  // SVG steganography (encrypted)
    JSON: 'json',        // Plain JSON
    INCREMENTAL: 'incremental'  // Delta backup
};

let _cron = null;
let _transform = null;
let _config = null;
let _running = false;
let _schedules = new Map();
let _backups = new Map();
let _event = null;

function _getEvent() {
    if (!_event) {
        try { _event = require('./event'); } catch (e) {}
    }
    return _event;
}

// (pass 24) Lazy transform accessor. The module-level _transform was only
// initialized inside start(), so restore() crashed on a scheduler that was
// never started (bin/backup.js restore path).
function _getTransform() {
    if (!_transform) {
        _transform = require('./transform');
    }
    return _transform;
}

function _emit(event, data) {
    const ev = _getEvent();
    if (ev && ev.emit) {
        ev.emit(event, data);
    }
}

const DEFAULT_CONFIG = {
    enabled: true,
    schedules: [
        { id: 'daily', cron: '0 2 * * *', retention: 7 },    // 2am daily, keep 7
        { id: 'weekly', cron: '0 3 * * 0', retention: 4 }    // 3am Sunday, keep 4
    ],
    maxBackups: 10,         // Max total backups
    backupPath: 'models/backup',
    validateOnRestore: true,
    // (issues #252) THE LESSON: "using brain must imply recent backup."
    // The active-brain watchdog is the scheduled-push default: while the
    // scheduler runs (vant start / server boot), it silently backs up the
    // ACTIVE brain kit every intervalMs to a DURABLE destination OUTSIDE
    // the repo mount (the wipe killed untracked in-mount files but not
    // the sibling home dir). Horcrux svg when VANT_BRAIN_PASSWORD is set,
    // plain-JSON otherwise (json backup requires no password).
    activeBrainWatchdog: true,
    activeBrainIntervalMs: 30 * 60 * 1000,
    activeBrainDestination: path.join(os.homedir(), '.vant', 'horcrux-backups')
};

class BackupScheduler {
    constructor(options = {}) {
        this.config = { ...DEFAULT_CONFIG, ...options };
        this._jobs = new Map();
        // (issues #252 follow-up) save-moment piggyback: one push in flight
        // at a time — the ledger receipt is the rate-limiter, this is the
        // concurrent-save share.
        this._piggybackInFlight = false;
        this._lastPiggybackPush = 0;
    }

    /**
     * Start the backup scheduler
     */
    start() {
        if (this._running) return;
        this._running = true;

        console.log('[BACKUP] Starting scheduler...');

        // Load cron
        if (!_cron) {
            try { _cron = require('./cron'); } catch(e) {
                console.warn('[BACKUP] Cron not available:', e.message);
            }
        }

        // Load transform for horcrux
        if (!_transform) {
            try { _transform = require('./transform'); } catch(e) {
                console.error('[BACKUP] Transform required for backups!');
                return;
            }
        }

        // Setup cron schedules
        this._setupCronSchedules();

        // (issues #252) The active-brain watchdog: the scheduled-push
        // default that makes "using brain ⇒ backed up recently" enforced
        // by the runtime, not by an operator remembering to run it.
        // Fails closed at arm time: a destination that fails the zone
        // check never arms a silently unsafe pusher.
        if (this.config.activeBrainWatchdog !== false) {
            const { activeBrainDestination: dest } = this.config;
            const verdict = this._validateWatchdogDestination(dest);
            if (verdict.ok) {
                this._startActiveBrainWatchdog();
            } else {
                console.error('[BACKUP] active-brain watchdog NOT armed: destination rejected —', verdict.why);
                _emit('backup:watchdog-not-armed', { destination: dest, why: verdict.why });
            }
        }

        // Setup nature entropy trigger
        this._setupNatureTrigger();

        // Ensure backup directory exists
        this._ensureBackupDir();

        console.log('[BACKUP] Scheduler started');
        _emit('backup:started', { id: 'scheduler' });
    }

    /**
     * Stop the backup scheduler
     */
    stop() {
        this._running = false;

        // (issues #252) The watchdog rides the schedule's lifecycle too.
        this._stopActiveBrainWatchdog();

        // Cancel cron jobs
        for (const [_id, job] of this._jobs) {
            if (job.cancel) job.cancel();
        }
        this._jobs.clear();

        console.log('[BACKUP] Scheduler stopped');
        _emit('backup:stopped', { id: 'scheduler' });
    }

    /**
     * Setup cron-based scheduled backups
     */
    _setupCronSchedules() {
        if (!_cron || !this.config.schedules) return;

        for (const schedule of this.config.schedules) {
            try {
                const job = _cron.schedule(schedule.cron, async () => {
                    await this._runBackup(schedule.id);
                }, { id: `backup-${schedule.id}` });

                this._jobs.set(schedule.id, job);
                console.log(`[BACKUP] Scheduled: ${schedule.id} (${schedule.cron})`);
            } catch(e) {
                console.error(`[BACKUP] Failed to schedule ${schedule.id}:`, e.message);
            }
        }
    }

    /**
     * Setup nature entropy-based backup trigger
     */
    _setupNatureTrigger() {
        // ONE flywheel per process: boot owns the instance (global.__vant_nature)
        // and the shared bus carries `nature:spark`. The scheduler only
        // listens — minting a second Nature here would never tick, so its
        // threshold/decay would be decoration.
        try {
            const busEv = require('./event');
            busEv.on('nature:spark', async () => {
                console.log('[BACKUP] Entropy threshold reached - triggering backup');
                await this._runBackup('entropy');
            });
        } catch (e) { /* bus unavailable: backup trigger dormant this session */ }

        const shared = global.__vant_nature;
        console.log(`[BACKUP] Nature trigger armed (flywheel: ${shared ? `threshold ${shared.threshold}, momentum ${shared.flywheel.get()}` : 'boot has not started one'})`);
    }

    /**
     * Ensure backup directory exists
     * (anchored: relative backupPath resolves against the models root, not cwd)
     */
    /** The resolved backup dir WITHOUT touching the filesystem. */
    backupDir() {
        return _resolveBackupDir(this.config.backupPath);
    }

    _ensureBackupDir() {
        const backupPath = this.backupDir();
        if (!fs.existsSync(backupPath)) {
            fs.mkdirSync(backupPath, { recursive: true });
        }
        return backupPath;
    }

    /**
     * Run a backup
     */
    async _runBackup(id) {
        if (!this._running) return;

        const timestamp = Date.now();
        const filename = `backup-${id}-${timestamp}.svg`;
        const filepath = path.join(this._ensureBackupDir(), filename);

        console.log(`[BACKUP] Starting backup: ${id}`);
        _emit('backup:start', { id, timestamp });

        try {
            // Create horcrux
            // toHorcrux(path, opts) is the file-writing form: the old
            // toHorcrux({ outputPath }) call took the no-path branch, wrote
            // nothing and returned JSON, so the statSync below threw ENOENT
            // and every scheduled backup failed. The sink stays RELATIVE
            // (toHorcrux vaf-blocks absolute paths).
            const relPath = path.relative(process.cwd(), filepath);
            await _transform.toHorcrux(relPath, {
                password: this._getPassword()
            });

            // Validate the created horcrux (decode what actually landed)
            if (this.config.validateOnRestore) {
                const validation = _transform.validateHorcruxData(
                    await _transform.fromHorcrux(relPath, { password: this._getPassword() }));
                if (!validation.valid) {
                    throw new errors.VantError('Validation failed', { code: errors.CODES.VALIDATION_FAILED });
                }
            }

            // Track backup
            const backup = {
                id,
                timestamp,
                filepath,
                size: fs.statSync(filepath).size,
                validated: true
            };
            _backups.set(timestamp, backup);

            // Apply retention policy
            await this._applyRetention(id);

            console.log(`[BACKUP] Completed: ${id} (${backup.size} bytes)`);
            _emit('backup:complete', backup);

            return backup;
        } catch(e) {
            console.error(`[BACKUP] Failed: ${id}`, e.message);
            _emit('backup:error', { id, error: e.message });
            throw e;
        }
    }

    /**
     * Apply retention policy
     */
    async _applyRetention(scheduleId) {
        const schedule = this.config.schedules?.find(s => s.id === scheduleId);
        const retention = schedule?.retention || this.config.maxBackups;

        // Get backups for this schedule — DISK + this process (see list())
        const backups = this.list()
            .filter(b => b.id === scheduleId)
            .sort((a, b) => b.timestamp - a.timestamp);

        // Delete old backups beyond retention
        if (backups.length > retention) {
            const toDelete = backups.slice(retention);
            for (const backup of toDelete) {
                try {
                    fs.unlinkSync(backup.filepath);
                    _backups.delete(backup.timestamp);
                    console.log(`[BACKUP] Deleted old backup: ${path.basename(backup.filepath)}`);
                } catch(e) {
                    console.warn(`[BACKUP] Could not delete ${backup.filepath}:`, e.message);
                }
            }
        }
    }

    /**
     * Get password from environment or config
     */
    _getPassword() {
        return process.env.VANT_BRAIN_PASSWORD;
    }

    /**
     * List all backups (disk + this process — see the module-face note)
     */
    list() {
        return _mergeBackupRows(Array.from(_backups.values()), _listOnDisk());
    }

    /**
     * Restore from a backup (pass 24: fixed + validated)
     *
     * Fixes vs pre-pass-24:
     * - `data` was block-scoped inside the validation `if` but referenced
     *   after it — every restore threw ReferenceError before doing anything.
     * - `_transform` was only initialized by start(); a CLI restore on a
     *   non-started scheduler crashed. Now lazily loaded.
     * - The backup file is ALWAYS validated (decoded + checked) before any
     *   restore, matching the "Horcrux validation before restore" promise in
     *   the module header. validateOnRestore=false only skips the *extra*
     *   validation pass on already-decoded data, never the decode itself.
     */
    async restore(backupPath, options = {}) {
        const transform = _getTransform();

        // Decode + validate the backup artifact first. This is the real
        // gate: wrong password / corrupted SVG / truncated JSON all fail
        // here, before any brain state is touched.
        const data = await transform.fromHorcrux(backupPath, options);
        const validation = transform.validateHorcruxData(data);
        if (!validation.valid) {
            throw new errors.VantError('Backup validation failed: ' + (validation.errors || []).join('; '), { code: errors.CODES.VALIDATION_FAILED });
        }
        if (validation.warnings.length > 0) {
            console.warn('[BACKUP] Validation warnings:', validation.warnings.join('; '));
        }

        // Optional second pass over the decoded data (config off = trust the
        // decode+validate above; never a way to skip reading the file).
        if (this.config.validateOnRestore) {
            console.log('[BACKUP] Validation passed, restoring...');
        }

        return transform.restore(data);
    }

    /**
     * Add chaos to nature (for entropy-based triggers)
     */
    addChaos(amount = 1) {
        const shared = global.__vant_nature;
        if (shared && typeof shared.accumulate === 'function') return shared.accumulate(amount);
        return 0;
    }

    /**
     * (issues #252) Destination validation for the watchdog, run at ARM
     * time and failing closed. The trusted-internal seam exists ONLY
     * here: the operator's own CLI paths keep the full vaf gate. Rules:
     * no null bytes, no traversal segments, and every sensitive system
     * prefix refused — the durable zones (/home, /tmp) are the only
     * absolute roots allowed, because the wipe's lesson is precisely
     * that a sibling/home space OUTSIDE the repo mount is where backup
     * bytes survive.
     */
    _validateWatchdogDestination(dest) {
        if (!dest || typeof dest !== 'string') return { ok: false, why: 'no destination configured' };
        const normalized = path.normalize(dest);
        if (dest.includes('\0')) return { ok: false, why: 'null byte in destination' };
        if (normalized.split(path.sep).includes('..')) return { ok: false, why: 'traversal segment in destination' };
        // Boundary-aware: a bare `/etc` (no trailing slash) is the sensitive
        // directory ITSELF, and `startsWith('/etc/')` let it through.
        const sensitive = ['/etc', '/usr', '/bin', '/sbin', '/var', '/root', '/opt', '/boot', '/dev', '/sys', '/proc', '/snap', '/lib', '/lib64'];
        if (sensitive.some((p) => normalized === p || normalized.startsWith(p + '/'))) return { ok: false, why: 'sensitive system path' };
        if (/^[a-z]:[/\\\\]/i.test(normalized) || normalized.startsWith('\\\\\\')) return { ok: false, why: 'windows absolute path' };
        return { ok: true };
    }

    /**
     * (issues #252) The active-brain watchdog: while the scheduler runs,
     * the ACTIVE brain kit gets a silent push every intervalMs into a
     * DURABLE destination outside the repo mount — so "using brain
     * implies recent backup" is enforced by the runtime, not by an
     * operator remembering. Horcrux svg when VANT_BRAIN_PASSWORD is set
     * (encrypted, round-trip checked); plain-JSON otherwise (no password
     * available means no honest encryption, and an unencrypted json
     * beats a loss). Always stamps the ledger on success.
     */
    _startActiveBrainWatchdog() {
        const intervalMs = this.config.activeBrainIntervalMs || 30 * 60 * 1000;
        const destination = this.config.activeBrainDestination;
        try {
            fs.mkdirSync(destination, { recursive: true });
        } catch (e) {
            console.warn('[BACKUP] active-brain watchdog destination unavailable:', e.message);
            return;
        }
        // The tick is a named method (not a closure) so the gate pins can
        // await one deterministic push — never a sleep race. The push lives
        // in _activeBrainPush() so the save-moment piggyback (short-lived
        // sessions — see piggybackPush) rides the EXACT same codepath.
        this._activeBrainTick = async () => {
            if (!this._running) return;
            return this._activeBrainPush();
        };
        this._watchdogTimer = setInterval(() => this._activeBrainTick(), intervalMs);
        this._watchdogTimer.unref(); // the watchdog never keeps a process alive
        console.log(`[BACKUP] active-brain watchdog armed (every ${Math.round(intervalMs / 60000)}m -> ${destination})`);
    }

    _stopActiveBrainWatchdog() {
        if (this._watchdogTimer) {
            clearInterval(this._watchdogTimer);
            this._watchdogTimer = null;
        }
    }

    /**
     * (issues #252) One watchdog-style push of the ACTIVE brain kit to the
     * durable destination. Extracted from the watchdog timer closure so the
     * save-moment piggyback rides the identical codepath — including the
     * trusted-internal destination seam and the ledger stamp on completion.
     * Horcrux svg when VANT_BRAIN_PASSWORD is set (encrypted, round-trip
     * checked); plain-JSON otherwise (an unencrypted json beats a loss).
     * Always stamps the ledger on success (create()'s governance).
     */
    async _activeBrainPush() {
        const destination = this.config.activeBrainDestination;
        const intervalMs = this.config.activeBrainIntervalMs || 30 * 60 * 1000;
        try {
            const stampName = `active-brain-${new Date().toISOString().replace(/[:.]/g, '-')}${process.env.VANT_BRAIN_PASSWORD ? '.svg' : '.json'}`;
            const target = path.join(destination, stampName);
            // The module face carries the real create() (the class
            // never had one) — same code path as `vant backup create`.
            await require('./backup').create({
                type: process.env.VANT_BRAIN_PASSWORD ? 'horcrux' : 'json',
                outputPath: target,
                quiet: true,
                // Trusted-internal seam (see _validateWatchdogDestination):
                // the path came from activeBrainDestination config, which
                // the scheduler validated at arm time. Operator paths
                // never set this flag — they keep the full gate.
                allowConfiguredDestination: true,
            });
            if (!this._lastWatchdogEvent || Date.now() - this._lastWatchdogEvent >= intervalMs) {
                this._lastWatchdogEvent = Date.now();
                _emit('backup:watchdog', { destination, intervalMs, activeBrain: this._currentBrainName() });
            }
            return { ok: true, target };
        } catch (e) {
            // silent-by-design pushes voice their failure: never quiet
            console.error('[BACKUP] active-brain watchdog push failed:', e.message);
            _emit('backup:watchdog-error', { error: e.message });
            return { ok: false, error: e.message };
        }
    }

    /**
     * (issues #252 follow-up) The write-moment half of "using brain must
     * imply recent backup". A 30-minute interval cannot protect a session
     * that lives seconds — bare CLI processes never reach their first
     * tick — so the invariant is enforced at the WRITE instead of the
     * clock: after a successful brain save, read the staleness ledger for
     * the saved brain(s); if any landing is STALE (past the freshness
     * window) or NEVER (nothing has landed yet — exactly a fresh install's
     * first write), one watchdog-style push fires synchronously (the save
     * path awaits it: the process must not exit mid-push). The receipt is
     * the rate-limiter — at most one push per freshness window — and under
     * a long-lived runtime (watchdog cadence running) this is a clean
     * no-op. NEVER throws into the save path: a refused push returns
     * { piggybacked: false, why } and the caller catches the rest.
     * @param {object} options - { now } injected clock (pins); { brains }
     *   target names (defaults to the active brain).
     */
    async piggybackPush(options = {}) {
        const now = options.now || Date.now();
        // The long-lived cadence has it covered — a server process must
        // never double-push from its own save paths.
        if (this._watchdogTimer) return { piggybacked: false, why: 'watchdog-cadence' };
        // (issues #252 + the resolver pass) READ the receipt over the scope it
        // was WRITTEN with: `create()`'s corpus law stamps every brain the
        // artifact carries (the whole stack), so asking about a single name
        // asks for a row the stamp may not have recorded — a pinned brain, or
        // any name outside the stack, then reads NEVER and the save looks cold
        // on the very next write. The stack is the stamp's scope; a scheduler
        // whose stack is empty still falls back to the brain it names.
        const scoped = Array.isArray(options.brains) && options.brains.length;
        let brains;
        if (scoped) {
            brains = options.brains.filter(Boolean);
        } else {
            try {
                const stack = require('./brain').getStack();
                brains = (Array.isArray(stack) ? stack : []).filter(Boolean);
            } catch (e) { brains = []; }
            if (!brains.length) brains = [this._currentBrainName()].filter(Boolean);
        }
        if (!brains.length) return { piggybacked: false, why: 'no-brain-to-cover' };
        let report;
        try {
            report = require('./backup-staleness').stalenessReport({ now, stack: brains });
        } catch (e) {
            return { piggybacked: false, why: 'ledger-unreadable' };
        }
        const violated = brains.some((name) => {
            const row = report.brains.find((b) => b.brain === name);
            return !row || row.status !== 'RECENT';
        });
        if (!violated) return { piggybacked: false, why: 'recent' };
        // The rate-law holds BOTH ways: the receipt never charges cold, and
        // a save never charges twice inside one freshness window (a target-
        // brain write on a kit whose current-brain receipt is fresh would
        // otherwise fire a full-kit push on every save).
        if (this._lastPiggybackPush && (now - this._lastPiggybackPush) < (this.config.activeBrainIntervalMs || 30 * 60 * 1000)) {
            return { piggybacked: false, why: 'throttled' };
        }
        // Same trusted-internal destination seam as the watchdog: validated
        // at PUSH time, never per-save from operator digits.
        const verdict = this._validateWatchdogDestination(this.config.activeBrainDestination);
        if (!verdict.ok) return { piggybacked: false, why: 'destination-rejected', detail: verdict.why };
        try {
            fs.mkdirSync(this.config.activeBrainDestination, { recursive: true });
        } catch (e) {
            return { piggybacked: false, why: 'destination-unavailable', detail: e.message };
        }
        if (this._piggybackInFlight) return { piggybacked: false, why: 'in-flight' };
        this._piggybackInFlight = true;
        try {
            const push = await this._activeBrainPush();
            // only a COMPLETED (stamped) landing charges the window: a
            // failed push stays retryable on the very next save.
            if (push && push.ok) this._lastPiggybackPush = now;
            return { piggybacked: !!push.ok, push, brains };
        } finally {
            this._piggybackInFlight = false;
        }
    }

    _currentBrainName() {
        // Env-aware (VANT_BRAIN > state.json > default): brain.getCurrentBrain()
        // is the module-load pointer, so a pinned `vant backup` named the
        // DEFAULT brain. This names the scheduler's label/fallback only — the
        // staleness RECEIPT is read over the stack the stamp credits (see
        // piggybackPush), because that is the scope create() writes.
        try {
            const ss = require('./state-store');
            if (ss && typeof ss.currentBrain === 'function') return ss.currentBrain();
        } catch (e) { /* fall through */ }
        try { return require('./brain').getCurrentBrain(); } catch (e) { return null; }
    }

    /**
     * (issues #252) The staleness report for the health gate and CLI:
     * every brain in the stack, RECENT / STALE / NEVER, NEVER and STALE
     * as findings. Delegated to the ledger so the rule stays in ONE place.
     */
    staleness(options = {}) {
        return require('./backup-staleness').stalenessReport(options);
    }
}

// Export singleton
let _instance = null;

module.exports = {
    // Constants
    TYPES: BACKUP_TYPES,

    /**
     * Get or create backup scheduler instance
     */
    getInstance(options = {}) {
        if (!_instance) {
            _instance = new BackupScheduler(options);
        }
        return _instance;
    },

    /**
     * Create and start backup scheduler
     */
    start(options = {}) {
        const scheduler = this.getInstance(options);
        scheduler.start();
        return scheduler;
    },

    /**
     * Restore from a backup file (pass 24: was MISSING from exports —
     * bin/backup.js's `if (mod.restore)` was always false, so `vant backup
     * restore` printed 'Restoring from: X' and exited 0 having done nothing.
     * Delegates to the scheduler instance's real restore.)
     */
    async restore(backupPath, options = {}) {
        return this.getInstance().restore(backupPath, options);
    },

    /**
     * Stop backup scheduler
     */
    stop() {
        if (_instance) {
            _instance.stop();
        }
    },

    /**
     * Create a backup (multi-format support)
     * @param {Object} options - { type, outputPath, password, components, incremental }
     */
    async create(options = {}) {
        const transform = require('./transform');
        const vaf = require('./vaf');
        const password = options.password || process.env.VANT_BRAIN_PASSWORD;
        const type = options.type || 'horcrux';
        // (round 14) `vant backup create` passed NO outputPath, so the module
        // threw 'outputPath is required for horcrux backups' on the one verb
        // the CLI documents — the primary backup command had never worked.
        // A default sink now lands under the scheduler's backup dir, in the
        // repo-relative form toHorcrux/atomicWrite require (vaf blocks
        // absolute sinks).
        const outPath = options.outputPath || _defaultOutputPath(type);

        // VAF: Validate output path (require a path for path-based formats)
        // (issues #252) The watchdog's configured destination carries
        // allowConfiguredDestination — it was validated at ARM time by
        // _validateWatchdogDestination, so the runtime-internal push can
        // reach the durable zone outside the repo mount. Operator paths
        // never set the flag and keep the full gate.
        if (outPath) {
            const pathCheck = vaf.checkPathTraversal(outPath);
            if (pathCheck.blocked && options.allowConfiguredDestination !== true) {
                throw new errors.VantError('VAF: Path traversal blocked in backup path', { code: errors.CODES.SECURITY_PATH_TRAVERSAL });
            }
        } else if (type === 'horcrux' || type === 'json') {
            throw new errors.VantError('outputPath is required for ' + type + ' backups', { code: errors.CODES.VAF_REQUIRED_FIELD });
        }

        // Gather data
        const data = await transform.gather(options.components || {});

        // Sink directory LAST (after the vaf/password gates): a refused create
        // leaves no directory behind, and a read never creates one.
        try { fs.mkdirSync(path.dirname(path.resolve(outPath)), { recursive: true }); } catch (e) { /* the write reports it */ }

        // Wrap in horcrux format
        // (issues #252 round-trip) The wrapper key is `payload` — the
        // validator's law since the 0.8.6 breaking change
        // (validateHorcruxData: "data.payload is the only valid format
        // now"). The old `data` key made every create() backup BORN
        // FAILING its own restore validation (Missing timestamp/version).
        const horcruxData = {
            timestamp: Date.now(),
            version: require('./version'),
            type: 'vant-horcrux',
            backupType: type,
            payload: data
        };

        let result;

        switch (type) {
            case 'horcrux': {
                // SVG steganography (encrypted)
                // (pass 25) backup-safety via lib/horcrux-safe (same contract
                // as `vant horcrux refresh`): when the target EXISTS, encode
                // to a sibling tmp, round-trip validate (decode + structure),
                // THEN rename over it — a failed encode can no longer destroy
                // the only good backup. New targets are also round-trip
                // checked (a fresh backup that can't decrypt is worthless).
                //
                // backup's relative outputPath is CWD-relative BY DESIGN (the
                // user's project) — pass anchorRoot: process.cwd() so the
                // tmp/rename dance happens there, not in the install tree.
                // Keep relTarget RELATIVE: toHorcrux vaf-blocks absolute
                // paths, and the helper's encode callbacks must receive what
                // it resolves (no chdir needed when anchorRoot === cwd).
                const { safeWriteHorcrux } = require('./horcrux-safe');
                // Helper-only keys are stripped from what the encode/decode
                // callbacks forward into transform — a future anchorRoot or
                // label option there would otherwise silently change behavior.
                const { _anchorRoot, _label, _encode, _decode, _validate, _log, _skipDecodeOnNew, ...toHorcruxOpts }
                    = { ...options, password };
                const safe = await safeWriteHorcrux(outPath, {
                    ...toHorcruxOpts,
                    anchorRoot: process.cwd(),
                    label: 'backup',
                    encode: (rel, o) => transform.toHorcrux(rel, o),
                    decode: (rel, o) => transform.validateHorcruxFile(rel, { password: o.password }),
                    validate: (check) => (check && check.valid !== false)
                        ? true
                        : { valid: false, errors: [check && check.error || 'unknown'] }
                });
                // encode() ran against the tmp path in the replaced case —
                // size comes from the helper's stat of the FINAL file; path
                // stays in the caller-supplied form (old output shape).
                result = {
                    ...(safe.result || {}),
                    path: outPath,
                    size: safe.size || (safe.result && safe.result.size) || 0,
                    format: (safe.result && safe.result.format) || 'steganography',
                    replaced: safe.replaced
                };
                break;
            }

            case 'json':
                // Plain JSON (R-2: atomic write via storage utility)
                const jsonPath = outPath.replace(/\.svg$/, '.json');
                const json = JSON.stringify(horcruxData, null, 2);
                require('./storage').atomicWrite(jsonPath, json);
                result = {
                    path: jsonPath,
                    // Bytes on disk, not UTF-16 code units: the receipt used to
                    // under-report every artifact containing non-ASCII names by
                    // exactly the surrogate delta (smoke: 1,195,174 claimed /
                    // 1,195,825 on disk).
                    size: Buffer.byteLength(json, 'utf8'),
                    format: 'json',
                    encrypted: false
                };
                break;

            case 'incremental':
                // Delta from last backup
                result = await this._createIncremental(horcruxData, { ...options, outputPath: outPath });
                break;

            default:
                throw new errors.VantError('Unknown backup type', { code: errors.CODES.VAF_INPUT_INVALID });
        }

        if (!options.quiet) console.log(`[BACKUP] Created: ${result.path} (${result.size} bytes, ${type})`);

        // Track backup
        const backup = {
            type,
            path: result.path,
            size: result.size,
            timestamp: Date.now(),
            encrypted: type === 'horcrux'
        };
        _backups.set(backup.timestamp, backup);

        // (issues #252) STAMP the staleness ledger: a backup that actually
        // landed (bytes written + round-trip-checked for horcrux) is the
        // only receipt the invariant trusts. THIS sweep's honesty fix: the
        // default kit gathers EVERY brain (transform.gather's corpus law),
        // so the receipt credits every brain the artifact actually carries
        // — the old current-brain-only stamp made sibling brains read NEVER
        // right after a landing (health cried wolf; the write-moment
        // piggyback chattered cross-brain pushes the window allowed). A
        // brain allowlist stamps exactly the names the caller scoped.
        // Clerk-not-judge: a stamp carry refusal surfaces on stderr at
        // most — never negates the backup itself.
        try {
            const comps = options.components || {};
            const stampBrains = comps.brains
                ? (Array.isArray(comps.brains) ? comps.brains : String(comps.brains).split(','))
                    .map((s) => String(s).trim()).filter(Boolean)
                : require('./brain').getStack();
            if (stampBrains.length) {
                require('./backup-staleness').stampStack({
                    brains: stampBrains,
                    artifact: result.path,
                    type,
                });
            }
        } catch (e) {
            console.warn('[BACKUP] staleness stamp failed (backup still valid):', e.message);
        }

        return result;
    },

    /**
     * Create incremental backup (delta from last backup)
     */
    async _createIncremental(horcruxData, options) {
        // Find last full backup
        const backups = this.list();
        const lastFull = backups.find(b => b.type === 'horcrux');

        let baseData = null;
        if (lastFull) {
            try {
                const transform = require('./transform');
                baseData = await transform.fromHorcrux(lastFull.path, {
                    password: options.password
                });
            } catch(e) {
                console.warn('[BACKUP] Could not load base for incremental:', e.message);
            }
        }

        // Calculate delta
        const delta = this._calculateDelta(baseData, horcruxData.payload);

        // Save delta (R-2: atomic write via storage utility; deltaPath is
        // vaf-checked above when caller-supplied via options.outputPath)
        // (this sweep) TDZ fix: deltaPackage was stringified BEFORE its own
        // declaration — every incremental backup died on ReferenceError
        // before a single byte landed. Build first, write second.
        // `this` is the module face (create() is called as backup.create),
        // which has no `config` -- the default directory comes from the
        // scheduler instance's config.
        const deltaPath = options.outputPath
            ? options.outputPath.replace(/\.svg$/, '.delta.json')
            : _defaultOutputPath('incremental');

        const deltaPackage = {
            timestamp: Date.now(),
            version: require('./version'),
            type: 'vant-horcrux',
            backupType: 'incremental',
            baseTimestamp: lastFull?.timestamp || null,
            delta
        };

        require('./storage').atomicWrite(deltaPath, JSON.stringify(deltaPackage, null, 2));

        return {
            path: deltaPath,
            size: Buffer.byteLength(JSON.stringify(deltaPackage), 'utf8'),
            format: 'incremental',
            encrypted: false,
            baseTimestamp: lastFull?.timestamp
        };
    },

    /**
     * Calculate delta between two datasets
     */
    _calculateDelta(oldData, newData) {
        const delta = {};

        for (const [key, newValue] of Object.entries(newData)) {
            if (!oldData || oldData[key] === undefined) {
                delta[key] = { op: 'add', value: newValue };
            } else if (JSON.stringify(oldData[key]) !== JSON.stringify(newValue)) {
                delta[key] = { op: 'update', value: newValue };
            }
        }

        return delta;
    },

    /**
     * Validate a backup file (with encryption check)
     */
    async validate(backupPath, options = {}) {
        const transform = require('./transform');

        // Use new file validator
        const result = await transform.validateHorcruxFile(backupPath, {
            password: options.password || process.env.VANT_BRAIN_PASSWORD,
            checkEncryption: options.checkEncryption !== false,
            strictVersion: options.strictVersion
        });

        return result;
    },

    /**
     * List all backups (disk + this process — see the class method)
     */
    list() {
        return this.getInstance().list();
    },

    /**
     * Get backup info
     */
    async info(backupPath) {
        const fs = require('fs');
        const transform = require('./transform');

        if (!fs.existsSync(backupPath)) {
            return { valid: false, error: 'File not found' };
        }

        const stats = fs.statSync(backupPath);
        const ext = path.extname(backupPath).toLowerCase();

        const info = {
            path: backupPath,
            size: stats.size,
            format: ext === '.svg' ? 'steganography' : ext === '.json' ? 'json' : 'unknown',
            created: stats.birthtime,
            modified: stats.mtime
        };

        // Try to get timestamp from content
        try {
            if (ext === '.svg') {
                const validation = await transform.validateHorcruxFile(backupPath, {
                    password: process.env.VANT_BRAIN_PASSWORD
                });
                info.timestamp = validation.timestamp;
                info.version = validation.version;
                info.valid = validation.valid;
            } else if (ext === '.json') {
                const content = JSON.parse(fs.readFileSync(backupPath, 'utf8'));
                info.timestamp = content.timestamp;
                info.version = content.version;
                info.backupType = content.backupType;
            }
        } catch(e) {
            info.error = e.message;
        }

        return info;
    },

    // Multibrain
    getBrainBackupConfig,
    setBrainBackupConfig,

    // Multibrain Stack
    getStackBackupConfigs
};

// ==================== MULTIBRAIN SUPPORT ====================

const _brainBackupConfigs = {};

function getBrainBackupConfig() {
    const brain = require('./brain');
    const brainName = brain.getCurrentBrain();
    return _brainBackupConfigs[brainName] || { enabled: true, interval: 3600000 };
}

function setBrainBackupConfig(config) {
    const brain = require('./brain');
    const brainName = brain.getCurrentBrain();
    _brainBackupConfigs[brainName] = config;
    return true;
}

// ==================== MULTIBRAIN STACK SUPPORT ====================

function getStackBackupConfigs() {
    const brain = require('./brain');
    const stack = brain.getStack();
    const results = {
        source: 'stack',
        brains: stack,
        byBrain: {}
    };

    for (const brainName of stack) {
        try {
            brain.pushBrain(brainName);
            const config = getBrainBackupConfig();
            results.byBrain[brainName] = config;
        } catch (e) {
            results.byBrain[brainName] = { error: e.message };
        } finally {
            brain.removeBrain();
        }
    }

    return results;
}
