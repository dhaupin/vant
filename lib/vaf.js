/**
 * Vant Application Firewall (VAF) (v0.8.6)
 * WITH EVENT EMISSIONS - validation/policy checks emit globally
 *
 * Security layer for protecting Vant from malicious/malformed inputs:
 * - Input validation and sanitization
 * - Path traversal protection
 * - Injection prevention
 * - Rate limiting per agent/IP
 * - Content filtering
 * - Audit logging
 *
 * Usage:
 *   const vaf = require('./lib/vaf');
 *   vaf.check(input);           // throws on bad input
 *   vaf.sanitize(input);       // returns safe version
 *   vaf.isBlocked(ip);         // check rate limits
 */


// Control characters regex pattern - build from char codes to avoid ESLint no-control-regex
// The char codes are RANGE bounds (0x00-0x08, 0x0B-0x0C, 0x0E-0x1F, 0x7F):
// tab/LF/CR survive. Without the '-' joins the class matched only the seven
// bound characters themselves, so e.g. BEL (0x07) and ESC (0x1B) got through.
const _cc = String.fromCharCode;
const _CONTROL_CHARS = new RegExp('[' + _cc(0) + '-' + _cc(8) + _cc(11) + '-' + _cc(12) + _cc(14) + '-' + _cc(31) + _cc(127) + ']', 'g');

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

const path = require('path');
const fs = require('fs');
const _crypto = require('crypto');
const errors = require('./error');

// (r10) Routed through the shared gate.js helper. The old inline probe had
// two faults: it called sandbox.canRead()/canWrite() — the STATIC capability
// verdict, false-by-default for canWrite, so a naive "just throw" would deny
// every write in a stock install — and it swallowed its own refusal in
// `catch (e) {}` (the throw lived INSIDE the try), so an explicit deny never
// fired either. gate.js consults sandbox.can() (the union of static caps +
// sudo task scope + durable grants), allows the untouched stub with a
// one-time advisory, and ENFORCES once the sandbox is explicitly configured.
function _checkRead() {
    const gate = require('./gate');
    const verdict = gate.checkCapability('canRead', { scope: 'vaf' });
    if (!verdict.allowed) {
        throw new errors.VantError('Read permission required' + gate.refusalDetail(verdict), { code: errors.CODES.READ_PERMISSION_REQUIRED, retryable: false });
    }
}

function _checkWrite() {
    const gate = require('./gate');
    const verdict = gate.checkCapability('canWrite', { scope: 'vaf' });
    if (!verdict.allowed) {
        throw new errors.VantError('Write permission required' + gate.refusalDetail(verdict), { code: errors.CODES.WRITE_PERMISSION_REQUIRED, retryable: false });
    }
}

// Try to load config for security settings (lazy-loaded)
let _configModule = null;
function _getConfig() {
    if (!_configModule) {
        try {
            _configModule = require('./config');
        } catch (e) {
            // Config not available, use defaults
        }
    }
    return _configModule;
}

/**
 * CONFIGURATION
 * Overridden with `vant config set <KEY> <value>`: the bare names below are
 * read through config.get('<KEY>') from the brain config / vant.config.js.
 * NOT from the environment (MAX_BURST=20 does nothing) and NOT from config.ini
 * (config.js never parses it; only bin/sync.js reads that file, for the repo).
 */
const CONFIG = {
    // Rate limiting (from config or defaults; lazily resolved below)
    MAX_REQUESTS_PER_MINUTE: 60,
    MAX_REQUESTS_PER_HOUR: 1000,
    MAX_BURST: 10,

    // Input limits (from config or defaults; lazily resolved below)
    MAX_STRING_LENGTH: 100000,
    MAX_DEPTH: 5,
    MAX_ARRAY_LENGTH: 1000,

    // Path limits (from config or defaults; lazily resolved below)
    MAX_PATH_LENGTH: 4096,
    BLOCK_PATH_TRAVERSAL: true,

    // Audit settings (from config or defaults)
    AUDIT_LOG: true,
    AUDIT_FILE: '.audit.log',

    // Content patterns (detected as malicious)
    DANGEROUS_PATTERNS: [
        // MASSIVE repetition: 10+ repeats of same word - early block before parsing
        // Catches "10,000 vant vant vant..." troll attack
        /\b(\w+)(?:\s+\1){9,}/i,

        // EVIL FIX: Template injection ({{constructor}}, ${...}
        /\{\{.*\}\}/,
        /\$\{.*\}/,

        // Command stacking: specific to commands, NOT normal words like "bye bye"
        // These are high-risk command combinations that make no sense
        // Excludes common words like "go", "make" that are too common
        /\b(vant|node|docker|mcp|npm|yarn|pip|python|nodejs|bash|sh|perl|ruby|java|rust|cargo|cmake|gradle|maven|ant|helm|kubectl|git|gh|curl|wget|ssh|scp|rsync|tar|gzip|gunzip|zip|unzip)\s+\1\b/i,

        // PHP code blocks (not words like "bye bye")
        /<\?php/i,
        /<script/i,
        /javascript:/i,
        /on\w+\s*=/i,
        /<iframe/i,
        /eval\s*\(/i,
        /exec\s*\(/i,
        /system\s*\(/i,
        /shell_exec/i,
        /passthru/i,
        /proc_open/i,
        /popen\s*\(/i,
        /\brm\s+-rf\b/,
        /\bdd\s+if\b.*\bof\b/,
        /chmod\s+777/,
        /chown\s+/,
        /:\s*;\s*rm/,
        /\|\s*bash/,
        /\|\s*sh/,
        /\$\(.*\)/,
        /`.*`/,
        /\$\{.*\}/,

        // Shell metacharacters - command chaining/redirection
        /&&\s*\w+/,
        /\|\|\s*\w+/,
        /;\s*\w+/,
        /&\s*\w+/,
        /\|/,
        />\s*\//,
        /<\s*\//,
        />>\s*\//,

        // XML external entity attacks
        /<!ENTITY/,
        /<!ELEMENT/,
        /DTD\s+\"/,

        // SQL injection patterns
        /'\s+OR\s+'/i,
        /'\s+AND\s+'/i,
        /\bUNION\s+SELECT\b/i,
        /\bDROP\s+TABLE\b/i,
        /\bINSERT\s+INTO\b/i,
        /\bDELETE\s+FROM\b/i,
        /\bUPDATE\s+.*\s+SET\b/i,
        /\bEXEC\s*\(/i,
        /\bEXECUTE\s*\(/i,
        /\'\s*--/,
        /\/\*.*\*\//,
    ],

    // Audit-only patterns - these block in logs but NOT in user content
    // (newlines are valid in learnings/memories but break audit trail)
    AUDIT_PATTERNS: [
        /\n/,
        /\r\n/,
        /\r/
    ],

    // File extensions to block
    BLOCKED_EXTENSIONS: [
        // Executables / Native code
        '.exe', '.bat', '.cmd', '.sh', '.bash', '.ps1',
        '.dll', '.so', '.dylib',
        '.jar', '.class',
        '.msi', '.deb', '.rpm',
        // PHP variants (RCE - execute on server)
        '.php', '.php3', '.php4', '.php5', '.php7', '.php8', '.phtml', '.phar',
        // ASP/JSP (RCE - server-side execution)
        '.asp', '.aspx', '.jsp', '.jspx', '.do', '.action',
        // CGI/Shell scripts (RCE)
        '.cgi', '.pl', '.py', '.rb', '.perl'
    ],

    // Required headers for API calls
    REQUIRE_API_KEY: false,

    // Audit settings
    AUDIT_LOG: true,
    AUDIT_FILE: '.audit.log'
};

// (T1205-VANT-Z1KKV) Resolve config-backed VAF limits lazily on first read.
// Module load used to call config.get() immediately while the default sandbox
// was still untouched; with default-deny gate posture that read is refused
// before boot can configure the sandbox. Loading on first property access
// keeps the same values after boot configures capabilities, and falls back to
// the built-in defaults when config is unavailable (same intent as _getConfig).
const _vafConfigSpecs = [
    { key: 'MAX_REQUESTS_PER_MINUTE', fallback: 60, parse: (v) => parseInt(v || '60', 10) },
    { key: 'MAX_REQUESTS_PER_HOUR', fallback: 1000, parse: (v) => parseInt(v || '1000', 10) },
    { key: 'MAX_BURST', fallback: 10, parse: (v) => parseInt(v || '10', 10) },
    { key: 'MAX_STRING_LENGTH', fallback: 100000, parse: (v) => parseInt(v || '100000', 10) },
    { key: 'MAX_DEPTH', fallback: 5, parse: (v) => parseInt(v || '5', 10) },
    { key: 'MAX_ARRAY_LENGTH', fallback: 1000, parse: (v) => parseInt(v || '1000', 10) },
    { key: 'MAX_PATH_LENGTH', fallback: 4096, parse: (v) => parseInt(v || '4096', 10) },
    { key: 'BLOCK_PATH_TRAVERSAL', fallback: true, parse: (v) => v !== 'false' }
];
const _vafConfigValues = Object.create(null);
const _vafConfigOverrides = Object.create(null);
let _vafConfigLoaded = false;
function _loadVafConfig() {
    if (_vafConfigLoaded) return;
    _vafConfigLoaded = true;
    const cfg = _getConfig();
    for (const spec of _vafConfigSpecs) {
        let value = spec.fallback;
        if (cfg && typeof cfg.get === 'function') {
            try {
                const raw = cfg.get(spec.key);
                if (raw !== undefined && raw !== null) value = spec.parse(raw);
            } catch (e) { /* config unavailable or refused: keep the built-in default */ }
        }
        _vafConfigValues[spec.key] = value;
    }
}
for (const spec of _vafConfigSpecs) {
    Object.defineProperty(CONFIG, spec.key, {
        enumerable: true,
        configurable: true,
        get() {
            _loadVafConfig();
            return Object.prototype.hasOwnProperty.call(_vafConfigOverrides, spec.key)
                ? _vafConfigOverrides[spec.key] : _vafConfigValues[spec.key];
        },
        set(value) {
            _vafConfigOverrides[spec.key] = value;
        }
    });
}

/**
 * STATE
 */
const MAX_LOG_ENTRIES = 10000;  // Limit request log to prevent memory bloat
const BLOCKED_FILE = '.circuit-vaf.json';

// STATE (must precede _loadBlockedIPs call below)
let requestLog = [];  // { timestamp, ip, agent, endpoint }
// (T1023) ipHash -> { count, at }. The counter used to be a bare number
// that NOTHING ever removed: an attacker with many source addresses grew the
// map for the life of the process, and an address that had been blocked and
// served its penalty kept its row forever. The row is released when the block
// is applied (the block now carries the penalty), an aged row is swept, and the
// map has a hard ceiling.
let failedAttempts = new Map();  // ipHash -> { count, at }
// (T1023) audit buffer state - declared up here because a load-time call
// (the blocked-IP hydrate) reaches audit() before the function's own body runs.
const AUDIT_BUFFER_MAX = 200;
const AUDIT_FILE_MAX_BYTES = 1000000;
let _auditBuffer = [];
const MAX_TRACKED_FAILURES = 20000;
const FAILED_ATTEMPT_WINDOW_MS = 300000;  // the same 5 min the block lasts

function _sweepFailedAttempts(now = Date.now()) {
    for (const [key, row] of failedAttempts) {
        if (!row || now - row.at > FAILED_ATTEMPT_WINDOW_MS) failedAttempts.delete(key);
    }
    // Still over the ceiling after the age sweep (a flood of fresh
    // addresses): drop in insertion order, which is the oldest first.
    while (failedAttempts.size > MAX_TRACKED_FAILURES) {
        const oldest = failedAttempts.keys().next();
        if (oldest.done) break;
        failedAttempts.delete(oldest.value);
    }
}

// Lazy storage — blocked-IP persistence rides the storage/security chain
// (vaf path-check + capability gate + containment). Repo-root scoped.
// Note: vaf is loaded BY storage for path checks, so we must not hold a
// top-level circular require — lazy init only.
let _ipStore = null;
function _getStore() {
    if (!_ipStore) {
        // (pass 24) anchor: repo-root scoped store honors VANT_REPO_ROOT.
        _ipStore = new (require('./storage').FileStorage)({ basePath: require('./anchor').getRepoRoot() });
    }
    return _ipStore;
}

// (T1205-VANT-Z1KKV) Loaded lazily on first use: module load runs before
// boot configures the sandbox, and default-deny would refuse the storage
// audit write here. The map is empty until the first block/status read.
let blockedIPs = new Map();  // ip -> {until, reason}
let _blockedIPsLoaded = false;
function _ensureBlockedIPs() {
    if (_blockedIPsLoaded) return blockedIPs;
    _blockedIPsLoaded = true;
    blockedIPs = _loadBlockedIPs();
    return blockedIPs;
}

// Load blocked IPs from file (survives restarts)
function _loadBlockedIPs() {
    try {
        const raw = _getStore().read(BLOCKED_FILE);
        if (raw !== null) {
            const data = JSON.parse(raw);
            // Filter expired entries
            const now = Date.now();
            const valid = new Map();
            for (const [ip, entry] of Object.entries(data)) {
                if (entry.until > now) {
                    valid.set(ip, entry);
                }
            }
            audit('IP_BLOCKLIST_LOADED', { file: BLOCKED_FILE, count: valid.size });
            return valid;
        }
    } catch (e) {
        audit('IP_BLOCKLIST_LOAD_FAILED', { file: BLOCKED_FILE, error: e.message });
    }
    return new Map();
}

// Save blocked IPs to file (persists across restarts)
// (pass 111, S5/F12) MERGE-UNDER-LOCK, not a blind snapshot replace: two
// processes blocking different attacker IPs would otherwise clobber each
// other's whole blocklist, silently un-blocking a peer's entry. The block
// file is repo-global (not brain-scoped), so the lock root is too. Entries
// whose `until` has passed are dropped at merge time; the only delete path
// is expiry (isBlocked), so a later-`until` union is always safe.
// (pass 116, parity sweep) _saveBlockedIPs now returns the HONEST outcome:
//   {ok:true} | {ok:false, reason, aborted?:true}
// The old version discarded withLock's return, so a fail-closed abort was
// invisible to callers — an attacker block stayed memory-only while the
// framework kept treating the peer-durable defense as if it held. Callers
// surface this as {persisted:false, code:'E_SAVE_REFUSED'}.
// (pass 116 second finding) SYNC function + SYNC body → withLockSync; the
// async withLock wraps the outcome in a Promise and an unawaited `.aborted`
// read is always undefined.
function _saveBlockedIPs(opts = {}) {
    try {
        _ensureBlockedIPs();
        const lock = require('./lock');
        let failure = null;
        // (round 346, T1068-VANT-FQ54F) A DELETION must survive the merge. The merge
        // adopts live peer blocks from disk, so `clearBlocked` deleted the row
        // in memory, the merge read it straight back off disk and wrote it
        // again - "Unblocked 127.0.0.1" printed while the store still held it.
        // The removed set is the tombstone for this write only.
        const removed = new Set(Array.isArray(opts.removed) ? opts.removed : []);
        const out = lock.withLockSync(lock.pathForGlobal('vaf-blocked'), () => {
            try {
                let disk = {};
                try {
                    const raw = _getStore().read(BLOCKED_FILE);
                    if (raw) disk = JSON.parse(raw) || {};
                } catch (e) { /* unreadable disk — in-memory wins */ }
                const now = Date.now();
                const merged = {};
                for (const [ip, entry] of Object.entries(disk)) {
                    if (removed.has(ip)) continue; // an operator lifted this block
                    if (entry && entry.until > now) merged[ip] = entry; // adopt live peer blocks
                }
                for (const [ip, entry] of blockedIPs) { // Map iteration — Object.entries(map) is []
                    if (removed.has(ip)) continue;
                    const mine = merged[ip];
                    if (!mine || (entry && entry.until > mine.until)) merged[ip] = entry;
                }
                _getStore().write(BLOCKED_FILE, JSON.stringify(merged, null, 2));
            } catch (e) { failure = e; }
        }, { staleMs: 10000, waitMs: 8000 });
        if (failure) throw failure; // body errors surface through the outer catch
        if (out && out.aborted) {
            audit('IP_BLOCKLIST_SAVE_REFUSED', { file: BLOCKED_FILE, reason: out.reason });
            return { ok: false, reason: out.reason, aborted: true };
        }
        return { ok: true };
    } catch (e) {
        audit('IP_BLOCKLIST_SAVE_FAILED', { file: BLOCKED_FILE, error: e.message });
        return { ok: false, reason: 'write-failed: ' + e.message };
    }
}

/**
 * UTILITIES
 */
function getTimestamp() {
    return new Date().toISOString();
}

/**
 * The client address, and the ONE place the proxy question is answered.
 *
 * A forwarded header is CLIENT-SUPPLIED: trusting it by default lets any caller
 * mint a fresh rate-limit bucket per request (the budget bounds nothing) and aim
 * a block at a third party's address. So the socket peer is the answer unless
 * the deployment says it sits behind a trusted proxy. `VANT_TRUST_PROXY` is the
 * knob; `VANT_MCP_TRUST_PROXY` stays as the alias it has always been for the MCP
 * limiter, so an existing deployment keeps its behaviour and both surfaces read
 * the SAME decision (round 348, T1070-VANT-2QPWE).
 */
function trustProxyEnabled() {
    const raw = process.env.VANT_TRUST_PROXY || process.env.VANT_MCP_TRUST_PROXY || '';
    return /^(1|true|yes|on)$/i.test(String(raw).trim());
}

function getClientAddress(req, opts = {}) {
    const trust = opts.trustProxy === undefined ? trustProxyEnabled() : !!opts.trustProxy;
    const socket = (req && (req.socket?.remoteAddress || req.connection?.remoteAddress)) || 'unknown';
    if (!trust || !req || !req.headers) return socket;
    const forwarded = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim();
    const real = String(req.headers['x-real-ip'] || '').trim();
    return forwarded || real || socket;
}


function hashIP(ip) {
    // (Wave C) via lib/hash.js instead of direct crypto — 8-hex prefix kept
    return require('./hash').sha256(ip).substring(0, 8);
}

/**
 * AUDIT LOGGING
 */
// (T1023) The request log is a BEST-EFFORT diagnostic, and it used to cost
// a full read-modify-write of the whole file PER ROW: FileStorage has no
// append, so every failed authentication attempt re-read the log and rewrote
// it. Measured at 12ms per attempt on a 1KB log, growing with the file - i.e.
// quadratic in the number of attempts, driven by an unauthenticated source
// address. A login flood is exactly the traffic this log exists to record, so
// the cost landed on the victim.
//
// Rows are coalesced now: one read-modify-write per flush, and a flush happens
// when the buffer fills, when an address is blocked (the block's context must
// be durable), or on demand. The file also has a ceiling, so the read half
// cannot grow without bound. The durable, tamper-evident evidence chain is
// lib/audit.js (digests + anchor); this file is diagnostics.

function _flushAudit() {
    if (_auditBuffer.length === 0) return { flushed: 0 };
    const pending = _auditBuffer;
    _auditBuffer = [];
    try {
        const relPath = CONFIG.AUDIT_FILE;
        let existing = _getStore().read(relPath) || '';
        if (existing.length > AUDIT_FILE_MAX_BYTES) {
            // Keep the tail, on a line boundary, and say so.
            const tail = existing.slice(existing.length - AUDIT_FILE_MAX_BYTES);
            const cut = tail.indexOf('\n');
            existing = (cut >= 0 ? tail.slice(cut + 1) : tail);
        }
        _getStore().write(relPath, existing + pending.join(''));
        return { flushed: pending.length };
    } catch (e) {
        // Continue silently if audit fails - but the rows are not silently
        // resurrected: a lost flush is a lost diagnostic, not a lost verdict.
        // No `error` key: this is a diagnostic verdict, not a returned refusal,
        // and an uncoded `{ error }` reads as one to the refusal census.
        return { flushed: 0, ok: false, reason: e.message };
    }
}

function audit(action, details) {
    if (!CONFIG.AUDIT_LOG) return;
    _checkWrite();

    const entry = {
        timestamp: getTimestamp(),
        action,
        ...details
    };
    _auditBuffer.push(JSON.stringify(entry) + '\n');
    if (_auditBuffer.length >= AUDIT_BUFFER_MAX) _flushAudit();
}

/**
 * INPUT VALIDATION
 */

/**
 * Validate string input
 * @throws Error if invalid
 */
function validateString(value, options = {}) {
    const {
        minLength = 0,
        maxLength = CONFIG.MAX_STRING_LENGTH,
        allowEmpty = false,
        pattern = null,
        name = 'input'
    } = options;

    if (value === undefined || value === null) {
        if (allowEmpty) return;
        if (options.tryCatch) return { valid: false, reason: name + ' is required' };
        throw new errors.VantError(name + ' is required', { code: errors.CODES.VAF_REQUIRED_FIELD, retryable: false });
    }

    if (typeof value !== 'string') {
        if (options.tryCatch) return { valid: false, reason: name + ' must be a string' };
        throw new errors.VantError(name + ' must be a string', { code: errors.CODES.VAF_TYPE_INVALID, retryable: false });
    }

    const len = value.length;
    if (len < minLength) {
        if (options.tryCatch) return { valid: false, reason: name + ' too short' };
        throw new errors.VantError(name + ' too short: min ' + minLength, { code: errors.CODES.VAF_TOO_SHORT, retryable: false });
    }
    if (len > maxLength) {
        if (options.tryCatch) return { valid: false, reason: name + ' too long' };
        throw new errors.VantError(name + ' too long: max ' + maxLength, { code: errors.CODES.VAF_TOO_LONG, retryable: false });
    }

    if (pattern && !pattern.test(value)) {
        if (options.tryCatch) return { valid: false, reason: name + ' format invalid' };
        throw new errors.VantError(name + ' format invalid', { code: errors.CODES.VAF_TYPE_INVALID, retryable: false });
    }

    return true;
}

/**
 * Validate object input (with depth limit)
 */
function validateObject(obj, depth = 0) {
    if (depth > CONFIG.MAX_DEPTH) {
        throw new errors.VantError('Object depth too large: max ' + CONFIG.MAX_DEPTH, { code: errors.CODES.VAF_OBJECT_TOO_DEEP, retryable: false });
    }

    if (typeof obj !== 'object' || obj === null) {
        return;
    }

    if (Array.isArray(obj)) {
        if (obj.length > CONFIG.MAX_ARRAY_LENGTH) {
            throw new errors.VantError('Array too large: max ' + CONFIG.MAX_ARRAY_LENGTH, { code: errors.CODES.VAF_ARRAY_TOO_LARGE, retryable: false });
        }
        for (const item of obj) {
            validateObject(item, depth + 1);
        }
    } else {
        for (const key of Object.keys(obj)) {
            validateString(key, {maxLength: 200, name: 'object key'});
            validateObject(obj[key], depth + 1);
        }
    }
}

/**
 * PATH PROTECTION
 */

/**
 * The roots this code BELONGS TO: the install it was loaded from and an
 * explicit VANT_ROOT. A path inside one of them is the tree the tool was asked
 * to operate on, never a system path - even when the install itself sits under
 * a prefix the wall blocks (`/home/runner/work/...` on a CI runner,
 * `~/src/vant` on a developer machine). The cwd is deliberately NOT a root: the
 * library lane keeps round 57's wall for everything outside the install, and an
 * operator's typed destination rides `trustedOutputPath`.
 */
function _workspaceRoots() {
    const roots = [];
    const add = (candidate) => {
        if (!candidate || typeof candidate !== 'string') return;
        let abs;
        try { abs = path.resolve(candidate); } catch (e) { return; }
        // '/' and a bare drive are not workspaces: everything would be inside.
        if (abs === path.sep || /^[a-z]:[/\\]$/i.test(abs)) return;
        if (!roots.includes(abs)) roots.push(abs);
    };
    add(path.resolve(__dirname, '..'));
    add(process.env.VANT_ROOT);
    return roots;
}

function _isInsideWorkspace(normalized) {
    for (const root of _workspaceRoots()) {
        if (normalized === root) return true;
        if (normalized.startsWith(root.endsWith(path.sep) ? root : root + path.sep)) return true;
    }
    return false;
}

/**
 * Check for path traversal attempts
 * @returns {blocked: boolean, reason: string}
 */
function checkPathTraversal(inputPath) {
    if (typeof inputPath !== 'string') {
        return { blocked: true, reason: 'Path must be a string' };
    }
    if (!inputPath) {
        return {blocked: false};
    }

    // Check for null bytes first (already handled in checkContent, but defense in depth)
    if (inputPath.includes('\0')) {
        return {blocked: true, reason: 'Null byte injection detected'};
    }

    // P1-15: iterative URL-decode + Unicode normalization. Encoded traversal
    // (e.g. '%2e%2e%2f', '..%2f', double-encoded '..%252f', overlong UTF-8)
    // must not slip past the literal checks below. Decode until stable, then
    // run every check against BOTH the raw and decoded variants.
    let decoded = inputPath;
    for (let i = 0; i < 5; i++) {
        let next;
        try {
            next = decodeURIComponent(decoded);
        } catch (e) {
            // Malformed percent-encoding (e.g. overlong UTF-8 '%c0%ae').
            // We cannot know how a downstream consumer would decode it -
            // fail closed.
            return { blocked: true, reason: 'Malformed percent-encoding in path' };
        }
        try {
            next = next.normalize('NFKC');
        } catch (e) { /* not a string - keep */ }
        if (next === decoded) break;
        decoded = next;
    }

    const _checkVariant = (p) => {
        const normalized = path.normalize(p);

        // Sensitive system paths (Linux) - use startsWith only (not includes)
        // to avoid blocking paths like models/public/vant/boot/
        const blockedPrefixes = [
            '/etc/', '/usr/', '/bin/', '/sbin/', '/var/', '/root/',
            '/home/', '/tmp/', '/opt/', '/boot/', '/dev/', '/sys/',
            '/proc/', '/snap/'
        ];

        // The tree this process works in is not a system path: a workspace that
        // happens to live under a blocked prefix (a CI runner's /home/runner,
        // a developer's ~/src) still has to be writable. The allowance is
        // computed on the NORMALIZED path, so an escape (`<root>/../../x`)
        // normalizes OUT of the tree and stays blocked, and the `..` rule
        // below still sees the raw variant.
        const inWorkspace = _isInsideWorkspace(normalized);

        for (const prefix of blockedPrefixes) {
            if (!inWorkspace && normalized.startsWith(prefix)) {
                return {blocked: true, reason: 'Sensitive system path blocked'};
            }
        }

        // Also block absolute /lib/ and /lib64/ system paths
        if (normalized.startsWith('/lib/') || normalized.startsWith('/lib64/')) {
            return {blocked: true, reason: 'Sensitive system path blocked'};
        }

        // Windows paths (drive letters)
        if (normalized.match(/^[a-z]:[/\\]/i) || normalized.match(/^\\\\/)) {
            return {blocked: true, reason: 'Windows absolute path blocked'};
        }

        // Home directory expansion attempts. (issues #212) PREFIX-ANCHORED:
        // only a string that IS (or begins with) a home expansion is
        // blocked; a mid-string mention ('vant install lives at
        // ~/tools/vant') is prose and passes. A real path argument that
        // expands starts with the expansion, prose that mentions one does
        // not.
        if (normalized.startsWith('~') || normalized.startsWith('$HOME') || normalized.startsWith('$USER')) {
            return {blocked: true, reason: 'Home directory expansion blocked'};
        }

        // Check for traversal patterns. BARE '..' anywhere stays blocked
        // (P1-15): the NFKC fold turns 'a\u2025b' into 'a..b' and the
        // function must fail closed on every variant it could normalize
        // INTO a dot-dot. The #212 prose concern does not need a relaxation
        // HERE: owner-owned learn bodies ride the proseContent lane and
        // never reach this function at all (the lane routing above is the
        // check that keeps ordinary prose like '../other-dir' mentions
        // writable), and real path arguments deserve the strict rule.
        if (typeof normalized === 'string' && normalized.includes('..')) {
            return {blocked: true, reason: 'Path traversal detected'};
        }

        return null; // this variant is clean
    };

    // _checkVariant is pure: an undecodable-as-different input needs one pass (perf)
    for (const variant of (decoded === inputPath ? [inputPath] : [inputPath, decoded])) {
        const blocked = _checkVariant(variant);
        if (blocked) return blocked;
    }

    // Check path length
    if (inputPath.length > CONFIG.MAX_PATH_LENGTH) {
        return {blocked: true, reason: 'Path too long'};
    }

    return {blocked: false};
}

/**
 * Walk each existing path component from `root` down to `target` and refuse
 * when any component is a symlink. `path.relative` containment (below) is
 * purely lexical: it accepts `/root/link/secret.txt` even when `link` points
 * outside the root. This closes that escape — the check is best-effort
 * (a component that does not exist yet is fine, the caller creates it) and
 * never follows a link to decide.
 *
 * @returns {string|null} the offending path, or null when the walk is clean
 */
function _firstSymlinkComponent(root, target) {
    const base = path.resolve(root);
    const abs = path.resolve(target);
    const rel = path.relative(base, abs);
    if (rel === '') return null;
    let cur = base;
    for (const seg of rel.split(path.sep)) {
        if (seg === '' || seg === '.') continue;
        cur = path.join(cur, seg);
        try {
            if (fs.lstatSync(cur).isSymbolicLink()) return cur;
        } catch (e) {
            return null; // component absent — nothing to follow yet
        }
    }
    return null;
}

/**
 * Validate file path is within allowed directory
 */
function validateSafePath(inputPath, allowedDir) {
    if (inputPath === undefined || inputPath === null || inputPath === '') return true;
    if (typeof inputPath !== 'string') {
        throw new errors.VantError('Path must be a string', { code: errors.CODES.VAF_TYPE_INVALID, retryable: false });
    }

    const check = checkPathTraversal(inputPath);
    if (check.blocked) {
        throw new errors.VantError('Validation failed', { code: errors.CODES.VAF_VALIDATION_FAILED });
    }

    const brain = require('./brain');

    // Resolve and verify it's within allowed directory. path.relative gives
    // the canonical containment test: an absolute result (or one that steps
    // out with '..') means the target is outside `allowed`. The old
    // `resolved.startsWith(allowed)` check accepted sibling directories
    // whose names merely shared a prefix — allowed '/x/models/vant' let
    // '/x/models/vant-evil/…' through.
    const resolved = path.resolve(inputPath);
    const allowed = path.resolve(allowedDir || brain.getBrainPath());
    const rel = path.relative(allowed, resolved);
    if (rel !== '' && (rel === '..' || rel.startsWith('..' + path.sep) || path.isAbsolute(rel))) {
        throw new errors.VantError('Path outside allowed directory', { code: errors.CODES.PATH_OUTSIDE_ALLOWED_DIRECTORY, retryable: false });
    }
    // Lexical containment is not enough: a symlinked component inside
    // `allowed` still lands the write/read outside the root.
    const link = _firstSymlinkComponent(allowed, resolved);
    if (link) {
        throw new errors.VantError('Path traverses a symlink outside the allowed directory', { code: errors.CODES.PATH_OUTSIDE_ALLOWED_DIRECTORY, retryable: false });
    }

    return true;
}

/**
 * CONTENT FILTERING
 */

// (issues #212/#213) THE PROSE LANE. Owner-owned learn/remember content
// (lib/memory.js learn, brain.write body) is AGENT VOICE, not a command
// line: it legitimately contains ' ~', '../', /home/ paths, semicolons,
// pipes (markdown tables), && and || as English conjunctions. The blanket
// DANGEROUS_PATTERNS metacharacter scan made every such note unwriteable
// (quietly — exit 1, nothing persisted). PROSE_PATTERNS keeps the
// payload-realistic checks and drops the bare metacharacter heuristics:
// template/command idioms only fire when followed by an identifier, a
// structural $()/`:`; rm` shell cue, or a true command payload
// (<script, javascript:, rm -rf, dd, chmod 777, stacking troll).
const PROSE_PATTERNS = [
    // MASSIVE repetition (the "10,000 vant vant vant" troll)
    /\b(\w+)(?:\s+\1){9,}/i,

    // Template/command idioms ONLY when followed by an identifier (the
    // bare '}}' free form kept firing on the | of markdown tables and on
    // prose that merely MENTIONS '${' brackets)
    /\{\{\s*\w/,
    /\$\{\s*\w/,

    // Structural shell cues (prose almost never contains these)
    /\$\(/,
    /:\s*;\s*rm/,

    // Real payload shapes
    /<\?php/i,
    /<script/i,
    /javascript:/i,
    /<iframe/i,
    /on\w+\s*=\s*[\w'\"]/i,
    /\brm\s+-rf\b/i,
    /\bdd\s+if\b.*\bof\b/i,
    /\bchmod\s+777\b/,
    /\|\s*bash/i,
    /\|\s*sh/i,

    // Piping to a shell-binding word (curl/wget ... | bash|sh) is the
    // proxied payload class; a bare '|' (a table cell, 'a | b') is prose.
    /\b(wget|curl)\s+[^;|]{0,2000}\|\s*(ba)?sh\b/i
];

// (issues #212/#213) ERROR ACTIONABILITY helpers: a refusal that does not
// name WHERE it fired forces the agent to read vaf.js source to rephrase.
function _firstMatchOffset(content, pattern) {
    try {
        const m = content.match(pattern);
        return m && typeof m.index === 'number' ? m.index : null;
    } catch (e) { return null; }
}

function _snippetAt(content, offset) {
    if (offset === null || offset === undefined) return null;
    const start = Math.max(0, offset - 20);
    return content.substring(start, offset + 44).replace(/[\r\n]+/g, ' ');
}

/**
 * Check content for dangerous patterns
 * @param {string} content - Content to check
 * @param {object} [options] - { prose: boolean } - prose lane uses the
 *   narrowed PROSE_PATTERNS set (agent-voice learn content), keeping the
 *   payload checks while dropping the bare-metacharacter heuristics that
 *   fired on ordinary English (issues #212/#213).
 * @returns {blocked: boolean, pattern: string, offset?: number, snippet?: string}
 */
function checkContent(content, options = {}) {
    if (!content || typeof content !== 'string') {
        return {blocked: false};
    }

    const patterns = options.prose ? PROSE_PATTERNS : CONFIG.DANGEROUS_PATTERNS;

    // Decode URL encoding to catch encoded attacks
    let decoded = content;
    try {
        decoded = decodeURIComponent(content);
    } catch(e) {
        // If decode fails, check both encoded and decoded
    }

    // Check decoded content first (covers %3Cscript etc)
    for (const pattern of patterns) {
        if (pattern.test(decoded)) {
            return {
                blocked: true,
                pattern: pattern.toString(),
                decoded: true,
                offset: _firstMatchOffset(decoded, pattern),
                snippet: _snippetAt(decoded, _firstMatchOffset(decoded, pattern))
            };
        }
    }

    // Also check original (for edge cases). When decoding changed nothing,
    // a stateless (non-g/y) pattern already answered for these exact bytes
    // above — re-running it doubled the scan on every clean input (perf).
    const unchanged = decoded === content;
    for (const pattern of patterns) {
        if (unchanged && !pattern.global && !pattern.sticky) continue;
        if (pattern.test(content)) {
            return {
                blocked: true,
                pattern: pattern.toString(),
                offset: _firstMatchOffset(content, pattern),
                snippet: _snippetAt(content, _firstMatchOffset(content, pattern))
            };
        }
    }

    // Check for null bytes
    if (content.includes('\0')) {
        return {
            blocked: true,
            pattern: '/\\0/'
        };
    }

    return {blocked: false};
}

/**
 * Check for recursive/stacked words pattern
 * @param {string} content - Content to check
 * @param {number} minRepeats - Minimum times word must repeat (default: 2)
 * @returns {blocked: boolean, matches: string[]}
 */
function checkWordStacking(content, minRepeats = 2) {
    if (!content || typeof content !== 'string') {
        return {blocked: false, matches: []};
    }

    // (T1057) A malformed threshold used to DISABLE the check silently: the
    // number is interpolated into a quantifier, so `'abc'` became `{NaN,}` and
    // `0` became `{-1,}` - both compile, neither can match, and the validator
    // answered "not blocked" for input it exists to block. The threshold is a
    // floor now, not a hole: a non-integer falls back to the documented default
    // and a value below it cannot weaken the check.
    const repeats = Number.isInteger(minRepeats) ? Math.max(2, minRepeats) : 2;

    const matches = [];

    // Pattern: word repeated N times (or more)
    const pattern = new RegExp(`\\b(\\w+)(?:\\s+\\1){${repeats - 1},}\\b`, 'gi');
    let match;
    while ((match = pattern.exec(content)) !== null) {
        matches.push(match[1]);
    }

    return {
        blocked: matches.length > 0,
        matches: [...new Set(matches)] // Unique only
    };
}

/**
 * Check for command-specific stacking (docker docker, vant vant, etc)
 * @param {string} content - Content to check
 * @returns {blocked: boolean, matched: string}
 */
function checkCommandStacking(content) {
    if (!content || typeof content !== 'string') {
        return {blocked: false, matched: null};
    }

    // Check against DANGEROUS_PATTERNS for command injection
    for (const pattern of CONFIG.DANGEROUS_PATTERNS) {
        if (pattern.test(content)) {
            return {
                blocked: true,
                matched: pattern.toString()
            };
        }
    }

    return {blocked: false, matched: null};
}

/**
 * Scan and sanitize content
 * @returns {safe: string, cleaned: boolean}
 */
function sanitizeContent(content) {
    if (!content || typeof content !== 'string') {
        return {safe: content, cleaned: false};
    }

    let cleaned = content;
    let wasCleaned = false;

    // Remove null bytes
    if (cleaned.includes('\0')) {
        cleaned = cleaned.replace(/\0/g, '');
        wasCleaned = true;
    }

    // Trim to max length
    if (cleaned.length > CONFIG.MAX_STRING_LENGTH) {
        cleaned = cleaned.substring(0, CONFIG.MAX_STRING_LENGTH);
        wasCleaned = true;
    }

    return {safe: cleaned, cleaned: wasCleaned};
}

/**
 * Check if file extension is blocked - checks ALL extensions in filename
 * Edge case: shell.php.txt should be blocked (.php inside!)
 */
function checkFileExtension(filename) {
    if (typeof filename !== 'string') {
        return { blocked: true, reason: 'File name must be a string' };
    }
    if (!filename) return {blocked: false};

    // Check ALL extensions in filename (split by dot)
    const parts = filename.toLowerCase().split('.');
    for (let i = 1; i < parts.length; i++) {  // skip empty first part
        const ext = '.' + parts[i];
        if (CONFIG.BLOCKED_EXTENSIONS.includes(ext)) {
            return {
                blocked: true,
                extension: ext,
                originalFilename: filename
            };
        }
    }

    return {blocked: false};
}

/**
 * RATE LIMITING
 */

/**
 * Check rate limit for IP
 * @returns {allowed: boolean, remaining: number, resetAt: number}
 */
function checkRateLimit(ip, endpoint = 'default') {
    const now = Date.now();
    const _key = `${hashIP(ip)}:${endpoint}`;

    // Clean old entries (older than 1 hour)
    requestLog = requestLog.filter(r => now - r.timestamp < 3600000);

    // Trim if over MAX_LOG_ENTRIES to prevent unbounded growth
    // Keep most recent entries
    if (requestLog.length > MAX_LOG_ENTRIES) {
        requestLog = requestLog.slice(-MAX_LOG_ENTRIES);
    }

    // Count requests in last minute
    const lastMinute = requestLog.filter(r =>
        r.ip === ip && now - r.timestamp < 60000
    ).length;

    // Count requests in last hour
    const lastHour = requestLog.filter(r => r.ip === ip).length;

    // Check limits. lastMinute/lastHour count the PRIOR requests, so the
    // window is full at `>=`: the old `>` admitted limit+1 per window.
    if (lastMinute >= CONFIG.MAX_REQUESTS_PER_MINUTE) {
        return {
            allowed: false,
            remaining: 0,
            resetAt: now + 60000,
            reason: 'Rate limit exceeded (per minute)'
        };
    }

    if (lastHour >= CONFIG.MAX_REQUESTS_PER_HOUR) {
        return {
            allowed: false,
            remaining: 0,
            resetAt: now + 3600000,
            reason: 'Rate limit exceeded (per hour)'
        };
    }

    // Log this request
    requestLog.push({timestamp: now, ip, endpoint});

    return {
        allowed: true,
        remaining: CONFIG.MAX_REQUESTS_PER_MINUTE - lastMinute - 1, // this request counts
        resetAt: now + 60000
    };
}

/**
 * Record failed attempt
 */
function recordFailedAttempt(ip, reason) {
    const key = hashIP(ip);
    const now = Date.now();
    const prev = failedAttempts.get(key);
    const count = ((prev && prev.count) || 0) + 1;
    failedAttempts.set(key, { count, at: now });
    if (failedAttempts.size > MAX_TRACKED_FAILURES) _sweepFailedAttempts(now);

    // Block after too many failures
    if (count > 5) {
        _ensureBlockedIPs();
        // The block carries the penalty; the counter row is done. Keeping it
        // meant a blocked address stayed resident forever (T1023).
        failedAttempts.delete(key);
        blockedIPs.set(ip, {
            until: Date.now() + 300000,  // 5 min block
            reason: reason || 'Too many failed attempts'
        });
        // (pass 116) Surface the persistence outcome: the block IS active in
        // this process, but {persisted:false, code:'E_SAVE_REFUSED'} tells
        // the caller when the durable hold was refused (memory-only until a
        // later save lands).
        const save = _saveBlockedIPs();  // Persist to file (honest outcome)
        const res = { count, blocked: true, persisted: !!save.ok };
        audit('FAILED_ATTEMPT', { ip: key, reason, count, blocked: true });
        _flushAudit();  // the block's context is durable with the block
        return save.ok ? res : { ...res, code: 'E_SAVE_REFUSED', reason: save.reason };
    }

    audit('FAILED_ATTEMPT', { ip: key, reason, count });
    return { count, blocked: false };
}

/**
 * Check if IP is blocked
 */
/**
 * (round 346, T1068-VANT-FQ54F) Lift a block. A block is a 5-minute penalty keyed on an
 * address, and on a loopback pod the address is the operator's own host: after
 * five wrong keys every caller from that host is refused, including the one
 * holding the right key. The refusal names `vant vaf unblock <ip>` because a
 * refusal whose escape hatch exists only in the source is a dead end (round 85).
 */
function clearBlocked(ip) {
    _ensureBlockedIPs();
    const had = blockedIPs.delete(ip);
    // Save unconditionally: the row may live only on disk (a peer's block), and
    // a no-op here would answer "nothing to lift" for a block that IS in force.
    const save = _saveBlockedIPs({ removed: [ip] });
    const stillBlocked = isBlocked(ip).blocked;
    return { cleared: had || !stillBlocked, persisted: !!(save && save.ok), stillBlocked };
}

/**
 * The LIVE blocks, as data (round 349, T1071-VANT-GX4PR).
 *
 * `getStatus().state.blockedIPs` is a COUNT, and a count is not auditable: the
 * refusal names `vant vaf unblock <ip>`, the operator asks health what is wrong,
 * and health could not name the address it was refusing. Expired rows are
 * dropped as they are read (the same lazy expiry `isBlocked` performs).
 *
 * @returns {Array<{ip: string, until: number, reason: string, secondsLeft: number}>}
 */
function blockedList(now = Date.now()) {
    _ensureBlockedIPs();
    const out = [];
    for (const [ip, block] of blockedIPs.entries()) {
        if (!block || !(block.until > now)) continue;
        out.push({
            ip,
            until: block.until,
            reason: block.reason || 'unknown',
            secondsLeft: Math.max(1, Math.ceil((block.until - now) / 1000))
        });
    }
    return out.sort((a, b) => b.until - a.until);
}

function isBlocked(ip) {
    _ensureBlockedIPs();
    const block = blockedIPs.get(ip);
    if (!block) return {blocked: false};

    if (Date.now() > block.until) {
        blockedIPs.delete(ip);
        _saveBlockedIPs();  // Persist removal
        return {blocked: false};
    }

    return {
        blocked: true,
        until: block.until,
        reason: block.reason
    };
}

/**
 * (round 57) A per-field `required: ['a', 'b']` entry is satisfied only by a
 * present, non-empty value. An empty array/object is PRESENT (a caller asking
 * for a field is not asking it to be non-empty); NaN is not a value.
 */
function _isEmptyRequiredValue(v) {
    if (v === undefined || v === null) return true;
    if (typeof v === 'string') return v.trim() === '';
    if (typeof v === 'number') return Number.isNaN(v);
    return false;
}

/**
 * MAIN CHECK FUNCTION
 * Throws on any security issue
 *
 * @param {string} input - Input to validate
 * @param {object} options - { type, name, required, maxLength, allowContent, category }
 *   - type: 'string', 'object', 'path', 'file' (default: 'string')
 *   - name: Input name for error messages
 *   - required: Required or optional (default: true). On the object lane an
 *     ARRAY names the required FIELDS (each must be present and non-empty); a
 *     boolean keeps its blanket meaning. Any other lane refuses the array form
 *     typed rather than coercing it to `true`.
 *   - maxLength: Max string length
 *   - allowContent: Skip content pattern check (default: false)
 *     Set to true for learnings/memories categories that legitimately have newlines
 *   - category: Memory category for audit trail
 */
function check(input, options = {}) {
    // FLEXIBLE CTX: Handle both direct input and ctx object
    // ctx object can have: input, name, operation, or be the input itself
    let actualInput = input;
    let actualOptions = options;

    if (input && typeof input === 'object') {
        const ctx = input;
        // (round 55) `check(obj)` used to collapse EVERY object to
        // `ctx.input || ctx.text || ctx.query || ctx.name || ''` - so a bare
        // object was validated as an empty string: with required:true it threw
        // "ctx.input is required" (VAF_TOO_SHORT for a default string check),
        // and with required:false it validated NOTHING and answered true. An
        // object that is not a ctx wrapper is now either the object itself
        // (when the caller asked for `type:'object'`) or a named type refusal -
        // never a silently-validated ''. `input`/`text`/`query` still select the
        // ctx form; a lone `name` only does so on the string lane, because an
        // object payload can legitimately carry a `name` field of its own.
        const hasCtxPayload = ctx.input !== undefined || ctx.text !== undefined || ctx.query !== undefined;
        const isObjectCheck = options && options.type === 'object';
        if (hasCtxPayload || (!isObjectCheck && ctx.name !== undefined)) {
            actualInput = ctx.input || ctx.text || ctx.query || ctx.name || '';
            actualOptions = {
                ...options,
                name: options.name || ctx.operation || 'ctx.input',
                // Pass through for audit
                _ctx: ctx
            };
        } else if (isObjectCheck) {
            // The object IS the input: validate its depth, key lengths and
            // values the same way a ctx-wrapped payload is validated.
            actualInput = input;
        } else {
            const kind = Array.isArray(input) ? 'array' : 'object';
            throw new errors.VantError(
                (options.name || 'input') + ' must be a string (got ' + kind + ')' +
                "; pass { type: 'object' } to validate an object",
                { code: errors.CODES.VAF_TYPE_INVALID, retryable: false }
            );
        }
    }

    const {
        type = 'string',     // string, object, path, file
        name = 'input',
        required = true,
        maxLength = CONFIG.MAX_STRING_LENGTH,
        allowContent = false,  // NEW: Skip content check for memory content
        blobContent = false,   // (P4 RAG seam) internal doc-content embedding: length gate ONLY
        proseContent = false,  // (issues #212/#213) owner-owned prose (learn/remember bodies):
                               // narrowed PROSE_PATTERNS scan, path scan skipped — see
                               // lib/pipeline.js runChain (library-internal, callers
                               // never set it from tool schemas)
        category = null       // NEW: For audit trail (learnings, memories, etc)
    } = actualOptions;

    // (round 57) `required` was documented as a boolean, but an ARRAY form was
    // silently coerced to `true` by truthiness: `check({b:1}, {type:'object',
    // required:['a']})` validated a payload with no `a` and answered true, and
    // the same array on the string lane did the same. Per-field requirements
    // are now real on the object lane and a typed refusal on every other lane.
    const requiredFields = Array.isArray(required)
        ? required.filter((f) => typeof f === 'string' && f.length > 0)
        : null;
    if (requiredFields && type !== 'object') {
        throw new errors.VantError(
            name + ": per-field `required` applies to { type: 'object' } only (got " + type + ')',
            { code: errors.CODES.VAF_INPUT_INVALID, retryable: false }
        );
    }
    // A non-empty array is a per-field contract, not the boolean blanket
    // requirement; an empty array states "no field is required".
    const requiredFlag = requiredFields ? false : required;

    // Handle different input types
    switch (type) {
        case 'string':
            validateString(actualInput, {
                minLength: requiredFlag ? 1 : 0,
                maxLength,
                name,
                pattern: actualOptions.pattern
            });

            // (P4 RAG seam, prd-web pass 224) blobContent: INTERNAL
            // corpus-side embeddings (lib/search.js semantic scorer) are
            // owner-OWNED document content, not caller input - they pass
            // the length gate above and NOTHING else. The path and content
            // pattern scans are caller-input tools: a brain doc can
            // legitimately contain /tmp/ prose, ../ references,
            // percent-encode examples and script tags - a scan over 20k
            // doc characters is noise, and permanently blocked the entire
            // semantic-search surface. Callers NEVER reach this flag: it
            // only rides ctx.options (library options), and the MCP tool
            // schemas expose no such field. The caller-input path keeps
            // every scan.
            if (blobContent) {
                break;
            }

            // (issues #212/#213) proseContent: OWNER-OWNED AGENT VOICE (the
            // learn/runChain body lane). A learn body is never used as a
            // path — the traversal risk lives in category/key, which the
            // caller validates separately — so the path scan is skipped and
            // the content scan runs in the narrowed prose lane (payload
            // checks kept, bare metacharacter heuristics dropped).
            if (proseContent) {
                const proseCheck = checkContent(actualInput, { prose: true });
                if (proseCheck.blocked) {
                    _emit('vaf:blocked', { reason: proseCheck.pattern, type: 'content', mode: 'prose', timestamp: Date.now() });
                    audit('BLOCKED_CONTENT', {
                        name,
                        category,
                        mode: 'prose',
                        pattern: proseCheck.pattern,
                        offset: proseCheck.offset,
                        snippet: proseCheck.snippet || actualInput.substring(0, 50)
                    });
                    throw new errors.VantError('Content blocked (prose lane): ' + proseCheck.pattern +
                        ' (in ' + name + (proseCheck.offset !== null && proseCheck.offset !== undefined ? ' at offset ' + proseCheck.offset : '') +
                        (proseCheck.snippet ? ': "' + proseCheck.snippet + '"' : '') + ')',
                        { code: errors.CODES.VAF_CONTENT_BLOCKED, retryable: false });
                }
                break;
            }

            // EVIL FIX: Check path traversal for ALL strings (defense in depth)
            const pathCheck = checkPathTraversal(actualInput);
            if (pathCheck.blocked) {
                // EVENT: security blocked
                _emit('vaf:blocked', { reason: pathCheck.reason, type: 'path', timestamp: Date.now() });

                audit('BLOCKED_PATH', {path: actualInput, reason: pathCheck.reason});
                // (issues #212) ACTIONABLE refusal: name the rule and the field.
                throw new errors.VantError('Path blocked: ' + pathCheck.reason + ' (in ' + name + ')',
                    { code: errors.CODES.SECURITY_PATH_TRAVERSAL, retryable: false });
            }

            // Check content - but allow bypass for memory content (learnings, memories, etc)
            // that legitimately have newlines and special chars
            if (!allowContent) {
                const contentCheck = checkContent(actualInput);
                if (contentCheck.blocked) {
                    // EVENT: security blocked
                    _emit('vaf:blocked', { reason: contentCheck.pattern, type: 'content', timestamp: Date.now() });

                    audit('BLOCKED_CONTENT', {
                        name,
                        category,
                        pattern: contentCheck.pattern,
                        snippet: actualInput.substring(0, 50)
                    });
                    throw new errors.VantError('Content blocked: ' + contentCheck.pattern +
                        ' (in ' + name + (contentCheck.offset !== null && contentCheck.offset !== undefined ? ' at offset ' + contentCheck.offset : '') +
                        (contentCheck.snippet ? ': "' + contentCheck.snippet + '"' : '') + ')',
                        { code: errors.CODES.VAF_CONTENT_BLOCKED, retryable: false });
                }
            }
            break;

        case 'object':
            if (requiredFields && requiredFields.length) {
                // Absent input names every missing field at once, so a caller
                // is not told "required" while a schema says which fields.
                if (!actualInput || typeof actualInput !== 'object' || Array.isArray(actualInput)) {
                    throw new errors.VantError(
                        name + ' is missing required field(s): ' + requiredFields.join(', '),
                        { code: errors.CODES.VAF_REQUIRED_FIELD, retryable: false }
                    );
                }
                const missing = requiredFields.filter((f) =>
                    !Object.prototype.hasOwnProperty.call(actualInput, f) || _isEmptyRequiredValue(actualInput[f]));
                if (missing.length) {
                    throw new errors.VantError(
                        name + ' is missing required field(s): ' + missing.join(', '),
                        { code: errors.CODES.VAF_REQUIRED_FIELD, retryable: false }
                    );
                }
            }
            if (requiredFlag && !actualInput) {
                throw new errors.VantError(name + ' is required', { code: errors.CODES.VAF_REQUIRED_FIELD, retryable: false });
            }
            if (actualInput) {
                validateObject(actualInput);
            }
            break;

        case 'path':
            if (actualInput === undefined || actualInput === null || actualInput === ''
                || (typeof actualInput === 'string' && actualInput.trim() === '')) {
                if (requiredFlag) {
                    throw new errors.VantError(name + ' is required', { code: errors.CODES.VAF_REQUIRED_FIELD, retryable: false });
                }
                break;
            }
            if (typeof actualInput !== 'string') {
                throw new errors.VantError(name + ' must be a string', { code: errors.CODES.VAF_TYPE_INVALID, retryable: false });
            }
            {
                const pathCheck = checkPathTraversal(actualInput);
                if (pathCheck.blocked) {
                    audit('BLOCKED_PATH', {path: actualInput, reason: pathCheck.reason});
                    throw new errors.VantError('Path blocked', { code: errors.CODES.SECURITY_PATH_TRAVERSAL });
                }
            }
            break;

        case 'file':
            if (actualInput === undefined || actualInput === null || actualInput === ''
                || (typeof actualInput === 'string' && actualInput.trim() === '')) {
                if (requiredFlag) {
                    throw new errors.VantError(name + ' is required', { code: errors.CODES.VAF_REQUIRED_FIELD, retryable: false });
                }
                break;
            }
            if (typeof actualInput !== 'string') {
                throw new errors.VantError(name + ' must be a string', { code: errors.CODES.VAF_TYPE_INVALID, retryable: false });
            }
            {
                const extCheck = checkFileExtension(actualInput);
                if (extCheck.blocked) {
                    audit('BLOCKED_FILE', {file: actualInput, ext: extCheck.extension});
                    throw new errors.VantError('File type not allowed: ' + extCheck.extension, { code: errors.CODES.VAF_FILE_TYPE, retryable: false });
                }

                const pathCheck = checkPathTraversal(actualInput);
                if (pathCheck.blocked) {
                    throw new errors.VantError('Path blocked', { code: errors.CODES.SECURITY_PATH_TRAVERSAL });
                }
            }
            break;

        default:
            throw new errors.VantError('Unknown type: ' + type, { code: errors.CODES.VAF_TYPE_INVALID, retryable: false });
    }

    return true;
}

/**
 * SANITIZE FUNCTION
 * Returns safe version of input
 */
function sanitize(input, options = {}) {
    const {type = 'string'} = options;

    if (!input) return input;

    switch (type) {
        case 'string':
            return sanitizeContent(input).safe;

        case 'path':
            return path.basename(input);

        default:
            return input;
    }
}

/**
 * MIDDLEWARE FACTORY
 * Returns Express/Koa middleware
 */
function middleware() {
    return (req, res, next) => {
        try {
            const ip = getClientAddress(req);

            // Check if blocked
            const block = isBlocked(ip);
            if (block.blocked) {
                audit('BLOCKED_IP', {ip: hashIP(ip)});
                // (round 122) a temporary IP block names its class and its
                // wait like the 429 branch: the Retry-After header counts the
                // seconds to `until`, and the body carries the same value plus
                // the typed code BLOCKED_IP (table 403). A block with no
                // usable `until` sends no header and no hint.
                const rawUntil = Number(block.until);
                const secs = Number.isFinite(rawUntil)
                    ? Math.max(1, Math.ceil((rawUntil - Date.now()) / 1000))
                    : null;
                if (secs !== null) {
                    if (res && typeof res.setHeader === 'function') res.setHeader('Retry-After', String(secs));
                    else if (res && typeof res.set === 'function') res.set('Retry-After', String(secs));
                }
                const blockedBody = {
                    error: 'Blocked',
                    until: block.until,
                    reason: block.reason,
                    code: 'BLOCKED_IP'
                };
                if (secs !== null) blockedBody.retryAfterSeconds = secs;
                return res.status(403).json(blockedBody);
            }

            // Rate limit
            const rate = checkRateLimit(ip, req.path);
            if (!rate.allowed) {
                // (round 119) the 429 names its wait like the doors do: the
                // Retry-After header (seconds to resetAt) and the body carry
                // the same value, and the typed code rides the body.
                const rawReset = Number(rate.resetAt);
                const secs = Number.isFinite(rawReset)
                    ? Math.max(1, Math.ceil((rawReset - Date.now()) / 1000))
                    : 60;
                if (res && typeof res.setHeader === 'function') res.setHeader('Retry-After', String(secs));
                else if (res && typeof res.set === 'function') res.set('Retry-After', String(secs));
                return res.status(429).json({
                    error: rate.reason,
                    resetAt: rate.resetAt,
                    code: 'RATE_LIMIT_EXCEEDED',
                    retryAfterSeconds: secs
                });
            }

            // Attach to request
            req.vaf = {
                ip: hashIP(ip),
                rate
            };

            next();
        } catch (e) {
            res.status(400).json({error: e.message});
        }
    };
}

/**
 * GET STATUS
 */
function getStatus() {
    return {
        config: {
            maxRequestsPerMinute: CONFIG.MAX_REQUESTS_PER_MINUTE,
            maxStringLength: CONFIG.MAX_STRING_LENGTH,
            maxDepth: CONFIG.MAX_DEPTH,
            blockedExtensions: CONFIG.BLOCKED_EXTENSIONS
        },
        state: {
            activeIPs: new Set(requestLog.map(r => r.ip)).size,
            blockedIPs: _ensureBlockedIPs().size,
            failedAttempts: failedAttempts.size
        }
    };
}

/**
 * RESET
 */
function reset() {
    requestLog = [];
    // Don't clear blockedIPs - that's persistent
}

module.exports = {
    getClientAddress,
    trustProxyEnabled,
    blockedList,
    // Validation
    validateString,
    validateObject,
    validateSafePath,

    // Path protection
    checkPathTraversal,
    validateSafePath,

    // Content filtering
    checkContent,
    sanitizeContent,
    checkFileExtension,

    // Word stacking detection
    checkWordStacking,
    checkCommandStacking,

    // Rate limiting
    checkRateLimit,
    recordFailedAttempt,
    flushAudit: _flushAudit,
    isBlocked,
    clearBlocked,

    // Main functions
    check,
    sanitize,

    // Middleware
    middleware,

    // Status
    getStatus,
    reset,

    // Config
    CONFIG,

    // === NEW: Framework Integration (Batch 1) ===

    /**
     * Create VAF instance with custom config
     * @param {object} customConfig - Override default config
     * @returns {object} VAF instance
     */
    create(customConfig = {}) {
        // Create instance from class defined below
        return new VAFClass(customConfig);
    },

    /**
     * Get config value at runtime
     * @param {string} key - Config key
     * @returns {any} Config value
     */
    getConfig(key) {
        return key ? CONFIG[key] : {...CONFIG};
    },

    /**
     * Set config value at runtime
     * @param {string|object} key - Config key or object
     * @param {any} value - Config value
     */
    setConfig(key, value) {
        if (typeof key === 'object') {
            Object.assign(CONFIG, key);
        } else {
            CONFIG[key] = value;
        }
        // Clear config module cache to force reload
        _configModule = null;
    },

    /**
     * Reload config from config module
     */
    reloadConfig() {
        _configModule = null;
        _vafConfigLoaded = false;
        for (const key of Object.keys(_vafConfigOverrides)) delete _vafConfigOverrides[key];
        _loadVafConfig();
    },

    /**
     * Check if operation type is allowed (framework integration)
     * @param {string} operationType - 'read' | 'write' | 'execute'
     * @returns {object} {allowed: boolean, reason?: string}
     */
    isOperationAllowed(_operationType) {
        // VAF validates inputs - all operation types allowed by default
        // Framework (sandbox) would impose stricter limits
        return {allowed: true, layer: 'VAF'};
    },

    /**
     * Get layer status for framework reporting
     * @returns {object} Status object
     */
    getLayerStatus() {
        return {
            name: 'VAF',
            type: 'input_validation',
            enabled: true,
            config: {
                maxRequestsPerMinute: CONFIG.MAX_REQUESTS_PER_MINUTE,
                maxStringLength: CONFIG.MAX_STRING_LENGTH,
                maxDepth: CONFIG.MAX_DEPTH,
                blockPathTraversal: CONFIG.BLOCK_PATH_TRAVERSAL,
                auditLog: CONFIG.AUDIT_LOG
            },
            state: {
                activeIPs: requestLog.length,
                blockedIPs: _ensureBlockedIPs().size,
                failedAttempts: failedAttempts.size
            }
        };
    },

    // Multibrain
    getBrainVafConfig,
    setBrainVafConfig,

    // Multibrain Stack
    getStackVafConfigs
};

// ==================== MULTIBRAIN SUPPORT ====================

const _brainVafConfigs = {};

function getBrainVafConfig() {
    const brain = require('./brain');
    const brainName = brain.getCurrentBrain();
    return _brainVafConfigs[brainName] || { maxDepth: 5, maxRequestsPerMinute: 60 };
}

function setBrainVafConfig(config) {
    const brain = require('./brain');
    const brainName = brain.getCurrentBrain();
    _brainVafConfigs[brainName] = config;
    return true;
}

// ==================== MULTIBRAIN STACK SUPPORT ====================

function getStackVafConfigs() {
    const brain = require('./brain');
    const stack = brain.getStack();
    const results = { source: 'stack', brains: stack, byBrain: {} };

    for (const brainName of stack) {
        try {
            results.byBrain[brainName] = typeof brain.withActiveBrain === 'function'
                ? brain.withActiveBrain(brainName, () => getBrainVafConfig())
                : getBrainVafConfig();
        } catch (e) {
            results.byBrain[brainName] = { error: e.message };
        }
    }
    return results;
}

/**
 * VAF Class - Enhanced module pattern
 * For framework integration and runtime config
 */
class VAFClass {
    /**
     * Create VAF instance
     * @param {object} options - Custom configuration
     */
    constructor(options = {}) {
        this.options = {
            // Rate limiting
            maxRequestsPerMinute: options.maxRequestsPerMinute || 60,
            maxRequestsPerHour: options.maxRequestsPerHour || 1000,
            maxBurst: options.maxBurst || 10,

            // Input limits
            maxStringLength: options.maxStringLength || 100000,
            maxDepth: options.maxDepth || 5,
            maxArrayLength: options.maxArrayLength || 1000,

            // Path limits
            maxPathLength: options.maxPathLength || 4096,
            blockPathTraversal: options.blockPathTraversal !== false,

            // Audit
            auditLog: options.auditLog !== false,
            auditFile: options.auditFile || '.audit.log',

            // Operation settings
            strictMode: options.strictMode || false,
            allowContentBypass: options.allowContentBypass || false
        };

        // Instance state
        this._requestLog = [];
        this._blockedIPs = new Map();
        this._failedAttempts = new Map();
        this._startTime = Date.now();
    }

    /**
     * Instance check method
     */
    check(input, options = {}) {
        const mergedOptions = {...this.options, ...options};

        validateString(input, {
            minLength: mergedOptions.required !== false ? 1 : 0,
            maxLength: mergedOptions.maxStringLength,
            name: options.name || 'input',
            pattern: options.pattern
        });

        if (!options.allowContent && !mergedOptions.allowContentBypass) {
            const contentCheck = checkContent(input);
            if (contentCheck.blocked) {
                throw new errors.VantError('Content blocked: ' + contentCheck.pattern, { code: errors.CODES.VAF_CONTENT_BLOCKED, retryable: false });
            }
        }

        return true;
    }

    /**
     * Instance sanitize method
     */
    sanitize(input) {
        return sanitize(input, {type: 'string'});
    }

    /**
     * Check rate limit
     */
    checkRateLimit(ip, endpoint) {
        const result = checkRateLimit(ip, endpoint);
        // Track locally too
        this._requestLog.push({ip, endpoint, timestamp: Date.now()});
        return result;
    }

    /**
     * Check if IP is blocked
     */
    isBlocked(ip) {
        return isBlocked(ip);
    }

    /**
     * Get instance status
     */
    getStatus() {
        return {
            options: this.options,
            uptime: Date.now() - this._startTime,
            requests: this._requestLog.length,
            blockedIPs: this._blockedIPs.size
        };
    }

    /**
     * Check if operation allowed
     */
    isOperationAllowed(_operationType) {
        return {allowed: true, layer: 'VAF', instance: true};
    }

    /**
     * Get layer status
     */
    getLayerStatus() {
        return {
            name: 'VAF',
            type: 'input_validation',
            enabled: true,
            instance: true,
            config: this.options,
            state: {
                requests: this._requestLog.length,
                blockedIPs: this._blockedIPs.size,
                uptime: Date.now() - this._startTime
            }
        };
    }

    /**
     * Reset instance state
     */
    reset() {
        this._requestLog = [];
    }
}
// ==================== SANITIZE ====================
class Sanitize {
    constructor(options = {}) {
        this.options = {
            stripHtml: options.stripHtml !== false,
            trim: options.trim !== false,
            ...options
        };
        this._startTime = Date.now();
    }

    stripHtml(str) {
        return str.replace(/<[^>]*>/g, '');
    }

    trim(str) {
        return str.trim();
    }

    escapeSQL(str) {
        return str.replace(/'/g, "''");
    }

    escapeHTML(str) {
        const map = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
        return str.replace(/[&<>"\']/g, c => map[c]);
    }

    // Control chars: 0x00-0x1F and 0x7F (DEL)
    static get CONTROL_PATTERN() {
        return _CONTROL_CHARS;
    }

    removeControlChars(str) {
        return str.replace(_CONTROL_CHARS, '');
    }

    string(str) {
        let s = str;
        if (this.options.stripHtml) s = this.stripHtml(s);
        if (this.options.trim) s = s.trim();
        s = this.removeControlChars(s);
        return s;
    }

    getLayerStatus() {
        return { name: 'Sanitize', type: 'validation', enabled: true, config: this.options };
    }

    isOperationAllowed(_op) {
        return { allowed: true, layer: 'Sanitize' };
    }
}

// ==================== IP FILTER ====================
class IPFilter {
    constructor(options = {}) {
        this.options = { mode: options.mode || 'allow' };
        this._allowed = new Set();
        this._denied = new Set();
        this._startTime = Date.now();
    }

    allow(ip) { this._allowed.add(ip); return this; }
    deny(ip) { this._denied.add(ip); return this; }

    check(ip) {
        if (this._denied.has(ip)) return { allowed: false, reason: 'denied' };
        if (this._allowed.size > 0 && !this._allowed.has(ip)) {
            return { allowed: false, reason: 'not_allowed' };
        }
        return { allowed: true };
    }

    getLayerStatus() {
        return { name: 'IPFilter', type: 'validation', enabled: true, config: this.options };
    }

    isOperationAllowed(_op) {
        return { allowed: true, layer: 'IPFilter' };
    }
}

// Add to exports
module.exports.Sanitize = Sanitize;
module.exports.IPFilter = IPFilter;
module.exports.sanitizeString = (s) => new Sanitize().string(s);   // HELPER-MODEL: Sanitize carries only inert options state; pure transforms
module.exports.sanitizeHTML = (s) => new Sanitize().escapeHTML(s);   // HELPER-MODEL: same
module.exports.sanitizeSQL = (s) => new Sanitize().escapeSQL(s);   // HELPER-MODEL: same


/**
 * Escape HTML to prevent XSS
 */
function escapeHtml(str) {
    if (typeof str !== 'string') return str;
    return str
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/\"/g, '&quot;')
        .replace(/'/g, '&#039;');
}

/**
 * Sanitize object to prevent prototype pollution
 */
function sanitizeObject(obj) {
    if (obj === null || obj === undefined) return obj;
    if (typeof obj !== 'object') return obj;

    const sanitized = {};
    for (const [key, val] of Object.entries(obj)) {
        if (key === '__proto__' || key === 'constructor' || key === 'prototype') {
            continue;
        }
        sanitized[key] = sanitizeObject(val);
    }
    return sanitized;
}

module.exports.escapeHtml = escapeHtml;
module.exports.sanitizeObject = sanitizeObject;
