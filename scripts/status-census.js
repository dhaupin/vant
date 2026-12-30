#!/usr/bin/env node
/**
 * (round 115) STATUS CENSUS: every code string in `lib/` and `bin/` against
 * the one table.
 *
 * Rounds 109-114 classified codes by hand. This script is the census behind
 * the gate (`tests/status-census-gate.test.js`): it finds every code string
 * that is THROWN or RETURNED under `lib/` (recursive) and `bin/` (recursive) and asks
 * `httpStatusFor()` what class it gets. A code that answers 500 must be on
 * FAULT_ALLOWLIST below, with a reason; anything else is a caller mistake
 * and belongs in `lib/status-literals.js` (or `CODES` + `httpStatusFor`).
 *
 * WHAT IT READS (same rules the pins use):
 *   - `code: 'LITERAL'` and `code: errors.CODES.NAME` in a throw block (the
 *     code line within 8 lines after a `throw`), unless the block states an
 *     explicit 4xx `statusCode` (the table honours it - e.g. the relay gate);
 *   - `code:` on any other line (a returned refusal, a batch row, a result);
 *   - a code-like UPPERCASE value in `reason:`, `status:` or `error:` (the
 *     other refusal fields admitted by the API, e.g. `tenantFilter.code`);
 *   - a quoted ALLCAPS code prefix inside an `error:` string (e.g.
 *     `'E_TRAVELER_ADDRESS: ...'`).
 *
 * (round 115b) The walk is RECURSIVE under `lib/` (lib/storage/, lib/agents/,
 * lib/state/, lib/geometry/, lib/security/, lib/connectors/ ...; `lib/vendor`
 * is vendored third-party code and is skipped), and a code can ride a per-file
 * string constant: `const TOO_LARGE = 'E_TOOL_PAYLOAD_TOO_LARGE'` used as
 * `code: TOO_LARGE` or `throw _refuse(TOO_LARGE, 413, ...)`.
 *
 * (round 118b) The walk also reads `bin/` (recursive): CLI usage errors are
 * thrown codes too (e.g. `E_ERASE_FLAG` in bin/erase.js). A lib site keeps
 * its path relative to `lib/` (`storage/file.js`); a bin site carries the
 * `bin/` prefix (`bin/erase.js`) so the two trees are distinguishable.
 *
 * A code that maps to 501 is MAPPED (not a 500): `E_UPGRADE_NO_SURFACE` is
 * the upgrade door's own answer.
 *
 * (round 183b) A code can also ride an OBJECT MAP rather than a scalar:
 * `const CODES = Object.freeze({ SHAPE: 'E_OBJECT_SHAPE' })` used as
 * `code: CODES.SHAPE` or `throw coded(CODES.SHAPE, ...)`. The walk resolves
 * those for codes the status tables ALREADY declare, which is what the
 * "no stale row" pin (lib-status-table L17) needs: lib/objects.js carried five
 * declared codes invisibly, so their rows read as stale. Measured gap, kept
 * here on purpose: following EVERY map-borne code surfaces 50 undeclared ones
 * (carriers.js, zip-store.js, restore-verify.js, limits.js, anomaly.js) and
 * each needs its own 4xx-or-fault decision. That classification is its own
 * pass, not a silent widening of this one.
 *
 * `node scripts/status-census.js` prints the summary and the unmapped list.
 * `node scripts/status-census.js --json` prints machine-readable rows.
 */

'use strict';

const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const errors = require(path.join(ROOT, 'lib', 'error'));

/**
 * Genuine faults: codes that answer 500 because the pod or its environment is
 * wrong. Each entry carries the reason it is not a caller's mistake. A code
 * with no entry here must map below 500 (a row in lib/status-literals.js).
 */
const FAULT_ALLOWLIST = {
    E_OBJECT_STORE: 'the object store on disk is unreadable, corrupt, or would not take its sha256 pin; the disk is wrong, not the request',
    // ---- the round 109-114 allowlists (kept for the old pins) ----
    GIT_ERROR: 'a git command failed; the repository or the tool is wrong, not the request',
    GITHUB_SYNC_FAIL: 'a provider sync failed (auth, transport, or the provider itself)',
    HEALTH_EXPRESS_UNAVAILABLE: 'express is not installed on this deploy',
    SERVER_START_FAILED: 'the sidecar never became healthy on its port',
    STORAGE_ERROR: 'a write did not land, or the storage seam the module needs is absent',
    UNKNOWN: 'the catch-all: an embedding provider failed, a security module or a token is missing',
    INTERNAL_ERROR: 'the deliberate failure specimen (retry-demo); a fault by definition',
    WAL_SEALED_NO_OPENER: 'a sealed journal record was read with no opener configured',
    WAL_SEALED_UNOPENABLE: 'a sealed journal record did not open with the key given',
    SANDBOX_CIRCUIT_OPEN: 'the subsystem failed repeatedly and its circuit is open',
    NETWORK_BODY_TOO_LARGE: 'the upstream answered more bytes than this pod will hold',
    MODULE_NOT_FOUND: 'a module the pod needs is not installed',
    NOT_IMPLEMENTED: 'a provider method or connector surface was never implemented',
    CONFIG_MISSING: 'a required setting is absent at boot or configure time',
    BRAIN_CIRCUIT_OPEN: 'the brain load circuit is open after repeated failures',
    E_AUDIT_LEDGER_CORRUPT: 'the audit ledger is unreadable or has no entries array',
    E_BACKUP_EMPTY: 'a backup landed empty, or the backup artifact is missing',
    E_BACKUP_FINGERPRINT: 'the backup input fingerprint could not read a brain file; the piggyback preflight failed',
    E_BRAIN_MANIFEST_UNREADABLE: 'the brain manifest cannot be read (IO or permissions)',
    E_BRAIN_SEAL_ROUNDTRIP: 'a sealed brain round trip did not match; the file was left untouched',
    E_BRAIN_TREE_UNREADABLE: 'the brain tree cannot be read (IO or permissions)',
    E_CLOCK_UNTRUSTED: 'the wall clock stepped back and the hold liveness cannot be trusted',
    E_CREW_NO_SECRET: 'the crew bus node has no shared secret configured',
    E_ESCROW_LEDGER_UNREADABLE: 'escrow.reconcile cannot read the audit ledger',
    E_GRANTS_DENIED: 'the persistent-grants ledger cannot be read (IO)',
    E_GRANTS_WRITE: 'the persistent-grants ledger append failed',
    E_ISLAND_MANIFEST_UNREADABLE: 'the islands manifest cannot be read',
    E_KEYS_STATE_UNREADABLE: 'the agent-keys state exists but cannot be read',
    E_TRUST_STATE_UNREADABLE: 'a brain trust ledger exists but cannot be read; the stack row reports the fault instead of serving stale rows',
    E_KEY_AUDIT_REQUIRED: 'the key recovery could not be audited, so the key was not released',
    E_LAYOUT_MARKER_CORRUPT: 'the layout marker cannot be read or parsed',
    E_LAYOUT_MARKER_EVIDENCE: 'the layout marker disagrees with the files on disk',
    E_SHAMIR_DIV_ZERO: 'a division by zero inside the secret-sharing field (an internal math fault)',
    E_WITH_ACTIVE_ASYNC: 'withActiveBrain was given an async body; the process context would leak',
    CHAIN_WITNESS_FAILED: 'a dispatch bypassed the security chain (round 109)',
    ERROR: 'vant.act caught an operation failure and has no class for it',
    RETRY_EXHAUSTED: 'the operation failed on every retry',
    E_TENANT_FILTER: 'the guest roster filter failed, so the rows were withheld',
    E_RIDE_OFFLINE: 'no relay carrier is configured for this deploy',
    E_RIDE_CLOCK_UNTRUSTED: 'the wall clock stepped back and the ride freshness cannot be trusted',
    E_RIDE_DISPATCH: 'the ride core answered nothing',
    E_RELAY_UPST: 'the upstream relay failed',
    E_SANDBOX_STATUS: 'the sandbox status is unavailable',
    E_SUCCESSION: 'the succession state could not be read',
    GATE_SANDBOX_UNAVAILABLE: 'no sandbox instance is available',
    GATE_STRICT_INVALID: 'VANT_GATE_STRICT is malformed: an operator configuration fault, not a caller request',

    // ---- round 115: the wider census (faults that stay 500) ----
    // upstream / provider / network
    API_RESPONSE_ERROR: 'the Telegram API answered an error',
    NETWORK_BAD_JSON: 'the upstream answered a body that is not JSON',
    NETWORK_HTTP_ERROR: 'the upstream answered a non-2xx HTTP status',
    NETWORK_TIMEOUT: 'the upstream service did not answer in time',
    PROVIDER_CAPABILITY_MISSING: 'the configured provider does not implement this capability',
    CIRCUIT_BREAKER_OPEN: 'the upstream circuit breaker is open after failures',
    QOS_BLOCKED: 'the QoS circuit breaker is open after failures',
    GATE_RATE_LIMIT_UNAVAILABLE: 'the rate-limit gate module is unavailable',
    // brain load / storage integrity
    BRAIN_LOAD_FAIL: 'brain load failed: invalid neuron state, missing brain, or excessive depth',
    BRAIN_HANDLER_INVALID: 'the brain data names a handler that does not exist',
    CONFIG_NOT_FOUND: 'the active brain configuration cannot be resolved',
    E_AUDIT_ANCHOR_INSIDE: 'the audit anchor is configured inside the brain it must survive',
    E_AUDIT_THROW: 'writing the audit record failed',
    AUDIT_PRUNE_RECEIPT_UNREADABLE: 'the audit prune receipt on disk is unreadable or corrupt; the operator must repair the receipt, not the request',
    E_AUDIT_UNAVAILABLE: 'the audit module is not available',
    E_BRAIN_ARCHIVE_BATCH: 'archiving the brain batch failed',
    E_BRAIN_ARCHIVE_MISMATCH: 'the restored archive does not match the manifest',
    E_BRAIN_COMPACT_FAILED: 'compacting the brain failed',
    E_BRAIN_RESTORE_VERIFY: 'the restored brain failed verification',
    STORAGE_BRAIN_PLAINTEXT_MIGRATION_REQUIRED: 'encryption at rest is enabled but the brain tree is still plaintext; the operator must run brain.migrateAtRest() before the brain can be served',
    E_CONFIG_SAVE: 'saving the config file failed',
    E_DELTA_PERSIST: 'persisting the delta failed',
    E_DISPATCH: 'the webhook dispatch failed',
    E_EOF: 'the pass-ledger file could not be read',
    E_ESCROW_CAP_UNAUDITED: 'the daily-cap refusal could not be audited (event row)',
    E_ESCROW_RLS_UNAVAILABLE: 'the escrow workspace policy is unavailable',
    E_ESCROW_STORE_CORRUPT: 'the escrow store is corrupt',
    E_OBJECT_STORE: 'the object store is unreadable, corrupt, or does not match its sha256 pin',
    E_GUEST_RESPONSE_UNMEASURABLE: 'the guest response size could not be measured',
    E_HOLD: 'the escrow hold threw while settling',
    E_HOLD_RELEASE: 'releasing the escrow hold failed',
    E_IMPORT_COPY: 'copying the imported brain failed',
    E_IMPORT_STORE: 'writing the imported brain into the store failed',
    E_IMPORT_UNAUDITED: 'the import could not be audited',
    E_LAYOUT_DOWNGRADE: 'the brain layout on disk is newer than this build can read',
    E_LOOKUP_END: 'the chain walk reached its natural end (a result sentinel, not a refusal)',
    E_LOOKUP_ERROR: 'walking the chain threw',
    E_MANIFEST_PERSIST: 'the round manifest could not be persisted',
    E_MANIFEST_SIGN: 'the round manifest could not be signed',
    E_MANIFEST_UNREADABLE: 'the round-manifest store is unreadable',
    E_MARKET_PERSIST: 'persisting the market row failed',
    E_MARKET_UNCOMMITTED: 'settlement was applied but not recorded; reconcile before retrying',
    E_REGISTRY_DOWN: 'the agent registry is unavailable',
    E_RESYNC_UNAVAILABLE: 'the round manifests are unavailable for resync',
    E_RETRY_DEPTH: 'the retry helper hit its depth limit',
    E_RETRY_EXHAUSTED: 'the helper failed on every retry',
    E_SCENARIO_CONSENSUS: 'the scenario closeout refused because the consensus ledger is unavailable',
    E_SCENARIO_DELEGATE: 'the scenario task was refused because delegation failed',
    E_SEARCH_NO_CORPUS: 'there is no corpus to search yet (state, not input)',
    E_STATE_CORRUPT: 'the stored state is corrupt',
    E_STATE_READ: 'reading the state failed',
    E_STATE_WRITE: 'writing the state failed',
    STATE_DELETE_REFUSED: 'clearing the state file was refused (event row)',
    STATE_EVIDENCE_FAILED: 'the state-clear evidence check failed (event row)',
    E_SUBJECT_NO_KEY: 'the server has no receipt key (VANT_TOKEN_SECRET) configured',
    E_TALLY_WEIGHT: 'the trust weight for an agent is unreadable; tally refused fail-closed',
    E_TRUST_LEDGER_CORRUPT: 'the trust ledger is corrupt',
    E_TRUST_LEDGER_UNREADABLE: 'the trust ledger cannot be read',
    E_GUESTS_LEDGER_CORRUPT: 'the guest ledger is corrupt; evidence kept and original bytes preserved',
    E_GUESTS_LEDGER_UNREADABLE: 'the guest ledger exists but cannot be read (IO/permissions)',
    E_OPERATOR_SEATS_LEDGER_CORRUPT: 'the operator-seat ledger is corrupt; evidence kept and original bytes preserved',
    E_OPERATOR_SEATS_LEDGER_UNREADABLE: 'the operator-seat ledger exists but cannot be read (IO/permissions)',
    REMOTE_CONN_FAILED: 'the remote provider connection or body read failed after headers (network fault)',
    E_TRUST_PERSIST_REFUSED: 'persisting the trust row was refused',
    E_TRUST_TRADE_PERSIST: 'persisting the trust trade row failed',
    E_TRUST_UNREADABLE: 'the trust state cannot be read',
    E_SUBJECT_RECEIPT: 'issuing the subject receipt failed',
    E_CRON_AUTHORITY_UNAUDITED: 'the cron grant could not be audited',
    E_CRON_BRAIN_MISSING: 'the cron single-flight brain is missing',
    E_CRON_NO_HANDLER: 'the cron job names no handler',
    E_JOB_TIMEOUT: 'the cron job exceeded its deadline',
    E_SKILL_LISTING: 'listing create returned no id',
    E_SKILL_STATE_UNREADABLE: 'the skill trade state cannot be read',
    WAL_JOURNAL_CORRUPT: 'the write-ahead journal is corrupt',
    WAL_JOURNAL_DENIED: 'reading the write-ahead journal was denied',
    // ---- round 115: the remaining faults found by the wider census ----
    E_BATCH_ERROR: 'a batch item threw; the row carries the item error',
    E_BUNDLE: 'exporting the bundle threw',
    E_LEDGER_WRITE_REFUSED: 'the ledger write was refused (persist failed)',
    ENCRYPT_NONCE_BUDGET: 'the GCM nonce budget for this pinned-salt key is exhausted',
    EMPTY_BRAIN: 'restore verification warning: no file held for the brain',
    VALIDATION_WARNING: 'restore verification warning row',

    // ---- round 115b: the recursive + constant-code census (faults that stay 500) ----
    CLOCK_SKEW_EXCEEDED: 'a security event row recording a wall-clock skew beyond the budget',
    CLOCK_SAMPLE_FAILED: 'a security event row recording a failed or malformed clock-guard sample',
    E_DECRYPT_FAILED: 'Encrypt.decrypt could not open the ciphertext: wrong key or corrupted data',
    MEMORY_STORE_CORRUPT: 'the on-disk semantic memory store cannot be parsed; its bytes are preserved and quarantined by health --sweep',
    E_ESCROW_USAGE_VARIANCE: 'an event row recording a usage variance over the threshold',
    E_GATE_LOAD_UNREADABLE: 'the security-gates state file cannot be read',
    E_GATE_SAVE_FAILED: 'writing the security-gates state file failed',
    E_INDEX_QUARANTINED: 'the trust index is quarantined (tainted sources) and is not served',
    E_ISLAND_STORAGE_MANIFEST_UNREADABLE: 'the island storage manifest cannot be read',
    E_JOB_LEASE_UNAVAILABLE: 'the single-flight claim directory is unusable (filesystem error)',
    E_LEDGER_CHAIN_TORN: 'the ledger chain is torn; the write was refused to keep both peers rows',
    E_LEDGER_STORE_CORRUPT: 'the ledger store is corrupt and needs a resolve',
    E_MARKET_CORRUPT: 'the market state file cannot be hydrated',
    E_MSG_PERSIST: 'a message was stored in memory but could not be persisted',
    E_TRUST_ASYNC: 'trust.record answered a promise instead of a verdict (internal misuse)',
    E_TRUST_NO_VERDICT: 'trust.record answered no verdict object',
    E_TRUST_THROW: 'trust.record threw while persisting a verdict',
    E_VECTOR_ADD_UNSUPPORTED: 'the configured vector connector implements no add write',
    E_VECTOR_DELETE_UNSUPPORTED: 'the configured vector connector implements no delete',
    REMOTE_DISCONNECTED: 'the remote client is not connected',
    SECURITY_EVENT_PAYLOAD_REFUSED: 'a security event row recording that a payload was refused',
    STORAGE_DECRYPT_FAILED: 'stored ciphertext did not decrypt with the configured key (wrong key or corrupt data)',
    STORAGE_DECRYPT_KEY_REQUIRED: 'an encrypted store or brain file was read with no storage key configured',
    STORAGE_ENCRYPT_KEY_REQUIRED: 'encryption was enabled with no storage key configured',
    STORAGE_ENCRYPT_UNAVAILABLE: 'the encrypt module is unavailable for storage encryption',
    STORAGE_REMOTE_NOT_CONFIGURED: 'remote storage has no bucket or credentials configured',
    STORAGE_SNAPSHOT_CORRUPT: 'the snapshot manifest on disk is missing or corrupt'
};

// Codes the status tables already declare: the scope the map-following above
// resolves (see the round 183b note in the header for the measured remainder).
const DECLARED = new Set([
    ...Object.values(errors.CODES),
    ...Object.keys(FAULT_ALLOWLIST),
    ...Object.keys(require(path.join(ROOT, 'lib', 'status-literals')))
]);

const CODE_RE = /\bcode:\s*(?:['"]([A-Za-z0-9_]+)['"]|(?:errors|error|rErrors|_e)\.CODES\.([A-Za-z0-9_]+))/;
// (round 115b) a code can also be a local string constant: `const TOO_LARGE =
// 'E_TOOL_PAYLOAD_TOO_LARGE'` then `code: TOO_LARGE`, or `throw _refuse(TOO_LARGE, 413, ...)`.
const CODE_CONST_RE = /\bcode:\s*([A-Z][A-Z0-9_]+)\b/;
const REFUSE_CONST_RE = /\b_refuse\(\s*([A-Z][A-Z0-9_]+)\s*,/;
const CONST_DEF_RE = /const\s+([A-Z][A-Z0-9_]+)\s*=\s*['"]([A-Z][A-Z0-9_]*)['"]/g;
// (round 183b) A code can ride an OBJECT MAP instead of a scalar constant:
// `const CODES = Object.freeze({ SHAPE: 'E_OBJECT_SHAPE' })` used as
// `code: CODES.SHAPE` or `throw coded(CODES.SHAPE, ...)`. Without this the
// whole module's codes are invisible to the census (lib/objects.js was).
const CODE_MAP_DEF_RE = /const\s+([A-Z][A-Z0-9_]*)\s*=\s*(?:Object\.freeze\(\s*)?\{([\s\S]*?)\n\};?/g;
const MAP_ENTRY_RE = /([A-Z][A-Z0-9_]*)\s*:\s*['"]([A-Z][A-Z0-9_]{2,})['"]/g;
const CODE_MAP_RE = /\bcode:\s*([A-Z][A-Z0-9_]*)\s*\.\s*([A-Z][A-Z0-9_]*)\b/;
const HELPER_DOTTED_RE = /\b[A-Za-z_$][\w$]*\(\s*([A-Z][A-Z0-9_]*)\s*\.\s*([A-Z][A-Z0-9_]*)\s*[,)]/;
const HELPER_BARE_RE = /\b[A-Za-z_$][\w$]*\(\s*([A-Z][A-Z0-9_]{2,})\s*[,)]/;
const EXPLICIT_4XX = /statusCode:\s*4[0-9]{2}/;
// (round 115b) the code token must END the string or be followed by a colon:
// `error: 'PINECONE_API_KEY Required'` is prose, not a code (`'MCP_INPUT_INVALID'` and
// `'AGENT_NOT_FOUND: ...'` still match).
const FIELD_RE = /\b(?:reason|status|error):\s*['"]([A-Z][A-Z0-9_]{2,})(?:['":])/;
const PREFIX_RE = /\berror:\s*['"](E_[A-Z0-9_]+):/;

function codeName(m, errorsMod) {
    if (m[1] !== undefined) return m[1];
    const via = m[2];
    return errorsMod.CODES[via] !== undefined ? errorsMod.CODES[via] : via;
}

/**
 * Run the census. Returns { sites, byCode } where each site is
 * { file, line, code, kind } and kind is 'throw' | 'return' | 'field'.
 */
/** Every .js file under `dir`, recursively. `lib/vendor` is vendored
 *  third-party code and is skipped (its throws are not this pod's refusals). */
function jsFiles(dir, out = []) {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, ent.name);
        if (ent.isDirectory()) {
            if (ent.name === 'vendor') continue;
            jsFiles(full, out);
        } else if (ent.name.endsWith('.js')) {
            out.push(full);
        }
    }
    return out;
}

/** (round 118b) The two source trees the census reads, with their labels:
 *  lib sites keep their path relative to lib/ (backward compatible);
 *  bin sites are prefixed `bin/` so a CLI throw is visible as one. */
function sourceFiles(root) {
    const libDir = path.join(root, 'lib');
    const binDir = path.join(root, 'bin');
    const out = [];
    for (const full of jsFiles(libDir).sort()) {
        out.push({ full, label: path.relative(libDir, full).split(path.sep).join('/') });
    }
    if (fs.existsSync(binDir)) {
        for (const full of jsFiles(binDir).sort()) {
            out.push({ full, label: 'bin/' + path.relative(binDir, full).split(path.sep).join('/') });
        }
    }
    return out;
}

function census(opts = {}) {
    const root = opts.root || ROOT;
    const files = sourceFiles(root);
    const sites = [];
    for (const { full, label } of files) {
        const f = label;
        const src = fs.readFileSync(full, 'utf8');
        // (round 115b) per-file `const NAME = 'CODE'` map: a code can ride a constant
        const consts = new Map();
        for (const m of src.matchAll(CONST_DEF_RE)) consts.set(m[1], m[2]);
        // (round 183b) per-file object maps: MAP NAME -> (KEY -> CODE)
        const maps = new Map();
        for (const m of src.matchAll(CODE_MAP_DEF_RE)) {
            const rows = new Map();
            for (const e of m[2].matchAll(MAP_ENTRY_RE)) rows.set(e[1], e[2]);
            if (rows.size) maps.set(m[1], rows);
        }
        const fromMap = (mapName, key) => {
            const rows = maps.get(mapName);
            const code = rows && rows.has(key) ? rows.get(key) : null;
            return code && DECLARED.has(code) ? code : null;
        };
        const codeFrom = (text) => {
            const m = text.match(CODE_RE);
            if (m) return codeName(m, errors);
            const mc = text.match(CODE_CONST_RE);
            if (mc && consts.has(mc[1])) return consts.get(mc[1]);
            const mr = text.match(REFUSE_CONST_RE);
            if (mr && consts.has(mr[1])) return consts.get(mr[1]);
            const mm = text.match(CODE_MAP_RE);
            if (mm) { const c = fromMap(mm[1], mm[2]); if (c) return c; }
            const hd = text.match(HELPER_DOTTED_RE);
            if (hd) { const c = fromMap(hd[1], hd[2]); if (c) return c; }
            const hb = text.match(HELPER_BARE_RE);
            if (hb && consts.has(hb[1])) return consts.get(hb[1]);
            return null;
        };
        const lines = src.split('\n');
        const throwCodeLines = new Set();
        lines.forEach((l, i) => {
            if (/^\s*\/\//.test(l) || /^\s*\*/.test(l)) return;
            if (!/\bthrow\b/.test(l)) return;
            const block = lines.slice(i, i + 8).join(' ');
            const code = codeFrom(block);
            if (!code) return;
            let cl = i;
            while (cl < i + 8 && !/\bcode:\s*/.test(lines[cl]) && !/\b_refuse\(/.test(lines[cl])
                && !HELPER_DOTTED_RE.test(lines[cl]) && !HELPER_BARE_RE.test(lines[cl])) cl++;
            throwCodeLines.add(cl);
            if (EXPLICIT_4XX.test(block)) return; // the table honours the stated 4xx
            sites.push({ file: f, line: cl + 1, code, kind: 'throw' });
        });
        lines.forEach((l, i) => {
            if (/^\s*\/\//.test(l) || /^\s*\*/.test(l)) return;
            if (throwCodeLines.has(i)) return;
            const code = codeFrom(l);
            if (code) {
                sites.push({ file: f, line: i + 1, code, kind: 'return' });
                return;
            }
            const pm = l.match(PREFIX_RE);
            if (pm) {
                sites.push({ file: f, line: i + 1, code: pm[1], kind: 'field' });
                return;
            }
            const fm = l.match(FIELD_RE);
            if (fm) {
                const name = fm[1];
                const known = Object.values(errors.CODES).includes(name)
                    || Object.prototype.hasOwnProperty.call(require(path.join(root, 'lib', 'status-literals')), name)
                    || Object.prototype.hasOwnProperty.call(FAULT_ALLOWLIST, name)
                    || /^E_[A-Z0-9_]+$/.test(name)
                    || /^[A-Z][A-Z0-9]*_[A-Z0-9_]+$/.test(name);
                if (known && /[0-9_]/.test(name)) {
                    sites.push({ file: f, line: i + 1, code: name, kind: 'field' });
                }
            }
        });
    }
    // de-duplicate per (file, line, code, kind)
    const seen = new Set();
    const uniq = [];
    for (const s of sites) {
        const k = s.file + ':' + s.line + ':' + s.code + ':' + s.kind;
        if (seen.has(k)) continue;
        seen.add(k);
        uniq.push(s);
    }
    return uniq;
}

function summarize(opts = {}) {
    const sites = census(opts);
    const byCode = new Map();
    for (const s of sites) {
        if (!byCode.has(s.code)) byCode.set(s.code, []);
        byCode.get(s.code).push(s);
    }
    const unmapped = [];
    const mapped = [];
    for (const [code, rows] of byCode) {
        const status = errors.httpStatusFor(new errors.VantError('census', { code }));
        const entry = { code, status, sites: rows, allowReason: FAULT_ALLOWLIST[code] || null };
        if (status === 500) unmapped.push(entry);
        else mapped.push(entry);
    }
    unmapped.sort((a, b) => a.code.localeCompare(b.code));
    mapped.sort((a, b) => a.code.localeCompare(b.code));
    return { sites, byCode, mapped, unmapped };
}

module.exports = { FAULT_ALLOWLIST, census, summarize };

if (require.main === module) {
    const out = summarize();
    if (process.argv.includes('--json')) {
        console.log(JSON.stringify({
            sites: out.sites.length,
            codes: out.byCode.size,
            mapped: out.mapped.map((e) => ({ code: e.code, status: e.status })),
            unmapped: out.unmapped.map((e) => ({ code: e.code, reason: e.allowReason, sites: e.sites.map((s) => s.file + ':' + s.line) }))
        }, null, 2));
    } else {
        console.log('\nSTATUS CENSUS (lib/ + bin/: thrown + returned codes)\n');
        console.log('  sites:          ' + out.sites.length);
        console.log('  distinct codes: ' + out.byCode.size);
        console.log('  mapped (<500):  ' + out.mapped.length);
        console.log('  at 500:         ' + out.unmapped.length + '  (' + out.unmapped.filter((e) => e.allowReason).length + ' on the fault allowlist, ' +
            out.unmapped.filter((e) => !e.allowReason).length + ' with NO reason)\n');
        const missing = out.unmapped.filter((e) => !e.allowReason);
        if (missing.length) {
            console.log('UNMAPPED AND UNLISTED (each is a caller mistake to map, or a fault to list with a reason):');
            for (const e of missing) {
                console.log('  ' + e.code + '  ' + e.sites.slice(0, 3).map((s) => s.file + ':' + s.line + ' [' + s.kind + ']').join(', '));
            }
            console.log('');
        }
        const stale = Object.keys(FAULT_ALLOWLIST).filter((c) => !out.byCode.has(c));
        if (stale.length) console.log('ALLOWLIST ENTRIES NOT FOUND IN THE CENSUS: ' + stale.join(', ') + '\n');
    }
}
