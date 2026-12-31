/**
 * Vant Errors (v0.8.6)
 * WITH EVENT EMISSIONS - error handling emits globally
 * Unified error handling with codes, retry logic
 *
 * Usage:
 *   const errors = require('./errors');
 *   throw new errors.VantError('Failed', { code: 'SYNC_FAIL' });
 *
 *   // With retry
 *   await errors.retry(async () => await doSomething(), 3);
 */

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

// Logger may not be loaded yet - use console fallback
// Lazy-load to avoid circular dependency: error → audit → event → ... → error
let _logger;
let _vaf;
function _getLogger() {
    if (!_logger) {
        try { _logger = require('./audit'); } catch (e) {
            _logger = {
                debug: console.log.bind(console),
                info: console.log.bind(console),
                warn: console.warn.bind(console),
                error: console.error.bind(console)
            };
        }
    }
    return _logger;
}
function _getVaf() {
    if (!_vaf) {
        try { _vaf = require('./vaf'); } catch (e) {
            _vaf = {
                check: () => {},
                checkContent: () => ({blocked: false}),
                checkPathTraversal: () => ({blocked: false})
            };
        }
    }
    return _vaf;
}

/**
 * Error codes
 */
const CODES = {
    // Config
    CONFIG_MISSING: 'CONFIG_MISSING',
    CONFIG_INVALID: 'CONFIG_INVALID',

    // Storage
    STORAGE_READ_DENIED: 'STORAGE_READ_DENIED',
    STORAGE_WRITE_DENIED: 'STORAGE_WRITE_DENIED',
    STORAGE_NOT_FOUND: 'STORAGE_NOT_FOUND',
    STORAGE_TYPE_UNKNOWN: 'STORAGE_TYPE_UNKNOWN',
    STORAGE_AUTOSYNC_DISABLED: 'STORAGE_AUTOSYNC_DISABLED',

    // Security
    SECURITY_PATH_ESCAPE: 'SECURITY_PATH_ESCAPE',
    SECURITY_SYMLINK_ATTACK: 'SECURITY_SYMLINK_ATTACK',
    SECURITY_ABSOLUTE_PATH: 'SECURITY_ABSOLUTE_PATH',
    SECURITY_DANGEROUS_FILENAME: 'SECURITY_DANGEROUS_FILENAME',
    SECURITY_PATH_TRAVERSAL: 'SECURITY_PATH_TRAVERSAL',
    // (vant#584) egress filter: an outbound request that carries a credential is
    // refused typed before the request is built (mode `block`).
    E_EGRESS_BLOCKED: 'E_EGRESS_BLOCKED',
    // (vant#595/#578) record algorithms: a record names its algorithm, a
    // verifier dispatches on it, and an unknown or absent one fails closed.
    E_ALG_UNKNOWN: 'E_ALG_UNKNOWN',
    E_ALG_UNAVAILABLE: 'E_ALG_UNAVAILABLE',
    E_ALG_REQUIRED: 'E_ALG_REQUIRED',
    E_ALG_DEPRECATED: 'E_ALG_DEPRECATED',
    E_ALG_DISABLED: 'E_ALG_DISABLED',
    E_ALG_KID_MISMATCH: 'E_ALG_KID_MISMATCH',
    E_ALG_KIND: 'E_ALG_KIND',
    E_ALG_NO_KEY: 'E_ALG_NO_KEY',
    // (vant#664) one outbound header grammar: a name that is not an HTTP token,
    // or a value that carries a control character, is refused 400.
    E_HEADER_INVALID: 'E_HEADER_INVALID',
    // (vant#633) a tool-call payload is an untrusted document: over the size
    // cap (413), a duplicate key, too deep, or an argument the schema does not
    // declare (400). Distinct from MCP_INPUT_INVALID, which grades a DECLARED
    // constraint; these grade the document itself.
    E_TOOL_PAYLOAD_TOO_LARGE: 'E_TOOL_PAYLOAD_TOO_LARGE',
    E_TOOL_PAYLOAD_DUPLICATE_KEY: 'E_TOOL_PAYLOAD_DUPLICATE_KEY',
    E_TOOL_PAYLOAD_INVALID: 'E_TOOL_PAYLOAD_INVALID',
    E_TOOL_ARGUMENT_UNKNOWN: 'E_TOOL_ARGUMENT_UNKNOWN',

    // VAF (validation)
    VAF_INPUT_INVALID: 'VAF_INPUT_INVALID',
    VAF_VALIDATION_FAILED: 'VAF_VALIDATION_FAILED',
    VAF_CONTENT_BLOCKED: 'VAF_CONTENT_BLOCKED',
    VAF_REQUIRED_FIELD: 'VAF_REQUIRED_FIELD',
    // (brain census, 2026-10-27) the path-blocked code: callers (brain updateMyStuff/
    // switchBrain/switchCurrent, remote naming) requested this name — it was MISSING
    // from the table, so five typed refusals degraded silently to UNKNOWN. The
    // file.js + brain-lock.js call sites use the literal string and always worked;
    // the table now carries the name so the typed refusal matches its call sites.
    VAF_PATH_BLOCKED: 'VAF_PATH_BLOCKED',
    VAF_TYPE_INVALID: 'VAF_TYPE_INVALID',
    VAF_TOO_SHORT: 'VAF_TOO_SHORT',
    VAF_TOO_LONG: 'VAF_TOO_LONG',
    VAF_ARRAY_TOO_LARGE: 'VAF_ARRAY_TOO_LARGE',
    VAF_OBJECT_TOO_DEEP: 'VAF_OBJECT_TOO_DEEP',
    VAF_FILE_TYPE: 'VAF_FILE_TYPE',

    // API
    API_REQUEST_INVALID: 'API_REQUEST_INVALID',
    // (T1278) POST /call serves ONE tool method. A JSON-RPC client that pointed
    // its whole loop at /call asked for tools/list or initialize and was told
    // its PARAMS were wrong - a refusal that hid the pair. This code carries
    // the sentence, so the door can state it (a literal would answer the
    // status-class sentence and lose the guidance).
    API_CALL_METHOD_UNSUPPORTED: 'API_CALL_METHOD_UNSUPPORTED',
    API_RESPONSE_ERROR: 'API_RESPONSE_ERROR',
    API_TIMEOUT: 'API_TIMEOUT',
    // (T1281-VANT-X80ZQ) A serving face could not bind its port. Not a fault and not a
    // usage error: the operator can move the port or find the holder, so the
    // door answers 409 with the sentence lib/port-guard.js built.
    PORT_IN_USE: 'PORT_IN_USE',

    // Generic lookup (crew-bus unknown node, sudo missing task)
    NOT_FOUND: 'NOT_FOUND',

    // Shell
    SHELL_EXEC_DENIED: 'SHELL_EXEC_DENIED',
    SHELL_COMMAND_FAILED: 'SHELL_COMMAND_FAILED',

    // Branch
    BRANCH_USE_PROVIDER: 'BRANCH_USE_PROVIDER',
    BRANCH_NOT_FOUND: 'BRANCH_NOT_FOUND',
    BRANCH_TITLE_REQUIRED: 'BRANCH_TITLE_REQUIRED',
    GIT_ERROR: 'GIT_ERROR',

    // Sync
    SYNC_CONFLICT: 'SYNC_CONFLICT',
    SYNC_FAILED: 'SYNC_FAILED',
    // (vant#534) a ring-admission ceremony is already open for this joiner;
    // the host refuses a second rite instead of overwriting the first.
    ADMIT_IN_PROGRESS: 'E_ADMIT_IN_PROGRESS',
    // (vant#636) a failover candidate lacks a safety capability the primary
    // held; the failover is refused instead of silently downgrading.
    PROVIDER_CAPABILITY_MISSING: 'PROVIDER_CAPABILITY_MISSING',

    // Network
    NETWORK_DENIED: 'NETWORK_DENIED',
    // (vant#663) a TLS refusal: verification failed, or VANT_CA_BUNDLE cannot
    // be used. `reason` says which ('verify' | 'ca-bundle').
    NETWORK_TLS_REFUSED: 'NETWORK_TLS_REFUSED',
    NETWORK_TIMEOUT: 'NETWORK_TIMEOUT',
    REMOTE_CONN_FAILED: 'REMOTE_CONN_FAILED',
    REMOTE_DISCONNECTED: 'REMOTE_DISCONNECTED',
    SERVER_START_FAILED: 'SERVER_START_FAILED',
    ELOCKED: 'ELOCKED',

    // GitHub
    GITHUB_AUTH: 'GITHUB_AUTH',
    GITHUB_NOT_FOUND: 'GITHUB_NOT_FOUND',
    GITHUB_RATE_LIMIT: 'GITHUB_RATE_LIMIT',
    GITHUB_SYNC_FAIL: 'GITHUB_SYNC_FAIL',

    // Brain
    BRAIN_LOAD_FAIL: 'BRAIN_LOAD_FAIL',
    // A CONFIGURED remote brain could not be reached. An absence (404/410) is
    // still null; this is an outage, and the two must not share a shape.
    BRAIN_REMOTE_UNREACHABLE: 'BRAIN_REMOTE_UNREACHABLE',
    BRAIN_SAVE_FAIL: 'BRAIN_SAVE_FAIL',
    BRAIN_HANDLER_INVALID: 'BRAIN_HANDLER_INVALID',
    BRAIN_PIPELINE_BLOCKED: 'BRAIN_PIPELINE_BLOCKED',
    BRAIN_VERSION_INVALID: 'BRAIN_VERSION_INVALID',

    // Network (NETWORK_TIMEOUT deduped — was defined twice; last key wins
    // silently in JS and both carried the same value)
    NETWORK_OFFLINE: 'NETWORK_OFFLINE',

    // Lock
    LOCK_TIMEOUT: 'LOCK_TIMEOUT',
    LOCK_FAILED: 'LOCK_FAILED',
    LOCK_TOKEN_INPUT_INVALID: 'LOCK_TOKEN_INPUT_INVALID',

    // install lock (vant#659 wiring): another process holds this models tree,
    // or the lock cannot be taken at all. Distinct from the per-brain mutex
    // (LOCK_FAILED) because the remedy and the holder are different facts.
    INSTALL_LOCK_HELD: 'E_INSTALL_LOCK_HELD',
    INSTALL_LOCK_UNAVAILABLE: 'E_INSTALL_LOCK_UNAVAILABLE',

    // Gate rate-limit refusals
    GATE_RATE_LIMIT_UNAVAILABLE: 'GATE_RATE_LIMIT_UNAVAILABLE',
    GATE_RATE_LIMIT_INPUT_INVALID: 'GATE_RATE_LIMIT_INPUT_INVALID',

    // Search verdicts
    SEARCH_NO_CORPUS: 'E_SEARCH_NO_CORPUS',   // lib/search.js emits the E_-prefixed code

    // WAL sealed-journal refusals
    WAL_SEALED_NO_OPENER: 'WAL_SEALED_NO_OPENER',
    WAL_SEALED_UNOPENABLE: 'WAL_SEALED_UNOPENABLE',

    // RLS
    RLS_DENIED: 'RLS_DENIED',

    // Sandbox
    SANDBOX_EXEC_DENIED: 'SANDBOX_EXEC_DENIED',
    SANDBOX_BUDGET_EXCEEDED: 'SANDBOX_BUDGET_EXCEEDED',
    SANDBOX_CIRCUIT_OPEN: 'SANDBOX_CIRCUIT_OPEN',

    // Stego
    STEGO_ENCODE_FAIL: 'STEGO_ENCODE_FAIL',
    STEGO_DECODE_FAIL: 'STEGO_DECODE_FAIL',
    STEGO_INVALID_PNG: 'STEGO_INVALID_PNG',
    STEGO_MESSAGE_TOO_LONG: 'STEGO_MESSAGE_TOO_LONG',
    DECRYPT_FAIL: 'DECRYPT_FAIL',
    // (round 122) Encrypt.decrypt's wrong-key/corrupt-ciphertext fallback: a
    // 500 fault like DECRYPT_FAIL, now a NAMED code instead of the unknown
    // fallback. A fault code lives in CODES (not status-literals; literal rows
    // stay 4xx) and has an allowlist reason in scripts/status-census.js.
    E_DECRYPT_FAILED: 'E_DECRYPT_FAILED',

    // memory standing laws (wave A, vant#336): the durable class + tombstone
    // receipt refusals ride this table — values mirror the names so a
    // caller's switch on the literal string works either way.
    MEMORY_INPUT_INVALID: 'MEMORY_INPUT_INVALID',
    MEMORY_FORGET_RECEIPT_REQUIRED: 'MEMORY_FORGET_RECEIPT_REQUIRED',
    // Two writers, one row: the second carries a stale `rev` (vant#627).
    MEMORY_CONFLICT: 'E_MEMORY_CONFLICT',

    // upgrade-door laws (vant#665): an upgrade request is authenticated like the
    // HTTP route or refused on the raw socket, and a streaming surface is a
    // named absence until one ships.
    E_UPGRADE_UNAUTHORIZED: 'E_UPGRADE_UNAUTHORIZED',
    E_UPGRADE_FORBIDDEN: 'E_UPGRADE_FORBIDDEN',
    E_UPGRADE_NO_SURFACE: 'E_UPGRADE_NO_SURFACE',

    // layout downgrade laws (vant#656): a tree written by a NEWER binary is
    // not this binary's to read or migrate. It refuses typed and touches
    // nothing - the upgrade runs on the binary that owns the layout.
    E_LAYOUT_DOWNGRADE: 'E_LAYOUT_DOWNGRADE',

    // audit anchor laws (vant#593): a head published outside the brain is
    // the fact a local cut cannot lower. Anchoring INSIDE the brain it is
    // meant to survive refuses typed - the misconfiguration is the defect.
    AUDIT_ANCHOR_INSIDE: 'E_AUDIT_ANCHOR_INSIDE',

    // content taint laws (vant#581): untrusted ingested content may inform,
    // never authorise. A call whose authority derives from it refuses typed;
    // a misuse of the seam (no attributable re-stater) refuses typed too.
    E_TAINT_AUTHORITY: 'E_TAINT_AUTHORITY',
    E_TAINT_INPUT: 'E_TAINT_INPUT',

    // prompt template integrity (vant#632): a system prompt is policy. A
    // brain-local copy may not silently replace a shipped one, an id that
    // names no template is not an empty prompt, and an approval that cannot
    // be audited does not take effect.
    E_PROMPT_TEMPLATE_SHADOWED: 'E_PROMPT_TEMPLATE_SHADOWED',
    E_PROMPT_TEMPLATE_UNKNOWN: 'E_PROMPT_TEMPLATE_UNKNOWN',
    E_PROMPT_TEMPLATE_UNAUDITED: 'E_PROMPT_TEMPLATE_UNAUDITED',

    // publication primitive laws (wave F, vant#339): channel + plate
    // registrations and renders refuse typed — symmetric to the module that
    // keeps the plate read-only (template fields only, tenancy declared,
    // never mutates).
    E_CHANNEL_INPUT: 'E_CHANNEL_INPUT',
    E_CHANNEL_DUPLICATE: 'E_CHANNEL_DUPLICATE',
    E_CHANNEL_ROWS: 'E_CHANNEL_ROWS',
    E_CHANNEL_VISIBILITY: 'E_CHANNEL_VISIBILITY',
    E_PLATE_INPUT: 'E_PLATE_INPUT',
    E_PLATE_DUPLICATE: 'E_PLATE_DUPLICATE',
    E_PLATE_UNKNOWN: 'E_PLATE_UNKNOWN',
    E_PLATE_UNKNOWN_CHANNEL: 'E_PLATE_UNKNOWN_CHANNEL',
    E_PLATE_TEMPLATE: 'E_PLATE_TEMPLATE',

    // boost lane laws (wave G, vant#340): the window's refusals ride this
    // table, sibling of the wave-F publication codes — rank-neutral
    // accounting that refuses typed, never double-buys silently.
    E_BOOST_INPUT: 'E_BOOST_INPUT',
    E_BOOST_ID_CONFLICT: 'E_BOOST_ID_CONFLICT',
    E_BOOST_UNKNOWN_CHANNEL: 'E_BOOST_UNKNOWN_CHANNEL',
    E_BOOST_WINDOW: 'E_BOOST_WINDOW',
    E_BOOST_OVERLAP: 'E_BOOST_OVERLAP',

    // crypto key laws (encrypt.js category A/B refusals ride the keyed map,
    // not phantom names — a typed error whose code is undefined answers a
    // caller's switch with the generic arm)
    ENCRYPT_KEY_REQUIRED: 'ENCRYPT_KEY_REQUIRED',
    ENCRYPT_KEY_INVALID: 'ENCRYPT_KEY_INVALID',
    ENCRYPT_NONCE_BUDGET: 'ENCRYPT_NONCE_BUDGET',
    // (vant#699) the durable counter ledger's refusals: a sequence is never
    // guessed, replayed, or minted on a lane with no order.
    ENCRYPT_NONCE_ROLLBACK: 'ENCRYPT_NONCE_ROLLBACK',
    ENCRYPT_NONCE_REPLAY: 'ENCRYPT_NONCE_REPLAY',
    ENCRYPT_NONCE_BUSY: 'ENCRYPT_NONCE_BUSY',
    ENCRYPT_NONCE_LANE: 'ENCRYPT_NONCE_LANE',
    ENCRYPT_NONCE_LEDGER_FULL: 'ENCRYPT_NONCE_LEDGER_FULL',
    // (T1029) the per-process tracking table's cap: one entry per distinct
    // pinned-salt key, refused past 4096 rather than evicted (an evicted
    // counter reads as 0 and reuses a nonce).
    ENCRYPT_NONCE_TRACKING_FULL: 'ENCRYPT_NONCE_TRACKING_FULL',

    // Entropy patching (vpatch pipeline)
    ENTROPY_INPUT_INVALID: 'ENTROPY_INPUT_INVALID',
    ENTROPY_NOT_VPATCH: 'ENTROPY_NOT_VPATCH',
    ENTROPY_TAMPERED: 'ENTROPY_TAMPERED',

    // (round-2 audit) Canonical names for refusals whose call sites asked for
    // a code the table never carried. Each of these was referenced as
    // errors.CODES.<NAME>, resolved to undefined, and the typed refusal
    // degraded to UNKNOWN — the same class wave 13 fixed for encrypt.js, at
    // 59 further call sites. Values mirror the name so a caller's switch on
    // the string works whether it reads the table or the literal.
    AUTH_DENIED: 'AUTH_DENIED',
    MCP_INPUT_INVALID: 'MCP_INPUT_INVALID',
    BRAIN_NOT_FOUND: 'BRAIN_NOT_FOUND',
    FILE_NOT_FOUND: 'FILE_NOT_FOUND',
    MODULE_NOT_FOUND: 'MODULE_NOT_FOUND',
    FORMAT_INVALID: 'FORMAT_INVALID',
    VALIDATION_FAILED: 'VALIDATION_FAILED',
    INTERNAL_ERROR: 'INTERNAL_ERROR',
    RATE_LIMITED: 'RATE_LIMITED',
    EMBED_PROVIDER_INVALID: 'EMBED_PROVIDER_INVALID',
    CONFIG_NOT_FOUND: 'CONFIG_NOT_FOUND',
    INVALID_LEVEL: 'INVALID_LEVEL',
    INVALID_PATH: 'INVALID_PATH',
    READ_PERMISSION_REQUIRED: 'READ_PERMISSION_REQUIRED',
    WRITE_PERMISSION_REQUIRED: 'WRITE_PERMISSION_REQUIRED',
    PATH_OUTSIDE_ALLOWED_DIRECTORY: 'PATH_OUTSIDE_ALLOWED_DIRECTORY',
    VAF_PATH_TRAVERSAL: 'VAF_PATH_TRAVERSAL',

    // Sudo / storage-scope refusals (tmp.js + sudo.js + shell.js)
    SUDO_DENIED: 'SUDO_DENIED',
    SUDO_RESTRICTED: 'SUDO_RESTRICTED',
    // (round 347, T1069-VANT-X2CXE) a brute-force block. A LITERAL until now, so its door
    // body was the 403 class fallback and the refusal could not name the one
    // command that lifts it.
    BLOCKED_IP: 'BLOCKED_IP',
    PERMISSION_DENIED: 'PERMISSION_DENIED',
    STORAGE_ERROR: 'STORAGE_ERROR',
    STORAGE_DELETE_DENIED: 'STORAGE_DELETE_DENIED',
    STORAGE_LIMIT_EXCEEDED: 'STORAGE_LIMIT_EXCEEDED',
    // (T1270-VANT-M4Q2Z) `lib/limits.js` throws this for every capped surface,
    // and the REST door now reaches it on a RESPONSE body: it has to answer a
    // 4xx with a sentence, or the one refusal a caller can act on would arrive
    // as a generic 500. Same string the policy module has always used.
    LIMIT_EXCEEDED: 'LIMIT_EXCEEDED',
    BUDGET_INSUFFICIENT: 'BUDGET_INSUFFICIENT',
    // (vant#635) the install-wide daily spend cap was reached. Distinct from
    // BUDGET_INSUFFICIENT: the task's own budget may still have headroom.
    E_DAILY_CAP_EXCEEDED: 'E_DAILY_CAP_EXCEEDED',
    LOCK_ACQUIRE_FAILED: 'LOCK_ACQUIRE_FAILED',

    // Stego container refusals
    STORAGE_FORMAT_INVALID: 'STORAGE_FORMAT_INVALID',
    STORAGE_CAPACITY_EXCEEDED: 'STORAGE_CAPACITY_EXCEEDED',
    STORAGE_DATA_NOT_FOUND: 'STORAGE_DATA_NOT_FOUND',

    // General
    UNKNOWN: 'UNKNOWN',

    // (pass 169) Capability-refusal stubs: connectors whose provider
    // genuinely lacks an API (selfhosted issues/PRs, avatar endpoints,
    // pinecone unimplemented base methods). Distinct from UNKNOWN so
    // callers can distinguish "feature absent" from "something broke".
    NOT_IMPLEMENTED: 'NOT_IMPLEMENTED',

    // Capabilities & Security (SUDO_DENIED deduped — was defined twice)
    CAPABILITY_DENIED: 'CAPABILITY_DENIED',
    CAPABILITY_NOT_ALLOWED: 'CAPABILITY_NOT_ALLOWED',
    ESCROW_DENIED: 'ESCROW_DENIED',
    INPUT_VALIDATION_FAILED: 'INPUT_VALIDATION_FAILED',
    RATE_LIMIT_EXCEEDED: 'RATE_LIMIT_EXCEEDED',
    CIRCUIT_BREAKER_OPEN: 'CIRCUIT_BREAKER_OPEN',
    // (vant#547) A dispatch that never entered pipeline.run: the chain did not
    // execute, so a write may have run with no capability/VAF/QoS/escrow gate.
    CHAIN_WITNESS_FAILED: 'CHAIN_WITNESS_FAILED',
    AGENT_SPAWN_DENIED: 'AGENT_SPAWN_DENIED',

    // Delegation attenuation (issue #583, lib/delegation.js). A deputy that
    // exceeds its delegator is the escalation path, so its refusals are coded
    // like every other capability verdict.
    DELEGATE_CAPABILITY: 'E_DELEGATE_CAPABILITY',
    DELEGATION_INPUT_INVALID: 'E_DELEGATION_INPUT_INVALID',
    DELEGATION_PARENT_UNKNOWN: 'E_DELEGATION_PARENT_UNKNOWN',

    // Scheduled authority (vant#638, lib/cron.js). A timer is unattended
    // authority: the grant is decided when the job is minted and graded again
    // on every fire, so these are the two ways a fire can be refused.
    CRON_AUTHORITY_DENIED: 'E_CRON_AUTHORITY_DENIED',
    CRON_AUTHORITY_EXPIRED: 'E_CRON_AUTHORITY_EXPIRED',
    CRON_AUTHORITY_INVALID: 'E_CRON_AUTHORITY_INVALID',
    CRON_AUTHORITY_UNAUDITED: 'E_CRON_AUTHORITY_UNAUDITED'
};

/**
 * Vant Error class - the base for every coded error in the runtime.
 *
 * Options (all optional):
 *   code       - one of CODES above (default UNKNOWN)
 *   retryable  - true if the caller may retry the operation; there is NO
 *                separate VantRetryableError class - this flag IS the
 *                retryability contract (checked as error.retryable)
 *   statusCode - HTTP status to surface on REST/MCP error paths (default 500)
 *   details    - structured extra data for logs/diagnostics
 */
// Use a reference to Error that won't be affected by circular deps
const NativeError = globalThis.Error || require('events').Error;

class VantError extends NativeError {
    constructor(message, options = {}) {
        super(message);
        this.name = 'VantError';
        this.code = options.code || CODES.UNKNOWN;
        this.retryable = options.retryable || false;
        this.details = options.details || null;
        // (round 119) the field must agree with the table the doors use. An
        // explicit numeric statusCode still wins (an upstream HTTP code, the
        // relay gate's 400, s3's 401); otherwise the field is the SAME class
        // httpStatusFor() answers for this error, so e.statusCode and
        // toJSON().statusCode cannot report 500 for a coded 4xx/429 refusal.
        // (httpStatusFor reads the maps; they are initialized by module load,
        // and no VantError is constructed during this module's own top level.)
        this.statusCode = (typeof options.statusCode === 'number' && Number.isFinite(options.statusCode))
            ? options.statusCode
            : httpStatusFor(this);

        // Capture stack properly using the native Error
        if (NativeError.captureStackTrace) {
            NativeError.captureStackTrace(this, VantError);
        }
    }

    toJSON() {
        return {
            name: this.name,
            message: this.message,
            code: this.code,
            statusCode: this.statusCode,
            retryable: this.retryable,
            details: this.details,
            stack: this.stack
        };
    }
}

/**
 * Handle error with logging
 */
function handle(error, context = '') {
    // (latent-bug fix) was bare `vaf` / `logger` — never defined in module
    // scope (the getters are _getVaf/_getLogger), so EVERY call threw
    // ReferenceError. Live-repro'd; zero external callers noticed.
    _getVaf().check(error.message || String(error), {type: "string", name: "error", maxLength: 1000});
    const isError = error instanceof Error;

    const logLevel = isError && error.statusCode < 500 ? 'warn' : 'error';
    const prefix = context ? `[${context}] ` : '';

    _getLogger()[logLevel](`${prefix}${error.message}`, {
        code: isError ? error.code : 'UNKNOWN',
        statusCode: isError ? error.statusCode : 500,
        retryable: isError ? error.retryable : false
    });

    return error;
}

/**
 * Retry with exponential backoff
 */
async function retry(fn, maxRetries = 3, baseDelay = 1000) {
    let lastError;

    // EVENT: retry starting
    _emit('error:retry', { timestamp: Date.now() });

    for (let i = 0; i <= maxRetries; i++) {
        try {
            return await fn();
        } catch (error) {
            lastError = error;

            const isRetryable = error instanceof Error && error.retryable;
            if (!isRetryable || i === maxRetries) {
                _emit('error:exhausted', { message: error.message, timestamp: Date.now() });
                throw error;
            }

            const delay = baseDelay * Math.pow(2, i);
            // (latent-bug fix) was bare `audit` — never defined; only the
            // non-retryable path ever worked.
            _getLogger().warn(`Retry ${i + 1}/${maxRetries} after ${delay}ms: ${error.message}`);

            _emit('error:retry:attempt', { attempt: i + 1, delay, timestamp: Date.now() });

            await sleep(delay);
        }
    }

    throw lastError;
}

/**
 * Sleep helper
 */
function sleep(ms) {
    return new Promise(resolve => setTimeout(resolve, ms));
}

/**
 * Wrap async function with error handling
 */
function wrap(fn, context = '') {
    return async (...args) => {
        try {
            return await fn(...args);
        } catch (error) {
            throw handle(error, context);
        }
    };
}

/**
 * Create specific errors quickly
 */
function configError(message, details) {
    return new VantError(message, { code: CODES.CONFIG_MISSING, retryable: false, details });
}

function githubError(message, statusCode, details) {
    const codeMap = {
        401: CODES.GITHUB_AUTH,
        404: CODES.GITHUB_NOT_FOUND,
        403: CODES.GITHUB_RATE_LIMIT
    };

    return new VantError(message, {
        code: codeMap[statusCode] || CODES.GITHUB_SYNC_FAIL,
        statusCode,
        retryable: statusCode === 403 || statusCode === 429,
        details
    });
}

function networkError(message, details) {
    return new VantError(message, {
        code: CODES.NETWORK_TIMEOUT,
        statusCode: 0,
        retryable: true,
        details
    });
}

// ==================== SHARED PRIMITIVES (compat re-exports) ====================
//
// atomicWriteFile and sleep are NOT error concerns — they live in
// lib/primitives.js (node-builtin-only module, zero Vant requires — the one
// home anything inside a require cycle / bootstrap window can load safely).
// These re-exports keep every existing require point working; do not add new
// primitives HERE — put them in primitives.js.
const _primitives = require('./primitives');

/**
 * The honest HTTP class for a thrown error - ONE table, every door.
 *
 * Two doors answer HTTP (lib/server.js for the REST/api/bare faces, and the
 * MCP door in lib/mcp.js). Each grew its own error handling, and they drifted:
 * the REST door learned (crashtest #215) that a guard REFUSAL is not a server
 * fault and normalised its 5xx bodies (round 38), while the MCP door answered
 * HTTP 200 for every throw - a security refusal read as success, with the raw
 * internal message in the body. A mapping that lives in two places is a
 * mapping that drifts; this is the one copy.
 *
 * (round 115) The rows are DATA now, not an if-chain. The classes, in
 * precedence order:
 *   a code in CODE_HTTP_STATUS (auth 401, rate/budget 429, capability 403,
 *     not-found 404, busy/conflict 409)              -> that status
 *   a CODE-LESS error whose message says
 *     "Unauthorized"                                 -> 401
 *   an explicit 4xx statusCode                       -> that status
 *   a VAF_* code                                     -> 400
 *   a code in INPUT_HTTP_STATUS (caller input, paths,
 *     headers, upgrade/cron: 400/413/401/403/501)     -> that status
 *   a bent body (SyntaxError)                        -> 400
 *   a literal code in LITERAL_HTTP_STATUS            -> its row
 *   anything else                                    -> 500 (a genuine fault)
 *
 * (round 115) A code that is present wins over the message text. The old
 * rule read `message.includes('Unauthorized')` before every code check, so a
 * coded auth refusal was classed by its message: `VAF_REQUIRED_FIELD` with
 * "Unauthorized - valid API key required" answered 401 instead of its own
 * class. Now the message rule only runs when the error carries NO code.
 */

/**
 * Status by CODES value, checked BEFORE an explicit statusCode. These are the
 * class rows the table has carried since round 109 (401/403/404/409/429).
 * Every key must be a CODES value; the doc generator prints this map.
 */
const CODE_HTTP_STATUS = Object.freeze({
    // 401 - authentication
    [CODES.AUTH_DENIED]: 401,
    [CODES.SUDO_DENIED]: 401,
    // 429 - temporal pressure: rate, daily cap, escrow/budget
    [CODES.RATE_LIMIT_EXCEEDED]: 429,
    [CODES.RATE_LIMITED]: 429,
    [CODES.ESCROW_DENIED]: 429,
    [CODES.E_DAILY_CAP_EXCEEDED]: 429,
    [CODES.SANDBOX_BUDGET_EXCEEDED]: 429,
    // 403 - capability and permission refusals
    [CODES.PERMISSION_DENIED]: 403,
    [CODES.CAPABILITY_DENIED]: 403,
    [CODES.CAPABILITY_NOT_ALLOWED]: 403,
    [CODES.STORAGE_READ_DENIED]: 403,
    [CODES.STORAGE_WRITE_DENIED]: 403,
    [CODES.STORAGE_DELETE_DENIED]: 403,
    [CODES.SHELL_EXEC_DENIED]: 403,
    [CODES.NETWORK_DENIED]: 403,
    [CODES.RLS_DENIED]: 403,
    [CODES.SANDBOX_EXEC_DENIED]: 403,
    [CODES.AGENT_SPAWN_DENIED]: 403,
    [CODES.READ_PERMISSION_REQUIRED]: 403,
    [CODES.WRITE_PERMISSION_REQUIRED]: 403,
    [CODES.SUDO_RESTRICTED]: 403,
    [CODES.BLOCKED_IP]: 403,
    // 404 - the caller named a record this pod does not hold
    [CODES.NOT_FOUND]: 404,
    [CODES.STORAGE_NOT_FOUND]: 404,
    [CODES.FILE_NOT_FOUND]: 404,
    [CODES.STORAGE_DATA_NOT_FOUND]: 404,
    // 409 - another writer holds the resource, or the remote moved ahead
    [CODES.INSTALL_LOCK_HELD]: 409,
    [CODES.INSTALL_LOCK_UNAVAILABLE]: 409,
    [CODES.LOCK_ACQUIRE_FAILED]: 409,
    [CODES.LOCK_FAILED]: 409,
    [CODES.LOCK_TIMEOUT]: 409,
    [CODES.SYNC_CONFLICT]: 409,
    // (T1281-VANT-X80ZQ) a serving face could not bind its port: a state
    // conflict the operator can clear, not a fault and not caller input
    [CODES.PORT_IN_USE]: 409
});

/**
 * Status by CODES value, checked AFTER the explicit-4xx escape and the VAF_
 * prefix: the caller-input rows (400/413) and the upgrade/cron verdicts.
 * A code in both maps keeps the earlier map's answer.
 */
const INPUT_HTTP_STATUS = Object.freeze({
    [CODES.API_CALL_METHOD_UNSUPPORTED]: 400,
    // 400 - a value, a path, a header or a body the door cannot use
    [CODES.API_REQUEST_INVALID]: 400,
    [CODES.INPUT_VALIDATION_FAILED]: 400,
    [CODES.FORMAT_INVALID]: 400,
    [CODES.INVALID_LEVEL]: 400,
    [CODES.LOCK_TOKEN_INPUT_INVALID]: 400,
    [CODES.MEMORY_INPUT_INVALID]: 400,
    [CODES.MEMORY_FORGET_RECEIPT_REQUIRED]: 400,
    [CODES.PATH_OUTSIDE_ALLOWED_DIRECTORY]: 400,
    [CODES.SECURITY_DANGEROUS_FILENAME]: 400,
    [CODES.STORAGE_FORMAT_INVALID]: 400,
    [CODES.STORAGE_TYPE_UNKNOWN]: 400,
    [CODES.VALIDATION_FAILED]: 400,
    [CODES.CONFIG_INVALID]: 400,
    [CODES.SECURITY_PATH_TRAVERSAL]: 400,
    [CODES.E_HEADER_INVALID]: 400,
    [CODES.CRON_AUTHORITY_INVALID]: 400,
    // 413 - a payload bigger than the carrier or the cap
    [CODES.STORAGE_CAPACITY_EXCEEDED]: 413,
    [CODES.STORAGE_LIMIT_EXCEEDED]: 413,
    // (T1270-VANT-M4Q2Z) a size-cap refusal from `lib/limits.js`: the door will
    // not move a payload that size, in either direction.
    [CODES.LIMIT_EXCEEDED]: 413,
    // (vant#665) the upgrade door answers its own status on the raw socket,
    // but the table stays total: a caller that throws these gets the class.
    [CODES.E_UPGRADE_UNAUTHORIZED]: 401,
    [CODES.E_UPGRADE_FORBIDDEN]: 403,
    [CODES.E_UPGRADE_NO_SURFACE]: 501,
    // (vant#638) a scheduled job's grant is a capability verdict
    [CODES.CRON_AUTHORITY_DENIED]: 403,
    [CODES.CRON_AUTHORITY_EXPIRED]: 403
});

/**
 * (round 112) LITERAL CODES: thrown or returned as strings, not through `CODES`.
 * A module that throws `'E_KEY_QUORUM'` cannot be added to `CODES` without a
 * second name for a thing some other code already names, and `DOOR_MESSAGES`
 * is pinned to `CODES` values (E2) so a literal gets its status class's
 * sentence. The class is still the caller's mistake: this map (in its own
 * module, `lib/status-literals.js`) is the one place a literal's status is
 * written down. A genuine fault is NOT listed here - it falls through to 500,
 * and the pins name it with its reason.
 */
const LITERAL_HTTP_STATUS = require('./status-literals');

function httpStatusFor(e) {
    if (!e) return 500;
    const code = typeof e.code === 'string' ? e.code : null;
    const message = typeof e.message === 'string' ? e.message : '';
    if (code && Object.prototype.hasOwnProperty.call(CODE_HTTP_STATUS, code)) return CODE_HTTP_STATUS[code];
    // (round 115) message fallback only for a CODE-LESS error: a code wins.
    if (!code && message.includes('Unauthorized')) return 401;
    if (typeof e.statusCode === 'number' && e.statusCode >= 400 && e.statusCode < 500) return e.statusCode;
    if (code && code.indexOf('VAF_') === 0) return 400;
    if (code && Object.prototype.hasOwnProperty.call(INPUT_HTTP_STATUS, code)) return INPUT_HTTP_STATUS[code];
    if (e instanceof SyntaxError) return 400;
    if (code && Object.prototype.hasOwnProperty.call(LITERAL_HTTP_STATUS, code)) return LITERAL_HTTP_STATUS[code];
    return 500;
}

// ==================== RETRY-AFTER RULES (round 117) ====================
// Every code the status table maps to 429 has ONE rule here, so a 429 never
// falls to a silent default and a hard cap never fakes a countdown. A thrower
// that knows its own window passes `details.retryAfterSeconds`; that wins.
//   number        : the window/backoff (seconds) the refusal names
//   'limiter'     : the door's own rate limiter knows the TTL (ctx.limiterSeconds)
//   'daily-reset' : seconds to the next escrow.dayReset boundary (ctx.dailyResetSeconds)
//   null          : a hard cap (steps, record quota, ledger ceiling): waiting
//                   does not clear it, so the door sends NO Retry-After
const RETRY_AFTER_RULES = Object.freeze({
    [CODES.RATE_LIMITED]: 'limiter',
    [CODES.RATE_LIMIT_EXCEEDED]: 'limiter',
    [CODES.ESCROW_DENIED]: 60,
    [CODES.SANDBOX_BUDGET_EXCEEDED]: 60,
    [CODES.E_DAILY_CAP_EXCEEDED]: 'daily-reset',
    [CODES.BUDGET_INSUFFICIENT]: 60,
    RATE_LIMIT: 60,            // vant.js act rate limiter: 60s window
    ESCROW_LIMIT: 3600,        // escrow quota window: 1h default
    E_AGENT_BUDGET: null,      // steps/wall-clock ceiling; the per-minute window carries a hint
    E_BUDGET: 60,              // budget family (escrow replenishes)
    E_BUDGET_EXCEEDED: 60,
    E_BUDGET_REFUSED: 60,
    E_HOLD_REFUSED: 60,
    E_MAX_LEDGER: null,        // hard ceiling: waiting does not help
    E_QOS_LIMIT: 60,           // consensus limiter: 60s window
    E_QUOTA: null,             // record quota (orgs/depts/teams/roles/guests): hard cap
    ENCRYPT_NONCE_TRACKING_FULL: null, // per-process key-tracking cap: waiting does not help
    E_RATE_LIMIT: 60,          // spawn/team limiters: 60s window
    E_RUNAWAY: 60,             // escrow runaway window: 1min default (1h when it is the one)
    E_SCENARIO_BUDGET: 60,
    E_SHED: 1,                 // saturated queue frees as in-flight calls finish
    E_SKILL_BUDGET: 60,
    E_SNAPSHOT_BUDGET: 60,
    E_TRAVELER_RATE: 60        // traveler lane limiter: 60s window
});

const MAX_RETRY_AFTER_SECONDS = 86400;

/**
 * The Retry-After the door answers for a thrown 429, or null for "send no
 * header". Prefers the thrower's own hint (details.retryAfterSeconds), then
 * the code's rule. An unknown 429 code gets null: the door does not invent a
 * countdown for a code nobody classified.
 */
function retryAfterFor(e, ctx = {}) {
    const hint = Number(e && e.details && e.details.retryAfterSeconds);
    if (Number.isFinite(hint) && hint >= 1) return Math.min(MAX_RETRY_AFTER_SECONDS, Math.ceil(hint));
    const code = e && typeof e.code === 'string' ? e.code : null;
    if (!code || !Object.prototype.hasOwnProperty.call(RETRY_AFTER_RULES, code)) return null;
    const rule = RETRY_AFTER_RULES[code];
    if (typeof rule === 'number') return rule;
    if (rule === 'limiter') {
        let v = null;
        try { v = typeof ctx.limiterSeconds === 'function' ? ctx.limiterSeconds() : null; } catch (_e) { v = null; }
        return Number.isFinite(v) && v >= 1 ? Math.min(MAX_RETRY_AFTER_SECONDS, Math.ceil(v)) : 1;
    }
    if (rule === 'daily-reset') {
        let v = null;
        try { v = typeof ctx.dailyResetSeconds === 'function' ? ctx.dailyResetSeconds() : null; } catch (_e) { v = null; }
        return Number.isFinite(v) && v >= 1 ? Math.min(MAX_RETRY_AFTER_SECONDS, Math.ceil(v)) : null;
    }
    return null; // hard cap: waiting does not clear it
}

// ==================== DOOR ERROR BODIES (vant#686) ====================
// THE DEFECT. A door answered a 4xx with `e.message` verbatim. That message is
// written for a log: `ENOENT: no such file or directory, open
// '/workspace/...'`, `Security: Path blocked`, the caller's own input echoed
// back. Error text is free reconnaissance (layout, module names) and the most
// copied text into a bug report. A 5xx was already generic; a 4xx was not.
//
// THE CONTRACT. A door body is `{ code, message, correlationId }` (plus the
// historical `error` alias and `requestId`, the same id, so older clients keep
// working). `message` is a FIXED sentence from this catalogue; the raw detail
// stays in the log, keyed by the correlation id. A 5xx answers `Internal error`
// and no code; a 4xx keeps its typed code. `httpStatusFor()` remains the ONE
// status table.

/**
 * The explicit sentences, phrased for a CALLER: no path, no module name, no
 * echoed input, no slash and no stack frame. A code that is not listed falls
 * back to its status class (see STATUS_MESSAGES), so the catalogue is TOTAL -
 * the census pin iterates every CODES value.
 *
 * `doorMessageFor()` returns the generic `Internal error` for a 5xx before it
 * reads a row here, so a 5xx row never reaches the wire. It is still the plain
 * explanation `vant error explain` prints for that code.
 */
const DOOR_MESSAGES = Object.freeze({
    [CODES.AUTH_DENIED]: 'Authentication is required for this operation. Send a valid API key or token, then retry.',
    [CODES.SUDO_DENIED]: 'This operation needs a sudo grant. Ask the operator to grant it, then retry.',
    [CODES.PERMISSION_DENIED]: 'This operation is not permitted. Ask the operator for the needed grant, then retry.',
    [CODES.CAPABILITY_DENIED]: 'This operation is not permitted. Ask the operator to grant this capability, then retry.',
    [CODES.CAPABILITY_NOT_ALLOWED]: 'This operation is not permitted. Use a tool the current policy allows, or ask the operator.',
    [CODES.SANDBOX_EXEC_DENIED]: 'This operation needs a sudo grant. Ask the operator to grant it, then retry.',
    [CODES.SHELL_EXEC_DENIED]: 'This operation is not permitted. Use an allowlisted command or another allowed tool.',
    [CODES.AGENT_SPAWN_DENIED]: 'This operation is not permitted. Check the roster limit, or ask the operator to raise it.',
    [CODES.STORAGE_READ_DENIED]: 'This record cannot be read. Check the file permission or use a caller with read capability, then retry.',
    [CODES.STORAGE_WRITE_DENIED]: 'This record cannot be written. Check the file permission or use a caller with write capability, then retry.',
    [CODES.STORAGE_DELETE_DENIED]: 'This record cannot be deleted. Check the file permission or use a caller with delete capability, then retry.',
    [CODES.NETWORK_DENIED]: 'This network destination is not allowed. Use an allowed host, or ask the operator.',
    [CODES.RLS_DENIED]: 'This record is outside your scope. Use a record in your scope, or ask the operator for a scope grant.',
    [CODES.SECURITY_PATH_TRAVERSAL]: 'The requested path is not allowed. Use a relative path inside the workspace, then retry.',
    [CODES.VAF_PATH_BLOCKED]: 'The requested path is not allowed. Use a relative path inside the workspace, then retry.',
    [CODES.SECURITY_PATH_ESCAPE]: 'The requested path is not allowed. Use a relative path inside the workspace, then retry.',
    [CODES.SECURITY_ABSOLUTE_PATH]: 'The requested path is not allowed. Use a relative path inside the workspace, not an absolute one.',
    [CODES.SECURITY_DANGEROUS_FILENAME]: 'The requested name is not allowed.',
    [CODES.NOT_FOUND]: 'The requested record was not found. Check the name and try again.',
    [CODES.STORAGE_NOT_FOUND]: 'The requested record was not found. Check the name and try again.',
    [CODES.GITHUB_NOT_FOUND]: 'GitHub has no record for this name. Check the name, repository access and token scope, then retry.',
    [CODES.BRANCH_NOT_FOUND]: 'The requested branch was not found. Run vant git-branch list or vant branch status to see branches.',
    // (round 111) The lib-wide census: every caller-facing code that answered
    // 500 now has an explicit sentence. A code without one still answers its
    // status class, but the sentence is less precise.
    [CODES.FILE_NOT_FOUND]: 'The requested file is not there. Check the path and try again.',
    [CODES.STORAGE_DATA_NOT_FOUND]: 'The requested record was not found. Check the name and try again.',
    [CODES.BRAIN_NOT_FOUND]: 'The named brain does not exist. Run vant brain list to see the brains, then retry.',
    [CODES.CONFIG_NOT_FOUND]: 'The requested setting was not found. Run vant config list to see the keys, then retry.',
    [CODES.READ_PERMISSION_REQUIRED]: 'This record cannot be read.',
    [CODES.WRITE_PERMISSION_REQUIRED]: 'This record cannot be written.',
    [CODES.SUDO_RESTRICTED]: 'This operation is not permitted.',
    [CODES.BLOCKED_IP]: 'Too many failed authentication attempts from this address. The operator can lift the block with: vant vaf unblock <ip>',
    [CODES.LOCK_ACQUIRE_FAILED]: 'Another process holds this resource. Retry later.',
    [CODES.LOCK_FAILED]: 'Another process holds this resource. Retry later.',
    [CODES.LOCK_TIMEOUT]: 'Another process holds this resource. Retry later.',
    [CODES.FORMAT_INVALID]: 'The requested form is not supported.',
    [CODES.INVALID_LEVEL]: 'The level is not valid.',
    [CODES.LOCK_TOKEN_INPUT_INVALID]: 'The request is not valid.',
    [CODES.MEMORY_INPUT_INVALID]: 'The request is not valid.',
    [CODES.MEMORY_FORGET_RECEIPT_REQUIRED]: 'A receipt is required to forget a record.',
    [CODES.PATH_OUTSIDE_ALLOWED_DIRECTORY]: 'The requested path is not allowed.',
    [CODES.STORAGE_FORMAT_INVALID]: 'The stored data is not in a valid format.',
    [CODES.STORAGE_TYPE_UNKNOWN]: 'The storage type is not known.',
    [CODES.VALIDATION_FAILED]: 'The request is not valid.',
    [CODES.STORAGE_CAPACITY_EXCEEDED]: 'The request is too large.',
    [CODES.STORAGE_LIMIT_EXCEEDED]: 'The request is too large.',
    // (T1270-VANT-M4Q2Z) a capped surface refused the payload. The caller can
    // act: ask for less, or split the work. Names the surface, not just "large".
    [CODES.LIMIT_EXCEEDED]: 'The payload is too large for this surface. Ask for less, or split the work into smaller calls.',
    [CODES.SANDBOX_BUDGET_EXCEEDED]: 'The operation exceeds the current budget.',
    [CODES.RATE_LIMIT_EXCEEDED]: 'Too many requests. Retry later.',
    [CODES.E_DAILY_CAP_EXCEEDED]: 'The daily limit is reached. Retry later.',
    [CODES.ESCROW_DENIED]: 'The operation exceeds the current budget. Lower the request cost, wait for the window to reset, or ask the operator.',
    [CODES.GITHUB_RATE_LIMIT]: 'GitHub rate limit reached. Wait for the reset time, then retry.',
    [CODES.INSTALL_LOCK_HELD]: 'Another process holds this install. Retry later.',
    [CODES.INSTALL_LOCK_UNAVAILABLE]: 'The install lock is not available. Check write permission on models and retry once no other process is starting.',
    [CODES.SYNC_CONFLICT]: 'The request conflicts with the current state.',
    [CODES.ADMIT_IN_PROGRESS]: 'An admission is already in progress for this member. Wait for it to finish, then retry.',
    [CODES.API_REQUEST_INVALID]: 'The request is not valid. Fix the fields named in the error, then retry.',
    [CODES.INPUT_VALIDATION_FAILED]: 'The request is not valid.',
    [CODES.RATE_LIMITED]: 'Too many requests. Retry later.',
    [CODES.CONFIG_INVALID]: 'The setting is not valid.',
    [CODES.VAF_INPUT_INVALID]: 'The request is not valid. Fix the fields named in the error, then retry.',
    [CODES.VAF_VALIDATION_FAILED]: 'A VAF rule refused the request. Fix the value named in the error, then retry.',
    [CODES.VAF_REQUIRED_FIELD]: 'A required field is missing. Add the field named in the error, then retry.',
    [CODES.API_CALL_METHOD_UNSUPPORTED]: 'Call runs one tool only: send a tool name with its arguments. Tool listing belongs to the MCP door or the stdio transport.',
    [CODES.PORT_IN_USE]: 'The serving port is taken. Move it with the knob the message names, or find the holder with `vant network port <port>`.',
    [CODES.VAF_TYPE_INVALID]: 'A field has the wrong type. Send the field with the type its schema declares, then retry.',
    [CODES.VAF_TOO_SHORT]: 'A field is too short. Extend it to the declared minimum, then retry.',
    [CODES.VAF_TOO_LONG]: 'A field is too long. Shorten it to the declared maximum, then retry.',
    [CODES.VAF_ARRAY_TOO_LARGE]: 'A list is too large. Split it into smaller batches, then retry.',
    [CODES.VAF_OBJECT_TOO_DEEP]: 'The request is nested too deeply. Flatten the object or send fewer nested levels, then retry.',
    [CODES.VAF_CONTENT_BLOCKED]: 'The content is not allowed. Remove the blocked content, then retry.',
    [CODES.E_TOOL_PAYLOAD_TOO_LARGE]: 'The request body is too large. Send a smaller body or split the work into smaller calls, then retry.',
    [CODES.E_TOOL_PAYLOAD_DUPLICATE_KEY]: 'The JSON body has a duplicate key. Send valid JSON with each key written once, then retry.',
    [CODES.E_TOOL_PAYLOAD_INVALID]: 'The JSON body is not valid. Send valid JSON, then retry.',
    [CODES.E_TOOL_ARGUMENT_UNKNOWN]: 'The request has an unknown argument. Use only declared arguments and retry',
    [CODES.E_HEADER_INVALID]: 'A request header is not valid. Fix the header name or value, then retry.',
    [CODES.E_UPGRADE_UNAUTHORIZED]: 'Authentication is required for this operation. Send a valid API key or token, then retry.',
    [CODES.E_UPGRADE_FORBIDDEN]: 'This operation is not permitted. Check the caller grant, then retry.',
    // (round 115) E_UPGRADE_NO_SURFACE maps to 501, and a 5xx body is the
    // generic 'Internal error' with no code, so it has NO sentence here: a row
    // would be dead. The upgrade socket writes its own 501 JSON.
    [CODES.CRON_AUTHORITY_DENIED]: 'This operation is not permitted. Check the scheduled grant, then retry.',
    [CODES.CRON_AUTHORITY_EXPIRED]: 'The scheduled grant has expired. Recreate the job with a fresh grant, then retry.',
    [CODES.CRON_AUTHORITY_INVALID]: 'The scheduled grant is not valid. Check the grant fields, then retry.',
    [CODES.GITHUB_AUTH]: 'GitHub refused the token. Check the token and its scope, then retry.',
    [CODES.GITHUB_SYNC_FAIL]: 'GitHub sync failed before it finished. Run vant sync --status, fix the cause, then retry.',
    [CODES.NETWORK_TIMEOUT]: 'The network request did not answer in time. Check the connection and retry.',
    [CODES.NETWORK_OFFLINE]: 'The host has no working network connection. Restore the connection, then retry.',
    [CODES.NETWORK_TLS_REFUSED]: 'TLS verification failed or the CA bundle could not be used. Check the certificate and CA bundle, then retry.',
    [CODES.REMOTE_CONN_FAILED]: 'The remote service could not be reached. Check its address and status, then retry.',
    [CODES.REMOTE_DISCONNECTED]: 'The remote service disconnected. Check its service status, then retry.',
    [CODES.CIRCUIT_BREAKER_OPEN]: 'Repeated failures paused calls to this service. Wait for the window to close, then retry.',
    [CODES.BRAIN_REMOTE_UNREACHABLE]: 'The configured remote brain did not answer. Check its address and the network, then retry.',
    [CODES.CONFIG_MISSING]: 'A required setting is missing. Run vant init to write defaults, or set the key in config or the environment, then retry.',
    [CODES.STORAGE_AUTOSYNC_DISABLED]: 'Automatic sync is off for this store. Run vant sync by hand, or enable storage.autoSync, then retry.',
    [CODES.SECURITY_SYMLINK_ATTACK]: 'The path goes through a symbolic link outside the allowed policy. Use a real path inside the workspace, then retry.',
    [CODES.E_EGRESS_BLOCKED]: 'The outbound request carries a credential to a blocked host. Remove the credential or use an allowed host, then retry.',
    [CODES.E_ALG_UNKNOWN]: 'The record names an algorithm this build does not know. Use a supported algorithm or upgrade Vant, then retry.',
    [CODES.E_ALG_UNAVAILABLE]: 'The algorithm is not available in this build. Use a supported algorithm, then retry.',
    [CODES.E_ALG_REQUIRED]: 'The record requires a named algorithm. Add the algorithm field, then retry.',
    [CODES.E_ALG_DEPRECATED]: 'The record uses a deprecated algorithm. Re-sign it with a current algorithm, then retry.',
    [CODES.E_ALG_DISABLED]: 'The algorithm is disabled by policy. Enable it in config or use an allowed algorithm, then retry.',
    [CODES.E_ALG_KID_MISMATCH]: 'The key id does not match the enrolled key. Use the right key id or re-enroll the key, then retry.',
    [CODES.E_ALG_KIND]: 'The key kind does not match the algorithm. Use a key of the right kind, then retry.',
    [CODES.E_ALG_NO_KEY]: 'No key is enrolled for this algorithm. Enroll or provide the key, then retry.',
    [CODES.VAF_FILE_TYPE]: 'The file type is not allowed. Use a supported file type, then retry.',
    [CODES.API_RESPONSE_ERROR]: 'An upstream API returned an unusable response. Check the provider status and credentials, then retry.',
    [CODES.API_TIMEOUT]: 'An upstream API did not answer in time. Check the provider status and connection, then retry.',
    [CODES.SHELL_COMMAND_FAILED]: 'A shell command exited with an error. Read the command output, fix the cause, then retry.',
    [CODES.BRANCH_USE_PROVIDER]: 'This branch action belongs to the provider branch workflow. Use vant branch or vant git-branch, then retry.',
    [CODES.BRANCH_TITLE_REQUIRED]: 'The branch command needs a title. Pass the title argument, then retry.',
    [CODES.GIT_ERROR]: 'Git returned an error for this repository or remote. Run the failing git command, fix the repo or remote, then retry.',
    [CODES.SYNC_FAILED]: 'A sync step failed before it finished. Read the error, fix the cause, then retry vant sync.',
    [CODES.PROVIDER_CAPABILITY_MISSING]: 'The failover provider lacks a safety capability the primary held. Choose a provider with the same capability, or ask the operator.',
    [CODES.SERVER_START_FAILED]: 'The local REST or MCP server did not start. Check the port and bind address, fix the log error, then restart.',
    [CODES.ELOCKED]: 'Another writer holds this lock. Wait for the holder to release it, then retry.',
    [CODES.BRAIN_LOAD_FAIL]: 'Brain files could not be read. Run vant health, fix the file or permission error, then retry.',
    [CODES.BRAIN_SAVE_FAIL]: 'A brain write failed before it landed. Check free disk space and write permission on models, run vant health, then retry.',
    [CODES.BRAIN_HANDLER_INVALID]: 'A brain handler returned an unexpected result. Run vant health and keep the log line and correlationId for a report.',
    [CODES.BRAIN_PIPELINE_BLOCKED]: 'A pipeline stage refused the brain read or write. Run vant doctor, fix the failing stage, then retry.',
    [CODES.BRAIN_VERSION_INVALID]: 'The brain layout or version marker is not valid. Run vant validate --check and vant migrate --status, then repair the layout.',
    [CODES.GATE_RATE_LIMIT_UNAVAILABLE]: 'The rate limiter could not be read. Check disk and permissions on models, run vant health, then retry.',
    [CODES.GATE_RATE_LIMIT_INPUT_INVALID]: 'The rate limiter received a bad input. Fix the value named in the error, then retry.',
    [CODES.SEARCH_NO_CORPUS]: 'The search index has no readable corpus. Add files to the brain and run vant search --stats, then retry.',
    [CODES.WAL_SEALED_NO_OPENER]: 'A sealed journal record was read with no opener key. Set the storage key, then retry; restore from backup if the key is lost.',
    [CODES.WAL_SEALED_UNOPENABLE]: 'A sealed journal record did not open with the key given. Check the storage key and run vant health; restore from backup if the key is lost.',
    [CODES.SANDBOX_CIRCUIT_OPEN]: 'The sandbox failed repeatedly and its circuit is open. Fix the failing dependency, wait for the window to close, then retry.',
    [CODES.STEGO_ENCODE_FAIL]: 'The message could not be encoded into the image. Check the input is a valid PNG and the message fits, then retry.',
    [CODES.STEGO_DECODE_FAIL]: 'The image held no readable message, or the password is wrong. Recheck the password and use the original PNG, then retry.',
    [CODES.STEGO_INVALID_PNG]: 'The file is not a valid PNG image. Convert the file to PNG, then retry.',
    [CODES.STEGO_MESSAGE_TOO_LONG]: 'The message is larger than the image can carry. Shorten the message or use a larger PNG, then retry.',
    [CODES.DECRYPT_FAIL]: 'Decryption failed because the key or password is wrong, or the bytes are damaged. Recheck the key, restore the unmodified file, then retry.',
    [CODES.E_DECRYPT_FAILED]: 'Decryption failed because the key or password is wrong. Recheck the key and use the unmodified ciphertext, then retry.',
    [CODES.MEMORY_CONFLICT]: 'The memory row changed since the revision in the write attempt. Read it again, then retry.',
    [CODES.E_LAYOUT_DOWNGRADE]: 'This tree was written by a newer Vant layout. Upgrade Vant to the newer version, then retry; this binary touched nothing.',
    [CODES.AUDIT_ANCHOR_INSIDE]: 'The audit anchor directory is inside the guarded brain. Set VANT_AUDIT_ANCHOR_DIR outside the brain, then retry.',
    [CODES.E_TAINT_AUTHORITY]: 'A tainted value was used to authorize an action. Use trusted input or the approved path, then retry.',
    [CODES.E_TAINT_INPUT]: 'Tainted input was used where untainted input is required. Replace it with trusted input, then retry.',
    [CODES.E_PROMPT_TEMPLATE_SHADOWED]: 'A brain-local prompt template shadows a shipped template. Remove the local copy, or record an operator override with prompt-template allowLocal.',
    [CODES.E_PROMPT_TEMPLATE_UNKNOWN]: 'The named prompt template does not exist. Check the template name, then retry.',
    [CODES.E_PROMPT_TEMPLATE_UNAUDITED]: 'A prompt template approval could not be audited, so it did not apply. Fix the audit ledger or permission, then retry.',
    [CODES.E_CHANNEL_INPUT]: 'The channel registration has a bad field. Fix the named field, then retry.',
    [CODES.E_CHANNEL_DUPLICATE]: 'A channel with this name already exists. Use another name or update the existing channel, then retry.',
    [CODES.E_CHANNEL_ROWS]: 'The channel row list is not valid. Fix the rows, then retry.',
    [CODES.E_CHANNEL_VISIBILITY]: 'The channel visibility value is not allowed. Use a documented visibility value, then retry.',
    [CODES.E_PLATE_INPUT]: 'The plate registration has a bad field. Fix the named field, then retry.',
    [CODES.E_PLATE_DUPLICATE]: 'A plate with this name already exists. Use another name or update the existing plate, then retry.',
    [CODES.E_PLATE_UNKNOWN]: 'The named plate does not exist. Check the plate name, then retry.',
    [CODES.E_PLATE_UNKNOWN_CHANNEL]: 'The plate names a missing channel. Register the channel or use an existing one, then retry.',
    [CODES.E_PLATE_TEMPLATE]: 'The plate template is not valid. Fix the template fields, then retry.',
    [CODES.E_BOOST_INPUT]: 'The boost request has a bad field. Fix the named field, then retry.',
    [CODES.E_BOOST_ID_CONFLICT]: 'A boost with this id already exists. Use a new id, then retry.',
    [CODES.E_BOOST_UNKNOWN_CHANNEL]: 'The boost names a missing channel. Use an existing channel, then retry.',
    [CODES.E_BOOST_WINDOW]: 'The boost window is not valid. Fix the start and end values, then retry.',
    [CODES.E_BOOST_OVERLAP]: 'The boost overlaps another boost on the same channel. Adjust the window, then retry.',
    [CODES.ENCRYPT_KEY_REQUIRED]: 'A key is required for this operation. Set VANT_STORAGE_KEY or the named key, then retry.',
    [CODES.ENCRYPT_KEY_INVALID]: 'The key is missing, malformed or wrong for this strict policy. Check the key variable named in the error, then retry.',
    [CODES.ENCRYPT_NONCE_BUDGET]: 'The nonce budget for this pinned salt is spent. Rotate to a new salt, then retry.',
    [CODES.ENCRYPT_NONCE_ROLLBACK]: 'The nonce ledger detected a sequence rollback. Restore the ledger from backup, then retry; do not reuse the key.',
    [CODES.ENCRYPT_NONCE_REPLAY]: 'The nonce ledger detected a replayed nonce. Check the writer and ledger, then retry with a fresh nonce.',
    [CODES.ENCRYPT_NONCE_BUSY]: 'The nonce ledger is busy with another writer. Wait for it to finish, then retry.',
    [CODES.ENCRYPT_NONCE_LANE]: 'The nonce lane is not valid or not ordered. Use a supported ordered lane, then retry.',
    [CODES.ENCRYPT_NONCE_LEDGER_FULL]: 'The nonce ledger reached its row limit. Rotate the key or compact the ledger, then retry.',
    [CODES.ENCRYPT_NONCE_TRACKING_FULL]: 'This process tracks too many pinned salts. Restart the process or reuse fewer keys, then retry.',
    [CODES.ENTROPY_INPUT_INVALID]: 'The entropy input is not valid. Fix the input, then retry.',
    [CODES.ENTROPY_NOT_VPATCH]: 'The input is not a vpatch record. Use a vpatch record, then retry.',
    [CODES.ENTROPY_TAMPERED]: 'The vpatch bytes do not match their digest. Restore the original patch or create it again, then retry.',
    [CODES.MODULE_NOT_FOUND]: 'A module Vant needs is not installed. Run npm install in the install folder, then retry.',
    [CODES.INTERNAL_ERROR]: 'The runtime hit an unexpected error. Run vant health, retry once, and keep the output for a report.',
    [CODES.EMBED_PROVIDER_INVALID]: 'The embed provider setting is not valid. Check the provider name and keys, then retry.',
    [CODES.INVALID_PATH]: 'A path is empty, malformed or outside the allowed rules. Use a relative path inside the workspace, then retry.',
    [CODES.VAF_PATH_TRAVERSAL]: 'The requested path is not allowed. Use a relative path inside the workspace, then retry.',
    [CODES.STORAGE_ERROR]: 'A storage read or write failed. Run vant health, check disk space and permissions on models, then retry.',
    [CODES.BUDGET_INSUFFICIENT]: 'The operation costs more than the remaining budget. Lower the request cost or wait for the budget window to reset.',
    [CODES.NOT_IMPLEMENTED]: 'This command or surface is declared but not built yet. Use the documented alternative, then retry.',
    [CODES.CHAIN_WITNESS_FAILED]: 'A tool call skipped the security chain. Run vant health and report this incident; do not retry the call.',
    [CODES.DELEGATE_CAPABILITY]: 'The delegated task asks for more capability than the parent holds. Narrow the request, then retry.',
    [CODES.DELEGATION_INPUT_INVALID]: 'The delegation request has a bad field. Fix the named field, then retry.',
    [CODES.DELEGATION_PARENT_UNKNOWN]: 'The parent delegation was not found. Check the parent id or start a new delegation, then retry.',
    [CODES.CRON_AUTHORITY_UNAUDITED]: 'A scheduled job grant could not be audited, so the job did not run. Fix the audit ledger, then retry.',
    [CODES.UNKNOWN]: 'The request could not be completed. Run vant health, then retry once.'
});

/**
 * The plain explanation catalogue for `vant error explain`: one sentence per
 * CODES value. Most rows are the DOOR_MESSAGES sentences. The two entries
 * below need their own row: E_UPGRADE_NO_SURFACE maps to 501, so it cannot
 * have a DOOR_MESSAGES row (the upgrade test pins that), and MCP_INPUT_INVALID
 * keeps its short status-class door sentence because a returned-refusal test
 * pins that exact text.
 */
const EXPLANATIONS = Object.freeze(Object.assign({}, DOOR_MESSAGES, {
    // Plain explain sentences kept where a wire-message pin expects a short
    // status-class sentence or a specific older wording.
    [CODES.NOT_FOUND]: 'Resource not found. Check the name or path, then retry.',
    [CODES.STORAGE_NOT_FOUND]: 'Storage location not found. Check the name or path, then retry.',
    [CODES.BRAIN_NOT_FOUND]: 'The active brain directory or named brain does not exist. Run vant brain list to see the brains, then retry.',
    [CODES.PERMISSION_DENIED]: 'Permission denied. Ask the operator for the needed grant, then retry.',
    [CODES.RATE_LIMITED]: 'Rate limit exceeded. Wait for the window to reset, then retry.',
    [CODES.E_UPGRADE_NO_SURFACE]: 'This door has no streaming upgrade surface. Use the MCP events endpoint for live events; do not retry the upgrade.',
    [CODES.MCP_INPUT_INVALID]: 'The tool input does not match its schema. Read the tool schema, fix the missing or bad params, then call it again.'
}));

/** The class fallback. Total by construction - `doorMessageFor` always answers. */
const STATUS_MESSAGES = Object.freeze({
    400: 'The request is not valid.',
    401: 'Authentication is required.',
    403: 'This operation is not permitted.',
    404: 'The requested record was not found. Check the name and try again.',
    409: 'The request conflicts with the current state.',
    413: 'The request is too large.',
    429: 'Too many requests. Retry later.'
});

/**
 * The fixed sentence a door may put on the wire for this error.
 * @param {string|null} code - the typed code (or null)
 * @param {number} status - from httpStatusFor()
 * @returns {string} a catalogue sentence, never the internal message
 */
function doorMessageFor(code, status) {
    if (status >= 500) return 'Internal error';
    if (code && Object.prototype.hasOwnProperty.call(DOOR_MESSAGES, code)) return DOOR_MESSAGES[code];
    return STATUS_MESSAGES[status] || 'The request could not be completed.';
}

/**
 * The catalogue sentence for THIS error, with the one detail a caller needs
 * and the door may safely repeat: the name of an argument it sent. Never the
 * value (the value is the input the refusal exists to reject).
 */
function _doorMessageForError(e, code, status) {
    const base = doorMessageFor(code, status);
    if (code !== CODES.E_TOOL_ARGUMENT_UNKNOWN) return base;
    const details = (e && e.details) || {};
    const names = Array.isArray(details.unknown)
        ? details.unknown.filter((n) => typeof n === 'string' && /^[A-Za-z0-9_.:-]{1,64}$/.test(n)).slice(0, 5)
        : [];
    if (!names.length) return base;
    return base.replace(/\.$/, '') + ': ' + names.map((n) => '"' + n + '"').join(', ') + '.';
}

/**
 * THE ONE door body. `{ code, message, correlationId }` with the historical
 * `error`/`requestId` aliases. A 5xx is generic and carries no code; a 4xx
 * keeps its typed code. The caller generates `requestId` (or passes null and
 * the body still has the key), so the same id can key the log line. A 4xx 429
 * also carries `retryAfterSeconds` when the caller passes the integer it set
 * in the `Retry-After` header (round 122), so a client that reads the JSON
 * body (the dashboard) sees the same wait as the header; a hard cap passes
 * nothing and gets no field. A 5xx never carries it.
 *
 * @param {Error} e
 * @param {{requestId?: string, status?: number, faultCode?: string, retryAfterSeconds?: number}} [opts]
 * @returns {{status:number, fault:boolean, body:object}}
 */
function doorErrorBody(e, opts = {}) {
    const status = Number.isInteger(opts.status) ? opts.status : httpStatusFor(e);
    const fault = status >= 500;
    const requestId = opts.requestId || null;
    const rawCode = e && typeof e.code === 'string' ? e.code : null;
    const message = fault ? 'Internal error' : _doorMessageForError(e, rawCode, status);
    // (vant#686) The typed code comes FIRST: it is the one machine-readable
    // field, and a caller that keeps only a short prefix of the body (a log
    // line, a probe that slices 200 chars) must still get it.
    const body = {};
    if (fault) {
        if (opts.faultCode) body.code = opts.faultCode;
    } else if (rawCode || opts.code) {
        body.code = rawCode || opts.code;
    }
    body.error = message;        // historical alias, same sentence
    body.message = message;
    body.requestId = requestId;  // historical alias, same id
    body.correlationId = requestId;
    // (round 122) the wait the Retry-After header states, in the body too. A
    // fault never carries it; a hard cap passes null and keeps no field.
    if (!fault && typeof opts.retryAfterSeconds === 'number'
        && Number.isFinite(opts.retryAfterSeconds) && opts.retryAfterSeconds >= 1) {
        body.retryAfterSeconds = Math.ceil(opts.retryAfterSeconds);
    }
    return { status, fault, body };
}

module.exports = {
    VantError,
    CODES,
    httpStatusFor,
    CODE_HTTP_STATUS,
    INPUT_HTTP_STATUS,
    RETRY_AFTER_RULES,
    retryAfterFor,
    DOOR_MESSAGES,
    EXPLANATIONS,
    STATUS_MESSAGES,
    doorMessageFor,
    doorErrorBody,
    handle,
    retry,
    wrap,
    configError,
    githubError,
    networkError,
    sleep: _primitives.sleep,
    atomicWriteFile: _primitives.atomicWriteFile
};

// ==================== NEW: ERROR TRACKING + RECOVERY ====================

// Error tracking map
const _errorCounts = new Map();
const _errorHistory = [];

/**
 * Track error occurrence
 * @param {Error} error - The error
 * @param {string} context - Where it happened
 */
function track(error, context = '') {
    const key = error.code || 'UNKNOWN';
    _errorCounts.set(key, (_errorCounts.get(key) || 0) + 1);

    const entry = {
        timestamp: new Date().toISOString(),
        code: error.code,
        message: error.message,
        context,
        retryable: error.retryable
    };
    _errorHistory.push(entry);

    // Keep last 1000
    if (_errorHistory.length > 1000) {
        _errorHistory.shift();
    }

    // EVENT: error tracked
    _emit('error:tracked', { code: key, context, timestamp: Date.now() });
}

/**
 * Get error statistics
 */
function getStats() {
    const stats = {};
    for (const [code, count] of _errorCounts) {
        stats[code] = { count, percent: 0 };
    }
    const total = Array.from(_errorCounts.values()).reduce((a, b) => a + b, 0);
    for (const code in stats) {
        stats[code].percent = total > 0 ? (stats[code].count / total) * 100 : 0;
    }
    return { total, byCode: stats };
}

/**
 * Get recent errors
 * @param {number} limit - Last N errors
 */
function getRecent(limit = 10) {
    return _errorHistory.slice(-limit);
}

/**
 * Clear error tracking
 */
function clearTracking() {
    _errorCounts.clear();
    _errorHistory.length = 0;
    _emit('tracking cleared', { timestamp: Date.now() });
}

/**
 * Retry with exponential backoff
 * @param {function} fn - Async function to retry
 * @param {number} maxRetries - Max attempts
 * @param {number} baseDelay - Initial delay (ms)
 */
async function retryWithBackoff(fn, maxRetries = 5, baseDelay = 100) {
    let lastError;
    for (let attempt = 1; attempt <= maxRetries; attempt++) {
        try {
            return await fn();
        } catch (error) {
            lastError = error;
            if (!error.retryable || attempt === maxRetries) {
                throw error;
            }
            const delay = baseDelay * Math.pow(2, attempt - 1);
            await sleep(delay);
            _emit('retry:attempt', { attempt, delay, timestamp: Date.now() });
        }
    }
    throw lastError;
}

/**
 * Circuit breaker pattern
 * @param {function} fn - Function to wrap
 * @param {number} failureThreshold - Failures before open
 * @param {number} resetTimeout - Time to reset (ms)
 */
function circuitBreaker(fn, failureThreshold = 5, resetTimeout = 30000) {
    let failures = 0;
    let lastFailure = 0;
    let state = 'closed'; // closed, open, half-open

    return async (...args) => {
        if (state === 'open') {
            if (Date.now() - lastFailure > resetTimeout) {
                state = 'half-open';
            } else {
                // (latent-bug fix) was bare `errors.*` — never defined, so the
                // breaker could never actually OPEN (the open-state throw itself
                // threw ReferenceError). Module-local VantError/CODES.
                throw new VantError('Circuit breaker open', { code: CODES.CIRCUIT_BREAKER_OPEN });
            }
        }

        try {
            const result = await fn(...args);
            if (state === 'half-open') {
                state = 'closed';
                failures = 0;
            }
            return result;
        } catch (error) {
            failures++;
            lastFailure = Date.now();
            if (failures >= failureThreshold) {
                state = 'open';
            }
            throw error;
        }
    };
}

// Add to exports
module.exports.track = track;
module.exports.getStats = getStats;
module.exports.getRecent = getRecent;
module.exports.clearTracking = clearTracking;
module.exports.retryWithBackoff = retryWithBackoff;
module.exports.circuitBreaker = circuitBreaker;

// ==================== ERROR HANDLER ====================
class ErrorHandler {
    constructor(options = {}) {
        // `options.logErrors || true` is ALWAYS true: the option could never be
        // turned off. Only an explicit false disables it.
        this.options = { showErrors: options.showErrors === true, logErrors: options.logErrors !== false };
        this._handlers = new Map();
        this._handlers.set(404, (_req) => ({ status: 404, message: 'Not Found' }));
        this._handlers.set(500, (req, e) => ({ status: 500, message: e?.message || 'Internal Server Error' }));
    }
    on(status, handler) { this._handlers.set(status, handler); return this; }
    handle(req, error) {
        const status = error?.status || error?.statusCode || 500;
        const handler = this._handlers.get(status);
        return handler ? handler(req, error) : { status, message: error?.message || 'Error' };
    }
    getLayerStatus() { return { name: 'ErrorHandler', type: 'error', enabled: true, handlers: this._handlers.size }; }
}
module.exports.ErrorHandler = ErrorHandler;
module.exports.createErrorHandler = (o) => new ErrorHandler(o);
// pass 78: onError built a THROWAWAY ErrorHandler - handlers registered
// on the module surface vanished before .handle() ever saw them. Shared
// instance now, so module.onError + module.handle see the same table.
module.exports._sharedErrorHandler = null;
module.exports.onError = function (s, h) {
    if (!module.exports._sharedErrorHandler) module.exports._sharedErrorHandler = new ErrorHandler();
    return module.exports._sharedErrorHandler.on(s, h);
};
// NOTE: module.exports.handle already exists above (standalone
// handle(error, context) - different shape from ErrorHandler.handle).

// ==================== MULTIBRAIN STACK SUPPORT ====================

/**
 * Get error stats from all brains in the stack
 * @returns {Object} Combined error stats
 */
function getStackErrorStats() {
    const brain = require('./brain');
    const stack = brain.getStack();
    const results = {
        source: 'stack',
        brains: stack,
        byBrain: {}
    };

    for (const brainName of stack) {
        try {
            const stats = typeof brain.withActiveBrain === 'function'
                ? brain.withActiveBrain(brainName, () => getStats())
                : getStats();
            results.byBrain[brainName] = stats;
        } catch (e) {
            results.byBrain[brainName] = { error: e.message };
        }
    }

    return results;
}

module.exports.getStackErrorStats = getStackErrorStats;
