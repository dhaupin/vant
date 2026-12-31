/**
 * Storage (v0.8.6)
 * Unified storage abstraction layer for Vant
 * WITH EVENT EMISSIONS - all operations emit for interoperability
 *
 * Design:
 * - Type-specific storage classes
 * - Connector pattern (like providers/)
 * - Atomic writes for safety
 * - Lazy loading
 * - Sandbox capability gating
 * - Event emissions for reactivity
 *
 * Usage:
 *   const Storage = require('./storage');
 *   const brain = Storage.get('brain');
 *   const content = brain.get('identity', 'lessons.md');
 */

const fs = require('fs');
const sudo = require('../sudo');
const path = require('path');
const crypto = require('crypto');
const embed = require('../embed');
const errors = require('../error');
const metrics = require('../metrics');
const { Wal } = require('../wal');

// ==================== (prd-storage: metrics) STORE-LEVEL COUNTERS ====================
// Per-store op counters/bytes/errors for aggregation (getStorageMetrics()),
// mirrored into the shared metrics registry (lib/metrics.js) for Prometheus
// exposition. Collection is best-effort: never throws into caller paths.
const _storeMetrics = new Map(); // basePath -> { ops:{}, rawOps:{}, bytes:{}, errors:{} }

function _storeMetricsFor(basePath) {
    let m = _storeMetrics.get(basePath);
    if (!m) {
        m = { basePath, ops: {}, rawOps: {}, bytes: {}, errors: {} };
        _storeMetrics.set(basePath, m);
    }
    return m;
}

function _recordStoreOp(basePath, op, ok, bytes, startedNs, raw) {
    try {
        const m = _storeMetricsFor(basePath);
        const bucket = raw ? m.rawOps : m.ops;
        bucket[op] = (bucket[op] || 0) + 1;
        if (typeof bytes === 'number' && ok) m.bytes[op] = (m.bytes[op] || 0) + bytes;
        if (!ok) m.errors[op] = (m.errors[op] || 0) + 1;
        metrics.inc('vant_storage_ops_total', { op, outcome: ok ? 'ok' : 'error' });
        if (startedNs) {
            metrics.observe('vant_storage_op_duration_ms', Number(process.hrtime.bigint() - startedNs) / 1e6, { op });
        }
        if (typeof bytes === 'number' && ok) {
            metrics.observe('vant_storage_op_bytes', bytes, { op }, [64, 256, 1024, 4096, 16384, 65536, 262144, 1048576, 4194304]);
        }
        return true;
    } catch (e) { return false; }
}

/**
 * Aggregated storage metrics (prd-storage "Metrics" item): per-store op
 * counts / bytes / errors plus the shared registry snapshot. In-process by
 * design (Prometheus exporters scrape the live process); the WAL gives the
 * durable on-disk counterpart.
 */
/**
 * (prd-storage: WAL) Journal status for a store basePath (CLI helper).
 *
 * (round 58) DENIAL != ABSENCE, and CORRUPTION != EMPTY. This used to answer
 * `{exists:false}` for ANY read error (a chmod-000 journal holding a pending
 * intent read as "no journal") and silently skipped unparseable lines (a
 * 58-byte garbage journal read as `records: 0`). `state` now names which of
 * the four it is, and `dropped` counts the lines that could not be parsed.
 *   absent    — provably no journal: a fresh start is legitimate
 *   readable  — parsed; `dropped > 0` means some lines were corrupt
 *   corrupt   — a non-empty journal with NO parseable record at all
 *   denied    — the journal exists but its bytes could not be read
 * `exists` stays for older callers; it is true for every state but absent.
 */
function getWalStatus(basePath) {
    const logPath = path.join(basePath, '.wal', 'wal.log');
    let exists = false;
    try { exists = fs.existsSync(logPath); } catch (e) { exists = false; }
    if (!exists) return { exists: false, state: 'absent' };
    let raw;
    try {
        raw = fs.readFileSync(logPath, 'utf8');
    } catch (e) {
        return {
            exists: true, state: 'denied', reason: e.message,
            code: 'WAL_JOURNAL_DENIED', error: e.message
        };
    }
    const lines = String(raw).split('\n').filter(Boolean);
    const recs = [];
    let dropped = 0;
    for (const line of lines) {
        try {
            const r = JSON.parse(line);
            if (r) recs.push(r); else dropped++;
        } catch (e) { dropped++; }
    }
    // Per-file LAST state: a later done/abort for the same file
    // supersedes its intent (records are seq-ordered).
    const last = new Map();
    for (const r of recs) {
        if (r && typeof r.file === 'string') last.set(r.file, r);
    }
    const pending = [...last.values()].filter(r => !r.done && !r.abort && !r.resolved);
    const state = (lines.length > 0 && recs.length === 0) ? 'corrupt' : 'readable';
    let bytes = Buffer.byteLength(String(raw), 'utf8');
    try { bytes = fs.statSync(logPath).size; } catch (e) { /* keep the byte count we read */ }
    return {
        exists: true,
        state,
        ...(state === 'corrupt' ? { reason: 'no parseable record in a non-empty journal', code: 'WAL_JOURNAL_CORRUPT' } : {}),
        bytes,
        lines: lines.length,
        records: recs.length,
        dropped,
        corruptLines: dropped,
        pendingIntents: pending.length,
        pending: pending.slice(-10).map(r => ({ op: r.op, file: r.file, ts: r.ts }))
    };
}

function getStorageMetrics() {
    const stores = [];
    let totalOps = 0, totalBytes = 0, totalErrors = 0;
    for (const [, m] of _storeMetrics) {
        const sum = (o) => Object.values(o).reduce((a, b) => a + b, 0);
        const t = { ops: sum(m.ops) + sum(m.rawOps), bytes: sum(m.bytes), errors: sum(m.errors) };
        stores.push({ basePath: m.basePath, ops: { ...m.ops }, rawOps: { ...m.rawOps }, bytes: { ...m.bytes }, errors: { ...m.errors }, totals: t });
        totalOps += t.ops; totalBytes += t.bytes; totalErrors += t.errors;
    }
    return { registry: metrics.snapshot(), stores, totals: { ops: totalOps, bytes: totalBytes, errors: totalErrors } };
}

// Format handler for multi-format support
let _format = null;
function _getFormat() {
    if (!_format) {
        try { _format = require('../format'); } catch (e) {}
    }
    return _format;
}

// VAF for security validation
// (F-2 fix) cache-resilient: during a storage↔vaf circular require, vaf's
// module init can re-enter here while vaf is mid-init — requiring it then
// caches a PARTIAL export (no checkPathTraversal yet), permanently disabling
// vaf path checks in every store call. Verify the member we rely on before
// caching; retry until vaf finishes initializing.
let _vaf = null;
function _getVaf() {
    if (_vaf && typeof _vaf.checkPathTraversal === 'function') return _vaf;
    try {
        const candidate = require('../vaf');
        if (candidate && typeof candidate.checkPathTraversal === 'function') _vaf = candidate;
        return _vaf;
    } catch (e) {
        return _vaf; // may still be null mid-cycle; callers use vaf?. optional chain
    }
}

// ==================== EVENT SYSTEM ====================
let _event = null;
function _emit(event, data) {
    if (!_event) {
        try { _event = require('../event'); } catch (e) { return; }
    }
    if (_event && _event.emit) {
        _event.emit(event, data);
    }
}

// Lazy load sandbox for capability check
let _sandbox = null;
function _getSandbox() {
    // (pass 290) Cache-resilient AND subject-correct, gate.js's F-2 law:
    // during the sandbox→storage→sandbox require cycle this first runs while
    // sandbox.js is mid-init, so the FULL module can surface LATER than the
    // first call. The old copy cached the module itself and never re-checked:
    // as long as it stayed partial the capability gates here silently
    // skipped (fail-open, latent), but the moment the FULL module got
    // cached the gates flipped to fail-closed and refused every default-stub
    // write (issue #225 QC fallout — habitat/CLI children lost their writes).
    // Cache the INSTANCE (gates call .can(), an instance method) and retry
    // until defaultSandbox exists, exactly like gate.js's _getSandboxMod().
    if (_sandbox && _sandbox.setCapabilities) return _sandbox; // an instance: settled
    try {
        const _mod = require('../sandbox');
        // Subject = the INSTANCE the gates evaluate against — the module
        // object itself gave every gate a functional .can() reference the
        // instance posture never intended.
        if (_mod && _mod.defaultSandbox) _sandbox = _mod.defaultSandbox;
    } catch (e) { /* sandbox unavailable mid-cycle -> gates skip, as before */ }
    return _sandbox;
}

// Lazy load pipeline for unified security chain (0.8.6)
let _pipeline = null;
function _getPipeline() {
    if (!_pipeline) {
        try { _pipeline = require('../pipeline'); } catch (e) {}
    }
    return _pipeline;
}

// ==================== PER-RECORD RLS (round 64) ====================
// The per-record half of the chain, in ONE place for both directions. It used
// to be an inline `if (userCtx && sandbox && sandbox.rls)` whose fallback
// fired the ASYNC check and swallowed it (`.catch(() => {})`) - the same shape
// lib/islands.js and lib/lineage.js were fixed out of in round 61: the denial
// arrived as an orphaned rejection AFTER the read/write had already been
// allowed, so the policy read as "nothing to check". A checker that cannot be
// enforced synchronously is not a checker: the async-only case now REFUSES
// typed, and a present-but-unusable `rls` refuses instead of throwing a raw
// TypeError or skipping.
//
// `!userCtx` is the documented internal-actuator convention (lib/rls.js
// assertSync: "no userCtx, no RLS gate") and stays a pass-through. A genuinely
// absent `rls` stays open (no policy attached). A sandbox that is present but
// unusable never reaches here as a silent pass: the capability gate above
// refuses for that state (round 60's refusing stand-in denies every can*()).
function _assertRls(userCtx, resource, operation) {
    if (!userCtx) return true;
    const rls = (_getSandbox() || {}).rls;
    if (!rls) return true;
    if (typeof rls.assertSync !== 'function') {
        throw new errors.VantError(
            'ECAP: ' + operation + ' not allowed - RLS could not be enforced synchronously for ' + resource
            + ' (the attached rls exposes no assertSync); refusing instead of continuing past the policy',
            { code: errors.CODES.RLS_DENIED, retryable: false }
        );
    }
    rls.assertSync(userCtx, resource, operation);
    return true;
}

// Safe check functions
function _checkRead(userCtx, resource) {
    // Capability check (global) — (r10) routed through the shared gate.js
    // helper, same as _checkReadSafe below. The old inline probe called
    // sandbox.canRead() (the STATIC verdict) and swallowed its own refusal in
    // `catch (e) {}`, so an explicitly configured canRead:false sandbox was
    // never enforced on this path (it also carried a malformed double-code
    // VantError). gate.js consults sandbox.can(), allows the untouched stub
    // with one advisory, and enforces once configured.
    const gate = require('../gate');
    const verdict = gate.checkCapability('canRead', { scope: 'storage' });
    if (!verdict.allowed) {
        throw new errors.VantError('Read permission required' + gate.refusalDetail(verdict), { code: errors.CODES.STORAGE_READ_DENIED, retryable: false });
    }
    // Auto-chain to RLS for per-record ACL
    // (pass 90) inline sync enforcement — see lib/brain.js _checkRead.
    // (round 64) one helper for both directions; an async-only policy refuses.
    _assertRls(userCtx, resource, 'read');
}


// Lazy-load Encrypt for optional encryption at rest
let _Encrypt = null;
function _getEncrypt() {
    if (!_Encrypt) {
        try { _Encrypt = require('../encrypt'); } catch (e) {}
    }
    return _Encrypt;
}


function _checkWrite(userCtx, resource) {
    // Capability check (global) — (r10) routed through the shared gate.js
    // helper, same as _checkWriteSafe below. The old inline probe called
    // sandbox.canWrite() (the STATIC verdict, false-by-default) and swallowed
    // its own refusal in `catch (e) {}`, so an explicitly configured
    // canWrite:false sandbox was never enforced on this path.
    const gate = require('../gate');
    const verdict = gate.checkCapability('canWrite', { scope: 'storage' });
    if (!verdict.allowed) {
        throw new errors.VantError('Write permission required' + gate.refusalDetail(verdict), { code: errors.CODES.STORAGE_WRITE_DENIED, retryable: false });
    }
    // Auto-chain to RLS for per-record ACL (pass 90: inline sync
    // enforcement, same reasoning as _checkRead above)
    // (round 64) one helper for both directions; an async-only policy refuses.
    _assertRls(userCtx, resource, 'write');
}

// ==================== 0.8.6: SAFE-BY-DEFAULT CAPABILITY GATE ====================
// The default sandbox module exports `canRead: () => false` and
// `canWrite: () => false` (DENY by default). If we called those naively
// every storage.read/write would fail because nothing replaced the default
// module. These helpers distinguish "sandbox is the default stub" (allow
// with first-time warning) from "sandbox is a real config that denies"
// (throw) so that existing callers don't break but explicit lock-down
// (sandbox.create({ canRead: false, canWrite: false })) is honored.


// (B-2) see _checkWriteSafe note above - shared gate, _explicitlyConfigured-based
function _checkReadSafe() {
    const gate = require('../gate');
    const check = gate.checkCapability('canRead', { scope: 'storage' });
    if (check.allowed) return;
    throw new errors.VantError('Read permission required' + gate.refusalDetail(check), { code: errors.CODES.STORAGE_READ_DENIED, retryable: false });
}

// 0.8.6 (B-2): capability checks route through the shared gate
// (lib/gate.js), which detects the untouched default via _explicitlyConfigured
// instead of method-reference comparison. The old ref-compare could never see
// configuration done through setScopes/setCapabilities on the shared default
// sandbox instance - a configured canWrite:false gate kept allowing (the same
// hole closed in trust/market/memory).
function _checkWriteSafe() {
    const gate = require('../gate');
    const check = gate.checkCapability('canWrite', { scope: 'storage' });
    if (check.allowed) return;
    throw new errors.VantError('Write permission required' + gate.refusalDetail(check), { code: errors.CODES.STORAGE_WRITE_DENIED, retryable: false });
}

// ==================== CONSTANTS ====================
const STORAGE_VERSION = '0.8.6';

// Resolve the brain router lazily, never at module top level. brain.js loads
// this module while its own exports are still being built, and a caller that
// loads storage/shared.js first would otherwise pull in brain.js while
// shared.js has no exports yet. Either order then captures partial exports:
// MODELS_PATH() throws "brain.getBrainPath is not a function" and a
// storage-first load cannot call brainPlaintextMigrationError during the
// brain boot pointer decode. Resolve the live module only when a path or the
// exported `brain` getter is used, after both modules finish loading.
let _MODELS_PATH = null;
let _PUBLIC_PATH = null;
function _getBrain() {
    return require('../brain');
}
function MODELS_PATH() {
    if (!_MODELS_PATH) _MODELS_PATH = _getBrain().getBrainPath();
    return _MODELS_PATH;
}
function PUBLIC_PATH() {
    if (!_PUBLIC_PATH) _PUBLIC_PATH = _getBrain().getPublicPath();
    return _PUBLIC_PATH;
}

const CONFIG_PATH = 'vant.config.js';

// ==================== HELPERS ====================
// (pass 115, live-fire) A temp stranded by a SIGKILL mid-writeFileSync never
// gets renamed away; the only durable fact about it is its AGE. A temp older
// than this with no rename is crash debris — a CONCURRENT writer's in-flight
// temp always has a fresh mtime, so the threshold is what makes sweeping safe.
const TEMP_DEBRIS_MS = 60000;
const _TEMP_SUFFIX_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/**
 * Remove crash-stranded temps for THIS target (atomicWrite's temp naming:
 * `<file>.<uuid>` in the same dir). Scoped to the target so other files are
 * never touched; age-guarded so in-flight temps are never swept.
 */
function _sweepStaleTemps(filePath) {
    try {
        const dir = path.dirname(filePath);
        const base = path.basename(filePath);
        for (const f of fs.readdirSync(dir)) {
            if (!f.startsWith(base + '.')) continue;
            if (!_TEMP_SUFFIX_RE.test(f.slice(base.length + 1))) continue;
            const p = path.join(dir, f);
            try {
                const st = fs.lstatSync(p);
                if (Date.now() - st.mtimeMs > TEMP_DEBRIS_MS) fs.unlinkSync(p);
            } catch (e) { /* raced away or unreadable — next write retries */ }
        }
    } catch (e) { /* dir unreadable — the write below surfaces it */ }
}

// Atomic write - write to temp, then rename
function atomicWrite(filePath, content, opts = {}) {
    _checkWrite();
    const dir = path.dirname(filePath);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    // (pass 115) Sweep crash debris for this target before adding our own temp.
    _sweepStaleTemps(filePath);
    const tempPath = filePath + '.' + crypto.randomUUID();
    // opts.mode lets a caller that writes a SECRET pin the file's permissions
    // (config.json holds raw tokens/keys). The temp is created with that mode
    // and rename keeps it, so the secret is never briefly world-readable.
    const pinned = (opts && typeof opts.mode === 'number') ? opts.mode : null;
    // (round 17) Preserve an existing file's mode when the caller does not pin
    // one. A secret written once with {mode:0o600} (config.js does exactly
    // that) was recreated 0644 by the next ORDINARY write of the same file:
    // the temp is created 0666&~umask and the rename keeps it. A silent
    // permission downgrade on the one file class where it matters most.
    let mode = pinned;
    if (mode === null) {
        try { mode = fs.statSync(filePath).mode & 0o777; } catch (e) { mode = null; }
    }
    // (round 15) FSYNC BEFORE RENAME. writeFileSync + renameSync is an atomic
    // NAME swap, not a durable write: after a crash the rename can survive
    // while the page cache holding the data does not, leaving a zero-length or
    // missing file where write() reported success. The house's own
    // primitives.atomicWriteFile already fsyncs; this second atomic writer did
    // not, and EVERY FileStorage.write() plus config.js's secret file ride here.
    try {
        fs.writeFileSync(tempPath, content, mode === null ? 'utf8' : { encoding: 'utf8', mode });
        // fsync the temp file (NOT the final path): the rename below is an atomic
        // NAME swap, so what has to be on disk first is the temp's bytes.
        try {
            const fd = fs.openSync(tempPath, 'r+');
            try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
        } catch (e) { /* fsync unavailable: the write still landed */ }
        fs.renameSync(tempPath, filePath);
    } catch (e) {
        // (round 17, T1251-VANT-ZHT2A) A failed write (ENOSPC, EIO, EACCES),
        // fsync open, or rename must not strand a temp copy of the payload
        // (which can be a secret config) in the store. Remove it on every
        // failure path, not only on rename failure.
        try { fs.unlinkSync(tempPath); } catch (e2) { /* already gone */ }
        throw e;
    }
    // The directory entry itself needs the same treatment (best effort: some
    // platforms refuse to open a directory). Without it a crash can still lose
    // the rename even though the file's own bytes are on the platter.
    try {
        const dfd = fs.openSync(dir, 'r');
        try { fs.fsyncSync(dfd); } finally { fs.closeSync(dfd); }
    } catch (e) { /* platform without directory fsync */ }
    if (mode !== null) { try { fs.chmodSync(filePath, mode); } catch (e) { /* platform without chmod */ } }
}

/**
 * (pass 117, post-PRD target #3) The DEBRIS JANITOR. The passive sweep above
 * only reclaims a target's temps when that target is written again — a file
 * never written again keeps its SIGKILL debris forever. This scan walks a
 * root recursively and reports (and optionally removes) every
 * `<something>.<ext>.<uuid>`-shaped file older than maxAgeMs. The uuid-shape
 * requirement plus the age guard is what makes sweeping safe: a concurrent
 * writer's in-flight temp always has a fresh mtime, and real files do not
 * end in a bare uuid.
 *
 * Health calls this with dryRun:true (a read path must not mutate); the
 * operator-facing sweep (`vant health --sweep`) runs it for real — operator
 * intent, not a background job.
 *
 * @param {object} [opts] - { root, maxAgeMs = TEMP_DEBRIS_MS, dryRun = false, maxDepth = 8 }
 * @returns {{root, scanned, dryRun, found: Array<{file, ageMs, bytes}>, removed, errors: number}}
 */
function sweepTemps(opts = {}) {
    const root = path.resolve(opts.root || path.join(process.cwd(), 'models'));
    const maxAgeMs = Number(opts.maxAgeMs) > 0 ? Number(opts.maxAgeMs) : TEMP_DEBRIS_MS;
    const dryRun = opts.dryRun === true;
    const maxDepth = Number(opts.maxDepth) > 0 ? Number(opts.maxDepth) : 8;
    const report = { root, scanned: 0, dryRun, found: [], removed: 0, errors: 0 };
    const walk = (dir, depth) => {
        if (depth > maxDepth) return;
        let entries;
        try { entries = fs.readdirSync(dir, { withFileTypes: true }); }
        catch (e) { report.errors++; return; }
        for (const ent of entries) {
            const full = path.join(dir, ent.name);
            if (ent.isDirectory()) {
                if (ent.name === '.git' || ent.name === 'node_modules') continue;
                walk(full, depth + 1);
                continue;
            }
            if (!ent.isFile()) continue; // never follow symlinks for removal
            report.scanned++;
            if (ent.name.indexOf('.') === -1) continue;
            const lastDot = ent.name.lastIndexOf('.');
            const suffix = ent.name.slice(lastDot + 1);
            const prefix = ent.name.slice(0, lastDot);
            if (!_TEMP_SUFFIX_RE.test(suffix)) continue;
            if (prefix.indexOf('.') === -1) continue; // must look like <name>.<ext>.<uuid>
            try {
                const st = fs.lstatSync(full);
                const ageMs = Date.now() - st.mtimeMs;
                if (ageMs <= maxAgeMs) continue; // fresh — an in-flight temp, leave it
                report.found.push({ file: full, ageMs, bytes: st.size });
                if (!dryRun) {
                    fs.unlinkSync(full);
                    report.removed++;
                }
            } catch (e) { report.errors++; }
        }
    };
    walk(root, 0);
    return report;
}

// Safe read JSON
function readJson(filePath) {
    if (!fs.existsSync(filePath)) return null;
    try {
        return JSON.parse(fs.readFileSync(filePath, 'utf8'));
    } catch {
        return null;
    }
}

// Safe write JSON
function writeJson(filePath, data) {
    atomicWrite(filePath, JSON.stringify(data, null, 2));
}


// ==================== BRAIN AT-REST CODEC (vant#591) ====================
/**
 * One seal codec for the brain tree, the SAME shape FileStorage already writes
 * (`vant-enc:v1:` + Encrypt.encrypt). The brain writer (BrainStorage) and the
 * migration both call these, so a file sealed by one path opens in the other.
 * The key source is the storage key: options.encryptKey, then
 * VANT_STORAGE_KEY. Encryption is ON when options.encrypt or
 * VANT_STORAGE_ENCRYPT=1/true/required asks for it; a stock install stays
 * plaintext and the docs say so. The `required` posture also refuses boot when
 * no key is configured.
 */
const BRAIN_SEAL_PREFIX = 'vant-enc:v1:';
// Transparent gzip rides INSIDE the seal (the store compresses THEN encrypts),
// so a reader that strips only the seal hands a `vant-gz:v1:` payload to
// JSON.parse. Both prefixes live here so every reader opens both layers from
// one source instead of keeping a copy per module.
const BRAIN_GZIP_PREFIX = 'vant-gz:v1:';
// The text extensions brain.migrateAtRest() seals. The encryption-on read gate
// (below) uses the same set so a file the migration can seal never becomes a
// read that no migration can satisfy.
const BRAIN_SEALABLE_RE = /\.(md|txt|json|ya?ml|ini|svg|cjs|js|mjs|ts)$/i;

/**
 * Is this path inside a brain tree (`models/private/<brain>/` or
 * `models/public/<brain>/`)?
 *
 * The brain tree, the `models/audit-rotate/audit-*.json` archive family, the
 * `models/audit-rotate/.audit-pruned.json` prune receipt and the
 * `models/state.json` pointer have a migration path
 * (`brain.migrateAtRest()`), so a plaintext file there under
 * VANT_STORAGE_ENCRYPT=1 refuses instead of being served in the clear. Other
 * stores (the layout marker and stores outside the models tree) keep the
 * mixed-store compatibility rule: sealed files decrypt and plaintext files
 * still open.
 */
function isBrainTreePath(fullPath) {
    const norm = String(fullPath || '').replace(/\\/g, '/');
    return /(?:^|\/)models\/(?:private|public)\/[^/]+\//.test(norm);
}

/** Is this path one of the rotated audit archive files (`audit-<digits>.json`)? */
function isAuditArchivePath(fullPath) {
    const norm = String(fullPath || '').replace(/\\/g, '/');
    return /(?:^|\/)models\/audit-rotate\/audit-\d+\.json$/i.test(norm);
}

/** Is this path the models-root active-brain pointer (`models/state.json`)? */
function isStatePointerPath(fullPath) {
    const norm = String(fullPath || '').replace(/\\/g, '/');
    return /(?:^|\/)models\/state\.json$/i.test(norm);
}

/** Is this path the audit prune receipt (`models/audit-rotate/.audit-pruned.json`)? */
function isAuditPruneReceiptPath(fullPath) {
    const norm = String(fullPath || '').replace(/\\/g, '/');
    return /(?:^|\/)models\/audit-rotate\/\.audit-pruned\.json$/i.test(norm);
}

/** Paths that fail closed under encryption-on because migrateAtRest() seals them. */
function isAtRestFailClosedPath(fullPath) {
    return isBrainTreePath(fullPath) || isAuditArchivePath(fullPath)
        || isStatePointerPath(fullPath) || isAuditPruneReceiptPath(fullPath);
}

/** Typed refusal for a plaintext at-rest file read under encryption-on posture. */
function brainPlaintextMigrationError(fullPath) {
    const shown = String(fullPath || '');
    return new errors.VantError(
        'Plaintext at-rest file ' + shown + ' under encryption-on posture: refusing to read it in the clear. '
        + 'Run `vant init --encrypt-existing` (it calls brain.migrateAtRest()) to seal the brain tree and '
        + 'models/audit-rotate archives (VANT_STORAGE_ENCRYPT=1), then retry.',
        {
            code: 'STORAGE_BRAIN_PLAINTEXT_MIGRATION_REQUIRED',
            retryable: false,
            details: { path: shown, remedy: 'brain.migrateAtRest()', remedyCli: 'vant init --encrypt-existing' }
        }
    );
}

function storageEncryptMode(raw = process.env.VANT_STORAGE_ENCRYPT) {
    if (raw === undefined || raw === null) return { enabled: false, required: false, invalid: false, value: '' };
    const value = String(raw).trim().toLowerCase();
    if (value === '' || value === '0' || value === 'false') {
        return { enabled: false, required: false, invalid: false, value };
    }
    if (value === 'required') return { enabled: true, required: true, invalid: false, value };
    if (value === '1' || value === 'true') return { enabled: true, required: false, invalid: false, value };
    // A malformed posture value fails closed as encryption required, never as off.
    return { enabled: true, required: true, invalid: true, value };
}

function assertStorageEncryptConfig(raw = process.env.VANT_STORAGE_ENCRYPT) {
    const mode = storageEncryptMode(raw);
    if (mode.invalid) {
        throw new errors.VantError(
            'VANT_STORAGE_ENCRYPT must be 1/true, required, 0/false, or unset (got '
            + JSON.stringify(String(mode.value).slice(0, 40)) + ')',
            { code: 'CONFIG_INVALID', retryable: false }
        );
    }
    return mode;
}

function isStorageEncryptionEnabled(raw = process.env.VANT_STORAGE_ENCRYPT) {
    return storageEncryptMode(raw).enabled;
}

/**
 * Boot-door posture check. `required` refuses with a typed key error before a
 * state write when VANT_STORAGE_KEY is missing or empty. `1` keeps the legacy
 * lazy posture: stores still refuse when they need a missing key, but boot
 * itself does not turn that into a new hard failure.
 */
function assertStorageEncryptionReady(options = {}) {
    const mode = options.encrypt === true ? { enabled: true, required: false } : assertStorageEncryptConfig(options.raw);
    const rawKey = options.encryptKey || process.env.VANT_STORAGE_KEY || null;
    const key = typeof rawKey === 'string' && rawKey.trim() ? rawKey : null;
    if (mode.required && !key) {
        throw new errors.VantError(
            'VANT_STORAGE_ENCRYPT=required but VANT_STORAGE_KEY is not set: refusing to boot or write plaintext',
            { code: 'STORAGE_ENCRYPT_KEY_REQUIRED', retryable: false }
        );
    }
    return { enabled: mode.enabled, required: mode.required, key };
}

function brainEncryptionConfig(options = {}) {
    const mode = options.encrypt === true ? { enabled: true, required: false } : assertStorageEncryptConfig(options.raw);
    const rawKey = options.encryptKey || process.env.VANT_STORAGE_KEY || null;
    const key = typeof rawKey === 'string' && rawKey.trim() ? rawKey : null;
    if (mode.enabled && !key) {
        throw new errors.VantError(
            mode.required
                ? 'VANT_STORAGE_ENCRYPT=required but VANT_STORAGE_KEY is not set: refusing to boot or write plaintext'
                : 'Brain encryption enabled but no key: set VANT_STORAGE_KEY or pass encryptKey',
            { code: 'STORAGE_ENCRYPT_KEY_REQUIRED', retryable: false }
        );
    }
    return { enabled: mode.enabled, key, required: mode.required };
}

// (T1250-VANT-0Z51Z) Per-process write salt for the hot BrainStorage path.
// A random salt per write made every state row pay a fresh scrypt derivation
// (~35ms CPU); under 8 writer processes that saturated the CPU and stretched
// the audit lock. One random salt per process keeps the derived-key cache hot
// while every record still takes a fresh random 96-bit GCM nonce and the
// existing pinned-salt nonce budget still bounds it.
let _brainWriteSalt = null;
function runtimeBrainSalt() {
    if (!_brainWriteSalt) _brainWriteSalt = crypto.randomBytes(16);
    return _brainWriteSalt;
}

function sealBrainContent(content, key, opts = {}) {
    if (typeof content !== 'string') content = String(content);
    if (content.startsWith(BRAIN_SEAL_PREFIX)) return content; // idempotent
    if (!key) {
        throw new errors.VantError('Cannot seal a brain file without a key', { code: 'STORAGE_ENCRYPT_KEY_REQUIRED', retryable: false });
    }
    const encryptOpts = opts && opts.salt ? { salt: opts.salt } : undefined;
    return BRAIN_SEAL_PREFIX + require('../encrypt').encrypt(content, key, encryptOpts);
}

function unsealBrainContent(content, key, options = {}) {
    if (typeof content !== 'string' || !content.startsWith(BRAIN_SEAL_PREFIX)) {
        if (options.requireSealed) throw brainPlaintextMigrationError(options.path);
        return content;
    }
    if (!key) {
        throw new errors.VantError(
            'Encrypted brain file encountered but no key is configured (VANT_STORAGE_KEY?)',
            { code: 'STORAGE_DECRYPT_KEY_REQUIRED', retryable: false }
        );
    }
    try {
        return require('../encrypt').decrypt(content.slice(BRAIN_SEAL_PREFIX.length), key);
    } catch (e) {
        throw new errors.VantError(
            'Brain decrypt failed: ' + (e.message || e),
            { code: 'STORAGE_DECRYPT_FAILED', retryable: false }
        );
    }
}

// ==================== SHARED EXPORTS (Wave D — lib/storage.js split) ====================
// The single-source security/metrics/emission plumbing every class below
// requires. lib/storage.js (the factory) also re-exports the public surface.
module.exports = {
    fs, sudo, path, crypto, embed, errors, metrics, Wal,
    _storeMetrics, _storeMetricsFor, _recordStoreOp, getWalStatus,
    getStorageMetrics, _getFormat, _getVaf, _emit, _getSandbox,
    _getPipeline, _getEncrypt, _checkRead, _checkWrite,
    _checkReadSafe, _checkWriteSafe,
    STORAGE_VERSION, MODELS_PATH, PUBLIC_PATH, CONFIG_PATH,
    _TEMP_SUFFIX_RE, _sweepStaleTemps,
    atomicWrite, sweepTemps, readJson, writeJson,
    BRAIN_SEAL_PREFIX, BRAIN_GZIP_PREFIX, BRAIN_SEALABLE_RE, isBrainTreePath, isAuditArchivePath,
    isStatePointerPath, isAuditPruneReceiptPath, isAtRestFailClosedPath,
    brainPlaintextMigrationError, storageEncryptMode, assertStorageEncryptConfig,
    isStorageEncryptionEnabled, assertStorageEncryptionReady,
    brainEncryptionConfig, sealBrainContent, unsealBrainContent, runtimeBrainSalt
};
// Preserve the existing `shared.brain` contract without capturing a partial
// module during a circular require.
Object.defineProperty(module.exports, 'brain', {
    enumerable: true,
    get() { return _getBrain(); }
});
