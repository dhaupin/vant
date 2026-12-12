/**
 * Brain growth policy (vant#626).
 *
 * THE GAP this closes: every session appends to a per-brain tree and nothing
 * accounted for it. Measured on the pre-fix tree: 40 writes of 100 KB landed
 * 4,000,000 bytes with no warning, no refusal and no way to ask how big a
 * brain is. Two failures were silent - the context window fills with stale
 * memory, and the disk fills (a write failure at the worst moment).
 *
 * WHAT THIS IS, AND IS NOT:
 *   - `measure()` reports bytes, files and line counts per file. A line count
 *     needs the bytes, so files over `LINES_MAX_FILE` report `lines: null`
 *     instead of reading a whole archive into memory.
 *   - `checkWrite()` is the policy a write asks BEFORE it lands: soft warns,
 *     hard REFUSES with E_BRAIN_QUOTA. The hard ceiling refuses GROWTH over
 *     the line; it never deletes or rewrites content.
 *   - `plan()` is a DRY RUN compaction report: which files are large enough to
 *     summarize, and how many bytes that covers. It mutates nothing. A
 *     reversible digest+archive pass is NOT implemented here (the issue's
 *     second acceptance bullet); `plan()` is the report that step would need.
 *
 * FAIL-CLOSED WHERE IT COUNTS, FAIL-SAFE WHERE IT DOES NOT: an unreadable root
 * is reported as `unmeasured`, and a measurement fault in the write path is
 * never allowed to block a write. A quota that cannot measure must not brick
 * the brain; it says so on `status()` instead.
 *
 * Knobs (registered in lib/config.js, read through it when available):
 *   VANT_BRAIN_SOFT_BYTES  default 8 MiB   - warn, never refuse
 *   VANT_BRAIN_HARD_BYTES  default 64 MiB  - refuse growth with E_BRAIN_QUOTA
 */

'use strict';

const fs = require('fs');
const path = require('path');

const DEFAULTS = {
    softBytes: 8 * 1024 * 1024,
    hardBytes: 64 * 1024 * 1024
};

/** Files larger than this report no line count (the read is the cost). */
const LINES_MAX_FILE = 1024 * 1024;

/** A file above this is a compaction candidate in `plan()`. */
const DIGEST_FILE_BYTES = 64 * 1024;

/** The usage cache: a write path must not walk the tree on every save. */
const CACHE_TTL_MS = 30 * 1000;
const _cache = new Map();      // root -> { bytes, files, at }
const _warned = new Set();     // roots already warned in this process

/** Lazy config: lib/config.js requires lib/brain.js, so a top-level require
 *  here would close the cycle through a half-initialized module. */
function _config() {
    try { return require('./config'); } catch (e) { return null; }
}

function _bytesFromEnv(env, fallback) {
    const n = Number(process.env[env] || NaN);
    return Number.isFinite(n) && n > 0 ? Math.floor(n) : fallback;
}

/**
 * The effective policy. Soft and hard are ordered, never inverted: an operator
 * (or a typo) that sets the hard ceiling BELOW the soft one gets the two
 * swapped rather than a policy that warns forever and never refuses.
 * @returns {{softBytes:number, hardBytes:number, adjusted:boolean, source:string}}
 */
function policy() {
    const cfg = _config();
    const soft = cfg && typeof cfg.brainSoftBytes === 'function'
        ? cfg.brainSoftBytes() : _bytesFromEnv('VANT_BRAIN_SOFT_BYTES', DEFAULTS.softBytes);
    const hard = cfg && typeof cfg.brainHardBytes === 'function'
        ? cfg.brainHardBytes() : _bytesFromEnv('VANT_BRAIN_HARD_BYTES', DEFAULTS.hardBytes);
    const source = (process.env.VANT_BRAIN_SOFT_BYTES || process.env.VANT_BRAIN_HARD_BYTES) ? 'env' : 'default';
    if (soft > hard) return { softBytes: hard, hardBytes: soft, adjusted: true, source };
    return { softBytes: soft, hardBytes: hard, adjusted: false, source };
}

const _TEXT_EXT = new Set(['.md', '.txt', '.json', '.yaml', '.yml', '.ini']);

function _countLines(file) {
    try {
        const buf = fs.readFileSync(file);
        if (!buf.length) return 0;
        let lines = 0;
        for (let i = 0; i < buf.length; i++) if (buf[i] === 0x0a) lines++;
        return buf[buf.length - 1] === 0x0a ? lines : lines + 1;
    } catch (e) {
        return null;
    }
}

/**
 * Walk a brain root and account for it. Symlinks are counted by neither bytes
 * nor files: a link is a pointer, and following one would count another
 * brain's content as this one's.
 *
 * @param {string} root absolute or cwd-relative brain directory
 * @param {{lines?:boolean, top?:number}} [opts]
 * @returns {{root:string, exists:boolean, files:number, bytes:number,
 *            lines:number|null, byFile:Array<{rel:string,bytes:number,lines:number|null}>,
 *            unmeasured:string|null, at:number}}
 */
function measure(root, opts = {}) {
    const rootPath = path.resolve(String(root || '.'));
    const wantLines = opts.lines === true;
    const top = Number.isFinite(opts.top) && opts.top > 0 ? opts.top : 20;
    const out = { root: rootPath, exists: true, files: 0, bytes: 0, lines: wantLines ? 0 : null, byFile: [], unmeasured: null, at: Date.now() };
    const rows = [];
    const walk = (dir) => {
        let entries;
        try {
            entries = fs.readdirSync(dir, { withFileTypes: true });
        } catch (e) {
            if (dir === rootPath) {
                out.exists = e.code !== 'ENOENT';
                out.unmeasured = e.code === 'ENOENT' ? null : e.message;
            }
            return;
        }
        for (const ent of entries) {
            const full = path.join(dir, ent.name);
            if (ent.isSymbolicLink()) continue;
            if (ent.isDirectory()) { walk(full); continue; }
            if (!ent.isFile()) continue;
            let size = 0;
            try { size = fs.statSync(full).size; } catch (e) { continue; }
            const rel = path.relative(rootPath, full).split(path.sep).join('/');
            let lines = null;
            if (wantLines && size <= LINES_MAX_FILE && _TEXT_EXT.has(path.extname(ent.name).toLowerCase())) {
                lines = _countLines(full);
                if (lines !== null) out.lines += lines;
            }
            out.files++;
            out.bytes += size;
            // `byFile` is the report surface: rows are always collected (the
            // walk is the cost, not the list) and only the top slice is kept.
            rows.push({ rel, bytes: size, lines });
        }
    };
    walk(rootPath);
    rows.sort((a, b) => b.bytes - a.bytes || a.rel.localeCompare(b.rel));
    out.byFile = rows.slice(0, Number.isFinite(top) ? top : 20);
    return out;
}

function _cachedUsage(root) {
    const key = path.resolve(String(root || '.'));
    const hit = _cache.get(key);
    if (hit && (Date.now() - hit.at) < CACHE_TTL_MS) return hit;
    const m = measure(key);
    const rec = { bytes: m.bytes, files: m.files, at: Date.now(), unmeasured: m.unmeasured, exists: m.exists };
    _cache.set(key, rec);
    return rec;
}

/** Record a landed write so the next check does not need a full walk. A
 *  rewrite of an existing file overshoots by the old size until the TTL
 *  expires; the ceiling is a growth guard, not an exact byte meter. */
function noteWrite(root, bytes) {
    const key = path.resolve(String(root || '.'));
    const rec = _cache.get(key) || { bytes: 0, files: 0, at: Date.now() };
    rec.bytes += Math.max(0, Number(bytes) || 0);
    rec.files += 1;
    rec.at = Date.now();
    _cache.set(key, rec);
}

/** Drop the cache (tests, and an operator who just cleaned the tree). */
function resetCache() { _cache.clear(); _warned.clear(); }

/**
 * The operator's answer: how big is this brain, against what ceiling?
 * @param {string} root
 */
function status(root) {
    const pol = policy();
    const usage = _cachedUsage(root);
    const level = usage.bytes > pol.hardBytes ? 'hard' : usage.bytes > pol.softBytes ? 'soft' : 'ok';
    return {
        root: path.resolve(String(root || '.')),
        exists: usage.exists !== false,
        files: usage.files,
        bytes: usage.bytes,
        softBytes: pol.softBytes,
        hardBytes: pol.hardBytes,
        level,
        unmeasured: usage.unmeasured || null,
        policySource: pol.source,
        policyAdjusted: pol.adjusted === true
    };
}

/**
 * THE WRITE GATE. Asked before a brain write lands; it never mutates.
 *
 * - over the hard ceiling -> `{ ok:false, code:'E_BRAIN_QUOTA' }`
 * - over the soft ceiling, first time this process -> `{ ok:true, warn:true }`
 * - otherwise -> `{ ok:true, warn:false }`
 *
 * @param {{root:string, incomingBytes?:number}} opts
 * @returns {{ok:boolean, level:string, warn:boolean, message:string,
 *            code:string|null, details:object}}
 */
function checkWrite(opts = {}) {
    const pol = policy();
    const root = path.resolve(String(opts.root || '.'));
    const incoming = Math.max(0, Math.floor(Number(opts.incomingBytes) || 0));
    let usage;
    try {
        usage = _cachedUsage(root);
    } catch (e) {
        // A measurement fault must not block a write; status() carries it.
        return { ok: true, level: 'unmeasured', warn: false, code: null, message: 'brain quota: usage could not be measured (' + e.message + '); the write is allowed', details: { root } };
    }
    const projected = usage.bytes + incoming;
    const base = { root, bytes: usage.bytes, incomingBytes: incoming, projectedBytes: projected, softBytes: pol.softBytes, hardBytes: pol.hardBytes };
    if (projected > pol.hardBytes) {
        return {
            ok: false,
            level: 'hard',
            warn: false,
            code: 'E_BRAIN_QUOTA',
            message: 'brain quota: this write (' + incoming + ' bytes) would grow ' + root + ' to ' + projected + ' bytes, over the '
                + pol.hardBytes + '-byte ceiling (VANT_BRAIN_HARD_BYTES) - the write is refused, nothing was written. '
                + 'Compact or archive the brain, or raise the ceiling.',
            details: base
        };
    }
    if (projected > pol.softBytes && !_warned.has(root)) {
        _warned.add(root);
        return {
            ok: true,
            level: 'soft',
            warn: true,
            code: null,
            message: 'brain quota: ' + root + ' passed ' + projected + ' bytes (soft ceiling ' + pol.softBytes
                + ', hard ' + pol.hardBytes + ') - writes continue, but the brain needs a compaction pass',
            details: base
        };
    }
    return { ok: true, level: projected > pol.softBytes ? 'soft' : 'ok', warn: false, code: null, message: 'brain quota: within the soft ceiling', details: base };
}

/**
 * DRY-RUN compaction report: the files a digest pass would summarize, by size,
 * and the bytes they cover. Nothing is read into a summary, nothing is
 * archived and nothing is deleted - the reversible digest+archive step is the
 * named follow-up, and this is its input.
 *
 * @param {string} root
 * @param {{minBytes?:number}} [opts]
 * @returns {{dryRun:true, root:string, candidates:Array, reclaimableBytes:number,
 *            files:number, bytes:number, note:string}}
 */
function plan(root, opts = {}) {
    const minBytes = Number.isFinite(opts.minBytes) && opts.minBytes > 0 ? opts.minBytes : DIGEST_FILE_BYTES;
    const full = measure(root, { top: Number.MAX_SAFE_INTEGER });
    const candidates = full.byFile.filter((f) => f.bytes >= minBytes);
    return {
        dryRun: true,
        root: full.root,
        candidates,
        reclaimableBytes: candidates.reduce((n, f) => n + f.bytes, 0),
        files: full.files,
        bytes: full.bytes,
        note: 'dry run: no file was read into a digest, archived or removed. A reversible digest pass is not implemented (vant#626).'
    };
}

module.exports = {
    DEFAULTS,
    LINES_MAX_FILE,
    DIGEST_FILE_BYTES,
    policy,
    measure,
    status,
    checkWrite,
    noteWrite,
    resetCache,
    plan
};
