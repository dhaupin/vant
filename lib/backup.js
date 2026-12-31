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
const hash = require('./hash');
const primitives = require('./primitives');

// T1245-VANT-HD72M: stream a JSON artifact without building one 42MB string
// (~200MB peak on a 100k-memory brain). Writes go through a sibling temp file,
// fsync, then rename, matching the atomic contract the old atomicWrite call had.
function _streamJsonString(s, write) {
    const CHUNK = 65536;
    if (s.length <= CHUNK) { write(JSON.stringify(s)); return; }
    write('"');
    let i = 0;
    while (i < s.length) {
        let end = Math.min(s.length, i + CHUNK);
        if (end < s.length) {
            const prev = s.charCodeAt(end - 1);
            const next = s.charCodeAt(end);
            if (prev >= 0xD800 && prev <= 0xDBFF && next >= 0xDC00 && next <= 0xDFFF) end--;
        }
        write(JSON.stringify(s.slice(i, end)).slice(1, -1));
        i = end;
    }
    write('"');
}

function _streamJsonValue(value, write) {
    if (value === null) { write('null'); return; }
    const t = typeof value;
    if (t === 'string') { _streamJsonString(value, write); return; }
    if (t === 'number') { write(Number.isFinite(value) ? String(value) : 'null'); return; }
    if (t === 'boolean') { write(String(value)); return; }
    if (t === 'bigint') throw new TypeError('Do not know how to serialize a BigInt');
    if (t === 'undefined' || t === 'function' || t === 'symbol') { write('null'); return; }
    if (Array.isArray(value)) {
        write('[');
        for (let i = 0; i < value.length; i++) {
            if (i) write(',');
            _streamJsonValue(value[i], write);
        }
        write(']');
        return;
    }
    if (t === 'object') {
        if (typeof value.toJSON === 'function') { _streamJsonValue(value.toJSON(), write); return; }
        write('{');
        let first = true;
        for (const key of Object.keys(value)) {
            const v = value[key];
            if (v === undefined || typeof v === 'function' || typeof v === 'symbol') continue;
            if (!first) write(',');
            first = false;
            write(JSON.stringify(key) + ':');
            _streamJsonValue(v, write);
        }
        write('}');
        return;
    }
    write('null');
}

// T1251-VANT-ZHT2A: streamed backup JSON is private data (brain records).
// Clean crash-stranded temps for the target and create every temp 0600.
const BACKUP_TEMP_DEBRIS_MS = 60000;
function _pathExists(p) { return fs.existsSync(p); }
function _chmodOwnerOnly(target) {
    try { fs.chmodSync(target, 0o600); } catch (e) { if (process.platform !== 'win32') throw e; }
}
function _sweepStaleStreamTemps(target) {
    try {
        const dir = path.dirname(target);
        const prefix = '.' + path.basename(target) + '.';
        for (const f of primitives.readdirSync(dir)) {
            if (!f.startsWith(prefix) || !f.endsWith('.tmp')) continue;
            const p = path.join(dir, f);
            try {
                const st = primitives.lstatSync(p);
                if (Date.now() - st.mtimeMs > BACKUP_TEMP_DEBRIS_MS) primitives.unlinkSync(p);
            } catch (e) { /* raced away or unreadable — next write retries */ }
        }
    } catch (e) { /* dir unreadable — the write below surfaces it */ }
}

function _writeJsonStreamAtomic(filePath, value) {
    const target = path.resolve(filePath);
    _sweepStaleStreamTemps(target);
    const tempPath = path.join(path.dirname(target), '.' + path.basename(target) + '.' + process.pid + '.' + Date.now() + '.' + Math.random().toString(16).slice(2) + '.tmp');
    let fd = null;
    let failure = null;
    try {
        fd = fs.openSync(tempPath, 'w', 0o600);
        let buf = '';
        const flush = () => { if (buf.length) { fs.writeSync(fd, buf); buf = ''; } };
        const write = (s) => { buf += s; if (buf.length >= 65536) flush(); };
        _streamJsonValue(value, write);
        flush();
        try { fs.fsyncSync(fd); } catch (e) { /* fsync unavailable: bytes still written */ }
    } catch (e) {
        failure = e;
    }
    if (fd !== null) {
        try { fs.closeSync(fd); } catch (e) { if (!failure) failure = e; }
    }
    if (failure) {
        try { primitives.unlinkSync(tempPath); } catch (e2) { /* already gone */ }
        throw failure;
    }
    try {
        fs.renameSync(tempPath, target);
    } catch (e) {
        try { primitives.unlinkSync(tempPath); } catch (e2) { /* already gone */ }
        throw e;
    }
    _chmodOwnerOnly(target);
    return target;
}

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
    // A delta is not a .json backup (see _createIncremental): name it so no
    // reader — list(), restore(), an operator — can mistake it for one.
    const ext = type === 'horcrux' ? '.svg' : type === 'incremental' ? '.delta.json' : '.json';
    // (round 14c) Two creates in the same millisecond used to share a name, so
    // the second silently replaced the first. Step the stamp until it is free
    // (13 digits is what the artifact pattern pins).
    let stamp = Date.now();
    while (_pathExists(path.join(dir, `backup-${type}-${stamp}${ext}`))) stamp++;
    const name = `backup-${type}-${stamp}${ext}`;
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
function _listOnDisk(dirArg) {
    // Enumerate only — a listing must not create the directory it lists.
    // (round 14c) Takes the CALLER's dir: this used the module singleton, so a
    // scheduler configured with its own backupPath listed (and had retention
    // prune from) the singleton's tree instead of its own.
    const dir = dirArg || (_instance ? _instance.backupDir() : _resolveBackupDir('models/backup'));
    let names = [];
    try { names = primitives.readdirSync(dir); } catch (e) { return []; }
    const rows = [];
    for (const name of names) {
        // The optional `.delta` group is what keeps a delta package VISIBLE but
        // labelled: it is an artifact in this dir, it is not a restorable
        // backup (restore() refuses it), and list() must say both.
        const m = /^backup-(.+?)-(\d{13})(\.delta)?\.(svg|json)$/.exec(name);
        if (!m) continue;
        const filepath = path.join(dir, name);
        let size = 0;
        try { size = fs.statSync(filepath).size; } catch (e) { continue; }
        const delta = !!m[3];
        // (round 68) A zero-byte artifact is not a backup. The listing used to
        // claim `restorable:true, validated:true, encrypted:true` for an empty
        // .svg (the name pattern was the only evidence), so `vant backup list`
        // showed a file that cannot hold a single byte as a good, restorable
        // backup. Nothing that holds no bytes is restorable.
        const empty = size <= 0;
        // (vant#590) Content address + a verified flag, so pruning can name
        // the last known-good snapshot instead of guessing from age alone.
        // One read per artifact: the bytes feed the digest and, for a json
        // snapshot, the envelope check. An svg is not decoded here (that
        // needs the password); its `verified` claim is the create-time round
        // trip recorded by `validated`.
        let bytesBuf = null;
        try { bytesBuf = primitives.readFileSync(filepath); } catch (e) { bytesBuf = null; }
        const digest = bytesBuf ? hash.sha256(bytesBuf) : null;
        let jsonEnvelope = false;
        if (!delta && m[4] === 'json' && bytesBuf) {
            try {
                const doc = JSON.parse(bytesBuf.toString('utf8'));
                jsonEnvelope = !!doc && doc.type === 'vant-horcrux' && !!doc.payload;
            } catch (e) { jsonEnvelope = false; }
        }
        const verified = !delta && !empty && (m[4] === 'svg' ? true : jsonEnvelope);
        rows.push({
            id: m[1], timestamp: Number(m[2]), filepath, path: filepath, size,
            type: delta ? 'incremental' : (m[4] === 'svg' ? 'horcrux' : 'json'),
            restorable: !delta && !empty,
            empty,
            digest,
            verified,
            // Still a name-based claim for an svg (a listing must not decode
            // every artifact) - but never made for a file with no bytes.
            validated: !delta && !empty && m[4] === 'svg',
            encrypted: !delta && !empty && m[4] === 'svg'
        });
    }
    return rows;
}

/** Delete one artifact row (disk row or in-process row) and forget it. */
function _unlinkArtifact(row) {
    const where = row && (row.filepath || row.path);
    if (!where) return false;
    try {
        primitives.unlinkSync(path.resolve(process.cwd(), String(where)));
        _backups.delete(_rowKey({ filepath: where }));
        console.log(`[BACKUP] Deleted old backup: ${path.basename(String(where))}`);
        return true;
    } catch (e) {
        console.warn(`[BACKUP] Could not delete ${where}:`, e.message);
        return false;
    }
}

/**
 * Is this artifact an incremental DELTA package (ops, not a snapshot)?
 *
 * The extension is the cheap tell; the CONTENT is the authoritative one (a
 * renamed delta must not become "a corrupt backup"). Anything unreadable
 * answers false here and lets the real decoder produce its own verdict.
 */
function _isDeltaPackage(filePath) {
    const p = String(filePath || '');
    if (/\.delta\.json$/i.test(p)) return true;
    if (!/\.json$/i.test(p)) return false;
    try {
        const parsed = JSON.parse(primitives.readFileSync(p, 'utf8'));
        return !!parsed && (parsed.backupType === 'incremental' || parsed.restorable === false);
    } catch (e) {
        return false;
    }
}

/**
 * Turn a bare `{valid:false}` into a verdict a person can act on.
 *
 * (round 14c) transform.validateHorcruxFile answers `{valid:false, error:''}` for
 * BOTH a wrong password and a truncated file — measured, identical envelopes.
 * An operator reading `vant backup validate` then cannot tell "I used the wrong
 * password" from "this file is damaged", and the two demand opposite actions.
 * The decoder's own error message carries the difference, so ask it once, on
 * failure only, and name the class. Never invents a reason: if the re-decode
 * succeeds, the artifact decoded and failed the STRUCTURAL check.
 */
async function _explainInvalidVerdict(filePath, result, options) {
    const out = { ...(result || {}) };
    if (out.valid !== false) return out;
    out.restorable = false;
    if (!out.error) {
        try {
            const transform = require('./transform');
            await transform.fromHorcrux(filePath, {
                password: (options && options.password) || process.env.VANT_BRAIN_PASSWORD
            });
            out.error = 'decoded but failed structural validation';
        } catch (e) {
            out.error = (e && e.message) ? String(e.message).slice(0, 300) : 'unreadable';
        }
    }
    if (!out.code) {
        out.code = /password|decrypt|gcm|auth|tag|uncipher/i.test(out.error)
            ? 'E_BACKUP_PASSWORD'
            : 'E_BACKUP_CORRUPT';
    }
    return out;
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
/**
 * (vant#590) The last KNOWN-GOOD snapshot: the newest full artifact with
 * bytes. Prefer one whose content was verified (a json envelope that parses,
 * or an svg the create path round-tripped); fall back to the newest restorable
 * artifact when nothing carries the stronger flag. Pruning protects this row
 * no matter the retention window or the total cap.
 */
function _lastKnownGood(rows) {
    const full = (rows || [])
        .filter((r) => r && r.restorable !== false && !r.empty && Number(r.size) > 0)
        .sort((a, b) => b.timestamp - a.timestamp);
    return full.find((r) => r.verified === true) || full[0] || null;
}

/**
 * (vant#590) Parse the `--at` value: an ISO 8601 timestamp, an epoch in
 * milliseconds, or a ten-digit epoch in seconds. Anything else is refused
 * with a typed code; a restore that silently picked "now" would discard the
 * wrong writes.
 */
function _parseAt(value) {
    const bad = (why) => new errors.VantError(
        'backup --at needs an ISO 8601 timestamp or an epoch (' + why + ')',
        { code: 'E_BACKUP_AT_INVALID', retryable: false, details: { value: String(value).slice(0, 60) } });
    if (typeof value === 'number' && Number.isFinite(value)) {
        return value < 1e12 ? Math.round(value * 1000) : Math.round(value);
    }
    const text = String(value == null ? '' : value).trim();
    if (!text) throw bad('empty');
    if (/^\d+$/.test(text)) {
        const n = Number(text);
        if (!Number.isFinite(n)) throw bad('not a number');
        return text.length <= 10 ? n * 1000 : n;
    }
    const ms = Date.parse(text);
    if (!Number.isFinite(ms)) throw bad('unparseable');
    return ms;
}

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
        if (where && !_pathExists(path.resolve(process.cwd(), String(where)))) continue; // phantom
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

// The cron module's schedule({interval}) cap (lib/cron.js). A weekly slot is
// longer than any interval it will accept, so it ticks daily and the handler
// decides whether its weekday is due.
const CRON_INTERVAL_CAP = 86400000;

/**
 * (round 46) The cron module parses INTERVAL specs only — cron expressions are
 * explicitly not supported (docs/operations/cron.md, lib/cron.js's add()). But
 * the shipped defaults ARE expressions, and start() passed one as the first of
 * three positional args, so schedule() read `{ id: '0 2 * * *' }` as its options
 * and threw "task id is required": every schedule failed to arm while the log
 * still claimed the scheduler started.
 *
 * This recognises the fixed-time shapes the defaults use — "M H * * *" (daily)
 * and "M H * * D" (weekly, D = 0-6) — and returns null for anything else
 * (steps, ranges, multiple days, non-fixed minutes/hours). An expression we
 * cannot honour must be reported, never silently approximated.
 */
function _parseFixedCron(expr) {
    const parts = String(expr || '').trim().split(/\s+/);
    if (parts.length !== 5) return null;
    const [minuteRaw, hourRaw, dom, month, dow] = parts;
    if (dom !== '*' || month !== '*') return null;
    if (!/^\d+$/.test(minuteRaw) || !/^\d+$/.test(hourRaw)) return null;
    const minute = parseInt(minuteRaw, 10);
    const hour = parseInt(hourRaw, 10);
    if (minute > 59 || hour > 23) return null;
    if (dow === '*') return { kind: 'daily', minute, hour, weekday: null };
    if (/^[0-6]$/.test(dow)) return { kind: 'weekly', minute, hour, weekday: parseInt(dow, 10) };
    return null;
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
        this._lastPiggybackSpawn = 0;
        this._piggybackLargeCache = null;
    }

    /**
     * Start the backup scheduler
     */
    start() {
        if (this._running) {
            return { started: true, alreadyRunning: true, armed: [...this._armed], failed: [] };
        }
        this._running = true;
        this._armed = [];
        this._failed = [];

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
                // Do not leave the scheduler flagged running when nothing armed.
                this._running = false;
                return { started: false, armed: [], failed: [{ id: 'transform', error: e.message }] };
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

        // The started line is a VERDICT: a configured schedule that did not arm
        // is named, and a scheduler that armed nothing at all is not "started".
        const configured = Array.isArray(this.config.schedules) ? this.config.schedules.length : 0;
        const armed = [...this._armed];
        const failed = this._failed.slice();
        if (configured && failed.length) {
            const detail = failed.map(f => `${f.id} (${f.error})`).join('; ');
            if (armed.length === 0) {
                console.error(`[BACKUP] Scheduler NOT started: 0 of ${configured} schedule(s) armed — ${detail}`);
                _emit('backup:start-failed', { id: 'scheduler', armed, failed });
                return { started: false, degraded: true, armed, failed };
            }
            console.error(`[BACKUP] Scheduler started DEGRADED: ${armed.length} of ${configured} schedule(s) armed; not armed — ${detail}`);
            _emit('backup:started', { id: 'scheduler', armed, failed, degraded: true });
            return { started: true, degraded: true, armed, failed };
        }

        console.log('[BACKUP] Scheduler started');
        _emit('backup:started', { id: 'scheduler', armed, failed: [] });
        return { started: true, armed, failed: [] };
    }

    /**
     * Stop the backup scheduler
     */
    stop() {
        const wasRunning = !!this._running;
        this._running = false;

        // (issues #252) The watchdog rides the schedule's lifecycle too.
        this._stopActiveBrainWatchdog();

        // Cancel cron jobs. schedule()'s envelope is {id, scheduled} — it has no
        // cancel(), so the old `if (job.cancel) job.cancel()` never cancelled
        // anything and a "stopped" scheduler kept firing. lib/cron.js's real
        // cancel surface is cancel(id).
        const cancelled = [];
        const failed = [];
        for (const [scheduleId, entry] of this._jobs) {
            const cronId = (entry && entry.id) || `backup-${scheduleId}`;
            let ok = false;
            try {
                ok = !!(_cron && typeof _cron.cancel === 'function' && _cron.cancel(cronId));
            } catch (e) {
                failed.push({ id: cronId, error: e.message });
                continue;
            }
            if (ok) cancelled.push(cronId);
            else failed.push({ id: cronId, error: 'cron.cancel() did not find the task' });
        }
        this._jobs.clear();
        this._armed = [];

        if (failed.length) {
            console.error(`[BACKUP] Scheduler stopped, but ${failed.length} job(s) could NOT be cancelled: `
                + failed.map(f => `${f.id} (${f.error})`).join('; '));
        } else {
            console.log('[BACKUP] Scheduler stopped');
        }
        _emit('backup:stopped', { id: 'scheduler', cancelled, failed });
        return { stopped: true, wasRunning, cancelled, failed };
    }

    /**
     * Setup cron-based scheduled backups
     */
    _setupCronSchedules() {
        this._armed = this._armed || [];
        this._failed = this._failed || [];
        if (!Array.isArray(this.config.schedules) || this.config.schedules.length === 0) return;
        if (!_cron) {
            for (const schedule of this.config.schedules) {
                this._failed.push({ id: schedule.id, error: 'cron module unavailable' });
            }
            return;
        }

        for (const schedule of this.config.schedules) {
            const cronId = `backup-${schedule.id}`;
            const parsed = _parseFixedCron(schedule.cron);
            if (!parsed) {
                const error = `"${schedule.cron}" is not a fixed daily/weekly time and the cron module does not parse expressions`;
                this._failed.push({ id: schedule.id, error });
                console.error(`[BACKUP] Failed to schedule ${schedule.id}: ${error}`);
                continue;
            }

            try {
                // One object, the module's real signature. A weekly slot is
                // longer than the module's 24h cap, so it ticks daily and skips
                // the days that are not its weekday.
                const job = _cron.schedule({
                    id: cronId,
                    interval: CRON_INTERVAL_CAP,
                    handler: async () => {
                        if (parsed.kind === 'weekly' && new Date().getDay() !== parsed.weekday) {
                            return { skipped: 'not the configured weekday' };
                        }
                        return this._runBackup(schedule.id);
                    }
                });

                this._jobs.set(schedule.id, { id: cronId, job, parsed });
                this._armed.push(schedule.id);
                // The tick starts 24h from now: the cron module has no calendar,
                // so "02:00" describes the configured slot, not a wall-clock fire.
                const clock = `${String(parsed.hour).padStart(2, '0')}:${String(parsed.minute).padStart(2, '0')}`;
                const cadence = parsed.kind === 'weekly'
                    ? `weekday ${parsed.weekday} ${clock}, tick every 24h from start, skipped unless the weekday matches`
                    : `daily ${clock}, tick every 24h from start`;
                console.log(`[BACKUP] Scheduled: ${schedule.id} (${schedule.cron} -> ${cadence}, scheduled=${!!(job && job.scheduled)})`);
            } catch(e) {
                this._failed.push({ id: schedule.id, error: e.message });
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
        if (!_pathExists(backupPath)) {
            fs.mkdirSync(backupPath, { recursive: true });
        }
        return backupPath;
    }

    /**
     * Run a backup
     */
    async _runBackup(id) {
        if (!this._running) return;

        // (round 14c) Same-millisecond collisions used to overwrite a sibling
        // artifact; step the stamp until the name is free.
        const dir = this._ensureBackupDir();
        let timestamp = Date.now();
        while (_pathExists(path.join(dir, `backup-${id}-${timestamp}.svg`))) timestamp++;
        const filename = `backup-${id}-${timestamp}.svg`;
        const filepath = path.join(dir, filename);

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
                password: this._getPassword(),
                // A backup is the install, credentials included: it lands in a
                // private sink, and a copy that dropped the agent keys would
                // restore a brain that cannot sign. The seal scan's refusal is
                // for stones that travel; this one does not.
                allowSecrets: true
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
            const bytes = fs.statSync(filepath).size;
            // (round 14c) A 0-byte artifact was recorded as a validated backup.
            if (!bytes) throw new errors.VantError('scheduled backup landed empty: ' + filepath, { code: 'E_BACKUP_EMPTY' });
            const backup = {
                id,
                timestamp,
                filepath,
                size: bytes,
                validated: true
            };
            _backups.set(_rowKey(backup), backup);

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
        const configured = schedule ? Number(schedule.retention) : NaN;
        const retention = Number.isFinite(configured) && configured >= 0
            ? configured
            : Number(this.config.maxBackups);

        // (vant#590) The last known-good snapshot is NEVER pruned. Retention
        // is a count of old artifacts, not permission to delete the row an
        // operator would restore. This row can be older than the newest
        // artifact (a delta is newer and not restorable).
        const protectedRow = _lastKnownGood(this.list());
        const protectedKey = protectedRow ? _rowKey(protectedRow) : null;
        const removed = [];

        // Get backups for this schedule — DISK + this process (see list())
        const backups = this.list()
            .filter(b => b.id === scheduleId)
            .sort((a, b) => b.timestamp - a.timestamp);

        // Delete old backups beyond retention, never the protected row.
        if (Number.isFinite(retention) && retention >= 0 && backups.length > retention) {
            for (const backup of backups.slice(retention)) {
                if (protectedKey && _rowKey(backup) === protectedKey) continue;
                if (_unlinkArtifact(backup)) removed.push(backup);
            }
        }

        // (round 14c) `maxBackups` ("Max total backups", default 10) was
        // declared and NEVER enforced: the per-schedule filter above only ever
        // counted rows whose id IS that schedule, so create()'s artifacts
        // ('horcrux'/'json') and any schedule dropped from config accumulated
        // in the dir forever. Enforce the documented total over every artifact
        // in it, newest first — the protected row stays even past the cap.
        const cap = Number(this.config.maxBackups);
        if (Number.isFinite(cap) && cap > 0) {
            for (const row of this.list().slice(cap)) {
                if (protectedKey && _rowKey(row) === protectedKey) continue;
                if (_unlinkArtifact(row)) removed.push(row);
            }
        }
        return {
            removed: removed.map((r) => ({ path: r.filepath || r.path, timestamp: r.timestamp })),
            protected: protectedRow ? { path: protectedRow.filepath || protectedRow.path, timestamp: protectedRow.timestamp } : null
        };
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
        return _mergeBackupRows(Array.from(_backups.values()), _listOnDisk(this.backupDir()));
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

        // (round 14c) A delta used to reach the decoder and fail as if it were a
        // corrupt backup. It is not corrupt — it is a different KIND of file
        // (ops against a base, and no lane applies them). Say that, and say
        // which base it names.
        if (_isDeltaPackage(backupPath)) {
            throw new errors.VantError(
                'This file is an incremental DELTA, not a backup: it holds operations against a base snapshot ' +
                'and nothing in this install applies them. Restore the full backup named in its "base" field, ' +
                'then take a fresh full backup.',
                { code: 'E_BACKUP_DELTA_NOT_RESTORABLE' });
        }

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
     * (vant#590) Point-in-time restore: pick the nearest RESTORABLE snapshot
     * at or before `at`, name every snapshot newer than it (the delta that
     * will be discarded), then restore the chosen artifact through the same
     * decode-validate-restore path as a file restore.
     *
     * `options.dryRun` answers the selection and the discard list without
     * writing anything. The chosen row carries its content digest, so an
     * operator can record exactly which bytes were restored.
     */
    async restoreAt(at, options = {}) {
        const atMs = _parseAt(at);
        const rows = this.list();
        const candidates = rows
            .filter((r) => r && r.restorable !== false && !r.empty && Number(r.timestamp) <= atMs)
            .sort((a, b) => b.timestamp - a.timestamp);
        if (!candidates.length) {
            throw new errors.VantError(
                'No restorable snapshot at or before ' + new Date(atMs).toISOString(),
                { code: 'E_BACKUP_NO_SNAPSHOT', retryable: false, details: { at: new Date(atMs).toISOString() } });
        }
        const chosen = candidates[0];
        const discarded = rows
            .filter((r) => r && Number(r.timestamp) > atMs)
            .sort((a, b) => b.timestamp - a.timestamp)
            .map((r) => ({
                path: r.filepath || r.path,
                timestamp: r.timestamp,
                type: r.type,
                size: r.size,
                restorable: r.restorable !== false
            }));
        const snapshot = {
            path: chosen.filepath || chosen.path,
            timestamp: chosen.timestamp,
            type: chosen.type,
            size: chosen.size,
            digest: chosen.digest || null,
            verified: chosen.verified === true
        };
        if (options.dryRun) {
            return { at: new Date(atMs).toISOString(), atMs, snapshot, discarded, dryRun: true, verdict: null };
        }
        const verdict = await this.restore(snapshot.path, options);
        return { at: new Date(atMs).toISOString(), atMs, snapshot, discarded, dryRun: false, verdict };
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
    async _activeBrainPush(options = {}) {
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
                // T1245-VANT-HD72M: reuse the cheap preflight digest instead
                // of walking the tree a second time inside create().
                inputFingerprint: options.inputFingerprint || null,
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
        // (T1253-VANT-A37G3) A 100k-row brain is one state file per row. Taking
        // one synchronous in-memory gather/snapshot on a writer's first save
        // stalled that write for seconds and held hundreds of MB in every
        // writer process. Large file-count brains schedule the SAME piggyback
        // push in a detached fixed-argv child instead; small brains keep the
        // awaited path. The child takes the cross-process piggyback lock, so
        // eight first saves start at most one backup.
        const lock = require('./lock');
        const lockPath = lock.pathFor('backup', 'piggyback', { brain: this._currentBrainName() || 'vant' });
        if (options.background !== true) {
            const spawnCooldown = 5000;
            if (this._lastPiggybackSpawn && (now - this._lastPiggybackSpawn) < spawnCooldown) {
                return { piggybacked: false, why: 'scheduled', brains };
            }
            if (!this._piggybackNeedsBackground(brains)) {
                // Small brain: the inline path below keeps the first-save backup
                // awaited before the write returns.
            } else {
            let lockPresent = false;
            try { lockPresent = !!require('./primitives').lstatSync(lockPath, { throwIfNoEntry: false }); } catch (e) { /* absent or unknown */ }
            if (!lockPresent) {
                const safeBrains = brains.filter((n) => /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(String(n)));
                if (safeBrains.length) {
                    try {
                        const cp = require('child_process');
                        const script = path.join(__dirname, '..', 'scripts', 'piggyback-backup.js');
                        const child = cp.spawn(process.execPath, [script, '--brains', safeBrains.join(',')], {
                            cwd: process.cwd(),
                            env: process.env,
                            detached: true,
                            stdio: 'ignore'
                        });
                        child.unref();
                        this._lastPiggybackSpawn = now;
                        return { piggybacked: false, why: 'scheduled', brains };
                    } catch (e) { /* spawn refused: fall through to inline push */ }
                }
            } else {
                return { piggybacked: false, why: 'in-flight', brains };
            }
            }
        }
        // Hold the one-backup-at-a-time flag across the fingerprint preflight
        // too, so two saves cannot both decide to push the same input.
        this._piggybackInFlight = true;
        let knownFingerprint = null;
        try {
            // (T1253-VANT-A37G3) Cross-process piggyback lock: only one process
            // may gather/snapshot the stack per window. A peer holds it → this
            // save answers in-flight immediately (no queue behind a long gather).
            let pushResult = null;
            const locked = await lock.withLock(lockPath, async () => {
                // T1245-VANT-HD72M: skip a piggyback when the backup input has not
                // changed since the artifact that already covers it. Only walk for
                // a fingerprint when every target brain already has a fingerprint
                // receipt whose artifact still exists; a fresh install or a missing
                // artifact goes straight to one real backup. A failed push never
                // stamps, so it remains retryable on the next save.
                try {
                    const staleness = require('./backup-staleness');
                    const ledger = staleness.readReceipts();
                    const rows = (ledger && ledger.byBrain) || {};
                    const artifactAlive = (rec) => {
                        if (!rec || typeof rec.fingerprint !== 'string' || !rec.fingerprint || !rec.artifact) return false;
                        const abs = path.resolve(process.cwd(), 'models', rec.artifact);
                        try {
                            const st = require('./primitives').lstatSync(abs, { throwIfNoEntry: false });
                            return !!(st && typeof st.isFile === 'function' && st.isFile());
                        } catch (e) { return false; }
                    };
                    if (brains.every((name) => artifactAlive(rows[name]))) {
                        const fx = await require('./transform').fingerprintBackupInput();
                        if (fx && fx.ok) {
                            knownFingerprint = fx.fingerprint;
                            if (brains.every((name) => rows[name].fingerprint === knownFingerprint)) {
                                pushResult = { piggybacked: false, why: 'unchanged', fingerprint: knownFingerprint, brains };
                                return pushResult;
                            }
                        }
                    }
                } catch (e) { /* fingerprint is an optimization; fall through to backup */ }
                const push = await this._activeBrainPush({ inputFingerprint: knownFingerprint });
                // only a COMPLETED (stamped) landing charges the window: a
                // failed push stays retryable on the very next save.
                if (push && push.ok) this._lastPiggybackPush = now;
                pushResult = { piggybacked: !!push.ok, push, brains };
                return pushResult;
            }, { waitMs: 0, staleMs: 120000, graceMs: 1000 });
            if (locked && locked.ok === false && locked.aborted) {
                return { piggybacked: false, why: 'in-flight', brains };
            }
            return pushResult || locked;
        } finally {
            this._piggybackInFlight = false;
        }
    }

    /**
     * (T1253-VANT-A37G3) A cheap bounded file-count probe: true when the
     * brain(s) hold more files than one inline backup should gather on a save
     * path (the big-brain state store has one file per memory). Stops counting
     * at the ceiling; never reads file contents.
     */
    _piggybackNeedsBackground(brains) {
        const sig = (brains || []).join(',');
        if (this._piggybackLargeCache && this._piggybackLargeCache.sig === sig) return true;
        const ceiling = 4000;
        const roots = [];
        for (const name of (brains || [])) {
            if (typeof name !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(name)) continue;
            roots.push(path.resolve('models', 'private', name));
            roots.push(path.resolve('models', 'public', name));
        }
        let count = 0;
        const primitives = require('./primitives');
        const walk = (dir, depth) => {
            if (depth > 8) return false;
            let names;
            try { names = primitives.readdirSync(dir); } catch (e) { return false; }
            for (const name of names) {
                if (name.startsWith('.')) continue;
                count++;
                if (count > ceiling) return true;
            }
            for (const name of names) {
                if (name.startsWith('.')) continue;
                let st;
                try { st = primitives.lstatSync(path.join(dir, name)); } catch (e) { continue; }
                if (st.isDirectory() && walk(path.join(dir, name), depth + 1)) return true;
            }
            return false;
        };
        let large = false;
        for (const root of roots) {
            if (walk(root, 0)) { large = true; break; }
        }
        if (large) this._piggybackLargeCache = { sig };
        return large;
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

    // T1245-VANT-HD72M: exposed for the streaming-writer pin (NaN/Infinity -> null).
    _writeJsonStreamAtomic,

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
     * (vant#590) Restore the nearest snapshot at or before a timestamp.
     */
    async restoreAt(at, options = {}) {
        return this.getInstance().restoreAt(at, options);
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

        // Record the input digest BEFORE gathering (T1245-VANT-HD72M): if a
        // concurrent write lands during the gather, the next piggyback sees a
        // different fingerprint and backs up again rather than skipping bytes
        // the landed artifact did not contain.
        let inputFingerprint = (typeof options.inputFingerprint === 'string' && options.inputFingerprint)
            ? options.inputFingerprint
            : null;
        if (!inputFingerprint) {
            try {
                const fx = await transform.fingerprintBackupInput();
                if (fx && fx.ok) inputFingerprint = fx.fingerprint;
            } catch (e) { /* an unreadable fingerprint never blocks the backup */ }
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
                // (round 14c) An ABSOLUTE sink — the watchdog's durable zone,
                // reached through allowConfiguredDestination — used to be handed
                // to the encoder as-is, and transform.toHorcrux vaf-blocks
                // absolute paths. Measured: every horcrux watchdog push failed
                // with 'Path traversal blocked' while the json lane landed, so
                // "using brain implies recent backup" was only true for
                // password-less installs. Anchor at the DESTINATION directory
                // and pass the bare file name: the encoder sees a relative path
                // (which vaf accepts) and the bytes still land at absSink.
                const absSink = path.isAbsolute(outPath);
                const safeRoot = absSink ? path.dirname(outPath) : process.cwd();
                const safeTarget = absSink ? path.basename(outPath) : outPath;
                const safe = await safeWriteHorcrux(safeTarget, {
                    ...toHorcruxOpts,
                    allowSecrets: true,
                    anchorRoot: safeRoot,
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
                // (round 420) On an at-rest encrypted install the payload is
                // sealed under the install storage key before it lands: the
                // module state (msg, teams, consensus, ...) must not sit in
                // clear inside the artifact. A stock install writes the plain
                // envelope as before.
                const jsonEnvelope = {
                    ...horcruxData,
                    payload: transform.sealArtifactSections(horcruxData.payload)
                };
                // T1245-VANT-HD72M: stream the artifact so a 42MB payload does
                // not need a second 42MB JS string plus a 42MB write buffer.
                _writeJsonStreamAtomic(jsonPath, jsonEnvelope);
                result = {
                    path: jsonPath,
                    // Filled from the real on-disk bytes below.
                    size: 0,
                    format: 'json',
                    encrypted: jsonEnvelope.payload !== horcruxData.payload
                };
                break;

            case 'incremental':
                // Delta from last backup
                result = await this._createIncremental(horcruxData, { ...options, outputPath: outPath });
                break;

            default:
                throw new errors.VantError('Unknown backup type', { code: errors.CODES.VAF_INPUT_INVALID });
        }

        // (round 14c) A ZERO-BYTE artifact was recorded as a good backup: only
        // safeWriteHorcrux's replaced-branch stat-ed the file, so a fresh sink
        // that wrote nothing (or a truncated json) still got listed, stamped in
        // the staleness ledger and reported as created. Nothing that cannot
        // hold bytes is a backup.
        const absResult = path.resolve(process.cwd(), String(result.path));
        let resultBytes = 0;
        try { resultBytes = fs.statSync(absResult).size; } catch (e) { /* named below */ }
        if (!resultBytes) {
            throw new errors.VantError('backup artifact is missing or empty: ' + result.path, { code: 'E_BACKUP_EMPTY' });
        }
        // Disk bytes are the receipt's truth, always: the incremental lane used
        // to report the COMPACT JSON length while writing a pretty-printed file
        // (CLI: 3,083 claimed / 5,502 on disk), and the horcrux lane's size came
        // from the helper rather than from the file that now exists.
        result.size = resultBytes;
        // T1251-VANT-ZHT2A: backups carry brain records (plaintext for the JSON
        // lane, encrypted bytes for the SVG lane). Keep every artifact owner-only
        // on POSIX, including a file replaced over a previously loose one.
        try { _chmodOwnerOnly(absResult); } catch (e) {
            throw new errors.VantError('backup artifact could not be made owner-only: ' + e.message, { code: errors.CODES.STORAGE_ERROR });
        }

        if (!options.quiet) console.log(`[BACKUP] Created: ${result.path} (${result.size} bytes, ${type})`);

        // Track backup. Keyed by the resolved artifact path, NOT the millisecond
        // stamp: two creates inside one tick collided in this map and one row
        // was lost.
        const backup = {
            type,
            path: result.path,
            size: result.size,
            timestamp: Date.now(),
            encrypted: type === 'horcrux',
            restorable: result.restorable !== false
        };
        _backups.set(_rowKey(backup), backup);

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
                    fingerprint: inputFingerprint,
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
        // Find last RESTORABLE full backup — a delta is never a base, and a
        // json backup is a full snapshot just as much as an svg one (restore()
        // accepts both), so it must be eligible. Restricting the search to
        // 'horcrux' meant a password-less install never found a base at all.
        const backups = this.list();
        const lastFull = backups.find(b => b.restorable !== false);

        let baseData = null;
        if (lastFull) {
            try {
                const transform = require('./transform');
                const envelope = await transform.fromHorcrux(lastFull.filepath || lastFull.path, {
                    password: options.password
                });
                // (round 14c) The delta was computed against the ENVELOPE
                // ({timestamp, version, payload}) instead of its payload, so
                // every corpus key read as missing on the base and the
                // "incremental" carried the whole corpus as `add`s. Diff what
                // actually travels.
                baseData = envelope && envelope.payload ? envelope.payload : null;
                if (!baseData) {
                    console.warn('[BACKUP] base backup carries no payload; this delta is a full snapshot');
                }
            } catch(e) {
                console.warn('[BACKUP] Could not load base for incremental:', e.message);
            }
        } else {
            console.warn('[BACKUP] no full backup found — this delta has NO BASE and cannot be applied');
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
        const outPath = options.outputPath;
        const deltaPath = outPath
            ? (/\.delta\.json$/i.test(outPath) ? outPath : String(outPath).replace(/\.(svg|json)$/i, '.delta.json'))
            : _defaultOutputPath('incremental');

        const deltaPackage = {
            timestamp: Date.now(),
            version: require('./version'),
            type: 'vant-horcrux',
            backupType: 'incremental',
            // (round 14c) A delta is OPS AGAINST A BASE, not a backup, and no
            // lane applies them — so the artifact says so itself and restore()
            // refuses it by shape. Base-before-delta is recorded by path and
            // timestamp; degraded means there was no base at all.
            restorable: false,
            base: lastFull ? String(lastFull.filepath || lastFull.path) : null,
            baseTimestamp: lastFull?.timestamp || null,
            degraded: !lastFull,
            // (round 420) The delta holds the same module state in its `add`
            // ops, so on an at-rest encrypted install it is sealed under the
            // install storage key like the full JSON payload.
            delta: require('./transform').sealArtifactPayload(delta)
        };

        // Serialize ONCE: the bytes written and the bytes reported must be the
        // same string (they drifted when one was pretty-printed and the other
        // was not).
        const serialized = JSON.stringify(deltaPackage, null, 2);
        require('./storage').atomicWrite(deltaPath, serialized, { mode: 0o600 });

        return {
            path: deltaPath,
            size: Buffer.byteLength(serialized, 'utf8'),
            format: 'incremental',
            encrypted: false,
            restorable: false,
            base: deltaPackage.base,
            baseTimestamp: deltaPackage.baseTimestamp,
            degraded: deltaPackage.degraded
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

        // (round 14c) Same law as restore(): a delta is not an invalid backup,
        // it is not a backup. A verdict that says "decode failed" would send an
        // operator hunting a corrupt file that is perfectly intact.
        if (_isDeltaPackage(backupPath)) {
            return {
                valid: false,
                restorable: false,
                code: 'E_BACKUP_DELTA_NOT_RESTORABLE',
                error: 'incremental delta — operations against a base snapshot, not directly restorable'
            };
        }

        // (round 58) Absence is not corruption. transform.validateHorcruxFile
        // answers a bare `File not found` error and _explainInvalidVerdict then
        // classifies it as a format failure, which sends an operator hunting a
        // corrupt container that was never there. Name the class up front.
        if (!backupPath || typeof backupPath !== 'string' || !_pathExists(backupPath)) {
            return {
                valid: false,
                restorable: false,
                absent: true,
                code: 'STORAGE_NOT_FOUND',
                error: 'File not found: ' + String(backupPath)
            };
        }

        // Use new file validator
        const result = await transform.validateHorcruxFile(backupPath, {
            password: options.password || process.env.VANT_BRAIN_PASSWORD,
            checkEncryption: options.checkEncryption !== false,
            strictVersion: options.strictVersion
        });

        // A failed verdict must NAME its class (password vs corruption) — the
        // raw validator answers an empty error for both.
        return await _explainInvalidVerdict(backupPath, result, options);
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

        if (!_pathExists(backupPath)) {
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
                const raw = await transform.validateHorcruxFile(backupPath, {
                    password: process.env.VANT_BRAIN_PASSWORD
                });
                // (round 14c) same reason-carrying verdict validate() returns,
                // so `info` and `validate` answer the SAME thing about one file.
                const validation = await _explainInvalidVerdict(backupPath, raw, {});
                info.timestamp = validation.timestamp;
                info.version = validation.version;
                info.valid = validation.valid;
                info.restorable = validation.valid === true;
                if (validation.code) info.code = validation.code;
                if (validation.error) info.error = validation.error;
            } else if (ext === '.json') {
                const content = JSON.parse(primitives.readFileSync(backupPath, 'utf8'));
                info.timestamp = content.timestamp;
                info.version = content.version;
                info.backupType = content.backupType;
                // (round 14c) The json branch never answered `valid` at all, so
                // info() and validate() disagreed on the same file and a delta
                // read exactly like a backup. Same verdict shape as the svg
                // branch, plus the delta's base.
                const delta = content.backupType === 'incremental' || content.restorable === false;
                info.restorable = !delta;
                info.valid = !delta && content.type === 'vant-horcrux' && !!content.payload;
                if (delta) {
                    info.base = content.base || null;
                    info.degraded = content.degraded === true;
                }
            }
        } catch(e) {
            // (round 68) A damaged artifact used to answer ONLY `error` -
            // no `valid`, no `restorable`, no code - so a caller that branches
            // on the verdict read a corrupt JSON backup as "unknown" while
            // validate() on the same file answered a definite false. Same
            // class as _explainInvalidVerdict, so the same classification.
            info.error = e.message;
            info.valid = false;
            info.restorable = false;
            info.code = /password|decrypt|gcm|auth|tag|uncipher/i.test(String(e.message || ''))
                ? 'E_BACKUP_PASSWORD'
                : 'E_BACKUP_CORRUPT';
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
            const config = typeof brain.withActiveBrain === 'function'
                ? brain.withActiveBrain(brainName, () => getBrainBackupConfig())
                : getBrainBackupConfig();
            results.byBrain[brainName] = config;
        } catch (e) {
            results.byBrain[brainName] = { error: e.message };
        }
    }

    return results;
}
